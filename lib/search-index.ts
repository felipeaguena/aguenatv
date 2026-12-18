import { BaseStreamItem, StreamType } from './types';
import { localDB } from './db-local';
import { expandQueryWithAliases } from './anime-aliases';

export interface SearchItemEntry {
  item: BaseStreamItem;
  normTitle: string;
  cleanNormTitle: string; // título sem tags IPTV ([L], 4K, DUB, etc.) para cruzamento preciso
  normCat: string;
  words: string[];
  normAliases: string[];
}

const STREAM_ALIASES_SETTING_KEY = 'multilingual_stream_aliases';

let cachedSearchEntries: SearchItemEntry[] | null = null;
let preloadPromise: Promise<SearchItemEntry[]> | null = null;
let streamAliasesMap: Record<string, string[]> = {};
let aliasesLoadedFromDB = false;
let persistAliasesTimer: ReturnType<typeof setTimeout> | null = null;

const resolvedQueryCache = new Map<string, string[]>();
const inflightResolveMap = new Map<string, Promise<string[]>>();

export function normalizeSearchText(str: string): string {
  return str
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/['’`]/g, '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w\s]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripIptvTags(title: string): string {
  return title
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\((?:dub|leg|dual|4k|uhd|fhd|hd|sd|cam|l|d)\)/gi, ' ')
    .replace(/\b(?:4k|uhd|fhd|hd|dublado|legendado|dual\s*audio)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function getStreamKey(streamType: StreamType | string, streamId: string | number): string {
  return `${streamType}_${streamId}`;
}

async function ensureStreamAliasesLoaded(): Promise<void> {
  if (aliasesLoadedFromDB || !localDB) return;
  aliasesLoadedFromDB = true;
  try {
    const setting = await localDB.settings.get(STREAM_ALIASES_SETTING_KEY);
    if (setting?.value && typeof setting.value === 'object') {
      streamAliasesMap = { ...setting.value, ...streamAliasesMap };
    }
  } catch {
    // Silencioso
  }
}

function schedulePersistStreamAliases(): void {
  if (!localDB) return;
  if (persistAliasesTimer) clearTimeout(persistAliasesTimer);
  persistAliasesTimer = setTimeout(async () => {
    try {
      await localDB.settings.put({
        key: STREAM_ALIASES_SETTING_KEY,
        value: streamAliasesMap,
      });
    } catch {
      // Silencioso
    }
  }, 500);
}

/**
 * Registra títulos alternativos/multilíngues (PT-BR, EN, Romaji, JP, sinônimos) para um item do catálogo.
 * Mantém esses títulos ocultos na UI, mas 100% pesquisáveis no sistema (Omnibar e /search) instantaneamente.
 */
export function registerStreamAliases(
  streamType: StreamType | string,
  streamId: string | number,
  aliases: Array<string | null | undefined>
): void {
  if (!streamType || !streamId || !Array.isArray(aliases) || aliases.length === 0) return;

  const key = getStreamKey(streamType, streamId);
  const existing = streamAliasesMap[key] || [];
  const nextSet = new Set<string>(existing);
  let changed = false;

  for (const raw of aliases) {
    if (!raw || typeof raw !== 'string') continue;
    const norm = normalizeSearchText(raw);
    if (norm.length >= 2 && !nextSet.has(norm)) {
      nextSet.add(norm);
      changed = true;
    }
  }

  if (!changed) return;

  const merged = Array.from(nextSet).slice(0, 20);
  streamAliasesMap[key] = merged;

  // Atualiza entrada já em memória para efeito imediato (< 1ms)
  if (cachedSearchEntries) {
    for (let i = 0; i < cachedSearchEntries.length; i++) {
      const e = cachedSearchEntries[i];
      if (getStreamKey(e.item.stream_type, e.item.stream_id) === key) {
        e.normAliases = merged;
        break;
      }
    }
  }

  schedulePersistStreamAliases();
}

function toSearchEntry(item: BaseStreamItem, idx: number): SearchItemEntry {
  const rawTitle = (item.title || item.name || '').trim();
  const normTitle = normalizeSearchText(rawTitle);
  const cleanNormTitle = normalizeSearchText(stripIptvTags(rawTitle)) || normTitle;
  const normCat = normalizeSearchText(item.category_name || '');
  const key = getStreamKey(item.stream_type, item.stream_id);
  const normAliases = streamAliasesMap[key] || [];

  return {
    item: {
      ...item,
      id: item.id || `${item.stream_type}_${item.stream_id || idx}`,
    },
    normTitle,
    cleanNormTitle,
    normCat,
    words: normTitle.split(/\s+/).filter(Boolean),
    normAliases,
  };
}

/**
 * Inicializa ou atualiza o cache em memória de busca com itens pré-normalizados.
 */
export function initSearchIndex(items: BaseStreamItem[]): void {
  if (!items || items.length === 0) {
    cachedSearchEntries = [];
    return;
  }

  cachedSearchEntries = items.map(toSearchEntry);
}

/**
 * Garante que os itens do IndexedDB (e seus aliases multilíngues salvos) estejam carregados em memória.
 * Processa em lotes com pequenos yields para não travar a thread principal no Android WebView.
 */
export async function ensureSearchDataLoaded(): Promise<SearchItemEntry[]> {
  await ensureStreamAliasesLoaded();

  if (cachedSearchEntries && cachedSearchEntries.length > 0) {
    return cachedSearchEntries;
  }

  if (preloadPromise) {
    return preloadPromise;
  }

  if (!localDB) return [];

  preloadPromise = (async () => {
    try {
      await ensureStreamAliasesLoaded();
      const items = await localDB.streams.toArray();
      if (!items || items.length === 0) {
        cachedSearchEntries = [];
        return [];
      }

      const BATCH_SIZE = 2500;
      const entries: SearchItemEntry[] = new Array(items.length);
      for (let i = 0; i < items.length; i++) {
        entries[i] = toSearchEntry(items[i] as unknown as BaseStreamItem, i);
        if (i > 0 && i % BATCH_SIZE === 0) {
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }
      cachedSearchEntries = entries;
      return entries;
    } catch (err) {
      console.warn('[search-index] Erro ao carregar itens do IndexedDB para memória:', err);
      return cachedSearchEntries || [];
    } finally {
      preloadPromise = null;
    }
  })();

  return preloadPromise;
}

/**
 * Resolve equivalentes multilíngues (JP/Romaji ↔ EN ↔ PT-BR) via API do servidor
 * (AniList + Kitsu + TMDb) com cache local para buscas instantâneas subsequentes.
 */
async function resolveMultilingualVariants(query: string): Promise<string[]> {
  if (typeof window === 'undefined') return [];
  const normKey = normalizeSearchText(query);
  if (normKey.length < 3) return [];

  const cached = resolvedQueryCache.get(normKey);
  if (cached) return cached;

  const inflight = inflightResolveMap.get(normKey);
  if (inflight) return inflight;

  const promise = (async () => {
    try {
      const res = await fetch(`/api/search/resolve-titles?q=${encodeURIComponent(query.trim())}`);
      if (!res.ok) return [];
      const data = await res.json();
      const variants: string[] = Array.isArray(data?.variants) ? data.variants : [];
      resolvedQueryCache.set(normKey, variants);
      return variants;
    } catch {
      return [];
    } finally {
      inflightResolveMap.delete(normKey);
    }
  })();

  inflightResolveMap.set(normKey, promise);
  return promise;
}

interface ParsedVariant {
  norm: string;
  tokens: string[];
  isExternal?: boolean;
}

function matchEntries(
  entries: SearchItemEntry[],
  parsedVariants: ParsedVariant[],
  maxResults: number,
  earlyReturnTier1: boolean
): { results: BaseStreamItem[]; vodCount: number; externalHits: BaseStreamItem[] } {
  const mainNorm = parsedVariants[0].norm;
  const mainTokens = parsedVariants[0].tokens;

  // Prioridade absoluta para Séries e Filmes (VOD); Canais ao Vivo (live) só aparecem depois
  // quando sobram vagas e com correspondência direta no título do canal.
  const vodTier1: BaseStreamItem[] = []; // VOD: título ou alias começa com a busca
  const vodTier2: BaseStreamItem[] = []; // VOD: palavra do título começa com a busca
  const vodTier3: BaseStreamItem[] = []; // VOD: todos os tokens / variante multilíngue batem
  const vodTier4: BaseStreamItem[] = []; // VOD: categoria bate com a busca

  const liveTier1: BaseStreamItem[] = []; // Canal: título começa exatamente com a busca
  const liveTier2: BaseStreamItem[] = []; // Canal: palavra do título começa com a busca
  const liveTier3: BaseStreamItem[] = []; // Canal: todos os tokens batem no título do canal

  const externalHits: BaseStreamItem[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const key = getStreamKey(entry.item.stream_type, entry.item.stream_id);
    if (seen.has(key)) continue;

    const isLive = entry.item.stream_type === 'live';

    // Prioridade 1: Título principal ou alias multilíngue já registrado começa com a busca
    if (
      entry.normTitle.startsWith(mainNorm) ||
      (!isLive && entry.normAliases.some((a) => a.startsWith(mainNorm)))
    ) {
      seen.add(key);
      if (isLive) {
        liveTier1.push(entry.item);
      } else {
        vodTier1.push(entry.item);
        if (earlyReturnTier1 && vodTier1.length >= maxResults) {
          return { results: vodTier1.slice(0, maxResults), vodCount: vodTier1.length, externalHits };
        }
      }
      continue;
    }

    // Prioridade 2: Alguma palavra do título começa com a busca principal
    if (entry.words.some((w) => w.startsWith(mainNorm))) {
      seen.add(key);
      if (isLive) {
        liveTier2.push(entry.item);
      } else {
        vodTier2.push(entry.item);
      }
      continue;
    }

    // Prioridade 3: Todos os tokens batem no título, nos aliases registrados do item, ou em alguma variante multilíngue
    let matchedVariant = false;
    let matchedByExternal = false;

    if (
      !isLive &&
      entry.normAliases.some(
        (a) => a.includes(mainNorm) || mainTokens.every((tok) => a.includes(tok))
      )
    ) {
      matchedVariant = true;
    }

    if (!matchedVariant) {
      const variantsToCheck = isLive ? [parsedVariants[0]] : parsedVariants;
      for (let v = 0; v < variantsToCheck.length; v++) {
        const { tokens, norm, isExternal } = variantsToCheck[v];
        const directMatch =
          tokens.every((tok) => entry.normTitle.includes(tok)) ||
          entry.normTitle.includes(norm);

        // Cruzamento reverso seguro para títulos longos (apenas VOD)
        const reverseMatch =
          !isLive &&
          Boolean(isExternal) &&
          entry.cleanNormTitle.length >= 8 &&
          entry.cleanNormTitle.includes(' ') &&
          norm.includes(entry.cleanNormTitle);

        if (directMatch || reverseMatch) {
          matchedVariant = true;
          matchedByExternal = Boolean(isExternal);
          break;
        }
      }
    }

    if (matchedVariant) {
      seen.add(key);
      if (isLive) {
        liveTier3.push(entry.item);
      } else {
        vodTier3.push(entry.item);
        if (matchedByExternal) externalHits.push(entry.item);
      }
      continue;
    }

    // Prioridade 4: Categoria bate com a busca principal (apenas filmes/séries para evitar ruído de canais)
    if (!isLive && mainTokens.every((tok) => entry.normCat.includes(tok))) {
      seen.add(key);
      vodTier4.push(entry.item);
    }
  }

  // Ordena séries primeiro e filmes em seguida dentro de cada tier VOD, e canais ao vivo sempre por último
  const sortVod = (list: BaseStreamItem[]) =>
    list.sort((a, b) => {
      if (a.stream_type === b.stream_type) return 0;
      return a.stream_type === 'series' ? -1 : 1;
    });

  const allVod = [
    ...sortVod(vodTier1),
    ...sortVod(vodTier2),
    ...sortVod(vodTier3),
    ...sortVod(vodTier4),
  ];

  const allLive = [...liveTier1, ...liveTier2, ...liveTier3];

  return {
    results: [...allVod, ...allLive].slice(0, maxResults),
    vodCount: allVod.length,
    externalHits,
  };
}

function buildParsedVariants(rawVariants: string[], isExternal = false): ParsedVariant[] {
  const seen = new Set<string>();
  const out: ParsedVariant[] = [];
  for (const v of rawVariants) {
    const norm = normalizeSearchText(v);
    if (!norm || seen.has(norm)) continue;
    const tokens = norm.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    seen.add(norm);
    out.push({ norm, tokens, isExternal });
  }
  return out;
}

/**
 * Busca ultrarrápida em memória com cruzamento multilíngue automático (PT-BR ↔ EN ↔ Romaji ↔ JP).
 * Se não houver correspondência local suficiente, resolve variantes via AniList/Kitsu/TMDb
 * e aprende os aliases localmente para que futuras buscas sejam instantâneas (< 1ms).
 */
export async function searchStreams(query: string, maxResults = 5): Promise<BaseStreamItem[]> {
  const cleanQ = query.trim();
  if (!cleanQ) return [];

  const entries = await ensureSearchDataLoaded();
  if (!entries || entries.length === 0) return [];

  const baseParsed = buildParsedVariants(expandQueryWithAliases(cleanQ), false);
  if (baseParsed.length === 0) return [];

  const localMatch = matchEntries(entries, baseParsed, maxResults, true);

  // Se já encontrou resultados VOD (séries/filmes) locais suficientes, retorna em < 1ms
  if (localMatch.vodCount >= Math.min(3, maxResults) || cleanQ.length < 3) {
    return localMatch.results;
  }

  // Cruzamento multilíngue dinâmico (ex: "Seitokai ni mo Ana wa Aru!" -> "Even the Student Council Has Its Holes!")
  const remoteVariants = await resolveMultilingualVariants(cleanQ);
  if (remoteVariants.length === 0) {
    return localMatch.results;
  }

  const remoteParsed = buildParsedVariants(remoteVariants, true);
  const combinedParsed = [...baseParsed, ...remoteParsed];
  const expandedMatch = matchEntries(entries, combinedParsed, maxResults, false);

  // Aprende os aliases para os itens encontrados via cruzamento multilíngue
  if (expandedMatch.externalHits.length > 0) {
    const learnedAliases = [cleanQ, ...remoteVariants.slice(0, 6)];
    for (const hit of expandedMatch.externalHits.slice(0, 8)) {
      registerStreamAliases(hit.stream_type, hit.stream_id, learnedAliases);
    }
  }

  return expandedMatch.results;
}

/**
 * Busca completa para a página dedicada de pesquisa (/search),
 * também com cruzamento multilíngue automático (PT-BR ↔ EN ↔ Romaji ↔ JP).
 */
export async function searchAllStreams(query: string, limit = 500): Promise<BaseStreamItem[]> {
  const cleanQ = query.trim();
  if (!cleanQ) return [];

  const entries = await ensureSearchDataLoaded();
  if (!entries || entries.length === 0) return [];

  const baseParsed = buildParsedVariants(expandQueryWithAliases(cleanQ), false);
  if (baseParsed.length === 0) return [];

  const localMatch = matchEntries(entries, baseParsed, limit, false);

  // Se houver poucos ou nenhum resultado VOD local e a busca tiver >= 3 caracteres, cruza em outros idiomas
  if (localMatch.vodCount >= 3 || cleanQ.length < 3) {
    return localMatch.results;
  }

  const remoteVariants = await resolveMultilingualVariants(cleanQ);
  if (remoteVariants.length === 0) {
    return localMatch.results;
  }

  const remoteParsed = buildParsedVariants(remoteVariants, true);
  const combinedParsed = [...baseParsed, ...remoteParsed];
  const expandedMatch = matchEntries(entries, combinedParsed, limit, false);

  if (expandedMatch.externalHits.length > 0) {
    const learnedAliases = [cleanQ, ...remoteVariants.slice(0, 6)];
    for (const hit of expandedMatch.externalHits.slice(0, 12)) {
      registerStreamAliases(hit.stream_type, hit.stream_id, learnedAliases);
    }
  }

  return expandedMatch.results;
}

/**
 * Função retrocompatível
 */
export function searchFuzzy(query: string, maxResults = 30): BaseStreamItem[] {
  if (!cachedSearchEntries || !query.trim()) return [];
  const q = normalizeSearchText(query);
  const results: BaseStreamItem[] = [];
  for (let i = 0; i < cachedSearchEntries.length; i++) {
    const entry = cachedSearchEntries[i];
    if (
      entry.normTitle.includes(q) ||
      entry.normCat.includes(q) ||
      entry.normAliases.some((a) => a.includes(q))
    ) {
      results.push(entry.item);
      if (results.length >= maxResults) break;
    }
  }
  return results;
}
