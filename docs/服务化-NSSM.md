# Windows NSSM 服务化记录

> 日期：2026-12-03
> 环境：Windows 11，原生栈
> 状态：**七个服务已注册并运行（Automatic）**；重启验证待做。

## 前置

- NSSM 2.24 win64：`D:\HDR-tools\nssm\nssm-2.24\win64\nssm.exe`
- 下载：`https://nssm.cc/release/nssm-2.24.zip`
- 放在其他路径时：`scripts\install-services.ps1 -NssmPath <nssm.exe 路径>`

## 服务清单

| 服务名 | 进程 | 端口 | 依赖 |
|---|---|---|---|
| `HDRMySQL` | `mysqld.exe` | 13316 | — |
| `HDRRedis` | `redis-server.exe` | 16379 | — |
| `HDRModel` | `.venv\Scripts\python.exe` | 5001 | — |
| `HDRBackend` | JDK17 `java.exe` | 8080 | MySQL、Redis、Model |
| `HDRWorker` | `.venv\Scripts\python.exe -m celery` | — | Redis、Backend |
| `HDRFrontend` | `node.exe` + Vite（开发可选） | 5173 | Backend |
| `HDRNginx` | `nginx.exe`（宿主反代） | 80 / 443 | Backend |

> 2026-12-03 P0 后：`HDRFrontend` 已 Stopped/Disabled；8080 仅监听 127.0.0.1；80/443 防火墙限 `10.63.0.0/16`。重新安装时默认不装 Vite，需要开发时加 `-WithFrontend`。

全部 `StartType=Automatic`，由 NSSM 托管；程序退出后 5 秒重启。

## 安装 / 卸载

需要管理员权限：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-services.ps1
```

卸载并恢复登录自启：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-services.ps1 -Uninstall
```

## 日常启停

```powershell
# 启动：MySQL → Redis → Model → Backend → Worker → Nginx，并等待端口与健康检查
powershell -ExecutionPolicy Bypass -File scripts\start-hdr-services.ps1

# 只检查服务是否安装/运行，不启动
powershell -ExecutionPolicy Bypass -File scripts\start-hdr-services.ps1 -CheckOnly

# 只做识别、不启动训练 worker
powershell -ExecutionPolicy Bypass -File scripts\start-hdr-services.ps1 -SkipWorker

# 反向停止：Nginx → Worker → Backend → Model → Redis → MySQL
powershell -ExecutionPolicy Bypass -File scripts\stop-hdr-services.ps1
```

脚本会：

1. 停止现有用户进程（mysqld/redis/模型/后端/worker/Vite）；
2. 禁用 Startup 登录自启快捷方式（重命名为 `.disabled`）；
3. 注册/重装 7 个 NSSM 服务；
4. 按依赖顺序启动并等待端口就绪；
5. 写日志到 `D:\HDR-runtime\logs\install-services.log`。

## 验证结果

```text
HDRBackend  Running  Automatic
HDRFrontend Running  Automatic
HDRModel    Running  Automatic
HDRMySQL    Running  Automatic
HDRRedis    Running  Automatic
HDRWorker   Running  Automatic

13316 / 16379 / 5001 / 8080 / 80 / 443 在监听（5173 已关闭）
worker heartbeat = 1
/admin 登录与识别正常，modelVersion=w4-task-8-a1
```

登录自启快捷方式当前为：

```text
%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\HDR-StartAll.lnk.disabled
```

服务已接管启动，快捷方式保留用于回退；`-Uninstall` 会恢复它。

## 日志

| 内容 | 路径 |
|---|---|
| 安装过程 | `D:\HDR-runtime\logs\install-services.log` |
| 各服务 stdout | `D:\HDR-runtime\logs\svc-HDR*.out.log` |
| 各服务 stderr | `D:\HDR-runtime\logs\svc-HDR*.err.log` |

## 注意事项

- 服务以 **LocalSystem** 运行，需保证 `D:\HDR-runtime`、仓库、`.venv`、权重目录对 SYSTEM 可读；当前已验证可启动。
- MySQL 仍使用 `D:\HDR-runtime\mysql\data8`，不是 Windows 服务 `MySQL90`；两者不要同时占用 13316。
- NSSM 只保证进程存活，不做应用级健康检查；健康仍以 `/api/health`、`/api/v1/health`、worker heartbeat 为准。
- **尚未重启验证**：建议重启后不登录，确认 5 个端口已在监听，再登录打开页面。
- 卸载服务不会删除数据库、权重、训练数据。
