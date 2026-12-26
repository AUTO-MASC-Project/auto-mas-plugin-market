// Catalog parsing shared by the Runtime market and the standalone catalog page. Keep it free of Node APIs.

import compareVersions from 'semver/functions/compare.js'
import prerelease from 'semver/functions/prerelease.js'
import validVersion from 'semver/functions/valid.js'

export { compareVersions }

export type JsonRecord = Record<string, unknown>

/** npm only lets members of an organization publish under its scope, so the name alone proves the publisher. */
export const officialScopes = ['@auto-mas/']
export const officialPackage = (name: string) => officialScopes.some(scope => name.startsWith(scope))

const pluginPackagePrefix = 'auto-mas-plugin-'
const descriptionLimit = 350
const packageName = /^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/
export const marketStatuses = new Map([
  ['stable', '正式版'], ['beta', '测试版'], ['testing-welcome', '欢迎测试'],
  ['developing', '开发中'], ['discouraged', '不推荐'],
])
export const marketCategories = new Map([
  ['adapter', '专项适配'], ['theme', '主题'], ['notification', '通知'],
  ['game-management', '游戏管理'], ['information', '信息拓展'], ['core', '基础功能'], ['utility', '实用工具'],
])

export type SearchCandidate = { name: string; version: string; description: string; publisher: string; updated: string;
  author?: string; maintainers?: string[]; keywords?: string[]; links?: Record<string, string>; downloads?: number; manifest?: JsonRecord }
export type Requirements = { node?: string; os?: string[]; cpu?: string[]; required?: string[]; optional?: string[] }
/** One line of `mas.levels`, in the shape the console's plugin details use. No level means it depends on the object. */
export type DeclaredLevel = { kind: 'page' | 'config' | 'field' | 'operation'; label: string; detail?: string; level?: number; readLevel?: number }
/** Written by the directory's maintainers. Nothing in a package can claim it. */
export type Review = { version: string; date?: string }
export type ReleaseInfo = { requirements?: Requirements; levels?: DeclaredLevel[]; review?: Review }
export type MarketItem = Omit<SearchCandidate, 'manifest'> & ReturnType<typeof describeMarketPackage> & { recommended?: string | null; review?: Review }
export type MarketVersions = { name: string; latest?: string; recommended?: string | null; tags: Record<string, string>; versions: { version: string; deprecated?: boolean }[] }
export type CatalogEntry = { item: MarketItem; text: string[]; history?: MarketVersions; legacyRow?: JsonRecord }

export function object(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {}
}

export function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 214 && packageName.test(value)
}

export function exactVersion(value: unknown): value is string {
  return typeof value === 'string' && validVersion(value) === value
}

export function discoverableName(value: unknown): value is string {
  if (!validName(value)) return false
  const basename = value.slice(value.lastIndexOf('/') + 1)
  return basename.startsWith(pluginPackagePrefix) && basename.length > pluginPackagePrefix.length
}

export function httpsLinks(value: unknown) {
  return Object.fromEntries(Object.entries(object(value)).flatMap(([key, link]) =>
    typeof link === 'string' && URL.parse(link)?.protocol === 'https:' && ['npm', 'homepage', 'repository', 'bugs'].includes(key)
      ? [[key, link]] : []))
}

