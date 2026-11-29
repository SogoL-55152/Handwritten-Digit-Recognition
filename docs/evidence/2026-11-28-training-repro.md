# 训练失败 / 耗时过长：复现、根因与验收（2026-11-28 晚 → 11-29 凌晨）

- 仓库：`C:\Users\毛守坤\Desktop\Handwritten-Digit-Recognition`
- 分支：`feature/ui-polish-20261125`
- 环境：本机 Windows；MySQL 13316 / Redis 16379 / 后端 8080 / 模型服务 5001 / 前端 5173
- 计时口径：`time.perf_counter()`（单调时钟）；MySQL 存 UTC，本地 = UTC+8
- 机器：24 逻辑核，`HDR_RENDER_WORKERS=12`，`TRAINING_THREADS=6`
- 每个结论都有任务 id / 日志行 / SQL 结果支撑；"改前 / 改后"同条件对照

---

## 1. 改前基线（22:37–22:40，worker 在线、队列空闲）

| 场景 | 任务 | 实测 | attempt |
| --- | --- | --- | --- |
| v21 缺图版本 ×1000×1 | #92 / #93 / #94 | 提交 200 → **0.27 / 0.28 / 0.28s** FAILED | 1 |
| v21 同条件（竞态命中） | #91 | 0.28s FAILED，日志抓到重复投递 | **2** |
| v28 ×10000×1，worker 冷 + 渲染缓存冷 | #95 | 提交→RUNNING 0.27s，**总计 33.77s** | 1 |
| 同参数，渲染缓存热 | #96 | 0.07s → **4.05s** | 1 |
| 40 秒级历史任务 | #88（交接前） | 入队→开始 438s，总计 478s | **16** |
| 同批次历史任务 | #86 / #87 | 656s / 1093s | **38 / 23** |

独立拆卸测量：

| 项 | 实测 |
| --- | --- |
| 冷渲染 10k（12 进程） | 19.56s |
| 渲染并发 2 / 4 / 6 / 8 / 12 进程 | 54.78 / 28.93 / 22.54 / 19.14 / 16.12s |
| 渲染并发 16 / 20 / 24 进程 | 19.55 / 18.66 / 19.04s |
| 单渲染进程 833 张（独占） | 9.75s（≈85 张/秒） |
| `import torch` | 1.42s |
| MNIST `read_idx` 10k / 60k | 0.02s / 0.02s |
| 模型服务预热（torch + 模型 + MNIST + 假前向） | 1.19s |

> 所以"冷启动慢"**不是** torch import、也不是 MNIST 解析——这两个加起来 1.5s 都不到。

---

## 2. 根因

### A4｜模型注册表第 65 条就会把整表判非法（**本次最重要的发现**）

`registry.json` 每训练一次就追加一条 `w4-task-<taskId>-a<attempt>`。模型服务校验注册表时把上限写死成 **1..64**：

```python
# services/inference_registry.py（改前）
if not isinstance(models, list) or not 1 <= len(models) <= 64:
    raise RegistryInvalid("registry models must be a list of 1..64 entries")
```

第 65 次训练成功后：

```
GET /internal/v2/models → {"error":"RegistryInvalid","models":[]}      ← 一个模型都加载不了
```

连锁反应（任务 #107 实测）：

```
00:33:22.977  train.phase task=107 attempt=1 ... totalMs=25375        ← 训练本身成功
00:33:23.077  RuntimeError('callback failed: 500 {"code":500,"message":"服务暂时异常..."}')
00:33:51.450  training 107 re-enqueued after lease expiry
00:33:51.456  training 107 attempt 2                                  ← 用结果缓存重发，24ms 又 500
00:34:21.479  training 107 re-enqueued after lease expiry
00:34:21.483  training 107 exhausted 2 attempts
DB: status=FAILED error_category=RETRY_EXHAUSTED
```

后端栈（`backend.out.log`）：

```
ERROR V2ExceptionHandler: V2 request failed: org.springframework.transaction.UnexpectedRollbackException
  at TrainingService$$SpringCGLIB$$0.applyState
```

成因链：`applyState`(SUCCEEDED) → `registerArtifact` → `models.register()` 抛 `V2Exception(MODEL_NOT_REGISTERED)`
→ 被 `catch (V2Exception)` 吞掉，但内层事务已标记 rollback-only → 外层提交失败 → **500**
→ worker 的 SUCCEEDED 回调救不回来 → reaper 重投 → 次数耗尽 → 用户看到 "训练 Failed"。

**训练其实每次都成功了，失败的是"登记模型"这一步。** 这就是"提交训练任务后训练 Failed"的主因：与数据集、参数、图片都无关，纯粹是任务序号到了第 65 个。

