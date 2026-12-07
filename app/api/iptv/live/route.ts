import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { isSafePublicUrl } from '@/lib/security';

export const maxDuration = 60;

const MAX_REDIRECTS = 5;
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024; // 2 MB de teto seguro para playlists M3U8
const MANIFEST_CONNECT_TIMEOUT_MS = 18000;
const SEGMENT_CONNECT_TIMEOUT_MS = 25000;

const USER_AGENTS = [
  'IPTVSmarters/1.0',
  'VLC/3.0.18 LibVLC/3.0.18',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
] as const;

interface PinnedRedirectEntry {
  finalUrl: string;
  cookieHeader: string;
}

interface ActiveUserLiveSession {
  sid: string;
  controllers: Set<AbortController>;
  pinnedRedirects: Map<string, PinnedRedirectEntry>;
  supersededSids: Set<string>;
  updatedAt: number;
}

const globalLiveStore = globalThis as typeof globalThis & {
  __aguenatvLiveSessions?: Map<string, ActiveUserLiveSession>;
};

const activeLiveSessions: Map<string, ActiveUserLiveSession> =
  globalLiveStore.__aguenatvLiveSessions ?? new Map<string, ActiveUserLiveSession>();
globalLiveStore.__aguenatvLiveSessions = activeLiveSessions;

function abortControllers(controllers: Set<AbortController>) {
  for (const ctrl of Array.from(controllers)) {
    try {
      ctrl.abort();
    } catch {}
  }
  controllers.clear();
}

function registerUserLiveController(
  userId: string,
  sid: string,
  controller: AbortController
): { superseded: boolean; sessionEntry: ActiveUserLiveSession; unregister: () => void } {
  let entry = activeLiveSessions.get(userId);
  const normalizedSid = sid || 'default';

  // Se este sid já foi substituído por outro canal/aba mais recente, rejeita sem derrubar a sessão nova
  if (entry && entry.supersededSids.has(normalizedSid)) {
    return { superseded: true, sessionEntry: entry, unregister: () => {} };
  }

  // Se o usuário trocou de canal/aba (novo sid), encerra imediatamente todas as conexões do canal anterior
  // e marca o sid antigo como substituído para impedir ping-pong entre abas
  if (entry && normalizedSid && entry.sid !== normalizedSid) {
    abortControllers(entry.controllers);
    entry.supersededSids.add(entry.sid);
    if (entry.supersededSids.size > 50) {
      const oldest = entry.supersededSids.values().next().value;
      if (oldest) entry.supersededSids.delete(oldest);
    }
    entry.sid = normalizedSid;
    entry.pinnedRedirects.clear();
    entry.updatedAt = Date.now();
  }

  if (!entry) {
    entry = {
      sid: normalizedSid,
      controllers: new Set<AbortController>(),
      pinnedRedirects: new Map<string, PinnedRedirectEntry>(),
      supersededSids: new Set<string>(),
      updatedAt: Date.now(),
    };
    activeLiveSessions.set(userId, entry);
  } else {
    entry.updatedAt = Date.now();
  }

  entry.controllers.add(controller);

  const currentEntry = entry;
  return {
    superseded: false,
    sessionEntry: currentEntry,
    unregister: () => {
      currentEntry.controllers.delete(controller);
      if (currentEntry.controllers.size === 0 && activeLiveSessions.get(userId) === currentEntry) {
        currentEntry.updatedAt = Date.now();
      }
    },
  };
}

function stopUserLiveSession(userId: string, sid?: string | null) {
  const entry = activeLiveSessions.get(userId);
  if (!entry) return;
  // Se um stop atrasado de um canal antigo chegar depois que o novo canal já iniciou, ignora para não derrubar o novo
  if (sid && entry.sid !== sid) {
    entry.supersededSids.add(sid);
    return;
  }
  abortControllers(entry.controllers);
  entry.pinnedRedirects.clear();
  if (entry.sid) {
    entry.supersededSids.add(entry.sid);
  }
  entry.sid = '';
  entry.updatedAt = Date.now();
}

function isLikelyPlaylistUrl(rawUrl: string): boolean {
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase();
    return pathname.endsWith('.m3u8') || pathname.endsWith('.m3u') || pathname.includes('/live/');
  } catch {
    return rawUrl.toLowerCase().includes('.m3u8');
  }
}

