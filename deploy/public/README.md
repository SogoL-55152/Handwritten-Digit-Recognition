# deploy/public

公网 HTTPS 入口制品。**不要直接把模板拷到 Nginx**，用渲染器替换域名/证书/上游并做预检：

```bash
node scripts/render-public-nginx.mjs \
  --domain <真实域名> \
  --cert /etc/letsencrypt/live/<域名>/fullchain.pem \
  --key /etc/letsencrypt/live/<域名>/privkey.pem \
  --acme-root /var/www/acme \
  --out dist/nginx/hdr-public.conf
```

- `nginx-hdr.conf.template`：TLS 1.2/1.3、fullchain、520m 流式上传、SSE 精确 location、ACME、80→443、HTTP/2。
- 默认上游 `127.0.0.1:8088`（Compose frontend 容器，负责静态 `dist` 与 `/api` 反代）。
- 完整步骤、微信配置、验收与回滚见 [公网接入：部署与验收](../../docs/公网接入-部署与验收.md)。
- 验收：`node scripts/verify-public-access.mjs --base-url https://<真实域名>`。
- 本模板不申请证书、不 reload Nginx；`nginx -t` 必须在目标服务器执行。
