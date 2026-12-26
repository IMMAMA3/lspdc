// ============================================================
//  LSPD Center — единый серверный шлюз к Firestore (Vercel Edge)
//  Маршрут: POST /api/db  { op, ..., auth }
//
//  Браузер НЕ обращается к *.googleapis.com / *.firebaseio.com — только
//  к этому эндпоинту. Сервер действует ОТ ИМЕНИ анонимной сессии
//  пользователя (Firebase Auth REST API), поэтому строгие правила
//  firestore.rules (request.auth != null, привязка uids/{uid} -> userId)
//  работают без ослабления: myUserId()/myProfile() видят настоящий
//  профиль, а каждая операция дополнительно проверяется здесь.
// ============================================================
export const config = { runtime: "edge" };

import { firebaseConfig } from "../firebase-config.js";

const PROJECT = firebaseConfig.projectId;
const API_KEY = firebaseConfig.apiKey;
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const IDP_SIGNUP = "https://identitytoolkit.googleapis.com/v1/accounts:signUp";
const IDP_TOKEN = "https://securetoken.googleapis.com/v1/token";

const CORS = { "access-control-allow-origin": "*", "access-control-max-age": "86400" };
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { ...CORS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});
const okRes = data => ({ ok: true, data });
const errRes = (code, message, status = 400) => ({ ok: false, code, message, status });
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
// document { name, fields } -> { id, ...plain } (id = последний сегмент пути)
const docToPlain = d => {
  const name = String(d.name || "");
  const id = name.split("/documents/")[1]?.split("/").pop() || "";
  return { id, ...fromFields(d.fields || {}) };
};

const grpcCode = st => ({ 400: "invalid-argument", 401: "unauthenticated", 403: "permission-denied",
  404: "not-found", 409: "aborted", 429: "resource-exhausted", 500: "internal",
  503: "unavailable", 504: "deadline-exceeded" }[st] || "internal");

async function fsFetch(url, init, timeoutMs = 10000) {
  return Promise.race([
    fetch(url, init),
    new Promise((_, rej) => setTimeout(() =>
      rej(Object.assign(new Error("Firestore upstream timeout"), { code: "unavailable" })), timeoutMs)),
  ]);
}

/* ---------- Firebase Auth REST: анонимная сессия вместо клиентского SDK ---------- */
const b64 = s => atob(String(s).replace(/-/g, "+").replace(/_/g, "/"));
const jwtPayload = t => { try { return JSON.parse(b64(String(t).split(".")[1])) || {}; } catch { return {}; } };

// Официальный REST-метод signInAnonymously: создаёт анонимную учётку → idToken/localId
async function anonSignUp() {
  const r = await fetch(`${IDP_SIGNUP}?key=${API_KEY}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  if (!r.ok) throw Object.assign(new Error("Firebase Auth недоступен (" + r.status + ")"), { code: "unauthenticated" });
  const j = await r.json();
  if (!j.idToken || !j.localId) throw Object.assign(new Error("Auth: токен не получен"), { code: "unauthenticated" });
  return { idToken: j.idToken, refreshToken: j.refreshToken || "", localId: j.localId };
}

// Обновление протухшего idToken (та же анонимная учётка — привязка uids сохраняется)
async function refreshSession(refreshToken) {
  const r = await fetch(`${IDP_TOKEN}?key=${API_KEY}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken }) });
  if (!r.ok) throw Object.assign(new Error("Не удалось обновить сессию (" + r.status + ")"), { code: "unauthenticated" });
  const j = await r.json();
  if (!j.id_token || !j.user_id) throw Object.assign(new Error("Auth: токен не обновлён"), { code: "unauthenticated" });
  return { idToken: j.id_token, refreshToken: j.refresh_token || refreshToken, localId: j.user_id };
}

