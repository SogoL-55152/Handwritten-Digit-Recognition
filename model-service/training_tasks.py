"""训练任务实现：渲染训练集 → 训练 → 计算摘要 → 写注册表 → 回调 Java。

设计约束：
- 产物目录按 attempt 隔离，崩溃重投不会踩上一次的残留；成功后把校验过的
  checkpoint 落到稳定的 artifact 路径，并登记注册表条目。
- 指标与状态通过回调写回 Java（数据库是唯一事实来源），Python 不直接连 MySQL。
- 训练输入复用线上 canvas_input（见 train_canvas_aug），保证训练与线上同源。
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
from pathlib import Path
import shutil
import sys
import threading
import time
import urllib.error
import urllib.request

from celery.exceptions import SoftTimeLimitExceeded
from celery.signals import worker_ready

from celery_app import TRAINING_QUEUE, celery_app

LEASE_SECONDS = int(os.getenv("TRAINING_LEASE_SECONDS", "30"))
REAPER_INTERVAL = float(os.getenv("TRAINING_REAPER_INTERVAL", "5"))
ACTIVE_SET = "training:active"
WORKER_HEARTBEAT = "training:worker:heartbeat"
WORKER_HEARTBEAT_TTL = 15

# 一条逻辑任务最多被真正执行几次（broker 重投、reaper 重投都算）。超过即终局失败。
MAX_ATTEMPTS = int(os.getenv("TRAINING_MAX_ATTEMPTS", "2"))
# 执行互斥闸门：同一 task_id 同时只允许一个执行体；重复投递被丢弃而不是再训一遍。
LOCK_TTL = int(os.getenv("TRAINING_LOCK_SECONDS", str(LEASE_SECONDS)))
# 完成标记：终局后 24 小时内拒绝该 task_id 的任何再次投递（迟到消息不会重跑训练）。
DONE_TTL = 24 * 3600
# 终局错误：重试不会变好，必须直接失败并清理，绝不让 reaper/broker 再投。
TERMINAL_CATEGORIES = {
    "NO_TRAIN_SAMPLES",
    "MODEL_PREPROCESS_MISMATCH",
    "DATASET_VERSION_NOT_FOUND",
    "TRAINING_VALIDATION",
    "VALIDATION",
    "TIMEOUT",
    "RETRY_EXHAUSTED",
}


def _redis():
    import redis
    return redis.Redis.from_url(os.getenv("REDIS_URL", "redis://127.0.0.1:16379/0"))

SCRIPT_ROOT = Path(__file__).resolve().parent
if str(SCRIPT_ROOT) not in sys.path:
    sys.path.insert(0, str(SCRIPT_ROOT))

from services.inference_manifest import BASELINE  # noqa: E402
from services.inference_registry import MAX_REGISTRY_ENTRIES  # noqa: E402
from train_canvas_aug import CanvasAugConfig, read_idx, read_labels, run  # noqa: E402

logger = logging.getLogger(__name__)

MAX_TASK_ID = 64


class TerminalError(RuntimeError):
    """不可恢复的训练错误：带错误分类，调用方据此直接失败并清理，不再重试。"""

    def __init__(self, message, category):
        super().__init__(message)
        self.category = category or "TRAINING_FAILED"


def weights_dir():
    return Path(os.getenv("WEIGHTS_DIR", SCRIPT_ROOT / "weights"))


def data_root():
    return Path(os.getenv("TRAINING_DATA_DIR", SCRIPT_ROOT / "data" / "MNIST" / "raw"))


def emnist_zip():
    value = os.getenv("TRAINING_EMNIST_ZIP", "")
    return Path(value) if value else None


def callback_base():
    return os.getenv("TRAINING_CALLBACK_URL", "http://127.0.0.1:8080")


def notify(task_id, payload):
    """把状态/指标写回 Java。回调失败要显式抛出：宁可任务失败，也不静默丢结果。"""
    token = os.getenv("MODEL_INTERNAL_TOKEN", "")
    if not token.strip():
        raise RuntimeError("MODEL_INTERNAL_TOKEN is not configured")
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    last_error = None
    for delay in (0, 2, 5, 10):
        if delay:
            time.sleep(delay)
        request = urllib.request.Request(
            f"{callback_base()}/internal/v2/training/{task_id}/state", data=body, method="POST",
            headers={"Content-Type": "application/json", "X-HDR-Internal-Token": token})
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                if response.status != 200:
                    raise RuntimeError(f"callback rejected with {response.status}")
            return
        except urllib.error.HTTPError as error:
            detail = error.read().decode("utf-8", errors="replace")[:200]
            raise RuntimeError(f"callback failed: {error.code} {detail}") from error
        except Exception as error:  # noqa: BLE001 - 网络类错误重试
            last_error = error
    raise last_error if last_error else RuntimeError("callback failed")


_progress_sent = {}


def notify_progress(task_id, percent):
    """准备阶段进度：尽力而为，失败不影响训练。"""
    try:
        value = int(max(0, min(100, percent)))
        if value <= _progress_sent.get(str(task_id), -1):
            return
        _progress_sent[str(task_id)] = value
        token = os.getenv("MODEL_INTERNAL_TOKEN", "")
        if not token.strip():
            return
        body = json.dumps({"progress": value}).encode("utf-8")
        request = urllib.request.Request(
            f"{callback_base()}/internal/v2/training/{task_id}/progress", data=body, method="POST",
            headers={"Content-Type": "application/json", "X-HDR-Internal-Token": token})
        with urllib.request.urlopen(request, timeout=5) as response:
            response.read()
    except Exception:
        pass


def _lock_key(task_id):
    return f"training:lock:{task_id}"


def _done_key(task_id):
    return f"training:done:{task_id}"


def _result_key(task_id):
    return f"training:result:{task_id}"


def _mark_done(task_id):
    """标记终局：24 小时内同一 task_id 的任何再次投递都会被跳过，不会重跑训练。"""
    try:
        _redis().set(_done_key(task_id), "1", ex=DONE_TTL)
    except Exception:  # noqa: BLE001 - 标记失败不应掩盖真实结果
        logger.warning("training %s: 写完成标记失败", task_id)


def _digest(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest(), path.stat().st_size


def _publish_registry(version, artifact_relative, sha256, size_bytes):
    """把新模型追加进 registry.json（原子替换），并返回重载后的注册表视图。

    护栏：同名版本如果已登记过**不同的产物摘要**，直接拒绝，绝不覆盖。
    训练产物版本号形如 w4-task-<taskId>-a<attempt>，而发布基线也用过
    w4-task-8-a1 这种名字；早期实现会静默把已发布的基线权重换成新训的模型，
    数据库摘要与注册表随之不一致（现场表现为模型 verified=false、无法再激活）。
    """
    path = Path(os.getenv("MODEL_REGISTRY_PATH", weights_dir() / "registry.json"))
    document = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {"models": []}
    existing = next((entry for entry in document.get("models", []) if entry.get("version") == version), None)
    if existing is not None and existing.get("sha256") != sha256:
        raise ValueError(
            "模型版本 %s 已登记为其它产物（sha256 %s…），训练结果不会覆盖已发布模型；"
            "请检查版本号是否与发布基线冲突" % (version, str(existing.get("sha256"))[:12]))
    models = [entry for entry in document.get("models", []) if entry.get("version") != version]
    models.append({"modelId": BASELINE.model_id, "version": version,
                   "preprocessVersion": BASELINE.preprocess_version,
                   "artifact": artifact_relative, "sha256": sha256, "sizeBytes": size_bytes})
    if len(models) > MAX_REGISTRY_ENTRIES:
        # 绝不写出一份模型服务读不动的注册表：那会让"训练成功"变成"登记 500 / 任务失败"。
        raise ValueError(
            "模型注册表已达上限 %d 条，训练结果无法登记；请先运行 "
            "model-service/tools/prune_registry.py --keep 64 归档旧的训练产物后重新提交"
            % MAX_REGISTRY_ENTRIES)
    temporary = path.with_suffix(".json.tmp")
    temporary.write_text(json.dumps({"models": models}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(path)


def _resolve_init(version):
    """把"从哪个模型版本微调"解析成本地权重路径：只信 registry.json 里通过摘要校验的条目。"""
    if not version:
        return None
    path = Path(os.getenv("MODEL_REGISTRY_PATH", weights_dir() / "registry.json"))
    document = json.loads(path.read_text(encoding="utf-8"))
    for entry in document.get("models", []):
        if entry.get("version") != version:
            continue
        if entry.get("preprocessVersion") != BASELINE.preprocess_version:
            raise ValueError("初始化模型的预处理版本与当前流水线不一致")
        artifact = weights_dir() / entry["artifact"]
        if not artifact.is_file():
            raise ValueError("初始化模型的权重文件不存在")
        digest, size = _digest(artifact)
        if digest != entry["sha256"] or size != entry["sizeBytes"]:
            raise ValueError("初始化模型的权重摘要与注册表不一致")
        return artifact
    raise ValueError("初始化模型未在服务端注册表中登记")


class _RedisLog:
    """把训练脚本的 stdout 同时写到 Redis（training:log:<id> 环形缓冲）。"""

    def __init__(self, task_id: str, limit: int = 2000):
        import redis

        self.task_id = task_id
        self.limit = limit
        self.buffer = ""
        try:
            self.client = redis.Redis.from_url(os.getenv("REDIS_URL", "redis://127.0.0.1:16379/0"))
        except Exception:  # noqa: BLE001 - 没有 Redis 时只丢日志，不影响训练
            self.client = None

    def write(self, text: str) -> None:
        self.buffer += text
        while "\n" in self.buffer:
            line, self.buffer = self.buffer.split("\n", 1)
            self._push(line)

    def flush(self) -> None:
        if self.buffer:
            self._push(self.buffer)
            self.buffer = ""

    def _push(self, line: str) -> None:
        if self.client is None:
            return
        try:
            key = f"training:log:{self.task_id}"
            self.client.lpush(key, line[:500])
            self.client.ltrim(key, 0, self.limit - 1)
            self.client.expire(key, 7 * 24 * 3600)
        except Exception:  # noqa: BLE001
            pass


class _Tee:
    """同时写到原始 stdout 和 Redis。"""

    def __init__(self, primary, sink):
        self.primary = primary
        self.sink = sink

    def write(self, text):
        self.primary.write(text)
        self.sink.write(text)

    def flush(self):
        self.primary.flush()
        self.sink.flush()


def train_one(task_id, attempt, params, timings=None):
    epochs = int(params["epochs"])
    samples = int(params["samples"])
    config = CanvasAugConfig(epochs=epochs, samples=samples, batch=int(params["batchSize"]),
                             learning_rate=float(params["learningRate"]), seed=int(params["seed"]),
                             photo_ratio=float(params["photoRatio"]))
    root = weights_dir() / "w4-train" / task_id
    attempt_dir = root / f"a{attempt}"
    if attempt_dir.exists():
        shutil.rmtree(attempt_dir)
    timings = timings if timings is not None else {}

    def report_epoch(epoch_metrics):
        # 每轮实时回写：Java 落库并通过 SSE 推给前端画曲线。
        notify(task_id, {"state": "RUNNING", "attempt": attempt, "metrics": epoch_metrics})

    data_dir = params.get("dataDir")
    if not data_dir and params.get("datasetVersionId"):
        prepared = _prepare_data(task_id, timings)
        data_dir = prepared.get("dataDir") or None
        logger.info("prepared data for %s: %s", task_id, data_dir)
    extra_dir = Path(data_dir) if data_dir else None
    import contextlib
    import sys

    log_sink = _RedisLog(task_id)
    with contextlib.redirect_stdout(_Tee(sys.stdout, log_sink)):
        metrics = run(config, data_root(), attempt_dir, init=_resolve_init(params.get("initFrom")),
                      threads=int(os.getenv("TRAINING_THREADS", "2")),
                      emnist_zip=emnist_zip() if params.get("useEmnist") else None,
                      on_epoch=report_epoch, extra_dir=extra_dir,
                      early_stop=bool(params.get("earlyStop")), patience=int(params.get("patience") or 3),
                      trainable_layers=params.get("trainableLayers"), aug=params.get("aug"),
                      domain_simulation=bool(params.get("domainSimulation", True)),
                      on_progress=lambda stage, done, total: notify_progress(
                          task_id, int(done * (85 if stage == "train" else 15) / max(1, total))
                          + (0 if stage == "train" else 85)))
    log_sink.flush()
    publish_started = time.monotonic()
    stable = root / "checkpoint.pt"
    shutil.copyfile(attempt_dir / "checkpoint.pt", stable)
    sha256, size_bytes = _digest(stable)
    if sha256 != _digest(attempt_dir / "checkpoint.pt")[0]:
        raise RuntimeError("artifact copy digest mismatch")
    version = f"w4-task-{task_id}-a{attempt}"
    relative = f"w4-train/{task_id}/checkpoint.pt"
    _publish_registry(version, relative, sha256, size_bytes)
    run_timings = dict(metrics.get("timings") or {})
    run_timings["publishMs"] = int(round((time.monotonic() - publish_started) * 1000)) \
        + int(run_timings.get("saveMs") or 0)
    run_timings.setdefault("prepareMs", int(timings.get("prepareMs") or 0))
    run_timings["prepareCacheHit"] = bool(timings.get("prepareCacheHit"))
    metrics["timings"] = run_timings
    timings.update(run_timings)
    return {"metrics": metrics, "version": version, "artifact": relative,
            "sha256": sha256, "sizeBytes": size_bytes}


def next_attempt(task_id):
    """投递次数以 Redis 原子计数为准：崩溃重投后仍是同一条消息，request.retries 不会自增。"""
    import redis
    client = redis.Redis.from_url(os.getenv("REDIS_URL", "redis://127.0.0.1:16379/0"))
    key = f"training:attempt:{task_id}"
    attempt = int(client.incr(key))
    client.expire(key, 24 * 3600)
    return max(1, attempt)


@celery_app.task(bind=True, name="hdr.train", acks_late=True, max_retries=1)
def train_task(self, task_id, params):
    """执行一条训练任务。

    三道闸门保证"一条提交只训一次"：
    1. done 标记：已经到终局的任务，迟到的重复消息直接丢弃；
    2. 互斥锁：同一 task_id 同时只允许一个执行体，重复投递不执行任何训练；
    3. 次数上限：真正的崩溃重投最多 MAX_ATTEMPTS 次，超过即 RETRY_EXHAUSTED。
    """
    client = _redis()
    if client.exists(_done_key(task_id)):
        logger.info("training %s skip duplicate delivery (already finished)", task_id)
        return {"taskId": task_id, "skipped": "done"}
    if not client.set(_lock_key(task_id), "1", nx=True, ex=LOCK_TTL):
        logger.warning("training %s skip duplicate delivery (another execution holds the lock)", task_id)
        return {"taskId": task_id, "skipped": "locked"}

    started = time.monotonic()
    attempt = next_attempt(task_id)
    logger.info("training %s attempt %s", task_id, attempt)
    finished = False
    try:
        if attempt > MAX_ATTEMPTS:
            logger.error("training %s exhausted %s attempts", task_id, MAX_ATTEMPTS)
            notify(task_id, {"state": "FAILED", "attempt": attempt - 1, "errorCategory": "RETRY_EXHAUSTED",
                             "errorMessage": "任务多次执行仍未完成（worker 反复重启？），请查看训练 worker 日志后重新提交"})
            finished = True
            return {"taskId": task_id, "exhausted": True}

        cached_result = client.get(_result_key(task_id))
        if cached_result:
            # 上次已经算完但成功回调没送达：只补发结果，绝不重训。
            result = json.loads(cached_result)
            notify(task_id, {"state": "SUCCEEDED", "attempt": attempt, "modelVersion": result["version"],
                             "artifact": result["artifact"], "sha256": result["sha256"],
                             "sizeBytes": result["sizeBytes"], "metrics": result["metrics"]})
            logger.info("training %s resent cached result (no retrain)", task_id)
            finished = True
            return {"taskId": task_id, "version": result["version"], "sha256": result["sha256"]}

        timings = {"prepareMs": 0, "renderMs": 0, "trainMs": 0, "evalMs": 0,
                   "publishMs": 0, "saveMs": 0, "totalMs": 0}
        # 租约先建立再上报 RUNNING：上报期间（含重试）也必须持有租约，否则 reaper 会把正在跑的任务重投。
        with _Heartbeat(task_id):
            _notify_running(task_id, attempt)
            result, failure = _run_training(task_id, attempt, params, timings)
        if failure is not None:
            # 已经把 FAILED 回写了，重跑没有意义；交给 finally 清理并标终局。
            finished = True
            attempt_done = result if isinstance(result, int) else attempt
            timings["totalMs"] = int(round((time.monotonic() - started) * 1000))
            _log_timings(task_id, attempt_done, timings)
            raise failure
        timings["totalMs"] = int(round((time.monotonic() - started) * 1000))
        _log_timings(task_id, attempt, timings)
        payload = {"state": "SUCCEEDED", "attempt": attempt, "modelVersion": result["version"],
                   "artifact": result["artifact"], "sha256": result["sha256"],
                   "sizeBytes": result["sizeBytes"], "metrics": result["metrics"]}
        client.set(_result_key(task_id), json.dumps(
            {"version": result["version"], "artifact": result["artifact"], "sha256": result["sha256"],
             "sizeBytes": result["sizeBytes"], "metrics": result["metrics"]}, ensure_ascii=False),
            ex=24 * 3600)
        notify(task_id, payload)
        finished = True
        return {"taskId": task_id, "version": result["version"], "sha256": result["sha256"]}
    finally:
        if finished:
            _mark_done(task_id)
            _finish(task_id)
        else:
            # 非终局（例如后端不可达）：只放锁，保留 active/lease，让 reaper 按次数上限再试。
            client.delete(_lock_key(task_id))


def _log_timings(task_id, attempt, timings):
    """五段耗时落一行日志（grep 用），与 metrics.timings 同源。"""
    logger.info(
        "train.phase task=%s attempt=%s prepareMs=%s renderMs=%s trainMs=%s evalMs=%s publishMs=%s totalMs=%s",
        task_id, attempt, timings.get("prepareMs", 0), timings.get("renderMs", 0),
        timings.get("trainMs", 0), timings.get("evalMs", 0), timings.get("publishMs", 0),
        timings.get("totalMs", 0))


def _finish(task_id):
    client = _redis()
    client.delete(_lease_key(task_id))
    client.delete(f"training:requeue:{task_id}")
    client.delete(_lock_key(task_id))
    client.srem(ACTIVE_SET, task_id)
    client.delete(f"training:payload:{task_id}")


def _notify_running(task_id, attempt):
    """在租约覆盖内上报 RUNNING：不再用 self.retry 裸等（那会让租约空窗被 reaper 重投）。"""
    last_error = None
    for delay in (0, 20, 20, 20):
        if delay:
            time.sleep(delay)
        try:
            notify(task_id, {"state": "RUNNING", "attempt": attempt})
            return
        except Exception as error:  # noqa: BLE001 - 后端重启期间需要等得久一点
            last_error = error
            logger.warning("training %s: 无法上报 RUNNING，%ss 后重试：%s", task_id, delay, error)
    raise RuntimeError(f"无法上报 RUNNING：{last_error}")


def _prepare_error(response):
    """解析后端 prepare 的错误体，返回 (category, 可操作文案)。"""
    category, message = "", ""
    try:
        body = response.json()
    except ValueError:
        body = {}
    if isinstance(body, dict):
        data = body.get("data")
        if isinstance(data, dict):
            category = str(data.get("category") or "")
        message = str(body.get("message") or "").strip()
    if not message:
        try:
            message = response.text[:200]
        except Exception:  # noqa: BLE001
            message = ""
    return category, message


def _prepare_data(task_id, timings=None):
    """向 Java 侧取数：后端按需导出数据版本并返回目录（幂等，有缓存直接复用）。"""
    import requests

    started = time.monotonic()
    response = requests.post(f"{callback_base()}/internal/v2/training/{task_id}/prepare",
                             headers={"X-HDR-Internal-Token": os.getenv("MODEL_INTERNAL_TOKEN", "")},
                             timeout=1800)
    if timings is not None:
        timings["prepareMs"] = int(round((time.monotonic() - started) * 1000))
        try:
            body = response.json()
            data = body.get("data") if isinstance(body, dict) else None
            timings["prepareCacheHit"] = bool(data.get("cacheHit")) if isinstance(data, dict) else False
        except ValueError:
            timings["prepareCacheHit"] = False
    if response.status_code != 200:
        category, message = _prepare_error(response)
        if category in TERMINAL_CATEGORIES:
            # 不可恢复：直接终局失败，绝不重试。
            raise TerminalError(message or "训练数据不可用", category)
        raise RuntimeError(f"prepare failed: {response.status_code} {message}")
    body = response.json()
    return body.get("data") or {}


def _run_training(task_id, attempt, params, timings=None):
    try:
        result = train_one(task_id, attempt, params, timings)
    except SoftTimeLimitExceeded:
        notify(task_id, {"state": "FAILED", "attempt": attempt, "errorCategory": "TIMEOUT",
                         "errorMessage": "训练超时（超过硬超时），请减少样本或 epoch"})
        return attempt, SoftTimeLimitExceeded()
    except TerminalError as error:
        logger.warning("training %s failed terminal (%s)", task_id, error.category)
        notify(task_id, {"state": "FAILED", "attempt": attempt, "errorCategory": error.category,
                         "errorMessage": str(error)[:255]})
        return attempt, error
    except Exception as error:  # noqa: BLE001 - 需要把可读原因回写而不是吞掉
        logger.warning("training %s failed (%s)", task_id, type(error).__name__)
        notify(task_id, {"state": "FAILED", "attempt": attempt, "errorCategory": type(error).__name__,
                         "errorMessage": str(error)[:255]})
        return attempt, error
    return result, None



def enqueue(task_id, params):
    """入队前把参数快照留在 Redis，供租约超时后的重投使用。"""
    client = _redis()
    client.set(f"training:payload:{task_id}", json.dumps(params), ex=24 * 3600)
    client.sadd(ACTIVE_SET, task_id)
    return train_task.apply_async(args=[task_id, params], queue=TRAINING_QUEUE)


def _lease_key(task_id):
    return f"training:lease:{task_id}"


class _Heartbeat:
    """任务运行期间续租；worker 硬崩溃后心跳停止，租约过期即可判定需要重投。"""

    def __init__(self, task_id):
        self.task_id = task_id
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True, name=f"lease-{task_id}")

    def _run(self):
        client = _redis()
        while not self._stop.wait(LEASE_SECONDS / 3):
            try:
                client.expire(_lease_key(self.task_id), LEASE_SECONDS)
                # 互斥锁跟着续期：训练 >LOCK_TTL 的长时间任务也不会被重复投递插进来。
                client.expire(_lock_key(self.task_id), max(LOCK_TTL, LEASE_SECONDS))
            except Exception:  # noqa: BLE001 - 续租失败不应中断训练
                pass

    def __enter__(self):
        _redis().set(_lease_key(self.task_id), "1", ex=LEASE_SECONDS)
        self._thread.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        self._thread.join(timeout=5)


def reap_once():
    """把"活跃集合里存在但租约已过期"的任务重新入队；返回本次重投的任务 ID。"""
    client = _redis()
    requeued = []
    for raw in client.smembers(ACTIVE_SET):
        task_id = raw.decode() if isinstance(raw, bytes) else str(raw)
        if client.exists(_done_key(task_id)):
            client.srem(ACTIVE_SET, task_id)
            continue
        if client.exists(_lease_key(task_id)):
            continue
        payload_raw = client.get(f"training:payload:{task_id}")
        if not payload_raw:
            client.srem(ACTIVE_SET, task_id)
            continue
        # 用 NX 抢一个短锁，避免多个 worker 同时重投同一任务。
        if not client.set(f"training:requeue:{task_id}", "1", nx=True, ex=LEASE_SECONDS):
            continue
        params = json.loads(payload_raw)
        train_task.apply_async(args=[task_id, params], queue=TRAINING_QUEUE)
        requeued.append(task_id)
        logger.warning("training %s re-enqueued after lease expiry", task_id)
    return requeued


WORKER_READY = "training:worker:ready"
_prewarm_done = threading.Event()


def _prewarm():
    """worker 启动即预热：把首次接单要付的固定开销提前到"没有用户等待"的时候。

    实测（本机）：torch import 1.42s、MNIST read_idx 10k 0.02s、模型构建 <50ms。
    所以这里值得预热的只有重模块导入与模型构建；渲染是真实计算，预热不了。
    """
    started = time.monotonic()
    # 只做"导入 + 解析"这类无副作用的热身：绝不能在预热线程里跑前向/设线程数，
    # 否则 torch 的计算线程池会按预热线程的配置先建好，训练阶段明显变慢
    # （实测 10k×1 epoch：2.3s → 3.5s）。
    import torch  # noqa: F401 - 预加载重依赖
    from models.cnn import DigitCNN  # noqa: F401
    data_dir = data_root()
    read_idx(data_dir / "train-images-idx3-ubyte", 64)
    read_labels(data_dir / "train-labels-idx1-ubyte", 64)
    elapsed = int(round((time.monotonic() - started) * 1000))
    _redis().set(WORKER_READY, "1", ex=3600)
    _prewarm_done.set()
    logger.info("train.phase worker-prewarm ms=%s", elapsed)


@worker_ready.connect
def _start_reaper(sender, **_):
    """只在 worker 进程里起 reaper；API 进程不承担重投职责。"""
    def warm():
        try:
            _prewarm()
        except Exception as error:  # noqa: BLE001 - 预热失败不影响接单
            logger.warning("worker 预热失败：%s", error)

    threading.Thread(target=warm, daemon=True, name="training-prewarm").start()

    def loop():
        while True:
            try:
                # 心跳：平台状态页据此判断训练 worker 是否在线（15 秒未刷新即视为离线）。
                client = _redis()
                client.set(WORKER_HEARTBEAT, "1", ex=WORKER_HEARTBEAT_TTL)
                # ready 只在预热完成后置位，并跟着心跳一起续期：进程死了两个键一起消失。
                if _prewarm_done.is_set():
                    client.expire(WORKER_READY, 3600)
            except Exception:  # noqa: BLE001
                pass
            try:
                reap_once()
            except Exception:  # noqa: BLE001 - reaper 自身不能把 worker 拖死
                logger.warning("reaper tick failed")
            time.sleep(REAPER_INTERVAL)
    threading.Thread(target=loop, daemon=True, name="training-reaper").start()
