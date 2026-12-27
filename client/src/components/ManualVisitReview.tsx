import { visitText } from "@/lib/visit-text";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { AlertCircle, MapPin } from "lucide-react";
import { InteractiveStarRating } from "@/components/ui/animations";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { submitManualVisitReview } from "@/lib/manualVisitReview";
import { getFreshBrowserLocation, type BrowserLocation, type GeoStatus } from "@/pages/manualPresenceLocation";

type Props = {
  token: string;
  geoAllowed?: boolean;
  expectedEnd?: string;
  disabled?: boolean;
  onBusyChange: (busy: boolean) => void;
  onSuccess: (alreadySubmitted: boolean) => void;
  onConfirmed: () => void;
};

type LocationAttempt = { id: string; expiresAt: number; receivedAt: number };
const expiredLocationMessage = visitText("Время проверки местоположения истекло. Отзыв можно отправить без геолокации.", "Орналасқан жерді тексеру уақыты аяқталды. Пікірді онсыз да жібере аласыз.");

const geoMessages: Record<GeoStatus, string> = {
  success: visitText("Геопозиция получена", "Орналасқан жер анықталды"),
  unsupported: visitText("Браузер не поддерживает геолокацию. Отзыв можно отправить без неё.", "Браузер геолокацияны қолдамайды. Пікірді онсыз да жібере аласыз."),
  insecure: visitText("На этом соединении геолокация недоступна. Отзыв можно отправить без неё.", "Бұл байланыста геолокация қолжетімсіз. Пікірді онсыз да жібере аласыз."),
  denied: visitText("Доступ к местоположению не разрешён. Можно повторить попытку или оставить отзыв без него.", "Геолокацияға рұқсат берілмеді. Қайта көріңіз немесе пікірді онсыз жіберіңіз."),
  timeout: visitText("Браузер не успел определить местоположение. Можно повторить попытку или продолжить без него.", "Браузер орналасқан жерді анықтап үлгермеді. Қайта көріңіз немесе онсыз жалғастырыңыз."),
  unavailable: visitText("Не удалось определить местоположение. Можно повторить попытку или продолжить без него.", "Орналасқан жер анықталмады. Қайта көріңіз немесе онсыз жалғастырыңыз."),
  skipped: visitText("Отзыв будет отправлен без геолокации.", "Пікір геолокациясыз жіберіледі."),
};