/* Токен клиента → валидная сессия: без изменений / refresh / новая signUp */
async function ensureAuth(body) {
  const c = body.auth || {};
  const exp = c.idToken ? (jwtPayload(c.idToken).exp || 0) : 0;
  if (c.idToken && c.refreshToken && exp - 30 > Date.now() / 1000) {
    const localId = jwtPayload(c.idToken).user_id || c.localId || "";
    if (localId) return { auth: { idToken: c.idToken, refreshToken: c.refreshToken, localId, renewed: false } };
  }
  if (c.refreshToken) {
    try { return { auth: { ...(await refreshSession(c.refreshToken)), renewed: true } }; } catch { /* создадим новую */ }
  }
  return { auth: { ...(await anonSignUp()), renewed: true } };
}

/* ---------- Firestore REST от имени сессии (Authorization: Bearer idToken) ---------- */
function makeDb(auth) {
  async function call(url, init, retried = false) {
    const r = await fsFetch(url, { ...init, headers: { ...(init?.headers || {}), authorization: `Bearer ${auth.idToken}` } });
    // Протухший токен — один авто-ретрай после refresh (та же учётка, привязка uids сохраняется)
    if (r.status === 401 && !retried && auth.refreshToken) {
      try {
        const f = await refreshSession(auth.refreshToken);
        Object.assign(auth, f, { renewed: true });
        return call(url, init, true);
      } catch { /* отдаём исходный ответ */ }
    }
    return r;
  }
  const path = (p, extra = "") => `${BASE}/${p}?key=${API_KEY}${extra}`;
  const mustJson = async (r, what) => {
    if (!r.ok) throw Object.assign(new Error(`${what} ${r.status}`), { code: grpcCode(r.status) });
    return r.json();
  };
  return {
    localId: auth.localId,
    async get(p) {
      const r = await call(path(p), { method: "GET" });
      if (r.status === 404) return null;
      return docToPlain(await mustJson(r, "Firestore"));
    },
    async patch(p, fields) {
      const r = await call(path(p), { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ fields: toFields(fields) }) });
      return docToPlain(await mustJson(r, "Firestore"));
    },
    async add(col, fields) {
      const r = await call(path(col), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fields: toFields(fields) }) });
      return docToPlain(await mustJson(r, "Firestore"));
    },
    async del(p) {
      const r = await call(path(p), { method: "DELETE" });
      if (!r.ok && r.status !== 404) throw Object.assign(new Error("Firestore " + r.status), { code: grpcCode(r.status) });
      return true;
    },
    async listAll(col, maxPages = 20) {
      const out = []; let token = "";
      for (let i = 0; i < maxPages; i++) {
        const extra = `&pageSize=300${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`;
        const r = await call(path(col, extra), { method: "GET" });
        if (r.status === 404) break;
        const j = await mustJson(r, "Firestore");
        out.push(...(j.documents || []).map(docToPlain));
        if (!j.nextPageToken) break;
        token = j.nextPageToken;
      }
      return out;
    },
    /* Запрос с фильтром равенства: обязателен для «своих отчётов» — правила
       разрешают инструктору читать только resource.data.instructorId == myUserId() */
    async runQuery(col, filters, limit = 500) {
      const ff = f => ({ fieldFilter: { field: { fieldPath: f.field }, op: "EQUAL", value: toTyped(f.value) } });
      const where = filters.length === 1 ? ff(filters[0])
        : filters.length ? { compositeFilter: { op: "AND", filters: filters.map(ff) } } : null;
      const r = await call(`${BASE}:runQuery?key=${API_KEY}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ structuredQuery: { from: [{ collectionId: col, allDescendants: false }], ...(where ? { where } : {}), limit } }),
      });
      const j = await mustJson(r, "Firestore");
      return (Array.isArray(j) ? j : []).filter(e => e.document).map(e => docToPlain(e.document));
    },
    /* Связка сессии с профилем: uids/{localId} = { userId } (правила: auth.uid == localId) */
    async bind(userId) { await this.patch(`uids/${auth.localId}`, { userId }); },
  };
}

/* Сессия = привязка uids/{localId} -> userId -> профиль (как в правилах) */
async function getSession(db) {
  const bind = await db.get(`uids/${db.localId}`).catch(() => null);
  const userId = bind?.userId || "";
  if (!userId) return { userId: "", profile: null };
  const profile = await db.get(`users/${userId}`).catch(() => null);
  return { userId, profile };
}

const can = (p, perm) => !!p && (p.role === "developer" || p?.perms?.[perm] === true);
const isDev = p => p?.role === "developer";
const isInst = p => p?.role === "instructor";
const normLogin = s => String(s ?? "").toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ").trim();
async function sha256Hex(s) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}
function djb2Hex(s) { // резерв для старых аккаунтов
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return "djb2_" + h.toString(16);
}

const READ_COLS = new Set(["users", "reports", "balances", "history", "form", "payouts", "integrations"]);
const WRITE_COLS = new Set(["users", "reports", "balances", "history", "form", "payouts", "integrations"]);

/* ---------- Бизнес-операции ---------- */
async function opLogin(se, db, body) {
  const login = String(body.login || "").trim();
  const pass = String(body.pass ?? "").trim();
  if (!login || !pass) return errRes("WRONG_CREDS", "Неверный логин или пароль.");
  const users = await db.listAll("users");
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
  // Обязательно: uids/{localId} = { userId } — без этого myUserId() в правилах вернёт null
  await db.bind(user.id);
  const { passHash, salt, ...safe } = user;
  return okRes(safe);
}

async function opRegisterDev(se, db, body) {
  const users = await db.listAll("users");
  if (users.length > 0) return errRes("permission-denied", "Инициализация уже выполнена.", 403);
  const status = await db.get("setup/status").catch(() => null);
  if (status?.initialized) return errRes("permission-denied", "Инициализация уже выполнена.", 403);
  const login = String(body.login || "").trim();
  const pass = String(body.pass ?? "").trim();
  const name = String(body.name || "").trim();
  const rank = String(body.rank || "Developer").trim() || "Developer";
  if (!login || pass.length < 6 || !name) return errRes("invalid-argument", "Заполните все поля (пароль мин. 6 символов).");
  const salt = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
  const perms = { approve: true, edit_reports: true, create_instructors: true, build_forms: true, set_payouts: true, manage_balance: true };
  // ID аккаунта = localId анонимной сессии: правило саморегистрации требует
  // request.auth.uid == users/{uid}, а setup/status.developer == request.auth.uid
  const created = await db.patch(`users/${db.localId}`, { login, salt, passHash: await sha256Hex(`${salt}:${pass}`), name, rank, email: login, role: "developer", perms });
  await db.bind(created.id);
  await db.patch("setup/status", { initialized: true, developer: created.id });
  const { passHash, salt: _s, ...safe } = created;
  return okRes(safe);
}

const opSetupStatus = async (se, db) => {
  const users = await db.listAll("users");
  return okRes({ done: users.length > 0 });
};

/* Одобрение/отклонение отчёта + выплата (замена runTransaction; гонки некритичны для кейса) */
async function opReview(se, db, body) {
  const p = se.profile;
  const me = se.userId || "";
  if (!can(p, "approve")) return deny("Нет права одобрять отчёты.");
  const r = await db.get(`reports/${body.id}`).catch(() => null);
  if (!r) return errRes("not-found", "Отчёт не найден.", 404);
  if (isInst(p) && r.instructorId === me) return deny("Инструктор не может проверять свой отчёт.");
  if (r.status !== "pending") return errRes("failed-precondition", "Отчёт уже обработан.");
  const approve = !!body.approve;
  const patch = { status: approve ? "approved" : "rejected", comment: String(body.comment || ""), reviewedBy: p.name || "", reviewedAt: Date.now() };
  await db.patch(`reports/${body.id}`, patch);
  if (approve && body.paid > 0) {
    const b = await db.get(`balances/${r.instructorId}`).catch(() => null);
    const current = b?.amount || 0;
    await db.patch(`balances/${r.instructorId}`, { amount: current + body.paid });
    await db.add("history", { userId: r.instructorId, userName: r.instructorName || "", amount: body.paid, type: "accrual",
      reason: `Одобрен отчёт #${String(body.id).slice(0, 5).toUpperCase()}`, at: Date.now(), by: p.name || "" });
  }
  return okRes(true);
}

