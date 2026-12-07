import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';
import { isSafePublicUrl } from '@/lib/security';

export interface VideoStreamStats {
  sizeBytes?: number;
  sizeMB?: number;
  sizeFormatted?: string;
  duration?: number;
  durationFormatted?: string;
  dimensions?: string;
  codec?: string;
  bitrate?: string;
  isLive?: boolean;
}

const statsCache = new Map<string, { stats: VideoStreamStats; timestamp: number }>();
const CACHE_TTL_MS = 1000 * 60 * 60 * 2; // 2 horas

export async function GET(req: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const streamUrl = searchParams.get('url');

  if (!streamUrl) {
    return NextResponse.json({ error: 'URL do stream é obrigatória' }, { status: 400 });
  }

  // Proteção contra SSRF: bloqueia URLs internas, loopbacks e metadados de nuvem
  if (!isSafePublicUrl(streamUrl)) {
    return NextResponse.json({ error: 'Endereço de stream inválido ou restrito por segurança' }, { status: 400 });
  }

  // Verifica cache em memória para resposta instantânea
  const cached = statsCache.get(streamUrl);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return NextResponse.json(cached.stats, {
      headers: { 'Cache-Control': 'public, s-maxage=7200, stale-while-revalidate=3600' },
    });
  }

  const lowerUrl = streamUrl.toLowerCase();
  const isM3u8 = lowerUrl.includes('.m3u8') || lowerUrl.includes('/live/');
  const stats: VideoStreamStats = {
    isLive: isM3u8,
  };

  // Proteção crítica para contas de 1 tela: NUNCA abre requisição HTTP do servidor para streams ao vivo (.m3u8 / /live/),
  // pois uma segunda conexão simultânea a partir do IP do servidor derruba o canal do usuário.
  if (isM3u8) {
    stats.codec = 'H.264 / AAC';
    stats.sizeFormatted = 'Fluxo Contínuo';
    return NextResponse.json(stats, {
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  const headers = {
    'User-Agent': 'IPTVSmarters/1.0',
    Accept: '*/*',
  };

  try {
    // Para arquivos de vídeo VOD (MP4, MKV)
    let contentLength = 0;

    // 1. Tenta HEAD request leve
    let originUnavailable = false;
    try {
        const headRes = await fetch(streamUrl, {
          method: 'HEAD',
          headers,
          signal: AbortSignal.timeout(2000),
        });

        if (headRes.status >= 520 && headRes.status <= 526) {
          originUnavailable = true;
        }

        if (headRes.ok) {
          const cl = headRes.headers.get('content-length');
          if (cl) contentLength = Number(cl);
        }
      } catch (e) {
        // Fallback
      }

      // 2. Se HEAD não retornou Content-Length, tenta requisição parcial GET Range: bytes=0-0
      if (!originUnavailable && (!contentLength || isNaN(contentLength))) {
        try {
          const rangeRes = await fetch(streamUrl, {
            method: 'GET',
            headers: {
              ...headers,
              Range: 'bytes=0-0',
            },
            signal: AbortSignal.timeout(3500),
          });

          // O servidor CDN retorna Content-Range: bytes 0-0/1458928372
          const cr = rangeRes.headers.get('content-range');
          if (cr) {
            const match = cr.match(/\/(\d+)$/);
            if (match) {
              contentLength = Number(match[1]);
            }
          }
          if (!contentLength) {
            const cl = rangeRes.headers.get('content-length');
            if (cl && Number(cl) > 1000) contentLength = Number(cl);
          }
        } catch (e) {}
      }

      if (contentLength && contentLength > 0) {
        stats.sizeBytes = contentLength;
        const mb = Number((contentLength / (1024 * 1024)).toFixed(1));
        stats.sizeMB = mb;
        if (mb >= 1024) {
          stats.sizeFormatted = `${(mb / 1024).toFixed(2)} GB (${Math.round(mb)} MB)`;
        } else {
          stats.sizeFormatted = `${Math.round(mb)} MB`;
        }
      }

      // Codec padrão de arquivos VOD de IPTV
      stats.codec = 'H.264 (AVC) / AAC';

    statsCache.set(streamUrl, { stats, timestamp: Date.now() });
    return NextResponse.json(stats, {
      headers: { 'Cache-Control': 'public, s-maxage=7200, stale-while-revalidate=3600' },
    });
  } catch (err) {
    console.warn('[Video Info] Falha ao extrair estatísticas do stream:', err);
    return NextResponse.json(stats);
  }
}
