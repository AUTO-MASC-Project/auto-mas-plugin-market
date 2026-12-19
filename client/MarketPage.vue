<script setup lang="ts">
import { computed, inject, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { Box, Download, Delete, Refresh, RefreshLeft, Search, Setting, Upload, List, Plus } from '@element-plus/icons-vue'
import { ElDialog, ElIcon, ElProgress, ElResult } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import 'element-plus/es/components/progress/style/css'
import 'element-plus/es/components/result/style/css'
import RestartPrompt from './RestartPrompt.vue'
import WidgetSection from '@auto-mas/plugin-sdk/web/WidgetSection.vue'
import { errorMessage, type Page } from '@auto-mas/plugin-sdk/web/api'
import { officialPackage } from '../src/lib/catalog.ts'
import { marketApi, runtimeApi } from './api.ts'

type PendingApply = 'idle-switch' | 'auto-restart' | 'restart'
type Kind = 'download' | 'install' | 'update' | 'uninstall' | 'rollback' | 'remove-download'
type Item = {
  name: string; version: string; recommended?: string | null; description: string; publisher: string; updated: string; keywords?: string[]
  author?: string; maintainers?: string[]
  links?: Record<string, string>; downloads?: number; category?: string; categoryId?: string; status?: string; statusId?: string
}
type Installed = {
  id: string; name: string; title: string; version?: string; pendingVersion?: string; pendingApply?: PendingApply; description: string
  enabled: boolean; status: string; sourceManaged?: boolean; builtin: boolean; required: boolean; canUninstall: boolean
}
type Operation = {
  id: string; name: string; kind: Kind; version?: string; state: 'running' | 'success' | 'error'
  steps: { time: string; text: string }[]; progress?: number; message?: string; started: string; finished?: string
}
type State = {
  installed: Installed[]
  downloads: { name: string; version: string; size: number; downloaded: string }[]
  operations: Operation[]
  settings: { registry: string; registrySource: string; searchEndpoint: string; proxy: boolean; registryTimeout: number; searchTimeout: number
    /** A static catalog page: browsing only, installs happen in MASC. */
    catalogOnly?: boolean; catalogUpdated?: string }
  categories: { id: string; label: string }[]
}
type Card = Item & { installed?: Installed; downloaded: string[]; operation?: Operation; updatable: boolean }
type Versions = { latest?: string; recommended?: string | null; tags: Record<string, string>; versions: { version: string; deprecated?: boolean }[] }

const props = defineProps<{ page: Page; refresh: number }>()
const emit = defineEmits<{ changed: []; navigate: [href: string] }>()
const { query, act } = inject(marketApi, runtimeApi)

const prefix = 'auto-mas-plugin-'
const pendingLabels: Record<PendingApply, string> = { 'idle-switch': '任务结束后切换到', 'auto-restart': '空闲时自动重启并切换到', restart: '重启后' }
const labels: Record<Kind, string> = { download: '下载', install: '安装', update: '更新', uninstall: '卸载', rollback: '回退', 'remove-download': '删除下载' }
const statusTypes: Record<string, 'success' | 'warning' | 'info' | 'danger' | 'primary'> = {
  stable: 'success', beta: 'primary', 'testing-welcome': 'warning', developing: 'warning', discouraged: 'danger', other: 'info',
}

const search = ref('')
const applied = ref('')
const category = ref('all')
const items = shallowRef<Item[]>([])
const state = shallowRef<State>()
const restartPrompt = ref(false)
const hasPending = computed(() => state.value?.installed.some(plugin => plugin.pendingApply === 'restart'))
const catalogOnly = computed(() => state.value?.settings.catalogOnly === true)
const copied = ref('')
const searching = ref(false)
const searchError = ref('')
const searchEndpoint = ref('')
const stateError = ref('')
const showAdvanced = ref(false)
const showHistory = ref(false)
let searchRequest: AbortController | undefined
let versionRequest: AbortController | undefined
let poll: ReturnType<typeof setTimeout> | undefined

function compare(left: string, right: string) {
  const parse = (value: string) => {
    const [core, pre] = value.split('+')[0].split(/-(.*)/su)
    return { core: core.split('.').map(Number), pre: pre ? pre.split('.') : [] }
  }
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < 3; index++) if (a.core[index] !== b.core[index]) return a.core[index] > b.core[index] ? 1 : -1
  if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1
  for (let index = 0; index < Math.max(a.pre.length, b.pre.length); index++) {
    const x = a.pre[index]
    const y = b.pre[index]
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    if (x === y) continue
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) return Number(x) > Number(y) ? 1 : -1
    return x > y ? 1 : -1
  }
  return 0
}

