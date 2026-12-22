// Прогон браузерного конвейера (web/session.js) в Node на тестовом диалоге.
// Аудио отдаём в Deepgram в реальном темпе кадрами по 20 мс, как AudioWorklet в браузере.
//   node --env-file=.env scripts/web_pipeline_check.mjs medico2 "Записать сына к педиатру"
// Профиль для вариантов ответа — в переменной PROFILE (по умолчанию выдуманный).
// Для диалогов на два голоса сверяет, кто сказал фразу, с разметкой сценария (who).
// TAP="0:me,5:them" — через 1,5 с после фразы #0 «тапнуть» её как свою, #5 — как чужую.
// Задержки перевода и вариантов здесь выше, чем в Safari: Node открывает отдельное
// HTTP/1.1-соединение на каждый параллельный запрос, а Safari шлёт их по одному HTTP/2.
import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CallSession } from "../web/session.js";

const name = process.argv[2] || "medico2";
const goal = process.argv[3] || "Записать сына к педиатру";
const profile = process.env.PROFILE ||
  "Меня зовут Ivan Petrov. Сын — Mark Petrov, 7 лет, родился 14.03.2019. Телефон 600 111 222.";
const QUICK = ["¿Puedes repetir, por favor?", "Más despacio, por favor.", "Un momento, por favor.", "No entiendo.", "Hablo poco español."];

const dir = mkdtempSync(join(tmpdir(), "web-check-"));
const wav = join(dir, "a.wav");
execFileSync("afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", `web/tests/${name}.m4a`, wav]);
const buf = readFileSync(wav);
const pcm = buf.subarray(buf.indexOf("data") + 8);
const lines = JSON.parse(readFileSync("web/tests/manifest.json")).find((e) => e.id === name).lines;

const taps = new Map((process.env.TAP || "").split(",").filter(Boolean).map((x) => {
  const [uid, who] = x.split(":");
  return [Number(uid), who];
}));
const t0 = performance.now();
const at = () => `${((performance.now() - t0) / 1000).toFixed(1)}s`.padStart(6);
let sentBytes = 0;
const finals = new Map(); // uid → {time, truth}
const verdicts = new Map(); // uid → {who, why, truth, text}

/** Реплика сценария, в которую попадает конец фразы (с запасом на хвост и задержку). */
function truthAt(endSec) {
  const line = lines.find((l) => endSec >= l.start && endSec <= l.end + 0.6);
  return line ? line.who || "them" : "?";
}

function onEvent(e) {
  if (e.type === "error") console.log(at(), "ERROR", e.message);
  if (e.type === "transcript.final") {
    const end = sentBytes / 32000 - (e.lag_ms ?? 0) / 1000;
    const truth = truthAt(end);
    finals.set(e.utterance_id, performance.now());
    verdicts.set(e.utterance_id, { who: e.who, why: e.why, truth, text: e.text });
    const mark = e.who === truth ? "  " : "✗ ";
    console.log(at(), `${mark}#${e.utterance_id} spk=${e.speaker} ${e.who}/${e.why} (на самом деле ${truth}):`, e.text);
    if (taps.has(e.utterance_id)) {
      setTimeout(() => {
        console.log(at(), `  👆 тап: #${e.utterance_id} — ${taps.get(e.utterance_id)}`);
        session.setWho(e.utterance_id, taps.get(e.utterance_id));
      }, 1500);
    }
  }
  if (e.type === "utterance.who") {
    const v = verdicts.get(e.utterance_id);
    Object.assign(v, { who: e.who, why: e.why });
    console.log(at(), `  ↺ #${e.utterance_id} теперь ${e.who}/${e.why}${e.who === v.truth ? "" : " ✗"}`);
  }
  if (e.type === "translation.delta" && e.final) {
    const after = Math.round(performance.now() - finals.get(e.utterance_id));
    console.log(at(), `    RU #${e.utterance_id} +${after}ms:`, e.text);
  }
  if (e.type === "suggestions" && e.final) {
    const after = Math.round(performance.now() - finals.get(e.utterance_id));
    console.log(at(), `    варианты #${e.utterance_id} +${after}ms: ${e.items.map((i) => i.es).join(" / ")}`);
  }
}

const session = new CallSession({
  deepgramKey: process.env.DEEPGRAM_API_KEY,
  claudeKey: process.env.ANTHROPIC_API_KEY,
  goal, profile, quick: QUICK, emit: onEvent,
});
await session.start();
const FRAME = 640; // 20 мс PCM16 16 kHz
for (let i = 0; i < pcm.length; i += FRAME) {
  session.send(new Uint8Array(pcm.subarray(i, i + FRAME)).buffer);
  sentBytes = i + FRAME;
  await new Promise((r) => setTimeout(r, 20));
}
await session.stop();

const all = [...verdicts.values()].filter((v) => v.truth !== "?");
const right = all.filter((v) => v.who === v.truth).length;
console.log(`\nкто сказал (итог, с учётом перемечивания): верно ${right} из ${all.length}`);
for (const v of all.filter((v) => v.who !== v.truth)) console.log(`  ✗ ${v.who}/${v.why} вместо ${v.truth}: ${v.text}`);
console.log(`голоса: свой=${session.mySpeaker} баллы=${JSON.stringify([...session.votes])} голосу верим=${session.voiceReady}`);
