/**
 * Utilitários centralizados para reprodução de canais ao vivo (HLS) com:
 * - Proxy streaming same-origin (/api/iptv/live) unificado para Web, APK Mobile e APK TV/Tablet:
 *   garante IP único, controle global de 1 conexão ativa entre aparelhos/abas e bypass de Service Worker (/api/)
 * - Fallback opcional para proxy nativo on-device no APK (/_native_live_proxy_) caso o servidor sofra bloqueio WAF
 * - Controle estrito de sessão única (sid) para encerrar conexões antigas ao trocar de canal ou sair
 */

const SERVER_LIVE_PROXY_PATH = '/api/iptv/live';
const NATIVE_LIVE_PROXY_PATH = '/_native_live_proxy_';

interface NativeLiveBridge {
  hasNativeLiveProxy?: () => boolean;
  stopLiveProxy?: (sid: string) => void;
}

function getAndroidBridge(): NativeLiveBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = (window as unknown as { AndroidBridge?: NativeLiveBridge }).AndroidBridge;
  return bridge || null;
}

export function hasNativeLiveProxy(): boolean {
  try {
    const bridge = getAndroidBridge();
    return Boolean(bridge && typeof bridge.hasNativeLiveProxy === 'function' && bridge.hasNativeLiveProxy());
  } catch {
    return false;
  }
}

export function createLiveSessionId(): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `live_${ts}_${rand}`;
}

export function isLiveProxyUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  return (
    url.startsWith(SERVER_LIVE_PROXY_PATH) ||
    url.startsWith(NATIVE_LIVE_PROXY_PATH) ||
    url.includes(`${SERVER_LIVE_PROXY_PATH}?`) ||
    url.includes(`${NATIVE_LIVE_PROXY_PATH}?`)
  );
}

export function extractRawUrlFromLiveProxy(url: string): string {
  if (!url || !isLiveProxyUrl(url)) return url;
  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
    const parsed = new URL(url, base);
    return parsed.searchParams.get('url') || parsed.searchParams.get('u') || url;
  } catch {
    return url;
  }
}

export function buildLiveProxyUrl(
  rawStreamUrl: string,
  sid: string,
  options: { preferNative?: boolean } = {}
): string {
  const cleanRaw = extractRawUrlFromLiveProxy(rawStreamUrl);
  if (!cleanRaw) return '';

  // Por padrão usa o proxy unificado /api/iptv/live tanto na Web quanto nos APKs:
  // - Ignorado pelo Service Worker (/api/) em todas as versões
  // - Mantém 1 único IP e controle global de 1 conexão ativa entre Desktop, Mobile APK e TV APK
  // - O proxy nativo on-device (/_native_live_proxy_) fica como fallback apenas se houver bloqueio WAF
  if (options.preferNative && hasNativeLiveProxy()) {
    return `${NATIVE_LIVE_PROXY_PATH}?u=${encodeURIComponent(cleanRaw)}&sid=${encodeURIComponent(sid)}`;
  }

  return `${SERVER_LIVE_PROXY_PATH}?url=${encodeURIComponent(cleanRaw)}&sid=${encodeURIComponent(sid)}`;
}

/**
 * Solicita o encerramento imediato de qualquer conexão upstream associada à sessão ao vivo (sid),
 * liberando o slot de 1 conexão do provedor IPTV antes de abrir um novo canal ou sair da tela.
 */
export function stopLiveSession(sid?: string | null, useBeacon = false): void {
  if (typeof window === 'undefined') return;
  const cleanSid = (sid || '').trim();

  if (hasNativeLiveProxy()) {
    try {
      getAndroidBridge()?.stopLiveProxy?.(cleanSid);
    } catch {}
  }

  const stopUrl = cleanSid
    ? `${SERVER_LIVE_PROXY_PATH}?action=stop&sid=${encodeURIComponent(cleanSid)}`
    : `${SERVER_LIVE_PROXY_PATH}?action=stop`;

  if (useBeacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
    try {
      navigator.sendBeacon(stopUrl, '');
      return;
    } catch {}
  }

  try {
    fetch(stopUrl, {
      method: 'POST',
      keepalive: true,
      cache: 'no-store',
    }).catch(() => {});
  } catch {}
}
