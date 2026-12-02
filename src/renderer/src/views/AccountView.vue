<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { vipShareApi } from '@/api';
import { ApiError } from '@/api/client';
import { roomApi, type TogetherOverview, type TogetherPartner } from '@/api/rooms';
import type { Platform, VipShareMode, VipShareOverview } from '@/api/types';
import AppIcon from '@/components/common/AppIcon.vue';
import TogetherPartnerDialog from '@/components/common/TogetherPartnerDialog.vue';
import BindDialog from '@/components/library/BindDialog.vue';
import { useToast } from '@/composables/useToast';
import { useAuthStore } from '@/stores/auth';
import { useLibraryStore } from '@/stores/library';
import { usePlayerStore } from '@/stores/player';
import { cachedImage } from '@/utils/cacheImage';
import {
  avatarGradient,
  formatRelativeTime,
  formatSessionTime,
  formatTogetherDuration,
  platformName,
} from '@/utils/format';

/**
 * 账户中心：只放「身份」相关的东西——Sakura 账号资料、第三方音乐账号、密码与删号。
 * 外观、音质、快捷键这类偏好留在「设置」，两边互不重叠（与 web 端同一套划分）。
 */
const auth = useAuthStore();
const library = useLibraryStore();
const player = usePlayerStore();
const toast = useToast();
const router = useRouter();

const PLATFORMS: Platform[] = ['netease', 'qq'];

const nickname = ref('');
const avatarUrl = ref('');
const savingProfile = ref(false);

const oldPassword = ref('');
const newPassword = ref('');
const confirmPassword = ref('');
const savingPassword = ref(false);

const deletePassword = ref('');
const deleting = ref(false);

const bindTarget = ref<Platform | null>(null);
const refreshing = ref<Platform | null>(null);

/** 一起听总览：累计时长、一起听过的伙伴与次数。 */
const together = ref<TogetherOverview | null>(null);
const togetherLoading = ref(true);
const togetherError = ref('');

/** 点开的那位伙伴（null = 关着）。 */
const openPartnerId = ref<string | null>(null);
const openPartnerName = ref('');

function openPartner(partner: TogetherPartner): void {
  openPartnerId.value = partner.userId;
  openPartnerName.value = partner.nickname;
}

async function loadTogether(): Promise<void> {
  togetherLoading.value = true;
  togetherError.value = '';
  try {
    together.value = await roomApi.overview();
  } catch (error) {
    togetherError.value = error instanceof Error ? error.message : '一起听数据加载失败';
  } finally {
    togetherLoading.value = false;
  }
}

/* ---- 会员共享（账号级，不是一起听房间里的那套） ---- */

/** 借会员的三种偏好；与播放器 store 的 `VipShareMode` 一一对应。 */
const VIP_SHARE_MODE_LABEL: Record<VipShareMode, string> = {
  auto: '自动',
  shared: '优先 TA 的',
  own: '仅自己',
};

const VIP_SHARE_MODE_OPTIONS: VipShareMode[] = ['auto', 'shared', 'own'];

/** 会员共享总览：待领取的分享码、我借给谁、我在借谁的。 */
const vipShares = ref<VipShareOverview | null>(null);
const vipSharesLoading = ref(false);
const vipSharesError = ref('');
const claimCode = ref('');
const claiming = ref(false);
const inviteBusy = ref<Platform | null>(null);
const grantBusy = ref<string | null>(null);
/**
 * 刚生成的分享码明文，按 invite id 记。
 * 服务端只存哈希、明文只在生成响应里出现一次，所以只能留在这次会话的内存里。
 */
const inviteCodes = ref<Record<string, string>>({});

/** 分享码错误码 → 中文提示；网关没给 code 时退回它自己的 message。 */
function vipShareErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    const messages: Record<string, string> = {
      credential_not_on_server: '需要把这个平台的凭据保存在服务器上才能生成分享码',
      vip_share_exists: '这个平台已经借用了别人的会员，先在「我正在借用」里停用再领取',
      vip_share_self: '不能领取自己生成的分享码',
      vip_share_invite_expired: '分享码已过期，请让好友重新生成',
      vip_share_invite_claimed: '分享码已经被领取了',
      vip_share_invite_invalid: '分享码无效，请检查后重试',
    };
    const mapped = messages[error.code];
    if (mapped) return mapped;
  }
  return error instanceof Error ? error.message : '操作失败';
}

async function loadVipShares(): Promise<void> {
  vipSharesLoading.value = true;
  vipSharesError.value = '';
  try {
    vipShares.value = await vipShareApi.list();
    // 列表里已经没有的分享码（被领取 / 撤销）不必再留着明文。
    const valid = new Set(vipShares.value.invites.map((invite) => invite.id));
    const next: Record<string, string> = {};
    for (const [id, code] of Object.entries(inviteCodes.value)) {
      if (valid.has(id)) next[id] = code;
    }
    inviteCodes.value = next;
  } catch (error) {
    vipSharesError.value = error instanceof Error ? error.message : '会员共享数据加载失败';
  } finally {
    vipSharesLoading.value = false;
  }
}

