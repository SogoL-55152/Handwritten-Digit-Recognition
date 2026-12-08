#!/usr/bin/env node
// Verify a public HTTPS entry end to end from the outside: DNS, TCP, TLS,
// certificate chain/hostname, HTTP->HTTPS redirect, login page, health API,
// optional authenticated SSE, and accidental exposure of internal ports.
//
// Node 22+, standard library only. No credentials are printed or written.

import dns from 'node:dns/promises'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { validateDomain } from './public-deploy-lib.mjs'

const MAX_BODY = 1_000_000
const VERSION = 1
const UNVERIFIED = [
  'ICP 备案、域名归属、证书签发/续期和微信平台配置不由本工具验证。',
  '小程序真机、微信开发者工具合法域名校验、隐私政策与类目资质需要人工验收。',
  '未提供管理员凭据时，SSE 只验证路由存在，不验证首帧推送。',
  '端口暴露检查从运行本工具的机器发起；请在外部网络运行，服务器本机结果不算证据。'
]

export class VerifyError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}
function fail(code, message) { throw new VerifyError(code, message) }
function authority(host) { return net.isIP(host) === 6 ? `[${host}]` : host }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

export function parseSan(value) {
  const dnsNames = []
  const ips = []
  for (const part of String(value || '').split(/,\s*/)) {
    const dnsMatch = /^DNS:(.+)$/i.exec(part)
    if (dnsMatch) { dnsNames.push(dnsMatch[1].trim().toLowerCase()); continue }
    const ipMatch = /^IP Address:(.+)$/i.exec(part)
    if (ipMatch) ips.push(ipMatch[1].trim().toLowerCase())
  }
  return { dnsNames, ips }
}

export function wildcardMatch(pattern, host) {
  const wanted = String(pattern || '').toLowerCase()
  const actual = String(host || '').toLowerCase()
  if (!wanted.startsWith('*.')) return wanted === actual
  const suffix = wanted.slice(2)
  if (!actual.endsWith(`.${suffix}`)) return false
  const prefix = actual.slice(0, -(suffix.length + 1))
  return prefix.length > 0 && !prefix.includes('.')
}

export function daysUntil(value, now = Date.now()) {
  const expires = new Date(value).getTime()
  if (!Number.isFinite(expires)) return null
  return Math.floor((expires - now) / 86400000)
}

export function certMatchesHost(certificate, host) {
  if (!certificate || typeof certificate !== 'object') return false
  const san = parseSan(certificate.subjectaltname || certificate.subjectAltName || '')
  const wanted = String(host || '').toLowerCase()
  if (san.dnsNames.some((pattern) => wildcardMatch(pattern, wanted))) return true
  if (net.isIP(wanted) && san.ips.includes(wanted)) return true
  const commonName = certificate.subject && certificate.subject.CN
  return Boolean(commonName && wildcardMatch(commonName, wanted))
}

export function validateTarget(value, options = {}) {
  const errors = []
  let url
  try { url = new URL(String(value)) } catch { return { ok: false, url: null, errors: ['URL 无法解析'] } }
  if (url.protocol !== 'https:') errors.push('必须是 https:// 地址')
  if (url.username || url.password) errors.push('URL 不能带用户名或密码')
  if (url.search || url.hash) errors.push('URL 不能带查询串或片段')
  if (url.pathname !== '/' && url.pathname !== '') errors.push('URL 不能带路径，只填 origin（例如 https://hdr.university.edu.cn）')
  const port = url.port ? Number(url.port) : 443
  if (!options.allowPrivate && port !== 443) errors.push('公网验收只允许 443 端口（微信 request 域名不能带端口）')
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const domain = validateDomain(hostname, { allowPrivate: Boolean(options.allowPrivate) })
  if (!domain.ok) errors.push(...domain.errors)
  return { ok: errors.length === 0, url, host: hostname, port, errors }
}

