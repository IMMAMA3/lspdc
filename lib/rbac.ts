/**
 * ============================================================
 *  LSPD Center — RBAC: 7 должностей PTD + Developer
 * ============================================================
 *  Матрица прав хранится в PostgreSQL: public.role_permissions
 *  (role → permissions[]). Разработчик всегда имеет полный доступ
 *  и в матрице не участвует.
 * ============================================================
 */
import type { UserRow } from "./types";

export interface PositionMeta {
  level: number;
  title: string;
}

/** Игровые должности PTD (Student → Curator) + Developer. */
export const POSITIONS: Record<string, PositionMeta> = {
  student: { level: 1, title: "Student of PTD" },
  officer: { level: 2, title: "Officer of PTD" },
  instructor: { level: 3, title: "Instructor of PTD" },
  dc: { level: 4, title: "D.C. of PTD" },
  commander: { level: 5, title: "Commander of PTD" },
  assistant_curator: { level: 6, title: "Assist. Curator of PTD" },
  curator: { level: 7, title: "Curator of PTD" },
  developer: { level: 99, title: "Developer" },
};

/** Человеко-читаемые названия прав (вкладка «Права должностей»). */
export const PERM_LABELS: Record<string, string> = {
  /* А. Отчёты и обучение */
  can_submit_reports: "Сдача отчётов об экзаменах и лекциях",
  can_view_own_reports: "Просмотр своих отчётов",
  can_view_all_reports: "Просмотр всех отчётов отдела",
  can_review_reports: "Одобрение и отклонение отчётов инструкторов",
  can_delete_reports: "Удаление отчётов из базы",
  can_use_exam_trainer: "Доступ к тренажёру экзамена",
  /* Б. Заявки и обращения граждан */
  can_view_academy_apps: "Просмотр заявок в Академию и на Контракт",
  can_review_academy_apps: "Одобрение и отклонение заявок",
  can_delete_academy_apps: "Удаление заявок из базы",
  can_manage_feedback: "Просмотр и удаление жалоб/благодарностей",
  /* В. Выплаты и финансы */
  can_view_payouts: "Просмотр ведомости выплат и премий",
  can_mark_payouts_paid: "Отметка «Выплачено в игре»",
  /* Г. Состав, дисциплина и кадры */
  can_view_roster: "Просмотр раздела «Состав отдела»",
  can_manage_users: "Назначение и изменение должностей",
  can_delete_users: "Удаление аккаунтов сотрудников",
  can_issue_warnings: "Выдача и снятие выговоров",
  /* Д. Логи, безопасность и система */
  can_view_audit_logs: "Просмотр общих логов действий отдела",
  can_view_security_logs: "Просмотр журнала входов и IP-аудита",
  can_manage_permissions: "Изменение матрицы «Права должностей»",
  can_manage_site_config: "Конфигуратор сайта и кастомные префиксы",
  /* Совместимость со старыми ключами */
  can_edit_academy_form: "Настройка форм заявлений и приём",
  can_view_logs: "Просмотр живых логов LSPD",
  can_manage_staff: "Управление составом (legacy)",
  can_issue_sanctions: "Выговоры / санкции (legacy)",
};

/** Новые права: при первом запуске на старой БД подставляем дефолты. */
export const NEW_PERM_KEYS: string[] = [
  "can_delete_reports", "can_use_exam_trainer", "can_delete_academy_apps", "can_manage_feedback",
  "can_view_payouts", "can_mark_payouts_paid", "can_view_roster", "can_manage_users",
  "can_delete_users", "can_issue_warnings", "can_view_audit_logs", "can_view_security_logs",
  "can_manage_permissions", "can_manage_site_config",
];

export const PERM_KEYS: string[] = Object.keys(PERM_LABELS);

/**
 * Матрица по умолчанию (если в role_permissions ещё нет строки):
 *   student / officer / instructor — сдача и просмотр своих отчётов;
 *   dc — плюс просмотр/одобрение отчётов и заявок, логи;
 *   commander / assistant_curator — 1…9;
 *   curator — все 10 прав.
 */
export const DEFAULT_MATRIX: Record<string, string[]> = {
  student: ["can_submit_reports", "can_view_own_reports", "can_view_roster", "can_use_exam_trainer"],
  officer: ["can_submit_reports", "can_view_own_reports", "can_view_roster", "can_use_exam_trainer"],
  instructor: ["can_submit_reports", "can_view_own_reports", "can_view_roster", "can_use_exam_trainer", "can_view_payouts"],
  dc: [
    "can_submit_reports", "can_view_own_reports", "can_view_all_reports", "can_review_reports",
    "can_view_academy_apps", "can_review_academy_apps", "can_view_logs", "can_view_audit_logs",
    "can_view_roster", "can_use_exam_trainer", "can_view_payouts",
  ],
  commander: [
    "can_submit_reports", "can_view_own_reports", "can_view_all_reports", "can_review_reports",
    "can_delete_reports", "can_use_exam_trainer", "can_view_academy_apps", "can_review_academy_apps",
    "can_delete_academy_apps", "can_manage_feedback", "can_view_payouts", "can_mark_payouts_paid",
    "can_view_roster", "can_manage_users", "can_delete_users", "can_issue_warnings",
    "can_view_audit_logs", "can_view_security_logs", "can_edit_academy_form", "can_view_logs",
    "can_manage_staff", "can_issue_sanctions",
  ],
  assistant_curator: [
    "can_submit_reports", "can_view_own_reports", "can_view_all_reports", "can_review_reports",
    "can_delete_reports", "can_use_exam_trainer", "can_view_academy_apps", "can_review_academy_apps",
    "can_delete_academy_apps", "can_manage_feedback", "can_view_payouts", "can_mark_payouts_paid",
    "can_view_roster", "can_manage_users", "can_delete_users", "can_issue_warnings",
    "can_view_audit_logs", "can_view_security_logs", "can_edit_academy_form", "can_view_logs",
    "can_manage_staff", "can_issue_sanctions",
  ],
  curator: PERM_KEYS.slice(0),
};