/* Списание с баланса */
async function opDeduct(se, db, body) {
  const p = se.profile;
  if (!can(p, "manage_balance") && !can(p, "approve")) return deny("Нет права списывать с баланса.");
  const amount = Math.floor(+body.amount || 0);
  if (amount <= 0) return errRes("invalid-argument", "Сумма списания должна быть положительной.");
  const b = await db.get(`balances/${body.userId}`).catch(() => null);
  const current = b?.amount || 0;
  await db.patch(`balances/${body.userId}`, { amount: current - amount });
  await db.add("history", { userId: body.userId, userName: String(body.userName || ""), amount: -amount, type: "deduct",
    reason: String(body.reason || ""), at: Date.now(), by: p.name || "" });
  return okRes(true);
}

/* Список: отчёты для инструктора — только свои (серверный runQuery по instructorId,
   как требует правило resource.data.instructorId == myUserId) */
async function opList(se, db, body) {
  const col = String(body.col || "");
  if (!READ_COLS.has(col)) return errRes("invalid-argument", "Коллекция недоступна: " + col);
  const ownOnly = col === "reports" && !can(se.profile, "approve") && !can(se.profile, "edit_reports");
  const filters = [];
  if (ownOnly) filters.push({ field: "instructorId", value: se.userId || "" });
  for (const w of body.where || []) filters.push({ field: String(w.field || ""), value: w.value ?? "" });
  let rows = filters.length ? await db.runQuery(col, filters) : await db.listAll(col);
  if (body.sort?.field) {
    const { field, desc } = body.sort;
    rows = rows.slice().sort((a, b) => desc ? (b[field] || 0) - (a[field] || 0) : (a[field] || 0) - (b[field] || 0));
  }
  if (body.limit) rows = rows.slice(0, +body.limit || rows.length);
  return okRes(rows);
}

