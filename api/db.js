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

/* ---------- Авторство отчёта (совместимость старых и новых записей) ---------- */
/* Отчёты, созданные ДО переезда на /ptd, писали автора никнеймом/логином, а новые —
   instructorId = id документа профиля. Поэтому «свой» отчёт определяем по ВСЕМ полям
   автора и всем идентификаторам профиля, с нормализацией регистра и «_» ↔ пробел. */
const normAuthorId = s => String(s ?? "").toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ").trim();

function profileKeys(p) {
  if (!p) return [];
  return [p.id, p.uid, p.userId, p.login, p.email, p.name, p.nick, p.author]
    .map(normAuthorId).filter(Boolean);
}

function ownsReport(r, p) {
  if (!r || !p) return false;
  const keys = profileKeys(p);
  if (!keys.length) return false;
  const author = [
    r.instructorId, r.userId, r.uid, r.authorId, r.login, r.nick,
    r.author, r.instructor, r.instructorName, r.userName,
  ].map(normAuthorId).filter(Boolean);
  return author.some(v => keys.includes(v));
}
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
  if (isInst(p) && ownsReport(r, p)) return deny("Инструктор не может проверять свой отчёт.");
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

/* Список. Отчёты инструктору (без права approve/edit_reports) — только его собственные.
   Раньше выборка сужалась ТОЛЬКО фильтром instructorId == id профиля: старые отчёты
   (автор записан никнеймом/логином) и документы без поля instructorId в неё не попадали,
   а ошибка правил валила весь запрос. Теперь коллекция читается целиком (правила
   разрешают read сессии шлюза) и фильтруется здесь по всем полям автора — ownsReport(),
   с резервной веткой через runQuery для уже опубликованных старых правил. */
async function opList(se, db, body) {
  const col = String(body.col || "");
  if (!READ_COLS.has(col)) return errRes("invalid-argument", "Коллекция недоступна: " + col);

  const p = se.profile;
  const me = se.userId || "";
  const ownOnly = col === "reports" && !can(p, "approve") && !can(p, "edit_reports");

  let rows;
  if (ownOnly) {
    try {
      rows = await db.listAll(col); // основная ветка: read разрешён любой сессии шлюза
    } catch (ex) {
      if (ex?.code !== "permission-denied") throw ex;
      // Старые правила (resource.data.instructorId == myUserId): выборка с фильтром
      rows = me ? await db.runQuery(col, [{ field: "instructorId", value: me }]) : [];
    }
    // Точное «своё» — по всем идентификаторам автора (id/логин/ник, старые и новые)
    rows = rows.filter(r => ownsReport(r, p));
    const wh = body.where || [];
    if (wh.length) rows = rows.filter(r => wh.every(w => String(r[String(w.field || "")] ?? "") === String(w.value ?? "")));
  } else {
    const filters = [];
    for (const w of body.where || []) filters.push({ field: String(w.field || ""), value: w.value ?? "" });
    rows = filters.length ? await db.runQuery(col, filters) : await db.listAll(col);
  }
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
      if (isInst(p) && ownsReport(cur, p)) return deny("Инструктор не может изменять свой отчёт.");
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
    if (isInst(p) && ownsReport(cur, p)) return deny("Инструктор не может изменять свой отчёт.");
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
    && !ownsReport(doc, se.profile)) return deny();
  return okRes(doc);
}

/* ============================================================
   Заявки в Полицейскую Академию LSPD (публичная форма главной страницы)
   Коллекция: academy_apps/{ник_в_нижнем_регистре} · лимиты: academy_rl/{хэш}

   Антиспам (проверяется ЗДЕСЬ, на сервере):
   1. Honeypot: заполненное скрытое поле website_url → тихий отказ.
   2. Stateless-капча: вопрос + HMAC-подпись (a:b:issuedAt), без хранения
      состояния на Edge; opAcademyApply сверяет подпись и ответ.
   3. Rate limit: 1 заявка на IP+браузер (fp) раз в 10 минут; время последней
      отправки хранится в Firestore (переживает холодный старт Edge).
   4. Дубликаты: ID документа заявки = нормализованный никнейм, поэтому
      заявка того же игрока не может существовать в двух экземплярах;
      пока она «на рассмотрении» — повторная отправка блокируется.
   ============================================================ */
const ACAD_STATUS_RU = { pending: "На рассмотрении", approved: "Одобрена", rejected: "Отклонена" };
const APPLY_RATE_MS = 10 * 60 * 1000;   // 1 заявка раз в 10 минут
const CAPTCHA_TTL_MS = 15 * 60 * 1000;  // капча действительна 15 минут
const CAPTCHA_SECRET = String(firebaseConfig.apiKey || "").slice(0, 16) + "|lspd-academy-v1";

