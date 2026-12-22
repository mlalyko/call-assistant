// Прогон браузерного конвейера (web/stt.js + web/translate.js) в Node на тестовом диалоге.
// Аудио отдаём в Deepgram в реальном темпе кадрами по 20 мс, как AudioWorklet в браузере.
//   node --env-file=.env scripts/web_pipeline_check.mjs medico "Записать сына к педиатру"
// Профиль для вариантов ответа — в переменной PROFILE (по умолчанию выдуманный).
import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeepgramStream } from "../web/stt.js";
import { Translator } from "../web/translate.js";
import { Suggester } from "../web/suggest.js";

const name = process.argv[2] || "medico";
const goal = process.argv[3] || "Записать сына к педиатру";
const profile = process.env.PROFILE || "Меня зовут Иван Петров (Ivan Petrov). Сын — Марк (Mark Petrov), 7 лет, родился 14.03.2019. Телефон 600 111 222.";
const dir = mkdtempSync(join(tmpdir(), "web-check-"));
const wav = join(dir, "a.wav");
execFileSync("afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", `web/tests/${name}.m4a`, wav]);
const buf = readFileSync(wav);
const pcm = buf.subarray(buf.indexOf("data") + 8);

const t0 = performance.now();
const at = () => `${((performance.now() - t0) / 1000).toFixed(2)}s`;
const finals = new Map();
let drafted = new Map();
const pending = [];
let translator;
let suggester;

function onEvent(e) {
  if (e.type === "error") console.log(at(), "ERROR", e.message);
  if (e.type === "transcript.partial") {
    const words = e.text.split(/\s+/).filter(Boolean).length;
    if (words - (drafted.get(e.utterance_id) || 0) >= 2) {
      drafted.set(e.utterance_id, words);
      translator.draft(e.utterance_id, e.text);
    }
  }
  if (e.type === "transcript.final") {
    console.log(at(), `ES #${e.utterance_id} lag=${e.lag_ms}ms:`, e.text);
    finals.set(e.utterance_id, performance.now());
    pending.push(translator.final(e.utterance_id, e.text));
    pending.push(suggester.suggest(e.utterance_id, e.text, translator.history));
  }
  if (e.type === "translation.delta" && e.final) {
    const after = Math.round(performance.now() - finals.get(e.utterance_id));
    console.log(at(), `RU #${e.utterance_id} ${e.ms}ms (после ES +${after}ms):`, e.text);
  }
  if (e.type === "suggestions") {
    const after = Math.round(performance.now() - finals.get(e.utterance_id));
    if (e.items.length === 1 && !e.final) console.log(at(), `   1-й вариант #${e.utterance_id} +${after}ms`);
    if (e.final) {
      console.log(at(), `   варианты #${e.utterance_id} +${after}ms:`);
      for (const it of e.items) console.log(`      ${it.es}  —  ${it.ru}`);
    }
  }
}

translator = new Translator(process.env.ANTHROPIC_API_KEY, onEvent, goal);
suggester = new Suggester(process.env.ANTHROPIC_API_KEY, onEvent, goal, profile);
const stt = new DeepgramStream(process.env.DEEPGRAM_API_KEY, onEvent, "es");
await stt.start();
const FRAME = 640; // 20 мс PCM16 16 kHz
for (let i = 0; i < pcm.length; i += FRAME) {
  stt.send(new Uint8Array(pcm.subarray(i, i + FRAME)).buffer);
  await new Promise((r) => setTimeout(r, 20));
}
await stt.close();
await Promise.all(pending);
translator.close();
suggester.close();
console.log("готово");
