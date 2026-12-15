import { fetchPluginTarball, installMarketPlugin } from '@auto-mas/plugin-sdk/server/market'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import type { Context } from 'cordis'
import { pluginPackagePrefix } from '@auto-mas/plugin-sdk/server/builtin-sources'
import { catalogByteLimit, createCatalogCache, marketCatalogSources } from './market-catalog.ts'
import type { Feature, FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { Schema } from '@auto-mas/plugin-sdk/server/schema'
import type { UiRegistry } from '@auto-mas/plugin-sdk/server/ui'

export const publicNpmRegistry = 'https://registry.npmjs.org/'
const searchTerm = pluginPackagePrefix.slice(0, -1)
const legacyKeyword = 'cordis-mas-plugin'
const searchLimit = 30
const manifestConcurrency = 6
const descriptionLimit = 350
const defaultTimeout = 30_000
const automaticEndpoint = 'auto'
const packageName = /^(?:@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/


export const marketStatuses = new Map([
  ['stable', '正式版'], ['beta', '测试版'], ['testing-welcome', '欢迎测试'],
  ['developing', '开发中'], ['discouraged', '不推荐'],
])
export const marketCategories = new Map([
  ['adapter', '专项适配'], ['theme', '主题'], ['notification', '通知'],
  ['game-management', '游戏管理'], ['information', '信息拓展'], ['core', '基础功能'], ['utility', '实用工具'],
])

function marketEndpoint(normalize: (address: string) => string) {
  const address = Schema.string().role('link').default(automaticEndpoint)
  return Schema.transform(address, value => {
    const text = value?.trim()
    return !text || text === automaticEndpoint ? automaticEndpoint : normalize(text)
  }, true).default(automaticEndpoint)
}

/** Mirrors the `registry` and `search` sections of Koishi's market configuration. */
export const marketConfig = Schema.object({
  registry: Schema.object({
    endpoint: marketEndpoint(normalizeNpmRegistry).description('插件下载源。auto 或留空时跟随 npm 配置，未配置时使用 npm 官方源。'),
    timeout: Schema.natural().min(1000).max(600_000).step(1000).default(defaultTimeout).description('获取插件数据的超时时间（毫秒）。'),
  }).description('插件源设置'),
  search: Schema.object({
    endpoint: marketEndpoint(normalizeSearchEndpoint).description('插件市场搜索地址。auto 或留空时使用官方插件目录，也可填写自建 JSON 目录或 npm 搜索源。'),
    timeout: Schema.natural().min(1000).max(600_000).step(1000).default(defaultTimeout).description('搜索插件市场的超时时间（毫秒）。'),
    proxyAgent: Schema.string().role('link').default('').description('用于搜索插件市场的代理。'),
  }).description('搜索设置'),
})
export type MarketConfig = ReturnType<typeof marketConfig>

type JsonRecord = Record<string, unknown>

type Register = (name: string, source: string) => Promise<unknown>
type Progress = (event: { phase: 'manifest' | 'download' | 'verify'; received?: number; total?: number }) => void
type RequestOptions = { signal?: AbortSignal; timeout?: number; headers?: Record<string, string>; redirects?: number; sameOrigin?: boolean; progress?: (received: number, total?: number) => void }
type SearchCandidate = { name: string; version: string; description: string; publisher: string; updated: string;
  keywords?: string[]; links?: Record<string, string>; downloads?: number; manifest?: JsonRecord }
export type MarketItem = Omit<SearchCandidate, 'manifest'> & ReturnType<typeof describeMarketPackage> & { recommended?: string | null }
export type SearchOptions = {
  /** npm registry base URL, or a static `.json` catalog in npm search response format. */
  endpoint?: string
  /** Registry the version manifests are read from. */
  registry?: string
  timeout?: number
  registryTimeout?: number
}

function object(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonRecord : {}
}

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 214 && packageName.test(value)
}

export function exactVersion(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 128) return false
  const match = versionPattern.exec(value)
  return Boolean(match && !match[1]?.split('.').some(part => /^0\d+$/.test(part)))
}

/** Orders two exact SemVer versions; prerelease identifiers follow the SemVer precedence rules. */
export function compareVersions(left: string, right: string) {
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
    const numeric = [/^\d+$/.test(x), /^\d+$/.test(y)]
    if (numeric[0] && numeric[1]) return Number(x) > Number(y) ? 1 : -1
    if (numeric[0] !== numeric[1]) return numeric[0] ? -1 : 1
    return x > y ? 1 : -1
  }
  return 0
}

export function validTarballIntegrity(value: unknown): value is string {
  return typeof value === 'string' && /^sha512-[a-zA-Z0-9+/]{86}==$/.test(value)
}

export function normalizeNpmRegistry(value: string): string {
  const url = value.length <= 2048 ? URL.parse(value) : null
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('请输入不带凭据、查询参数和片段的 HTTPS npm 注册表')
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

/** Search endpoints may be plain HTTP mirrors: their results are only hints and every install re-reads the download source. */
export function normalizeSearchEndpoint(value: string): string {
  const url = value.length <= 2048 ? URL.parse(value) : null
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('搜索网址须为不带凭据和片段的 HTTP(S) 地址')
  }
  if (!url.pathname.endsWith('/') && !/(?:\.json|\/download(?:\/content)?)$/u.test(url.pathname)) url.pathname += '/'
  return url.href
}

export function normalizeProxy(value: string): string {
  const url = value.length <= 2048 ? URL.parse(value) : null
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    throw new Error('代理须为 http:// 或 https:// 地址，例如 http://127.0.0.1:7890')
  }
  return url.href
}

