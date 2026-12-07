<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import AppIcon from '@/components/common/AppIcon.vue';
import type { RemoteDevice } from '@/api/connect';
import { useDevicesStore } from '@/stores/devices';
import { usePlayerStore } from '@/stores/player';
import { useRoomStore } from '@/stores/room';
import { isGroupOutput } from '@/stores/lan/fanout';
import { cachedImage } from '@/utils/cacheImage';

/**
 * 顶栏中部的「正在发生的事」。
 *
 * 四类状态收在这里，因为它们回答的是同一个问题——「声音现在还在别处吗」：
 *
 * - **投送**：本机的声音送去了局域网设备（DLNA / MiPlay，对端不需要装客户端）
 * - **我在跟随**：本机在镜像同账号另一台设备的播放
 * - **跟随我**：同账号的另一台设备在镜像本机的播放
 * - **一起听**：和另一个人在同一个房间里同步播放
 *
 * 前两类是 `devices` store 的「同账号设备同步」；最后一个是 `room` store
 * 的房间，是两个人各自坐在自己机器上听，和账号内多设备是两套东西。
 *
 * 可以同时存在，所以不是互斥开关，而是一组条目。
 *
 * ## 交互
 *
 * - 点胶囊：全部断开
 * - 悬停：展开下拉，逐条列出设备，每条右侧有单独断开
 * - 一起听另有自己的徽标（两个头像 + 回形针），悬停展开两人对置的悬浮窗，
 *   那套直接沿用全屏播放页 `TopActions.vue` 的样式与信息口径
 */

const devices = useDevicesStore();
const player = usePlayerStore();
const room = useRoomStore();
const router = useRouter();

/** 下拉展开状态：悬停或键盘聚焦时开。 */
const open = ref(false);

/**
 * 正在投送的设备。
 *
 * 单设备时 `remote` 就是普通输出，只有 `label`；多设备时是 `GroupOutput`，
 * 才有 `children` 可以逐台取名字。
 */
const castTargets = computed<{ id: string; label: string }[]>(() => {
  const output = player.remote;
  if (!output) return [];
  if (isGroupOutput(output)) {
    return output.children
      .filter((child) => child.alive !== false)
      .map((child) => ({ id: child.id, label: child.label }));
  }
  return output.targets.map((id) => ({ id, label: output.label }));
});

/** 本机正在跟随的那台设备。 */
const followingDevice = computed(() => {
  const id = devices.following;
  if (!id) return null;
  const device = devices.devices.find((item) => item.deviceId === id);
  return { id, label: device?.name ?? '另一台设备' };
});

/* ---------------- 一起听 ---------------- */

/**
 * 一起听徽标的显示条件：**占着席位**才算。
 *
 * 和全屏播放页 `TopActions.vue` 同一口径（`room.seatActive`）：旁观设备上
 * 播放归自己，房间只是「显示出来」，不该在顶栏冒充「本机在和大家一起听」。
 */
const inRoom = computed(() => room.seatActive);

/** 头像取昵称首字兜底（对方没设置头像时）。 */
function initial(nickname: string): string {
  return nickname.trim().slice(0, 1) || '友';
}

const partnerOnline = computed(() => room.partner?.online === true);

/**
 * 秒 → 「30 分钟」/「7 小时 11 分钟」。
 *
 * 这是悬浮窗里的时长口径，不是播放进度那种 0:30，所以单独一个函数。
 */
function formatSpan(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  if (total < 60) return '不到 1 分钟';
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours === 0) return `${minutes} 分钟`;
  return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
}

/** 悬浮窗里的两段时长：本次 / 累计，悬停期间每秒跟一下。 */
const roomTick = ref(0);
const tipSession = computed(() => {
  void roomTick.value;
  return formatSpan(room.togetherSessionLive());
});
const tipTotal = computed(() => {
  void roomTick.value;
  return formatSpan(room.togetherLive());
});

const tipOpen = ref(false);
let tipTimer: number | undefined;

function showTip(): void {
  tipOpen.value = true;
  if (tipTimer !== undefined) return;
  // 时长是按秒走的，悬停期间自己跟一下，别等下一次房间快照。
  tipTimer = window.setInterval(() => {
    roomTick.value += 1;
  }, 1000);
}

function hideTip(): void {
  tipOpen.value = false;
  if (tipTimer === undefined) return;
  window.clearInterval(tipTimer);
  tipTimer = undefined;
}

