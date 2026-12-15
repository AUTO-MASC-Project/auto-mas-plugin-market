<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue'
import { act, errorMessage, query } from '@auto-mas/plugin-sdk/web/api'
import RestartPrompt from './RestartPrompt.vue'

type Row = {
  id: string
  name: string
  title: string
  version?: string
  latest?: string
  pending?: string
  pendingApply?: 'idle-switch' | 'auto-restart' | 'restart'
  update?: string
  updateError?: string
  status: string
  source: boolean
  managed: boolean
}
type Result = { updated: number; skipped: number; restartRequired: boolean; deferred?: boolean; autoRestart?: boolean; failures: { name: string; reason: string }[] }
type UpdateAction = { kind: 'all' | 'selected' } | { kind: 'row'; id: string }
const props = defineProps<{ refresh: number }>()
const rows = ref<Row[]>([])
const selected = ref<string[]>([])
const eligible = computed(() => rows.value.filter(row => row.update && row.managed))
const choices = computed(() => eligible.value.filter(row => selected.value.includes(row.id)))
const pending = computed(() => rows.value.filter(row => row.pending && (row.pendingApply ?? 'restart') === 'restart'))
const pendingLabels = { 'idle-switch': '任务结束后切换', 'auto-restart': '空闲时自动重启', restart: '待重启' }
const updating = ref<UpdateAction>()
const changing = ref(false)
const busy = computed(() => !!updating.value || changing.value)
const loading = ref(true)
const loadError = ref('')
const actionError = ref('')
const result = ref<Result>()
const prompt = ref(false)
const editing = ref<Row>()
const picker = ref(false)
const versions = ref<string[]>([])
const target = ref('')
const pickerError = ref('')
const pickerLoading = ref(false)
let request: AbortController | undefined
let versionRequest: AbortController | undefined
let disposed = false

async function choose(row: Row) {
  versionRequest?.abort()
  const active = versionRequest = new AbortController()
  editing.value = row
  versions.value = []
  pickerError.value = ''
  pickerLoading.value = true
  target.value = ''
  picker.value = true
  try {
    const result = await query('market.versions', { name: row.name, manual: true }, active.signal) as { versions: { version: string; deprecated?: string }[] }
    if (active.signal.aborted) return
    versions.value = result.versions.filter(item => !item.deprecated && item.version !== (row.pending ?? row.version)).map(item => item.version)
    if (row.update && versions.value.includes(row.update)) target.value = row.update
  } catch (cause) {
    if (!active.signal.aborted) pickerError.value = errorMessage(cause)
  } finally {
    if (versionRequest === active) pickerLoading.value = false
  }
}

async function changeVersion() {
  if (busy.value || !editing.value || !versions.value.includes(target.value)) return
  changing.value = true
  pickerError.value = ''
  actionError.value = ''
  result.value = undefined
  try {
    const applied = await act('market.update', { name: editing.value.name, version: target.value, confirmed: true }) as { restartRequired?: boolean }
    picker.value = false
    prompt.value = !!applied.restartRequired
    await refresh()
  } catch (cause) {
    pickerError.value = errorMessage(cause)
  } finally {
    changing.value = false
  }
}

async function refresh(force = false) {
  if (disposed) return
  request?.abort()
  const active = request = new AbortController()
  loading.value = true
  try {
    const state = await query('market.dependencies', force ? { refresh: true } : {}, active.signal) as { plugins: Row[]; error?: string }
    if (active.signal.aborted) return
    rows.value = state.plugins
    selected.value = choices.value.map(row => row.id)
    loadError.value = state.error ?? ''
  } catch (cause) {
    if (!active.signal.aborted) loadError.value = errorMessage(cause)
  } finally {
    if (request === active) loading.value = false
  }
}

watch(() => props.refresh, () => { if (!busy.value) void refresh() }, { immediate: true })
watch(picker, open => { if (!open) versionRequest?.abort() })
onScopeDispose(() => {
  disposed = true
  request?.abort()
  versionRequest?.abort()
})

async function update(rows: Row[], action: UpdateAction) {
  if (busy.value || loading.value || !rows.length) return
  const plugins = rows.map(row => ({ id: row.id, version: row.update }))
  updating.value = action
  result.value = undefined
  actionError.value = ''
  try {
    result.value = await act('market.update-selected', { plugins, confirmed: true }) as Result
    prompt.value = result.value.restartRequired
    await refresh()
  } catch (cause) {
    actionError.value = errorMessage(cause)
  } finally {
    updating.value = undefined
  }
}

