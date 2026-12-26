// ============================================================
//  LSPD Center — обход блокировки googleapis.com и workers.dev
//  (работа из РФ напрямую, без VPN)
// ============================================================
//  Провайдеры в РФ блокируют *.googleapis.com и *.workers.dev, поэтому
//  запросы Firebase и живого журнала идут через Edge-функции Vercel (/api):
//
//    https://firestore.googleapis.com/google.firestore.v1.Firestore/...?...
//      ↓ (перехват fetch/XHR)
//    <vercelApiBase>/api/firebase?u=https%3A%2F%2Ffirestore.googleapis.com%2F...
//
//  На домене Vercel (lspdc.vercel.app) пути относительные (/api/...),
//  с других хостов (github.io, localhost) — абсолютные https://lspdc.vercel.app/api/...
//  Код функций — в api/firebase.js и api/logs.js.
//  Если задан proxyFallbackUrl, при сбое Vercel автоматически используется
//  запасной прокси на workers.dev (старый формат /<домен>/<путь>).
// ============================================================

import { firebaseConfig } from "./firebase-config.js";

/* ---------- База API и запасной прокси (читаются лениво) ---------- */
let baseCache = { raw: null, base: "", fallback: "" };

function currentBases() {
  const cfgBase = String(firebaseConfig?.vercelApiBase || "").trim().replace(/\/+$/, "");
  const cfgFallback = String(firebaseConfig?.proxyFallbackUrl || "").trim().replace(/\/+$/, "");
  const rawKey = cfgBase + "|" + cfgFallback;
  if (baseCache.raw === rawKey) return baseCache;

  // Прокси отключён — запросы идут напрямую (нужен VPN)
  if (firebaseConfig?.useVercelProxy === false || !cfgBase) {
    baseCache = { raw: rawKey, base: "", fallback: "" };
    return baseCache;
  }
  // На домене Vercel — относительные пути, с остальных хостов — абсолютные
  const loc = globalThis.location;
  const base = loc && loc.origin === cfgBase ? "" : cfgBase;
  baseCache = { raw: rawKey, base, fallback: cfgFallback };
  return baseCache;
}

/* Домены Firebase, которые разрешено заворачивать в прокси */
const UPSTREAM_HOSTS = new Set([
  "securetoken.googleapis.com",           // Firebase Auth — обновление токенов
  "identitytoolkit.googleapis.com",       // Firebase Auth — вход (anonymous)
  "firestore.googleapis.com",             // Cloud Firestore
  "firebaseinstallations.googleapis.com", // Firebase Installations
  "firebasestorage.googleapis.com",       // Firebase Storage
]);

/**
 * Адрес API-эндпоинта для сторонних запросов (логи LSPD и т.п.).
 * На домене Vercel возвращает относительный путь (/api/logs),
 * с github.io и localhost — абсолютный (https://lspdc.vercel.app/api/logs).
 */
export function apiUrl(path = "/api/logs") {
  const { base } = currentBases();
  const p = String(path).startsWith("/") ? path : "/" + path;
  return base ? `${base}${p}` : p;
}

/**
 * Переписывает URL сервисов Firebase на Vercel Edge-прокси.
 * Остальные URL (gstatic, CDN, Google Таблица) не трогает. Экспортировано для тестов.
 */
export function toProxyUrl(rawUrl) {
  const { base, fallback } = currentBases();
  if (!base) {
    // Резервный режим: старый прокси-воркер, если proxyUrl задан вручную
    const legacy = String(firebaseConfig?.proxyUrl || "").trim();
    if (!legacy) return String(rawUrl);
    try {
      let origin;
      try { origin = new URL(legacy).origin; } catch { origin = legacy.replace(/\/+$/, ""); }
      const u = new URL(String(rawUrl), globalThis.location?.href || "https://localhost/");
      if (u.protocol !== "https:" || !UPSTREAM_HOSTS.has(u.hostname)) return String(rawUrl);
      return `${origin}/${u.hostname}${u.pathname}${u.search}${u.hash}`;
    } catch { return String(rawUrl); }
  }
  try {
    const u = new URL(String(rawUrl), globalThis.location?.href || "https://localhost/");
    if (u.protocol !== "https:" || !UPSTREAM_HOSTS.has(u.hostname)) return String(rawUrl);
    return `${base}/api/firebase?u=${encodeURIComponent(u.href)}`;
  } catch {
    return String(rawUrl);
  }
}

