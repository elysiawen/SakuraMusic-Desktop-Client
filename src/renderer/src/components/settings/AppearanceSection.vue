<script setup lang="ts">
import { computed, ref } from 'vue';
import SettingRow from '@/components/settings/SettingRow.vue';
import SettingSection from '@/components/settings/SettingSection.vue';
import SettingSlider from '@/components/settings/SettingSlider.vue';
import { useSettings } from '@/composables/useSettings';
import { useToast } from '@/composables/useToast';
import { useThemeStore } from '@/stores/theme';
import { useWallpaperStore } from '@/stores/wallpaper';

/**
 * 外观。
 *
 * 三块内容：背景图（选什么）、各表面的模糊与不透明度（调多少）。
 * 用分段控件切成三个面板，每个面板只显示自己那几个滑杆——
 * 六七个滑杆摊在一列里，用户很难看出哪个属于哪块。
 */
const { config, saving, patch, applyConfig } = useSettings();
const wallpaper = useWallpaperStore();
const theme = useThemeStore();
const toast = useToast();

/** 三个面板。顺序即展示顺序：从整体到局部。 */
const APPEARANCE_TABS = [
  { id: 'body', label: '主体' },
  { id: 'sidebar', label: '侧边栏' },
  { id: 'playerbar', label: '播放条' },
] as const;

type AppearanceTab = (typeof APPEARANCE_TABS)[number]['id'];

/**
 * 当前展开的面板。
 *
 * 不持久化：这是「看哪一组设置」的临时状态，不是偏好。
 * 每次进设置页都从「主体」开始，符合从整体到局部的浏览顺序。
 */
const appearanceTab = ref<AppearanceTab>('body');

/* ---------------- 滑杆取值 ---------------- */

/**
 * 模糊滑杆的取值。
 *
 * `null` 表示没调过，用主题默认值（浅色 22 / 深色 28）。滑杆总要有个
 * 位置可停，落位到实际生效值，用户看到的就是真实观感。
 */
const themeDefaultBlur = computed(() => (theme.resolvedMode === 'dark' ? 28 : 22));

const sidebarBlurValue = computed(() => wallpaper.sidebarBlur ?? themeDefaultBlur.value);
const playerBarBlurValue = computed(() => wallpaper.playerBarBlur ?? themeDefaultBlur.value);
const playerBarOpacity = computed(() => wallpaper.playerBarOpacity);

/**
 * 侧边栏不透明度滑杆取值。
 *
 * null 时的默认值随背景图变（没图实心 1，有图 0.62），
 * 这和 CSS 里 `--sidebar-alpha-base` 的规则必须一致。
 */
const sidebarOpacityValue = computed(() => {
  const fallback = config.value?.wallpaperFile ? 0.62 : 1;
  return Math.round((wallpaper.sidebarOpacity ?? fallback) * 100);
});

const wallpaperBlur = computed(() => wallpaper.blur);
const wallpaperOpacity = computed(() => wallpaper.opacity);
const wallpaperDim = computed(() => wallpaper.dim);

/* ---------------- 背景图 ---------------- */

/**
 * 选一张背景图。
 *
 * 图片由主进程复制进 `userData/wallpapers` 再返回新配置——这里只负责
 * 把结果同步给 store。取消（返回 null）时什么都不做，不弹提示。
 */
async function chooseWallpaper(): Promise<void> {
  saving.value = true;
  try {
    const result = await window.sakura.chooseWallpaper();
    if (!result) return;
    if (result.error) {
      toast.error(result.error);
      return;
    }
    // 选图不走 `patch`：主进程已经存好了，这里只同步状态。
    applyConfig(result.config);
    toast.success('背景已更新');
  } catch (caught) {
    toast.error(caught instanceof Error ? caught.message : '设置背景失败');
  } finally {
    saving.value = false;
  }
}

async function removeWallpaper(): Promise<void> {
  saving.value = true;
  try {
    applyConfig(await window.sakura.clearWallpaper());
    toast.success('背景已移除');
  } catch (caught) {
    toast.error(caught instanceof Error ? caught.message : '移除失败');
  } finally {
    saving.value = false;
  }
}

/* ---------------- 拖动预览 ---------------- */

/*
 * 拖动时只改 store（即时可见），松手才写盘——和歌词字号/透明度同一套做法。
 * 每拖一格都写一次配置会让 SQLite 被高频写入，而且 IPC 往返会拖慢滑杆。
 */

function commitWallpaperBlur(value: number): void {
  void patch({ wallpaperBlur: value }, `背景模糊：${value}px`);
}

function commitWallpaperOpacity(value: number): void {
  const ratio = value / 100;
  void patch({ wallpaperOpacity: ratio }, `背景不透明度：${Math.round(ratio * 100)}%`);
}

function commitWallpaperDim(value: number): void {
  const ratio = value / 100;
  void patch({ wallpaperDim: ratio }, `背景遮罩：${Math.round(ratio * 100)}%`);
}

function commitSidebarBlur(value: number): void {
  void patch({ sidebarBlur: value }, `侧边栏模糊：${value}px`);
}

