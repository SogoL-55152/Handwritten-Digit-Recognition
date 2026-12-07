package com.hdr.v2.recognition;

import com.hdr.v2.V2Exception;
import com.hdr.v2.platform.W2Limits;
import org.springframework.stereotype.Component;
import org.springframework.web.multipart.MultipartFile;
import javax.imageio.ImageIO;
import javax.imageio.ImageReader;
import javax.imageio.stream.ImageInputStream;
import javax.imageio.stream.MemoryCacheImageInputStream;
import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.Iterator;
import java.util.Arrays;

@Component
public class ImageValidator {
    private static final byte[] PNG_SIGNATURE = {(byte) 0x89, 'P', 'N', 'G', 13, 10, 26, 10};
    public record Image(byte[] bytes,String digest,String contentType) {}
    public Image validate(MultipartFile file) {
        if(file.isEmpty()) throw new V2Exception(400,"请选择非空图片","INVALID_IMAGE");
        if(file.getSize()>W2Limits.IMAGE_MAX_BYTES) throw new V2Exception(413,"图片最大为5MiB","IMAGE_TOO_LARGE");
        try (var input = file.getInputStream()) {
            return validate(readBytes(input), true);
        } catch (IOException | IllegalArgumentException error) { throw invalid(); }
    }

    /** 导入样本可以是空白图片，但必须能完整解码才能写入数据集。 */
    public Image validateImport(InputStream input) throws IOException {
        return validate(readBytes(input), false);
    }

    private byte[] readBytes(InputStream input) throws IOException {
        byte[] bytes = input.readNBytes((int) W2Limits.IMAGE_MAX_BYTES + 1);
        if (bytes.length > W2Limits.IMAGE_MAX_BYTES)
            throw new V2Exception(413, "图片最大为5MiB", "IMAGE_TOO_LARGE");
        return bytes;
    }

    private Image validate(byte[] bytes, boolean recognition) {
        try {
            try(ImageInputStream input=new MemoryCacheImageInputStream(new ByteArrayInputStream(bytes))) {
                Iterator<ImageReader> readers=ImageIO.getImageReaders(input);
                if(!readers.hasNext()) throw invalid();
                ImageReader reader=readers.next();
                try {
                    String format=reader.getFormatName().toLowerCase(java.util.Locale.ROOT);
                    if(!format.equals("png") && !format.equals("jpeg") && !format.equals("jpg")) throw invalid();
                    reader.setInput(input,false,true);
                    int width=reader.getWidth(0),height=reader.getHeight(0);
                    if(width<1 || height<1 || width>W2Limits.MAX_SIDE || height>W2Limits.MAX_SIDE || (long)width*height>W2Limits.MAX_PIXELS)
                        throw new V2Exception(400,"图片像素尺寸超限","IMAGE_DIMENSIONS");
                    if(reader.getNumImages(true)!=1) throw invalid();
                    boolean[] warned={false};
                    reader.addIIOReadWarningListener((source,warning)->warned[0]=true);
                    BufferedImage decoded = reader.read(0);
                    if(warned[0]) throw invalid();
                    if (recognition && !hasInk(decoded))
                        throw new V2Exception(400,"画板为空，请先书写数字","BLANK_IMAGE");
                    return image(bytes, format.equals("png") ? "image/png" : "image/jpeg");
                } finally { reader.dispose(); }
            }
        } catch(IOException | IllegalArgumentException error) { throw invalid(); }
        catch(LinkageError colorProfile) {
            // 识别链路可由模型服务继续解码；数据集导入没有后续解码步骤。
            if (!recognition) throw invalid();
            return image(bytes, "image/png".equals(storedContentType(bytes)) ? "image/png" : "image/jpeg");
        }
    }

    /** 预览可能读到转码后的训练副本，按实际字节判断，而非采集记录的原始类型。 */
    public static String storedContentType(byte[] bytes) {
        if (bytes.length >= PNG_SIGNATURE.length && Arrays.equals(bytes, 0, PNG_SIGNATURE.length,
                PNG_SIGNATURE, 0, PNG_SIGNATURE.length)) return "image/png";
        if (bytes.length >= 3 && (bytes[0] & 255) == 255 && (bytes[1] & 255) == 216 && (bytes[2] & 255) == 255)
            return "image/jpeg";
        return "application/octet-stream";
    }

    private static boolean hasInk(BufferedImage decoded) {
        for (int y = 0; y < decoded.getHeight(); y++) for (int x = 0; x < decoded.getWidth(); x++) {
            int pixel = decoded.getRGB(x, y), alpha = (pixel >>> 24) & 255;
            int luminance = (((pixel >> 16) & 255) * 299 + ((pixel >> 8) & 255) * 587 + (pixel & 255) * 114) / 1000;
            if ((luminance * alpha + 255 * (255 - alpha)) / 255 < 245) return true;
        }
        return false;
    }

    private Image image(byte[] bytes, String contentType) {
        try {
            return new Image(bytes,HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)),
                    contentType);
        } catch(NoSuchAlgorithmException error) { throw new IllegalStateException(error); }
    }

    private V2Exception invalid() { return new V2Exception(400,"图片格式不支持或内容损坏","INVALID_IMAGE"); }
}
