"""逐字推理的 TTA（test-time augmentation）：多视角 softmax 平均后再取 argmax。

设计约束：
- 只作用在推理端，训练分布、`preprocess_version`、模型产物都不变，历史模型照常可用；
- 变换发生在归一化之前的 28×28 像素空间，走与线上完全相同的 `normalize_canvas`；
- 视角幅度刻意小于训练增广（`rotate=0.3` 对应 ±6°），避免把模型推出训练分布。

用法：
    probs = tta_probabilities(service, canvas28)              # 默认 3 视角
    probs = tta_probabilities(service, canvas28, views=TTA_VIEWS_5)
"""
from __future__ import annotations

import numpy as np
from PIL import Image

from services.multidigit import normalize_canvas

# (旋转角度, 缩放比例)；1.0 表示不缩放。缩放在 28×28 中心对齐，超出部分裁掉、不足补黑。
TTA_VIEWS_3 = ((0.0, 1.0), (-3.0, 1.0), (3.0, 1.0))
TTA_VIEWS_5 = ((0.0, 1.0), (-3.0, 1.0), (3.0, 1.0), (0.0, 0.92), (0.0, 1.08))


def warp_canvas(canvas: np.ndarray, angle: float = 0.0, scale: float = 1.0) -> np.ndarray:
    """对 28×28 画布做轻微旋转/缩放，保持尺寸不变（中心对齐、超界裁剪、背景补 0）。"""
    image = Image.fromarray(np.asarray(canvas, dtype=np.uint8), mode="L")
    if angle:
        image = image.rotate(float(angle), resample=Image.Resampling.BICUBIC, fillcolor=0)
    if scale != 1.0:
        width, height = image.size
        target = (max(1, round(width * scale)), max(1, round(height * scale)))
        resized = image.resize(target, Image.Resampling.LANCZOS)
        canvas28 = Image.new("L", (width, height), 0)
        # 负数偏移等价于居中裁剪，PIL 的 paste 会自动裁掉越界部分。
        canvas28.paste(resized, ((width - target[0]) // 2, (height - target[1]) // 2))
        image = canvas28
    return np.asarray(image, dtype=np.uint8)


def tta_probabilities(service, canvas: np.ndarray, views=TTA_VIEWS_3) -> list[float]:
    """多个视角各跑一次前向，softmax 取平均；返回长度为 10 的概率列表。"""
    if not views:
        raise ValueError("views 不能为空")
    total = None
    for angle, scale in views:
        normalized = normalize_canvas(warp_canvas(canvas, angle, scale))
        probabilities = np.asarray(service.probabilities(normalized), dtype=np.float64)
        total = probabilities if total is None else total + probabilities
    return (total / len(views)).tolist()
