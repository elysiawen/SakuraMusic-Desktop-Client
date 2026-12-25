import { computed, ref } from 'vue';
import { defineStore } from 'pinia';
import type { DesktopConfig } from '@shared/ipc';
import { ApiError, apiRequest } from '@/api/client';
import type { AuthMeResponse, SakuraUser, UserStats } from '@/api/types';

/**
 * 账户状态。
 *
 * 初始化顺序：读主进程配置 → 有服务器就请求 `/api/auth/me`。
 * 网关在未登录时对 `/me` 返回 200 + `user: null`，所以这里不需要把 401 当探针。
 */

/** BFF 层判定「网关暂时够不着」的错误码：区别于密码错、未登录这类确定性失败。 */
const OFFLINE_CODES = new Set([
  'gateway_unreachable',
  'gateway_timeout',
  'gateway_certificate',
]);

export const useAuthStore = defineStore('auth', () => {
  const config = ref<DesktopConfig | null>(null);
  const user = ref<SakuraUser | null>(null);
  const stats = ref<UserStats | null>(null);
  const ready = ref(false);
  const busy = ref(false);
  const errorMessage = ref('');
  /** 网关不可达时的离线模式：放行进主界面，只有本地内容可用；点状态条手动重连。 */
  const offline = ref(false);
  /** 正在尝试重连（重试按钮的进行中状态）。 */
  const probing = ref(false);

  let initPromise: Promise<void> | null = null;

  const hasServer = computed(() => Boolean(config.value?.baseUrl));
  const isAuthenticated = computed(() => Boolean(user.value));
  const isAdmin = computed(() => user.value?.role === 'admin');
  const serverLabel = computed(() => config.value?.baseUrl || '未配置服务器');

  async function loadMe(): Promise<void> {
    if (!config.value?.baseUrl) {
      user.value = null;
      stats.value = null;
      return;
    }
    const me = await apiRequest<AuthMeResponse>('/api/auth/me');
    user.value = me.user;
    stats.value = me.stats;
    // 能拿到响应说明网关已通：登录 / 扫码 / 重连成功都要顺带退出离线状态。
    offline.value = false;
  }

  function initialize(): Promise<void> {
    if (ready.value) return Promise.resolve();
    if (initPromise) return initPromise;

    initPromise = (async () => {
      try {
        config.value = await window.sakura.getConfig();
        if (config.value.baseUrl) {
          try {
            await loadMe();
          } catch (error) {
            // 网关够不着不是「没登录」：进离线模式照常打开应用，
            // 已下载的曲目仍可播放；恢复网络后由探活把登录态接回来。
            if (error instanceof ApiError && OFFLINE_CODES.has(error.code)) {
              offline.value = true;
            } else {
              errorMessage.value = error instanceof Error ? error.message : '读取登录状态失败';
            }
          }
        }
      } catch (error) {
        errorMessage.value = error instanceof Error ? error.message : '读取桌面配置失败';
      } finally {
        ready.value = true;
      }
    })();

    return initPromise;
  }

  /**
   * 离线模式的手动重连：只由用户点击「离线模式」状态条触发，不做自动探活。
   * 401 会经 API 客户端派发 auth-expired（清登录态回登录页），这里只管成功路径。
   */
  async function retryConnect(): Promise<boolean> {
    if (!offline.value || probing.value || !config.value?.baseUrl) return !offline.value;
    probing.value = true;
    try {
      await loadMe();
      errorMessage.value = '';
    } catch {
      // 仍然不可达：保持离线，等用户再点一次；401 已由 auth-expired 收尾。
    } finally {
      probing.value = false;
    }
    return !offline.value;
  }

  async function saveServer(baseUrl: string, allowInvalidCert: boolean): Promise<void> {
    busy.value = true;
    errorMessage.value = '';
    try {
      config.value = await window.sakura.saveServer({ baseUrl, allowInvalidCert });
      user.value = null;
      stats.value = null;
      offline.value = false;
    } catch (error) {
      errorMessage.value = error instanceof Error ? error.message : '保存服务器地址失败';
      throw error;
    } finally {
      busy.value = false;
    }
  }

  async function changeServer(): Promise<void> {
    config.value = await window.sakura.clearServer();
    user.value = null;
    stats.value = null;
    offline.value = false;
  }

  async function login(username: string, password: string): Promise<void> {
    busy.value = true;
    errorMessage.value = '';
    try {
      await apiRequest<{ user: SakuraUser }>('/api/auth/login', {
        method: 'POST',
        body: { username, password },
      });
      await loadMe();
    } catch (error) {
      errorMessage.value = error instanceof Error ? error.message : '登录失败';
      throw error;
    } finally {
      busy.value = false;
    }
  }

  async function register(username: string, password: string, nickname: string): Promise<void> {
    busy.value = true;
    errorMessage.value = '';
    try {
      await apiRequest<{ user: SakuraUser }>('/api/auth/register', {
        method: 'POST',
        body: { username, password, nickname: nickname || undefined },
      });
      await loadMe();
    } catch (error) {
      errorMessage.value = error instanceof Error ? error.message : '注册失败';
      throw error;
    } finally {
      busy.value = false;
    }
  }

  /** 扫码登录：二维码已在手机端确认，用 token 换取会话。 */
  async function loginWithQr(token: string): Promise<void> {
    busy.value = true;
    errorMessage.value = '';
    try {
      await apiRequest<{ user: SakuraUser }>(
        `/api/auth/qr/${encodeURIComponent(token)}/login`,
        { method: 'POST' },
      );
      await loadMe();
    } catch (error) {
      errorMessage.value = error instanceof Error ? error.message : '扫码登录失败';
      throw error;
    } finally {
      busy.value = false;
    }
  }

  /** 退出 / 改密 / 删号共用：清空内存里的身份，并让主进程丢掉本机会话。 */
  async function dropSession(): Promise<void> {
    user.value = null;
    stats.value = null;
    await window.sakura.clearSession().catch(() => undefined);
  }

  async function logout(): Promise<void> {
    busy.value = true;
    try {
      await apiRequest<{ ok: boolean }>('/api/auth/logout', { method: 'POST' });
    } catch {
      // 网络失败也要清掉本地登录态，否则界面会一直停在“已登录”。
    } finally {
      busy.value = false;
    }
    await dropSession();
  }

  /** 改昵称/头像。头像传 null 表示清空，回到渐变色首字母。 */
  async function updateProfile(input: { nickname?: string; avatar?: string | null }): Promise<void> {
    const result = await apiRequest<{ user: SakuraUser }>('/api/auth/profile', {
      method: 'PATCH',
      body: input,
    });
    user.value = result.user;
  }

  /** 改密码：服务端会吊销所有会话，本地跟着回登录页。 */
  async function changePassword(oldPassword: string, newPassword: string): Promise<void> {
    await apiRequest<{ ok: boolean }>('/api/auth/password', {
      method: 'POST',
      body: { oldPassword, newPassword },
    });
    await dropSession();
  }

  /** 删号：密码是最后一道确认，成功后本地同样清空登录态。 */
  async function deleteAccount(password: string): Promise<void> {
    await apiRequest<{ ok: boolean }>('/api/auth/account', { method: 'DELETE', body: { password } });
    await dropSession();
  }

  async function refreshMe(): Promise<void> {
    await loadMe();
  }

  function markSignedOut(): void {
    user.value = null;
    stats.value = null;
    offline.value = false;
  }

  function clearError(): void {
    errorMessage.value = '';
  }

  return {
    config,
    user,
    stats,
    ready,
    busy,
    errorMessage,
    offline,
    probing,
    hasServer,
    isAuthenticated,
    isAdmin,
    serverLabel,
    initialize,
    retryConnect,
    saveServer,
    changeServer,
    login,
    register,
    loginWithQr,
    logout,
    updateProfile,
    changePassword,
    deleteAccount,
    refreshMe,
    markSignedOut,
    clearError,
  };
});
