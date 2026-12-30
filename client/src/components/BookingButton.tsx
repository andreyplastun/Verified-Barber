import { trackEvent } from "@/lib/analytics";
import { useState } from "react";
import { Calendar, Instagram, Phone } from "lucide-react";
import { FaWhatsapp } from "react-icons/fa";
import { OnlineBookingDialog } from "@/components/OnlineBookingDialog";
import { whatsappDigits } from "@shared/whatsapp-link";

type Channel = "booking_url" | "whatsapp" | "instagram" | "phone";

interface BookingButtonProps {
  specialist: {
    id: number;
    name: string;
    phone?: string | null;
    bookingUrl?: string | null;
    whatsapp?: string | null;
    instagram?: string | null;
    altegioCompanyId?: number | null;
    altegioStaffId?: number | null;
    canBookInApp?: boolean;
    bookingLocationId?: number | null;
    bookingStaffId?: number | null;
  };
  variant?: "default" | "feed" | "profile";
  className?: string;
  afterReview?: { label: string; style: string; onClick: () => void };
}

const WA_TEXT = "Здравствуйте! Нашёл(а) ваш профиль на Rateus. Хочу записаться.";

function buildWaLink(phone: string, text = WA_TEXT): string {
  const clean = whatsappDigits(phone);
  return `https://wa.me/${clean}?text=${encodeURIComponent(text)}`;
}

function buildInstagramLink(raw: string): string {
  const v = raw.trim();
  if (/^https?:\/\//i.test(v)) return v;
  const handle = v.replace(/^@+/, "").replace(/^instagram\.com\//i, "");
  return `https://instagram.com/${handle}`;
}

function resolveChannel(s: BookingButtonProps["specialist"]): {
  href: string;
  label: string;
  channel: Channel;
  Icon: typeof Calendar | typeof FaWhatsapp;
} | null {
  const bookingUrl = (s.bookingUrl || "").trim();
  if (bookingUrl) {
    return { href: bookingUrl, label: "Записаться онлайн", channel: "booking_url", Icon: Calendar };
  }
  const wa = (s.whatsapp || "").trim() || (s.phone || "").trim();
  if (wa) {
    return { href: buildWaLink(wa), label: "Записаться через WhatsApp", channel: "whatsapp", Icon: FaWhatsapp };
  }
  const ig = (s.instagram || "").trim();
  if (ig) {
    return { href: buildInstagramLink(ig), label: "Написать в Instagram", channel: "instagram", Icon: Instagram };
  }
  const phone = (s.phone || "").trim();
  if (phone) {
    return { href: `tel:${phone.replace(/\s/g, "")}`, label: "Позвонить", channel: "phone", Icon: Phone };
  }
  return null;
}

export function BookingButton({ specialist, variant = "default", className = "", afterReview }: BookingButtonProps) {
  const [open, setOpen] = useState(false);
  const inApp = specialist.canBookInApp || !!(
    (specialist.altegioCompanyId && specialist.altegioStaffId) ||
    (specialist.bookingLocationId && specialist.bookingStaffId)
  );
  const resolved = inApp
    ? { href: "", label: "Записаться онлайн", channel: "booking_url" as const, Icon: Calendar }
    : resolveChannel(specialist);
  if (!resolved) return null;
  const { href, label, channel, Icon } = resolved;
  const testId = `button-book-${inApp ? "rateus" : channel}-${specialist.id}`;

  const trackClick = () => {
    afterReview?.onClick();
    trackEvent("booking_click", { specialistId: specialist.id, source: channel });
  };
  const handleClick = async (e: React.MouseEvent) => {
    e.stopPropagation();
    trackClick();
    if (variant === "profile" && channel === "whatsapp") {
      e.preventDefault();
      const popup = window.open("about:blank", "_blank");
      try {
        const response = await fetch(`/api/specialists/${specialist.id}/whatsapp-enquiry`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok || typeof body.text !== "string") {
          throw new Error(body.message || "Не удалось подготовить сообщение");
        }
        // Keep the specialist's configured destination. The opaque code changes
        // only the prefilled message; Rateus never substitutes its own number.
        const destination = (specialist.whatsapp || "").trim() || (specialist.phone || "").trim();
        const whatsappUrl = buildWaLink(destination, body.text);
        if (popup) popup.location.href = whatsappUrl;
        else window.location.href = whatsappUrl;
      } catch (error) {
        // The secure flow is feature-gated to the WhatsApp account actually
        // connected to AssistBot. Other specialists keep the ordinary CTA.
        if (popup) popup.location.href = href;
        else window.location.href = href;
      }
    }
  };

  const feed = variant === "feed";
  const style = afterReview?.style ?? `inline-flex max-w-full items-center justify-center gap-2 rounded-xl bg-[#374151] font-semibold text-white whitespace-nowrap transition-colors hover:bg-[#273142] active:bg-gray-900 focus-visible:outline-offset-2 ${
    feed ? "h-10 w-[184px] text-sm" : "h-11 w-[200px] text-[15px]"
  }`;
  const content = afterReview ? <><Icon size={17} className="shrink-0" aria-hidden />{afterReview.label}</> : channel === "whatsapp" ? (
    <><FaWhatsapp aria-hidden size={19} color="#4ade80" />Записаться</>
  ) : (
    <><Icon aria-hidden size={16} />{label}</>
  );
  return (
    <div className={`flex justify-center ${feed ? "mt-3" : ""} ${className}`}>
      {inApp ? (
        <button type="button" className={style} data-testid={testId} aria-haspopup="dialog"
          onClick={e => { e.stopPropagation(); if (afterReview) trackClick(); setOpen(true); }}>
          {content}
        </button>
      ) : (
        <a href={variant === "profile" && channel === "whatsapp" ? "#" : href}
          target={channel === "phone" ? undefined : "_blank"} rel="noopener noreferrer"
          aria-label={afterReview?.label ?? label} onClick={handleClick} onPointerDown={e => e.stopPropagation()}
          className={style} data-testid={testId}>
          {content}
        </a>
      )}
      {inApp && open && <OnlineBookingDialog specialistId={specialist.id} specialistName={specialist.name}
        open={open} onOpenChange={setOpen} />}
    </div>
  );
}
