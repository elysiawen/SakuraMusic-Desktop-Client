<script setup lang="ts">
import { onMounted, ref } from 'vue';
import ConfirmDialog from '@/components/common/ConfirmDialog.vue';
import SettingOptions from '@/components/settings/SettingOptions.vue';
import SettingRow from '@/components/settings/SettingRow.vue';
import SettingSection from '@/components/settings/SettingSection.vue';
import {
  CACHE_KIND_HINT,
  CACHE_KIND_LABEL,
  CACHE_KINDS,
  type CacheKind,
  type CacheStats,
} from '@shared/cache';
import { useSettings } from '@/composables/useSettings';
import { useToast } from '@/composables/useToast';
import { formatBytes } from '@/utils/format';

/**
 * 缓存。
 *
 * 四类缓存各有占用与清理按钮，下面是四个上限/保留时间选项。
 * 清理是不可撤销的，所以走确认弹窗。
 */
const { config, saving, patch } = useSettings();
const toast = useToast();

/** 缓存额度与安卓端同一套档位：0 = 不缓存，-1 = 不限。 */
const AUDIO_CACHE_OPTIONS = [
  { value: 0, label: '不缓存' },
  { value: 256, label: '256 MB' },
  { value: 512, label: '512 MB' },
  { value: 1024, label: '1 GB' },
  { value: 2048, label: '2 GB' },
  { value: 4096, label: '4 GB' },
  { value: 10240, label: '10 GB' },
  { value: -1, label: '不限' },
];

/*
 * 封面比音频小得多，档位不用铺那么密：128 起步、5 GB 封顶足够用了。
 * 首尾的「不缓存 / 不限」和其他几项保持一致。
 */
const COVER_CACHE_OPTIONS = [
  { value: 0, label: '不缓存' },
  { value: 128, label: '128 MB' },
  { value: 512, label: '512 MB' },
  { value: 1024, label: '1 GB' },
  { value: 3072, label: '3 GB' },
  { value: 5120, label: '5 GB' },
  { value: -1, label: '不限' },
];

const LYRIC_TTL_OPTIONS = [
  { value: 7, label: '7 天' },
  { value: 30, label: '30 天' },
  { value: 90, label: '90 天' },
  { value: -1, label: '永久' },
];

const META_TTL_OPTIONS = [
  { value: 1, label: '1 天' },
  { value: 7, label: '7 天' },
  { value: 30, label: '30 天' },
  { value: -1, label: '永久' },
];

const cacheStats = ref<CacheStats | null>(null);
const cacheBusy = ref(false);

/** 清理确认弹窗：打开时记住要清哪一类（undefined = 全部）。 */
const clearConfirmOpen = ref(false);
const clearConfirmKind = ref<CacheKind | undefined>(undefined);

async function loadCacheStats(): Promise<void> {
  try {
    cacheStats.value = await window.sakura.cache.stats();
  } catch {
    cacheStats.value = null;
  }
}

onMounted(loadCacheStats);

function usageOf(kind: CacheKind): number {
  return cacheStats.value?.kinds.find((item) => item.kind === kind)?.bytes ?? 0;
}

function entriesOf(kind: CacheKind): number {
  return cacheStats.value?.kinds.find((item) => item.kind === kind)?.entries ?? 0;
}

/**
 * 提交上限改动，然后刷新占用。
 *
 * 调小额度会触发 LRU 清理，占用数字得跟着变——所以不能直接用
 * `useSettings().patch`，那里面没有这个副作用。
 */
async function patchAndRefresh(
  change: Parameters<typeof patch>[0],
  message: string,
): Promise<void> {
  await patch(change, message);
  await loadCacheStats();
}

function pickAudioCache(value: string | number): void {
  const mb = value as number;
  if (config.value?.audioCacheMb === mb) return;
  const label = AUDIO_CACHE_OPTIONS.find((item) => item.value === mb)?.label ?? `${mb} MB`;
  void patchAndRefresh({ audioCacheMb: mb }, `音频缓存：${label}`);
}

function pickCoverCache(value: string | number): void {
  const mb = value as number;
  if (config.value?.coverCacheMb === mb) return;
  const label = COVER_CACHE_OPTIONS.find((item) => item.value === mb)?.label ?? `${mb} MB`;
  void patchAndRefresh({ coverCacheMb: mb }, `封面缓存：${label}`);
}

