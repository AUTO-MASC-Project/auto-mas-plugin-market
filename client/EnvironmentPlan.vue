<script setup lang="ts">
import { inject, ref, shallowRef } from 'vue'
import { errorMessage } from '@auto-mas/plugin-sdk/web/api'
import { marketApi, runtimeApi } from './api.ts'
import type { Changes, Plan } from '../src/lib/environment.ts'

const emit = defineEmits<{ applied: [] }>()
const { act } = inject(marketApi, runtimeApi)
const opened = ref(false)
const busy = ref(false)
const plan = shallowRef<Plan>()
const error = ref('')
const result = ref('')
const rollback = ref(false)

async function preview(changes: Changes) {
  if (busy.value) return
  plan.value = undefined
  rollback.value = false
  error.value = result.value = ''
  opened.value = busy.value = true
  try {
    plan.value = await act('market.preview', { changes }) as Plan
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally { busy.value = false }
}

function restore() {
  if (busy.value) return
  plan.value = undefined
  error.value = result.value = ''
  opened.value = rollback.value = true
}

async function confirm() {
  if (busy.value || result.value || error.value) return
  const current = plan.value
  if (!rollback.value && (!current?.id || !current.changes.length || current.errors.length)) return
  busy.value = true
  try {
    const response = await act(rollback.value ? 'market.rollback-environment' : 'market.apply',
      { id: current?.id, confirmed: true }) as { message: string }
    result.value = response.message || '环境已更新'
    emit('applied')
  } catch (cause) {
    error.value = errorMessage(cause)
  } finally { busy.value = false }
}

defineExpose({ preview, restore })
</script>

<template>
  <el-dialog v-model="opened" :title="rollback ? '恢复上一套运行环境' : '运行环境变更预检'" width="min(680px, 94vw)"
    append-to-body :show-close="!busy" :close-on-click-modal="!busy" :close-on-press-escape="!busy">
    <div class="plan" aria-live="polite" :aria-busy="busy">
      <el-alert v-if="result" :title="result" type="success" :closable="false" show-icon />
      <el-alert v-else-if="error" :title="error" type="error" :closable="false" show-icon />
      <el-alert v-else-if="rollback" type="warning" title="将一起恢复上一套 Runtime 和插件。此操作不会恢复业务数据库，请先确认数据与旧版兼容。"
        :closable="false" show-icon />
      <template v-else-if="plan">
        <el-alert v-for="(item, i) in plan.errors" :key="'error-' + i" type="error" :title="item" :closable="false" show-icon />
        <el-alert v-for="(item, i) in plan.warnings" :key="'warning-' + i" type="warning" :title="item" :closable="false" show-icon />
        <p v-if="!plan.changes.length && !plan.errors.length">没有需要应用的变更。</p>
        <template v-if="plan.changes.length">
          <strong>{{ plan.changes.length }} 项变更</strong>
          <div class="changes">
            <table aria-label="预检变更清单">
              <thead><tr><th>软件包</th><th>当前版本</th><th>目标版本</th></tr></thead>
              <tbody>
                <tr v-for="change in plan.changes" :key="change.name">
                  <td>{{ change.name }}<small v-if="change.reason">{{ change.reason }}</small></td>
                  <td>{{ change.before ?? '未安装' }}</td>
                  <td :class="{ removal: !change.after }">{{ change.after ?? '卸载' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-if="!plan.errors.length">请确认信任所列软件包。更新可能需要重启，跨版本更新前请备份业务数据。</p>
        </template>
      </template>
      <p v-if="busy" role="status">{{ plan || rollback ? '正在准备并校验运行环境…' : '正在预检目标版本与已安装依赖…' }}</p>
    </div>
    <template #footer>
      <el-button :disabled="busy" @click="opened = false">{{ result || error || plan?.errors.length ? '关闭' : '取消' }}</el-button>
      <el-button v-if="!result && !error && (rollback || (plan?.id && plan.changes.length && !plan.errors.length))"
        :type="rollback ? 'warning' : 'primary'" :loading="busy" @click="confirm">
        {{ rollback ? '确认恢复' : '确认应用' }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.plan { display: grid; gap: 12px; min-width: 0; overflow-wrap: anywhere; }
.plan p { margin: 0; }
.changes { max-height: 42vh; overflow: auto; }
table { width: 100%; border-collapse: collapse; text-align: left; }
td, th { padding: 9px 6px; border-bottom: 1px solid var(--el-border-color-lighter); }
th { white-space: nowrap; position: sticky; top: 0; background: var(--el-bg-color); }
small { display: block; color: var(--el-text-color-secondary); margin-top: 4px; }
.removal { color: var(--el-color-danger); }
</style>