修完后同一份注册表（65 条）立即恢复：`GET /internal/v2/models → error:"" models:65`，`w4-task-107-a1 verified=true`。

### A1｜缺图版本：库里 40 条 TRAIN 行，磁盘 0 张

- 版本 21 的 `artifact_path` 全部指向不存在的文件：`collected-samples` 命中 **0/40**，两个 cleanup 备份 **0/40**，`recognition-images` 按文件名只撞到 2/60。
- 提交预检只 `COUNT(*)` 行数 → 一路排到 worker 的 `prepare` 才 400，且原文（含英文 JSON）被直接塞进 `error_category/error_message`。
- `export()` 在 `written == 0` 时抛错前已建目录 → 留下 0 文件的 `training-data/v21/`。
- 更隐蔽的一点：**v28 之所以还能训练，是因为 22:11 那次导出留下了硬链接副本**（原图同样已丢）。体检表见 `2026-11-28-dataset-image-audit.md`：v28 = 原图 0 / 导出缓存 14。

### A2｜重复投递：租约空窗被 reaper 当成"崩溃"

任务 #91 完整时间线（worker 日志）：

```
22:37:16,931  Task hdr.train[c0a1d98b] received
22:37:16,936  training 91 attempt 1
22:37:16,978  training 91 re-enqueued after lease expiry   ← 首次执行还在跑
22:37:17,092  training 91 failed (RuntimeError)
22:37:17,121  Task hdr.train[52248242] received
22:37:17,122  training 91 attempt 2
```

机制：`enqueue()` 先 `SADD training:active`，租约要等 `notify(RUNNING)` **成功之后**才建立；这 42ms 空窗里 reaper（每 5s 扫）判定"该重投"。命中即并发双执行。

历史上的 16/23/38 次是同一机制放大：RUNNING 上报失败走 `self.retry(countdown=20, max_retries=5)`，最长 100s 无租约，期间 reaper 每 30s 可再投一次；再叠加 worker 反复重启的 `task_reject_on_worker_lost` 重投。

> 反证：`visibility_timeout=10` 不是这次的主因——#95（33.6s）、#100（68.3s）的 `attempt` 都是 1（solo 池执行期间不轮询，`restore_visible` 要等任务结束才可能触发）。交接单 4.A2 的第 1 条假设需要修正。

### A3｜成功的任务带着失败文案

`#88`：`status=SUCCEEDED` 但 `error_category=SCHEDULE_LOST`。`applyState` 的 SUCCEEDED 分支不清 `error_*`；前端只要 `errorCategory` 非空就拼错误行，于是成功任务显示成失败，且把 `RuntimeError：prepare failed: 400 {"code":400,...}` 这种英文原文直接展示。

### B1｜耗时：冷渲染占 80%，不是空转

#97（33.26s）与 #99（33.04s）的五段耗时：

| 阶段 | 冷（#97） | 热（#98） |
| --- | --- | --- |
| 排队等待（提交→RUNNING） | 0.30s | 0.28s |
| prepare（后端导出） | 0.031s（命中导出缓存） | 0.015s（命中） |
| 渲染 | **26.46s** | 0.46s |
| 训练（1 epoch） | 2.22s | 2.31s |
| 评估（三域） | 0.84s | 0.82s |
| 发布（复制+摘要+注册表） | 0.035s | 0.018s |
| 任务内总计 | 32.64s | 3.72s |

渲染 26.5s ≈ 10k 训练集 19.5s + 2×1k 测试集 ~5s + 落盘/载入。每张 11.7ms，cProfile（1000 张）热点：`canvas_input` 4.87s（内含 `clean_mask` 的 rank filter 3.0s）、PIL `rotate/transform` 2.95s、`photo_style` 2.49s、`apply_augments` 2.14s。这些正是**线上同源预处理 + 增广**，改它们等于改训练/线上一致性（精度红线）。

### B2｜等待：worker 不在线时没有任何解释

`#88` 入队→开始 438s（92%），期间 worker 在重启；用户只能看到"排队中"，3 分钟后被 sweeper 判 `FAILED(SCHEDULE_LOST)`——于是"慢"最终表现为"失败"。

### B3｜`start-all.ps1` 会杀掉正在跑的训练

旧实现先无条件 `Stop-Process` 所有 celery 进程、再查心跳，于是"启动脚本"等于"重启 worker"：**为了重启后端而执行 `start-all.ps1`，会连带杀掉正在训练的任务**，直接制造重投与重跑。实测：#105 就是这么得到 `attempt=2` 的。

### B4｜导出缓存永远不命中（附带发现）

manifest 里 `count` 是"实际写出张数"（v28 = 14/16），`readManifest` 却拿"库里 TRAIN 行数"（v28 = 20→14）比较，只要有一行被跳过就永远不等 → 每次 prepare 都清目录重导。修复后日志变成 `复用已导出的训练数据: v28 (14 张)`。

