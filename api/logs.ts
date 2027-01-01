/**
 * ============================================================
 *  LSPD Center — живые логи LSPD (Evolve RP): GET /api/logs
 * ============================================================
 *  Прокси на публичный журнал Saint-Louis. Клиент из РФ обращается
 *  к своему домену Vercel, поэтому workers.dev не блокируется.
 *  Кэш отключён — журнал всегда актуальный.
 * ============================================================
 */
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const config = { maxDuration: 20 };

import { createApiHandler } from "../lib/http";

const LOGS_UPSTREAM = "https://evolve-logs.sstecno51.workers.dev/";

export default createApiHandler(async (ctx) => {
  if (ctx.method !== "GET" && ctx.method !== "HEAD") {
    return {
      status: 405,
      body: { ok: false, code: "invalid-argument", message: "Только GET" },
    };
  }

  // Параметры (?length=250 и т.п.) передаём апстриму как есть
  const upstreamUrl = LOGS_UPSTREAM + (ctx.query || "");

  try {
    const response = await fetch(upstreamUrl, {
      method: "GET",
      headers: { accept: "application/json, text/plain, */*" },
      redirect: "follow",
    });
    const text = await response.text();
    return {
      status: response.ok ? 200 : response.status,
      body: text,
      headers: {
        "content-type": response.headers.get("content-type") || "application/json; charset=utf-8",
        "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
      },
    };
  } catch (error: any) {
    return {
      status: 502,
      body: { ok: false, code: "unavailable", message: `Журнал недоступен: ${error?.message || error}` },
    };
  }
});
