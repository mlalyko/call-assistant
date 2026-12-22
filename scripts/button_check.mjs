// Проверка кнопки «я говорю» в Node: каждый файл — одно нажатие кнопки, между ними тишина.
//   node --env-file=.env scripts/button_check.mjs ru.wav es.wav
// Файлы — WAV 16 кГц моно (afconvert -f WAVE -d LEI16@16000 -c 1 in.mp3 out.wav).
// Печатает, какой язык выбран и готовую испанскую фразу для русского.
// Файл с префиксом read: — не нажатие: дождаться автопрослушивания после подготовленной фразы
// и «прочитать» его без кнопки (node … ru.wav read:es.wav).
import { readFileSync } from "node:fs";
import { CallSession } from "../web/session.js";

const FRAME = 640; // 20 мс
const t0 = performance.now();
const at = () => `${((performance.now() - t0) / 1000).toFixed(1)}s`.padStart(6);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let released = 0;
let autoStarted = null; // resolve, когда сессия сама включила прослушивание

const session = new CallSession({
  deepgramKey: process.env.DEEPGRAM_API_KEY,
  claudeKey: process.env.ANTHROPIC_API_KEY,
  goal: process.env.GOAL || "Записать сына к педиатру",
  profile: process.env.PROFILE || "Меня зовут Ivan Petrov. Сын — Mark Petrov, 7 лет, родился 14.03.2019.",
  emit(e) {
    const after = `+${Math.round(performance.now() - released)}ms после отпускания`;
    if (e.type === "error") console.log(at(), "ERROR", e.message);
    if (e.type === "mine.start") console.log(at(), `▼ ${e.auto ? "сама слушает" : "кнопка"} #${e.utterance_id}`);
    if (e.type === "mine.start" && e.auto) autoStarted?.();
    if (e.type === "mine.stop") console.log(at(), "▲ выключилась");
    if (e.type === "transcript.final" && e.why !== "button") console.log(at(), `  основной поток: ${e.who}/${e.why}:`, e.text);
    if (e.type === "mine.partial") console.log(at(), "  …", e.text);
    if (e.type === "mine.cancel") console.log(at(), "  пусто", after);
    if (e.type === "transcript.final" && e.why === "button") console.log(at(), "  ES (своя реплика)", after + ":", e.text);
    if (e.type === "mine.ru") console.log(at(), "  RU", after + ":", e.text);
    if (e.type === "compose") console.log(at(), "  → фраза", after + ":", e.items.map((i) => `${i.es} | ${i.ru}`).join(""));
  },
});

async function play(pcm) {
  for (let i = 0; i < pcm.length; i += FRAME) {
    session.send(new Uint8Array(pcm.subarray(i, i + FRAME)).buffer);
    await sleep(20);
  }
}
const silence = (sec) => Buffer.alloc(Math.round(32000 * sec));

await session.start();
await play(silence(1));
const read = (file) => { const buf = readFileSync(file); return buf.subarray(buf.indexOf("data") + 8); };
let waitAuto = new Promise((r) => { autoStarted = r; });
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("read:")) {
    await Promise.race([waitAuto, sleep(5000)]);
    waitAuto = new Promise((r) => { autoStarted = r; });
    await play(silence(0.8)); // пользователь читает фразу с экрана не сразу
    released = performance.now();
    await play(read(arg.slice(5)));
    await play(silence(3));
    continue;
  }
  const file = arg;
  const buf = readFileSync(file);
  session.mineStart();
  await play(buf.subarray(buf.indexOf("data") + 8));
  await play(silence(0.3));
  released = performance.now();
  const stopping = session.mineStop();
  await play(silence(0.5)); // звук продолжает идти — уже в основной поток
  await stopping;
  await play(silence(3));
}
await session.stop();
process.exit(0);