function npmrcValue(source: string, key: string, env: NodeJS.ProcessEnv) {
  let found: string | undefined
  for (const raw of source.split(/\r?\n/u)) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const index = line.indexOf('=')
    if (index < 0 || line.slice(0, index).trim() !== key) continue
    found = line.slice(index + 1).trim().replace(/^(['"])(.*)\1$/u, '$2')
      .replace(/\$\{([^}]+)\}/gu, (_, name: string) => env[name] ?? '')
  }
  return found || undefined
}

async function nearestProject(start: string) {
  for (let directory = resolve(start); ; directory = dirname(directory)) {
    if (await lstat(join(directory, 'package.json')).then(() => true, () => false)) return directory
    if (dirname(directory) === directory) return resolve(start)
  }
}

/**
 * Resolves the registry the way npm does for this project: environment, project
 * `.npmrc`, then user `.npmrc`. Invalid or non-HTTPS values fall back to npm.
 */
export async function npmConfigRegistry(options: { cwd?: string; env?: NodeJS.ProcessEnv; home?: string } = {}) {
  const env = options.env ?? process.env
  const candidates: [string, string | undefined][] = [['环境变量', env.npm_config_registry ?? env.NPM_CONFIG_REGISTRY]]
  const read = (path: string) => readFile(path, 'utf8').then(text => npmrcValue(text, 'registry', env), () => undefined)
  candidates.push(['项目 .npmrc', await read(join(await nearestProject(options.cwd ?? process.cwd()), '.npmrc'))])
  candidates.push(['用户 .npmrc', await read(env.npm_config_userconfig ?? env.NPM_CONFIG_USERCONFIG ?? join(options.home ?? homedir(), '.npmrc'))])
  for (const [source, value] of candidates) {
    if (!value) continue
    try { return { registry: normalizeNpmRegistry(value), source } }
    catch { /* npm accepts HTTP registries, but plugin downloads require HTTPS. */ }
  }
  return { registry: publicNpmRegistry, source: '默认' }
}

/** A `fetch` subset that routes requests through an HTTP(S) proxy with Node's built-in proxy agent. */
export function proxyFetch(proxy: string) {
  const proxyEnv = { HTTP_PROXY: proxy, HTTPS_PROXY: proxy }
  const agents = { 'http:': new http.Agent({ keepAlive: true, proxyEnv }), 'https:': new https.Agent({ keepAlive: true, proxyEnv }) }
  const request = ((input: string | URL | Request, init: RequestInit = {}) => new Promise<Response>((done, fail) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return fail(new TypeError('不支持的协议'))
    const headers = Object.fromEntries(new Headers(init.headers).entries())
    const client = url.protocol === 'https:' ? https : http
    const outgoing = client.request(url, { agent: agents[url.protocol], headers, method: 'GET', signal: init.signal ?? undefined }, response => {
      const status = response.statusCode ?? 502
      if (status >= 300 && status < 400 && init.redirect === 'error') {
        response.resume()
        return fail(new TypeError('不允许重定向'))
      }
      const responseHeaders = new Headers()
      for (const [key, value] of Object.entries(response.headers)) {
        if (value !== undefined) responseHeaders.set(key, Array.isArray(value) ? value.join(', ') : value)
      }
      const empty = [204, 205, 304].includes(status)
      if (empty) response.resume()
      done(new Response(empty ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>, { status: Math.max(200, status), headers: responseHeaders }))
    })
    outgoing.once('error', fail)
    outgoing.end()
  })) as typeof fetch
  return { request, close() { for (const agent of Object.values(agents)) agent.destroy() } }
}

function discoverableName(value: unknown): value is string {
  if (!validName(value)) return false
  const basename = value.slice(value.lastIndexOf('/') + 1)
  return basename.startsWith(pluginPackagePrefix) && basename.length > pluginPackagePrefix.length
}

function validMarketPackage(manifest: JsonRecord) {
  // Packages published with the old keyword remain addressable for exact installs and updates.
  return discoverableName(manifest.name) || (Array.isArray(manifest.keywords) && manifest.keywords.includes(legacyKeyword))
}

async function requestBytes(url: URL, maxBytes: number, request: typeof fetch, options: RequestOptions = {}): Promise<Buffer> {
  const timeout = AbortSignal.timeout(options.timeout ?? defaultTimeout)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  let response: Response
  try {
    for (let hops = 0; ; hops++) {
      response = await request(url, { redirect: options.redirects ? 'manual' : 'error', signal, ...(options.headers && { headers: options.headers }) })
      const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null
      if (!options.redirects || !location) break
      await response.body?.cancel()
      const next = URL.parse(location, url)
      // Mirrors such as npmmirror serve tarballs from a CDN. The bytes are still checked against the registry's SHA-512.
      if (!next || next.username || next.password || hops >= options.redirects ||
          (options.sameOrigin ? next.origin !== url.origin : next.protocol !== 'https:')) throw new Error('请求被重定向到不受信任的地址')
      url = next
    }
  } catch (error) {
    if (timeout.aborted) throw new Error(`请求 ${url.host} 超时`)
    throw error
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error(`请求 ${url.host} 失败（HTTP ${response.status}）`)
  }
  const declared = Number(response.headers.get('content-length'))
  const total = Number.isFinite(declared) && declared > 0 ? declared : undefined
  if (total && total > maxBytes) {
    await response.body.cancel()
    throw new Error('响应超出允许的大小')
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel()
        throw new Error('npm 响应超出允许的大小')
      }
      chunks.push(value)
      options.progress?.(size, total)
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined)
    if (timeout.aborted) throw new Error(`请求 ${url.host} 超时`)
    throw error
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, size)
}

async function requestJson(url: URL, limit: number, request: typeof fetch, options?: RequestOptions): Promise<JsonRecord> {
  const data = await requestBytes(url, limit, request, options)
  try {
    return object(JSON.parse(data.toString('utf8')))
  } catch {
    throw new Error('npm 注册表返回了无效的 JSON')
  }
}

async function npmVersionManifest(registry: string | URL, name: string, version: string, request: typeof fetch, options?: RequestOptions) {
  const url = new URL(`${encodeURIComponent(name)}/${encodeURIComponent(version)}`, registry)
  const metadata = await requestJson(url, 1024 * 1024, request, options)
  if (metadata.name !== name || metadata.version !== version) throw new Error('npm 注册表返回的包名或版本不符')
  return metadata
}

function httpsLinks(value: unknown) {
  return Object.fromEntries(Object.entries(object(value)).flatMap(([key, link]) =>
    typeof link === 'string' && URL.parse(link)?.protocol === 'https:' && ['npm', 'homepage', 'repository', 'bugs'].includes(key)
      ? [[key, link]] : []))
}