function personName(person: unknown) {
  const value = typeof person === 'string' ? person : object(person).name ?? object(person).username
  if (typeof value !== 'string') return ''
  const name = value.trim().slice(0, 350).split(/[<(]/, 1)[0].trim()
  return name.includes('@') && !name.startsWith('@') ? '' : name.slice(0, 100)
}

export function packagePeople(pkg: JsonRecord) {
  const author = personName(pkg.author)
  const maintainers = Array.isArray(pkg.maintainers)
    ? [...new Set(pkg.maintainers.map(personName).filter(Boolean))].slice(0, 50) : []
  return { ...(author && { author }), ...(maintainers.length && { maintainers }) }
}

export function candidateOf(item: unknown): SearchCandidate[] {
  const entry = object(item)
  const pkg = Object.keys(object(entry.package)).length ? object(entry.package) : entry
  if (!discoverableName(pkg.name) || !exactVersion(pkg.version)) return []
  const publisher = object(pkg._npmUser).name ?? object(pkg.publisher).username
  const downloads = object(entry.downloads).monthly
  const manifest = Object.keys(object(pkg.mas)).length ? pkg : Object.keys(object(entry.manifest)).length ? object(entry.manifest) : undefined
  return [{
    name: pkg.name, version: pkg.version,
    ...packagePeople(pkg), ...packagePeople(object(manifest)),
    description: typeof pkg.description === 'string' ? pkg.description.slice(0, descriptionLimit) : '',
    publisher: typeof publisher === 'string' ? publisher : '',
    updated: typeof pkg.date === 'string' ? pkg.date.slice(0, 10) : '',
    keywords: Array.isArray(pkg.keywords) ? pkg.keywords.filter((word): word is string => typeof word === 'string').slice(0, 12) : [],
    links: httpsLinks(pkg.links),
    ...(typeof downloads === 'number' && { downloads }),
    ...(manifest && { manifest }),
  }]
}

function descriptionText(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, descriptionLimit) : undefined
}

function shortText(value: unknown, max: number) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined
}

function textList(value: unknown) {
  const items = Array.isArray(value) ? value.map(item => shortText(item, 100)).filter(item => item !== undefined) : []
  return items.length ? [...new Set(items)].slice(0, 50) : undefined
}

/** `engines.node`, `os` and `cpu` are npm's own fields, services come from `mas.services`. */
export function packageRequirements(manifest: JsonRecord): Requirements | undefined {
  const services = object(object(manifest.mas).services)
  const found = Object.fromEntries(Object.entries({
    node: shortText(object(manifest.engines).node, 100), os: textList(manifest.os), cpu: textList(manifest.cpu),
    required: textList(services.required), optional: textList(services.optional),
  }).filter(([, value]) => value !== undefined)) as Requirements
  return Object.keys(found).length ? found : undefined
}

const levelKinds: readonly unknown[] = ['page', 'config', 'field', 'operation'] satisfies DeclaredLevel['kind'][]
const accessLevel = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 5

/** Undefined when the author gave no usable list, so the page never presents a broken one as "nothing registered". */
export function declaredLevels(manifest: JsonRecord): DeclaredLevel[] | undefined {
  const rows = object(manifest.mas).levels
  if (!Array.isArray(rows)) return
  const levels = rows.slice(0, 500).flatMap((value): DeclaredLevel[] => {
    const row = object(value)
    const label = shortText(row.label, 120)
    if (!label || !levelKinds.includes(row.kind) || [row.level, row.readLevel].some(level => level !== undefined && !accessLevel(level))) return []
    const detail = shortText(row.detail, 200)
    return [{ kind: row.kind as DeclaredLevel['kind'], label, ...(detail && { detail }),
      ...(accessLevel(row.level) && { level: row.level }), ...(accessLevel(row.readLevel) && { readLevel: row.readLevel }) }]
  })
  return levels.length || !rows.length ? levels : undefined
}

function catalogReview(value: unknown): Review | undefined {
  const { version, date } = object(value)
  if (!exactVersion(version)) return
  const day = shortText(date, 10)
  return { version, ...(day && { date: day }) }
}

export function describeMarketPackage(manifest: JsonRecord, fallback?: string) {
  const metadata = object(manifest.mas)
  const descriptions = object(metadata.description)
  const description = ['zh-CN', 'zh', 'cn', 'en'].map(locale => descriptionText(descriptions[locale])).find(Boolean)
    ?? descriptionText(manifest.description) ?? Object.values(descriptions).map(descriptionText).find(Boolean)
    ?? descriptionText(fallback) ?? ''
  const category = typeof metadata.category === 'string' ? metadata.category.slice(0, 64) : undefined
  const status = typeof metadata.status === 'string' ? metadata.status.slice(0, 64) : undefined
  const requirements = packageRequirements(manifest)
  return { description, ...(requirements && { requirements }),
    ...(category !== undefined && { category: marketCategories.get(category) ?? '其他', categoryId: marketCategories.has(category) ? category : 'other' }),
    ...(status !== undefined && { status: marketStatuses.get(status) ?? '其他', statusId: marketStatuses.has(status) ? status : 'other' }) }
}

