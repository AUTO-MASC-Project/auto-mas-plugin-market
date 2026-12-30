import { compareVersions, discoverableName, validName, exactVersion, object, type MarketVersions } from './catalog.ts'

export const runtimeName = '@auto-mas/runtime'
export type Environment = {
  managed: boolean
  version: string
  pending?: boolean
  packages: Record<string, string>
  /** Plugins that come with the Runtime. They can be updated on their own but not uninstalled. */
  defaults: string[]
  pinned: string[]
  registry?: string
  previous?: boolean
  failed?: string
}
export type Changes = Record<string, string | null>
export type Plan = {
  id: string
  changes: { name: string; before?: string; after?: string; reason?: string }[]
  warnings: string[]
  errors: string[]
}
type Plugin = {
  id: string; name: string; label?: string; sourceManaged?: boolean; packageName: string; version?: string
  description: string; required: boolean; status: string
}

export interface PluginManager {
  environment(): Environment
  previewEnvironment(changes: Changes, registry: string, options?: { dryRun?: boolean }): Promise<Plan>
  applyEnvironment(id: string): Promise<{ message: string }>
  pinEnvironment(name: string, pinned: boolean): Promise<void>
  rollbackEnvironment(): Promise<{ message: string }>
  list(): Plugin[]
  builtinId(name: string): string | undefined
}

export type Installed = {
  id: string; name: string; title: string; version?: string; status: string; description: string
  builtin: boolean; source: boolean; managed: boolean; pinned: boolean; canPin: boolean; canUninstall: boolean
}
export type Dependency = Installed & { latest?: string; update?: string; updateError?: string }

export function packageName(input: unknown) {
  if (validName(input) && !Object.hasOwn(Object.prototype, input)) return input
  throw new Error('请输入 Runtime 或插件的完整 npm 包名')
}

export function createEnvironmentMarket(manager: PluginManager, registry: () => Promise<{ registry: string }>,
  versions: (name: string) => Promise<MarketVersions>, signal: AbortSignal) {
  function installed(env: Environment) {
    const rows = new Map<string, Installed>()
    function add(name: string, plugin?: Plugin) {
      const direct = Object.hasOwn(env.packages, name)
      const source = !!plugin?.sourceManaged
      const standard = env.defaults.includes(name)
      const managed = env.managed && (direct || standard) && !source
      rows.set(name, {
        id: plugin?.id ?? name, title: plugin?.label || plugin?.name || (name === runtimeName ? 'Runtime' : name),
        name, version: direct ? env.packages[name] : plugin?.version, status: plugin?.status ?? (name === runtimeName ? '运行中' : '未加载'),
        description: plugin?.description ?? '', builtin: !!manager.builtinId(name), source, managed,
        pinned: env.pinned.includes(name), canPin: managed && direct,
        canUninstall: managed && !standard && name !== runtimeName && !plugin?.required,
      })
    }
    for (const plugin of manager.list()) {
      if (!Object.hasOwn(env.packages, plugin.packageName) && !discoverableName(plugin.packageName)) continue
      const builtin = manager.builtinId(plugin.packageName)
      if (!builtin || builtin === plugin.id) add(plugin.packageName, plugin)
    }
    // A package whose entry failed to load still needs a way to be repaired or removed.
    for (const name of Object.keys(env.packages)) {
      if (!rows.has(name)) add(name)
    }
    return [...rows.values()]
  }

  function writable() {
    const env = manager.environment()
    if (!env.managed) throw new Error('当前实例未启用 npm 环境管理，请在所属项目中管理依赖')
    if (env.pending) throw new Error('已有环境等待切换，请重启后再操作')
    return env
  }

  async function preview(input: unknown, options?: { dryRun?: boolean }) {
    const env = writable()
    const current = new Map(installed(env).map(row => [row.name, row]))
    const entries = Object.entries(object(input))
    if (!entries.length) throw new Error('请选择待变更的包')
    const changes: Changes = {}
    for (const [key, version] of entries) {
      const name = packageName(key)
      const row = current.get(name)
      if (row && !row.managed) throw new Error(`${name} 由源码项目管理`)
      if (row?.pinned) throw new Error(`${name} 已锁定，请先解锁`)
      if (version === null) {
        if (!row?.canUninstall) throw new Error(`${name} 不能卸载`)
      } else if (version !== 'latest' && !exactVersion(version)) {
        throw new Error(`${name} 需要完整版本号或 latest`)
      }
      changes[name] = version
    }
    const source = await registry()
    signal.throwIfAborted()
    return manager.previewEnvironment(changes, source.registry, options)
  }

  type Check = Pick<Dependency, 'latest' | 'updateError'>
  const cache = new Map<string, { until: number; value: Promise<Check> }>()
  async function check(name: string, refresh: boolean) {
    const prior = cache.get(name)
    if (prior && (prior.until === Infinity || !refresh && prior.until > Date.now())) return prior.value
    const entry = {
      until: Infinity,
      value: versions(name).then<Check, Check>(published => published.recommended
        ? { latest: published.recommended }
        : { updateError: 'npm 源没有可推荐的正式版 latest，请手动选择版本' },
        error => ({ updateError: error instanceof Error ? error.message : String(error) }))
        .finally(() => { entry.until = Date.now() + 60_000 }),
    }
    cache.set(name, entry)
    return entry.value
  }

  async function dependencies(refresh: boolean, localOnly = false) {
    const environment = manager.environment()
    const plugins: Dependency[] = installed(environment)
    if (localOnly || !environment.managed || environment.pending) return { environment, plugins }
    const targets = plugins.filter(row => row.managed && !row.pinned)
    for (let offset = 0; offset < targets.length; offset += 6) {
      signal.throwIfAborted()
      await Promise.all(targets.slice(offset, offset + 6).map(async row => {
        Object.assign(row, await check(row.name, refresh))
        if (row.latest && exactVersion(row.version) && compareVersions(row.latest, row.version) > 0) row.update = row.latest
      }))
    }
    signal.throwIfAborted()
    return { environment, plugins }
  }

  // A native tray request can inspect a plan, never approve it on the user's behalf.
  async function previewAll() {
    writable()
    const { plugins } = await dependencies(true)
    const updates = plugins.filter(row => row.managed && !row.pinned && row.update)
    const failures = plugins.filter(row => row.updateError).map(row => `${row.name} · ${row.updateError}`)
    if (!updates.length) return { changes: [], warnings: failures, errors: [] }
    const plan = await preview(Object.fromEntries(updates.map(row => [row.name, 'latest'])), { dryRun: true })
    return { changes: plan.changes, warnings: [...plan.warnings, ...failures], errors: plan.errors }
  }

  return {
    installed, dependencies, preview, previewAll,
    async apply(id: unknown) {
      writable()
      if (typeof id !== 'string' || !id) throw new Error('请重新预检运行环境')
      return manager.applyEnvironment(id)
    },
    async pin(input: unknown, pinned: unknown) {
      const env = writable()
      const name = packageName(input)
      if (!installed(env).some(row => row.name === name && row.canPin) || typeof pinned !== 'boolean') {
        throw new Error('只能对 npm 环境直接管理的包设置版本锁定')
      }
      await manager.pinEnvironment(name, pinned)
      return { message: pinned ? '已锁定当前版本' : '已解除版本锁定' }
    },
    rollback() {
      if (!writable().previous) throw new Error('没有可恢复的上一套环境')
      return manager.rollbackEnvironment()
    },
  }
}
