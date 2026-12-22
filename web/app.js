// Цель звонка → микрофон → Deepgram (испанский текст) → Claude (перевод на русский и варианты ответа).
// Сервера нет: страница сама ходит в оба сервиса с ключами, которые хранятся на этом устройстве.
import { DeepgramStream } from "./stt.js";
import { Translator } from "./translate.js";
import { Suggester } from "./suggest.js";

const $ = (id) => document.getElementById(id);

const TEMPLATES = [
  ["Врач", "Записать сына к педиатру"],
  ["Школа", "Звонок из школы сына"],
  ["Футбол", "Футбольный клуб сына: тренировки и оплата"],
  ["Магазин", "Магазин: покупка, возврат или обмен размера"],
  ["Курьер", "Доставка посылки"],
];

const QUICK = [
  ["¿Puedes repetir, por favor?", "Можешь повторить?"],
  ["Más despacio, por favor.", "Помедленнее, пожалуйста"],
  ["Un momento, por favor.", "Минутку, пожалуйста"],
  ["No entiendo.", "Не понимаю"],
  ["Hablo poco español.", "Я плохо говорю по-испански"],
];

const DRAFT_STEP_WORDS = 2; // черновой перевод, когда фраза подросла на столько слов

let stt = null;
let translator = null;
let suggester = null;
let draftedWords = new Map();
let pending = new Set(); // чистовые переводы в полёте
let audioCtx = null;
let stream = null;
let wakeLock = null;

// ---------- экран перед звонком ----------
for (const [label, goal] of TEMPLATES) {
  const b = document.createElement("button");
  b.textContent = label;
  b.onclick = () => { $("goal").value = goal; };
  $("templates").append(b);
}

// ---------- ключи API: только в localStorage этого устройства ----------
const KEYS = { deepgram: "key.deepgram", anthropic: "key.anthropic" };
for (const [name, storageKey] of Object.entries(KEYS)) {
  const input = $(`key-${name}`);
  input.value = localStorage.getItem(storageKey) || "";
  input.onchange = () => {
    localStorage.setItem(storageKey, input.value.trim());
    showKeysState();

// Профиль: факты о себе для вариантов ответа, тоже только на этом устройстве.
$("profile").value = localStorage.getItem("profile") || "";
$("profile").onchange = () => localStorage.setItem("profile", $("profile").value.trim());
  };
}
function showKeysState() {
  const ok = Object.values(KEYS).every((k) => localStorage.getItem(k));
  $("keys").open = !ok;
  $("keysState").textContent = ok ? "сохранены" : "нужно ввести";
}
showKeysState();

// ---------- готовые фразы и режим чтения ----------
function openReader(es, ru) {
  $("reader").querySelector(".es").textContent = es;
  $("reader").querySelector(".ru").textContent = ru;
  $("reader").classList.add("open");
}
$("reader").onclick = () => $("reader").classList.remove("open");

for (const [es, ru] of QUICK) {
  const b = document.createElement("button");
  b.innerHTML = "<b></b><span></span>";
  b.querySelector("b").textContent = es;
  b.querySelector("span").textContent = ru;
  b.onclick = () => openReader(es, ru);
  $("quick").append(b);
}

// ---------- лента реплик ----------
function setStatus(text, isError = false) {
  $("status").textContent = text;
  $("status").classList.toggle("error", isError);
}

function utteranceEl(id) {
  const box = $("transcript");
  let el = box.querySelector(`[data-id="${id}"]`);
  if (!el) {
    box.querySelectorAll(".utt.last").forEach((x) => x.classList.remove("last"));
    el = document.createElement("div");
    el.className = "utt last";
    el.dataset.id = id;
    el.dataset.seq = "0";
    el.innerHTML = '<div class="ru draft">…</div><div class="es draft"></div>';
    box.append(el);
  }
  return el;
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

function onTranscript({ utterance_id, text, lag_ms }, final) {
  const el = utteranceEl(utterance_id);
  const es = el.querySelector(".es");
  if (!final && el.dataset.esFinal) return; // запоздавший черновик после чистовика
  if (final) el.dataset.esFinal = "1";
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

function onSuggestions({ utterance_id, items }) {
  const box = $("suggest");
  if (Number(box.dataset.id) > utterance_id) return; // варианты к старой фразе пришли позже новых
  box.dataset.id = String(utterance_id);
  box.replaceChildren(...items.map(({ es, ru }) => {
    const b = document.createElement("button");
    b.innerHTML = "<b></b><span></span>";
    b.querySelector("b").textContent = es;
    b.querySelector("span").textContent = ru;
    b.onclick = () => openReader(es, ru);
    return b;
  }));
}

function scrollDown() {
  const box = $("transcript");
  box.scrollTop = box.scrollHeight;
}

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
  if (event.type === "error") setStatus(event.message, true);
  if (event.type === "transcript.partial") {
    onTranscript(event, false);
    // Черновой перевод, когда текст фразы подрос хотя бы на DRAFT_STEP_WORDS слов.
    const uid = event.utterance_id;
    const words = event.text.split(/\s+/).filter(Boolean).length;
    if (translator && words - (draftedWords.get(uid) || 0) >= DRAFT_STEP_WORDS) {
      draftedWords.set(uid, words);
      translator.draft(uid, event.text);
    }
  }
  if (event.type === "transcript.final") {
    onTranscript(event, true);
    if (translator) {
      const task = translator.final(event.utterance_id, event.text);
      pending.add(task);
      task.finally(() => pending.delete(task));
    }
    // История — законченные фразы до этой; переводом текущей она пополнится позже.
    suggester?.suggest(event.utterance_id, event.text, translator ? [...translator.history] : []);
  }
  if (event.type === "translation.delta") onTranslation(event);
  if (event.type === "suggestions") onSuggestions(event);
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
  $("suggest").replaceChildren();
  $("suggest").dataset.id = "-1";
  $("goalLabel").textContent = goal || "Без цели";
  setStatus("Подключаюсь…");
  document.body.classList.add("in-call");

  try {
    stream = await micPromise;
    await audioCtx.audioWorklet.addModule("pcm-worklet.js");
    draftedWords = new Map();
    translator = new Translator(claudeKey, onEvent, goal);
    suggester = new Suggester(claudeKey, onEvent, goal, localStorage.getItem("profile") || "");
    stt = new DeepgramStream(dgKey, onEvent, "es");
    await stt.start();
  } catch (err) {
    await stop();
    alert(`Не получилось начать: ${err.message}`);
    return;
  }

  setStatus("Слушаю");
  stt.closed.then(() => {
    if (audioCtx) setStatus("Связь с Deepgram потеряна", true);
  });

  const source = audioCtx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(audioCtx, "pcm-worklet");
  node.port.onmessage = ({ data }) => {
    stt?.send(data.pcm);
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
  const [s, t] = [stt, translator];
  stt = null;
  await s?.close();
  await Promise.race([Promise.all(pending), new Promise((r) => setTimeout(r, 5000))]);
  t?.close();
  suggester?.close();
  suggester = null;
  if (translator === t) translator = null;
}

$("start").onclick = () => start();
$("stop").onclick = () => stop();

// Для проверки интерфейса без микрофона: на localhost события можно подать из консоли.
if (location.hostname === "localhost") window.onEvent = onEvent;
