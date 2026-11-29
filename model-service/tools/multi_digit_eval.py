"""多位识别合成评测：用 MNIST/EMNIST 测试集按训练同款渲染合成 1–4 位串，
走线上同一条切分+归一化+推理链路，输出逐位/整串/切分指标。

用途：模型激活前的 before/after 证据（配合 docs/多位数预览-接口与实测.md 的口径）。
合成串只反映"画板/照片模拟域"的多位能力，不能替代真实画板测评。

用法（在 model-service/ 下）：
  python -I tools/multi_digit_eval.py --samples 120
  python -I tools/multi_digit_eval.py --model-version w4-task-9-a1 --photo --samples 60
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

SCRIPT_ROOT = Path(__file__).resolve().parent.parent
if str(SCRIPT_ROOT) not in sys.path:
    sys.path.insert(0, str(SCRIPT_ROOT))

from services.inference_policy import AcceptancePolicy  # noqa: E402
from services.inference_registry import ModelRegistry  # noqa: E402
from services.multidigit import normalize_segment, segment_canvas, segments_of, top_guesses  # noqa: E402
from services.tta import TTA_VIEWS_3, TTA_VIEWS_5, tta_probabilities  # noqa: E402
from train_canvas_aug import canvas_style, photo_style, read_idx, read_labels  # noqa: E402

MAX_DIGITS = 4
CANVAS = 280


def compose_string(images: list[np.ndarray], rng) -> np.ndarray:
    """把若干单字渲染图缩放到同一画布上、间隔排开，返回白底黑字灰度图。

    字号取槽位的 55–75%（模拟在固定画板上写多位数字），贴完再加粗 1px，
    避免缩小后笔画过细。
    """
    canvas = np.full((CANVAS, CANVAS), 255, dtype=np.uint8)
    count = len(images)
    slot = CANVAS / count
    from PIL import Image
    for index, image in enumerate(images):
        ink = np.asarray(image) >= 128  # canvas_style/photo_style 输出：白字黑底
        if ink.mean() < 0.01:
            continue
        side = max(28, int(slot * rng.uniform(0.55, 0.75)))
        digit = Image.fromarray((ink * 255).astype(np.uint8)).resize(
            (side, side), Image.Resampling.LANCZOS)
        left = int(index * slot + (slot - side) / 2 + rng.integers(-3, 4))
        top = (CANVAS - side) // 2 + int(rng.integers(-6, 7))
        top = max(0, min(CANVAS - side, top))
        paste = np.asarray(digit) > 64
        region = canvas[top:top + side, left:left + side]
        region[paste] = 0
    # 加粗 1px：模拟画板笔画的连贯性，抵消缩小带来的变细
    thick = canvas < 200
    thick[1:, :] |= thick[:-1, :]
    thick[:-1, :] |= thick[1:, :]
    thick[:, 1:] |= thick[:, :-1]
    thick[:, :-1] |= thick[:, 1:]
    canvas[thick] = 0
    return canvas


def load_model(registry_path: Path, version: str | None):
    registry = ModelRegistry(registry_path, registry_path.parent, AcceptancePolicy(0.90, 0.85))
    view = registry.reload()
    models = view["models"]
    verified = [item for item in models if item.get("verified")]
    if version is None:
        if not verified:
            raise SystemExit(f"registry 里没有任何通过校验的模型（error={view.get('error')}）")
        version = verified[0]["modelVersion"]
    for item in verified:
        if item["modelVersion"] == version:
            service = registry.service(item["modelId"], item["modelVersion"], item["preprocessVersion"])
            return service, item
    raise SystemExit(f"registry 里没有通过校验的 {version}")


def segment_probabilities(service, mask: np.ndarray, ink: np.ndarray, segment, tta_views) -> list[float] | None:
    """单段推理：无 TTA 时走原路径；有 TTA 时先在像素空间多视角平均。"""
    if not tta_views:
        normalized = normalize_segment(mask, ink, segment)
        if normalized is None:
            return None
        return service.probabilities(normalized)
    canvas = segment_canvas(mask, ink, segment)
    if canvas is None:
        return None
    return tta_probabilities(service, canvas, views=tta_views)


def evaluate_once(service, gray: np.ndarray, labels: list[int], tta_views=None) -> dict | None:
    """对一张合成多位图跑线上链路：切分→归一化→逐位推理（可选 TTA）。"""
    try:
        segments, ink, mask = segments_of(gray)
    except ValueError:
        return None
    if len(segments) != len(labels):
        return {"segments": len(segments), "expected": len(labels), "failed": True}
    digits, ok = [], True
    for segment, label in zip(segments, labels):
        probabilities = segment_probabilities(service, mask, ink, segment, tta_views)
        if probabilities is None:
            ok = False
            continue
        digit, confidence, margin = top_guesses(probabilities)
        digits.append({"expected": label, "digit": digit,
                       "confidence": round(confidence, 6), "margin": round(margin, 6)})
    return {"segments": len(segments), "expected": len(labels), "failed": False,
            "digits": digits, "ok": ok}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples", type=int, default=120, help="每个位数的串数（默认 120）")
    parser.add_argument("--digits", default=",".join(str(n) for n in range(1, MAX_DIGITS + 1)),
                        help="要评测的位数，逗号分隔（默认 1,2,3,4）")
    parser.add_argument("--seed", type=int, default=20261129)
    parser.add_argument("--photo", action="store_true", help="用照片风格渲染（默认画板风格）")
    parser.add_argument("--tta", default="off", choices=["off", "rot3", "full5"],
                        help="逐字推理的多视角平均：off（默认）/ rot3（±3°）/ full5（±3° 加缩放）")
    parser.add_argument("--model-version", default=None, help="registry 版本号；默认第一个条目")
    parser.add_argument("--data-dir", default=str(SCRIPT_ROOT / "data" / "MNIST" / "raw"))
    parser.add_argument("--registry", default=str(SCRIPT_ROOT / "weights" / "registry.json"))
    args = parser.parse_args()

    data_dir = Path(args.data_dir)
    images = read_idx(data_dir / "t10k-images-idx3-ubyte", 2000)
    labels = read_labels(data_dir / "t10k-labels-idx1-ubyte", 2000)

    service, entry = load_model(Path(args.registry), args.model_version)
    print(f"model: {entry['modelId']} / {entry['modelVersion']} "
          f"({entry['preprocessVersion']}, sha {entry['sha256'][:12]}…)")
    style = photo_style if args.photo else canvas_style
    tta_views = {"off": None, "rot3": TTA_VIEWS_3, "full5": TTA_VIEWS_5}[args.tta]

    summary = {}
    all_confusions: dict[str, dict[str, int]] = {}
    try:
        digit_counts = [int(item) for item in str(args.digits).split(",") if item.strip()]
    except ValueError:
        raise SystemExit("--digits 需要形如 1,2,3")
    digit_counts = [n for n in digit_counts if 1 <= n <= MAX_DIGITS]
    if not digit_counts:
        raise SystemExit(f"--digits 只能是 1..{MAX_DIGITS}")
    for digits_count in digit_counts:
        rng = np.random.default_rng(args.seed + digits_count * 100)
        per_digit_total = per_digit_correct = 0
        strings_correct = segmented_ok = eval_count = 0
        confusions: dict[str, int] = {}
        for _ in range(args.samples):
            chosen = rng.choice(len(images), size=digits_count, replace=False)
            rendered = [style(images[i], rng) for i in chosen]
            gray = compose_string(rendered, rng)
            result = evaluate_once(service, gray, [int(labels[i]) for i in chosen], tta_views)
            if result is None or result.get("failed"):
                if result is not None:
                    segmented_ok += 0
                continue
            eval_count += 1
            if result["segments"] == digits_count:
                segmented_ok += 1
            digits = result["digits"]
            if len(digits) == digits_count and all(item["digit"] == item["expected"] for item in digits):
                strings_correct += 1
            for item in digits:
                per_digit_total += 1
                if item["digit"] == item["expected"]:
                    per_digit_correct += 1
                else:
                    # 记「真实→误判」，用于定位该往哪几对数字上补样本/加增广。
                    key = f"{item['expected']}->{item['digit']}"
                    confusions[key] = confusions.get(key, 0) + 1
        top = sorted(confusions.items(), key=lambda item: item[1], reverse=True)[:10]
        all_confusions[str(digits_count)] = dict(top)
        summary[str(digits_count)] = {
            "evaluated": eval_count,
            "segmentation_precision": round(segmented_ok / max(1, eval_count), 4),
            "per_digit_accuracy": round(per_digit_correct / max(1, per_digit_total), 4),
            "string_accuracy": round(strings_correct / max(1, eval_count), 4),
            "confusions": dict(top),
        }
        print(f"{digits_count} 位: {summary[str(digits_count)]}")

    print(json.dumps({"model": entry["modelVersion"], "photo": args.photo, "tta": args.tta,
                      "byDigits": summary},
                     ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
