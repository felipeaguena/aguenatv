'use client';
import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  ArrowLeft,
  Heart,
  CheckCircle2,
  Info,
  Play,
  Tv,
  Film,
  Layers,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Search,
  Clock,
  Sparkles,
  Star,
  Compass,
  Calendar,
  HardDrive,
  Monitor,
  Cpu,
  Eye,
  Download,
  Check,
  Trash2,
  AlertCircle,
  RefreshCw,
} from 'lucide-react';
import {
  downloadVideoForOffline,
  isNativeApp,
  buildDownloadId,
  getPlayableOfflineUrlSync,
  deleteOfflineDownload,
  OfflineDownload,
} from '@/lib/download-manager';
import { useOfflineDownloads } from '@/hooks/useOfflineDownloads';
import { localDB, getSavedIPTVConfig } from '@/lib/db-local';
import {
  fetchIPTVApi,
  getCachedWorkingHost,
  getEffectiveStreamHost,
  getStreamHostCandidates,
  resolveWorkingStreamHost,
} from '@/lib/iptv-client';
import {
  BaseStreamItem,
  IPTVAccount,
  StreamType,
  SeriesSeason,
  SeriesEpisode,
  SeriesInfoResponse,
  EnrichedMetadata,
  EnrichedEpisodeMetadata,
  SkipTimesData,
} from '@/lib/types';
import { getWatchUrl, getInfoUrl, getRouteType } from '@/lib/routes';
import {
  buildSortedSeasonList,
  getDefaultSeason,
  getEpisodesForSeason,
  findEpisodeInSeriesInfo,
  formatEpisodeTitle,
} from '@/lib/series';
import VideoPlayer, { PlayerVideoInfo } from '@/components/player/VideoPlayer';
import MediaCard from '@/components/media/MediaCard';
import ImageWithFallback from '@/components/ui/ImageWithFallback';
import { useFavorites } from '@/hooks/useFavorites';
import { useWatched } from '@/hooks/useWatched';
import { useContinueWatching } from '@/hooks/useContinueWatching';
import { usePlayer } from '@/context/PlayerContext';
import {
  extractSizeFromXtreamPayload,
  formatVodSize,
  getCachedVodSizeEntry,
  setCachedVodSizeEntry,
} from '@/lib/vod-size';

interface WatchViewProps {
  type: string;
  id: string;
}

