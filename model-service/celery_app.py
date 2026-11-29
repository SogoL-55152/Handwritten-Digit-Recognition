"""训练任务队列（Celery + Redis）。

本地单 worker（solo 池）设计：一次只跑一个训练，顺序与重投行为可确定复现。

崩溃恢复的三层分工（互不重叠）：
- reaper（worker 内进程，租约 30s）：执行中崩溃的主恢复手段，秒级；
- broker visibility（默认 3600s，必须 > task_time_limit）：最后兜底，只在
  worker 整个进程被杀、reaper 也没机会重投时才用到；
- 后端 sweeper（QUEUED 超 3 分钟）：只处理"消息根本没被消费"的情况。

注意：visibility_timeout 必须明显大于 task_time_limit（默认 720s），
否则任何跑得比它久的训练都会被 broker 重新投递 = 白跑第二遍。
"""
from __future__ import annotations

import logging
import os
import sys
import time
import urllib.request
from pathlib import Path

from celery import Celery
from celery.signals import worker_init

TRAINING_QUEUE = "training"


def create_celery():
    broker = os.getenv("REDIS_URL", "redis://127.0.0.1:16379/0")
    app = Celery("hdr-training", broker=broker, backend=broker,
                 include=["training_tasks"])
    hard_timeout = int(os.getenv("TRAINING_HARD_TIMEOUT", "720"))
    # 默认取 task_time_limit 的 5 倍（>=3600），并保证永远大于硬超时。
    visibility = int(os.getenv("TRAINING_VISIBILITY_TIMEOUT", str(max(3600, hard_timeout * 5))))
    app.conf.update(
        task_default_queue=TRAINING_QUEUE,
        # 任务在完成（ack）之前被判失败时允许重投；崩溃重投依赖 visibility_timeout。
        task_acks_late=True,
        task_reject_on_worker_lost=True,
        # solo 池一次只取一个任务，让消费顺序与重投行为确定可断言。
        worker_prefetch_multiplier=1,
        broker_transport_options={"visibility_timeout": visibility},
        task_track_started=True,
        task_soft_time_limit=int(os.getenv("TRAINING_SOFT_TIMEOUT", "600")),
        task_time_limit=hard_timeout,
        result_expires=3600,
        broker_connection_retry_on_startup=True,
    )
    return app


def _worker_selfcheck():
    """worker 接单前自检：环境有效 + 后端可达，否则直接退出，避免带病接单。"""
    log = logging.getLogger("hdr-worker")
    problems = []

    token = os.getenv("MODEL_INTERNAL_TOKEN", "").strip()
    if not token:
        problems.append("MODEL_INTERNAL_TOKEN 为空")

    data_dir = os.getenv("TRAINING_DATA_DIR", "")
    if not data_dir:
        problems.append("TRAINING_DATA_DIR 未设置")
    else:
        data_path = Path(data_dir)
        if "\ufffd" in data_dir or "ë" in data_dir:
            problems.append(f"TRAINING_DATA_DIR 疑似编码损坏：{data_dir}")
        elif not (data_path / "train-images-idx3-ubyte").is_file():
            problems.append(f"TRAINING_DATA_DIR 下没有 MNIST 训练文件：{data_dir}")

    callback = os.getenv("TRAINING_CALLBACK_URL", "http://127.0.0.1:8080").rstrip("/")
    healthy = False
    for _ in range(5):
        try:
            with urllib.request.urlopen(f"{callback}/api/health", timeout=3) as response:
                healthy = response.status == 200
            if healthy:
                break
        except Exception as error:  # noqa: BLE001
            last = error
            time.sleep(2)
    if not healthy:
        problems.append(f"后端不可达：{callback}/api/health")

    if problems:
        for problem in problems:
            log.error("worker 自检失败：%s", problem)
        sys.stderr.flush()
        os._exit(1)


@worker_init.connect
def _on_worker_init(**_kwargs):
    _worker_selfcheck()


celery_app = create_celery()
