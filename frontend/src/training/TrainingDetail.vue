<script setup>
import { computed } from 'vue'
import { taskDetail } from '@/training/detail.js'

const props = defineProps({ task: { type: Object, default: null } })
const detail = computed(() => taskDetail(props.task))

/** 耗时分解：五段 worker 侧计时 + 排队等待（来自 DB 时间戳）。 */
const timings = computed(() => {
  const raw = props.task?.metrics?.timings
  if (!raw) return null
  const seconds = (value) => (typeof value === 'number' ? `${(value / 1000).toFixed(2)}s` : '—')
  const queued = props.task.queuedAt && props.task.startedAt
    ? Math.max(0, (Date.parse(props.task.startedAt) - Date.parse(props.task.queuedAt)) / 1000)
    : null
  return {
    rows: [
      ['排队等待', queued === null ? '—' : `${queued.toFixed(1)}s`],
      ['准备数据', seconds(raw.prepareMs)],
      ['渲染', seconds(raw.renderMs)],
      ['训练', seconds(raw.trainMs)],
      ['评估', seconds(raw.evalMs)],
      ['发布', seconds(raw.publishMs)],
      ['任务内总计', seconds(raw.totalMs)]
    ],
    renderCacheHit: raw.renderCacheHit === true,
    prepareCacheHit: raw.prepareCacheHit === true
  }
})
const domainOff = computed(() => props.task?.metrics?.config?.domainSimulation === false)
</script>

<template>
  <div v-if="task" class="training-detail">
    <div class="param-cards">
      <div v-for="card in detail.cards" :key="card.key" class="param-card">
        <small>{{ card.label }}</small><strong>{{ card.value }}</strong>
      </div>
    </div>

    <p v-if="detail.earlyStopped" class="hint-banner">
      ⏹ 早停触发：计划 {{ detail.plannedEpochs ?? '—' }} 轮，实际训练 {{ detail.rows.length }} 轮（验证指标连续无提升）
    </p>
    <p class="muted">
      训练集：内置样本 {{ detail.composition.rendered ?? '—' }} 条
      <template v-if="detail.composition.extraSamples"> ＋ 数据集版本 {{ detail.composition.extraSamples }} 条</template>
      <template v-if="detail.composition.unusable"> （跳过不可用 {{ detail.composition.unusable }} 条）</template>
    </p>

    <p v-if="domainOff" class="hint-banner">
      ⚠ 本次训练未启用域模拟（训练输入直接用 MNIST 原图）：画板/照片域指标不代表生产可用性，产物不要用于生产。
    </p>

    <div v-if="timings" class="duration-block">
      <div class="block-head">
        <h4>耗时分解</h4>
        <span class="muted">
          渲染缓存{{ timings.renderCacheHit ? '命中' : '未命中' }} · 导出缓存{{ timings.prepareCacheHit ? '命中' : '未命中' }}
        </span>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>阶段</th><th>耗时</th></tr></thead>
          <tbody>
            <tr v-for="row in timings.rows" :key="row[0]"><td>{{ row[0] }}</td><td>{{ row[1] }}</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <template v-if="detail.hasHistory">
      <div class="duration-block">
        <div class="block-head"><h4>每轮耗时</h4><span class="muted">最长 {{ detail.maxDuration }} ms</span></div>
        <div class="duration-bars">
          <div v-for="(row, index) in detail.rows" :key="row.epoch" class="duration-bar">
            <span class="duration-label">第 {{ row.epoch }} 轮</span>
            <span class="bar"><i :style="{ width: Math.max(3, (detail.durations[index] / detail.maxDuration) * 100) + '%' }"></i></span>
            <span class="duration-value">{{ row.durationMs === null ? '—' : row.durationMs + ' ms' }}</span>
          </div>
        </div>
      </div>

      <div class="table-wrap">
        <table>
          <thead><tr><th>轮次</th><th>损失</th><th>训练集</th><th>MNIST</th><th>画板</th><th>照片</th><th>lr</th><th>吞吐</th><th>梯度</th><th>耗时</th></tr></thead>
          <tbody>
            <tr v-for="row in detail.rows" :key="row.epoch" :class="{ best: detail.bestEpoch === row.epoch }">
              <td>{{ row.epoch }}<template v-if="detail.bestEpoch === row.epoch"> ★</template></td>
              <td>{{ row.loss === null ? '—' : row.loss }}</td>
              <td>{{ row.trainAcc === null ? '—' : row.trainAcc + '%' }}</td>
              <td>{{ row.mnist === null ? '—' : row.mnist + '%' }}</td>
              <td>{{ row.canvas === null ? '—' : row.canvas + '%' }}</td>
              <td>{{ row.photo === null ? '—' : row.photo + '%' }}</td>
              <td>{{ row.lr === null ? '—' : row.lr.toExponential(1) }}</td>
              <td>{{ row.tps === null ? '—' : row.tps + '/s' }}</td>
              <td>{{ row.gradNorm === null ? '—' : row.gradNorm }}</td>
              <td>{{ row.durationMs === null ? '—' : row.durationMs + ' ms' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
    <p v-else class="muted">还没有逐轮指标（任务尚未开始或已失败）。</p>
  </div>
</template>