/** 只有凭据「服务器保存」的平台才能生成分享码——「仅本机」的 cookie 不出这台设备。 */
function canCreateInvite(platform: Platform): boolean {
  return Boolean(library.credentialFor(platform));
}

async function createInvite(platform: Platform): Promise<void> {
  if (inviteBusy.value) return;
  inviteBusy.value = platform;
  try {
    const result = await vipShareApi.createInvite(platform);
    inviteCodes.value = { ...inviteCodes.value, [result.invite.id]: result.code };
    await loadVipShares();
    toast.success(`${platformName(platform)}分享码已生成`);
  } catch (error) {
    toast.error(vipShareErrorMessage(error));
  } finally {
    inviteBusy.value = null;
  }
}

async function cancelInvite(id: string): Promise<void> {
  if (grantBusy.value) return;
  grantBusy.value = id;
  try {
    await vipShareApi.cancelInvite(id);
    const next = { ...inviteCodes.value };
    delete next[id];
    inviteCodes.value = next;
    await loadVipShares();
    toast.info('分享码已撤销');
  } catch (error) {
    toast.error(vipShareErrorMessage(error));
  } finally {
    grantBusy.value = null;
  }
}

async function claimShare(): Promise<void> {
  const code = claimCode.value.trim();
  if (!code || claiming.value) return;
  claiming.value = true;
  try {
    const result = await vipShareApi.claim(code);
    claimCode.value = '';
    await loadVipShares();
    toast.success(
      `已领取 ${result.share.user.nickname} 分享的${platformName(result.share.platform)}会员`,
    );
  } catch (error) {
    toast.error(vipShareErrorMessage(error));
  } finally {
    claiming.value = false;
  }
}

async function revokeShare(id: string): Promise<void> {
  if (grantBusy.value) return;
  grantBusy.value = id;
  try {
    await vipShareApi.revoke(id);
    await loadVipShares();
    toast.info('已停用共享');
  } catch (error) {
    toast.error(vipShareErrorMessage(error));
  } finally {
    grantBusy.value = null;
  }
}

/** 分享链接指向 web 端（与网关同源）；拿不到服务器地址时只复制分享码。 */
function inviteLinkOf(code: string): string {
  const base = auth.config?.baseUrl;
  return base ? `${base}/account#vip-share=${code}` : '';
}

async function copyInviteCode(code: string): Promise<void> {
  const link = inviteLinkOf(code);
  try {
    await navigator.clipboard.writeText(link || code);
    toast.success(link ? '邀请链接已复制' : '分享码已复制');
  } catch {
    toast.info(`分享码：${code}`);
  }
}

function onShareModeChange(platform: Platform, event: Event): void {
  const value = (event.target as HTMLSelectElement).value as VipShareMode;
  player.setVipShareMode(platform, value);
  toast.success(`${platformName(platform)}：${VIP_SHARE_MODE_LABEL[value]}`);
}

const displayName = computed(() => auth.user?.nickname || auth.user?.username || '未登录');
const initial = computed(() => displayName.value.trim().slice(0, 1).toUpperCase() || 'S');
const boundCount = computed(() => PLATFORMS.filter((platform) => library.isBound(platform)).length);

function credentialOf(platform: Platform) {
  return library.credentialFor(platform);
}

function resetProfileDraft(): void {
  nickname.value = auth.user?.nickname ?? '';
  avatarUrl.value = auth.user?.avatar ?? '';
}

onMounted(async () => {
  resetProfileDraft();
  void loadTogether();
  void loadVipShares();
  await Promise.all([library.loadCredentials(), library.loadLocalBound()]).catch(() => undefined);
});

async function saveProfile(): Promise<void> {
  savingProfile.value = true;
  try {
    await auth.updateProfile({
      nickname: nickname.value.trim() || undefined,
      avatar: avatarUrl.value.trim() ? avatarUrl.value.trim() : null,
    });
    resetProfileDraft();
    toast.success('资料已更新');
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '保存失败');
  } finally {
    savingProfile.value = false;
  }
}

async function changePassword(): Promise<void> {
  if (newPassword.value !== confirmPassword.value) {
    toast.error('两次输入的新密码不一致');
    return;
  }
  savingPassword.value = true;
  try {
    await auth.changePassword(oldPassword.value, newPassword.value);
    toast.success('密码已更新，请重新登录');
    player.pause();
    await router.replace({ name: 'login' });
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '修改失败');
  } finally {
    savingPassword.value = false;
  }
}

