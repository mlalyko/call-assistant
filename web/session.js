// Один разговор: распознавание → кто сказал фразу → перевод и варианты ответа.
// Используется страницей (app.js) и стендом scripts/web_pipeline_check.mjs.
//
// Кто сказал законченную фразу (who: "me" | "them", why — почему так решили):
// 1. Вручную (why "manual"): тап по фразе на экране. Это решение не меняется.
// 2. Голос (why "voice"): Deepgram с diarize даёт каждой фразе номер голоса. Свой номер узнаём
//    по баллам: фраза совпала с подготовленной — +1 «я» её голосу и +1 «собеседник» голосу фразы,
//    к которой были подсказки; тап — ±3. Свой номер известен, когда у него «я» больше
//    «собеседника» хотя бы на 2, и голосу верим, только если ещё хотя бы две фразы пришли
//    с другим номером. Если Deepgram слышит всех одним голосом (бывает с двумя мужскими),
//    признак не включается. Одно случайное совпадение голоса не переворачивает.
// 3. Совпадение (why "match"): фраза похожа на ту, что пользователь собрался сказать: подготовленную
//    из русского кнопкой «я говорю» или вариант ответа, по которому он тапнул (choose). С вариантами ответа не сравниваем: собеседник часто говорит
//    то же, что модель предложила пользователю, и фраза ложно засчитывалась «мне».
// Иначе фраза — собеседника (why "default").
// 0. Кнопка «я говорю» (why "button") — главный признак: пока кнопка нажата, звук идёт не в основной
//    поток, а в два своих: испанский и русский. Где Deepgram увереннее, тот язык и был.
//    По-испански — своя реплика в разговоре; по-русски — Composer делает из неё испанскую фразу
//    для чтения вслух (событие compose), а сама русская фраза в разговор не попадает.
// Когда голос включается или выключается, прошлые фразы перемечаются (событие utterance.who).
//
// Наружу, кроме событий переводчика и подсказок:
// transcript.partial {…, who}, transcript.final {…, who, why}, utterance.who {utterance_id, who, why},
// mine.start / mine.partial {utterance_id, text} / mine.ru {utterance_id, text} / mine.cancel {utterance_id}.
import { DeepgramStream, counter } from "./stt.js";
import { Composer } from "./compose.js";
import { Translator } from "./translate.js";
import { Suggester } from "./suggest.js";
import { bestMatch, LOOSE } from "./match.js";

const DRAFT_STEP_WORDS = 2; // черновой перевод, когда фраза подросла на столько слов
const MATCH_VOTE = 1;
const MANUAL_VOTE = 3;
const MY_MARGIN = 2; // насколько «я» должно перевешивать «собеседника» у своего номера голоса
const OTHER_UTTERANCES = 2; // сколько фраз с другим номером нужно, чтобы верить голосу
const FINALIZE_WAIT_MS = 2000; // сколько ждать хвост своей фразы после отпускания кнопки
const KEEPALIVE_EVERY_MS = 2000;
const AUTO_SILENCE_MS = 1200; // автопрослушивание: столько тишины после слов — фраза сказана
const AUTO_WAIT_MS = 10000; // автопрослушивание: столько ждём, что пользователь начнёт читать
const PLANNED_KEEP = 2; // сколько последних подготовленных фраз сравнивать мягче

export class CallSession {
  constructor({ deepgramKey, claudeKey, goal = "", profile = "", emit }) {
    this.emit = emit;
    this.nextId = counter(); // общий счётчик фраз: основной поток и кнопка
    this.stt = new DeepgramStream(deepgramKey, (e) => this.onStt(e), "es", this.nextId);
    // Потоки для кнопки «я говорю»: открыты весь разговор, звук получают только при нажатой кнопке.
    this.mine = {
      es: new DeepgramStream(deepgramKey, (e) => this.onMine("es", e), "es", () => -1),
      ru: new DeepgramStream(deepgramKey, (e) => this.onMine("ru", e), "ru", () => -1),
    };
    this.button = null; // нажатая кнопка: {uid, parts, live, stopping, finalized, auto}
    this.planned = []; // испанские фразы, подготовленные из русского: их пользователь читает вслух
    this.composer = new Composer(claudeKey, (e) => this.emit(e), goal, profile);
    this.translator = new Translator(claudeKey, (e) => this.onTranslation(e), goal);
    this.suggester = new Suggester(claudeKey, (e) => this.onSuggestions(e), goal, profile);
    this.utterances = new Map(); // uid → {uid, es, ru, who, why, speaker, translating}
    this.drafted = new Map(); // uid → сколько слов было в последнем черновике
    this.pending = new Set(); // чистовые переводы в полёте
    this.suggestedFor = null; // uid фразы собеседника, к которой сейчас подсказки
    this.votes = new Map(); // номер голоса → {me, them}
    this.lost = new Set(); // потоки, у которых сейчас нет связи
  }

