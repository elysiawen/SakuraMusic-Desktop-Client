import type { Quality } from '@/api/types';
import { nowPlayingModeDef } from '@/components/nowPlaying/nowPlayingModes';
import { useTransport } from '@/composables/useTransport';
import { useCastSessions } from '@/composables/useCastSessions';
import { router } from '@/router';
import { useDevicesStore } from '@/stores/devices';
import { usePlayerStore } from '@/stores/player';
import { useRoomStore } from '@/stores/room';
import { useUiStore } from '@/stores/ui';
import type { NowPlayingOutputSnapshot, NowPlayingSnapshot } from './types';

/**
 * 弹出式播放窗口的「宿主桥」（主窗口侧）。
 *
 * 弹出窗口不持有音频：主窗口按节拍推快照（np:push），并执行弹出窗口发来的
 * 播放命令（np:command）。同时把「打开全屏歌词」的入口接管掉——弹出窗口开着
 * 时点封面 / 按 L 是把它叫到最前，而不是在主窗口里再叠一层覆盖层：
 * 播放页全局只有一份，要么弹出去了，要么在主程序里。
 */
export function initNowPlayingHost(): void {
  const player = usePlayerStore();
  const room = useRoomStore();
  const devices = useDevicesStore();
  const transport = useTransport();
  const ui = useUiStore();
  /** 跟随 + 单次两条投送路的统一清单（胶囊与弹窗镜像都读它）。 */
  const castSessions = useCastSessions();

  /** 独立播放窗口是否开着：决定快照要不要持续推、封面点击往哪走。 */
  let attached = false;
  let beat: number | undefined;

  /**
   * 投送 / 跟随的镜像。
   *
   * 弹出窗口是独立渲染进程，`player.remote` 和 `devices` store 都过不去
   * （前者是带方法的输出对象，不可序列化）。所以在这里算成纯数据推过去，
   * 那边只管显示。
   *
   * 清单本身由 `useCastSessions` 统一算：它同时包含「跟随本机播放」和
   * 「单次投送一首」两条路，弹窗那边不需要知道这个区别是怎么来的，
   * 只按 `mode` 分组显示即可。
   */
  function outputSnapshot(): NowPlayingOutputSnapshot {
    const cast = castSessions.sessions.value.map((item) => ({
      id: item.id,
      label: item.label,
      mode: item.mode,
      source: item.source,
      title: item.title,
    }));

    const followingId = devices.following;
    const following = followingId
      ? {
          id: followingId,
          label:
            devices.devices.find((item) => item.deviceId === followingId)?.name ?? '另一台设备',
        }
      : null;

    // 没连上时 selfId 是空串，`following === ''` 会误匹配，先挡掉。
    const followers = devices.selfId
      ? devices.others
          .filter((item) => item.online && item.state?.following === devices.selfId)
          .map((item) => ({ id: item.deviceId, label: item.name }))
      : [];

    /*
     * 会员借用请求。
     *
     * 必须在这里算：`room.entitlementRequestsForMe` 依赖 `myUserId`，而它是从
     * `members` 里 `mine` / `me` 推出来的——那两个标记由服务端**按收件方**填，
     * 只有主窗口这份准确。弹窗里没有这个上下文，只能吃算好的结果。
     */
    const shareRequests = room.entitlementRequestsForMe.map((item) => ({
      platform: item.platform,
      targetUserId: item.targetUserId,
      requestedBy: item.requestedBy,
      at: item.at,
    }));

    return { cast, following, followers, shareRequests };
  }

  function snapshot(): unknown {
    const state: NowPlayingSnapshot = {
      queue: player.queue,
      index: player.index,
      preferredPlatform: player.preferredPlatform,
      lyric: player.lyric,
      lyricLoading: player.lyricLoading,
      loading: player.loading,
      playing: player.playing,
      /*
       * 投放时推 `preciseTime()`，本地播放推 `currentTime`。
       *
       * 本地播放的 `currentTime` 本来就是连续的（`timeupdate` 约 4Hz），
       * 给采样值即可。投放时它来自 1.5 秒一次的设备轮询，是离散的——
       * 弹出窗口虽然会自己插值，但它不知道轮询节奏，只能按固定窗口猜：
       * 猜窄了字就一顿一顿，猜宽了会跑到实际播放前面。
       *
       * `preciseTime()` 内部按实测采样间隔定外推窗口，直接把外推好的
       * 连续值给过去，窗口那边就只剩「平滑跟随」一件事。
       */
      time: player.isRemote ? player.preciseTime() : player.currentTime,
      duration: player.duration,
      mode: player.mode,
      repeat: player.repeat,
      shuffle: player.shuffle,
      volume: player.volume,
      muted: player.muted,
      quality: player.quality,
      actualQuality: player.actualQuality,
      usingDirect: player.usingDirect,
      usingShared: player.usingShared,
      audioCache: player.audioCache,
      nowPlayingMode: ui.nowPlayingMode,
      // 时长按快照时刻推演成整秒再推：弹出窗口没有服务端时钟，不能自己再算一遍。
      room: {
        code: room.code,
        members: room.members,
        spectating: room.spectating,
        /*
         * 座位上的播放页把「是否在播」和「循环模式」指向房间而不是本地播放器
         * （见 `useTrack`），所以这两项必须跟着推，否则弹窗里的播放/暂停图标
         * 和模式图标会停在默认值上。
         */
        playing: room.playing,
        mode: room.playback?.mode ?? 'order',
        togetherSeconds: Math.floor(room.togetherLive()),
        togetherSessionSeconds: Math.floor(room.togetherSessionLive()),
      },
      output: outputSnapshot(),
    };
    // 过一道 JSON：顺手把响应式代理摊平，跨进程序列化万无一失。
    return JSON.parse(JSON.stringify(state));
  }

  function push(): void {
    window.sakura.nowPlaying.pushState(snapshot());
  }

  function startBeat(): void {
    if (beat !== undefined) return;
    // 250ms 一拍：进度在弹出窗口里由本地时钟插值，这里只对表。
    beat = window.setInterval(push, 250);
  }

  function stopBeat(): void {
    if (beat === undefined) return;
    window.clearInterval(beat);
    beat = undefined;
  }

  /* ---- 打开入口互斥：弹出模式下「打开全屏歌词」一律去独立窗口 ---- */

  ui.openLyrics = (): void => {
    // 弹出模式（窗口开着、或只是被 X 关掉了）：封面点击永远是独立窗口。
    if (attached || ui.nowPlayingPoppedOut) {
      // 已开着就是叫到最前，关着就重建——反正不再叠覆盖层。
      void window.sakura.nowPlaying.open(nowPlayingModeDef(ui.nowPlayingMode).stageTone === 'dark');
      return;
    }
    ui.lyricsOpen = true;
    // 两个浮层不同时开：队列会盖在歌词上，看着像没关掉。
    ui.queueOpen = false;
  };

  ui.toggleLyrics = (): void => {
    if (attached || ui.nowPlayingPoppedOut) {
      void window.sakura.nowPlaying.open(nowPlayingModeDef(ui.nowPlayingMode).stageTone === 'dark');
      return;
    }
    if (ui.lyricsOpen) ui.closeLyrics();
    else ui.openLyrics();
  };

  /* ---- 弹出窗口的命令在这里落地：真实动作做完立刻回一拍快照 ---- */

  window.sakura.nowPlaying.onCommand((command) => {
    // 弹出窗口的点击是「用户意图」：和主窗口的播放条一样走 transport 分发，
    // 一起听占着席位时落到 room，否则落到 player（见 useTransport 的说明）。
    switch (command.type) {
      case 'toggle':
        transport.toggle();
        break;
      case 'play':
        transport.play();
        break;
      case 'pause':
        transport.pause();
        break;
      case 'next':
        transport.next();
        break;
      case 'prev':
        transport.prev();
        break;
      case 'seek':
        transport.seek(command.seconds);
        break;
      case 'setVolume':
        player.setVolume(command.value);
        break;
      case 'toggleMute':
        player.toggleMute();
        break;
      case 'cycleMode':
        if (room.seatActive) room.cycleMode();
        else player.cycleMode();
        break;
      case 'setQuality':
        void player.setQuality(command.quality as Quality);
        break;
      case 'setNowPlayingMode':
        ui.setNowPlayingMode(command.mode);
        break;
      case 'playAt':
        transport.playAt(command.index);
        break;
      case 'removeFromQueueAt':
        if (room.seatActive) room.removeAt(command.index);
        else player.removeFromQueueAt(command.index);
        break;
      case 'clearQueue':
        // 房间队列由服务端权威维护，没有「清空」这个操作。
        if (!room.seatActive) player.clearQueue();
        break;
      case 'ackShare':
        // 弹窗里点了「同意 / 拒绝」：房间接口只能在主窗口调。
        room.ackEntitlement(command.platform, command.accept);
        break;
      case 'detachOutput':
        /*
         * 弹窗里点了胶囊的断开。真实输出都在本进程，替它执行。
         * 执行完下面统一 `push()`，弹窗那边下一拍就看不到这台了。
         */
        if (!command.target) {
          if (castSessions.sessions.value.length > 0) void castSessions.releaseAll();
          for (const follower of outputSnapshot().followers) {
            const device = devices.others.find((item) => item.deviceId === follower.id);
            if (device) void devices.cancelFollow(device);
          }
          if (devices.following) devices.stopFollowing();
          break;
        }
        if (command.target.kind === 'cast') {
          /*
           * 弹窗只传 id，不传「这是跟随还是单次」——它看不到也不该关心。
           * `release` 按 id 现在落在哪个 store 里自己路由。
           */
          void castSessions.release(command.target.id);
        } else if (command.target.kind === 'follower') {
          const device = devices.others.find((item) => item.deviceId === command.target?.id);
          if (device) void devices.cancelFollow(device);
        } else {
          devices.stopFollowing();
        }
        break;
      case 'popIn':
        // 缩回播放器：弹出模式结束，播放页回到主程序的覆盖层里。
        // 直接写状态、不走 openLyrics——这时独立窗口还没关完，会被重新叫回去。
        ui.nowPlayingPoppedOut = false;
        ui.lyricsOpen = true;
        ui.queueOpen = false;
        break;
      case 'navigate':
        // 弹出窗口的 afterEach 与顶部徽标可能各发一次，同路径别重复导航。
        if (router.currentRoute.value.fullPath !== command.path) void router.push(command.path);
        break;
    }
    push();
  });

  window.sakura.nowPlaying.onOpenChange((open) => {
    attached = open;
    if (open) {
      // 开窗就推一拍，弹出窗口的首帧不用等下个节拍。
      push();
      startBeat();
    } else {
      stopBeat();
    }
  });

  // 宿主重挂时（理论上只有一次）别丢现状：窗口可能已经开着。
  void window.sakura.nowPlaying.isOpen().then((open) => {
    attached = open;
    if (open) startBeat();
  });
}