/* Запасной адрес в старом формате воркера (используется только при сбое Vercel) */
function toFallbackUrl(rawUrl) {
  const { fallback } = currentBases();
  if (!fallback) return "";
  try {
    const u = new URL(String(rawUrl), globalThis.location?.href || "https://localhost/");
    if (u.protocol !== "https:" || !UPSTREAM_HOSTS.has(u.hostname)) return "";
    return `${fallback}/${u.hostname}${u.pathname}${u.search}${u.hash}`;
  } catch {
    return "";
  }
}

/* ---------- Перехват fetch (ретраи + запасной прокси при сбое основного) ---------- */
const nativeFetch = typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null;

// Медленный мобильный интернет / холодный старт Edge-функции: до 2 повторов с паузой 800 мс
const NET_RETRY_PAUSE = 800;
const NET_RETRY_MAX = 2;
const sleepMs = ms => new Promise(r => setTimeout(r, ms));
const isColdStartStatus = r => r && (r.status === 502 || r.status === 503 || r.status === 504);

/**
 * Один запрос с ретраями: сетевой сбой или 502/503/504 (холодный старт Vercel)
 * → повтор до NET_RETRY_MAX раз. Повторы безопасны только для строковых тел
 * (после первой попытки потоковое тело повторно использовать нельзя).
 */
async function fetchOnce(url, init, attempts = NET_RETRY_MAX) {
  const canRetry = !init?.body || typeof init.body === "string";
  let lastErr = null;
  for (let i = 0; i <= attempts; i++) {
    try {
      const resp = await nativeFetch(url, init);
      if (isColdStartStatus(resp) && canRetry && i < attempts) { await sleepMs(NET_RETRY_PAUSE); continue; }
      return resp;
    } catch (e) {
      lastErr = e;
      if (canRetry && i < attempts) await sleepMs(NET_RETRY_PAUSE);
    }
  }
  throw lastErr || new Error("network error");
}

async function fetchWithFallback(primaryUrl, fallbackUrl, init) {
  try {
    return await fetchOnce(primaryUrl, init);
  } catch (e) {
    if (!fallbackUrl) throw e;
    return await fetchOnce(fallbackUrl, init);
  }
}

if (nativeFetch) {
  globalThis.fetch = async function proxyFetch(input, init) {
    try {
      const rawUrl = (typeof input === "string" || input instanceof URL)
        ? String(input)
        : (input && typeof input.url === "string" ? input.url : "");
      const rewritten = rawUrl ? toProxyUrl(rawUrl) : "";
      if (rewritten && rewritten !== rawUrl) {
        const fallbackUrl = toFallbackUrl(rawUrl);
        if (typeof input === "string" || input instanceof URL) {
          return await fetchWithFallback(rewritten, fallbackUrl, init);
        }
        if (input && typeof input.url === "string" && !input.bodyUsed) {
          const reqInit = { method: input.method, headers: input.headers, mode: "cors", credentials: "omit", redirect: "follow" };
          if (input.body) { reqInit.body = input.body; reqInit.duplex = "half"; }
          return await fetchWithFallback(
            new Request(rewritten, reqInit),
            fallbackUrl ? new Request(fallbackUrl, reqInit) : null,
            reqInit,
          );
        }
      }
    } catch { /* прокси неприменим к этому запросу — идём напрямую */ }
    return nativeFetch(input, init);
  };
}

/* ---------- Перехват XMLHttpRequest (транспорт Firestore WebChannel) ---------- */
if (typeof globalThis.XMLHttpRequest === "function") {
  const nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    return nativeOpen.call(this, method, toProxyUrl(String(url)), ...rest);
  };
}

/**
 * Настройки для initializeFirestore (используются в app.js).
 * При необходимости включается принудительный long polling — флаг
 * proxyForceLongPolling в firebase-config.js (максимально совместимый
 * с прокси режим Firestore, если потоковые соединения нестабильны).
 */
export function firestoreSettings() {
  // Автодетект long polling: стандартные WebChannel-соединения часто зависают
  // на мобильном интернете и через некоторые VPN
  const s = { experimentalAutoDetectLongPolling: true };
  if (firebaseConfig?.proxyForceLongPolling) {
    // Жёсткий long polling (опции SDK взаимоисключающие — оставляем только его)
    delete s.experimentalAutoDetectLongPolling;
    s.experimentalForceLongPolling = true;
  }
  return s;
}


