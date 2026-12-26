// ============================================================
//  LSPD Center — единый серверный шлюз к Firestore (Vercel Edge)
//  Маршрут: POST /api/db  { op, ... }
//  Браузер больше НЕ общается с *.googleapis.com / *.firebaseio.com:
//  клиент шлёт команды сюда, а сервер (где Google всегда доступен)
//  сам ходит в Firestore REST API и проверяет права доступа по сессии.
//  Правила безопасности Firestore (firestore.rules) открыты для REST,
//  ВЕСЬ контроль ролей — внутри этого файла.
// ============================================================
export const config = { runtime: "edge" };

import { firebaseConfig } from "../firebase-config.js";

const PROJECT = firebaseConfig.projectId;
const API_KEY = firebaseConfig.apiKey;
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;

const CORS = { "access-control-allow-origin": "*", "access-control-max-age": "86400" };
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { ...CORS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});
const okRes = data => json({ ok: true, data });
const errRes = (code, message, status = 400) => json({ ok: false, code, message }, status);
const deny = (message = "Недостаточно прав для этого действия.") => errRes("permission-denied", message, 403);

/* ---------- Конвертация типов Firestore <-> плоский JSON ---------- */
const fromFields = f => {
  const out = {};
  for (const k of Object.keys(f || {})) out[k] = toPlain(f[k]);
  return out;
};
function toPlain(field) {
  if (!field) return null;
  const [type, val] = Object.entries(field)[0];
  switch (type) {
    case "nullValue": return null;
    case "booleanValue": return val;
    case "integerValue":
    case "doubleValue": return Number(val);
    case "stringValue": return val;
    case "timestampValue": return val;
    case "mapValue": return fromFields(val.fields || {});
    case "arrayValue": return (val.values || []).map(toPlain);
    default: return val ?? null;
  }
}
function toTyped(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toTyped) } };
  if (typeof v === "object") return { mapValue: { fields: toFields(v) } };
  return { stringValue: String(v) };
}
const toFields = obj => { const f = {}; for (const k of Object.keys(obj || {})) f[k] = toTyped(obj[k]); return f; };
// document { name, fields } -> { id, ...plain }
const docToPlain = d => {
  const name = String(d.name || "");
  const id = name.split("/documents/")[1]?.split("/").pop() || ""; // последний сегмент = id документа
  return { id, ...fromFields(d.fields || {}) };
};

/* ---------- Низкоуровневые вызовы Firestore REST (с таймаутом) ---------- */
async function fsFetch(url, init, timeoutMs = 10000) {
  return Promise.race([
    fetch(url, init),
    new Promise((_, rej) => setTimeout(() =>
      rej(Object.assign(new Error("Firestore upstream timeout"), { code: "unavailable" })), timeoutMs)),
  ]);
}
const fsUrl = (path, extra = "") => `${BASE}/${path}?key=${API_KEY}${extra}`;

async function fsGet(path) {
  const r = await fsFetch(fsUrl(path), { method: "GET" });
  if (r.status === 404) return null;
  if (!r.ok) throw Object.assign(new Error("Firestore " + r.status), { code: grpcCode(r.status) });
  return docToPlain(await r.json());
}
async function fsPatch(path, fields, extra = "") { // set/overwrite (создаёт документ при отсутствии)
  const r = await fsFetch(fsUrl(path, extra), {
    method: "PATCH", headers: { "content-type": "application/json" },
    body: JSON.stringify({ fields: toFields(fields) }),
  });
  if (!r.ok) throw Object.assign(new Error("Firestore " + r.status), { code: grpcCode(r.status) });
  return docToPlain(await r.json());
}
async function fsAdd(col, fields) { // авто-ID
  const r = await fsFetch(fsUrl(col), {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ fields: toFields(fields) }),
  });
  if (!r.ok) throw Object.assign(new Error("Firestore " + r.status), { code: grpcCode(r.status) });
  return docToPlain(await r.json());
}
async function fsDelete(path) {
  const r = await fsFetch(fsUrl(path), { method: "DELETE" });
  if (!r.ok && r.status !== 404) throw Object.assign(new Error("Firestore " + r.status), { code: grpcCode(r.status) });
  return true;
}
async function listAll(col, maxPages = 20) {
  const out = [];
  let token = "";
  for (let i = 0; i < maxPages; i++) {
    const extra = `&pageSize=300${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`;
    const r = await fsFetch(fsUrl(col, extra), { method: "GET" });
    if (r.status === 404) break;
    if (!r.ok) throw Object.assign(new Error("Firestore " + r.status), { code: grpcCode(r.status) });
    const j = await r.json();
    out.push(...(j.documents || []).map(docToPlain));
    if (!j.nextPageToken) break;
    token = j.nextPageToken;
  }
  return out;
}
const grpcCode = st => ({ 400: "invalid-argument", 401: "unauthenticated", 403: "permission-denied",
  404: "not-found", 409: "aborted", 429: "resource-exhausted", 500: "internal",
  503: "unavailable", 504: "deadline-exceeded" }[st] || "internal");

