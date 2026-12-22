// Потоковое распознавание через Deepgram прямо из браузера: сборка фраз из Results / UtteranceEnd.
// Та же логика, что в app/stt.py (стенд для замеров):
// - Results is_final=false — черновик текущего куска, может меняться;
// - Results is_final=true — кусок зафиксирован;
// - Results speech_final=true — пауза дольше endpointing, фраза закончена;
// - UtteranceEnd — страховка, если speech_final не пришёл (шум).
// Наружу: transcript.partial {utterance_id, text, committed, speaker} и
// transcript.final {utterance_id, text, lag_ms, speaker}. speaker — номер голоса от Deepgram (diarize):
// за кем большинство слов фразы; номера стабильны в пределах одного соединения.
// lag_ms — сколько аудио ушло после конца последнего слова к моменту «фраза закончена».
// confidence — средняя уверенность Deepgram по словам фразы (по ней кнопка «я говорю» выбирает язык).
// Номера фраз даёт nextId: у нескольких потоков одного разговора счётчик общий.

const SAMPLE_RATE = 16000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;

export function listenUrl(language = "es") {
  const params = new URLSearchParams({
    model: "nova-3",
    language,
    encoding: "linear16",
    sample_rate: String(SAMPLE_RATE),
    channels: "1",
    interim_results: "true",
    endpointing: "200",
    utterance_end_ms: "1000",
    vad_events: "true",
    smart_format: "true",
    punctuate: "true",
    diarize: "true",
  });
  return `wss://api.deepgram.com/v1/listen?${params}`;
}

export class DeepgramStream {
  constructor(apiKey, emit, language = "es", nextId = counter()) {
    this.apiKey = apiKey;
    this.emit = emit;
    this.language = language;
    this.url = listenUrl(language);
    this.nextId = nextId;
    this.ws = null;
    this.committed = [];
    this.confidences = []; // уверенность слов зафиксированных кусков фразы
    this.utteranceId = null; // номер берём, когда у фразы появились первые слова
    this.sentBytes = 0;
    this.lastWordEnd = null;
    this.speakerWords = new Map(); // номер голоса → сколько слов зафиксированных кусков фразы
    this.closed = null; // Promise, которая выполняется, когда Deepgram закрыл поток
  }

  get audioSeconds() {
    return this.sentBytes / BYTES_PER_SECOND;
  }

  start() {
    return new Promise((resolve, reject) => {
      // Браузер не умеет ставить заголовки в WebSocket: Deepgram принимает ключ в подпротоколе.
      const ws = new WebSocket(this.url, ["token", this.apiKey]);
      ws.binaryType = "arraybuffer";
      let opened = false;
      this.closed = new Promise((done) => {
        ws.onclose = (e) => {
          this.finish(null); // отдаём недосказанное
          this.ws = null;
          if (!opened) reject(new Error(`Deepgram не принял соединение (код ${e.code}) — проверь ключ`));
          done(e);
        };
      });
      ws.onopen = () => { opened = true; this.ws = ws; resolve(); };
      ws.onmessage = (e) => {
        const message = JSON.parse(e.data);
        if (message.type === "Results") this.onResults(message);
        else if (message.type === "UtteranceEnd") this.finish(message.last_word_end ?? null);
      };
    });
  }

  send(pcm) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.sentBytes += pcm.byteLength;
    this.lastSent = Date.now();
    this.ws.send(pcm);
  }

  /** Служебное сообщение Deepgram: Finalize, KeepAlive. */
  control(type) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.lastSent = Date.now();
    this.ws.send(JSON.stringify({ type }));
  }

  /** Дораспознать то, что уже отправлено, не дожидаясь паузы. */
  finalize() {
    this.control("Finalize");
  }

  /** Без звука Deepgram закрывает поток через 10 с: раз в несколько секунд напоминаем о себе. */
  keepAlive(idleMs = 4000) {
    if (Date.now() - (this.lastSent || 0) >= idleMs) this.control("KeepAlive");
  }

  /** Просим Deepgram дораспознать хвост и ждём закрытия (не дольше 5 с). */
  async close() {
    if (!this.ws) return;
    const ws = this.ws;
    try {
      ws.send(JSON.stringify({ type: "CloseStream" }));
    } catch { /* сокет уже закрывается */ }
    const timeout = new Promise((r) => setTimeout(r, 5000));
    await Promise.race([this.closed, timeout]);
    if (ws.readyState !== WebSocket.CLOSED) ws.close();
  }

  onResults(message) {
    const alternative = message.channel.alternatives[0];
    const text = alternative.transcript.trim();
    const words = alternative.words || [];
    if (message.is_final) {
      if (text) {
        this.committed.push(text);
        for (const w of words) count(this.speakerWords, w.speaker);
        for (const w of words) this.confidences.push(w.confidence);
        if (words.length) this.lastWordEnd = words[words.length - 1].end;
        this.partial(this.committed.join(" "), this.speakerWords);
      }
      if (message.speech_final || message.from_finalize) this.finish(this.lastWordEnd);
      if (message.from_finalize) this.emit({ type: "transcript.finalized", language: this.language });
    } else if (text) {
      const counts = new Map(this.speakerWords);
      for (const w of words) count(counts, w.speaker);
      this.partial([...this.committed, text].join(" "), counts);
    }
  }

  partial(text, counts) {
    this.utteranceId ??= this.nextId();
    this.emit({
      type: "transcript.partial",
      utterance_id: this.utteranceId,
      text,
      committed: this.committed.join(" "),
      speaker: majority(counts),
    });
  }

  finish(end) {
    if (!this.committed.length) return;
    const event = {
      type: "transcript.final",
      utterance_id: this.utteranceId,
      text: this.committed.join(" "),
      lag_ms: end == null ? null : Math.round((this.audioSeconds - end) * 1000),
      speaker: majority(this.speakerWords),
      confidence: average(this.confidences),
      language: this.language,
    };
    this.committed = [];
    this.speakerWords = new Map();
    this.confidences = [];
    this.utteranceId = null;
    this.emit(event);
  }
}

/** Счётчик номеров фраз, общий для потоков одного разговора. */
export function counter() {
  let n = 0;
  return () => n++;
}

function average(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

function count(counts, speaker) {
  if (speaker == null) return;
  counts.set(speaker, (counts.get(speaker) || 0) + 1);
}

function majority(counts) {
  let best = null;
  for (const [speaker, n] of counts) if (best == null || n > counts.get(best)) best = speaker;
  return best;
}