/** 点徽标去一起听页面：和全屏播放页那个徽标同一个去处。 */
function openTogether(): void {
  void router.push('/together');
}

/**
 * 正在跟随本机的设备。
 *
 * 判据是对端上报的状态里 `following === 本机 id`——每台设备都会把
 * 「我在跟着谁」写进自己的广播（见 `devices.ts` 的 snapshot），所以
 * 这里读到的就是对方亲口说的。
 *
 * 离线的不列：它连不上，写在这里只会让人以为还在同步。
 */
const followers = computed(() => {
  // 没连上时 selfId 是空串，`following === ''` 会误匹配，先挡掉。
  if (!devices.selfId) return [];
  return devices.others.filter(
    (device) => device.online && device.state?.following === devices.selfId,
  );
});

/** 胶囊上的一句话：数量多于一个时只说「几台」。 */
const summary = computed(() => {
  const parts: string[] = [];
  if (castTargets.value.length === 1) parts.push(`投送到 ${castTargets.value[0].label}`);
  else if (castTargets.value.length > 1) parts.push(`${castTargets.value.length} 台设备投送中`);
  if (followers.value.length === 1) parts.push(`${followers.value[0].name} 正在跟随`);
  else if (followers.value.length > 1) parts.push(`${followers.value.length} 台设备正在跟随我`);
  if (followingDevice.value) parts.push(`正在跟随 ${followingDevice.value.label}`);
  return parts.join(' · ');
});

/**
 * 有没有东西要显示。
 *
 * 一起听也算——它虽然是独立徽标，但同样挂在这个容器里，容器不显示它就没了。
 */
const visible = computed(
  () =>
    castTargets.value.length > 0 ||
    followers.value.length > 0 ||
    followingDevice.value !== null ||
    inRoom.value,
);

/**
 * 下拉里的条目总数：投送、跟随本机、自己跟随。
 *
 * **不算一起听**：它在下拉里没有行（单独一个徽标，悬浮窗也是自己的），
 * 算进来会让「只有一起听 + 一台投送」时莫名其妙地展开下拉。
 */
const totalCount = computed(
  () => castTargets.value.length + followers.value.length + (followingDevice.value ? 1 : 0),
);

/**
 * 只有一个设备时不展开下拉。
 *
 * 只有一条时下拉里就一行，和胶囊上写的是同一句话，展开纯属多余；
 * 而且那一行唯一的操作（断开）点胶囊本身也能做。两个以上才需要「看是哪几台」。
 */
const expandable = computed(() => totalCount.value > 1);

/** 胶囊本体有没有内容：只有一起听时它不出现（那件事由徽标表达）。 */
const showChip = computed(() => totalCount.value > 0);

/*
 * 不需要「能不能断开」的判断：胶囊显示出来就意味着至少有一类状态，
 * 而三类都有自己的断开方式（见 `detachAll`）。所以它永远可点。
 */

/**
 * 点胶囊：全部断开。
 *
 * 三类状态各自有断开方式，都算「全部」：
 * - 投送 → `detachRemote`（本机接着放）
 * - 跟随本机 → 逐台发 `unfollow`
 * - 本机跟随别人 → 自己停止跟随
 *
 * 一起听不在内：那是房间，断它等于退房，语义完全不同，走悬浮窗那边的入口。
 */
function detachAll(): void {
  if (castTargets.value.length > 0) void player.detachRemote(true);
  for (const follower of followers.value) void devices.cancelFollow(follower);
  if (followingDevice.value) devices.stopFollowing();
}

/** 断开单台投送设备：还有别的设备时只停这一台。 */
function detachCast(id: string): void {
  void player.removeRemoteTarget(id);
}

/** 请某台设备停止跟随本机。 */
function stopFollower(device: RemoteDevice): void {
  void devices.cancelFollow(device);
}

/** 本机停止跟随别人。 */
function stopFollowing(): void {
  devices.stopFollowing();
}

/*
 * 悬停展开的宽限期。
 *
 * 鼠标从胶囊移向下拉时中间会经过几像素的间隙，直接收起会让下拉「够不着」。
 * 留一小段延迟，指针进到下拉里就取消收起。
 */
let closeTimer: number | undefined;

function show(): void {
  if (closeTimer !== undefined) {
    window.clearTimeout(closeTimer);
    closeTimer = undefined;
  }
  // 只有一台时不展开：胶囊本身已经说清楚了。
  if (!expandable.value) return;
  open.value = true;
}

