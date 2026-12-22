// Цель звонка → микрофон → Deepgram (испанский текст) → Claude (перевод на русский и варианты ответа).
// Сервера нет: страница сама ходит в оба сервиса с ключами, которые хранятся на этом устройстве.
import { CallSession } from "./session.js";
import { CallLog, loadCalls } from "./log.js";
import { Dictation } from "./dictate.js";
import { summarize } from "./summary.js";

const $ = (id) => document.getElementById(id);
// ?debug в адресе — показать задержки распознавания и перевода.
if (new URLSearchParams(location.search).has("debug")) document.body.classList.add("debug");

const WHY = { match: "по фразе", voice: "по голосу", manual: "вручную", button: "кнопкой" };
const TALK_IDLE = "🎙 Я говорю";
const HOLD_MS = 400; // дольше — это удержание: отпустил, и кнопка выключилась

let session = null;
let callLog = null; // журнал текущего разговора
let audioCtx = null;
let stream = null;
let wakeLock = null;

// ---------- цель голосом: держи, пока говоришь, или нажми — скажи — нажми ----------
let dictation = null;
let dictateDown = 0;
let dictateTap = false;
const DICTATE_IDLE = "🎙 Надиктовать";
function dictateView(on, text) {
  $("dictate").classList.toggle("on", on);
  $("dictate").textContent = on ? text : DICTATE_IDLE;
}
async function dictateStart() {
  const key = localStorage.getItem("key.deepgram");
  if (!key) { $("keys").open = true; alert("Сначала введи ключ Deepgram"); return; }
  const before = $("goal").value.trim();
  dictation = new Dictation(key, (text) => {
    $("goal").value = [before, text].filter(Boolean).join(" ");
  });
  try {
    await dictation.start();
  } catch (err) {
    dictation = null;
    dictateDown = 0;
    dictateTap = false;
    dictateView(false);
    alert(`Не получилось включить микрофон: ${err.message}`);
  }
}
async function dictateStop() {
  const d = dictation;
  dictation = null;
  dictateDown = 0;
  dictateTap = false;
  dictateView(true, "Дописываю…");
  await d?.stop();
  dictateView(false);
}
$("dictate").addEventListener("pointerdown", (e) => {
  e.preventDefault();
  if (dictateTap) { dictateStop(); return; }
  if (dictation) return;
  $("dictate").setPointerCapture(e.pointerId);
  dictateDown = performance.now();
  dictateView(true, "Говори… отпусти — готово");
  dictateStart();
});
$("dictate").addEventListener("pointerup", () => {
  if (!dictateDown || !dictation) return; // микрофон не включился — уже показали ошибку
  if (performance.now() - dictateDown >= HOLD_MS) { dictateStop(); return; }
  dictateDown = 0;
  dictateTap = true;
  dictateView(true, "Говори… нажми — готово");
});
$("dictate").addEventListener("pointercancel", () => { if (dictateDown && !dictateTap) dictateStop(); });
$("dictate").addEventListener("contextmenu", (e) => e.preventDefault());

// ---------- ключи API: только в localStorage этого устройства ----------
const KEYS = { deepgram: "key.deepgram", anthropic: "key.anthropic" };
for (const [name, storageKey] of Object.entries(KEYS)) {
  const input = $(`key-${name}`);
  input.value = localStorage.getItem(storageKey) || "";
  input.onchange = () => {
    localStorage.setItem(storageKey, input.value.trim());
    showKeysState();
  };
}

// Профиль: факты о себе для вариантов ответа, тоже только на этом устройстве.
// Сохраняем на каждый ввод: в iOS change приходит только при уходе из поля.
$("profile").value = localStorage.getItem("profile") || "";
$("profile").oninput = () => localStorage.setItem("profile", $("profile").value.trim());
function showKeysState() {
  const ok = Object.values(KEYS).every((k) => localStorage.getItem(k));
  $("keys").open = !ok;
  $("keysState").textContent = ok ? "сохранены" : "нужно ввести";
}
showKeysState();

// ---------- фраза крупно, для чтения вслух ----------
function openReader(es, ru) {
  $("reader").querySelector(".es").textContent = es;
  $("reader").querySelector(".ru").textContent = ru;
  $("reader").classList.add("open");
}
$("reader").onclick = () => $("reader").classList.remove("open");