  /** Связь потока пропала или вернулась: наружу — только смена общего состояния. */
  onLink(name, e) {
    const before = this.lost.size;
    if (e.type === "stt.lost") this.lost.add(name);
    else this.lost.delete(name);
    if (!before !== !this.lost.size) this.emit({ type: "connection", ok: this.lost.size === 0 });
  }

  /** Свой номер голоса или null, пока баллов мало. */
  get mySpeaker() {
    let best = null;
    let bestMargin = MY_MARGIN - 1;
    for (const [speaker, { me, them }] of this.votes) {
      if (me - them > bestMargin) [best, bestMargin] = [speaker, me - them];
    }
    return best;
  }

  get voiceReady() {
    const my = this.mySpeaker;
    if (my == null) return false;
    let others = 0;
    for (const u of this.utterances.values()) if (u.speaker != null && u.speaker !== my) others++;
    return others >= OTHER_UTTERANCES;
  }

  vote(speaker, who, weight) {
    if (speaker == null) return;
    const v = this.votes.get(speaker) || { me: 0, them: 0 };
    v[who] += weight;
    this.votes.set(speaker, v);
  }

  /** Решение по голосу или null, если голосу пока не верим. */
  byVoice(utt) {
    if (!this.voiceReady || utt.speaker == null) return null;
    return utt.speaker === this.mySpeaker ? "me" : "them";
  }

  async start() {
    await Promise.all([this.stt.start(), this.mine.es.start(), this.mine.ru.start()]);
    this.keepAlive = setInterval(() => {
      for (const s of [this.stt, this.mine.es, this.mine.ru]) s.keepAlive();
    }, KEEPALIVE_EVERY_MS);
  }

  /** Выполняется, когда Deepgram закрыл любой из потоков: без любого из них разговор не работает. */
  get closed() {
    return Promise.race([this.stt.closed, this.mine.es.closed, this.mine.ru.closed]);
  }

  send(pcm) {
    if (this.button && !this.button.stopping) {
      this.mine.es.send(pcm);
      this.mine.ru.send(pcm);
    } else {
      this.stt.send(pcm);
    }
  }

  /** Кнопка нажата: дальше говорит пользователь.
   *  auto — включили сами после подготовленной фразы: выключится на паузе после слов
   *  или если пользователь так и не заговорил. */
  mineStart({ auto = false } = {}) {
    if (this.button || this.stopped) return;
    this.stt.finalize(); // недосказанное собеседником — отдельной фразой, до нашей
    const uid = this.nextId();
    this.button = { uid, parts: { es: [], ru: [] }, live: { es: "", ru: "" }, stopping: false, finalized: new Set(), auto };
    if (auto) this.button.timer = setTimeout(() => this.mineStop(), AUTO_WAIT_MS);
    this.emit({ type: "mine.start", utterance_id: uid, auto });
  }

