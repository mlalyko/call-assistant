# call-assistant

Помощник для живых разговоров на испанском: перевод собеседника и варианты ответа в реальном времени.

## Приложение — статичная страница в `web/`

Сервера нет: страница сама слушает микрофон, отправляет звук в Deepgram и переводит через Claude.
Ключи Deepgram и Anthropic вводятся один раз на экране «О чём разговор?» → «Ключи API» и хранятся
только в `localStorage` этого устройства. В коде и в репозитории их нет.

Публикация — GitHub Pages: `.github/workflows/pages.yml` выкладывает `web/` при пуше в `main`.
На iPhone: открыть страницу в Safari → «Поделиться» → «На экран Домой».

Локально (микрофон работает только на HTTPS или localhost):

```bash
python3 -m http.server 8000 --directory web
```

Кнопка «Я говорю» на экране звонка: держать, пока говоришь, или нажать, сказать и нажать ещё раз.
Пока она включена, звук идёт в два потока Deepgram — испанский и русский; язык — тот, где распознавание
увереннее. По-испански — это твоя реплика в разговоре. По-русски — Claude делает из неё испанскую фразу
для чтения вслух (`web/compose.js`).

SDK Anthropic лежит готовым файлом в `web/vendor/` (сборка esbuild из `@anthropic-ai/sdk` 1.24.0),
чтобы на странице не было чужих скриптов с CDN.

## Тестовые диалоги

Сценарии — в `tests/scenarios.json`, озвучка нейронными голосами Microsoft (edge-tts):

```bash
uv run python scripts/make_test_audio.py
```

Страница для второго телефона — `tests.html`. В `web/tests/manifest.json` — тексты и тайминги реплик.

## Стенд для замеров

Браузерный конвейер в Node на тестовом диалоге (ключи из `.env`):

```bash
node --env-file=.env scripts/web_pipeline_check.mjs medico
```

Кнопка «Я говорю»: каждый WAV-файл — одно нажатие.

```bash
node --env-file=.env scripts/button_check.mjs ru.wav es.wav
```

Та же логика на Python (`app/`) — для `scripts/stt_check.py` и `scripts/pipeline_check.py`.