/* ---------- CRUD с проверкой прав (зеркало firestore.rules) ---------- */
async function opSet(se, db, body) { // создать/перезаписать документ (merge — объединение)
  const col = String(body.col || ""), id = String(body.id || ""), data = body.data || {};
  if (!WRITE_COLS.has(col)) return errRes("invalid-argument", "Коллекция недоступна: " + col);
  const cur = await db.get(`${col}/${id}`).catch(() => null);
  const isCreate = cur === null;
  const p = se.profile, me = se.userId || "";

  if (col === "users") {
    if (isCreate) {
      if (!(isDev(p) || (can(p, "create_instructors") && !isInst(p) && ["instructor", "chief"].includes(data.role)))) {
        return deny("Создавать аккаунты может только руководство или разработчик.");
      }
      if (data.role === "developer" && !isDev(p)) return deny("Создать разработчика может только разработчик.");
      const users = await db.listAll("users");
      if (users.some(u => normLogin(u.login || u.email) === normLogin(data.login || data.email))) {
        return errRes("already-exists", "Такой логин уже занят.");
      }
      // Пароль присылается открыто по HTTPS — сервер сам солит и хэширует
      const pass = String(data.pass ?? "");
      if (pass.length < 6) return errRes("invalid-argument", "Пароль минимум 6 символов.");
      const salt = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
      data.salt = salt;
      data.passHash = await sha256Hex(`${salt}:${pass}`);
      delete data.pass;
    } else {
      if (!isDev(p)) return deny("Изменять аккаунты может только разработчик.");
    }
  } else if (col === "form") {
    if (!can(p, "build_forms")) return deny("Нет доступа к конструктору форм.");
  } else if (col === "payouts") {
    if (!can(p, "set_payouts")) return deny("Нет доступа к настройке выплат.");
  } else if (col === "integrations") {
    if (!isDev(p)) return deny("Только разработчик.");
  } else if (col === "balances") {
    if (!can(p, "manage_balance") && !can(p, "approve")) return deny("Нет доступа к балансам.");
  } else if (col === "history") {
    if (!isCreate) return deny("Журнал операций изменять нельзя.");
    if (!can(p, "manage_balance") && !can(p, "approve")) return deny("Нет доступа к журналу.");
  } else if (col === "reports") {
    if (isCreate) {
      if (data.instructorId !== me) return deny("Отчёт можно отправить только от своего имени.");
      if (data.status !== "pending") return deny("Новый отчёт должен иметь статус «на рассмотрении».");
    } else {
      if (isInst(p) && cur?.instructorId === me) return deny("Инструктор не может изменять свой отчёт.");
      if (can(p, "edit_reports")) { /* ок */ }
      else if (can(p, "approve")) {
        if (cur?.status !== "pending") return deny("Одобрять можно только отчёты «на рассмотрении».");
      } else return deny("Недостаточно прав для изменения отчёта.");
    }
  } else {
    return deny();
  }

  const fields = body.merge && !isCreate && cur ? { ...cur, ...data } : data;
  await db.patch(`${col}/${id}`, fields);
  return okRes(true);
}

