import { lstat, readFile } from 'node:fs/promises'
import { createEnvironmentMarket, packageName, runtimeName, type PluginManager } from './environment.ts'
import http from 'node:http'
import https from 'node:https'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import type { Context } from 'cordis'
import { pluginPackagePrefix } from '@auto-mas/plugin-sdk/server/builtin-sources'
import { catalogByteLimit, createCatalogCache, marketCatalogSources } from './market-catalog.ts'
import { candidateOf, compareVersions, describeMarketPackage, exactVersion, marketCategories, object,
  parseCatalogData, searchCatalog, validName, type CatalogEntry, type JsonRecord, type MarketItem, type MarketVersions, type SearchCandidate } from './catalog.ts'
export { compareVersions, describeMarketPackage, exactVersion, marketCategories, marketStatuses, type MarketItem } from './catalog.ts'
import type { Feature, FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'
import { Schema } from '@auto-mas/plugin-sdk/server/schema'
import type { UiRegistry } from '@auto-mas/plugin-sdk/server/ui'

export const publicNpmRegistry = 'https://registry.npmjs.org/'
const searchTerm = pluginPackagePrefix.slice(0, -1)
const searchLimit = 30
const manifestConcurrency = 6
const defaultTimeout = 30_000
const automaticEndpoint = 'auto'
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
    endpoint: marketEndpoint(normalizeNpmRegistry).description('软件包源。auto 或留空时优先使用运行环境选择的源，然后读取 npm 配置。'),
    timeout: Schema.natural().min(1000).max(600_000).step(1000).default(defaultTimeout).description('获取插件数据的超时时间（毫秒）。'),
  }).description('插件源设置'),
  search: Schema.object({
    endpoint: marketEndpoint(normalizeSearchEndpoint).description('插件市场搜索地址。auto 或留空时使用官方插件目录，也可填写自建 JSON 目录或 npm 搜索源。'),
    timeout: Schema.natural().min(1000).max(600_000).step(1000).default(defaultTimeout).description('搜索插件市场的超时时间（毫秒）。'),
    proxyAgent: Schema.string().role('link').default('').description('用于搜索插件市场的代理。'),
  }).description('搜索设置'),
})
export type MarketConfig = ReturnType<typeof marketConfig>


type RequestOptions = { signal?: AbortSignal; timeout?: number; headers?: Record<string, string>; redirects?: number; sameOrigin?: boolean }
export type SearchOptions = {
  /** npm registry base URL, or a static `.json` catalog in npm search response format. */
  endpoint?: string
  /** Registry the version manifests are read from. */
  registry?: string
  timeout?: number
  registryTimeout?: number
}

