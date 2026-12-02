# GitHub Actions 部署预演使用说明

> 适用：团队本机没有 Docker，用 GitHub 托管 runner 跑 Compose 部署预演。
> 文件：`.github/workflows/deploy-smoke.yml`、`scripts/ci/deploy_smoke.py`
> 触发：push 到 `develop`（仅限 workflow/nginx/compose/脚本路径）或手动 `workflow_dispatch`（workflow 在默认分支 `main` 时可用）。

## 1. 它能验证什么

| 检查 | 方式 | 覆盖 |
|---|---|---|
| 容器 nginx 配置 | `docker build` 后 `nginx -t` + 指令断言 | `client_max_body_size 520m`、`proxy_request_buffering off`、SSE `proxy_buffering off` |
| Compose 起停 | `docker compose up` 启动 mysql/redis/model/backend/frontend | 镜像构建、依赖顺序、健康检查 |
| 管理员 | 注册 `ciadmin` + SQL 提权 | 登录、`SUPER_ADMIN` |
| 模型基线 | reload → register → activate | `mnist-cnn-w1` / `w4-task-8-a1` |
| 识别 | 真实 PNG `docs/evidence/w2/2026-11-03/browser-canvas.png` | 200 且 `modelVersion=w4-task-8-a1` |
| 大上传 | 20MB 原始请求到 import 路径 | 不 413；对照路径仍 413，证明没有全局放宽 |
| SSE | `nginx -T` 中精确 location 的 `proxy_buffering off` | 配置层；不是运行时训练推送 |

## 2. 不能验证什么

- **运行时 SSE**：workflow 没有启动 worker/MNIST，训练任务不会真正运行；只验证了 nginx 指令。
- **500MB 实际上传**：用 20MB 代表，520MB 只做了配置断言，避免 runner 磁盘/时长。
- **Windows 原生路径**：`deploy.ps1`、`-SkipBuild`、IIS 需要 Windows runner，本 workflow 不覆盖。
- **小程序真机、HTTPS/域名**：不在 CI 范围。

## 3. 前置条件

1. 仓库 `develop` 包含上述两个文件；
2. GitHub Actions 已启用（默认）；
3. 不需要配置 Secrets：workflow 每次生成随机 MySQL/管理员口令；
4. 出网：GitHub Release 权重（约 1.6MB）、Docker Hub、PyPI、Maven、npm。

## 4. 运行步骤

> 注意：GitHub 的 `workflow_dispatch` 手动按钮要求 workflow 文件存在于默认分支 `main`。当前仓库默认分支是 `main`，workflow 只在 `develop`，所以现在优先用 **push 触发**；要获得手动按钮，需要把该文件合并到 `main`（或让管理员在 `main` 添加）。

### 4.1 自动触发（当前可用）

push 到 `develop`，且改动命中以下路径时自动运行：

- `.github/workflows/deploy-smoke.yml`
- `frontend/nginx.conf`
- `docker-compose.yml`
- `docker-compose.pilot.yml`
- `scripts/ci/deploy_smoke.py`

```bash
git push origin develop
```

然后打开 GitHub 仓库 → **Actions** → 左侧 **Deploy smoke (Compose)** 查看运行。

### 4.2 手动触发（workflow 合并到 main 后）

1. 打开 GitHub 仓库 → **Actions** → 左侧 **Deploy smoke (Compose)**；
2. 点击 **Run workflow**：
   - Branch：`develop`
   - mode：`full`（全栈）或 `config`（仅 nginx 配置，2–3 分钟）
3. 等待两个 job：
   - `nginx config`：构建前端镜像、`nginx -t`、指令断言；
   - `Compose full stack`：起 MySQL/Redis/模型/后端/前端，跑冒烟脚本。
4. 结束后在 run 页面底部下载 `compose-smoke-logs` artifact（无论成功失败都会上传）。

## 5. 通过标准

- `nginx config` 通过；
- `/api/health` 200，模型 `/api/v1/health` 200；
- 管理员登录成功；
- 模型注册/激活成功；
- 识别 200 且 `modelVersion=w4-task-8-a1`；
- 20MB 导入不 413；
- 对照路径 20MB 返回 413；
- `nginx -T` 中 SSE location 有 `proxy_buffering off`，导入 location 有 `proxy_request_buffering off`。

