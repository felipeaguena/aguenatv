'use client';
import { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  Search,
  Tv,
  Film,
  Video,
  List,
  Heart,
  CheckCircle2,
  Users,
  LogOut,
  Play,
  RotateCw,
  Sparkles,
  Menu,
  X,
  Settings,
  ChevronDown,
  User,
  Download,
} from 'lucide-react';
import { searchStreams, ensureSearchDataLoaded } from '@/lib/search-index';
import { BaseStreamItem, SessionUser } from '@/lib/types';
import { getInfoUrl, getWatchUrl } from '@/lib/routes';
import { usePlayer } from '@/context/PlayerContext';
import { clearUserLocalData } from '@/lib/db-local';
import { isNativeApp, warmupOfflineDownloads } from '@/lib/download-manager';
import { resetFavoritesCache } from '@/hooks/useFavorites';
import { resetWatchedCache } from '@/hooks/useWatched';
import { resetContinueCache } from '@/hooks/useContinueWatching';
import ImageWithFallback from '@/components/ui/ImageWithFallback';

export default function Navbar() {
  const pathname = usePathname();
  const router = useRouter();
  const { play } = usePlayer();

  const [currentUser, setCurrentUser] = useState<SessionUser | null>(null);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isProfileDropdownOpen, setIsProfileDropdownOpen] = useState(false);
  const profileDropdownRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<BaseStreamItem[]>([]);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [isSearchFocused, setIsSearchFocused] = useState(false);
  const searchRef = useRef<HTMLDivElement>(null);
  const searchTimerRef = useRef<NodeJS.Timeout | null>(null);
  const searchIdRef = useRef(0);
  const searchQueryRef = useRef('');
  const isSearchOpenRef = useRef(false);
  const handleSearchChangeRef = useRef<(val: string, immediate?: boolean) => void>(() => {});
  const [isNative, setIsNative] = useState(false);
  const [installedVersion, setInstalledVersion] = useState<string>('0.3.2');

  // Detecta a versão instalada no APK via Capacitor nativo
  useEffect(() => {
    if (typeof window !== 'undefined') {
      import('@capacitor/app')
        .then(({ App }) => App.getInfo())
        .then((info) => {
          if (info?.version) {
            setInstalledVersion(info.version);
          }
        })
        .catch(() => {});
    }
  }, []);

  // Busca dados do usuário logado e detecta se está no app nativo
  useEffect(() => {
    setIsNative(isNativeApp());

    const loadCurrentUser = () => {
      fetch('/api/auth/me', { cache: 'no-store' })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (data?.user) setCurrentUser(data.user);
        })
        .catch(() => {});
    };

    loadCurrentUser();
    window.addEventListener('user-profile-updated', loadCurrentUser);

    // Pré-carrega e sincroniza os títulos salvos offline na inicialização do APK/App
    warmupOfflineDownloads().catch(() => {});

    // O índice de busca é carregado sob demanda ao focar/interagir na barra de busca,
    // evitando leitura completa do IndexedDB em cada carregamento de página.
    return () => {
      window.removeEventListener('user-profile-updated', loadCurrentUser);
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    };
  }, []);

  // Atalho de Teclado (Ctrl + K ou /) para focar na busca
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        setIsSearchOpen(true);
        const input = document.getElementById('omnibar-input');
        input?.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Fecha busca ao clicar fora
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) {
        setIsSearchOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Trava scroll da tela quando menu mobile estiver aberto
  useEffect(() => {
    if (isMobileMenuOpen) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = '';
    }
    return () => {
      document.body.style.overflow = '';
    };
  }, [isMobileMenuOpen]);

  // Fecha menu mobile e dropdown ao trocar de rota
  useEffect(() => {
    setIsMobileMenuOpen(false);
    setIsProfileDropdownOpen(false);
  }, [pathname]);

  // Fecha menu mobile e dropdown com tecla Escape
  useEffect(() => {
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsMobileMenuOpen(false);
        setIsProfileDropdownOpen(false);
      }
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, []);

  // Fecha dropdown do perfil ao clicar fora
  useEffect(() => {
    const handleClickOutsideProfile = (e: MouseEvent) => {
      if (
        profileDropdownRef.current &&
        !profileDropdownRef.current.contains(e.target as Node)
      ) {
        setIsProfileDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutsideProfile);
    return () => document.removeEventListener('mousedown', handleClickOutsideProfile);
  }, []);

  // Mantém refs sincronizadas para leitura sem stale closures nos listeners nativos do WebView Android
  useEffect(() => {
    searchQueryRef.current = searchQuery;
  }, [searchQuery]);

  useEffect(() => {
    isSearchOpenRef.current = isSearchOpen;
  }, [isSearchOpen]);

  // Listeners nativos no elemento <input> + observador leve enquanto focado.
  // Essencial para Android WebView / APK (Gboard, Samsung Clipboard, ditado, autofill),
  // onde o IME pode inserir texto diretamente em input.value sem disparar React onChange/onPaste.
  useEffect(() => {
    const input = searchInputRef.current;
    if (!input) return;

    const syncDomValue = (immediate = true, forceOpenIfNonEmpty = false) => {
      const rawDom = input.value ?? '';
      const sanitized = rawDom.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\r\n]+/g, ' ');
      if (sanitized !== searchQueryRef.current) {
        if (sanitized !== rawDom) {
          input.value = sanitized;
        }
        handleSearchChangeRef.current(sanitized, immediate);
      } else if (forceOpenIfNonEmpty && sanitized.trim() && !isSearchOpenRef.current) {
        handleSearchChangeRef.current(sanitized, true);
      }
    };

    const onNativeImmediate = () => {
      syncDomValue(true, true);
      setTimeout(() => syncDomValue(true, true), 30);
      setTimeout(() => syncDomValue(true, true), 120);
    };

    const onNativeInput = () => {
      syncDomValue(false, true);
    };

    input.addEventListener('input', onNativeInput);
    input.addEventListener('textInput', onNativeImmediate as EventListener);
    input.addEventListener('beforeinput', onNativeImmediate as EventListener);
    input.addEventListener('compositionupdate', onNativeImmediate);
    input.addEventListener('compositionend', onNativeImmediate);
    input.addEventListener('paste', onNativeImmediate);
    input.addEventListener('change', onNativeImmediate);

    let pollId: ReturnType<typeof setInterval> | null = null;
    if (isSearchFocused) {
      pollId = setInterval(() => {
        syncDomValue(true, false);
      }, 120);
    }

    return () => {
      input.removeEventListener('input', onNativeInput);
      input.removeEventListener('textInput', onNativeImmediate as EventListener);
      input.removeEventListener('beforeinput', onNativeImmediate as EventListener);
      input.removeEventListener('compositionupdate', onNativeImmediate);
      input.removeEventListener('compositionend', onNativeImmediate);
      input.removeEventListener('paste', onNativeImmediate);
      input.removeEventListener('change', onNativeImmediate);
      if (pollId) clearInterval(pollId);
    };
  }, [isSearchFocused]);

  // Execução da busca com debounce inteligente de 180ms (ou imediato ao colar) e cancelamento de buscas antigas
  const handleSearchChange = (val: string, immediate = false) => {
    const sanitized = val.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\r\n]+/g, ' ');
    searchQueryRef.current = sanitized;
    setSearchQuery(sanitized);
    if (!sanitized.trim()) {
      setSearchResults([]);
      isSearchOpenRef.current = false;
      setIsSearchOpen(false);
      setIsSearching(false);
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
      return;
    }

    ensureSearchDataLoaded();
    isSearchOpenRef.current = true;
    setIsSearchOpen(true);
    setIsSearching(true);

    if (searchTimerRef.current) {
      clearTimeout(searchTimerRef.current);
    }

    const currentSearchId = ++searchIdRef.current;

    const runSearch = async () => {
      try {
        const results = await searchStreams(sanitized, 5);
        if (searchIdRef.current === currentSearchId) {
          setSearchResults(results);
        }
      } catch (e) {
        if (searchIdRef.current === currentSearchId) {
          setSearchResults([]);
        }
      } finally {
        if (searchIdRef.current === currentSearchId) {
          setIsSearching(false);
        }
      }
    };

    if (immediate) {
      runSearch();
    } else {
      // Aguarda 180ms após o usuário parar de teclar para rodar a busca instantânea em memória (< 1ms)
      searchTimerRef.current = setTimeout(runSearch, 180);
    }
  };

  handleSearchChangeRef.current = handleSearchChange;

  const handleSelectSearchResult = (item: BaseStreamItem) => {
    isSearchOpenRef.current = false;
    setIsSearchOpen(false);
    searchQueryRef.current = '';
    setSearchQuery('');
    if (searchInputRef.current) searchInputRef.current.value = '';
    router.push(getInfoUrl(item.stream_type, item.stream_id));
  };

  const handleClearSearch = () => {
    searchQueryRef.current = '';
    setSearchQuery('');
    if (searchInputRef.current) searchInputRef.current.value = '';
    setSearchResults([]);
    isSearchOpenRef.current = false;
    setIsSearchOpen(false);
    setIsSearching(false);
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    searchInputRef.current?.focus();
  };

  const handleSearchAll = () => {
    const effectiveQuery = (searchInputRef.current?.value || searchQueryRef.current || searchQuery).trim();
    if (!effectiveQuery) return;
    isSearchOpenRef.current = false;
    setIsSearchOpen(false);
    searchInputRef.current?.blur();
    router.push(`/search?q=${encodeURIComponent(effectiveQuery)}`);
  };

  const handleLogout = async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } catch {}
    resetFavoritesCache();
    resetWatchedCache();
    resetContinueCache();
    await clearUserLocalData();
    router.push('/login');
    router.refresh();
  };

  // Links da barra principal desktop (focada nas categorias de mídias)
  const desktopNavLinks = [
    { href: '/', label: 'Início', icon: Sparkles },
    { href: '/live', label: 'TV ao Vivo', icon: Tv },
    { href: '/movies', label: 'Filmes', icon: Film },
    { href: '/series', label: 'Séries', icon: Video },
    { href: '/catalog', label: 'Catálogo', icon: List },
  ];

  // Links do menu gaveta mobile (navegação completa)
  const mobileNavLinks = [
    { href: '/', label: 'Início', icon: Sparkles },
    { href: '/live', label: 'TV ao Vivo', icon: Tv },
    { href: '/movies', label: 'Filmes', icon: Film },
    { href: '/series', label: 'Séries', icon: Video },
    { href: '/catalog', label: 'Catálogo', icon: List },
    { href: '/favorites', label: 'Favoritos', icon: Heart },
    { href: '/completed', label: 'Concluídos', icon: CheckCircle2 },
    { href: '/settings', label: 'Configurações', icon: Settings },
  ];

  if (isNative) {
    mobileNavLinks.push({ href: '/offline', label: 'Vídeos Baixados', icon: Download });
  }

  if (currentUser?.role === 'admin') {
    mobileNavLinks.push({ href: '/admin/users', label: 'Usuários', icon: Users });
  }

  return (
    <header className="sticky top-0 w-full glass-nav z-[9999]">
      <div className="w-full px-3 sm:px-4 lg:px-4 h-16 lg:h-12 flex items-center justify-between gap-2 sm:gap-4">
        {/* Lado Esquerdo: Hamburger Mobile + Logo + Links alinhados com o Logo (Desktop) */}
        <div className="flex items-center gap-1.5 sm:gap-5 shrink-0">
          <button
            type="button"
            onClick={() => setIsMobileMenuOpen(true)}
            aria-label="Abrir menu de navegação"
            className="lg:hidden p-2 -ml-1 rounded-xl text-neutral-300 hover:text-white hover:bg-white/10 active:scale-95 transition cursor-pointer flex items-center justify-center border border-white/5"
          >
            <Menu className="w-5 h-5" />
          </button>

          <Link href="/" className="flex items-center group shrink-0">
            <img
              src="/studio-aguena-white.png"
              alt="Studio Aguena"
              className="h-5 sm:h-[22px] w-auto object-contain group-hover:opacity-90 transition-opacity"
            />
          </Link>

          {/* Links Principais de Navegação (Desktop - alinhados ao logo) */}
          <nav className="hidden lg:flex items-center gap-1">
            {desktopNavLinks.map((link) => {
              const isActive = pathname === link.href;
              const Icon = link.icon;
              return (
                <Link
                  key={link.href}
                  href={link.href}
                  className={`flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-semibold transition-all ${
                    isActive
                      ? 'bg-violet-600/20 text-violet-300 border border-violet-500/30'
                      : 'text-neutral-400 hover:text-white hover:bg-white/5'
                  }`}
                >
                  <Icon className={`w-3.5 h-3.5 ${isActive ? 'text-violet-400' : ''}`} />
                  {link.label}
                </Link>
              );
            })}
          </nav>
        </div>

        {/* Lado Direito: Input de Pesquisa junto com o Avatar */}
        <div className="flex items-center justify-end gap-2 sm:gap-3 flex-1 lg:flex-initial lg:w-full lg:max-w-md min-w-0">
          {/* Omnibar de Busca com Fuzzy Search */}
          <div ref={searchRef} className="relative flex-1 min-w-0">
          <form
            role="search"
            onSubmit={(e) => {
              e.preventDefault();
              handleSearchAll();
            }}
            className="relative flex items-center"
          >
            <Search className="w-4 h-4 text-neutral-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              ref={searchInputRef}
              id="omnibar-input"
              type="text"
              inputMode="search"
              enterKeyHint="search"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              placeholder="Buscar canal, filme ou série..."
              value={searchQuery}
              onChange={(e) => handleSearchChange(e.target.value)}
              onKeyUp={(e) => {
                const val = (e.currentTarget as HTMLInputElement).value;
                if (val !== searchQueryRef.current) {
                  handleSearchChange(val, true);
                }
              }}
              onDrop={() => {
                setTimeout(() => {
                  const val = searchInputRef.current?.value ?? '';
                  if (val !== searchQueryRef.current) {
                    handleSearchChange(val, true);
                  }
                }, 0);
              }}
              onFocus={() => {
                setIsSearchFocused(true);
                ensureSearchDataLoaded();
                const currentVal = searchInputRef.current?.value || searchQueryRef.current;
                if (currentVal.trim()) {
                  handleSearchChange(currentVal, true);
                }
              }}
              onBlur={() => {
                setIsSearchFocused(false);
              }}
              onMouseEnter={() => {
                ensureSearchDataLoaded();
              }}
              className={`w-full bg-[#13141b]/90 border border-white/10 hover:border-violet-500/40 focus:border-violet-500 text-xs text-white rounded-xl pl-9 py-2 lg:py-1.5 focus:outline-none transition-all placeholder:text-neutral-500 ${
                searchQuery.length > 0 ? 'pr-[4.25rem]' : 'pr-3 sm:pr-14'
              }`}
            />

            {searchQuery.length > 0 ? (
              <div className="absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-1">
                <button
                  type="button"
                  onClick={handleClearSearch}
                  aria-label="Limpar pesquisa"
                  title="Limpar pesquisa"
                  className="p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-white/10 active:scale-95 transition cursor-pointer flex items-center justify-center"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
                <button
                  type="submit"
                  disabled={!searchQuery.trim()}
                  aria-label="Efetuar pesquisa"
                  title="Pesquisar"
                  className="p-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 disabled:opacity-40 text-white active:scale-95 transition cursor-pointer flex items-center justify-center shadow-sm shadow-violet-600/30"
                >
                  <Search className="w-3.5 h-3.5" />
                </button>
              </div>
            ) : (
              <kbd className="hidden sm:inline-flex items-center gap-0.5 absolute right-3 top-1/2 -translate-y-1/2 px-1.5 py-0.5 text-[10px] font-mono text-neutral-400 bg-white/5 rounded border border-white/10 pointer-events-none">
                Ctrl K
              </kbd>
            )}
          </form>

          {/* Dropdown com as 5 referências mais próximas e botão Pesquisar Todos */}
          {isSearchOpen && searchQuery.trim().length > 0 && (
            <div className="fixed sm:absolute inset-x-2 sm:inset-x-auto top-16 sm:top-full mt-2 sm:w-full bg-[#13141b]/98 border border-white/10 rounded-2xl shadow-2xl overflow-hidden z-[10000] animate-in fade-in duration-150 backdrop-blur-2xl max-w-[calc(100vw-16px)] sm:max-w-none">
              <div className="px-3.5 py-2 text-[10px] font-bold text-neutral-400 border-b border-white/5 uppercase tracking-wider flex justify-between items-center">
                <span>5 Referências Mais Próximas</span>
                {isSearching ? (
                  <span className="text-violet-400 animate-pulse">Buscando...</span>
                ) : (
                  <span className="text-violet-400">{searchResults.length} de 5</span>
                )}
              </div>

              {searchResults.length === 0 && !isSearching ? (
                <div className="p-4 text-center text-xs text-neutral-400">
                  Nenhuma referência direta encontrada para &quot;{searchQuery}&quot;
                </div>
              ) : (
                <div className="max-h-80 overflow-y-auto divide-y divide-white/5">
                  {searchResults.map((item) => {
                    const typeLabel =
                      item.stream_type === 'series'
                        ? 'Série'
                        : item.stream_type === 'movie'
                        ? 'Filme'
                        : 'Ao Vivo';

                    return (
                      <div
                        key={`${item.stream_type}-${item.stream_id}`}
                        onClick={() => handleSelectSearchResult(item)}
                        className="p-2.5 flex items-center gap-3 hover:bg-white/5 cursor-pointer transition group"
                      >
                        <div className="w-10 h-14 rounded-lg bg-neutral-900 overflow-hidden shrink-0 flex items-center justify-center border border-white/5">
                          <ImageWithFallback
                            src={item.stream_icon}
                            alt={item.title || item.name}
                            className="w-full h-full object-cover group-hover:scale-105 transition-transform"
                            isSmallThumb={true}
                          />
                        </div>
                        <div className="flex-1 truncate">
                          <div className="flex items-center gap-2">
                            <span className="text-[9px] font-bold px-1.5 py-0.2 rounded uppercase bg-violet-600/30 text-violet-300 border border-violet-500/20">
                              {typeLabel}
                            </span>
                            <h4 className="text-xs font-semibold text-neutral-200 truncate group-hover:text-violet-400 transition-colors">
                              {item.title || item.name}
                            </h4>
                          </div>
                          <p className="text-[11px] text-neutral-500 truncate mt-0.5">
                            {item.category_name || 'Geral'}
                          </p>
                        </div>
                        {item.rating && (
                          <span className="text-xs text-amber-400 font-semibold shrink-0">
                            ★ {item.rating}
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Botão de Rodapé: Pesquisar Todos */}
              <div className="p-2 border-t border-white/5 bg-[#0f1016]">
                <button
                  onClick={handleSearchAll}
                  className="w-full py-2.5 px-3 rounded-xl bg-violet-600 hover:bg-violet-500 text-white text-xs font-bold transition flex items-center justify-center gap-2 shadow-lg shadow-violet-600/20 cursor-pointer"
                >
                  <Search className="w-3.5 h-3.5" />
                  <span>Pesquisar todos</span>
                </button>
              </div>
            </div>
          )}
        </div>

          {/* Lado Direito Mobile/APK: Avatar Circular */}
          <div
            onClick={() => setIsMobileMenuOpen(true)}
            role="button"
            tabIndex={0}
            aria-label="Perfil do usuário"
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setIsMobileMenuOpen(true);
              }
            }}
            className="md:hidden shrink-0 w-8 h-8 rounded-full overflow-hidden bg-gradient-to-tr from-violet-600 to-indigo-500 border-2 border-violet-400/60 flex items-center justify-center text-white font-extrabold text-[11px] shadow-md shadow-violet-600/30 active:scale-95 transition cursor-pointer select-none"
          >
            {currentUser?.avatarUrl ? (
              <img
                src={currentUser.avatarUrl}
                alt={currentUser.displayName || 'Avatar'}
                className="w-full h-full object-cover"
              />
            ) : currentUser?.displayName ? (
              currentUser.displayName.slice(0, 2).toUpperCase()
            ) : (
              <User className="w-4 h-4" />
            )}
          </div>

          {/* Avatar Desktop: somente a imagem circular (sem bordas/padding externos e sem textos) que abre o dropdown */}
          <div ref={profileDropdownRef} className="relative hidden md:block shrink-0">
            <button
              type="button"
              onClick={() => setIsProfileDropdownOpen((prev) => !prev)}
              className="w-9 h-9 lg:w-8 lg:h-8 rounded-full overflow-hidden p-0 border-0 bg-gradient-to-tr from-violet-600 to-indigo-500 flex items-center justify-center text-white font-extrabold text-xs shadow-md shadow-violet-600/30 hover:scale-105 active:scale-95 transition-transform cursor-pointer select-none focus:outline-none"
              aria-label={currentUser?.displayName || 'Minha Conta'}
              aria-expanded={isProfileDropdownOpen}
              aria-haspopup="true"
            >
              {currentUser?.avatarUrl ? (
                <img
                  src={currentUser.avatarUrl}
                  alt={currentUser.displayName || 'Avatar'}
                  className="w-full h-full object-cover"
                />
              ) : currentUser?.displayName ? (
                currentUser.displayName.slice(0, 2).toUpperCase()
              ) : (
                <User className="w-4 h-4" />
              )}
            </button>

            {/* Menu Dropdown com Itens Solicitados */}
            {isProfileDropdownOpen && (
              <div className="absolute right-0 mt-2 w-64 bg-[#111218]/95 backdrop-blur-2xl border border-white/10 rounded-2xl shadow-2xl py-2 z-[10000] animate-in fade-in slide-in-from-top-2 duration-150">
                {/* Header do Perfil */}
                <div className="px-4 py-3 border-b border-white/5 flex items-center gap-3">
                  <div className="w-9 h-9 rounded-full overflow-hidden bg-violet-600/20 flex items-center justify-center text-violet-300 font-bold text-xs uppercase shrink-0">
                    {currentUser?.avatarUrl ? (
                      <img
                        src={currentUser.avatarUrl}
                        alt={currentUser.displayName || 'Avatar'}
                        className="w-full h-full object-cover"
                      />
                    ) : currentUser?.displayName ? (
                      currentUser.displayName.slice(0, 2).toUpperCase()
                    ) : (
                      'US'
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-xs font-bold text-white truncate leading-tight">
                      {currentUser?.displayName || 'Usuário'}
                    </p>
                    <p className="text-[11px] text-neutral-400 truncate">
                      @{currentUser?.username || 'conta'}
                    </p>
                  </div>
                </div>

                {/* Itens Principais do Dropdown: Favoritos, Configurações, Usuários */}
                <div className="p-1.5 space-y-0.5">
                  <Link
                    href="/favorites"
                    onClick={() => setIsProfileDropdownOpen(false)}
                    className={`flex items-center gap-3 px-3 py-2.5 rounded-xl text-xs font-semibold transition-all ${
                      pathname === '/favorites'
                        ? 'bg-violet-600/20 text-violet-300 border border-violet-500/30'
                        : 'text-neutral-300 hover:text-white hover:bg-white/5'
                    }`}
                  >
                    <Heart className="w-4 h-4 text-rose-400 fill-rose-500/20" />
                    <span>Favoritos</span>
                  </Link>

                  <Link
                    href="/completed"
                    onClick={() => setIsProfileDropdownOpen(false)}
                    className={`flex items-center gap-3 px-3 py-2.5 rounded-xl text-xs font-semibold transition-all ${
                      pathname === '/completed'
                        ? 'bg-violet-600/20 text-violet-300 border border-violet-500/30'
                        : 'text-neutral-300 hover:text-white hover:bg-white/5'
                    }`}
                  >
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 fill-emerald-500/20" />
                    <span>Concluídos</span>
                  </Link>

                  {isNative && (
                    <Link
                      href="/offline"
                      onClick={() => setIsProfileDropdownOpen(false)}
                      className={`flex items-center gap-3 px-3 py-2.5 rounded-xl text-xs font-semibold transition-all ${
                        pathname === '/offline'
                          ? 'bg-violet-600/20 text-violet-300 border border-violet-500/30'
                          : 'text-neutral-300 hover:text-white hover:bg-white/5'
                      }`}
                    >
                      <Download className="w-4 h-4 text-violet-400" />
                      <span>Vídeos Baixados (Offline)</span>
                    </Link>
                  )}

                  <Link
                    href="/settings"
                    onClick={() => setIsProfileDropdownOpen(false)}
                    className={`flex items-center gap-3 px-3 py-2.5 rounded-xl text-xs font-semibold transition-all ${
                      pathname === '/settings'
                        ? 'bg-violet-600/20 text-violet-300 border border-violet-500/30'
                        : 'text-neutral-300 hover:text-white hover:bg-white/5'
                    }`}
                  >
                    <Settings className="w-4 h-4 text-violet-400" />
                    <div className="flex-1 flex items-center justify-between">
                      <span>Configurações</span>
                      <span className="text-[10px] text-neutral-500">M3U / Cache</span>
                    </div>
                  </Link>

                  <Link
                    href="/tv"
                    onClick={() => setIsProfileDropdownOpen(false)}
                    className="flex items-center gap-3 px-3 py-2.5 rounded-xl text-xs font-semibold text-neutral-300 hover:text-white hover:bg-white/5 transition-all"
                  >
                    <Tv className="w-4 h-4 text-violet-400" />
                    <div className="flex-1 flex items-center justify-between">
                      <span>Modo TV & Tablet</span>
                      <span className="text-[10px] text-violet-400 font-bold">Widescreen</span>
                    </div>
                  </Link>

                  {currentUser?.role === 'admin' && (
                    <Link
                      href="/admin/users"
                      onClick={() => setIsProfileDropdownOpen(false)}
                      className={`flex items-center gap-3 px-3 py-2.5 rounded-xl text-xs font-semibold transition-all ${
                        pathname === '/admin/users'
                          ? 'bg-violet-600/20 text-violet-300 border border-violet-500/30'
                          : 'text-neutral-300 hover:text-white hover:bg-white/5'
                      }`}
                    >
                      <Users className="w-4 h-4 text-indigo-400" />
                      <div className="flex-1 flex items-center justify-between">
                        <span>Usuários</span>
                        <span className="px-1.5 py-0.5 rounded text-[9px] font-bold uppercase bg-violet-600/20 text-violet-300 border border-violet-500/30">
                          Admin
                        </span>
                      </div>
                    </Link>
                  )}
                </div>

                {/* Divisor & Botão Sair */}
                <div className="pt-1 mt-1 border-t border-white/5 p-1.5 space-y-1">
                  <button
                    onClick={() => {
                      setIsProfileDropdownOpen(false);
                      handleLogout();
                    }}
                    className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-xs font-semibold text-rose-300 hover:text-rose-200 hover:bg-rose-500/10 transition cursor-pointer"
                  >
                    <LogOut className="w-4 h-4 text-rose-400" />
                    <span>Sair da conta</span>
                  </button>
                  <p className="text-[10px] text-neutral-500 text-center font-mono py-1">
                    AGUENATV v{installedVersion}
                  </p>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Popup Lateral / Drawer Menu para Mobile */}
      {isMobileMenuOpen && (
        <div className="fixed inset-0 z-[10001] lg:hidden">
          {/* Backdrop com Blur */}
          <div
            className="fixed inset-0 bg-black/70 backdrop-blur-sm transition-opacity animate-in fade-in duration-200"
            onClick={() => setIsMobileMenuOpen(false)}
            aria-hidden="true"
          />

          {/* Gaveta Lateral (Slide from Left) */}
          <div className="fixed inset-y-0 left-0 w-72 sm:w-80 max-w-[85vw] bg-[#0c0d12]/95 border-r border-white/10 backdrop-blur-2xl flex flex-col shadow-2xl z-[10002] animate-in slide-in-from-left duration-200">
            {/* Cabeçalho da Gaveta */}
            <div className="p-4 border-b border-white/10 flex items-center justify-between">
              <Link
                href="/"
                onClick={() => setIsMobileMenuOpen(false)}
                className="flex items-center gap-2 group"
              >
                <div className="w-8 h-8 rounded-xl bg-gradient-to-tr from-violet-600 to-indigo-500 flex items-center justify-center shadow-lg shadow-violet-600/30">
                  <Tv className="w-4 h-4 text-white" />
                </div>
                <span className="font-extrabold text-base tracking-tight text-white">
                  AGUENA<span className="text-violet-500">TV</span>
                </span>
              </Link>
              <button
                type="button"
                onClick={() => setIsMobileMenuOpen(false)}
                aria-label="Fechar menu"
                className="p-1.5 rounded-xl text-neutral-400 hover:text-white hover:bg-white/10 transition cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Info do Usuário se logado */}
            {currentUser && (
              <div className="px-4 py-3 border-b border-white/5 bg-white/[0.02] flex items-center gap-3">
                <div className="w-9 h-9 rounded-full overflow-hidden bg-violet-600/20 border border-violet-500/30 flex items-center justify-center text-violet-400 font-bold text-xs uppercase shrink-0">
                  {currentUser.avatarUrl ? (
                    <img
                      src={currentUser.avatarUrl}
                      alt={currentUser.displayName || 'Avatar'}
                      className="w-full h-full object-cover"
                    />
                  ) : currentUser.displayName ? (
                    currentUser.displayName.slice(0, 2)
                  ) : (
                    'US'
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-bold text-neutral-200 truncate leading-tight">
                    {currentUser.displayName}
                  </p>
                  <span className="inline-block text-[9px] font-semibold text-violet-400 uppercase tracking-wider">
                    {currentUser.role}
                  </span>
                </div>
              </div>
            )}

            {/* Links de Navegação Originais */}
            <div className="flex-1 overflow-y-auto p-3 space-y-1">
              <div className="px-3 py-1.5 text-[10px] font-bold text-neutral-500 uppercase tracking-wider">
                Navegação
              </div>
              {mobileNavLinks.map((link) => {
                const isActive = pathname === link.href;
                const Icon = link.icon;
                return (
                  <Link
                    key={link.href}
                    href={link.href}
                    onClick={() => setIsMobileMenuOpen(false)}
                    className={`flex items-center gap-3 px-3 py-2.5 rounded-xl text-xs font-semibold transition-all ${
                      isActive
                        ? 'bg-violet-600/20 text-violet-300 border border-violet-500/30'
                        : 'text-neutral-400 hover:text-white hover:bg-white/5'
                    }`}
                  >
                    <Icon className={`w-4 h-4 ${isActive ? 'text-violet-400' : 'text-neutral-400'}`} />
                    <span>{link.label}</span>
                  </Link>
                );
              })}
            </div>

            {/* Rodapé da Gaveta com Versão e Botão de Logout */}
            <div className="p-4 pb-8 border-t border-white/10 bg-[#08090d] safe-area-pb space-y-2">
              <button
                onClick={() => {
                  setIsMobileMenuOpen(false);
                  handleLogout();
                }}
                className="w-full py-2.5 px-3 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/20 text-rose-300 text-xs font-bold transition flex items-center justify-center gap-2 cursor-pointer"
              >
                <LogOut className="w-4 h-4 text-rose-400" />
                <span>Sair da conta</span>
              </button>
              <p className="text-[10px] text-neutral-500 text-center font-mono">
                AGUENATV v{installedVersion}
              </p>
            </div>
          </div>
        </div>
      )}
    </header>
  );
}
