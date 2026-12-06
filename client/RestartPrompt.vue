<script setup lang="ts">
import { ref, watch } from 'vue'
import { act, errorMessage } from '@auto-mas/plugin-sdk/web/api'

const open = defineModel<boolean>({ required: true })
const busy = ref(false)
const error = ref('')
watch(open, () => { error.value = '' })
async function restart() {
  busy.value = true
  try { await act('market.restart', { confirmed: true }); open.value = false }
  catch (cause) { error.value = errorMessage(cause) }
  finally { busy.value = false }
}
</script>
<template>
  <el-dialog v-model="open" title="部分插件需要重启" width="min(440px, 94vw)" append-to-body>
    <p>当前版本会继续运行。重启 Runtime 后，将启用已暂存的版本。</p>
    <el-alert v-if="error" :title="error" type="error" :closable="false" />
    <template #footer>
      <el-button :disabled="busy" @click="open = false">稍后重启</el-button>
      <el-button type="primary" :loading="busy" @click="restart">立即重启</el-button>
    </template>
  </el-dialog>
</template>