## 6. 首次运行耗时

- `config`：约 1 分钟（前端 npm build + nginx 检查）；
- `full`：实测 **3 分 17 秒**（run `46898529714`，2026-12-02）。
- GitHub 托管 runner 每次冷构建；后续耗时取决于 Docker/Maven/npm 下载速度。

## 7. 常见失败与处理

| 现象 | 原因 | 处理 |
|---|---|---|
| 权重下载 404 | Release asset 名称/版本变化 | 检查 `fetch-weights.ps1` 的 URL，更新 workflow |
| model-service 不健康 | 权重未挂载/registry 校验失败 | 看 `compose-smoke-logs` 的 model-service 日志 |
| `PermissionError: /weights/registry.json` | zip 内权限保留，model-service 以 65532 运行不可读 | 已在 workflow 解压后 `chmod -R a+rX model-service/weights`；自建流程也要加 |
| 识别 422 | 样例图被接受策略拒绝 | 换一张真实画板 PNG，或调整 `SAMPLE_IMAGE` |
| 识别 503 | 模型未注册/激活 | 看脚本第 4 步的响应体 |
| 20MB 仍 413 | nginx 正则未命中 | 检查 `frontend/nginx.conf` 的 import location |
| 对照路径不是 413 | 全局限制被意外放宽 | 检查是否把 `/api/` 整体改成 520m |
| MySQL 认证失败 | `.env` 未生成/密码不一致 | 看 Prepare env 步骤与 `docker compose config` |
| runner 磁盘不足 | 镜像+构建缓存 | 已有 `docker system prune -af`；必要时减少构建目标 |

## 8. 管理员为什么用“注册 + SQL 提权”

Compose 的 backend `environment` 当前没有转发 `HDR_BOOTSTRAP_ADMIN_USERNAME/PASSWORD`，只在 `.env.example` 里有定义。为了让 workflow 不依赖一个未接通的入口，脚本先注册普通账号，再用 MySQL 把 `platform_role` 改为 `SUPER_ADMIN`。这不是生产推荐做法，只用于临时 CI 环境。

如果后续把这两个变量补进 `docker-compose.yml` 的 backend environment，可以删掉 SQL 提权，直接用 `.env` 引导管理员，和任务书 6.5 一致。

## 9. 本地无法验证时如何调试

- 先在本地/临时分支把 workflow 的 `mode` 默认值改为 `config` 并 push，确认前端镜像和 nginx 配置没问题；
- 再跑 `full`，失败时下载 artifact，重点看 `model-service`、`backend`、`mysql` 日志；
- 需要更长的上传测试，可把脚本里的 20MB 改成 100MB，但 runner 时间和磁盘会增加。

## 10. 后续可扩展

- 加 `worker` + MNIST，创建训练任务并订阅 SSE，覆盖运行时推送；
- 加 `windows-latest` job，跑 `deploy.ps1 -CheckOnly` 与 `-SkipBuild`；
- 把 20MB 提升到 100MB，覆盖任务书 8.6 的“≥100MB zip”验收；
- 将 workflow 改为 `pull_request` 路径触发（目前在 `develop` 上按路径触发，避免未稳定时阻塞合并）。

## 11. 首次运行结果（2026-12-02）

- run：[46898529714](https://github.com/SogoL-55152/Handwritten-Digit-Recognition/actions/runs/46898529714)，结论 **success**，耗时 3 分 17 秒；
- `nginx config`：通过（镜像内 `nginx -t` + 520m/request buffering/SSE buffering 断言）；
- `Compose full stack`：通过（MySQL/Redis/模型/后端/前端启动、管理员、模型注册激活、识别 `modelVersion=w4-task-8-a1`、20MB 导入不 413、对照路径 413、SSE 指令）；
- 首次失败已修：权重 zip 解压后 `registry.json` 权限不满足 65532 用户，workflow 增加 `chmod -R a+rX`。
