// Итог разговора после «Стоп»: 1–3 строки по-русски — о чём договорились и что сделать.
// Сохраняется в журнал (call.summary) и показывается на стартовом экране и в истории.
import { client, context, isAbort, stream as ask } from "./llm.js";

const SYSTEM = `You summarize a finished conversation in Spanish for the user. The user is Russian-speaking, Spanish level A1.

Output in Russian, 1–3 short lines, nothing else: no title, no intro.
- What was agreed or decided, with exact dates, times, places, prices, names and numbers (digits).
- What the user has to do or bring, if anything.
- If nothing was agreed, one line: what was discussed and how it ended.
Speaker labels come from speech recognition and may be wrong: decide by meaning and the goal.
Do not invent anything that was not said.`;

/** Строки разговора из журнала: собеседник, сам пользователь, фраза, прочитанная с помощью приложения. */
function turnsText(call) {
  return call.turns
    .filter((t) => t.es)
    .map((t) => (t.kind === "them" ? `- Other person: ${t.es}${t.ru ? ` → ${t.ru}` : ""}` : `- User: ${t.es}`))
    .join("\n");
}

/** Возвращает текст итога или null (пустой разговор, ошибка). */
export async function summarize(apiKey, call, profile = "") {
  const text = turnsText(call);
  if (!text) return null;
  const parts = [...context({ profile: profile || null, goal: call.goal }), `Conversation:\n${text}`];
  try {
    const message = await ask(client(apiKey), { system: SYSTEM, maxTokens: 300, prompt: parts.join("\n\n") }).finalMessage();
    if (message.stop_reason === "refusal") return null;
    return message.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim() || null;
  } catch (err) {
    if (!isAbort(err)) console.warn("summary", err);
    return null;
  }
}
