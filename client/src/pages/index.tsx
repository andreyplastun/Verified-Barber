import { RATING_WINDOW, ratingCaption } from "@shared/rating-window";
import { useSpecialists } from "@/hooks/use-specialists";
import { lastReviewLabel } from "@/lib/last-review";
import { barberCities } from "@shared/barber-cities";
import { CityStatsStrip, useCitySnapshot } from "@/components/CityStatsStrip";
import { LegalFooter } from "@/components/LegalFooter";
import { Link, useLocation, useRoute } from "wouter";
import { MapPin, ArrowRight, Filter, ChevronDown, Star, Info, Search, X } from "lucide-react";
import { BookingButton } from "@/components/BookingButton";
import { SpecialistPhoto } from "@/components/specialist-photo";
import { motion } from "framer-motion";
import { AnimatedRating, AnimatedStar } from "@/components/ui/animations";
import { useAuth } from "@/contexts/AuthContext";
import { useEffect, useState, useMemo, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import { useQuery } from "@tanstack/react-query";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type SortOption = 'default' | 'rating' | 'visits';
type RatingFilter = 'all' | 'formed' | 'forming';

// Category labels in Russian
const categoryLabels: Record<string, string> = {
  barber: "Барбер",
  manicure: "Маникюр",
  cosmetology: "Косметология",
  doctor: "Врач",
  trainer: "Тренер",
  auto_service: "Автосервис"
};

type GeoStatus = 'idle' | 'loading' | 'active' | 'denied';

function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function specDistance(s: any, c: { lat: number; lng: number }): number {
  if (s?.workLat == null || s?.workLng == null) return Infinity;
  return haversineMeters(c.lat, c.lng, Number(s.workLat), Number(s.workLng));
}

function formatDistance(m: number): string {
  if (!isFinite(m)) return '';
  if (m < 1000) return `${Math.round(m / 10) * 10} м`;
  return `${(m / 1000).toFixed(1)} км`;
}

export default function SpecialistList({ initialBarberCity }: { initialBarberCity?: string }) {
  const { user, role, loading } = useAuth();
  const [, setLocation] = useLocation();
  
  const { toast } = useToast();
  const [showFilters, setShowFilters] = useState(false);
  const [sortBy, setSortBy] = useState<SortOption>('default');
  const [userCoords, setUserCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [geoStatus, setGeoStatus] = useState<GeoStatus>('idle');
  const [ratingFilter, setRatingFilter] = useState<RatingFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>(initialBarberCity ? 'barber' : 'all');
  const [countryFilter, setCountryFilter] = useState<string>('all');
  const [cityFilter, setCityFilter] = useState<string>(initialBarberCity ?? 'all');
  const [districtFilter, setDistrictFilter] = useState<string>('all');
  const [search, setSearch] = useState('');
  
  const cityPage = initialBarberCity && cityFilter === initialBarberCity && categoryFilter === 'barber' ? initialBarberCity : undefined;
  const { data: cityData, isLoading: loadingCity, isError: cityError } = useCitySnapshot(initialBarberCity);
  const snapshot = !cityError && Array.isArray(cityData?.cards) ? cityData : null;
  const useFullFeed = !cityPage || (!loadingCity && !snapshot);
  const { data: fullFeed, isLoading } = useSpecialists(useFullFeed);
  const specialists = useFullFeed ? fullFeed : snapshot?.cards;

  // Fetch filter options
  const { data: fullOptions } = useQuery<{ cities: string[]; districts: string[]; categories: string[] }>({
    queryKey: ['/api/filter-options'],
    enabled: !cityPage,
  });
  const filterOptions = cityPage ? {
    cities: barberCities.map(c => c.name), districts: snapshot?.districts ?? [],
    categories: ['barber', 'doctor', 'trainer', 'manicure', 'cosmetology', 'auto_service'],
  } : fullOptions;

  useEffect(() => {
    if (!loading && role === 'specialist') {
      setLocation('/specialist-dashboard');
    }
  }, [loading, role, setLocation]);

  // Restore feed scroll position after returning from a specialist card.
  // Save on unmount (e.g. when opening a card), restore once the list is ready.
  const scrollRestored = useRef(false);
  useEffect(() => {
    if (scrollRestored.current) return;
    if (isLoading || loadingCity || !specialists) return;
    const saved = sessionStorage.getItem('feed-scroll');
    if (saved) {
      const y = parseInt(saved, 10);
      if (!Number.isNaN(y)) {
        requestAnimationFrame(() => window.scrollTo(0, y));
      }
      sessionStorage.removeItem('feed-scroll');
    }
    scrollRestored.current = true;
  }, [isLoading, loadingCity, specialists]);

  const filteredAndSortedSpecialists = useMemo(() => {
    if (!specialists) return [];
    
    let result = [...specialists];
    
    // Apply category filter
    if (categoryFilter !== 'all') {
      result = result.filter(s => (s as any).category === categoryFilter);
    }
    
    // Apply country filter
    if (countryFilter !== 'all') {
      result = result.filter(s => ((s as any).country || 'KZ') === countryFilter);
    }
    
    // Apply city filter
    if (cityFilter !== 'all') {
      result = result.filter(s => (s as any).city === cityFilter);
    }
    
    // Apply district filter
    if (districtFilter !== 'all') {
      result = result.filter(s => (s as any).district === districtFilter);
    }

    // Apply name search
    const q = search.trim().toLowerCase();
    if (q) {
      result = result.filter(s =>
        s.name.toLowerCase().includes(q) ||
        ((s as any).specialty || '').toLowerCase().includes(q)
      );
    }
    
    // Apply rating filter (using validReviewCount for "Сформированный рейтинг" status)
    if (ratingFilter === 'formed') {
      result = result.filter(s => ((s as any).validReviewCount || 0) >= 10);
    } else if (ratingFilter === 'forming') {
      result = result.filter(s => ((s as any).validReviewCount || 0) < 10);
    }
    
    // Default preserves the API ranking. Only explicit sorts override it.
    if (geoStatus === 'active' && userCoords) {
      result.sort((a, b) => specDistance(a, userCoords) - specDistance(b, userCoords));
    } else if (sortBy === 'rating') {
      result.sort((a, b) => ((b as any).trustedRating || 0) - ((a as any).trustedRating || 0));
    } else if (sortBy === 'visits') {
      result.sort((a, b) => (b.reviewCount || 0) - (a.reviewCount || 0));
    }
    
    return result;
  }, [specialists, sortBy, ratingFilter, categoryFilter, countryFilter, cityFilter, districtFilter, geoStatus, userCoords, search]);

  const handleGeoSort = () => {
    if (geoStatus === 'active') {
      setGeoStatus('idle');
      return;
    }
    if (!('geolocation' in navigator)) {
      toast({ description: 'Геолокация недоступна на этом устройстве' });
      return;
    }
    setGeoStatus('loading');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setUserCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude });
        setGeoStatus('active');
      },
      () => {
        setGeoStatus('denied');
        toast({ description: 'Не удалось определить местоположение. Разрешите доступ к геолокации в браузере.' });
      },
      { enableHighAccuracy: true, timeout: 10000 },
    );
  };

  if (loading) {
    return <div className="p-5 text-muted-foreground">Загрузка...</div>;
  }

  if (isLoading || loadingCity) {
    return (
      <div className="min-h-screen pt-20 px-4 space-y-3 bg-background">
        {[1, 2, 3].map((i) => (
          <div key={i} className="bg-card h-24 rounded-xl border border-border animate-pulse" />
        ))}
      </div>
    );
  }

  return (
    <div className="min-h-screen pb-24 bg-background">
      {/* Header */}
      <header className="pt-12 pb-4 px-6 bg-card border-b border-border">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-2xl font-display font-bold text-foreground">
              {categoryFilter !== 'all' && !(initialBarberCity && categoryFilter === 'barber') ? categoryLabels[categoryFilter] || 'Специалисты' : 'Специалисты'}
            </h1>
            <p className="mt-1 text-muted-foreground text-sm">
              Барберы, парикмахеры и другие мастера. Выбирай по отзывам клиентов
            </p>
          </div>
          <div className="flex items-center gap-1 shrink-0">
          {!loading && role !== 'specialist' && (
            <Button asChild size="sm" data-testid="button-i-am-master">
              <Link href="/login">Я мастер</Link>
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setShowFilters(!showFilters)}
            className="text-muted-foreground"
            data-testid="button-toggle-filters"
          >
            <Filter size={16} className="mr-1" />
            Фильтры
            <ChevronDown size={14} className={`ml-1 transition-transform ${showFilters ? 'rotate-180' : ''}`} />
          </Button>
          </div>
        </div>

        {/* Search by name */}
        <div className="mt-3 relative">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
          <Input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Поиск по имени"
            className="pl-9 pr-9 h-10"
            data-testid="input-search"
          />
          {search && (
            <button
              onClick={() => setSearch('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground p-1"
              data-testid="button-clear-search"
              aria-label="Очистить поиск"
            >
              <X size={16} />
            </button>
          )}
        </div>

        {/* Geo "near me" sort — top-level, above filters */}
        <div className="mt-3">
          <button
            onClick={handleGeoSort}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-medium transition-colors ${
              geoStatus === 'active'
                ? 'bg-primary text-primary-foreground'
                : 'bg-muted text-foreground hover:bg-border'
            }`}
            data-testid="button-geo-sort"
          >
            <MapPin size={14} />
            {geoStatus === 'loading' ? 'Определяем…' : 'Рядом со мной'}
          </button>
        </div>

        {/* Filters panel */}
        {showFilters && (
          <div className="mt-4 pt-4 border-t border-border space-y-4">
            {/* Category filter */}
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground w-20">Категория:</span>
              <Select value={categoryFilter} onValueChange={setCategoryFilter}>
                <SelectTrigger className="h-8 text-xs flex-1" data-testid="select-category">
                  <SelectValue placeholder="Все категории" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Все категории</SelectItem>
                  {(filterOptions?.categories || []).map((cat) => (
                    <SelectItem key={cat} value={cat}>
                      {categoryLabels[cat] || cat}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            
            {/* Country filter */}
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground w-20">Страна:</span>
              <Select value={countryFilter} onValueChange={(v) => { setCountryFilter(v); setCityFilter('all'); setDistrictFilter('all'); }}>
                <SelectTrigger className="h-8 text-xs flex-1" data-testid="select-country">
                  <SelectValue placeholder="Все страны" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Все страны</SelectItem>
                  <SelectItem value="KZ">Казахстан</SelectItem>
                  <SelectItem value="UZ">Узбекистан</SelectItem>
                </SelectContent>
              </Select>
            </div>
            
            {/* City filter */}
            <div className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground w-20">Город:</span>
              <Select value={cityFilter} onValueChange={(v) => { setCityFilter(v); setDistrictFilter('all'); }}>
                <SelectTrigger className="h-8 text-xs flex-1" data-testid="select-city">
                  <SelectValue placeholder="Все города" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Все города</SelectItem>
                  {(filterOptions?.cities || []).map((city) => (
                    <SelectItem key={city} value={city}>{city}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            
            {/* District filter */}
            {filterOptions?.districts && filterOptions.districts.length > 0 && (
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground w-20">Район:</span>
                <Select value={districtFilter} onValueChange={setDistrictFilter}>
                  <SelectTrigger className="h-8 text-xs flex-1" data-testid="select-district">
                    <SelectValue placeholder="Все районы" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">Все районы</SelectItem>
                    {(filterOptions?.districts || []).map((district) => (
                      <SelectItem key={district} value={district}>{district}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
            
            {/* Rating filter */}
            <div className="flex flex-wrap gap-2">
              <span className="text-xs text-muted-foreground mr-2 self-center">Статус:</span>
              {[
                { value: 'all', label: 'Все' },
                { value: 'formed', label: 'Сформированный' },
                { value: 'forming', label: 'Формируется' },
              ].map((opt) => (
                <button
                  key={opt.value}
                  onClick={() => setRatingFilter(opt.value as RatingFilter)}
                  className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${
                    ratingFilter === opt.value
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-muted text-muted-foreground hover:bg-border'
                  }`}
                  data-testid={`filter-rating-${opt.value}`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            
            {/* Sort */}
            <div className="flex flex-wrap gap-2">
              <span className="text-xs text-muted-foreground mr-2 self-center">Сортировка:</span>
              {[
                { value: 'default', label: 'По умолчанию' },
                { value: 'rating', label: 'По рейтингу' },
                { value: 'visits', label: 'По визитам' },
              ].map((opt) => (
                <button
                  key={opt.value}
                  onClick={() => { setSortBy(opt.value as SortOption); setGeoStatus('idle'); }}
                  className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${
                    sortBy === opt.value
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-muted text-muted-foreground hover:bg-border'
                  }`}
                  data-testid={`sort-${opt.value}`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </header>

      {/* List */}
      <main className="px-4 py-4 space-y-3">
        {cityPage && snapshot && !search.trim() && districtFilter === 'all' && ratingFilter === 'all' && filteredAndSortedSpecialists.length === snapshot.barbersCount && (
          <CityStatsStrip city={cityPage} data={snapshot} />
        )}
        {!loading && role !== 'specialist' && (
          <Link
            href="/for-masters"
            className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 hover:bg-muted/50 transition-colors"
            data-testid="banner-for-masters"
          >
            <div className="min-w-0">
              <p className="text-sm font-semibold text-foreground">Вы специалист?</p>
              <p className="text-xs text-muted-foreground truncate">
                Создайте профиль — отзывы и рейтинг останутся с вами
              </p>
            </div>
            <ArrowRight size={18} className="shrink-0 text-primary" />
          </Link>
        )}
        {filteredAndSortedSpecialists.flatMap((specialist, index) => {
          const reviewDate = lastReviewLabel(specialist.lastReviewAt, 'feed');
          const isGeo = geoStatus === 'active' && !!userCoords;
          const dist = isGeo ? specDistance(specialist as any, userCoords!) : null;
          const hasDist = dist != null && isFinite(dist);
          const prevDist = isGeo && index > 0 ? specDistance(filteredAndSortedSpecialists[index - 1] as any, userCoords!) : null;
          const showNearbyHeader = isGeo && index === 0 && hasDist;
          const showNoAddressDivider = isGeo && !hasDist && prevDist != null && isFinite(prevDist);
          return [
          showNearbyHeader && (
              <div key={`hdr-${specialist.id}`} className="px-1 pb-1" data-testid="header-nearby">
                <span className="text-xs font-semibold text-muted-foreground">Рядом с вами</span>
              </div>
            ),
          showNoAddressDivider && (
              <div key={`div-${specialist.id}`} className="flex items-center gap-3 px-1 pt-1" data-testid="divider-no-address">
                <div className="h-px flex-1 bg-border" />
                <span className="text-xs text-muted-foreground/60 whitespace-nowrap">Адрес не указан</span>
                <div className="h-px flex-1 bg-border" />
              </div>
            ),
          <motion.div
            key={specialist.id}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: index * 0.05 }}
          >
            <div className="group bg-card rounded-xl border border-border shadow-sm transition-transform duration-150 p-3">
            <Link
              href={`/specialist/${specialist.id}`}
              onClick={() => sessionStorage.setItem('feed-scroll', String(window.scrollY))}
            >
              <div className="cursor-pointer active:scale-[0.99]">
                {/* Top row: Avatar + Basic info + Trust block */}
                <div className="flex gap-3">
                  {/* Avatar */}
                  <div className="relative w-16 h-16 flex-shrink-0 rounded-lg overflow-hidden bg-muted">
                    <SpecialistPhoto
                      src={specialist.imageUrl} 
                      alt={specialist.name}
                      loading="lazy"
                      className="w-full h-full object-cover"
                    />
                  </div>

                  {/* Block 1 - Identification */}
                  <div className={`flex-1 min-w-0 ${specialist.trustedReviewsTotal > RATING_WINDOW ? "[overflow-wrap:anywhere]" : ""}`}>
                    <h3 className="text-base font-semibold text-foreground truncate">
                      {specialist.name}
                    </h3>
                    <p className="text-sm text-muted-foreground">
                      {categoryLabels[(specialist as any).category] || specialist.specialty}
                      {(specialist as any).subcategory && ` · ${(specialist as any).subcategory}`}
                    </p>
                    {/* Location */}
                    <div className="flex items-center text-xs text-muted-foreground/60 mt-1">
                      <MapPin size={11} className="mr-1" />
                      <span>
                        {(specialist as any).city || 'Алматы'}
                        {(specialist as any).district && ` · ${(specialist as any).district}`}
                      </span>
                      {dist != null && isFinite(dist) && (
                        <span className="ml-2 font-medium text-primary" data-testid={`text-distance-${specialist.id}`}>
                          {formatDistance(dist)}
                        </span>
                      )}
                      {dist != null && !isFinite(dist) && (
                        <span className="ml-2 text-muted-foreground/50">адрес не указан</span>
                      )}
                    </div>
                    {/* Base service price */}
                    {(specialist as any).baseServiceName && (specialist as any).baseServicePrice && (
                      <div className="flex items-center gap-1 mt-1" onClick={(e) => { e.preventDefault(); e.stopPropagation(); }} onPointerDown={(e) => e.stopPropagation()}>
                        <Popover>
                          <PopoverTrigger asChild>
                            <span className={`inline-flex items-center gap-1 text-xs text-muted-foreground/60 cursor-pointer ${specialist.trustedReviewsTotal > RATING_WINDOW ? "max-w-full [overflow-wrap:anywhere]" : "whitespace-nowrap"}`} data-testid={`text-price-${specialist.id}`}>
                              {(specialist as any).baseServiceName}{specialist.trustedReviewsTotal > RATING_WINDOW ? ' ' : '\u00A0'}—{'\u00A0'}{Number((specialist as any).baseServicePrice).toLocaleString('ru-RU')}{'\u00A0'}₸
                              <Info size={10} className="opacity-60" />
                            </span>
                          </PopoverTrigger>
                          <PopoverContent side="top" className="max-w-xs text-sm p-3">
                            <p>Это цена базовой услуги.<br/>Итоговая стоимость может отличаться в зависимости от выбранного набора услуг.</p>
                          </PopoverContent>
                        </Popover>
                      </div>
                    )}
                  </div>

                  {/* Trust Block (right) */}
                  <div className="flex-shrink-0 flex flex-col items-end gap-1">
                    {(() => {
                      const trc = (specialist as any).trustedReviewsCount || 0;
                      const tr = (specialist as any).trustedRating || 0;
                      const isNew = trc < 3;
                      const noData = tr === 0;
                      if (isNew) {
                        return <span className="text-sm text-muted-foreground" data-testid="text-new-profile">Новый профиль</span>;
                      }
                      if (noData) {
                        return <span className="text-sm text-muted-foreground" data-testid="text-no-data">Недостаточно данных</span>;
                      }
                      return (
                        <>
                          <div className="flex items-center gap-1">
                            <AnimatedStar ratingValue={tr}>
                              <Star size={14} className="text-amber-400 fill-amber-400" />
                            </AnimatedStar>
                            <AnimatedRating value={tr.toFixed(1)} className="text-base font-semibold text-foreground" />
                          </div>
                          <span className={`text-sm text-muted-foreground text-right ${specialist.trustedReviewsTotal > RATING_WINDOW ? "max-w-[110px] sm:max-w-none" : ""}`}>
                            {specialist.reviewCount} {(() => {
                              const n = specialist.reviewCount % 100;
                              if (n >= 11 && n <= 19) return 'отзывов';
                              const last = n % 10;
                              if (last === 1) return 'отзыв';
                              if (last >= 2 && last <= 4) return 'отзыва';
                              return 'отзывов';
                            })()}
                            {specialist.trustedReviewsTotal > RATING_WINDOW && (
                              <span className="block sm:inline text-xs font-normal text-muted-foreground/70"> {ratingCaption}</span>
                            )}
                          </span>
                          {((specialist as any).validReviewCount || 0) >= 10 ? (
                            <span className="text-xs text-emerald-600" data-testid="badge-rating-formed">Сформированный</span>
                          ) : (
                            <div onClick={(e) => { e.preventDefault(); e.stopPropagation(); }} onPointerDown={(e) => e.stopPropagation()}>
                              <Popover>
                                <PopoverTrigger asChild>
                                  <span className="inline-flex items-center gap-0.5 text-xs text-muted-foreground/60 cursor-pointer" data-testid="badge-rating-forming">
                                    Формируется
                                    <Info size={10} className="opacity-60" />
                                  </span>
                                </PopoverTrigger>
                                <PopoverContent side="bottom" className="max-w-[200px] text-sm p-3 text-center">
                                  <p className="text-xs">С увеличением количества отзывов рейтинг станет точнее</p>
                                </PopoverContent>
                              </Popover>
                            </div>
                          )}
                        </>
                      );
                    })()}
                  </div>

                  {/* Arrow */}
                  <div className="flex items-center justify-center text-muted-foreground/60 group-hover:text-muted-foreground transition-colors">
                    <ArrowRight size={18} />
                  </div>
                </div>

                {/* Description block (below, separated) */}
                {specialist.bio && (
                  <div className="mt-3 pt-3 border-t border-border">
                    <p className="text-[10px] font-medium text-muted-foreground/60 uppercase tracking-wide mb-1">
                      О специалисте
                    </p>
                    <p className="text-xs text-muted-foreground/60 line-clamp-2">
                      {specialist.bio}
                    </p>
                  </div>
                )}
              </div>
            </Link>
            <BookingButton specialist={specialist as any} variant="feed" />
            {reviewDate && (
              <p className="mt-2 w-full whitespace-nowrap text-left text-xs font-normal text-muted-foreground/70">
                {reviewDate}
              </p>
            )}
            </div>
          </motion.div>,
          ];
        })}

        {filteredAndSortedSpecialists.length === 0 && (
          <div className="text-center py-16 px-4">
            <p className="text-muted-foreground">
              {ratingFilter === 'formed' 
                ? 'В этом районе пока нет специалистов со сформированным рейтингом'
                : specialists && specialists.length === 0
                ? 'Специалисты не найдены'
                : 'По выбранным параметрам специалисты не найдены'}
            </p>
            {ratingFilter === 'formed' && specialists && specialists.length > 0 && (
              <p className="text-sm text-muted-foreground/60 mt-2">
                Показаны специалисты, у которых рейтинг формируется
              </p>
            )}
          </div>
        )}

        <LegalFooter />
      </main>
    </div>
  );
}
