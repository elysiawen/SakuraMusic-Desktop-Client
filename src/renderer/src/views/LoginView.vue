<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import QRCode from 'qrcode';
import { ApiError, apiRequest } from '@/api/client';
import AppIcon from '@/components/common/AppIcon.vue';
import SakuraPetals from '@/components/common/SakuraPetals.vue';
import BareTitleBar from '@/components/layout/BareTitleBar.vue';
import { useToast } from '@/composables/useToast';
import { useAuthStore } from '@/stores/auth';
import { useThemeStore } from '@/stores/theme';

type AuthTab = 'login' | 'qr' | 'register';

const auth = useAuthStore();
const theme = useThemeStore();
const route = useRoute();
const router = useRouter();
const toast = useToast();

const tab = ref<AuthTab>('login');
const username = ref('');
const password = ref('');
const nickname = ref('');
const showPassword = ref(false);
const submitting = ref(false);

const canSubmit = computed(
  () => username.value.trim().length >= 3 && password.value.length >= 8 && !submitting.value,
);

const headline = computed(() => {
  if (tab.value === 'qr') return '扫一扫，直接进来。';
  return tab.value === 'login' ? '欢迎回来。' : '从这里开始。';
});
const lede = computed(() => {
  if (tab.value === 'qr') return '用已登录的手机端扫码确认，这台电脑就会接上同一个账号。';
  return tab.value === 'login'
    ? '登录后即可读取你在服务器上的歌单、收藏与设备状态。'
    : '注册一个账号，把两个平台的音乐收进同一个地方。';
});

const tabLabel = computed(() =>
  tab.value === 'login' ? '登录' : tab.value === 'qr' ? '扫码登录' : '注册',
);

/* ------------------------------ 扫码登录 ------------------------------ */

type QrPhase = 'idle' | 'loading' | 'pending' | 'scanned' | 'confirmed' | 'expired' | 'cancelled' | 'error';

interface QrCreateResult {
  token: string;
  payload: string;
  expiresAt: string;
}

interface QrState {
  status: 'pending' | 'scanned' | 'confirmed' | 'consumed' | 'expired' | 'cancelled';
  user: { username: string; nickname: string } | null;
}

const qrPhase = ref<QrPhase>('idle');
const qrImage = ref('');
const qrScanner = ref<QrState['user']>(null);
const qrError = ref('');
let qrToken = '';
let qrTimer: ReturnType<typeof setTimeout> | null = null;

function clearQrTimer(): void {
  if (qrTimer !== null) {
    clearTimeout(qrTimer);
    qrTimer = null;
  }
}

function stopQr(): void {
  clearQrTimer();
  const token = qrToken;
  qrToken = '';
  if (token) {
    void apiRequest(`/api/auth/qr/${encodeURIComponent(token)}`, { method: 'DELETE' }).catch(
      () => undefined,
    );
  }
}

async function startQr(): Promise<void> {
  stopQr();
  qrPhase.value = 'loading';
  qrError.value = '';
  qrScanner.value = null;
  try {
    const result = await apiRequest<QrCreateResult>('/api/auth/qr', { method: 'POST' });
    qrToken = result.token;
    // 固定白底深码，避免深色主题下二维码对比度不足扫不出来。
    qrImage.value = await QRCode.toDataURL(result.payload, {
      width: 300,
      margin: 1,
      color: { dark: '#1b1f2a', light: '#ffffff' },
    });
    qrPhase.value = 'pending';
    scheduleQrPoll();
  } catch (error) {
    qrPhase.value = 'error';
    qrError.value = error instanceof Error ? error.message : '二维码生成失败';
  }
}

function scheduleQrPoll(): void {
  clearQrTimer();
  qrTimer = setTimeout(pollQr, 1400);
}