function selectAll(event: Event) {
  selected.value = (event.target as HTMLInputElement).checked ? eligible.value.map(row => row.id) : []
}
</script>
<template>
  <section class="dependencies">
    <div class="toolbar">
      <el-button type="primary" :disabled="busy || loading || !eligible.length" :loading="updating?.kind === 'all'"
        @click="update(eligible, { kind: 'all' })">一键更新全部（{{ eligible.length }}）</el-button>
      <el-button :disabled="busy || loading || !choices.length" :loading="updating?.kind === 'selected'"
        @click="update(choices, { kind: 'selected' })">更新所选插件（{{ choices.length }}）</el-button>
      <el-button :loading="loading" :disabled="busy" @click="refresh(true)">刷新版本</el-button>
      <el-button v-if="pending.length" :disabled="busy" @click="prompt = true">重启以应用 {{ pending.length }} 项更新</el-button>
    </div>
    <el-alert v-if="loadError" type="warning" :title="loadError" :closable="false" show-icon />
    <el-alert v-if="actionError" type="error" :title="actionError" :closable="false" show-icon />
    <p v-if="updating && !result" class="message" role="status">正在更新插件…</p>
    <div v-if="result" role="status">
      更新 {{ result.updated }} 项，跳过 {{ result.skipped }} 项，失败 {{ result.failures.length }} 项。
      <template v-if="result.deferred">部分插件将在任务结束后自动切换。</template>
      <template v-if="result.autoRestart">部分插件需要重启，Runtime 空闲时将自动重启。</template>
      <ul v-if="result.failures.length" class="failures">
        <li v-for="failure in result.failures" :key="failure.name">{{ failure.name }} · {{ failure.reason }}</li>
      </ul>
    </div>
    <p v-if="loading && !rows.length" class="message" role="status">正在检查插件版本…</p>
    <p v-else-if="!rows.length && !loadError" class="message" role="status">暂无已安装的插件。</p>
    <div v-if="rows.length" class="scroll" :aria-busy="loading || busy">
      <table aria-label="已安装插件版本">
        <thead>
          <tr>
            <th scope="col"><input type="checkbox" aria-label="选择全部可更新插件" :disabled="busy || loading || !eligible.length"
              :indeterminate="choices.length > 0 && choices.length < eligible.length" :checked="eligible.length > 0 && choices.length === eligible.length" @change="selectAll"></th>
            <th scope="col">本地插件</th><th scope="col">当前版本</th><th scope="col">推荐版本</th><th scope="col">状态</th><th scope="col">版本管理</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.id">
            <td><input v-model="selected" type="checkbox" :value="row.id" :aria-label="'选择 ' + row.name"
              :disabled="busy || loading || !row.managed || !row.update"></td>
            <th scope="row" class="plugin-name"><strong>{{ row.title }}</strong><small>{{ row.name }}</small></th>
            <td>{{ row.version || '未知' }}</td>
            <td>{{ row.latest || '—' }}</td>
            <td>
              <span v-if="row.pending">{{ row.pending }} {{ pendingLabels[row.pendingApply ?? 'restart'] }}</span>
              <span v-else-if="row.source">本地源码</span>
              <span v-else-if="!row.managed">非市场管理</span>
              <span v-else-if="row.update" class="available">可更新</span>
              <span v-else-if="row.latest && row.latest === row.version">已是推荐版本</span>
              <span v-else>{{ row.status }}</span>
              <small v-if="row.updateError" class="version-error">{{ row.updateError }}</small>
            </td>
            <td>
              <div v-if="row.managed" class="row-actions">
                <el-button v-if="row.update" text type="primary" size="small" :disabled="busy || loading"
                  :loading="updating?.kind === 'row' && updating.id === row.id" @click="update([row], { kind: 'row', id: row.id })">更新</el-button>
                <el-button text size="small" :disabled="busy || loading" @click="choose(row)">切换版本</el-button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <el-dialog v-model="picker" title="切换版本" width="min(440px, 94vw)" append-to-body
      :show-close="!changing" :close-on-click-modal="!changing" :close-on-press-escape="!changing">
      <p>{{ editing?.name }} · 当前 {{ editing?.version || '未知' }}</p>
      <select v-model="target" aria-label="目标版本" :disabled="pickerLoading || changing || !versions.length">
        <option disabled value="">{{ pickerLoading ? '正在加载版本…' : versions.length ? '选择目标版本' : '暂无可切换的版本' }}</option>
        <option v-for="v in versions" :key="v" :value="v">{{ v }}</option>
      </select>
      <el-alert v-if="pickerError" class="picker-error" :title="pickerError" type="error" :closable="false" show-icon />
      <template #footer>
        <el-button :disabled="changing" @click="picker = false">取消</el-button>
        <el-button type="primary" :disabled="!versions.includes(target)" :loading="changing" @click="changeVersion">应用版本</el-button>
      </template>
    </el-dialog>
    <RestartPrompt v-model="prompt" />
  </section>
</template>
<style scoped>
.dependencies { display: grid; min-width: 0; gap: 12px; }
.toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.toolbar :deep(.el-button), .row-actions :deep(.el-button) { margin: 0; }
.row-actions { display: flex; gap: 4px; }
.message { margin: 0; color: var(--el-text-color-secondary); }
.failures { margin: 6px 0 0; padding-inline-start: 20px; overflow-wrap: anywhere; }
select { width: 100%; padding: 8px; font: inherit; color: var(--el-text-color-primary); background: var(--el-bg-color);
  border: 1px solid var(--el-border-color); border-radius: 4px; }
.picker-error { margin-top: 8px; }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; text-align: left; }
td, th { padding: 8px 10px; border-bottom: 1px solid var(--el-border-color-lighter); white-space: nowrap; }
thead th, small { color: var(--el-text-color-secondary); }
small { display: block; margin-top: 2px; font-weight: normal; }
.plugin-name { max-width: 42ch; white-space: normal; overflow-wrap: anywhere; }
.available { color: var(--el-color-primary); }
.version-error { max-width: 32ch; white-space: normal; overflow-wrap: anywhere; color: var(--el-text-color-secondary); }
input { width: 16px; height: 16px; accent-color: var(--el-color-primary); }
</style>
