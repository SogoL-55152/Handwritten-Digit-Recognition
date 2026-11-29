const { getRuntime } = require('../../config/runtime')
const { readSession, verifySession, snapshot, isSessionCurrent, subscribe } = require('../../utils/session')
const { fetchRecent, fetchDetail, fetchImageBase64 } = require('../../utils/history')

Page({
  data: {
    authorized: false, loading: false, error: '', configurationError: '',
    items: [], selectedId: null, detail: null, detailLoading: false, detailError: '', imageUrl: '', imageError: ''
  },

  async onShow() {
    this._active = true
    const operation = this._operation = (this._operation || 0) + 1
    if (this._unsubscribe) this._unsubscribe()
    this._unsubscribe = subscribe(() => {
      this._operation += 1
      if (this._listTask) this._listTask.abort()
      if (this._active) this.setData({ authorized: false, items: [], selectedId: null, detail: null, imageUrl: '' })
    })
    const runtime = getRuntime()
    this.setData({ authorized: false, items: [], selectedId: null, detail: null, detailError: '',
      imageUrl: '', imageError: '', error: '', configurationError: runtime.error, loading: false })
    if (!runtime.networkAllowed) { readSession(); return }
    if (!readSession()) { wx.reLaunch({ url: '/pages/login/login' }); return }
    const saved = snapshot()
    const current = () => this._active && operation === this._operation && isSessionCurrent(saved)
    this.setData({ loading: true })
    try {
      this._verification = verifySession()
      await this._verification
      if (!current()) return
      this._listTask = fetchRecent({ snapshot: saved, isCurrent: current, limit: 30 })
      const items = await this._listTask
      if (current()) this.setData({ authorized: true, items })
    } catch (error) {
      if (current() && !error.stale && !error.aborted) this.setData({ error: error.message })
    } finally {
      if (current()) this.setData({ loading: false })
    }
  },

  onHide() { this._stop() },
  onUnload() { this._stop() },
  _stop() {
    this._active = false
    this._operation = (this._operation || 0) + 1
    if (this._listTask && typeof this._listTask.abort === 'function') this._listTask.abort()
    if (this._verification && typeof this._verification.abort === 'function') this._verification.abort()
    if (this._unsubscribe) this._unsubscribe()
    this._unsubscribe = null
    this._listTask = null
    this._verification = null
  },

  async onSelect(event) {
    if (!this._active || !this.data.authorized) return
    const id = event.currentTarget.dataset.id
    if (this.data.selectedId === id) {
      this.setData({ selectedId: null, detail: null, imageUrl: '', imageError: '', detailError: '' })
      return
    }
    const operation = ++this._operation
    const saved = snapshot()
    const current = () => this._active && operation === this._operation && isSessionCurrent(saved)
    this.setData({ selectedId: id, detail: null, detailLoading: true, detailError: '', imageUrl: '', imageError: '' })
    try {
      const detail = await fetchDetail(id, { snapshot: saved, isCurrent: current })
      if (!current()) return
      this.setData({ detailLoading: false, detail })
      try {
        const imageUrl = await fetchImageBase64(id, { snapshot: saved, isCurrent: current })
        if (current()) this.setData({ imageUrl })
      } catch (error) {
        if (current() && !error.stale && !error.aborted) this.setData({ imageError: error.message })
      }
    } catch (error) {
      if (current() && !error.stale && !error.aborted) {
        this.setData({ detailLoading: false, detailError: error.message })
      }
    }
  },

  openIndex() { wx.navigateBack({ fail: () => wx.reLaunch({ url: '/pages/index/index' }) }) },
  noop() { /* 阻止详情区点击冒泡收起列表行 */ }
})
