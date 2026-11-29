const assert = require('node:assert/strict')
const { test, beforeEach } = require('node:test')
const {
  CONSENT_KEY, readConsent, writeConsent, validateFeedbackLabel, validateMultiLabel,
  buildFeedbackForm, buildMultiFeedbackForm, feedbackMessage
} = require('../utils/feedback')

beforeEach(() => {
  const storage = new Map()
  global.wx = {
    getStorageSync: (key) => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value)
  }
})

const singleResult = {
  digit: 7, confidence: 0.99, modelVersion: 'w4-task-8-a1', recognitionId: '280', requestId: 'r-1'
}
const multiResult = {
  text: '351', confidence: 0.98, modelVersion: 'w4-task-8-a1', recognitionId: '281', requestId: 'r-2'
}

test('consent persists as a single storage flag', () => {
  assert.equal(readConsent(), false)
  writeConsent(true)
  assert.equal(wx.getStorageSync(CONSENT_KEY), '1')
  assert.equal(readConsent(), true)
  writeConsent(false)
  assert.equal(readConsent(), false)
})

test('single labels accept only 0-9', () => {
  assert.equal(validateFeedbackLabel(7), '')
  assert.equal(validateFeedbackLabel(0), '')
  assert.equal(validateFeedbackLabel(9), '')
  assert.notEqual(validateFeedbackLabel(-1), '')
  assert.notEqual(validateFeedbackLabel(10), '')
  assert.notEqual(validateFeedbackLabel('7'), '')
  assert.notEqual(validateFeedbackLabel(null), '')
})

test('multi labels accept only 1-3 digit strings', () => {
  assert.equal(validateMultiLabel('351'), '')
  assert.equal(validateMultiLabel('7'), '')
  assert.notEqual(validateMultiLabel(''), '')
  assert.notEqual(validateMultiLabel('3512'), '')   // 4 位超出识别上限，已不允许
  assert.notEqual(validateMultiLabel('35127'), '')
  assert.notEqual(validateMultiLabel('3a1'), '')
})

test('single feedback form carries the label, consent and prediction context', () => {
  const form = buildFeedbackForm({ label: 7, consent: true, result: singleResult })
  assert.equal(form.label, '7')
  assert.equal(form.consent, 'true')
  assert.equal(form.source, 'MINIPROGRAM')
  assert.equal(form.predictedDigit, '7')
  assert.equal(form.confidence, '0.99')
  assert.equal(form.modelVersion, 'w4-task-8-a1')
  assert.equal(form.recognitionId, '280')
})

test('multi feedback form carries labelText and predictedText, never a single label', () => {
  const form = buildMultiFeedbackForm({ labelText: '351', consent: true, result: multiResult })
  assert.equal(form.labelText, '351')
  assert.equal(form.predictedText, '351')
  assert.equal(form.consent, 'true')
  assert.equal(form.source, 'MINIPROGRAM')
  assert.equal(form.label, undefined)
  assert.equal(form.predictedDigit, undefined)
})

test('feedback message reflects duplicates and totals', () => {
  assert.equal(feedbackMessage({ duplicate: true, contributedTotal: 12 }), '这张图片之前已经采集过，感谢！你已贡献 12 条。')
  assert.equal(feedbackMessage({ duplicate: false, contributedTotal: 3 }), '已收录，感谢！你已贡献 3 条。')
  assert.equal(feedbackMessage(null), '已收录，感谢！你已贡献 0 条。')
})
