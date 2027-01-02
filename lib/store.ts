/**
 * ============================================================
 *  LSPD Center — доступ к PostgreSQL (Supabase)
 * ============================================================
 *  Тонкий слой над таблицами users / role_permissions / reports /
 *  applications / app_settings (+ balances / history / rate_limits).
 *  Вызывается только из серверных роутов /api/*.
 *
 *  Любая ошибка базы превращается в DbError с кодом, понятным
 *  клиенту. Неизвестные сбои → "unavailable": клиент повторит
 *  запрос и НЕ покажет «Сессия истекла» (это не потеря сессии).
 * ============================================================
 */
import { randomUUID } from "node:crypto";
import { getSupabase } from "./supabaseServer";
import { isUuid } from "./security";
import type {
  ApplicationRow,
  BalanceRow,
  HistoryRow,
  NotificationRow,
  ReportRow,
  SettingRow,
  UserRow,
} from "./types";

export class DbError extends Error {
  code: string;
  pgCode?: string;
  constructor(message: string, code = "unavailable", pgCode?: string) {
    super(message);
    this.name = "DbError";
    this.code = code;
    this.pgCode = pgCode;
  }
}

/** Коды PostgreSQL/PostgREST → коды, которые понимает клиент. */
const PG_CODES: Record<string, string> = {
  "23505": "already-exists", // unique_violation
  "23503": "failed-precondition", // foreign_key_violation
  "23514": "invalid-argument", // check_violation
  "22P02": "invalid-argument", // invalid_text_representation (плохой uuid)
  "42501": "permission-denied", // insufficient_privilege
  "42P01": "schema", // undefined_table
  "42703": "schema", // undefined_column
  PGRST116: "not-found",
};

export function dbError(error: any, what = "База"): DbError {
  const pgCode = String(error?.code || "");

  // Схема не соответствует коду (база создана прошлой версией проекта)
  if (pgCode === "42703" || pgCode === "42P01") {
    const detail = String(error?.message || "").trim();
    return new DbError(
      `Схема базы устарела: ${detail}. Выполните supabase/schema.sql в Supabase → SQL Editor — ` +
        "скрипт добавит недостающие таблицы и колонки автоматически.",
      "schema",
      pgCode,
    );
  }

  const code = PG_CODES[pgCode] || "unavailable";
  return new DbError(`${what}: ${error?.message || "ошибка запроса"}`, code, pgCode);
}

const sb = () => getSupabase();

/* ============================== users ============================== */

/** Все сотрудники (в отделе PTD их десятки — лимит с запасом). */
export async function selectUsers(): Promise<UserRow[]> {
  const { data, error } = await sb()
    .from("users")
    .select("*")
    .order("created_at", { ascending: true })
    .limit(2000);
  if (error) throw dbError(error, "users");
  return (data || []) as UserRow[];
}

export const normLogin = (value: unknown): string =>
  String(value ?? "").toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ").trim();

/** Поиск аккаунта по логину или игровому никнейму (без учёта регистра). */
export async function findUserByLogin(input: string): Promise<UserRow | null> {
  const users = await selectUsers();
  const raw = String(input || "").trim().toLowerCase();
  const norm = normLogin(raw);
  const keys = (user: UserRow): string[] =>
    [user.login, user.nickname].map((value) => String(value || "").toLowerCase()).filter(Boolean);
  return (
    users.find((user) => keys(user).includes(raw)) ||
    users.find((user) => keys(user).some((value) => normLogin(value) === norm)) ||
    null
  );
}

export async function getUserById(id: string): Promise<UserRow | null> {
  const key = String(id || "").trim();
  if (!key) return null;
  const { data, error } = await sb().from("users").select("*").eq("id", key).maybeSingle();
  if (error) throw dbError(error, "users");
  return (data as UserRow) || null;
}

export interface NewUser {
  nickname: string;
  login: string;
  password: string;
  role: string;
  legacyPermissions?: Record<string, boolean>;
}