export function normalizeNpmRegistry(value: string): string {
  const url = value.length <= 2048 ? URL.parse(value) : null
  if (!url || url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
    throw new Error('请输入不带凭据、查询参数和片段的 HTTPS 或本机回环 npm 注册表')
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
 * `.npmrc`, then user `.npmrc`. Invalid values fall back to npm.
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
    catch { /* ignore untrusted registry URLs */ }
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

async function readMarketItem(candidate: SearchCandidate, registry: string, request: typeof fetch, options: RequestOptions): Promise<MarketItem | undefined> {
  const { manifest: listed, ...rest } = candidate
  const manifest = listed ?? await npmVersionManifest(registry, candidate.name, candidate.version, request, options)
  if (object(manifest.mas).hidden === true) return undefined
  return { ...rest, ...describeMarketPackage(manifest, candidate.description) }
}

function parseCatalog(bytes: Buffer, official: boolean) {
  return parseCatalogData(JSON.parse(bytes.toString('utf8')), official)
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
  const packument = await requestJson(new URL(name.replace('/', '%2f'), registry), 32 * 1024 * 1024, request,
    { timeout: options.timeout, signal: options.signal, headers: { accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8' } })
  if (packument.name !== name) throw new Error('npm 注册表返回的包名不符')
  const tags = Object.fromEntries(Object.entries(object(packument['dist-tags'])).filter(([, version]) => exactVersion(version))) as Record<string, string>
  const versions = Object.entries(object(packument.versions)).filter(([version]) => exactVersion(version))
    .map(([version, manifest]) => ({ version, ...(typeof object(manifest).deprecated === 'string' && { deprecated: true }) }))
    .sort((a, b) => compareVersions(b.version, a.version)).slice(0, 100)
  return { name, latest: tags.latest ?? versions.find(item => !item.version.includes('-'))?.version ?? versions[0]?.version, tags, versions }
}

export const marketUpgradesService = 'mas.market.upgrades'

export function createMarketFeature(runtime: Pick<FeatureRuntime, 'dataDir' | 'publish'>): Feature {
  const { dataDir } = runtime
  return {
    id: 'market', name: '插件市场', description: '通过 npm 预检和管理 Runtime 与插件版本',
    component: { Config: marketConfig, inject: ['mas.ui', 'mas.plugins'], provide: [marketUpgradesService], apply(ctx: Context, config: MarketConfig) {
      const ui = ctx.get('mas.ui') as UiRegistry
      const manager = ctx.get('mas.plugins') as PluginManager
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
        const source = manager.environment().registry
        if (source) return { registry: normalizeNpmRegistry(source), source: '运行环境' }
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

      const versions = async (name: string) => packageVersions(name, fetch, {
        registry: (await registry()).registry, timeout: config.registry.timeout, signal: lifecycle.signal,
      })
      const market = createEnvironmentMarket(manager, registry, versions, lifecycle.signal)
      ctx.provide(marketUpgradesService, { previewAll: market.previewAll })

      // Scoped user grants may include system.manage. Installing code still requires an administrator.
      const actions = ['market.preview', 'market.apply', 'market.pin', 'market.rollback-environment']
      const adminOnly = Object.fromEntries(actions.map(id => [id, () => undefined]))
      function authorize(actor: { role: string } | undefined, confirmed: unknown) {
        if (actor?.role !== 'admin') throw new Error('仅管理员可更改运行环境')
        if (confirmed !== true) throw new Error('请先确认此操作')
      }
      ui.scope(ctx, {
        id: 'market-dependencies', path: '/market/dependencies', parent: '/market', title: '环境与依赖', icon: 'market',
        view: 'builtin:market-dependencies', links: [{ label: '插件市场', href: '/market' }], components: [],
      }, {
        'market.dependencies': input => market.dependencies(input.refresh === true),
      }, {
        'market.preview': (input, actor) => {
          if (actor?.role !== 'admin') throw new Error('仅管理员可预检运行环境')
          return market.preview(input.changes)
        },
        'market.apply': (input, actor) => {
          authorize(actor, input.confirmed)
          return market.apply(input.id)
        },
        'market.pin': (input, actor) => {
          authorize(actor, input.confirmed)
          return market.pin(input.name, input.pinned)
        },
        'market.rollback-environment': (input, actor) => {
          authorize(actor, input.confirmed)
          return market.rollback()
        },
      }, { actions: adminOnly, queries: { 'market.dependencies': () => undefined } })

      ui.scope(ctx, {
        id: 'market', path: '/market', title: '插件市场', icon: 'market', view: 'builtin:market',
        description: '浏览、安装和更新 AUTO-MASC 插件',
        links: [{ label: '环境与依赖', href: '/market/dependencies' }, { label: '插件配置', href: '/plugins' }],
        components: [],
      }, {
        'market.state': async (_input, actor) => {
          const source = await registry().catch(error => ({ registry: '', source: error instanceof Error ? error.message : String(error) }))
          const env = manager.environment()
          return {
            installed: market.installed(env).filter(row => row.name !== runtimeName),
            admin: actor?.role === 'admin', managed: env.managed, pending: env.pending,
            settings: { registry: source.registry, registrySource: source.source, searchEndpoint: catalog?.endpoint ?? config.search.endpoint,
              proxy: !!proxy, registryTimeout: config.registry.timeout, searchTimeout: config.search.timeout },
            categories: [...marketCategories].map(([id, label]) => ({ id, label })),
          }
        },
        'market.search': async input => {
          const term = typeof input.search === 'string' ? input.search.trim().slice(0, 120) : ''
          return { items: await search(term), endpoint: catalog?.endpoint ?? config.search.endpoint }
        },
        'market.versions': input => versions(packageName(input.name)),
      })
    } },
  }
}