const enc8 = s => new TextEncoder().encode(s);
const hexOf = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
async function hmacHex(msg) {
  const key = await crypto.subtle.importKey("raw", enc8(CAPTCHA_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hexOf(await crypto.subtle.sign("HMAC", key, enc8(msg)));
}

// Статистическая капча: два числа 1..9 + HMAC-подпись (state не нужен)
async function opAcademyCaptcha(se, db) {
  const rnd = () => crypto.getRandomValues(new Uint32Array(1))[0] % 9 + 1;
  const a = rnd(), b = rnd(), issuedAt = Date.now();
  return okRes({ a, b, issuedAt, mac: await hmacHex(`${a}:${b}:${issuedAt}`) });
}

// Проверка ссылки на скриншот: только https + популярные хостинги изображений
function acadCheckLink(url) {
  let u;
  try { u = new URL(String(url ?? "").trim()); } catch { return "Вставьте ссылку вида https://…"; }
  if (u.protocol !== "https:") return "Ссылка должна начинаться с https:// (загрузите скриншот на Imgur или Yapx).";
  if (u.href.length > 400) return "Ссылка слишком длинная.";
  const h = u.hostname.toLowerCase();
  const hosts = ["imgur.com", "yapx.ru", "ibb.co", "prnt.sc", "prntscr.com"];
  const ok = hosts.some(host => h === host || h.endsWith("." + host));
  if (!ok) return "Загрузите скриншот на один из сервисов: imgur.com, yapx.ru или ibb.co.";
  if (/\s/.test(u.href)) return "Ссылка не должна содержать пробелы.";
  return "";
}

/* Отправка заявки в Академию (публичная операция, вход не требуется) */
async function opAcademyApply(se, db, body, ctx) {
  const d = body.data || {};
  const fail = (code, msg) => errRes(code, msg);

  // 1. Honeypot: бот заполнил невидимое поле — молча «принимаем», но ничего не пишем
  if (String(d.websiteUrl || "").trim()) return okRes({ submitted: false });

  // 2. Капча: сверяем HMAC-подпись вопроса и ответ кандидата
  const cap = d.captcha || {};
  if (cap === null || typeof cap !== "object") return fail("captcha-invalid", "Обновите страницу и попробуйте снова.");
  const a = Number(cap.a), b = Number(cap.b), issuedAt = Number(cap.issuedAt);
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(issuedAt))
    return fail("captcha-invalid", "Обновите страницу и попробуйте снова.");
  if (Date.now() - issuedAt > CAPTCHA_TTL_MS)
    return fail("captcha-expired", "Контрольный вопрос устарел. Обновите страницу.");
  if ((await hmacHex(`${a}:${b}:${issuedAt}`)) !== String(cap.mac || ""))
    return fail("captcha-invalid", "Контрольный вопрос недействителен. Обновите страницу.");
  if (Number(cap.answer) !== a + b)
    return fail("captcha-wrong", "Неверный ответ на контрольный вопрос.");

  // 3. Валидация полей анкеты
  const nick = String(d.nick || "").trim();
  if (!/^[A-Za-zА-Яа-яЁё]{2,20}_[A-Za-zА-Яа-яЁё]{2,20}$/.test(nick))
    return fail("invalid-nick", "Никнейм должен быть формата «Имя_Фамилия».");
  const nameNorm = nick.toLowerCase();
  const age = Math.round(Number(d.age) || 0);
  if (age < 12 || age > 80) return fail("invalid-age", "Укажите возраст (OOC) от 12 до 80.");
  const level = Math.round(Number(d.level) || 0);
  if (level < 1 || level > 100) return fail("invalid-level", "Укажите игровой уровень (LVL) от 1 до 100.");
  for (const [f, label] of [["statShot", "статистики / паспорта"], ["licShot", "лицензий"], ["skillShot", "выписки из тира"]]) {
    const e = acadCheckLink(d[f]);
    if (e) return fail("invalid-link", `Скриншот ${label}: ${e}`);
  }
  const contact = String(d.contact || "").trim();
  if (contact.length < 3 || contact.length > 160) return fail("invalid-contact", "Укажите ссылку на VK или Discord для связи.");
  const about = String(d.about || "").trim();
  if (about.length < 20) return fail("invalid-about", "Опишите подробнее, почему хотите вступить в LSPD (минимум 20 символов).");
  if (about.length > 2000) return fail("invalid-about", "Ответ слишком длинный (до 2000 символов).");

  // 4. Rate limit: IP + отпечаток браузера, состояние в Firestore
  const ip = String(ctx?.ip || "").slice(0, 80);
  const fp = String(d.fp || "").slice(0, 80);
  const rlId = (ip || fp) ? (await sha256Hex(`${ip}|${fp}`)).slice(0, 40) : "";
  if (rlId) {
    const rl = await db.get(`academy_rl/${rlId}`).catch(() => null);
    const left = rl?.at ? APPLY_RATE_MS - (Date.now() - Number(rl.at)) : 0;
    if (left > 0)
      return fail("rate-limited", `Заявку можно отправить не чаще раза в 10 минут. Повторите через ${Math.ceil(left / 60000)} мин.`);
  }

  // 5. Дубликат: заявка этого игрока уже «на рассмотрении»?
  const cur = await db.get(`academy_apps/${nameNorm}`).catch(() => null);
  if (cur && cur.status === "pending")
    return fail("duplicate-pending", `Заявка игрока «${nick}» уже находится на рассмотрении. Повторная отправка будет доступна после решения.`);

  // 6. Запись (новая заявка либо замена ранее закрытой)
  const now = Date.now();
  const code = (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "") : String(Math.random()).slice(2) + now)
    .slice(0, 8).toUpperCase();
  await db.patch(`academy_apps/${nameNorm}`, {
    nick, nameNorm, age, level,
    statShot: String(d.statShot).trim(), licShot: String(d.licShot).trim(), skillShot: String(d.skillShot).trim(),
    contact, about,
    status: "pending", comment: "", reviewedBy: "", reviewedAt: 0,
    createdAt: now, updatedAt: now, ipHash: rlId.slice(0, 16), code,
  });
  if (rlId) await db.patch(`academy_rl/${rlId}`, { at: now }).catch(() => { /* лимит — не критично */ });
  return okRes({ submitted: true, code, nick });
}

