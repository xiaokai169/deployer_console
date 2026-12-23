<script setup lang="ts">
import { computed } from 'vue'
import type { Project } from '@shared/types'
import { useProjectStore } from '../../stores/project'
import ToggleSwitch from '../ToggleSwitch.vue'

const store = useProjectStore()
const project = computed(() => store.current as Project)
</script>

<template>
  <div v-if="store.current">
    <div class="group">
      <div class="group-title">构建方式 <span class="badge proj">项目级</span></div>
      <div class="group-desc">决定发布前如何得到待上传的文件。</div>
      <div class="mode-choice">
        <button
          type="button"
          :class="{ active: project.build.mode === 'source' }"
          @click="project.build.mode = 'source'"
        >
          <span class="mc-t">从源码构建</span>
          <span class="mc-d">执行构建命令，再发布产物目录</span>
        </button>
        <button
          type="button"
          :class="{ active: project.build.mode === 'artifact' }"
          @click="project.build.mode = 'artifact'"
        >
          <span class="mc-t">直接发布成品</span>
          <span class="mc-d">不执行任何命令，直接上传已有文件</span>
        </button>
      </div>
      <div v-if="project.build.mode === 'source'" class="field-row">
        <div class="field">
          <label>构建命令</label>
          <input v-model="project.build.buildCommand" class="mono" type="text" placeholder="npm run build" />
        </div>
      </div>
      <div v-if="project.build.mode === 'source'" class="switch-row">
        <div class="sw-text">
          <b>构建前自增版本号</b>
          <span>
            把项目 package.json 的 version 按 patch +1（如 1.2.3 → 1.2.4），改动保留在工作区、不自动提交
          </span>
        </div>
        <ToggleSwitch v-model="project.build.autoVersion" />
      </div>
      <div class="field-row">
        <div class="field">
          <label>
            {{
              project.build.mode === 'artifact'
                ? '成品目录（相对项目根目录）'
                : '构建产物目录（相对项目根目录）'
            }}
          </label>
          <input v-model="project.build.distDir" class="mono" type="text" placeholder="dist" />
        </div>
      </div>
      <div class="hint">
        <template v-if="project.build.mode === 'artifact'">
          成品模式不执行构建命令，也不读取构建环境变量；目录下需已有完整文件（含入口页）。
        </template>
        <template v-else>在本地项目目录执行；构建命令留空表示跳过构建，直接使用现有文件。</template>
      </div>
    </div>

    <div class="group">
      <div class="group-title">打包与传输</div>
      <div class="switch-row">
        <div class="sw-text">
          <b>打包压缩</b><span>将产物打包为单个压缩包后传输（关闭时逐文件上传）</span>
        </div>
        <ToggleSwitch v-model="project.build.package" />
      </div>
      <div class="field-row">
        <div class="field">
          <label>压缩包命名规则</label>
          <input v-model="project.build.archiveName" class="mono" type="text" />
        </div>
      </div>
      <div class="hint">
        命名支持 {name}（项目名）与 {timestamp}（时间戳）两个占位符；压缩包在远端解压成功后立即删除。
      </div>
      <div class="field-row" style="margin-top: 14px">
        <div class="field">
          <label>传输方式</label>
          <select v-model="project.build.transfer">
            <option value="sftp">SFTP 上传</option>
            <option value="rsync">rsync 同步</option>
          </select>
        </div>
        <div class="field">
          <label>未压缩时临时目录</label>
          <input v-model="project.build.stagingDir" class="mono" type="text" />
        </div>
      </div>
      <div v-if="project.build.transfer === 'rsync'" class="hint">
        rsync 仅支持密钥认证；本机需安装 rsync 并加入 PATH。Windows 下若使用 cwRsync，请注意本地路径格式限制。
      </div>
    </div>
  </div>
</template>
