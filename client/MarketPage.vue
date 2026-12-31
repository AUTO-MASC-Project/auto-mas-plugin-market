<script setup lang="ts">
import { computed, inject, onMounted, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { Box, Delete, Refresh, Search, Setting, Upload, List, Plus } from '@element-plus/icons-vue'
import { ElDialog, ElIcon, ElPagination } from 'element-plus'
import 'element-plus/es/components/dialog/style/css'
import 'element-plus/es/components/pagination/style/css'
import EnvironmentPlan from './EnvironmentPlan.vue'
import ReleaseInfo from './ReleaseInfo.vue'
import type { Installed } from '../src/lib/environment.ts'
import { errorMessage, type Page } from '@auto-mas/plugin-sdk/web/api'
import { compareVersions, exactVersion, officialPackage, type ReleaseInfo as Release, type Requirements, type Review } from '../src/lib/catalog.ts'
import { marketApi, runtimeApi } from './api.ts'

type Kind = 'install' | 'update' | 'uninstall'
type Item = {
  name: string; version: string; recommended?: string | null; description: string; publisher: string; updated: string; keywords?: string[]
  author?: string; maintainers?: string[]
  links?: Record<string, string>; downloads?: number; category?: string; categoryId?: string; status?: string; statusId?: string
  requirements?: Requirements; review?: Review
}
type State = {
  installed: Installed[]
  admin?: boolean
  managed?: boolean
  pending?: boolean
  settings: { registry: string; registrySource: string; searchEndpoint: string; proxy: boolean; registryTimeout: number; searchTimeout: number
    /** A static catalog page: browsing only, installs happen in MASuzuran. */
    catalogOnly?: boolean; catalogUpdated?: string }
  categories: { id: string; label: string }[]
}
type Card = Item & { installed?: Installed; updatable: boolean }
type Versions = { latest?: string; recommended?: string | null; tags: Record<string, string>; versions: { version: string; deprecated?: boolean }[] }

const props = defineProps<{ page: Page; refresh: number }>()
const emit = defineEmits<{ changed: []; navigate: [href: string] }>()
const { query } = inject(marketApi, runtimeApi)

const prefix = 'auto-mas-plugin-'
const labels: Record<Kind, string> = { install: '安装', update: '更新', uninstall: '卸载' }
const statusTypes: Record<string, 'success' | 'warning' | 'info' | 'danger' | 'primary'> = {
  stable: 'success', beta: 'primary', 'testing-welcome': 'warning', developing: 'warning', discouraged: 'danger', other: 'info',
}

const search = ref('')
const applied = ref('')
const category = ref('all')
const items = shallowRef<Item[]>([])
const state = shallowRef<State>()
const plan = ref<InstanceType<typeof EnvironmentPlan>>()
const canEdit = computed(() => state.value?.admin && state.value.managed && !state.value.pending)
const catalogOnly = computed(() => state.value?.settings.catalogOnly === true)
const copied = ref('')
const searching = ref(false)
const searchError = ref('')
const searchEndpoint = ref('')
const stateError = ref('')
let searchRequest: AbortController | undefined
let versionRequest: AbortController | undefined
let releaseRequest: AbortController | undefined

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
const formatCount = (value: number) => value >= 10000 ? `${(value / 10000).toFixed(1)} 万` : String(value)
/** 卡片标题下的一行：第三方插件的作用域、开发者、更新时间和下载量。 */
const byline = (card: Card) => [
  officialPackage(card.name) ? '' : scope(card.name) || card.name,
  card.author ?? card.maintainers?.join('、'),
  card.updated && `更新 ${card.updated}`,
  card.downloads !== undefined && `月下载 ${formatCount(card.downloads)}`,
].filter(Boolean).join(' · ')

const cards = computed<Card[]>(() => {
  const current = state.value
  const byName = new Map<string, Card>()
  const decorate = (item: Item): Card => {
    const installed = current?.installed.find(plugin => plugin.name === item.name)
    const active = installed?.version
    const target = item.recommended === undefined ? item.version : item.recommended
    return {
      ...item, installed,
      updatable: !!installed?.managed && !installed.pinned && exactVersion(active) && exactVersion(target) && compareVersions(target, active) > 0,
    }
  }
  for (const item of items.value) byName.set(item.name, decorate(item))
  // Installed packages stay visible even when the search does not list them.
  for (const plugin of current?.installed ?? []) {
    if (!byName.has(plugin.name)) {
      byName.set(plugin.name, decorate({ name: plugin.name, version: plugin.version ?? '', description: plugin.description,
        publisher: '', updated: '' }))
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
    case 'other': return market.filter(card => !card.categoryId || card.categoryId === 'other')
    default: return market.filter(card => card.categoryId === category.value)
  }
})

const pageSize = 24
const pageIndex = ref(1)
const results = ref<HTMLElement>()
const paged = computed(() => visible.value.slice((pageIndex.value - 1) * pageSize, pageIndex.value * pageSize))
watch([category, applied], () => { pageIndex.value = 1 })
watch(() => visible.value.length, total => {
  pageIndex.value = Math.min(pageIndex.value, Math.max(1, Math.ceil(total / pageSize)))
})
function turnPage(next: number) {
  pageIndex.value = next
  results.value?.scrollIntoView({ block: 'start' })
}

async function loadState() {
  try {
    state.value = await query('market.state') as State
    stateError.value = ''
  } catch (cause) {
    stateError.value = errorMessage(cause)
  }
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
  versionRequest?.abort()
  releaseRequest?.abort()
})

const dialog = ref(false)
const pending = ref<{ kind: Kind; card: Card }>()
const manual = ref(false)
const manualName = ref('')
const versionChoice = ref('')
const versions = shallowRef<Versions>()
const versionsLoading = ref(false)
const versionsError = ref('')
const needsVersion = computed(() => pending.value?.kind !== 'uninstall')

async function loadVersions(name: string) {
  versionRequest?.abort()
  const request = new AbortController()
  versionRequest = request
  versions.value = undefined
  versionChoice.value = ''
  versionsError.value = ''
  versionsLoading.value = true
  try {
    const result = await query('market.versions', { name, manual: manual.value }, request.signal) as Versions
    if (request.signal.aborted) return
    versions.value = result
    // The search catalog may point to a stale version or use a different registry.
    const suggested = result.recommended
    const installed = pending.value?.card.installed?.version
    if (suggested && (!exactVersion(installed) || compareVersions(suggested, installed) > 0)) versionChoice.value = suggested
  } catch (cause) {
    if (request.signal.aborted) return
    versionsError.value = errorMessage(cause)
  } finally {
    if (versionRequest === request) versionsLoading.value = false
  }
}

// What the chosen version declares, shown before anything is downloaded.
const release = shallowRef<Release>()
const releaseLoading = ref(false)
const releaseError = ref('')
const releaseTarget = computed(() => {
  const name = pending.value?.card.name
  const version = versionChoice.value.trim()
  return needsVersion.value && name && exactVersion(version) ? { name, version } : undefined
})
watch(() => releaseTarget.value && `${releaseTarget.value.name}@${releaseTarget.value.version}`, async () => {
  releaseRequest?.abort()
  release.value = undefined
  releaseError.value = ''
  releaseLoading.value = false
  const target = releaseTarget.value
  if (!target) return
  const request = new AbortController()
  releaseRequest = request
  releaseLoading.value = true
  try {
    const result = await query('market.release', target, request.signal) as Release
    if (!request.signal.aborted) release.value = result
  } catch (cause) {
    if (!request.signal.aborted) releaseError.value = errorMessage(cause)
  } finally {
    if (releaseRequest === request) releaseLoading.value = false
  }
})

const requirementText = ({ node, os, cpu }: Requirements) =>
  [node && `Node.js ${node}`, os?.join('、'), cpu?.join('、')].filter(Boolean).join(' · ')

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
  pending.value = { kind: 'install', card: { name: '', version: '', description: '', publisher: '', updated: '', updatable: false } }
  dialog.value = true
}

