"""Стенд для замеров: PCM16 16 kHz по /ws → WAV + Deepgram → перевод через Claude.

Само приложение — статичная страница в web/, она ходит в Deepgram и Claude без сервера.
Здесь та же логика на Python: её гоняет scripts/pipeline_check.py.
"""

import asyncio
import json
import logging
import time
import wave
from datetime import datetime
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI, WebSocket, WebSocketDisconnect

from app.stt import BYTES_PER_SECOND, SAMPLE_RATE, DeepgramStream
from app.translate import Translator

BASE_DIR = Path(__file__).resolve().parent
RECORDINGS_DIR = BASE_DIR.parent / "recordings"
DRAFT_STEP_WORDS = 2

load_dotenv(BASE_DIR.parent / ".env")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("call-assistant")

app = FastAPI()


def _open_wav(flags: dict[str, bool]) -> tuple[wave.Wave_write, Path]:
    RECORDINGS_DIR.mkdir(exist_ok=True)
    suffix = "_".join(f"{name}{int(value)}" for name, value in sorted(flags.items()))
    path = RECORDINGS_DIR / f"{datetime.now():%Y%m%d-%H%M%S}_{suffix}.wav"
    wav = wave.open(str(path), "wb")
    wav.setnchannels(1)
    wav.setsampwidth(2)
    wav.setframerate(SAMPLE_RATE)
    return wav, path


class CallSession:
    """Один разговор: WAV для отладки + поток в Deepgram + перевод."""

    def __init__(self, ws: WebSocket):
        self.ws = ws
        self.wav: wave.Wave_write | None = None
        self.path: Path | None = None
        self.stt: DeepgramStream | None = None
        self.translator: Translator | None = None
        self.tasks: set[asyncio.Task] = set()
        self.total_bytes = 0
        self.last_stats = time.monotonic()

    async def on_stt(self, event: dict) -> None:
        """События распознавания: в браузер как есть, плюс запуск перевода."""
        await self.ws.send_json(event)
        if self.translator is None:
            return
        if event["type"] == "transcript.partial":
            # Черновой перевод, когда текст фразы подрос хотя бы на DRAFT_STEP_WORDS слов.
            uid, words = event["utterance_id"], len(event["text"].split())
            if words - self._drafted_words.get(uid, 0) >= DRAFT_STEP_WORDS:
                self._drafted_words[uid] = words
                self.translator.draft(uid, event["text"])
        elif event["type"] == "transcript.final":
            # Не ждём перевод здесь: иначе встанет чтение результатов Deepgram.
            task = asyncio.create_task(self.translator.final(event["utterance_id"], event["text"]))
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)

    async def start(self, constraints: dict[str, bool], goal: str = "") -> None:
        await self.stop()
        self.wav, self.path = _open_wav(constraints)
        self.total_bytes = 0
        self._drafted_words: dict[int, int] = {}
        log.info("call.start → %s, goal=%r", self.path.name, goal)
        try:
            self.translator = Translator(emit=self.ws.send_json, goal=goal)
        except Exception as err:  # noqa: BLE001 — без ключа Claude распознавание всё равно работает
            log.error("translator init failed: %r", err)
            self.translator = None
            await self.ws.send_json({"type": "error", "message": f"Перевод недоступен: {err}"})
        self.stt = DeepgramStream(emit=self.on_stt, language="es")
        try:
            await self.stt.start()
        except Exception as err:  # noqa: BLE001 — показываем причину на экране, запись WAV продолжается
            log.error("deepgram connect failed: %r", err)
            self.stt = None
            await self.ws.send_json({"type": "error", "message": f"Deepgram: {err}"})
        await self.ws.send_json({"type": "rec.started", "file": self.path.name})

    async def audio(self, chunk: bytes) -> None:
        if self.wav is None:
            return
        self.wav.writeframes(chunk)
        self.total_bytes += len(chunk)
        if self.stt:
            await self.stt.send(chunk)
        now = time.monotonic()
        if now - self.last_stats >= 1:
            self.last_stats = now
            await self.ws.send_json(
                {"type": "rec.stats", "seconds": round(self.total_bytes / BYTES_PER_SECOND, 1)}
            )

    async def stop(self) -> None:
        if self.stt:
            await self.stt.close()
            self.stt = None
        if self.tasks:  # дождаться переводов последних фраз
            await asyncio.wait(self.tasks, timeout=5)
        if self.translator:
            await self.translator.close()
            self.translator = None
        if self.wav is not None:
            self.wav.close()
            self.wav = None
            log.info("call.stop → %s, %.1f s", self.path.name, self.total_bytes / BYTES_PER_SECOND)


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket) -> None:
    await ws.accept()
    session = CallSession(ws)
    try:
        while True:
            message = await ws.receive()
            if message["type"] == "websocket.disconnect":
                break
            if (text := message.get("text")) is not None:
                event = json.loads(text)
                if event.get("type") == "call.start":
                    await session.start(event.get("constraints", {}), event.get("goal", ""))
                elif event.get("type") == "call.stop":
                    file = session.path.name if session.path else None
                    await session.stop()
                    await ws.send_json({"type": "rec.stopped", "file": file})
            elif (chunk := message.get("bytes")) is not None:
                await session.audio(chunk)
    except WebSocketDisconnect:
        pass
    finally:
        # Браузер ушёл: Deepgram дошлёт хвост в закрытый сокет — это не страшно.
        try:
            await session.stop()
        except Exception as err:  # noqa: BLE001
            log.warning("session stop after disconnect: %r", err)