/* ---------- Сессия и права (вместо request.auth) ---------- */
/* Клиент присылает свой идентификатор устройства (x-sid). Сервер по коллекции
   uids/{sid} определяет, чей это профиль, и проверяет роли/доступы сам. */
const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;
async function getSession(request, bodySid = "") {
  const sid = String(request.headers.get("x-sid") || bodySid || "");
  const res = { sid: SID_RE.test(sid) ? sid : "" };
  if (!res.sid) return res;
  const bind = await fsGet(`uids/${res.sid}`).catch(() => null);
  const userId = bind?.userId || "";
  if (!userId) return res;
  res.userId = userId;
  res.profile = await fsGet(`users/${userId}`).catch(() => null);
  return res;
}
const can = (p, perm) => !!p && (p.role === "developer" || p?.perms?.[perm] === true);
const isDev = p => p?.role === "developer";
const isInst = p => p?.role === "instructor";

/* ---------- Хэширование пароля (как в клиенте раньше, только на сервере) ---------- */
async function sha256Hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function djb2Hex(s) { // резерв для старых аккаунтов (небезопасный контекст раньше)
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return "djb2_" + h.toString(16);
}
const normLogin = s => String(s ?? "").toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ").trim();

/* ---------- Коллекции и операции ---------- */
const READ_COLS = new Set(["users", "reports", "balances", "history", "form", "payouts", "integrations"]);
const WRITE_COLS = new Set(["users", "reports", "balances", "history", "form", "payouts", "integrations"]);

/* Проверки прав на запись по коллекции (зеркало прежних firestore.rules) */
async function assertWrite(se, col, id, data, isCreate) {
  const p = se.profile;
  const me = se.userId || "";
  if (col === "uids" || col === "setup") return deny("Эта коллекция управляется сервером.");
  if (!WRITE_COLS.has(col)) return errRes("invalid-argument", "Неизвестная коллекция: " + col);

  if (col === "users") {
    if (isCreate) {
      if (isDev(p)) return null;
      // Руководство с доступом create_instructors: только инструкторов и руководство
      if (can(p, "create_instructors") && !isInst(p) && ["instructor", "chief"].includes(data.role)) return null;
      return deny("Создавать аккаунты может только руководство или разработчик.");
    }
    if (!isDev(p)) return deny("Изменять аккаунты может только разработчик.");
    return null;
  }
  if (col === "form") return can(p, "build_forms") ? null : deny("Нет доступа к конструктору форм.");
  if (col === "payouts") return can(p, "set_payouts") ? null : deny("Нет доступа к настройке выплат.");
  if (col === "integrations") return isDev(p) ? null : deny("Только разработчик.");
  if (col === "balances") return (can(p, "manage_balance") || can(p, "approve")) ? null : deny("Нет доступа к балансам.");
  if (col === "history") {
    if (!isCreate) return deny("Журнал операций изменять нельзя.");
    return (can(p, "manage_balance") || can(p, "approve")) ? null : deny("Нет доступа к журналу.");
  }
  if (col === "reports") {
    const own = data?.instructorId === me || id && (await fsGet(`reports/${id}`).catch(() => null))?.instructorId === me;
    if (isCreate) {
      // Создавать отчёт можно только от своего имени и только в статусе «на рассмотрении»
      if (data?.instructorId !== me) return deny("Отчёт можно отправить только от своего имени.");
      if (data?.status !== "pending") return deny("Новый отчёт должен иметь статус «на рассмотрении».");
      return null;
    }
    // Инструктор не может изменять собственные отчёты (руководство и разработчик — могут)
    if (isInst(p) && own) return deny("Инструктор не может изменять свой отчёт.");
    if (can(p, "edit_reports")) return null;
    if (can(p, "approve")) {
      const cur = await fsGet(`reports/${id}`).catch(() => null);
      if (cur?.status === "pending") return null;
      return deny("Одобрять можно только отчёты «на рассмотрении».");
    }
    return deny("Недостаточно прав для изменения отчёта.");
  }
  return deny();
}

