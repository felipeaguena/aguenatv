import { BaseStreamItem } from './types';
import { getSortScore } from './stream-utils';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'that', 'this', 'your', 'part',
  'que', 'com', 'para', 'por', 'uma', 'uns', 'umas', 'dos', 'das', 'nos', 'nas',
  'del', 'los', 'las', 'fhd', 'uhd', '4k', 'hd', 'sd', 'dub', 'leg', 'dublado',
  'legendado', 'dual', 'nacional', 'filme', 'serie', 'temporada', 'vol', 'parte',
]);

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractKeywords(title: string): string[] {
  return normalizeText(title)
    .split(' ')
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w) && !/^\d{4}$/.test(w));
}

function deterministicHash(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 4294967295; // 0..1
}

/**
 * Seleciona títulos relacionados mais assertivos e variados combinando:
 * 1. Palavras-chave do título (franquias, sequências, spin-offs)
 * 2. Gêneros reais (TMDb) cruzados com a categoria do catálogo
 * 3. Mesma categoria IPTV
 * 4. Tendência / qualidade (avaliação + novidades recentes)
 * 5. Variação determinística por item para não repetir sempre os mesmos 12 títulos
 */
export function getSmartRelatedStreams(
  currentItem: BaseStreamItem,
  candidates: BaseStreamItem[],
  genres: string[] = [],
  limit = 12
): BaseStreamItem[] {
  const currentId = String(currentItem.stream_id);
  const currentKeywords = extractKeywords(currentItem.title || currentItem.name || '');
  const normGenres = genres.map(normalizeText).filter((g) => g.length >= 3);
  const currentCatId = currentItem.category_id ? String(currentItem.category_id) : null;

  const filtered = candidates.filter(
    (c) => String(c.stream_id) !== currentId && c.stream_type === currentItem.stream_type
  );

  if (filtered.length <= limit) {
    return filtered;
  }

  // Encontra o maior sortScore para normalizar tendência/novidade entre 0 e 10
  let maxSort = 1;
  for (let i = 0; i < filtered.length; i++) {
    const s = getSortScore(filtered[i]);
    if (s > maxSort) maxSort = s;
  }

  const scored = filtered.map((cand) => {
    let score = 0;
    const candTitleNorm = normalizeText(cand.title || cand.name || '');
    const candCatNorm = normalizeText(cand.category_name || '');

    // 1. Afinidade por franquia / palavras-chave do título
    if (currentKeywords.length > 0) {
      let keywordHits = 0;
      for (const kw of currentKeywords) {
        if (candTitleNorm.includes(kw)) {
          keywordHits++;
        }
      }
      if (keywordHits > 0) {
        score += Math.min(keywordHits, 3) * 45;
      }
    }

    // 2. Mesma categoria na lista IPTV
    if (currentCatId && cand.category_id && String(cand.category_id) === currentCatId) {
      score += 18;
    }

    // 3. Cruzamento com gêneros enriquecidos (TMDb)
    if (normGenres.length > 0 && candCatNorm) {
      let genreHits = 0;
      for (const g of normGenres) {
        const gWord = g.split(' ')[0];
        if (candCatNorm.includes(g) || (gWord.length >= 4 && candCatNorm.includes(gWord))) {
          genreHits++;
        }
      }
      score += Math.min(genreHits, 3) * 14;
    }

    // 4. Tendência / Novidade (itens recém-adicionados ao servidor)
    const recencyRatio = Math.max(0, Math.min(1, getSortScore(cand) / maxSort));
    score += recencyRatio * 12;

    // 5. Qualidade (avaliação / rating)
    const numRating = Number(cand.rating);
    if (!Number.isNaN(numRating) && numRating > 0) {
      score += Math.min(numRating, 10) * 1.4;
    }

    // 6. Variação determinística baseada no par (item atual + candidato)
    // Evita que todos os itens da mesma categoria mostrem sempre os mesmos 12 resultados
    score += deterministicHash(`${currentId}:${cand.stream_id}`) * 16;

    return { item: cand, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.item);
}