function candidateOf(item: unknown): SearchCandidate[] {
  const entry = object(item)
  const pkg = Object.keys(object(entry.package)).length ? object(entry.package) : entry
  if (!discoverableName(pkg.name) || !exactVersion(pkg.version)) return []
  const publisher = object(pkg.publisher).username
  const downloads = object(entry.downloads).monthly
  const manifest = Object.keys(object(pkg.mas)).length ? pkg : Object.keys(object(entry.manifest)).length ? object(entry.manifest) : undefined
  return [{
    name: pkg.name, version: pkg.version,
    description: typeof pkg.description === 'string' ? pkg.description.slice(0, descriptionLimit) : '',
    publisher: typeof publisher === 'string' ? publisher : '',
    updated: typeof pkg.date === 'string' ? pkg.date.slice(0, 10) : '',
    keywords: Array.isArray(pkg.keywords) ? pkg.keywords.filter((word): word is string => typeof word === 'string').slice(0, 12) : [],
    links: httpsLinks(pkg.links),
    ...(typeof downloads === 'number' && { downloads }),
    ...(manifest && { manifest }),
  }]
}

async function marketSearchPage(base: string, text: string, request: typeof fetch, options: RequestOptions, from = 0) {
  const endpoint = new URL('-/v1/search', base)
  endpoint.searchParams.set('text', text)
  endpoint.searchParams.set('size', String(searchLimit))
  if (from) endpoint.searchParams.set('from', String(from))
  const found = await requestJson(endpoint, 1024 * 1024, request, options)
  if (!Array.isArray(found.objects)) throw new Error('npm 注册表没有返回有效的搜索结果')
  const candidates = found.objects.slice(0, searchLimit).flatMap(candidateOf)
  return { candidates, hasMore: typeof found.total === 'number' && found.total > from + searchLimit }
}

function descriptionText(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, descriptionLimit) : undefined
}

export function describeMarketPackage(manifest: JsonRecord, fallback?: string) {
  const metadata = object(manifest.mas)
  const descriptions = object(metadata.description)
  const description = ['zh-CN', 'zh', 'cn', 'en'].map(locale => descriptionText(descriptions[locale])).find(Boolean)
    ?? descriptionText(manifest.description) ?? Object.values(descriptions).map(descriptionText).find(Boolean)
    ?? descriptionText(fallback) ?? ''
  const category = typeof metadata.category === 'string' ? metadata.category.slice(0, 64) : undefined
  const status = typeof metadata.status === 'string' ? metadata.status.slice(0, 64) : undefined
  return { description,
    ...(category !== undefined && { category: marketCategories.get(category) ?? '其他', categoryId: marketCategories.has(category) ? category : 'other' }),
    ...(status !== undefined && { status: marketStatuses.get(status) ?? '其他', statusId: marketStatuses.has(status) ? status : 'other' }) }
}

async function readMarketItem(candidate: SearchCandidate, registry: string, request: typeof fetch, options: RequestOptions): Promise<MarketItem | undefined> {
  const { manifest: listed, ...rest } = candidate
  const manifest = listed ?? await npmVersionManifest(registry, candidate.name, candidate.version, request, options)
  if (object(manifest.mas).hidden === true) return undefined
  return { ...rest, ...describeMarketPackage(manifest, candidate.description) }
}

type MarketVersions = { name: string; latest?: string; recommended?: string | null; tags: Record<string, string>; versions: { version: string; deprecated?: boolean }[] }
type CatalogEntry = { item: MarketItem; text: string[]; history?: MarketVersions; legacyRow?: JsonRecord }

function stableVersion(published: MarketVersions) {
  const stable = published.versions.filter(item => !item.deprecated && !item.version.split('+')[0].includes('-'))
  return stable.find(item => item.version === published.latest)?.version ?? stable[0]?.version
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
  const available = versions.filter(item => !item.deprecated)
  const recommended = available.find(item => item.version === tags.latest)?.version
    ?? available.find(item => !item.version.includes('-'))?.version ?? available[0]?.version
  return { name, latest: tags.latest ?? recommended, recommended: recommended ?? null, tags, versions }
}

function parseCatalog(bytes: Buffer, official: boolean) {
  const data: unknown = JSON.parse(bytes.toString('utf8'))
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
    const item = { ...summary, ...describeMarketPackage(manifest, candidate.description), ...(history && { recommended: history.recommended }) }
    const text = [item.name, pkg.description, manifest.description, ...Object.values(object(object(manifest.mas).description)),
      ...(Array.isArray(pkg.keywords) ? pkg.keywords : [])].filter((value): value is string => typeof value === 'string')
      .map(value => value.toLowerCase())
    entries.set(item.name, { item, text, history, ...(!versioned && { legacyRow: row }) })
  }
  return entries
}

function searchCatalog(catalog: Map<string, CatalogEntry>, term: string) {
  const needle = term.toLowerCase()
  return [...catalog.values()].filter(entry => !needle || entry.text.some(value => value.includes(needle))).map(entry => entry.item)
}

