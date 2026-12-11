<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import AppIcon from '@/components/common/AppIcon.vue';
import ShareConfirmModal from '@/components/room/ShareConfirmModal.vue';
import { useOutputHub } from '@/composables/useOutputHub';
import type { NowPlayingOutputSnapshot } from '@/nowPlaying/types';
import { cachedImage } from '@/utils/cacheImage';

/**
 * 顶栏那颗「正在发生的事」胶囊。
 *
 * 纯展示组件：状态与动作全在 `useOutputHub` 里，这里只负责画。
 * 两个宿主共用它——主窗口顶栏，以及全屏播放页左上角。
 *
 * 四类状态（投送 / 我在跟随 / 跟随我 / 一起听）可以同时存在，
 * 所以是一组条目而不是互斥开关：
 *
 * - 点胶囊：全部断开
 * - 悬停：展开下拉，逐条列出设备，每条右侧有单独断开
 * - 一起听另有自己的徽标（两个头像 + 回形针），悬停展开两人对置的悬浮窗
 */
/**
 * `tone` 只影响下拉与悬浮窗的配色：全屏播放页的深色舞台样式（沉浸/雾笺/
 * 绘光/町景）上要盖深色浮层，否则半透明的玻璃底会透出背后的封面。
 *
 * `inline` 决定根元素怎么定位：
 * - `false`（主窗口顶栏）：绝对定位居中在标题栏中部，和搜索框、账户区分开
 * - `true`（播放页左上角）：跟着父级 flex 流走，因为那边本来就是一条按钮队列
 *
 * `mirror` 是弹出式播放窗口专用的输出镜像。那个窗口是独立渲染进程，
 * 拿不到 `player.remote` 和 `devices` store，由主窗口算好推过来。
 *
 * `remote` 显式说明「我是弹窗那一侧」，不要靠 `mirror` 有没有值去猜：
 * 快照到达前它是 `null`，那时仍然是弹窗，断开动作照样要转发回主窗口。
 *
 * `autoSuppressed` 为真时不自动弹出会员请求的悬浮窗。顶栏和全屏播放页
 * 各挂一个，两边读同一份请求，不压就会同时弹两个框。
 */
const props = withDefaults(
  defineProps<{
    tone?: 'auto' | 'dark';
    inline?: boolean;
    /** 自己是弹出窗口：一切真实输出都在主窗口，只读 `mirror`、断开走命令。 */
    remote?: boolean;
    mirror?: NowPlayingOutputSnapshot | null;
    /** 自己被盖住了（全屏播放页打开时的顶栏）：不自动弹会员请求。 */
    autoSuppressed?: boolean;
  }>(),
  { tone: 'auto', inline: false, remote: false, mirror: null, autoSuppressed: false },
);

const mirrorRef = computed<NowPlayingOutputSnapshot | null>(() => props.mirror);
const suppressedRef = computed(() => props.autoSuppressed);
const hub = useOutputHub(props.remote ? mirrorRef : undefined, suppressedRef);

const {
  room,
  followTargets,
  singleTargets,
  followingDevice,
  followers,
  inRoom,
  partnerOnline,
  shareRequests,
  PLATFORM_LABEL,
  askShare,
  confirmShare,
  cancelShare,
  shareConfirm,
  rejectShare,
  initial,
  tipSession,
  tipTotal,
  tipOpen,
  showTip,
  hideTip,
  openTogether,
  summary,
  showChip,
  expandable,
  visible,
  detachAll,
  detachCast,
  stopFollower,
  stopFollowing,
  open,
  show,
  hide,
} = hub;

/** 深色浮层：`tone="dark"` 固定深色，`auto` 跟随全局主题。 */
const popDark = props.tone === 'dark';

/* ---------------- 浮层定位 ---------------- */

const castRef = ref<HTMLElement | null>(null);
const popRef = ref<HTMLElement | null>(null);
const togetherRef = ref<HTMLElement | null>(null);
const tipRef = ref<HTMLElement | null>(null);

const popStyle = ref<Record<string, string>>({});
const tipStyle = ref<Record<string, string>>({});

/**
 * 把一个浮层摆到锚点正下方，并夹进视口。
 *
 * 为什么不用纯 CSS 的 `left: 50%` + `translateX(-50%)`：
 * 悬浮窗宽 272px，居中要求锚点左右各留 136px。播放页的徽标贴在左上角、
 * 主窗口的胶囊也可能被挤到边上，这时它有一半会跑到窗口外被裁掉。
 *
 * 所以按锚点实际位置算一次，优先居中对齐，碰到哪边就越界改贴边，
 * 至少保证整块可见。`fixed` 定位顺带避开祖先的 `overflow` 裁剪。
 */
function placeBelow(
  anchor: HTMLElement | null,
  panel: HTMLElement | null,
  fallbackWidth: number,
): Record<string, string> {
  if (!anchor) return {};
  const rect = anchor.getBoundingClientRect();
  /*
   * 全 0 说明锚点还没完成布局（`display: none` 期间、或组件刚挂载）。
   * 这时算出来会是负坐标，浮层直接飞到窗口外，不如先不动——
   * 下一帧的 `resize` 或下一次打开会补上。
   */
  if (rect.width === 0 && rect.height === 0) return {};

  // 首帧（Transition 刚插入）可能还没量到宽度，退回调用方给的默认值。
  const width = panel?.offsetWidth || fallbackWidth;
  const margin = 8;
  const viewport = document.documentElement.clientWidth;

  let left = rect.left + rect.width / 2 - width / 2;
  const maxLeft = viewport - width - margin;
  if (left > maxLeft) left = maxLeft;
  if (left < margin) left = margin;

  return { position: 'fixed', top: `${rect.bottom + 8}px`, left: `${left}px` };
}