async function deleteAccount(): Promise<void> {
  if (!deletePassword.value) return;
  deleting.value = true;
  try {
    await auth.deleteAccount(deletePassword.value);
    toast.success('账户已删除');
    player.pause();
    await router.replace({ name: 'login' });
  } catch (error) {
    // 密码错了就留在原地，让用户重输。
    toast.error(error instanceof Error ? error.message : '删除失败');
  } finally {
    deleting.value = false;
  }
}

async function refresh(platform: Platform): Promise<void> {
  refreshing.value = platform;
  try {
    await library.refreshCredential(platform);
    toast.success(`${platformName(platform)}凭据已刷新`);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '刷新失败');
  } finally {
    refreshing.value = null;
  }
}

async function unbind(platform: Platform): Promise<void> {
  try {
    await library.unbind(platform);
    // 解绑服务器凭据后服务端会自动撤销相关共享：本地列表跟着刷新一次。
    await loadVipShares();
    toast.info(`已解绑${platformName(platform)}`);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '解绑失败');
  }
}

async function onBound(mode: 'server' | 'local'): Promise<void> {
  const platform = bindTarget.value;
  bindTarget.value = null;
  if (!platform) return;
  await Promise.all([library.loadCredentials(), library.loadLocalBound()]).catch(() => undefined);
  toast.success(`${platformName(platform)}已绑定（${mode === 'server' ? '服务器' : '仅本机'}）`);
}

async function logout(): Promise<void> {
  // 主动退出也一样：登录态没了，声音不能继续放。
  player.pause();
  await auth.logout();
  await router.replace({ name: 'login' });
}
</script>