async function fetchCatalog(url: URL, request: typeof fetch, options: RequestOptions & { legacySearch?: string }, official: boolean, registry: () => Promise<string>,
  registryTimeout?: number, lastCatalog?: () => Promise<Map<string, CatalogEntry> | undefined>) {
  const bytes = await requestBytes(url, catalogByteLimit, request, { ...options, redirects: 3, sameOrigin: true })
  if (official) return bytes
  const data: unknown = JSON.parse(bytes.toString('utf8'))
  if (object(data).schemaVersion !== undefined) return bytes
  const rows = Array.isArray(data) ? data : object(data).objects
  if (!Array.isArray(rows)) throw new Error('插件目录缺少 objects 列表')
  const needle = options.legacySearch
  // Unversioned npm-style indexes may omit mas.hidden and localized descriptions.
  // Resolve missing metadata once before caching, so offline filtering uses the same visibility.
  const resolved: unknown[] = []
  let previous: Promise<Map<string, CatalogEntry> | undefined> | undefined
  let missing = false
  for (let offset = 0; offset < rows.length; offset += manifestConcurrency) {
    const batch = await Promise.all(rows.slice(offset, offset + manifestConcurrency).map(async value => {
      const row = object(value)
      const candidate = candidateOf(row)[0]
      if (!candidate) return
      // A standalone search only needs manifests for matching rows. The Runtime caches the entire catalog.
      if (needle) {
        const fields = [candidate.name, candidate.description, candidate.manifest?.description, ...(candidate.keywords ?? []),
          ...Object.values(object(object(candidate.manifest?.mas).description))]
        if (!fields.some(field => typeof field === 'string' && field.toLowerCase().includes(needle))) return
      }
      if (candidate.manifest) return value
      missing = true
      try {
        options.signal?.throwIfAborted()
        const metadata = await npmVersionManifest(await registry(), candidate.name, candidate.version, request, { signal: options.signal, timeout: registryTimeout })
        return { ...row, manifest: { name: candidate.name, version: candidate.version, description: metadata.description, mas: metadata.mas } }
      } catch {
        // Keep the last verified version of this listed package. An unverified version may be hidden.
        previous ??= lastCatalog?.()
        return (await previous)?.get(candidate.name)?.legacyRow
      }
    }))
    for (const row of batch) if (row) resolved.push(row)
  }
  if (!missing && !needle) return bytes
  if (missing && !resolved.length && !await previous) throw new Error('插件目录中的版本信息无法验证')
  return Buffer.from(JSON.stringify(resolved))
}

export async function searchMarket(search = '', request: typeof fetch = fetch, options: SearchOptions = {}): Promise<MarketItem[]> {
  const term = search.trim().slice(0, 120)
  const query = (prefix: string) => term ? `${prefix} ${term}` : prefix
  const registry = normalizeNpmRegistry(options.registry ?? publicNpmRegistry)
  const endpoint = normalizeSearchEndpoint(options.endpoint ?? registry)
  const signal = AbortSignal.timeout(options.timeout ?? defaultTimeout)
  const searchRequest = { signal, timeout: options.timeout }
  const manifestRequest = { signal, timeout: options.registryTimeout }
  const rows: MarketItem[] = []
  const seen = new Set<string>()
  let verified = 0

  async function append(candidates: SearchCandidate[], limit: number) {
    const pending = candidates.filter(({ name }) => {
      if (seen.has(name)) return false
      seen.add(name)
      return true
    })
    for (let offset = 0; offset < pending.length && rows.length < limit && !signal.aborted; offset += manifestConcurrency) {
      const batch = pending.slice(offset, offset + manifestConcurrency)
      const results = await Promise.allSettled(batch.map(candidate => readMarketItem(candidate, registry, request, manifestRequest)))
      for (const result of results) {
        if (result.status !== 'fulfilled') continue
        ++verified
        if (result.value) rows.push(result.value)
      }
    }
  }

  try {
    if (marketCatalogSources(endpoint).length) {
      const bytes = await fetchCatalog(new URL(endpoint), request, { ...searchRequest, legacySearch: term.toLowerCase() }, false, async () => registry, options.registryTimeout)
      return searchCatalog(parseCatalog(bytes, false), term)
    }

    async function appendPage(text: string, from = 0) {
      const page = await marketSearchPage(endpoint, text, request, searchRequest, from).catch(error => {
        if (!seen.size) throw error
      })
      if (page) await append(page.candidates, searchLimit)
    }

    // npm's full-text search can rank unrelated packages highly. Start with the
    // plugin keyword and use one full-text page to catch valid names without it.
    const indexedQuery = query(`keywords:${searchTerm}`)
    const indexed = await marketSearchPage(endpoint, indexedQuery, request, searchRequest)
    await append(indexed.candidates, searchLimit)
    if (rows.length < searchLimit && indexed.hasMore && !signal.aborted) await appendPage(indexedQuery, searchLimit)
    if (rows.length < searchLimit && !signal.aborted) await appendPage(query(searchTerm))
  } catch (error) {
    if (signal.aborted && !rows.length) throw new Error('搜索插件市场超时')
    if (!rows.length) throw error
  }
  if (seen.size && !verified) throw new Error('npm 注册表没有返回可验证的插件版本信息')
  return rows.slice(0, searchLimit)
}