function placePop(): void {
  popStyle.value = placeBelow(castRef.value, popRef.value, 220);
}

function placeTip(): void {
  tipStyle.value = placeBelow(togetherRef.value, tipRef.value, 272);
}

/*
 * 定位必须和「打开」在同一次渲染里完成。
 *
 * 之前是先 `tipOpen = true`、等 `nextTick` 再算位置，于是浮层会先以
 * **没有 position/top/left** 的状态渲染一帧——那一帧它按普通文档流排，
 * 跑到左上角去、被窗口裁掉一半（就是那个「第一次移上去位置是错的」）。
 * 鼠标移开再移上去时 `tipStyle` 已经算过了，所以看起来又正常。
 *
 * 用 `flush: 'sync'` 让回调在 `tipOpen` 赋值的那一刻同步执行：锚点（徽标）
 * 一直都在，量得到；宽度有 fallback（就是 CSS 里写死的那个值），不需要
 * 等浮层渲染出来再量。这样样式和显示同一次更新，不会出现中间态。
 */
watch(
  open,
  (value) => {
    if (value) placePop();
  },
  { flush: 'sync' },
);

watch(
  tipOpen,
  (value) => {
    if (value) placeTip();
  },
  { flush: 'sync' },
);

function replaceAll(): void {
  placePop();
  placeTip();
}

onMounted(() => {
  window.addEventListener('resize', replaceAll);
});

onBeforeUnmount(() => {
  window.removeEventListener('resize', replaceAll);
});
</script>