function commitSidebarOpacity(value: number): void {
  const ratio = value / 100;
  void patch({ sidebarOpacity: ratio }, `侧边栏不透明度：${Math.round(ratio * 100)}%`);
}

function commitPlayerBarBlur(value: number): void {
  void patch({ playerBarBlur: value }, `播放条模糊：${value}px`);
}

function commitPlayerBarOpacity(value: number): void {
  const ratio = value / 100;
  void patch({ playerBarOpacity: ratio }, `播放条透明度：${Math.round(ratio * 100)}%`);
}

/* ---------------- 恢复默认 ---------------- */

/**
 * 外观区是否偏离了默认值。
 *
 * 用来禁用「恢复默认」按钮：全都还是默认值时它没有意义，灰掉比点下去
 * 什么都不发生要好。只算外观区的字段，不碰背景图本身——用户选了图之后
 * 点「恢复默认」，该重置的是那几个数值，不是把他选的图删了。
 */
const appearanceDirty = computed(() => {
  const c = config.value;
  if (!c) return false;
  return (
    c.wallpaperBlur !== 24 ||
    c.wallpaperOpacity !== 1 ||
    c.wallpaperDim !== 0.35 ||
    c.sidebarBlur !== null ||
    c.sidebarOpacity !== null ||
    c.playerBarBlur !== null ||
    c.playerBarOpacity !== 0.84
  );
});

/**
 * 一次把所有外观设置恢复默认。
 *
 * 七个字段一起提交（而不是逐项 await）：这是一次原子操作，
 * 用户点一下就该全部回到默认，中间态没有意义，也省几次 IPC。
 *
 * 一律置 null 表示「没调过」，与主进程的清洗规则一致。
 */
async function resetAppearance(): Promise<void> {
  await patch(
    {
      wallpaperBlur: 24,
      wallpaperOpacity: 1,
      wallpaperDim: 0.35,
      sidebarBlur: null,
      sidebarOpacity: null,
      playerBarBlur: null,
      playerBarOpacity: 0.84,
    },
    '外观已恢复默认',
  );
}
</script>