async function opAdd(se, db, body) {
  const col = String(body.col || ""), data = body.data || {};
  if (!WRITE_COLS.has(col)) return errRes("invalid-argument", "Коллекция недоступна: " + col);
  const p = se.profile, me = se.userId || "";
  if (col === "reports") {
    if (data.instructorId !== me) return deny("Отчёт можно отправить только от своего имени.");
    if (data.status !== "pending") return deny("Новый отчёт должен иметь статус «на рассмотрении».");
  } else if (col === "history") {
    if (!can(p, "manage_balance") && !can(p, "approve")) return deny("Нет доступа к журналу.");
  } else {
    return deny("Добавление в эту коллекцию выполняется через op=set.");
  }
  const created = await db.add(col, data);
  return okRes({ id: created.id });
}

async function opUpdate(se, db, body) {
  const col = String(body.col || ""), id = String(body.id || ""), data = body.data || {};
  if (!WRITE_COLS.has(col)) return errRes("invalid-argument", "Коллекция недоступна: " + col);
  const cur = await db.get(`${col}/${id}`).catch(() => null);
  if (!cur) return errRes("not-found", "Документ не найден.", 404);
  const p = se.profile, me = se.userId || "";
  if (col === "users") {
    if (!isDev(p)) return deny("Изменять аккаунты может только разработчик.");
  } else if (col === "form") {
    if (!can(p, "build_forms")) return deny("Нет доступа к конструктору форм.");
  } else if (col === "payouts") {
    if (!can(p, "set_payouts")) return deny("Нет доступа к настройке выплат.");
  } else if (col === "integrations") {
    if (!isDev(p)) return deny("Только разработчик.");
  } else if (col === "balances") {
    if (!can(p, "manage_balance") && !can(p, "approve")) return deny("Нет доступа к балансам.");
  } else if (col === "history") {
    return deny("Журнал операций изменять нельзя.");
  } else if (col === "reports") {
    if (isInst(p) && cur.instructorId === me) return deny("Инструктор не может изменять свой отчёт.");
    if (can(p, "edit_reports")) { /* ок */ }
    else if (can(p, "approve")) {
      if (cur.status !== "pending") return deny("Одобрять можно только отчёты «на рассмотрении».");
    } else return deny("Недостаточно прав для изменения отчёта.");
  } else return deny();
  await db.patch(`${col}/${id}`, { ...cur, ...data });
  return okRes(true);
}