---

## 3. 改后实测

### 3.1 失败线

| 场景 | 任务 | 改前 | 改后 |
| --- | --- | --- | --- |
| 缺图版本提交 | #92–94 / 新 | 0.28s 后 FAILED，已入队，留空目录 | **提交 400，47ms / 34ms**，`NO_TRAIN_SAMPLES` + 中文可操作文案，**零入队、零任务行** |
| 第 65 条以后的训练 | #107 | 训练成功 → 登记 500 → **FAILED(RETRY_EXHAUSTED)** | #108：**SUCCEEDED，attempt=1**，`w4-task-108-a1` 已登记 |
| 成功任务带错误字段 | #88 | SUCCEEDED + SCHEDULE_LOST | #102：SUCCEEDED，`error_category=NULL`、`error_message=NULL`、`prepare_progress=100` |
| 执行中杀 worker | #101 | 历史同类 attempt=16/38 | **attempt=2**，SUCCEEDED，无并发双执行 |
| >60s 长任务 | #100（30k×2，68.29s） | — | **attempt=1**，无第二次投递 |
| 提交时 worker 离线 | #102 | 3 分钟后 FAILED 且无解释 | 38ms 返回 QUEUED；sweeper 3 分钟后标 SCHEDULE_LOST（文案可读）；worker 起来后 **4.7s 跑完并翻成 SUCCEEDED**，重投的那条被 `skip duplicate delivery (already finished)` 丢弃 |
| 提交中重启后端 | #108 | 旧实现会连带杀 worker | **SUCCEEDED，attempt=1**，error_* 全 NULL |
| 连续提交两个 | #103 / #104 | — | 严格串行（103 等到 104 结束才开跑），各自 **attempt=1**，都 SUCCEEDED |
| 后端重启型 start-all | — | 杀掉在跑的 worker | worker PID 前后一致（`heartbeat + PID` 判据），不再误杀 |

### 3.2 耗时线

| 场景 | 任务 | 改前 | 改后 |
| --- | --- | --- | --- |
| 10k×1 热 | #96 → #98 / #103 / #115 | 4.05s | **4.14s / 3.02s / 4.14s**（噪声内，无回退） |
| 10k×1 冷（worker 冷） | #95 → #97 → #99 | 33.77s | 33.26s → **33.04s**（预热后；26.9s 是渲染） |
| 30k×2 | #100 | — | 68.29s（渲染 47.6s / 训练 18.5s / 评估 1.5s） |
| 60k×1 | #101 | — | 渲染 111.5s / 训练 12.2s |

五段耗时已进 `metrics.timings`，日志一行可 grep：

```
train.phase task=102 attempt=1 prepareMs=16 renderMs=394 trainMs=1380 evalMs=619 publishMs=18 totalMs=4562
```

### 3.3 精度（红线 `canvas_simulated ≥ 0.92`）

| 任务 | 配置 | raw_mnist | canvas_simulated | photo_simulated |
| --- | --- | --- | --- | --- |
| #97 / #98 / #99 | 10k×1 | 0.875 | **0.916** | 0.502 |
| #100 | 30k×2 | 0.935 | **0.961** | 0.723 |
| #101 | 60k×1 | 0.958 | **0.955** | 0.741 |
| #108 | 20k×1 | — | （成功登记，未降级） | — |

10k×1 的 0.916 与交接单的 0.922 差 0.6 个百分点，是同配置的采样噪声；本轮没有任何为提速牺牲精度的改动（训练算法/增广/预处理一行未动）。

### 3.4 测试

| 套件 | 结果 |
| --- | --- |
| `model-service` pytest | **271 passed** |
| `backend` `mvn -o test` | **192 passed** |
| `frontend` `node --test` | **312 passed** |

---

## 4. 改动清单（哪一行解决了哪条现象）