async function pollQr(): Promise<void> {
  qrTimer = null;
  if (!qrToken) return;
  const token = qrToken;
  try {
    const state = await apiRequest<QrState>(`/api/auth/qr/${encodeURIComponent(token)}`);
    if (qrToken !== token) return;

    if (state.status === 'pending') {
      qrPhase.value = 'pending';
    } else if (state.status === 'scanned') {
      qrPhase.value = 'scanned';
      qrScanner.value = state.user;
    } else if (state.status === 'confirmed') {
      qrPhase.value = 'confirmed';
      clearQrTimer();
      try {
        await auth.loginWithQr(token);
        qrToken = '';
        toast.success('扫码登录成功');
        const target =
          typeof route.query.redirect === 'string' && route.query.redirect.startsWith('/')
            ? route.query.redirect
            : '/';
        await router.replace(target);
      } catch (error) {
        qrToken = '';
        qrPhase.value = 'expired';
        qrError.value = error instanceof Error ? error.message : '登录失败，请刷新二维码重试';
      }
      return;
    } else {
      qrPhase.value = state.status === 'cancelled' ? 'cancelled' : 'expired';
      clearQrTimer();
      qrToken = '';
      return;
    }
  } catch (error) {
    if (qrToken !== token) return;
    // 服务端明确说二维码不存在 / 已失效时停掉轮询；网络抖动才继续重试。
    if (error instanceof ApiError && (error.status === 404 || error.code.startsWith('qr_'))) {
      qrPhase.value = 'expired';
      qrError.value = error.message;
      qrToken = '';
      clearQrTimer();
      return;
    }
    qrError.value = error instanceof Error ? error.message : '网络波动，正在重试';
  }
  scheduleQrPoll();
}

function switchTab(next: AuthTab): void {
  if (tab.value === 'qr' && next !== 'qr') stopQr();
  tab.value = next;
  if (next === 'qr') void startQr();
}

onBeforeUnmount(stopQr);

async function submit(): Promise<void> {
  if (!canSubmit.value) return;
  submitting.value = true;

  try {
    if (tab.value === 'login') {
      await auth.login(username.value.trim(), password.value);
    } else {
      await auth.register(username.value.trim(), password.value, nickname.value.trim());
    }

    const target =
      typeof route.query.redirect === 'string' && route.query.redirect.startsWith('/')
        ? route.query.redirect
        : '/';
    await router.replace(target);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : '操作失败，请稍后重试');
  } finally {
    submitting.value = false;
  }
}

async function changeServer(): Promise<void> {
  await auth.changeServer();
  await router.replace({ name: 'onboarding' });
}
</script>

