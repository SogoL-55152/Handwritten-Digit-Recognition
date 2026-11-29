package com.hdr.v2.training;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.hdr.v2.V2Exception;
import com.hdr.v2.collection.CollectedSampleService;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 把数据集版本的训练样本导出成"文件名带标签的 PNG 目录"，交给模型服务读取。
 * 只导出 TRAIN 划分；目录按版本号固定，重复导出覆盖同名文件。
 */
@Component
public class TrainingDataExporter {
    private static final Logger LOG = LoggerFactory.getLogger(TrainingDataExporter.class);

    private final JdbcTemplate jdbc;
    private final CollectedSampleService collected;
    private final ObjectMapper mapper;
    private final Path root;

    public TrainingDataExporter(JdbcTemplate jdbc, CollectedSampleService collected, ObjectMapper mapper,
                               @Value("${hdr.training.data-dir:training-data}") String directory) {
        this.jdbc = jdbc;
        this.collected = collected;
        this.mapper = mapper;
        this.root = Paths.get(directory).toAbsolutePath().normalize();
    }

    public record Exported(String directory, int count, Map<String, Integer> labels, int writers, boolean cacheHit) {}

    /** 提交前的轻量体检结果：declared 是库里声明的 TRAIN 行数，readable 是探针实际摸到文件的条数。 */
    public record Probe(int declared, int readable, int probed, boolean complete) {
        boolean trainable() { return readable > 0; }
    }

    private static final String MANIFEST = ".export.json";
    /** 探针最多摸多少行：只用来判定"整版是否全缺"，不需要为几万行建全量索引。 */
    private static final int PROBE_ROWS = 500;

    /** 版本样本不可变：清单里的数量与当前 TRAIN 数一致即可复用，避免每次任务重写几万张图。 */
    private Exported readManifest(Path target, long versionId, int expectedCount) {
        Path manifest = target.resolve(MANIFEST);
        if (!Files.isRegularFile(manifest) || expectedCount <= 0) return null;
        try {
            Map<String, Object> data = mapper.readValue(manifest.toFile(), Map.class);
            if (!(data.get("versionId") instanceof Number id) || id.longValue() != versionId) return null;
            // declared 是"库里这个版本的 TRAIN 行数"，count 是"实际写出几张"。
            // 早期实现只写 count 却拿 declared 比较，导致只要有一行被跳过就永远无法复用。
            Object declaredRaw = data.containsKey("declared") ? data.get("declared") : data.get("count");
            if (!(declaredRaw instanceof Number declared) || declared.intValue() != expectedCount) return null;
            if (!(data.get("count") instanceof Number count) || count.intValue() <= 0) return null;
            Map<String, Integer> labels = new java.util.LinkedHashMap<>();
            Object rawLabels = data.get("labels");
            if (rawLabels instanceof Map<?, ?> map) {
                map.forEach((key, value) -> labels.put(String.valueOf(key),
                        value instanceof Number number ? number.intValue() : 0));
            }
            int writers = data.get("writers") instanceof Number number ? number.intValue() : 0;
            int written = ((Number) data.get("count")).intValue();
            return new Exported(target.toString(), written, labels, writers, true);
        } catch (Exception error) {
            LOG.warn("训练数据清单读取失败，将重新导出 ({})", error.getClass().getSimpleName());
            return null;
        }
    }

    /**
     * 只读探针：判"这个版本到底有没有可读图片"，不写任何文件。
     * 提交训练前用它拦下"库里 60 条、磁盘 0 张"的版本，避免排队 3 分钟才 400。
     */
    public Probe probe(long versionId) {
        Long expected = jdbc.queryForObject("""
                SELECT COUNT(*) FROM t_v2_dataset_sample WHERE version_id=? AND split='TRAIN'
                """, Long.class, versionId);
        int declared = expected == null ? 0 : expected.intValue();
        if (declared <= 0) return new Probe(0, 0, 0, false);
        Path target = root.resolve("v" + versionId);
        if (readManifest(target, versionId, declared) != null) {
            // 有成功导出的清单 = 当时确实写出了 declared 张，不必再逐行摸盘。
            return new Probe(declared, declared, declared, true);
        }
        int limit = Math.min(declared, PROBE_ROWS);
        List<Map<String, Object>> rows = jdbc.queryForList("""
                SELECT s.sample_id, s.label, c.artifact_path
                FROM t_v2_dataset_sample s
                JOIN t_collected_sample c ON c.id = s.sample_id
                WHERE s.version_id=? AND s.split='TRAIN'
                ORDER BY s.id LIMIT ?
                """, versionId, limit);
        int readable = 0;
        for (Map<String, Object> row : rows) {
            try {
                collected.artifactPath(String.valueOf(row.get("artifact_path")));
                readable += 1;
            } catch (V2Exception missing) {
                // 该行原图已不在磁盘上（历史清理/迁移丢失）
            }
        }
        return new Probe(declared, readable, rows.size(), readable == rows.size() && rows.size() == declared);
    }