/* ---------- Бизнес-операции ---------- */
async function opLogin(se, body) {
  const login = String(body.login || "").trim();
  const pass = String(body.pass ?? "").trim();
  if (!login || !pass) return errRes("WRONG_CREDS", "Неверный логин или пароль.");
  const users = await listAll("users");
  let user = users.find(u => String(u.login || "") === login || String(u.email || "") === login);
  if (!user) user = users.find(u => normLogin(u.login || u.email) === normLogin(login));
  if (!user) return errRes("WRONG_CREDS", "Неверный логин или пароль.");
  const s = user.salt || "";
  const h1 = await sha256Hex(`${s}:${pass}`);
  const h2 = await sha256Hex(`${s}:${String(body.pass)}`); // совместимость: пароль без обрезки
  const h3 = djb2Hex(`${s}:${pass}`);
  if (user.passHash !== h1 && user.passHash !== h2 && user.passHash !== h3) {
    return errRes("WRONG_CREDS", "Неверный логин или пароль.");
  }
  // Связываем текущее устройство с профилем (аналог прежней анонимной сессии)
  if (se.sid) await fsPatch(`uids/${se.sid}`, { userId: user.id });
  const { passHash, salt, ...safe } = user;
  return okRes(safe);
}

async function opRegisterDev(se, body) {
  const users = await listAll("users");
  if (users.length > 0) return errRes("permission-denied", "Инициализация уже выполнена.", 403);
  const status = await fsGet("setup/status").catch(() => null);
  if (status?.initialized) return errRes("permission-denied", "Инициализация уже выполнена.", 403);
  const login = String(body.login || "").trim();
  const pass = String(body.pass ?? "").trim();
  const name = String(body.name || "").trim();
  const rank = String(body.rank || "Developer").trim() || "Developer";
  if (!login || pass.length < 6 || !name) return errRes("invalid-argument", "Заполните все поля (пароль мин. 6 символов).");
  const salt = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
  const perms = { approve: true, edit_reports: true, create_instructors: true, build_forms: true, set_payouts: true, manage_balance: true };
  const created = await fsAdd("users", { login, salt, passHash: await sha256Hex(`${salt}:${pass}`), name, rank, email: login, role: "developer", perms });
  if (se.sid) await fsPatch(`uids/${se.sid}`, { userId: created.id });
  await fsPatch("setup/status", { initialized: true, developer: created.id });
  const { passHash, salt: _s, ...safe } = created;
  return okRes(safe);
}

const opSetupStatus = async () => {
  const users = await listAll("users");
  return okRes({ done: users.length > 0 });
};