function request(target, options = {}) {
  return new Promise((resolve, reject) => {
    const url = target instanceof URL ? target : new URL(String(target))
    const isHttps = url.protocol === 'https:'
    const transport = isHttps ? https : http
    const timeout = options.timeout || 15000
    const hostname = url.hostname.replace(/^\[|\]$/g, '')
    const req = transport.request({
      protocol: url.protocol,
      hostname,
      port: url.port || (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: options.method || 'GET',
      headers: { 'User-Agent': `hdr-public-verify/${VERSION}`, ...(options.headers || {}) },
      rejectUnauthorized: isHttps ? options.rejectUnauthorized !== false : undefined,
      servername: isHttps && net.isIP(hostname) === 0 ? hostname : undefined,
      timeout,
      agent: false
    }, (res) => {
      const chunks = []
      let size = 0
      let truncated = false
      res.on('data', (chunk) => {
        if (size < MAX_BODY) chunks.push(chunk.subarray(0, Math.max(0, MAX_BODY - size)))
        size += chunk.length
        if (size > MAX_BODY) truncated = true
      })
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        truncated
      }))
      res.on('error', reject)
    })
    req.on('timeout', () => req.destroy(Object.assign(new Error('请求超时'), { code: 'ETIMEDOUT' })))
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

function inspectTls(host, port, insecure) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host,
      port,
      servername: net.isIP(host) === 0 ? host : undefined,
      rejectUnauthorized: !insecure,
      ALPNProtocols: ['http/1.1'],
      timeout: 15000
    })
    let settled = false
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch { /* ignore */ }
      callback(value)
    }
    socket.once('secureConnect', () => {
      const certificate = socket.getPeerCertificate(true)
      const chain = []
      const seen = new Set()
      let current = certificate
      while (current && Object.keys(current).length && chain.length < 10) {
        const fingerprint = current.fingerprint256 || current.fingerprint
        if (fingerprint && seen.has(fingerprint)) break
        if (fingerprint) seen.add(fingerprint)
        chain.push(current)
        const issuer = current.issuerCertificate
        if (!issuer || issuer === current) break
        if (issuer.fingerprint256 && issuer.fingerprint256 === current.fingerprint256) break
        current = issuer
      }
      finish(resolve, {
        authorized: socket.authorized,
        authorizationError: socket.authorizationError,
        protocol: socket.getProtocol(),
        cipher: socket.getCipher() ? socket.getCipher().name : '',
        certificate,
        chainLength: chain.length,
        reused: socket.isSessionReused()
      })
    })
    socket.once('error', (error) => finish(reject, error))
    socket.once('timeout', () => finish(reject, Object.assign(new Error('TLS 握手超时'), { code: 'ETIMEDOUT' })))
  })
}

function readSseFirstFrame(target, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(target)
    let timer = null
    const hostname = url.hostname.replace(/^\[|\]$/g, '')
    const req = https.request({
      hostname,
      port: url.port || 443,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
        'User-Agent': `hdr-public-verify/${VERSION}`,
        ...(options.headers || {})
      },
      rejectUnauthorized: options.rejectUnauthorized !== false,
      servername: net.isIP(hostname) === 0 ? hostname : undefined,
      agent: false
    }, (res) => {
      const chunks = []
      let size = 0
      let settled = false
      const finish = (value) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        try { res.destroy() } catch { /* ignore */ }
        try { req.destroy() } catch { /* ignore */ }
        resolve(value)
      }
      const current = () => Buffer.concat(chunks).toString('utf8')
      res.on('data', (chunk) => {
        if (size < 65536) chunks.push(chunk.subarray(0, Math.max(0, 65536 - size)))
        size += chunk.length
        const text = current()
        if (text.includes('\n\n') || text.includes('\r\n\r\n') || size >= 65536) {
          finish({ status: res.statusCode, headers: res.headers, frame: text, timedOut: false })
        }
      })
      res.on('end', () => finish({ status: res.statusCode, headers: res.headers, frame: current(), timedOut: false }))
      res.on('error', (error) => finish({ status: res.statusCode, headers: res.headers, frame: current(), error }))
      timer = setTimeout(() => finish({ status: res.statusCode, headers: res.headers, frame: current(), timedOut: true }), options.timeout || 15000)
    })
    req.on('timeout', () => req.destroy(Object.assign(new Error('SSE 请求超时'), { code: 'ETIMEDOUT' })))
    req.on('error', reject)
    req.end()
  })
}

function canConnect(host, port, timeout = 3000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch { /* ignore */ }
      resolve(value)
    }
    socket.setTimeout(timeout)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