<template>
  <div class="account-view">
    <header class="head">
      <div>
        <p class="eyebrow">账户中心</p>
        <h1>账号与绑定</h1>
        <p class="head-desc">
          Sakura 账号资料、第三方音乐账号与安全设置；外观、音质这类偏好仍在「设置」里。
        </p>
      </div>
      <span class="chip">{{ auth.serverLabel }}</span>
    </header>

    <!-- 账号资料 -->
    <section class="section">
      <header class="section-head">
        <div class="section-title">
          <span class="section-icon"><AppIcon name="user" :size="14" /></span>
          <div>
            <h2>账号资料</h2>
            <p>昵称和头像会显示在一起听、设备列表与歌单创建者上。</p>
          </div>
        </div>
      </header>

      <div class="panel">
        <div class="profile">
          <span class="avatar">
            <img v-if="auth.user?.avatar" :src="cachedImage(auth.user.avatar)" alt="" />
            <template v-else>{{ initial }}</template>
          </span>

          <div class="identity">
            <strong>{{ displayName }}</strong>
            <span class="username">@{{ auth.user?.username ?? '—' }}</span>
            <span v-if="auth.stats" class="stats">
              <span><b>{{ auth.stats.favorites }}</b> 收藏</span>
              <span><b>{{ auth.stats.playlists }}</b> 歌单</span>
              <span><b>{{ auth.stats.history }}</b> 历史</span>
            </span>
          </div>

          <button type="button" class="mini" :disabled="auth.busy" @click="logout">
            <AppIcon name="logout" :size="12" />
            退出登录
          </button>
        </div>

        <div class="form-grid">
          <label class="field">
            <span class="field-label">用户名（不可修改）</span>
            <input class="text-input" :value="auth.user?.username ?? ''" disabled />
          </label>

          <label class="field">
            <span class="field-label">昵称</span>
            <input v-model="nickname" class="text-input" maxlength="32" placeholder="展示用的名字" />
          </label>

          <label class="field span-2">
            <span class="field-label">头像图片地址</span>
            <input v-model="avatarUrl" class="text-input" placeholder="https://...（留空使用渐变头像）" spellcheck="false" />
          </label>
        </div>

        <div class="panel-foot">
          <span class="foot-note">头像留空时使用渐变底色 + 昵称首字</span>
          <button type="button" class="mini primary" :disabled="savingProfile" @click="saveProfile">
            <AppIcon name="check" :size="12" />
            {{ savingProfile ? '保存中…' : '保存资料' }}
          </button>
        </div>
      </div>
    </section>

    <!-- 第三方音乐账号 -->
    <section class="section">
      <header class="section-head">
        <div class="section-title">
          <span class="section-icon"><AppIcon name="link" :size="14" /></span>
          <div>
            <h2>第三方音乐账号</h2>
            <p>扫码后选择凭据保存在服务器还是仅本机；仅本机的凭据不会离开这台设备。</p>
          </div>
        </div>
        <span class="faint">已绑定 {{ boundCount }} / {{ PLATFORMS.length }}</span>
      </header>

      <div class="panel">
        <article v-for="platform in PLATFORMS" :key="platform" class="platform">
          <span class="platform-avatar">
            <img
              v-if="credentialOf(platform)?.profile?.avatar"
              :src="cachedImage(credentialOf(platform)?.profile?.avatar)"
              alt=""
            />
            <AppIcon v-else :name="platform === 'netease' ? 'music' : 'disc'" :size="19" />
          </span>

          <div class="row-copy">
            <strong>{{ platformName(platform) }}</strong>
            <small v-if="library.isLocalOnly(platform)">已绑定 · 仅本机凭据</small>
            <small v-else-if="credentialOf(platform)">
              {{ credentialOf(platform)?.profile?.nickname || '已绑定' }}
              <template v-if="credentialOf(platform)?.profile?.vip"> · 会员</template>
            </small>
            <small v-else>未绑定 · 绑定后可读取平台歌单与收藏</small>
          </div>

          <div class="platform-actions">
            <template v-if="library.isBound(platform)">
              <button
                type="button"
                class="mini"
                :disabled="refreshing === platform"
                @click="refresh(platform)"
              >
                <AppIcon name="refresh" :size="12" :class="{ spin: refreshing === platform }" />
                刷新
              </button>
              <button type="button" class="mini danger" @click="unbind(platform)">解绑</button>
            </template>
            <button v-else type="button" class="mini primary" @click="bindTarget = platform">
              <AppIcon name="qr" :size="12" />
              扫码绑定
            </button>
          </div>
        </article>
      </div>
    </section>

    <!-- 会员共享：账号级共享（与一起听房间里的那套互不相干） -->
    <section class="section">
      <header class="section-head">
        <div class="section-title">
          <span class="section-icon"><AppIcon name="shield" :size="14" /></span>
          <div>
            <h2>会员共享</h2>
            <p>
              生成分享码发给好友，对方领取后可用你的会员播放 VIP 歌曲，直到任一方停用。只共享取流权限，
              cookie 不出网关；对方的播放会记在你的账号上。
            </p>
          </div>
        </div>
        <button type="button" class="mini" :disabled="vipSharesLoading" @click="loadVipShares">
          <AppIcon name="refresh" :size="12" :class="{ spin: vipSharesLoading }" />
          刷新
        </button>
      </header>

      <div class="panel">
        <!-- 生成分享码：只有「服务器保存」的凭据才能共享 -->
        <div class="vip-share-generate">
          <article v-for="platform in PLATFORMS" :key="platform" class="vip-share-row">
            <span class="platform-avatar">
              <AppIcon :name="platform === 'netease' ? 'music' : 'disc'" :size="19" />
            </span>
            <div class="row-copy">
              <strong>{{ platformName(platform) }}</strong>
              <small v-if="canCreateInvite(platform)">凭据保存在服务器上，可生成一次性分享码</small>
              <small v-else-if="library.isLocalOnly(platform)">
                凭据仅保存在本机，无法共享（需要服务器保存）
              </small>
              <small v-else>未绑定该平台账号，无法共享</small>
            </div>
            <button
              type="button"
              class="mini primary"
              :disabled="!canCreateInvite(platform) || inviteBusy !== null"
              :title="canCreateInvite(platform) ? '生成一次性分享码' : '需要把凭据保存在服务器上'"
              @click="createInvite(platform)"
            >
              <AppIcon name="plus" :size="12" />
              {{ inviteBusy === platform ? '生成中…' : '生成分享码' }}
            </button>
          </article>
        </div>

        <!-- 领取好友的分享码 -->
        <div class="vip-share-claim">
          <div class="row-copy">
            <strong>领取好友的分享码</strong>
            <small>输入 10 位分享码，领取后 VIP 歌曲就能借用对方的会员。</small>
          </div>
          <div class="inline">
            <input
              v-model="claimCode"
              class="text-input"
              maxlength="10"
              placeholder="分享码"
              spellcheck="false"
              @keyup.enter="claimShare"
            />
            <button
              type="button"
              class="mini primary"
              :disabled="claiming || !claimCode.trim()"
              @click="claimShare"
            >
              {{ claiming ? '领取中…' : '领取' }}
            </button>
          </div>
        </div>

        <p v-if="vipSharesError" class="vip-share-note is-error">
          <span>{{ vipSharesError }}</span>
          <button type="button" class="mini" @click="loadVipShares">重试</button>
        </p>
        <p v-else-if="vipSharesLoading && !vipShares" class="vip-share-note">正在读取会员共享…</p>

        <template v-else-if="vipShares">
          <!-- 我已生成、还没被领取的分享码 -->
          <div v-if="vipShares.invites.length" class="vip-share-block">
            <h3>我已生成、还没被领取</h3>
            <ul class="vip-share-list">
              <li v-for="invite in vipShares.invites" :key="invite.id" class="vip-share-item">
                <span class="vip-share-badge">{{ platformName(invite.platform) }}</span>
                <div class="row-copy">
                  <div class="vip-share-code-line">
                    <code v-if="inviteCodes[invite.id]" class="vip-share-code">
                      {{ inviteCodes[invite.id] }}
                    </code>
                    <span v-else class="faint">明文只在生成时显示</span>
                    <button
                      v-if="inviteCodes[invite.id]"
                      type="button"
                      class="mini"
                      @click="copyInviteCode(inviteCodes[invite.id])"
                    >
                      <AppIcon name="link" :size="12" />
                      复制
                    </button>
                  </div>
                  <small>
                    生成于 {{ formatRelativeTime(invite.createdAt) }} · 过期时间
                    {{ formatSessionTime(invite.expiresAt) }}
                  </small>
                </div>
                <button
                  type="button"
                  class="mini danger"
                  :disabled="grantBusy === invite.id"
                  @click="cancelInvite(invite.id)"
                >
                  撤销
                </button>
              </li>
            </ul>
          </div>

          <!-- 我分享给的人 -->
          <div v-if="vipShares.outgoing.length" class="vip-share-block">
            <h3>我分享给</h3>
            <ul class="vip-share-list">
              <li v-for="grant in vipShares.outgoing" :key="grant.id" class="vip-share-item">
                <span
                  class="vip-share-avatar"
                  :style="{ background: avatarGradient(grant.user.nickname || grant.user.userId) }"
                >
                  <img v-if="grant.user.avatar" :src="cachedImage(grant.user.avatar)" alt="" />
                  <template v-else>{{ (grant.user.nickname || '友').slice(0, 1) }}</template>
                </span>
                <div class="row-copy">
                  <strong>{{ grant.user.nickname }}</strong>
                  <small>
                    {{ platformName(grant.platform) }} · 领取于
                    {{ formatSessionTime(grant.createdAt) }} · 对方的播放会记在你账号上
                  </small>
                </div>
                <button
                  type="button"
                  class="mini danger"
                  :disabled="grantBusy === grant.id"
                  @click="revokeShare(grant.id)"
                >
                  停用
                </button>
              </li>
            </ul>
          </div>

          <!-- 我正在借用的人 -->
          <div v-if="vipShares.incoming.length" class="vip-share-block">
            <h3>我正在借用</h3>
            <ul class="vip-share-list">
              <li v-for="grant in vipShares.incoming" :key="grant.id" class="vip-share-item">
                <span
                  class="vip-share-avatar"
                  :style="{ background: avatarGradient(grant.user.nickname || grant.user.userId) }"
                >
                  <img v-if="grant.user.avatar" :src="cachedImage(grant.user.avatar)" alt="" />
                  <template v-else>{{ (grant.user.nickname || '友').slice(0, 1) }}</template>
                </span>
                <div class="row-copy">
                  <strong>{{ grant.user.nickname }}</strong>
                  <small>{{ platformName(grant.platform) }} · 借用中</small>
                </div>
                <select
                  class="vip-share-select"
                  :value="player.vipShareModeOf(grant.platform)"
                  :aria-label="`${platformName(grant.platform)}借会员方式`"
                  @change="onShareModeChange(grant.platform, $event)"
                >
                  <option v-for="mode in VIP_SHARE_MODE_OPTIONS" :key="mode" :value="mode">
                    {{ VIP_SHARE_MODE_LABEL[mode] }}
                  </option>
                </select>
                <button
                  type="button"
                  class="mini danger"
                  :disabled="grantBusy === grant.id"
                  @click="revokeShare(grant.id)"
                >
                  停用
                </button>
              </li>
            </ul>
          </div>
        </template>
      </div>
    </section>

    <!-- 修改密码 -->
    <section class="section">
      <header class="section-head">
        <div class="section-title">
          <span class="section-icon"><AppIcon name="lock" :size="14" /></span>
          <div>
            <h2>修改密码</h2>
            <p>改完所有设备都要重新登录。</p>
          </div>
        </div>
      </header>

      <div class="panel">
        <div class="form-grid three">
          <label class="field">
            <span class="field-label">当前密码</span>
            <input
              v-model="oldPassword"
              class="text-input"
              type="password"
              autocomplete="current-password"
            />
          </label>
          <label class="field">
            <span class="field-label">新密码</span>
            <input
              v-model="newPassword"
              class="text-input"
              type="password"
              autocomplete="new-password"
            />
          </label>
          <label class="field">
            <span class="field-label">确认新密码</span>
            <input
              v-model="confirmPassword"
              class="text-input"
              type="password"
              autocomplete="new-password"
            />
          </label>
        </div>

        <div class="panel-foot">
          <span class="foot-note">修改后需要用新密码重新登录所有设备</span>
          <button
            type="button"
            class="mini primary"
            :disabled="savingPassword || !oldPassword || !newPassword"
            @click="changePassword"
          >
            {{ savingPassword ? '提交中…' : '修改密码' }}
          </button>
        </div>
      </div>
    </section>

    <!-- 危险操作 -->
    <section class="section">
      <header class="section-head">
        <div class="section-title">
          <span class="section-icon is-danger"><AppIcon name="alert" :size="14" /></span>
          <div>
            <h2>危险操作</h2>
            <p>不可恢复，请确认后再继续。</p>
          </div>
        </div>
      </header>

      <div class="panel is-danger">
        <div class="row">
          <div class="row-copy">
            <strong>删除账户</strong>
            <small>
              会永久清除歌单、收藏、播放历史、第三方账号绑定与一起听记录，需要输入密码确认。
            </small>
          </div>
          <div class="inline">
            <input
              v-model="deletePassword"
              class="text-input"
              type="password"
              placeholder="登录密码"
              autocomplete="current-password"
              @keyup.enter="deleteAccount"
            />
            <button
              type="button"
              class="mini danger"
              :disabled="deleting || !deletePassword"
              @click="deleteAccount"
            >
              {{ deleting ? '删除中…' : '删除账户' }}
            </button>
          </div>
        </div>
      </div>
    </section>

    <!-- 一起听记录：与 web 端账户中心最后那一栏同源 -->
    <section class="section">
      <header class="section-head">
        <div class="section-title">
          <span class="section-icon"><AppIcon name="users" :size="14" /></span>
          <div>
            <h2>一起听</h2>
            <p>和好友一起听过的累计时长，点开某位还能看每一次的记录。</p>
          </div>
        </div>
        <span v-if="together && together.partnerCount > 0" class="faint">
          和 {{ together.partnerCount }} 位好友一起听过
        </span>
      </header>

      <div class="panel">
        <p v-if="togetherLoading" class="together-hint">正在统计…</p>
        <div v-else-if="togetherError" class="together-hint together-error">
          <span>{{ togetherError }}</span>
          <button type="button" class="mini" @click="loadTogether">重试</button>
        </div>

        <template v-else-if="together">
          <p v-if="together.partners.length === 0" class="together-hint">
            还没有和别人一起听过。在「一起听」里创建房间，把房间码或邀请链接发给好友即可开始。
          </p>

          <template v-else>
            <div class="together-stats">
              <div class="together-stat">
                <span>累计时长</span>
                <strong>{{ formatTogetherDuration(together.totalSeconds) }}</strong>
              </div>
              <div class="together-stat">
                <span>一起听过的伙伴</span>
                <strong>{{ together.partnerCount }} 人</strong>
              </div>
              <!-- 次数来自明细表：那张表被删掉时服务端给 null，这里就整个不出现。 -->
              <div v-if="together.sessionCount !== null" class="together-stat">
                <span>一起听次数</span>
                <strong>{{ together.sessionCount }} 次</strong>
              </div>
            </div>

            <ul class="together-partners">
              <li v-for="partner in together.partners" :key="partner.userId">
                <!-- 整行都是按钮：点开看这位好友的每次一起听记录。 -->
                <button type="button" class="together-partner" @click="openPartner(partner)">
                  <span
                    class="together-avatar"
                    :style="{ background: avatarGradient(partner.nickname || partner.userId) }"
                  >
                    <img v-if="partner.avatar" :src="cachedImage(partner.avatar)" alt="" />
                    <template v-else>{{ (partner.nickname || '友').slice(0, 1) }}</template>
                  </span>
                  <span class="row-copy">
                    <strong>{{ partner.nickname }}</strong>
                    <small>最近 {{ formatRelativeTime(partner.lastAt) }}</small>
                  </span>
                  <strong class="together-time">
                    {{ formatTogetherDuration(partner.seconds) }}
                  </strong>
                  <AppIcon name="chevron-right" :size="14" class="together-more" />
                </button>
              </li>
            </ul>
          </template>
        </template>
      </div>
    </section>

    <BindDialog v-if="bindTarget" :platform="bindTarget" @close="bindTarget = null" @bound="onBound" />

    <TogetherPartnerDialog
      :visible="openPartnerId !== null"
      :partner-id="openPartnerId"
      :partner-name="openPartnerName"
      @close="openPartnerId = null"
    />
  </div>
