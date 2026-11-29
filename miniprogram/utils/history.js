/** 识别历史的纯逻辑：最近列表映射、详情与原图请求。 */

const { getRuntime } = require('../config/runtime')
const { request } = require('./request')
const { snapshot, isSessionCurrent } = require('./session')

/** 后端最近识别行 → 展示行；单字显示数字、多位显示整串。 */
function mapRecent(row) {
  if (!row || typeof row.id !== 'string' || !row.id) return null
  const multi = typeof row.resultText === 'string' && /^[0-9]{2,4}$/.test(row.resultText)
  const digit = multi ? null : row.digit
  const label = multi ? row.resultText : (Number.isInteger(digit) ? String(digit) : '—')
  return {
    id: row.id,
    kind: multi ? 'multi' : 'single',
    label,
    status: row.status,
    accepted: Boolean(row.accepted),
    confidencePercent: typeof row.confidence === 'number' ? (row.confidence * 100).toFixed(1) : null,
    failureCode: row.failureCode || null,
    processingMs: row.processingMs ?? null,
    modelVersion: row.modelVersion || null,
    source: row.source,
    createdAt: row.createdAt,
    failed: row.status === 'FAILED',
    rejected: row.status === 'SUCCEEDED' && row.accepted === false
  }
}

function fetchRecent(options = {}) {
  const saved = options.snapshot || snapshot()
  const limit = Math.max(1, Math.min(50, options.limit || 20))
  const task = request({
    url: `/api/v2/workspaces/${encodeURIComponent(saved.workspaceId)}/statistics/recent?limit=${limit}`,
    snapshot: saved, isCurrent: options.isCurrent
  })
  const mapped = task.then((rows) => {
    if (!Array.isArray(rows)) throw new Error('历史列表响应格式错误')
    return rows.map(mapRecent).filter(Boolean)
  })
  // .then() 派生的 Promise 不继承 abort：显式转发，页面卸载才能取消在途请求
  mapped.abort = () => task.abort()
  return mapped
}

function fetchDetail(id, options = {}) {
  const saved = options.snapshot || snapshot()
  return request({
    url: `/api/v2/workspaces/${encodeURIComponent(saved.workspaceId)}/recognitions/${encodeURIComponent(id)}/detail`,
    snapshot: saved, isCurrent: options.isCurrent
  })
}

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function toBase64(bytes) {
  let result = ''
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index]
    const b = index + 1 < bytes.length ? bytes[index + 1] : 0
    const c = index + 2 < bytes.length ? bytes[index + 2] : 0
    result += BASE64_CHARS[a >> 2] + BASE64_CHARS[((a & 3) << 4) | (b >> 4)]
    if (index + 1 < bytes.length) result += BASE64_CHARS[((b & 15) << 2) | (c >> 6)]
    else result += '='
    if (index + 2 < bytes.length) result += BASE64_CHARS[c & 63]
    else result += '='
  }
  return result
}

/** 原图字节 → base64 data URL。旧记录没有保存图片时后端 404。 */
function fetchImageBase64(id, options = {}) {
  const app = getApp()
  const saved = options.snapshot || snapshot(app)
  const runtime = getRuntime(app)
  const current = () => isSessionCurrent(saved, app) && (!options.isCurrent || options.isCurrent())
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve(value)
    }
    if (!runtime.networkAllowed || !current()) {
      finish(Object.assign(new Error('请求已过期'), { stale: true }))
      return
    }
    wx.request({
      url: `${runtime.apiBaseUrl}/api/v2/workspaces/${encodeURIComponent(saved.workspaceId)}/recognitions/${encodeURIComponent(id)}/image`,
      header: { Authorization: `Bearer ${saved.token}` },
      responseType: 'arraybuffer',
      timeout: 15000,
      success(response) {
        if (!current()) { finish(Object.assign(new Error('请求已过期'), { stale: true })); return }
        if (response.statusCode !== 200) {
          finish(Object.assign(new Error(response.statusCode === 404 ? '该记录没有保存图片' : '图片加载失败'),
            { code: response.statusCode }))
          return
        }
        const bytes = new Uint8Array(response.data)
        finish(null, `data:image/png;base64,${wx.arrayBufferToBase64 ? wx.arrayBufferToBase64(response.data) : toBase64(bytes)}`)
      },
      fail(error) {
        if (!current()) { finish(Object.assign(new Error('请求已过期'), { stale: true })); return }
        finish(Object.assign(new Error(/timeout/i.test(error && error.errMsg || '') ? '请求超时，未自动重试' : '网络异常，请检查服务地址'), { timeout: true }))
      }
    })
  })
}

module.exports = { mapRecent, fetchRecent, fetchDetail, fetchImageBase64 }
