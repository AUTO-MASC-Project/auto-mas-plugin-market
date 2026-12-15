import { createApp, h } from 'vue'
import ElementPlus from 'element-plus'
import type { Page } from '@auto-mas/plugin-sdk/web/api'
import { marketCategories, object, parseCatalogData, searchCatalog } from '../src/lib/catalog.ts'
import { marketApi, type MarketApi } from './api.ts'
import MarketPage from './MarketPage.vue'
import './standalone.css'

/** Browses a static catalog with the same page the Runtime market uses. Installing happens in MASC. */
export async function mountCatalog(element: HTMLElement, options: { catalogUrl: string | URL }) {
  const source = new URL(options.catalogUrl, window.location.href)
  const response = await fetch(source, { cache: 'no-cache' })
  if (!response.ok) throw new Error(`无法读取插件目录（HTTP ${response.status}）`)
  const data: unknown = await response.json()
  const entries = parseCatalogData(data, true)
  const generatedAt = object(data).generatedAt
  const state = {
    installed: [], downloads: [], operations: [],
    settings: { registry: '', registrySource: '', searchEndpoint: source.href, proxy: false, registryTimeout: 0, searchTimeout: 0,
      catalogOnly: true, catalogUpdated: typeof generatedAt === 'string' ? generatedAt : undefined },
    categories: [...marketCategories].map(([id, label]) => ({ id, label })),
  }
  const api: MarketApi = {
    async query(id, input) {
      const values = object(input)
      switch (id) {
        case 'market.state': return state
        case 'market.search': return { items: searchCatalog(entries, typeof values.search === 'string' ? values.search.trim() : ''), endpoint: source.href }
        case 'market.versions': {
          const history = typeof values.name === 'string' ? entries.get(values.name)?.history : undefined
          if (!history) throw new Error('目录中没有该插件的版本记录')
          return history
        }
        default: throw new Error('网页目录不支持此操作')
      }
    },
    async act() { throw new Error('请在 MASC 的插件市场中安装或更新插件') },
  }
  const page = { id: 'market', path: '/', title: '插件市场', view: 'builtin:market', components: [] } as unknown as Page
  const app = createApp({ render: () => h(MarketPage, { page, refresh: 0, onNavigate: (href: string) => window.open(href, '_blank', 'noopener') }) })
  app.provide(marketApi, api)
  app.use(ElementPlus)
  app.mount(element)
  return { catalog: data, unmount: () => app.unmount() }
}
