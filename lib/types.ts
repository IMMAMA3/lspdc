/**
 * ============================================================
 *  LSPD Center — типы строк таблиц PostgreSQL (Supabase)
 * ============================================================
 *  Схема: supabase/schema.sql
 *    users            — сотрудники (id, nickname, login, password, role,
 *                       legacy_permissions, created_at)
 *    role_permissions — матрица прав должностей (role, permissions, updated_at)
 *    reports          — отчёты инструкторов (id, author_id, author_nickname, type,
 *                       content, status, reviewer_nickname, review_comment, payout, created_at)
 *    applications     — заявки Академии и Контракта (id, app_type, nickname, answers,
 *                       status, reviewer_nickname, review_comment, ip_hash, created_at)
 *    app_settings     — настройки (key, value, updated_at)
 *    notifications    — уведомления сотрудников (id, user_id, message, type, is_read, created_at)
 *    balances, history, rate_limits — выплаты, журнал операций, антиспам
 * ============================================================
 */

export type Role =
  | "student"
  | "officer"
  | "instructor"
  | "dc"
  | "commander"
  | "assistant_curator"
  | "curator"
  | "developer";

export type ReportStatus = "pending" | "approved" | "rejected";
export type AppType = "academy" | "contract";

/** users */
export interface UserRow {
  id: string;
  nickname: string;
  login: string;
  /** scrypt$<salt>$<hash> | sha256$<salt>$<hash> (совместимость) */
  password: string;
  role: Role | string;
  legacy_permissions: Record<string, boolean> | null;
  /** Дисциплинарные взыскания: предупреждения (лимит 3) */
  warnings_count?: number | null;
  /** Дисциплинарные взыскания: выговоры (лимит 3) */
  reprimands_count?: number | null;
  /** Бессрочная блокировка выдачи предупреждений (лимит 3/3 достигнут) */
  warnings_locked?: boolean | null;
  created_at: string;
}

/** role_permissions */
export interface RolePermissionRow {
  role: string;
  permissions: string[] | null;
  updated_at?: string;
}

/** reports */
export interface ReportRow {
  id: string;
  author_id: string | null;
  author_nickname: string;
  type: string | null;
  content: {
    answers?: Record<string, unknown>;
    formSnapshot?: unknown[];
    [key: string]: unknown;
  } | null;
  status: ReportStatus | string;
  reviewer_nickname: string | null;
  review_comment: string | null;
  payout: number | null;
  paid_out?: boolean | null;
  paid_at?: string | null;
  paid_by?: string | null;
  created_at: string;
  reviewed_at: string | null;
}

/** applications */
export interface ApplicationRow {
  id: string;
  app_type: AppType | string;
  nickname: string;
  nickname_norm: string;
  level: number | null;
  answers: Record<string, unknown> | null;
  form_snapshot: unknown[] | null;
  status: ReportStatus | string;
  reviewer_nickname: string | null;
  review_comment: string | null;
  ip_hash: string | null;
  code: string | null;
  created_at: string;
  reviewed_at: string | null;
}

/** app_settings */
export interface SettingRow {
  key: string;
  value: unknown;
  updated_at?: string;
}

/** balances */
export interface BalanceRow {
  user_id: string;
  amount: number | null;
}

/** history */
export interface HistoryRow {
  id: string;
  user_id: string | null;
  user_name: string | null;
  amount: number | null;
  type: string | null;
  reason: string | null;
  at: string;
  by: string | null;
}

/** rate_limits */
export interface RateLimitRow {
  key: string;
  at: string;
}

/** notifications — персональные уведомления (колокольчик в шапке /ptd) */
export interface NotificationRow {
  id: string;
  user_id: string;
  message: string;
  type: string | null;
  is_read: boolean | null;
  created_at: string;
}
