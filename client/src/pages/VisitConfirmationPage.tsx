import { visitText } from "@/lib/visit-text";
import { useMemo, useState } from "react";
import { useRoute } from "wouter";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowRight,
  CalendarDays,
  Check,
  CheckCircle2,
  Clock3,
  Loader2,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import { type BrowserLocation, type GeoStatus } from "./manualPresenceLocation";
import PhotoThumbnail from "@/components/PhotoThumbnail";
import ManualVisitReview from "@/components/ManualVisitReview";

type ConfirmationStatus = "pending" | "confirmed" | "declined" | "expired" | "superseded" | "postponed" | "still_in_service";
type ConfirmationAnswer =
  | { answer: "yes"; attemptId?: string; location?: BrowserLocation; geoStatus?: GeoStatus }
  | { answer: "no" | "still_in_service" }
  | { answer: "postponed"; appointmentDate?: string; appointmentTime?: string };

type Confirmation = {
  status: ConfirmationStatus;
  specialistName: string;
  specialistImageUrl?: string | null;
  appointmentTime: string | null;
  appointmentTimeKnown: boolean;
  appointmentTimeIsDateOnly: boolean;
  reviewUrl?: string | null;
  manualPresence?: boolean;
  expectedEnd?: string;
  expiresAt?: string;
  geoAllowed?: boolean;
  canReschedule?: boolean;
  reviewSubmitted?: boolean;
};

type ApiError = Error & { status?: number };

async function getConfirmation(token: string): Promise<Confirmation> {
  const response = await fetch(`/api/visit-confirmations/${encodeURIComponent(token)}`);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body?.message || visitText("Не удалось загрузить подтверждение", "Растауды жүктеу мүмкін болмады")) as ApiError;
    error.status = response.status;
    throw error;
  }
  return body;
}

async function respondToConfirmation(token: string, answer: ConfirmationAnswer): Promise<Confirmation> {
  const response = await fetch(`/api/visit-confirmations/${encodeURIComponent(token)}/respond`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(answer),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body?.message || visitText("Не удалось сохранить ответ", "Жауапты сақтау мүмкін болмады")) as ApiError;
    error.status = response.status;
    throw error;
  }
  return body;
}

function openReview(link: string) {
  const url = new URL(link, window.location.href);
  if (visitText('ru', 'kz') === 'kz') url.searchParams.set('lang', 'kz');
  window.location.assign(url.href);
}

function formatAppointmentTime(value: string | null, dateOnly = false) {
  if (!value) return visitText("Дата визита пока не указана", "Визит күні әзірге көрсетілмеген");
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  if (dateOnly) {
    return new Intl.DateTimeFormat(visitText("ru-KZ", "kk-KZ"), {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "Asia/Almaty",
    }).format(date);
  }
  return new Intl.DateTimeFormat(visitText("ru-KZ", "kk-KZ"), {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Almaty",
  }).format(date);
}

function formatAlmatyDateOnly(value: Date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: "Asia/Almaty",
  }).formatToParts(value);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function addAlmatyCalendarDays(value: string, days: number) {
  const [year, month, day] = value.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  return shifted.toISOString().slice(0, 10);
}

function BrandMark() {
  return (
    <div className="flex items-center gap-2 text-foreground" aria-label="Rateus">
      <span className="flex h-8 w-8 items-center justify-center rounded-[11px] bg-primary text-primary-foreground shadow-sm">
        <Check className="h-4 w-4" strokeWidth={3} />
      </span>
      <span className="font-display text-[17px] font-bold tracking-[-0.04em]">rateus</span>
    </div>
  );
}

function ScreenShell({ children }: { children: React.ReactNode }) {
  return (
    <main className="relative flex min-h-[100dvh] items-center justify-center overflow-hidden bg-background px-5 py-8 text-foreground sm:px-6">
      <div className="pointer-events-none absolute -left-24 -top-28 h-64 w-64 rounded-full bg-accent/60 blur-3xl" />
      <div className="pointer-events-none absolute -bottom-32 -right-24 h-72 w-72 rounded-full bg-secondary/70 blur-3xl" />
      <div className="relative z-10 w-full max-w-[430px] animate-in">{children}</div>
    </main>
  );
}

