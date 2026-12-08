import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  validateAbsolutePosixPath,
  validateDomain,
  validateUpstream
} from '../public-deploy-lib.mjs'
import {
  RenderError,
  TEMPLATE_PATH,
  checkRenderedConfig,
  countCertificates,
  renderTemplate
} from '../render-public-nginx.mjs'
import {
  certMatchesHost,
  daysUntil,
  parseSan,
  validateTarget,
  wildcardMatch
} from '../verify-public-access.mjs'

test('域名校验：接受真实公网域名，拒绝 IP/本机/示例值/带端口或路径', () => {
  for (const value of ['hdr.university.edu.cn', 'HDR.University.EDU.CN', 'hdr.university.edu.cn.']) {
    assert.equal(validateDomain(value).ok, true, value)
  }
  for (const value of [
    '10.63.1.2',
    'localhost',
    'hdr.local',
    'hdr.test',
    'hdr.example.edu.cn',
    'your-domain.com',
    'https://hdr.university.edu.cn',
    'hdr.university.edu.cn/login',
    '-bad.university.edu.cn',
    'hdr..university.edu.cn',
    'hdr',
    'hdr.university.edu.cn:443'
  ]) {
    assert.equal(validateDomain(value).ok, false, value)
  }
  assert.equal(validateDomain('hdr.university.edu.cn').value, 'hdr.university.edu.cn')
})

test('上游校验：接受本机/容器地址，拒绝裸地址、协议前缀和非法端口', () => {
  for (const value of ['127.0.0.1:8088', 'localhost:8080', 'backend:8080', '[::1]:8088']) {
    assert.equal(validateUpstream(value).ok, true, value)
  }
  for (const value of ['127.0.0.1', 'http://127.0.0.1:8088', '0.0.0.0:8088', '127.0.0.1:99999', 'host:0']) {
    assert.equal(validateUpstream(value).ok, false, value)
  }
})

test('路径校验：只接受 Linux 绝对路径且拒绝 ..', () => {
  assert.equal(validateAbsolutePosixPath('/etc/nginx/hdr.conf').ok, true)
  for (const value of ['relative.conf', '/var/www/../etc', 'C:\\nginx\\hdr.conf', '']) {
    assert.equal(validateAbsolutePosixPath(value).ok, false, value)
  }
})

test('模板渲染：替换全部占位符并通过 B3 配置检查', () => {
  const template = fs.readFileSync(TEMPLATE_PATH, 'utf8')
  const values = {
    DOMAIN: 'hdr.university.edu.cn',
    CERT_FULLCHAIN: '/etc/letsencrypt/live/hdr.university.edu.cn/fullchain.pem',
    CERT_KEY: '/etc/letsencrypt/live/hdr.university.edu.cn/privkey.pem',
    ACME_ROOT: '/var/www/acme',
    UPSTREAM: '127.0.0.1:8088'
  }
  const rendered = renderTemplate(template, values)
  assert.equal(rendered.includes('__HDR_'), false)
  assert.match(rendered, /server_name hdr\.university\.edu\.cn;/)
  assert.match(rendered, /listen 443 ssl;/)
  const checks = checkRenderedConfig(rendered, { domain: values.DOMAIN })
  assert.equal(checks.length >= 15, true)
  assert.deepEqual(checks.filter((check) => !check.ok), [])
})

test('模板渲染：缺失渲染值时拒绝', () => {
  const template = fs.readFileSync(TEMPLATE_PATH, 'utf8')
  assert.throws(() => renderTemplate(template, {
    DOMAIN: 'hdr.university.edu.cn',
    CERT_FULLCHAIN: '/etc/hdr/fullchain.pem',
    CERT_KEY: '/etc/hdr/privkey.pem',
    ACME_ROOT: '/var/www/acme'
  }), (error) => error instanceof RenderError && error.code === 'RENDER_VALUES_MISSING')
})

test('配置检查：能发现 SSE 缓冲、520m 和 SSE location 被改坏', () => {
  const template = fs.readFileSync(TEMPLATE_PATH, 'utf8')
  const rendered = renderTemplate(template, {
    DOMAIN: 'hdr.university.edu.cn',
    CERT_FULLCHAIN: '/etc/hdr/fullchain.pem',
    CERT_KEY: '/etc/hdr/privkey.pem',
    ACME_ROOT: '/var/www/acme',
    UPSTREAM: '127.0.0.1:8088'
  })
  const broken = rendered
    .replace(/proxy_buffering off;/g, 'proxy_buffering on;')
    .replace(/client_max_body_size 520m;/g, 'client_max_body_size 6m;')
    .replace(/location = \/api\/v2\/admin\/training\/tasks\/events/g, 'location = /api/nope')
  const failed = checkRenderedConfig(broken, { domain: 'hdr.university.edu.cn' }).filter((check) => !check.ok).map((check) => check.id)
  assert.deepEqual(failed.sort(), ['sse-buffering', 'sse-location', 'upload-limit'].sort())
})

test('证书链计数：fullchain 至少两张证书', () => {
  const one = '-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----\n'
  assert.equal(countCertificates(one), 1)
  assert.equal(countCertificates(one + one), 2)
})

test('验收目标校验：拒绝 http/IP/路径/端口/示例值，预演模式放宽', () => {
  for (const value of ['https://hdr.university.edu.cn', 'https://HDR.University.EDU.CN']) {
    assert.equal(validateTarget(value).ok, true, value)
  }
  for (const value of [
    'http://hdr.university.edu.cn',
    'https://10.63.1.2',
    'https://localhost',
    'https://hdr.university.edu.cn/login',
    'https://hdr.university.edu.cn:8443',
    'https://example.com',
    'https://user:pass@hdr.university.edu.cn',
    'https://hdr.university.edu.cn/?x=1'
  ]) {
    assert.equal(validateTarget(value).ok, false, value)
  }
  assert.equal(validateTarget('https://127.0.0.1:8443', { allowPrivate: true }).ok, true)
  assert.equal(validateTarget('https://[::1]:8443', { allowPrivate: true }).ok, true)
})

test('证书 SAN/CN 与域名匹配，通配符只匹配一级', () => {
  const cert = { subjectaltname: 'DNS:hdr.university.edu.cn, DNS:*.university.edu.cn, IP Address:203.0.113.8', subject: {} }
  assert.equal(certMatchesHost(cert, 'hdr.university.edu.cn'), true)
  assert.equal(certMatchesHost(cert, 'a.b.university.edu.cn'), false)
  assert.equal(certMatchesHost(cert, '203.0.113.8'), true)
  assert.equal(certMatchesHost({ subject: { CN: 'hdr.university.edu.cn' } }, 'hdr.university.edu.cn'), true)
  assert.equal(wildcardMatch('*.university.edu.cn', 'hdr.university.edu.cn'), true)
  assert.equal(wildcardMatch('*.university.edu.cn', 'a.b.university.edu.cn'), false)
})

test('证书有效期与 SAN 解析', () => {
  assert.equal(daysUntil('Jan 01 2030 00:00:00 GMT', Date.parse('2029-01-01T00:00:00Z')), 365)
  assert.equal(daysUntil('not-a-date'), null)
  const san = parseSan('DNS:hdr.university.edu.cn, DNS:*.university.edu.cn, IP Address:203.0.113.8')
  assert.deepEqual(san.dnsNames, ['hdr.university.edu.cn', '*.university.edu.cn'])
  assert.deepEqual(san.ips, ['203.0.113.8'])
})
