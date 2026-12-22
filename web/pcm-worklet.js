// AudioWorklet: Float32 с частотой AudioContext (обычно 48 kHz) → PCM16 16 kHz,
// кадры по 20 мс (320 сэмплов). Плюс RMS кадра для индикатора уровня.
const TARGET_RATE = 16000;
const FRAME_SAMPLES = 320; // 20 мс при 16 kHz

class PcmWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET_RATE;
    // Однополюсный ФНЧ ~7 kHz перед прореживанием, чтобы меньше было наложения частот.
    this.alpha = 1 - Math.exp((-2 * Math.PI * 7000) / sampleRate);
    this.lp = 0;
    this.prev = 0;
    this.t = 0; // позиция в координатах входного потока относительно начала текущего блока
    this.frame = new Int16Array(FRAME_SAMPLES);
    this.frameLen = 0;
    this.sumSq = 0;
  }

  push(sample) {
    const s = Math.max(-1, Math.min(1, sample));
    this.frame[this.frameLen++] = s < 0 ? s * 0x8000 : s * 0x7fff;
    this.sumSq += s * s;
    if (this.frameLen === FRAME_SAMPLES) {
      const rms = Math.sqrt(this.sumSq / FRAME_SAMPLES);
      this.port.postMessage({ pcm: this.frame.buffer, rms }, [this.frame.buffer]);
      this.frame = new Int16Array(FRAME_SAMPLES);
      this.frameLen = 0;
      this.sumSq = 0;
    }
  }

  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input || input.length === 0) return true;

    const n = input.length;
    const x = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      this.lp += this.alpha * (input[i] - this.lp);
      x[i] = this.lp;
    }

    // Линейная интерполяция; t ∈ [-1, n-1), при t < 0 берём последний сэмпл прошлого блока.
    while (this.t < n - 1) {
      let value;
      if (this.t < 0) {
        value = this.prev + (x[0] - this.prev) * (this.t + 1);
      } else {
        const i = Math.floor(this.t);
        const frac = this.t - i;
        value = x[i] + (x[i + 1] - x[i]) * frac;
      }
      this.push(value);
      this.t += this.ratio;
    }
    this.t -= n;
    this.prev = x[n - 1];
    return true;
  }
}

registerProcessor("pcm-worklet", PcmWorklet);
