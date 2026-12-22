"""Прогоняет тестовый диалог через весь конвейер сервера (Deepgram → перевод) в реальном темпе.

Для каждой реплики сценария печатает, через сколько после конца реплики в аудио пришли:
испанский чистовик, первый токен перевода, первый вариант перевода (черновик или чистовик)
и чистовой перевод. Это задержка без пути телефон → сервер.

Запуск: uv run python scripts/pipeline_check.py medico [--goal "Записать сына к педиатру"]
"""

import argparse
import asyncio
import json
import sys
import time
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from app.main import CallSession  # noqa: E402
from app.stt import SAMPLE_RATE  # noqa: E402
from scripts.stt_check import CHUNK, load_pcm  # noqa: E402

MANIFEST = ROOT / "web" / "tests" / "manifest.json"


class FakeWebSocket:
    def __init__(self, t0: float):
        self.t0 = t0
        self.events: list[tuple[float, dict]] = []

    async def send_json(self, event: dict) -> None:
        self.events.append((time.monotonic() - self.t0, event))


def speech_end(pcm: bytes, start: float, end: float, threshold: int = 300) -> float:
    """Конец речи внутри [start, end]: последний 20-мс кадр громче порога (у TTS в конце хвост тишины)."""
    import array

    samples = array.array("h", pcm)
    frame = SAMPLE_RATE // 50
    last = start
    for i in range(int(start * SAMPLE_RATE), int(end * SAMPLE_RATE), frame):
        if max((abs(x) for x in samples[i : i + frame]), default=0) > threshold:
            last = (i + frame) / SAMPLE_RATE
    return last


def first(events, utterance_id, pred):
    return next((t for t, e in events if e.get("utterance_id") == utterance_id and pred(e)), None)


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("scenario")
    parser.add_argument("--goal", default="")
    args = parser.parse_args()
    load_dotenv(ROOT / ".env")
    scenario = {e["id"]: e for e in json.loads(MANIFEST.read_text())}[args.scenario]
    pcm = load_pcm(ROOT / "web" / "tests" / scenario["file"])

    t0 = time.monotonic()
    ws = FakeWebSocket(t0)
    session = CallSession(ws)  # type: ignore[arg-type]
    await session.start({"pipeline": True}, goal=args.goal or scenario["title"])
    t0 = ws.t0 = time.monotonic()  # аудио-время 0 = начало отправки
    for i in range(0, len(pcm), CHUNK):
        await session.audio(pcm[i : i + CHUNK])
        await asyncio.sleep(max(0.0, t0 + (i + CHUNK) / (SAMPLE_RATE * 2) - time.monotonic()))
    await session.stop()
    if session.path:
        session.path.unlink(missing_ok=True)

    finals = [(t, e) for t, e in ws.events if e["type"] == "transcript.final"]
    errors = [e for _, e in ws.events if e["type"] == "error"]
    for err in errors:
        print("ОШИБКА:", err["message"])

    print(f"\n{'реплика':<52} {'es':>6} {'ru 1-й':>7} {'ru целая':>8} {'ru чист':>8}")
    rows = []
    lines = scenario["lines"]
    for n, line in enumerate(lines):
        line["end"] = speech_end(pcm, line["start"], line["end"])
        next_start = lines[n + 1]["start"] if n + 1 < len(lines) else float("inf")
        # Deepgram может разбить реплику на несколько фраз: берём последнюю до начала следующей реплики
        own = [(t, e) for t, e in finals if line["start"] < t < next_start + 0.5]
        if not own:
            continue
        t_es, ev = own[-1]
        uid = ev["utterance_id"]
        t_tok = first(ws.events, uid, lambda e: e["type"] == "translation.delta")
        full = len(ev["text"].split())
        # первый перевод (черновик или чистовик), который покрывает всю фразу
        t_any = first(ws.events, uid, lambda e: e["type"] == "translation.delta" and e["text"]
                      and e.get("src_words", 0) >= full)
        t_fin = first(ws.events, uid, lambda e: e["type"] == "translation.delta" and e["final"])
        ids = {e["utterance_id"] for _, e in own}
        ru = " ".join(e["text"] for _, e in ws.events if e.get("utterance_id") in ids
                      and e["type"] == "translation.delta" and e["final"])
        d = lambda t: f"{(t - line['end']) * 1000:6.0f}" if t else "     —"  # noqa: E731
        rows.append((t_es - line["end"], (t_any - line["end"]) if t_any else None))
        print(f"{line['es'][:50]:<52} {d(t_es)} {d(t_tok):>7} {d(t_any):>8} {d(t_fin):>8}")
        print(f"   → {ru}\n   ≈ {line['ru']}")

    fin = sorted(r[1] for r in rows if r[1] is not None)
    if fin:
        print(f"\nперевод всей фразы на экране после конца реплики: медиана {fin[len(fin) // 2] * 1000:.0f} мс, макс {fin[-1] * 1000:.0f} мс")


if __name__ == "__main__":
    asyncio.run(main())