function isLikelySegmentUrl(rawUrl: string): boolean {
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase();
    return (
      pathname.endsWith('.ts') ||
      pathname.endsWith('.m4s') ||
      pathname.endsWith('.mp4') ||
      pathname.endsWith('.aac') ||
      pathname.endsWith('.key')
    );
  } catch {
    return false;
  }
}

function extractCookiePairs(headers: Headers): string[] {
  const rawSetCookies: string[] = [];
  const headersWithGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headersWithGetSetCookie.getSetCookie === 'function') {
    rawSetCookies.push(...headersWithGetSetCookie.getSetCookie());
  } else {
    const single = headers.get('set-cookie');
    if (single) rawSetCookies.push(single);
  }

  const pairs: string[] = [];
  for (const cookie of rawSetCookies) {
    const firstPart = cookie.split(';')[0]?.trim();
    if (firstPart && firstPart.includes('=')) {
      pairs.push(firstPart);
    }
  }
  return pairs;
}

async function fetchWithSafeRedirects(
  initialUrl: string,
  userAgent: string,
  signal: AbortSignal,
  timeoutMs: number,
  initialCookieHeader?: string
): Promise<{ response: Response; finalUrl: string; cookieHeader: string }> {
  let currentUrl = initialUrl;
  const cookieJar = new Map<string, string>();
  if (initialCookieHeader) {
    for (const part of initialCookieHeader.split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0) {
        cookieJar.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
      }
    }
  }

  const timeoutController = new AbortController();
  const onParentAbort = () => timeoutController.abort();
  if (signal.aborted) {
    timeoutController.abort();
  } else {
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timeoutController.abort();
  }, timeoutMs);

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!isSafePublicUrl(currentUrl)) {
        throw new Error('UNSAFE_REDIRECT_URL');
      }

      const reqHeaders: Record<string, string> = {
        'User-Agent': userAgent,
        Accept: '*/*',
        'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
      };

      if (cookieJar.size > 0) {
        reqHeaders.Cookie = Array.from(cookieJar.entries())
          .map(([k, v]) => `${k}=${v}`)
          .join('; ');
      }

      const res = await fetch(currentUrl, {
        method: 'GET',
        headers: reqHeaders,
        redirect: 'manual',
        cache: 'no-store',
        signal: timeoutController.signal,
      });

      for (const pair of extractCookiePairs(res.headers)) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx > 0) {
          cookieJar.set(pair.slice(0, eqIdx).trim(), pair.slice(eqIdx + 1).trim());
        }
      }

      const isRedirect =
        res.status === 301 ||
        res.status === 302 ||
        res.status === 303 ||
        res.status === 307 ||
        res.status === 308;

      if (isRedirect) {
        const location = res.headers.get('location');
        // Descarta o corpo da resposta de redirecionamento imediatamente para não segurar o socket
        try {
          await res.body?.cancel();
        } catch {}

        if (!location) {
          const cookieHeader = Array.from(cookieJar.entries())
            .map(([k, v]) => `${k}=${v}`)
            .join('; ');
          return { response: res, finalUrl: currentUrl, cookieHeader };
        }

        const nextUrl = new URL(location, currentUrl).toString();
        if (!isSafePublicUrl(nextUrl)) {
          throw new Error('UNSAFE_REDIRECT_URL');
        }
        currentUrl = nextUrl;
        continue;
      }

      const cookieHeader = Array.from(cookieJar.entries())
        .map(([k, v]) => `${k}=${v}`)
        .join('; ');
      return { response: res, finalUrl: currentUrl, cookieHeader };
    }

    throw new Error('TOO_MANY_REDIRECTS');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onParentAbort);
  }
}

function buildProxiedHref(rawRef: string, baseUrl: string, sid: string): string {
  const trimmed = rawRef.trim();
  if (!trimmed || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return trimmed;
  }
  try {
    const resolved = new URL(trimmed, baseUrl).toString();
    if (!resolved.startsWith('http://') && !resolved.startsWith('https://')) {
      return trimmed;
    }
    return `/api/iptv/live?url=${encodeURIComponent(resolved)}&sid=${encodeURIComponent(sid)}`;
  } catch {
    return trimmed;
  }
}

function rewriteM3u8Playlist(playlist: string, finalBaseUrl: string, sid: string): string {
  const lines = playlist.split(/\r?\n/);
  const rewritten = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;

    if (trimmed.startsWith('#')) {
      // Reescreve atributos URI="..." em tags como #EXT-X-KEY, #EXT-X-MAP, #EXT-X-MEDIA, #EXT-X-I-FRAME-STREAM-INF
      if (trimmed.includes('URI="')) {
        return line.replace(/URI="([^"]+)"/g, (_match, uriVal: string) => {
          return `URI="${buildProxiedHref(uriVal, finalBaseUrl, sid)}"`;
        });
      }
      return line;
    }

    return buildProxiedHref(trimmed, finalBaseUrl, sid);
  });

  return rewritten.join('\n');
}