export async function insertUser(user: NewUser): Promise<UserRow> {
  const { data, error } = await sb()
    .from("users")
    .insert({
      // id задаём явно: работает и для uuid-колонок, и для текстовых
      id: randomUUID(),
      nickname: user.nickname,
      login: user.login,
      password: user.password,
      role: user.role,
      legacy_permissions: user.legacyPermissions || {},
    })
    .select("*")
    .single();
  if (error) throw dbError(error, "users");
  return data as UserRow;
}

export async function updateUser(id: string, patch: Partial<UserRow>): Promise<UserRow | null> {
  const key = String(id || "").trim();
  if (!key) throw new DbError("Некорректный идентификатор сотрудника.", "invalid-argument");
  const { data, error } = await sb().from("users").update(patch).eq("id", key).select("*").maybeSingle();
  if (error) throw dbError(error, "users");
  return (data as UserRow) || null;
}

export async function deleteUser(id: string): Promise<void> {
  const key = String(id || "").trim();
  if (!key) throw new DbError("Некорректный идентификатор сотрудника.", "invalid-argument");
  const { error } = await sb().from("users").delete().eq("id", key);
  if (error) throw dbError(error, "users");
}

/* ============================= reports ============================= */

export interface ReportListOptions {
  authorId?: string;
  limit?: number;
}

export async function selectReports(options: ReportListOptions = {}): Promise<ReportRow[]> {
  let query: any = sb()
    .from("reports")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(options.limit || 500);
  if (options.authorId) query = query.eq("author_id", options.authorId);
  const { data, error } = await query;
  if (error) throw dbError(error, "reports");
  return (data || []) as ReportRow[];
}

export async function getReport(id: string): Promise<ReportRow | null> {
  const key = String(id || "").trim();
  if (!key) return null;
  const { data, error } = await sb().from("reports").select("*").eq("id", key).maybeSingle();
  if (error) throw dbError(error, "reports");
  return (data as ReportRow) || null;
}

export interface NewReport {
  authorId: string;
  authorNickname: string;
  type?: string;
  content: Record<string, unknown>;
}

export async function insertReport(report: NewReport): Promise<ReportRow> {
  const { data, error } = await sb()
    .from("reports")
    .insert({
      id: randomUUID(),
      author_id: report.authorId || null,
      author_nickname: report.authorNickname,
      type: report.type || "exam",
      content: report.content,
      status: "pending",
      payout: 0,
    })
    .select("*")
    .single();
  if (error) throw dbError(error, "reports");
  return data as ReportRow;
}

export async function updateReport(id: string, patch: Partial<ReportRow>): Promise<ReportRow | null> {
  const key = String(id || "").trim();
  if (!key) throw new DbError("Некорректный идентификатор отчёта.", "invalid-argument");
  const { data, error } = await sb().from("reports").update(patch).eq("id", key).select("*").maybeSingle();
  if (error) throw dbError(error, "reports");
  return (data as ReportRow) || null;
}

/** Ведомость: отметка «Выплачено в игре» для пачки отчётов. */
export async function markReportsPaid(ids: string[], by: string): Promise<void> {
  const list = (ids || []).map((id) => String(id || "").trim()).filter(Boolean);
  if (!list.length) return;
  const { error } = await sb()
    .from("reports")
    .update({ paid_out: true, paid_at: new Date().toISOString(), paid_by: String(by || "") })
    .in("id", list);
  if (error) throw dbError(error, "reports");
}

/* ======================= security_logs (аудит входов) ======================= */

export interface NewSecurityLog {
  nickname: string;
  login: string;
  status: string;
  userAgent: string;
  ipHash?: string;
}

export async function insertSecurityLog(row: NewSecurityLog): Promise<void> {
  const { error } = await sb().from("security_logs").insert({
    nickname: String(row.nickname || "").slice(0, 64),
    login: String(row.login || "").slice(0, 64),
    status: row.status === "fail" ? "fail" : "ok",
    user_agent: String(row.userAgent || "").slice(0, 300),
    ip_hash: row.ipHash || null,
  });
  if (error) throw dbError(error, "security_logs");
}

export async function selectSecurityLogs(limit = 300): Promise<any[]> {
  const { data, error } = await sb()
    .from("security_logs")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(Math.min(500, Math.max(1, limit)));
  if (error) throw dbError(error, "security_logs");
  return (data || []) as any[];
}

