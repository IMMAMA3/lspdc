/**
 * ============================================================
 *  LSPD Center — вход по логину и паролю: POST /api/auth/login
 * ============================================================
 *  Проверка пароля (scrypt) и выдача HMAC-сессии на 30 дней.
 *  Тот же обработчик доступен как операция op=login в /api/db —
 *  роут нужен для явного REST-входа и для интеграций.
 *
 *  Cookie сессии ставится httpOnly; токен также возвращается в
 *  теле ответа (data.session) для клиентов с другого домена.
 * ============================================================
 */
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { createApiHandler } from "../../lib/http";
import { isSupabaseConfigured } from "../../lib/supabaseServer";
import { opLogin } from "../../lib/ops";
import { buildResponse, errorResponse } from "../../lib/apiResult";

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
        message: "База не настроена: задайте SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY в Vercel.",
      },
    };
  }

  const body = ctx.body || {};
  try {
    const session = { userId: "", profile: null, matrix: null as any, token: "" };
    const result = await opLogin(session as any, body, { ip: ctx.ip });
    return buildResponse(result);
  } catch (error: any) {
    console.error("[api/auth/login]", error?.code || "", error?.message || error);
    return errorResponse(error);
  }
});