  /** Кнопка отпущена: дождаться хвоста из обоих потоков и решить, на каком языке это было. */
  async mineStop() {
    const b = this.button;
    if (!b || b.stopping) return;
    b.stopping = true;
    clearTimeout(b.timer);
    this.emit({ type: "mine.stop", utterance_id: b.uid });
    const finalized = new Promise((resolve) => { b.onFinalized = resolve; });
    this.mine.es.finalize();
    this.mine.ru.finalize();
    await Promise.race([finalized, new Promise((r) => setTimeout(r, FINALIZE_WAIT_MS))]);
    this.button = null;
    const lang = score(b.parts.es) >= score(b.parts.ru) ? "es" : "ru";
    const text = [...b.parts[lang].map((p) => p.text), b.live[lang]].join(" ").replace(/\s+/g, " ").trim();
    if (!text) {
      this.emit({ type: "mine.cancel", utterance_id: b.uid });
      return;
    }
    if (lang === "es") {
      const utt = { uid: b.uid, es: text, ru: null, who: "me", why: "button", speaker: null, translating: false };
      this.utterances.set(utt.uid, utt);
      this.emit({ type: "transcript.final", utterance_id: utt.uid, text, lag_ms: null, speaker: null, who: "me", why: "button" });
      return;
    }
    this.emit({ type: "mine.ru", utterance_id: b.uid, text });
    const task = this.composer.compose(b.uid, text, this.history(b.uid)).then((item) => {
      if (item) this.plan(item.es);
    });
    this.pending.add(task);
    task.finally(() => this.pending.delete(task));
  }

  /** Пользователь собрался сказать эту фразу: сразу слушаем, как он её читает. Если он скажет её
   *  без кнопки (автопрослушивание уже выключилось), основной поток узнает её мягким сравнением. */
  plan(es) {
    this.planned = [...this.planned, es].slice(-PLANNED_KEEP);
    this.mineStart({ auto: true });
  }

  /** Тап по варианту ответа: показать его как фразу для чтения вслух и слушать. */
  choose({ es, ru }) {
    if (this.stopped) return;
    const uid = this.nextId();
    this.emit({ type: "compose", utterance_id: uid, items: [{ es, ru }], final: true, chosen: true });
    this.plan(es);
  }

  onMine(lang, e) {
    if (e.type === "stt.lost" || e.type === "stt.back") return this.onLink(lang, e);
    const b = this.button;
    if (!b) return;
    if (e.type === "transcript.partial") {
      b.live[lang] = e.text; // текущая, ещё не законченная фраза потока
    } else if (e.type === "transcript.final") {
      b.parts[lang].push({ text: e.text, confidence: e.confidence, words: e.text.split(/\s+/).length });
      b.live[lang] = "";
    } else if (e.type === "transcript.finalized") {
      b.finalized.add(lang);
      if (b.finalized.size === 2) b.onFinalized?.();
      return;
    } else {
      return;
    }
    if (b.auto && !b.stopping) {
      // Автопрослушивание: выключиться после паузы в словах.
      clearTimeout(b.timer);
      b.timer = setTimeout(() => this.mineStop(), AUTO_SILENCE_MS);
    }
    // На экране — текст того потока, что пока увереннее (до первых готовых кусков — испанский).
    const shownLang = score(b.parts.ru) > score(b.parts.es) ? "ru" : "es";
    const text = [...b.parts[shownLang].map((p) => p.text), b.live[shownLang]].join(" ").trim();
    if (text) this.emit({ type: "mine.partial", utterance_id: b.uid, text });
  }

  /** Дать Deepgram дораспознать хвост, а Claude — перевести последние фразы (до 5 с). */
  async stop() {
    this.stopped = true;
    clearInterval(this.keepAlive);
    if (this.button) await this.mineStop();
    await Promise.all([this.stt.close(), this.mine.es.close(), this.mine.ru.close()]);
    await Promise.race([Promise.all(this.pending), new Promise((r) => setTimeout(r, 5000))]);
    this.translator.close();
    this.suggester.close();
    this.composer.close();
  }

  /** История до фразы uid для промптов: [{who, es, ru}]. */
  history(uid) {
    return [...this.utterances.values()]
      .filter((u) => u.uid < uid)
      .map(({ who, why, es, ru }) => ({ who, why, es, ru }));
  }

