"""Озвучивает тестовые диалоги из tests/scenarios.json нейронными голосами Microsoft (edge-tts).

Результат — web/tests/<id>.m4a и manifest.json с текстом и таймингами
реплик (начало и конец каждой фразы в секундах), чтобы на следующих шагах
сравнивать распознанное с оригиналом и мерить задержку от конца фразы.

Запуск: uv run python scripts/make_test_audio.py [id ...]  (без id — все сценарии)
Диалоги на два голоса: у реплики "who": "me" — голос me_voice (другой голос и акцент,
выходит похоже на второго собеседника). "phone": true — реплики собеседника пропускаются через телефонную
полосу 8 kHz, как будто звучат из динамика при звонке на громкой.
Голоса: uv run edge-tts --list-voices | grep es-ES
"""

import asyncio
import json
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

import edge_tts

ROOT = Path(__file__).resolve().parent.parent
SCENARIOS = ROOT / "tests" / "scenarios.json"
OUT_DIR = ROOT / "web" / "tests"
RATE = 24_000
LEAD_IN = 1.0  # тишина в начале, чтобы успеть положить телефон


async def synth_line(text: str, voice: str, rate: str | None, tmp: Path, phone: bool = False) -> bytes:
    mp3, wav_path = tmp / "line.mp3", tmp / "line.wav"
    await edge_tts.Communicate(text, voice, rate=rate or "+0%").save(str(mp3))
    source = mp3
    if phone:  # телефонная полоса: вниз до 8 kHz и обратно
        source = tmp / "line8k.wav"
        subprocess.run(
            ["afconvert", "-f", "WAVE", "-d", "LEI16@8000", "-c", "1", str(mp3), str(source)],
            check=True,
        )
    subprocess.run(
        ["afconvert", "-f", "WAVE", "-d", f"LEI16@{RATE}", "-c", "1", str(source), str(wav_path)],
        check=True,
    )
    with wave.open(str(wav_path)) as w:
        return w.readframes(w.getnframes())


def silence(seconds: float) -> bytes:
    return b"\x00\x00" * int(RATE * seconds)


async def build(scenario: dict, tmp: Path) -> dict:
    pcm = bytearray(silence(LEAD_IN))
    timings = []
    for line in scenario["lines"]:
        start = len(pcm) / 2 / RATE
        me = line.get("who") == "me"
        voice = scenario["me_voice"] if me else scenario["voice"]
        phone = scenario.get("phone", False) and not me
        pcm += await synth_line(line["es"], voice, scenario.get("rate"), tmp, phone)
        end = len(pcm) / 2 / RATE
        timings.append({**line, "start": round(start, 2), "end": round(end, 2)})
        pcm += silence(line["pause"])

    wav_path = tmp / f"{scenario['id']}.wav"
    with wave.open(str(wav_path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(pcm)
    m4a = OUT_DIR / f"{scenario['id']}.m4a"
    subprocess.run(
        ["afconvert", "-f", "m4af", "-d", "aac", "-b", "64000", str(wav_path), str(m4a)],
        check=True,
    )
    return {
        "id": scenario["id"],
        "title": scenario["title"],
        "voice": scenario["voice"].removeprefix("es-ES-").removesuffix("Neural"),
        "file": m4a.name,
        "duration": round(len(pcm) / 2 / RATE, 1),
        "lines": timings,
    }


async def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    scenarios = json.loads(SCENARIOS.read_text())
    only = set(sys.argv[1:])
    manifest_path = OUT_DIR / "manifest.json"
    old = {e["id"]: e for e in json.loads(manifest_path.read_text())} if only and manifest_path.exists() else {}
    manifest = []
    with tempfile.TemporaryDirectory() as tmp_dir:
        for scenario in scenarios:
            if only and scenario["id"] not in only:
                if scenario["id"] in old:
                    manifest.append(old[scenario["id"]])
                continue
            entry = await build(scenario, Path(tmp_dir))
            manifest.append(entry)
            print(f"{entry['file']}: {entry['duration']} с, {entry['voice']}, {len(entry['lines'])} реплик")
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
