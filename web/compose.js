// Фраза, которую пользователь хочет сказать: он наговорил её по-русски кнопкой «я говорю»,
// модель делает из неё короткую испанскую фразу для чтения вслух — с учётом разговора и профиля.
// Наружу: compose {utterance_id, items: [{es, ru}], final, ms?}.
import { client, context, isAbort, parseLines, stream as ask } from "./llm.js";

const SYSTEM = `The user is in a live Spanish conversation. Spanish level A1, Russian is their language.
They said in Russian what they want to say. Write it as a Spanish phrase they will read aloud from a phone screen.

Output exactly one line and nothing else: Spanish phrase | Russian translation of your Spanish phrase
Example:
Sí, el martes a las nueve y media me va bien. | Да, во вторник в 9:30 мне подходит.

Rules:
- Say what the user means, in the first person, as a reply in this conversation. Not a translation of instructions to you:
  "скажи, что вторник подходит" → "Sí, el martes me va bien."
- Address the other person with "tú": puedes, dime, repite, perdona, tu. Never usted forms.
- Short and simple: at most 12 words, present or past tense, no subjunctive.
- Use facts from the user profile exactly; never invent personal data.
- In Spanish write dates, times and prices in words, because the user reads them aloud.
  Phone numbers and document numbers: digits. In Russian: digits everywhere.`;

export class Composer {
  constructor(apiKey, emit, goal = "", profile = "") {
    this.client = client(apiKey);
    this.emit = emit;
    this.goal = goal.trim();
    this.profile = profile.trim();
    this.current = null;
  }

  prompt(textRu, history) {
    const parts = context({ profile: this.profile, goal: this.goal, history });
    return [...parts, `What the user wants to say (Russian, from speech recognition):\n${textRu}`].join("\n\n");
  }

  /** Возвращает Promise с {es, ru} или null. */
  compose(utteranceId, textRu, history = []) {
    this.current?.abort();
    const started = performance.now();
    const stream = ask(this.client, { system: SYSTEM, maxTokens: 200, prompt: this.prompt(textRu, history) });
    this.current = stream;
    return stream.finalMessage().then(
      (message) => {
        if (message.stop_reason === "refusal") return null;
        const text = message.content.filter((b) => b.type === "text").map((b) => b.text).join("");
        const items = parseLines(text, true, 1);
        this.emit({ type: "compose", utterance_id: utteranceId, items, final: true, ms: Math.round(performance.now() - started) });
        return items[0] || null;
      },
      (err) => {
        if (isAbort(err)) return null;
        this.emit({ type: "error", message: `Фраза: ${err.message}` });
        return null;
      },
    );
  }

  close() {
    this.current?.abort();
    this.current = null;
  }
}