<template>
  <!--
    **外层这个 `v-if` 必须包在 `<Transition>` 里。**

    之前是裸的 `v-if="visible"`：开始投送时整个 hub（含胶囊）一次性挂载，
    而 `<Transition>` 默认**不给首次挂载播动画**——所以胶囊是硬切出来的，
    内层那套 `chip-enter-active` 一次都没跑过。

    加 `appear` 让首次挂载也走 enter 流程。

    断开投送时 `visible` 变 false，整个 hub 会被卸载——内层胶囊的 leave
    动画同样来不及播（父节点已经没了）。所以外层也得有 `<Transition>`，
    让「整个 hub 消失」这件事自己走一遍离场。
  -->
  <Transition name="hub-fade" appear>
  <div
    v-if="visible"
    class="output-hub no-drag"
    :class="{ 'is-inline': props.inline }"
    @mouseenter="show"
    @mouseleave="hide"
    @focusin="show"
    @focusout="hide"
  >
    <!--
      入场动画：圆点先浮现，再展开成胶囊；收起来反向。

      ## 为什么用 `clip-path` 而不是 `width` / `scaleX`

      `width` 不能过渡到 `auto`；用 `max-width` 过渡的话曲线跟着最大宽度
      走，前 80% 时间看起来没动、最后 20% 突然长完。
      `scaleX` 会把里面的文字和图标一起横向压扁，展开过程中文字是变形的。

      `clip-path: inset(...)` 只裁不缩，文字始终是正常比例，只是「露出来」
      多少；而且走合成层，不触发重排。

      ## 展开锚点为什么在圆点上

      圆点（`.output-dot`）是胶囊的第一个子元素，`padding-left: 10px`，
      所以它的圆心离左边缘约 13px。

      从**左边缘**开始展开（`inset(0 calc(100% - 13px) 0 0)`）意味着：
      第一帧只有圆点所在的那一小条可见，然后胶囊向右长出去。圆点从第一帧
      就在正确位置，不需要替身，也不会出现「两个圆点交接」的瞬间。

      从**中心**展开虽然更「对称」，但圆点在左端会被裁到 50% 之后才出现，
      和圆点先浮现的意图矛盾。

      ## `:duration` 必须显式给

      Vue 的 `<Transition>` 靠读**根元素**的 `transition`/`animation` 时长
      来决定何时移除 `enter-active` 类。这里的动画全在子元素
      `.output-chip` 上，根元素 `.hub-cast` 没有动画——不显式指定的话
      Vue 会认为「时长为 0」，立刻摘掉 `enter-active`，动画根本不会播。
    -->
    <Transition name="chip" appear :duration="{ enter: 420, leave: 340 }">
      <div v-if="showChip" ref="castRef" class="hub-cast">
        <button type="button" class="output-chip" title="点击断开全部" @click="detachAll">
          <span class="output-dot" />
          <AppIcon name="cast" :size="11" />
          <span class="output-name">{{ summary }}</span>
          <!-- 只有一台时没有下拉，箭头也就不该出现。 -->
          <template v-if="expandable">
            <AppIcon v-if="open" name="chevron-up" :size="11" />
            <AppIcon v-else name="chevron-down" :size="11" />
          </template>
        </button>

      <Teleport to="body">
        <Transition name="hub-pop">
          <div
            v-if="open && expandable"
            ref="popRef"
            class="output-pop popover"
            :class="{ 'is-dark': popDark }"
            :style="popStyle"
            @pointerdown.stop
            @mouseenter="show"
            @mouseleave="hide"
          >
        <!--
          投送分两段：跟着本机放的那几台、只放投过来那一首的那几台。
          混在一起列会让「断开」的含义变得含混——前者断开是声音收回本机，
          后者断开只是让那台停下。
        -->
        <template v-if="followTargets.length">
          <p class="eyebrow">跟随本机播放</p>
          <div v-for="target in followTargets" :key="target.key" class="output-row">
            <span class="row-dot" />
            <span class="row-name">{{ target.label }}</span>
            <button
              type="button"
              class="row-action"
              title="断开这台"
              @click="detachCast(target.id)"
            >
              <AppIcon name="close" :size="11" />
            </button>
          </div>
        </template>

        <template v-if="singleTargets.length">
          <p class="eyebrow">单次投送</p>
          <div v-for="target in singleTargets" :key="target.key" class="output-row">
            <span class="row-dot is-single" />
            <span class="row-copy">
              <span class="row-name">{{ target.label }}</span>
              <span v-if="target.title" class="row-sub">{{ target.title }}</span>
            </span>
            <button
              type="button"
              class="row-action"
              title="退出这台的投送"
              @click="detachCast(target.id)"
            >
              <AppIcon name="close" :size="11" />
            </button>
          </div>
        </template>

        <!-- 跟随本机的设备 -->
        <template v-if="followers.length">
          <p class="eyebrow">跟随我的设备</p>
          <div v-for="follower in followers" :key="`follow-${follower.id}`" class="output-row">
            <span class="row-dot is-follow" />
            <span class="row-name">{{ follower.label }}</span>
            <button
              type="button"
              class="row-action"
              title="让它停止跟随"
              @click="stopFollower(follower.id)"
            >
              <AppIcon name="close" :size="11" />
            </button>
          </div>
        </template>

        <!-- 本机在跟随别人 -->
        <template v-if="followingDevice">
          <p class="eyebrow">我跟随的设备</p>
          <div class="output-row">
            <span class="row-dot is-follow" />
            <span class="row-name">{{ followingDevice.label }}</span>
            <button type="button" class="row-action" title="停止跟随" @click="stopFollowing">
              <AppIcon name="close" :size="11" />
            </button>
          </div>
        </template>
        </div>
        </Transition>
      </Teleport>
      </div>
    </Transition>

    <!--
      一起听徽标：两个头像 + 回形针，和全屏播放页 TopActions 是同一套视觉。
      它不进上面的下拉——那是一组「设备」，而这是一个「房间」。

      动画见下方 `.hub-together` 的注释：两个头像从中间分开、回形针随后接上。
      和胶囊那套「圆点 → 展开」是两条独立的线，因为结构不同——
      胶囊有一个可作锚点的圆点，徽标没有。
    -->
    <span v-if="inRoom" class="hub-together-wrap" @mouseenter="showTip" @mouseleave="hideTip">
      <button
        ref="togetherRef"
        type="button"
        class="hub-together"
        aria-haspopup="true"
        title="一起听"
        @click="openTogether"
        @focus="showTip"
        @blur="hideTip"
      >
        <span class="hub-avatar is-me">
          <img
            v-if="room.accountMember?.avatar"
            :src="cachedImage(room.accountMember.avatar)"
            alt=""
          />
          <template v-else>{{ initial(room.accountMember?.nickname ?? '我') }}</template>
        </span>
        <span class="hub-clip" aria-hidden="true">
          <AppIcon name="paperclip" :size="13" />
        </span>
        <span class="hub-avatar" :class="{ 'is-empty': !room.partner }">
          <img v-if="room.partner?.avatar" :src="cachedImage(room.partner.avatar)" alt="" />
          <template v-else-if="room.partner">{{ initial(room.partner.nickname) }}</template>
          <AppIcon v-else name="user" :size="11" />
        </span>
      </button>

      <!-- 悬浮窗：两人对置 + 链接状态 + 本次/累计时长 -->
      <Teleport to="body">
        <Transition name="hub-tip">
          <span
            v-if="tipOpen"
            ref="tipRef"
            class="hub-tip popover"
            :class="{ 'is-dark': popDark }"
            :style="tipStyle"
            role="tooltip"
            @mouseenter="showTip"
            @mouseleave="hideTip"
          >
          <span class="hub-tip-pair">
            <span class="hub-tip-side">
              <span class="hub-tip-avatar is-me">
                <img
                  v-if="room.accountMember?.avatar"
                  :src="cachedImage(room.accountMember.avatar)"
                  alt=""
                />
                <template v-else>{{ initial(room.accountMember?.nickname ?? '我') }}</template>
              </span>
              <strong>{{ room.accountMember?.nickname ?? '我' }}</strong>
              <small>{{ room.accountMember?.deviceName ?? '本机' }}</small>
            </span>

            <span class="hub-tip-link" :class="{ live: partnerOnline }">
              <AppIcon name="link" :size="12" />
              <span>{{ partnerOnline ? '同步中' : room.partner ? '等待重连' : '等待中' }}</span>
            </span>

            <span class="hub-tip-side">
              <template v-if="room.partner">
                <span class="hub-tip-avatar" :class="{ offline: !partnerOnline }">
                  <img v-if="room.partner.avatar" :src="cachedImage(room.partner.avatar)" alt="" />
                  <template v-else>{{ initial(room.partner.nickname) }}</template>
                  <span class="hub-tip-dot" :class="{ on: partnerOnline }" />
                </span>
                <strong>{{ room.partner.nickname }}</strong>
                <small>{{ partnerOnline ? room.partner.deviceName : '暂时离线' }}</small>
              </template>
              <template v-else>
                <span class="hub-tip-avatar is-empty">
                  <AppIcon name="user" :size="14" />
                </span>
                <strong>等待好友</strong>
                <small>把房间码发给 TA</small>
              </template>
            </span>
          </span>

          <span class="hub-tip-stats">
            <span class="hub-tip-stat">
              <span class="hub-tip-stat-label">
                <AppIcon name="clock" :size="12" />
                本次
              </span>
              <b>{{ tipSession }}</b>
            </span>
            <span class="hub-tip-stat">
              <span class="hub-tip-stat-label">
                <AppIcon name="refresh" :size="12" />
                累计
              </span>
              <b>{{ tipTotal }}</b>
            </span>
          </span>

          <!--
            会员借用请求：对方想用我的会员，等我点头。
            放在一起听悬浮窗里而不是另开一颗胶囊——这条请求只可能出现在房间里，
            而房间一定显示着这个徽标，挂在这里就不用多占顶栏一个位置。
          -->
          <span v-if="shareRequests.length" class="hub-tip-requests">
            <span
              v-for="item in shareRequests"
              :key="`share-${item.platform}`"
              class="hub-tip-request"
            >
              <span class="hub-tip-request-text">
                <AppIcon name="alert" :size="12" />
                {{ room.partner?.nickname ?? 'TA' }} 想用你的{{ PLATFORM_LABEL[item.platform] }}会员
              </span>
              <span class="hub-tip-request-actions">
                <button
                  type="button"
                  class="hub-tip-button is-primary"
                  @click="askShare(item.platform)"
                >
                  同意
                </button>
                <button type="button" class="hub-tip-button" @click="rejectShare(item.platform)">
                  拒绝
                </button>
              </span>
            </span>
          </span>
        </span>
        </Transition>
        </Teleport>
    </span>

    <!-- 借用会员的确认框：和一起听页面用的是同一个组件，措辞只该有一套。 -->
    <ShareConfirmModal
      :platform="shareConfirm"
      @cancel="cancelShare"
      @confirm="confirmShare"
    />
  </div>
  </Transition>
