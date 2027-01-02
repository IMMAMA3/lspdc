/**
 * ============================================================
 *  LSPD Center — представление данных для клиента
 * ============================================================
 *  Строки PostgreSQL → объекты, которые ожидает UI (app.js / landing.js).
 *  Пароли и соли наружу не уходят никогда.
 * ============================================================
 */
import {
  allLegacyPerms,
  LEGACY_PERM_KEYS,
  levelOf,
  normalizeMatrix,
  permSet,
  positionOf,
  POSITIONS,
  titleOf,
  type Matrix,
} from "./rbac";
import { readableName } from "./text";
import type { ApplicationRow, BalanceRow, HistoryRow, NotificationRow, ReportRow, UserRow } from "./types";

export const msOf = (value: unknown): number => {
  const time = Date.parse(String(value || ""));
  return Number.isFinite(time) ? time : 0;
};

/** Направления приёма: ключ → подписи для интерфейса. */
export const APP_LABELS: Record<string, { label: string; fullLabel: string }> = {
  academy: { label: "Академия", fullLabel: "Полицейская Академия" },
  contract: { label: "Контракт", fullLabel: "Контрактная служба" },
};

/** Сотрудник для списков (без password). */
export function publicUser(row: Partial<UserRow> | null | undefined): any {
  if (!row) return null;
  const position = positionOf(row);
  const nickname = String(row.nickname || row.login || "");
  const developer = position === "developer";
  return {
    id: row.id,
    nickname,
    name: readableName(nickname),
    login: row.login || "",
    email: row.login || "",
    position,
    positionLevel: levelOf(row),
    positionTitle: titleOf(row),
    rank: titleOf(row),
    role: developer ? "developer" : levelOf(row) >= 5 ? "chief" : "instructor",
    perms: developer ? allLegacyPerms() : row.legacy_permissions || {},
    positionUpdatedAt: 0,
    positionUpdatedBy: "",
    /* Дисциплинарные взыскания: компактные счётчики для таблиц и модалок */
    warningsCount: Math.max(0, Number(row.warnings_count) || 0),
    reprimandsCount: Math.max(0, Number(row.reprimands_count) || 0),
    warningsLocked: row.warnings_locked === true,
    createdAt: msOf(row.created_at),
  };
}

/**
 * Сотрудник для публичного раздела «Состав отдела».
 * СТРОГО только id, nickname, role и created_at: ни логина, ни пароля,
 * ни хэшей, ни legacy-прав, ни прочих служебных полей наружу не уходит.
 * Функция — единственный источник данных для серии `roster`.
 */
export function rosterUser(row: Partial<UserRow> | null | undefined): any {
  if (!row) return null;
  const position = positionOf(row);
  return {
    id: String(row.id || ""),
    nickname: String(row.nickname || ""),
    role: POSITIONS[position] ? position : "",
    created_at: row.created_at || "",
    /* Взыскания: только счётчики, без служебных полей (логин/пароль) */
    warningsCount: Math.max(0, Number(row.warnings_count) || 0),
    reprimandsCount: Math.max(0, Number(row.reprimands_count) || 0),
    warningsLocked: row.warnings_locked === true,
  };
}

/** Полный профиль после входа: должность, права и актуальная матрица. */
export function profileView(row: UserRow, matrix: Matrix): any {
  const base = publicUser(row);
  const position = positionOf(row);
  return {
    ...base,
    position,
    positionLevel: levelOf(row),
    positionTitle: titleOf(row),
    permsList: [...permSet(row, matrix)],
    legacyPerms: LEGACY_PERM_KEYS.filter((key) => (row.legacy_permissions || {})[key] === true),
    matrix: normalizeMatrix(matrix),
  };
}

/** Отчёт инструктора (плоский формат, ожидаемый таблицами кабинета). */
export function reportView(row: ReportRow): any {
  const content = (row.content || {}) as Record<string, any>;
  const authorId = row.author_id || "";
  const nickname = row.author_nickname || "";
  return {
    id: row.id,
    instructorId: authorId,
    instructorName: nickname,
    userId: authorId,
    uid: authorId,
    authorId,
    login: "",
    nick: nickname,
    author: nickname,
    instructor: nickname,
    type: row.type || "exam",
    answers: content.answers && typeof content.answers === "object" ? content.answers : {},
    formSnapshot: Array.isArray(content.formSnapshot) ? content.formSnapshot : [],
    status: row.status || "pending",
    submittedAt: msOf(row.created_at),
    reviewedAt: row.reviewed_at ? msOf(row.reviewed_at) : null,
    reviewedBy: row.reviewer_nickname || null,
    comment: row.review_comment || "",
    paid: Number(row.payout) || 0,
    paidOut: row.paid_out === true,
  };
}

/** Заявка (Академия / Контракт). */
export function applicationView(row: ApplicationRow): any {
  const kind = String(row.app_type || "academy");
  const labels = APP_LABELS[kind] || APP_LABELS.academy;
  return {
    id: row.id,
    nick: row.nickname,
    nameNorm: row.nickname_norm,
    level: Number(row.level) || 0,
    kind,
    kindRu: labels.label,
    kindLabel: labels.label,
    kindFullRu: labels.fullLabel,
    answers: row.answers && typeof row.answers === "object" ? row.answers : {},
    formSnapshot: Array.isArray(row.form_snapshot) ? row.form_snapshot : [],
    status: row.status || "pending",
    comment: row.review_comment || "",
    reviewedBy: row.reviewer_nickname || "",
    reviewedAt: row.reviewed_at ? msOf(row.reviewed_at) : 0,
    createdAt: msOf(row.created_at),
    code: row.code || "",
    ipHash: row.ip_hash || "",
  };
}

export const balanceView = (row: BalanceRow): any => ({
  id: row.user_id,
  amount: Number(row.amount) || 0,
});

export const historyView = (row: HistoryRow): any => ({
  id: row.id,
  userId: row.user_id || "",
  userName: row.user_name || "",
  amount: Number(row.amount) || 0,
  type: row.type || "",
  reason: row.reason || "",
  at: msOf(row.at),
  by: row.by || "",
});

export const STATUS_RU: Record<string, string> = {
  pending: "На рассмотрении",
  approved: "Одобрено",
  rejected: "Отклонено",
};

/**
 * Уведомление сотрудника (колокольчик в шапке /ptd).
 * Клиенту отдаётся только текст, тип, флаг прочтения и время.
 */
export function notificationView(row: NotificationRow): any {
  if (!row) return null;
  return {
    id: row.id,
    message: String(row.message || ""),
    type: row.type || "info",
    isRead: row.is_read === true,
    createdAt: msOf(row.created_at),
  };
}