const shortName = (name: string) => {
  const base = name.slice(name.lastIndexOf('/') + 1)
  return base.startsWith(prefix) ? base.slice(prefix.length) : base
}
const title = (card: Card) => card.installed?.builtin && card.installed.title ? card.installed.title : shortName(card.name)
// Skip the adapter-/theme- style prefixes so the letter matches the visible title.
const avatar = (card: Card) => (title(card).split('-').at(-1)?.match(/[\p{L}\p{N}]/u)?.[0] ?? '?').toUpperCase()
const scope = (name: string) => name.startsWith('@') ? name.slice(0, name.indexOf('/')) : ''
const host = (url: string) => URL.parse(url)?.host ?? url
const formatDate = (value: string) => {
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }) : value
}
const formatTime = (value: string) => {
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toLocaleTimeString('zh-CN', { hour12: false }) : ''
}
const formatCount = (value: number) => value >= 10000 ? `${(value / 10000).toFixed(1)} 万` : String(value)

const running = computed(() => state.value?.operations.filter(operation => operation.state === 'running') ?? [])

const cards = computed<Card[]>(() => {
  const current = state.value
  const byName = new Map<string, Card>()
  const decorate = (item: Item): Card => {
    const installed = current?.installed.find(plugin => plugin.name === item.name)
    const active = installed?.pendingVersion ?? installed?.version
    const target = item.recommended === undefined ? item.version : item.recommended
    return {
      ...item, installed,
      downloaded: current?.downloads.filter(entry => entry.name === item.name).map(entry => entry.version) ?? [],
      operation: running.value.find(operation => operation.name === item.name),
      updatable: !!installed && !installed.sourceManaged && !!active && !!target && /^\d/.test(target) && compare(target, active) > 0,
    }
  }
  for (const item of items.value) byName.set(item.name, decorate(item))
  // Installed and downloaded packages stay visible even when the search does not list them.
  for (const plugin of current?.installed ?? []) {
    if (!byName.has(plugin.name)) {
      byName.set(plugin.name, decorate({ name: plugin.name, version: plugin.version ?? '', description: plugin.description,
        publisher: '', updated: '' }))
    }
  }
  for (const download of current?.downloads ?? []) {
    if (!byName.has(download.name)) {
      byName.set(download.name, decorate({ name: download.name, version: download.version, description: '已下载，尚未安装。', publisher: '', updated: '' }))
    }
  }
  return [...byName.values()]
})

const searchedCards = computed(() => {
  const needle = applied.value.toLowerCase()
  return cards.value.filter(card => !needle || items.value.some(item => item.name === card.name)
    || [card.name, card.description, card.installed?.title ?? ''].some(text => text.toLowerCase().includes(needle)))
})

const filters = computed(() => {
  const list = searchedCards.value
  const market = list.filter(card => items.value.some(item => item.name === card.name))
  const groups = [
    { id: 'all', label: '全部插件', count: market.length },
    { id: 'official', label: '官方插件', count: market.filter(card => officialPackage(card.name)).length },
    ...catalogOnly.value ? [] : [
      { id: 'installed', label: '已安装', count: list.filter(card => card.installed).length },
      { id: 'updates', label: '可更新', count: list.filter(card => card.updatable).length },
      { id: 'downloaded', label: '已下载', count: list.filter(card => card.downloaded.length).length },
    ],
  ]
  const categories = (state.value?.categories ?? []).map(entry => ({ ...entry, count: market.filter(card => card.categoryId === entry.id).length }))
  const other = market.filter(card => !card.categoryId || card.categoryId === 'other').length
  return { groups, categories: [...categories, { id: 'other', label: '其他', count: other }] }
})

const visible = computed(() => {
  const list = searchedCards.value
  const market = list.filter(card => items.value.some(item => item.name === card.name))
  switch (category.value) {
    case 'all': return market
    case 'official': return market.filter(card => officialPackage(card.name))
    case 'installed': return list.filter(card => card.installed)
    case 'updates': return list.filter(card => card.updatable)
    case 'downloaded': return list.filter(card => card.downloaded.length)
    case 'other': return market.filter(card => !card.categoryId || card.categoryId === 'other')
    default: return market.filter(card => card.categoryId === category.value)
  }
})

async function loadState() {
  try {
    state.value = await query('market.state') as State
    stateError.value = ''
  } catch (cause) {
    stateError.value = errorMessage(cause)
  }
  clearTimeout(poll)
  if (running.value.length) poll = setTimeout(loadState, 700)
}

async function loadItems() {
  searchRequest?.abort()
  const request = new AbortController()
  searchRequest = request
  searching.value = true
  try {
    const result = await query('market.search', { search: applied.value }, request.signal) as { items: Item[]; endpoint?: string }
    if (request.signal.aborted) return
    items.value = result.items
    searchEndpoint.value = result.endpoint ?? ''
    searchError.value = ''
  } catch (cause) {
    if (!request.signal.aborted) searchError.value = errorMessage(cause)
  } finally {
    if (searchRequest === request) {
      searchRequest = undefined
      searching.value = false
    }
  }
}

