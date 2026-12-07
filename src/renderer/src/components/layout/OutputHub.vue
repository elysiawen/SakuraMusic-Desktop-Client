<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import AppIcon from '@/components/common/AppIcon.vue';
import type { RemoteDevice } from '@/api/connect';
import { useDevicesStore } from '@/stores/devices';
import { usePlayerStore } from '@/stores/player';
import { isGroupOutput } from '@/stores/lan/fanout';

/**
 * 顶栏中部的「正在发生的事」胶囊。
 *
 * 三类状态收在这里，因为它们回答的是同一个问题——「声音现在还在别处吗」：
 *
 * - **投送**：本机的声音送去了局域网设备（DLNA / MiPlay，对端不需要装客户端）
 * - **我在跟随**：本机在镜像同账号另一台设备的播放
 * - **跟随我**：同账号的另一台设备在镜像本机的播放
 *
 * 后两者是 `devices` store 的「同账号设备同步」，和「一起听」房间无关：
 * 那套是两个人各自坐在自己机器上一起听，这里是同一个人的多台设备。
 *
 * 三类可以同时存在，所以不是互斥的开关，而是一组条目。
 *
 * ## 交互
 *
 * - 点胶囊：全部断开
 * - 悬停：展开下拉，逐条列出设备，每条右侧有单独断开
 */

const devices = useDevicesStore();
const player = usePlayerStore();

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

const visible = computed(
  () => castTargets.value.length > 0 || followers.value.length > 0 || followingDevice.value !== null,
);

/** 条目总数：投送、跟随本机、自己跟随，三类加起来。 */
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
</template>

<style scoped>
/* 居中在顶栏中部；顶栏是 drag 区，这里必须自己声明可交互。 */
.output-hub {
  position: absolute;
  left: 50%;
  z-index: 4;
  transform: translateX(-50%);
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
</style>
