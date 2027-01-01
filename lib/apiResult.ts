/**
 * ============================================================
 *  LSPD Center — единый формат ответа API
 * ============================================================
 *  Успех:  { ok: true, data, session? }
 *  Ошибка: { ok: false, code, message }
 *  Все сообщения — по-русски, коды совпадают с клиентскими.
 * ============================================================
 */
import { SupabaseConfigError } from "./supabaseServer";
import { SESSION_COOKIE, SESSION_TTL_MS } from "./security";
import type { OpResult } from "./ops";

const SESSION_MAX_AGE = Math.floor(SESSION_TTL_MS / 1000);

export interface RawResult {
  status: number;
  body: any;
  cookies?: string[];
}

/** Ошибка → HTTP-статус + понятное сообщение. */
export function errorResponse(error: any): RawResult {
  const code = String(error?.code || "unavailable");

  if (error instanceof SupabaseConfigError || code === "config") {
    return {
      status: 500,
      body: { ok: false, code: "internal", message: error?.message || "База не настроена." },
    };
  }

  // Схема устарела (нет таблицы/колонки) — показываем точную инструкцию
  if (code === "schema") {
    return {
      status: 500,
      body: {
        ok: false,
        code: "schema",
        message: error?.message || "Схема базы устарела. Выполните supabase/schema.sql в Supabase → SQL Editor.",
      },
    };
  }

  const passThrough = ["invalid-argument", "failed-precondition", "permission-denied", "not-found"];
  const generic: Record<string, string> = {
    unavailable: "База временно недоступна. Повторяем…",
    "deadline-exceeded": "Сервер долго отвечает. Попробуйте ещё раз.",
    "resource-exhausted": "Слишком много запросов. Подождите немного.",
    "already-exists": "Такая запись уже существует.",
    unauthenticated: "Сессия истекла. Войдите заново.",
    internal: "Внутренняя ошибка сервера. Сообщите разработчику.",
  };

  const status =
    code === "unauthenticated"
      ? 401
      : code === "permission-denied"
        ? 403
        : code === "invalid-argument"
          ? 400
          : code === "not-found"
            ? 404
            : code === "already-exists" || code === "failed-precondition"
              ? 409
              : code === "resource-exhausted"
                ? 429
                : 502;

  const message =
    passThrough.includes(code) && error?.message
      ? String(error.message)
      : generic[code] || "Ошибка обращения к базе.";

  return { status, body: { ok: false, code, message } };
}

/** Ответ операции + «скользящее» продление токена сессии. */
export function buildResponse(result: OpResult): RawResult {
  const payload: Record<string, any> = result.ok
    ? { ok: true, data: result.data ?? null }
    : { ok: false, code: result.code || "internal", message: result.message || "Ошибка запроса." };

  const rotated = result.session || (result.data && result.data.session) || "";
  const cookies: string[] = [];
  if (rotated) {
    payload.session = rotated;
    cookies.push(
      `${SESSION_COOKIE}=${rotated}; Path=/; Max-Age=${SESSION_MAX_AGE}; HttpOnly; SameSite=Lax; Secure`,
    );
  }
  return {
    status: result.status || (result.ok ? 200 : 400),
    body: payload,
    cookies,
  };
}

/** Очистка cookie сессии (выход). */
export const clearSessionCookie = (): string =>
  `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`;
