const KAZAKH_SPECIFIC_LETTERS = /[ӘәҒғҚқҢңӨөҰұҮүІіҺһ]/;

export function isKazakhName(name: string): boolean {
  return KAZAKH_SPECIFIC_LETTERS.test(name);
}

const NON_DECLINABLE_NAMES = new Set([
  "перизат",
  "айжан",
  "балжан",
  "гаухар",
  "жанар",
  "динар",
  "томирис",
  "жулдыз",
  "алтын",
  "жибек",
  "камшат",
  "куралай",
  "назгуль",
  "айгуль",
  "нургуль",
  "айнур",
  "нурсулу",
  "мейрамгуль",
  "жаннур",
  "гульнур",
  "актолкын",
  "жансулу",
  "карлыгаш",
  "инжу",
  "маржан",
  "айсулу",
  "гүлсезім",
]);

export function isNonDeclinable(name: string): boolean {
  return NON_DECLINABLE_NAMES.has(name.toLowerCase());
}

function dativeWord(n: string): string {
  if (!n) return n;
  if (/[a-zA-Z]/.test(n)) return n;
  if (isNonDeclinable(n)) return n;
  if (n.endsWith("ия")) return n.slice(0, -2) + "ии";
  if (n.endsWith("ья")) return n.slice(0, -2) + "ье";
  if (n.endsWith("а")) return n.slice(0, -1) + "е";
  if (n.endsWith("я")) return n.slice(0, -1) + "е";
  if (n.endsWith("ий")) return n.slice(0, -2) + "ию";
  if (n.endsWith("й")) return n.slice(0, -1) + "ю";
  if (n.endsWith("ь")) return n.slice(0, -1) + "ю";
  if (n.endsWith("ім")) return n.slice(0, -2) + "ім";
  const lastChar = n[n.length - 1];
  if ("бвгджзклмнпрстфхцчшщ".includes(lastChar.toLowerCase())) {
    return n + "у";
  }
  return n;
}

export function toDative(name: string): string {
  const n = name.trim();
  if (!n) return n;
  return n.split(/\s+/).map(dativeWord).join(" ");
}

export function waLanguage(name: string, link = ""): "kk" | "ru" {
  return isKazakhName(name) || /[?&]lang=(?:kz|kk)(?:&|$)/i.test(link)
    ? "kk"
    : "ru";
}
export function localizedLink(link: string, language: "kk" | "ru") {
  const url = new URL(link);
  if (url.protocol !== "https:") throw Error("invalid_link");
  if (language === "kk") url.searchParams.set("lang", "kz");
  return url.href;
}