function StatusIcon({ tone = "soft", children }: { tone?: "soft" | "success" | "quiet" | "error"; children: React.ReactNode }) {
  const tones = {
    soft: "bg-accent text-accent-foreground",
    success: "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400",
    quiet: "bg-muted text-muted-foreground",
    error: "bg-amber-500/12 text-amber-700 dark:text-amber-400",
  };
  return <div className={`mx-auto flex h-16 w-16 items-center justify-center rounded-[22px] ${tones[tone]}`}>{children}</div>;
}

function TerminalScreen({
  icon,
  tone,
  title,
  text,
  action,
}: {
  icon: React.ReactNode;
  tone?: "success" | "quiet" | "error";
  title: string;
  text?: string;
  action?: React.ReactNode;
}) {
  return (
    <ScreenShell>
      <div className="text-center">
        <BrandMark />
        <div className="mt-16">
          <StatusIcon tone={tone}>{icon}</StatusIcon>
          <h1 className="mt-7 font-display text-[29px] font-bold leading-[1.08] tracking-[-0.045em]">{title}</h1>
          {text && <p className="mx-auto mt-4 max-w-[320px] text-[15px] leading-6 text-muted-foreground">{text}</p>}
          {action && <div className="mt-8">{action}</div>}
        </div>
        <p className="mt-20 text-xs text-muted-foreground/70">{visitText("Сервис подтверждения визитов Rateus", "Rateus визитті растау қызметі")}</p>
      </div>
    </ScreenShell>
  );
}