function pickLyricTtl(value: string | number): void {
  const days = value as number;
  if (config.value?.lyricCacheDays === days) return;
  const label = LYRIC_TTL_OPTIONS.find((item) => item.value === days)?.label ?? `${days} 天`;
  void patchAndRefresh({ lyricCacheDays: days }, `歌词保留：${label}`);
}

function pickMetaTtl(value: string | number): void {
  const days = value as number;
  if (config.value?.metaCacheDays === days) return;
  const label = META_TTL_OPTIONS.find((item) => item.value === days)?.label ?? `${days} 天`;
  void patchAndRefresh({ metaCacheDays: days }, `歌曲信息保留：${label}`);
}

function requestClearCache(kind?: CacheKind): void {
  clearConfirmKind.value = kind;
  clearConfirmOpen.value = true;
}

async function confirmClearCache(): Promise<void> {
  const kind = clearConfirmKind.value;
  const label = kind ? CACHE_KIND_LABEL[kind] : '全部缓存';

  cacheBusy.value = true;
  try {
    cacheStats.value = await window.sakura.cache.clear(kind);
    toast.success(`${label}已清理`);
  } catch (caught) {
    toast.error(caught instanceof Error ? caught.message : '清理失败');
  } finally {
    cacheBusy.value = false;
    clearConfirmOpen.value = false;
  }
}
</script>

<template>
  <SettingSection
    icon="server"
    title="缓存"
    desc="音频边播边存；歌词与歌曲信息到期回源，断网时回退旧数据。下载文件不受缓存清理影响。"
  >
    <template #action>
      <span class="sync">占用 {{ formatBytes(cacheStats?.totalBytes ?? 0) }}</span>
    </template>

    <div class="panel">
      <SettingRow
        v-for="kind in CACHE_KINDS"
        :key="kind"
        :title="CACHE_KIND_LABEL[kind]"
        :desc="`${CACHE_KIND_HINT[kind]} · ${entriesOf(kind)} 项`"
      >
        <div class="inline">
          <span class="cache-size">{{ formatBytes(usageOf(kind)) }}</span>
          <button
            type="button"
            class="mini"
            :disabled="cacheBusy || usageOf(kind) <= 0"
            @click="requestClearCache(kind)"
          >
            清理
          </button>
        </div>
      </SettingRow>

      <SettingOptions
        title="音频缓存上限"
        desc="超出后淘汰最久未播放的音频；正在播放的文件会留到下次清理"
        :options="AUDIO_CACHE_OPTIONS"
        :model-value="config?.audioCacheMb"
        :disabled="saving"
        @change="pickAudioCache"
      />

      <SettingOptions
        title="封面缓存上限"
        desc="封面与头像统一走本机代理，离线时也能显示已缓存过的图片"
        :options="COVER_CACHE_OPTIONS"
        :model-value="config?.coverCacheMb"
        :disabled="saving"
        @change="pickCoverCache"
      />

      <SettingOptions
        title="歌词保留时间"
        desc="过期后下次播放重新拉取；拉取失败时仍显示旧歌词"
        :options="LYRIC_TTL_OPTIONS"
        :model-value="config?.lyricCacheDays"
        :disabled="saving"
        @change="pickLyricTtl"
      />

      <SettingOptions
        title="歌曲信息保留时间"
        desc="歌曲、专辑、歌手详情共用这一份保留时间"
        :options="META_TTL_OPTIONS"
        :model-value="config?.metaCacheDays"
        :disabled="saving"
        @change="pickMetaTtl"
      />

      <SettingRow title="清理全部缓存" desc="不会删除已下载到本地的歌曲">
        <button
          type="button"
          class="mini"
          :disabled="cacheBusy || !cacheStats || cacheStats.totalBytes <= 0"
          @click="requestClearCache()"
        >
          清理全部
        </button>
      </SettingRow>
    </div>

    <ConfirmDialog
      :visible="clearConfirmOpen"
      :title="clearConfirmKind ? `清理${CACHE_KIND_LABEL[clearConfirmKind]}` : '清理全部缓存'"
      message="清理后下次播放或浏览时会重新下载，不影响已下载到本地的歌曲。"
      confirm-label="清理"
      danger
      :busy="cacheBusy"
      @confirm="confirmClearCache"
      @close="clearConfirmOpen = false"
    />
  </SettingSection>
</template>

<style scoped>
.cache-size {
  min-width: 64px;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  text-align: right;
}
</style>

