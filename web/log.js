// Журнал разговоров: хранится только на этом устройстве (localStorage), смотреть — history.html.
// Пишем по ходу разговора, а не в конце: если вкладку закрыли или телефон сел, сказанное не теряется.
// Запись: {id, started, ended, goal, turns: [{id, kind: "them" | "me" | "plan", es, ru, at}]}.
// "plan" — фраза, которую пользователь собрался сказать: наговорил по-русски (ru — что хотел сказать)
// или выбрал из вариантов (chosen, ru — перевод); es — что предложено прочитать вслух.
// summary — итог разговора от Claude, появляется после «Стоп».

const KEY = "calls";
const MAX_CALLS = 50;

export function loadCalls() {
  try {
    return JSON.parse(localStorage.getItem(KEY)) || [];
  } catch {
    return [];
  }
}

export function saveCalls(calls) {
  localStorage.setItem(KEY, JSON.stringify(calls.slice(-MAX_CALLS)));
}

export class CallLog {
  constructor(goal) {
    this.call = { id: Date.now(), started: new Date().toISOString(), ended: null, goal, turns: [] };
    this.saveTimer = null;
  }

  turn(id) {
    let t = this.call.turns.find((x) => x.id === id);
    if (!t) {
      t = { id, kind: "them", es: "", ru: "", at: new Date().toISOString() };
      this.call.turns.push(t);
      this.call.turns.sort((a, b) => a.id - b.id);
    }
    return t;
  }

  /** События сессии → журнал. Черновики не пишем, только готовое. */
  onEvent(e) {
    if (e.type === "transcript.final") Object.assign(this.turn(e.utterance_id), { es: e.text, kind: e.who });
    else if (e.type === "utterance.who") {
      const t = this.call.turns.find((x) => x.id === e.utterance_id);
      if (t && t.kind !== "plan") t.kind = e.who;
    } else if (e.type === "translation.delta" && e.final) this.turn(e.utterance_id).ru = e.text;
    else if (e.type === "mine.ru") Object.assign(this.turn(e.utterance_id), { kind: "plan", ru: e.text });
    else if (e.type === "compose" && e.items[0]) {
      const t = this.turn(e.utterance_id);
      t.es = e.items[0].es;
      if (e.chosen) Object.assign(t, { kind: "plan", ru: e.items[0].ru, chosen: true });
    }
    else return;
    this.scheduleSave();
  }

  scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), 500);
  }

  save() {
    clearTimeout(this.saveTimer);
    if (!this.call.turns.some((t) => t.es || t.ru)) return; // пустые разговоры не храним
    const calls = loadCalls().filter((c) => c.id !== this.call.id);
    saveCalls([...calls, this.call]);
  }

  end() {
    this.call.ended = new Date().toISOString();
    this.save();
  }

  /** Итог от Claude: приходит после end(), сохраняем в ту же запись. */
  setSummary(text) {
    this.call.summary = text;
    this.save();
  }
}

/** Разговор текстом — для «Поделиться» и копирования. */
export function callText(call) {
  const lines = [`${formatDate(call.started)}${call.goal ? ` — ${call.goal}` : ""}`, ""];
  if (call.summary) lines.push("Итог:", call.summary, "");
  for (const t of call.turns) {
    if (t.kind === "them") lines.push(`Собеседник: ${t.es}`, t.ru ? `  → ${t.ru}` : "");
    else if (t.kind === "me") lines.push(`Я: ${t.es}`);
    else if (t.chosen) lines.push(`Я выбрал ответ: ${t.es}`, `  → ${t.ru}`);
    else lines.push(`Я хотел сказать: ${t.ru}`, t.es ? `  → ${t.es}` : "");
  }
  return lines.filter((l, i) => l !== "" || i === 1).join("\n");
}

export function formatDate(iso) {
  return new Date(iso).toLocaleString("ru-RU", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
}
