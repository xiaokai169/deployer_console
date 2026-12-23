<script setup lang="ts">
import { ref, watch } from 'vue'
import type { NotifyConfig } from '@shared/types'
import { createDefaultNotifyConfig } from '@shared/defaults'
import ToggleSwitch from './ToggleSwitch.vue'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ (event: 'update:open', value: boolean): void }>()

const form = ref<NotifyConfig>(createDefaultNotifyConfig())
const saving = ref(false)
const testing = ref(false)
const notice = ref('')
const noticeOk = ref(false)

function setNotice(text: string, ok: boolean): void {
  notice.value = text
  noticeOk.value = ok
}

watch(
  () => props.open,
  async (open) => {
    if (!open) return
    notice.value = ''
    try {
      form.value = await window.api.getNotifyConfig()
    } catch (err) {
      setNotice(`读取配置失败：${err instanceof Error ? err.message : String(err)}`, false)
    }
  }
)

function close(): void {
  emit('update:open', false)
}

async function save(): Promise<void> {
  const webhook = form.value.webhook.trim()
  if (form.value.enabled && !webhook) {
    setNotice('启用通知前请先填写 Webhook 地址', false)
    return
  }
  saving.value = true
  try {
    form.value = await window.api.saveNotifyConfig({ ...form.value, webhook })
    setNotice('已保存', true)
  } catch (err) {
    setNotice(`保存失败：${err instanceof Error ? err.message : String(err)}`, false)
  } finally {
    saving.value = false
  }
}

/** 用当前表单内容发送测试消息，不必先保存 */
async function test(): Promise<void> {
  const webhook = form.value.webhook.trim()
  if (!webhook) {
    setNotice('请先填写 Webhook 地址', false)
    return
  }
  testing.value = true
  try {
    // 展开成普通对象再走 IPC：Vue 的响应式 Proxy 无法被结构化克隆
    const result = await window.api.testNotify({
      enabled: form.value.enabled,
      webhook,
      secret: form.value.secret.trim()
    })
    setNotice(result.ok ? '测试消息已发送，请查看钉钉群' : `发送失败：${result.message}`, result.ok)
  } catch (err) {
    setNotice(`发送失败：${err instanceof Error ? err.message : String(err)}`, false)
  } finally {
    testing.value = false
  }
}
</script>

<template>
  <div v-if="open" class="overlay" @click.self="close">
    <div class="modal" style="width: 580px">
      <div class="modal-head">
        钉钉发布通知
        <span class="x" @click="close">×</span>
      </div>

      <div class="modal-body">
        <div class="hint" style="margin-bottom: 14px">
          配置钉钉群机器人后，构建 / 发布 / 回滚结束时会推送结果到群里（预检不通知）。通知只保存在本机。
        </div>

        <div class="switch-row">
          <div class="sw-text">
            <b>启用通知</b>
            <span>任务成功、失败或取消后自动发送钉钉消息</span>
          </div>
          <ToggleSwitch v-model="form.enabled" />
        </div>

        <div class="field-row">
          <div class="field">
            <label>Webhook 地址</label>
            <input
              v-model="form.webhook"
              class="mono"
              type="text"
              placeholder="https://oapi.dingtalk.com/robot/send?access_token=..."
            />
          </div>
        </div>

        <div class="field-row">
          <div class="field">
            <label>加签密钥（可选）</label>
            <input
              v-model="form.secret"
              class="mono"
              type="password"
              placeholder="SEC 开头的密钥；机器人未启用「加签」时留空"
            />
          </div>
        </div>

        <div class="hint">
          钉钉群 → 群设置 → 智能群助手 → 添加「自定义」机器人；安全设置选择「加签」时把密钥填到这里。
          若用「自定义关键词」模式，请把关键词设为 Deploye（消息正文已包含该词）。
        </div>

        <div
          v-if="notice"
          class="hint"
          :style="{
            color: noticeOk ? 'var(--success)' : 'var(--danger)',
            marginTop: '10px'
          }"
        >
          {{ notice }}
        </div>
      </div>

      <div class="modal-foot">
        <button class="btn" :disabled="testing || saving" @click="test">
          {{ testing ? '发送中...' : '发送测试消息' }}
        </button>
        <span class="spacer"></span>
        <button class="btn" @click="close">取消</button>
        <button class="btn primary" :disabled="saving || testing" @click="save">
          {{ saving ? '保存中...' : '保存' }}
        </button>
      </div>
    </div>
  </div>
</template>
