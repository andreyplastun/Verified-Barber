// Only city aggregates consume this cache. Never merge external prices into a profile.
const haircutNames = new Set([
  'стрижка', 'мужская стрижка', 'стрижка мужская', 'классическая мужская стрижка',
  'мужская классическая стрижка', 'стрижка (мужская)', 'базовая стрижка',
]);
export function plainHaircut(title: string | null) {
  const name = title?.trim().toLowerCase().replace(/[\s.,;:!…]+$/u, '')
    .replace(/\s+/g, ' ').replace(/\s*\(\s*мужская\s*\)$/, ' (мужская)');
  return !!name && haircutNames.has(name);
}

type Service = { title: string; priceMin: number | null; priceMax: number | null };
export type ReadServices = (company: number, staff: number) => Promise<Service[]>;
export type PriceSource = {
  baseServiceName: string | null; baseServicePrice: number | null;
  altegioCompanyId?: number | null; altegioStaffId?: number | null;
};
export function manualPrice(s: PriceSource) {
  return plainHaircut(s.baseServiceName) && s.baseServicePrice != null && s.baseServicePrice > 0
    ? s.baseServicePrice : null;
}
export function matchPrice(services: Service[]) {
  const prices = new Set<number>();
  for (const service of services) {
    if (!plainHaircut(service.title)) continue;
    const low = Number(service.priceMin), high = Number(service.priceMax);
    if (!(low > 0 && Number.isFinite(low)) || (service.priceMax != null && high !== low)) return 'ambiguous';
    prices.add(low);
  }
  if (prices.size > 1) return 'ambiguous';
  return prices.values().next().value ?? 'no-match';
}

function key(s: PriceSource) {
  return `${s.altegioCompanyId}:${s.altegioStaffId}`;
}
export class CityPrices {
  private values = new Map<string, number>();
  get(s: PriceSource) {
    return manualPrice(s) ?? this.values.get(key(s)) ?? null;
  }
  async refresh(rows: PriceSource[], read: ReadServices) {
    const pending = rows.filter(s => !manualPrice(s) && s.altegioCompanyId && s.altegioStaffId);
    const next = new Map<string, number>();
    let failures = 0;
    const worker = async () => {
      for (let s = pending.pop(); s; s = pending.pop()) {
        // fetchBookableServices already aborts the HTTP request after 15s.
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const price = matchPrice(await read(s.altegioCompanyId!, s.altegioStaffId!));
            if (typeof price === 'number') next.set(key(s), price);
            break;
          } catch {
            if (!attempt) await new Promise(resolve => setTimeout(resolve, 500));
            else {
              failures++;
              const previous = this.values.get(key(s));
              if (previous !== undefined) next.set(key(s), previous);
            }
          }
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    this.values = next;
    return failures;
  }
}