async function copySource() {
  const address = searchEndpoint.value || state.value?.settings.searchEndpoint || ''
  try {
    await navigator.clipboard.writeText(address)
    copied.value = '已复制源地址'
  } catch {
    copied.value = address
  }
}

watch(search, (value, _, onCleanup) => {
  const timer = window.setTimeout(() => { applied.value = value.trim() }, 400)
  onCleanup(() => window.clearTimeout(timer))
})
watch(applied, loadItems, { immediate: true })
watch(() => props.refresh, loadState, { immediate: true })
// The category rail sticks right below the toolbar, whose height changes as it wraps.
const page = ref<HTMLElement>()
const header = ref<HTMLElement>()
let headerSize: ResizeObserver | undefined
onMounted(() => {
  if (!header.value || typeof ResizeObserver === 'undefined') return
  headerSize = new ResizeObserver(([entry]) => {
    page.value?.style.setProperty('--market-header-height', `${Math.ceil(entry.borderBoxSize?.[0]?.blockSize ?? entry.target.getBoundingClientRect().height)}px`)
  })
  headerSize.observe(header.value)
})
onScopeDispose(() => {
  headerSize?.disconnect()
  searchRequest?.abort()
  clearTimeout(poll)
  versionRequest?.abort()
})

// Confirmation and progress share one dialog so the user sees the outcome of what they approved.
const dialog = ref(false)
const pending = ref<{ kind: Kind; card: Card; operationId?: string; error?: string }>()
const manual = ref(false)
const manualName = ref('')
const versionChoice = ref('')
const versions = shallowRef<Versions>()
const versionsLoading = ref(false)
const versionsError = ref('')
const submitting = ref(false)
watch(() => state.value?.installed, (current, previous) => {
  if (!current || !previous || submitting.value) return
  const staged = new Map(previous.map(plugin => [plugin.id, plugin.pendingVersion]))
  if (current.some(plugin => plugin.pendingApply === 'restart' && plugin.pendingVersion !== staged.get(plugin.id))) {
    restartPrompt.value = true
  }
})
const tracked = computed(() => {
  const id = pending.value?.operationId
  if (id) return state.value?.operations.find(operation => operation.id === id)
  return undefined
})
const needsVersion = computed(() => !!pending.value && ['install', 'update', 'download'].includes(pending.value.kind))

async function loadVersions(name: string) {
  versionRequest?.abort()
  const request = new AbortController()
  versionRequest = request
  versions.value = undefined
  const card = pending.value?.card
  versionChoice.value = card?.downloaded.includes(card.version) && !items.value.some(item => item.name === name) ? card.version : ''
  versionsError.value = ''
  versionsLoading.value = true
  try {
    const result = await query('market.versions', { name, manual: manual.value }, request.signal) as Versions
    if (request.signal.aborted) return
    versions.value = result
    const suggested = result.recommended === undefined ? result.latest : result.recommended
    if (!versionChoice.value) versionChoice.value = suggested ?? ''
  } catch (cause) {
    if (request.signal.aborted) return
    versionsError.value = errorMessage(cause)
  } finally {
    if (versionRequest === request) versionsLoading.value = false
  }
}

function open(kind: Kind, card: Card) {
  pending.value = { kind, card }
  manual.value = false
  versionChoice.value = ''
  dialog.value = true
  if (needsVersion.value) void loadVersions(card.name)
}

function openManual() {
  manual.value = true
  manualName.value = ''
  versionChoice.value = ''
  versions.value = undefined
  versionsError.value = ''
  pending.value = { kind: 'install', card: { name: '', version: '', description: '', publisher: '', updated: '', downloaded: [], updatable: false } }
  dialog.value = true
}

function lookupManual() {
  const name = manualName.value.trim()
  if (!pending.value || !name) return
  const existing = cards.value.find(card => card.name === name)
  pending.value = { kind: existing?.installed ? 'update' : 'install', card: existing ?? { ...pending.value.card, name } }
  void loadVersions(name)
}

async function confirm() {
  const current = pending.value
  if (!current || submitting.value) return
  submitting.value = true
  current.error = undefined
  const version = needsVersion.value ? versionChoice.value.trim() : current.kind === 'remove-download' ? current.card.downloaded[0] : undefined
  const before = new Set(state.value?.operations.map(operation => operation.id))
  const request = act(`market.${current.kind}`, { name: current.card.name, version: version || undefined, confirmed: true })
  // Pick up the new operation record so its steps stream into the dialog while the request runs.
  const follow = async () => {
    for (let attempt = 0; attempt < 10 && !current.operationId && submitting.value; attempt++) {
      await new Promise(done => setTimeout(done, 250))
      await loadState()
      current.operationId = state.value?.operations.find(operation => !before.has(operation.id) && operation.name === current.card.name)?.id
      pending.value = { ...current }
    }
  }
  void follow()
  try {
    const result = await request as { restartRequired?: boolean }
    if (result?.restartRequired) restartPrompt.value = true
    emit('changed')
  } catch (cause) {
    current.error = errorMessage(cause)
  } finally {
    submitting.value = false
    await loadState()
    current.operationId ??= state.value?.operations.find(operation => !before.has(operation.id) && operation.name === current.card.name)?.id
    pending.value = { ...current }
  }
}

