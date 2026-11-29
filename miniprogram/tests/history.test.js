const assert = require('node:assert/strict')
const { test, beforeEach } = require('node:test')
const { mapRecent, fetchRecent, fetchImageBase64 } = require('../utils/history')

const STORAGE_KEY = 'hdr_v2_session'
const ORIGIN = 'http://127.0.0.1:8080'

function storedSession(overrides = {}) {
  return { token: 't1', origin: ORIGIN, workspaceId: '9007199254741001', user: { id: '1' }, ...overrides }
}

beforeEach(() => {
  const storage = new Map()
  let requestTask
  const wx = {
    getStorageSync: (key) => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: (key) => storage.delete(key),
    request(options) { requestTask = options; return { abort() {} } },
    getAccountInfoSync: () => ({ miniProgram: { envVersion: 'develop' } }),
    getRandomValues: () => ({ randomValues: new Uint8Array(16) })
  }
  global.wx = wx
  global.getApp = () => ({
    _runtimeOptions: {
      envVersion: 'develop',
      publicConfig: { mode: 'development', apiBaseUrl: ORIGIN, operator: '', contact: '', privacyVersion: '' }
    },
    globalData: {}
  })
  const base = { token: 't1', origin: ORIGIN, workspaceId: '9007199254741001', user: { id: '1' } }
  wx.setStorageSync(STORAGE_KEY, base)
  global.__wxRequestTask = () => requestTask
})

function settleRequest(data, statusCode = 200) {
  const task = global.__wxRequestTask()
  assert.ok(task, 'expected a wx.request to be issued')
  task.success({ statusCode, data: statusCode === 200 && data instanceof ArrayBuffer ? data : { code: 0, message: 'ok', data } })
}
function settleUpload(data) {
  const task = global.__wxRequestTask()
  assert.ok(task, 'expected a wx.request to be issued')
  task.success({ statusCode: 200, data: { code: 0, message: 'ok', data } })
}

test('mapRecent maps single, multi, failed and rejected rows', () => {
  const single = mapRecent({
    id: '1', status: 'SUCCEEDED', digit: 7, resultText: null, accepted: true, confidence: 0.99,
    failureCode: null, processingMs: 22, modelVersion: 'w4-task-8-a1', source: 'MINIPROGRAM', createdAt: '2026-11-29T01:00:00Z', workspaceId: '1'
  })
  assert.equal(single.kind, 'single')
  assert.equal(single.label, '7')
  assert.equal(single.accepted, true)
  assert.equal(single.failed, false)
  assert.equal(single.confidencePercent, '99.0')

  const multi = mapRecent({
    id: '2', status: 'SUCCEEDED', digit: null, resultText: '351', accepted: false, confidence: null,
    failureCode: null, processingMs: 90, modelVersion: 'w4-task-8-a1', source: 'MINIPROGRAM', createdAt: '2026-11-29T01:01:00Z', workspaceId: '1'
  })
  assert.equal(multi.kind, 'multi')
  assert.equal(multi.label, '351')
  assert.equal(multi.rejected, true)

  const failed = mapRecent({
    id: '3', status: 'FAILED', digit: null, resultText: null, accepted: false, confidence: null,
    failureCode: 'BLANK_IMAGE', processingMs: null, modelVersion: null, source: 'MINIPROGRAM', createdAt: '2026-11-29T01:02:00Z', workspaceId: '1'
  })
  assert.equal(failed.failed, true)
  assert.equal(failed.label, '—')
  assert.equal(failed.failureCode, 'BLANK_IMAGE')

  assert.equal(mapRecent({}), null)
  assert.equal(mapRecent({ id: '', status: 'SUCCEEDED' }), null)
})

test('fetchRecent lists and maps the server rows', async () => {
  const promise = fetchRecent({ limit: 20 })
  const task = global.__wxRequestTask()
  assert.ok(task.url.endsWith('/statistics/recent?limit=20'))
  assert.equal(task.header.Authorization, 'Bearer t1')
  settleRequest([{
    id: '10', status: 'SUCCEEDED', digit: 3, resultText: null, accepted: true, confidence: 0.9,
    failureCode: null, processingMs: 15, modelVersion: 'w4-task-8-a1', source: 'MINIPROGRAM', createdAt: '2026-11-29T02:00:00Z', workspaceId: '1'
  }])
  const rows = await promise
  assert.equal(rows.length, 1)
  assert.equal(rows[0].label, '3')
})

test('fetchRecent rejects a non-array body', async () => {
  const promise = fetchRecent({ limit: 5 })
  settleRequest({ nope: true })
  await assert.rejects(promise, /格式错误/)
})

test('fetchRecent exposes abort on the mapped promise so page unload can cancel in-flight lists', async () => {
  const promise = fetchRecent({ limit: 5 })
  assert.equal(typeof promise.abort, 'function')
  promise.abort()
  await assert.rejects(promise, /已取消/)
})

test('fetchImageBase64 decodes arraybuffer bytes into a data URL', async () => {
  const promise = fetchImageBase64('10')
  const task = global.__wxRequestTask()
  assert.ok(task.url.endsWith('/recognitions/10/image'))
  assert.equal(task.responseType, 'arraybuffer')
  assert.equal(task.header.Authorization, 'Bearer t1')
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
  settleRequest(bytes.buffer)
  const url = await promise
  assert.equal(url, 'data:image/png;base64,iVBORw==')
})

test('fetchImageBase64 reports a clear error for 404 and network failures', async () => {
  const missing = fetchImageBase64('10')
  global.__wxRequestTask().success({ statusCode: 404, data: new ArrayBuffer(0) })
  await assert.rejects(missing, /没有保存图片/)

  const offline = fetchImageBase64('10')
  global.__wxRequestTask().fail({ errMsg: 'request:fail timeout' })
  await assert.rejects(offline, /超时/)
})
