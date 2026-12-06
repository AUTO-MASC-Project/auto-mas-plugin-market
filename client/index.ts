import View0 from './MarketPage.vue'
import Dependencies from './DependenciesPage.vue'
import { createApp, h, shallowRef, type Component } from 'vue'
import ElementPlus from 'element-plus'
import type { Page } from '@auto-mas/plugin-sdk/web/api'

const views: Record<string, Component> = {
  'builtin:market': View0,
  'builtin:market-dependencies': Dependencies,
}

type PageContext = { page: Page; refresh: number; changed(): void; navigate(href: string): void }
export function mount(element: HTMLElement, context: PageContext) {
  const state = shallowRef(context)
  const View = views[context.page.view ?? '']
  if (!View) throw new Error('插件客户端不支持当前页面')
  const app = createApp({ render: () => h(View, { page: state.value.page, refresh: state.value.refresh, onChanged: state.value.changed, onNavigate: state.value.navigate }) })
  app.use(ElementPlus)
  const css = document.createElement('link')
  css.rel = 'stylesheet'
  css.href = new URL(/* @vite-ignore */ './style.css', import.meta.url).href
  document.head.append(css)
  app.mount(element)
  return { update(next?: PageContext) { state.value = { ...(next ?? context) } }, dispose() { app.unmount(); css.remove() } }
}