export default function ManualVisitReview({ token, geoAllowed, expectedEnd, disabled, onBusyChange, onSuccess, onConfirmed }: Props) {
  const [rating, setRating] = useState(0);
  const [hoveredStar, setHoveredStar] = useState(0);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now);
  const [attempt, setAttempt] = useState<LocationAttempt>();
  const [geoError, setGeoError] = useState("");
  const [geoPending, setGeoPending] = useState(false);
  const [geoStatus, setGeoStatus] = useState<GeoStatus>("skipped");
  const [geoDecided, setGeoDecided] = useState(false);
  const [geoDialogOpen, setGeoDialogOpen] = useState(false);
  const [location, setLocation] = useState<BrowserLocation>();
  const geoDialogAllowRef = useRef<HTMLButtonElement>(null);
  const submitButtonRef = useRef<HTMLButtonElement>(null);
  const requestRef = useRef(0);
  const submitLock = useRef(false);
  const attemptRequest = useRef<Promise<LocationAttempt> | null>(null);
  const savedAttempt = useRef<LocationAttempt>();
  const alive = useRef(true);
  const deadline = expectedEnd ? new Date(expectedEnd).getTime() + 2 * 60 * 60 * 1000 : NaN;
  const canLocate = geoAllowed === true && (!Number.isFinite(deadline) || now < deadline);
  const attemptExpired = Boolean(attempt && now >= attempt.expiresAt);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; ++requestRef.current; };
  }, []);

  useEffect(() => {
    if (!geoAllowed) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [geoAllowed, deadline]);

  const getAttempt = (): Promise<LocationAttempt> => {
    if (savedAttempt.current) return Promise.resolve(savedAttempt.current);
    if (attemptRequest.current) return attemptRequest.current;
    const preparation = (async (): Promise<LocationAttempt> => {
        const response = await fetch(`/api/visit-confirmations/${encodeURIComponent(token)}/attempt`, {
          method: "POST",
          credentials: "include",
        });
        const body = await response.json().catch(() => ({}));
        const receivedAt = Date.now();
        if (!response.ok || typeof body.id !== "string" || !body.id || typeof body.expiresAt !== "number" || !Number.isFinite(body.expiresAt)) {
          throw new Error(body.message || visitText("Не удалось подготовить геолокацию. Попробуйте снова или отправьте отзыв без неё.", "Геолокацияны дайындау мүмкін болмады. Қайта көріңіз немесе пікірді онсыз жіберіңіз."));
        }
        const issued = { id: body.id, expiresAt: body.expiresAt, receivedAt };
        // Cache the server's one immutable attempt even if this GPS request was cancelled.
        if (alive.current) savedAttempt.current = issued;
        return issued;
    })();
    attemptRequest.current = preparation;
    void preparation.then(() => { attemptRequest.current = null; }, () => { attemptRequest.current = null; });
    return preparation;
  };

  useEffect(() => {
    if (!canLocate || attemptExpired) {
      ++requestRef.current;
      setGeoPending(false);
      setLocation(undefined);
      setGeoStatus("skipped");
      if (canLocate && attemptExpired) setGeoError(expiredLocationMessage);
    }
  }, [canLocate, attemptExpired]);

  const collectLocation = () => {
    if (!canLocate || busy || disabled || geoPending) return;
    if (Number.isFinite(deadline) && Date.now() >= deadline) {
      setNow(Date.now());
      return;
    }
    if (savedAttempt.current && Date.now() >= savedAttempt.current.expiresAt) {
      setAttempt(savedAttempt.current);
      setNow(Date.now());
      setLocation(undefined);
      setGeoStatus("skipped");
      setGeoError(expiredLocationMessage);
      return;
    }
    const request = ++requestRef.current;
    setGeoDecided(true);
    const current = () => alive.current && request === requestRef.current;
    const windowOpen = () => geoAllowed === true && (!Number.isFinite(deadline) || Date.now() < deadline);
    setGeoPending(true);
    setGeoError("");
    setLocation(undefined);
    setGeoStatus("skipped");
    // Both start in the same click. No network await can consume browser activation.
    const preparation = getAttempt();
    // Keep this call synchronous in the actual button gesture (no preceding await).
    const result = getFreshBrowserLocation(window.isSecureContext, navigator.geolocation);
    void (async () => {
      try {
        const [issued, initialSample] = await Promise.all([preparation, result]);
        if (!current()) return;
        setAttempt(issued);
        if (!windowOpen() || Date.now() >= issued.expiresAt) {
          setGeoError(expiredLocationMessage);
          return;
        }
        let sample = initialSample;
        if (sample.status === "success" && sample.location && sample.location.capturedAt < issued.receivedAt) {
          // Permission was requested by the tap. Obtain a genuinely later sample;
          // never rewrite capturedAt or extend the immutable server attempt.
          sample = await getFreshBrowserLocation(window.isSecureContext, navigator.geolocation);
        }
        if (!current()) return;
        if (!windowOpen() || Date.now() >= issued.expiresAt) {
          setGeoError(expiredLocationMessage);
          return;
        }
        if (sample.location && sample.location.capturedAt < issued.receivedAt) {
          setGeoStatus("unavailable");
          return;
        }
        setGeoStatus(sample.status);
        setLocation(sample.location);
      } catch (cause) {
        if (current()) setGeoError(cause instanceof Error ? cause.message : visitText("Геолокация недоступна. Отзыв можно отправить без неё.", "Геолокация қолжетімсіз. Пікірді онсыз да жібере аласыз."));
      } finally {
        if (current()) {
          setGeoPending(false);
          setNow(Date.now());
        }
      }
    })();
  };

  const skipLocation = () => {
    setGeoDecided(true);
    ++requestRef.current;
    setGeoPending(false);
    setLocation(undefined);
    setGeoStatus("skipped");
    setGeoError("");
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitLock.current || disabled || geoPending) return;
    if (!rating) { setError(visitText("Выберите оценку от 1 до 5.", "1-ден 5-ке дейін баға таңдаңыз.")); return; }
    const locationChoiceAvailable = geoAllowed === true
      && (!Number.isFinite(deadline) || Date.now() < deadline)
      && !(savedAttempt.current && Date.now() >= savedAttempt.current.expiresAt);
    if (!geoDecided && locationChoiceAvailable) {
      setGeoDialogOpen(true);
      return;
    }
    submitLock.current = true;
    setBusy(true);
    onBusyChange(true);
    setError("");
    const usableAttempt = geoAllowed === true && (!Number.isFinite(deadline) || Date.now() < deadline) && attempt && Date.now() < attempt.expiresAt ? attempt : undefined;
    if (!usableAttempt) {
      setLocation(undefined);
      setGeoStatus("skipped");
    }
    try {
      const result = await submitManualVisitReview({
        token, rating, comment, showName: true, isPrivate: false, onConfirmed,
        ...(usableAttempt ? { attemptId: usableAttempt.id, geoStatus, ...(location ? { location } : {}) } : { geoStatus: "skipped" as const }),
      });
      setSuccess(true);
      onSuccess(result?.alreadySubmitted === true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : visitText("Отзыв не сохранился. Попробуйте ещё раз.", "Пікір сақталмады. Қайта көріңіз."));
    } finally {
      submitLock.current = false;
      setBusy(false);
      onBusyChange(false);
    }
  };

  // The page replaces the whole screen with the thank-you state.
  if (success) return null;

  return (
    <form onSubmit={submit} className="mt-6 space-y-5" data-testid="manual-visit-review">
      <fieldset disabled={busy || disabled} className="min-w-0 space-y-5 disabled:opacity-70">
        <div className="rounded-[24px] border border-border bg-card px-4 py-6">
          <p className="mb-4 text-center text-sm font-semibold">{visitText("Ваша оценка", "Бағаңыз")}</p>
          <InteractiveStarRating rating={rating} hoveredStar={hoveredStar} onRate={setRating} onHover={setHoveredStar} onLeave={() => setHoveredStar(0)} size={40} />
        </div>
        <div>
          <label htmlFor="manual-review-comment" className="text-sm font-semibold">{visitText("Комментарий", "Пікір")} <span className="font-normal text-muted-foreground">{visitText("— необязательно", "— міндетті емес")}</span></label>
          <textarea id="manual-review-comment" value={comment} onChange={(event) => setComment(event.target.value)} rows={3} placeholder={visitText("Что вам запомнилось?", "Есіңізде не қалды?")} className="mt-2 w-full resize-y rounded-2xl border border-border bg-card p-4 text-sm focus-visible:outline-primary" data-testid="input-manual-review-comment" />
        </div>
        {canLocate && (
          <section className="rounded-2xl border border-border bg-card p-4" data-testid="manual-review-location">
            <p className="flex items-center gap-2 text-sm font-semibold"><MapPin className="h-4 w-4 text-primary" />{visitText("Местоположение — по желанию", "Орналасқан жер — қалауыңызша")}</p>
            {!location && <button type="button" onClick={collectLocation} disabled={geoPending || attemptExpired} className="mt-3 min-h-14 w-full rounded-xl bg-primary px-4 py-3 text-[15px] font-semibold text-primary-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:opacity-50" data-testid="button-manual-review-location">
              {attemptExpired ? visitText("Геолокация больше недоступна", "Геолокация енді қолжетімсіз") : geoPending ? visitText("Определяем местоположение…", "Орналасқан жер анықталуда…") : visitText("Поделиться геопозицией один раз", "Орналасқан жерді бір рет бөлісу")}
            </button>}
            {(geoPending || location || geoStatus !== "skipped" || geoError) && <button type="button" onClick={skipLocation} className="mt-2 min-h-11 w-full rounded-xl px-3 text-sm text-muted-foreground" data-testid="button-manual-review-skip-location">{geoPending ? visitText("Отменить и продолжить без геолокации", "Бас тарту және геолокациясыз жалғастыру") : visitText("Продолжить без геолокации", "Геолокациясыз жалғастыру")}</button>}
            {geoError && <p className="mt-3 text-sm text-destructive" role="alert">{geoError}</p>}
            {!geoPending && !geoError && geoDecided && <p className="mt-3 text-sm leading-5 text-muted-foreground" role="status">{geoMessages[geoStatus]}</p>}
          </section>
        )}
      </fieldset>
      {error && <div className="flex gap-2 rounded-2xl border border-destructive/25 bg-destructive/5 p-4 text-sm text-destructive" role="alert" data-testid="manual-review-error"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /><span>{error}</span></div>}
      <button ref={submitButtonRef} type="submit" disabled={!rating || busy || disabled || geoPending} className="flex min-h-14 w-full items-center justify-center rounded-2xl bg-primary px-4 text-[15px] font-semibold text-primary-foreground transition-transform active:scale-[0.985] disabled:opacity-50" data-testid="button-submit-manual-review">{busy ? visitText("Сохраняем отзыв…", "Пікір сақталуда…") : visitText("Подтвердить визит и оставить отзыв", "Визитті растап, пікір қалдыру")}</button>
      <Dialog open={geoDialogOpen} onOpenChange={setGeoDialogOpen}>
        <DialogContent
          className="rounded-2xl"
          onOpenAutoFocus={() => geoDialogAllowRef.current?.focus()}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            submitButtonRef.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle className="pr-6 leading-snug">{visitText("Поделиться геопозицией?", "Орналасқан жерді бөлісесіз бе?")}</DialogTitle>
            <DialogDescription className="text-sm leading-6">{visitText("Это поможет проверить место визита. Вы можете оставить отзыв и без геолокации.", "Бұл визит орнын тексеруге көмектеседі. Пікірді геолокациясыз да қалдыра аласыз.")}</DialogDescription>
          </DialogHeader>
          <button
            ref={geoDialogAllowRef}
            type="button"
            disabled={busy || disabled || geoPending || !canLocate || attemptExpired}
            onClick={() => {
              collectLocation();
              setGeoDialogOpen(false);
            }}
            className="min-h-14 w-full rounded-xl bg-primary px-4 py-3 text-[15px] font-semibold text-primary-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:opacity-50"
            data-testid="button-manual-review-dialog-location"
          >{visitText("Поделиться геопозицией один раз", "Орналасқан жерді бір рет бөлісу")}</button>
          <button
            type="button"
            onClick={() => {
              skipLocation();
              setGeoDialogOpen(false);
            }}
            className="min-h-12 w-full rounded-xl border border-border px-4 py-3 text-[15px] font-medium focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            data-testid="button-manual-review-dialog-skip-location"
          >{visitText("Продолжить без геолокации", "Геолокациясыз жалғастыру")}</button>
        </DialogContent>
      </Dialog>
    </form>
  );
}