async function opDelete(se, db, body) {
  const col = String(body.col || ""), id = String(body.id || "");
  const p = se.profile, me = se.userId || "";
  if (col === "users") {
    const target = await db.get(`users/${id}`).catch(() => null);
    if (!target) return errRes("not-found", "Аккаунт не найден.", 404);
    if (target.role === "developer") return deny("Нельзя удалить аккаунт разработчика.");
    if (id === me) return deny("Нельзя удалить свой аккаунт.");
    if (!(isDev(p) || (can(p, "create_instructors") && !isInst(p)))) return deny("Недостаточно прав.");
    await db.del(`users/${id}`);
    return okRes(true);
  }
  if (col === "reports") {
    const cur = await db.get(`reports/${id}`).catch(() => null);
    if (!cur) return errRes("not-found", "Отчёт не найден.", 404);
    if (!isDev(p)) return deny("Удалять отчёты может только разработчик.");
    await db.del(`reports/${id}`);
    return okRes(true);
  }
  return deny();
}

async function opGet(se, db, body) {
  const col = String(body.col || ""), id = String(body.id || "");
  if (!READ_COLS.has(col)) return errRes("invalid-argument", "Коллекция недоступна: " + col);
  const doc = await db.get(`${col}/${id}`).catch(() => null);
  // Чужие отчёты — только с правом approve/edit_reports (зеркало правила read)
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
const PUBLIC_OPS = new Set(["login", "registerDev", "setupStatus"]); // не требуют привязки uids

const authOut = auth => ({ idToken: auth.idToken, refreshToken: auth.refreshToken, localId: auth.localId });

export default async function handler(request) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: {
      ...CORS,
      "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "content-type",
      vary: "Origin",
    } });
  }
  if (request.method !== "POST") return json(errRes("invalid-argument", "Только POST", 405), 405);
  const body = await request.json().catch(() => null);
  if (!body || typeof body.op !== "string") return json(errRes("invalid-argument", "Пустой или некорректный запрос"));

  let auth, db;
  try {
    ({ auth } = await ensureAuth(body));
    db = makeDb(auth);
  } catch (ex) {
    console.error("/api/db auth error:", body.op, ex);
    return json(errRes(ex?.code || "unauthenticated", "Firebase Auth недоступен. Попробуйте позже.", 502), 502);
  }

  try {
    const se = await getSession(db);
    if (!PUBLIC_OPS.has(body.op) && !se.profile) {
      return json({ ...errRes("unauthenticated", "Сессия не найдена. Войдите заново.", 401), auth: authOut(auth) });
    }
    const fn = OPS[body.op];
    if (!fn) return json(errRes("invalid-argument", "Неизвестная операция: " + body.op));
    const out = await fn(se, db, body);
    // Отдаём клиенту актуальные токены (обновлённые в этом запросе)
    return json({ ...out, auth: authOut(auth) });
  } catch (ex) {
    const code = String(ex?.code || "internal");
    console.error("/api/db error:", body.op, ex);
    const msgMap = {
      "unavailable": "База временно недоступна (холодный старт сервера). Попробуйте ещё раз.",
      "deadline-exceeded": "Сервер долго отвечает. Проверьте интернет или VPN и попробуйте снова.",
      "network-request-failed": "Сбой соединения с базой. Проверьте интернет.",
      "resource-exhausted": "Слишком много запросов. Подождите немного.",
      "unauthenticated": "Сессия истекла. Войдите заново.",
      "permission-denied": "База отклонила запрос (permission-denied). Сообщите разработчику.",
    };
    return json({ ...errRes(code, msgMap[code] || ex?.message || "Ошибка обращения к базе.", code === "unauthenticated" ? 401 : 502),
      auth: authOut(auth) });
  }
}