</template>

<style scoped>
.account-view {
  display: flex;
  max-width: 940px;
  margin: 0 auto;
  flex-direction: column;
  gap: 22px;
  animation: fade-up var(--dur-slow) var(--ease);
}

/* ---------------- 顶部 ---------------- */

.head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 14px;
  padding: 24px 26px;
  border: 1px solid var(--border);
  border-radius: var(--radius-xl);
  background:
    radial-gradient(
      520px 220px at 6% 0%,
      color-mix(in srgb, var(--accent) 18%, transparent),
      transparent 72%
    ),
    linear-gradient(135deg, var(--surface-strong), color-mix(in srgb, var(--surface) 40%, transparent));
  box-shadow: var(--shadow-sm);
}

.head h1 {
  margin-top: 4px;
  font-size: 26px;
  font-weight: 800;
  letter-spacing: -0.02em;
}

.head-desc {
  max-width: 560px;
  margin-top: 8px;
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.7;
}

/* ---------------- 分组：标题在外，卡片只装内容 ---------------- */

.section {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 10px;
  padding: 0 4px;
}

.section-title {
  display: flex;
  min-width: 0;
  align-items: flex-start;
  gap: 10px;
}

.section-icon {
  display: grid;
  width: 28px;
  height: 28px;
  flex: none;
  place-items: center;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: color-mix(in srgb, var(--surface) 60%, transparent);
  color: var(--text-muted);
}

