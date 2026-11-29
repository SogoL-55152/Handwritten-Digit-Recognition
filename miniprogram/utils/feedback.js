/** 标注反馈的纯逻辑：同意持久化、表单构造、结果文案（与网页端同契约）。 */

const CONSENT_KEY = 'hdr.consent.v1'

function readConsent() {
  try { return wx.getStorageSync(CONSENT_KEY) === '1' } catch (_) { return false }
}

function writeConsent(value) {
  try { wx.setStorageSync(CONSENT_KEY, value ? '1' : '0') } catch (_) { /* 持久化失败不阻塞识别 */ }
}

/** 单字标签：必须是 0–9。 */
function validateFeedbackLabel(label) {
  if (!Number.isInteger(label) || label < 0 || label > 9) return '请选择你实际写的数字'
  return ''
}

/** 多位标签：1–3 位数字（与识别位数上限一致）。 */
function validateMultiLabel(value) {
  const text = String(value ?? '').trim()
  if (!text) return '请填写你实际写的数字'
  if (!/^[0-9]{1,3}$/.test(text)) return '只能填 1–3 位数字'
  return ''
}

/** 单字采集表单（wx.uploadFile 的 formData，全部字符串化）。 */
function buildFeedbackForm({ label, consent, result, source = 'MINIPROGRAM' }) {
  const form = {
    label: String(label),
    consent: String(Boolean(consent)),
    source
  }
  if (result) {
    if (typeof result.digit === 'number') form.predictedDigit = String(result.digit)
    if (typeof result.confidence === 'number') form.confidence = String(result.confidence)
    if (result.modelVersion) form.modelVersion = String(result.modelVersion)
    if (result.recognitionId) form.recognitionId = String(result.recognitionId)
  }
  return form
}

/** 多位采集表单；labelText 是用户确认的实际数字串。 */
function buildMultiFeedbackForm({ labelText, consent, result, source = 'MINIPROGRAM' }) {
  const form = {
    labelText: String(labelText).trim(),
    consent: String(Boolean(consent)),
    source
  }
  if (result) {
    if (typeof result.text === 'string') form.predictedText = result.text
    if (typeof result.confidence === 'number') form.confidence = String(result.confidence)
    if (result.modelVersion) form.modelVersion = String(result.modelVersion)
    if (result.recognitionId) form.recognitionId = String(result.recognitionId)
  }
  return form
}

function feedbackMessage(response) {
  const total = response && typeof response.contributedTotal === 'number' ? response.contributedTotal : 0
  if (response && response.duplicate) return `这张图片之前已经采集过，感谢！你已贡献 ${total} 条。`
  return `已收录，感谢！你已贡献 ${total} 条。`
}

module.exports = {
  CONSENT_KEY, readConsent, writeConsent,
  validateFeedbackLabel, validateMultiLabel,
  buildFeedbackForm, buildMultiFeedbackForm, feedbackMessage
}
