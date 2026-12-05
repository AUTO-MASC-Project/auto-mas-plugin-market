import { createMarketFeature } from './lib/market.ts'
import type { FeatureRuntime } from '@auto-mas/plugin-sdk/server/features'

export default function createFeature(runtime: FeatureRuntime) {
  return createMarketFeature(runtime)
}
