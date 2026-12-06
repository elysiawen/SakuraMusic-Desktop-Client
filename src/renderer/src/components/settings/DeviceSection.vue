<script setup lang="ts">
import { ref, watch } from 'vue';
import SettingRow from '@/components/settings/SettingRow.vue';
import SettingSection from '@/components/settings/SettingSection.vue';
import { useSettings } from '@/composables/useSettings';
import { useToast } from '@/composables/useToast';
import { useLanProtocols } from '@/stores/lan/registry';
import type { DesktopConfig, DesktopConfigPatch } from '@shared/ipc';

/**
 * 设备与遥控。
 *
 * 两件事：这台机器在别人眼里叫什么（设备名），以及能不能往局域网里的
 * 电视、音箱投放（协议开关）。
 */
const { config, saving, patch } = useSettings();
const toast = useToast();

/**
 * 设备名的草稿。
 *
 * 不能直接绑 `config.deviceName`：那个值来自主进程，边打字边写盘会让
 * 每敲一个字就存一次。草稿在点「保存」时才提交。
 *
 * 用 watch 而不是 computed 的 getter 副作用来初始化：配置是异步到的，
 * 只在它真正变化时同步一次，用户编辑期间不会被打断。
 */
const deviceDraft = ref('');
watch(
  () => config.value?.deviceName,
  (name) => {
    if (name !== undefined) deviceDraft.value = name;
  },
  { immediate: true },
);

function saveDeviceName(): void {
  const name = deviceDraft.value.trim();
  if (!name) {
    toast.info('设备名不能为空');
    return;
  }
  void patch({ deviceName: name }, '设备名已更新');
}

/**
 * 局域网协议开关列表。
 *
 * 列表本身由注册表提供，这里只接上「读配置 / 写配置」。
 * 加新协议时这个文件一行都不用改——只要主进程那边有对应的配置字段。
 */
const lanRegistry = useLanProtocols({
  readFlag: (key) => {
    const field = `${key}Enabled` as keyof DesktopConfig;
    return config.value?.[field] === true;
  },
  writeFlag: (key, next) => {
    const field = `${key}Enabled` as keyof DesktopConfigPatch;
    // 从注册表取标签：这里拿不到 `lanSwitches` 自己（还在初始化）。
    const label = lanRegistry.protocols.find((item) => item.key === key)?.label ?? key;
    void patch({ [field]: next } as DesktopConfigPatch, `${label} 已${next ? '开启' : '关闭'}`);
  },
});

const lanSwitches = lanRegistry.lanSwitches;
</script>

<template>
  <SettingSection
    icon="cast"
    title="设备与遥控"
    desc="这台机器在其它设备上怎么显示，以及能否往局域网里的电视、音箱投放。"
  >
    <div class="panel">
      <SettingRow title="设备名" desc="多设备遥控时用来认出这台机器">
        <div class="inline">
          <input v-model="deviceDraft" class="text-input" maxlength="40" :disabled="saving" />
          <button type="button" class="mini primary" :disabled="saving" @click="saveDeviceName">
            保存
          </button>
        </div>
      </SettingRow>

      <!--
        局域网投放只是一个说明行：没有开关，因为「开不开」完全由下面的协议决定。
        全关就是彻底关闭，任一开启就只启那一套。
        协议列表由注册表提供，加新协议不用改这里。
      -->
      <SettingRow
        title="局域网投放"
        desc="允许本机向同一网络里的设备投放音频。下面每套协议可以单独开关；全部关闭时完全停用，不监听设备通告，也不发出任何探测包。"
      />

      <SettingRow v-for="item in lanSwitches" :key="item.key" sub :title="item.label" :desc="item.desc">
        <label class="switch">
          <input
            type="checkbox"
            :checked="item.checked"
            :disabled="saving"
            @change="item.toggle(($event.target as HTMLInputElement).checked)"
          />
          <span class="track" />
        </label>
      </SettingRow>
    </div>
  </SettingSection>
</template>
