import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

interface Row { specialistId: number; specialistName: string; locationId: number; staffId: number; staffName: string | null; linkedAt: string | null }

/** Masters linked to a salon by its public booking link — chosen by themselves, so check them. */
export function SalonBookingLinks() {
  const { data } = useQuery<Row[]>({
    queryKey: ["/api/admin/booking-links"],
    queryFn: async () => {
      const r = await fetch("/api/admin/booking-links");
      if (!r.ok) throw new Error("Ошибка загрузки");
      return r.json();
    },
  });
  if (!data?.length) return null;
  return (
    <Card className="mb-4" data-testid="card-admin-booking-links">
      <CardHeader><CardTitle className="text-base">Онлайн-запись по ссылке салона ({data.length})</CardTitle></CardHeader>
      <CardContent>
        <ul className="divide-y text-sm">
          {data.map((r) => {
            const mismatch = r.staffName && r.specialistName && r.staffName.split(/\s+/)[0].toLowerCase() !== r.specialistName.split(/\s+/)[0].toLowerCase();
            return (
              <li key={r.specialistId} className="py-2 flex flex-wrap items-center gap-x-3 gap-y-1" data-testid={`row-booking-link-${r.specialistId}`}>
                <a href={`/specialist/${r.specialistId}`} target="_blank" rel="noreferrer" className="font-medium underline">{r.specialistName}</a>
                <span className={mismatch ? "text-amber-600" : "text-muted-foreground"}>→ {r.staffName || r.staffId} в салоне {r.locationId}</span>
                {r.linkedAt && <span className="text-xs text-muted-foreground">{new Date(r.linkedAt).toLocaleString("ru-RU", { timeZone: "Asia/Almaty" })}</span>}
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
