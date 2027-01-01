/**
 * ============================================================
 *  LSPD Center — проверка/продление сессии: GET|POST /api/auth/me
 * ============================================================
 *  Принимает токен из cookie (httpOnly) или из тела { session }.
 *  Возвращает профиль и НОВЫЙ токен на 30 дней (скользящее продление),
 *  поэтому «Сессия истекла» не появляется у активных пользователей.
 * ============================================================
 */
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { createApiHandler } from "../../lib/http";
import { isSupabaseConfigured } from "../../lib/supabaseServer";
import { opSessionCheck, resolveSession } from "../../lib/ops";
import { SESSION_COOKIE } from "../../lib/security";
import { buildResponse, errorResponse } from "../../lib/apiResult";

export default createApiHandler(async (ctx) => {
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

  const token = String(ctx.body?.session || ctx.cookies[SESSION_COOKIE] || "").trim();
  if (!token) {
    return { status: 401, body: { ok: false, code: "unauthenticated", message: "Сессия не найдена. Войдите заново." } };
  }

  try {
    const session = await resolveSession(token);
    const result = await opSessionCheck(session, { session: token }, { ip: ctx.ip });
    return buildResponse(result);
  } catch (error: any) {
    console.error("[api/auth/me]", error?.code || "", error?.message || error);
    return errorResponse(error);
  }
});
