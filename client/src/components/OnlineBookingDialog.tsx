import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link } from "wouter";
import { Calendar, ChevronLeft, CheckCircle2 } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { trackEvent } from "@/lib/analytics";

export interface OnlineService { id: number; title: string; priceMin: number | null; priceMax: number | null; durationMinutes: number | null }

const fmtDate = (d: string) =>
  new Date(`${d}T12:00:00+05:00`).toLocaleDateString("ru-RU", { weekday: "short", day: "numeric", month: "short", timeZone: "Asia/Almaty" });
const fmtPrice = (s: OnlineService) =>
  s.priceMin ? (s.priceMax && s.priceMax !== s.priceMin ? `${s.priceMin}–${s.priceMax} ₸` : `${s.priceMin} ₸`) : "";

async function getJson(url: string) {
  const r = await fetch(url);
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.message || "Ошибка загрузки");
  return body;
}

/** Client self-booking: service → date → time → name, WhatsApp and consent. */
export function OnlineBookingDialog({ specialistId, specialistName, open, onOpenChange }: {
  specialistId: number; specialistName: string; open: boolean; onOpenChange: (v: boolean) => void;
}) {
  const [service, setService] = useState<OnlineService | null>(null);
  const [date, setDate] = useState<string | null>(null);
  const [slot, setSlot] = useState<{ time: string; datetime: string } | null>(null);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("+7");
  const [consent, setConsent] = useState(false);
  const base = `/api/specialists/${specialistId}/online-booking`;

  const servicesQuery = useQuery<{ services: OnlineService[] }>({
    queryKey: [base, "services"],
    queryFn: () => getJson(`${base}/services`),
    enabled: open,
    staleTime: 5 * 60 * 1000,
  });
  const services = servicesQuery.data?.services ?? [];

  const dates = useQuery<{ dates: string[] }>({
    queryKey: [base, "dates", service?.id],
    queryFn: () => getJson(`${base}/dates?serviceId=${service!.id}`),
    enabled: open && !!service,
  });
  const times = useQuery<{ times: Array<{ time: string; datetime: string }> }>({
    queryKey: [base, "times", service?.id, date],
    queryFn: () => getJson(`${base}/times?serviceId=${service!.id}&date=${date}`),
    enabled: open && !!service && !!date,
  });
  const book = useMutation({
    mutationFn: async () => {
      const r = await fetch(base, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ serviceId: service!.id, datetime: slot!.datetime, fullname: name.trim(), phone, waConsent: consent }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(body.message || "Не удалось записаться");
      return body;
    },
    onSuccess: () => trackEvent("online_booking_created", { specialistId }),
  });

  const reset = () => { setService(null); setDate(null); setSlot(null); book.reset(); };
  const back = () => (slot ? setSlot(null) : date ? setDate(null) : setService(null));

  return (
    <Dialog open={open} onOpenChange={(v) => { onOpenChange(v); if (!v) reset(); }}>
      <DialogContent className="max-w-md max-h-[90dvh] overflow-y-auto" data-testid="dialog-online-booking">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {service && !book.isSuccess && (
              <button type="button" onClick={back} aria-label="Назад" data-testid="button-booking-back"><ChevronLeft className="w-5 h-5" /></button>
            )}
            Онлайн-запись
          </DialogTitle>
          <DialogDescription>
            {book.isSuccess ? "Готово" : !service ? "Выберите услугу" : !date ? "Выберите день" : !slot ? "Выберите время" : "Ваши контакты"}
          </DialogDescription>
        </DialogHeader>

        {book.isSuccess ? (
          <div className="text-center space-y-3 py-4" data-testid="block-booking-success">
            <CheckCircle2 className="w-12 h-12 mx-auto text-primary" />
            <p className="font-semibold">Вы записаны</p>
            <p className="text-sm text-muted-foreground">Мастер: {specialistName}</p>
            <p className="text-sm text-muted-foreground">{service?.title}, {date && fmtDate(date)} в {slot?.time}</p>
            <Button className="w-full" onClick={() => onOpenChange(false)}>Хорошо</Button>
          </div>
        ) : !service ? (
          servicesQuery.isLoading ? <p className="text-sm text-muted-foreground">Загружаем услуги…</p>
          : servicesQuery.error ? <p className="text-sm text-destructive">{(servicesQuery.error as Error).message}</p>
          : !services.length ? <p className="text-sm text-muted-foreground">Нет услуг для онлайн-записи</p>
          : <ul className="space-y-2">
            {services.map((s) => (
              <li key={s.id}>
                <button type="button" onClick={() => setService(s)} className="w-full text-left rounded-xl border p-3 hover:bg-muted/50" data-testid={`button-service-${s.id}`}>
                  <p className="font-medium">{s.title}</p>
                  <p className="text-xs text-muted-foreground">{[fmtPrice(s), s.durationMinutes ? `${s.durationMinutes} мин` : ""].filter(Boolean).join(" · ")}</p>
                </button>
              </li>
            ))}
          </ul>
        ) : !date ? (
          dates.isLoading ? <p className="text-sm text-muted-foreground">Загружаем дни…</p>
          : dates.error ? <p className="text-sm text-destructive">{(dates.error as Error).message}</p>
          : !dates.data?.dates.length ? <p className="text-sm text-muted-foreground">Свободных дней нет</p>
          : <div className="grid grid-cols-3 gap-2">
              {dates.data.dates.map((d) => (
                <Button key={d} variant="outline" onClick={() => setDate(d)} data-testid={`button-date-${d}`}>{fmtDate(d)}</Button>
              ))}
            </div>
        ) : !slot ? (
          times.isLoading ? <p className="text-sm text-muted-foreground">Загружаем время…</p>
          : times.error ? <p className="text-sm text-destructive">{(times.error as Error).message}</p>
          : !times.data?.times.length ? <p className="text-sm text-muted-foreground">На этот день свободного времени нет</p>
          : <div className="grid grid-cols-4 gap-2">
              {times.data.times.map((t) => (
                <Button key={t.datetime} variant="outline" onClick={() => setSlot(t)} data-testid={`button-time-${t.time}`}>{t.time}</Button>
              ))}
            </div>
        ) : (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); book.mutate(); }}>
            <p className="text-sm rounded-xl bg-muted/60 p-3">{service.title}, {fmtDate(date)} в {slot.time}</p>
            <label className="block text-sm font-medium space-y-1.5">
              <span>Имя</span>
              <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} className="h-11" data-testid="input-booking-name" />
            </label>
            <label className="block text-sm font-medium space-y-1.5">
              <span>Номер WhatsApp</span>
              <Input type="tel" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} className="h-11" placeholder="+7 701 123 45 67" data-testid="input-booking-phone" />
            </label>
            <label className="flex items-start gap-2 text-xs text-muted-foreground">
              <Checkbox checked={consent} onCheckedChange={(v) => setConsent(v === true)} className="mt-0.5" data-testid="checkbox-booking-consent" />
              <span>
                Соглашаюсь получать сообщения от Rateus в WhatsApp. Принимаю{" "}
                <Link href="/terms" className="underline">условия</Link> и{" "}
                <Link href="/privacy" className="underline">политику конфиденциальности</Link>.
              </span>
            </label>
            {book.error && <p role="alert" className="text-sm text-destructive">{(book.error as Error).message}</p>}
            <Button type="submit" className="w-full h-11" disabled={book.isPending || !name.trim() || phone.replace(/\D/g, "").length < 11 || !consent} data-testid="button-booking-submit">
              <Calendar className="w-4 h-4 mr-2" />
              {book.isPending ? "Записываем…" : "Записаться"}
            </Button>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