<template>
  <div class="auth-page">
    <SakuraPetals v-if="theme.petals" />
    <BareTitleBar :label="tabLabel" />

    <div class="auth-layout">
      <section class="brand-panel">
        <h1>{{ headline }}</h1>
        <p class="lede">{{ lede }}</p>

        <div class="quote-card">
          <AppIcon name="music" :size="18" />
          <p>“两个平台，一个播放器。搜索、播放、遥控与一起听，都在这一扇窗里。”</p>
        </div>

        <div class="brand-footer">
          <AppIcon name="server" :size="13" />
          <span class="server-label" :title="auth.serverLabel">{{ auth.serverLabel }}</span>
          <button type="button" class="change-server" @click="changeServer">更换</button>
        </div>
      </section>

      <section class="auth-card glass-strong">
        <div class="tabs" role="tablist" aria-label="登录、扫码或注册">
          <button
            type="button"
            role="tab"
            class="tab"
            :class="{ active: tab === 'login' }"
            :aria-selected="tab === 'login'"
            @click="switchTab('login')"
          >
            登录
          </button>
          <button
            type="button"
            role="tab"
            class="tab"
            :class="{ active: tab === 'qr' }"
            :aria-selected="tab === 'qr'"
            @click="switchTab('qr')"
          >
            扫码
          </button>
          <button
            type="button"
            role="tab"
            class="tab"
            :class="{ active: tab === 'register' }"
            :aria-selected="tab === 'register'"
            @click="switchTab('register')"
          >
            注册
          </button>
        </div>

        <form v-if="tab !== 'qr'" class="auth-form" @submit.prevent="submit">
          <div class="field">
            <label class="field-label" for="username">用户名</label>
            <input
              id="username"
              v-model="username"
              class="input"
              type="text"
              autocomplete="username"
              placeholder="3–24 位字母或数字"
              spellcheck="false"
              :disabled="submitting"
            />
          </div>

          <div v-if="tab === 'register'" class="field">
            <label class="field-label" for="nickname">昵称 <span class="optional">可选</span></label>
            <input
              id="nickname"
              v-model="nickname"
              class="input"
              type="text"
              autocomplete="nickname"
              placeholder="显示在设备与一起听里"
              maxlength="24"
              :disabled="submitting"
            />
          </div>

          <div class="field">
            <label class="field-label" for="password">密码</label>
            <div class="password-wrap">
              <input
                id="password"
                v-model="password"
                class="input"
                :type="showPassword ? 'text' : 'password'"
                :autocomplete="tab === 'login' ? 'current-password' : 'new-password'"
                placeholder="至少 8 位"
                :disabled="submitting"
              />
              <button
                type="button"
                class="password-toggle"
                :aria-label="showPassword ? '隐藏密码' : '显示密码'"
                @click="showPassword = !showPassword"
              >
                <AppIcon :name="showPassword ? 'eye' : 'lock'" :size="15" />
              </button>
            </div>
          </div>

          <button type="submit" class="btn btn-primary submit" :disabled="!canSubmit">
            <AppIcon v-if="!submitting" :name="tab === 'login' ? 'arrow-right' : 'plus'" :size="15" />
            <AppIcon v-else name="refresh" :size="15" class="spin" />
            {{ submitting ? '请稍候…' : tab === 'login' ? '登录' : '创建账号' }}
          </button>
        </form>

        <div v-else class="qr-login">
          <div class="qr-frame">
            <img v-if="qrImage" :src="qrImage" alt="扫码登录二维码" />
            <div v-if="qrPhase === 'loading'" class="qr-overlay">正在生成二维码…</div>
            <div v-else-if="qrPhase === 'scanned'" class="qr-overlay">
              <strong>已扫码</strong>
              <span>{{ qrScanner?.nickname || qrScanner?.username }} 请在手机上确认</span>
            </div>
            <div v-else-if="qrPhase === 'confirmed'" class="qr-overlay">
              <strong>正在登录…</strong>
            </div>
            <div
              v-else-if="qrPhase === 'expired' || qrPhase === 'cancelled' || qrPhase === 'error'"
              class="qr-overlay"
            >
              <strong>
                {{
                  qrPhase === 'expired'
                    ? '二维码已过期'
                    : qrPhase === 'cancelled'
                      ? '二维码已取消'
                      : '二维码生成失败'
                }}
              </strong>
              <button class="btn btn-ghost qr-refresh" type="button" @click="startQr">
                刷新二维码
              </button>
            </div>
          </div>
          <p class="qr-hint">打开 Sakura Music 手机端 → 我的 → 扫一扫登录</p>
          <p v-if="qrError && qrPhase !== 'expired'" class="qr-error">{{ qrError }}</p>
        </div>

        <p v-if="tab !== 'qr'" class="switch-hint">
          <template v-if="tab === 'login'">
            还没有账号？
            <button type="button" @click="switchTab('register')">注册一个</button>
          </template>
          <template v-else>
            已经有账号？
            <button type="button" @click="switchTab('login')">直接登录</button>
          </template>
        </p>

        <footer class="card-footer">
          <AppIcon name="lock" :size="13" />
          <span v-if="tab !== 'qr'">密码只发送到你自己的服务器，不会经过第三方。</span>
          <span v-else>二维码 2 分钟内有效，确认后这台电脑会自动登录。</span>
        </footer>
      </section>
    </div>
  </div>
</template>

<style scoped>
.auth-page {
  position: relative;
  display: flex;
  min-height: 100vh;
  align-items: center;
  justify-content: center;
  overflow-y: auto;
  /* 顶栏浮在页面顶部，内容整体下移一条标题栏的高度。 */
  padding: calc(44px + var(--titlebar-h)) 44px 44px;
}

.auth-layout {
  position: relative;
  z-index: 1;
  display: grid;
  width: 100%;
  max-width: 1040px;
  grid-template-columns: minmax(0, 1fr) 430px;
  gap: 68px;
  align-items: center;
  animation: fade-up var(--dur-slow) var(--ease);
}

.brand-panel {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}

