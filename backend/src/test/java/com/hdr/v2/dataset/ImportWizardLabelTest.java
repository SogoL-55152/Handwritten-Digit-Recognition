package com.hdr.v2.dataset;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

/**
 * 导入标签口径：「选择文件夹」与「上传 zip」共用同一套解析——
 * 先取文件名中的一位独立数字，取不到再退回首段 0–9 目录名。
 * 这块最容易出错：判错了会把样本静默归到别的数字下。
 */
class ImportWizardLabelTest {

    @Test
    void fileNameDigitIsTakenWhenItStandsAlone() {
        assertEquals(7, ImportWizardService.digitFromFileName("7.png"));
        assertEquals(3, ImportWizardService.digitFromFileName("3_001.png"));
        assertEquals(7, ImportWizardService.digitFromFileName("img7.png"));
        assertEquals(3, ImportWizardService.digitFromFileName("20240101_3.png"));
        assertEquals(4, ImportWizardService.digitFromFileName("digit-4-01.png"));
        // 多位数里孤立的那一位才算数：10_3 取 3，不取 1
        assertEquals(3, ImportWizardService.digitFromFileName("10_3.png"));
    }

    @Test
    void connectedDigitsDoNotCount() {
        assertNull(ImportWizardService.digitFromFileName("07.png"));
        assertNull(ImportWizardService.digitFromFileName("0012.png"));
        assertNull(ImportWizardService.digitFromFileName("sample10.png"));
        assertNull(ImportWizardService.digitFromFileName("abc.png"));
        assertNull(ImportWizardService.digitFromFileName(""));
        assertNull(ImportWizardService.digitFromFileName(null));
    }

    @Test
    void folderSegmentMustBeASingleDigit() {
        assertEquals(3, ImportWizardService.digitFromFolder("3/001.png"));
        assertEquals(0, ImportWizardService.digitFromFolder("0/a/b.png"));
        assertNull(ImportWizardService.digitFromFolder("10/x.png"));
        assertNull(ImportWizardService.digitFromFolder("abc/x.png"));
        assertNull(ImportWizardService.digitFromFolder("x.png"));
        assertNull(ImportWizardService.digitFromFolder(""));
    }

    @Test
    void fileNameWinsOverFolder() {
        // 文件名能给出一位数字时以文件名为准：目录 3、文件名 4.png → 4
        assertEquals(4, ImportWizardService.labelFromPath("4.png", "3/4.png"));
        assertEquals(5, ImportWizardService.labelFromPath("5_001.png", "3/5_001.png"));
        // 文件名是连写数字（04.png）按规则取不到标签 → 退回目录 3
        assertEquals(3, ImportWizardService.labelFromPath("04.png", "3/04.png"));
    }

    @Test
    void folderIsTheFallbackWhenFileNameHasNoDigit() {
        assertEquals(3, ImportWizardService.labelFromPath("photo.png", "3/photo.png"));
        assertEquals(3, ImportWizardService.labelFromPath("001.png", "3/001.png"));
    }

    @Test
    void nonDigitFolderIsRescuedByFileNameAndSkippedOtherwise() {
        // 目录名不是 0–9，但文件名里有标签 → 采纳文件名
        assertEquals(5, ImportWizardService.labelFromPath("5_001.png", "misc/5_001.png"));
        // 两边都没有 → 跳过
        assertNull(ImportWizardService.labelFromPath("abc.png", "misc/abc.png"));
    }
}
