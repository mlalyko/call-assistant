// Варианты ответа на испанском с переводом: после каждой законченной фразы собеседника.
// Модель пишет три строки «испанский | русский»; строки показываем по мере готовности,
// чтобы первый вариант появлялся раньше. Новая фраза собеседника отменяет старые варианты.
// Наружу: suggestions {utterance_id, items: [{es, ru}], final, ms?}.
import Anthropic from "./vendor/anthropic-sdk-1.24.0.js";
import { formatTurn } from "./translate.js";

const MODEL = "claude-haiku-5-5";
const HISTORY_TURNS = 6;
const COUNT = 3;

const SYSTEM = `You suggest what the user can say next in a live Spanish conversation.
The user is Russian-speaking, Spanish level A1. They read your suggestion aloud from a phone screen.

Output exactly ${COUNT} lines and nothing else: no comments, no numbering, no notes.
Each line: Spanish phrase | Russian translation
Example:
Sí, el martes me va bien. | Да, вторник мне подходит.
¿Puedes repetir la hora? | Можешь повторить время?
No, el jueves no puedo. | Нет, в четверг я не могу.

Rules:
- Each option is a different reply: e.g. answer or agree, ask to clarify, decline or offer an alternative.
- The user speaks for themself, in the first person.
- Roles come from the goal: the user is the one who has the goal (a customer, a patient, a parent, a caller).
  Never suggest what the other side would say: asking for a receipt, ID or name, offering times or prices,
  explaining rules. Speech recognition sometimes attributes the user's own words to the other person:
  if the conversation looks like the user is the shop assistant or the receptionist, trust the goal, not the labels.
  "Unknown speaker" lines may be the user's or the other person's: decide by the goal and the meaning.
- Always address the other person with "tú": puedes, dime, repite, perdona, tu. Never usted forms: puede, dígame, perdone, su.
- Complete phrases, no "...". At most 8 words, simple words, present or past tense, no subjunctive.
- Answer what was just said and move toward the conversation goal.
- Do not repeat what the user has already said in the conversation.
- Use facts from the user profile and goal exactly. Never invent personal data: if a fact is unknown, suggest a reply that does not need it.
- Names: as written in the profile.
- In Spanish write dates, times and prices in words, because the user reads them aloud ("el catorce de marzo", "a las nueve y media").
  Phone numbers and document numbers: digits. In Russian: digits everywhere.`;

export class Suggester {
  constructor(apiKey, emit, goal = "", profile = "") {
    this.client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
    this.emit = emit;
    this.goal = goal.trim();
    this.profile = profile.trim();
    this.current = null; // MessageStream последнего запроса
  }

  prompt(history, textEs) {
    const parts = [];
    parts.push(this.profile
      ? `User profile (in Russian):\n${this.profile}`
      : "User profile: empty. The user's name, the child's name, dates and numbers are unknown: do not write any of them.");
    if (this.goal) parts.push(`Conversation goal (the user's own words, in Russian): ${this.goal}`);
    if (history.length) {
      const turns = history.slice(-HISTORY_TURNS).map(formatTurn).join("\n");
      parts.push(`Conversation so far:\n${turns}`);
    }
    parts.push(`The other person just said:\n${textEs}`);
    return parts.join("\n\n");
  }

  /** Новая законченная фраза: отменить прошлые варианты и попросить новые. */
  suggest(utteranceId, textEs, history = []) {
    this.current?.abort();
    const started = performance.now();
    const stream = this.client.messages.stream({
      model: MODEL,
      max_tokens: 300,
      system: SYSTEM,
      thinking: { type: "disabled" },
      output_config: { effort: "low" },
      messages: [{ role: "user", content: this.prompt(history, textEs) }],
    });
    this.current = stream;
    let text = "";
    let shown = 0;
    const send = (final) => {
      const items = parse(text, final);
      if (!final && items.length === shown) return;
      shown = items.length;
      const event = { type: "suggestions", utterance_id: utteranceId, items, final };
      if (final) event.ms = Math.round(performance.now() - started);
      this.emit(event);
    };
    stream.on("text", (delta) => {
      text += delta;
      send(false);
    });
    return stream.finalMessage().then(
      (message) => {
        if (message.stop_reason !== "refusal") send(true);
      },
      (err) => {
        if (err instanceof Anthropic.APIUserAbortError) return;
        this.emit({ type: "error", message: `Варианты: ${err.message}` });
      },
    );
  }

  close() {
    this.current?.abort();
    this.current = null;
  }
}

/** Строки «es | ru»; последнюю недописанную строку берём, только когда ответ закончен. */
export function parse(text, final) {
  const lines = text.split("\n");
  if (!final) lines.pop();
  return lines
    .map((line) => line.split("|").map((s) => s.trim()))
    .filter(([es, ru]) => es && ru)
    .slice(0, COUNT)
    .map(([es, ru]) => ({ es, ru }));
}
