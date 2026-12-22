// Диктовка по-русски в поле (цель разговора): свой микрофон и свой поток Deepgram ru,
// только пока идёт диктовка. Текст дописывается к тому, что уже было в поле.
import { DeepgramStream } from "./stt.js";

const FINALIZE_WAIT_MS = 1500;

export class Dictation {
  /** onText(text, final) — весь надиктованный текст; final — диктовка закончена. */
  constructor(deepgramKey, onText) {
    this.key = deepgramKey;
    this.onText = onText;
    this.parts = [];
    this.live = "";
  }

  /** Вызывать прямо в обработчике нажатия: иначе iOS не даст микрофон. */
  async start() {
    this.ctx = new AudioContext();
    const micPromise = navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } });
    this.finalized = new Promise((resolve) => { this.onFinalized = resolve; });
    this.stt = new DeepgramStream(this.key, (e) => this.onStt(e), "ru");
    try {
      const [mic] = await Promise.all([micPromise, this.stt.start()]);
      this.mic = mic;
      await this.ctx.audioWorklet.addModule("pcm-worklet.js");
      const node = new AudioWorkletNode(this.ctx, "pcm-worklet");
      node.port.onmessage = ({ data }) => this.stt?.send(data.pcm);
      this.ctx.createMediaStreamSource(mic).connect(node);
      await this.ctx.resume();
      if (this.stopped) await this.release(); // отпустили кнопку, пока микрофон включался
    } catch (err) {
      await this.release();
      throw err;
    }
  }

  onStt(e) {
    if (e.type === "transcript.partial") this.live = e.text;
    else if (e.type === "transcript.final") { this.parts.push(e.text); this.live = ""; }
    else if (e.type === "transcript.finalized") { this.onFinalized(); return; }
    else return;
    this.onText(this.text(), false);
  }

  text() {
    return [...this.parts, this.live].join(" ").replace(/\s+/g, " ").trim();
  }

  /** Дораспознать хвост и отпустить микрофон. */
  async stop() {
    this.stopped = true;
    this.mic?.getTracks().forEach((t) => t.stop());
    this.stt?.finalize();
    await Promise.race([this.finalized, new Promise((r) => setTimeout(r, FINALIZE_WAIT_MS))]);
    await this.release();
    this.onText(this.text(), true);
  }

  async release() {
    this.mic?.getTracks().forEach((t) => t.stop());
    const stt = this.stt;
    this.stt = null;
    stt?.close(); // не ждём: текст уже есть
    await this.ctx?.close().catch(() => {});
  }
}
