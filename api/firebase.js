// ============================================================
//  LSPD Center — Vercel Edge-функция: обратный прокси Firebase
//  Маршрут: /api/firebase?u=<URL-encoded адрес googleapis.com>
//  Пользователи из РФ обращаются сюда напрямую (домен сайта),
//  функция сама ходит на *.googleapis.com — VPN не нужен.
//  Прежний Cloudflare Worker (cloudflare-worker.js) остаётся запасным.
// ============================================================
export const config = { runtime: "edge" };

// Домены Firebase, которые разрешено проксировать. Список ограничен намеренно,
// чтобы функцией нельзя было пользоваться как открытым прокси.
const ALLOWED_HOSTS = new Set([
  "securetoken.googleapis.com",           // Firebase Auth — токены
  "identitytoolkit.googleapis.com",       // Firebase Auth — вход
  "firestore.googleapis.com",             // Cloud Firestore
  "firebaseinstallations.googleapis.com", // Firebase Installations
  "firebasestorage.googleapis.com",       // Firebase Storage
]);

// Заголовки, которые не имеет смысла/нельзя пересылать на апстрим.
const STRIP_HEADERS = [
  "host", "origin", "referer",
  "content-length", "connection", "keep-alive", "transfer-encoding", "upgrade",
  "accept-encoding",
  "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-ssl",
  "x-forwarded-ips", "x-real-ip", "cf-connecting-ip", "cf-ipcountry", "cf-ray",
  "cf-visitor", "cdn-loop", "cf-worker", "true-client-ip",
  // Vercel-специфичные
  "x-vercel-id", "x-vercel-deployment-url", "x-vercel-forwarded-for",
  "x-vercel-ip-city", "x-vercel-ip-country", "x-vercel-ip-country-region",
  "x-vercel-ip-latitude", "x-vercel-ip-longitude", "x-vercel-ip-timezone",
  "x-vercel-proxy", "x-vercel-cache", "x-vercel-edge",
];

const BASE_CORS = { "access-control-allow-origin": "*", "access-control-max-age": "86400" };

const response = (status, body, extra = {}) =>
  new Response(body, { status, headers: { ...BASE_CORS, ...extra } });

export default async function handler(request) {
  // CORS preflight — отдаём разрешения для браузера.
  if (request.method === "OPTIONS") {
    return response(204, null, {
      "access-control-allow-methods":
        request.headers.get("access-control-request-method") || "GET, POST, PUT, PATCH, DELETE, OPTIONS",
      "access-control-allow-headers":
        request.headers.get("access-control-request-headers") || "*",
      vary: "Origin",
    });
  }

  const url = new URL(request.url);
  const target = url.searchParams.get("u");

  // Проверка живости прокси (GET без параметра ?u=)
  if (!target) {
    return response(200, "LSPD Firebase proxy (Vercel Edge) is running ✔", { "cache-control": "no-store" });
  }

  let upstreamUrl;
  try { upstreamUrl = new URL(target); } catch { return response(400, "Invalid target URL"); }
  if (upstreamUrl.protocol !== "https:") return response(400, "Only https targets are allowed");
  if (!ALLOWED_HOSTS.has(upstreamUrl.hostname)) {
    return response(403, `Host "${upstreamUrl.hostname}" is not allowed`);
  }

  // Копируем заголовки запроса (Auth-токены, content-type и т.п.), убирая служебные.
  const headers = new Headers(request.headers);
  for (const h of STRIP_HEADERS) headers.delete(h);

  const init = { method: request.method, headers, redirect: "follow" };
  const hasBody = !["GET", "HEAD"].includes(request.method);
  if (hasBody && request.body) { init.body = request.body; init.duplex = "half"; }

  let resp;
  try {
    resp = await fetch(new Request(upstreamUrl.href, init));
  } catch (e) {
    return response(502, `Upstream error: ${e && e.message ? e.message : e}`);
  }

  // Ответ Google пропускаем как есть (включая потоковые WebChannel-ответы),
  // но заменяем CORS-заголовки своими, чтобы браузер принял ответ с домена Vercel.
  const out = new Response(resp.body, resp);
  out.headers.set("access-control-allow-origin", "*");
  out.headers.delete("access-control-allow-credentials");
  out.headers.set("cache-control", "no-store");
  return out;
}