function lookupManual() {
  const name = manualName.value.trim()
  if (!pending.value || !name) return
  const existing = cards.value.find(card => card.name === name)
  pending.value = { kind: existing?.installed ? 'update' : 'install', card: existing ?? { ...pending.value.card, name } }
  void loadVersions(name)
}

function preview() {
  const current = pending.value
  if (!current || !canEdit.value) return
  const version = current.kind === 'uninstall' ? null : versionChoice.value.trim()
  closeDialog()
  void plan.value?.preview({ [current.card.name]: version })
}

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
  pending.value = undefined
}
</script>

<template>
  <div ref="page" class="market-page">
    <EnvironmentPlan v-if="!catalogOnly" ref="plan" @applied="emit('changed'); loadState()" />
    <div ref="header" class="market-header">
      <div class="market-toolbar" role="search" aria-label="搜索插件">
        <el-input v-model="search" :prefix-icon="Search" clearable aria-label="搜索插件" placeholder="搜索插件名称、简介或关键词" @keyup.enter="applied = search.trim()" />
        <el-button :icon="Refresh" :loading="searching" @click="loadItems(); loadState()">刷新</el-button>
        <el-button v-if="catalogOnly" type="primary" @click="copySource">复制源地址</el-button>
        <template v-else>
          <el-button :icon="Plus" :disabled="!canEdit" @click="openManual">按包名安装</el-button>
        </template>
      </div>

      <div v-if="state && catalogOnly" class="market-sources" aria-label="插件源">
        <span title="在 MASuzuran 插件市场的搜索地址中填写此地址">源地址 <b>{{ searchEndpoint || state.settings.searchEndpoint }}</b></span>
        <span v-if="state.settings.catalogUpdated">内容更新 {{ formatDate(state.settings.catalogUpdated) }}</span>
        <span v-if="copied" role="status">{{ copied }}</span>
      </div>
      <div v-else-if="state" class="market-sources" aria-label="插件源">
        <span title="插件的下载源">下载源 <b>{{ host(state.settings.registry) || '不可用' }}</b> · {{ state.settings.registrySource }}</span>
        <span title="用于搜索插件市场的网址">搜索 <b>{{ host(searchEndpoint || state.settings.searchEndpoint) || '不可用' }}</b></span>
        <span v-if="state.settings.proxy">经代理访问</span>
        <a href="/settings?tab=plugin-market" @click.prevent="emit('navigate', '/settings?tab=plugin-market')"><ElIcon><Setting /></ElIcon>市场设置</a>
      </div>
    </div>

    <el-alert v-if="stateError" :title="stateError" type="error" :closable="false" show-icon />

    <el-alert v-if="state && !catalogOnly && (!state.managed || !state.admin)" type="info" title="只有托管 npm 环境的管理员可在此安装、更新或卸载插件。" :closable="false" show-icon />
    <el-alert v-else-if="state?.pending" type="warning" title="已有运行环境等待切换，请重启后再更改依赖。" :closable="false" show-icon />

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

      <section ref="results" class="market-results" :aria-busy="searching" aria-label="插件列表">
        <el-alert v-if="searchError" :title="`搜索失败：${searchError}`" type="error" :closable="false" show-icon>
          <el-button size="small" type="danger" plain @click="loadItems">重试</el-button>
        </el-alert>
        <p v-if="searching && !visible.length" class="market-empty">正在搜索插件市场…</p>
        <p v-else-if="!visible.length && !searchError" class="market-empty">
          {{ applied ? '没有找到符合条件的插件。' : category === 'all' ? '插件市场暂无可用插件。' : '此分类下暂无插件。' }}
        </p>

        <div class="market-grid">
          <article v-for="card in paged" :key="card.name" class="market-card">
            <header class="market-card-head">
              <span class="market-avatar" aria-hidden="true">{{ avatar(card) }}</span>
              <div class="market-card-title">
                <h3 :title="card.name">{{ title(card) }}</h3>
                <p class="market-muted" :title="byline(card) || card.name">{{ byline(card) || card.name }}</p>
              </div>
              <span v-if="card.version" class="market-version">v{{ card.version }}</span>
            </header>

            <div class="market-tags">
              <el-tag v-if="card.installed" size="small" type="success" effect="plain">
                已安装 {{ card.installed.version ? `v${card.installed.version}` : '' }} · {{ card.installed.status }}
              </el-tag>
              <el-tag v-if="card.installed?.pinned" size="small" type="info" effect="plain">已锁定</el-tag>
              <el-tag v-if="card.updatable" size="small" type="primary">可更新</el-tag>
              <el-tag v-if="card.status" size="small" :type="statusTypes[card.statusId ?? 'other']" effect="light">{{ card.status }}</el-tag>
              <el-tag v-if="card.category" size="small" type="info" effect="plain">{{ card.category }}</el-tag>
              <el-tag v-if="officialPackage(card.name)" size="small" type="success" effect="dark" title="由 MASuzuran 官方发布">官方</el-tag>
              <el-tag v-else-if="card.review" size="small" type="success" effect="plain"
                :title="`插件目录审核过 v${card.review.version}`">{{ card.review.version === card.version ? '已审核' : `已审核 v${card.review.version}` }}</el-tag>
            </div>

            <p class="market-description">{{ card.description || '作者没有提供简介。' }}</p>

            <details v-if="card.publisher || card.links?.repository || card.requirements || (card.author && card.maintainers?.length)" class="market-details">
              <summary>插件详情</summary>
              <dl class="market-meta">
                <div v-if="card.maintainers?.length"><dt>维护者</dt><dd>{{ card.maintainers.join('、') }}</dd></div>
                <div v-if="card.publisher"><dt>{{ /^github actions$/i.test(card.publisher) ? '发布方式' : '发布账号' }}</dt><dd>{{ card.publisher }}</dd></div>
                <div v-if="card.requirements && requirementText(card.requirements)"><dt>运行要求</dt><dd>{{ requirementText(card.requirements) }}</dd></div>
                <div v-if="card.requirements?.required"><dt>必需服务</dt><dd>{{ card.requirements.required.join('、') }}</dd></div>
                <div v-if="card.requirements?.optional"><dt>可选服务</dt><dd>{{ card.requirements.optional.join('、') }}</dd></div>
                <div v-if="card.links?.repository"><a class="market-link" :href="card.links.repository" target="_blank" rel="noopener noreferrer">源码仓库 ↗</a></div>
              </dl>
            </details>

            <footer class="market-actions">
              <el-button v-if="catalogOnly" size="small" :icon="List" @click="openVersions(card)">历史版本</el-button>
              <el-button v-else-if="!card.installed" type="primary" size="small" :icon="Box" :disabled="!canEdit" @click="open('install', card)">安装</el-button>
              <template v-else>
                <el-button v-if="card.installed.managed && !card.installed.pinned" :type="card.updatable ? 'primary' : 'default'" size="small"
                  :icon="Upload" :disabled="!canEdit" @click="open('update', card)">
                  {{ card.updatable ? '检查更新' : '切换版本' }}
                </el-button>
                <el-button size="small" :icon="Setting" tag="a" :href="`/plugins?plugin=${encodeURIComponent(card.installed.id)}`"
                  @click.prevent="emit('navigate', `/plugins?plugin=${encodeURIComponent(card.installed!.id)}`)">管理</el-button>
                <el-button v-if="card.installed.canUninstall && !card.installed.pinned" size="small" type="danger" plain :icon="Delete" :disabled="!canEdit"
                  @click="open('uninstall', card)">卸载</el-button>
              </template>
              <a v-if="card.links?.npm ?? card.links?.homepage" class="market-link" :href="card.links?.homepage ?? card.links?.npm" target="_blank" rel="noopener noreferrer">主页</a>
            </footer>
          </article>
        </div>
        <ElPagination v-if="visible.length > pageSize" class="market-pages" :current-page="pageIndex" :page-size="pageSize"
          :total="visible.length" layout="prev, pager, next" :pager-count="5" @current-change="turnPage" />
      </section>
    </div>

    <ElDialog v-model="dialog" :title="pending ? `${labels[pending.kind]}${pending.card.name ? ` ${title(pending.card)}` : '插件'}` : ''"
      width="min(520px, calc(100vw - 32px))" @close="closeDialog">
      <template v-if="pending">
        <div class="market-confirm">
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
              <el-option v-for="option in versions?.versions ?? []" :key="option.version" :value="option.version" :disabled="option.deprecated"
                :label="`${option.version}${option.version === versions?.latest ? '（最新）' : ''}${option.deprecated ? '（已弃用）' : ''}${option.version === pending.card.installed?.version ? '（当前）' : ''}`" />
            </el-select>
            <p v-if="versionsError" class="market-error">无法读取版本列表：{{ versionsError }}。仍可手动输入版本号。</p>
          </div>
          <ReleaseInfo v-if="releaseTarget" :release="release" :loading="releaseLoading" :error="releaseError"
            :version="releaseTarget.version" :official="officialPackage(releaseTarget.name)" />
          <el-alert v-if="pending.kind === 'install'" title="插件将在后端账户权限下运行，请只安装你信任的插件。"
            type="warning" :closable="false" show-icon />
          <el-alert v-if="pending.kind === 'uninstall'" title="卸载后，依赖该插件的任务可能无法执行。"
            type="warning" :closable="false" show-icon />
        </div>
      </template>
      <template #footer>
        <el-button @click="closeDialog">取消</el-button>
        <el-button type="primary" :disabled="!canEdit || !pending?.card.name || (manual && manualName.trim() !== pending.card.name)
          || (needsVersion && (versionsLoading || releaseLoading || !versionChoice.trim()))" @click="preview">预检变更</el-button>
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
.market-sources { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; color: var(--mas-muted); font-size: 12px; }
.market-sources b { color: var(--mas-text); font-weight: 600; }
.market-sources a { display: inline-flex; align-items: center; gap: 4px; margin-inline-start: auto; color: var(--mas-primary); text-decoration: none; }
.market-muted { color: var(--mas-muted); font-size: 12px; }
.market-error { color: var(--mas-danger); font-size: 12px; }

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