/* Одобрение/отклонение отчёта + выплата (замена runTransaction; гонки некритичны для кейса) */
async function opReview(se, body) {
  const p = se.profile;
  const me = se.userId || "";
  if (!can(p, "approve")) return deny("Нет права одобрять отчёты.");
  const r = await fsGet(`reports/${body.id}`).catch(() => null);
  if (!r) return errRes("not-found", "Отчёт не найден.", 404);
  if (isInst(p) && r.instructorId === me) return deny("Инструктор не может проверять свой отчёт.");
  if (r.status !== "pending") return errRes("failed-precondition", "Отчёт уже обработан.");
  const approve = !!body.approve;
  const patch = { status: approve ? "approved" : "rejected", comment: String(body.comment || ""), reviewedBy: p.name || "", reviewedAt: Date.now() };
  await fsPatch(`reports/${body.id}`, patch);
  if (approve && body.paid > 0) {
    const b = await fsGet(`balances/${r.instructorId}`).catch(() => null);
    const current = b?.amount || 0;
    await fsPatch(`balances/${r.instructorId}`, { amount: current + body.paid });
    await fsAdd("history", { userId: r.instructorId, userName: r.instructorName || "", amount: body.paid, type: "accrual",
      reason: `Одобрен отчёт #${String(body.id).slice(0, 5).toUpperCase()}`, at: Date.now(), by: p.name || "" });
  }
  return okRes(true);
}

/* Списание с баланса */
async function opDeduct(se, body) {
  const p = se.profile;
  if (!can(p, "manage_balance") && !can(p, "approve")) return deny("Нет права списывать с баланса.");
  const amount = Math.floor(+body.amount || 0);
  if (amount <= 0) return errRes("invalid-argument", "Сумма списания должна быть положительной.");
  const b = await fsGet(`balances/${body.userId}`).catch(() => null);
  const current = b?.amount || 0;
  await fsPatch(`balances/${body.userId}`, { amount: current - amount });
  await fsAdd("history", { userId: body.userId, userName: String(body.userName || ""), amount: -amount, type: "deduct",
    reason: String(body.reason || ""), at: Date.now(), by: p.name || "" });
  return okRes(true);
}

/* Список с серверной фильтрацией по правам (замена where в правилах) */
async function opList(se, body) {
  const col = String(body.col || "");
  if (!READ_COLS.has(col)) return errRes("invalid-argument", "Коллекция недоступна: " + col);
  let rows = await listAll(col);
  // Отчёты: без права approve/edit_reports — только свои (по instructorId)
  if (col === "reports" && !can(se.profile, "approve") && !can(se.profile, "edit_reports")) {
    const me = se.userId || "";
    rows = rows.filter(r => r.instructorId === me);
  }
  // Серверная фильтрация (только равенство, как раньше where)
  for (const w of body.where || []) {
    const f = String(w.field || "");
    rows = rows.filter(r => String(r[f] ?? "") === String(w.value ?? ""));
  }
  if (body.sort?.field) {
    const { field, desc } = body.sort;
    rows.sort((a, b) => desc ? (b[field] || 0) - (a[field] || 0) : (a[field] || 0) - (b[field] || 0));
  }
  if (body.limit) rows = rows.slice(0, +body.limit || rows.length);
  return okRes(rows);
}