function parseArgs(argv) {
  const options = {
    baseUrl: '',
    username: '',
    passwordEnv: 'HDR_VERIFY_PASSWORD',
    tokenEnv: 'HDR_VERIFY_TOKEN',
    jsonOut: '',
    insecure: false,
    allowPrivate: false,
    skipExposure: false,
    skipSseAuth: false,
    httpPort: 80,
    exposurePorts: [8080, 5001, 13316, 16379, 3306, 6379],
    expectIp: [],
    timeout: 15000,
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
      case '--base-url': options.baseUrl = next(); break
      case '--username': options.username = next(); break
      case '--password-env': options.passwordEnv = next(); break
      case '--token-env': options.tokenEnv = next(); break
      case '--json-out': options.jsonOut = next(); break
      case '--insecure': options.insecure = true; break
      case '--allow-private-host': options.allowPrivate = true; break
      case '--skip-exposure': options.skipExposure = true; break
      case '--skip-sse-auth': options.skipSseAuth = true; break
      case '--http-port': options.httpPort = Number(next()); break
      case '--exposure-ports':
        options.exposurePorts = next().split(',').map((value) => Number(value.trim())).filter((value) => Number.isInteger(value) && value > 0 && value <= 65535)
        break
      case '--expect-ip': options.expectIp = next().split(',').map((value) => value.trim()).filter(Boolean); break
      case '--timeout': options.timeout = Number(next()); break
      case '--self-test': options.selfTest = true; break
      case '--help':
      case '-h': options.help = true; break
      default: fail('ARG_UNKNOWN', `未知参数：${arg}`)
    }
  }
  if (!Number.isInteger(options.httpPort) || options.httpPort < 1 || options.httpPort > 65535) fail('HTTP_PORT_INVALID', '--http-port 必须是 1–65535')
  if (!Number.isFinite(options.timeout) || options.timeout < 1000 || options.timeout > 60000) fail('TIMEOUT_INVALID', '--timeout 必须在 1000–60000 毫秒之间')
  return options
}

function printHelp() {
  process.stdout.write(`用法（Node 22+，无依赖）：
  node scripts/verify-public-access.mjs --base-url https://<真实域名> [选项]

必填：
  --base-url <origin>      只填 https origin，不带端口/路径/查询串

可选：
  --username <name>        管理员账号；密码从环境变量读取以避开命令历史
  --password-env <name>    密码环境变量名，默认 HDR_VERIFY_PASSWORD
  --token-env <name>       直接使用已有 Bearer token 的环境变量名，默认 HDR_VERIFY_TOKEN
  --json-out <path>        把完整结果写入 JSON（便于留档）
  --skip-sse-auth          跳过登录/票据/SSE 首帧检查
  --skip-exposure          跳过 8080/5001/13316/16379/3306/6379 暴露检查
  --exposure-ports <list>  自定义要检查的端口，逗号分隔
  --expect-ip <list>       期望解析到的 IP，逗号分隔（可选）
  --timeout <ms>           单次请求超时，默认 15000
  --insecure               不校验证书链（仅本机/预演；不能作为验收证据）
  --allow-private-host     允许本机/私网地址和自定义端口（仅本机预演）
  --http-port <port>       检查 80 跳转时使用的端口，默认 80（仅预演）
  --self-test              运行内置校验用例
  --help                   显示本帮助

退出码：0 无失败项；1 有失败项；2 参数错误。
本工具不申请证书、不配置微信、不替代真机验收。
`)
}