const started = computed(() => submitting.value || !!tracked.value || !!pending.value?.error)

const warning = computed(() => {
  const current = pending.value
  if (!current) return ''
  const card = current.card
  switch (current.kind) {
    case 'install': return card.installed?.builtin || manualBuiltin(card.name)
      ? '安装后可即时切换的插件会直接生效。'
      : '第三方插件安装后默认停用。启用后，插件会以 AUTO-MASC 后端的账户权限运行，请只安装你信任的插件。'
    case 'update': return '更新后将重新加载插件并保留当前配置。有任务运行时会在任务结束后切换。'
    case 'download': return '只下载并校验归档，不会登记或运行插件。之后可以离线安装。'
    case 'uninstall': return '将停用并注销此插件，删除其配置和暂存文件。此操作无法撤销。'
    case 'rollback': return card.installed?.pendingVersion ? '将撤销待应用的版本，保持当前版本。' : '将恢复上一版本并重新加载插件。'
    case 'remove-download': return '将删除本地保存的插件归档。'
  }
  return ''
})
const manualBuiltin = (name: string) => name.startsWith('@auto-mas/')

const history = shallowRef<{ card: Card; versions?: Versions; error?: string }>()
async function openVersions(card: Card) {
  history.value = { card }
  let result: { versions?: Versions; error?: string }
  try {
    result = { versions: await query('market.versions', { name: card.name }) as Versions }
  } catch (cause) {
    result = { error: errorMessage(cause) }
  }
  if (history.value?.card.name === card.name) history.value = { card, ...result }
}

function closeDialog() {
  versionRequest?.abort()
  dialog.value = false
  if (!submitting.value) pending.value = undefined
}
</script>

