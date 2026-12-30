// wa.me needs the number in international form without "+" or leading 8.
// Kazakh numbers are often typed as 8 708 123 45 67 or 708 123 45 67.
export function whatsappDigits(phone: string | null | undefined): string {
  const digits = (phone ?? "").replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("8")) return "7" + digits.slice(1);
  if (digits.length === 10 && digits.startsWith("7")) return "7" + digits;
  return digits;
}
