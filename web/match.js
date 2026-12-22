// Нечёткое сравнение распознанной фразы с подсказками, которые пользователь видел на экране.
// Сравниваем по словам: регистр, ударения и знаки препинания не важны. Числа выбрасываем
// с обеих сторон: Deepgram пишет «14», а в подсказке «catorce», и наоборот.
// Совпадение = длинная общая подпоследовательность слов (LCS), покрывающая почти всю
// сказанную фразу и хотя бы половину подсказки (человек мог сказать только её часть).

const NUMBER_WORDS = new Set(
  ("cero uno una dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce quince " +
    "dieciseis diecisiete dieciocho diecinueve veinte veintiuno veintidos veintitres veinticuatro " +
    "veinticinco veintiseis veintisiete veintiocho veintinueve treinta cuarenta cincuenta sesenta " +
    "setenta ochenta noventa cien ciento doscientos trescientos cuatrocientos quinientos seiscientos " +
    "setecientos ochocientos novecientos mil millon millones").split(" "),
);

export function words(text) {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // ударения и тильды
    .replace(/[^a-z0-9ñ\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w && !/^\d+$/.test(w) && !NUMBER_WORDS.has(w));
}

function lcs(a, b) {
  const row = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let prev = 0;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = a[i - 1] === b[j - 1] ? prev + 1 : Math.max(row[j], row[j - 1]);
      prev = tmp;
    }
  }
  return row[b.length];
}

/** Самая похожая подсказка или null. Короткие фразы (<minCommon слов) — только точное совпадение.
 *  Пороги мягче для фразы, которую пользователь только что попросил подготовить: её он и читает. */
export const STRICT = { minCommon: 3, spokenShare: 0.75, candidateShare: 0.5 };
export const LOOSE = { minCommon: 2, spokenShare: 0.5, candidateShare: 0.5 };

export function bestMatch(spoken, candidates, { minCommon, spokenShare, candidateShare } = STRICT) {
  const s = words(spoken);
  if (!s.length) return null;
  let best = null;
  for (const candidate of candidates) {
    const c = words(candidate);
    if (!c.length) continue;
    const common = lcs(s, c);
    const ok = common >= minCommon
      ? common >= spokenShare * s.length && common >= candidateShare * c.length
      : s.join(" ") === c.join(" ");
    const score = common / Math.max(s.length, c.length);
    if (ok && (!best || score > best.score)) best = { candidate, score };
  }
  return best;
}