  onStt(e) {
    if (e.type === "stt.lost" || e.type === "stt.back") return this.onLink("main", e);
    if (e.type === "transcript.partial") {
      const mine = this.voiceReady && e.speaker === this.mySpeaker;
      this.emit({ ...e, who: mine ? "me" : "them" });
      const words = e.text.split(/\s+/).filter(Boolean).length;
      if (!mine && words - (this.drafted.get(e.utterance_id) || 0) >= DRAFT_STEP_WORDS) {
        this.drafted.set(e.utterance_id, words);
        this.translator.draft(e.utterance_id, e.text, this.history(e.utterance_id));
      }
      return;
    }
    if (e.type !== "transcript.final") return;
    const utt = { uid: e.utterance_id, es: e.text, ru: null, speaker: e.speaker, translating: false };
    utt.matched = Boolean(bestMatch(utt.es, this.planned, LOOSE));
    this.utterances.set(utt.uid, utt);
    if (utt.matched) this.learn(utt);
    Object.assign(utt, this.classify(utt));
    this.emit({ ...e, who: utt.who, why: utt.why });
    this.apply(utt);
    this.relabel();
  }

  classify(utt) {
    const voice = this.byVoice(utt);
    if (voice) return { who: voice, why: "voice" };
    if (utt.matched) return { who: "me", why: "match" };
    return { who: "them", why: "default" };
  }

  /** Фраза совпала с подсказкой: балл «я» её голосу и «собеседник» — голосу фразы с подсказками. */
  learn(utt) {
    this.vote(utt.speaker, "me", MATCH_VOTE);
    // Фраза с подсказками, а если их ещё не было — последняя фраза собеседника.
    const before = [...this.utterances.values()].filter((u) => u.uid < utt.uid && u.who === "them");
    const prompted = this.utterances.get(this.suggestedFor) || before[before.length - 1];
    if (prompted && prompted.who === "them") this.vote(prompted.speaker, "them", MATCH_VOTE);
  }

  /** Довести фразу до нужного вида: своей — без перевода, собеседника — с переводом. */
  apply(utt) {
    if (utt.who === "me") {
      this.translator.cancel(utt.uid);
      return;
    }
    if (utt.ru == null && !utt.translating) {
      utt.translating = true;
      const task = this.translator.final(utt.uid, utt.es, this.history(utt.uid)).then((ru) => {
        utt.ru = ru;
        utt.translating = false;
      });
      this.pending.add(task);
      task.finally(() => this.pending.delete(task));
    }
    const latest = Math.max(...this.utterances.keys());
    if (utt.uid === latest && this.suggestedFor !== utt.uid) {
      this.suggestedFor = utt.uid;
      this.suggester.suggest(utt.uid, utt.es, this.history(utt.uid));
    }
  }

  /** Переметить прошлые фразы (кроме ручных), если решение для них изменилось. */
  relabel() {
    for (const utt of this.utterances.values()) {
      if (utt.why === "manual" || utt.why === "button") continue;
      const { who, why } = this.classify(utt);
      if (who === utt.who && why === utt.why) continue;
      const changed = who !== utt.who;
      Object.assign(utt, { who, why });
      if (!changed) continue;
      this.emit({ type: "utterance.who", utterance_id: utt.uid, who, why });
      this.apply(utt);
    }
  }

  /** Тап по фразе: пользователь сам говорит, чья она. */
  setWho(uid, who) {
    const utt = this.utterances.get(uid);
    if (!utt) return;
    // Передумал — снимаем баллы прошлого ручного решения.
    if (utt.why === "manual") this.vote(utt.speaker, utt.who, -MANUAL_VOTE);
    this.vote(utt.speaker, who, MANUAL_VOTE);
    Object.assign(utt, { who, why: "manual" });
    this.emit({ type: "utterance.who", utterance_id: uid, who, why: "manual" });
    this.apply(utt);
    this.relabel();
  }

  onTranslation(e) {
    // Перевод мог прийти уже после того, как фраза оказалась своей.
    if (e.type === "translation.delta" && this.utterances.get(e.utterance_id)?.who === "me") return;
    this.emit(e);
  }

  onSuggestions(e) {
    this.emit(e);
  }
}

/** Уверенность потока по готовым кускам: средняя по словам; пусто — 0. */
function score(parts) {
  const words = parts.reduce((n, p) => n + p.words, 0);
  return words ? parts.reduce((sum, p) => sum + p.confidence * p.words, 0) / words : 0;
}