</template>

<style scoped>
/*
 * 默认（主窗口顶栏）：绝对定位居中在标题栏中部，避开搜索框和账户区。
 * 顶栏是 drag 区，`no-drag` 在模板上声明。
 */
.output-hub {
  position: absolute;
  left: 50%;
  display: flex;
  align-items: center;
  gap: 8px;
  z-index: 4;
  transform: translateX(-50%);
}

/* 播放页左上角：跟着父级 flex 流走，不需要那套居中定位。 */
.output-hub.is-inline {
  position: static;
  z-index: auto;
  transform: none;
}

/* 胶囊和它的下拉的定位上下文：下拉锚在这颗胶囊上，不是整个 hub。 */
.hub-cast {
  position: relative;
  display: inline-flex;
}

/* ==================== 入场动画：圆点 → 胶囊 ==================== */

/*
 * 外层 hub 的过渡：只做「让内层动画有机会播完」这件事。
 *
 * 为什么需要它：`visible` 变 false 时整个 hub 被卸载，内层胶囊的
 * leave 动画还没跑完父节点就没了——用户看到的是硬切。
 *
 * 所以外层给一个足够长的「空过渡」：`opacity` 只在最后 60% 才降，
 * 前面那段时间留给内层的收起动画。`duration` 必须 ≥ 内层 leave 总时长
 * （340ms），这里取 360ms。
 *
 * 进场几乎不做任何事（`opacity: 1` 立刻到位），因为进场该由内层的
 * 「圆点 → 胶囊」来表达，外层再淡入会显得重复。
 */
.hub-fade-enter-active {
  transition: none;
}

.hub-fade-leave-active {
  transition: opacity 140ms var(--ease) 220ms;
}

.hub-fade-leave-to {
  opacity: 0;
}

/*
 * 节拍（enter 共 420ms）：
 *
 *   0ms     圆点淡入 + 从 0.4 放大到 1（180ms，轻微过冲）
 *   70ms    胶囊从圆点位置向右展开（300ms）
 *   170ms   图标与文字淡入（170ms）
 *
 * 70ms 的圆点停留是刻意的：太短看不清「有个圆点」，太长每次投送都要等。
 *
 * ## 曲线
 *
 * 展开用 `--chip-open`：`cubic-bezier(0.22, 1.1, 0.36, 1)`。
 * 末端略微过冲（1.1 的控制点）再回落，给「展开」一点惯性——
 * 幅度很小，不会像弹簧那样跳。
 *
 * 收起用 `--chip-close`：`cubic-bezier(0.4, 0, 0.7, 0.4)`，纯加速收进去。
 * 收起该干脆，拖着反而烦。
 */
.hub-cast {
  --chip-open: cubic-bezier(0.22, 1.1, 0.36, 1);
  --chip-close: cubic-bezier(0.4, 0, 0.7, 0.4);
  --chip-radius: 13px;
  /*
   * 展开起点：等于胶囊高度 26px，让第一帧是一个**正圆**。
   *
   * 圆点在 `padding-left: 10px` 处、宽 6px，占据 10~16px，圆心在 13px。
   * 若把锚点设成 13px（圆心位置），圆点会被裁掉右半边——第一帧看到的
   * 是半个圆，不是「一个圆圈」。
   *
   * 取 26px 则第一帧是 26×26 + `round 13px` = 正圆，圆心 13px 正好落在
   * 圆心，圆点完整可见，外圈那 2px 呼吸光晕也在范围内。
   */
  --chip-anchor: 26px;
}

