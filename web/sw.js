// Service worker: приложение открывается и без сети (экран, журнал, настройки).
// Сначала сеть, кэш — только если сети нет: так новая версия видна сразу после выкладки.
// Запросы к Deepgram и Anthropic не трогаем: они на других доменах.
const CACHE = "call-assistant";
const SHELL = [
  "./", "index.html", "history.html", "manifest.webmanifest",
  "app.js", "session.js", "stt.js", "llm.js", "translate.js", "suggest.js", "compose.js",
  "match.js", "log.js", "summary.js", "dictate.js", "pcm-worklet.js", "vendor/anthropic-sdk-1.24.0.js",
  "icons/icon-180.png", "icons/icon-192.png", "icons/icon-512.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.includes("/tests/")) return; // аудио тестовых диалогов не кэшируем
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok && res.status === 200) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true })),
  );
});
