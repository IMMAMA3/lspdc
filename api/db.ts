/**
 * ============================================================
 *  LSPD Center — единый серверный шлюз к базе: POST /api/db
 * ============================================================
 *  Браузер НЕ подключается к Supabase: ни ключей, ни supabase-js
 *  на клиенте нет. Клиент отправляет { op, ... } и получает { ok, data }.
 *
 *  Сессия — бессрочный HMAC-токен (cookie на 10 лет): принимается из тела запроса
 *  (поле session) или из httpOnly-cookie. Сбой базы НИКОГДА не
 *  превращается в «Сессия истекла» — клиент получает 502 и повторяет.
 *
 *  Кэш отключён: export const dynamic = 'force-dynamic' + no-store
 *  (см. lib/http.ts и vercel.json).
 * ============================================================
 */
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const config = { maxDuration: 30 };

import { createApiHandler, type ApiCtx } from "../lib/http";
import { isSupabaseConfigured } from "../lib/supabaseServer";
import { OPS, PUBLIC_OPS, resolveSession } from "../lib/ops";
import { SESSION_COOKIE } from "../lib/security";
import { buildResponse, errorResponse } from "../lib/apiResult";

/** Токен сессии: тело запроса → cookie (httpOnly). */
function sessionToken(ctx: ApiCtx, body: any): string {
  return String(body?.session || ctx.cookies[SESSION_COOKIE] || "").trim();
}

export default createApiHandler(async (ctx) => {
  if (ctx.method !== "POST") {
    return { status: 405, body: { ok: false, code: "invalid-argument", message: "Только POST" } };
  }

  if (!isSupabaseConfigured()) {
    return {
      status: 500,
      body: {
        ok: false,
        code: "internal",
        message:
          "База не настроена: добавьте SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY " +
          "в переменные окружения проекта Vercel и перезапустите деплой.",
      },
    };
  }

  const body = ctx.body;
  if (!body || typeof body.op !== "string") {
    return {
      status: 400,
      body: { ok: false, code: "invalid-argument", message: "Пустой или некорректный запрос" },
    };
  }

  const op = body.op;
  const handler = OPS[op];
  if (!handler) {
    return {
      status: 400,
      body: { ok: false, code: "invalid-argument", message: "Неизвестная операция: " + op },
    };
  }

  try {
    const session = await resolveSession(sessionToken(ctx, body));

    if (!PUBLIC_OPS.has(op) && !session.profile) {
      return {
        status: 401,
        body: { ok: false, code: "unauthenticated", message: "Сессия не найдена. Войдите заново." },
      };
    }

    const result = await handler(session, body, { ip: ctx.ip });
    return buildResponse(result);
  } catch (error: any) {
    console.error("[api/db]", op, error?.code || "", error?.message || error);
    return errorResponse(error);
  }
});