<template>
  <SettingSection
    icon="palette"
    title="外观"
    desc="明暗与配色在右上角的调色板里切换，这里调的是各个表面自己的质感。"
    anchor="appearance"
  >
    <template #action>
      <!--
        一个总的重置，而不是每项旁边挂一个「跟随主题」。
        各项设置各配一个重置按钮，光是读那些按钮就比读滑杆费劲。
      -->
      <button
        type="button"
        class="option"
        :disabled="saving || !appearanceDirty"
        title="把外观区的所有设置恢复为默认值"
        @click="resetAppearance"
      >
        恢复默认
      </button>
    </template>

    <!--
      选图单独占一行，放在页签上方。

      它是个「选什么」的开关，不是「调多少」的参数——和下面那些滑杆
      不是一类东西。混进「主体」页签里，用户想换图得先切到那一页，
      而这个动作其实随时都可能发生。
    -->
    <div class="panel wallpaper-pick">
      <SettingRow
        title="自定义背景"
        :desc="
          config?.wallpaperFile
            ? '已设置背景图，可随时换一张或移除'
            : '支持 PNG / JPG / WebP / GIF / AVIF，最大 32 MB'
        "
      >
        <div class="wallpaper-actions">
          <button type="button" class="option" :disabled="saving" @click="chooseWallpaper">
            {{ config?.wallpaperFile ? '换一张' : '选择图片' }}
          </button>
          <button
            v-if="config?.wallpaperFile"
            type="button"
            class="option danger"
            :disabled="saving"
            @click="removeWallpaper"
          >
            移除
          </button>
        </div>
      </SettingRow>
    </div>

    <!--
      三个面板切换而不是一路堆下来。

      没选背景图时不显示这排页签：那时候没有任何滑杆可调，
      摆一排空页签只会让人困惑。选了图之后页签才出现。
    -->
    <div v-if="config?.wallpaperFile" class="appearance-tabs" role="tablist">
      <button
        v-for="tab in APPEARANCE_TABS"
        :key="tab.id"
        type="button"
        role="tab"
        class="appearance-tab"
        :class="{ active: appearanceTab === tab.id }"
        :aria-selected="appearanceTab === tab.id"
        @click="appearanceTab = tab.id"
      >
        {{ tab.label }}
      </button>
    </div>

    <!-- ---------- 主体 ---------- -->
    <div v-if="config?.wallpaperFile && appearanceTab === 'body'" class="panel">
      <SettingSlider
        title="图片模糊"
        desc="把背景虚化，前景的文字和图标更容易看清"
        :value="wallpaperBlur"
        :min="0"
        :max="64"
        :step="2"
        :display="`${wallpaperBlur}px`"
        :disabled="saving"
        @preview="wallpaper.preview({ blur: $event })"
        @commit="commitWallpaperBlur"
      />

      <SettingSlider
        title="图片不透明度"
        desc="调低会让主题底色透出来，背景更淡"
        :value="Math.round(wallpaperOpacity * 100)"
        :min="10"
        :max="100"
        :step="5"
        :display="`${Math.round(wallpaperOpacity * 100)}%`"
        :disabled="saving"
        @preview="wallpaper.preview({ opacity: $event / 100 })"
        @commit="commitWallpaperOpacity"
      />

      <SettingSlider
        title="遮罩"
        desc="在背景上叠一层底色；强度越高前景越清楚，0 为原图直出"
        :value="Math.round(wallpaperDim * 100)"
        :min="0"
        :max="100"
        :step="5"
        :display="`${Math.round(wallpaperDim * 100)}%`"
        :disabled="saving"
        @preview="wallpaper.preview({ dim: $event / 100 })"
        @commit="commitWallpaperDim"
      />
    </div>

    <!-- ---------- 侧边栏 ---------- -->
    <div v-else-if="config?.wallpaperFile && appearanceTab === 'sidebar'" class="panel">
      <SettingSlider
        title="模糊"
        desc="侧边栏自己的毛玻璃强度；默认跟随主题（浅色 22px、深色 28px）"
        :value="sidebarBlurValue"
        :min="0"
        :max="64"
        :step="2"
        :display="`${sidebarBlurValue}px`"
        :disabled="saving"
        @preview="wallpaper.preview({ sidebarBlur: $event })"
        @commit="commitSidebarBlur"
      />

      <SettingSlider
        title="不透明度"
        :value="sidebarOpacityValue"
        :min="0"
        :max="100"
        :step="2"
        :display="`${sidebarOpacityValue}%`"
        :disabled="saving"
        @preview="wallpaper.preview({ sidebarOpacity: $event / 100 })"
        @commit="commitSidebarOpacity"
      >
        <template #desc>
          {{
            config?.wallpaperFile
              ? '调低让背景图透上来；默认 62%'
              : '没有背景图时默认不透明，调低会露出窗口底色'
          }}
        </template>
      </SettingSlider>
    </div>

    <!-- ---------- 播放条 ---------- -->
    <!--
      这里必须是 `v-else-if` 而不是 `v-else`。

      用 `v-else` 的话它是无条件的兜底分支：没有背景图时第一个面板
      （带 `config?.wallpaperFile`）不渲染，就轮到它接管，于是页签都
      没显示、播放条的滑杆却露在上面。
    -->
    <div v-else-if="config?.wallpaperFile" class="panel">
      <SettingSlider
        title="模糊"
        desc="播放条自己的毛玻璃强度；默认跟随主题（浅色 22px、深色 28px）"
        :value="playerBarBlurValue"
        :min="0"
        :max="64"
        :step="2"
        :display="`${playerBarBlurValue}px`"
        :disabled="saving"
        @preview="wallpaper.preview({ playerBarBlur: $event })"
        @commit="commitPlayerBarBlur"
      />

      <SettingSlider
        title="不透明度"
        desc="调低会让底下的内容透上来；文字与控制键始终有模糊垫底"
        :value="Math.round(playerBarOpacity * 100)"
        :min="30"
        :max="100"
        :step="2"
        :display="`${Math.round(playerBarOpacity * 100)}%`"
        :disabled="saving"
        @preview="wallpaper.preview({ playerBarOpacity: $event / 100 })"
        @commit="commitPlayerBarOpacity"
      />
    </div>
  </SettingSection>
</template>

<style scoped>
/* 选图那一行：单独一块，和下面的页签拉开距离。 */
.wallpaper-pick {
  margin-bottom: 14px;
}

/* 背景图的两个按钮：并排靠右，和右侧开关列对齐。 */
.wallpaper-actions {
  display: flex;
  flex: none;
  gap: 8px;
}

/*
 * 面板切换：分段控件（segmented control）。
 *
 * 浅灰底槽 + 淡染滑块 + 阴影，选中项「浮」在槽里。比起下划线式页签，
 * 这种样式把「当前在哪一档」表达得更硬——滑块是个实体，一眼就能看到。
 *
 * 三段等宽平分底槽：底槽本身会被父级（`.section` 是纵向 flex）拉到整宽，
 * 如果按钮只占内容宽度就会全挤在左边、右边空一大截。
 */
.appearance-tabs {
  display: flex;
  gap: 2px;
  margin-bottom: 12px;
  padding: 3px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: color-mix(in srgb, var(--text) 6%, transparent);
}

.appearance-tab {
  flex: 1;
  padding: 7px 0;
  border-radius: 7px;
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 600;
  text-align: center;
  transition:
    color var(--dur) var(--ease),
    background var(--dur) var(--ease),
    box-shadow var(--dur) var(--ease);
}

.appearance-tab:hover:not(.active) {
  color: var(--text);
}

/*
 * 选中态：主色调淡底 + 一圈同色描边 + 一层扩散阴影。
 *
 * 不用纯白：这个界面上到处是半透明的毛玻璃，一块纯白会显得「糊上去」
 * 且和周围脱节。改成主色调的淡染之后，滑块和选中文字是同一个色相。
 */
.appearance-tab.active {
  color: var(--accent);
  background: var(--accent-soft);
  box-shadow:
    0 0 0 1px color-mix(in srgb, var(--accent) 30%, transparent),
    0 1px 3px color-mix(in srgb, var(--shadow-color) 45%, transparent);
}
</style>
