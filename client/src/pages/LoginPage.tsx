import { useEffect, useRef, useState } from "react";
import { Link, useSearch } from "wouter";
import { ArrowRight, Search, Star, UserPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { LegalFooter } from "@/components/LegalFooter";
import { normalizeClaimPhone, CLAIM_PHONE_ERROR } from "@shared/claim-phone";
import { categoryLabels } from "@shared/schema";
import { getAnonId, trackEvent } from "@/lib/analytics";
import { getAttribution } from "@/lib/attribution";
import { supabase } from "@/lib/supabase";
import logoImage from "@assets/410C2451-35F6-4A38-98C8-FF4645466949_1771319885407.png";

type Step = "phone" | "code" | "find" | "create" | "done";
type Profile = {
  id: number;
  name: string;
  city: string | null;
  category: string | null;
  imageUrl: string | null;
  rating: number;
  reviewCount: number;
  owned: boolean;
  phoneMatch?: boolean;
};
const CITIES = ["Алматы", "Астана", "Караганда"];
const TICKET_KEY = "rateus_login_ticket";

async function post(path: string, body: object) {
  const r = await fetch("/api/master-access/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(data.message || "Не удалось выполнить запрос. Попробуйте ещё раз.");
  return data;
}

/** "+77011234567" → "+7 ••• ••• 45 67" */
export function maskPhone(phone: string) {
  const d = phone.replace(/\D/g, "");
  return `+7 ••• ••• ${d.slice(-4, -2)} ${d.slice(-2)}`;
}

function readTicket(): { ticket: string; phone: string; pending: string | null } | null {
  try {
    return JSON.parse(sessionStorage.getItem(TICKET_KEY) || "null");
  } catch {
    return null;
  }
}

export default function LoginPage() {
  const search = useSearch();
  const params = new URLSearchParams(search);
  const claimId = Number(params.get("claim")) || 0;
  const placement = params.get("placement") || (claimId ? "claim" : "direct");
  const utm = useRef(getAttribution());
  const anonId = useRef(getAnonId() ?? "");
  const saved = useRef(readTicket());

  const [step, setStep] = useState<Step>(saved.current ? "find" : "phone");
  const [phone, setPhone] = useState("");
  const [normalized, setNormalized] = useState(saved.current?.phone ?? "");
  const [challenge, setChallenge] = useState("");
  const [code, setCode] = useState("");
  const [wait, setWait] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [doneText, setDoneText] = useState("");

  const track = (event: string, extra: Record<string, unknown> = {}) =>
    trackEvent(event, {
      source: utm.current.source || "direct",
      metadata: { utm: utm.current, page: "/login", placement, step, ...extra },
    });

  useEffect(() => {
    track("login_view");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!wait) return;
    const t = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  async function requestCode() {
    const n = normalizeClaimPhone(phone);
    if (!n) return setError(CLAIM_PHONE_ERROR);
    setBusy(true);
    setError("");
    try {
      const lang = new URLSearchParams(window.location.search).get("lang");
      const d = await post("request", {
        lang: lang && ["ru","kk","kz"].includes(lang) ? lang : undefined,
        purpose: "login",
        phone: n,
        anonId: anonId.current,
        attribution: utm.current,
        placement,
      });
      setNormalized(n);
      setChallenge(d.challengeId);
      setWait(d.retryAfter ?? 60);
      setCode("");
      setStep("code");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function startSession(session: { access_token: string; refresh_token: string }, to: string) {
    const r = await supabase.auth.setSession(session);
    if (r.error) throw Error("Не удалось открыть кабинет. Попробуйте войти ещё раз.");
    sessionStorage.removeItem(TICKET_KEY);
    window.location.replace(to);
  }

  async function verify(value: string) {
    if (value.length !== 4 || busy) return;
    setBusy(true);
    setError("");
    try {
      const d = await post("verify", { purpose: "login", challengeId: challenge, code: value });
      if (d.session) return await startSession(d.session, d.kind === "admin" ? "/admin-dashboard" : "/specialist-dashboard");
      if (d.ticket) {
        const t = { ticket: d.ticket, phone: normalized, pending: d.pending?.specialistName ?? null };
        saved.current = t;
        try {
          sessionStorage.setItem(TICKET_KEY, JSON.stringify(t));
        } catch {
          /* Private mode: the ticket still lives in memory for this page. */
        }
        setStep("find");
        return;
      }
      setDoneText(d.message);
      setStep("done");
    } catch (e) {
      setCode("");
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function resetToPhone() {
    sessionStorage.removeItem(TICKET_KEY);
    saved.current = null;
    setChallenge("");
    setCode("");
    setError("");
    setStep("phone");
  }

  return (
    <div className="min-h-[100dvh] bg-background flex flex-col">
      <main className="flex-1 w-full max-w-sm mx-auto px-5 pt-10 pb-28 flex flex-col">
        <img src={logoImage} alt="Rateus" className="w-16 h-16 mx-auto mb-6" data-testid="img-logo" />

        {step === "phone" && (
          <>
            <h1 className="text-2xl font-bold text-center mb-2" data-testid="text-login-title">
              Вход для специалистов
            </h1>
            <p className="text-sm text-muted-foreground text-center mb-6">
              Пришлём код в WhatsApp. Если профиля ещё нет — создадим.
            </p>
            <form
              data-clarity-mask="true"
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                void requestCode();
              }}
            >
              <label className="block text-sm font-medium space-y-1.5">
                <span>Номер WhatsApp</span>
                <Input
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  autoFocus
                  value={phone}
                  disabled={busy}
                  placeholder="+7 701 123 45 67"
                  className="h-12 text-base"
                  onChange={(e) => setPhone(e.target.value)}
                  data-testid="input-login-phone"
                />
              </label>
              {error && (
                <p role="alert" className="text-sm text-destructive" data-testid="text-login-error">
                  {error}
                </p>
              )}
              <Button type="submit" className="w-full h-12 text-base" disabled={busy || !phone.trim()} data-testid="button-get-code">
                {busy ? "Отправляем…" : "Получить код"}
              </Button>
              <p className="text-xs text-muted-foreground text-center" data-testid="text-login-consent">
                Нажимая кнопку, вы принимаете <Link href="/terms" className="underline">условия</Link>,{" "}
                <Link href="/privacy" className="underline">политику конфиденциальности</Link> и{" "}
                <Link href="/offer" className="underline">оферту</Link> и соглашаетесь получать сообщения от Rateus в WhatsApp.
              </p>
            </form>

            <div className="mt-10 rounded-2xl border bg-muted/40 p-4 space-y-3" data-testid="block-client-catalog">
              <p className="text-sm">
                <span className="font-semibold">Ищете специалиста?</span>{" "}
                <span className="text-muted-foreground">Выбирайте по отзывам реальных клиентов — вход не нужен</span>
              </p>
              <Link
                href="/"
                onClick={() => track("login_client_to_catalog")}
                className="inline-flex items-center gap-1.5 text-sm font-semibold text-primary"
                data-testid="link-client-catalog"
              >
                Смотреть специалистов <ArrowRight className="w-4 h-4" />
              </Link>
            </div>
          </>
        )}

        {step === "code" && (
          <>
            <h1 className="text-2xl font-bold text-center mb-2">Код из WhatsApp</h1>
            <p className="text-sm text-muted-foreground text-center mb-6" data-testid="text-code-sent-to">
              Отправили на {maskPhone(normalized)} ·{" "}
              <button type="button" className="underline text-foreground" onClick={resetToPhone} data-testid="button-change-phone">
                изменить
              </button>
              <span className="block mt-1" data-testid="text-code-delay">Сообщение обычно приходит за 20–30 секунд</span>
            </p>
            <div className="flex justify-center" data-clarity-mask="true">
              <InputOTP
                maxLength={4}
                value={code}
                autoFocus
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="^[0-9]*$"
                disabled={busy}
                onChange={(v) => {
                  setCode(v);
                  setError("");
                }}
                onComplete={(v) => void verify(v)}
                data-testid="input-login-code"
              >
                <InputOTPGroup>
                  {[0, 1, 2, 3].map((i) => (
                    <InputOTPSlot key={i} index={i} className="h-14 w-14 text-2xl" />
                  ))}
                </InputOTPGroup>
              </InputOTP>
            </div>
            <p role="alert" className="min-h-5 mt-3 text-sm text-destructive text-center" data-testid="text-login-error">
              {busy ? <span className="text-muted-foreground">Проверяем…</span> : error}
            </p>
            <div className="mt-4 text-center">
              <button
                type="button"
                disabled={busy || wait > 0}
                onClick={() => void requestCode()}
                className="text-sm font-medium text-primary disabled:text-muted-foreground"
                data-testid="button-resend-code"
              >
                {wait > 0 ? `Отправить код ещё раз (через 0:${String(wait).padStart(2, "0")})` : "Отправить код ещё раз"}
              </button>
            </div>
          </>
        )}

        {step === "find" && saved.current && (
          <FindYourself
            ticket={saved.current.ticket}
            pending={saved.current.pending}
            claimId={claimId}
            anonId={anonId.current}
            track={track}
            onCreate={() => setStep("create")}
            onClaimed={(m) => {
              sessionStorage.removeItem(TICKET_KEY);
              setDoneText(m);
              setStep("done");
            }}
            onExpired={resetToPhone}
          />
        )}

        {step === "create" && saved.current && (
          <CreateProfile
            ticket={saved.current.ticket}
            anonId={anonId.current}
            attribution={utm.current}
            onBack={() => setStep("find")}
            onCreated={(s) => startSession(s, "/specialist-dashboard")}
            onExpired={resetToPhone}
          />
        )}

        {step === "done" && (
          <div className="text-center space-y-6" data-testid="block-login-done">
            <h1 className="text-2xl font-bold">Готово</h1>
            <p role="status" className="text-muted-foreground">{doneText}</p>
            <Button asChild variant="outline" className="w-full h-12">
              <Link href="/">На главную</Link>
            </Button>
          </div>
        )}
      </main>
      <LegalFooter />
    </div>
  );
}

function FindYourself({
  ticket,
  pending,
  claimId,
  anonId,
  track,
  onCreate,
  onClaimed,
  onExpired,
}: {
  ticket: string;
  pending: string | null;
  claimId: number;
  anonId: string;
  track: (e: string, extra?: Record<string, unknown>) => void;
  onCreate: () => void;
  onClaimed: (message: string) => void;
  onExpired: () => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Profile[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState(0);
  const [error, setError] = useState("");
  const searched = useRef("");

  useEffect(() => {
    const q = query.trim();
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        const d = await post("unowned", { ticket, q: q.length >= 2 ? q : "", prefer: claimId || undefined });
        setResults(d.profiles);
        setError("");
        searched.current = q;
      } catch (e) {
        if (/ещё раз|истекло/.test((e as Error).message)) return onExpired();
        setError((e as Error).message);
      } finally {
        setLoading(false);
      }
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, ticket, claimId]);

  async function thisIsMe(p: Profile) {
    setBusyId(p.id);
    setError("");
    try {
      const d = await post("this-is-me", { ticket, specialistId: p.id, anonId });
      onClaimed(d.message);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusyId(0);
    }
  }

  return (
    <div className="space-y-4">
      <div className="text-center space-y-2">
        <h1 className="text-2xl font-bold">{results[0]?.phoneMatch ? "Это ваш профиль?" : "Найдите себя"}</h1>
        <p className="text-sm text-muted-foreground">
          Возможно, клиенты уже оставили вам отзывы. Найдите свой профиль по имени.
        </p>
      </div>
      {pending && (
        <p className="text-sm rounded-xl bg-muted/60 p-3" data-testid="text-pending-claim">
          Заявка на профиль «{pending}» уже на проверке. Мы напишем в WhatsApp, когда администратор её одобрит.
        </p>
      )}
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
        <Input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Имя, как у вас в профиле"
          className="h-12 pl-9 text-base"
          data-testid="input-find-name"
        />
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <ul className="space-y-2" data-testid="list-find-results">
        {results.map((p) => (
          <li key={p.id} className="flex items-center gap-3 rounded-2xl border p-3" data-testid={`row-profile-${p.id}`}>
            {p.imageUrl ? (
              <img src={p.imageUrl} alt="" className="w-12 h-12 rounded-full object-cover bg-muted shrink-0" />
            ) : (
              <div className="w-12 h-12 rounded-full bg-muted shrink-0 flex items-center justify-center font-semibold">
                {p.name.slice(0, 1)}
              </div>
            )}
            <div className="flex-1 min-w-0">
              {p.phoneMatch && (
                <p className="text-xs font-medium text-primary" data-testid={`text-phone-match-${p.id}`}>Ваш номер указан в этом профиле</p>
              )}
              <p className="font-semibold truncate">{p.name}</p>
              <p className="text-xs text-muted-foreground truncate">
                {[p.category, p.city].filter(Boolean).join(" · ")}
                {p.reviewCount > 0 && (
                  <>
                    {" · "}
                    <Star className="inline w-3 h-3 -mt-0.5 fill-current" /> {p.rating.toFixed(1)} ({p.reviewCount})
                  </>
                )}
              </p>
            </div>
            <Button size="sm" disabled={!!busyId} onClick={() => void thisIsMe(p)} data-testid={`button-this-is-me-${p.id}`}>
              {busyId === p.id ? "…" : "Это я"}
            </Button>
          </li>
        ))}
      </ul>
      {!loading && query.trim().length >= 2 && searched.current === query.trim() && !results.length && (
        <p className="text-sm text-muted-foreground text-center">Никого не нашли по запросу «{query.trim()}».</p>
      )}
      <Button
        variant="outline"
        className="w-full h-12"
        onClick={() => {
          track("login_not_found", { query: query.trim().slice(0, 60) || undefined });
          onCreate();
        }}
        data-testid="button-not-found"
      >
        <UserPlus className="w-4 h-4 mr-2" />
        Меня нет — создать профиль
      </Button>
    </div>
  );
}

function CreateProfile({
  ticket,
  anonId,
  attribution,
  onBack,
  onCreated,
  onExpired,
}: {
  ticket: string;
  anonId: string;
  attribution: Record<string, string | undefined>;
  onBack: () => void;
  onCreated: (s: { access_token: string; refresh_token: string }) => Promise<void>;
  onExpired: () => void;
}) {
  const [name, setName] = useState("");
  const [city, setCity] = useState("Алматы");
  const [category, setCategory] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    if (name.trim().length < 2) return setError("Введите имя (от 2 символов).");
    if (!category) return setError("Выберите сферу.");
    setBusy(true);
    setError("");
    try {
      const referredBy = Number(sessionStorage.getItem("referrer_specialist_id")) || undefined;
      const d = await post("create-profile", { ticket, anonId, name: name.trim(), city, category, attribution, referredBy });
      sessionStorage.removeItem("referrer_specialist_id");
      await onCreated(d.session);
    } catch (e) {
      if (/Подтвердите номер|истекло/.test((e as Error).message)) return onExpired();
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="text-center space-y-2">
        <h1 className="text-2xl font-bold">Новый профиль</h1>
        <p className="text-sm text-muted-foreground">Остальное заполните потом в кабинете.</p>
      </div>
      <label className="block text-sm font-medium space-y-1.5">
        <span>Имя</span>
        <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoFocus className="h-12 text-base" placeholder="Как вас называют клиенты" data-testid="input-create-name" />
      </label>
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <span className="block text-sm font-medium">Город</span>
          <Select value={city} onValueChange={setCity}>
            <SelectTrigger className="h-12" data-testid="select-create-city"><SelectValue /></SelectTrigger>
            <SelectContent>
              {CITIES.map((c) => (
                <SelectItem key={c} value={c}>{c}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <span className="block text-sm font-medium">Сфера</span>
          <Select value={category} onValueChange={setCategory}>
            <SelectTrigger className="h-12" data-testid="select-create-category"><SelectValue placeholder="Выберите" /></SelectTrigger>
            <SelectContent>
              {Object.entries(categoryLabels).map(([v, l]) => (
                <SelectItem key={v} value={v}>{l}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      {error && <p role="alert" className="text-sm text-destructive" data-testid="text-create-error">{error}</p>}
      <Button type="submit" className="w-full h-12 text-base" disabled={busy} data-testid="button-create-profile">
        {busy ? "Создаём…" : "Создать профиль"}
      </Button>
      <p className="text-xs text-muted-foreground text-center">
        Нажимая кнопку, вы принимаете <Link href="/terms" className="underline">условия</Link>,{" "}
        <Link href="/privacy" className="underline">политику конфиденциальности</Link> и <Link href="/offer" className="underline">оферту</Link>{" "}
        и соглашаетесь получать сообщения от Rateus в WhatsApp.
      </p>
      <button type="button" onClick={onBack} className="block mx-auto text-sm text-muted-foreground underline">
        Назад к поиску
      </button>
    </form>
  );
}