function bytesStartWithExtM3u(chunk: Uint8Array): boolean {
  let offset = 0;
  // Ignora BOM UTF-8 (EF BB BF)
  if (chunk.length >= 3 && chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf) {
    offset = 3;
  }
  // Ignora espaços/quebras de linha iniciais
  while (
    offset < chunk.length &&
    (chunk[offset] === 0x20 || chunk[offset] === 0x09 || chunk[offset] === 0x0a || chunk[offset] === 0x0d)
  ) {
    offset++;
  }
  // "#EXTM3U" = 0x23 0x45 0x58 0x54 0x4d 0x33 0x55
  const magic = [0x23, 0x45, 0x58, 0x54, 0x4d, 0x33, 0x55];
  if (chunk.length - offset < magic.length) return false;
  for (let i = 0; i < magic.length; i++) {
    if (chunk[offset + i] !== magic[i]) return false;
  }
  return true;
}

function bytesStartWithHtml(chunk: Uint8Array): boolean {
  let offset = 0;
  if (chunk.length >= 3 && chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf) {
    offset = 3;
  }
  while (
    offset < chunk.length &&
    (chunk[offset] === 0x20 || chunk[offset] === 0x09 || chunk[offset] === 0x0a || chunk[offset] === 0x0d)
  ) {
    offset++;
  }
  return offset < chunk.length && chunk[offset] === 0x3c; // '<'
}

export async function POST(req: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const sid = searchParams.get('sid');
  stopUserLiveSession(session.userId, sid);

  return new NextResponse(null, {
    status: 204,
    headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' },
  });
}

export async function DELETE(req: NextRequest) {
  return POST(req);
}

