import { useEffect, useRef, useState } from 'react';
import { Search, Share2, PlusSquare } from 'lucide-react';
import { useLocation } from 'wouter';
import { catalogPath, postReviewActions } from '@shared/post-review';
import { trackEvent } from '@/lib/analytics';
import { BookingButton } from './BookingButton';

export interface ReviewOptions {
  category: string;
  city: string;
  canBookInApp: boolean;
  bookingUrl?: string | null;
  whatsapp?: string | null;
}

type Prompt = Event & { prompt: () => Promise<void> };
let installPrompt: Prompt | undefined;
// Listen before the review is submitted. Only intercept on the review flow.
if (typeof window !== 'undefined' && /^\/(review|r)\//.test(window.location.pathname)) {
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    installPrompt = event as Prompt;
  });
}

const base = 'w-full min-h-12 rounded-xl px-4 py-3 flex items-center justify-center gap-2 text-sm font-semibold transition-colors focus-visible:ring-2 focus-visible:ring-ring';
const primary = `${base} bg-[#374151] text-white hover:bg-[#273142] dark:bg-foreground dark:text-background`;
const secondary = `${base} border border-border bg-card text-foreground hover:bg-muted`;

export function PostReviewActions({ data, rating, lang, dative }: {
  data: { specialistId: number; specialistName: string; postReview?: ReviewOptions };
  rating: number;
  lang: 'ru' | 'kz';
  dative: string;
}) {
  const [, navigate] = useLocation();
  const kz = lang === 'kz';
  const options = data.postReview;
  const barber = options?.category === 'barber';
  const city = options?.city || '';
  const path = catalogPath(city, options?.category || '');
  const actions = postReviewActions(rating, !!(options?.canBookInApp || options?.bookingUrl || options?.whatsapp));
  const [shareStatus, setShareStatus] = useState('');
  const [instructions, setInstructions] = useState(false);
  const [installed, setInstalled] = useState(() => window.matchMedia?.('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone);
  const seen = useRef(false);
  useEffect(() => {
    if (!seen.current) {
      seen.current = true;
      trackEvent('post_review_view');
    }
    const done = () => setInstalled(true);
    window.addEventListener('appinstalled', done);
    return () => window.removeEventListener('appinstalled', done);
  }, []);

  const share = async () => {
    trackEvent('post_review_share');
    setShareStatus('');
    const url = new URL(path, window.location.origin).href;
    if (navigator.share) {
      try {
        await navigator.share({ title: 'Rateus', text: kz ? 'Пікірлер бойынша шебер таңдаңыз' : 'Выбери мастера по отзывам на Rateus', url });
        return;
      } catch (error) {
        if ((error as Error).name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      setShareStatus(kz ? 'Сілтеме көшірілді' : 'Ссылка скопирована');
    } catch { setShareStatus(url); }
  };
  const install = async () => {
    if (instructions) { setInstructions(false); return; }
    trackEvent('post_review_install');
    const prompt = installPrompt;
    installPrompt = undefined;
    if (prompt) {
      try { await prompt.prompt(); return; } catch { /* Browser menu fallback */ }
    }
    setInstructions(true);
  };
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const browse = kz ? (barber ? 'Басқа барберлерді көру' : 'Басқа шеберлерді көру') :
    rating <= 3 ? (barber ? 'Найти другого барбера' : 'Найти другого мастера') :
    (barber ? 'Посмотреть других барберов' : 'Посмотреть других мастеров');
  const name = dative.trim();
  const rebook = kz ? 'Қайта жазылу' : name && name.length <= 18 ? `Записаться к ${name} снова` : 'Записаться снова';
  return <div className="mx-auto w-full max-w-sm space-y-3" data-testid="post-review-actions">
    {actions.map((action, index) => action === 'rebook' ? (
      <BookingButton key={action} variant="profile" specialist={{ id: data.specialistId, name: data.specialistName, ...options }}
        afterReview={{ label: rebook, style: index ? secondary : primary, onClick: () => trackEvent('post_review_rebook') }} />
    ) : (
      <button type="button" key={action} className={index ? secondary : primary} data-testid="post-review-browse"
        onClick={() => { trackEvent('post_review_browse'); navigate(path, { state: { excludeReviewed: data.specialistId } }); }}>
        <Search size={17} className="shrink-0" aria-hidden />
        <span>{browse}{city && <span className="block text-xs font-normal opacity-75">{city}</span>}</span>
      </button>
    ))}
    <button type="button" className={secondary} onClick={share} data-testid="post-review-share">
      <Share2 size={17} aria-hidden />{kz ? 'Rateus-ты досыңызбен бөлісу' : 'Поделиться Rateus с другом'}
    </button>
    {shareStatus && <p role="status" className="text-sm text-muted-foreground break-all select-all">{shareStatus}</p>}
    {!installed && <button type="button" onClick={install} aria-expanded={instructions} data-testid="post-review-install"
      className="inline-flex items-center justify-center gap-1.5 min-h-11 text-xs text-muted-foreground hover:underline">
      <PlusSquare size={14} aria-hidden />{kz ? 'Rateus-ты басты экранға қосу' : 'Добавить Rateus на главный экран'}
    </button>}
    {instructions && !installed && <div className="text-sm text-muted-foreground space-y-2" role="status">
      <p>{ios ? (kz ? 'Safari-де Rateus басты бетін ашыңыз → Бөлісу → Басты экранға қосу.' : 'Откройте главную Rateus в Safari → «Поделиться» → «На экран Домой».') :
        (kz ? 'Rateus басты бетін ашып, браузер мәзірінен «Басты экранға қосу» тармағын таңдаңыз.' : 'Откройте главную Rateus и в меню браузера выберите «Добавить на главный экран» или «Установить приложение».')}</p>
      <a className="inline-block underline" href="/" target="_blank" rel="noreferrer">{kz ? 'Басты бетті ашу' : 'Открыть главную Rateus'}</a>
    </div>}
  </div>;
}