export default function VisitConfirmationPage() {
  const [, params] = useRoute("/visit-confirm/:token");
  const token = params?.token || "";
  const [submitted, setSubmitted] = useState<Confirmation | null>(null);
  const [showPostpone, setShowPostpone] = useState(false);
  const [appointmentDate, setAppointmentDate] = useState("");
  const [appointmentClock, setAppointmentClock] = useState("");
  const [locationError, setLocationError] = useState("");
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewSuccess, setReviewSuccess] = useState<"saved" | "already" | null>(null);
  const [reviewConfirmed, setReviewConfirmed] = useState(false);

  const confirmationQuery = useQuery<Confirmation, ApiError>({
    queryKey: ["/api/visit-confirmations", token],
    queryFn: () => getConfirmation(token),
    enabled: Boolean(token),
    retry: false,
  });

  const respondMutation = useMutation<Confirmation, ApiError, ConfirmationAnswer>({
    mutationFn: (answer) => respondToConfirmation(token, answer),
    onSuccess: (result, answer) => {
      if (answer.answer === "yes" && !result.manualPresence && result.reviewUrl) {
        openReview(result.reviewUrl);
        return;
      }
      setSubmitted(result);
    },
  });

  const confirmation = submitted || confirmationQuery.data;
  const displayTime = useMemo(
    () => (
      confirmation
        ? formatAppointmentTime(confirmation.appointmentTime, confirmation.appointmentTimeIsDateOnly)
        : ""
    ),
    [confirmation],
  );

  if (!token || confirmationQuery.isError) {
    const isInvalid = !token || confirmationQuery.error?.status === 404;
    return (
      <TerminalScreen
        tone="error"
        icon={<AlertCircle className="h-7 w-7" />}
        title={isInvalid ? visitText("Ссылка не найдена", "Сілтеме табылмады") : visitText("Не удалось открыть ссылку", "Сілтемені ашу мүмкін болмады")}
        text={
          isInvalid
            ? visitText("Проверьте ссылку в сообщении WhatsApp. Возможно, она неполная или больше не существует.", "WhatsApp хабарламасындағы сілтемені тексеріңіз. Ол толық емес немесе жарамсыз болуы мүмкін.")
            : visitText("Проверьте подключение к интернету и попробуйте ещё раз.", "Интернет байланысын тексеріп, қайта көріңіз.")
        }
        action={
          !isInvalid ? (
            <button
              type="button"
              onClick={() => confirmationQuery.refetch()}
              className="inline-flex h-12 items-center justify-center gap-2 rounded-xl border border-border bg-card px-5 text-sm font-semibold shadow-sm transition-transform hover:bg-muted active:scale-[0.98]"
              data-testid="button-retry-confirmation"
            >
              <RefreshCw className="h-4 w-4" /> {visitText("Попробовать ещё раз", "Қайта көру")}
            </button>
          ) : undefined
        }
      />
    );
  }

  if (confirmationQuery.isLoading) {
    return (
      <ScreenShell>
        <div className="animate-pulse">
          <div className="flex justify-center"><div className="h-8 w-24 rounded-lg bg-muted" /></div>
          <div className="mx-auto mt-16 h-16 w-16 rounded-[22px] bg-muted" />
          <div className="mx-auto mt-7 h-9 w-64 rounded-lg bg-muted" />
          <div className="mx-auto mt-4 h-12 w-72 rounded-lg bg-muted/80" />
          <div className="mt-9 rounded-2xl border border-border bg-card p-5"><div className="h-20 rounded-xl bg-muted" /></div>
        </div>
      </ScreenShell>
    );
  }

  if (!confirmation) return null;

  if (confirmation.manualPresence && (reviewSuccess || confirmation.reviewSubmitted)) {
    // One review per visit: a reopened link shows the final state, never the form again.
    const already = reviewSuccess === "already" || (!reviewSuccess && confirmation.reviewSubmitted);
    return (
      <TerminalScreen
        tone="success"
        icon={<CheckCircle2 className="h-7 w-7" />}
        title={already ? visitText("Отзыв уже оставлен", "Пікір қалдырылған") : visitText("Спасибо за отзыв!", "Пікіріңізге рақмет!")}
      />
    );
  }

  if (confirmation.status === "expired" || confirmation.status === "superseded") {
    return (
      <TerminalScreen
        tone="quiet"
        icon={<Clock3 className="h-7 w-7" />}
        title={confirmation.status === "expired" ? visitText("Подтверждение устарело", "Растау мерзімі өтті") : visitText("Ссылка больше не действует", "Сілтеме енді жарамсыз")}
        text={
          confirmation.status === "expired"
            ? visitText("Срок действия этого подтверждения визита закончился.", "Бұл визитті растау мерзімі аяқталды.")
            : visitText("Для этого визита уже создано другое подтверждение.", "Бұл визитке басқа растау жасалған.")
        }
      />
    );
  }

  if (!confirmation.manualPresence && (confirmation.status === "confirmed" || (submitted && submitted.status === "confirmed"))) {
    return (
      <TerminalScreen
        tone="success"
        icon={<CheckCircle2 className="h-7 w-7" />}
        title={visitText("Визит подтверждён", "Визит расталды")}
        text={visitText(`Спасибо, что подтвердили визит к ${confirmation.specialistName}.`, `${confirmation.specialistName} маманына барғаныңызды растағаныңызға рақмет.`)}
        action={
          confirmation.reviewUrl ? (
            <button
              type="button"
              onClick={() => openReview(confirmation.reviewUrl!)}
              className="inline-flex h-12 items-center justify-center gap-2 rounded-xl bg-primary px-6 text-sm font-semibold text-primary-foreground shadow-sm transition-transform hover:opacity-90 active:scale-[0.98]"
              data-testid="button-open-review"
            >
              {visitText("Оставить отзыв", "Пікір қалдыру")} <ArrowRight className="h-4 w-4" />
            </button>
          ) : undefined
        }
      />
    );
  }

  if (confirmation.status === "declined") {
    return (
      <TerminalScreen
        tone="quiet"
        icon={<Check className="h-7 w-7" />}
        title={visitText("Ответ сохранён", "Жауап сақталды")}
        text={visitText("Мы отметили, что визит не состоялся. Спасибо, что сообщили.", "Визит болмағанын белгіледік. Хабарлағаныңызға рақмет.")}
      />
    );
  }

  if (confirmation.status === "postponed") {
    const stillInService = confirmation.manualPresence && respondMutation.variables?.answer === "still_in_service";
    return (
      <TerminalScreen
        tone="success"
        icon={<CalendarDays className="h-7 w-7" />}
        title={stillInService ? "Ответ сохранён" : visitText("Новая дата сохранена", "Жаңа күн сақталды")}
        text={confirmation.manualPresence
          ? stillInService
            ? visitText("Мы отметили, что услуга ещё продолжается. Если потребуется, вам придёт новое подтверждение.", "Қызмет әлі аяқталмағанын белгіледік. Қажет болса, жаңа растау жіберіледі.")
            : visitText("Спасибо. Время визита обновлено. Если визит состоится, мы отправим новое подтверждение.", "Рақмет. Визит уақыты жаңартылды. Визит болса, жаңа растау жібереміз.")
          : visitText(`Новая дата визита: ${displayTime}. После этой даты мы отправим ещё одно подтверждение в WhatsApp.`, `Визиттің жаңа күні: ${displayTime}. Осы күннен кейін WhatsApp арқылы тағы бір растау жібереміз.`)}
      />
    );
  }

  if (confirmation.status === "still_in_service") {
    return (
      <TerminalScreen
        tone="quiet"
        icon={<Clock3 className="h-7 w-7" />}
        title={visitText("Спасибо за ответ", "Жауабыңызға рақмет")}
        text={visitText("Мы отметили, что услуга ещё продолжается. Если потребуется, вам придёт новое подтверждение.", "Қызмет әлі аяқталмағанын белгіледік. Қажет болса, жаңа растау жіберіледі.")}
      />
    );
  }

  const isResponding = respondMutation.isPending || reviewBusy;
  const tomorrow = addAlmatyCalendarDays(formatAlmatyDateOnly(new Date()), 1);
  return (
    <ScreenShell>
      <div>
        <BrandMark />
        <div className="mt-12 text-center">
          <p className="text-sm font-medium text-muted-foreground">{confirmation.manualPresence ? visitText("Отзыв о визите", "Визит туралы пікір") : visitText("Подтверждение визита", "Визитті растау")}</p>
          <h1 className="mt-3 font-display text-[30px] font-bold leading-[1.08] tracking-[-0.05em]">
            {confirmation.manualPresence ? visitText("Как прошёл визит?", "Визит қалай өтті?") : visitText(`Вы посетили ${confirmation.specialistName}?`, `Сіз ${confirmation.specialistName} маманына бардыңыз ба?`)}
          </h1>
          <p className="mx-auto mt-4 max-w-[330px] text-[15px] leading-6 text-muted-foreground">
            {confirmation.manualPresence ? visitText("Выберите оценку. Комментарий и остальные детали можно добавить по желанию.", "Баға беріңіз. Пікір мен басқа мәліметтерді қалауыңызша қоса аласыз.") : visitText("Подтвердите информацию о визите, чтобы Rateus показывал только реальные отзывы.", "Rateus тек шынайы пікірлерді көрсетуі үшін визит туралы ақпаратты растаңыз.")}
          </p>
        </div>

        <section className="mt-8 overflow-hidden rounded-[24px] border border-border/80 bg-card shadow-[0_14px_40px_hsl(var(--primary)/0.06)]">
          <div className="flex items-center gap-4 border-b border-border/70 p-5">
            {confirmation.specialistImageUrl ? (
              <PhotoThumbnail
                src={confirmation.specialistImageUrl}
                alt=""
                className="h-14 w-14 rounded-[18px] object-cover"
                data-testid="img-specialist"
              />
            ) : null}
            <div className="min-w-0">
              <p className="text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">{visitText("Специалист", "Маман")}</p>
              <h2 className="mt-1 truncate font-display text-lg font-semibold">{confirmation.specialistName}</h2>
            </div>
          </div>
          <div className="flex items-start gap-3 p-5">
            <CalendarDays className="mt-0.5 h-5 w-5 shrink-0 text-accent-foreground" />
            <div>
              <p className="text-xs font-medium uppercase tracking-[0.12em] text-muted-foreground">
                {confirmation.appointmentTimeIsDateOnly ? visitText("Дата визита", "Визит күні") : visitText("Дата и время", "Күні мен уақыты")}
              </p>
              <p className="mt-1 text-[15px] font-semibold capitalize leading-6" data-testid="text-appointment-time">{displayTime}</p>
            </div>
          </div>
        </section>

        {confirmation.manualPresence && <ManualVisitReview key={token} token={token} geoAllowed={!reviewConfirmed && confirmation.geoAllowed} expectedEnd={confirmation.expectedEnd} disabled={respondMutation.isPending} onBusyChange={setReviewBusy} onConfirmed={() => setReviewConfirmed(true)} onSuccess={(already) => setReviewSuccess(already ? "already" : "saved")} />}
        {locationError && (
          <div className="mt-4 rounded-2xl border border-amber-500/25 bg-amber-500/8 p-4 text-sm text-amber-800 dark:text-amber-300" role="alert">
            {locationError}
          </div>
        )}
        {respondMutation.isError && (
          <div className="mt-4 flex items-start gap-3 rounded-2xl border border-amber-500/25 bg-amber-500/8 p-4 text-sm leading-5 text-amber-800 dark:text-amber-300" role="alert" data-testid="text-response-error">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{visitText(respondMutation.error.message || "Ответ не сохранился. Попробуйте ещё раз.", "Жауап сақталмады. Қайта көріңіз.")}</span>
          </div>
        )}

        {!reviewSuccess && !reviewConfirmed && confirmation.status !== "confirmed" && <SecondaryActions manual={Boolean(confirmation.manualPresence)}>
        <div className="mt-6 grid gap-3">
          {!confirmation.manualPresence && <button
            type="button"
            onClick={() => respondMutation.mutate({ answer: "yes" })}
            disabled={isResponding}
            className="group flex h-14 w-full items-center justify-center gap-2 rounded-2xl bg-primary text-[15px] font-semibold text-primary-foreground shadow-[0_8px_20px_hsl(var(--primary)/0.16)] transition-transform hover:opacity-90 active:scale-[0.985] disabled:cursor-wait disabled:opacity-65"
            data-testid="button-confirm-yes"
          >
            {respondMutation.isPending && respondMutation.variables?.answer === "yes" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" strokeWidth={2.5} />}
            {visitText("Да, я был(а)", "Иә, бардым")}
          </button>}
          {confirmation.manualPresence && (
            <button
              type="button"
              onClick={() => respondMutation.mutate({ answer: "still_in_service" })}
              disabled={isResponding}
              className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl border border-border bg-card text-sm font-semibold text-foreground transition-colors hover:bg-muted disabled:opacity-65"
              data-testid="button-still-in-service"
            >
              {respondMutation.isPending && respondMutation.variables?.answer === "still_in_service" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Clock3 className="h-4 w-4" />}
              {visitText("Ещё на услуге", "Қызмет әлі аяқталған жоқ")}
            </button>
          )}
          <button
            type="button"
            onClick={() => respondMutation.mutate({ answer: "no" })}
            disabled={isResponding}
            className="flex h-14 w-full items-center justify-center gap-2 rounded-2xl border border-border bg-card text-[15px] font-semibold text-foreground transition-colors hover:bg-muted active:scale-[0.985] disabled:cursor-wait disabled:opacity-65"
            data-testid="button-confirm-no"
          >
            {isResponding && respondMutation.variables?.answer === "no" ? <Loader2 className="h-4 w-4 animate-spin" /> : <X className="h-4 w-4" />}
            {visitText("Нет / отменено", "Жоқ / бас тарттым")}
          </button>
          {(!confirmation.manualPresence || confirmation.canReschedule !== false) && (!showPostpone ? (
            <button
              type="button"
              onClick={() => setShowPostpone(true)}
              disabled={isResponding}
              className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl text-[14px] font-semibold text-muted-foreground hover:bg-muted"
              data-testid="button-confirm-postponed"
            >
              <CalendarDays className="h-4 w-4" /> {visitText("Визит перенесён", "Визит басқа күнге ауысты")}
            </button>
          ) : (
            <div className="rounded-2xl border border-border bg-card p-4">
              <label htmlFor="postponed-date" className="block text-sm font-semibold">
                {visitText("Новая дата визита", "Визиттің жаңа күні")}
              </label>
              <input
                id="postponed-date"
                type="date"
                min={confirmation.manualPresence ? formatAlmatyDateOnly(new Date()) : tomorrow}
                value={appointmentDate}
                onChange={(event) => setAppointmentDate(event.target.value)}
                className="mt-3 h-12 w-full rounded-xl border border-border bg-background px-3"
                data-testid="input-postponed-date"
              />
              {confirmation.manualPresence && (
                <>
                  <label htmlFor="postponed-time" className="mt-3 block text-sm font-semibold">{visitText("Новое время визита", "Визиттің жаңа уақыты")}</label>
                  <input
                    id="postponed-time"
                    type="time"
                    value={appointmentClock}
                    onChange={(event) => setAppointmentClock(event.target.value)}
                    className="mt-3 h-12 w-full rounded-xl border border-border bg-background px-3"
                    data-testid="input-postponed-time"
                  />
                </>
              )}
              <button
                type="button"
                onClick={() => {
                  if (confirmation.manualPresence) {
                    const next = new Date(`${appointmentDate}T${appointmentClock}`);
                    if (!Number.isNaN(next.getTime()) && next.getTime() > Date.now()) {
                      respondMutation.mutate({ answer: "postponed", appointmentTime: next.toISOString() });
                    } else {
                      setLocationError(visitText("Укажите будущие дату и время визита.", "Алдағы визиттің күні мен уақытын көрсетіңіз."));
                    }
                  } else {
                    respondMutation.mutate({ answer: "postponed", appointmentDate });
                  }
                }}
                disabled={isResponding || !appointmentDate || (confirmation.manualPresence && !appointmentClock)}
                className="mt-3 flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-primary text-sm font-semibold text-primary-foreground disabled:opacity-50"
                data-testid="button-save-postponed-date"
              >
                {isResponding && respondMutation.variables?.answer === "postponed" && <Loader2 className="h-4 w-4 animate-spin" />}
                {visitText("Сохранить новую дату", "Жаңа күнді сақтау")}
              </button>
            </div>
          ))}
        </div>
        </SecondaryActions>}
        <div className="mt-7 flex items-center justify-center gap-2 text-xs text-muted-foreground">
          <ShieldCheck className="h-4 w-4 text-accent-foreground" />
          <span>{visitText("Ваш ответ защищён и нужен для точности отзывов", "Жауабыңыз қорғалған және пікірлердің дәлдігі үшін қажет")}</span>
        </div>
      </div>
    </ScreenShell>
  );
}

function SecondaryActions({ manual, children }: { manual: boolean; children: React.ReactNode }) {
  if (!manual) return <>{children}</>;
  return (
    <details className="mt-6 rounded-2xl border border-border bg-card p-4">
      <summary className="cursor-pointer text-sm font-semibold text-muted-foreground">{visitText("Визит не состоялся или ещё продолжается?", "Визит болған жоқ па немесе әлі аяқталмады ма?")}</summary>
      {children}
    </details>
  );
}