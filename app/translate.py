"""Перевод реплик собеседника es → ru через Claude Haiku 5.5, со стримингом.

Черновик: переводим текущий распознанный текст фразы (вместе с черновиком Deepgram), когда он
подрос на пару слов. Одновременно идут не больше двух черновых переводов на фразу: самый
старый отменяется. Браузер показывает ответ с самым большим seq. Чистовик: по концу фразы
(speech_final / UtteranceEnd) отменяем черновики и переводим фразу целиком, результат
кладём в историю разговора — она нужна для контекста следующих переводов.

Наружу: translation.delta {utterance_id, seq, text, final} — text всегда накопленный целиком,
браузер просто заменяет им прошлое. В последнем событии чистовика есть ms — время от
запроса до последнего токена.
"""

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable

import anthropic

log = logging.getLogger("call-assistant.translate")

MODEL = "claude-haiku-5-5"
HISTORY_TURNS = 4
MAX_DRAFTS = 2

SYSTEM = """You translate what the other person says in a live Spanish conversation into Russian.
The user is Russian-speaking, Spanish level A1. They read your translation on a phone screen while the other person is talking.

Rules:
- Output only the Russian translation, nothing else: no quotes, no notes, no transliteration.
- Natural spoken Russian, as short as the original.
- Keep all numbers, dates, times, prices, names and addresses exact, written with digits
  (e.g. "el martes a las nueve y media" → "во вторник в 9:30", "doce euros" → "12 евро").
- The text comes from speech recognition and may be an unfinished fragment: translate what is there, do not guess the rest.
- If a word is likely a recognition error, translate by context and the conversation goal."""

Emit = Callable[[dict], Awaitable[None]]


class Translator:
    def __init__(self, emit: Emit, goal: str = "", client: anthropic.AsyncAnthropic | None = None):
        self._emit = emit
        self._goal = goal.strip()
        self._client = client or anthropic.AsyncAnthropic()
        self._history: list[tuple[str, str]] = []  # (es, ru) законченных фраз
        self._drafts: dict[int, list[asyncio.Task]] = {}
        self._seq = 0

    def draft(self, utterance_id: int, text_es: str) -> None:
        """Фраза подросла: перевести текущий текст; в полёте держим не больше двух черновиков."""
        tasks = [t for t in self._drafts.get(utterance_id, []) if not t.done()]
        while len(tasks) >= MAX_DRAFTS:
            tasks.pop(0).cancel()
        tasks.append(asyncio.create_task(self._run(utterance_id, text_es, final=False)))
        self._drafts[utterance_id] = tasks

    async def final(self, utterance_id: int, text_es: str) -> None:
        for task in self._drafts.pop(utterance_id, []):
            task.cancel()
        ru = await self._run(utterance_id, text_es, final=True)
        if ru:
            self._history.append((text_es, ru))

    async def close(self) -> None:
        for tasks in self._drafts.values():
            for task in tasks:
                task.cancel()
        self._drafts.clear()

    def _prompt(self, text_es: str) -> str:
        parts = []
        if self._goal:
            parts.append(f"Conversation goal (the user's own words, in Russian): {self._goal}")
        if self._history:
            turns = "\n".join(f"- {es} → {ru}" for es, ru in self._history[-HISTORY_TURNS:])
            parts.append(f"Recent turns of the other person:\n{turns}")
        parts.append(f"Translate:\n{text_es}")
        return "\n\n".join(parts)

    async def _run(self, utterance_id: int, text_es: str, final: bool) -> str | None:
        self._seq += 1
        seq = self._seq
        started = time.monotonic()
        src_words = len(text_es.split())  # сколько слов фразы покрывает этот перевод
        first_token_ms = None
        text = ""
        try:
            async with self._client.messages.stream(
                model=MODEL,
                max_tokens=400,
                system=SYSTEM,
                thinking={"type": "disabled"},
                output_config={"effort": "low"},
                messages=[{"role": "user", "content": self._prompt(text_es)}],
            ) as stream:
                async for chunk in stream.text_stream:
                    if first_token_ms is None:
                        first_token_ms = round((time.monotonic() - started) * 1000)
                    text += chunk
                    await self._emit(
                        {"type": "translation.delta", "utterance_id": utterance_id, "seq": seq,
                         "text": text.strip(), "final": False, "src_words": src_words}
                    )
                message = await stream.get_final_message()
        except asyncio.CancelledError:
            raise
        except anthropic.APIError as err:
            log.error("translate #%s failed: %r", utterance_id, err)
            await self._emit({"type": "error", "message": f"Перевод: {err}"})
            return None

        if message.stop_reason == "refusal":
            log.warning("translate #%s refused", utterance_id)
            return None
        total_ms = round((time.monotonic() - started) * 1000)
        if final:
            await self._emit(
                {"type": "translation.delta", "utterance_id": utterance_id, "seq": seq,
                 "text": text.strip(), "final": True, "ms": total_ms, "src_words": src_words}
            )
        log.info(
            "%s #%s first=%sms total=%sms: %s", "final" if final else "draft",
            utterance_id, first_token_ms, total_ms, text.strip(),
        )
        return text.strip()