// ---------- лента реплик ----------
const LISTENING = "Слушаю · говоришь сам — держи «Я говорю» или нажми";
let statusTimer = null;
/** Ошибка видна 6 с и сменяется обычной строкой: разовый сбой перевода не должен висеть весь разговор. */
function setStatus(text, isError = false) {
  clearTimeout(statusTimer);
  $("status").textContent = text;
  $("status").classList.toggle("error", isError);
  if (isError && session) statusTimer = setTimeout(() => session && setStatus(LISTENING), 6000);
}

function utteranceEl(id) {
  const box = $("transcript");
  let el = box.querySelector(`[data-id="${id}"]`);
  if (!el) {
    el = document.createElement("div");
    el.className = "utt";
    el.dataset.id = id;
    el.dataset.seq = "0";
    el.innerHTML = '<div class="ru draft">…</div><div class="es draft"></div><div class="who"></div>';
    // Тап — «это сказал я / это сказал собеседник»: исправляет ошибку и учит различать голоса.
    el.onclick = () => session?.setWho(Number(id), el.classList.contains("me") ? "them" : "me");
    box.append(el);
  }
  return el;
}

/** Сторона фразы: свои — справа и без перевода; крупно выделяем последнюю фразу собеседника. */
function setWho(el, who, why) {
  el.classList.toggle("me", who === "me");
  el.querySelector(".who").textContent = who === "me" ? `я · ${WHY[why] || ""}` : "";
  const box = $("transcript");
  box.querySelectorAll(".utt.last").forEach((x) => x.classList.remove("last"));
  const them = box.querySelectorAll(".utt:not(.me)");
  them[them.length - 1]?.classList.add("last");
}

function withMs(node, text, ms) {
  node.textContent = text;
  if (ms != null) {
    const s = document.createElement("span");
    s.className = "ms";
    s.textContent = `${ms} мс`;
    node.append(s);
  }
}

function onTranscript({ utterance_id, text, lag_ms, who, why }, final) {
  const el = utteranceEl(utterance_id);
  const es = el.querySelector(".es");
  if (!final && el.dataset.esFinal) return; // запоздавший черновик после чистовика
  if (final) el.dataset.esFinal = "1";
  setWho(el, who, why);
  es.classList.toggle("draft", !final);
  withMs(es, text, final ? lag_ms : null);
  scrollDown();
}

function onTranslation({ utterance_id, seq, text, final, ms }) {
  const el = utteranceEl(utterance_id);
  if (el.dataset.ruFinal) return; // чистовик уже показан — черновики больше не трогают
  if (!final && seq < Number(el.dataset.seq)) return; // ответ на старый кусок пришёл позже нового
  el.dataset.seq = String(seq);
  if (final) el.dataset.ruFinal = "1";
  const ru = el.querySelector(".ru");
  ru.classList.toggle("draft", !final);
  withMs(ru, text, final ? ms : null);
  scrollDown();
}

// ---------- кнопка «я говорю»: держи, пока говоришь, или нажми, скажи, нажми ещё раз ----------
// Сессия может включить кнопку и сама: после фразы из русского слушает, как ты её читаешь.
// Вид кнопки меняют события mine.start / mine.stop.
let talkDown = 0; // когда нажали; 0 — не держат
let talkTap = false; // кнопка включена без удержания — выключится следующим нажатием
function talkOff() {
  talkDown = 0;
  session?.mineStop();
}
function talkView(on, text) {
  $("talk").classList.toggle("on", on);
  $("talk").textContent = on ? text : TALK_IDLE;
  if (!on) { talkDown = 0; talkTap = false; }
}
$("talk").addEventListener("pointerdown", (e) => {
  e.preventDefault();
  if (!session) return;
  if (talkTap) { talkOff(); return; } // второе нажатие в режиме «нажал — сказал — нажал»
  $("talk").setPointerCapture(e.pointerId);
  talkDown = performance.now();
  session.mineStart();
  talkView(true, "Говори… отпусти — готово");
});
$("talk").addEventListener("pointerup", () => {
  if (!talkDown) return;
  if (performance.now() - talkDown >= HOLD_MS) { talkOff(); return; }
  talkTap = true; // короткое нажатие: слушаем до следующего
  talkDown = 0;
  talkView(true, "Говори… нажми — готово");
});
$("talk").addEventListener("pointercancel", () => { if (talkDown && !talkTap) talkOff(); });
$("talk").addEventListener("contextmenu", (e) => e.preventDefault());

