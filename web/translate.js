// Перевод реплик собеседника es → ru через Claude Haiku 5.5 прямо из браузера, со стримингом.
// Та же логика и тот же промпт, что в app/translate.py (стенд для замеров).
// Черновик: переводим текущий текст фразы, когда он подрос; в полёте не больше двух черновиков,
// самый старый отменяется. Чистовик: по концу фразы отменяем черновики и переводим целиком.
// История разговора ([{who: "them"|"me", es, ru}]) живёт в session.js и приходит в каждый вызов.
// Наружу: translation.delta {utterance_id, seq, text, final, ms?, src_words}.
import Anthropic from "./vendor/anthropic-sdk-1.24.0.js";

const MODEL = "claude-haiku-5-5";
const HISTORY_TURNS = 6;
const MAX_DRAFTS = 2;

const SYSTEM = `You translate what the other person says in a live Spanish conversation into Russian.
The user is Russian-speaking, Spanish level A1. They read your translation on a phone screen while the other person is talking.

Rules:
- Output only the Russian translation, nothing else: no quotes, no notes, no transliteration.
- Natural spoken Russian, as short as the original.
- Keep all numbers, dates, times, prices, names and addresses exact, written with digits
  (e.g. "el martes a las nueve y media" → "во вторник в 9:30", "doce euros" → "12 евро").
- The text comes from speech recognition and may be an unfinished fragment: translate what is there, do not guess the rest.
- If a word is likely a recognition error, translate by context and the conversation goal.`;

export class Translator {
  constructor(apiKey, emit, goal = "") {
    // Ключ лежит только на этом устройстве; страница — наша, сторонних скриптов на ней нет.
    this.client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true });
    this.emit = emit;
    this.goal = goal.trim();
    this.drafts = new Map(); // utterance_id → [MessageStream]
    this.seq = 0;
  }

  /** Фраза подросла: перевести текущий текст; в полёте держим не больше двух черновиков. */
  draft(utteranceId, textEs, history = []) {
    const streams = (this.drafts.get(utteranceId) || []).filter((s) => !s.ended);
    while (streams.length >= MAX_DRAFTS) streams.shift().abort();
    const run = this.run(utteranceId, textEs, false, history);
    streams.push(run.stream);
    this.drafts.set(utteranceId, streams);
  }

  /** Перевод всей фразы; возвращает русский текст или null. */
  final(utteranceId, textEs, history = []) {
    this.cancel(utteranceId);
    return this.run(utteranceId, textEs, true, history).done;
  }

  /** Отменить черновики фразы — например, оказалось, что это сказал сам пользователь. */
  cancel(utteranceId) {
    for (const s of this.drafts.get(utteranceId) || []) s.abort();
    this.drafts.delete(utteranceId);
  }

  close() {
    for (const streams of this.drafts.values()) streams.forEach((s) => s.abort());
    this.drafts.clear();
  }

  prompt(textEs, history) {
    const parts = [];
    if (this.goal) parts.push(`Conversation goal (the user's own words, in Russian): ${this.goal}`);
    if (history.length) {
      const turns = history.slice(-HISTORY_TURNS).map(formatTurn).join("\n");
      parts.push(`Recent turns:\n${turns}`);
    }
    parts.push(`Translate:\n${textEs}`);
    return parts.join("\n\n");
  }

  /** Возвращает {stream, done}: stream — чтобы отменить, done — итоговый перевод или null. */
  run(utteranceId, textEs, final, history) {
    const seq = ++this.seq;
    const started = performance.now();
    const srcWords = textEs.split(/\s+/).filter(Boolean).length; // сколько слов фразы покрывает перевод
    const stream = this.client.messages.stream({
      model: MODEL,
      max_tokens: 400,
      system: SYSTEM,
      thinking: { type: "disabled" },
      output_config: { effort: "low" },
      messages: [{ role: "user", content: this.prompt(textEs, history) }],
    });
    let text = "";
    stream.on("text", (delta) => {
      text += delta;
      this.emit({ type: "translation.delta", utterance_id: utteranceId, seq, text: text.trim(), final: false, src_words: srcWords });
    });
    const done = stream.finalMessage().then(
      (message) => {
        if (message.stop_reason === "refusal") return null;
        if (final) {
          const ms = Math.round(performance.now() - started);
          this.emit({ type: "translation.delta", utterance_id: utteranceId, seq, text: text.trim(), final: true, ms, src_words: srcWords });
        }
        return text.trim();
      },
      (err) => {
        if (err instanceof Anthropic.APIUserAbortError) return null; // черновик отменён — так и задумано
        this.emit({ type: "error", message: `Перевод: ${err.message}` });
        return null;
      },
    );
    return { stream, done };
  }
}

/** Строка истории для промпта: реплики собеседника с переводом, свои — как сказаны. */
/** Строка истории для промпта. Фразу, которую отнесли собеседнику только «по умолчанию»
 *  (ни голос, ни кнопка, ни тап этого не подтвердили), честно помечаем: кто сказал — неизвестно. */
export function formatTurn({ who, why, es, ru }) {
  if (who === "me") return `- User: ${es}`;
  const label = why === "default" ? "Unknown speaker" : "Other person";
  return `- ${label}: ${es}${ru ? ` → ${ru}` : ""}`;
}