<template>
  <div ref="page" class="market-page">
    <RestartPrompt v-model="restartPrompt" />
    <div ref="header" class="market-header">
      <div class="market-toolbar" role="search" aria-label="搜索插件">
        <el-input v-model="search" :prefix-icon="Search" clearable aria-label="搜索插件" placeholder="搜索插件名称、简介或关键词" @keyup.enter="applied = search.trim()" />
        <el-button :icon="Refresh" :loading="searching" @click="loadItems(); loadState()">刷新</el-button>
        <el-button v-if="catalogOnly" type="primary" @click="copySource">复制源地址</el-button>
        <template v-else>
          <el-button @click="emit('navigate', '/market/dependencies')">依赖管理</el-button>
          <el-button v-if="hasPending" @click="restartPrompt = true">重启应用待生效版本</el-button>
          <el-button :icon="Plus" @click="openManual">按包名安装</el-button>
          <el-button :icon="List" @click="showHistory = !showHistory">
            操作记录<span v-if="running.length" class="market-running-count">{{ running.length }}</span>
          </el-button>
        </template>
      </div>

      <div v-if="state && catalogOnly" class="market-sources" aria-label="插件源">
        <span title="在 MASC 插件市场的搜索地址中填写此地址">源地址 <b>{{ searchEndpoint || state.settings.searchEndpoint }}</b></span>
        <span v-if="state.settings.catalogUpdated">内容更新 {{ formatDate(state.settings.catalogUpdated) }}</span>
        <span v-if="copied" role="status">{{ copied }}</span>
      </div>
      <div v-else-if="state" class="market-sources" aria-label="插件源">
        <span title="插件的下载源">下载源 <b>{{ host(state.settings.registry) || '不可用' }}</b> · {{ state.settings.registrySource }}</span>
        <span title="用于搜索插件市场的网址">搜索 <b>{{ host(searchEndpoint || state.settings.searchEndpoint) || '不可用' }}</b></span>
        <span v-if="state.settings.proxy">搜索代理已启用</span>
        <a href="/plugins?plugin=market" @click.prevent="emit('navigate', '/plugins?plugin=market')"><ElIcon><Setting /></ElIcon>市场设置</a>
      </div>
    </div>

    <el-alert v-if="stateError" :title="stateError" type="error" :closable="false" show-icon />

    <section v-if="showHistory" class="market-history" aria-label="操作记录">
      <header><h2>操作记录</h2><el-button text size="small" @click="showHistory = false">收起</el-button></header>
      <p v-if="!state?.operations.length" class="market-muted">本次运行中尚未执行市场操作。</p>
      <ol v-else>
        <li v-for="operation in state.operations" :key="operation.id" :class="`is-${operation.state}`">
          <span class="market-history-state">{{ operation.state === 'running' ? '进行中' : operation.state === 'success' ? '完成' : '失败' }}</span>
          <span>{{ labels[operation.kind] }} <b>{{ operation.name }}</b><template v-if="operation.version">@{{ operation.version }}</template></span>
          <span class="market-muted">{{ operation.message ?? operation.steps.at(-1)?.text }}</span>
          <time class="market-muted">{{ formatTime(operation.started) }}</time>
        </li>
      </ol>
    </section>

    <div class="market-layout">
      <nav class="market-categories" aria-label="插件分类">
        <button v-for="group in filters.groups" :key="group.id" type="button" :class="{ active: category === group.id }"
          :aria-pressed="category === group.id" @click="category = group.id">
          <span>{{ group.label }}</span><span class="market-count">{{ group.count }}</span>
        </button>
        <h3>分类</h3>
        <button v-for="entry in filters.categories" :key="entry.id" type="button" :class="{ active: category === entry.id }"
          :aria-pressed="category === entry.id" :disabled="!entry.count && category !== entry.id" @click="category = entry.id">
          <span>{{ entry.label }}</span><span class="market-count">{{ entry.count }}</span>
        </button>
      </nav>

      <section class="market-results" :aria-busy="searching" aria-label="插件列表">
        <el-alert v-if="searchError" :title="`搜索失败：${searchError}`" type="error" :closable="false" show-icon>
          <el-button size="small" type="danger" plain @click="loadItems">重试</el-button>
        </el-alert>
        <p v-if="searching && !visible.length" class="market-empty">正在搜索插件市场…</p>
        <p v-else-if="!visible.length && !searchError" class="market-empty">
          {{ applied ? '没有找到符合条件的插件。' : category === 'all' ? '插件市场暂无可用插件。' : '此分类下暂无插件。' }}
        </p>

        <div class="market-grid">
          <article v-for="card in visible" :key="card.name" class="market-card" :class="{ 'is-busy': card.operation }">
            <header class="market-card-head">
              <span class="market-avatar" aria-hidden="true">{{ avatar(card) }}</span>
              <div class="market-card-title">
                <h3 :title="card.name">{{ title(card) }}</h3>
                <p class="market-muted" :title="card.name">{{ scope(card.name) || card.name }}</p>
              </div>
              <span v-if="card.version" class="market-version">v{{ card.version }}</span>
            </header>

            <div class="market-tags">
              <el-tag v-if="card.installed" size="small" type="success" effect="plain">
                已安装 {{ card.installed.version ? `v${card.installed.version}` : '' }}
              </el-tag>
              <el-tag v-if="card.installed?.pendingVersion" size="small" type="warning" effect="plain">{{ pendingLabels[card.installed.pendingApply ?? 'restart'] }} v{{ card.installed.pendingVersion }}</el-tag>
              <el-tag v-if="card.updatable" size="small" type="primary">可更新</el-tag>
              <el-tag v-if="card.downloaded.length && !card.installed" size="small" type="info" effect="plain">已下载 v{{ card.downloaded[0] }}</el-tag>
              <el-tag v-if="card.status" size="small" :type="statusTypes[card.statusId ?? 'other']" effect="light">{{ card.status }}</el-tag>
              <el-tag v-if="card.category" size="small" type="info" effect="plain">{{ card.category }}</el-tag>
              <el-tag v-if="officialPackage(card.name)" size="small" type="success" effect="dark" title="由 AUTO-MASC 组织发布">官方</el-tag>
            </div>

            <p class="market-description">{{ card.description || '作者没有提供简介。' }}</p>

            <dl class="market-meta">
              <div v-if="card.author"><dt>开发者</dt><dd>{{ card.author }}</dd></div>
              <div v-else-if="card.maintainers?.length"><dt>维护者</dt><dd>{{ card.maintainers.join('、') }}</dd></div>
              <div v-if="card.updated"><dt>更新</dt><dd>{{ card.updated }}</dd></div>
              <div v-if="card.downloads !== undefined"><dt>月下载</dt><dd>{{ formatCount(card.downloads) }}</dd></div>
              <div v-if="card.installed"><dt>状态</dt><dd>{{ card.installed.status }}</dd></div>
            </dl>

            <details v-if="card.publisher || card.links?.repository || (card.author && card.maintainers?.length)" class="market-details">
              <summary>插件详情</summary>
              <dl class="market-meta">
                <div v-if="card.maintainers?.length"><dt>维护者</dt><dd>{{ card.maintainers.join('、') }}</dd></div>
                <div v-if="card.publisher"><dt>{{ /^github actions$/i.test(card.publisher) ? '发布方式' : '发布账号' }}</dt><dd>{{ card.publisher }}</dd></div>
                <div v-if="card.links?.repository"><a class="market-link" :href="card.links.repository" target="_blank" rel="noopener noreferrer">源码仓库 ↗</a></div>
              </dl>
            </details>

            <div v-if="card.operation" class="market-card-progress" role="status">
              <span>{{ labels[card.operation.kind] }}中 · {{ card.operation.steps.at(-1)?.text }}</span>
              <ElProgress :percentage="card.operation.progress ?? 0" :indeterminate="card.operation.progress === undefined" :show-text="false" :stroke-width="4" />
            </div>

            <footer class="market-actions">
              <el-button v-if="catalogOnly" size="small" :icon="List" @click="openVersions(card)">历史版本</el-button>
              <template v-else-if="!card.installed">
                <el-button type="primary" size="small" :icon="Box" :disabled="!!card.operation" @click="open('install', card)">安装</el-button>
                <el-button v-if="!card.downloaded.length" size="small" :icon="Download" :disabled="!!card.operation" @click="open('download', card)">下载</el-button>
                <el-button v-else size="small" :icon="Delete" :disabled="!!card.operation" @click="open('remove-download', card)">删除下载</el-button>
              </template>
              <template v-else>
                <el-button v-if="card.updatable" type="primary" size="small" :icon="Upload" :disabled="!!card.operation" @click="open('update', card)">
                  更新到 v{{ card.recommended ?? card.version }}
                </el-button>
                <el-button v-else-if="!card.installed.sourceManaged" size="small" :icon="Upload" :disabled="!!card.operation" @click="open('update', card)">切换版本</el-button>
                <el-button v-if="card.installed.pendingVersion" size="small" :icon="RefreshLeft" :disabled="!!card.operation" @click="open('rollback', card)">撤销更新</el-button>
                <el-button size="small" :icon="Setting" tag="a" :href="`/plugins?plugin=${encodeURIComponent(card.installed.id)}`"
                  @click.prevent="emit('navigate', `/plugins?plugin=${encodeURIComponent(card.installed!.id)}`)">配置</el-button>
                <el-button v-if="card.installed.canUninstall" size="small" type="danger" plain :icon="Delete" :disabled="!!card.operation"
                  @click="open('uninstall', card)">卸载</el-button>
              </template>
              <a v-if="card.links?.npm ?? card.links?.homepage" class="market-link" :href="card.links?.homepage ?? card.links?.npm" target="_blank" rel="noopener noreferrer">主页</a>
            </footer>
          </article>
        </div>
      </section>
    </div>

    <section v-if="!catalogOnly" class="market-advanced">
      <el-button text :aria-expanded="showAdvanced" @click="showAdvanced = !showAdvanced">{{ showAdvanced ? '收起高级操作' : '高级操作' }}</el-button>
      <div v-if="showAdvanced" class="market-advanced-body">
        <WidgetSection v-for="widget in page.components" :key="widget.action ?? widget.title" :widget="widget" :refresh="refresh"
          :compact-tables="false" @changed="emit('changed'); loadState()" @navigate="href => emit('navigate', href)" />
      </div>
    </section>

    <ElDialog v-model="dialog" :title="pending ? `${labels[pending.kind]}${pending.card.name ? ` ${title(pending.card)}` : '插件'}` : ''"
      width="min(520px, calc(100vw - 32px))" :close-on-click-modal="!submitting" @close="closeDialog">
      <template v-if="pending">
        <div v-if="!started" class="market-confirm">
          <div v-if="manual" class="market-field">
            <label for="market-manual-name">npm 包名</label>
            <div class="market-inline">
              <el-input id="market-manual-name" v-model="manualName" placeholder="例如 @scope/auto-mas-plugin-demo" @keyup.enter="lookupManual" />
              <el-button :disabled="!manualName.trim()" @click="lookupManual">查找版本</el-button>
            </div>
          </div>
          <p v-if="pending.card.name" class="market-confirm-name"><code>{{ pending.card.name }}</code></p>
          <div v-if="needsVersion && pending.card.name" class="market-field">
            <label for="market-version">版本</label>
            <el-select id="market-version" v-model="versionChoice" filterable allow-create :loading="versionsLoading" placeholder="选择或输入完整版本号">
              <el-option v-for="option in versions?.versions ?? []" :key="option.version" :value="option.version"
                :label="`${option.version}${option.version === versions?.latest ? '（最新）' : ''}${option.deprecated ? '（已弃用）' : ''}${option.version === pending.card.installed?.version ? '（当前）' : ''}`" />
            </el-select>
            <p v-if="versionsError" class="market-error">无法读取版本列表：{{ versionsError }}。仍可手动输入版本号。</p>
            <p v-if="pending.card.downloaded.includes(versionChoice)" class="market-muted">此版本已下载，将直接使用本地归档。</p>
          </div>
          <el-alert :title="warning" :type="pending.kind === 'uninstall' || pending.kind === 'install' ? 'warning' : 'info'" :closable="false" show-icon />
        </div>

        <div v-else class="market-progress" role="status" aria-live="polite">
          <ElProgress v-if="submitting || tracked?.state === 'running'" :percentage="tracked?.progress ?? 0"
            :indeterminate="tracked?.progress === undefined" :show-text="tracked?.progress !== undefined" />
          <ElResult v-else-if="pending.error || tracked?.state === 'error'" icon="error" :title="`${labels[pending.kind]}失败`"
            :sub-title="pending.error ?? tracked?.message" />
          <ElResult v-else icon="success" :title="`${labels[pending.kind]}完成`" :sub-title="tracked?.message" />
          <ol v-if="tracked?.steps.length" class="market-steps">
            <li v-for="(step, index) in tracked.steps" :key="index"><time>{{ formatTime(step.time) }}</time>{{ step.text }}</li>
          </ol>
          <p v-if="submitting" class="market-muted">可以关闭此窗口，操作会在后台继续，进度显示在插件卡片上。</p>
        </div>
      </template>
      <template #footer>
        <template v-if="pending && !started">
          <el-button @click="closeDialog">取消</el-button>
          <el-button :type="pending.kind === 'uninstall' ? 'danger' : 'primary'" :loading="submitting"
            :disabled="!pending.card.name || (needsVersion && !versionChoice.trim())" @click="confirm">
            确认{{ labels[pending.kind] }}
          </el-button>
        </template>
        <el-button v-else @click="closeDialog">{{ submitting ? '后台运行' : '关闭' }}</el-button>
      </template>
    </ElDialog>

    <ElDialog :model-value="!!history" :title="history ? `${title(history.card)} 的历史版本` : ''" width="min(440px, calc(100vw - 32px))"
      @update:model-value="open => { if (!open) history = undefined }">
      <template v-if="history">
        <p class="market-confirm-name"><code>{{ history.card.name }}</code></p>
        <el-alert v-if="history.error" :title="history.error" type="error" :closable="false" show-icon />
        <p v-else-if="!history.versions" class="market-muted">正在读取版本…</p>
        <ol v-else class="market-versions">
          <li v-for="entry in history.versions.versions" :key="entry.version">
            <code>{{ entry.version }}</code>
            <el-tag v-if="entry.version === history.versions.latest" size="small" type="primary" effect="plain">最新</el-tag>
            <el-tag v-if="entry.deprecated" size="small" type="warning" effect="plain">已弃用</el-tag>
          </li>
        </ol>
      </template>
    </ElDialog>
  </div>
