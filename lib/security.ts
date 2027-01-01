/**
 * ============================================================
 *  LSPD Center — пароли и сессии (сервер, node:crypto)
 * ============================================================
 *  Пароль: scrypt(salt, 64 байта) → "scrypt$<salt>$<hash>".
 *  Совместимость: "sha256$<salt>$<hash>" и djb2-хэш (перенос аккаунтов
 *  из прежней Firebase-версии).
 *
 *  Сессия: HMAC-SHA256-подписанный токен на 30 дней. Он не зависит от
 *  сторонних сервисов (никакого Firebase Auth), поэтому «ложных вылетов»
 *  из-за истечения idToken больше нет: токен живёт месяц и продлевается
 *  при каждом входе / проверке сессии.
 * ============================================================
 */
import { createHash, createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { supabaseProjectRef } from "./supabaseServer";
import type { UserRow } from "./types";

const scrypt = promisify(scryptCb) as (password: string, salt: string, keylen: number) => Promise<Buffer>;

const SCRYPT_KEYLEN = 64;

/* ---------------------------- Хэши ---------------------------- */

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function hmacHex(secret: string, message: string): string {
  return createHmac("sha256", secret).update(message, "utf8").digest("hex");
}

/** Резервный хэш старых аккаунтов Firebase-версии (djb2). */
function djb2Hex(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) hash = ((hash * 33) ^ value.charCodeAt(i)) >>> 0;
  return "djb2_" + hash.toString(16);
}

/** Новый пароль → строка для колонки users.password. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const hash = await scrypt(String(password), salt, SCRYPT_KEYLEN);
  return `scrypt$${salt}$${hash.toString("hex")}`;
}

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(String(a), "hex");
  const bufB = Buffer.from(String(b), "hex");
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Проверка пароля по сохранённому значению.
 * Поддерживает scrypt$…, sha256$…, djb2$… и «сырой» sha256 без соли.
 */
export async function verifyPassword(stored: string, password: string): Promise<boolean> {
  const raw = String(stored || "");
  const pass = String(password ?? "");
  if (!raw) return false;

  const parts = raw.split("$");
  if (parts[0] === "scrypt" && parts.length === 3) {
    const [, salt, hash] = parts;
    const computed = await scrypt(pass, salt, SCRYPT_KEYLEN);
    return safeEqualHex(computed.toString("hex"), hash);
  }
  if (parts[0] === "sha256" && parts.length === 3) {
    const [, salt, hash] = parts;
    return safeEqualHex(sha256Hex(`${salt}:${pass}`), hash);
  }
  if (parts[0] === "djb2" && parts.length === 3) {
    const [, salt, hash] = parts;
    return djb2Hex(`${salt}:${pass}`) === hash;
  }
  // Плоский sha256 без соли (самый старый вариант).
  if (/^[a-f0-9]{64}$/i.test(raw)) return safeEqualHex(sha256Hex(pass), raw);
  return false;
}


/* --------------------------- Сессии --------------------------- */

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 дней
export const SESSION_COOKIE = "lspd_session";

/**
 * Секрет подписи сессии. Берётся из SESSION_SECRET, а если он не задан —
 * выводится из проекта Supabase: значение стабильно между деплоями,
 * поэтому пользователей не «выкидывает» после релиза.
 */
export function sessionSecret(): string {
  const fromEnv = String(process.env.SESSION_SECRET || "").trim();
  if (fromEnv) return fromEnv;
  return `lspd-session-v1|${supabaseProjectRef() || "lspd-center"}`;
}

export interface SessionPayload {
  uid: string;
  nickname: string;
  login: string;
  role: string;
  /** unix ms */
  exp: number;
}

const b64uEncode = (value: string): string => Buffer.from(value, "utf8").toString("base64url");
const b64uDecode = (value: string): string => Buffer.from(value, "base64url").toString("utf8");

/** Подписанный токен сессии для клиента (по умолчанию 30 дней). */
export function signSession(user: Partial<UserRow>, ttlMs = SESSION_TTL_MS): string {
  const payload: SessionPayload = {
    uid: String(user.id || ""),
    nickname: String(user.nickname || ""),
    login: String(user.login || ""),
    role: String(user.role || ""),
    exp: Date.now() + ttlMs,
  };
  const body = b64uEncode(JSON.stringify(payload));
  return `${body}.${hmacHex(sessionSecret(), `session:${body}`)}`;
}

/** Проверка подписи и срока токена. Возвращает null, если токен недействителен. */
export function readSessionToken(token: unknown): SessionPayload | null {
  const raw = String(token || "").trim();
  if (!raw) return null;
  const [body, mac] = raw.split(".");
  if (!body || !mac) return null;
  const expected = hmacHex(sessionSecret(), `session:${body}`);
  const a = Buffer.from(expected);
  const b = Buffer.from(mac);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(b64uDecode(body)) as SessionPayload;
    if (!payload?.uid) return null;
    if (Number(payload.exp) <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

/** Остаток жизни токена (мс) — для «скользящего» продления. */
export const sessionLeftMs = (payload: SessionPayload | null): number =>
  payload ? Math.max(0, Number(payload.exp) - Date.now()) : 0;

/* -------------------------- Утилиты -------------------------- */

export const isUuid = (value: unknown): boolean =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(value || "").trim());

export const randomToken = (bytes = 16): string => randomBytes(bytes).toString("hex");

/** Код заявки для кандидата (8 символов, без похожих букв). */
export function applicationCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const buf = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i++) out += alphabet[buf[i] % alphabet.length];
  return out;
}
