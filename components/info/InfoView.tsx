'use client';
import { useState, useEffect, useMemo, useCallback } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  Play,
  Heart,
  CheckCircle2,
  Star,
  ArrowLeft,
  Sparkles,
  Layers,
  Clock,
  ChevronDown,
  Film,
  Tv,
  Users,
  Video,
  X,
  ExternalLink,
  Calendar,
  AlertCircle,
  Search,
  Languages,
  Eye,
  Download,
  Trash2,
  HardDrive,
  WifiOff,
} from 'lucide-react';
import { localDB, getSavedIPTVConfig } from '@/lib/db-local';
import { fetchIPTVApi, getEffectiveStreamHost } from '@/lib/iptv-client';
import {
  BaseStreamItem,
  StreamType,
  SeriesInfoResponse,
  SeriesEpisode,
  SeriesSeason,
  EnrichedMetadata,
  CastMember,
  EnrichedEpisodeMetadata,
  SeasonOfficialMetadata,
  IPTVAccount,
} from '@/lib/types';
import { getWatchUrl, getRouteType, getPersonUrl } from '@/lib/routes';
import { buildSortedSeasonList, getDefaultSeason, getEpisodesForSeason, formatEpisodeTitle, isSpecialSeason, findNextEpisodeToWatch } from '@/lib/series';
import { useFavorites } from '@/hooks/useFavorites';
import { useWatched } from '@/hooks/useWatched';
import { cleanCategoryName } from '@/lib/stream-utils';
import { getSmartRelatedStreams } from '@/lib/related-recommendations';
import { registerStreamAliases } from '@/lib/search-index';
import {
  downloadVideoForOffline,
  deleteOfflineDownload,
  buildDownloadId,
  isNativeApp,
  OfflineDownload,
} from '@/lib/download-manager';
import { useOfflineDownloads } from '@/hooks/useOfflineDownloads';
import { usePlayer } from '@/context/PlayerContext';
import MediaCard from '@/components/media/MediaCard';
import ImageWithFallback from '@/components/ui/ImageWithFallback';

interface InfoViewProps {
  type: string;
  id: string;
}

