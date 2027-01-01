/**
 * ============================================================
 *  LSPD Center — нормализация и валидация строк
 * ============================================================
 *  Единые правила для всего проекта:
 *    nickname — игровой ник «Имя_Фамилия» (Иван_Петров)
 *    login    — 3–32 символа: латиница, цифры, точка, дефис, подчёркивание
 * ============================================================
 */

export const NICK_STRICT = /^[A-Za-zА-Яа-яЁё]{2,20}[_ ][A-Za-zА-Яа-яЁё]{2,20}$/;
export const LOGIN_STRICT = /^[A-Za-z0-9._-]{3,32}$/;

export const trimStr = (value: unknown, max = 160): string => String(value ?? "").trim().slice(0, max);

/** Ник всегда в формате Имя_Фамилия (пробелы → подчёркивания). */
export const normNick = (value: unknown): string => trimStr(value, 41).replace(/\s+/g, "_");
export const normLoginIn = (value: unknown): string => trimStr(value, 32).toLowerCase();

export const isNick = (value: unknown): boolean => NICK_STRICT.test(String(value ?? "").trim());
export const isLogin = (value: unknown): boolean => LOGIN_STRICT.test(String(value ?? "").trim());

/** «Иван_Петров» → «Иван Петров» (для отображения). */
export const readableName = (nickname: unknown): string => String(nickname || "").replace(/_/g, " ").trim();

/** Ник в нижнем регистре — ключ поиска заявок и блокировки дублей. */
export const nickKey = (nickname: unknown): string => String(nickname || "").trim().toLowerCase();
