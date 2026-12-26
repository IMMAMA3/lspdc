// ============================================================
//  LSPD Center — Vercel Edge-функция: прокси живого журнала LSPD
//  Маршрут: /api/logs (GET; параметры строки запроса передаются апстриму,
//  например /api/logs?length=250). Апстрим — готовый воркер Saint-Louis.
// ============================================================
export const config = { runtime: "edge" };

const LOGS_UPSTREAM = "https://evolve-logs.sstecno51.workers.dev/";

const BASE_CORS = { "access-control-allow-origin": "*", "access-control-max-age": "86400" };

export default async function handler(request) {
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...BASE_CORS,
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": request.headers.get("access-control-request-headers") || "*",
        vary: "Origin",
      },
    });
  }
  if (request.method !== "GET") {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: { ...BASE_CORS, "content-type": "application/json; charset=utf-8" },
    });
  }

  const url = new URL(request.url);
  const upstream = LOGS_UPSTREAM + (url.search || "");

  let resp;
  try {
    resp = await fetch(upstream, {
      method: "GET",
      headers: { accept: "application/json, text/plain, */*" },
      redirect: "follow",
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: `Upstream error: ${e && e.message ? e.message : e}` }), {
      status: 502,
      headers: { ...BASE_CORS, "content-type": "application/json; charset=utf-8" },
    });
  }

  const body = await resp.text();
  return new Response(body, {
    status: resp.ok ? 200 : resp.status,
    headers: {
      ...BASE_CORS,
      "content-type": resp.headers.get("content-type") || "application/json; charset=utf-8",
      // Короткое кеширование на Edge CDN: 30 секунд, плюс отдача устаревшего на время обновления
      "cache-control": "public, s-maxage=30, stale-while-revalidate=60",
    },
  });
}
