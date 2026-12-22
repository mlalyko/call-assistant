// Общее для обращений к Claude: перевод (translate.js), варианты ответа (suggest.js),
// фраза из русского (compose.js). Модель, клиент, контекст разговора и разбор строк «es | ru».
import Anthropic from "./vendor/anthropic-sdk-1.24.0.js";

export { Anthropic };
export const MODEL = "claude-haiku-5-5";
const HISTORY_TURNS = 6;

/** Ключ лежит только на этом устройстве; страница — наша, сторонних скриптов на ней нет. */
export function client(apiKey) {
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
}

/** Быстрый ответ без размышлений, со стримингом. */
export function stream(anthropic, { system, maxTokens, prompt }) {
  return anthropic.messages.stream({
    model: MODEL,
    max_tokens: maxTokens,
    system,
    thinking: { type: "disabled" },
    output_config: { effort: "low" },
    messages: [{ role: "user", content: prompt }],
  });
}

/** Начало промпта: профиль, цель, последние реплики. profile === null — профиль не передаём. */
export function context({ profile = null, goal = "", history = [] }) {
  const parts = [];
  if (profile != null) {
    parts.push(profile
      ? `User profile (in Russian):\n${profile}`
      : "User profile: empty. The user's name, the child's name, dates and numbers are unknown: do not write any of them.");
  }
  if (goal) parts.push(`Conversation goal (the user's own words, in Russian): ${goal}`);
  if (history.length) parts.push(`Conversation so far:\n${history.slice(-HISTORY_TURNS).map(formatTurn).join("\n")}`);
  return parts;
}

/** Строка истории. Фразу, которую отнесли собеседнику только «по умолчанию» (ни голос, ни кнопка,
 *  ни тап этого не подтвердили), честно помечаем: кто сказал — неизвестно. */
export function formatTurn({ who, why, es, ru }) {
  if (who === "me") return `- User: ${es}`;
  const label = why === "default" ? "Unknown speaker" : "Other person";
  return `- ${label}: ${es}${ru ? ` → ${ru}` : ""}`;
}

/** Строки «es | ru»; последнюю недописанную строку берём, только когда ответ закончен. */
export function parseLines(text, final, limit) {
  const lines = text.split("\n");
  if (!final) lines.pop();
  return lines
    .map((line) => line.split("|").map((s) => s.trim()))
    .filter(([es, ru]) => es && ru)
    .slice(0, limit)
    .map(([es, ru]) => ({ es, ru }));
}

/** Отменённый запрос — не ошибка. */
export function isAbort(err) {
  return err instanceof Anthropic.APIUserAbortError;
}