export async function deleteReport(id: string): Promise<void> {
  const key = String(id || "").trim();
  if (!key) throw new DbError("Некорректный идентификатор отчёта.", "invalid-argument");
  const { error } = await sb().from("reports").delete().eq("id", key);
  if (error) throw dbError(error, "reports");
}

/** Полное удаление заявки (Академия / Контракт) из базы. */
export async function deleteApplication(id: string): Promise<void> {
  const key = String(id || "").trim();
  if (!key) throw new DbError("Некорректный идентификатор заявки.", "invalid-argument");
  const { error } = await sb().from("applications").delete().eq("id", key);
  if (error) throw dbError(error, "applications");
}

/* ======================== balances / history ======================== */

export async function selectBalances(): Promise<BalanceRow[]> {
  const { data, error } = await sb().from("balances").select("user_id, amount").limit(2000);
  if (error) throw dbError(error, "balances");
  return (data || []) as BalanceRow[];
}

export async function getBalance(userId: string): Promise<number> {
  const key = String(userId || "").trim();
  if (!key) return 0;
  const { data, error } = await sb().from("balances").select("amount").eq("user_id", key).maybeSingle();
  if (error) throw dbError(error, "balances");
  return Number((data as any)?.amount) || 0;
}

export async function setBalance(userId: string, amount: number): Promise<void> {
  const key = String(userId || "").trim();
  if (!key) throw new DbError("Некорректный сотрудник для баланса.", "invalid-argument");
  const { error } = await sb()
    .from("balances")
    .upsert({ user_id: key, amount: Math.round(Number(amount) || 0) }, { onConflict: "user_id" });
  if (error) throw dbError(error, "balances");
}

export async function selectHistory(limit = 200): Promise<HistoryRow[]> {
  const { data, error } = await sb()
    .from("history")
    .select("*")
    .order("at", { ascending: false })
    .limit(limit);
  if (error) throw dbError(error, "history");
  return (data || []) as HistoryRow[];
}

export interface NewHistoryRow {
  userId: string;
  userName?: string;
  amount: number;
  type: string;
  reason?: string;
  by?: string;
}

export async function insertHistory(row: NewHistoryRow): Promise<void> {
  const { error } = await sb().from("history").insert({
    user_id: String(row.userId || "").trim() || null,
    user_name: row.userName || "",
    amount: Math.round(Number(row.amount) || 0),
    type: row.type,
    reason: row.reason || "",
    by: row.by || "",
  });
  if (error) throw dbError(error, "history");
}

/* =========================== applications =========================== */

export async function selectApplications(kind?: string, limit = 500): Promise<ApplicationRow[]> {
  let query: any = sb()
    .from("applications")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(limit);
  if (kind) query = query.eq("app_type", kind);
  const { data, error } = await query;
  if (error) throw dbError(error, "applications");
  return (data || []) as ApplicationRow[];
}

/** Заявка по никнейму внутри направления (самая свежая). */
export async function findApplicationByNick(kind: string, nicknameNorm: string): Promise<ApplicationRow | null> {
  const { data, error } = await sb()
    .from("applications")
    .select("*")
    .eq("app_type", kind)
    .eq("nickname_norm", nicknameNorm)
    .order("created_at", { ascending: false })
    .limit(1);
  if (error) throw dbError(error, "applications");
  return ((data || [])[0] as ApplicationRow) || null;
}

/** Заявка по uuid или по nickname_norm (совместимость с прежним API). */
export async function getApplication(kind: string, idOrNick: string): Promise<ApplicationRow | null> {
  const key = String(idOrNick || "").trim();
  if (!key) return null;
  let query: any = sb().from("applications").select("*").eq("app_type", kind);
  query = isUuid(key) ? query.eq("id", key) : query.eq("nickname_norm", key.toLowerCase());
  const { data, error } = await query.limit(1);
  if (error) throw dbError(error, "applications");
  return ((data || [])[0] as ApplicationRow) || null;
}

/** Все заявки игрока в обоих направлениях (проверка статуса). */
export async function selectApplicationsByNick(nicknameNorm: string): Promise<ApplicationRow[]> {
  const { data, error } = await sb()
    .from("applications")
    .select("*")
    .eq("nickname_norm", nicknameNorm)
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) throw dbError(error, "applications");
  return (data || []) as ApplicationRow[];
}