export async function GET(req: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  if (searchParams.get('action') === 'stop') {
    stopUserLiveSession(session.userId, searchParams.get('sid'));
    return new NextResponse(null, {
      status: 204,
      headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' },
    });
  }

  const targetUrl = searchParams.get('url')?.trim();
  const sid = (searchParams.get('sid') || 'default').trim().slice(0, 64);

  if (!targetUrl || !isSafePublicUrl(targetUrl)) {
    return NextResponse.json(
      { error: 'URL do stream ao vivo inválida ou bloqueada por segurança' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const controller = new AbortController();
  const { superseded, sessionEntry, unregister } = registerUserLiveController(
    session.userId,
    sid,
    controller
  );

  if (superseded) {
    return NextResponse.json(
      { error: 'Sessão encerrada porque outro canal ou aba assumiu a transmissão.' },
      {
        status: 409,
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'X-Live-Proxy-Error': 'session_superseded',
        },
      }
    );
  }

  const onClientAbort = () => {
    try {
      controller.abort();
    } catch {}
  };
  if (req.signal.aborted) {
    controller.abort();
  } else {
    req.signal.addEventListener('abort', onClientAbort, { once: true });
  }

  const cleanupSync = () => {
    req.signal.removeEventListener('abort', onClientAbort);
    unregister();
  };

  const isSegment = isLikelySegmentUrl(targetUrl);
  const timeoutMs = isSegment ? SEGMENT_CONNECT_TIMEOUT_MS : MANIFEST_CONNECT_TIMEOUT_MS;

  try {
    let upstreamRes: Response | null = null;
    let finalUrl = targetUrl;
    let sawCloudflareBlock = false;
    let lastStatus = 502;

    // Fixação de redirecionamento por sessão (sid): evita re-autenticar em /live/user/pass/id.m3u8 a cada 6s,
    // mantendo todas as atualizações de playlist fixadas no mesmo servidor edge e no mesmo token (1 única conexão!)
    const pinned = !isSegment ? sessionEntry.pinnedRedirects.get(targetUrl) : undefined;
    let effectiveRequestUrl = pinned ? pinned.finalUrl : targetUrl;
    let effectiveCookieHeader = pinned ? pinned.cookieHeader : '';
    let usedPinnedRedirect = Boolean(pinned);

    // Para segmentos (.ts/.m4s), usa apenas 1 tentativa direta com o UA principal para jamais abrir conexões extras.
    // Para playlists (.m3u8), só testa outro UA se houver bloqueio explícito do Cloudflare WAF (cf-ray em HTTP 403).
    const uaList = isSegment ? [USER_AGENTS[0]] : USER_AGENTS;

    for (let i = 0; i < uaList.length; i++) {
      const ua = uaList[i];
      let result = await fetchWithSafeRedirects(
        effectiveRequestUrl,
        ua,
        controller.signal,
        timeoutMs,
        effectiveCookieHeader
      );

      // Se o token do edge fixado expirou (401/403/404/410), limpa a fixação e resolve novamente pela URL original 1 vez
      if (
        usedPinnedRedirect &&
        !result.response.ok &&
        (result.response.status === 401 ||
          result.response.status === 403 ||
          result.response.status === 404 ||
          result.response.status === 410)
      ) {
        try {
          await result.response.body?.cancel();
        } catch {}
        sessionEntry.pinnedRedirects.delete(targetUrl);
        usedPinnedRedirect = false;
        effectiveRequestUrl = targetUrl;
        effectiveCookieHeader = '';
        result = await fetchWithSafeRedirects(targetUrl, ua, controller.signal, timeoutMs);
      }

      upstreamRes = result.response;
      finalUrl = result.finalUrl;
      lastStatus = upstreamRes.status;

      if (upstreamRes.ok) {
        if (!isSegment && finalUrl !== targetUrl) {
          sessionEntry.pinnedRedirects.set(targetUrl, {
            finalUrl,
            cookieHeader: result.cookieHeader,
          });
        }
        break;
      }

      const hasCfRay = Boolean(upstreamRes.headers.get('cf-ray'));
      const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();

      if (upstreamRes.status === 403 && (hasCfRay || contentType.includes('text/html'))) {
        sawCloudflareBlock = true;
        try {
          await upstreamRes.body?.cancel();
        } catch {}
        if (i < uaList.length - 1) {
          continue;
        }
        break;
      }

      // 401/403 direto do painel Xtream (sem Cloudflare), 404, 520-526, etc.: não repete outros UAs
      break;
    }

    if (!upstreamRes) {
      cleanupSync();
      return NextResponse.json(
        { error: 'Sem resposta do servidor IPTV' },
        {
          status: 502,
          headers: {
            'Cache-Control': 'no-store',
            'X-Live-Proxy-Error': 'upstream_unreachable',
          },
        }
      );
    }

    if (!upstreamRes.ok) {
      try {
        await upstreamRes.body?.cancel();
      } catch {}
      cleanupSync();

      const status = upstreamRes.status;
      let proxyError = 'upstream_error';
      let responseStatus = 502;

      if (sawCloudflareBlock) {
        proxyError = 'cloudflare_blocked';
        responseStatus = 403;
      } else if (status === 401 || status === 403 || status === 429 || status === 509) {
        proxyError = 'upstream_auth';
        responseStatus = status === 401 ? 401 : status === 429 ? 429 : 403;
      } else if (status === 404 || status === 410) {
        proxyError = 'upstream_not_found';
        responseStatus = 404;
      } else if (status >= 520 && status <= 526) {
        proxyError = 'cloudflare_origin';
        responseStatus = 502;
      } else {
        proxyError = 'upstream_unreachable';
        responseStatus = 502;
      }

      return NextResponse.json(
        { error: `Erro upstream IPTV (HTTP ${status})`, upstreamStatus: status },
        {
          status: responseStatus,
          headers: {
            'Cache-Control': 'no-store, no-cache, must-revalidate',
            'X-Live-Proxy-Error': proxyError,
            'X-Live-Proxy-Upstream-Status': String(lastStatus),
          },
        }
      );
    }

    if (!upstreamRes.body) {
      cleanupSync();
      return new NextResponse(null, {
        status: 204,
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    const upstreamContentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
    const contentTypeSaysPlaylist =
      upstreamContentType.includes('mpegurl') || upstreamContentType.includes('x-mpegurl');

    const reader = upstreamRes.body.getReader();
    const peekChunks: Uint8Array[] = [];
    let peekTotal = 0;
    let streamEndedEarly = false;

    while (peekTotal < 32) {
      const readRes = await reader.read();
      if (readRes.done) {
        streamEndedEarly = true;
        break;
      }
      if (readRes.value && readRes.value.byteLength > 0) {
        peekChunks.push(readRes.value);
        peekTotal += readRes.value.byteLength;
      }
    }

    if (peekTotal === 0) {
      cleanupSync();
      return NextResponse.json(
        { error: 'Stream ao vivo retornou resposta vazia' },
        {
          status: 502,
          headers: {
            'Cache-Control': 'no-store',
            'X-Live-Proxy-Error': 'upstream_empty',
          },
        }
      );
    }

    let firstChunk: Uint8Array;
    if (peekChunks.length === 1) {
      firstChunk = peekChunks[0];
    } else {
      firstChunk = new Uint8Array(peekTotal);
      let pos = 0;
      for (const c of peekChunks) {
        firstChunk.set(c, pos);
        pos += c.byteLength;
      }
    }
    const isPlaylist = contentTypeSaysPlaylist || (!isSegment && bytesStartWithExtM3u(firstChunk));

    // Se pediu playlist (.m3u8) mas o servidor devolveu HTML (página de erro/WAF), rejeita com erro claro
    if (
      !isPlaylist &&
      !isSegment &&
      isLikelyPlaylistUrl(targetUrl) &&
      (upstreamContentType.includes('text/html') || bytesStartWithHtml(firstChunk))
    ) {
      try {
        await reader.cancel();
      } catch {}
      cleanupSync();
      const hasCfRay = Boolean(upstreamRes.headers.get('cf-ray'));
      return NextResponse.json(
        { error: 'O servidor IPTV retornou HTML inesperado no lugar da playlist HLS' },
        {
          status: hasCfRay ? 403 : 502,
          headers: {
            'Cache-Control': 'no-store',
            'X-Live-Proxy-Error': hasCfRay ? 'cloudflare_blocked' : 'upstream_html',
          },
        }
      );
    }

    if (isPlaylist) {
      const chunks: Uint8Array[] = [firstChunk];
      let totalBytes = firstChunk.byteLength;

      try {
        while (!streamEndedEarly) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            totalBytes += value.byteLength;
            if (totalBytes > MAX_PLAYLIST_BYTES) {
              await reader.cancel();
              break;
            }
            chunks.push(value);
          }
        }
      } finally {
        cleanupSync();
      }

      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }

      const rawText = new TextDecoder('utf-8').decode(merged);
      const rewritten = rewriteM3u8Playlist(rawText, finalUrl, sid);

      return new NextResponse(rewritten, {
        status: 200,
        headers: {
          'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'X-Live-Proxy-Mode': 'playlist',
        },
      });
    }

    // Streaming binário zero-copy para segmentos (.ts, .m4s, chaves AES, etc.)
    const hasUpstreamEncoding = Boolean(upstreamRes.headers.get('content-encoding'));
    const upstreamLength = upstreamRes.headers.get('content-length');
    const finalContentType =
      upstreamContentType && !upstreamContentType.includes('text/html')
        ? upstreamContentType
        : 'video/mp2t';

    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(firstChunk);
        if (streamEndedEarly) {
          cleanupSync();
          streamController.close();
        }
      },
      async pull(streamController) {
        if (streamEndedEarly) return;
        try {
          const { done, value } = await reader.read();
          if (done) {
            cleanupSync();
            streamController.close();
            return;
          }
          if (value) {
            streamController.enqueue(value);
          }
        } catch (err) {
          cleanupSync();
          try {
            streamController.error(err);
          } catch {}
        }
      },
      async cancel() {
        try {
          controller.abort();
        } catch {}
        try {
          await reader.cancel();
        } catch {}
        cleanupSync();
      },
    });

    return new NextResponse(stream, {
      status: 200,
      headers: {
        'Content-Type': finalContentType,
        'Cache-Control': 'no-store, no-cache, must-revalidate',
        ...(!hasUpstreamEncoding && upstreamLength ? { 'Content-Length': upstreamLength } : {}),
      },
    });
  } catch (err: unknown) {
    cleanupSync();
    if (controller.signal.aborted || req.signal.aborted) {
      return new NextResponse(null, {
        status: 499,
        headers: {
          'Cache-Control': 'no-store',
          'X-Live-Proxy-Error': 'aborted',
        },
      });
    }

    const msg = err instanceof Error ? err.message : String(err);
    const isSecurityError = msg === 'UNSAFE_REDIRECT_URL';
    return NextResponse.json(
      { error: isSecurityError ? 'Redirecionamento bloqueado por segurança' : `Falha ao acessar stream ao vivo: ${msg}` },
      {
        status: isSecurityError ? 400 : 502,
        headers: {
          'Cache-Control': 'no-store',
          'X-Live-Proxy-Error': isSecurityError ? 'unsafe_redirect' : 'upstream_unreachable',
        },
      }
    );
  }
}