/* 品牌行已由顶栏统一承担，标题不必再为它留白。 */
.brand-panel h1 {
  margin-top: 0;
  font-size: clamp(38px, 4.8vw, 56px);
  font-weight: 850;
  letter-spacing: -0.04em;
  line-height: 1.06;
}

.lede {
  max-width: 420px;
  margin-top: 16px;
  color: var(--text-muted);
  font-size: 13px;
  line-height: 1.8;
}

.quote-card {
  display: flex;
  gap: 12px;
  max-width: 420px;
  margin-top: 38px;
  padding: 16px 18px;
  border: 1px solid var(--border);
  border-left: 3px solid var(--accent);
  border-radius: 0 var(--radius-md) var(--radius-md) 0;
  background: color-mix(in srgb, var(--surface) 42%, transparent);
  color: var(--accent);
}

.quote-card p {
  color: var(--text-muted);
  font-size: 12px;
  line-height: 1.7;
}

.brand-footer {
  display: flex;
  align-items: center;
  gap: 7px;
  max-width: 420px;
  margin-top: 40px;
  color: var(--text-faint);
  font-size: 10px;
}

.server-label {
  overflow: hidden;
  max-width: 260px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.change-server {
  color: var(--accent);
  font-size: 10px;
  font-weight: 700;
}

.change-server:hover {
  text-decoration: underline;
}

.auth-card {
  padding: 26px;
  border-radius: var(--radius-xl);
}

.tabs {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface-hover);
}

.tab {
  height: 34px;
  border-radius: 7px;
  color: var(--text-faint);
  font-size: 12px;
  font-weight: 700;
  transition:
    background var(--dur) var(--ease),
    color var(--dur) var(--ease),
    box-shadow var(--dur) var(--ease);
}

.tab.active {
  background: var(--surface-strong);
  color: var(--text);
  box-shadow: var(--shadow-sm);
}

/* 扫码登录：二维码固定白底深码，不跟随深色主题。 */
.qr-login {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  margin-top: 22px;
  padding-bottom: 4px;
}

.qr-frame {
  position: relative;
  display: grid;
  place-items: center;
  width: 244px;
  height: 244px;
  padding: 10px;
  border-radius: var(--radius-lg);
  background: #fff;
  box-shadow: var(--shadow-md);
}

.qr-frame img {
  width: 100%;
  height: 100%;
  border-radius: 8px;
}

.qr-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 9px;
  padding: 20px;
  border-radius: var(--radius-lg);
  background: rgba(255, 255, 255, 0.94);
  color: #2a2f3a;
  font-size: 13px;
  line-height: 1.6;
  text-align: center;
}

.qr-overlay strong {
  font-size: 15px;
}

.qr-refresh {
  padding: 6px 12px;
  font-size: 12px;
}

.qr-hint {
  margin: 0;
  font-size: 12px;
  color: var(--text-faint);
  text-align: center;
}

.qr-error {
  margin: 0;
  font-size: 12px;
  color: var(--danger);
  text-align: center;
}

.auth-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
  margin-top: 22px;
}

.optional {
  color: var(--text-faint);
  font-weight: 500;
}

.password-wrap {
  position: relative;
}

.password-wrap .input {
  padding-right: 42px;
}

.password-toggle {
  position: absolute;
  top: 4px;
  right: 4px;
  display: grid;
  width: 34px;
  height: 34px;
  place-items: center;
  border-radius: var(--radius-xs);
  color: var(--text-faint);
}

.password-toggle:hover {
  background: var(--surface-hover);
  color: var(--text-muted);
}

.submit {
  width: 100%;
  height: 42px;
  margin-top: 4px;
}

.switch-hint {
  margin-top: 16px;
  color: var(--text-faint);
  font-size: 11px;
  text-align: center;
}

.switch-hint button {
  color: var(--accent);
  font-size: 11px;
  font-weight: 700;
}

.switch-hint button:hover {
  text-decoration: underline;
}

.card-footer {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  margin-top: 20px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
  color: var(--text-faint);
  font-size: 10px;
}

@media (max-width: 960px) {
  .auth-layout {
    grid-template-columns: 1fr;
    max-width: 440px;
    gap: 28px;
  }

  .brand-panel {
    display: none;
  }
}
</style>