function hide(): void {
  if (closeTimer !== undefined) window.clearTimeout(closeTimer);
  closeTimer = window.setTimeout(() => {
    open.value = false;
    closeTimer = undefined;
  }, 140);
}

onBeforeUnmount(() => {
  if (closeTimer !== undefined) window.clearTimeout(closeTimer);
  if (tipTimer !== undefined) window.clearInterval(tipTimer);
});

/*
 * 设备从多台减到一台（断掉其中一台）时，下拉已经没内容可列了。
 * 直接收起，别留一个空壳浮在那里。
 */
watch(expandable, (can) => {
  if (!can) open.value = false;
});
</script>

<template>
  <div
    v-if="visible"
    class="output-hub no-drag"
    @mouseenter="show"
    @mouseleave="hide"
    @focusin="show"
    @focusout="hide"
  >
    <!--
      胶囊和它的下拉包在一起：下拉锚定的是这颗胶囊，不是整个 hub。
      hub 里并排放着一起听徽标，若让下拉相对 hub 居中，它会偏向两个元素的中点。
    -->
    <div v-if="showChip" class="hub-cast">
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

      <Transition name="hub-pop">
        <div v-if="open && expandable" class="output-pop popover" @pointerdown.stop>
        <!-- 投送中的设备：逐台可断 -->
        <template v-if="castTargets.length">
          <p class="eyebrow">投送中</p>
          <div v-for="target in castTargets" :key="`cast-${target.id}`" class="output-row">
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

        <!-- 跟随本机的设备 -->
        <template v-if="followers.length">
          <p class="eyebrow">正在跟随我</p>
          <div v-for="follower in followers" :key="`follow-${follower.deviceId}`" class="output-row">
            <span class="row-dot is-follow" />
            <span class="row-name">{{ follower.name }}</span>
            <button
              type="button"
              class="row-action"
              title="让它停止跟随"
              @click="stopFollower(follower)"
            >
              <AppIcon name="close" :size="11" />
            </button>
          </div>
        </template>

        <!-- 本机在跟随别人 -->
        <template v-if="followingDevice">
          <p class="eyebrow">正在跟随</p>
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
    </div>

    <!--
      一起听徽标：两个头像 + 回形针，和全屏播放页 TopActions 是同一套视觉。
      它不进上面的下拉——那是一组「设备」，而这是一个「房间」。
    -->
    <span v-if="inRoom" class="hub-together-wrap" @mouseenter="showTip" @mouseleave="hideTip">
      <button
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
      <Transition name="hub-tip">
        <span v-if="tipOpen" class="hub-tip popover" role="tooltip">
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
        </span>
      </Transition>
    </span>
  </div>
</template>

<style scoped>
/* 居中在顶栏中部；顶栏是 drag 区，这里必须自己声明可交互。 */
.output-hub {
  position: absolute;
  left: 50%;
  display: flex;
  align-items: center;
  gap: 8px;
  z-index: 4;
  transform: translateX(-50%);
}

/* 胶囊和它的下拉的定位上下文：下拉锚在这颗胶囊上，不是整个 hub。 */
.hub-cast {
  position: relative;
  display: inline-flex;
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
  transform: translateX(-50%) translateY(-6px);
}

.output-pop {
  position: absolute;
  top: calc(100% + 6px);
  left: 50%;
  display: flex;
  width: 220px;
  flex-direction: column;
  gap: 2px;
  padding: 8px;
  transform: translateX(-50%);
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
  transition:
    border-color var(--dur-fast) var(--ease),
    background var(--dur-fast) var(--ease),
    box-shadow var(--dur-fast) var(--ease),
    transform var(--dur-fast) var(--ease);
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
 * 和 .popover 一样的分层背景；`pointer-events: none` 很关键——
 * 它盖在鼠标位置附近，能收到事件就会和 mouseenter/leave 打架、来回闪。
 */
.hub-tip {
  position: absolute;
  top: calc(100% + 8px);
  left: 50%;
  z-index: 20;
  display: flex;
  width: 272px;
  flex-direction: column;
  padding: 14px 16px 12px;
  border-radius: var(--radius-md);
  pointer-events: none;
  transform: translateX(-50%);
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
  transform: translateX(-50%) translateY(-4px);
}
</style>