/** Старые персональные доступы (миграция с Firebase-версии). */
export const LEGACY_PERM_KEYS = [
  "approve",
  "edit_reports",
  "create_instructors",
  "build_forms",
  "set_payouts",
  "manage_balance",
];

/** Надстройка: старый флаг включает современные права. */
export const LEGACY_TO_PERM: Record<string, string[]> = {
  approve: ["can_review_reports", "can_view_all_reports", "can_view_academy_apps", "can_review_academy_apps"],
  edit_reports: ["can_view_all_reports"],
  create_instructors: ["can_manage_staff"],
  build_forms: ["can_edit_academy_form"],
};

export type Matrix = Record<string, string[]>;

/** Матрица только из известных должностей и известных прав. */
export function normalizeMatrix(raw: unknown): Matrix {
  const src = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: Matrix = {};
  for (const key of Object.keys(POSITIONS)) {
    if (key === "developer") continue; // у разработчика всегда полный доступ
    const base = DEFAULT_MATRIX[key] || [];
    const stored = Array.isArray(src[key]) ? (src[key] as unknown[]).map(String) : null;
    /* Старая запись в БД без новых ключей → подставляем дефолты для новых прав */
    const list = stored
      ? (NEW_PERM_KEYS.some((perm) => stored.includes(perm))
        ? stored
        : [...stored, ...base.filter((perm) => NEW_PERM_KEYS.includes(perm))])
      : base;
    out[key] = PERM_KEYS.filter((perm) => list.includes(perm));
  }
  return out;
}

export const defaultMatrix = (): Matrix => normalizeMatrix(null);

/**
 * Должность пользователя. `role` в PostgreSQL хранит ключ должности,
 * но старые значения («chief», «instructor») тоже поддерживаются.
 */
export function positionOf(user: Partial<UserRow> | null | undefined): string {
  if (!user) return "";
  const role = String(user.role || "");
  if (POSITIONS[role]) return role;
  if (role === "chief") return "commander";
  if (role === "developer") return "developer";
  const legacy = (user.legacy_permissions || {}) as Record<string, boolean>;
  return legacy.approve ? "commander" : "instructor";
}

export const isDev = (user: Partial<UserRow> | null | undefined): boolean => positionOf(user) === "developer";
export const levelOf = (user: Partial<UserRow> | null | undefined): number => POSITIONS[positionOf(user)]?.level || 0;
export const titleOf = (user: Partial<UserRow> | null | undefined): string => POSITIONS[positionOf(user)]?.title || "—";

/** Действующий набор прав: матрица должности + старые персональные флаги. */
export function permSet(user: Partial<UserRow> | null | undefined, matrix: unknown): Set<string> {
  const set = new Set<string>();
  const pos = positionOf(user);
  if (!pos) return set;
  if (pos === "developer") {
    PERM_KEYS.forEach((key) => set.add(key));
    return set;
  }
  const normalized = normalizeMatrix(matrix);
  (normalized[pos] || []).forEach((key) => set.add(key));
  const legacy = (user?.legacy_permissions || {}) as Record<string, boolean>;
  for (const [oldKey, mapped] of Object.entries(LEGACY_TO_PERM)) {
    if (legacy[oldKey] === true) mapped.forEach((key) => set.add(key));
  }
  return set;
}

export const canPerm = (user: Partial<UserRow> | null | undefined, perm: string, matrix: unknown): boolean =>
  permSet(user, matrix).has(perm);

export const legacyPerm = (user: Partial<UserRow> | null | undefined, name: string): boolean =>
  Boolean(user) && (isDev(user) || (user?.legacy_permissions || {})[name] === true);

/** Полный набор старых флагов (для аккаунта разработчика). */
export const allLegacyPerms = (): Record<string, boolean> =>
  Object.fromEntries(LEGACY_PERM_KEYS.map((key) => [key, true]));

/** Метаданные для вкладки «Права должностей». */
export const positionsMeta = () =>
  Object.entries(POSITIONS).map(([key, meta]) => ({ key, level: meta.level, title: meta.title }));

export const permsMeta = () => PERM_KEYS.map((key) => ({ key, label: PERM_LABELS[key] }));