/* ---------- CRUD с проверкой прав ---------- */
async function opSet(se, body) { // создать/перезаписать документ (merge — объединение с существующим)
  const col = String(body.col || ""), id = String(body.id || ""), data = body.data || {};
  const isCreate = (await fsGet(`${col}/${id}`).catch(() => null)) === null;
  const denied = await assertWrite(se, col, id, data, isCreate);
  if (denied) return denied;
  let fields = data;
  if (col === "users" && isCreate) {
    // Пароль присылается открыто по HTTPS — сервер сам солит и хэширует
    const pass = String(data.pass ?? "");
    if (pass.length < 6) return errRes("invalid-argument", "Пароль минимум 6 символов.");
    const salt = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
    fields = { ...data, salt, passHash: await sha256Hex(`${salt}:${pass}`) };
    delete fields.pass;
    if (fields.role === "developer" && !isDev(se.profile)) return deny("Создать разработчика может только разработчик.");
    const users = await listAll("users");
    if (users.some(u => normLogin(u.login || u.email) === normLogin(fields.login || fields.email))) {
      return errRes("already-exists", "Такой логин уже занят.");
    }
  }
  if (body.merge && !isCreate) {
    const cur = await fsGet(`${col}/${id}`).catch(() => null) || {};
    fields = { ...cur, ...fields };
  }
  await fsPatch(`${col}/${id}`, fields);
  return okRes(true);
}
async function opAdd(se, body) {
  const col = String(body.col || ""), data = body.data || {};
  const denied = await assertWrite(se, col, "", data, true);
  if (denied) return denied;
  const created = await fsAdd(col, data);
  return okRes({ id: created.id });
}
async function opUpdate(se, body) { // частичное обновление
  const col = String(body.col || ""), id = String(body.id || ""), data = body.data || {};
  const cur = await fsGet(`${col}/${id}`).catch(() => null);
  if (!cur) return errRes("not-found", "Документ не найден.", 404);
  const denied = await assertWrite(se, col, id, data, false);
  if (denied) return denied;
  await fsPatch(`${col}/${id}`, { ...cur, ...data });
  return okRes(true);
}
async function opDelete(se, body) {
  const col = String(body.col || ""), id = String(body.id || "");
  if (col === "users") {
    const p = se.profile, me = se.userId || "";
    const target = await fsGet(`users/${id}`).catch(() => null);
    if (!target) return errRes("not-found", "Аккаунт не найден.", 404);
    if (target.role === "developer") return deny("Нельзя удалить аккаунт разработчика.");
    if (id === me) return deny("Нельзя удалить свой аккаунт.");
    if (!(isDev(p) || (can(p, "create_instructors") && !isInst(p)))) return deny("Недостаточно прав.");
    await fsDelete(`users/${id}`);
    return okRes(true);
  }
  const denied = await assertWrite(se, col, id, null, false);
  if (denied) return denied;
  await fsDelete(`${col}/${id}`);
  return okRes(true);
}
async function opGet(se, body) {
  const col = String(body.col || ""), id = String(body.id || "");
  if (!READ_COLS.has(col)) return errRes("invalid-argument", "Коллекция недоступна: " + col);
  const doc = await fsGet(`${col}/${id}`).catch(() => null);
  // Отчёты: чужие — только с правом approve/edit_reports
  if (col === "reports" && doc && !can(se.profile, "approve") && !can(se.profile, "edit_reports")
    && doc.instructorId !== (se.userId || "")) return deny();
  return okRes(doc);
}

/* ---------- Точка входа ---------- */
const OPS = {
  login: opLogin, registerDev: opRegisterDev, setupStatus: opSetupStatus,
  list: opList, get: opGet, set: opSet, add: opAdd, update: opUpdate, delete: opDelete,
  review: opReview, deduct: opDeduct,
};

export default async function handler(request) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: {
      ...CORS,
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "content-type, x-sid",
      vary: "Origin",
    } });
  }
  if (request.method !== "POST") return errRes("invalid-argument", "Только POST", 405);
  const body = await request.json().catch(() => null);
  if (!body || typeof body.op !== "string") return errRes("invalid-argument", "Пустой или некорректный запрос");
  const se = await getSession(request, body.sid);
  // login и registerDev работают без сессии; остальным нужна связка uids/{sid} -> профиль
  if (body.op !== "login" && body.op !== "registerDev" && body.op !== "setupStatus" && !se.profile) {
    return errRes("unauthenticated", "Сессия не найдена. Войдите заново.", 401);
  }
  const fn = OPS[body.op];
  if (!fn) return errRes("invalid-argument", "Неизвестная операция: " + body.op);
  try {
    return await fn(se, body);
  } catch (ex) {
    const code = String(ex?.code || "internal");
    console.error("/api/db error:", body.op, ex);
    const msgMap = {
      "unavailable": "База временно недоступна (холодный старт сервера). Попробуйте ещё раз.",
      "deadline-exceeded": "Сервер долго отвечает. Проверьте интернет или VPN и попробуйте снова.",
      "network-request-failed": "Сбой соединения с базой. Проверьте интернет.",
      "resource-exhausted": "Слишком много запросов. Подождите немного.",
      "permission-denied": "База отклонила запрос (permission-denied). Сообщите разработчику.",
    };
    return errRes(code, msgMap[code] || ex?.message || "Ошибка обращения к базе.", 502);
  }
}



