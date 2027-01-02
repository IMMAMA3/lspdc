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

const TABLES = ["users", "role_permissions", "reports", "applications", "app_settings", "balances", "history", "notifications"];

/** Колонки, без которых API не сможет работать (проверка актуальности схемы). */
const COLUMNS: Array<[string, string]> = [
  ["applications", "nickname_norm"],
  ["applications", "level"],
  ["applications", "form_snapshot"],
  ["applications", "code"],
  ["applications", "reviewed_at"],
  ["reports", "reviewed_at"],
  ["reports", "payout"],
  ["users", "legacy_permissions"],
  ["notifications", "is_read"],
];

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

  const columns: Record<string, string> = {};
  for (const [table, column] of COLUMNS) {
    const { error } = await getSupabase()
      .from(table)
      .select(column, { head: true, count: "exact" })
      .limit(1);
    columns[`${table}.${column}`] = error ? `error: ${error.message}` : "ok";
  }

  const tablesOk = Object.values(tables).every((value) => value === "ok");
  const columnsOk = Object.values(columns).every((value) => value === "ok");
  const allOk = tablesOk && columnsOk;

  return {
    status: 200,
    body: {
      ok: allOk,
      message: allOk
        ? "Подключение к Supabase работает, схема актуальна."
        : !tablesOk
          ? "Часть таблиц недоступна — выполните supabase/schema.sql в SQL Editor."
          : "Схема устарела: не хватает колонок — выполните supabase/schema.sql в SQL Editor (он добавит их сам).",
      users,
      latencyMs: Date.now() - started,
      tables,
      columns,
      diagnostics,
    },
  };
});
