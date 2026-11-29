const { getRuntime } = require('../../config/runtime')
const { request, upload } = require('../../utils/request')
const {
  readSession, clearSession, verifySession, snapshot, isSessionCurrent,
  isWorkspaceCurrent, selectWorkspace, subscribe
} = require('../../utils/session')
const { createRequestId, validWorkspace, validateResult, multiQuery, singleQuery, validateMultiResult } = require('../../utils/recognition')
const { chooseAlbumImage, validateImage } = require('../../utils/image-import')
const {
  readConsent, writeConsent, validateFeedbackLabel, validateMultiLabel,
  buildFeedbackForm, buildMultiFeedbackForm, feedbackMessage
} = require('../../utils/feedback')

const FEEDBACK_LABELS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]
const EMPTY_FEEDBACK = { busy: false, error: '', message: '', sentFor: null, wrongOpen: false, labelText: '' }

Page({
  data: {
    user: null, authorized: false, loading: false, error: '',
    pilot: false, configurationError: '',
    workspaces: [], workspaceIndex: -1, workspace: null, workspaceReady: false, spaceLoading: false,
    hasInk: false, recognizing: false, recognitionError: '', result: null,
    inputKind: 'drawing', imagePath: '', imageInfo: null, imageBusy: false, imageError: '',
    multiEnabled: false, multiDigits: 3, multiBusy: false, multiResult: null, multiError: '',
    consentGiven: false, feedbackLabels: FEEDBACK_LABELS,
    feedback: { ...EMPTY_FEEDBACK }, multiFeedback: { ...EMPTY_FEEDBACK },
    boardFlash: false
  },

  async onShow() {
    if (this._disposed) return
    this._active = true
    const life = this._life = (this._life || 0) + 1
    this._cancelRecognition()
    this._cancelLoads()
    if (!this._intentCurrent(this._pickerIntent)) this._invalidateImage()
    else this._pickerIntent.verifiedLife = null
    if (this._unsubscribe) this._unsubscribe()
    this._unsubscribe = subscribe(() => {
      this._life += 1
      this._cancelRecognition()
      this._cancelLoads()
      this._invalidateImage()
      this._clearBoard()
      if (this._active) this.setData({
        authorized: false, user: null, loading: false, workspaces: [],
        workspace: null, workspaceReady: false, spaceLoading: false, hasInk: false
      })
    })
    const runtime = getRuntime()
    this.setData({ authorized: false, user: null, workspaces: [], workspace: null, workspaceReady: false, error: '', loading: true,
      pilot: runtime.mode === 'pilot', configurationError: runtime.error, consentGiven: readConsent() })
    // Canvas 2D 原生层在页面重新显示后可能残留白块（滑动后消失）。
    // 隐藏-显示切换不能可靠触发原生层重组；改为销毁并重建画板组件
    // （wx:if 重挂载后组件自带的 ready() 会重新初始化，原生层全新）。
    // 代价：返回后画板为空白（与手动重新初始化的效果一致，但全自动）。
    if (this.data.inputKind === 'drawing') {
      this.setData({ boardFlash: true }, () => {
        setTimeout(() => { if (this._active) this.setData({ boardFlash: false }) }, 50)
      })
    }
    const candidate = readSession()
    if (!runtime.networkAllowed) { this.setData({ loading: false }); return }
    if (!candidate) {
      this.setData({ loading: false })
      wx.reLaunch({ url: '/pages/login/login' })
      return
    }
    const saved = snapshot()
    const current = () => this._active && life === this._life && isSessionCurrent(saved)
    try {
      this._verification = verifySession()
      const identity = await this._verification
      if (!current()) return
      this._loadRequest = request({ url: '/api/v2/workspaces', snapshot: saved, isCurrent: current })
      const workspaces = await this._loadRequest
      if (!current()) return
      if (!Array.isArray(workspaces) || workspaces.some((space) => !validWorkspace(space))) {
        throw new Error('空间列表响应格式错误')
      }
      this.setData({ user: identity.user, authorized: true, workspaces })
      if (this._pickerIntent && this._pickerIntent.userId !== identity.user.id) this._invalidateImage()
      if (!workspaces.length) {
        selectWorkspace('')
        this.setData({ error: runtime.mode === 'pilot' ? '暂无可用个人空间，请联系维护者核验账号。' : '暂无可用空间，请在 PC 端检查账号空间。' })
        return
      }
      const defaultWorkspace = workspaces.find((space) => space.id === identity.defaultWorkspaceId)
      const preferred = runtime.mode === 'pilot' ? defaultWorkspace :
        workspaces.find((space) => space.id === saved.workspaceId) || defaultWorkspace || workspaces[0]
      if (!preferred) {
        selectWorkspace('')
        this.setData({ error: '默认个人空间不可访问，请联系维护者；不会自动切换到其他空间。' })
        return
      }
      const intent = this._pickerIntent
      await this._chooseWorkspace(preferred.id, intent)
    } catch (error) {
      if (current() && !error.stale && !error.aborted) this.setData({ error: error.message })
    } finally {
      if (current()) {
        this._loadRequest = null
        if (!this.data.workspaceReady) this._invalidateImage()
        this.setData({ loading: false })
      }
    }
  },

  onHide() {
    const intent = this._pickerIntent
    // A picker may cause one hide/show round-trip. No recognition/auth exemption.
    const preserve = this._intentCurrent(intent) && !intent.hideSeen
    if (preserve) { intent.hideSeen = true; intent.verifiedLife = null }
    this._stop(preserve)
  },
  onUnload() { this._stop(); this._disposed = true },
  _cancelLoads() {
    if (this._verification) this._verification.abort()
    if (this._loadRequest) this._loadRequest.abort()
    if (this._workspaceRequest) this._workspaceRequest.abort()
    this._verification = this._loadRequest = this._workspaceRequest = null
  },
  _stop(preservePicker = false) {
    this._cancelRecognition()
    if (!preservePicker) this._invalidateImage()
    else {
      this._image = null
      if (this._active) this.setData({ imagePath: '', imageInfo: null })
    }
    this._clearBoard()
    this._active = false
    this._life = (this._life || 0) + 1
    this._cancelLoads()
    // Keep observing session revocation while an album candidate is in flight.
    if (!preservePicker && this._unsubscribe) this._unsubscribe()
    if (!preservePicker) this._unsubscribe = null
  },

  async _chooseWorkspace(id, pickerIntent) {
    if (!this._active || !this.data.authorized || !this.data.workspaces.some((space) => space.id === id)) return
    const runtime = getRuntime()
    if (!runtime.networkAllowed || (runtime.mode === 'pilot' && id !== getApp().globalData.defaultWorkspaceId)) return
    const preserve = this._intentCurrent(pickerIntent) && pickerIntent.scope.workspaceId === id &&
      pickerIntent.userId === this.data.user.id
    this._cancelRecognition()
    if (!preserve) this._invalidateImage()
    this._clearBoard()
    if (this._workspaceRequest) this._workspaceRequest.abort()
    const saved = selectWorkspace(id)
    if (preserve) { pickerIntent.scope = saved; pickerIntent.verifiedLife = null }
    const life = this._life
    const current = () => this._active && life === this._life && isWorkspaceCurrent(saved)
    this.setData({
      workspaceIndex: this.data.workspaces.findIndex((space) => space.id === id),
      workspaceReady: false, workspace: null, hasInk: false, spaceLoading: true, error: ''
    })
    try {
      this._workspaceRequest = request({
        url: `/api/v2/workspaces/${encodeURIComponent(id)}`, snapshot: saved, isCurrent: current
      })
      const workspace = await this._workspaceRequest
      if (!current()) return
      if (!validWorkspace(workspace) || workspace.id !== id) throw new Error('空间核验响应格式错误')
      this.setData({ workspace, workspaceReady: true })
      if (preserve && this._intentCurrent(pickerIntent)) {
        pickerIntent.verifiedLife = life
        this._promoteImage(pickerIntent)
      }
    } catch (error) {
      // 403/404 are scoped failures, not a reason to log out an ordinary member.
      if (current() && !error.stale && !error.aborted) {
        this._invalidateImage()
        this.setData({ error: error.message })
      }
    } finally {
      if (current()) { this._workspaceRequest = null; this.setData({ spaceLoading: false }) }
    }
  },

  onWorkspaceChange(event) {
    if (getRuntime().mode === 'pilot') return
    const space = this.data.workspaces[Number(event.detail.value)]
    if (space) return this._chooseWorkspace(space.id)
  },

  onDrawingChange(event) {
    if (!this._active || this.data.inputKind !== 'drawing') return
    this._cancelRecognition()
    this.setData({ hasInk: !!event.detail.hasInk })
  },

  onInputKindChange(event) {
    const kind = event.currentTarget.dataset.kind
    if (!this._active || !['drawing', 'image'].includes(kind) || kind === this.data.inputKind) return
    this._cancelRecognition()
    this._invalidateImage()
    const board = this.selectComponent('#business-board')
    const life = this._life
    this.setData({ inputKind: kind, hasInk: !!(board && board.getSnapshot().hasInk) }, () => {
      // A board mounted while the album panel was visible may have measured zero size.
      if (!this._active || life !== this._life || this.data.inputKind !== 'drawing') return
      const visibleBoard = this.selectComponent('#business-board')
      if (visibleBoard && !visibleBoard.getSnapshot().ready) visibleBoard.initCanvas()
    })
  },

  _invalidateImage() {
    this._imageGeneration = (this._imageGeneration || 0) + 1
    this._pickerIntent = null
    this._image = null
    if (this._imageTask) this._imageTask.abort()
    this._imageTask = null
    if (this._active) this.setData({ imagePath: '', imageInfo: null, imageBusy: false, imageError: '' })
  },

  _intentCurrent(intent) {
    return !!intent && !this._disposed && intent === this._pickerIntent &&
      intent.generation === this._imageGeneration && this.data.inputKind === 'image' && isWorkspaceCurrent(intent.scope)
  },

  _promoteImage(intent) {
    if (!this._intentCurrent(intent) || !intent.done || !this._active || intent.verifiedLife !== this._life ||
        !this.data.authorized || !this.data.workspaceReady || !getApp().globalData.verified ||
        this.data.user.id !== intent.userId || this.data.workspace.id !== intent.scope.workspaceId) return
    const image = intent.candidate
    this._image = image ? { ...image, scope: intent.scope, userId: intent.userId } : null
    this._pickerIntent = null
    this._imageTask = null
    this.setData({ imageBusy: false, imagePath: image ? image.filePath : '',
      imageInfo: image ? { type: image.type.toUpperCase(), width: image.width, height: image.height,
        sizeKiB: (image.size / 1024).toFixed(1) } : null,
      imageError: intent.error || '' })
  },

  async chooseImage() {
    if (!this._active || this.data.inputKind !== 'image' || !this.data.authorized ||
        !this.data.workspaceReady || !getApp().globalData.verified) return
    this._cancelRecognition()
    this._invalidateImage()
    const intent = this._pickerIntent = {
      generation: this._imageGeneration, scope: snapshot(), userId: this.data.user.id,
      verifiedLife: this._life, hideSeen: false, done: false, candidate: null
    }
    this.setData({ imageBusy: true })
    try {
      this._imageTask = chooseAlbumImage()
      const path = await this._imageTask
      if (!this._intentCurrent(intent)) return
      this._imageTask = validateImage(path)
      intent.candidate = await this._imageTask
    } catch (error) {
      if (!this._intentCurrent(intent)) return
      intent.error = error.aborted ? '' : error.message
    } finally {
      if (this._intentCurrent(intent)) {
        intent.done = true
        this._promoteImage(intent)
      } else if (this._pickerIntent === intent) this._invalidateImage()
    }
  },

  removeImage() {
    if (!this._active) return
    this._cancelRecognition()
    this._invalidateImage()
  },

  _clearBoard() {
    const board = this.selectComponent('#business-board')
    if (board && board.getSnapshot().ready) board.clear()
  },

  _cancelRecognition() {
    this._recognitionOperation = (this._recognitionOperation || 0) + 1
    if (this._requestIdTask) this._requestIdTask.abort()
    this._requestIdTask = null
    if (this._upload) this._upload.abort()
    this._upload = null
    if (this._feedbackUpload) this._feedbackUpload.abort()
    this._feedbackUpload = null
    this._submitted = null
    if (this._active) this.setData({ recognizing: false, result: null, recognitionError: '',
      multiBusy: false, multiResult: null, multiError: '',
      feedback: { ...EMPTY_FEEDBACK }, multiFeedback: { ...EMPTY_FEEDBACK } })
  },

  /** 主按钮：按多位数开关决定走单字还是整串识别。 */
  recognizePrimary() {
    if (!this._active) return
    return this.data.multiEnabled ? this.recognizeMulti() : this.recognize()
  },

  async recognize() {
    if (!this._active || !this.data.authorized || !this.data.workspaceReady ||
        this.data.recognizing || !getApp().globalData.verified) return
    const kind = this.data.inputKind
    const imported = this._image
    const board = kind === 'drawing' ? this.selectComponent('#business-board') : null
    const drawing = board && board.getSnapshot()
    if (kind === 'image') {
      if (!imported || this.data.imageBusy || !isWorkspaceCurrent(imported.scope) ||
          imported.userId !== this.data.user.id) return
    } else if (!drawing || !this.data.hasInk || !drawing.hasInk || !drawing.ready || drawing.drawing) return
    const saved = snapshot()
    const life = this._life
    const operation = this._recognitionOperation = (this._recognitionOperation || 0) + 1
    const current = () => this._active && life === this._life && operation === this._recognitionOperation &&
      isWorkspaceCurrent(saved) && kind === this.data.inputKind && (kind === 'image'
        ? imported === this._image && !this.data.imageBusy
        : board.getSnapshot().ready && board.getSnapshot().revision === drawing.revision)
    this.setData({ recognizing: true, result: null, recognitionError: '', multiResult: null, multiError: '' })
    try {
      const image = kind === 'image' ? imported : await board.exportSnapshot()
      if (!current() || (kind === 'drawing' && image.revision !== drawing.revision)) return
      this._requestIdTask = createRequestId({
        isCurrent: current,
        fallback: () => request({
          url: `/api/v2/workspaces/${encodeURIComponent(saved.workspaceId)}/recognitions/request-id`,
          snapshot: saved, isCurrent: current
        })
      })
      const requestId = await this._requestIdTask
      if (!current()) return
      this._upload = upload({
        url: `/api/v2/workspaces/${encodeURIComponent(saved.workspaceId)}/recognitions` +
          singleQuery(kind === 'image'),
        filePath: image.filePath, formData: { source: 'MINIPROGRAM' },
        header: { 'Idempotency-Key': requestId }, snapshot: saved, isCurrent: current
      })
      const result = await this._upload
      if (!current()) return
      const validated = validateResult(result, requestId)
      this._submitted = { filePath: image.filePath, result: validated, kind: 'single' }
      this.setData({ result: validated })
    } catch (error) {
      if (current() && !error.stale && !error.aborted) this.setData({ recognitionError:
        error.code === 422 ? '无法可靠识别该输入，请更换图片或重新书写单个数字。' :
          error.code === 413 ? '图片过大（单图最多 5 MiB），请更换图片或重新书写。' : error.message })
    } finally {
      if (current()) { this._upload = null; this._requestIdTask = null; this.setData({ recognizing: false }) }
    }
  },

  onMultiToggle(event) {
    if (!this._active) return
    const enabled = !!event.detail.value
    this._cancelRecognition()
    this.setData({ multiEnabled: enabled, multiResult: null, multiError: '' })
  },

  onDigitsChange(event) {
    if (!this._active) return
    this._cancelRecognition()
    // 位数上限 3：picker 只给 1–3，这里再夹一次，避免旧数据或异常回调把 4 位发出去。
    const digits = Math.min(3, Math.max(1, Number(event.detail.value) + 1))
    this.setData({ multiDigits: digits, multiResult: null, multiError: '' })
  },

  async recognizeMulti() {
    if (!this._active || !this.data.authorized || !this.data.workspaceReady ||
        this.data.multiBusy || !getApp().globalData.verified) return
    const kind = this.data.inputKind
    const imported = this._image
    const board = kind === 'drawing' ? this.selectComponent('#business-board') : null
    const drawing = board && board.getSnapshot()
    if (kind === 'image') {
      if (!imported || this.data.imageBusy || !isWorkspaceCurrent(imported.scope) ||
          imported.userId !== this.data.user.id) return
    } else if (!drawing || !this.data.hasInk || !drawing.hasInk || !drawing.ready || drawing.drawing) return
    const saved = snapshot()
    const life = this._life
    const operation = this._recognitionOperation = (this._recognitionOperation || 0) + 1
    const current = () => this._active && life === this._life && operation === this._recognitionOperation &&
      isWorkspaceCurrent(saved) && kind === this.data.inputKind && (kind === 'image'
        ? imported === this._image && !this.data.imageBusy
        : board.getSnapshot().ready && board.getSnapshot().revision === drawing.revision)
    this.setData({ multiBusy: true, multiResult: null, multiError: '', result: null, recognitionError: '' })
    try {
      const image = kind === 'image' ? imported : await board.exportSnapshot()
      if (!current() || (kind === 'drawing' && image.revision !== drawing.revision)) return
      this._requestIdTask = createRequestId({
        isCurrent: current,
        fallback: () => request({
          url: `/api/v2/workspaces/${encodeURIComponent(saved.workspaceId)}/recognitions/request-id`,
          snapshot: saved, isCurrent: current
        })
      })
      const requestId = await this._requestIdTask
      if (!current()) return
      this._upload = upload({
        url: `/api/v2/workspaces/${encodeURIComponent(saved.workspaceId)}/recognitions/multi` +
          multiQuery(this.data.multiDigits, kind === 'image'),
        filePath: image.filePath, formData: { source: 'MINIPROGRAM' },
        header: { 'Idempotency-Key': requestId }, snapshot: saved, isCurrent: current
      })
      const result = await this._upload
      if (!current()) return
      const validated = validateMultiResult(result, requestId)
      this._submitted = { filePath: image.filePath, result: validated, kind: 'multi' }
      this.setData({ multiResult: validated })
    } catch (error) {
      if (current() && !error.stale && !error.aborted) this.setData({ multiError:
        error.code === 422 ? '无法可靠识别这串数字，请减少位数后重试。' :
          error.code === 413 ? '图片过大（单图最多 5 MiB），请更换图片。' : error.message })
    } finally {
      if (current()) { this._upload = null; this._requestIdTask = null; this.setData({ multiBusy: false }) }
    }
  },

  openAccount() { wx.navigateTo({ url: '/pages/account/account' }) },
  openHelp() { wx.navigateTo({ url: '/pages/help/help' }) },
  openPrivacy() { wx.navigateTo({ url: '/pages/privacy/privacy' }) },
  openHistory() { wx.navigateTo({ url: '/pages/history/history' }) },

  onConsentChange(event) {
    if (!this._active) return
    const value = !!event.detail.value
    writeConsent(value)
    this.setData({ consentGiven: value, feedback: { ...this.data.feedback, error: '' }, multiFeedback: { ...this.data.multiFeedback, error: '' } })
  },

  /** 自定义滑块（非原生 switch 组件）：点击整体切换。 */
  onMultiToggleTap() { this.onMultiToggle({ detail: { value: !this.data.multiEnabled } }) },
  onConsentTap() { this.onConsentChange({ detail: { value: !this.data.consentGiven } }) },

  /** 单字反馈：确认模型判对。 */
  confirmSingle() {
    const submitted = this._submitted
    if (!this._active || !submitted || submitted.kind !== 'single' ||
        typeof submitted.result.digit !== 'number') return
    this.submitFeedback(submitted.result.digit)
  },
  openWrongGrid() {
    if (!this._active || !this._submitted || this._submitted.kind !== 'single') return
    this.setData({ feedback: { ...this.data.feedback, wrongOpen: !this.data.feedback.wrongOpen, error: '' } })
  },
  pickWrong(event) {
    const label = Number(event.currentTarget.dataset.label)
    if (!Number.isInteger(label)) return
    this.submitFeedback(label)
  },
  skipSingleFeedback() {
    const submitted = this._submitted
    if (!submitted || submitted.kind !== 'single') return
    this.setData({ feedback: { ...EMPTY_FEEDBACK, sentFor: submitted.result.requestId } })
  },

  /** 多位反馈：确认整串或自行输入正确串。 */
  confirmMulti() {
    const submitted = this._submitted
    if (!this._active || !submitted || submitted.kind !== 'multi') return
    this.submitMultiFeedback(submitted.result.text)
  },
  openMultiCorrect() {
    if (!this._active || !this._submitted || this._submitted.kind !== 'multi') return
    this.setData({ multiFeedback: { ...this.data.multiFeedback, wrongOpen: !this.data.multiFeedback.wrongOpen, error: '' } })
  },
  onMultiLabelInput(event) {
    if (!this._active) return
    this.setData({ multiFeedback: { ...this.data.multiFeedback, labelText: event.detail.value, error: '' } })
  },
  submitMultiCorrect() {
    const submitted = this._submitted
    if (!this._active || !submitted || submitted.kind !== 'multi') return
    const invalid = validateMultiLabel(this.data.multiFeedback.labelText)
    if (invalid) { this.setData({ multiFeedback: { ...this.data.multiFeedback, error: invalid } }); return }
    this.submitMultiFeedback(this.data.multiFeedback.labelText)
  },
  skipMultiFeedback() {
    const submitted = this._submitted
    if (!submitted || submitted.kind !== 'multi') return
    this.setData({ multiFeedback: { ...EMPTY_FEEDBACK, sentFor: submitted.result.requestId } })
  },

  async submitFeedback(label) {
    const submitted = this._submitted
    if (!this._active || !this.data.authorized || !this.data.workspaceReady ||
        !getApp().globalData.verified || !submitted || submitted.kind !== 'single') return
    const invalid = validateFeedbackLabel(label)
    if (invalid) { this.setData({ feedback: { ...this.data.feedback, error: invalid } }); return }
    if (!this.data.consentGiven) {
      this.setData({ feedback: { ...this.data.feedback, error: '请先勾选同意，才会保存这张图片。' } })
      return
    }
    const saved = snapshot()
    const operation = this._recognitionOperation
    const current = () => this._active && operation === this._recognitionOperation &&
      isWorkspaceCurrent(saved) && this._submitted === submitted
    if (this.data.feedback.busy) return
    this.setData({ feedback: { ...this.data.feedback, busy: true, error: '' } })
    try {
      this._feedbackUpload = upload({
        url: `/api/v2/workspaces/${encodeURIComponent(saved.workspaceId)}/collected-samples`,
        filePath: submitted.filePath,
        formData: buildFeedbackForm({ label, consent: true, result: submitted.result, source: 'MINIPROGRAM' }),
        snapshot: saved, isCurrent: current
      })
      const response = await this._feedbackUpload
      if (!current()) return
      this.setData({ feedback: {
        ...EMPTY_FEEDBACK, message: feedbackMessage(response), sentFor: submitted.result.requestId, wrongOpen: false
      } })
    } catch (error) {
      if (current() && !error.stale && !error.aborted) this.setData({ feedback: { ...this.data.feedback, busy: false, error: error.message } })
    } finally {
      if (this._active && this._feedbackUpload) { this._feedbackUpload = null; this.setData({ feedback: { ...this.data.feedback, busy: false } }) }
    }
  },

  async submitMultiFeedback(labelText) {
    const submitted = this._submitted
    if (!this._active || !this.data.authorized || !this.data.workspaceReady ||
        !getApp().globalData.verified || !submitted || submitted.kind !== 'multi') return
    const invalid = validateMultiLabel(labelText)
    if (invalid) { this.setData({ multiFeedback: { ...this.data.multiFeedback, error: invalid } }); return }
    if (!this.data.consentGiven) {
      this.setData({ multiFeedback: { ...this.data.multiFeedback, error: '请先勾选同意，才会保存这张图片。' } })
      return
    }
    const saved = snapshot()
    const operation = this._recognitionOperation
    const current = () => this._active && operation === this._recognitionOperation &&
      isWorkspaceCurrent(saved) && this._submitted === submitted
    if (this.data.multiFeedback.busy) return
    this.setData({ multiFeedback: { ...this.data.multiFeedback, busy: true, error: '' } })
    try {
      this._feedbackUpload = upload({
        url: `/api/v2/workspaces/${encodeURIComponent(saved.workspaceId)}/collected-samples`,
        filePath: submitted.filePath,
        formData: buildMultiFeedbackForm({ labelText, consent: true, result: submitted.result, source: 'MINIPROGRAM' }),
        snapshot: saved, isCurrent: current
      })
      const response = await this._feedbackUpload
      if (!current()) return
      this.setData({ multiFeedback: {
        ...EMPTY_FEEDBACK, message: feedbackMessage(response), sentFor: submitted.result.requestId, wrongOpen: false
      } })
    } catch (error) {
      if (current() && !error.stale && !error.aborted) this.setData({ multiFeedback: { ...this.data.multiFeedback, busy: false, error: error.message } })
    } finally {
      if (this._active && this._feedbackUpload) { this._feedbackUpload = null; this.setData({ multiFeedback: { ...this.data.multiFeedback, busy: false } }) }
    }
  },

  logout() {
    const saved = snapshot()
    // Dispatch revocation with the old token before clearing local state. Never retry POST.
    const revocation = saved.token ? request({ url: '/api/v2/auth/logout', method: 'POST', snapshot: saved }) : null
    clearSession()
    this._stop()
    if (revocation) revocation.catch(() => {})
    wx.reLaunch({ url: '/pages/login/login' })
  }
})
