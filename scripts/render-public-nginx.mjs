#!/usr/bin/env node
// Render and preflight the public Nginx configuration.
// Node 22+, standard library only. This tool never prints certificate or key material.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { validateAbsolutePosixPath, validateDomain, validateUpstream } from './public-deploy-lib.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const TEMPLATE_PATH = path.join(ROOT, 'deploy', 'public', 'nginx-hdr.conf.template')
const KEYS = ['DOMAIN', 'CERT_FULLCHAIN', 'CERT_KEY', 'ACME_ROOT', 'UPSTREAM']
const TOKEN = (key) => `__HDR_${key}__`

export class RenderError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}
function fail(code, message) { throw new RenderError(code, message) }
function escapeRegExp(value) { return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }

export function renderTemplate(template, values) {
  let rendered = String(template)
  const missing = []
  for (const key of KEYS) {
    const token = TOKEN(key)
    const value = values[key]
    if (typeof value !== 'string' || !value) { missing.push(key); continue }
    if (!rendered.includes(token)) fail('TEMPLATE_INCOMPLETE', `模板缺少占位符 ${token}`)
    rendered = rendered.split(token).join(value)
  }
  if (missing.length) fail('RENDER_VALUES_MISSING', `渲染值缺失：${missing.join(', ')}`)
  const leftover = rendered.match(/__HDR_[A-Z0-9_]+__/g)
  if (leftover) fail('TEMPLATE_LEFTOVER', `仍有未替换的占位符：${[...new Set(leftover)].join(', ')}`)
  return rendered
}

