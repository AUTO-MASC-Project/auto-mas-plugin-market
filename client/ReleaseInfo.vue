<script setup lang="ts">
import { computed } from 'vue'
import type { DeclaredLevel, ReleaseInfo } from '../src/lib/catalog.ts'

const props = defineProps<{ release?: ReleaseInfo; loading: boolean; error?: string; version: string; official: boolean }>()

const levelNames: Record<number, string> = { 1: '游客', 2: '用户', 3: '管家', 4: '管理员', 5: '超级管理员' }
const kinds: Record<DeclaredLevel['kind'], string> = { page: '页面', field: '表单字段', config: '配置项', operation: '接口' }

const requirements = computed(() => {
  const value = props.release?.requirements
  if (!value) return []
  return [
    { label: 'Node.js', text: value.node },
    { label: '操作系统', text: value.os?.join('、') },
    { label: '处理器架构', text: value.cpu?.join('、') },
    { label: '必需服务', text: value.required?.join('、') },
    { label: '可选服务', text: value.optional?.join('、') },
  ].filter((row): row is { label: string; text: string } => !!row.text)
})

// Lowest level first: what the widest audience can reach matters most before installing.
const groups = computed(() => {
  const found = new Map<number, DeclaredLevel[]>()
  for (const entry of props.release?.levels ?? []) {
    const level = Math.min(entry.level ?? 6, entry.readLevel ?? 6)
    found.set(level, [...found.get(level) ?? [], entry])
  }
  return [...found].sort(([a], [b]) => a - b).map(([level, entries]) => ({
    level, entries, title: levelNames[level] ? `${level} 级（${levelNames[level]}）起` : '按所选对象判断',
  }))
})

const review = computed(() => {
  if (props.official || !props.release) return
  const record = props.release.review
  const date = record?.date ? `（${record.date}）` : ''
  if (record?.version === props.version) return { type: 'success' as const, title: `该版本已通过插件目录审核${date}` }
  if (record) return { type: 'warning' as const, title: `该版本未经审核，最近审核的是 v${record.version}${date}` }
  return { type: 'warning' as const, title: '该插件没有插件目录的审核记录' }
})
</script>

<template>
  <section class="release-info" :aria-busy="loading" aria-label="版本声明">
    <p v-if="loading" class="release-muted">正在读取该版本的声明…</p>
    <p v-else-if="error" class="release-error" role="alert">无法读取该版本的声明：{{ error }}</p>
    <template v-else-if="release">
      <el-alert v-if="review" :title="review.title" :type="review.type" :closable="false" show-icon />
      <div v-if="requirements.length">
        <h4>运行要求</h4>
        <dl>
          <div v-for="row in requirements" :key="row.label"><dt>{{ row.label }}</dt><dd>{{ row.text }}</dd></div>
        </dl>
      </div>
      <div>
        <h4>权限等级清单</h4>
        <p v-if="!release.levels" class="release-muted">作者没有提供清单。插件未声明等级的内容默认仅管理员可用，安装后可在插件详情查看实际等级。</p>
        <p v-else-if="!release.levels.length" class="release-muted">作者声明该插件不注册页面、配置项或接口。</p>
        <template v-else>
          <p class="release-muted">由作者声明，实际等级以安装后的插件详情为准。</p>
          <div class="release-levels" tabindex="0" role="group" aria-label="权限等级清单">
            <div v-for="group in groups" :key="group.level">
              <h5>{{ group.title }}</h5>
              <ul>
                <li v-for="(entry, index) in group.entries" :key="index">
                  <span class="release-muted">{{ kinds[entry.kind] }}</span>
                  <span>{{ entry.label }}</span>
                  <code v-if="entry.detail">{{ entry.detail }}</code>
                  <span v-if="entry.level && entry.readLevel && entry.level > entry.readLevel" class="release-muted">{{ entry.level }} 级可改</span>
                </li>
              </ul>
            </div>
          </div>
        </template>
      </div>
    </template>
  </section>
</template>

<style scoped>
.release-info { display: grid; gap: 12px; min-width: 0; font-size: 13px; }
.release-info h4 { margin: 0 0 6px; font-size: 13px; font-weight: 600; }
.release-info h5 { margin: 0 0 4px; color: var(--mas-primary); font-size: 12px; font-weight: 600; }
.release-info p { margin: 0; }
.release-muted { color: var(--mas-muted); font-size: 12px; }
.release-error { color: var(--mas-danger); font-size: 12px; }
.release-info dl { display: grid; gap: 4px; margin: 0; }
.release-info dl div { display: flex; gap: 8px; }
.release-info dt { flex: 0 0 76px; color: var(--mas-muted); }
.release-info dd { margin: 0; overflow-wrap: anywhere; }
.release-levels {
  display: grid; gap: 10px; max-height: 32vh; margin-top: 6px; padding: 10px; overflow-y: auto;
  border: 1px solid var(--mas-border); border-radius: 8px;
}
.release-levels ul { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; }
.release-levels li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; overflow-wrap: anywhere; }
.release-levels code { color: var(--mas-muted); font-size: 12px; }
</style>
