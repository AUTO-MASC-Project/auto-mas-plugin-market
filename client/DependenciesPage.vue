<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue'
import { act, errorMessage, query } from '@auto-mas/plugin-sdk/web/api'
import RestartPrompt from './RestartPrompt.vue'

type Row = { id: string; name: string; title: string; version?: string; latest?: string; pending?: string; update?: string; status: string; source: boolean }
type Result = { updated: number; skipped: number; restartRequired: boolean; failures: { name: string; reason: string }[] }
const props = defineProps<{ refresh: number }>()
const rows = ref<Row[]>([])
const selected = ref<string[]>([])
const choices = computed(() => rows.value.filter(row => row.update && selected.value.includes(row.id)))
const eligible = computed(() => rows.value.filter(row => row.update))
const pending = computed(() => rows.value.filter(row => row.pending))
const busy = ref(false)
const loading = ref(false)
const error = ref('')
const result = ref<Result>()
const prompt = ref(false)
const editing = ref<Row>()
const picker = ref(false)
const versions = ref<string[]>([])
const target = ref('')
const pickerError = ref('')
async function choose(row: Row) {
  editing.value = row
  versions.value = []
  pickerError.value = ''
  target.value = row.update ?? ''
  picker.value = true
  try {
    const result = await query('market.versions', { name: row.name, manual: true }) as { versions: { version: string; deprecated?: string }[] }
    if (editing.value?.id === row.id) versions.value = result.versions.filter(v => !v.deprecated && v.version !== (row.pending ?? row.version)).map(v => v.version)
  } catch (cause) { if (editing.value?.id === row.id) pickerError.value = errorMessage(cause) }
}
async function changeVersion() {
  if (busy.value || !editing.value || !versions.value.includes(target.value)) return
  busy.value = true
  try {
    const applied = await act('market.update', { name: editing.value.name, version: target.value, confirmed: true }) as { restartRequired?: boolean }
    picker.value = false
    prompt.value = !!applied.restartRequired
    await refresh()
  } catch (cause) { pickerError.value = errorMessage(cause) }
  finally { busy.value = false }
}
let request: AbortController | undefined
async function refresh() {
  request?.abort()
  const active = request = new AbortController()
  loading.value = true
  try {
    const state = await query('market.dependencies', {}, active.signal) as { plugins: Row[]; error?: string }
    if (active.signal.aborted) return
    rows.value = state.plugins
    selected.value = choices.value.map(row => row.id)
    error.value = state.error ?? ''
  } catch (cause) { if (!active.signal.aborted) error.value = errorMessage(cause) }
  finally { if (request === active) loading.value = false }
}
watch(() => props.refresh, refresh, { immediate: true })
onScopeDispose(() => request?.abort())
async function update() {
  if (busy.value || !choices.value.length) return
  busy.value = true
  const plugins = choices.value.map(row => ({ id: row.id, version: row.update }))
  try {
    result.value = await act('market.update-selected', { plugins, confirmed: true }) as Result
    prompt.value = result.value.restartRequired
    await refresh()
  } catch (cause) { error.value = errorMessage(cause) }
  finally { busy.value = false }
}
function selectAll(event: Event) {
  selected.value = (event.target as HTMLInputElement).checked ? eligible.value.map(row => row.id) : []
}
</script>
<template>
  <section class="dependencies">
    <div class="toolbar">
      <el-button type="primary" :disabled="!choices.length" :loading="busy" @click="update">更新所选插件（{{ choices.length }}）</el-button>
      <el-button :loading="loading" :disabled="busy" @click="refresh">刷新版本</el-button>
      <el-button v-if="pending.length" :disabled="busy" @click="prompt = true">重启以应用 {{ pending.length }} 项更新</el-button>
    </div>
    <el-alert v-if="error" type="error" :title="error" :closable="false" />
    <div v-if="result" role="status">
      已处理 {{ result.updated }} 项更新，跳过 {{ result.skipped }} 项，失败 {{ result.failures.length }} 项。
      <ul v-if="result.failures.length"><li v-for="failure in result.failures" :key="failure.name">{{ failure.name }} · {{ failure.reason }}</li></ul>
    </div>
    <div class="scroll"><table>
      <thead><tr><th><input type="checkbox" aria-label="选择全部可更新插件" :disabled="busy || !eligible.length"
        :indeterminate="choices.length > 0 && choices.length < eligible.length" :checked="eligible.length > 0 && choices.length === eligible.length" @change="selectAll"></th>
        <th>本地插件</th><th>当前版本</th><th>推荐版本</th><th>状态</th><th>版本管理</th></tr></thead>
      <tbody><tr v-for="row in rows" :key="row.id">
        <td><input v-model="selected" type="checkbox" :value="row.id" :aria-label="'选择 ' + row.name" :disabled="busy || !row.update"></td>
        <td><strong>{{ row.title }}</strong><small>{{ row.name }}</small></td><td>{{ row.version || '未知' }}</td>
        <td>{{ row.latest || '—' }}</td><td>{{ row.pending ? row.pending + ' 待重启' : row.source ? '本地源码' : row.status }}</td>
        <td><el-button v-if="!row.source" text :disabled="busy" @click="choose(row)">切换版本</el-button></td>
      </tr></tbody>
    </table></div>
    <el-dialog v-model="picker" title="切换版本" width="min(440px, 94vw)" append-to-body>
      <p>{{ editing?.name }} · 当前 {{ editing?.version || '未知' }}</p>
      <select v-model="target" aria-label="目标版本">
        <option disabled value="">选择目标版本</option>
        <option v-for="v in versions" :key="v" :value="v">{{ v }}</option>
      </select>
      <el-alert v-if="pickerError" :title="pickerError" type="error" :closable="false" />
      <template #footer>
        <el-button @click="picker = false">取消</el-button>
        <el-button type="primary" :disabled="!versions.includes(target)" :loading="busy" @click="changeVersion">应用版本</el-button>
      </template>
    </el-dialog>
    <RestartPrompt v-model="prompt" />
  </section>
</template>
<style scoped>
.dependencies { display: grid; gap: 16px; }
.toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.toolbar :deep(.el-button) { margin: 0; }
select { width: 100%; padding: 8px; font: inherit; color: var(--el-text-color-primary); background: var(--el-bg-color);
  border: 1px solid var(--el-border-color); border-radius: 4px; }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; text-align: left; }
td, th { padding: 10px 12px; border-bottom: 1px solid var(--el-border-color-lighter); white-space: nowrap; }
th, small { color: var(--el-text-color-secondary); }
small { display: block; margin-top: 3px; }
input { width: 16px; height: 16px; accent-color: var(--el-color-primary); }
</style>
