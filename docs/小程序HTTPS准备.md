# 小程序 HTTPS 准备（宿主反代 + 证书）

> 日期：2026-12-03
> 状态：**宿主 nginx 反代与本地自签 HTTPS 已完成；小程序正式使用仍缺域名、受信任证书和公网入口。**
>
> 2026-12-08 增补：公网 Nginx 模板、证书预检、验收器与 B1–B5 完整步骤见 [公网接入-部署与验收](公网接入-部署与验收.md)。本文保留 2026-12-03 的本机自签预演记录。

## 1. 已完成

| 项 | 内容 |
|---|---|
| nginx | `D:\HDR-tools\nginx\nginx-1.27.5`，版本 1.27.5 |
| 服务 | `HDRNginx`（NSSM，Running/Automatic，依赖 HDRBackend） |
| 端口 | 80（ACME + 301 跳转）、443（HTTPS） |
| 静态前端 | `D:/Handwritten-Digit-Recognition/frontend/dist`（`npm run build` 产物） |
| API 反代 | `https://<host>/api/` → `http://127.0.0.1:8080` |
| 大上传 | `client_max_body_size 520m`，`proxy_request_buffering off` |
| SSE | `location = /api/v2/admin/training/tasks/events`，`proxy_buffering off`、`proxy_read_timeout 3600s` |
| 证书 | 自签 `D:\HDR-tools\nginx\certs\hdr.crt|key`，SAN：localhost / 127.0.0.1 / 10.63.32.195 |
| 防火墙 | `HDR-Proxy-80`、`HDR-Proxy-443`，当前仅 `10.63.0.0/16`；公网接入时再放开 |

本地验证：

```text
http://127.0.0.1/ -> 301 https://127.0.0.1/
https://127.0.0.1/login -> 200
https://10.63.32.195/login -> 200
https://127.0.0.1/api/health -> 200
HTTPS 登录、识别、SSE ready 均通过
```

> 自签证书只适合本机/局域网浏览器预演；浏览器会提示不受信任，**微信小程序真机与发布版不会接受**。

## 2. 小程序正式使用还缺什么

| 前提 | 当前状态 | 需要 |
|---|---|---|
| 公网可达 | 校园 NAT，公网 IP `36.110.14.74` 不是本机直连 | 公网服务器/端口映射/专线，或把服务部署到云主机 |
| 域名 | 无 | 一个可解析到公网入口的域名；中国大陆需 ICP 备案 |
| 受信任证书 | 只有自签 | Let's Encrypt（DNS-01）或 CA 签发的证书（PEM + key，或 PFX 转换） |
| 微信侧配置 | 未配置 | 小程序 AppID、request 合法域名 `https://<域名>`、TLS 1.2+ |
| 小程序 API 地址 | `miniprogram/config/public.js` 仍是 `http://127.0.0.1:8080` | 改为 `https://<域名>` |

微信要求：HTTPS、备案域名、不能使用 IP、不能自签；`http://127.0.0.1:8080` 只适合开发者工具“关闭域名校验”时本地调试。

## 3. 拿到域名/证书后的切换步骤

1. **DNS**：把域名 A 记录指向公网入口（云服务器公网 IP，或校园网端口映射地址）。
2. **证书**：把证书放到服务器，例如：
   - `D:\HDR-tools\nginx\certs\fullchain.pem`
   - `D:\HDR-tools\nginx\certs\privkey.pem`
3. **改 nginx**：编辑 `D:\HDR-tools\nginx\nginx-1.27.5\conf\nginx.conf`：
   - `server_name _;` → `server_name <域名>;`
   - `ssl_certificate` / `ssl_certificate_key` 指向新证书；
4. **重载**：

   ```powershell
   D:\HDR-tools\nginx\nginx-1.27.5\nginx.exe -p D:/HDR-tools/nginx/nginx-1.27.5/ -c conf/nginx.conf -t
   D:\HDR-tools\nginx\nginx-1.27.5\nginx.exe -p D:/HDR-tools/nginx/nginx-1.27.5/ -c conf/nginx.conf -s reload
   ```

5. **验证**：

   ```text
   https://<域名>/login
   https://<域名>/api/health
   识别一次，确认 modelVersion
   SSE /api/v2/admin/training/tasks/events
   ```

6. **微信公众平台**：开发管理 → 开发设置 → 服务器域名 → request 合法域名填 `https://<域名>`。
7. **小程序配置**：`miniprogram/config/public.js` 的 `apiBaseUrl` 改为 `https://<域名>`，重新上传体验版。
8. **备案/资质**：大陆主体需 ICP 备案；涉及隐私/采集需按任务书 9.7 准备。

## 4. 如果没有公网服务器

当前校园 Wi-Fi 是 NAT，不能直接把 `10.63.32.195` 暴露给微信。可选：

- **云服务器**（推荐）：把 Compose/原生栈迁到有公网 IP 的 Linux/Windows 主机，配域名 + HTTPS；
- **端口映射**：需要校园网管理部门给固定公网 IP/端口，通常不现实；
- **内网穿透/隧道**（Cloudflare Tunnel、frp 等）：可临时让微信访问，但域名/备案/稳定性与合规需评估，不建议作为正式方案。

热点/Tailscale/ZeroTier 等私有网络只适合管理员内网访问，**不能用于微信小程序**（微信无法访问你的私有地址）。
