"""Потоковое распознавание через Deepgram: сборка фраз из Results / UtteranceEnd.

Deepgram присылает:
- Results is_final=false — черновик текущего куска, может меняться;
- Results is_final=true — кусок зафиксирован, больше не изменится;
- Results speech_final=true — после куска пауза дольше `endpointing`, фраза закончена;
- UtteranceEnd — страховка: тишина дольше `utterance_end_ms` по словам, если speech_final не пришёл (шум).

Наружу отдаём два события:
- transcript.partial {utterance_id, text, committed} — зафиксированные куски + текущий черновик;
  committed — только зафиксированные, по ним запускается черновой перевод;
- transcript.final {utterance_id, text, lag_ms} — фраза закончена.
lag_ms — сколько аудио сервер успел отправить после конца последнего слова к моменту, когда
пришло «фраза закончена»: пауза `endpointing` + задержка Deepgram, без пути телефон → сервер.
"""

import asyncio
import json
import logging
import os
from collections.abc import Awaitable, Callable
from urllib.parse import urlencode

from websockets.asyncio.client import ClientConnection, connect

log = logging.getLogger("call-assistant.stt")

SAMPLE_RATE = 16_000
BYTES_PER_SECOND = SAMPLE_RATE * 2

Emit = Callable[[dict], Awaitable[None]]


def listen_url(language: str, keyterms: list[str] | None = None, smart_format: bool = True) -> str:
    params: list[tuple[str, str]] = [
        ("model", "nova-3"),
        ("language", language),
        ("encoding", "linear16"),
        ("sample_rate", str(SAMPLE_RATE)),
        ("channels", "1"),
        ("interim_results", "true"),
        ("endpointing", os.environ.get("DEEPGRAM_ENDPOINTING", "200")),
        ("utterance_end_ms", "1000"),
        ("vad_events", "true"),
        ("smart_format", str(smart_format).lower()),
        ("punctuate", "true"),
    ]
    params += [("keyterm", term) for term in keyterms or []]
    host = os.environ.get("DEEPGRAM_HOST", "api.deepgram.com")
    return f"wss://{host}/v1/listen?{urlencode(params)}"


class DeepgramStream:
    def __init__(
        self,
        emit: Emit,
        language: str = "es",
        keyterms: list[str] | None = None,
        smart_format: bool = True,
    ):
        self._emit = emit
        self._url = listen_url(language, keyterms, smart_format)
        self._ws: ClientConnection | None = None
        self._reader: asyncio.Task | None = None
        self._committed: list[str] = []
        self._utterance_id = 0
        self._sent_bytes = 0
        self._last_word_end: float | None = None  # конец последнего слова в секундах аудио

    @property
    def audio_seconds(self) -> float:
        return self._sent_bytes / BYTES_PER_SECOND

    async def start(self) -> None:
        key = os.environ["DEEPGRAM_API_KEY"]
        self._ws = await connect(self._url, additional_headers={"Authorization": f"Token {key}"})
        self._reader = asyncio.create_task(self._read())

    async def send(self, pcm: bytes) -> None:
        if self._ws is None:
            return
        self._sent_bytes += len(pcm)
        await self._ws.send(pcm)

    async def close(self) -> None:
        """Просим Deepgram дораспознать хвост и ждём последних результатов."""
        if self._ws is None:
            return
        try:
            await self._ws.send(json.dumps({"type": "CloseStream"}))
            if self._reader:
                await asyncio.wait_for(self._reader, timeout=5)
        except (TimeoutError, Exception) as err:  # noqa: BLE001 — закрытие не должно ронять сессию
            log.warning("deepgram close: %r", err)
        finally:
            await self._ws.close()
            self._ws = None

    async def _read(self) -> None:
        assert self._ws is not None
        async for raw in self._ws:
            message = json.loads(raw)
            kind = message.get("type")
            if kind == "Results":
                await self._on_results(message)
            elif kind == "UtteranceEnd":
                await self._finish(end=message.get("last_word_end"))
        await self._finish(end=None)  # поток закрыт — отдаём недосказанное

    async def _on_results(self, message: dict) -> None:
        alternative = message["channel"]["alternatives"][0]
        text = alternative["transcript"].strip()
        if message.get("is_final"):
            if text:
                self._committed.append(text)
                if alternative.get("words"):
                    self._last_word_end = alternative["words"][-1]["end"]
                await self._partial(" ".join(self._committed))
            if message.get("speech_final"):
                await self._finish(end=self._last_word_end)
        elif text:
            await self._partial(" ".join([*self._committed, text]))

    async def _partial(self, text: str) -> None:
        await self._emit({
            "type": "transcript.partial",
            "utterance_id": self._utterance_id,
            "text": text,
            "committed": " ".join(self._committed),  # только зафиксированные куски, без черновика
        })

    async def _finish(self, end: float | None) -> None:
        if not self._committed:
            return
        lag_ms = round((self.audio_seconds - end) * 1000) if end is not None else None
        event = {
            "type": "transcript.final",
            "utterance_id": self._utterance_id,
            "text": " ".join(self._committed),
            "lag_ms": lag_ms,
        }
        self._committed = []
        self._utterance_id += 1
        log.info("final #%s lag=%sms: %s", event["utterance_id"], lag_ms, event["text"])
        await self._emit(event)