.market-results { display: grid; gap: 12px; min-width: 0; scroll-margin-top: calc(var(--mas-topbar-height, 0px) + var(--market-header-height) + 14px); }
.market-pages { justify-content: center; }
.market-empty { padding: 32px 16px; color: var(--mas-muted); text-align: center; }
.market-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 290px), 1fr)); gap: 14px; }
.market-card {
  display: flex; flex-direction: column; gap: 8px; min-width: 0; padding: 12px;
  border: 1px solid var(--mas-border); border-radius: 12px; background: var(--mas-surface);
  transition: border-color .15s, box-shadow .15s;
}
.market-card:hover { border-color: var(--mas-accent-border, var(--mas-primary)); box-shadow: 0 4px 16px rgb(0 0 0 / 6%); }
.market-card-head { display: flex; align-items: center; gap: 10px; min-width: 0; }
.market-avatar {
  display: grid; flex: none; place-items: center; width: 32px; height: 32px; border-radius: 9px;
  background: var(--mas-selected); color: var(--mas-primary); font-size: 15px; font-weight: 700;
}
.market-card-title { flex: 1; min-width: 0; }
.market-card-title h3, .market-card-title p { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.market-card-title h3 { font-size: 14px; }
.market-version { flex: none; color: var(--mas-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.market-tags { display: flex; flex-wrap: wrap; gap: 5px; }
.market-description {
  display: -webkit-box; flex: 1; overflow: hidden; color: var(--mas-secondary-text, var(--mas-text)); font-size: 13px; line-height: 1.55;
  -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2;
}
.market-meta { display: flex; flex-wrap: wrap; gap: 4px 14px; margin: 0; font-size: 12px; }
.market-meta div { display: flex; gap: 4px; }
.market-meta dt { color: var(--mas-muted); }
.market-meta dt { flex-shrink: 0; }
.market-meta dd { margin: 0; overflow-wrap: anywhere; }
.market-details summary { cursor: pointer; color: var(--mas-primary); font-size: 12px; }
.market-details dl { display: grid; margin-top: 6px; }
.market-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding-top: 8px; border-top: 1px solid var(--mas-border); }
.market-actions .el-button + .el-button { margin-left: 0; }
.market-link { margin-inline-start: auto; color: var(--mas-primary); font-size: 12px; text-decoration: none; }

.market-confirm { display: grid; gap: 14px; }
.market-confirm-name code { padding: 2px 6px; border-radius: 6px; background: var(--mas-neutral-bg); font-size: 13px; overflow-wrap: anywhere; }
.market-field { display: grid; gap: 6px; }
.market-field label { font-size: 13px; font-weight: 600; }
.market-field .el-select { width: 100%; }
.market-inline { display: flex; gap: 8px; }
@media (max-width: 760px) {
  .market-header { position: static; }
  .market-layout { grid-template-columns: 1fr; }
  .market-categories { position: static; display: flex; overflow-x: auto; }
  .market-categories h3 { display: none; }
  .market-categories button { flex: none; }
}
</style>