</template>

<style scoped>
.market-page { --market-header-height: 0px; display: grid; gap: 14px; min-width: 0; }
/* Search and sources stay below the console top bar while the cards scroll. */
.market-header {
  position: sticky; top: var(--mas-topbar-height, 0px); z-index: 3; display: grid; gap: 10px; padding: 13px;
  border: 1px solid var(--mas-border); border-radius: 12px; background: var(--mas-surface);
}
.market-versions { display: grid; gap: 6px; max-height: 50vh; margin: 0; padding: 0; overflow-y: auto; list-style: none; }
.market-versions li { display: flex; align-items: center; gap: 8px; }
.market-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.market-toolbar .el-input { flex: 1 1 260px; min-width: 0; max-width: 520px; }
.market-toolbar .el-button + .el-button { margin-left: 0; }
.market-running-count {
  display: inline-grid; place-items: center; min-width: 18px; height: 18px; margin-left: 6px; padding: 0 5px;
  border-radius: 9px; background: var(--mas-primary); color: var(--mas-on-primary); font-size: 11px;
}
.market-sources { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; color: var(--mas-muted); font-size: 12px; }
.market-sources b { color: var(--mas-text); font-weight: 600; }
.market-sources a { display: inline-flex; align-items: center; gap: 4px; margin-inline-start: auto; color: var(--mas-primary); text-decoration: none; }
.market-muted { color: var(--mas-muted); font-size: 12px; }
.market-error { color: var(--mas-danger); font-size: 12px; }

