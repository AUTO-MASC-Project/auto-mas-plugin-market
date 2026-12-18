/** What a package version needs from the host and the host lacks (hosts with pre-checks only). */
export type MarketRequirement =
  | { kind: 'runtime'; required: string; current: string }
  | { kind: 'host-dependency'; name: string; required: string; current?: string }
  | { kind: 'abi'; required: string }

export function describeRequirement(requirement: MarketRequirement) {
  switch (requirement.kind) {
    case 'runtime': return `Runtime ${requirement.required}（当前 ${requirement.current}）`
    case 'host-dependency': return `${requirement.name} ${requirement.required}（当前 ${requirement.current ?? '未安装'}）`
    case 'abi': return `插件接口 ABI ${requirement.required}`
  }
}