/* Статус заявки по никнейму (публично) */
async function opAcademyStatus(se, db, body) {
  const nick = String(body.nick || "").trim();
  if (!/^[A-Za-zА-Яа-яЁё]{2,20}_[A-Za-zА-Яа-яЁё]{2,20}$/.test(nick))
    return errRes("invalid-nick", "Введите никнейм в формате «Имя_Фамилия».");
  const app = await db.get(`academy_apps/${nick.toLowerCase()}`).catch(() => null);
  if (!app) return errRes("not-found", "Заявка с таким никнеймом не найдена.", 404);
  return okRes({
    nick: app.nick, status: app.status, statusRu: ACAD_STATUS_RU[app.status] || app.status,
    comment: String(app.comment || ""), reviewedBy: String(app.reviewedBy || ""),
    reviewedAt: Number(app.reviewedAt) || 0, createdAt: Number(app.createdAt) || 0,
  });
}

/* ---------- Вкладка «Заявки в Академию» (руководство / разработчик) ---------- */
async function opAcademyList(se, db) {
  if (!can(se.profile, "approve")) return deny("Нет доступа к заявкам Академии.");
  const rows = await db.listAll("academy_apps");
  rows.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  return okRes(rows);
}

async function opAcademyReview(se, db, body) {
  const p = se.profile;
  if (!can(p, "approve")) return deny("Нет права рассматривать заявки в Академию.");
  const approve = !!body.approve;
  const comment = String(body.comment || "").trim().slice(0, 500);
  if (!approve && !comment) return errRes("invalid-argument", "Укажите причину отклонения.");
  const id = String(body.id || "").trim().toLowerCase();
  if (!/^[a-zа-яё0-9_.-]{3,60}$/.test(id)) return errRes("invalid-argument", "Некорректный идентификатор заявки.");
  const target = approve ? "approved" : "rejected";
  const cur = await db.get(`academy_apps/${id}`).catch(() => null);
  if (!cur) return errRes("not-found", "Заявка не найдена.", 404);
  if (cur.status === target) return errRes("failed-precondition", "Заявка уже в этом статусе.");
  await db.patch(`academy_apps/${id}`, {
    status: target, comment, reviewedBy: p.name || "", reviewedAt: Date.now(), updatedAt: Date.now(),
  });
  return okRes(true);
}

/* ---------- Точка входа ---------- */
const OPS = {
  login: opLogin, registerDev: opRegisterDev, setupStatus: opSetupStatus,
  list: opList, get: opGet, set: opSet, add: opAdd, update: opUpdate, delete: opDelete,
  review: opReview, deduct: opDeduct,
  academyCaptcha: opAcademyCaptcha, academyApply: opAcademyApply, academyStatus: opAcademyStatus,
  academyList: opAcademyList, academyReview: opAcademyReview,
};
const PUBLIC_OPS = new Set([
  "login", "registerDev", "setupStatus",
  "academyCaptcha", "academyApply", "academyStatus", // главная страница — без входа
]); // не требуют привязки uids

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
    // IP клиента — для серверного rate limit публичных заявок (Vercel Edge-заголовки)
    const ip = request.headers.get("x-real-ip")
      || String(request.headers.get("x-forwarded-for") || "").split(",")[0]
      || "";
    const out = await fn(se, db, body, { ip: ip.trim() });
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