/** Reads the published versions of one package, newest first. */
export async function packageVersions(name: string, request: typeof fetch = fetch, options: { registry?: string; timeout?: number; signal?: AbortSignal } = {}) {
  if (!validName(name)) throw new Error('请输入有效的 npm 包名')
  const registry = normalizeNpmRegistry(options.registry ?? publicNpmRegistry)
  const packument = await requestJson(new URL(encodeURIComponent(name), registry), 32 * 1024 * 1024, request,
    { timeout: options.timeout, signal: options.signal, headers: { accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8' } })
  if (packument.name !== name) throw new Error('npm 注册表返回的包名不符')
  const tags = Object.fromEntries(Object.entries(object(packument['dist-tags'])).filter(([, version]) => exactVersion(version))) as Record<string, string>
  const versions = Object.entries(object(packument.versions)).filter(([version]) => exactVersion(version))
    .map(([version, manifest]) => ({ version, ...(typeof object(manifest).deprecated === 'string' && { deprecated: true }) }))
    .sort((a, b) => compareVersions(b.version, a.version)).slice(0, 100)
  return { name, latest: tags.latest ?? versions.find(item => !item.version.includes('-'))?.version ?? versions[0]?.version, tags, versions }
}

export class MarketDownloads {
  private readonly root: string

  constructor(root: string) {
    this.root = root
  }

  private key(name: string, version: string) {
    if (!validName(name) || !exactVersion(version)) throw new Error('插件名称或完整版本号无效')
    return createHash('sha256').update(`${name}@${version}`).digest('hex')
  }

  async list() {
    const files = await readdir(this.root).catch(() => [] as string[])
    const rows = await Promise.all(files.filter(file => /^[0-9a-f]{64}\.json$/u.test(file)).map(async file => {
      try {
        const record = object(JSON.parse(await readFile(join(this.root, file), 'utf8')))
        if (!validName(record.name) || !exactVersion(record.version) || this.key(record.name, record.version) !== file.slice(0, 64)) return []
        return [{ name: record.name, version: record.version, size: Number(record.size) || 0,
          downloaded: typeof record.downloaded === 'string' ? record.downloaded : '' }]
      } catch { return [] }
    }))
    return rows.flat()
  }

  async save(name: string, version: string, body: Buffer) {
    const key = this.key(name, version)
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const integrity = `sha512-${createHash('sha512').update(body).digest('base64')}`
    const temporary = join(this.root, `.${key}.${randomUUID()}.tgz`)
    await writeFile(temporary, body, { mode: 0o600 })
    await rename(temporary, join(this.root, `${key}.tgz`))
    await writeFile(join(this.root, `${key}.json`), JSON.stringify({ name, version, integrity, size: body.byteLength, downloaded: new Date().toISOString() }), { mode: 0o600 })
  }

  async read(name: string, version: string) {
    const key = this.key(name, version)
    const record = await readFile(join(this.root, `${key}.json`), 'utf8').then(text => object(JSON.parse(text)), () => undefined)
    if (!record) return undefined
    const body = await readFile(join(this.root, `${key}.tgz`)).catch(() => undefined)
    const expected = typeof record.integrity === 'string' && validTarballIntegrity(record.integrity) ? Buffer.from(record.integrity.slice(7), 'base64') : undefined
    if (!body || !expected || !timingSafeEqual(createHash('sha512').update(body).digest(), expected)) {
      await this.remove(name, version)
      return undefined
    }
    return body
  }

  async remove(name: string, version: string) {
    const key = this.key(name, version)
    await Promise.all(['tgz', 'json'].map(extension => rm(join(this.root, `${key}.${extension}`), { force: true })))
  }
}

/** Removes every staged copy of one market package after it has been unregistered. */
export async function removeStagedPackages(dataDir: string, name: string) {
  const root = join(dataDir, 'plugins', 'market')
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  let removed = 0
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[0-9a-f]{64}$/u.test(entry.name)) continue
    const manifest = await readFile(join(root, entry.name, 'package.json'), 'utf8').then(text => object(JSON.parse(text)), () => ({} as JsonRecord))
    if (manifest.name !== name) continue
    await rm(join(root, entry.name), { recursive: true, force: true })
    removed++
  }
  return removed
}

type PendingApply = 'idle-switch' | 'auto-restart' | 'restart'
type PluginSummary = { id: string; name: string; label?: string; sourceManaged?: boolean; packageName: string; version?: string; pendingVersion?: string;
  pendingApply?: PendingApply;
  description: string; enabled: boolean; canUninstall?: boolean; marketInstalled?: boolean; required: boolean; status: string }
type PluginManager = { restartForUpdates?(): unknown; holdUpdates?(): () => void; install: Register; uninstall(id: string): Promise<void>; list(): PluginSummary[]; builtinId(name: string): string | undefined;
  useVersion(id: string, version: string, archive?: string, packageName?: string): Promise<unknown>; resetVersion(id: string): unknown;
  resetMarketVersion(name: string): unknown; retainOptionalBundle(): Promise<unknown> }
type OperationKind = 'download' | 'install' | 'update' | 'uninstall' | 'rollback' | 'remove-download'
type Operation = { id: string; name: string; kind: OperationKind; version?: string; state: 'running' | 'success' | 'error'
  steps: { time: string; text: string }[]; progress?: number; message?: string; started: string; finished?: string }

const operationLabels: Record<OperationKind, string> = {
  download: '下载', install: '安装', update: '更新', uninstall: '卸载', rollback: '回退', 'remove-download': '删除下载',
}

export const marketUpgradesService = 'mas.market.upgrades'
export type MarketUpgradeResult = {
  updated: number
  skipped: number
  /** Only versions that wait for a manual restart. */
  restartRequired: boolean
  /** Versions that switch after running tasks finish. */
  deferred?: boolean
  /** Versions the host applies by restarting once idle. */
  autoRestart?: boolean
  failures: { name: string; reason: string }[]
}
export interface MarketUpgrades {
  upgradeAll(): Promise<MarketUpgradeResult>
}

export function createMarketFeature(runtime: Pick<FeatureRuntime, 'dataDir' | 'publish'>): Feature {
  const { dataDir } = runtime
  return {
    id: 'market', name: '插件市场', description: '搜索、下载、安装和更新公共 npm 上的 AUTO-MASC 插件',
    component: { Config: marketConfig, inject: ['mas.ui', 'mas.plugins'], provide: [marketUpgradesService], apply(ctx: Context, config: MarketConfig) {
      const ui = ctx.get('mas.ui') as UiRegistry
      const manager = ctx.get('mas.plugins') as PluginManager
      const downloads = new MarketDownloads(join(dataDir, 'plugins', 'market-downloads'))
      const lifecycle = new AbortController()
      const proxy = config.search.proxyAgent.trim() ? proxyFetch(normalizeProxy(config.search.proxyAgent.trim())) : undefined
      const searchRequest = proxy?.request ?? fetch
      ctx.effect(() => () => {
        lifecycle.abort()
        proxy?.close()
      })

      let resolved: Promise<{ registry: string; source: string }> | undefined
      const registry = () => resolved ??= (async () => {
        const configured = config.registry.endpoint
        if (configured !== automaticEndpoint) return { registry: configured, source: '插件配置' }
        const found = await npmConfigRegistry()
        return { registry: found.registry, source: `npm config · ${found.source}` }
      })().catch(error => {
        resolved = undefined
        throw error
      })
      const sources = marketCatalogSources(config.search.endpoint)
      const catalog = sources.length ? createCatalogCache<Map<string, CatalogEntry>>(sources, join(dataDir, 'plugins', 'market-catalog'), config.search.timeout,
        lifecycle.signal, (url, timeout, lastCatalog) => fetchCatalog(url, searchRequest, {
          timeout, signal: AbortSignal.any([lifecycle.signal, AbortSignal.timeout(timeout)]),
        }, config.search.endpoint === automaticEndpoint, async () => (await registry()).registry, config.registry.timeout, lastCatalog),
        bytes => parseCatalog(bytes, config.search.endpoint === automaticEndpoint)) : undefined

      // Hosts hold staged versions while the market works, so the market never switches or restarts under its own request.
      const holds = new Set<() => void>()
      function hold() {
        const release = manager.holdUpdates?.() ?? (() => {})
        let held = true
        const done = () => {
          if (!held) return
          held = false
          holds.delete(done)
          release()
        }
        holds.add(done)
        return done
      }
      ctx.effect(() => () => { for (const done of [...holds]) done() })
      const operations = new Map<string, Operation>()
      const history: Operation[] = []
      const busy = (name: string) => [...operations.values()].some(operation => operation.name === name && operation.state === 'running')
      async function track<T>(name: string, kind: OperationKind, version: string | undefined, work: (step: (text: string) => void, progress: Progress) => Promise<T>) {
        if (busy(name)) throw new Error(`${name} 正在执行其他操作，请等待完成`)
        const operation: Operation = { id: randomUUID(), name, kind, version, state: 'running', steps: [], started: new Date().toISOString() }
        operations.set(operation.id, operation)
        history.unshift(operation)
        history.splice(30)
        const step = (text: string) => { operation.steps.push({ time: new Date().toISOString(), text }); operation.progress = undefined }
        let lastPercent = -1
        const progress: Progress = event => {
          if (event.phase === 'manifest') step('读取版本清单')
          else if (event.phase === 'verify') step('校验 SHA-512 完整性摘要')
          else if (event.received === 0) step('下载插件归档')
          else if (event.total) {
            const percent = Math.min(100, Math.round(event.received! / event.total * 100))
            if (percent !== lastPercent) operation.progress = lastPercent = percent
          }
        }
        step(`开始${operationLabels[kind]} ${name}${version ? `@${version}` : ''}`)
        const release = hold()
        try {
          const result = await work(step, progress)
          operation.state = 'success'
          operation.message = typeof object(result).message === 'string' ? object(result).message as string : `${operationLabels[kind]}完成`
          step(operation.message)
          return result
        } catch (error) {
          operation.state = 'error'
          operation.message = error instanceof Error ? error.message : String(error)
          step(`失败：${operation.message}`)
          throw error
        } finally {
          operation.finished = new Date().toISOString()
          operation.progress = undefined
          operations.delete(operation.id)
          release()
          runtime.publish()
        }
      }

      // Hosts without pendingApply only apply staged versions on restart.
      const pendingMode = (plugin: PluginSummary): PendingApply | undefined => plugin.pendingVersion ? plugin.pendingApply ?? 'restart' : undefined
      function applied(name: string, switched: string) {
        const builtin = manager.builtinId(name)
        const plugin = manager.list().find(current => builtin ? current.id === builtin : current.packageName === name)
        switch (plugin && pendingMode(plugin)) {
          case 'idle-switch': return { restartRequired: false, deferred: true, message: '已暂存，任务结束后自动切换到新版本' }
          case 'auto-restart': return { restartRequired: false, autoRestart: true, message: '已暂存，空闲时自动重启以应用新版本' }
          case 'restart': return { restartRequired: true, message: '已暂存，重启后应用新版本' }
          default: return { restartRequired: false, message: switched }
        }
      }
      const installedPlugins = () => manager.list().flatMap(plugin => {
        const builtin = manager.builtinId(plugin.packageName)
        if (builtin && builtin !== plugin.id) return []
        if (!builtin && !(plugin.canUninstall && discoverableName(plugin.packageName))) return []
        return [{ id: plugin.id, name: plugin.packageName, title: plugin.label || plugin.name, version: plugin.version,
          pendingVersion: plugin.pendingVersion, pendingApply: pendingMode(plugin), description: plugin.description, enabled: plugin.enabled, status: plugin.status,
          sourceManaged: plugin.sourceManaged, builtin: !!builtin, required: plugin.required, canUninstall: !builtin && !!plugin.canUninstall }]
      })
      const installedFor = (name: string) => {
        const builtin = manager.builtinId(name)
        return installedPlugins().find(plugin => builtin ? plugin.id === builtin : plugin.name === name)
      }

      const searches = new Map<string, { until: number; items: Promise<MarketItem[]> }>()
      async function search(term: string) {
        if (catalog) return searchCatalog(await catalog.read(), term)
        const endpoint = config.search.endpoint
        const { registry: source } = await registry()
        const key = JSON.stringify([term, endpoint, source])
        const now = Date.now()
        const cached = searches.get(key)
        if (cached && cached.until > now) return cached.items
        searches.delete(key)
        if (searches.size >= 20) {
          const oldest = searches.keys().next().value
          if (oldest !== undefined) searches.delete(oldest)
        }
        const items: Promise<MarketItem[]> = searchMarket(term, searchRequest, {
          endpoint, registry: source, timeout: config.search.timeout, registryTimeout: config.registry.timeout,
        }).catch(error => {
          if (searches.get(key)?.items === items) searches.delete(key)
          throw error
        })
        searches.set(key, { until: now + 60_000, items })
        return items
      }

      const nameOf = (value: unknown) => {
        const name = typeof value === 'string' ? value.trim() : ''
        if (!validName(name)) throw new Error('请输入有效的 npm 包名')
        return name
      }
      const confirmed = (value: Record<string, unknown>) => {
        if (value.confirmed !== true) throw new Error('请先确认此操作')
      }
      async function versionsFor(name: string, manual = false): Promise<MarketVersions> {
        if (catalog) {
          const entries = manual ? await catalog.read().catch(() => undefined) : await catalog.read()
          const history = entries?.get(name)?.history
          if (history) return history
        }
        return packageVersions(name, fetch, { registry: (await registry()).registry, timeout: config.registry.timeout })
      }

      async function versionOf(name: string, value: unknown) {
        const version = typeof value === 'string' ? value.trim() : ''
        if (version) {
          if (!exactVersion(version)) throw new Error('请输入完整的 SemVer 版本，例如 1.2.3')
          return version
        }
        const versions = await versionsFor(name)
        const selected = versions.recommended === undefined ? versions.latest : versions.recommended
        if (!selected) throw new Error('该插件没有推荐版本，请手动指定完整版本号')
        return selected
      }
      async function archive(name: string, version: string, step: (text: string) => void, progress: Progress) {
        const cached = await downloads.read(name, version)
        if (cached) {
          step('使用已下载并校验过的归档')
          return cached
        }
        const { registry: source } = await registry()
        step(`从 ${new URL(source).host} 获取插件`)
        return fetchPluginTarball(name, version, fetch, { registry: source, timeout: config.registry.timeout, progress, signal: lifecycle.signal })
      }
      async function install(name: string, version: string, step: (text: string) => void, progress: Progress) {
        const body = await archive(name, version, step, progress)
        const builtin = manager.builtinId(name)
        step(builtin ? '暂存官方插件版本' : '验证归档并登记插件')
        if (builtin) {
          const result = object(await manager.useVersion(builtin, version, body.toString('base64'), name))
          return { ...result, ...applied(name, '已切换版本') }
        }
        const updating = installedFor(name)?.version
        const installed = await installMarketPlugin(dataDir, name, version, (label, source) => manager.install(label, source), fetch,
          { archive: body, signal: lifecycle.signal })
        return updating ? { name, version, source: installed.source, ...applied(name, '已切换版本') } : installed
      }

      function marketManaged(plugin: PluginSummary) {
        const name = plugin.packageName
        const builtin = manager.builtinId(name)
        return !plugin.sourceManaged && validName(name) && (builtin ? builtin === plugin.id : !!plugin.marketInstalled)
      }

      async function latestStable(name: string) {
        return stableVersion(await packageVersions(name, fetch, {
          registry: (await registry()).registry, timeout: config.registry.timeout, signal: lifecycle.signal,
        }))
      }

      type VersionCheck = { latest?: string; updateError?: string }
      const versionChecks = new Map<string, { until: number; result: Promise<VersionCheck> }>()
      function checkVersion(name: string, refresh: boolean, history?: MarketVersions) {
        const cached = versionChecks.get(name)
        if (cached && (cached.until === Infinity || !refresh && cached.until > Date.now())) return cached.result
        if (!refresh && history) return { latest: stableVersion(history) }
        const check = {
          until: Infinity,
          result: latestStable(name).then<VersionCheck, VersionCheck>(latest => ({ latest }), cause => ({
            updateError: cause instanceof Error ? cause.message : String(cause),
          })).finally(() => { check.until = Date.now() + 60_000 }),
        }
        versionChecks.set(name, check)
        return check.result
      }

      async function upgradeInstalled(choices?: Map<string, string>): Promise<MarketUpgradeResult> {
        const result: MarketUpgradeResult = { updated: 0, skipped: 0, restartRequired: false, failures: [] }
        const candidates = new Map(manager.list()
          .filter(plugin => (!choices || choices.has(plugin.id)) && marketManaged(plugin) && exactVersion(plugin.version))
          .map(plugin => [plugin.packageName, plugin] as const))
        if (choices) result.skipped = choices.size - candidates.size
        for (const [name, plugin] of candidates) {
          lifecycle.signal.throwIfAborted()
          try {
            const target = choices?.get(plugin.id)
            await track(name, 'update', target, async (step, progress) => {
              const version = target ?? await latestStable(name)
              const activePlugin = manager.list().find(current => current.id === plugin.id && current.packageName === name)
              if (!activePlugin || !marketManaged(activePlugin) || !exactVersion(activePlugin.version)) {
                result.skipped++
                return { message: '插件已无法通过市场更新' }
              }
              const current = [activePlugin.version, activePlugin.pendingVersion].filter(exactVersion)
              if (!version || current.some(active => compareVersions(version, active) <= 0)) {
                result.skipped++
                return { message: '没有较新的稳定版本' }
              }
              step(`${activePlugin.pendingVersion ?? activePlugin.version} → ${version}`)
              const installed = await install(name, version, step, progress)
              result.updated++
              result.restartRequired ||= object(installed).restartRequired === true
              result.autoRestart ||= object(installed).autoRestart === true
              result.deferred ||= object(installed).deferred === true
              return installed
            })
          } catch (error) {
            lifecycle.signal.throwIfAborted()
            result.failures.push({ name, reason: error instanceof Error ? error.message : String(error) })
          }
        }
        return result
      }

      let batch: Promise<MarketUpgradeResult> | undefined
      function runBatch(choices?: Map<string, string>) {
        if (batch) throw new Error('批量更新正在进行')
        const release = hold()
        return batch = upgradeInstalled(choices).finally(() => {
          batch = undefined
          release()
        })
      }
      const upgrades: MarketUpgrades = {
        upgradeAll: () => runBatch(),
      }
      ctx.provide(marketUpgradesService, upgrades)

      ui.scope(ctx, {
        id: 'market-dependencies', path: '/market/dependencies', parent: '/market', title: '依赖管理', icon: 'market',
        view: 'builtin:market-dependencies', links: [{ label: '插件市场', href: '/market' }], components: [],
      }, {
        'market.dependencies': async input => {
          const installed = manager.list()
          const refresh = input.refresh === true
          const targets = [...new Set(installed.filter(plugin => marketManaged(plugin) && exactVersion(plugin.version))
            .map(plugin => plugin.packageName))]
          const needsCatalog = !refresh && targets.some(name => (versionChecks.get(name)?.until ?? 0) <= Date.now())
          const index = needsCatalog ? await catalog?.read().catch(() => undefined) : undefined
          const checks = new Map<string, VersionCheck>()
          for (let offset = 0; offset < targets.length; offset += manifestConcurrency) {
            lifecycle.signal.throwIfAborted()
            await Promise.all(targets.slice(offset, offset + manifestConcurrency).map(async name => {
              checks.set(name, await checkVersion(name, refresh, index?.get(name)?.history))
            }))
          }
          return { plugins: installed.map(plugin => {
            const managed = marketManaged(plugin)
            const { latest, updateError } = managed ? checks.get(plugin.packageName) ?? {} : {}
            const current = [plugin.version, plugin.pendingVersion].filter(exactVersion)
            const update = latest && current.length && current.every(active => compareVersions(latest, active) > 0) ? latest : undefined
            return { id: plugin.id, name: plugin.packageName, title: plugin.label || plugin.name, version: plugin.version,
              status: plugin.status, pending: plugin.pendingVersion, pendingApply: pendingMode(plugin), source: !!plugin.sourceManaged, managed, latest, update, updateError }
          }) }
        },
      }, {
        'market.update-selected': async input => {
          confirmed(input)
          if (!Array.isArray(input.plugins) || !input.plugins.length) throw new Error('请选择要更新的插件')
          const choices = new Map<string, string>()
          for (const row of input.plugins) {
            const { id, version } = object(row)
            if (typeof id !== 'string' || !exactVersion(version) || choices.has(id)) throw new Error('选择的插件或版本无效')
            choices.set(id, version)
          }
          return runBatch(choices)
        },
        'market.restart': input => {
          confirmed(input)
          if (operations.size || batch) throw new Error('请等待市场操作完成')
          if (!manager.restartForUpdates) throw new Error('请通过运行本服务的宿主重启')
          return manager.restartForUpdates()
        },
      })

      ui.scope(ctx, {
        id: 'market', path: '/market', title: '插件市场', icon: 'market', view: 'builtin:market',
        description: '浏览、下载、安装和更新 AUTO-MASC 插件',
        links: [{ label: '依赖管理', href: '/market/dependencies' }, { label: '插件配置', href: '/plugins' }],
        components: [
          { type: 'form', title: '从文件更换内置插件', action: 'market.install-local', result: true, fields: [
            { key: 'name', label: '完整 npm 包名', required: true }, { key: 'version', label: '完整版本号', required: true },
            { key: 'archive', label: '插件归档', kind: 'archive', required: true },
            { key: 'confirmed', label: '信任此归档并选择该版本', kind: 'boolean' },
          ] },
          { type: 'form', title: '为精简发行保留随包插件', action: 'market.retain-bundle', result: true,
            fields: [{ key: 'confirmed', label: '将兼容发行附带的可选插件复制到当前数据目录', kind: 'boolean' }] },
        ],
      }, {
        'market.state': async () => {
          const [source, downloaded] = await Promise.all([
            registry().catch(error => ({ registry: '', source: error instanceof Error ? error.message : String(error) })),
            downloads.list(),
          ])
          return {
            installed: installedPlugins(), downloads: downloaded,
            operations: history.map(operation => ({ ...operation, steps: [...operation.steps] })),
            settings: { registry: source.registry, registrySource: source.source, searchEndpoint: catalog?.endpoint ?? config.search.endpoint,
              proxy: !!proxy, registryTimeout: config.registry.timeout, searchTimeout: config.search.timeout },
            categories: [...marketCategories].map(([id, label]) => ({ id, label })),
          }
        },
        'market.search': async input => {
          const term = typeof input.search === 'string' ? input.search.trim().slice(0, 120) : ''
          return { items: await search(term), endpoint: catalog?.endpoint ?? config.search.endpoint }
        },
        'market.versions': input => versionsFor(nameOf(input.name), input.manual === true),
      }, {
        'market.download': async input => {
          confirmed(input)
          const name = nameOf(input.name)
          return track(name, 'download', undefined, async (step, progress) => {
            const version = await versionOf(name, input.version)
            const { registry: source } = await registry()
            step(`从 ${new URL(source).host} 获取 ${name}@${version}`)
            const body = await fetchPluginTarball(name, version, fetch, { registry: source, timeout: config.registry.timeout, progress, signal: lifecycle.signal })
            step('保存到本地下载目录')
            await downloads.save(name, version, body)
            return { name, version, message: `已下载 ${name}@${version}，可离线安装` }
          })
        },
        'market.remove-download': async input => {
          confirmed(input)
          const name = nameOf(input.name)
          const version = typeof input.version === 'string' ? input.version.trim() : ''
          return track(name, 'remove-download', version, async () => {
            await downloads.remove(name, version)
            return { message: '已删除下载的归档' }
          })
        },
        'market.install': async input => {
          confirmed(input)
          const name = nameOf(input.name)
          if (installedFor(name)?.version && !manager.builtinId(name)) throw new Error('该插件已安装，请使用更新')
          return track(name, 'install', typeof input.version === 'string' ? input.version : undefined, async (step, progress) => {
            const version = await versionOf(name, input.version)
            return install(name, version, step, progress)
          })
        },
        'market.update': async input => {
          confirmed(input)
          const name = nameOf(input.name)
          const current = installedFor(name)
          if (!current) throw new Error('该插件尚未安装')
          if (current.sourceManaged) throw new Error('请在插件源码仓库中更新此插件')
          return track(name, 'update', typeof input.version === 'string' ? input.version : undefined, async (step, progress) => {
            const version = await versionOf(name, input.version)
            if (version === (current.pendingVersion ?? current.version)) throw new Error(`已是 ${version} 版本`)
            step(`${current.version ?? '当前版本'} → ${version}`)
            return install(name, version, step, progress)
          })
        },
        'market.uninstall': async input => {
          confirmed(input)
          const name = nameOf(input.name)
          const current = installedFor(name)
          if (!current) throw new Error('该插件尚未安装')
          if (!current.canUninstall) throw new Error('内置插件不能卸载，可在插件配置中停用')
          return track(name, 'uninstall', current.version, async step => {
            step('停用并注销插件')
            await manager.uninstall(current.id)
            step('清理暂存文件')
            const removed = await removeStagedPackages(dataDir, name)
            return { message: removed ? `已卸载，并清理 ${removed} 个暂存版本` : '已卸载' }
          })
        },
        'market.rollback': async input => {
          confirmed(input)
          const name = nameOf(input.name)
          return track(name, 'rollback', undefined, async () => {
            const id = manager.builtinId(name)
            const result = object(await (id ? manager.resetVersion(id) : manager.resetMarketVersion(name)))
            return { ...result, ...applied(name, '版本选择已生效') }
          })
        },
        'market.retain-bundle': input => {
          confirmed(input)
          return manager.retainOptionalBundle()
        },
        'market.install-local': input => {
          if (input.confirmed !== true || typeof input.version !== 'string' || typeof input.archive !== 'string' || !input.archive) {
            throw new Error('请选择归档和版本并确认信任')
          }
          const id = typeof input.name === 'string' && manager.builtinId(input.name.trim())
          if (!id) throw new Error('请输入发行版内置插件的完整 npm 包名')
          return manager.useVersion(id, input.version.trim(), input.archive, String(input.name).trim())
        },
      })
    } },
  }
}
