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
  constructor(apiKey, emit, language = "es") {
    this.apiKey = apiKey;
    this.emit = emit;
    this.url = listenUrl(language);
    this.ws = null;
    this.committed = [];
    this.utteranceId = 0;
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
    this.ws.send(pcm);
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
        if (words.length) this.lastWordEnd = words[words.length - 1].end;
        this.partial(this.committed.join(" "), this.speakerWords);
      }
      if (message.speech_final) this.finish(this.lastWordEnd);
    } else if (text) {
      const counts = new Map(this.speakerWords);
      for (const w of words) count(counts, w.speaker);
      this.partial([...this.committed, text].join(" "), counts);
    }
  }

  partial(text, counts) {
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
    };
    this.committed = [];
    this.speakerWords = new Map();
    this.utteranceId += 1;
    this.emit(event);
  }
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