export interface NewApplication {
  appType: string;
  nickname: string;
  nicknameNorm: string;
  level: number;
  answers: Record<string, unknown>;
  formSnapshot: unknown[];
  ipHash: string;
  code: string;
}

export async function insertApplication(app: NewApplication): Promise<ApplicationRow> {
  const { data, error } = await sb()
    .from("applications")
    .insert({
      id: randomUUID(),
      app_type: app.appType,
      nickname: app.nickname,
      nickname_norm: app.nicknameNorm,
      level: app.level,
      answers: app.answers,
      form_snapshot: app.formSnapshot,
      status: "pending",
      ip_hash: app.ipHash || null,
      code: app.code,
    })
    .select("*")
    .single();
  if (error) throw dbError(error, "applications");
  return data as ApplicationRow;
}

export async function updateApplication(id: string, patch: Partial<ApplicationRow>): Promise<ApplicationRow | null> {
  const key = String(id || "").trim();
  if (!key) throw new DbError("Некорректный идентификатор заявки.", "invalid-argument");
  const { data, error } = await sb().from("applications").update(patch).eq("id", key).select("*").maybeSingle();
  if (error) throw dbError(error, "applications");
  return (data as ApplicationRow) || null;
}

/* =========================== notifications =========================== */

/** Уведомления сотрудника: новые сверху (по умолчанию 40 последних). */
export async function selectNotifications(userId: string, limit = 40): Promise<NotificationRow[]> {
  const key = String(userId || "").trim();
  if (!key) return [];
  const { data, error } = await sb()
    .from("notifications")
    .select("*")
    .eq("user_id", key)
    .order("created_at", { ascending: false })
    .limit(Math.min(200, Math.max(1, Math.floor(Number(limit) || 40))));
  if (error) throw dbError(error, "notifications");
  return (data || []) as NotificationRow[];
}

/** Сколько непрочитанных у сотрудника (счётчик на колокольчике). */
export async function countUnreadNotifications(userId: string): Promise<number> {
  const key = String(userId || "").trim();
  if (!key) return 0;
  const { count, error } = await sb()
    .from("notifications")
    .select("id", { count: "exact", head: true })
    .eq("user_id", key)
    .eq("is_read", false);
  if (error) throw dbError(error, "notifications");
  return Number(count) || 0;
}

export interface NewNotification {
  userId: string;
  message: string;
  type?: string;
}

/** Создание уведомления (события: смена должности, решение по отчёту). */
export async function insertNotification(note: NewNotification): Promise<void> {
  const key = String(note.userId || "").trim();
  if (!key) throw new DbError("Некорректный получатель уведомления.", "invalid-argument");
  const { error } = await sb()
    .from("notifications")
    .insert({
      id: randomUUID(),
      user_id: key,
      message: String(note.message || ""),
      type: note.type || "info",
      is_read: false,
    });
  if (error) throw dbError(error, "notifications");
}

/** «Прочитать все»: помечает все уведомления сотрудника прочитанными. */
export async function markNotificationsRead(userId: string): Promise<void> {
  const key = String(userId || "").trim();
  if (!key) throw new DbError("Некорректный сотрудник для уведомлений.", "invalid-argument");
  const { error } = await sb()
    .from("notifications")
    .update({ is_read: true })
    .eq("user_id", key)
    .eq("is_read", false);
  if (error) throw dbError(error, "notifications");
}

/* ============================ feedback (книга обращений) ============================ */

export interface NewFeedback {
  kind: string;
  targetNick: string;
  authorNick: string;
  message: string;
  proofUrl?: string;
  ipHash?: string;
}

export async function insertFeedback(row: NewFeedback): Promise<void> {
  const { error } = await sb().from("feedback").insert({
    kind: row.kind === "complaint" ? "complaint" : "thanks",
    target_nick: String(row.targetNick || "").slice(0, 64),
    author_nick: String(row.authorNick || "").slice(0, 64),
    message: String(row.message || "").slice(0, 1000),
    proof_url: row.proofUrl || null,
    status: "new",
    ip_hash: row.ipHash || null,
  });
  if (error) throw dbError(error, "feedback");
}

