/**
 * ============================================================
 *  LSPD Center — диагностика подключения: GET /api/health
 * ============================================================
 *  Проверяет конфигурацию и доступность таблиц Supabase.
 *  Секреты не раскрываются (только тип ключа и ref проекта).
 * ============================================================
 */
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { createApiHandler } from "../lib/http";
import { getSupabase, isSupabaseConfigured, supabaseDiagnostics } from "../lib/supabaseServer";

const TABLES = ["users", "role_permissions", "reports", "applications", "app_settings", "balances", "history"];

export default createApiHandler(async () => {
  const diagnostics = supabaseDiagnostics();

  if (!isSupabaseConfigured()) {
    return {
      status: 200,
      body: {
        ok: false,
        code: "config",
        message: "Задайте SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY в переменных окружения Vercel.",
        diagnostics,
      },
    };
  }

  const started = Date.now();
  const tables: Record<string, string> = {};
  let users = 0;

  for (const table of TABLES) {
    const { count, error } = await getSupabase()
      .from(table)
      .select("*", { count: "exact", head: true });
    if (error) {
      tables[table] = `error: ${error.message}`;
      continue;
    }
    tables[table] = "ok";
    if (table === "users") users = Number(count) || 0;
  }

  const allOk = Object.values(tables).every((value) => value === "ok");
  return {
    status: 200,
    body: {
      ok: allOk,
      message: allOk
        ? "Подключение к Supabase работает, таблицы на месте."
        : "Часть таблиц недоступна — выполните supabase/schema.sql в SQL Editor.",
      users,
      latencyMs: Date.now() - started,
      tables,
      diagnostics,
    },
  };
});