export default function InfoView({ type, id }: InfoViewProps) {
  const router = useRouter();

  const [item, setItem] = useState<BaseStreamItem | null>(null);
  const [related, setRelated] = useState<BaseStreamItem[]>([]);
  const [loading, setLoading] = useState(true);

  // Estados de episódios para Séries
  const [seriesInfo, setSeriesInfo] = useState<SeriesInfoResponse | null>(null);
  const [selectedSeason, setSelectedSeason] = useState<string>('1');
  const [isSeasonDropdownOpen, setIsSeasonDropdownOpen] = useState(false);
  const [loadingSeries, setLoadingSeries] = useState(false);
  const [seasonEpisodesMeta, setSeasonEpisodesMeta] = useState<Record<string | number, EnrichedEpisodeMetadata>>({});
  const [seasonOfficialMeta, setSeasonOfficialMeta] = useState<SeasonOfficialMetadata | null>(null);

  // Metadados enriquecidos (TMDb / Kitsu / TVMaze)
  const [enrichedMetadata, setEnrichedMetadata] = useState<EnrichedMetadata | null>(null);
  const [loadingMetadata, setLoadingMetadata] = useState(false);
  const [isTrailerModalOpen, setIsTrailerModalOpen] = useState(false);

  const { isFavorite, addFavorite, removeFavorite } = useFavorites();
  const { isWatched, markWatched, removeWatched, watchedList } = useWatched();
  const { play } = usePlayer();

  // Estados de Configuração IPTV e Downloads Offline Unificados
  const {
    downloadedMap,
    isDownloaded,
    getDownload,
    getProgress,
    isDownloading,
    deleteDownload,
    deleteOfflineItem,
    refreshDownloads,
  } = useOfflineDownloads();
  const [config, setConfig] = useState<IPTVAccount | null>(null);
  const [downloadingIds, setDownloadingIds] = useState<Record<string, boolean>>({});
  const [isOffline, setIsOffline] = useState(false);
  const [isNative, setIsNative] = useState(false);

  useEffect(() => {
    setIsNative(isNativeApp());
  }, []);

  useEffect(() => {
    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);
    setIsOffline(typeof navigator !== 'undefined' ? !navigator.onLine : false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // 1. Carrega dados do item no banco local ou busca fallback
  useEffect(() => {
    let isMounted = true;
    async function loadItem() {
      if (!localDB) return;
      try {
        const targetType: StreamType =
          type === 'series'
            ? 'series'
            : type === 'movies' || type === 'movie'
            ? 'movie'
            : 'live';

        // 1. Tenta buscar pela chave composta primária (stream_type + stream_id) para evitar colisões de ID
        let found = await localDB.streams.get(`${targetType}_${id}`);

        // 2. Se não encontrar pela chave primária, busca filtrando estritamente pelo stream_type correto
        if (!found) {
          found = await localDB.streams
            .where('stream_id')
            .equals(String(id))
            .filter((s) => s.stream_type === targetType)
            .first();
        }

        // 3. Fallback amplo caso não encontre
        if (!found) {
          found = await localDB.streams.where('stream_id').equals(String(id)).first();
        }

        // 4. Fallback de emergência Modo Offline: busca nos downloads offline locais
        if (!found && localDB?.offline_downloads) {
          const offItem = await localDB.offline_downloads
            .where('stream_id')
            .equals(String(id))
            .first();

          if (offItem) {
            found = {
              stream_id: String(offItem.stream_id),
              stream_type: offItem.stream_type,
              name: offItem.series_title || offItem.title,
              title: offItem.series_title || offItem.title,
              stream_icon: offItem.poster_url,
              category_name: 'Baixados Offline',
            } as any;
          }
        }

        const savedCfg = await getSavedIPTVConfig();

        if (!isMounted) return;
        if (savedCfg) setConfig(savedCfg);

        if (found) {
          const currentFound = found;
          if (!currentFound.category_name && currentFound.category_id && localDB.categories) {
            try {
              const cat = await localDB.categories
                .where('category_id')
                .equals(String(currentFound.category_id))
                .first();
              if (cat?.category_name) {
                found = { ...currentFound, category_name: cat.category_name };
              }
            } catch {}
          }
          setItem(found as unknown as BaseStreamItem);

          const sameTypeCandidates = (await localDB.streams
            .where('stream_type')
            .equals(found.stream_type)
            .toArray()) as unknown as BaseStreamItem[];

          const smartRelated = getSmartRelatedStreams(
            found as unknown as BaseStreamItem,
            sameTypeCandidates,
            [],
            12
          );
          if (isMounted) setRelated(smartRelated);

          // Se for série, busca temporadas e episódios
          if (found.stream_type === 'series' && savedCfg) {
            setLoadingSeries(true);
            try {
              const sData: SeriesInfoResponse = await fetchIPTVApi(savedCfg, {
                action: 'get_series_info',
                params: { series_id: found.stream_id },
              });

              if (sData && isMounted) {
                setSeriesInfo(sData);
                const sorted = buildSortedSeasonList(sData);
                const nextEp = findNextEpisodeToWatch(sData, isWatched, watchedList);
                setSelectedSeason(nextEp ? String(nextEp.seasonNumber) : getDefaultSeason(sorted));
              }
            } catch (err) {
              console.warn('Erro ao carregar capítulos da série online (tentando dados offline):', err);
              // Fallback Modo Offline: Carrega episódios salvos no banco local de downloads
              if (localDB?.offline_downloads) {
                const offlineItems = await localDB.offline_downloads
                  .where('stream_id')
                  .equals(String(found.stream_id))
                  .toArray();

                if (offlineItems.length > 0 && isMounted) {
                  const episodesMap: Record<string, SeriesEpisode[]> = {};
                  const seasonsList: SeriesSeason[] = [];

                  for (const off of offlineItems) {
                    const sNum = String(off.season_num || 1);
                    if (!episodesMap[sNum]) {
                      episodesMap[sNum] = [];
                      seasonsList.push({
                        season_number: Number(sNum),
                        name: `Temporada ${sNum}`,
                        episode_count: 0,
                      });
                    }
                    episodesMap[sNum].push({
                      id: String(off.episode_id || off.id),
                      episode_num: off.episode_num || 1,
                      title: off.title,
                      season: Number(sNum),
                      container_extension: off.container_extension || 'mp4',
                    });
                  }

                  for (const s of seasonsList) {
                    s.episode_count = episodesMap[String(s.season_number)]?.length || 0;
                  }

                  const fallbackSeriesInfo: SeriesInfoResponse = {
                    seasons: seasonsList,
                    episodes: episodesMap,
                    info: {
                      name: found.title || found.name,
                      title: found.title || found.name,
                      cover: found.stream_icon,
                    },
                  };

                  setSeriesInfo(fallbackSeriesInfo);
                  const nextEp = findNextEpisodeToWatch(fallbackSeriesInfo, isWatched, watchedList);
                  setSelectedSeason(nextEp ? String(nextEp.seasonNumber) : String(seasonsList[0]?.season_number || 1));
                }
              }
            } finally {
              if (isMounted) setLoadingSeries(false);
            }
          }
        } else if (savedCfg && type === 'series') {
          // Fallback se não estiver no Dexie
          setLoadingSeries(true);
          try {
            const sData: SeriesInfoResponse = await fetchIPTVApi(savedCfg, {
              action: 'get_series_info',
              params: { series_id: id },
            });

            if (sData && isMounted) {
              setSeriesInfo(sData);
              setItem({
                stream_id: String(id),
                name: sData.info?.name || sData.info?.title || 'Série',
                title: sData.info?.name || sData.info?.title || 'Série',
                stream_type: 'series',
                stream_icon: sData.info?.cover,
                category_name: sData.info?.genre || 'Séries',
              });
              const sorted = buildSortedSeasonList(sData);
              const nextEp = findNextEpisodeToWatch(sData, isWatched, watchedList);
              setSelectedSeason(nextEp ? String(nextEp.seasonNumber) : getDefaultSeason(sorted));
            }
          } catch (err) {
            console.error('Erro ao buscar detalhes da série no servidor:', err);
          } finally {
            if (isMounted) setLoadingSeries(false);
          }
        }
      } catch (e) {
        console.error('Erro ao buscar detalhes:', e);
      } finally {
        if (isMounted) setLoading(false);
      }
    }
    loadItem();
    return () => {
      isMounted = false;
    };
  }, [id, type]);

  // 2. Busca Metadados Gratuitos Enriquecidos (TMDb / Kitsu / TVMaze)
  useEffect(() => {
    // TV ao Vivo utiliza estritamente dados da lista M3U (sem TMDb / metadados externos)
    if (type === 'live' || item?.stream_type === 'live') {
      setLoadingMetadata(false);
      return;
    }

    if (!item?.title && !item?.name) return;

    let isMounted = true;
    async function fetchMetadata() {
      setLoadingMetadata(true);
      try {
        const titleToSearch = item!.title || item!.name;
        const categoryParam = item!.category_name ? `&category=${encodeURIComponent(item!.category_name)}` : '';
        const res = await fetch(
          `/api/metadata?title=${encodeURIComponent(titleToSearch)}&type=${item!.stream_type}${categoryParam}`
        );

        if (res.ok && isMounted) {
          const data: EnrichedMetadata = await res.json();
          if (data.source !== 'none') {
            setEnrichedMetadata(data);
            // Indexa todos os nomes em outros idiomas no banco local de busca (ocultos visualmente)
            registerStreamAliases(item!.stream_type, item!.stream_id, [
              data.title,
              data.titlePortuguese,
              data.titleEnglish,
              data.titleRomanized,
              data.originalTitle,
              ...(data.aliases || []),
            ]);
          }
        }
      } catch (err) {
        console.warn('Erro ao carregar metadados adicionais:', err);
      } finally {
        if (isMounted) setLoadingMetadata(false);
      }
    }

    fetchMetadata();
    return () => {
      isMounted = false;
    };
  }, [item?.title, item?.name, item?.stream_type, type]);

  // Refina os títulos relacionados assim que os gêneros oficiais (TMDb) são carregados
  useEffect(() => {
    if (!item || !localDB || !enrichedMetadata?.genres?.length) return;
    let isMounted = true;
    localDB.streams
      .where('stream_type')
      .equals(item.stream_type)
      .toArray()
      .then((candidates) => {
        if (!isMounted) return;
        const refined = getSmartRelatedStreams(
          item,
          candidates as unknown as BaseStreamItem[],
          enrichedMetadata.genres || [],
          12
        );
        if (refined.length > 0) setRelated(refined);
      })
      .catch(() => {});
    return () => {
      isMounted = false;
    };
  }, [item, enrichedMetadata?.genres]);

  // 3. Busca Metadados de Cada Episódio da Temporada Ativa (TMDb: Nome, Sinopse, Data e Thumb)
  useEffect(() => {
    if (type !== 'series' && item?.stream_type !== 'series') return;
    if (!item?.title && !item?.name) return;

    let isMounted = true;
    async function loadSeasonEpisodesMetadata() {
      try {
        const titleToSearch = item!.title || item!.name;
        const sParam = selectedSeason.toLowerCase().includes('espec')
          ? '0'
          : selectedSeason.replace(/\D/g, '') || '1';

        let url = `/api/metadata/season?title=${encodeURIComponent(titleToSearch)}&season=${sParam}`;
        if (enrichedMetadata?.tmdbId) {
          url += `&tmdbId=${enrichedMetadata.tmdbId}`;
        }

        const res = await fetch(url);
        if (res.ok && isMounted) {
          const data: SeasonOfficialMetadata = await res.json();
          if (data.episodes) {
            setSeasonEpisodesMeta(data.episodes);
          }
          setSeasonOfficialMeta(data);
        }
      } catch (err) {
        console.warn('Erro ao carregar metadados dos episódios da temporada:', err);
      }
    }

    setSeasonOfficialMeta(null);
    loadSeasonEpisodesMetadata();
    return () => {
      isMounted = false;
    };
  }, [item?.title, item?.name, item?.stream_type, selectedSeason, enrichedMetadata?.tmdbId, type]);

  const seasonList: SeriesSeason[] = useMemo(() => {
    return buildSortedSeasonList(seriesInfo);
  }, [seriesInfo]);

  const activeSeasonData = useMemo(() => {
    return seasonList.find((s) => String(s.season_number) === String(selectedSeason));
  }, [seasonList, selectedSeason]);

  const currentSeasonEpisodes: SeriesEpisode[] = useMemo(() => {
    return getEpisodesForSeason(seriesInfo, selectedSeason);
  }, [seriesInfo, selectedSeason]);

  // Soma de todos os episódios de temporadas regulares disponíveis no servidor (excluindo Especiais)
  const totalRegularEpisodes = useMemo(() => {
    if (!seasonList || seasonList.length === 0) return 0;
    return seasonList
      .filter((s) => !isSpecialSeason(s))
      .reduce((acc, s) => acc + (s.episode_count || 0), 0);
  }, [seasonList]);

  // Comparação de disponibilidade da SÉRIE COMPLETA (soma de todos os episódios sem especiais vs lançamentos oficiais)
  const seriesComparison = useMemo(() => {
    if (type !== 'series' && item?.stream_type !== 'series') return null;

    const availableCount = totalRegularEpisodes;
    const officialCount =
      enrichedMetadata?.totalEpisodes ||
      seasonOfficialMeta?.showTotalEpisodes ||
      seasonOfficialMeta?.officialEpisodeCount ||
      0;
    const releasedCount =
      seasonOfficialMeta?.releasedEpisodeCount && seasonOfficialMeta.releasedEpisodeCount > availableCount
        ? seasonOfficialMeta.releasedEpisodeCount
        : officialCount;

    if (officialCount === 0) {
      return {
        hasOfficialData: false,
        availableCount,
        officialCount: 0,
        releasedCount: 0,
        isComplete: true,
        isUpToDate: true,
        missingOfficial: 0,
        missingAired: 0,
        badgeLabel: 'Disponível',
        badgeClass: 'bg-white/10 text-neutral-300 border-white/10',
        statusText: `${availableCount} episódios regulares catalogados no servidor IPTV (sem contar especiais).`,
      };
    }

    const isComplete = availableCount >= officialCount;
    const isUpToDate = availableCount >= releasedCount;
    const missingOfficial = Math.max(0, officialCount - availableCount);
    const missingAired = Math.max(0, releasedCount - availableCount);

    // Identifica se a série já concluiu o lançamento de todos os episódios ou se ainda está em lançamento
    const statusLower = (enrichedMetadata?.status || '').toLowerCase();
    const isFinishedAiring =
      releasedCount >= officialCount ||
      /ended|finalizad|conclu|cancel/.test(statusLower);
    const targetEpisodeCount = isFinishedAiring
      ? officialCount
      : releasedCount > 0
      ? releasedCount
      : officialCount;

    let statusText = '';
    let badgeLabel = '';
    let badgeClass = '';

    if (isComplete) {
      badgeLabel = 'Série Completa';
      badgeClass = 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40';
      statusText = `Todos os ${officialCount} episódios oficiais da série lançados estão disponíveis no servidor IPTV (100% Completa, sem contar especiais).`;
    } else if (isUpToDate) {
      badgeLabel = 'Em Lançamento (Em Dia)';
      badgeClass = 'bg-sky-500/20 text-sky-300 border-sky-500/40';
      statusText = `O servidor possui todos os ${releasedCount} episódios já exibidos oficialmente da série. Mais episódios ainda serão lançados na TV.`;
    } else {
      badgeLabel = 'Série Incompleta';
      badgeClass = 'bg-amber-500/20 text-amber-300 border-amber-500/40';
      statusText = `Disponíveis ${availableCount} de ${officialCount} episódios oficiais da série no servidor IPTV (excluindo especiais). Faltam ${missingOfficial} episódio${missingOfficial > 1 ? 's' : ''}.${releasedCount < officialCount ? ` (${releasedCount} já foram ao ar).` : ''}`;
    }

    return {
      hasOfficialData: true,
      availableCount,
      officialCount,
      releasedCount,
      targetEpisodeCount,
      isFinishedAiring,
      isComplete,
      isUpToDate,
      missingOfficial,
      missingAired,
      badgeLabel,
      badgeClass,
      statusText,
    };
  }, [type, item?.stream_type, totalRegularEpisodes, enrichedMetadata?.totalEpisodes, enrichedMetadata?.status, seasonOfficialMeta]);

  // Lista de sinônimos/aliases que não repetem os títulos principais já exibidos
  const otherAliases = useMemo(() => {
    if (!enrichedMetadata?.aliases || enrichedMetadata.aliases.length === 0) return [];
    const mainTitles = [
      (item?.title || '').toLowerCase().trim(),
      (item?.name || '').toLowerCase().trim(),
      (enrichedMetadata.titlePortuguese || '').toLowerCase().trim(),
      (enrichedMetadata.titleEnglish || '').toLowerCase().trim(),
      (enrichedMetadata.titleRomanized || '').toLowerCase().trim(),
      (enrichedMetadata.originalTitle || '').toLowerCase().trim(),
    ].filter(Boolean);

    return enrichedMetadata.aliases.filter((alias) => {
      const a = alias.toLowerCase().trim();
      return a.length > 1 && !mainTitles.includes(a);
    });
  }, [item?.title, item?.name, enrichedMetadata]);

  // Tipos e helpers de download offline (declarados antes dos retornos antecipados para respeitar as Regras dos Hooks)
  const streamType = (
    item?.stream_type ||
    (type === 'series' ? 'series' : type === 'movies' || type === 'movie' ? 'movie' : 'live')
  ) as StreamType;
  const isSeries = (streamType as string) === 'series' || type === 'series';
  const isMovie = (streamType as string) === 'movie' || (streamType as string) === 'movies' || type === 'movie' || type === 'movies';

  // Navegação de retorno anti-looping: watch -> info -> categoria -> raiz
  const handleBack = useCallback(() => {
    const categoryRoute = `/${getRouteType(streamType)}`;
    router.replace(categoryRoute);
  }, [router, streamType]);


  const currentSeasonDownloadedCount = useMemo(() => {
    if (!isSeries || !item) return 0;
    return currentSeasonEpisodes.filter((ep) => {
      return isDownloaded('series', item.stream_id, selectedSeason, ep.episode_num, ep.id);
    }).length;
  }, [isSeries, item, currentSeasonEpisodes, selectedSeason, isDownloaded, downloadedMap]);

  const isSeasonFullyDownloaded =
    currentSeasonEpisodes.length > 0 && currentSeasonDownloadedCount === currentSeasonEpisodes.length;

  const isSeasonDownloading = useMemo(() => {
    if (!isSeries || !item) return false;
    return currentSeasonEpisodes.some((ep) => {
      const id = buildDownloadId('series', item.stream_id, selectedSeason, ep.episode_num ?? ep.id);
      return isDownloading(id) || !!downloadingIds[id] || !!getProgress(id);
    });
  }, [isSeries, item, currentSeasonEpisodes, selectedSeason, isDownloading, downloadingIds, getProgress]);

  const activeSeasonProgress = useMemo(() => {
    if (!isSeries || !item) return 0;
    for (const ep of currentSeasonEpisodes) {
      const id = buildDownloadId('series', item.stream_id, selectedSeason, ep.episode_num ?? ep.id);
      const prog = getProgress(id);
      if (prog && prog.percentage > 0) return prog.percentage;
    }
    return 0;
  }, [isSeries, item, currentSeasonEpisodes, selectedSeason, getProgress]);

  // Elenco a exibir (enriquecido via TMDb ou extraído dos metadados da lista IPTV)
  const castToDisplay: CastMember[] = useMemo<CastMember[]>(() => {
    if (enrichedMetadata?.cast && enrichedMetadata.cast.length > 0) {
      return enrichedMetadata.cast;
    }
    const rawCast = seriesInfo?.info?.cast || (item as any)?.cast;
    if (typeof rawCast === 'string' && rawCast.trim()) {
      return rawCast
        .split(',')
        .map((n) => n.trim())
        .filter((n) => n.length > 1)
        .slice(0, 16)
        .map((name): CastMember => ({ name }));
    }
    return [];
  }, [enrichedMetadata?.cast, seriesInfo?.info?.cast, (item as any)?.cast]);

  // Próximo episódio a assistir para séries: logo após o último episódio marcado como assistido
  const nextEpisodeToWatch = useMemo(() => {
    if (!isSeries || !seriesInfo) return null;
    return findNextEpisodeToWatch(seriesInfo, isWatched, watchedList);
  }, [isSeries, seriesInfo, isWatched, watchedList]);

  // Link dinâmico: se for série, direciona para o próximo capítulo após o último assistido
  const firstEpId = currentSeasonEpisodes[0]?.id;
  const watchUrl = useMemo(() => {
    if (!item) return '#';
    if (isSeries) {
      if (nextEpisodeToWatch) {
        return getWatchUrl('series', item.stream_id, nextEpisodeToWatch.id, nextEpisodeToWatch.seasonNumber);
      }
      if (firstEpId) {
        return getWatchUrl('series', item.stream_id, firstEpId, selectedSeason);
      }
    }
    return getWatchUrl(streamType, item.stream_id);
  }, [isSeries, nextEpisodeToWatch, firstEpId, item, selectedSeason, streamType]);

  if (loading) {
    return (
      <div className="min-h-[70vh] flex flex-col items-center justify-center gap-3">
        <div className="w-10 h-10 border-4 border-violet-500 border-t-transparent rounded-full animate-spin" />
        <p className="text-xs text-neutral-400 font-medium">Carregando detalhes do título...</p>
      </div>
    );
  }

  if (!item) {
    return (
      <div className="max-w-4xl mx-auto px-4 py-20 text-center space-y-4">
        <h2 className="text-xl font-bold text-white">Título não encontrado no catálogo</h2>
        <p className="text-xs text-neutral-400">
          O item selecionado pode ter sido removido ou sua lista precisa ser sincronizada.
        </p>
        <button
          onClick={() => router.push(`/${getRouteType(type)}`)}
          className="px-5 py-2.5 rounded-xl bg-violet-600 text-white text-xs font-bold shadow-lg shadow-violet-600/30 cursor-pointer"
        >
          Voltar ao catálogo
        </button>
      </div>
    );
  }

  const favorited = isFavorite(item.stream_id, streamType);
  const watched = isWatched(item.stream_id, streamType);
  const isLive = streamType === 'live';


  // Imagens priorizadas (Backdrop e Poster)
  // Para TV ao Vivo, utiliza estritamente o ícone original da lista M3U, sem alteração
  const backdropImage = isLive ? item.stream_icon : (enrichedMetadata?.backdropUrl || item.stream_icon);
  const posterImage = isLive ? item.stream_icon : (enrichedMetadata?.posterUrl || item.stream_icon);
  const heroImage = isLive ? item.stream_icon : (backdropImage || posterImage);

  // Sinopse consolidada
  const plotSynopsis =
    isLive
      ? `Transmissão ao vivo do canal ${item.title || item.name}. Acesse a reprodução instantânea com suporte a HLS.`
      : (enrichedMetadata?.overview ||
        seriesInfo?.info?.plot ||
        (streamType === 'movie'
          ? `Filme completo disponível sob demanda na categoria ${item.category_name}. Reproduza em qualidade máxima com controle de histórico e progresso.`
          : `Série completa disponível no catálogo com temporadas e episódios organizados sob demanda.`));

  // Gêneros consolidados
  const genresList = isLive
    ? [cleanCategoryName(item.category_name) || item.category_name || 'TV ao Vivo']
    : (enrichedMetadata?.genres && enrichedMetadata.genres.length > 0
      ? enrichedMetadata.genres
      : item.category_name
      ? [item.category_name]
      : ['Geral']);

  // Nota consolidada (TV ao Vivo não possui nota)
  const displayRating = isLive ? null : (enrichedMetadata?.rating || item.rating);

  // =========================================================================
  // HANDLERS DE DOWNLOAD OFFLINE (FILMES E SÉRIES)
  // =========================================================================
  const movieDownloadId = item ? buildDownloadId('movie', item.stream_id) : '';
  const isMovieDownloaded = item ? isDownloaded('movie', item.stream_id) : false;
  const movieProgress = getProgress(movieDownloadId);
  const isMovieDownloading = isDownloading(movieDownloadId) || !!downloadingIds[movieDownloadId] || !!movieProgress;

  const handleToggleMovieDownload = async () => {
    if (!item) return;
    if (isMovieDownloaded) {
      if (confirm('Deseja excluir este filme da memória do dispositivo para liberar espaço?')) {
        await deleteOfflineItem('movie', item.stream_id);
      }
      return;
    }
    if (!config?.server_url) {
      alert('Configuração de IPTV não encontrada.');
      return;
    }
    setDownloadingIds((prev) => ({ ...prev, [movieDownloadId]: true }));
    try {
      const cleanHost = getEffectiveStreamHost(config.server_url);
      const streamUrl = `${cleanHost}/movie/${config.username}/${config.password}/${item.stream_id}.${item.container_extension || 'mp4'}`;
      await downloadVideoForOffline(
        {
          stream_id: item.stream_id,
          stream_type: 'movie',
          title: item.title || item.name,
          poster_url: posterImage,
          backdrop_url: backdropImage,
          container_extension: item.container_extension || 'mp4',
          overview: plotSynopsis,
          plot: plotSynopsis,
          rating: item.rating,
          genre: item.category_name,
        },
        streamUrl
      );
      await refreshDownloads();
    } catch (err: any) {
      alert(err.message || 'Erro ao baixar filme.');
    } finally {
      setDownloadingIds((prev) => ({ ...prev, [movieDownloadId]: false }));
    }
  };

  const handleToggleSeasonDownload = async () => {
    if (!item || !config?.server_url) {
      alert('Configuração de IPTV não encontrada.');
      return;
    }
    if (currentSeasonEpisodes.length === 0) {
      alert('Nenhum episódio cadastrado para esta temporada.');
      return;
    }

    if (isSeasonFullyDownloaded) {
      if (
        confirm(
          `Todos os ${currentSeasonEpisodes.length} episódios da Temporada ${selectedSeason} já foram baixados. Deseja excluir todos da memória para liberar espaço?`
        )
      ) {
        for (const ep of currentSeasonEpisodes) {
          await deleteOfflineItem('series', item.stream_id, selectedSeason, ep.episode_num, ep.id);
        }
      }
      return;
    }

    const undownloaded = currentSeasonEpisodes.filter((ep) => {
      return !isDownloaded('series', item.stream_id, selectedSeason, ep.episode_num, ep.id);
    });

    if (
      !confirm(
        `Deseja baixar todos os ${undownloaded.length} episódios restantes da Temporada ${selectedSeason} para assistir offline?`
      )
    ) {
      return;
    }

    const cleanHost = getEffectiveStreamHost(config.server_url);
    for (const ep of undownloaded) {
      const epId = buildDownloadId('series', item.stream_id, selectedSeason, ep.episode_num ?? ep.id);
      setDownloadingIds((prev) => ({ ...prev, [epId]: true }));
      try {
        const streamUrl = `${cleanHost}/series/${config.username}/${config.password}/${ep.id}.${ep.container_extension || 'mp4'}`;
        const epMeta = seasonEpisodesMeta[Number(ep.episode_num)];
        const formattedEpName = formatEpisodeTitle(ep.episode_num, selectedSeason, epMeta?.name || ep.title);
        await downloadVideoForOffline(
          {
            stream_id: item.stream_id,
            stream_type: 'series',
            title: `${item.title || item.name} - ${formattedEpName}`,
            series_title: item.title || item.name,
            poster_url: epMeta?.thumbnailUrl || ep.info?.movie_image || posterImage,
            backdrop_url: backdropImage,
            container_extension: ep.container_extension || 'mp4',
            season_num: Number(selectedSeason),
            episode_num: Number(ep.episode_num),
            episode_id: ep.id,
            overview: epMeta?.overview || ep.info?.plot || plotSynopsis,
            plot: epMeta?.overview || ep.info?.plot || plotSynopsis,
            rating: epMeta?.rating !== undefined ? epMeta.rating : item.rating,
            genre: item.category_name,
            episode_title: epMeta?.name || ep.title,
          },
          streamUrl
        );
      } catch (e) {
        console.error(e);
      } finally {
        setDownloadingIds((prev) => ({ ...prev, [epId]: false }));
      }
    }
    await refreshDownloads();
  };

  const handleToggleEpisodeDownload = async (ep: SeriesEpisode, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!item) return;
    const epId = buildDownloadId('series', item.stream_id, selectedSeason, ep.episode_num ?? ep.id);

    if (isDownloaded('series', item.stream_id, selectedSeason, ep.episode_num, ep.id)) {
      if (confirm(`Deseja excluir o episódio ${ep.episode_num} da memória do dispositivo?`)) {
        await deleteOfflineItem('series', item.stream_id, selectedSeason, ep.episode_num, ep.id);
      }
      return;
    }

    if (!config?.server_url) {
      alert('Configuração de IPTV não encontrada.');
      return;
    }

    setDownloadingIds((prev) => ({ ...prev, [epId]: true }));
    try {
      const cleanHost = getEffectiveStreamHost(config.server_url);
      const streamUrl = `${cleanHost}/series/${config.username}/${config.password}/${ep.id}.${ep.container_extension || 'mp4'}`;
      const epMeta = seasonEpisodesMeta[Number(ep.episode_num)];
      const formattedEpName = formatEpisodeTitle(ep.episode_num, selectedSeason, epMeta?.name || ep.title);
      await downloadVideoForOffline(
        {
          stream_id: item.stream_id,
          stream_type: 'series',
          title: `${item.title || item.name} - ${formattedEpName}`,
          series_title: item.title || item.name,
          poster_url: epMeta?.thumbnailUrl || ep.info?.movie_image || posterImage,
          backdrop_url: backdropImage,
          container_extension: ep.container_extension || 'mp4',
          season_num: Number(selectedSeason),
          episode_num: Number(ep.episode_num),
          episode_id: ep.id,
          overview: epMeta?.overview || ep.info?.plot || plotSynopsis,
          plot: epMeta?.overview || ep.info?.plot || plotSynopsis,
          rating: epMeta?.rating !== undefined ? epMeta.rating : item.rating,
          genre: item.category_name,
          episode_title: epMeta?.name || ep.title,
        },
        streamUrl
      );
      await refreshDownloads();
    } catch (err: any) {
      alert(err.message || 'Erro ao baixar episódio.');
    } finally {
      setDownloadingIds((prev) => ({ ...prev, [epId]: false }));
    }
  };

  return (
    <div className="space-y-10 pb-16">
      {/* Aviso de Modo Offline no Topo */}
      {isOffline && (
        <div className="max-w-7xl mx-auto px-4 sm:px-3 lg:px-2 pt-4">
          <div className="p-3 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-between gap-3 text-xs text-amber-200">
            <div className="flex items-center gap-2">
              <WifiOff className="w-4 h-4 text-amber-400 shrink-0" />
              <span>
                <strong>Modo Offline Ativo:</strong> Você está sem conexão com a internet. Apenas conteúdos baixados previamente no celular podem ser reproduzidos.
              </span>
            </div>
            <Link
              href="/offline"
              className="px-3 py-1 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 font-bold transition whitespace-nowrap text-[11px]"
            >
              Ver Baixados
            </Link>
          </div>
        </div>
      )}
      {/* 1. Hero Backdrop Panorâmico com Fade Gradiente */}
      <section className="relative w-full min-h-[520px] sm:min-h-[560px] md:min-h-[500px] bg-neutral-950 flex items-end overflow-hidden">
        {heroImage ? (
          <div className="absolute inset-0">
            <img
              src={heroImage}
              alt={item.title || item.name}
              className="w-full h-full object-cover object-top sm:object-center opacity-55 md:opacity-30"
            />
            <div className="absolute inset-0 bg-gradient-to-t from-[#0b0c10] via-[#0b0c10]/75 md:via-[#0b0c10]/75 to-transparent" />
            <div className="hidden md:block absolute inset-0 bg-gradient-to-r from-[#0b0c10] via-[#0b0c10]/85 to-transparent" />
          </div>
        ) : (
          <div className="absolute inset-0 bg-gradient-to-br from-violet-950/20 via-[#0b0c10] to-[#0b0c10]" />
        )}

        {/* Botão Voltar alinhado à direita, sem bordas e sem background */}
        <div className="absolute top-6 inset-x-0 z-20 pointer-events-none">
          <div className="max-w-7xl mx-auto px-4 sm:px-3 lg:px-2 flex justify-end">
            <button
              onClick={handleBack}
              className="pointer-events-auto p-1.5 text-neutral-300 hover:text-white transition cursor-pointer flex items-center gap-1.5 text-xs font-semibold drop-shadow-[0_2px_6px_rgba(0,0,0,0.85)]"
              title="Voltar ao catálogo"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Voltar</span>
            </button>
          </div>
        </div>

        {/* Conteúdo Principal do Resumo com padding-top ampliado no mobile */}
        <div className="relative max-w-7xl mx-auto px-4 sm:px-3 lg:px-2 pb-10 pt-48 sm:pt-56 md:pt-0 w-full z-10">
          <div className="flex flex-col md:flex-row items-start md:items-end gap-6 sm:gap-8">
            {/* Poster Vertical para Filmes/Séries ou Widescreen 16:9 com Luz Ambiente para Canais de TV */}
            <div
              className={`hidden md:block ${
                streamType === 'live'
                  ? 'w-64 sm:w-72 aspect-video'
                  : 'w-48 sm:w-75 aspect-[3/4]'
              } rounded-3xl overflow-hidden bg-black border-2 border-white/10 shadow-2xl shrink-0 relative group`}
            >
              {streamType === 'live' ? (
                <>
                  {posterImage && (
                    <div className="absolute inset-0 overflow-hidden pointer-events-none select-none">
                      <img
                        src={posterImage}
                        alt=""
                        aria-hidden="true"
                        className="w-full h-full object-cover scale-150 blur-2xl opacity-35 saturate-150"
                      />
                      <div className="absolute inset-0 bg-gradient-to-t from-[#0e1017] via-[#0e1017]/70 to-[#0e1017]/35" />
                    </div>
                  )}
                  <div className="relative z-10 w-full h-full flex items-center justify-center p-6">
                    <ImageWithFallback
                      src={posterImage}
                      alt={item.title}
                      className="w-auto h-auto max-w-full max-h-full object-contain drop-shadow-[0_4px_16px_rgba(0,0,0,0.85)]"
                      fallbackClassName="bg-transparent border-0"
                    />
                  </div>
                </>
              ) : (
                <ImageWithFallback
                  src={posterImage}
                  alt={item.title}
                  className="w-full h-full object-cover"
                />
              )}

              {watched && streamType !== 'live' && (
                <div className="absolute top-3 right-3 bg-neutral-950/90 text-emerald-400 p-1.5 rounded-full border border-emerald-500/40 shadow-lg">
                  <CheckCircle2 className="w-4 h-4 fill-emerald-500/20" />
                </div>
              )}
            </div>

            {/* Informações Textuais e Botões de Ação */}
            <div className="flex-1 space-y-4 text-left flex flex-col">
              {/* Título Principal & Títulos Multilíngues (Português, Inglês e Romaji) */}
              <div className="order-1 md:order-2 space-y-2">
                {/* Thumbnail Menor em cima do título no mobile */}
                <div className="md:hidden mb-3">
                  <div
                    className={`${
                      streamType === 'live'
                        ? 'w-28 sm:w-32 aspect-video'
                        : 'w-20 sm:w-24 aspect-[3/4]'
                    } rounded-2xl overflow-hidden bg-black/80 border border-white/20 shadow-2xl relative group`}
                  >
                    {streamType === 'live' ? (
                      <div className="w-full h-full flex items-center justify-center p-2 relative">
                        {posterImage && (
                          <img
                            src={posterImage}
                            alt=""
                            aria-hidden="true"
                            className="absolute inset-0 w-full h-full object-cover blur-xl opacity-35"
                          />
                        )}
                        <ImageWithFallback
                          src={posterImage}
                          alt={item.title || item.name}
                          className="relative z-10 w-auto h-auto max-w-full max-h-full object-contain"
                          isSmallThumb={true}
                        />
                      </div>
                    ) : (
                      <ImageWithFallback
                        src={posterImage}
                        alt={item.title || item.name}
                        className="w-full h-full object-cover"
                        isSmallThumb={true}
                      />
                    )}
                    {watched && streamType !== 'live' && (
                      <div className="absolute top-1.5 right-1.5 bg-neutral-950/90 text-emerald-400 p-1 rounded-full border border-emerald-500/40 shadow-lg">
                        <CheckCircle2 className="w-3 h-3 fill-emerald-500/20" />
                      </div>
                    )}
                  </div>
                </div>

                <h1 className="text-2xl sm:text-4xl font-black text-white tracking-tight leading-tight">
                  {item.title || item.name}
                </h1>

                {/* Badges de Títulos Multilíngues (ocultos visualmente; metadados mantidos apenas para busca no sistema) */}
                {!isLive && (enrichedMetadata?.titlePortuguese ||
                  enrichedMetadata?.titleEnglish ||
                  enrichedMetadata?.titleRomanized ||
                  enrichedMetadata?.originalTitle ||
                  otherAliases.length > 0) && (
                  <div className="hidden flex-wrap items-center justify-start gap-2 pt-0.5">
                    {/* Título em Português */}
                    {enrichedMetadata?.titlePortuguese &&
                      enrichedMetadata.titlePortuguese.toLowerCase().trim() !==
                        (item.title || item.name || '').toLowerCase().trim() && (
                        <div
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-xs text-emerald-300 backdrop-blur-sm"
                          title="Título oficial em Português (Brasil)"
                        >
                          <span className="font-extrabold text-[9px] uppercase px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-200 tracking-wider">
                            PT-BR
                          </span>
                          <span className="font-semibold">{enrichedMetadata.titlePortuguese}</span>
                        </div>
                      )}

                    {/* Título em Inglês */}
                    {enrichedMetadata?.titleEnglish &&
                      enrichedMetadata.titleEnglish.toLowerCase().trim() !==
                        (item.title || item.name || '').toLowerCase().trim() && (
                        <div
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-indigo-500/10 border border-indigo-500/25 text-xs text-indigo-300 backdrop-blur-sm"
                          title="Título oficial em Inglês (Global)"
                        >
                          <span className="font-extrabold text-[9px] uppercase px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-200 tracking-wider">
                            EN
                          </span>
                          <span className="font-semibold">{enrichedMetadata.titleEnglish}</span>
                        </div>
                      )}

                    {/* Título Romanizado / Japonês Original */}
                    {(enrichedMetadata?.titleRomanized || enrichedMetadata?.originalTitle) &&
                      (enrichedMetadata.titleRomanized || enrichedMetadata?.originalTitle)
                        ?.toLowerCase()
                        .trim() !== (item.title || item.name || '').toLowerCase().trim() && (
                        <div
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-amber-500/10 border border-amber-500/25 text-xs text-amber-300 backdrop-blur-sm"
                          title="Título original Romanizado / Japonês"
                        >
                          <span className="font-extrabold text-[9px] uppercase px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-200 tracking-wider">
                            ROMAJI / JP
                          </span>
                          <span className="font-semibold italic">
                            {enrichedMetadata.titleRomanized || enrichedMetadata.originalTitle}
                          </span>
                        </div>
                      )}

                    {/* Sinônimos & Abreviações de Busca (ex: AoT, SnK, etc) - Clicáveis para buscar no catálogo */}
                    {otherAliases.slice(0, 4).map((alias) => (
                      <button
                        key={`alias_${alias}`}
                        onClick={() => router.push(`/search?q=${encodeURIComponent(alias)}`)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-xs text-neutral-300 hover:text-white transition cursor-pointer"
                        title={`Pesquisar por "${alias}" no catálogo`}
                      >
                        <Search className="w-3 h-3 text-neutral-400" />
                        <span className="font-medium">{alias}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Badges em 3 Divs Estruturadas (abaixo do nome no mobile) */}
              <div className="order-2 md:order-1 flex flex-col gap-2">
                {/* Div 1: Categoria + Tipo onde foi encontrado + Rating com classificação */}
                <div className="flex flex-wrap items-center justify-start gap-2">
                  <span className="px-2.5 py-1 rounded-lg text-[10px] font-extrabold uppercase tracking-wider bg-violet-600 text-white shadow-md shadow-violet-600/30">
                    {streamType === 'live' ? 'TV ao Vivo' : streamType === 'movie' ? 'Filme' : 'Série'}
                  </span>

                  {item.category_name && (
                    <span
                      className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 backdrop-blur-md flex items-center gap-1"
                      title={`Categoria na lista IPTV: ${item.category_name}`}
                    >
                      <Layers className="w-3 h-3 text-indigo-400 shrink-0" />
                      <span>{cleanCategoryName(item.category_name) || item.category_name}</span>
                    </span>
                  )}

                  {(displayRating || enrichedMetadata?.ageRating) && (
                    <span className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30 flex items-center gap-1.5">
                      {displayRating && (
                        <span className="flex items-center gap-1">
                          <Star className="w-3 h-3 fill-amber-400 text-amber-400" /> {displayRating}
                        </span>
                      )}
                      {enrichedMetadata?.ageRating && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-500/25 text-amber-200 text-[10px] font-extrabold">
                          {enrichedMetadata.ageRating}
                        </span>
                      )}
                    </span>
                  )}
                </div>

                {/* Div 2: Categorias de títulos (gêneros) + Fonte dos dados */}
                {(genresList.length > 0 || (enrichedMetadata?.source && enrichedMetadata.source !== 'none')) && (
                  <div className="flex flex-wrap items-center justify-start gap-2">
                    {genresList.slice(0, 4).map((genre) => (
                      <span
                        key={`genre_${genre}`}
                        className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-white/10 text-neutral-300 border border-white/10 backdrop-blur-md"
                      >
                        {genre}
                      </span>
                    ))}

                    {enrichedMetadata?.source && enrichedMetadata.source !== 'none' && (
                      <span className="px-2 py-0.5 rounded text-[9px] font-extrabold uppercase bg-violet-950/60 text-violet-300 border border-violet-500/30">
                        Dados via {enrichedMetadata.source.toUpperCase()}
                      </span>
                    )}
                  </div>
                )}

                {/* Div 3: Data de lançamento (dia/mês/ano) + Status + Contagem de episódios (na plataforma / já lançados ou total) */}
                {(enrichedMetadata?.releaseDate || enrichedMetadata?.year || enrichedMetadata?.status || (isSeries && seriesComparison?.hasOfficialData)) && (
                  <div className="flex flex-wrap items-center justify-start gap-2">
                    {(enrichedMetadata?.releaseDate || enrichedMetadata?.year) && (
                      <span className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-white/5 text-neutral-300 border border-white/10">
                        {(() => {
                          const raw = enrichedMetadata?.releaseDate;
                          if (raw && /^\d{4}-\d{2}-\d{2}/.test(raw)) {
                            const [y, m, d] = raw.slice(0, 10).split('-');
                            return `${d}/${m}/${y}`;
                          }
                          return raw || enrichedMetadata?.year;
                        })()}
                      </span>
                    )}

                    {enrichedMetadata?.status && (
                      <span className="px-2.5 py-1 rounded-lg text-[10px] font-bold uppercase bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                        {enrichedMetadata.status}
                      </span>
                    )}

                    {isSeries && seriesComparison?.hasOfficialData && (
                      <span
                        className={`px-2.5 py-1 rounded-lg text-[10px] font-bold uppercase tracking-wider border flex items-center gap-1.5 ${seriesComparison.badgeClass}`}
                        title={seriesComparison.statusText}
                      >
                        <span className="w-1.5 h-1.5 rounded-full bg-current animate-pulse" />
                        {seriesComparison.badgeLabel} ({seriesComparison.availableCount}/{seriesComparison.targetEpisodeCount} eps)
                      </span>
                    )}
                  </div>
                )}
              </div>

              {/* Sinopse Completa */}
              <p className="order-3 text-xs sm:text-sm text-neutral-300 max-w-3xl leading-relaxed line-clamp-4">
                {plotSynopsis}
              </p>

              {/* Botões de Ação estilo Miruro (ícones circulares no mobile) */}
              <div className="order-4 flex flex-wrap items-center justify-start gap-3 pt-2">
                {/* Botão Assistir Agora */}
                <Link
                  href={watchUrl}
                  title={
                    isSeries && nextEpisodeToWatch
                      ? `Assistir Agora (T${nextEpisodeToWatch.seasonNumber}:E${nextEpisodeToWatch.episode_num})`
                      : 'Assistir Agora'
                  }
                  aria-label="Assistir Agora"
                  className="w-12 h-12 rounded-full md:w-auto md:h-auto md:rounded-2xl md:px-8 md:py-3.5 bg-violet-600 hover:bg-violet-700 text-white text-xs font-extrabold shadow-xl shadow-violet-600/40 hover:scale-105 transition-all flex items-center justify-center gap-2 cursor-pointer border border-violet-500/30 shrink-0"
                >
                  <Play className="w-5 h-5 fill-white md:w-4 md:h-4 ml-0.5 md:ml-0" />
                  <span className="hidden md:inline">Assistir Agora</span>
                </Link>

                {/* Botão Trailer do YouTube (quando disponível via TMDb ou Kitsu para filmes e séries) */}
                {!isLive && enrichedMetadata?.trailerEmbedUrl && (
                  <button
                    onClick={() => setIsTrailerModalOpen(true)}
                    title="Ver Trailer"
                    aria-label="Ver Trailer"
                    className="w-12 h-12 rounded-full md:w-auto md:h-auto md:rounded-2xl md:px-5 md:py-3.5 bg-rose-600/20 hover:bg-rose-600/30 text-rose-300 border border-rose-500/40 text-xs font-bold transition flex items-center justify-center gap-2 cursor-pointer shadow-lg shadow-rose-600/10 shrink-0"
                  >
                    <Video className="w-5 h-5 md:w-4 md:h-4 text-rose-400" />
                    <span className="hidden md:inline">Ver Trailer</span>
                  </button>
                )}

                {/* Botão Favoritar */}
                <button
                  onClick={() => {
                    if (favorited) {
                      removeFavorite(item.stream_id, streamType);
                    } else {
                      addFavorite({
                        streamId: item.stream_id,
                        streamType,
                        title: item.title || item.name,
                        posterUrl: posterImage,
                        categoryName: item.category_name,
                        rating: displayRating || undefined,
                      });
                    }
                  }}
                  title={favorited ? 'Remover dos Favoritos' : 'Adicionar aos Favoritos'}
                  aria-label={favorited ? 'Remover dos Favoritos' : 'Adicionar aos Favoritos'}
                  className={`w-12 h-12 rounded-full md:w-auto md:h-auto md:rounded-2xl md:px-5 md:py-3.5 border text-xs font-bold transition flex items-center justify-center gap-2 cursor-pointer shrink-0 ${
                    favorited
                      ? 'bg-rose-500/20 border-rose-500/40 text-rose-300'
                      : 'bg-white/5 border-white/10 text-neutral-300 hover:bg-white/10 hover:text-white'
                  }`}
                >
                  <Heart className={`w-5 h-5 md:w-4 md:h-4 ${favorited ? 'fill-rose-500 text-rose-500' : ''}`} />
                  <span className="hidden md:inline">{favorited ? 'Favoritado' : 'Adicionar aos Favoritos'}</span>
                </button>

                {/* Botão Marcar Concluído (apenas para filmes e séries) */}
                {!isLive && (
                  <button
                    onClick={() => {
                      if (watched) {
                        removeWatched(item.stream_id, streamType);
                      } else {
                        markWatched(item.stream_id, streamType, item.title || item.name, true, {
                          posterUrl: posterImage,
                          categoryName: item.category_name,
                          rating: displayRating || item.rating,
                        });
                      }
                    }}
                    title={watched ? 'Desmarcar concluído' : 'Marcar como concluído'}
                    aria-label={watched ? 'Desmarcar concluído' : 'Marcar como concluído'}
                    className={`w-12 h-12 rounded-full md:w-auto md:h-auto md:rounded-2xl md:px-4 md:py-3.5 border text-xs font-bold transition flex items-center justify-center gap-2 cursor-pointer shrink-0 ${
                      watched
                        ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300'
                        : 'bg-white/5 border-white/10 text-neutral-400 hover:bg-white/10 hover:text-neutral-200'
                    }`}
                  >
                    <CheckCircle2 className={`w-5 h-5 md:w-4 md:h-4 ${watched ? 'fill-emerald-500/20 text-emerald-400' : ''}`} />
                    <span className="hidden md:inline">{watched ? 'Concluído' : 'Marcar Concluído'}</span>
                  </button>
                )}

                {/* Botão Baixar Filme Offline (Apenas no Aplicativo Nativo) */}
                {isNative && isMovie && (
                  <button
                    onClick={handleToggleMovieDownload}
                    disabled={isMovieDownloading}
                    title={
                      isMovieDownloaded
                        ? 'Filme baixado (clique para excluir da memória)'
                        : isMovieDownloading
                        ? `Baixando filme (${movieProgress?.percentage ?? 0}%)`
                        : 'Baixar filme para assistir offline'
                    }
                    aria-label={isMovieDownloaded ? 'Excluir Filme Baixado' : 'Baixar Filme'}
                    className={`w-12 h-12 rounded-full md:w-auto md:h-auto md:rounded-2xl md:px-4 md:py-3.5 border text-xs font-bold transition flex items-center justify-center gap-2 cursor-pointer shrink-0 ${
                      isMovieDownloaded
                        ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300 hover:bg-rose-500/20 hover:border-rose-500/40 hover:text-rose-300'
                        : isMovieDownloading
                        ? 'bg-violet-600/30 border-violet-500/50 text-violet-300 ring-2 ring-violet-500/40'
                        : 'bg-white/5 border-white/10 text-neutral-400 hover:bg-white/10 hover:text-neutral-200'
                    }`}
                  >
                    {isMovieDownloading ? (
                      <div className="flex items-center gap-1.5">
                        <div className="w-4 h-4 border-2 border-violet-400 border-t-transparent rounded-full animate-spin shrink-0" />
                        <span className="text-[11px] font-black text-violet-300">
                          {movieProgress?.percentage ?? 0}%
                        </span>
                      </div>
                    ) : isMovieDownloaded ? (
                      <HardDrive className="w-5 h-5 md:w-4 md:h-4 text-emerald-400" />
                    ) : (
                      <Download className="w-5 h-5 md:w-4 md:h-4" />
                    )}
                  </button>
                )}

                {/* Botão Baixar Temporada da Série (Apenas no Aplicativo Nativo) */}
                {isNative && isSeries && currentSeasonEpisodes.length > 0 && (
                  <button
                    onClick={handleToggleSeasonDownload}
                    disabled={isSeasonDownloading}
                    title={
                      isSeasonFullyDownloaded
                        ? `Temporada ${selectedSeason} baixada (clique para excluir da memória)`
                        : isSeasonDownloading
                        ? `Baixando temporada (${activeSeasonProgress}%)`
                        : `Baixar temporada ${selectedSeason} offline (${currentSeasonDownloadedCount}/${currentSeasonEpisodes.length})`
                    }
                    aria-label={isSeasonFullyDownloaded ? 'Excluir Temporada' : 'Baixar Temporada'}
                    className={`w-12 h-12 rounded-full md:w-auto md:h-auto md:rounded-2xl md:px-4 md:py-3.5 border text-xs font-bold transition flex items-center justify-center gap-2 cursor-pointer shrink-0 ${
                      isSeasonFullyDownloaded
                        ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300 hover:bg-rose-500/20 hover:border-rose-500/40 hover:text-rose-300'
                        : isSeasonDownloading
                        ? 'bg-violet-600/30 border-violet-500/50 text-violet-300 ring-2 ring-violet-500/40'
                        : 'bg-white/5 border-white/10 text-neutral-400 hover:bg-white/10 hover:text-neutral-200'
                    }`}
                  >
                    {isSeasonDownloading ? (
                      <div className="flex items-center gap-1.5">
                        <div className="w-4 h-4 border-2 border-violet-400 border-t-transparent rounded-full animate-spin shrink-0" />
                        <span className="text-[11px] font-black text-violet-300">
                          {activeSeasonProgress}%
                        </span>
                      </div>
                    ) : isSeasonFullyDownloaded ? (
                      <HardDrive className="w-5 h-5 md:w-4 md:h-4 text-emerald-400" />
                    ) : (
                      <Download className="w-5 h-5 md:w-4 md:h-4" />
                    )}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 2. Se for Série: Lista Completa de Temporadas e Episódios com DROPDOWN ELEGANTE */}
      {isSeries && (
        <section className="max-w-7xl mx-auto px-4 sm:px-3 lg:px-2 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/5 pb-4">
            <div className="flex items-center gap-2.5">
              <Layers className="w-5 h-5 text-violet-400" />
              <div>
                <h2 className="text-lg font-bold text-white">Capítulos & Temporadas</h2>
                <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-400 mt-0.5">
                  <span>
                    No servidor IPTV: <strong className="text-white">{totalRegularEpisodes} eps da série</strong> (sem especiais)
                  </span>
                  {seriesComparison?.hasOfficialData && (
                    <>
                      <span className="text-neutral-600">•</span>
                      <span>
                        Total oficial (TMDb): <strong className="text-violet-300">{seriesComparison.officialCount} eps</strong>
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Seletor Dropdown de Temporada - Tamanho padronizado e alinhado */}
            <div className="relative w-full sm:w-64">
              <button
                onClick={() => setIsSeasonDropdownOpen(!isSeasonDropdownOpen)}
                className="w-full h-11 px-4 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-white text-xs font-bold border border-white/10 flex items-center justify-between gap-3 transition cursor-pointer shadow-lg"
              >
                <div className="flex items-center gap-2 truncate">
                  <span className="w-2.5 h-2.5 rounded-full bg-violet-400 shrink-0" />
                  <span className="truncate">
                    {activeSeasonData?.name || `Temporada ${selectedSeason}`}
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {activeSeasonData?.episode_count !== undefined ? (
                    <span className="text-[10px] px-2 py-0.5 rounded bg-violet-600/30 text-violet-300 font-bold border border-violet-500/30">
                      {activeSeasonData.episode_count} eps
                    </span>
                  ) : null}
                  <ChevronDown
                    className={`w-4 h-4 text-neutral-400 transition-transform duration-200 ${
                      isSeasonDropdownOpen ? 'rotate-180 text-violet-400' : ''
                    }`}
                  />
                </div>
              </button>

              {/* Menu Suspenso de Temporadas - Largura padronizada idêntica à do botão */}
              {isSeasonDropdownOpen && (
                <div className="absolute top-full left-0 right-0 mt-1.5 z-30 w-full bg-[#181924] border border-white/10 rounded-2xl shadow-2xl p-1.5 max-h-60 overflow-y-auto space-y-1 backdrop-blur-md">
                  {seasonList.map((season) => {
                    const isCurrent = String(season.season_number) === String(selectedSeason);
                    return (
                      <button
                        key={`dropdown_season_${season.season_number}`}
                        onClick={() => {
                          setSelectedSeason(String(season.season_number));
                          setIsSeasonDropdownOpen(false);
                        }}
                        className={`w-full px-3.5 py-2.5 rounded-xl text-xs font-semibold flex items-center justify-between text-left transition cursor-pointer ${
                          isCurrent
                            ? 'bg-violet-600 text-white shadow-md'
                            : 'text-neutral-300 hover:bg-white/5 hover:text-white'
                        }`}
                      >
                        <span className="truncate">{season.name || `Temporada ${season.season_number}`}</span>
                        <span
                          className={`text-[10px] px-2 py-0.5 rounded font-bold shrink-0 ml-2 ${
                            isCurrent ? 'bg-violet-800 text-violet-200' : 'bg-white/5 text-neutral-400'
                          }`}
                        >
                          {season.episode_count ?? 0} eps
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Card de Comparação de Disponibilidade com Dados Oficiais do TMDb */}
          {seriesComparison?.hasOfficialData && (
            <div
              className={`p-4 rounded-2xl border flex flex-col sm:flex-row sm:items-center justify-between gap-4 transition-all shadow-lg ${
                seriesComparison.isComplete
                  ? 'bg-emerald-950/20 border-emerald-500/30'
                  : seriesComparison.isUpToDate
                  ? 'bg-sky-950/20 border-sky-500/30'
                  : 'bg-amber-950/20 border-amber-500/30'
              }`}
            >
              <div className="flex items-start gap-3">
                <div
                  className={`p-2.5 rounded-xl shrink-0 ${
                    seriesComparison.isComplete
                      ? 'bg-emerald-500/20 text-emerald-400'
                      : seriesComparison.isUpToDate
                      ? 'bg-sky-500/20 text-sky-400'
                      : 'bg-amber-500/20 text-amber-400'
                  }`}
                >
                  {seriesComparison.isComplete ? (
                    <CheckCircle2 className="w-5 h-5" />
                  ) : (
                    <AlertCircle className="w-5 h-5" />
                  )}
                </div>

                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="text-xs sm:text-sm font-bold text-white">
                      Status da Série: {seriesComparison.badgeLabel}
                    </h4>
                    <span
                      className={`text-[10px] font-extrabold px-2 py-0.5 rounded-md border ${seriesComparison.badgeClass}`}
                    >
                      {seriesComparison.availableCount} / {seriesComparison.officialCount} EPS
                    </span>
                  </div>

                  <p className="text-xs text-neutral-300 mt-1 leading-relaxed">
                    {seriesComparison.statusText}
                  </p>
                </div>
              </div>

              {/* Barra de Progresso de Cobertura */}
              <div className="sm:text-right shrink-0 min-w-[150px] space-y-1.5 pt-2 sm:pt-0 border-t sm:border-t-0 border-white/5">
                <div className="flex justify-between sm:justify-end gap-2 text-[11px] font-semibold">
                  <span className="text-neutral-400">Disponibilidade:</span>
                  <span
                    className={
                      seriesComparison.isComplete
                        ? 'text-emerald-400 font-bold'
                        : 'text-amber-400 font-bold'
                    }
                  >
                    {Math.min(
                      100,
                      Math.round(
                        (seriesComparison.availableCount / seriesComparison.officialCount) * 100
                      )
                    )}
                    %
                  </span>
                </div>
                <div className="w-full sm:w-36 h-2 rounded-full bg-white/10 overflow-hidden">
                  <div
                    className={`h-full rounded-full transition-all duration-500 ${
                      seriesComparison.isComplete
                        ? 'bg-emerald-500'
                        : seriesComparison.isUpToDate
                        ? 'bg-sky-500'
                        : 'bg-amber-500'
                    }`}
                    style={{
                      width: `${Math.min(
                        100,
                        (seriesComparison.availableCount / seriesComparison.officialCount) * 100
                      )}%`,
                    }}
                  />
                </div>
              </div>
            </div>
          )}

          {/* Grid de Episódios */}
          {loadingSeries ? (
            <div className="p-12 flex flex-col items-center justify-center gap-3">
              <div className="w-8 h-8 border-3 border-violet-500 border-t-transparent rounded-full animate-spin" />
              <p className="text-xs text-neutral-400">Carregando episódios da série...</p>
            </div>
          ) : currentSeasonEpisodes.length === 0 ? (
            <div className="p-8 rounded-2xl bg-[#13141b] border border-white/10 text-center text-xs text-neutral-400 space-y-1">
              <p className="font-semibold text-neutral-300">Nenhum episódio cadastrado para esta temporada.</p>
              <p className="text-[11px] text-neutral-500">
                O servidor do provedor IPTV não disponibilizou arquivos de vídeo para esta temporada.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {currentSeasonEpisodes.map((ep) => {
                const epWatched = isWatched(String(ep.id), 'series');
                const epMeta = seasonEpisodesMeta[Number(ep.episode_num)];
                const formattedTitle = formatEpisodeTitle(
                  ep.episode_num,
                  selectedSeason,
                  epMeta?.name || ep.title
                );
                const thumbUrl =
                  epMeta?.thumbnailUrl ||
                  ep.info?.movie_image ||
                  ep.info?.cover_big ||
                  item.stream_icon;
                const epSynopsis = epMeta?.overview || ep.info?.plot;
                const formattedAirDate = epMeta?.airDate
                  ? epMeta.airDate.split('-').reverse().join('/')
                  : null;

                return (
                  <Link
                    key={`grid_ep_${ep.id}`}
                    href={getWatchUrl('series', item.stream_id, ep.id)}
                    className="p-3.5 rounded-2xl bg-[#13141b] hover:bg-[#1a1c26] border border-white/5 hover:border-violet-500/50 transition-all flex flex-col sm:flex-row gap-3.5 group shadow-md relative overflow-hidden"
                  >
                    {/* Thumbnail 16:9 */}
                    <div className="w-full sm:w-36 h-24 rounded-xl bg-black overflow-hidden shrink-0 relative flex items-center justify-center border border-white/5">
                      <ImageWithFallback
                        src={thumbUrl}
                        alt={formattedTitle}
                        className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                      />

                      <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                        <Play className="w-6 h-6 text-violet-400 fill-violet-400" />
                      </div>

                      <span className="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 text-[9px] font-bold rounded bg-black/85 text-white backdrop-blur-sm">
                        E{ep.episode_num}
                      </span>
                    </div>

                    {/* Informações do Episódio */}
                    <div className="flex-1 min-w-0 flex flex-col justify-between">
                      <div>
                        <div className="flex items-start justify-between gap-2 pr-14 sm:pr-20">
                          <p className="text-xs font-bold text-neutral-200 group-hover:text-violet-300 transition-colors line-clamp-1">
                            {formattedTitle}
                          </p>
                        </div>

                        {/* Sinopse do Episódio */}
                        {epSynopsis && (
                          <p className="text-[11px] text-neutral-400 line-clamp-2 leading-relaxed mt-1">
                            {epSynopsis}
                          </p>
                        )}
                      </div>

                      {/* Metadados: Data de Lançamento, Duração e Rating */}
                      <div className="flex flex-wrap items-center gap-2.5 text-[10px] text-neutral-500 mt-2 pt-2 border-t border-white/5">
                        {formattedAirDate && (
                          <span className="flex items-center gap-1 text-neutral-400 font-medium">
                            <Calendar className="w-3 h-3 text-violet-400" />
                            {formattedAirDate}
                          </span>
                        )}
                        {ep.info?.duration && (
                          <span className="flex items-center gap-1">
                            <Clock className="w-3 h-3 text-neutral-500" />
                            {ep.info.duration}
                          </span>
                        )}
                        {epMeta?.rating ? (
                          <span className="flex items-center gap-0.5 text-amber-400 font-bold">
                            <Star className="w-2.5 h-2.5 fill-amber-400" />
                            {epMeta.rating}
                          </span>
                        ) : null}
                        <span className="uppercase font-mono text-[9px] px-1.5 py-0.2 rounded bg-white/5 text-neutral-400">
                          {ep.container_extension || 'mp4'}
                        </span>
                      </div>
                    </div>

                    {/* Botões de Ação do Episódio no Topo da Imagem (Download & Assistido) */}
                    <div className="absolute top-2.5 right-2.5 z-10 flex items-center gap-1.5">
                      {/* Botão de Download do Episódio (Apenas no aplicativo nativo, tamanho padronizado) */}
                      {isNative && (() => {
                        const epDownloadId = buildDownloadId('series', item.stream_id, selectedSeason, ep.episode_num ?? ep.id);
                        const isEpDownloaded = isDownloaded('series', item.stream_id, selectedSeason, ep.episode_num, ep.id);
                        const epProgress = getProgress(epDownloadId);
                        const isEpDownloading = isDownloading(epDownloadId) || !!downloadingIds[epDownloadId] || !!epProgress;

                        return (
                          <button
                            type="button"
                            onClick={(e) => handleToggleEpisodeDownload(ep, e)}
                            disabled={isEpDownloading}
                            className={`p-1.5 rounded-xl border transition-all cursor-pointer flex items-center justify-center shadow-md min-w-[28px] ${
                              isEpDownloaded
                                ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40 hover:bg-rose-500/25 hover:border-rose-500/40 hover:text-rose-300'
                                : isEpDownloading
                                ? 'bg-violet-600/30 text-violet-300 border-violet-500/50 px-2'
                                : 'bg-black/60 text-neutral-400 border-white/10 hover:text-white hover:border-violet-500/40 hover:bg-white/10'
                            }`}
                            title={
                              isEpDownloaded
                                ? 'Episódio baixado no celular (clique para excluir da memória)'
                                : isEpDownloading
                                ? `Baixando episódio (${epProgress?.percentage ?? 0}%)`
                                : 'Baixar este episódio para assistir offline'
                            }
                            aria-label={isEpDownloaded ? 'Excluir Episódio Baixado' : 'Baixar Episódio'}
                          >
                            {isEpDownloading ? (
                              <div className="flex items-center gap-1">
                                <div className="w-3 h-3 border-2 border-violet-400 border-t-transparent rounded-full animate-spin shrink-0" />
                                <span className="text-[9px] font-black text-violet-300">
                                  {epProgress?.percentage ?? 0}%
                                </span>
                              </div>
                            ) : isEpDownloaded ? (
                              <HardDrive className="w-3.5 h-3.5 text-emerald-400" />
                            ) : (
                              <Download className="w-3.5 h-3.5 text-neutral-400" />
                            )}
                          </button>
                        );
                      })()}

                      {/* Botão de Marcar / Desmarcar como Assistido (Ícone de Olho) */}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          if (epWatched) {
                            removeWatched(String(ep.id), 'series');
                          } else {
                            markWatched(String(ep.id), 'series', formattedTitle, true);
                          }
                        }}
                        className={`p-1.5 rounded-xl border transition-all cursor-pointer flex items-center gap-1.5 shadow-md ${
                          epWatched
                            ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40 hover:bg-emerald-500/30'
                            : 'bg-black/60 text-neutral-400 border-white/10 hover:text-white hover:border-violet-500/40 hover:bg-white/10'
                        }`}
                        title={epWatched ? 'Marcar como não assistido' : 'Marcar como assistido'}
                        aria-label={epWatched ? 'Marcar como não assistido' : 'Marcar como assistido'}
                      >
                        <Eye className={`w-3.5 h-3.5 ${epWatched ? 'text-emerald-400' : ''}`} />
                        {epWatched && (
                          <span className="text-[10px] font-bold text-emerald-400 hidden sm:inline">
                            Visto
                          </span>
                        )}
                      </button>
                    </div>
                  </Link>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* 3. Se houver Elenco Principal (Cast) enriquecido via TMDb ou lista IPTV */}
      {!isLive && castToDisplay.length > 0 && (
        <section className="max-w-7xl mx-auto px-4 sm:px-3 lg:px-2 space-y-4">
          <div className="flex items-center justify-between border-b border-white/5 pb-3">
            <div className="flex items-center gap-2">
              <Users className="w-5 h-5 text-violet-400" />
              <h2 className="text-base font-bold text-white">Elenco Principal</h2>
            </div>
            <span className="text-xs text-neutral-400">Clique para ver o perfil e filmografia</span>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8 gap-3">
            {castToDisplay.map((actor, idx) => (
              <Link
                key={`cast_${idx}_${actor.name}`}
                href={getPersonUrl(actor.id, actor.name)}
                className="group/actor p-3 rounded-2xl bg-[#13141b] hover:bg-[#1a1b24] border border-white/5 hover:border-violet-500/50 hover:shadow-[0_8px_24px_rgba(139,92,246,0.18)] flex flex-col items-center text-center space-y-2 transition-all cursor-pointer transform hover:-translate-y-1"
              >
                <div className="w-16 h-16 rounded-full overflow-hidden bg-neutral-900 border border-white/10 shrink-0 group-hover/actor:border-violet-500/50 transition-colors">
                  {actor.profileUrl ? (
                    <img
                      src={actor.profileUrl}
                      alt={actor.name}
                      className="w-full h-full object-cover group-hover/actor:scale-105 transition-transform duration-300"
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-xs font-bold text-neutral-500 group-hover/actor:text-violet-300">
                      {actor.name.slice(0, 2).toUpperCase()}
                    </div>
                  )}
                </div>
                <div className="w-full truncate">
                  <p className="text-xs font-semibold text-neutral-200 group-hover/actor:text-violet-300 truncate transition-colors">
                    {actor.name}
                  </p>
                  {actor.character ? (
                    <p className="text-[10px] text-neutral-500 truncate">{actor.character}</p>
                  ) : (
                    <p className="text-[10px] text-violet-400/80 font-medium opacity-0 group-hover/actor:opacity-100 transition-opacity">
                      Ver artista &rarr;
                    </p>
                  )}
                </div>
              </Link>
            ))}
          </div>
        </section>
      )}

      {/* 4. Especificações Técnicas e Metadados */}
      <section className="max-w-7xl mx-auto px-4 sm:px-3 lg:px-2">
        <div className="p-6 rounded-3xl bg-[#13141b] border border-white/10 shadow-xl space-y-4">
          <h2 className="text-sm font-extrabold text-white flex items-center gap-2 uppercase tracking-wider text-neutral-300">
            <Sparkles className="w-4 h-4 text-violet-400" />
            Detalhes da Transmissão
          </h2>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs">
            <div className="p-3.5 rounded-2xl bg-white/[0.02] border border-white/5">
              <span className="text-neutral-500 block text-[11px] mb-0.5">ID da Transmissão</span>
              <span className="font-mono font-bold text-neutral-200">{item.stream_id}</span>
            </div>

            <div className="p-3.5 rounded-2xl bg-white/[0.02] border border-white/5">
              <span className="text-neutral-500 block text-[11px] mb-0.5">Formato / Codec</span>
              <span className="font-bold text-neutral-200 uppercase">{item.container_extension || 'm3u8 / HLS'}</span>
            </div>

            <div className="p-3.5 rounded-2xl bg-white/[0.02] border border-white/5">
              <span className="text-neutral-500 block text-[11px] mb-0.5">Categoria na Lista IPTV</span>
              <span className="font-bold text-neutral-200 truncate block">
                {cleanCategoryName(item.category_name) || item.category_name || 'Geral'}
              </span>
            </div>

            <div className="p-3.5 rounded-2xl bg-white/[0.02] border border-white/5">
              <span className="text-neutral-500 block text-[11px] mb-0.5">Status da Conta</span>
              <span className="font-bold text-emerald-400">Ativo para Reprodução</span>
            </div>
          </div>
        </div>
      </section>

      {/* 5. Títulos Relacionados (12 itens) */}
      {related.length > 0 && (
        <section className="max-w-7xl mx-auto px-4 sm:px-3 lg:px-2 space-y-4">
          <div className="flex items-center justify-between border-b border-white/5 pb-3">
            <div className="flex items-center gap-2">
              <Layers className="w-5 h-5 text-violet-400" />
              <h2 className="text-base font-bold text-white">
                {item.category_name ? `Mais em ${item.category_name}` : 'Títulos Relacionados'}
              </h2>
            </div>
            <span className="text-xs text-neutral-500">
              {related.length} {streamType === 'live' ? 'canais relacionados' : 'títulos relacionados'}
            </span>
          </div>

          <div
            className={
              streamType === 'live'
                ? 'grid grid-cols-2 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3.5 sm:gap-4 lg:gap-5'
                : 'grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4'
            }
          >
            {related.slice(0, 12).map((rel) => (
              <MediaCard key={`rel_${rel.stream_type}_${rel.stream_id || rel.id}`} item={rel} />
            ))}
          </div>
        </section>
      )}

      {/* Modal de Trailer do YouTube (apenas filmes e séries) */}
      {isTrailerModalOpen && !isLive && enrichedMetadata?.trailerEmbedUrl && (
        <div
          onClick={() => setIsTrailerModalOpen(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-md p-4 animate-in fade-in duration-200"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative w-full max-w-4xl aspect-video rounded-3xl overflow-hidden bg-black border border-white/10 shadow-2xl"
          >
            <button
              onClick={() => setIsTrailerModalOpen(false)}
              className="absolute top-4 right-4 z-10 p-2.5 rounded-full bg-black/70 hover:bg-black text-neutral-300 hover:text-white transition cursor-pointer border border-white/10"
              title="Fechar trailer"
            >
              <X className="w-5 h-5" />
            </button>
            <iframe
              src={`${enrichedMetadata.trailerEmbedUrl}?autoplay=1`}
              title="Trailer Oficial"
              className="w-full h-full"
              allowFullScreen
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
            />
          </div>
        </div>
      )}
    </div>
  );
}
