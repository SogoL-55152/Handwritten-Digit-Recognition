// Shared validation for the public deployment tools.
// Node 22+, standard library only. No network, filesystem or secret access here.

import net from 'node:net'

// Same intent as miniprogram/config/runtime.js: reject obvious sample values
// before they can be baked into a certificate request or a mini-program package.
export const PLACEHOLDER = /(?:example|placeholder|your[-_ .]?(?:domain|name|company|contact|appid)|change[-_ ]?me|待(?:填写|配置|确认|提供)|未配置|示例|占位|请(?:填写|替换)|你的(?:域名|姓名|联系方式)|<[^>]*>|\$\{[^}]*\})|^(?:todo|tbd|test|demo|sample|none|null|undefined|n\/?a|unknown|x+|[-_.?]+)$/i

const SPECIAL_SUFFIX = /(?:^|\.)(?:localhost|localdomain|local|lan|home|internal|intranet|corp|private|onion|test|invalid|example|arpa)$/i
const SAMPLE_LABEL = /(?:^|[.-])(?:todo|tbd|demo|sample)(?:[.-]|$)/i

export function normalizeDomain(value) {
  if (typeof value !== 'string') return ''
  let host = value.trim().toLowerCase().replace(/\.$/, '')
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  return host
}

export function isPrivateAddress(host) {
  const family = net.isIP(host)
  if (family === 4) {
    const parts = host.split('.').map(Number)
    return parts[0] === 0 || parts[0] === 10 || parts[0] === 127 ||
      (parts[0] === 169 && parts[1] === 254) ||
      (parts[0] === 192 && parts[1] === 168) ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
  }
  if (family === 6) {
    const value = host.toLowerCase()
    return value === '::1' || value === '::' ||
      /^f[cd][0-9a-f]{2}:/.test(value) || /^fe[89ab][0-9a-f]:/.test(value)
  }
  return false
}

// Returns { ok, value, errors }. `allowPrivate` exists only for local
// rehearsals; it must never be used to produce acceptance evidence.
export function validateDomain(value, options = {}) {
  const errors = []
  if (typeof value !== 'string') {
    return { ok: false, value: '', errors: ['域名必须是字符串'] }
  }
  const raw = value.trim()
  if (!raw) return { ok: false, value: '', errors: ['域名不能为空'] }
  if (/[\s/\\@?#]/.test(raw)) errors.push('域名不能包含空白、路径、查询串或凭据字符')
  const host = normalizeDomain(raw)
  if (host.length > 253) errors.push('域名长度不能超过 253 个字符')

  const family = net.isIP(host)
  if (family) {
    if (options.allowPrivate) return { ok: true, value: host, errors: [] }
    return { ok: false, value: host, errors: ['IP 地址不能作为公网域名，微信也不接受 IP'] }
  }
  if (options.allowPrivate && host === 'localhost') return { ok: true, value: host, errors: [] }

  const labels = host.split('.')
  if (labels.length < 2) errors.push('域名必须至少有两段（例如 hdr.university.edu.cn）')
  if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    errors.push('域名每段只能使用字母/数字/连字符，且不能以连字符开头或结尾')
  }
  if (!/^[a-z]{2,63}$/.test(labels[labels.length - 1] || '')) errors.push('顶级域必须是 2–63 位字母')
  if (SPECIAL_SUFFIX.test(host)) errors.push('不能使用 localhost/local/lan/home/test/invalid/example 等特殊用途域名')
  if (SAMPLE_LABEL.test(host)) errors.push('域名中不能包含 todo/tbd/demo/sample 等示例字样')
  if (PLACEHOLDER.test(host)) errors.push('域名仍是占位值，请替换为真实已备案域名')

  return { ok: errors.length === 0, value: host, errors }
}

export function validateUpstream(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  const errors = []
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):([0-9]{1,5})$/i.exec(raw)
  if (!match) {
    return { ok: false, value: raw, errors: ['上游必须是 host:port，例如 127.0.0.1:8088'] }
  }
  let host = match[1].toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  const port = Number(match[2])
  if (!(port >= 1 && port <= 65535)) errors.push('端口必须在 1–65535 之间')
  if (host === '0.0.0.0' || host === '::') errors.push('上游不能是 0.0.0.0/::，请指向明确的本机或容器地址')
  if (net.isIP(host) === 0) {
    for (const label of host.split('.')) {
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) {
        errors.push('上游主机名格式不合法')
        break
      }
    }
  }
  const rendered = net.isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`
  return { ok: errors.length === 0, value: rendered, errors }
}

// Renderer targets Linux hosts. Reject Windows drive letters and traversal
// instead of silently producing a config that cannot work.
export function validateAbsolutePosixPath(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  const errors = []
  if (!raw) errors.push('路径不能为空')
  else {
    if (!raw.startsWith('/')) errors.push('必须是 Linux 绝对路径（以 / 开头）')
    if (/[\0\r\n]/.test(raw)) errors.push('路径不能包含控制字符')
    if (raw.split('/').includes('..')) errors.push('路径不能包含 ..')
  }
  return { ok: errors.length === 0, value: raw, errors }
}

export function isPublicHostname(value) {
  return validateDomain(value).ok
}
