<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import AppIcon from '@/components/common/AppIcon.vue';
import OutputHub from '@/components/layout/OutputHub.vue';
import QueueButton from '@/components/layout/QueueButton.vue';
import { useUiStore } from '@/stores/ui';
import { useNowPlayingOutputMirror } from '@/nowPlaying/remote';
import ModePicker from './ModePicker.vue';
import { nowPlayingModeDef } from './nowPlayingModes';

/**
 * 全屏播放页的顶栏内容：左边「收起 + 弹出 + 状态胶囊」，右边「样式菜单 /
 * 队列 / 窗口按钮」。所有播放页样式共享，唯一的一份。
 *
 * 左边这簇的顺序是「收起 → 弹出 → 胶囊」：胶囊会随投送状态出现/消失，
 * 放在最右边，出现时不会把左边的固定按钮挤动。
 *
 * 播放页样式的约定是「一个文件自治整个页面」——背景、歌词排版、底部播放条
 * 都归样式自己发挥；唯独顶栏这条保持统一，新样式把 `<TopActions />`
 * 放进自己的 `<header class="... drag">` 就行，不要自己重写。样式自己的额外
 * 动作走 `#extra` 插槽，统一排在样式菜单左边。
 *
 * 根元素刻意不带 `no-drag`：两侧操作区之间的留白仍是窗口拖动区，标题栏上的
 * 双击最大化也照常；两个操作区各自 `no-drag` 并拦下双击，免得点按钮触发最大化。
 *
 * 窗口按钮只在 Windows/Linux 出现（macOS 的红绿灯在左边，由系统画）。
 */
const ui = useUiStore();

const isMac = window.sakura.platform === 'darwin';
/** 弹出式播放窗口里不显示播放列表以外的页面动作。 */
const isPopOut = new URLSearchParams(window.location.search).get('window') === 'nowplaying';
/**
 * 弹出窗口拿不到 `player.remote` 和 `devices` store，投送/跟随要看主窗口推来的镜像。
 * 覆盖层里是 null，`OutputHub` 自己读本进程的 store。
 */
const outputMirror = isPopOut ? useNowPlayingOutputMirror() : null;
/** 深色场景（沉浸/雾笺/绘光/町景）的浮层要跟着场景走深色，不是跟全局主题。 */
const stageTone = computed(() => nowPlayingModeDef(ui.nowPlayingMode).stageTone);
const maximized = ref(false);
let unsubscribeMaximized: (() => void) | null = null;

/**
 * 收起按钮，覆盖层与弹出窗口共用（行为按窗口区分）：
 * 覆盖层里 =「收起歌词（Esc）」，关掉覆盖层而已；
 * 弹出窗口里 =「缩回播放器」——弹出模式结束，播放页回到主程序的覆盖层里。
 * 只关窗口（X / Esc）不算数：下次打开还是弹出。
 */
function collapse(): void {
  if (!isPopOut) {
    ui.closeLyrics();
    return;
  }
  // 缩回播放器：先告诉主窗口收摊（清弹出模式、开覆盖层），再关掉自己。
  window.sakura.nowPlaying.sendCommand({ type: 'popIn' });
  void window.sakura.nowPlaying.closeWindow();
}

/** 弹出为独立窗口：播放页全局只有一份，弹出后主窗口里的覆盖层随即收起。 */
async function popOut(): Promise<void> {
  // 先记住弹出模式：此后封面点击 / L 一律去独立窗口，不再叠覆盖层。
  ui.nowPlayingPoppedOut = true;
  await window.sakura.nowPlaying.open(nowPlayingModeDef(ui.nowPlayingMode).stageTone === 'dark');
  ui.closeLyrics();
}

function minimize(): void {
  void window.sakura.windowControls.minimize();
}

async function toggleMaximize(): Promise<void> {
  if (isMac) return;
  maximized.value = await window.sakura.windowControls.toggleMaximize();
}

function close(): void {
  void window.sakura.windowControls.close();
}