/*
 * 动画期间裁掉溢出：`clip-path` 只管视觉，按钮的 `border` 和
 * `box-shadow` 画在裁切区外，不裁会看到「幽灵边框」。
 */
.chip-enter-active .output-chip,
.chip-leave-active .output-chip,
.hub-cast .output-chip {
  overflow: hidden;
}

/*
 * **入场动画直接挂在基础规则上，不依赖 `-enter-active` 类。**
 *
 * 之前写在 `.chip-enter-active .output-chip` 里，结果一次都没播。
 * 原因是这个组件的挂载时机和 `<Transition>` 的类名约定对不上：
 *
 * - `visible`（外层 `v-if`）和 `showChip`（内层 `v-if`）几乎等价，
 *   两者在同一次渲染里一起变 true，内层 `<Transition>` 根本没观察到
 *   「从无到有」的过程；
 * - 加 `appear` 之后 Vue 用的是 `-appear-from/active/to` 这套类名，
 *   而不是 `-enter-*`，写在 `-enter-active` 上的规则依然匹配不到。
 *
 * 换个思路：CSS 动画在元素**被创建**时本来就会自动播放一次。胶囊是
 * `v-if` 出来的，挂载即新建，所以把动画写在 `.output-chip` 自己身上
 * 就够了，不需要任何过渡类名参与。
 *
 * 这样还顺带解决「只有一起听 → 开始投送」这种中途出现的情况：
 * 胶囊元素同样是新建的，动画照样播。
 */
.output-chip {
  animation: chip-open 300ms cubic-bezier(0.22, 1.1, 0.36, 1) 70ms both;
}

/*
 * 离场仍然走 `<Transition>`：`visible` 变 false 时元素要等动画播完才
 * 移除，这必须有过渡类名来告诉 Vue「还要多久」。
 *
 * 用**独立的 `chip-close` 关键帧**而不是给 `chip-open` 加 `reverse`：
 * 同名动画只改 `animation-direction` 不一定重新触发，容易变成瞬间跳变。
 */
.chip-leave-active .output-chip {
  animation: chip-close 200ms cubic-bezier(0.4, 0, 0.7, 0.4) both;
}

/*
 * **关键帧里不要用 `var()`。**
 *
 * `@keyframes` 中的自定义属性在部分 Chromium 版本上不会被重新求值——
 * 动画会静默失效（不报错，就是不播）。这是实测踩到的坑：把
 * `inset(0 calc(100% - var(--chip-anchor)) ...)` 换成固定值后立刻正常。
 *
 * 所以这里把 26px / 13px 直接写死。改 `padding-left` 时要同步改这里，
 * 但那个值本来也不会变（胶囊高度 26px、圆角 13px 都是设计定值）。
 */
@keyframes chip-open {
  from {
    clip-path: inset(0 calc(100% - 26px) 0 0 round 13px);
  }
  to {
    clip-path: inset(0 0 0 0 round 13px);
  }
}

@keyframes chip-close {
  from {
    clip-path: inset(0 0 0 0 round 13px);
  }
  to {
    clip-path: inset(0 calc(100% - 26px) 0 0 round 13px);
  }
}

/*
 * 圆点：入场时自己先浮现。同样挂在基础规则上，理由见上面 `.output-chip`。
 *
 * 它就在胶囊最左端，而 `clip-path` 的起点恰好保留了那一块，
 * 所以能完整显示。
 *
 * **必须同时声明 `breathe`**：`.output-dot` 原本有
 * `animation: breathe 2s infinite`，这里的规则会整个覆盖 `animation`
 * 简写，漏掉就再也不呼吸了。
 *
 * `breathe` 延迟 420ms 启动：入场那 400ms 里它既在放大又在缩放光晕，
 * 同时跑看起来在抖。
 */
.output-chip .output-dot {
  animation:
    chip-dot-in 180ms cubic-bezier(0.22, 1.1, 0.36, 1) both,
    breathe 2s ease-in-out 420ms infinite;
}

