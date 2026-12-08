// Soft first-name matching between a Rateus profile and an Altegio staff name.
// Used only to rank candidates ("Это вы?"), never to bind silently.

const LATIN: Array<[RegExp, string]> = [
  [/shch/g, "щ"], [/sch/g, "щ"], [/zh/g, "ж"], [/kh/g, "х"], [/ch/g, "ч"], [/sh/g, "ш"],
  [/ts/g, "ц"], [/yu/g, "ю"], [/ya/g, "я"], [/yo/g, "е"], [/ye/g, "е"],
  [/a/g, "а"], [/b/g, "б"], [/c/g, "к"], [/d/g, "д"], [/e/g, "е"], [/f/g, "ф"], [/g/g, "г"],
  [/h/g, "х"], [/i/g, "и"], [/j/g, "дж"], [/k/g, "к"], [/l/g, "л"], [/m/g, "м"], [/n/g, "н"],
  [/o/g, "о"], [/p/g, "п"], [/q/g, "к"], [/r/g, "р"], [/s/g, "с"], [/t/g, "т"], [/u/g, "у"],
  [/v/g, "в"], [/w/g, "в"], [/x/g, "кс"], [/y/g, "й"], [/z/g, "з"],
];

// Short form → full name. Full names map to themselves implicitly.
const SHORT: Record<string, string> = {
  вася: "василий", саша: "александр", шура: "александр", женя: "евгений", дима: "дмитрий",
  миша: "михаил", коля: "николай", серега: "сергей", сережа: "сергей", леша: "алексей",
  алеша: "алексей", паша: "павел", петя: "петр", ваня: "иван", вова: "владимир",
  володя: "владимир", влад: "владислав", костя: "константин", толя: "анатолий",
  андрюша: "андрей", гена: "геннадий", слава: "вячеслав", юра: "юрий", рома: "роман",
  макс: "максим", стас: "станислав", тима: "тимур", даня: "даниил", данил: "даниил",
  денис: "денис", егор: "егор", илюша: "илья", никита: "никита", артем: "артем",
  настя: "анастасия", катя: "екатерина", маша: "мария", лена: "елена", оля: "ольга",
  таня: "татьяна", наташа: "наталья", света: "светлана", ира: "ирина", аня: "анна",
  юля: "юлия", лиза: "елизавета", даша: "дарья", вика: "виктория", ксюша: "ксения",
  алик: "алихан", нурик: "нурлан", ерик: "ерлан", жека: "евгений", санек: "александр",
};

/** First meaningful word, lowercase, ё→е, Latin transliterated, short form expanded. */
export function canonicalFirstName(raw: string | null | undefined): string {
  let s = String(raw || "").toLowerCase().replace(/ё/g, "е");
  s = s.replace(/\([^)]*\)/g, " ").replace(/[^a-zа-яәғқңөұүһі\s-]/gi, " ");
  const word = s.split(/[\s-]+/).find((w) => w.length >= 2) || "";
  let w = word;
  if (/^[a-z]+$/.test(w)) for (const [re, to] of LATIN) w = w.replace(re, to);
  w = w.replace(/ь$/, "");
  return SHORT[w] || w;
}

export function firstNamesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = canonicalFirstName(a);
  const y = canonicalFirstName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // Transliteration noise: "Ruslan"→"руслан" is exact, "Daniyar"→"даниар" vs "данияр".
  const loose = (s: string) => s.replace(/[йия]/g, "и").replace(/[ыі]/g, "и");
  return loose(x) === loose(y);
}
