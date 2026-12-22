import { useQuery } from '@tanstack/react-query';
import { barberCities, cityNoun, verifiedReviews, formatAmount, type CitySnapshot, type CityFeed } from '@shared/barber-cities';

export function useCitySnapshot(city?: string) {
  const slug = barberCities.find(c => c.name === city)?.slug;
  return useQuery<CityFeed | null>({
    queryKey: [`/api/barbers/${slug}/stats?cards=1`],
    enabled: !!slug,
    retry: false,
    staleTime: 3_600_000,
    refetchInterval: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: "always",
  });
}

export function CityStatsStrip({ city, data }: { city: string; data: CitySnapshot }) {
  const { barbersCount, reviewsTotal, price } = data;
  const columns = [
    [formatAmount(barbersCount), cityNoun(barbersCount, 'барбер')],
    [formatAmount(reviewsTotal), verifiedReviews(reviewsTotal)],
  ];
  if (price) columns.push([`≈ ${formatAmount(price.median)} ₸`, 'стрижка']);
  return (
    <section aria-label={`Статистика: ${city}`}>
      <dl className={`grid items-start ${price ? 'grid-cols-[0.85fr_1.15fr_1.2fr]' : 'grid-cols-2'} rounded-xl border border-border bg-card px-4 py-3 text-center`}>
        {columns.map(([value, label]) => (
          <div key={label} className="flex flex-col-reverse">
            <dt className="text-xs text-balance text-muted-foreground/80">{label}</dt>
            <dd className="whitespace-nowrap text-lg font-semibold leading-6 text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
      {price && (
        <p className="mt-1.5 text-center text-xs text-muted-foreground/80">
          Цена по прайсам мастеров, от {formatAmount(price.p10)} до {formatAmount(price.p90)} ₸
        </p>
      )}
    </section>
  );
}