function runSelfTest() {
  let passed = 0
  let failed = 0
  const ok = (condition, name) => {
    if (condition) { passed += 1; process.stdout.write(`[PASS] ${name}\n`) }
    else { failed += 1; process.stderr.write(`[FAIL] ${name}\n`) }
  }
  const targets = [
    ['https://hdr.university.edu.cn', true],
    ['https://HDR.University.EDU.CN', true],
    ['http://hdr.university.edu.cn', false],
    ['https://10.63.1.2', false],
    ['https://localhost', false],
    ['https://hdr.university.edu.cn/login', false],
    ['https://hdr.university.edu.cn:8443', false],
    ['https://example.com', false],
    ['https://user:pass@hdr.university.edu.cn', false],
    ['https://hdr.university.edu.cn/?x=1', false]
  ]
  for (const [value, expected] of targets) ok(validateTarget(value).ok === expected, `target ${value} -> ${expected}`)
  ok(validateTarget('https://127.0.0.1:8443', { allowPrivate: true }).ok, '预演模式允许本机地址和端口')
  ok(validateTarget('https://[::1]:8443', { allowPrivate: true }).ok, '预演模式允许 IPv6 本机地址')
  ok(validateTarget('https://127.0.0.1:8443').ok === false, '非预演模式拒绝本机地址')

  const san = parseSan('DNS:hdr.university.edu.cn, DNS:*.university.edu.cn, IP Address:203.0.113.8')
  ok(san.dnsNames.length === 2 && san.ips.length === 1, '解析 SAN 的 DNS/IP')
  ok(wildcardMatch('*.university.edu.cn', 'hdr.university.edu.cn'), '通配符匹配一级子域')
  ok(!wildcardMatch('*.university.edu.cn', 'a.b.university.edu.cn'), '通配符不匹配多级子域')
  ok(wildcardMatch('hdr.university.edu.cn', 'HDR.University.EDU.CN'), '主机名大小写不敏感')
  ok(daysUntil('Jan 01 2030 00:00:00 GMT', Date.parse('2029-01-01T00:00:00Z')) === 365, '计算证书剩余天数')
  ok(daysUntil('not-a-date') === null, '无效日期返回 null')
  ok(certMatchesHost({ subjectaltname: 'DNS:*.university.edu.cn', subject: {} }, 'hdr.university.edu.cn'), '证书 SAN 覆盖域名')
  ok(!certMatchesHost({ subjectaltname: 'DNS:*.university.edu.cn', subject: {} }, 'a.b.university.edu.cn'), '证书 SAN 不覆盖多级子域')
  ok(certMatchesHost({ subject: { CN: 'hdr.university.edu.cn' } }, 'hdr.university.edu.cn'), '无 SAN 时回退 CN')
  ok(authority('2001:db8::1') === '[2001:db8::1]', 'IPv6 authority 加方括号')

  process.stdout.write(`\nself-test: ${passed} passed, ${failed} failed\n`)
  return failed === 0 ? 0 : 1
}