function onMine(event) {
  const el = utteranceEl(event.utterance_id);
  const es = el.querySelector(".es");
  if (event.type === "mine.stop") {
    talkView(false);
    return;
  }
  if (event.type === "mine.start") {
    if (event.auto) {
      talkTap = true; // выключится само на паузе или нажатием
      talkView(true, "Читай вслух… нажми — готово");
    }
    setWho(el, "me", "button");
    withMs(es, "…", null);
    es.classList.add("draft");
  } else if (event.type === "mine.partial") {
    withMs(es, event.text, null);
  } else if (event.type === "mine.cancel") {
    el.remove();
  } else if (event.type === "mine.ru") {
    // Русская фраза в разговор не идёт: показываем её и ждём испанскую для чтения вслух.
    el.classList.remove("me");
    el.classList.add("plan");
    el.querySelector(".who").textContent = "";
    const ru = el.querySelector(".ru");
    ru.classList.remove("draft");
    ru.textContent = event.text;
    withMs(es, "…", null);
  } else if (event.type === "compose") {
    const item = event.items[0];
    if (!item) { withMs(es, "не получилось — скажи ещё раз", null); return; }
    if (event.chosen) {
      // выбранный вариант ответа: та же рамка, сверху — перевод
      el.classList.add("plan");
      el.querySelector(".ru").classList.remove("draft");
      el.querySelector(".ru").textContent = item.ru;
    }
    es.classList.remove("draft");
    withMs(es, item.es, null);
    el.onclick = () => openReader(item.es, item.ru); // крупно — только по тапу
    el.querySelector(".who").textContent = "прочитай вслух — нажимать ничего не нужно";
  }
  scrollDown();
}

function onSuggestions({ utterance_id, items }) {
  const box = $("suggest");
  if (Number(box.dataset.id) > utterance_id) return; // варианты к старой фразе пришли позже новых
  box.dataset.id = String(utterance_id);
  box.replaceChildren(...items.map(({ es, ru }) => {
    const b = document.createElement("button");
    b.innerHTML = "<b></b><span></span>";
    b.querySelector("b").textContent = es;
    b.querySelector("span").textContent = ru;
    b.onclick = () => session?.choose({ es, ru });
    return b;
  }));
}

// Лента держится у низа, пока пользователь сам не прокрутил вверх. Низ уезжает не только от новых
// фраз: когда появляются варианты ответа, лента становится ниже — это ловит ResizeObserver.
// Отпускаем низ, только если пользователь прокрутил выше того места, куда ленту поставили мы:
// новые фразы тоже дают событие scroll (низ уехал), и по нему одному решать нельзя.
let stickToBottom = true;
let autoTop = 0; // куда лента прокручена нами в последний раз
function scrollDown() {
  const box = $("transcript");
  if (!stickToBottom) return;
  box.scrollTop = box.scrollHeight;
  autoTop = box.scrollTop;
}
$("transcript").addEventListener("scroll", () => {
  const box = $("transcript");
  if (box.scrollHeight - box.scrollTop - box.clientHeight < 40) stickToBottom = true;
  else if (box.scrollTop < autoTop - 5) stickToBottom = false;
});
new ResizeObserver(scrollDown).observe($("transcript"));

// ---------- звук и соединение ----------
async function requestWakeLock() {
  if (!("wakeLock" in navigator)) return;
  try {
    wakeLock = await navigator.wakeLock.request("screen");
  } catch (err) {
    console.warn("wakeLock", err);
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && audioCtx) requestWakeLock();
});

function onEvent(event) {
  callLog?.onEvent(event);
  if (event.type === "error") setStatus(event.message, true);
  if (event.type === "connection") {
    if (event.ok) setStatus(LISTENING);
    else { setStatus("Пропала связь — переподключаюсь…", true); clearTimeout(statusTimer); }
  }
  if (event.type === "transcript.partial") onTranscript(event, false);
  if (event.type === "transcript.final") onTranscript(event, true);
  if (event.type === "utterance.who") setWho(utteranceEl(event.utterance_id), event.who, event.why);
  if (event.type === "translation.delta") onTranslation(event);
  if (event.type === "suggestions") onSuggestions(event);
  if (event.type.startsWith("mine.") || event.type === "compose") onMine(event);
}