.market-history { padding: 12px 14px; border: 1px solid var(--mas-border); border-radius: 12px; background: var(--mas-surface); }
.market-history header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
.market-history h2 { font-size: 14px; }
.market-history ol { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.market-history li { display: grid; grid-template-columns: auto auto 1fr auto; align-items: center; gap: 10px; font-size: 13px; }
.market-history-state { padding: 1px 7px; border-radius: 6px; background: var(--mas-neutral-bg); font-size: 11px; }
.market-history .is-running .market-history-state { background: var(--mas-warning-bg); color: var(--mas-warning); }
.market-history .is-success .market-history-state { background: var(--mas-success-bg); color: var(--mas-success); }
.market-history .is-error .market-history-state { background: var(--mas-danger-bg); color: var(--mas-danger); }

.market-layout { display: grid; grid-template-columns: 188px minmax(0, 1fr); gap: 16px; align-items: start; }
.market-categories {
  --market-rail-top: calc(var(--mas-topbar-height, 0px) + var(--market-header-height) + 14px);
  position: sticky; top: var(--market-rail-top); display: grid; gap: 2px; padding: 8px;
  max-height: calc(100dvh - var(--market-rail-top) - 14px); overflow-y: auto;
  border: 1px solid var(--mas-border); border-radius: 12px; background: var(--mas-surface);
}
.market-categories h3 { margin: 10px 10px 4px; color: var(--mas-muted); font-size: 12px; font-weight: 600; }
.market-categories button {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 34px; padding: 6px 10px;
  border: 0; border-radius: 8px; background: transparent; color: var(--mas-text); font: inherit; font-size: 13px; text-align: start; cursor: pointer;
}
.market-categories button:hover:not(:disabled) { background: var(--mas-hover); }
.market-categories button.active { background: var(--mas-selected); color: var(--mas-primary); font-weight: 600; }
.market-categories button:disabled { color: var(--mas-muted); cursor: default; opacity: .6; }
.market-categories button:focus-visible { outline: 2px solid var(--mas-focus); outline-offset: 1px; }
.market-count { color: var(--mas-muted); font-size: 12px; font-variant-numeric: tabular-nums; }

.market-results { display: grid; gap: 12px; min-width: 0; }
.market-empty { padding: 32px 16px; color: var(--mas-muted); text-align: center; }
.market-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 290px), 1fr)); gap: 14px; }
.market-card {
  display: flex; flex-direction: column; gap: 10px; min-width: 0; padding: 15px;
  border: 1px solid var(--mas-border); border-radius: 12px; background: var(--mas-surface);
  transition: border-color .15s, box-shadow .15s;
}
.market-card:hover { border-color: var(--mas-accent-border, var(--mas-primary)); box-shadow: 0 4px 16px rgb(0 0 0 / 6%); }
.market-card.is-busy { border-color: var(--mas-primary); }
.market-card-head { display: flex; align-items: center; gap: 10px; min-width: 0; }
.market-avatar {
  display: grid; flex: none; place-items: center; width: 38px; height: 38px; border-radius: 10px;
  background: var(--mas-selected); color: var(--mas-primary); font-size: 17px; font-weight: 700;
}
.market-card-title { flex: 1; min-width: 0; }
.market-card-title h3, .market-card-title p { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.market-card-title h3 { font-size: 15px; }
.market-version { flex: none; color: var(--mas-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.market-tags { display: flex; flex-wrap: wrap; gap: 5px; }
.market-description {
  display: -webkit-box; flex: 1; overflow: hidden; color: var(--mas-secondary-text, var(--mas-text)); font-size: 13px; line-height: 1.55;
  -webkit-box-orient: vertical; -webkit-line-clamp: 3; line-clamp: 3;
}
.market-meta { display: flex; flex-wrap: wrap; gap: 4px 14px; margin: 0; font-size: 12px; }
.market-meta div { display: flex; gap: 4px; }
.market-meta dt { color: var(--mas-muted); }
.market-meta dt { flex-shrink: 0; }
.market-meta dd { margin: 0; overflow-wrap: anywhere; }
.market-details summary { cursor: pointer; color: var(--mas-primary); font-size: 12px; }
.market-details dl { display: grid; margin-top: 6px; }
.market-card-progress { display: grid; gap: 5px; color: var(--mas-muted); font-size: 12px; }
.market-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding-top: 10px; border-top: 1px solid var(--mas-border); }
.market-actions .el-button + .el-button { margin-left: 0; }
.market-link { margin-inline-start: auto; color: var(--mas-primary); font-size: 12px; text-decoration: none; }

.market-advanced { display: grid; gap: 10px; }
.market-advanced > .el-button { justify-self: start; }
.market-advanced-body { display: grid; gap: 14px; }

.market-confirm, .market-progress { display: grid; gap: 14px; }
.market-confirm-name code { padding: 2px 6px; border-radius: 6px; background: var(--mas-neutral-bg); font-size: 13px; overflow-wrap: anywhere; }
.market-field { display: grid; gap: 6px; }
.market-field label { font-size: 13px; font-weight: 600; }
.market-field .el-select { width: 100%; }
.market-inline { display: flex; gap: 8px; }
.market-steps { display: grid; gap: 4px; max-height: 220px; margin: 0; padding: 10px 12px; overflow: auto; border-radius: 8px;
  background: var(--mas-console); color: var(--mas-console-text); font-family: ui-monospace, monospace; font-size: 12px; list-style: none; }
.market-steps time { margin-right: 8px; color: var(--mas-console-muted); }
.market-progress :deep(.el-result) { padding: 8px 0; }

@media (max-width: 760px) {
  .market-header { position: static; }
  .market-layout { grid-template-columns: 1fr; }
  .market-categories { position: static; display: flex; overflow-x: auto; }
  .market-categories h3 { display: none; }
  .market-categories button { flex: none; }
  .market-history li { grid-template-columns: auto 1fr; }
}
</style>
