<script setup lang="ts">
import { computed, inject, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { errorMessage } from '@auto-mas/plugin-sdk/web/api'
import { marketApi, runtimeApi } from './api.ts'
import { runtimeName, type Dependency, type Environment } from '../src/lib/environment.ts'
import type { MarketVersions } from '../src/lib/catalog.ts'
import EnvironmentPlan from './EnvironmentPlan.vue'

const props = defineProps<{ refresh: number }>()
const { query, act } = inject(marketApi, runtimeApi)
const rows = shallowRef<Dependency[]>([])
const env = shallowRef<Environment>()
const plan = ref<InstanceType<typeof EnvironmentPlan>>()
const loading = ref(false)
const checking = ref(false)
const saving = ref(false)
const error = ref('')
const selected = ref<string[]>([])
const edits = ref<Record<string, string | null>>({})
const runtime = computed(() => rows.value.find(row => row.name === runtimeName))
const plugins = computed(() => rows.value.filter(row => row.name !== runtimeName))
const busy = computed(() => loading.value || saving.value || !!env.value?.pending || !env.value?.managed)
const editable = (row: Dependency) => row.managed && !row.pinned
const target = (row: Dependency) => Object.hasOwn(edits.value, row.name) ? edits.value[row.name] : row.update
const eligible = computed(() => rows.value.filter(row => editable(row) && target(row) !== undefined))
const choices = computed(() => eligible.value.filter(row => selected.value.includes(row.name)))
const updates = computed(() => rows.value.filter(row => editable(row) && row.update))
// 「预检全部推荐更新」还要带上标记卸载和指定了版本的包。
const recommended = computed(() => rows.value.filter(row => editable(row) && (row.update || Object.hasOwn(edits.value, row.name))))
const unresolved = computed(() => rows.value.filter(row => row.updateError).length)
const picker = ref(false)
const editing = shallowRef<Dependency>()
const version = ref('')
const versions = ref<string[]>([])
const pickerLoading = ref(false)
const pickerError = ref('')
let request: AbortController | undefined
let versionRequest: AbortController | undefined

type Inventory = { plugins: Dependency[]; environment: Environment }

async function checkUpdates(active: AbortController, force: boolean) {
  checking.value = true
  try {
    const response = await query('market.dependencies', { refresh: force }, active.signal) as Inventory
    if (active.signal.aborted) return
    env.value = response.environment
    rows.value = response.plugins
    selected.value = choices.value.map(row => row.name)
  } catch (cause) {
    if (!active.signal.aborted) error.value = errorMessage(cause)
  } finally {
    if (request === active) checking.value = false
  }
}

async function refresh(force = false) {
  request?.abort()
  const active = request = new AbortController()
  loading.value = true
  checking.value = false
  error.value = ''
  try {
    // Listing installed packages, pinning and rollback must not wait for the registry.
    const { environment, plugins } = await query('market.dependencies', { localOnly: true }, active.signal) as Inventory
    if (active.signal.aborted) return
    env.value = environment
    rows.value = plugins
    if (environment.managed && !environment.pending) void checkUpdates(active, force)
  } catch (cause) {
    if (!active.signal.aborted) error.value = errorMessage(cause)
  } finally {
    if (request === active) loading.value = false
  }
}

watch(() => props.refresh, () => { if (!saving.value) void refresh() }, { immediate: true })
watch(picker, open => { if (!open) versionRequest?.abort() })
onScopeDispose(() => { request?.abort(); versionRequest?.abort() })

async function choose(row: Dependency) {
  versionRequest?.abort()
  const active = versionRequest = new AbortController()
  editing.value = row
  version.value = target(row) || ''
  versions.value = []
  pickerError.value = ''
  picker.value = pickerLoading.value = true
  try {
    const published = await query('market.versions', { name: row.name }, active.signal) as MarketVersions
    if (active.signal.aborted) return
    versions.value = published.versions.filter(item => !item.deprecated && item.version !== row.version).map(item => item.version)
  } catch (cause) {
    if (!active.signal.aborted) pickerError.value = errorMessage(cause)
  } finally {
    if (versionRequest === active) pickerLoading.value = false
  }
}

function edit(row: Dependency, value: string | null) {
  edits.value[row.name] = value
  if (!selected.value.includes(row.name)) selected.value.push(row.name)
  picker.value = false
}

function undo(row: Dependency) {
  delete edits.value[row.name]
  selected.value = selected.value.filter(name => name !== row.name)
}

function preview(items: Dependency[]) {
  if (busy.value || !items.length) return
  const changes = Object.fromEntries(items.map(row => [
    row.name, Object.hasOwn(edits.value, row.name) ? edits.value[row.name] : 'latest',
  ]))
  void plan.value?.preview(changes)
}

function selectAll(event: Event) {
  selected.value = (event.target as HTMLInputElement).checked ? eligible.value.map(row => row.name) : []
}

async function togglePin(row: Dependency) {
  if (busy.value) return
  saving.value = true
  error.value = ''
  try {
    await act('market.pin', { name: row.name, pinned: !row.pinned, confirmed: true })
    delete edits.value[row.name]
    await refresh()
  } catch (cause) { error.value = errorMessage(cause) }
  finally { saving.value = false }
}

function applied() {
  edits.value = {}
  selected.value = []
  void refresh()
}
</script>

<template>
  <section class="dependencies">
    <EnvironmentPlan ref="plan" @applied="applied" />
    <section class="runtime">
      <div>
        <h3>Runtime {{ env?.version ?? '…' }}</h3>
        <p>预检会同时检查 Runtime 与已安装插件的依赖。锁定的版本会保留。</p>
      </div>
      <div class="toolbar">
        <el-button v-if="runtime && editable(runtime)" type="primary" :disabled="busy" @click="plan?.preview({ [runtimeName]: 'latest' })">
          预检 Runtime 更新
        </el-button>
        <el-button v-if="env?.previous" :disabled="busy" @click="plan?.restore()">恢复上一套环境</el-button>
      </div>
    </section>
    <el-alert v-if="env && !env.managed" type="info" title="当前为非托管环境，请在所属 npm 或源码项目中更新依赖。" :closable="false" show-icon />
    <el-alert v-if="env?.failed" type="warning" title="上一次候选环境启动失败，当前仍在原环境中运行。请检查启动日志。" :closable="false" show-icon />
    <el-alert v-if="env?.pending" type="warning" title="已有运行环境等待切换，请重启后再更改依赖。" :closable="false" show-icon />
    <el-alert v-if="error" type="error" :title="error" :closable="false" show-icon />
    <el-alert v-if="unresolved" type="warning" :title="`有 ${unresolved} 个软件包无法确认推荐版本，批量预检只包含已查到的更新。`"
      :closable="false" show-icon />
    <div class="toolbar">
      <el-button type="primary" :disabled="busy || !choices.length" @click="preview(choices)">预检所选变更（{{ choices.length }}）</el-button>
      <el-button :disabled="busy || !updates.length" @click="preview(recommended)">预检全部推荐更新（{{ updates.length }}）</el-button>
      <el-button :loading="loading || checking" :disabled="saving" @click="refresh(true)">{{ checking ? '正在检查更新…' : '刷新版本' }}</el-button>
      <el-button v-if="Object.keys(edits).length || selected.length" text :disabled="busy" @click="edits = {}; selected = []">清空选择</el-button>
    </div>
    <p v-if="loading && !rows.length" role="status">正在检查运行环境…</p>
    <div v-if="rows.length" class="scroll" :aria-busy="loading || saving">
      <table aria-label="运行环境及插件版本">
        <thead>
          <tr>
            <th scope="col"><input type="checkbox" aria-label="全选变更" :disabled="busy || !eligible.length"
              :indeterminate="choices.length > 0 && choices.length < eligible.length" :checked="eligible.length > 0 && choices.length === eligible.length" @change="selectAll"></th>
            <th scope="col">软件包</th><th scope="col">当前版本</th><th scope="col">目标版本</th><th scope="col">状态</th><th scope="col">版本管理</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in runtime ? [runtime, ...plugins] : plugins" :key="row.name">
            <td><input v-model="selected" type="checkbox" :value="row.name" :aria-label="'选择 ' + row.name"
              :disabled="busy || !editable(row) || target(row) === undefined"></td>
            <th scope="row" class="plugin-name"><strong>{{ row.title }}</strong><small>{{ row.name }}</small></th>
            <td>{{ row.version || '未知' }}</td>
            <td :class="{ removal: target(row) === null }">{{ target(row) === null ? '卸载' : target(row) || row.latest || '—' }}</td>
            <td>
              <span v-if="row.source">本地源码</span>
              <span v-else-if="!row.managed">{{ env?.managed ? '随 Runtime 管理' : '非托管' }}</span>
              <el-tag v-else-if="row.pinned" type="info" size="small">已锁定</el-tag>
              <span v-else-if="Object.hasOwn(edits, row.name)">已指定</span>
              <span v-else-if="row.update" class="available">可更新</span>
              <span v-else-if="row.latest === row.version && row.latest">已是推荐版本</span>
              <span v-else>{{ row.status }}</span>
              <small v-if="row.updateError" class="version-error">{{ row.updateError }}</small>
            </td>
            <td>
              <div v-if="row.managed" class="toolbar">
                <el-button v-if="editable(row) && target(row) !== undefined" text type="primary" size="small" :disabled="busy" @click="preview([row])">预检</el-button>
                <el-button v-if="editable(row)" text size="small" :disabled="busy" @click="choose(row)">指定版本</el-button>
                <el-button text size="small" :disabled="busy" @click="togglePin(row)">{{ row.pinned ? '解锁' : '锁定' }}</el-button>
                <el-button v-if="editable(row) && row.canUninstall && target(row) !== null" text type="danger" size="small"
                  :disabled="busy" @click="edit(row, null)">标记卸载</el-button>
                <el-button v-if="Object.hasOwn(edits, row.name)" text size="small" :disabled="busy" @click="undo(row)">撤销指定</el-button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <el-dialog v-model="picker" title="指定目标版本" width="min(440px, 94vw)" append-to-body>
      <template v-if="editing">
        <p>{{ editing.name }} · 当前 {{ editing.version }}</p>
        <el-select v-model="version" filterable allow-create :loading="pickerLoading" aria-label="目标版本" placeholder="选择或输入完整版本号">
          <el-option v-for="value in versions" :key="value" :value="value" :label="value" />
        </el-select>
        <el-alert v-if="pickerError" :title="pickerError" type="warning" :closable="false" show-icon />
      </template>
      <template #footer>
        <el-button @click="picker = false">取消</el-button>
        <el-button type="primary" :disabled="busy || !editing || !version.trim() || version.trim() === editing.version"
          @click="editing && edit(editing, version.trim())">加入所选变更</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
/* An opaque base under the whole page: the table and its notes stay readable over a theme wallpaper. */
.dependencies { display: grid; align-content: start; min-width: 0; gap: 14px; padding: 16px 18px; border: 1px solid var(--el-border-color-lighter); border-radius: 12px;
  background: var(--mas-surface, var(--el-bg-color)); }
.runtime, .toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.runtime { justify-content: space-between; padding: 14px 16px; border-radius: 10px; background: var(--el-fill-color-light); }
.runtime h3 { margin: 0 0 5px; }
.runtime p { margin: 0; color: var(--el-text-color-secondary); }
.toolbar :deep(.el-button) { margin: 0; }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; text-align: left; }
td, th { padding: 8px 10px; border-bottom: 1px solid var(--el-border-color-lighter); white-space: nowrap; }
thead th, small { color: var(--el-text-color-secondary); }
small { display: block; margin-top: 2px; font-weight: normal; }
.plugin-name { max-width: 42ch; white-space: normal; overflow-wrap: anywhere; }
.available { color: var(--el-color-primary); }
.removal { color: var(--el-color-danger); }
.version-error { max-width: 32ch; white-space: normal; overflow-wrap: anywhere; }
input { width: 16px; height: 16px; accent-color: var(--el-color-primary); }
</style>