    private void writeManifest(Path target, long versionId, int declared, int count,
                               Map<String, Integer> labels, int writers) {
        try {
            Map<String, Object> data = new java.util.LinkedHashMap<>();
            data.put("versionId", versionId);
            data.put("declared", declared);
            data.put("count", count);
            data.put("labels", labels);
            data.put("writers", writers);
            data.put("exportedAt", java.time.Instant.now().toString());
            mapper.writeValue(target.resolve(MANIFEST).toFile(), data);
        } catch (Exception error) {
            LOG.warn("训练数据清单写入失败 ({})", error.getClass().getSimpleName());
        }
    }

    private void clearDirectory(Path target) throws java.io.IOException {
        try (var stream = Files.walk(target)) {
            stream.sorted(java.util.Comparator.reverseOrder())
                    .filter(path -> !path.equals(target))
                    .forEach(path -> {
                        try { Files.deleteIfExists(path); } catch (java.io.IOException ignored) { }
                    });
        }
    }

    public Exported export(long versionId) {
        Long expected = jdbc.queryForObject("""
                SELECT COUNT(*) FROM t_v2_dataset_sample WHERE version_id=? AND split='TRAIN'
                """, Long.class, versionId);
        Path cached = root.resolve("v" + versionId);
        Exported reuse = readManifest(cached, versionId, expected == null ? 0 : expected.intValue());
        if (reuse != null) {
            LOG.info("复用已导出的训练数据: v{} ({} 张)", versionId, reuse.count());
            return reuse;
        }
        List<Map<String, Object>> rows = jdbc.queryForList("""
                SELECT s.sample_id, s.label, s.writer_key, c.artifact_path
                FROM t_v2_dataset_sample s
                JOIN t_collected_sample c ON c.id = s.sample_id
                WHERE s.version_id=? AND s.split='TRAIN'
                ORDER BY s.id
                """, versionId);
        if (rows.isEmpty())
            throw new V2Exception(400,
                    "该版本没有训练集样本（按训练/验证/测试划分后 TRAIN 为空）。"
                            + "请在数据集页重新生成版本；样本很少时把验证/测试比例设为 0。",
                    "NO_TRAIN_SAMPLES");
        Path target = cached;
        try {
            if (Files.isDirectory(target)) clearDirectory(target);
            Files.createDirectories(target);
            Map<String, Integer> labels = new LinkedHashMap<>();
            int written = 0;
            java.util.Set<String> writers = new java.util.HashSet<>();
            for (Map<String, Object> row : rows) {
                String label = String.valueOf(row.get("label"));
                if (!label.matches("[0-9]{1,4}")) continue;
                String name = label + "_" + row.get("sample_id") + ".png";
                Path source;
                try {
                    source = collected.artifactPath(String.valueOf(row.get("artifact_path")));
                } catch (V2Exception missing) {
                    LOG.warn("Skip unreadable sample {} for version {}", row.get("sample_id"), versionId);
                    continue;
                }
                // 同盘优先硬链接：不复制字节，几万张也几乎是秒级
                try {
                    if (Files.exists(target.resolve(name))) Files.delete(target.resolve(name));
                    Files.createLink(target.resolve(name), source);
                } catch (IOException | UnsupportedOperationException linkFailed) {
                    Files.write(target.resolve(name), Files.readAllBytes(source));
                }
                labels.merge(label, 1, Integer::sum);
                writers.add(String.valueOf(row.get("writer_key")));
                written += 1;
            }
            if (written == 0) {
                // 一行都没写出来：删掉空目录，别留下"像导出成功"的残留让下次误判。
                try {
                    clearDirectory(target);
                    Files.deleteIfExists(target);
                } catch (IOException ignored) {
                    // 清理失败不影响错误语义
                }
                throw new V2Exception(400,
                        "该数据版本共 " + rows.size() + " 条训练样本，但没有任何可读图片（原图可能已被清理）。"
                                + "请重新导入样本后重建数据版本，或在训练向导里改选其它版本。",
                        "NO_TRAIN_SAMPLES");
            }
            Map<String, Object> manifest = new LinkedHashMap<>();
            manifest.put("versionId", versionId);
            manifest.put("count", written);
            manifest.put("labels", labels);
            manifest.put("writers", writers.size());
            Files.writeString(target.resolve("manifest.json"),
                    mapper.writeValueAsString(manifest) + "\n");
            writeManifest(target, versionId, rows.size(), written, labels, writers.size());
        return new Exported(target.toString(), written, labels, writers.size(), false);
        } catch (IOException error) {
            LOG.warn("Training data export failed ({})", error.getClass().getSimpleName());
            throw new V2Exception(503, "训练数据导出失败，请稍后重试", "STORAGE_UNAVAILABLE");
        }
    }
}
