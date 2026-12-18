import { NextRequest, NextResponse } from 'next/server';
import { getSession } from '@/lib/auth';

interface CacheEntry {
  variants: string[];
  expiresAt: number;
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 horas
const MAX_CACHE_ENTRIES = 500;
const resolveCache = new Map<string, CacheEntry>();

function getCached(key: string): string[] | null {
  const hit = resolveCache.get(key);
  if (!hit) return null;
  if (Date.now() > hit.expiresAt) {
    resolveCache.delete(key);
    return null;
  }
  return hit.variants;
}

function setCached(key: string, variants: string[]) {
  if (resolveCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = resolveCache.keys().next().value;
    if (firstKey) resolveCache.delete(firstKey);
  }
  resolveCache.set(key, {
    variants,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
}

function addCandidate(set: Set<string>, seenNorm: Set<string>, raw?: unknown) {
  if (typeof raw !== 'string') return;
  const cleaned = raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 2 || cleaned.length > 140) return;

  const norm = cleaned
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`]/g, '')
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (norm.length < 2 || seenNorm.has(norm)) return;
  seenNorm.add(norm);
  set.add(cleaned);
}

/**
 * 1. AniList GraphQL (gratuito, sem API key, cobertura excelente de animes novos e clássicos em Romaji/EN/JP/Sinônimos)
 */
async function fetchAniListTitles(query: string): Promise<string[]> {
  const results: string[] = [];
  try {
    const gql = `
      query ($search: String) {
        Page(page: 1, perPage: 5) {
          media(search: $search, type: ANIME) {
            title {
              romaji
              english
              native
            }
            synonyms
          }
        }
      }
    `;
    const res = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ query: gql, variables: { search: query } }),
      signal: AbortSignal.timeout(3500),
    });

    if (!res.ok) return results;
    const json = await res.json();
    const mediaList = json?.data?.Page?.media;
    if (!Array.isArray(mediaList)) return results;

    for (const m of mediaList) {
      if (m?.title?.english) results.push(m.title.english);
      if (m?.title?.romaji) results.push(m.title.romaji);
      if (m?.title?.native) results.push(m.title.native);
      if (Array.isArray(m?.synonyms)) {
        for (const syn of m.synonyms.slice(0, 6)) {
          if (typeof syn === 'string') results.push(syn);
        }
      }
    }
  } catch {
    // Silencioso em caso de timeout ou indisponibilidade externa
  }
  return results;
}

/**
 * 2. Kitsu API (gratuito, cobre títulos en, en_us, en_jp, ja_jp, canonicalTitle e abreviações)
 */
async function fetchKitsuTitles(query: string): Promise<string[]> {
  const results: string[] = [];
  try {
    const url = `https://kitsu.io/api/edge/anime?filter[text]=${encodeURIComponent(query)}&page[limit]=3`;
    const res = await fetch(url, {
      headers: {
        Accept: 'application/vnd.api+json',
        'User-Agent': 'AGUENATV/1.0',
      },
      signal: AbortSignal.timeout(3500),
    });

    if (!res.ok) return results;
    const json = await res.json();
    const items = json?.data;
    if (!Array.isArray(items)) return results;

    for (const item of items) {
      const attrs = item?.attributes;
      if (!attrs) continue;
      if (attrs.canonicalTitle) results.push(attrs.canonicalTitle);
      if (attrs.titles && typeof attrs.titles === 'object') {
        for (const val of Object.values(attrs.titles)) {
          if (typeof val === 'string') results.push(val);
        }
      }
      if (Array.isArray(attrs.abbreviatedTitles)) {
        for (const abbr of attrs.abbreviatedTitles.slice(0, 4)) {
          if (typeof abbr === 'string') results.push(abbr);
        }
      }
    }
  } catch {
    // Silencioso
  }
  return results;
}

/**
 * 3. TMDb Multi-Search (cobre Filmes, Séries, Doramas e Animes cruzando PT-BR, EN, idioma original e títulos alternativos)
 */
async function fetchTMDbTitles(query: string): Promise<string[]> {
  const tmdbKey = process.env.TMDB_API_KEY;
  if (!tmdbKey) return [];

  const results: string[] = [];
  try {
    const [ptRes, enRes] = await Promise.all([
      fetch(
        `https://api.themoviedb.org/3/search/multi?api_key=${tmdbKey}&language=pt-BR&query=${encodeURIComponent(query)}&page=1`,
        { signal: AbortSignal.timeout(3500) }
      ).catch(() => null),
      fetch(
        `https://api.themoviedb.org/3/search/multi?api_key=${tmdbKey}&language=en-US&query=${encodeURIComponent(query)}&page=1`,
        { signal: AbortSignal.timeout(3500) }
      ).catch(() => null),
    ]);

    const topIds: Array<{ mediaType: 'movie' | 'tv'; id: number }> = [];
    const seenIds = new Set<string>();

    for (const res of [ptRes, enRes]) {
      if (!res || !res.ok) continue;
      const json = await res.json();
      const list = Array.isArray(json?.results) ? json.results.slice(0, 4) : [];
      for (const item of list) {
        if (item.media_type !== 'movie' && item.media_type !== 'tv') continue;
        if (item.title) results.push(item.title);
        if (item.original_title) results.push(item.original_title);
        if (item.name) results.push(item.name);
        if (item.original_name) results.push(item.original_name);

        const idKey = `${item.media_type}_${item.id}`;
        if (!seenIds.has(idKey) && topIds.length < 2) {
          seenIds.add(idKey);
          topIds.push({ mediaType: item.media_type, id: item.id });
        }
      }
    }

    // Busca alternative_titles + translations dos 2 melhores matches para cruzar títulos em outros idiomas
    if (topIds.length > 0) {
      const detailResponses = await Promise.all(
        topIds.map(({ mediaType, id }) =>
          fetch(
            `https://api.themoviedb.org/3/${mediaType}/${id}?api_key=${tmdbKey}&language=pt-BR&append_to_response=translations,alternative_titles`,
            { signal: AbortSignal.timeout(3000) }
          ).catch(() => null)
        )
      );

      for (const dRes of detailResponses) {
        if (!dRes || !dRes.ok) continue;
        const d = await dRes.json();
        if (d.title) results.push(d.title);
        if (d.original_title) results.push(d.original_title);
        if (d.name) results.push(d.name);
        if (d.original_name) results.push(d.original_name);

        const translations = d.translations?.translations || [];
        for (const t of translations) {
          if (['pt', 'en', 'es', 'ja', 'ko'].includes(t?.iso_639_1)) {
            if (t?.data?.title) results.push(t.data.title);
            if (t?.data?.name) results.push(t.data.name);
          }
        }

        const altList = d.alternative_titles?.results || d.alternative_titles?.titles || [];
        for (const alt of altList.slice(0, 12)) {
          if (alt?.title) results.push(alt.title);
        }
      }
    }
  } catch {
    // Silencioso
  }
  return results;
}

export async function GET(req: NextRequest) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const rawQuery = (searchParams.get('q') || '').trim();