export async function selectFeedback(limit = 300): Promise<any[]> {
  const { data, error } = await sb()
    .from("feedback")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(Math.min(500, Math.max(1, limit)));
  if (error) throw dbError(error, "feedback");
  return (data || []) as any[];
}

export async function updateFeedback(id: string, patch: Record<string, any>): Promise<void> {
  const key = String(id || "").trim();
  if (!key) throw new DbError("Некорректное обращение.", "invalid-argument");
  const { error } = await sb().from("feedback").update(patch).eq("id", key);
  if (error) throw dbError(error, "feedback");
}

export async function deleteFeedback(id: string): Promise<void> {
  const key = String(id || "").trim();
  if (!key) throw new DbError("Некорректное обращение.", "invalid-argument");
  const { error } = await sb().from("feedback").delete().eq("id", key);
  if (error) throw dbError(error, "feedback");
}

/* =========================== app_settings =========================== */

export async function getSetting<T = any>(key: string): Promise<T | null> {
  const { data, error } = await sb().from("app_settings").select("value").eq("key", key).maybeSingle();
  if (error) throw dbError(error, "app_settings");
  return ((data as SettingRow)?.value as T) ?? null;
}

export async function getSettings(keys: string[]): Promise<Record<string, any>> {
  if (!keys.length) return {};
  const { data, error } = await sb().from("app_settings").select("key, value").in("key", keys);
  if (error) throw dbError(error, "app_settings");
  const out: Record<string, any> = {};
  for (const row of (data || []) as SettingRow[]) out[row.key] = row.value;
  return out;
}

export async function putSetting(key: string, value: unknown): Promise<void> {
  const { error } = await sb()
    .from("app_settings")
    .upsert({ key, value, updated_at: new Date().toISOString() }, { onConflict: "key" });
  if (error) throw dbError(error, "app_settings");
}

/** Частичное обновление JSON-настройки (merge на уровне объекта). */
export async function mergeSetting(key: string, patch: Record<string, any>): Promise<Record<string, any>> {
  const current = (await getSetting<Record<string, any>>(key)) || {};
  const merged: Record<string, any> = { ...current, ...patch };
  if (patch.values && typeof patch.values === "object") {
    merged.values = { ...(current?.values || {}), ...patch.values };
  }
  await putSetting(key, merged);
  return merged;
}

/* ========================= role_permissions ========================= */

export async function selectRolePermissions(): Promise<Record<string, string[]>> {
  const { data, error } = await sb().from("role_permissions").select("role, permissions").limit(50);
  if (error) throw dbError(error, "role_permissions");
  const out: Record<string, string[]> = {};
  for (const row of (data || []) as any[]) {
    out[String(row.role)] = Array.isArray(row.permissions) ? row.permissions.map(String) : [];
  }
  return out;
}

export async function upsertRolePermissions(matrix: Record<string, string[]>): Promise<void> {
  const rows = Object.entries(matrix).map(([role, permissions]) => ({
    role,
    permissions,
    updated_at: new Date().toISOString(),
  }));
  if (!rows.length) return;
  const { error } = await sb().from("role_permissions").upsert(rows, { onConflict: "role" });
  if (error) throw dbError(error, "role_permissions");
}

/* =========================== rate_limits =========================== */

/** Сколько миллисекунд осталось до конца «кулдауна» (0 — можно отправлять). */
export async function rateLimitLeft(key: string, windowMs: number): Promise<number> {
  try {
    const { data } = await sb().from("rate_limits").select("at").eq("key", key).maybeSingle();
    const at = Date.parse(String((data as any)?.at || ""));
    if (!Number.isFinite(at)) return 0;
    return Math.max(0, windowMs - (Date.now() - at));
  } catch {
    return 0; // таблицы нет — не блокируем отправку
  }
}

export async function touchRateLimit(key: string): Promise<void> {
  try {
    await sb().from("rate_limits").upsert({ key, at: new Date().toISOString() }, { onConflict: "key" });
  } catch {
    /* антиспам-маркер не критичен: основную защиту дают проверки выше */
  }
}