export default function WatchView({ type, id }: WatchViewProps) {
  // =========================================================================
  // 1. TODOS OS HOOKS DO REACT SÃO DECLARADOS AQUI NO TOPO (INCONDICIONAIS)
  // =========================================================================
  const router = useRouter();
  const searchParams = useSearchParams();
  const episodeParam = searchParams.get('ep');
  const seasonParam = searchParams.get('season');
  const timeParam = searchParams.get('t');
  const initialTime = timeParam ? Number(timeParam) : undefined;

  const [item, setItem] = useState<BaseStreamItem | null>(null);
  const [config, setConfig] = useState<IPTVAccount | null>(null);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [resolvedStreamHost, setResolvedStreamHost] = useState<string | null>(null);
  const [relatedItems, setRelatedItems] = useState<BaseStreamItem[]>([]);
  const [currentStreamId, setCurrentStreamId] = useState(id);
  const [loading, setLoading] = useState(true);

  // Estados específicos para Séries
  const [seriesInfo, setSeriesInfo] = useState<SeriesInfoResponse | null>(null);
  const [loadingSeries, setLoadingSeries] = useState(false);
  const [seriesError, setSeriesError] = useState<string | null>(null);
  const [seriesRetryNonce, setSeriesRetryNonce] = useState(0);
  const [selectedSeason, setSelectedSeason] = useState<string>(seasonParam || '1');
  const [activeEpisode, setActiveEpisode] = useState<SeriesEpisode | null>(null);
  const [isSeasonDropdownOpen, setIsSeasonDropdownOpen] = useState(false);
  const [episodeSearch, setEpisodeSearch] = useState('');
  const [channelSearch, setChannelSearch] = useState('');
  const [seasonEpisodesMeta, setSeasonEpisodesMeta] = useState<Record<string | number, EnrichedEpisodeMetadata>>({});
  const [skipTimes, setSkipTimes] = useState<SkipTimesData | null>(null);
  const [techVideoStats, setTechVideoStats] = useState<{
    url?: string;
    duration?: string;
    durationSeconds?: number;
    size?: string;
    dimensions?: string;
    codec?: string;
  }>({});
  const [vodMetadataPayload, setVodMetadataPayload] = useState<{ streamId: string; payload: unknown } | null>(null);
  const [vodHeadSize, setVodHeadSize] = useState<{ cacheKey: string; bytes: number; approximate: boolean } | null>(null);
  const [visibleRelatedLimit, setVisibleRelatedLimit] = useState(40);

  // Metadados enriquecidos da API (TMDb / Kitsu / TVMaze) e Sugestões Inteligentes
  const [enrichedMetadata, setEnrichedMetadata] = useState<EnrichedMetadata | null>(null);
  const [suggestions, setSuggestions] = useState<BaseStreamItem[]>([]);

  // Custom Hooks para Favoritos, Histórico e Player Global
  const { isFavorite, addFavorite, removeFavorite } = useFavorites();
  const { isWatched, markWatched, removeWatched } = useWatched();
  const { saveProgress } = useContinueWatching({ subscribe: false });
  const { close: closeFloatingPlayer } = usePlayer();

  // Garante que o MiniPlayer/FloatingPlayer seja fechado ao entrar na tela de reprodução (evita 2 conexões simultâneas)
  useEffect(() => {
    closeFloatingPlayer();
  }, [closeFloatingPlayer]);

  // Estados e Gerenciamento Unificado de Download Offline (0ms e sincronização total)
  const {
    downloadedMap,
    isDownloaded,
    getDownload,
    getPlayableUrl,
    getProgress,
    isDownloading,
    deleteDownload,
    deleteOfflineItem,
    refreshDownloads,
  } = useOfflineDownloads();
  const [downloadingIds, setDownloadingIds] = useState<Record<string, boolean>>({});
  const [downloadDone, setDownloadDone] = useState(false);
  const [isNative, setIsNative] = useState(false);
  const playerContainerRef = useRef<HTMLDivElement>(null);
  const [playerHeight, setPlayerHeight] = useState<number | null>(null);
  const [isDesktop, setIsDesktop] = useState(false);
  const autoMarkedEpisodesRef = useRef<Set<string>>(new Set());
  const initializedSeriesIdRef = useRef<string | null>(null);
  const [prevRouteId, setPrevRouteId] = useState(id);
  if (prevRouteId !== id) {
    setPrevRouteId(id);
    setCurrentStreamId(id);
    setActiveEpisode(null);
    setSeriesInfo(null);
    setSeriesError(null);
  }

  useEffect(() => {
    setIsNative(isNativeApp());
  }, []);

  useEffect(() => {
    const checkSize = () => {
      const desktop = typeof window !== 'undefined' && window.innerWidth >= 1024;
      setIsDesktop(desktop);
      if (!desktop) {
        setPlayerHeight(null);
        return;
      }
      if (playerContainerRef.current) {
        const width = playerContainerRef.current.clientWidth;
        if (width > 0) {
          // Altura exata da proporcao 16:9 widescreen do player de video no desktop
          const exactVideoHeight = Math.round((width * 9) / 16);
          setPlayerHeight(exactVideoHeight);
        }
      }
    };

    checkSize();

    const el = playerContainerRef.current;
    if (!el) return;

    const ro = new ResizeObserver(() => {
      checkSize();
    });

    ro.observe(el);
    window.addEventListener('resize', checkSize);

    return () => {
      ro.disconnect();
      window.removeEventListener('resize', checkSize);
    };
  }, []);

  // 1. Efeito: Carrega Configuração do IPTV e Item do banco local Dexie
  useEffect(() => {
    let isMounted = true;
    let hasConfig = false;
    async function loadData() {
      try {
        const targetType: StreamType =
          type === 'series'
            ? 'series'
            : type === 'movies' || type === 'movie'
            ? 'movie'
            : 'live';

        let foundItem: any = null;
        if (localDB) {
          // 1. Tenta buscar pela chave primária explícita para evitar colisão entre stream types
          foundItem = await localDB.streams.get(`${targetType}_${currentStreamId}`);

          // 2. Se não encontrar, filtra estritamente pelo stream_type
          if (!foundItem) {
            foundItem = await localDB.streams
              .where('stream_id')
              .equals(String(currentStreamId))
              .filter((s) => s.stream_type === targetType)
              .first();
          }

          // 3. Fallback amplo
          if (!foundItem) {
            foundItem = await localDB.streams.where('stream_id').equals(String(currentStreamId)).first();
          }
        }

        const savedCfg = await getSavedIPTVConfig();
        hasConfig = Boolean(savedCfg);

        if (!isMounted) return;
        setConfig(savedCfg);
        setConfigLoaded(true);

        if (savedCfg?.server_url) {
          const cachedHost = getCachedWorkingHost(savedCfg.server_url);
          if (cachedHost) {
            setResolvedStreamHost(cachedHost);
          }
        }

        // Se o item não foi encontrado no Dexie local, busca metadados sob demanda na API do IPTV
        if (!foundItem && savedCfg) {
          if (targetType === 'movie') {
            try {
              const vodData = await fetchIPTVApi(savedCfg, {
                action: 'get_vod_info',
                params: { vod_id: currentStreamId },
              });
              if (vodData && isMounted) {
                setVodMetadataPayload({ streamId: String(currentStreamId), payload: vodData });
              }
              if (vodData?.movie_data && isMounted) {
                foundItem = {
                  id: `movie_${currentStreamId}`,
                  stream_id: String(currentStreamId),
                  name: vodData.movie_data.name || 'Filme',
                  title: vodData.movie_data.name || 'Filme',
                  stream_type: 'movie',
                  stream_icon: vodData.info?.movie_image || vodData.movie_data.stream_icon,
                  category_id: String(vodData.movie_data.category_id || ''),
                  container_extension: vodData.movie_data.container_extension || 'mp4',
                };
              }
            } catch (err) {
              console.warn('Erro ao buscar metadados do filme online:', err);
            }
          }

          // Fallback resiliente: cria item com IDs do stream para permitir que o player carregue a URL
          if (!foundItem && isMounted) {
            foundItem = {
              id: `${targetType}_${currentStreamId}`,
              stream_id: String(currentStreamId),
              name: targetType === 'movie' ? 'Filme' : targetType === 'series' ? 'Série' : 'Canal',
              title: targetType === 'movie' ? 'Filme' : targetType === 'series' ? 'Série' : 'Canal',
              stream_type: targetType,
              container_extension: 'mp4',
            };
          }
        }

        // Para filmes e canais ao vivo, descobre o espelho ativo antes de abrir o stream (sem abrir conexão de vídeo)
        if (savedCfg?.server_url && targetType !== 'series') {
          const activeHost = getCachedWorkingHost(savedCfg.server_url) || (await resolveWorkingStreamHost(savedCfg));
          if (isMounted && activeHost) {
            setResolvedStreamHost(activeHost);
          }
        }

        if (foundItem) {
          setItem(foundItem as unknown as BaseStreamItem);

          if (foundItem.category_id && localDB) {
            const related = await localDB.streams
              .where('category_id')
              .equals(foundItem.category_id)
              .filter((s) => s.stream_type === foundItem.stream_type)
              .limit(200)
              .toArray();
            if (isMounted) {
              setRelatedItems(related as unknown as BaseStreamItem[]);
              setVisibleRelatedLimit(40);
            }
          }
        }
      } catch (e) {
        console.error('Erro ao carregar dados do stream:', e);
        if (isMounted) setConfigLoaded(true);
      } finally {
        if (isMounted && (type !== 'series' || !hasConfig)) {
          setLoading(false);
        }
      }
    }
    loadData();
    return () => {
      isMounted = false;
    };
  }, [currentStreamId, type]);

  // 2. Efeito: Se for série, busca os detalhes completos, temporadas e episódios via API do IPTV
  useEffect(() => {
    if (type !== 'series' && item?.stream_type !== 'series') return;
    if (!configLoaded) return;

    let isMounted = true;
    async function fetchSeriesDetails() {
      setLoadingSeries(true);
      setSeriesError(null);
      try {
        if (!config) {
          throw new Error('Nenhuma lista IPTV ativa configurada. Verifique suas Configurações.');
        }

        const data: SeriesInfoResponse = await fetchIPTVApi(config, {
          action: 'get_series_info',
          params: { series_id: id },
        });

        if (!data) throw new Error('Falha ao obter episódios da série');

        const sorted = buildSortedSeasonList(data);
        const hasAnyEpisodes = sorted.some((s) => (s.episode_count ?? 0) > 0);
        if (!hasAnyEpisodes) {
          throw new Error('O servidor IPTV não retornou capítulos disponíveis para esta série.');
        }

        if (!isMounted) return;
        const cachedSeriesHost = getCachedWorkingHost(config.server_url);
        if (cachedSeriesHost) {
          setResolvedStreamHost(cachedSeriesHost);
        }
        setSeriesInfo(data);
        if (!episodeParam) {
          setSelectedSeason(getDefaultSeason(sorted));
        }

        // Se o item não estava no banco local (Dexie), cria a partir dos dados do servidor
        setItem((prev) => {
          if (prev) return prev;
          return {
            stream_id: String(id),
            name: data.info?.name || data.info?.title || 'Série',
            title: data.info?.name || data.info?.title || 'Série',
            stream_type: 'series',
            stream_icon: data.info?.cover,
            category_name: data.info?.genre || 'Séries',
          };
        });
      } catch (err: unknown) {
        console.warn('Erro ao buscar capítulos da série online (tentando offline):', err);
        let recoveredOffline = false;
        if (localDB?.offline_downloads) {
          try {
            const offlineItems = await localDB.offline_downloads
              .where('stream_id')
              .equals(String(id))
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
                  name: offlineItems[0].series_title || offlineItems[0].title,
                  title: offlineItems[0].series_title || offlineItems[0].title,
                  cover: offlineItems[0].poster_url,
                },
              };

              setSeriesInfo(fallbackSeriesInfo);
              if (!episodeParam) {
                const sorted = buildSortedSeasonList(fallbackSeriesInfo);
                setSelectedSeason(getDefaultSeason(sorted));
              }
              recoveredOffline = true;
            }
          } catch {}
        }

        if (!recoveredOffline && isMounted) {
          const message = err instanceof Error ? err.message : null;
          setSeriesError(
            message || 'Não foi possível carregar os capítulos desta série a partir do servidor IPTV.'
          );
        }
      } finally {
        if (isMounted) {
          setLoadingSeries(false);
          setLoading(false);
        }
      }
    }

    fetchSeriesDetails();
    return () => {
      isMounted = false;
    };
  }, [id, type, config, configLoaded, item?.stream_type, seriesRetryNonce]);

  // 3. Efeito: Sincroniza o episódio ativo inicial com base no parâmetro `?ep=...` ou padrão (Episódio 1)
  useEffect(() => {
    if (!seriesInfo?.episodes) return;
    if (initializedSeriesIdRef.current === String(id)) return;

    let targetEp: SeriesEpisode | null = null;
    let targetSeason = seasonParam || selectedSeason;

    // Se temos um ep no query param, procura na temporada selecionada primeiro, depois em todas
    if (episodeParam) {
      const matched = findEpisodeInSeriesInfo(seriesInfo, episodeParam, targetSeason);
      if (matched) {
        targetEp = matched.episode;
        targetSeason = matched.season;
      }
    }

    // Se não encontrou pelo epParam ou não foi passado, pega o primeiro episódio de uma temporada com capítulos
    if (!targetEp) {
      const preferredEps = getEpisodesForSeason(seriesInfo, targetSeason);
      if (preferredEps.length > 0) {
        targetEp = preferredEps[0];
      } else {
        const sorted = buildSortedSeasonList(seriesInfo);
        const fallbackSeason = getDefaultSeason(sorted);
        const fallbackEps = getEpisodesForSeason(seriesInfo, fallbackSeason);
        if (fallbackEps.length > 0) {
          targetEp = fallbackEps[0];
          targetSeason = fallbackSeason;
        }
      }
    }

    if (targetEp) {
      initializedSeriesIdRef.current = String(id);
      setActiveEpisode(targetEp);
      setSelectedSeason(targetSeason);
    }
  }, [id, seriesInfo, episodeParam, seasonParam, selectedSeason]);

  // 3b. Efeito: Sincroniza com botões nativos Voltar/Avançar do navegador (History API)
  useEffect(() => {
    if (type !== 'series') return;
    const handlePopState = () => {
      if (typeof window === 'undefined' || !seriesInfo?.episodes) return;
      const sp = new URLSearchParams(window.location.search);
      const epQuery = sp.get('ep');
      const sQuery = sp.get('season');

      if (epQuery) {
        const matched = findEpisodeInSeriesInfo(seriesInfo, epQuery, sQuery || selectedSeason);
        if (matched) {
          setActiveEpisode(matched.episode);
          setSelectedSeason(matched.season);
        }
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [type, seriesInfo, selectedSeason]);

  // 4. Efeito: Busca Metadados Enriquecidos (TMDb / Kitsu / TVMaze) e Gera Sugestões Relacionadas
  useEffect(() => {
    if (!item?.title && !item?.name) return;

    let isMounted = true;
    async function loadMetadataAndSuggestions() {
      // 1. Busca metadados enriquecidos (TV ao Vivo usa estritamente dados da lista IPTV, sem TMDb)
      if (item!.stream_type === 'live') {
        if (isMounted) setEnrichedMetadata(null);
      } else {
        try {
          const titleToSearch = item!.title || item!.name;
          const categoryParam = item!.category_name ? `&category=${encodeURIComponent(item!.category_name)}` : '';
          const res = await fetch(`/api/metadata?title=${encodeURIComponent(titleToSearch)}&type=${item!.stream_type}${categoryParam}`);
          if (res.ok) {
            const data: EnrichedMetadata = await res.json();
            if (data.source !== 'none') {
              if (isMounted) setEnrichedMetadata(data);
            }
          }
        } catch (err) {
          console.warn('Erro ao carregar metadados adicionais:', err);
        }
      }

      // 2. Busca sugestões no banco local Dexie com base na categoria e estilo
      if (localDB) {
        try {
          let list: BaseStreamItem[] = [];

          // Sugestões da mesma categoria
          if (item!.category_id) {
            const sameCat = await localDB.streams
              .where('category_id')
              .equals(item!.category_id)
              .filter((s) => s.stream_id !== item!.stream_id && s.stream_type === item!.stream_type)
              .limit(18)
              .toArray();
            list = sameCat as unknown as BaseStreamItem[];
          }

          // Se tiver poucos itens, busca itens do mesmo tipo
          if (list.length < 12) {
            const more = await localDB.streams
              .where('stream_type')
              .equals(item!.stream_type)
              .filter((s) => s.stream_id !== item!.stream_id)
              .limit(18)
              .toArray();

            const existing = new Set(list.map((l) => l.stream_id));
            for (const m of more) {
              if (!existing.has(m.stream_id)) {
                list.push(m as unknown as BaseStreamItem);
              }
            }
          }

          // Se for série, inclui também filmes recomendados para diversificar opções
          if (item!.stream_type === 'series') {
            const sampleMovies = await localDB.streams
              .where('stream_type')
              .equals('movie')
              .limit(12)
              .toArray();
            const existing = new Set(list.map((l) => l.stream_id));
            for (const m of sampleMovies) {
              if (!existing.has(m.stream_id)) {
                list.push(m as unknown as BaseStreamItem);
              }
            }
          }

          // Ordena sugestões por pontuação
          list.sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0));

          if (isMounted) {
            setSuggestions(list.slice(0, 12));
          }
        } catch (e) {
          console.warn('Erro ao carregar sugestões:', e);
        }
      }
    }

    loadMetadataAndSuggestions();
    return () => {
      isMounted = false;
    };
  }, [item?.stream_id, item?.title, item?.category_id, item?.stream_type]);

  // 5. Efeito: Busca Metadados de Cada Episódio da Temporada Ativa (TMDb: Nome, Sinopse, Data e Thumb)
  useEffect(() => {
    if (type !== 'series' && item?.stream_type !== 'series') return;
    if (!item?.title && !item?.name) return;

    let isMounted = true;
    async function loadSeasonEpisodesMeta() {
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
          const data = await res.json();
          if (data.episodes) {
            setSeasonEpisodesMeta(data.episodes);
          }
        }
      } catch (err) {
        console.warn('Erro ao carregar metadados dos episódios na reprodução:', err);
      }
    }

    loadSeasonEpisodesMeta();
    return () => {
      isMounted = false;
    };
  }, [item?.title, item?.name, item?.stream_type, selectedSeason, enrichedMetadata?.tmdbId, type]);

  // 6. Efeito: Busca Tempos de Abertura e Encerramento (TheIntroDB / AniSkip)
  useEffect(() => {
    if (type !== 'series' && item?.stream_type !== 'series') {
      setSkipTimes(null);
      return;
    }
    if (!activeEpisode) {
      setSkipTimes(null);
      return;
    }

    let isMounted = true;
    async function loadSkipTimes() {
      try {
        const titleToSearch = item?.title || item?.name || '';
        const categoryParam = item?.category_name ? `&category=${encodeURIComponent(item.category_name)}` : '';
        const tmdbParam = enrichedMetadata?.tmdbId ? `&tmdbId=${enrichedMetadata.tmdbId}` : '';
        const seasonNum = selectedSeason.replace(/\D/g, '') || '1';
        const epNum = String(activeEpisode!.episode_num);

        const res = await fetch(
          `/api/skip-times?season=${seasonNum}&episode=${epNum}&title=${encodeURIComponent(titleToSearch)}${tmdbParam}${categoryParam}`
        );

        if (res.ok && isMounted) {
          const data: SkipTimesData = await res.json();
          if (data.found) {
            setSkipTimes(data);
          } else {
            setSkipTimes(null);
          }
        }
      } catch (err) {
        console.warn('Falha ao buscar tempos de abertura/encerramento:', err);
        if (isMounted) setSkipTimes(null);
      }
    }

    loadSkipTimes();
    return () => {
      isMounted = false;
    };
  }, [
    type,
    item?.stream_type,
    item?.title,
    item?.name,
    item?.category_name,
    activeEpisode?.id,
    activeEpisode?.episode_num,
    selectedSeason,
    enrichedMetadata?.tmdbId,
  ]);

  // =========================================================================
  // 2. TODOS OS USEMEMO SÃO CALCULADOS AQUI NO TOPO (INCONDICIONAIS)
  // =========================================================================
  const streamType = (item?.stream_type || type || 'live') as StreamType;
  const isSeries = streamType === 'series';
  const isLive = streamType === 'live';
  const isMovie = streamType === 'movie';

  // Normaliza o servidor IPTV priorizando o espelho ativo descoberto pela API e listando espelhos de fallback
  const streamHostCandidates = useMemo(() => {
    if (!config?.server_url) return [];
    return getStreamHostCandidates(config.server_url, resolvedStreamHost);
  }, [config?.server_url, resolvedStreamHost]);

  const cleanHost = streamHostCandidates[0] || '';

  // Lista de temporadas formatadas
  const seasonList: SeriesSeason[] = useMemo(() => {
    return buildSortedSeasonList(seriesInfo);
  }, [seriesInfo]);

  // Temporada ativa atual
  const activeSeasonData = useMemo(() => {
    return seasonList.find((s) => String(s.season_number) === String(selectedSeason));
  }, [seasonList, selectedSeason]);

  // Episódios da temporada selecionada com filtro de pesquisa
  const currentSeasonEpisodes: SeriesEpisode[] = useMemo(() => {
    const list = getEpisodesForSeason(seriesInfo, selectedSeason);
    if (!episodeSearch.trim()) return list;
    const q = episodeSearch.toLowerCase();
    return list.filter(
      (ep) =>
        ep.title?.toLowerCase().includes(q) ||
        String(ep.episode_num).includes(q)
    );
  }, [seriesInfo, selectedSeason, episodeSearch]);

  // Filtragem de canais/filmes relacionados na coluna lateral
  const filteredRelated = useMemo(() => {
    if (!channelSearch.trim()) return relatedItems;
    const q = channelSearch.toLowerCase();
    return relatedItems.filter((i) => (i.title || i.name).toLowerCase().includes(q));
  }, [relatedItems, channelSearch]);

  // URL, espelhos de fallback e Metadados do Player
  const { streamUrl, fallbackStreamUrls, playerTitle, playerPoster, currentActiveId } = useMemo(() => {
    let url = '';
    let relativePath = '';
    let title = item?.title || item?.name || 'Transmissão';
    let poster = enrichedMetadata?.posterUrl || item?.stream_icon;
    let activeId = item?.stream_id || id;

    if (!config || !cleanHost) {
      return {
        streamUrl: '',
        fallbackStreamUrls: [] as string[],
        playerTitle: title,
        playerPoster: poster,
        currentActiveId: activeId,
      };
    }

    if (isLive) {
      relativePath = `/live/${config.username}/${config.password}/${activeId}.m3u8`;
      url = `${cleanHost}${relativePath}`;
    } else if (isMovie) {
      const ext = (item?.container_extension || 'mp4').replace(/^\./, '').trim() || 'mp4';
      relativePath = `/movie/${config.username}/${config.password}/${activeId}.${ext}`;
      url = `${cleanHost}${relativePath}`;
    } else if (isSeries) {
      if (activeEpisode) {
        activeId = String(activeEpisode.id);
        const ext = (activeEpisode.container_extension || 'mp4').replace(/^\./, '').trim() || 'mp4';
        relativePath = `/series/${config.username}/${config.password}/${activeEpisode.id}.${ext}`;
        url = `${cleanHost}${relativePath}`;
        const epMeta = seasonEpisodesMeta[Number(activeEpisode.episode_num)];
        const formattedEpName = formatEpisodeTitle(
          activeEpisode.episode_num,
          selectedSeason,
          epMeta?.name || activeEpisode.title
        );
        title = `${item?.title || item?.name || 'Série'} - ${formattedEpName}`;
        poster =
          epMeta?.thumbnailUrl ||
          activeEpisode.info?.movie_image ||
          activeEpisode.info?.cover_big ||
          enrichedMetadata?.backdropUrl ||
          item?.stream_icon;
      }
    }

    const fallbacks = relativePath
      ? streamHostCandidates.slice(1).map((host) => `${host}${relativePath}`)
      : [];

    return {
      streamUrl: url,
      fallbackStreamUrls: fallbacks,
      playerTitle: title,
      playerPoster: poster,
      currentActiveId: activeId,
    };
  }, [config, cleanHost, streamHostCandidates, item, isLive, isMovie, isSeries, activeEpisode, id, enrichedMetadata, seasonEpisodesMeta, selectedSeason]);

  // Regra Estrita de Priorização: Se o item/capítulo possui download concluído,
  // reproduz EXCLUSIVAMENTE pelo arquivo baixado local, sem requisitar internet.
  // Caso não esteja baixado, recorre à reprodução via internet.
  const activeOfflineDownload = useMemo(() => {
    if (typeof window === 'undefined') return undefined;
    const targetType = (type === 'movies' || type === 'movie' || item?.stream_type === 'movie') ? 'movie' : 'series';
    if (targetType === 'movie') {
      return getDownload('movie', currentStreamId);
    }
    const epNum = activeEpisode?.episode_num;
    const epId = activeEpisode?.id ?? (episodeParam || undefined);
    if (epNum === undefined && epId === undefined) {
      return undefined;
    }
    const sNum = selectedSeason || seasonParam || '1';
    return getDownload('series', currentStreamId, sNum, epNum, epId);
  }, [type, item?.stream_type, selectedSeason, seasonParam, activeEpisode?.episode_num, activeEpisode?.id, episodeParam, currentStreamId, getDownload, downloadedMap]);

  const resolvedLocalPlayableUrl = useMemo(() => {
    if (activeOfflineDownload) {
      return getPlayableOfflineUrlSync(activeOfflineDownload);
    }
    return null;
  }, [activeOfflineDownload]);

  const isCurrentDownloaded = Boolean(activeOfflineDownload);
  const isOfflineMode = Boolean(activeOfflineDownload);

  // Preenche metadados a partir do download offline se estiver em modo offline e sem stream no banco local
  useEffect(() => {
    if (!item && activeOfflineDownload) {
      setItem({
        stream_id: String(activeOfflineDownload.stream_id),
        name: activeOfflineDownload.series_title || activeOfflineDownload.title,
        title: activeOfflineDownload.series_title || activeOfflineDownload.title,
        stream_type: activeOfflineDownload.stream_type,
        stream_icon: activeOfflineDownload.poster_url,
        category_name: 'Download Offline',
      });
    }
  }, [item, activeOfflineDownload]);

  // REGRA MESTRA DE PRIORIZAÇÃO:
  // Se houver arquivo baixado, finalPlayUrl É O ARQUIVO LOCAL (sem consumir internet).
  // A URL remota via internet (streamUrl) só é utilizada se NÃO houver arquivo baixado!
  const finalPlayUrl = resolvedLocalPlayableUrl || streamUrl;

  // Metadados do episódio atualmente em reprodução
  const currentEpMeta = useMemo(() => {
    if (!isSeries || !activeEpisode) return null;
    return seasonEpisodesMeta[Number(activeEpisode.episode_num)] || null;
  }, [isSeries, activeEpisode, seasonEpisodesMeta]);

  const currentEpAirDate = useMemo(() => {
    return currentEpMeta?.airDate ? currentEpMeta.airDate.split('-').reverse().join('/') : null;
  }, [currentEpMeta]);

  // Lista de gêneros consolidada
  const genresList = useMemo(() => {
    if (enrichedMetadata?.genres && enrichedMetadata.genres.length > 0) {
      return enrichedMetadata.genres.slice(0, 3);
    }
    return item?.category_name ? [item.category_name] : ['Geral'];
  }, [enrichedMetadata, item?.category_name]);

  const favorited = useMemo(() => {
    if (!item) return false;
    return isFavorite(item.stream_id, streamType);
  }, [item, isFavorite, streamType]);

  const watched = useMemo(() => {
    if (isSeries) {
      if (activeEpisode) {
        return isWatched(String(activeEpisode.id), 'series');
      }
      return isWatched(item?.stream_id || id, 'series');
    }
    const targetId = item?.stream_id || id;
    if (targetId) return isWatched(targetId, streamType);
    return false;
  }, [isSeries, activeEpisode, item?.stream_id, id, isWatched, streamType]);

  // NOTA CRITICA: Não consultamos /api/iptv/video-info no servidor simultaneamente com o player,
  // pois uma 2ª conexão a partir do IP da VM aciona o limite de 1 tela do provedor IPTV e derruba o capítulo.
  // Duração, dimensões e codec reais são coletados localmente via <video> / hls.js em handlePlayerVideoInfo.
  const activeTechStats = useMemo(() => {
    return techVideoStats.url === finalPlayUrl ? techVideoStats : {};
  }, [techVideoStats, finalPlayUrl]);

  const handlePlayerVideoInfo = useCallback(
    (info: PlayerVideoInfo) => {
      setTechVideoStats((prev) => {
        const base = prev.url === finalPlayUrl ? prev : { url: finalPlayUrl };
        return {
          ...base,
          url: finalPlayUrl,
          duration: info.formattedDuration || base.duration,
          durationSeconds: info.duration && info.duration > 0 ? info.duration : base.durationSeconds,
          dimensions: info.dimensions || base.dimensions,
          codec: info.codec || base.codec,
        };
      });
    },
    [finalPlayUrl]
  );

  const vodCacheKey = `${streamType}_${currentActiveId}`;
  const effectivePlayUrl = finalPlayUrl;

  // Coleta tamanho via metadados JSON Xtream (Web e APK, zero conexões extras no servidor de mídia) e cache local
  useEffect(() => {
    if (isLive || isCurrentDownloaded || !currentActiveId) return;
    let cancelled = false;

    const cached = getCachedVodSizeEntry(vodCacheKey);
    if (cached && cached.bytes > 0) {
      Promise.resolve().then(() => {
        if (!cancelled) {
          setVodHeadSize({ cacheKey: vodCacheKey, bytes: cached.bytes, approximate: cached.approximate });
        }
      });
      if (!cached.approximate) {
        return () => {
          cancelled = true;
        };
      }
    }

    if (isMovie && config && (!vodMetadataPayload || vodMetadataPayload.streamId !== String(currentStreamId))) {
      fetchIPTVApi(config, {
        action: 'get_vod_info',
        params: { vod_id: currentStreamId },
      })
        .then((data) => {
          if (!cancelled && data) {
            setVodMetadataPayload({ streamId: String(currentStreamId), payload: data });
            const extracted = extractSizeFromXtreamPayload(data);
            if (extracted && extracted.bytes > 0) {
              setCachedVodSizeEntry(vodCacheKey, extracted);
            }
          }
        })
        .catch(() => {});
    }

    return () => {
      cancelled = true;
    };
  }, [isLive, isCurrentDownloaded, currentActiveId, vodCacheKey, isMovie, config, vodMetadataPayload, currentStreamId]);

  const resolvedVodSize = useMemo(() => {
    if (vodHeadSize && vodHeadSize.cacheKey === vodCacheKey && vodHeadSize.bytes > 0 && !vodHeadSize.approximate) {
      return vodHeadSize;
    }
    const durationSecs = activeTechStats.durationSeconds || 0;
    if (isSeries && activeEpisode) {
      const fromEp = extractSizeFromXtreamPayload(activeEpisode, durationSecs);
      if (fromEp) return fromEp;
    }
    if (isMovie && vodMetadataPayload && vodMetadataPayload.streamId === String(currentStreamId)) {
      const fromVod = extractSizeFromXtreamPayload(vodMetadataPayload.payload, durationSecs);
      if (fromVod) return fromVod;
    }
    if (vodHeadSize && vodHeadSize.cacheKey === vodCacheKey && vodHeadSize.bytes > 0) {
      return vodHeadSize;
    }
    return null;
  }, [
    vodHeadSize,
    vodCacheKey,
    activeTechStats.durationSeconds,
    isSeries,
    activeEpisode,
    isMovie,
    vodMetadataPayload,
    currentStreamId,
  ]);

  const markCurrentItemWatched = useCallback(() => {
    if (!item || streamType === 'live') return;

    if (streamType === 'series' && activeEpisode) {
      const epIdStr = String(activeEpisode.id);
      if (!autoMarkedEpisodesRef.current.has(epIdStr) && !isWatched(epIdStr, 'series')) {
        autoMarkedEpisodesRef.current.add(epIdStr);
        const epMeta = seasonEpisodesMeta[Number(activeEpisode.episode_num)];
        const formattedEpName = formatEpisodeTitle(
          activeEpisode.episode_num,
          selectedSeason,
          epMeta?.name || activeEpisode.title
        );
        const fullTitle = `${item.title || item.name || 'Série'} - ${formattedEpName}`;
        markWatched(epIdStr, 'series', fullTitle, true, {
          posterUrl:
            epMeta?.thumbnailUrl ||
            activeEpisode.info?.movie_image ||
            activeEpisode.info?.cover_big ||
            item.stream_icon,
          categoryName: item.category_name,
        });
      }
    } else if (streamType === 'movie') {
      const movieIdStr = String(item.stream_id || id);
      if (!autoMarkedEpisodesRef.current.has(movieIdStr) && !isWatched(movieIdStr, 'movie')) {
        autoMarkedEpisodesRef.current.add(movieIdStr);
        markWatched(movieIdStr, 'movie', item.title || item.name, true, {
          posterUrl: enrichedMetadata?.posterUrl || item.stream_icon,
          categoryName: item.category_name,
          rating: item.rating,
        });
      }
    }
  }, [
    item,
    streamType,
    activeEpisode,
    selectedSeason,
    enrichedMetadata,
    seasonEpisodesMeta,
    isWatched,
    markWatched,
    id,
  ]);

  const handlePlayerProgress = useCallback(
    ({ currentTime, duration, immediate }: { currentTime: number; duration: number; immediate?: boolean }) => {
      if (!item || streamType === 'live') return;

      if (streamType === 'movie') {
        saveProgress({
          streamId: item.stream_id,
          streamType: 'movie',
          title: item.title || item.name,
          posterUrl: enrichedMetadata?.posterUrl || item.stream_icon,
          backdropUrl: enrichedMetadata?.backdropUrl || item.stream_icon,
          categoryName: item.category_name,
          currentTime,
          duration,
        }, immediate);
      } else if (streamType === 'series' && activeEpisode) {
        saveProgress({
          streamId: item.stream_id,
          streamType: 'series',
          title: item.title || item.name,
          posterUrl: item.stream_icon,
          backdropUrl:
            enrichedMetadata?.backdropUrl ||
            currentEpMeta?.thumbnailUrl ||
            activeEpisode.info?.movie_image ||
            item.stream_icon,
          categoryName: item.category_name,
          seriesId: item.stream_id,
          seriesTitle: item.title || item.name,
          episodeId: String(activeEpisode.id),
          episodeNum: activeEpisode.episode_num,
          seasonNum: selectedSeason,
          episodeTitle: currentEpMeta?.name || activeEpisode.title,
          currentTime,
          duration,
        }, immediate);
      }

      // Marca o capítulo/filme como assistido automaticamente quando faltarem 2 minutos (<= 120s) para terminar
      const remainingSeconds = duration - currentTime;
      const isNearEnd = duration > 120 ? remainingSeconds <= 120 : (duration > 0 && currentTime >= duration * 0.9);

      if (isNearEnd) {
        markCurrentItemWatched();
      }
    },
    [
      item,
      streamType,
      activeEpisode,
      selectedSeason,
      enrichedMetadata,
      currentEpMeta,
      saveProgress,
      markCurrentItemWatched,
    ]
  );

  // Metadados técnicos calculados para o painel de status
  const displayDuration = useMemo(() => {
    if (activeTechStats.duration) return activeTechStats.duration;
    if (isSeries && activeEpisode?.info?.duration) {
      const d = activeEpisode.info.duration;
      return d.includes(':') ? d : `${d} min`;
    }
    if (isLive) return 'Ao Vivo';
    return 'Carregando...';
  }, [activeTechStats.duration, isSeries, activeEpisode?.info?.duration, isLive]);

  const offlineFileSize = activeOfflineDownload?.file_size;
  const displaySize = useMemo(() => {
    if (activeTechStats.size) return activeTechStats.size;
    if (isLive) return 'Fluxo Contínuo';
    if (offlineFileSize) {
      return formatVodSize(offlineFileSize, false);
    }
    if (resolvedVodSize && resolvedVodSize.bytes > 0) {
      return formatVodSize(resolvedVodSize.bytes, resolvedVodSize.approximate);
    }
    return 'Sob demanda';
  }, [activeTechStats.size, isLive, offlineFileSize, resolvedVodSize]);

  const displayDimensions = useMemo(() => {
    if (activeTechStats.dimensions) return activeTechStats.dimensions;
    const titleLower = (item?.title || item?.name || '').toLowerCase();
    if (titleLower.includes('4k') || titleLower.includes('uhd')) return '3840x2160 (4K)';
    if (titleLower.includes('fhd') || titleLower.includes('1080')) return '1920x1080 (1080p)';
    if (titleLower.includes('hd') || titleLower.includes('720')) return '1280x720 (720p)';
    if (titleLower.includes('sd')) return '720x480 (SD)';
    return '1920x1080 (FHD)';
  }, [activeTechStats.dimensions, item?.title, item?.name]);

  const displayCodec = useMemo(() => {
    if (activeTechStats.codec) return activeTechStats.codec;
    const titleLower = (item?.title || item?.name || '').toLowerCase();
    if (titleLower.includes('hevc') || titleLower.includes('h265') || titleLower.includes('h.265')) {
      return 'H.265 (HEVC)';
    }
    if (titleLower.includes('av1')) return 'AV1';
    return 'H.264 (AVC) / AAC';
  }, [activeTechStats.codec, item?.title, item?.name]);

  // Helper de rolagem suave para manter o player sempre visível ao trocar de episódio
  const scrollToPlayer = useCallback(() => {
    if (typeof window === 'undefined') return;
    if (playerContainerRef.current) {
      playerContainerRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    } else {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }, []);

  // Atualiza a URL do navegador com o episódio e temporada selecionados
  // usando a History API nativa, sem acionar o roteador interno do Next.js
  // (Zero requisições RSC ao servidor e sem ativar Suspense fallback).
  const updateWatchUrl = useCallback(
    (epId?: string | number, seasonNum?: string | number) => {
      if (typeof window === 'undefined') return;
      const targetUrl = getWatchUrl('series', id, epId, seasonNum);
      window.history.replaceState({ seriesId: id, epId, season: seasonNum }, '', targetUrl);
    },
    [id]
  );

  // Navegação de retorno anti-looping: watch -> info -> categoria -> raiz
  const handleBack = useCallback(() => {
    const infoUrl = getInfoUrl(streamType, currentStreamId);
    router.replace(infoUrl);
  }, [router, streamType, currentStreamId]);

  // Callbacks para troca de canal/item sem remontar o WatchView (mantém 1 única conexão ativa e preserva fullscreen)
  const handleSwitchStream = useCallback((newStream: BaseStreamItem) => {
    const nextId = String(newStream.stream_id);
    if (newStream.stream_type === streamType) {
      setItem(newStream);
      setCurrentStreamId(nextId);
      if (typeof window !== 'undefined') {
        window.history.replaceState(null, '', getWatchUrl(newStream.stream_type, nextId));
      }
      return;
    }
    setCurrentStreamId(nextId);
    router.replace(getWatchUrl(newStream.stream_type, nextId));
  }, [router, streamType]);

  const isCurrentlyInFullscreen = useCallback(() => {
    if (typeof document === 'undefined') return false;
    return Boolean(
      document.fullscreenElement ||
      (document as any).webkitFullscreenElement ||
      (document as any).mozFullScreenElement ||
      document.querySelector('.art-fullscreen') ||
      document.querySelector('.art-fullscreen-web') ||
      document.documentElement.classList.contains('art-immersive-active') ||
      document.body.classList.contains('art-immersive-active')
    );
  }, []);

  const handleSelectEpisode = useCallback(
    (ep: SeriesEpisode, shouldScroll = true) => {
      setActiveEpisode(ep);
      updateWatchUrl(ep.id, selectedSeason);
      if (shouldScroll && !isCurrentlyInFullscreen()) {
        scrollToPlayer();
      }
    },
    [selectedSeason, updateWatchUrl, scrollToPlayer, isCurrentlyInFullscreen]
  );

  // Lista de episódios sem filtro de busca para navegação sequencial entre capítulos
  const allCurrentSeasonEpisodes: SeriesEpisode[] = useMemo(() => {
    return getEpisodesForSeason(seriesInfo, selectedSeason);
  }, [seriesInfo, selectedSeason]);

  const activeEpisodeIndex = useMemo(() => {
    if (!activeEpisode || !allCurrentSeasonEpisodes.length) return -1;
    return allCurrentSeasonEpisodes.findIndex((ep) => String(ep.id) === String(activeEpisode.id));
  }, [activeEpisode, allCurrentSeasonEpisodes]);

  // Pré-carrega os banners/thumbs dos capítulos adjacentes (próximo e anterior) para transição instantânea
  useEffect(() => {
    if (!isSeries || activeEpisodeIndex < 0 || typeof window === 'undefined') return;
    const candidates = [
      allCurrentSeasonEpisodes[activeEpisodeIndex + 1],
      allCurrentSeasonEpisodes[activeEpisodeIndex - 1],
    ].filter(Boolean);

    for (const ep of candidates) {
      const epMeta = seasonEpisodesMeta[Number(ep.episode_num)];
      const thumb =
        epMeta?.thumbnailUrl ||
        ep.info?.movie_image ||
        ep.info?.cover_big ||
        enrichedMetadata?.backdropUrl ||
        item?.stream_icon;
      if (thumb) {
        const img = new window.Image();
        img.src = thumb;
      }
    }
  }, [isSeries, activeEpisodeIndex, allCurrentSeasonEpisodes, seasonEpisodesMeta, enrichedMetadata?.backdropUrl, item?.stream_icon]);

  const currentSeasonIndex = useMemo(() => {
    return seasonList.findIndex((s) => String(s.season_number) === String(selectedSeason));
  }, [seasonList, selectedSeason]);

  const canGoPrev = useMemo(() => {
    if (isSeries) {
      if (activeEpisodeIndex > 0) return true;
      if (currentSeasonIndex > 0) {
        const prevSeasonNum = String(seasonList[currentSeasonIndex - 1].season_number);
        const prevEps = getEpisodesForSeason(seriesInfo, prevSeasonNum);
        return prevEps.length > 0;
      }
      return false;
    }
    if (filteredRelated.length > 1) {
      const idx = filteredRelated.findIndex((i) => String(i.stream_id) === String(currentStreamId));
      return idx > 0;
    }
    return false;
  }, [isSeries, activeEpisodeIndex, currentSeasonIndex, seasonList, seriesInfo, filteredRelated, currentStreamId]);

  const canGoNext = useMemo(() => {
    if (isSeries) {
      if (activeEpisodeIndex >= 0 && activeEpisodeIndex < allCurrentSeasonEpisodes.length - 1) return true;
      if (currentSeasonIndex >= 0 && currentSeasonIndex < seasonList.length - 1) {
        const nextSeasonNum = String(seasonList[currentSeasonIndex + 1].season_number);
        const nextEps = getEpisodesForSeason(seriesInfo, nextSeasonNum);
        return nextEps.length > 0;
      }
      return false;
    }
    if (filteredRelated.length > 1) {
      const idx = filteredRelated.findIndex((i) => String(i.stream_id) === String(currentStreamId));
      return idx >= 0 && idx < filteredRelated.length - 1;
    }
    return false;
  }, [isSeries, activeEpisodeIndex, allCurrentSeasonEpisodes.length, currentSeasonIndex, seasonList, seriesInfo, filteredRelated, currentStreamId]);

  const handlePrevChapter = useCallback(async () => {
    if (isSeries) {
      if (activeEpisodeIndex > 0) {
        await handleSelectEpisode(allCurrentSeasonEpisodes[activeEpisodeIndex - 1], !isCurrentlyInFullscreen());
      } else if (currentSeasonIndex > 0) {
        const prevSeason = seasonList[currentSeasonIndex - 1];
        const prevSeasonNum = String(prevSeason.season_number);
        const prevEps = getEpisodesForSeason(seriesInfo, prevSeasonNum);
        if (prevEps.length > 0) {
          const lastEp = prevEps[prevEps.length - 1];
          setSelectedSeason(prevSeasonNum);
          await handleSelectEpisode(lastEp, !isCurrentlyInFullscreen());
        }
      }
      return;
    }

    if (filteredRelated.length > 1) {
      const idx = filteredRelated.findIndex((i) => String(i.stream_id) === String(currentStreamId));
      if (idx > 0) {
        handleSwitchStream(filteredRelated[idx - 1]);
      }
    }
  }, [isSeries, activeEpisodeIndex, currentSeasonIndex, allCurrentSeasonEpisodes, handleSelectEpisode, seasonList, seriesInfo, isCurrentlyInFullscreen, filteredRelated, currentStreamId, handleSwitchStream]);

  const handleNextChapter = useCallback(async () => {
    if (isSeries) {
      markCurrentItemWatched();
      if (activeEpisodeIndex >= 0 && activeEpisodeIndex < allCurrentSeasonEpisodes.length - 1) {
        await handleSelectEpisode(allCurrentSeasonEpisodes[activeEpisodeIndex + 1], !isCurrentlyInFullscreen());
      } else if (currentSeasonIndex >= 0 && currentSeasonIndex < seasonList.length - 1) {
        const nextSeason = seasonList[currentSeasonIndex + 1];
        const nextSeasonNum = String(nextSeason.season_number);
        const nextEps = getEpisodesForSeason(seriesInfo, nextSeasonNum);
        if (nextEps.length > 0) {
          const firstEp = nextEps[0];
          setSelectedSeason(nextSeasonNum);
          await handleSelectEpisode(firstEp, !isCurrentlyInFullscreen());
        }
      }
      return;
    }

    if (filteredRelated.length > 1) {
      const idx = filteredRelated.findIndex((i) => String(i.stream_id) === String(currentStreamId));
      if (idx >= 0 && idx < filteredRelated.length - 1) {
        if (isMovie) {
          markCurrentItemWatched();
        }
        handleSwitchStream(filteredRelated[idx + 1]);
      }
    }
  }, [isSeries, isMovie, markCurrentItemWatched, activeEpisodeIndex, allCurrentSeasonEpisodes, handleSelectEpisode, currentSeasonIndex, seasonList, seriesInfo, isCurrentlyInFullscreen, filteredRelated, currentStreamId, handleSwitchStream]);

  // Gerenciadores de download offline idênticos à página info (capítulos e títulos)
  const handleToggleEpisodeDownload = async (ep: SeriesEpisode, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const currentStreamId = item?.stream_id || id;
    if (!currentStreamId) return;
    const epId = buildDownloadId('series', currentStreamId, selectedSeason, ep.episode_num ?? ep.id);

    if (isDownloaded('series', currentStreamId, selectedSeason, ep.episode_num, ep.id)) {
      if (confirm(`Deseja excluir o episódio ${ep.episode_num} da memória do celular?`)) {
        await deleteOfflineItem('series', currentStreamId, selectedSeason, ep.episode_num, ep.id);
      }
      return;
    }

    if (!config?.server_url) {
      alert('Configuração de IPTV não encontrada.');
      return;
    }

    setDownloadingIds((prev) => ({ ...prev, [epId]: true }));
    try {
      const resolvedHost = getEffectiveStreamHost(config.server_url, resolvedStreamHost);
      const ext = (ep.container_extension || 'mp4').replace(/^\./, '').trim() || 'mp4';
      const streamUrl = `${resolvedHost}/series/${config.username}/${config.password}/${ep.id}.${ext}`;
      const epMeta = seasonEpisodesMeta[Number(ep.episode_num)];
      const formattedEpName = formatEpisodeTitle(ep.episode_num, selectedSeason, epMeta?.name || ep.title);
      await downloadVideoForOffline(
        {
          stream_id: String(currentStreamId),
          stream_type: 'series',
          title: `${item?.title || item?.name || 'Série'} - ${formattedEpName}`,
          series_title: item?.title || item?.name,
          poster_url: epMeta?.thumbnailUrl || ep.info?.movie_image || item?.stream_icon,
          backdrop_url: enrichedMetadata?.backdropUrl || item?.stream_icon,
          thumbnail_url: epMeta?.thumbnailUrl || ep.info?.movie_image,
          container_extension: ep.container_extension || 'mp4',
          season_num: Number(selectedSeason),
          episode_num: Number(ep.episode_num),
          episode_id: ep.id,
          overview: epMeta?.overview || ep.info?.plot || enrichedMetadata?.overview || '',
          plot: epMeta?.overview || ep.info?.plot || enrichedMetadata?.overview || '',
          rating: epMeta?.rating !== undefined ? epMeta.rating : (enrichedMetadata?.rating || item?.rating),
          genre: genresList.join(', ') || item?.category_name,
          episode_title: epMeta?.name || ep.title,
          release_date: epMeta?.airDate ? epMeta.airDate.split('-').reverse().join('/') : enrichedMetadata?.releaseDate,
          year: enrichedMetadata?.year || (item as any)?.year,
          duration: displayDuration || techVideoStats.duration,
          dimensions: displayDimensions || techVideoStats.dimensions,
          codec: displayCodec || techVideoStats.codec,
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

  const handleToggleRelatedMovieDownload = async (channel: BaseStreamItem, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const downId = buildDownloadId('movie', channel.stream_id);
    if (isDownloaded('movie', channel.stream_id)) {
      if (confirm(`Deseja excluir o filme "${channel.title || channel.name}" da memória do celular?`)) {
        await deleteOfflineItem('movie', channel.stream_id);
      }
      return;
    }
    if (!config?.server_url) {
      alert('Configuração de IPTV não encontrada.');
      return;
    }
    setDownloadingIds((prev) => ({ ...prev, [downId]: true }));
    try {
      const resolvedHost = getEffectiveStreamHost(config.server_url, resolvedStreamHost);
      const ext = (channel.container_extension || 'mp4').replace(/^\./, '').trim() || 'mp4';
      const streamUrl = `${resolvedHost}/movie/${config.username}/${config.password}/${channel.stream_id}.${ext}`;
      await downloadVideoForOffline(
        {
          stream_id: channel.stream_id,
          stream_type: 'movie',
          title: channel.title || channel.name,
          poster_url: channel.stream_icon,
          container_extension: channel.container_extension || 'mp4',
          rating: channel.rating,
          genre: channel.category_name,
        },
        streamUrl
      );
      await refreshDownloads();
    } catch (err: any) {
      alert(err.message || 'Erro ao baixar filme.');
    } finally {
      setDownloadingIds((prev) => ({ ...prev, [downId]: false }));
    }
  };

  // =========================================================================
  // 3. RETORNOS CONDICIONAIS DE RENDERIZAÇÃO (SEGUROS - APÓS TODOS OS HOOKS)
  // =========================================================================
  if (loading) {
    return (
      <div className="min-h-[80vh] flex flex-col items-center justify-center gap-3">
        <div className="w-10 h-10 border-4 border-violet-500 border-t-transparent rounded-full animate-spin" />
        <p className="text-xs text-neutral-400 font-medium">Carregando player de transmissão...</p>
      </div>
    );
  }

  if (!config && !resolvedLocalPlayableUrl) {
    return (
      <div className="max-w-md mx-auto px-4 py-20 text-center space-y-4">
        <h2 className="text-xl font-bold text-white">Configuração IPTV Não Encontrada</h2>
        <p className="text-xs text-neutral-400">
          Certifique-se de sincronizar sua lista IPTV na página inicial para carregar usuário e senha.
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

  if (!item && !seriesInfo && !resolvedLocalPlayableUrl) {
    return (
      <div className="max-w-md mx-auto px-4 py-20 text-center space-y-4">
        <h2 className="text-xl font-bold text-white">Canal ou Série Indisponível</h2>
        <p className="text-xs text-neutral-400">
          O conteúdo solicitado não foi encontrado no servidor IPTV.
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

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4 sm:py-6 space-y-6 sm:space-y-8 overflow-x-hidden w-full">
      {/* 1. Barra Superior com Navegação e Ações */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/5 pb-4 w-full min-w-0">
        <div className="flex items-center gap-3 min-w-0">
          <button
            onClick={handleBack}
            className="p-2 rounded-xl bg-white/5 hover:bg-white/10 text-neutral-300 hover:text-white border border-white/10 transition cursor-pointer shrink-0"
            title="Voltar para a página de detalhes"
          >
            <ArrowLeft className="w-4 h-4" />
          </button>

          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 min-w-0">
            <span className="px-2 py-0.5 rounded text-[10px] font-bold uppercase bg-violet-600/30 text-violet-300 border border-violet-500/30 shrink-0">
              {isLive ? 'Ao Vivo' : isMovie ? 'Filme' : 'Série'}
            </span>
            <span className="text-xs text-neutral-400 font-medium truncate max-w-[140px] sm:max-w-none">
              {item?.category_name || 'Geral'}
            </span>
            {isSeries && activeEpisode && (
              <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-white/10 text-neutral-300 shrink-0">
                T{selectedSeason} • EP {activeEpisode.episode_num}
              </span>
            )}
          </div>
        </div>

        {/* Ações Rápidas: Info, Favorito, Assistido */}
        <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap shrink-0">
          <Link
            href={getInfoUrl(streamType, currentStreamId)}
            className="px-3 py-1.5 sm:px-3.5 sm:py-2 rounded-xl bg-white/5 hover:bg-white/10 text-neutral-300 text-xs font-semibold border border-white/10 flex items-center gap-1.5 transition"
          >
            <Info className="w-3.5 h-3.5" />
            <span>Ver Resumo</span>
          </Link>

          <button
            onClick={() => {
              if (item) {
                if (favorited) {
                  removeFavorite(item.stream_id, streamType);
                } else {
                  addFavorite({
                    streamId: item.stream_id,
                    streamType,
                    title: item.title || item.name,
                    posterUrl: item.stream_icon,
                    categoryName: item.category_name,
                    rating: item.rating,
                  });
                }
              }
            }}
            className={`px-3 py-1.5 sm:px-3.5 sm:py-2 rounded-xl border text-xs font-semibold transition flex items-center gap-1.5 cursor-pointer ${
              favorited
                ? 'bg-rose-500/15 border-rose-500/30 text-rose-300'
                : 'bg-white/5 border-white/10 text-neutral-300 hover:bg-white/10'
            }`}
          >
            <Heart className={`w-3.5 h-3.5 ${favorited ? 'fill-rose-500 text-rose-500' : ''}`} />
            <span>{favorited ? 'Favoritado' : 'Favoritar'}</span>
          </button>

          <button
            onClick={() => {
              if (watched) {
                if (isSeries && activeEpisode) {
                  autoMarkedEpisodesRef.current.delete(String(activeEpisode.id));
                  removeWatched(String(activeEpisode.id), 'series');
                } else {
                  const targetId = item?.stream_id || id;
                  autoMarkedEpisodesRef.current.delete(String(targetId));
                  removeWatched(targetId, streamType);
                }
              } else {
                if (isSeries && activeEpisode) {
                  const epMeta = seasonEpisodesMeta[Number(activeEpisode.episode_num)];
                  const formattedEpName = formatEpisodeTitle(
                    activeEpisode.episode_num,
                    selectedSeason,
                    epMeta?.name || activeEpisode.title
                  );
                  const fullTitle = `${item?.title || item?.name || 'Série'} - ${formattedEpName}`;
                  markWatched(String(activeEpisode.id), 'series', fullTitle, true, {
                    posterUrl:
                      epMeta?.thumbnailUrl ||
                      activeEpisode.info?.movie_image ||
                      activeEpisode.info?.cover_big ||
                      item?.stream_icon,
                    categoryName: item?.category_name,
                  });
                } else {
                  const targetId = item?.stream_id || id;
                  const mainTitle = item?.title || item?.name || playerTitle;
                  markWatched(targetId, streamType, mainTitle, true, {
                    posterUrl: item?.stream_icon,
                    categoryName: item?.category_name,
                    rating: item?.rating,
                  });
                }
              }
            }}
            className={`px-3 py-1.5 sm:px-3.5 sm:py-2 rounded-xl border text-xs font-semibold transition flex items-center gap-1.5 cursor-pointer ${
              watched
                ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                : 'bg-white/5 border-white/10 text-neutral-300 hover:bg-white/10'
            }`}
          >
            <CheckCircle2 className={`w-3.5 h-3.5 ${watched ? 'fill-emerald-500/20 text-emerald-400' : ''}`} />
            <span>{watched ? 'Concluído' : 'Marcar Concluído'}</span>
          </button>
        </div>
      </div>

      {/* 2. Grid Principal: Player Central + Coluna Lateral Dinâmica */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 w-full min-w-0 lg:items-start">
        {/* Lado Esquerdo: Player de Vídeo Cinema + Controles de Capítulos na mesma primeira div */}
        <div className="lg:col-span-8 xl:col-span-8 flex flex-col gap-3 min-w-0 self-start">
          <div
            ref={playerContainerRef}
            className="aspect-video w-full rounded-2xl sm:rounded-3xl overflow-hidden bg-black border border-white/10 shadow-2xl relative"
          >
            {isSeries && loadingSeries && !activeEpisode ? (
              <div className="w-full h-full flex flex-col items-center justify-center gap-3 bg-neutral-950">
                <div className="w-10 h-10 border-4 border-violet-500 border-t-transparent rounded-full animate-spin" />
                <p className="text-xs text-neutral-400 font-medium">Carregando episódios da série...</p>
              </div>
            ) : isSeries && seriesError && !activeEpisode ? (
              <div className="w-full h-full flex flex-col items-center justify-center gap-3 p-6 text-center bg-neutral-950">
                <AlertCircle className="w-10 h-10 text-rose-400" />
                <p className="text-xs sm:text-sm text-neutral-200 max-w-md font-medium">{seriesError}</p>
                <button
                  onClick={() => setSeriesRetryNonce((n) => n + 1)}
                  className="px-4 py-2 rounded-xl bg-violet-600 hover:bg-violet-500 text-white text-xs font-bold flex items-center gap-2 transition cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Tentar Novamente
                </button>
              </div>
            ) : effectivePlayUrl ? (
              <VideoPlayer
                streamUrl={effectivePlayUrl}
                fallbackStreamUrls={isCurrentDownloaded ? undefined : fallbackStreamUrls}
                title={playerTitle}
                streamId={currentActiveId}
                streamType={streamType}
                posterUrl={playerPoster}
                autoPlay={true}
                initialTime={initialTime}
                skipTimes={skipTimes}
                onProgress={handlePlayerProgress}
                onMarkWatched={markCurrentItemWatched}
                onVideoInfo={handlePlayerVideoInfo}
                hasPrevEpisode={canGoPrev}
                onPrevEpisode={canGoPrev ? handlePrevChapter : undefined}
                prevEpisodeLabel={isLive ? 'Canal Anterior' : isMovie ? 'Filme Anterior' : 'Capítulo Anterior'}
                hasNextEpisode={canGoNext}
                onNextEpisode={canGoNext ? handleNextChapter : undefined}
                nextEpisodeLabel={isLive ? 'Próximo Canal' : isMovie ? 'Próximo Filme' : 'Próximo Capítulo'}
              />
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center gap-2 text-neutral-400">
                <Play className="w-10 h-10 text-neutral-600" />
                <p className="text-xs">Selecione um capítulo na lista para reproduzir</p>
              </div>
            )}
          </div>

          {/* Informações do Vídeo / Capítulo Selecionado (Diretamente abaixo do player, sem background e sem border) */}
          <div className="pt-2 pb-1 space-y-2.5 w-full min-w-0">
            {/* Especificações Técnicas: Duração, Tamanho, Dimensões e Codec (Div sem bordas e sem fundo, somente os elementos) */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-neutral-300 text-[11px] w-full">
              <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                {isOfflineMode && (
                  <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 font-semibold">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Modo Offline (Armazenamento Local)</span>
                  </div>
                )}

                {/* Duração */}
                <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-white/5 border border-white/5">
                  <Clock className="w-3.5 h-3.5 text-violet-400 shrink-0" />
                  <span className="text-neutral-400">Duração:</span>
                  <span className="font-bold text-white">{displayDuration}</span>
                </div>

                {/* Tamanho */}
                <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-white/5 border border-white/5">
                  <HardDrive className="w-3.5 h-3.5 text-violet-400 shrink-0" />
                  <span className="text-neutral-400">Tamanho:</span>
                  <span className="font-bold text-white">{displaySize}</span>
                </div>

                {/* Dimensões */}
                <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-white/5 border border-white/5">
                  <Monitor className="w-3.5 h-3.5 text-violet-400 shrink-0" />
                  <span className="text-neutral-400">Dimensões:</span>
                  <span className="font-bold text-white font-mono">{displayDimensions}</span>
                </div>

                {/* Codec */}
                <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-white/5 border border-white/5">
                  <Cpu className="w-3.5 h-3.5 text-violet-400 shrink-0" />
                  <span className="text-neutral-400">Codec:</span>
                  <span className="font-bold text-white">{displayCodec}</span>
                </div>
              </div>

              {/* Ação de Download Offline no Mobile / APK */}
              {!isLive && isNative && (streamUrl || resolvedLocalPlayableUrl) && (() => {
                const epNum = activeEpisode?.episode_num !== undefined ? Number(activeEpisode.episode_num) : undefined;
                const epId = activeEpisode?.id;
                const sNum = selectedSeason ? Number(selectedSeason) : undefined;
                const seriesOrMovieId = String(item?.stream_id || id);
                const downId = activeOfflineDownload?.id || buildDownloadId(
                  streamType === 'series' ? 'series' : 'movie',
                  seriesOrMovieId,
                  sNum,
                  epNum ?? epId
                );
                const currentProgress = getProgress(downId);
                const isCurrentlyDownloading = isDownloading(downId) || !!downloadingIds[downId] || !!currentProgress;

                return (
                  <button
                    onClick={async () => {
                      if (isCurrentlyDownloading) return;

                      if (isCurrentDownloaded) {
                        if (confirm('Deseja excluir este vídeo baixado para liberar espaço no celular?')) {
                          await deleteOfflineItem(
                            streamType === 'series' ? 'series' : 'movie',
                            seriesOrMovieId,
                            sNum,
                            epNum,
                            epId
                          );
                        }
                        return;
                      }

                      if (!streamUrl) return;
                      setDownloadingIds((prev) => ({ ...prev, [downId]: true }));
                      try {
                        await downloadVideoForOffline(
                          {
                            stream_id: seriesOrMovieId,
                            stream_type: streamType === 'series' ? 'series' : 'movie',
                            title: playerTitle,
                            series_title: item?.title || item?.name,
                            poster_url: playerPoster,
                            backdrop_url: enrichedMetadata?.backdropUrl || item?.stream_icon,
                            thumbnail_url: currentEpMeta?.thumbnailUrl || activeEpisode?.info?.movie_image,
                            container_extension: item?.container_extension,
                            season_num: sNum,
                            episode_num: epNum,
                            episode_id: epId,
                            overview: currentEpMeta?.overview || activeEpisode?.info?.plot || enrichedMetadata?.overview || '',
                            plot: currentEpMeta?.overview || activeEpisode?.info?.plot || enrichedMetadata?.overview || '',
                            rating: currentEpMeta?.rating !== undefined ? currentEpMeta.rating : (enrichedMetadata?.rating || item?.rating),
                            genre: genresList.join(', ') || item?.category_name,
                            episode_title: currentEpMeta?.name || activeEpisode?.title,
                            release_date: currentEpAirDate || enrichedMetadata?.releaseDate,
                            year: enrichedMetadata?.year || (item as any)?.year,
                            duration: displayDuration || techVideoStats.duration,
                            dimensions: displayDimensions || techVideoStats.dimensions,
                            codec: displayCodec || techVideoStats.codec,
                          },
                          streamUrl
                        );
                        await refreshDownloads();
                        setDownloadDone(true);
                        setTimeout(() => setDownloadDone(false), 5000);
                      } catch (e: any) {
                        alert(e.message || 'Erro ao realizar download.');
                      } finally {
                        setDownloadingIds((prev) => ({ ...prev, [downId]: false }));
                      }
                    }}
                    disabled={isCurrentlyDownloading}
                    className={`px-2.5 py-1 rounded-xl border text-[11px] font-semibold transition flex items-center gap-1.5 cursor-pointer shrink-0 ${
                      isCurrentDownloaded
                        ? 'bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border-rose-500/30'
                        : isCurrentlyDownloading
                        ? 'bg-violet-600/30 text-violet-300 border-violet-500/50'
                        : downloadDone
                        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30'
                        : 'bg-violet-600/20 hover:bg-violet-600/30 text-violet-300 border-violet-500/30'
                    }`}
                    title={
                      isCurrentDownloaded
                        ? 'Excluir da memória do celular para liberar espaço'
                        : isCurrentlyDownloading
                        ? `Baixando (${currentProgress?.percentage ?? 0}%)`
                        : 'Salvar na memória do celular para assistir offline'
                    }
                  >
                    {isCurrentlyDownloading ? (
                      <>
                        <div className="w-3 h-3 border-2 border-violet-400 border-t-transparent rounded-full animate-spin" />
                        <span>Baixando ({currentProgress?.percentage ?? 0}%)...</span>
                      </>
                    ) : isCurrentDownloaded ? (
                      <>
                        <Trash2 className="w-3.5 h-3.5 text-rose-400" />
                        <span>Excluir do Celular</span>
                      </>
                    ) : downloadDone ? (
                      <>
                        <Check className="w-3.5 h-3.5 text-emerald-400" />
                        <span>Baixado Offline</span>
                      </>
                    ) : (
                      <>
                        <Download className="w-3.5 h-3.5" />
                        <span>Baixar Offline</span>
                      </>
                    )}
                  </button>
                );
              })()}
            </div>

            {/* Título do Vídeo / Episódio Selecionado */}
            <h1 className="text-base sm:text-xl font-bold text-white tracking-tight break-words pt-0.5">
              {playerTitle}
            </h1>

            {/* Sinopse do Capítulo ou da Obra */}
            <p className="text-xs sm:text-sm text-neutral-300 leading-relaxed max-w-4xl break-words">
              {currentEpMeta?.overview ||
                activeEpisode?.info?.plot ||
                enrichedMetadata?.overview ||
                seriesInfo?.info?.plot ||
                'Aproveite a reprodução fluida direta dos servidores CDN com navegação rápida de episódios.'}
            </p>
          </div>
        </div>


        {/* Lado Direito: Segunda Div com altura relativa ao player de video na primeira div (sem h-full) */}
        <div
          className="lg:col-span-4 xl:col-span-4 min-w-0 w-full p-3 sm:p-3.5 rounded-2xl bg-[#13141b] border border-white/10 shadow-xl flex flex-col max-h-[500px] lg:max-h overflow-hidden self-start"
          style={{
            height: isDesktop && playerHeight ? `${playerHeight}px` : undefined,
            maxHeight: isDesktop && playerHeight ? `${playerHeight}px` : undefined,
          }}
        >
            {/* ======================================================== */}
            {/* CENÁRIO 1: SÉRIES (Capítulos com Seletor de Temporada)     */}
            {/* ======================================================== */}
            {isSeries ? (
              <div className="flex flex-col flex-1 min-h-0 space-y-2.5">
                {/* Cabeçalho de Séries */}
                <div className="flex items-center justify-between border-b border-white/5 pb-2.5">
                  <div className="flex items-center gap-2">
                    <Layers className="w-4 h-4 text-violet-400" />
                    <h3 className="text-xs font-bold text-white uppercase tracking-wider">
                      Capítulos
                    </h3>
                  </div>
                  <span className="text-[11px] font-semibold text-neutral-400">
                    {currentSeasonEpisodes.length} eps
                  </span>
                </div>

                {/* Seletor / Dropdown de Temporada */}
                <div className="relative">
                  <button
                    onClick={() => setIsSeasonDropdownOpen(!isSeasonDropdownOpen)}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-white/5 hover:bg-white/10 text-white text-xs font-bold border border-white/10 flex items-center justify-between transition cursor-pointer"
                  >
                    <div className="flex items-center gap-2 truncate">
                      <span className="w-2 h-2 rounded-full bg-violet-400 shrink-0" />
                      <span className="truncate">
                        {activeSeasonData?.name || `Temporada ${selectedSeason}`}
                      </span>
                    </div>
                    <ChevronDown
                      className={`w-4 h-4 text-neutral-400 transition-transform duration-200 ${
                        isSeasonDropdownOpen ? 'rotate-180 text-violet-400' : ''
                      }`}
                    />
                  </button>

                  {/* Menu Dropdown de Temporadas */}
                  {isSeasonDropdownOpen && (
                    <div className="absolute top-full left-0 right-0 mt-1.5 z-30 bg-[#181924] border border-white/10 rounded-xl shadow-2xl p-1 max-h-48 overflow-y-auto space-y-1">
                      {seasonList.map((season) => {
                        const isCurrent = String(season.season_number) === String(selectedSeason);
                        return (
                          <button
                            key={`season_opt_${season.season_number}`}
                            onClick={() => {
                              const newSeason = String(season.season_number);
                              setSelectedSeason(newSeason);
                              setIsSeasonDropdownOpen(false);
                              const seasonEps = getEpisodesForSeason(seriesInfo, newSeason);
                              if (seasonEps.length > 0) {
                                const firstEp = seasonEps[0];
                                setActiveEpisode(firstEp);
                                updateWatchUrl(firstEp.id, newSeason);
                                scrollToPlayer();
                              }
                            }}
                            className={`w-full px-3 py-2 rounded-lg text-xs font-semibold flex items-center justify-between text-left transition cursor-pointer ${
                              isCurrent
                                ? 'bg-violet-600 text-white shadow-md'
                                : 'text-neutral-300 hover:bg-white/5 hover:text-white'
                            }`}
                          >
                            <span>{season.name || `Temporada ${season.season_number}`}</span>
                            {season.episode_count ? (
                              <span
                                className={`text-[10px] px-1.5 py-0.5 rounded ${
                                  isCurrent ? 'bg-violet-800 text-violet-200' : 'bg-white/5 text-neutral-400'
                                }`}
                              >
                                {season.episode_count} eps
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Filtro Rápido de Episódios */}
                {seasonList.length > 0 && (
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      placeholder="Filtrar episódios..."
                      value={episodeSearch}
                      onChange={(e) => setEpisodeSearch(e.target.value)}
                      className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-neutral-900 border border-white/5 text-xs text-white placeholder-neutral-500 focus:outline-none focus:border-violet-500"
                    />
                  </div>
                )}

                {/* Lista de Capítulos / Episódios estilo Miruro */}
                <div className="flex-1 min-h-0 overflow-y-auto space-y-1.5 pr-1 divide-y divide-white/[0.03]">
                  {loadingSeries && !activeEpisode ? (
                    <div className="py-12 flex flex-col items-center justify-center gap-2">
                      <div className="w-6 h-6 border-2 border-violet-500 border-t-transparent rounded-full animate-spin" />
                      <span className="text-[11px] text-neutral-400">Carregando episódios...</span>
                    </div>
                  ) : seriesError && !activeEpisode ? (
                    <div className="py-8 px-3 flex flex-col items-center justify-center gap-2.5 text-center">
                      <AlertCircle className="w-6 h-6 text-rose-400" />
                      <span className="text-xs text-neutral-300 leading-relaxed">{seriesError}</span>
                      <button
                        onClick={() => setSeriesRetryNonce((n) => n + 1)}
                        className="px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 text-white text-[11px] font-bold flex items-center gap-1.5 transition cursor-pointer"
                      >
                        <RefreshCw className="w-3 h-3" />
                        Recarregar Capítulos
                      </button>
                    </div>
                  ) : currentSeasonEpisodes.length === 0 ? (
                    <div className="py-10 text-center text-xs text-neutral-500">
                      Nenhum episódio encontrado para esta temporada.
                    </div>
                  ) : (
                    currentSeasonEpisodes.map((ep) => {
                      const isCurrent = activeEpisode && String(activeEpisode.id) === String(ep.id);
                      const isEpWatched = isWatched(String(ep.id), 'series');
                      const epMeta = seasonEpisodesMeta[Number(ep.episode_num)];
                      const formattedEpTitle = formatEpisodeTitle(
                        ep.episode_num,
                        selectedSeason,
                        epMeta?.name || ep.title
                      );
                      const epThumb =
                        epMeta?.thumbnailUrl || ep.info?.movie_image || ep.info?.cover_big;
                      const formattedDate = epMeta?.airDate
                        ? epMeta.airDate.split('-').reverse().join('/')
                        : null;

                      return (
                        <div
                          key={`ep_${ep.id}`}
                          onClick={() => handleSelectEpisode(ep)}
                          className={`p-1.5 sm:p-2 rounded-xl flex items-center gap-2.5 cursor-pointer transition group shrink-0 ${
                            isCurrent
                              ? 'bg-violet-600/20 border border-violet-500/40 text-violet-200 shadow-md'
                              : 'hover:bg-white/5 text-neutral-300 hover:text-white'
                          }`}
                        >
                          {/* Miniatura do Episódio com Badge de Número */}
                          <div className="w-12 h-9 rounded-lg bg-black overflow-hidden shrink-0 flex items-center justify-center border border-white/5 relative">
                            <ImageWithFallback
                              src={epThumb}
                              alt={formattedEpTitle}
                              isSmallThumb={true}
                            />

                            <span className="absolute bottom-0.5 right-0.5 px-1 py-0.2 text-[9px] font-bold rounded bg-black/80 text-white z-10">
                              E{ep.episode_num}
                            </span>
                          </div>

                          {/* Detalhes do Capítulo */}
                          <div className="flex-1 truncate">
                            <div className="flex items-center gap-1.5">
                              <p className={`text-xs font-semibold truncate ${isCurrent ? 'text-violet-300' : 'group-hover:text-violet-400'}`}>
                                {formattedEpTitle}
                              </p>
                            </div>
                            <div className="flex items-center gap-2 text-[10px] text-neutral-500 mt-0.5">
                              {formattedDate && (
                                <span className="text-neutral-400">{formattedDate}</span>
                              )}
                              {ep.info?.duration && (
                                <span className="flex items-center gap-1">
                                  <Clock className="w-2.5 h-2.5" />
                                  {ep.info.duration}
                                </span>
                              )}
                              <span>•</span>
                              <span>{ep.container_extension || 'mp4'}</span>
                            </div>
                          </div>

                          {/* Indicadores de Status (Download Offline e Assistido) */}
                          <div className="flex items-center gap-1.5 shrink-0">
                            {/* Botão de Download do Episódio (No APK / App Nativo) */}
                            {isNative && (() => {
                              const epDownloadId = buildDownloadId('series', item?.stream_id || id, selectedSeason, ep.episode_num ?? ep.id);
                              const isEpDownloaded = isDownloaded('series', item?.stream_id || id, selectedSeason, ep.episode_num, ep.id);
                              const epProgress = getProgress(epDownloadId);
                              const isEpDownloading = isDownloading(epDownloadId) || !!downloadingIds[epDownloadId] || !!epProgress;

                              return (
                                <button
                                  type="button"
                                  onClick={(e) => handleToggleEpisodeDownload(ep, e)}
                                  disabled={isEpDownloading}
                                  className={`p-1.5 rounded-lg border transition-all cursor-pointer flex items-center justify-center shadow-md min-w-[28px] ${
                                    isEpDownloaded
                                      ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40 hover:bg-rose-500/25 hover:border-rose-500/40 hover:text-rose-300'
                                      : isEpDownloading
                                      ? 'bg-violet-600/30 text-violet-300 border-violet-500/50 px-2'
                                      : 'bg-white/5 text-neutral-400 border-white/5 hover:text-white hover:border-violet-500/40 hover:bg-white/10'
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

                            {/* Botão de Marcar como Assistido */}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                if (isEpWatched) {
                                  removeWatched(String(ep.id), 'series');
                                } else {
                                  markWatched(String(ep.id), 'series', formattedEpTitle, true);
                                }
                              }}
                              className={`p-1.5 rounded-lg border transition-all cursor-pointer flex items-center justify-center ${
                                isEpWatched
                                  ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40 hover:bg-emerald-500/30'
                                  : 'bg-white/5 text-neutral-400 border-white/5 hover:text-white hover:border-violet-500/40 hover:bg-white/10'
                              }`}
                              title={isEpWatched ? 'Marcar como não assistido' : 'Marcar como assistido'}
                              aria-label={isEpWatched ? 'Marcar como não assistido' : 'Marcar como assistido'}
                            >
                              <Eye className={`w-3.5 h-3.5 ${isEpWatched ? 'text-emerald-400' : ''}`} />
                            </button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            ) : (
              /* ======================================================== */
              /* CENÁRIO 2: AO VIVO / FILMES (Sem Capítulos, Mesma Categoria)*/
              /* ======================================================== */
              <div className="flex flex-col flex-1 min-h-0 space-y-2.5">
                {/* Cabeçalho */}
                <div className="flex items-center justify-between border-b border-white/5 pb-2.5">
                  <div className="flex items-center gap-2">
                    {isLive ? (
                      <Tv className="w-4 h-4 text-violet-400" />
                    ) : (
                      <Film className="w-4 h-4 text-violet-400" />
                    )}
                    <h3 className="text-xs font-bold text-white uppercase tracking-wider">
                      {isLive ? 'Outros Canais' : 'Filmes da Categoria'}
                    </h3>
                  </div>
                  <span className="text-[11px] font-semibold text-neutral-400">
                    {filteredRelated.length} itens
                  </span>
                </div>

                {/* Filtro de Canais / Filmes */}
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    placeholder={isLive ? 'Buscar canal...' : 'Buscar filme...'}
                    value={channelSearch}
                    onChange={(e) => setChannelSearch(e.target.value)}
                    className="w-full pl-8 pr-3 py-1.5 rounded-lg bg-neutral-900 border border-white/5 text-xs text-white placeholder-neutral-500 focus:outline-none focus:border-violet-500"
                  />
                </div>

                {/* Lista de Canais / Filmes (renderização paginada para evitar travar WebView em categorias grandes) */}
                <div className="flex-1 min-h-0 overflow-y-auto space-y-1.5 pr-1 divide-y divide-white/[0.03]">
                  {filteredRelated.length === 0 ? (
                    <div className="py-10 text-center text-xs text-neutral-500">
                      Nenhum item encontrado nesta categoria.
                    </div>
                  ) : (
                    <>
                      {filteredRelated.slice(0, visibleRelatedLimit).map((channel) => {
                        const isCurrent = channel.stream_id === item?.stream_id;
                        const isItemWatched = isWatched(channel.stream_id, streamType);

                        return (
                          <div
                            key={`side_${channel.id || channel.stream_id}`}
                            onClick={() => handleSwitchStream(channel)}
                            className={`p-1.5 sm:p-2 rounded-xl flex items-center gap-2.5 cursor-pointer transition group shrink-0 ${
                              isCurrent
                                ? 'bg-violet-600/20 border border-violet-500/40 text-violet-200 shadow-md'
                                : 'hover:bg-white/5 text-neutral-300 hover:text-white'
                            }`}
                          >
                            <div className="w-9 h-9 rounded-lg bg-black overflow-hidden shrink-0 flex items-center justify-center border border-white/5 relative">
                              <ImageWithFallback
                                src={channel.stream_icon}
                                alt={channel.title || channel.name}
                                isSmallThumb={true}
                              />
                            </div>

                            <div className="flex-1 truncate">
                              <p className={`text-xs font-semibold truncate ${isCurrent ? 'text-violet-300' : 'group-hover:text-violet-400'}`}>
                                {channel.title || channel.name}
                              </p>
                              <p className="text-[10px] text-neutral-500 truncate">
                                {channel.category_name || (isLive ? 'Canal de TV' : 'Filme')}
                              </p>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              {/* Botão de Download para Filmes Relacionados (No APK / App Nativo) */}
                              {isNative && !isLive && (() => {
                                const movieDownloadId = buildDownloadId('movie', channel.stream_id);
                                const isItemDownloaded = isDownloaded('movie', channel.stream_id);
                                const itemProgress = getProgress(movieDownloadId);
                                const isItemDownloading = isDownloading(movieDownloadId) || !!downloadingIds[movieDownloadId] || !!itemProgress;

                                return (
                                  <button
                                    type="button"
                                    onClick={(e) => handleToggleRelatedMovieDownload(channel, e)}
                                    disabled={isItemDownloading}
                                    className={`p-1.5 rounded-lg border transition-all cursor-pointer flex items-center justify-center shadow-md min-w-[28px] ${
                                      isItemDownloaded
                                        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40 hover:bg-rose-500/25 hover:border-rose-500/40 hover:text-rose-300'
                                        : isItemDownloading
                                        ? 'bg-violet-600/30 text-violet-300 border-violet-500/50 px-2'
                                        : 'bg-white/5 text-neutral-400 border-white/5 hover:text-white hover:border-violet-500/40 hover:bg-white/10'
                                    }`}
                                    title={
                                      isItemDownloaded
                                        ? 'Filme baixado no celular (clique para excluir da memória)'
                                        : isItemDownloading
                                        ? `Baixando filme (${itemProgress?.percentage ?? 0}%)`
                                        : 'Baixar este filme para assistir offline'
                                    }
                                    aria-label={isItemDownloaded ? 'Excluir Filme Baixado' : 'Baixar Filme'}
                                  >
                                    {isItemDownloading ? (
                                      <div className="flex items-center gap-1">
                                        <div className="w-3 h-3 border-2 border-violet-400 border-t-transparent rounded-full animate-spin shrink-0" />
                                        <span className="text-[9px] font-black text-violet-300">
                                          {itemProgress?.percentage ?? 0}%
                                        </span>
                                      </div>
                                    ) : isItemDownloaded ? (
                                      <HardDrive className="w-3.5 h-3.5 text-emerald-400" />
                                    ) : (
                                      <Download className="w-3.5 h-3.5 text-neutral-400" />
                                    )}
                                  </button>
                                );
                              })()}

                              {isItemWatched && (
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 fill-emerald-500/20" />
                              )}
                            </div>
                          </div>
                        );
                      })}
                      {filteredRelated.length > visibleRelatedLimit && (
                        <button
                          type="button"
                          onClick={() => setVisibleRelatedLimit((prev) => prev + 40)}
                          className="w-full py-2 mt-1 rounded-xl bg-white/5 hover:bg-white/10 border border-white/10 text-[11px] font-semibold text-violet-300 transition cursor-pointer"
                        >
                          Carregar mais ({Math.min(40, filteredRelated.length - visibleRelatedLimit)} de {filteredRelated.length - visibleRelatedLimit} restantes)
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}
        </div>
      </div>

      {/* ========================================================================= */}
      {/* 3. SEÇÃO DEPOIS DO REPRODUTOR: SUGESTÕES DE SÉRIES/FILMES                 */}
      {/* ========================================================================= */}
      <div className="space-y-4 pt-1 sm:pt-2 w-full min-w-0">
        {/* Grade de Sugestões: Outras Séries e Filmes que Você Pode Gostar */}
        {suggestions.length > 0 && (
          <section className="space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-white/5 pb-3">
              <div className="flex items-center gap-2.5">
                <Sparkles className="w-5 h-5 text-violet-400" />
                <div>
                  <h3 className="text-base sm:text-lg font-bold text-white">
                    Você Também Pode Gostar
                  </h3>
                  <p className="text-xs text-neutral-400">
                    Sugestões baseadas na categoria {item?.category_name || 'Geral'}{genresList.length > 0 ? ` e no estilo ${genresList[0]}` : ''}
                  </p>
                </div>
              </div>

              <span className="text-xs text-neutral-500 font-medium self-end sm:self-auto">
                {suggestions.length} títulos recomendados
              </span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4">
              {suggestions.map((sug) => (
                <MediaCard key={`sug_${sug.id || sug.stream_id}`} item={sug} />
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