onMounted(() => {
  if (!isMac) {
    void window.sakura.windowControls.isMaximized().then((value) => {
      maximized.value = value;
    });
    unsubscribeMaximized = window.sakura.windowControls.onMaximizedChange((value) => {
      maximized.value = value;
    });
  }
});

onBeforeUnmount(() => {
  unsubscribeMaximized?.();
});
</script>

<template>
  <!-- 根元素是标题栏的拖动区，两簇按钮各自 no-drag 接管点按 -->
  <div class="np-topbar">
    <div class="np-top-left no-drag" @dblclick.stop>
      <button
        type="button"
        class="btn-icon"
        :title="isPopOut ? '缩回播放器' : '收起歌词（Esc）'"
        @click="collapse"
      >
        <AppIcon :name="isPopOut ? 'pop-in' : 'chevron-down'" :size="isPopOut ? 18 : 20" />
      </button>
      <button
        v-if="!isPopOut"
        type="button"
        class="btn-icon"
        title="弹出为独立窗口"
        @click="popOut"
      >
        <AppIcon name="external" :size="18" />
      </button>
      <!--
        状态胶囊：投放 / 跟随 / 一起听，和主窗口顶栏是同一个组件。

        深色舞台样式（沉浸/雾笺/绘光/町景）传 tone="dark"，浮层跟着场景走，
        别让半透明玻璃底透出背后的封面。

        `remote` 显式标出「我是弹窗」：那个进程里没有真实输出，
        只能读主窗口推来的 `mirror`。
      -->
      <OutputHub
        inline
        :tone="stageTone === 'dark' ? 'dark' : 'auto'"
        :remote="isPopOut"
        :mirror="outputMirror"
        :auto-suppressed="!isPopOut && !ui.lyricsOpen"
      />
    </div>

    <div class="np-top-actions no-drag" @dblclick.stop>
      <!-- 样式自己的动作（如町景的取景）：排在样式菜单左边，以后有多余按钮就往这里加 -->
      <slot name="extra" />
      <!-- 样式菜单：注册表里有多少种播放页样式，这里就列多少种 -->
      <ModePicker :stage-tone="stageTone" />
      <!-- 队列：这里在页面顶部，面板必须向下弹（弹出窗口里也保留） -->
      <QueueButton placement="down" :size="18" :stage-tone="stageTone" />

      <template v-if="!isMac">
        <span class="action-divider" aria-hidden="true" />
        <div class="window-controls">
          <button class="window-button" type="button" aria-label="最小化" @click="minimize">
            <AppIcon name="minimize" :size="15" />
          </button>
          <button
            class="window-button"
            type="button"
            :aria-label="maximized ? '还原' : '最大化'"
            @click="toggleMaximize"
          >
            <AppIcon :name="maximized ? 'restore' : 'maximize'" :size="13" />
          </button>
          <button class="window-button is-close" type="button" aria-label="关闭" @click="close">
            <AppIcon name="close" :size="15" />
          </button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
/* 整条顶栏内容铺满标题栏：两侧收着按钮，中间留白归拖动区。 */
.np-topbar {
  display: flex;
  min-width: 0;
  flex: 1;
  align-items: center;
  justify-content: space-between;
  padding: 0 14px 0 16px;
}

.np-top-left {
  display: flex;
  align-items: center;
  gap: 10px;
}

.np-top-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

/* 页面操作与窗口按钮之间的一道竖线 */
.action-divider {
  width: 1px;
  height: 18px;
  margin: 0 6px;
  background: var(--border-strong);
}

.window-controls {
  display: flex;
  align-items: center;
  gap: 1px;
  margin-right: -2px;
}

.window-button {
  display: grid;
  width: 36px;
  height: 30px;
  place-items: center;
  border-radius: var(--radius-xs);
  color: var(--text-muted);
  transition:
    background var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease);
}

.window-button:hover {
  background: var(--surface-hover);
  color: var(--text);
}

.window-button.is-close:hover {
  background: #e5484d;
  color: #fff;
}
</style>
