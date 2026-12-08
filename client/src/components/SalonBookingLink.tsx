import { useState } from "react";
import { CalendarCheck, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { queryClient } from "@/lib/queryClient";

interface Master { id: number; name: string; specialization: string | null; avatar: string | null; bookable: boolean; match: boolean }

async function call(method: string, url: string, body?: unknown) {
  const r = await fetch(url, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.message || "Ошибка");
  return data;
}

/**
 * Online booking in Rateus by the salon's public Altegio link, for masters whose
 * salon has not installed our Altegio app. Booking only: no reviews from these visits.
 */
export function SalonBookingLink({ specialist }: { specialist: any }) {
  const [open, setOpen] = useState(false);
  const [link, setLink] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [found, setFound] = useState<{ locationId: number; masters: Master[]; single: boolean } | null>(null);
  const [showAll, setShowAll] = useState(false);
  const linked = !!specialist?.bookingStaffId;
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["/api/specialists", specialist.id] });

  const close = (v: boolean) => {
    setOpen(v);
    if (!v) { setFound(null); setError(""); setShowAll(false); }
  };

  async function search() {
    setBusy(true); setError("");
    try { setFound(await call("POST", "/api/specialist/booking-link/candidates", { link })); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function pick(m: Master) {
    setBusy(true); setError("");
    try {
      await call("POST", "/api/specialist/booking-link", { locationId: found!.locationId, staffId: m.id });
      await refresh();
      close(false);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  async function unlink() {
    setBusy(true);
    try { await call("DELETE", "/api/specialist/booking-link"); await refresh(); }
    finally { setBusy(false); }
  }

  const single = found?.single && !showAll ? found.masters[0] : null;
  const list = found ? (showAll || !found.single ? found.masters : []) : [];

  return (
    <div className="rounded-lg border p-3 space-y-2" data-testid="card-salon-booking-link">
      <div className="flex items-center gap-2">
        <CalendarCheck className="w-4 h-4 text-primary shrink-0" />
        <p className="text-sm font-medium">Онлайн-запись прямо в Rateus</p>
      </div>
      {linked ? (
        <>
          <p className="text-xs text-muted-foreground" data-testid="text-salon-booking-linked">
            Подключено: {specialist.bookingStaffName || "вы"} в онлайн-записи салона. Клиенты записываются кнопкой «Записаться» в вашем профиле, запись попадает в журнал салона. Отзывы по этим записям не собираются.
          </p>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void unlink()} data-testid="button-salon-booking-unlink">
            Отключить
          </Button>
        </>
      ) : (
        <>
          <p className="text-xs text-muted-foreground">
            Если салон работает в Altegio, вставьте ссылку на онлайн-запись салона — клиенты смогут записаться к вам, не уходя из Rateus.
          </p>
          <Button size="sm" variant="outline" onClick={() => setOpen(true)} data-testid="button-salon-booking-open">
            Подключить по ссылке салона
          </Button>
        </>
      )}

      <Dialog open={open} onOpenChange={close}>
        <DialogContent className="max-w-md max-h-[90dvh] overflow-y-auto" data-testid="dialog-salon-booking-link">
          <DialogHeader>
            <DialogTitle>{single ? "Это вы?" : found ? "Выберите себя" : "Ссылка на запись салона"}</DialogTitle>
            <DialogDescription>
              {found ? "Мастера из онлайн-записи салона" : "Например, https://n123456.alteg.io"}
            </DialogDescription>
          </DialogHeader>

          {!found && (
            <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); void search(); }}>
              <Input value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://n123456.alteg.io" className="h-11" data-testid="input-salon-link" />
              <Button type="submit" className="w-full h-11" disabled={busy || link.trim().length < 3} data-testid="button-salon-link-search">
                {busy && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}Найти меня
              </Button>
            </form>
          )}

          {single && (
            <div className="space-y-3 text-center">
              <MasterCard m={single} />
              <Button className="w-full h-11" disabled={busy} onClick={() => void pick(single)} data-testid="button-salon-master-yes">
                {busy && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}Да, это я
              </Button>
              <Button variant="ghost" className="w-full" onClick={() => setShowAll(true)} data-testid="button-salon-master-no">
                Нет, показать всех
              </Button>
            </div>
          )}

          {list.length > 0 && (
            <ul className="space-y-2">
              {list.map((m) => (
                <li key={m.id}>
                  <button type="button" disabled={busy} onClick={() => void pick(m)} className="w-full text-left rounded-xl border p-2 hover:bg-muted/50 disabled:opacity-60" data-testid={`button-salon-master-${m.id}`}>
                    <MasterCard m={m} row />
                  </button>
                </li>
              ))}
            </ul>
          )}

          {error && <p role="alert" className="text-sm text-destructive" data-testid="text-salon-link-error">{error}</p>}
          {found && (
            <Button variant="ghost" size="sm" onClick={() => { setFound(null); setShowAll(false); setError(""); }}>
              Другая ссылка
            </Button>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function MasterCard({ m, row }: { m: Master; row?: boolean }) {
  const img = m.avatar
    ? <img src={m.avatar} alt="" className={`${row ? "w-12 h-12" : "w-24 h-24 mx-auto"} rounded-full object-cover bg-muted shrink-0`} />
    : <div className={`${row ? "w-12 h-12" : "w-24 h-24 mx-auto"} rounded-full bg-muted flex items-center justify-center font-semibold shrink-0`}>{m.name.slice(0, 1)}</div>;
  const text = (
    <div className={row ? "min-w-0" : ""}>
      <p className="font-semibold truncate">{m.name}</p>
      <p className="text-xs text-muted-foreground truncate">
        {m.specialization || "Мастер"}{!m.bookable && " · онлайн-запись выключена"}
      </p>
    </div>
  );
  return row ? <div className="flex items-center gap-3">{img}{text}</div> : <div className="space-y-2">{img}{text}</div>;
}
