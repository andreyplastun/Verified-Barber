const OPT_OUT_KEYWORDS = [
  "не присыл",
  "не надо",
  "отстан",
  "не отвлека",
  "хватит",
  "навязыва",
  "задолба",
  "задрал",
  "можно не присыл",
  "не пишите",
  "не пиши",
  "удалите",
  "удали мой",
  "отпишите",
  "отписк",
  "не беспокой",
  "достал",
  "спам",
  "stop",
  "стоп",
  "назойлив",
  "надоел",
  "перестан",
  "больше не",
  "мешает",
];

export function isOptOutMessage(text: string): boolean {
  const lower = text.toLowerCase();
  return OPT_OUT_KEYWORDS.some(kw => lower.includes(kw));
}
