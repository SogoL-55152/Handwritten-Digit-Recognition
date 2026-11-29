"""归档 registry.json 里的旧训练产物，让注册表保持在服务端上限之内。

背景：每次训练成功都会向 weights/registry.json 追加一条 ``w4-task-<taskId>-a<attempt>``。
注册表条目数有上限（services/inference_registry.py 的 MAX_REGISTRY_ENTRIES），
超限后模型服务会把整份注册表判为非法（一个模型都加载不了），训练任务也会在
"登记模型"这一步失败。历史上这个上限是 64，第 65 次训练就踩到了。

这个工具只改 registry.json，不删任何文件（产物留在 weights/w4-train/ 下，随时可手工恢复）。

用法：
    python tools/prune_registry.py --keep 64 --dry-run
    python tools/prune_registry.py --keep 64
    python tools/prune_registry.py --keep 64 --input weights/registry.json --output weights/registry.json

注意：被移出的训练模型会变成"不在注册表中"（t_v2_model 里的历史行仍在，但无法再激活）。
确认这些历史训练结果不再需要后再执行。
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
import sys

SCRIPT_ROOT = Path(__file__).resolve().parent.parent
if str(SCRIPT_ROOT) not in sys.path:
    sys.path.insert(0, str(SCRIPT_ROOT))

from services.inference_registry import MAX_REGISTRY_ENTRIES, parse_registry  # noqa: E402

TRAINING_VERSION = re.compile(r"^w4-task-(\d+)-a\d+$")


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--input", type=Path, default=SCRIPT_ROOT / "weights" / "registry.json")
    parser.add_argument("--output", type=Path, default=None)
    parser.add_argument("--keep", type=int, default=64,
                        help="保留最近的 N 个训练版本（默认 64）；非训练条目永不删除")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)

    output = args.output or args.input
    document = json.loads(args.input.read_text(encoding="utf-8"))
    models = document.get("models", [])

    training = [entry for entry in models if TRAINING_VERSION.match(str(entry.get("version", "")))]
    others = [entry for entry in models if not TRAINING_VERSION.match(str(entry.get("version", "")))]
    training.sort(key=lambda entry: int(TRAINING_VERSION.match(entry["version"]).group(1)))

    keep = max(0, args.keep)
    dropped = training[:-keep] if keep else training
    kept = training[-keep:] if keep else []
    remaining = others + kept

    print(f"输入     : {args.input}（{len(models)} 条：训练 {len(training)} / 其它 {len(others)}）")
    print(f"保留训练 : {len(kept)} 条（上限 {MAX_REGISTRY_ENTRIES}）")
    print(f"移出训练 : {len(dropped)} 条")
    for entry in dropped:
        print(f"  - {entry['version']}  {entry['artifact']}")
    if len(remaining) > MAX_REGISTRY_ENTRIES:
        print(f"警告：输出仍有 {len(remaining)} 条，超过上限 {MAX_REGISTRY_ENTRIES}；"
              f"请调小 --keep 或手工清理非训练条目。")
    if args.dry_run:
        print("dry-run：未写入")
        return 0
    if len(remaining) == 0:
        raise SystemExit("拒绝写出空注册表")

    body = {"models": remaining}
    parse_registry(body)  # 写之前先按服务端规则校验一遍
    temporary = output.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(body, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(output)
    print(f"已写入   : {output}（{len(remaining)} 条）")
    print("提示：模型服务需要重启或调用 POST /internal/v2/models/reload 才能读到新注册表。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