.section-icon.is-danger {
  border-color: color-mix(in srgb, #e0453a 30%, var(--border));
  color: #e0453a;
}

.section-head h2 {
  font-size: 15px;
  font-weight: 750;
  letter-spacing: -0.01em;
}

.section-head p {
  margin-top: 3px;
  color: var(--text-faint);
  font-size: 10.5px;
  line-height: 1.6;
}

.panel {
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: color-mix(in srgb, var(--surface) 46%, transparent);
  box-shadow: var(--shadow-sm);
}

.panel.is-danger {
  border-color: color-mix(in srgb, #e0453a 28%, var(--border));
  background: color-mix(in srgb, #e0453a 3%, transparent);
}

.faint {
  color: var(--text-faint);
  font-size: 10.5px;
  font-weight: 500;
}

/* ---------------- 账号资料 ---------------- */

.profile {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 18px;
}

.avatar {
  display: grid;
  width: 64px;
  height: 64px;
  flex: none;
  overflow: hidden;
  place-items: center;
  border-radius: 20px;
  background: linear-gradient(135deg, var(--accent), var(--accent-2));
  color: var(--accent-contrast);
  font-size: 24px;
  font-weight: 800;
  box-shadow: 0 14px 28px -18px color-mix(in srgb, var(--accent) 90%, transparent);
}

.avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.identity {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
}

.identity > strong {
  overflow: hidden;
  font-size: 15px;
  font-weight: 750;
  letter-spacing: -0.01em;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.username {
  color: var(--text-faint);
  font-size: 11px;
}

.stats {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 5px;
}

.stats span {
  padding: 1px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  color: var(--text-faint);
  font-size: 9.5px;
  font-weight: 600;
}

.stats b {
  color: var(--text-muted);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

/* ---------------- 表单 ---------------- */

.form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px 16px;
  padding: 4px 18px 18px;
}

.form-grid.three {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.field {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 5px;
}

.field.span-2 {
  grid-column: 1 / -1;
}

.field-label {
  color: var(--text-faint);
  font-size: 10.5px;
  font-weight: 650;
}

.text-input {
  width: 100%;
  height: 32px;
  padding: 0 11px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  outline: none;
  transition: border-color var(--dur) var(--ease);
}

.text-input:focus {
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
}

.text-input:disabled {
  color: var(--text-faint);
  background: color-mix(in srgb, var(--surface-hover) 60%, transparent);
}

.panel-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 12px 18px;
  border-top: 1px solid color-mix(in srgb, var(--border) 76%, transparent);
  background: color-mix(in srgb, var(--surface) 30%, transparent);
}

.foot-note {
  color: var(--text-faint);
  font-size: 10px;
}

/* ---------------- 第三方账号 ---------------- */

.platform {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 14px 18px;
  transition: background var(--dur) var(--ease);
}

.platform + .platform {
  border-top: 1px solid color-mix(in srgb, var(--border) 76%, transparent);
}

.platform:hover {
  background: color-mix(in srgb, var(--surface) 34%, transparent);
}

.platform-avatar {
  display: grid;
  width: 42px;
  height: 42px;
  flex: none;
  overflow: hidden;
  place-items: center;
  border: 1px solid var(--border);
  border-radius: 13px;
  background: var(--surface-hover);
  color: var(--text-muted);
}

.platform-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.row-copy {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  gap: 3px;
}

.row-copy strong {
  font-size: 12.5px;
  font-weight: 700;
}

.row-copy small {
  color: var(--text-faint);
  font-size: 10.5px;
  line-height: 1.6;
}

.platform-actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 6px;
}

/* ---------------- 会员共享 ---------------- */

.vip-share-row {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 14px 18px;
}

.vip-share-row + .vip-share-row {
  border-top: 1px solid color-mix(in srgb, var(--border) 76%, transparent);
}

.vip-share-claim {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-top: 1px solid color-mix(in srgb, var(--border) 76%, transparent);
}

.vip-share-claim .inline .text-input {
  width: 150px;
  letter-spacing: 0.16em;
}

.vip-share-note {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin: 0;
  padding: 14px 18px;
  border-top: 1px solid color-mix(in srgb, var(--border) 76%, transparent);
  color: var(--text-faint);
  font-size: 11.5px;
  line-height: 1.7;
}

.vip-share-note.is-error {
  color: #e0453a;
}

.vip-share-block {
  padding: 12px 12px 6px;
  border-top: 1px solid color-mix(in srgb, var(--border) 76%, transparent);
}

.vip-share-block h3 {
  padding: 0 6px 6px;
  color: var(--text-faint);
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
}

.vip-share-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.vip-share-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  transition: background var(--dur) var(--ease);
}

.vip-share-item:hover {
  background: var(--surface-hover);
}

.vip-share-item .row-copy {
  flex: 1 1 200px;
}

.vip-share-badge {
  flex: none;
  padding: 1px 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  color: var(--text-muted);
  font-size: 9.5px;
  font-weight: 650;
}

.vip-share-avatar {
  display: grid;
  width: 34px;
  height: 34px;
  flex: none;
  overflow: hidden;
  place-items: center;
  border-radius: 11px;
  color: #fff;
  font-size: 14px;
  font-weight: 700;
}

.vip-share-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.vip-share-code-line {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.vip-share-code {
  padding: 1px 8px;
  border: 1px dashed color-mix(in srgb, var(--accent) 45%, transparent);
  border-radius: var(--radius-xs);
  background: var(--accent-soft);
  color: var(--accent);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.12em;
}

.vip-share-select {
  flex: none;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  background: var(--bg);
  color: var(--text-muted);
  font-size: 11px;
  outline: none;
}

.vip-share-select:focus {
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
}

/* ---------------- 危险操作 ---------------- */

.row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
}

.inline {
  display: flex;
  flex: none;
  align-items: center;
  gap: 7px;
}

.inline .text-input {
  width: 190px;
}

/* ---------------- 按钮 ---------------- */

.mini {
  display: inline-flex;
  height: 30px;
  align-items: center;
  gap: 4px;
  padding: 0 13px;
  border: 1px solid var(--border);
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 650;
  transition:
    border-color var(--dur) var(--ease),
    background var(--dur) var(--ease),
    color var(--dur) var(--ease);
}

.mini:hover:not(:disabled) {
  border-color: var(--border-strong);
  color: var(--text);
}

.mini:disabled {
  opacity: 0.55;
  cursor: default;
}

.mini.primary {
  border-color: color-mix(in srgb, var(--accent) 34%, transparent);
  background: var(--accent-soft);
  color: var(--accent);
}

.mini.primary:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  color: var(--accent);
}

.mini.danger {
  border-color: color-mix(in srgb, #e0453a 26%, var(--border));
  color: #e0453a;
}

.mini.danger:hover:not(:disabled) {
  border-color: color-mix(in srgb, #e0453a 50%, transparent);
  color: #e0453a;
}

/* ---------------- 窄窗口 ---------------- */

@media (max-width: 760px) {
  .form-grid,
  .form-grid.three {
    grid-template-columns: minmax(0, 1fr);
  }

  .profile {
    flex-wrap: wrap;
  }

  .identity {
    flex-basis: 100%;
    order: 3;
  }

  .inline {
    width: 100%;
  }

  .inline .text-input {
    flex: 1;
    width: auto;
  }
}

/* ---------------- 一起听记录 ---------------- */

.together-hint {
  margin: 0;
  padding: 16px 18px;
  color: var(--text-faint);
  font-size: 12px;
  line-height: 1.7;
}

.together-error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.together-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 26px;
  padding: 16px 18px;
}

.together-stat {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.together-stat span {
  color: var(--text-faint);
  font-size: 10.5px;
  font-weight: 650;
}

.together-stat strong {
  color: var(--text);
  font-size: 19px;
  font-weight: 750;
  font-variant-numeric: tabular-nums;
}

.together-partners {
  display: flex;
  flex-direction: column;
  gap: 4px;
  list-style: none;
  margin: 0;
  padding: 0 10px 10px;
}

.together-partner {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 12px;
  padding: 8px 10px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text);
  text-align: left;
  transition:
    background var(--dur) var(--ease),
    border-color var(--dur) var(--ease);
}

.together-partner:hover {
  border-color: var(--border);
  background: var(--surface-hover);
}

.together-avatar {
  display: grid;
  width: 38px;
  height: 38px;
  flex: none;
  overflow: hidden;
  place-items: center;
  border-radius: 12px;
  color: #fff;
  font-size: 15px;
  font-weight: 700;
}

.together-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.together-time {
  flex: none;
  color: var(--accent);
  font-size: 12.5px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.together-more {
  flex: none;
  color: var(--text-faint);
}
</style>
