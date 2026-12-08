import { useState } from "react";
import { Calendar, MessageCircle, Instagram, Phone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { OnlineBookingDialog } from "@/components/OnlineBookingDialog";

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
    bookingLocationId?: number | null;
    bookingStaffId?: number | null;
  };
  variant?: "default" | "feed" | "profile";
  className?: string;
}

const WA_TEXT = "Здравствуйте! Нашёл(а) ваш профиль на Rateus. Хочу записаться.";

function buildWaLink(phone: string, text = WA_TEXT): string {
  const clean = phone.replace(/\D/g, "");
  return `https://wa.me/${clean}?text=${encodeURIComponent(text)}`;
}

function buildInstagramLink(raw: string): string {
  const v = raw.trim();
  if (/^https?:\/\//i.test(v)) return v;
  const handle = v.replace(/^@+/, "").replace(/^instagram\.com\//i, "");
  return `https://instagram.com/${handle}`;
}

function trackBookingClick(specialistId: number, channel: Channel) {
  try {
    fetch("/api/analytics/event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        eventType: "booking_click",
        specialistId,
        source: channel,
        userAgent: navigator.userAgent,
      }),
      keepalive: true,
    }).catch(() => {});
  } catch {
    // analytics must never break UX
  }
}

function resolveChannel(s: BookingButtonProps["specialist"]): {
  href: string;
  label: string;
  channel: Channel;
  Icon: typeof Calendar;
} | null {
  const bookingUrl = (s.bookingUrl || "").trim();
  if (bookingUrl) {
    return { href: bookingUrl, label: "Записаться онлайн", channel: "booking_url", Icon: Calendar };
  }
  const wa = (s.whatsapp || "").trim() || (s.phone || "").trim();
  if (wa) {
    return { href: buildWaLink(wa), label: "Записаться через WhatsApp", channel: "whatsapp", Icon: MessageCircle };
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

export function BookingButton(props: BookingButtonProps) {
  const { specialist, variant = "default" } = props;
  // Masters mapped to Altegio: the profile button opens booking inside Rateus.
  const inApp = (specialist.altegioCompanyId && specialist.altegioStaffId) || (specialist.bookingLocationId && specialist.bookingStaffId);
  if (variant === "profile" && inApp) {
    return <RateusBookingButton {...props} />;
  }
  return <ExternalBookingButton {...props} />;
}

function RateusBookingButton({ specialist, className = "" }: BookingButtonProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`mb-4 flex justify-center ${className}`}>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="inline-flex items-center justify-center gap-2 whitespace-nowrap transition-all duration-150 hover:opacity-[0.94] active:scale-[0.99]"
        style={{
          height: 48, paddingInline: 20, background: "#F4F5F7", border: "1px solid #E5E7EB",
          borderRadius: 14, color: "#111827", fontWeight: 600, width: "fit-content", maxWidth: 320,
        }}
        data-testid={`button-book-rateus-${specialist.id}`}
      >
        <Calendar size={18} style={{ color: "#111827" }} />
        <span className="text-[15px] leading-none">Записаться</span>
        <span className="text-[14px] leading-none" style={{ color: "rgba(17, 24, 39, 0.65)", fontWeight: 500 }}>онлайн</span>
      </button>
      <OnlineBookingDialog specialistId={specialist.id} specialistName={specialist.name} open={open} onOpenChange={setOpen} />
    </div>
  );
}

function ExternalBookingButton({ specialist, variant = "default", className = "" }: BookingButtonProps) {
  const resolved = resolveChannel(specialist);
  if (!resolved) return null;
  const { href, label, channel, Icon } = resolved;
  const testId = `button-book-${channel}-${specialist.id}`;

  const handleClick = async (e: React.MouseEvent) => {
    e.stopPropagation();
    trackBookingClick(specialist.id, channel);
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
  const stopPointer = (e: React.PointerEvent) => e.stopPropagation();

  const mainLabel =
    channel === "instagram" ? "Написать" :
    channel === "phone" ? "Позвонить" :
    "Записаться";
  const suffixLabel =
    channel === "booking_url" ? "онлайн" :
    channel === "whatsapp" ? "в WhatsApp" :
    channel === "instagram" ? "в Instagram" :
    "";
  const iconColor =
    channel === "whatsapp" ? "#25D366" :
    channel === "instagram" ? "#E4405F" :
    undefined;

  if (variant === "feed") {
    return (
      <div className={`mt-3 mb-3 flex justify-start ${className}`}>
        <a
          href={href}
          target={channel === "phone" ? undefined : "_blank"}
          rel="noopener noreferrer"
          onClick={handleClick}
          onPointerDown={stopPointer}
          className="inline-flex items-center gap-2.5 whitespace-nowrap transition-all duration-150 hover:opacity-[0.92] active:opacity-[0.92] active:scale-[0.99]"
          style={{
            background: "#374151",
            color: "#FFFFFF",
            border: "none",
            borderRadius: 12,
            paddingInline: 20,
            paddingBlock: 7,
            width: "fit-content",
            alignSelf: "flex-start",
          }}
          data-testid={testId}
        >
          <Icon size={16} style={{ color: iconColor ?? "#FFFFFF" }} />
          <span className="inline-flex flex-col items-start leading-tight">
            <span style={{ fontSize: 15, fontWeight: 600, lineHeight: 1.2 }}>
              {mainLabel}
            </span>
            {suffixLabel && (
              <span
                style={{
                  fontSize: 12,
                  fontWeight: 400,
                  lineHeight: 1.2,
                  color: "rgba(255, 255, 255, 0.7)",
                  marginTop: 1,
                }}
              >
                {suffixLabel}
              </span>
            )}
          </span>
        </a>
      </div>
    );
  }

  if (variant === "profile") {
    return (
      <div className={`mb-4 flex justify-center ${className}`}>
        <a
          href={channel === "whatsapp" ? "#" : href}
          target={channel === "phone" ? undefined : "_blank"}
          rel="noopener noreferrer"
          onClick={handleClick}
          className="inline-flex items-center justify-center gap-2 whitespace-nowrap transition-all duration-150 hover:opacity-[0.94] active:scale-[0.99]"
          style={{
            height: 48,
            paddingInline: 20,
            background: "#F4F5F7",
            border: "1px solid #E5E7EB",
            borderRadius: 14,
            color: "#111827",
            fontWeight: 600,
            width: "fit-content",
            maxWidth: 320,
          }}
          data-testid={testId}
        >
          <Icon size={18} style={{ color: iconColor ?? "#111827" }} />
          <span className="text-[15px] leading-none">{mainLabel}</span>
          {suffixLabel && (
            <span
              className="text-[14px] leading-none"
              style={{ color: "rgba(17, 24, 39, 0.65)", fontWeight: 500 }}
            >
              {suffixLabel}
            </span>
          )}
        </a>
      </div>
    );
  }

  return (
    <a
      href={href}
      target={channel === "phone" ? undefined : "_blank"}
      rel="noopener noreferrer"
      onClick={handleClick}
      className={className}
      data-testid={testId}
    >
      <Button className="w-full py-6 rounded-xl font-bold text-lg">
        <Icon className="mr-2 h-5 w-5" />
        {label}
      </Button>
    </a>
  );
}
