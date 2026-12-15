import type { InjectionKey } from 'vue'
import { act, query } from '@auto-mas/plugin-sdk/web/api'

export type MarketApi = {
  query(id: string, input?: unknown, signal?: AbortSignal): Promise<unknown>
  act(id: string, input?: unknown): Promise<unknown>
}

/** The Runtime page talks to the market feature; the standalone catalog page answers from a static index. */
export const marketApi: InjectionKey<MarketApi> = Symbol('market-api')
export const runtimeApi: MarketApi = { query, act }