  if (rawQuery.length < 3 || rawQuery.length > 120) {
    return NextResponse.json({ variants: [] });
  }

  const cacheKey = rawQuery.toLowerCase();
  const cached = getCached(cacheKey);
  if (cached) {
    return NextResponse.json(
      { variants: cached, cached: true },
      { headers: { 'Cache-Control': 'public, s-maxage=86400, stale-while-revalidate=43200' } }
    );
  }

  const [anilistTitles, kitsuTitles, tmdbTitles] = await Promise.all([
    fetchAniListTitles(rawQuery),
    fetchKitsuTitles(rawQuery),
    fetchTMDbTitles(rawQuery),
  ]);

  const uniqueSet = new Set<string>();
  const seenNorm = new Set<string>();

  // Adiciona a própria busca primeiro para não duplicá-la nas variantes extras
  addCandidate(uniqueSet, seenNorm, rawQuery);

  // Prioriza AniList/Kitsu/TMDb combinados
  for (const t of [...anilistTitles, ...tmdbTitles, ...kitsuTitles]) {
    addCandidate(uniqueSet, seenNorm, t);
    if (uniqueSet.size >= 30) break;
  }

  // Remove a query original da lista de variantes extras
  uniqueSet.delete(rawQuery);
  const variants = Array.from(uniqueSet);

  setCached(cacheKey, variants);

  return NextResponse.json(
    { variants, cached: false },
    { headers: { 'Cache-Control': 'public, s-maxage=86400, stale-while-revalidate=43200' } }
  );
}