@keyframes chip-dot-in {
  from {
    opacity: 0;
    transform: scale(0.4);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}

/*
 * 图标与文字：延迟淡入 + 极轻微纵向位移。
 *
 * 不用横向位移——胶囊正在横向展开，文字再横向动会显得很乱。
 * 纵向 2px 的「浮上来」刚好够读出层次。
 *
 * `:not(.output-dot)` 把圆点排除在外，它有自己的一套。
 */
.output-chip > :not(.output-dot) {
  animation: chip-content-in 170ms var(--ease) 170ms both;
}

.chip-leave-active .output-chip > :not(.output-dot) {
  animation: chip-content-out 110ms var(--ease) both;
}

@keyframes chip-content-in {
  from {
    opacity: 0;
    transform: translateY(2px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes chip-content-out {
  from {
    opacity: 1;
    transform: none;
  }
  to {
    opacity: 0;
    transform: translateY(2px);
  }
}

/*
 * 减少动效：只保留淡入淡出，不做展开、不做缩放。
 *
 * `base.css` 的全局规则会把 `animation-duration` 压到 0.01ms，那会让
 * `chip-open` 直接跳到终态——视觉上等于没有展开，这是对的。
 *
 * 但全局规则**不碰 `animation-delay`**，于是文字会等 170ms 才「瞬间」
 * 出现，中间那段是 `opacity: 0`——看起来像胶囊先出现、文字晚一拍才蹦
 * 出来。所以这里把延迟也清零，让所有动画在同一帧完成。
 */
@media (prefers-reduced-motion: reduce) {
  .output-chip,
  .chip-leave-active .output-chip,
  .output-chip > :not(.output-dot),
  .chip-leave-active .output-chip > :not(.output-dot),
  .output-chip .output-dot {
    animation-delay: 0ms !important;
  }

  .output-chip .output-dot {
    animation: breathe 2s ease-in-out infinite;
  }
}

.output-chip {
  display: inline-flex;
  max-width: 340px;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 10px;
  border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
  border-radius: 13px;
  background: color-mix(in srgb, var(--accent) 10%, var(--surface-hover));
  color: var(--accent);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.2px;
  cursor: pointer;
  transition:
    background var(--dur-fast) var(--ease),
    border-color var(--dur-fast) var(--ease),
    box-shadow var(--dur-fast) var(--ease);
}

.output-chip:hover {
  background: color-mix(in srgb, var(--accent) 18%, var(--surface-hover));
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  box-shadow: 0 0 0 3px var(--accent-softer);
}

.output-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 小绿点：呼吸动画，表示「正在播放」。 */
.output-dot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: 50%;
  background: #22c55e;
  box-shadow: 0 0 0 2px color-mix(in srgb, #22c55e 25%, transparent);
  animation: breathe 2s ease-in-out infinite;
}

@keyframes breathe {
  0%,
  100% {
    box-shadow: 0 0 0 2px color-mix(in srgb, #22c55e 25%, transparent);
    opacity: 1;
  }
  50% {
    box-shadow: 0 0 0 5px color-mix(in srgb, #22c55e 10%, transparent);
    opacity: 0.7;
  }
}

/* ---------------- 下拉 ---------------- */

/*
 * 自己的过渡，不复用顶栏那个 `pop`。
 *
 * 那个带 `translateY` 位移，而这里靠 `translateX(-50%)` 居中——动画一旦
 * 覆盖 transform，下拉就会从中间弹到偏右。所以位移只做纵向，横轴保留居中。
 */
.hub-pop-enter-active,
.hub-pop-leave-active {
  transition:
    opacity var(--dur) var(--ease),
    transform var(--dur) var(--ease);
}

.hub-pop-enter-from,
.hub-pop-leave-to {
  opacity: 0;
  /* 只做纵向位移：横轴由脚本按视口算好，再叠 translateX 会把它推歪。 */
  transform: translateY(-6px);
}

/*
 * 定位（`top` / `left`）由脚本按锚点实际位置算，见 `placeBelow`：
 * 纯 CSS 的居中在胶囊贴边时会有一半跑出窗口。
 *
 * `position: fixed` 必须写在这里兜底：脚本算出来的样式是后注入的，
 * 少了这一条，浮层在那一瞬间会按普通文档流排，跑到左上角去。
 *
 * 它 Teleport 到了 body：`.output-hub` 带 `transform`，那会成为 fixed 的
 * 包含块，让脚本算的视口坐标全部错位。
 */
.output-pop {
  position: fixed;
  z-index: var(--z-overlay);
  display: flex;
  width: 220px;
  flex-direction: column;
  gap: 2px;
  padding: 8px;
}

.eyebrow {
  margin: 2px 0 4px;
  padding: 0 4px;
  color: var(--text-faint);
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.4px;
}

.output-row {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 4px;
  border-radius: var(--radius-sm);
  transition: background var(--dur-fast) var(--ease);
}

.output-row:hover {
  background: var(--surface-hover);
}

.row-dot {
  width: 5px;
  height: 5px;
  flex: none;
  border-radius: 50%;
  background: #22c55e;
}

.row-dot.is-follow {
  background: var(--accent);
}

/*
 * 单次投送的圆点是**空心**的。
 *
 * 实心绿点在这套视觉里的意思是「本机的声音正从这里出去」（跟随），
 * 而单次投送恰恰相反：本机在放自己的歌，那台设备只是被塞了一首。
 * 空心表示「它在放，但不是你的输出端」。
 */
.row-dot.is-single {
  background: transparent;
  box-shadow: inset 0 0 0 1.5px #22c55e;
}

/* 单次那两行：设备名 + 正在放的歌名，纵向两行。 */
.row-copy {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 1px;
}

/* 在 .row-copy 里改成按内容高度，别让基类的 `flex: 1` 把它纵向撑开。 */
.row-copy .row-name {
  flex: none;
}

.row-sub {
  overflow: hidden;
  color: var(--text-faint);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-name {
  flex: 1;
  overflow: hidden;
  color: var(--text);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.row-action {
  display: grid;
  width: 18px;
  height: 18px;
  flex: none;
  place-items: center;
  border-radius: 50%;
  color: var(--text-faint);
  opacity: 0;
  transition:
    background var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease),
    opacity var(--dur-fast) var(--ease);
}

.output-row:hover .row-action,
.row-action:focus-visible {
  opacity: 1;
}

.row-action:hover {
  background: color-mix(in srgb, #ef4444 14%, transparent);
  color: #ef4444;
}

/* ---------------- 会员借用请求 ---------------- */

/*
 * 待确认的请求块。
 *
 * 挂在一起听悬浮窗底部：这条请求只可能出现在房间里，而房间一定显示着
 * 一起听徽标，所以不用另开一颗胶囊去占顶栏。
 *
 * 上方画一条分隔线，和「本次 / 累计」那两行时长分开——
 * 那是只读信息，这是要动手的。
 */
.hub-tip-requests {
  display: flex;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
  flex-direction: column;
  gap: 8px;
}

.hub-tip-request {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.hub-tip-request-text {
  display: flex;
  /* 文案折行时图标留在第一行，不要被拉到两行中间。 */
  align-items: flex-start;
  gap: 5px;
  color: #f59e0b;
  font-size: 11.5px;
  line-height: 1.35;
  /* 昵称 + 平台名可能很长，允许折行，别撑破 272px 的浮层。 */
  white-space: normal;
  word-break: break-word;
}

/* 图标不参与压缩，否则长昵称会把它挤成一条线。 */
.hub-tip-request-text :deep(svg) {
  flex: none;
  margin-top: 1px;
}

.hub-tip-request-actions {
  display: flex;
  gap: 6px;
}

.hub-tip-button {
  flex: 1;
  padding: 4px 0;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  font-size: 11.5px;
  font-weight: 600;
  transition:
    background var(--dur-fast) var(--ease),
    border-color var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease);
}

.hub-tip-button:hover {
  border-color: var(--border-strong);
  background: var(--surface-hover);
  color: var(--text);
}

/* 同意是主操作：主题色实心，和一起听页面里那个 primary 按钮一致。 */
.hub-tip-button.is-primary {
  border-color: transparent;
  background: var(--accent);
  color: var(--accent-contrast);
}

.hub-tip-button.is-primary:hover {
  border-color: transparent;
  background: color-mix(in srgb, var(--accent) 84%, #000);
  color: var(--accent-contrast);
}

/* ---------------- 一起听徽标 ---------------- */

/* 徽标和悬浮窗的定位上下文。 */
.hub-together-wrap {
  position: relative;
  display: inline-flex;
}

/*
 * 两个圆形头像 + 中间竖立的回形针。
 *
 * 底色和胶囊同一套：主题色淡底 + 主题色描边，两个入口在顶栏里是一组的，
 * 不能一个是灰玻璃、一个是蓝胶囊。
 */
.hub-together {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid color-mix(in srgb, var(--accent) 30%, transparent);
  border-radius: 13px;
  background: color-mix(in srgb, var(--accent) 10%, var(--surface-hover));
  /*
   * 入场动画挂在基础规则上，不依赖 `-enter-active` 类。
   *
   * 理由和 `.output-chip` 完全一样（见那里的长注释）：这个组件的外层
   * `v-if` 会和内层 `v-if` 在同一次渲染里一起变 true，`<Transition>`
   * 观察不到「从无到有」，`-enter-active` 根本不会被加上。
   *
   * 徽标是 `v-if="inRoom"` 出来的，挂载即新建，CSS 动画会自动播一次。
   *
   * ## 为什么和胶囊不是同一套动画
   *
   * 胶囊有 `.output-dot` 可以当展开锚点，所以做「圆点 → 向右展开」。
   * 徽标没有这样的锚点——它是「头像 + 回形针 + 头像」三个并列元素。
   *
   * 所以给它一套符合自身语义的：**两个头像从中间向两侧分开，回形针
   * 随后在中间接上**。这个动作直接对应「两个人连起来了」，比单纯淡入
   * 更有表达力，而且和胶囊的「展开」在节奏上是同一族（都是横向生长）。
   */
  /*
   * 填充模式是 `backwards` 而不是 `both`。
   *
   * `both` 会让动画结束后**永久**保留最后一帧的 `transform: none`，
   * 而运行中/填充中的动画声明优先级高于普通声明——于是下面
   * `.hub-together:active { transform: scale(0.97) }` 被永久压住，
   * 按下没有反馈。
   *
   * `backwards` 只在动画开始前填充（那段 0% 状态用于避免闪一帧原尺寸），
   * 结束后释放 `transform`，`:active` / `:hover` 恢复正常。
   *
   * 同理，下面头像和回形针也都用 `backwards`。
   */
  animation: together-in 380ms cubic-bezier(0.22, 1.1, 0.36, 1) backwards;
  /*
   * `transition` 和 `animation` 同时存在没问题：前者管 `:hover` / `:active`
   * 的属性变化，后者管入场。两者作用于不同属性（transition 里没有
   * `opacity`，animation 里没有 `background`），不会互相干扰。
   */
  transition:
    border-color var(--dur-fast) var(--ease),
    background var(--dur-fast) var(--ease),
    box-shadow var(--dur-fast) var(--ease),
    transform var(--dur-fast) var(--ease);
}

@keyframes together-in {
  0% {
    opacity: 0;
    /* 从略窄一点展开，配合下面头像的位移 */
    transform: scaleX(0.82) scaleY(0.9);
  }
  40% {
    opacity: 1;
  }
  100% {
    opacity: 1;
    transform: none;
  }
}

/*
 * 两个头像：从中间向两侧分开。
 *
 * `.is-me` 是第一个（本机），向左走；最后一个（对方）向右走。
 * 用 `translateX` 而不是 `margin`——不触发布局，且能和父级的
 * `scaleX` 叠加出「撑开」的感觉。
 *
 * 位移量 6px：徽标整体才 26px 高、两个 20px 头像并排，位移再大就会
 * 明显看到两个头像「飞进来」，反而显得松散。
 */
.hub-together .hub-avatar:first-child {
  animation: together-split-left 380ms cubic-bezier(0.22, 1.1, 0.36, 1) backwards;
}

.hub-together .hub-avatar:last-child {
  animation: together-split-right 380ms cubic-bezier(0.22, 1.1, 0.36, 1) backwards;
}

@keyframes together-split-left {
  from {
    opacity: 0;
    transform: translateX(6px) scale(0.7);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

@keyframes together-split-right {
  from {
    opacity: 0;
    transform: translateX(-6px) scale(0.7);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

/*
 * 回形针最后接上：延迟 180ms，正好在两个头像分开到一半之后。
 *
 * 这个顺序是有意的——先看到「两个人」，再看到「连起来」，
 * 读起来是一个完整的句子。
 */
.hub-together .hub-clip {
  animation: together-clip-in 220ms cubic-bezier(0.22, 1.1, 0.36, 1) 180ms backwards;
}

@keyframes together-clip-in {
  from {
    opacity: 0;
    transform: rotate(-90deg) scale(0.5);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

.hub-together:hover {
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  background: color-mix(in srgb, var(--accent) 18%, var(--surface-hover));
  box-shadow: 0 0 0 3px var(--accent-softer);
}

.hub-together:active {
  transform: scale(0.97);
}

/*
 * 顶栏只有 26px 高，头像得比播放页那个 28px 小一号，
 * 否则撑破胶囊外框。
 *
 * 边框用主题色的半透明：底色已经是主题色淡底，灰边在上面对比不出来。
 */
.hub-avatar {
  display: grid;
  width: 20px;
  height: 20px;
  overflow: hidden;
  place-items: center;
  border: 1px solid color-mix(in srgb, var(--accent) 35%, transparent);
  border-radius: 50%;
  color: var(--accent);
  font-size: 9.5px;
  font-weight: 650;
}

/* 本机头像描一圈更实的主题色边，和对方区分开。 */
.hub-avatar.is-me {
  border-color: color-mix(in srgb, var(--accent) 70%, transparent);
}

.hub-avatar.is-empty {
  border-style: dashed;
  color: var(--accent);
  opacity: 0.55;
}

.hub-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

/* 回形针跟主题色走，和胶囊里那个 cast 图标一致。 */
.hub-clip {
  display: inline-flex;
  color: color-mix(in srgb, var(--accent) 70%, transparent);
}

/* ---------------- 一起听悬浮窗 ---------------- */

/*
 * 和 .popover 一样的分层背景。
 *
 * `position: fixed` 是兜底：脚本算出来的 `top` / `left` 是后注入的，
 * 少了这一条，浮层在那一瞬间会按普通文档流排，跑到左上角被裁掉。
 * 具体位置见 `placeBelow`。
 *
 * 浮层本体要能收鼠标（`pointer-events: auto`）：它挂在 body 上，
 * 鼠标从徽标移下来时会先离开徽标触发一次收起，进到浮层里能取消掉。
 * 这也是它必须 Teleport 的原因——留在 hub 里会被 `.output-hub` 的
 * `transform` 变成 fixed 的包含块，脚本算的视口坐标全错位。
 */
.hub-tip {
  position: fixed;
  z-index: var(--z-overlay);
  display: flex;
  width: 272px;
  flex-direction: column;
  padding: 14px 16px 12px;
  border-radius: var(--radius-md);
  pointer-events: auto;
}

/*
 * 深色舞台（沉浸/雾笺/绘光/町景）上浮层也要深色，否则半透明玻璃底
 * 会透出背后的封面。`is-dark` 只带深色文字/边框变量，在线点用深色场景的绿。
 */
.hub-tip.is-dark {
  --success: var(--dark-success);
}

.hub-tip-pair {
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: 8px;
}

.hub-tip-side {
  display: flex;
  min-width: 0;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  text-align: center;
}

.hub-tip-side strong {
  max-width: 100%;
  overflow: hidden;
  font-size: 12px;
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hub-tip-side small {
  max-width: 100%;
  overflow: hidden;
  color: var(--text-faint);
  font-size: 10.5px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hub-tip-avatar {
  position: relative;
  display: grid;
  width: 42px;
  height: 42px;
  overflow: hidden;
  place-items: center;
  border: 1px solid var(--border);
  border-radius: 50%;
  color: var(--accent);
  font-size: 15px;
  font-weight: 650;
}

.hub-tip-avatar.is-me {
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
}

.hub-tip-avatar.offline {
  opacity: 0.55;
}

.hub-tip-avatar.is-empty {
  border-style: dashed;
  color: var(--text-faint);
}

.hub-tip-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

/* 头像右下角的在线点，和一起听页面的两人对置一致。 */
.hub-tip-dot {
  position: absolute;
  right: 1px;
  bottom: 1px;
  width: 7px;
  height: 7px;
  border: 1.5px solid var(--surface-strong);
  border-radius: 50%;
  background: var(--border-strong);
}

.hub-tip-dot.on {
  background: var(--success);
}

.hub-tip-link {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  color: var(--text-faint);
  font-size: 10px;
  white-space: nowrap;
}

.hub-tip-link.live {
  color: var(--accent);
}

/* 统计两行：标签在左、时长在右，数值用主题色强调。 */
.hub-tip-stats {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}

.hub-tip-stat {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--text-muted);
  font-size: 11px;
}

.hub-tip-stat-label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.hub-tip-stat b {
  margin-left: auto;
  color: var(--accent);
  font-size: 11.5px;
  font-weight: 650;
}

.hub-tip-enter-active,
.hub-tip-leave-active {
  transition:
    opacity var(--dur-fast) var(--ease),
    transform var(--dur-fast) var(--ease);
}

.hub-tip-enter-from,
.hub-tip-leave-to {
  opacity: 0;
  /* 只做纵向位移：横轴由脚本按视口算好，再叠 translateX 会把它推歪。 */
  transform: translateY(-4px);
}
</style>
