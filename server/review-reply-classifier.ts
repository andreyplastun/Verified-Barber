export type ScoreClass = 'high' | 'mid' | 'low' | 'neutral';
export type Score = { class: ScoreClass; parsed_score10: number | null };
const number = /^(\d+(?:\.\d+)?)(?:\/(\d+(?:\.\d+)?))?$/;
const positive =
  /(?:^|[^\p{L}])(?:отлично|супер|топ|класс|круто|спасибо|рахмет|рақмет|керемет|жақсы)(?!\p{L})|👍|🔥|❤/u;
const negative = /(?:^|[^\p{L}])(?:ужасно|плохо|кошмар|не\s+понравилось|жаман|ұнамады)(?!\p{L})|👎/u;

export function classifyReviewReply(raw: unknown): Score {
  const neutral: Score = { class: 'neutral', parsed_score10: null };
  if (typeof raw !== 'string' || raw.length > 4096) return neutral;
  const text = raw.trim().toLowerCase();
  const good = positive.test(text),
    bad = negative.test(text);
  if (!/\d/.test(text)) {
    if (good === bad || /(?:^|\s)(?:не\s+(?!понравилось)|нет\s|бірақ|но\s)|[?]|емес/u.test(text))
      return neutral;
    // Negation and contrasting praise can reverse the meaning of a complaint.
    if (
      bad &&
      /(?:^|[^\p{L}])(?:не(?!\s+понравилось)|неплохо|хорошо|понравилось|нормально|молодец|прекрасно|доволен|лучш[а-я]*)(?!\p{L})/u.test(
        text.replace(/не\s+понравилось/gu, ''),
      )
    )
      return neutral;
    return { class: good ? 'high' : 'low', parsed_score10: null };
  }
  if (/[?❓❔]/u.test(text)) return neutral;
  const clean = text
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D\u20E3\s]/gu, '')
    .replace(/из|\\/g, '/')
    .replace(/,/g, '.')
    .replace(/баллов[.!]*$/, '')
    .replace(/!+$/, '');
  const match = number.exec(clean);
  if (!match) return neutral;
  const x = Number(match[1]),
    y = Number(match[2]);
  if (!Number.isFinite(x)) return neutral;
  let score: number;
  let kind: ScoreClass;
  if (match[2]) {
    if (!Number.isFinite(y) || y <= 0) return neutral;
    score = Math.min(1, x / y) * 10;
    kind = score >= 9 ? 'high' : score >= 7 ? 'mid' : score <= 6 ? 'low' : 'neutral';
  } else if (x >= 1 && x <= 10) {
    score = x;
    kind = x >= 9 ? 'high' : x >= 7 ? 'mid' : x <= 3 ? 'low' : 'neutral';
  } else if (x >= 11) {
    score = Math.min(x / 10, 10);
    // 11-19 is far more likely an overshoot of the 10-point scale ("11", "15") than a real 1-2 percent score.
    kind = x >= 85 ? 'high' : x >= 70 ? 'mid' : x < 30 && x >= 20 ? 'low' : 'neutral';
  } else return neutral;
  if ((good && kind === 'low') || (bad && kind !== 'low')) kind = 'neutral';
  return { class: kind, parsed_score10: score };
}