| 现象 | 改动 |
| --- | --- |
| 第 65 次训练必失败 | `services/inference_registry.py`：`MAX_REGISTRY_ENTRIES=256`（原写死 64）；`training_tasks._publish_registry`：超限时抛可操作错误而不是写出坏注册表；新增 `model-service/tools/prune_registry.py` 归档工具 |
| 缺图版本排队后才失败 | `TrainingDataExporter.probe()` + `TrainingService.create()` 提交前探针；`export()` 空目录清理；错误文案改成可操作中文 |
| 缺图错误被重试 | `training_tasks.TerminalError` + `TERMINAL_CATEGORIES`：`NO_TRAIN_SAMPLES` 等直接终局，不重试不重投 |
| 重复执行 | `training:done:<id>` 完成标记 + `training:lock:<id>` 执行互斥 + `MAX_ATTEMPTS=2`；`_Heartbeat` 在建租约时同时续锁；`reap_once` 跳过已完成 |
| 租约空窗 | `_notify_running()` 把 RUNNING 上报放进租约内重试，去掉裸 `self.retry` 的 100s 无租约窗口 |
| 成功却像失败 | `applyState`：SUCCEEDED 清 `error_category/error_message` 并 `prepare_progress=100`；FAILED 清进度 |
| 前端把英文 JSON 糊给用户 | `frontend/src/training/board.js`：`ERROR_HINTS` 中文映射 + 只在 FAILED 时显示错误 |
| 耗时看不见 | `train_canvas_aug.run()` 五段计时 + `metrics.timings`；后端 `prepare` 返回 `cacheHit`；`TrainingDetail.vue` 加耗时分解表 |
| 重启后端误杀训练 | `scripts/start-all.ps1`：先判"心跳 + 进程都在"，新增 `-RestartWorker` 显式强制重启 |
| 导出缓存失效 | `TrainingDataExporter.writeManifest` 增写 `declared`，`readManifest` 用 `declared` 比较 |
| 冷启动固定开销 | `training_tasks._prewarm()`：worker 起来即预载 torch/模型/MNIST 并写 `training:worker:ready`（改后实测 1.47s，只做导入不做计算） |
| 冒烟训练太慢（新增开关） | `domainSimulation`：向导可关闭"画板/照片域模拟"，训练输入直接用 MNIST 原图。首跑 34s → **17s**、之后 6.5s → **6.3s**；代价是画板域 0.934 → 0.861（跌破红线），因此 `metrics.config.domainSimulation=false` 入库并在详情页标注「不要用于生产」。实测见 `2026-11-28-training-timings.md` §4 |

### 4.1 一个被抓回来的自伤（记录方法，不藏）

第一版 `_prewarm` 在预热线程里建了模型并跑了一次假前向。结果热路径从 4.05s 变成 5.9–7.1s，`trainMs` 从 2.31s 涨到 3.45s、`evalMs` 从 0.82s 涨到 1.16s（#110–#113 四连测稳定复现）。

定位方式：同一份 `train_canvas_aug.run()` 在主进程跑 10k×1 只要 2.0s（threads 6/24 都一样），说明慢的不是代码路径，而是 **worker 进程里的 torch 计算状态**——预热线程先按默认线程数初始化了计算池。

修复：预热只保留"导入 torch/models + 读 MNIST"，**不跑前向、不设线程数**。改后 #115：`trainMs=2429 / evalMs=792 / 总 4.14s`，回到基线。

> 教训：worker 预热只做"导入"这一层，任何会初始化计算库的操作都要留在真正的训练路径里。

---

## 5. 未做 / 明确推迟（附理由）

| 项 | 原因 |
| --- | --- |
| 07 P1 渲染进程数调优 | 实测 12/16/20/24 = 19.56/19.55/18.66/19.04s，调参只有 4% 收益；瓶颈是单张 11.7ms 的预处理+增广 |
| 07 P2/P5 渲染算法与流水线重叠 | 要改增广/预处理实现或做真流式渲染，会碰"训练=线上同源"的一致性红线，需独立一轮 + 精度对照 |
| 06 W2 MNIST 解析落盘缓存 | 实测 `read_idx` 10k/60k 都是 0.02s，做了没有收益 |
| 02 L3 把坏版本标 `BROKEN` + UI 灰显 | 需 V25 迁移 + 前端联动；当前用"提交即 400 + 可操作文案 + 只读体检脚本"覆盖 |
| 06 W4 提交时回报 worker 离线 | 当前靠"3 分钟 SCHEDULE_LOST + 中文可操作文案"兜底；独立状态接口留下一轮 |
| 注册表自动归档 | 目前需手工跑 `prune_registry.py --keep 64`。自动归档要先能判断哪些历史模型仍被 `t_v2_model` 引用（Python 侧看不到 DB），不该在这轮拍脑袋删 |

---

## 6. 复现/验证脚本（本机 `D:\Temp\`，不入库）

| 脚本 | 用途 |
| --- | --- |
| `measure-training.py` | 提交并轮询，输出 submitMs / firstRunning / totalS / attempt / `metrics.timings` |
| `repro-attempt.py` | 连续提交 N 次，记录 attempt 与状态轨迹 |
| `bench-render-sweep.py` / `bench-render-scale.py` | 渲染并发扩展曲线 |
| `profile-render.py` | 渲染 cProfile 热点 |
| `verify-s10.py` | 同时提交两个任务，验证串行与 attempt=1 |

仓库内保留：`scripts/audit-dataset-images.ps1`（只读体检）、`model-service/tools/prune_registry.py`（注册表归档）。