export function checkRenderedConfig(text, options = {}) {
  const domain = options.domain || ''
  const checks = []
  const add = (id, ok, message) => checks.push({ id, ok, message })

  add('server-name', domain ? new RegExp(`server_name\\s+${escapeRegExp(domain)}\\s*;`).test(text) : /server_name\s+\S+\s*;/.test(text), 'server_name 必须是目标域名')
  add('fullchain', /ssl_certificate\s+[^;]*fullchain[^;]*;/i.test(text), 'ssl_certificate 必须指向 fullchain 证书')
  add('private-key', /ssl_certificate_key\s+\S+;/.test(text), 'ssl_certificate_key 必须配置')
  add('tls-versions', /ssl_protocols\s+TLSv1\.2\s+TLSv1\.3\s*;/.test(text), '必须启用 TLS 1.2/1.3')
  add('upload-limit', /client_max_body_size\s+520m\s*;/.test(text), 'client_max_body_size 必须为 520m')
  add('request-buffering', /proxy_request_buffering\s+off\s*;/.test(text), 'proxy_request_buffering 必须关闭')
  add('sse-location', /location\s*=\s*\/api\/v2\/admin\/training\/tasks\/events/.test(text), '必须为训练 SSE 配置精确 location')
  add('sse-buffering', /proxy_buffering\s+off\s*;/.test(text), 'SSE 必须关闭 proxy_buffering')
  add('sse-timeout', /proxy_read_timeout\s+3600s\s*;/.test(text), 'SSE 读超时必须为长超时')
  add('http2', /http2\s+on\s*;/.test(text), '必须启用 HTTP/2（Nginx >= 1.25.1）')
  add('http-redirect', domain ? new RegExp(`return\\s+301\\s+https://${escapeRegExp(domain)}`).test(text) : /return\s+301\s+https:\/\//.test(text), '80 必须 301 跳转到 HTTPS 域名')
  add('acme', /location\s+\^~\s+\/\.well-known\/acme-challenge\//.test(text), '必须保留 ACME challenge location')
  add('hsts', /Strict-Transport-Security/i.test(text), '应配置 HSTS')
  add('proxy-version', /proxy_http_version\s+1\.1\s*;/.test(text), '上游必须使用 HTTP/1.1（SSE 需要）')
  add('forwarded-cleared', /X-Forwarded-For\s+""\s*;/.test(text), '必须清空客户端可伪造的 X-Forwarded-For')
  add('server-tokens', /server_tokens\s+off\s*;/.test(text), '应关闭 server_tokens')
  if (/__HDR_[A-Z0-9_]+__/.test(text)) add('no-placeholders', false, '渲染结果仍有占位符')
  else add('no-placeholders', true, '所有占位符已替换')
  return checks
}

export function countCertificates(pem) {
  return (String(pem).match(/-----BEGIN CERTIFICATE-----/g) || []).length
}
function firstCertificate(pem) {
  const match = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(String(pem))
  if (!match) fail('CERT_INVALID', '证书文件里没有 PEM CERTIFICATE 块')
  return match[0]
}

function checkCertificateFiles(options) {
  const checks = []
  const add = (id, status, message) => checks.push({ id, status, message })
  if (!fs.existsSync(options.cert) || !fs.statSync(options.cert).isFile()) {
    add('cert-exists', 'fail', `证书文件不存在或不是普通文件：${options.cert}`)
    return checks
  }
  if (!fs.existsSync(options.key) || !fs.statSync(options.key).isFile()) {
    add('key-exists', 'fail', `私钥文件不存在或不是普通文件：${options.key}`)
    return checks
  }
  add('cert-exists', 'pass', '证书文件存在')
  add('key-exists', 'pass', '私钥文件存在')

  let certPem
  let keyPem
  try {
    certPem = fs.readFileSync(options.cert)
    keyPem = fs.readFileSync(options.key)
  } catch (error) {
    add('read-files', 'fail', `证书/私钥不可读：${error.code || error.message}`)
    return checks
  }
  const chain = countCertificates(certPem)
  add('cert-chain', chain >= 2 ? 'pass' : 'fail', `fullchain 中证书数量：${chain}（至少 2 张：叶子 + 中间证书）`)

  let certificate
  try {
    certificate = new crypto.X509Certificate(firstCertificate(certPem))
    add('cert-parse', 'pass', '证书可解析')
  } catch (error) {
    add('cert-parse', 'fail', `证书解析失败：${error.code || error.message}`)
    return checks
  }

  let privateKey
  try {
    privateKey = crypto.createPrivateKey(keyPem)
    add('key-parse', 'pass', '私钥可解析')
  } catch (error) {
    add('key-parse', 'fail', `私钥解析失败：${error.code || error.message}`)
    return checks
  }

  try {
    const matches = certificate.checkPrivateKey(privateKey)
    add('key-pair', matches ? 'pass' : 'fail', matches ? '证书与私钥匹配' : '证书与私钥不匹配')
  } catch (error) {
    add('key-pair', 'fail', `无法校验证书与私钥：${error.code || error.message}`)
  }

  try {
    const host = certificate.checkHost(options.domain)
    add('cert-host', host ? 'pass' : 'fail', host ? `证书覆盖域名 ${options.domain}` : `证书不覆盖域名 ${options.domain}`)
  } catch (error) {
    add('cert-host', 'fail', `无法校验域名：${error.code || error.message}`)
  }

  const expiresAt = new Date(certificate.validTo)
  const days = Math.floor((expiresAt.getTime() - Date.now()) / 86400000)
  add('cert-expiry', days > 30 ? 'pass' : days > 0 ? 'warn' : 'fail',
    Number.isFinite(days) ? `证书剩余 ${days} 天（${certificate.validTo}）` : '无法读取证书有效期')

  if (!certificate.ca) {
    add('cert-ca', 'pass', '证书不是 CA 证书')
  } else {
    add('cert-ca', 'warn', '该文件标记为 CA 证书，请确认是否误用')
  }

  try {
    const mode = fs.statSync(options.key).mode & 0o777
    if ((mode & 0o077) === 0) add('key-permissions', 'pass', `私钥权限 ${mode.toString(8)}（仅属主可读）`)
    else add('key-permissions', 'warn', `私钥权限 ${mode.toString(8)} 过宽，建议 chmod 600`)
  } catch {
    add('key-permissions', 'warn', '无法读取私钥权限')
  }

  return checks
}

function parseArgs(argv) {
  const opts = {
    domain: '',
    cert: '',
    key: '',
    acmeRoot: '/var/www/acme',
    upstream: '127.0.0.1:8088',
    template: TEMPLATE_PATH,
    out: 'dist/nginx/hdr-public.conf',
    stdout: false,
    allowMissingFiles: false,
    selfTest: false,
    help: false
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = () => {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) fail('ARG_VALUE_MISSING', `${arg} 缺少值`)
      index += 1
      return value
    }
    switch (arg) {
      case '--domain': opts.domain = next(); break
      case '--cert': opts.cert = next(); break
      case '--key': opts.key = next(); break
      case '--acme-root': opts.acmeRoot = next(); break
      case '--upstream': opts.upstream = next(); break
      case '--template': opts.template = next(); break
      case '--out': opts.out = next(); break
      case '--stdout': opts.stdout = true; break
      case '--allow-missing-files': opts.allowMissingFiles = true; break
      case '--self-test': opts.selfTest = true; break
      case '--help':
      case '-h': opts.help = true; break
      default: fail('ARG_UNKNOWN', `未知参数：${arg}`)
    }
  }
  return opts
}

function printHelp() {
  process.stdout.write(`用法（Node 22+，无依赖、无网络请求）：
  node scripts/render-public-nginx.mjs --domain <真实域名> --cert <fullchain.pem> --key <privkey.pem> [选项]

必填：
  --domain <name>       已备案的公网域名，不能是 IP/localhost/示例值
  --cert <path>         fullchain 证书（叶子 + 中间证书）
  --key <path>          私钥（建议 chmod 600）

选项：
  --acme-root <path>    HTTP-01 webroot，默认 /var/www/acme
  --upstream <host:port> 前端容器入口，默认 127.0.0.1:8088
  --template <path>     自定义模板，默认 deploy/public/nginx-hdr.conf.template
  --out <path>          输出文件，默认 dist/nginx/hdr-public.conf
  --stdout              只输出到标准输出，不写文件
  --allow-missing-files 跳过证书/私钥/ACME 目录存在性检查（仅用于本机预演）
  --self-test           运行内置校验用例
  --help                显示本帮助

退出码：0 成功；1 配置检查失败；2 参数/文件错误。
本工具不会申请证书、不会 reload Nginx，也不验证公网可达性。
`)
}

function runSelfTest() {
  let passed = 0
  let failed = 0
  const ok = (condition, name) => {
    if (condition) { passed += 1; process.stdout.write(`[PASS] ${name}\n`) }
    else { failed += 1; process.stderr.write(`[FAIL] ${name}\n`) }
  }
  const domainCases = [
    ['hdr.university.edu.cn', true],
    ['HDR.University.EDU.CN', true],
    ['hdr.university.edu.cn.', true],
    ['10.63.1.2', false],
    ['localhost', false],
    ['hdr.local', false],
    ['hdr.example.edu.cn', false],
    ['https://hdr.university.edu.cn', false],
    ['hdr.university.edu.cn/login', false],
    ['-bad.university.edu.cn', false],
    ['hdr..university.edu.cn', false],
    ['hdr', false],
    ['your-domain.com', false],
    ['hdr.university.edu.cn:443', false]
  ]
  for (const [value, expected] of domainCases) ok(validateDomain(value).ok === expected, `domain ${value} -> ${expected}`)
  const upstreamCases = [
    ['127.0.0.1:8088', true],
    ['localhost:8080', true],
    ['backend:8080', true],
    ['[::1]:8088', true],
    ['127.0.0.1', false],
    ['http://127.0.0.1:8088', false],
    ['0.0.0.0:8088', false],
    ['127.0.0.1:99999', false]
  ]
  for (const [value, expected] of upstreamCases) ok(validateUpstream(value).ok === expected, `upstream ${value} -> ${expected}`)
  for (const [value, expected] of [['/etc/nginx/hdr.conf', true], ['relative.conf', false], ['/var/www/../etc', false], ['C:\\nginx\\hdr.conf', false]]) {
    ok(validateAbsolutePosixPath(value).ok === expected, `path ${value} -> ${expected}`)
  }

  let template
  try { template = fs.readFileSync(TEMPLATE_PATH, 'utf8') } catch (error) { failed += 1; process.stderr.write(`[FAIL] 读取模板失败：${error.message}\n`) }
  if (template) {
    const values = {
      DOMAIN: 'hdr.university.edu.cn',
      CERT_FULLCHAIN: '/etc/letsencrypt/live/hdr.university.edu.cn/fullchain.pem',
      CERT_KEY: '/etc/letsencrypt/live/hdr.university.edu.cn/privkey.pem',
      ACME_ROOT: '/var/www/acme',
      UPSTREAM: '127.0.0.1:8088'
    }
    let rendered = ''
    try { rendered = renderTemplate(template, values) } catch (error) { failed += 1; process.stderr.write(`[FAIL] 模板渲染失败：${error.message}\n`) }
    if (rendered) {
      const checks = checkRenderedConfig(rendered, { domain: values.DOMAIN })
      ok(checks.every((item) => item.ok), `渲染配置 ${checks.length} 项检查全部通过`)
      ok(!rendered.includes('__HDR_'), '渲染结果无残留占位符')
      const broken = rendered.replace(/proxy_buffering off;/g, 'proxy_buffering on;')
      const brokenChecks = checkRenderedConfig(broken, { domain: values.DOMAIN })
      ok(brokenChecks.some((item) => item.id === 'sse-buffering' && !item.ok), '能发现 SSE 缓冲配置被改坏')
    }
    try {
      renderTemplate(template, { ...values, DOMAIN: '' })
      failed += 1
      process.stderr.write('[FAIL] 缺失渲染值应被拒绝\n')
    } catch { passed += 1; process.stdout.write('[PASS] 缺失渲染值被拒绝\n') }
  }

  process.stdout.write(`\nself-test: ${passed} passed, ${failed} failed\n`)
  return failed === 0 ? 0 : 1
}

export async function main(argv = process.argv.slice(2)) {
  let opts
  try { opts = parseArgs(argv) } catch (error) {
    process.stderr.write(`[FAIL] ${error.code || 'ARG_ERROR'}: ${error.message}\n`)
    return 2
  }
  if (opts.help) { printHelp(); return 0 }
  if (opts.selfTest) return runSelfTest()

  const errors = []
  const domain = validateDomain(opts.domain)
  if (!domain.ok) errors.push(...domain.errors.map((message) => `域名：${message}`))
  const certPath = validateAbsolutePosixPath(opts.cert)
  if (!certPath.ok) errors.push(...certPath.errors.map((message) => `证书：${message}`))
  const keyPath = validateAbsolutePosixPath(opts.key)
  if (!keyPath.ok) errors.push(...keyPath.errors.map((message) => `私钥：${message}`))
  const acmeRoot = validateAbsolutePosixPath(opts.acmeRoot)
  if (!acmeRoot.ok) errors.push(...acmeRoot.errors.map((message) => `ACME 目录：${message}`))
  const upstream = validateUpstream(opts.upstream)
  if (!upstream.ok) errors.push(...upstream.errors.map((message) => `上游：${message}`))
  if (errors.length) {
    for (const message of errors) process.stderr.write(`[FAIL] ${message}\n`)
    return 2
  }

  const fileChecks = []
  if (!opts.allowMissingFiles) {
    for (const check of checkCertificateFiles({ domain: domain.value, cert: certPath.value, key: keyPath.value })) {
      fileChecks.push(check)
      const label = check.status === 'pass' ? 'PASS' : check.status === 'warn' ? 'WARN' : 'FAIL'
      process.stderr.write(`[${label}] ${check.id}: ${check.message}\n`)
    }
    let acmeOk = false
    try { acmeOk = fs.existsSync(acmeRoot.value) && fs.statSync(acmeRoot.value).isDirectory() } catch { acmeOk = false }
    if (!acmeOk) {
      fileChecks.push({ id: 'acme-root', status: 'fail', message: `ACME webroot 不存在或不是目录：${acmeRoot.value}` })
      process.stderr.write(`[FAIL] acme-root: ACME webroot 不存在或不是目录：${acmeRoot.value}\n`)
    } else {
      fileChecks.push({ id: 'acme-root', status: 'pass', message: 'ACME webroot 存在' })
      process.stderr.write('[PASS] acme-root: ACME webroot 存在\n')
    }
  } else {
    process.stderr.write('[SKIP] 证书/私钥/ACME 文件检查（--allow-missing-files）\n')
  }

  let template
  try { template = fs.readFileSync(path.resolve(ROOT, opts.template), 'utf8') } catch (error) {
    process.stderr.write(`[FAIL] TEMPLATE_READ: 无法读取模板：${error.message}\n`)
    return 2
  }
  let rendered
  try {
    rendered = renderTemplate(template, {
      DOMAIN: domain.value,
      CERT_FULLCHAIN: certPath.value,
      CERT_KEY: keyPath.value,
      ACME_ROOT: acmeRoot.value,
      UPSTREAM: upstream.value
    })
  } catch (error) {
    process.stderr.write(`[FAIL] ${error.code || 'RENDER'}: ${error.message}\n`)
    return 2
  }

  const configChecks = checkRenderedConfig(rendered, { domain: domain.value })
  for (const check of configChecks) {
    process.stderr.write(`[${check.ok ? 'PASS' : 'FAIL'}] ${check.id}: ${check.message}\n`)
  }
  const certificateFailed = fileChecks.some((check) => check.status === 'fail')
  const configFailed = configChecks.some((check) => !check.ok)
  if (certificateFailed || configFailed) {
    process.stderr.write('\n配置未通过检查，未写入文件。\n')
    return 1
  }

  if (opts.stdout) {
    process.stdout.write(rendered)
  } else {
    const out = path.isAbsolute(opts.out) ? opts.out : path.resolve(ROOT, opts.out)
    try {
      if (fs.existsSync(out) && fs.lstatSync(out).isSymbolicLink()) fail('OUT_SYMLINK', `拒绝写入符号链接：${out}`)
      fs.mkdirSync(path.dirname(out), { recursive: true })
      fs.writeFileSync(out, rendered, 'utf8')
    } catch (error) {
      process.stderr.write(`[FAIL] OUT_WRITE: 无法写入 ${out}：${error.message}\n`)
      return 2
    }
    process.stderr.write(`\n[OK] 已写入 ${out}\n`)
    process.stderr.write('[NEXT] nginx -t && systemctl reload nginx（或等价命令）\n')
  }
  return 0
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
if (import.meta.url === invoked) {
  main().then((code) => { process.exitCode = code }).catch((error) => {
    process.stderr.write(`[FAIL] ${error.code || 'ERROR'}: ${error.message}\n`)
    process.exitCode = 2
  })
}
