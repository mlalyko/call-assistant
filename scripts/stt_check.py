"""Прогоняет аудиофайлы через Deepgram в реальном темпе и сравнивает с текстом сценария.

Примеры:
  uv run python scripts/stt_check.py recordings/*.wav --scenario medico
  uv run python scripts/stt_check.py web/tests/medico.m4a

Для файлов из web/tests сценарий определяется по имени. Печатает распознанные
фразы, WER (доля ошибочных слов) против оригинала и задержку lag_ms до «фраза закончена».
Числа сравниваются словами, поэтому smart_format здесь выключен.
"""

import argparse
import asyncio
import json
import re
import statistics
import subprocess
import sys
import tempfile
import time
import unicodedata
import wave
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from app.stt import SAMPLE_RATE, DeepgramStream  # noqa: E402

CHUNK = SAMPLE_RATE * 2 // 50  # 20 мс
MANIFEST = ROOT / "web" / "tests" / "manifest.json"


def load_pcm(path: Path) -> bytes:
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "a.wav"
        subprocess.run(
            ["afconvert", "-f", "WAVE", "-d", f"LEI16@{SAMPLE_RATE}", "-c", "1", str(path), str(out)],
            check=True,
        )
        with wave.open(str(out)) as w:
            return w.readframes(w.getnframes())


def words(text: str) -> list[str]:
    text = unicodedata.normalize("NFD", text.lower())
    text = "".join(c for c in text if unicodedata.category(c) != "Mn")  # без ударений
    return re.findall(r"[a-zñ0-9]+", text)


def wer(ref: list[str], hyp: list[str]) -> float:
    prev = list(range(len(hyp) + 1))
    for i, r in enumerate(ref, 1):
        cur = [i]
        for j, h in enumerate(hyp, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (r != h)))
        prev = cur
    return prev[-1] / max(1, len(ref))


async def run(path: Path, scenario: dict | None) -> str:
    finals: list[dict] = []

    async def emit(event: dict) -> None:
        if event["type"] == "transcript.final":
            finals.append(event)

    pcm = load_pcm(path)
    stt = DeepgramStream(emit=emit, language="es", smart_format=False)
    await stt.start()
    t0 = time.monotonic()
    for i in range(0, len(pcm), CHUNK):
        await stt.send(pcm[i : i + CHUNK])
        # держим реальный темп: Deepgram должен получать звук так же, как от телефона
        await asyncio.sleep(max(0.0, t0 + (i + CHUNK) / (SAMPLE_RATE * 2) - time.monotonic()))
    await stt.close()

    lines = [f"\n=== {path.name} ({len(pcm) / SAMPLE_RATE / 2:.1f} с) ==="]
    lines += [f"  [{f['lag_ms']} мс] {f['text']}" for f in finals]
    lags = [f["lag_ms"] for f in finals if f["lag_ms"] is not None]
    if lags:
        lines.append(f"  задержка: медиана {statistics.median(lags):.0f} мс, макс {max(lags)} мс, фраз {len(finals)}")
    if scenario:
        hyp = words(" ".join(f["text"] for f in finals))
        ref = words(" ".join(line["es"] for line in scenario["lines"]))
        # запись могла оборваться раньше конца диалога — сравниваем с тем же числом слов
        ref = ref[: max(len(hyp), 1) + 5] if len(hyp) < len(ref) else ref
        lines.append(f"  WER против «{scenario['id']}»: {wer(ref, hyp):.1%} ({len(ref)} слов в оригинале)")
    return "\n".join(lines)


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("files", nargs="+", type=Path)
    parser.add_argument("--scenario", help="id сценария из manifest.json для записей с телефона")
    args = parser.parse_args()
    load_dotenv(ROOT / ".env")
    manifest = {e["id"]: e for e in json.loads(MANIFEST.read_text())}

    jobs = []
    for path in args.files:
        sid = args.scenario or (path.stem if path.stem in manifest else None)
        jobs.append(run(path, manifest.get(sid)))
    for report in await asyncio.gather(*jobs):
        print(report)


if __name__ == "__main__":
    asyncio.run(main())