async function start() {
  const constraints = {
    echoCancellation: $("ec").checked,
    noiseSuppression: $("ns").checked,
    autoGainControl: $("agc").checked,
  };
  const goal = $("goal").value.trim();
  const dgKey = localStorage.getItem(KEYS.deepgram);
  const claudeKey = localStorage.getItem(KEYS.anthropic);
  if (!dgKey || !claudeKey) {
    $("keys").open = true;
    alert("Сначала введи ключи Deepgram и Anthropic");
    return;
  }
  // AudioContext и getUserMedia — синхронно в обработчике нажатия, иначе iOS не даст звук.
  audioCtx = new AudioContext();
  const micPromise = navigator.mediaDevices.getUserMedia({ audio: { ...constraints, channelCount: 1 } });

  $("transcript").replaceChildren();
  $("summary").hidden = true;
  stickToBottom = true;
  $("suggest").replaceChildren();
  $("suggest").dataset.id = "-1";
  $("goalLabel").textContent = goal || "Без цели";
  callLog = new CallLog(goal);
  setStatus("Подключаюсь…");
  document.body.classList.add("in-call");

  try {
    stream = await micPromise;
    await audioCtx.audioWorklet.addModule("pcm-worklet.js");
    session = new CallSession({
      deepgramKey: dgKey,
      claudeKey,
      goal,
      profile: localStorage.getItem("profile") || "",
      emit: onEvent,
    });
    await session.start();
  } catch (err) {
    await stop();
    alert(`Не получилось начать: ${err.message}`);
    return;
  }

  setStatus(LISTENING);
  session.closed.then(() => {
    if (!audioCtx) return;
    clearTimeout(statusTimer);
    setStatus("Связь не вернулась за минуту — нажми «Стоп» и начни заново", true);
    clearTimeout(statusTimer); // эту ошибку не прячем
  });

  const source = audioCtx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(audioCtx, "pcm-worklet");
  node.port.onmessage = ({ data }) => {
    session?.send(data.pcm);
    $("level").style.width = `${Math.min(100, data.rms * 400)}%`;
  };
  source.connect(node);
  await audioCtx.resume();
  await requestWakeLock();
}

async function stop() {
  // Сначала глушим микрофон, потом даём Deepgram и Claude доделать последнюю фразу.
  stream?.getTracks().forEach((t) => t.stop());
  const ctx = audioCtx;
  audioCtx = null;
  await ctx?.close();
  await wakeLock?.release().catch(() => {});
  stream = null;
  wakeLock = null;
  document.body.classList.remove("in-call");
  talkView(false);
  const current = session;
  await current?.stop();
  if (session === current) session = null;
  const log = callLog;
  callLog = null;
  log?.end(); // после stop: последние переводы уже пришли
  showHistoryLink();
  if (log) showSummary(log);
}

// ---------- итог разговора: на стартовом экране, пока не начали новый ----------
async function showSummary(log) {
  if (!log.call.turns.some((t) => t.es)) return;
  const box = $("summary");
  box.hidden = false;
  box.querySelector(".text").textContent = "Подвожу итог…";
  box.querySelector(".goal").textContent = log.call.goal || "Последний разговор";
  const text = await summarize(localStorage.getItem(KEYS.anthropic), log.call, localStorage.getItem("profile") || "");
  if (session) return; // уже начали новый разговор
  if (!text) { box.hidden = true; return; }
  log.setSummary(text);
  box.querySelector(".text").textContent = text;
}

$("start").onclick = () => start();
// Закрыли вкладку посреди разговора — сохранить то, что есть.
addEventListener("pagehide", () => callLog?.save());

function showHistoryLink() {
  const n = loadCalls().length;
  $("historyLink").textContent = `История разговоров (${n}) →`;
  $("historyLink").hidden = n === 0;
}
showHistoryLink();
$("stop").onclick = () => stop();

// Работа без сети и установка на экран «Домой».
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch((err) => console.warn("sw", err));

// Для проверки интерфейса без микрофона: на localhost события можно подать из консоли.
if (["localhost", "127.0.0.1"].includes(location.hostname)) {
  window.onEvent = onEvent;
  window.setSession = (s) => { session = s; }; // подменить сессию заглушкой, чтобы проверить кнопку
}