// Only the publisher's latest tag is a default. Other versions remain available by explicit choice.
export function publishedVersions(name: string, tags: Record<string, string>, versions: MarketVersions['versions']): MarketVersions {
  const release = versions.find(item => item.version === tags.latest)
  const recommended = release && !release.deprecated && !prerelease(release.version) ? release.version : null
  return { name, latest: release?.version, recommended, tags, versions }
}

function catalogVersions(name: string, row: JsonRecord, current?: string): MarketVersions | undefined {
  if (!Array.isArray(row.versions) || !row.versions.length) return
  const versions = row.versions.map(value => {
    const { version, deprecated } = object(value)
    if (!exactVersion(version) || (deprecated !== undefined && typeof deprecated !== 'string')) throw new Error('插件目录含有无效的版本记录')
    return { version, ...(typeof deprecated === 'string' && { deprecated: true }) }
  }).sort((a, b) => compareVersions(b.version, a.version))
  const published = new Set(versions.map(item => item.version))
  const entries = Object.entries(object(row.distTags))
  const tags = Object.fromEntries(entries.filter((entry): entry is [string, string] => exactVersion(entry[1]) && published.has(entry[1])))
  if (current && (!published.has(current) || published.size !== versions.length || Object.keys(tags).length !== entries.length)) {
    throw new Error('插件目录的版本与标签不一致')
  }
  return publishedVersions(name, tags, versions)
}

export function parseCatalogData(data: unknown, official: boolean) {
  const document = object(data)
  const versioned = document.schemaVersion !== undefined
  const rows = Array.isArray(data) ? data : document.objects
  if (!Array.isArray(rows) || ((official || versioned) && (document.schemaVersion !== 1 ||
      typeof document.generatedAt !== 'string' || !Number.isFinite(Date.parse(document.generatedAt))))) {
    throw new Error('插件目录格式或版本无效')
  }
  const entries = new Map<string, CatalogEntry>()
  for (const value of rows) {
    const row = object(value)
    const pkg = Object.keys(object(row.package)).length ? object(row.package) : row
    if (versioned && (!discoverableName(object(row.package).name) || !exactVersion(pkg.version) ||
        !Array.isArray(row.versions) || !row.versions.length || !row.distTags || typeof row.distTags !== 'object' || Array.isArray(row.distTags))) {
      throw new Error('插件目录包含不完整的包或版本记录')
    }
    const candidate = candidateOf(row)[0]
    if (!candidate) continue
    if (versioned && entries.has(candidate.name)) throw new Error('插件目录含有重复的包')
    if (entries.has(candidate.name)) continue
    if (!versioned && !candidate.manifest) throw new Error('旧插件目录缺少版本清单')
    const { manifest = pkg, ...summary } = candidate
    const history = catalogVersions(candidate.name, row, versioned ? candidate.version : undefined)
    if (object(manifest.mas).hidden === true) continue
    const review = catalogReview(row.review)
    const item = { ...summary, ...describeMarketPackage(manifest, candidate.description), ...(history && { recommended: history.recommended }),
      ...(review && { review }) }
    const text = [item.name, item.author, ...(item.maintainers ?? []), pkg.description, manifest.description, ...Object.values(object(object(manifest.mas).description)),
      ...(Array.isArray(pkg.keywords) ? pkg.keywords : [])].filter((value): value is string => typeof value === 'string')
      .map(value => value.toLowerCase())
    entries.set(item.name, { item, text, history, ...(!versioned && { legacyRow: row }) })
  }
  return entries
}

export function searchCatalog(catalog: Map<string, CatalogEntry>, term: string) {
  const needle = term.toLowerCase()
  return [...catalog.values()].filter(entry => !needle || entry.text.some(value => value.includes(needle))).map(entry => entry.item)
}
