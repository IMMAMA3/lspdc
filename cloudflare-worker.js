// ============================================================
//  LSPD Center — обратный прокси Firebase → Cloudflare Worker
//  Вставьте содержимое этого файла в редактор кода Cloudflare Worker
//  (Workers & Pages → ваш воркер → Edit code) и нажмите Deploy.
//  Пошаговая инструкция — в README.md, раздел «Работа без VPN».
// ============================================================

// Домены Firebase, которые разрешено проксировать. Список ограничен намеренно,
// чтобы воркером нельзя было пользоваться как открытым прокси.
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
];

const BASE_CORS = { "access-control-allow-origin": "*", "access-control-max-age": "86400" };

function response(status, body, extraHeaders = {}) {
  return new Response(body, { status, headers: { ...BASE_CORS, ...extraHeaders } });
}

// Предварительный запрос (CORS preflight) — отдаём разрешения для браузера.
function preflight(request) {
  return response(204, null, {
    "access-control-allow-methods":
      request.headers.get("access-control-request-method") || "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "access-control-allow-headers":
      request.headers.get("access-control-request-headers") || "*",
    vary: "Origin",
  });
}

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") return preflight(request);

    const url = new URL(request.url);
    const rawPath = url.pathname.replace(/^\/+/, "");

    if (!rawPath) return response(200, "LSPD Firebase proxy is running ✔ (см. README.md — «Работа без VPN»)");

    // Формат пути: /<домен firebase>/<остальной путь>?<query>
    const slash = rawPath.indexOf("/");
    const host = slash === -1 ? rawPath : rawPath.slice(0, slash);
    const rest = slash === -1 ? "" : rawPath.slice(slash + 1);

    if (!ALLOWED_HOSTS.has(host)) return response(403, `Host "${host}" is not allowed`);

    const headers = new Headers(request.headers);
    for (const h of STRIP_HEADERS) headers.delete(h);

    const upstream = `https://${host}/${rest}${url.search}`;
    const init = { method: request.method, headers, redirect: "follow" };
    if (request.body) { init.body = request.body; init.duplex = "half"; }

    let resp;
    try {
      resp = await fetch(new Request(upstream, init));
    } catch (e) {
      return response(502, `Upstream error: ${e && e.message ? e.message : e}`);
    }

    // Ответ Google пропускаем как есть, но заменяем CORS-заголовки своими,
    // чтобы браузер принял ответ с адреса прокси.
    const out = new Response(resp.body, resp);
    out.headers.set("access-control-allow-origin", "*");
    out.headers.delete("access-control-allow-credentials");
    return out;
  },
};