async function main(argv = process.argv.slice(2)) {
  let options
  try { options = parseArgs(argv) } catch (error) {
    process.stderr.write(`[FAIL] ${error.code || 'ARG_ERROR'}: ${error.message}\n`)
    return 2
  }
  if (options.help) { printHelp(); return 0 }
  if (options.selfTest) return runSelfTest()
  if (!options.baseUrl) {
    process.stderr.write('[FAIL] 缺少 --base-url\n')
    return 2
  }

  const target = validateTarget(options.baseUrl, { allowPrivate: options.allowPrivate })
  if (!target.ok) {
    for (const message of target.errors) process.stderr.write(`[FAIL] ${message}\n`)
    return 2
  }
  const host = target.host
  const base = target.url.origin
  const tlsPort = target.url.port ? Number(target.url.port) : 443
  const startedAt = new Date()
  const checks = []
  const add = (id, name, status, detail) => checks.push({ id, name, status, detail: detail || '' })
  const attempt = async (id, name, fn) => {
    try {
      const result = await fn()
      add(id, name, result.status, result.detail)
      return result
    } catch (error) {
      add(id, name, 'fail', `${error.code || 'ERROR'}: ${error.message}`)
      return null
    }
  }

  process.stdout.write(`目标：${base}\n时间：${startedAt.toISOString()}\n\n`)
  if (options.insecure) add('insecure', '安全模式', 'warn', '--insecure：证书链未校验，结果不能作为上线验收证据')
  if (options.allowPrivate) add('private-host', '安全模式', 'warn', '--allow-private-host：允许本机/私网地址，结果不能作为上线验收证据')

  let addresses = []
  await attempt('dns', 'DNS 解析', async () => {
    const records = await dns.lookup(host, { all: true })
    addresses = records.filter((record) => record.family === 4 || record.family === 6)
    if (!addresses.length) throw new Error('没有 A/AAAA 记录')
    if (options.expectIp.length) {
      const actual = new Set(addresses.map((record) => record.address.toLowerCase()))
      const missing = options.expectIp.filter((ip) => !actual.has(ip.toLowerCase()))
      if (missing.length) throw new Error(`解析结果缺少期望 IP：${missing.join(', ')}`)
    }
    return { status: 'pass', detail: addresses.map((record) => `${record.address}/${record.family === 6 ? 'AAAA' : 'A'}`).join(', ') }
  })

  await attempt('tcp', `TCP ${tlsPort}`, async () => {
    const connected = await canConnect(host, tlsPort, 8000)
    if (!connected) throw new Error(`TCP ${tlsPort} 不可达`)
    return { status: 'pass', detail: `TCP ${tlsPort} 可建立连接` }
  })

  let tlsInfo = null
  await attempt('tls-handshake', 'TLS 握手', async () => {
    tlsInfo = await inspectTls(host, tlsPort, options.insecure)
    return { status: 'pass', detail: `${tlsInfo.protocol || '未知协议'} / ${tlsInfo.cipher || '未知套件'}` }
  })
  if (tlsInfo) {
    const protocolOk = ['TLSv1.2', 'TLSv1.3'].includes(tlsInfo.protocol)
    add('tls-version', 'TLS 版本', protocolOk ? 'pass' : 'fail', `${tlsInfo.protocol || '未知'}（要求 TLS 1.2/1.3）`)
    if (options.insecure) {
      add('tls-trust', '证书信任链', 'warn', `--insecure：未校验（${tlsInfo.authorizationError || '已知不信任'}）`)
    } else {
      add('tls-trust', '证书信任链', tlsInfo.authorized ? 'pass' : 'fail', tlsInfo.authorized ? '系统信任链校验通过' : String(tlsInfo.authorizationError || '证书不受信任'))
    }
    add('tls-host', '证书域名', certMatchesHost(tlsInfo.certificate, host) ? 'pass' : 'fail', certMatchesHost(tlsInfo.certificate, host) ? `证书覆盖 ${host}` : `证书不覆盖 ${host}`)
    const days = daysUntil(tlsInfo.certificate.valid_to)
    add('tls-expiry', '证书有效期', days === null ? 'warn' : days < 0 ? 'fail' : days < 14 ? 'warn' : 'pass',
      days === null ? '无法读取有效期' : `剩余 ${days} 天（${tlsInfo.certificate.valid_to}）`)
    add('tls-chain', '证书链', tlsInfo.chainLength >= 2 ? 'pass' : 'warn',
      `握手链长度 ${tlsInfo.chainLength}（完整链至少 2：叶子 + 中间证书）`)
  }

  await attempt('http-redirect', 'HTTP -> HTTPS 跳转', async () => {
    const response = await request(`http://${authority(host)}:${options.httpPort}/`, { timeout: options.timeout })
    const statusOk = [301, 302, 307, 308].includes(response.status)
    const location = String(response.headers.location || '')
    let locationOk = false
    try {
      const parsed = new URL(location, `http://${authority(host)}:${options.httpPort}/`)
      const locationHost = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
      locationOk = parsed.protocol === 'https:' && locationHost === host
      if (!options.allowPrivate) locationOk = locationOk && (!parsed.port || parsed.port === '443')
    } catch { /* 保留 false */ }
    if (!statusOk || !locationOk) throw new Error(`HTTP ${response.status}，Location=${location || '(缺失)'}`)
    return { status: 'pass', detail: `HTTP ${response.status} -> ${location}` }
  })

  await attempt('login', '登录页 /login', async () => {
    const response = await request(`${base}/login`, { timeout: options.timeout, rejectUnauthorized: !options.insecure })
    const contentType = String(response.headers['content-type'] || '')
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`)
    if (!/text\/html/i.test(contentType)) throw new Error(`Content-Type=${contentType || '(缺失)'}`)
    if (response.body.length < 200) throw new Error('响应体过短，可能不是前端页面')
    return { status: 'pass', detail: `HTTP 200，HTML ${response.body.length} 字节` }
  })

  await attempt('health', '后端健康 /api/health', async () => {
    const response = await request(`${base}/api/health`, { timeout: options.timeout, rejectUnauthorized: !options.insecure })
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`)
    let payload
    try { payload = JSON.parse(response.body) } catch { throw new Error('响应不是 JSON') }
    const status = payload && payload.data && payload.data.status
    if (status !== 'UP') throw new Error(`data.status=${status || '(缺失)'}，期望 UP`)
    return { status: 'pass', detail: 'HTTP 200，data.status=UP' }
  })

  await attempt('sse-route', 'SSE 路由 /api/v2/admin/training/tasks/events', async () => {
    const response = await request(`${base}/api/v2/admin/training/tasks/events`, { timeout: options.timeout, rejectUnauthorized: !options.insecure })
    if ([401, 403].includes(response.status)) return { status: 'pass', detail: `HTTP ${response.status}，鉴权生效（未建流）` }
    if (response.status === 200) {
      const contentType = String(response.headers['content-type'] || '')
      if (contentType.startsWith('text/event-stream')) return { status: 'warn', detail: '未带票据也建立了 SSE 流，请确认后端鉴权' }
      return { status: 'warn', detail: 'HTTP 200 但不是 text/event-stream' }
    }
    throw new Error(`HTTP ${response.status}（路由不存在或被代理改写）`)
  })

  const token = process.env[options.tokenEnv] || ''
  const password = process.env[options.passwordEnv] || ''
  if (options.skipSseAuth) {
    add('sse-auth', 'SSE 鉴权首帧', 'skip', '--skip-sse-auth')
  } else if (!token && !(options.username && password)) {
    add('sse-auth', 'SSE 鉴权首帧', 'skip', `未提供 ${options.tokenEnv} 或 --username + ${options.passwordEnv}，只验证了路由存在`)
  } else {
    await attempt('sse-auth', 'SSE 鉴权首帧', async () => {
      let bearer = token
      if (!bearer) {
        const login = await request(`${base}/api/v2/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: options.username, password }),
          timeout: options.timeout,
          rejectUnauthorized: !options.insecure
        })
        if (login.status !== 200) throw new Error(`登录 HTTP ${login.status}`)
        let data
        try { data = JSON.parse(login.body).data } catch { throw new Error('登录响应不是约定的 JSON') }
        if (!data || typeof data.token !== 'string' || !data.token) throw new Error('登录响应缺少 token')
        bearer = data.token
      }
      const ticketResponse = await request(`${base}/api/v2/admin/training/tasks/events/ticket`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}` },
        timeout: options.timeout,
        rejectUnauthorized: !options.insecure
      })
      if (ticketResponse.status !== 200) throw new Error(`票据 HTTP ${ticketResponse.status}`)
      let ticket
      try { ticket = JSON.parse(ticketResponse.body).data.ticket } catch { throw new Error('票据响应不是约定的 JSON') }
      if (typeof ticket !== 'string' || !ticket) throw new Error('票据响应缺少 ticket')
      const stream = await readSseFirstFrame(`${base}/api/v2/admin/training/tasks/events?ticket=${encodeURIComponent(ticket)}`, {
        timeout: options.timeout,
        rejectUnauthorized: !options.insecure
      })
      if (stream.status !== 200) throw new Error(`SSE HTTP ${stream.status}`)
      const contentType = String(stream.headers['content-type'] || '')
      if (!contentType.startsWith('text/event-stream')) throw new Error(`SSE Content-Type=${contentType || '(缺失)'}`)
      if (stream.timedOut) throw new Error('15 秒内未收到首帧，疑似代理缓冲')
      if (!/ready/i.test(stream.frame || '')) throw new Error('首帧不是 ready 事件')
      return { status: 'pass', detail: '票据换流成功，首帧收到 ready' }
    })
  }

  if (options.skipExposure) {
    add('exposure', '内部端口暴露', 'skip', '--skip-exposure')
  } else {
    for (const port of options.exposurePorts) {
      const open = await canConnect(host, port, 3000)
      add(`exposure-${port}`, `端口 ${port} 暴露`, open ? 'fail' : 'pass', open ? `从当前网络可连通 ${host}:${port}` : `连接失败/超时（符合预期）`)
    }
  }

  const summary = { pass: 0, fail: 0, warn: 0, skip: 0 }
  for (const check of checks) summary[check.status] += 1
  const ok = summary.fail === 0
  for (const check of checks) {
    const label = check.status.toUpperCase()
    process.stdout.write(`[${label}] ${check.name}：${check.detail}\n`)
  }
  process.stdout.write(`\n汇总：pass=${summary.pass} fail=${summary.fail} warn=${summary.warn} skip=${summary.skip}\n`)
  process.stdout.write(ok ? '结论：未发现失败项。\n' : '结论：存在失败项，不能上线。\n')

  if (options.jsonOut) {
    const report = {
      tool: 'verify-public-access',
      version: VERSION,
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      baseUrl: base,
      host,
      insecure: options.insecure,
      allowPrivate: options.allowPrivate,
      ok,
      summary,
      checks,
      unverified: UNVERIFIED
    }
    try {
      fs.mkdirSync(path.dirname(path.resolve(options.jsonOut)), { recursive: true })
      fs.writeFileSync(path.resolve(options.jsonOut), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
      process.stdout.write(`证据已写入 ${path.resolve(options.jsonOut)}\n`)
    } catch (error) {
      process.stderr.write(`[FAIL] 无法写入 JSON：${error.message}\n`)
      return 2
    }
  }
  return ok ? 0 : 1
}

const invoked = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
if (import.meta.url === invoked) {
  main().then((code) => { process.exitCode = code }).catch((error) => {
    process.stderr.write(`[FAIL] ${error.code || 'ERROR'}: ${error.message}\n`)
    process.exitCode = 2
  })
}
