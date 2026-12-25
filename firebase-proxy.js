// ============================================================
//  LSPD Center — обход блокировки googleapis.com (работа без VPN)
// ============================================================
//  Провайдеры в РФ обрывают соединения с *.googleapis.com, из-за чего
//  Firebase Auth и Firestore не отвечают («Could not reach backend»).
//
//  Этот модуль переписывает сетевые запросы Firebase SDK на ваш
//  Cloudflare Worker-прокси, если в firebase-config.js задан proxyUrl:
//
//    https://securetoken.googleapis.com/v1/token?...
//      ↓ (fetch)
//    https://<proxyUrl>/securetoken.googleapis.com/v1/token?...
//
//    https://firestore.googleapis.com/google.firestore.v1.Firestore/...
//      ↓ (XHR)
//    https://<proxyUrl>/firestore.googleapis.com/google.firestore.v1.Firestore/...
//
//  Код самого прокси — в файле cloudflare-worker.js, инструкция — в README.md
//  (раздел «Работа без VPN»). Если proxyUrl не задан, модуль ничего не меняет.
// ============================================================

import { firebaseConfig } from "./firebase-config.js";

/* ---------- Адрес прокси (читается лениво, чтобы можно было менять на лету) ---------- */
let proxyCache = { raw: null, origin: "" };

function currentProxyOrigin() {
  const raw = String(firebaseConfig?.proxyUrl || "").trim();
  if (!raw) return "";
  if (proxyCache.raw === raw) return proxyCache.origin;
  let origin = "";
  try { origin = new URL(raw).origin; } catch { origin = ""; } // требуется полный адрес
  proxyCache = { raw, origin };
  return origin;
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
 * Переписывает URL сервисов Firebase на адрес прокси.
 * Остальные URL (gstatic, CDN, свой сайт) не трогает. Экспортировано для тестов.
 */
export function toProxyUrl(rawUrl) {
  const proxy = currentProxyOrigin();
  if (!proxy) return String(rawUrl);
  try {
    const u = new URL(String(rawUrl), globalThis.location?.href || "https://localhost/");
    if (u.protocol !== "https:" || !UPSTREAM_HOSTS.has(u.hostname)) return String(rawUrl);
    return `${proxy}/${u.hostname}${u.pathname}${u.search}${u.hash}`;
  } catch {
    return String(rawUrl);
  }
}

/* ---------- Перехват fetch ---------- */
const nativeFetch = typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null;

if (nativeFetch) {
  globalThis.fetch = function proxyFetch(input, init) {
    try {
      if (typeof input === "string" || input instanceof URL) {
        const rewritten = toProxyUrl(input);
        if (rewritten !== String(input)) return nativeFetch(rewritten, init);
      } else if (input && typeof input.url === "string" && !input.bodyUsed) {
        const rewritten = toProxyUrl(input.url);
        if (rewritten !== input.url) {
          const reqInit = { method: input.method, headers: input.headers, mode: "cors", credentials: "omit", redirect: "follow" };
          if (input.body) { reqInit.body = input.body; reqInit.duplex = "half"; }
          return nativeFetch(new Request(rewritten, reqInit), init);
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
  const s = {};
  if (firebaseConfig?.proxyForceLongPolling) s.experimentalForceLongPolling = true;
  return s;
}