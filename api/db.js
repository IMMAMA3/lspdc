// ============================================================
//  LSPD Center — единый серверный шлюз к Firestore (Vercel Edge)
//  Маршрут: POST /api/db  { op, ..., auth }
//
//  Браузер НЕ обращается к *.googleapis.com — только к этому эндпоинту.
//  Сервер действует ОТ ИМЕНИ анонимной сессии пользователя (Firebase Auth
//  REST), поэтому правила firestore.rules (request.auth != null, привязка
//  uids/{uid} -> userId) работают без ослабления, а каждая операция
//  дополнительно проверяется здесь.
//
//  RBAC: 7 игровых должностей PTD (student…curator) + developer (99,
//  full_access). Матрица прав хранится в Firestore: rbac/roles.matrix.
//  Форма Академии — динамическая: academy_form/current.fields.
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

async function anonSignUp() {
  const r = await fetch(`${IDP_SIGNUP}?key=${API_KEY}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  if (!r.ok) throw Object.assign(new Error("Firebase Auth недоступен (" + r.status + ")"), { code: "unauthenticated" });
  const j = await r.json();
  if (!j.idToken || !j.localId) throw Object.assign(new Error("Auth: токен не получен"), { code: "unauthenticated" });
  return { idToken: j.idToken, refreshToken: j.refreshToken || "", localId: j.localId };
}

async function refreshSession(refreshToken) {
  const r = await fetch(`${IDP_TOKEN}?key=${API_KEY}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "refresh_token", refresh_token: refreshToken }) });
  if (!r.ok) throw Object.assign(new Error("Не удалось обновить сессию (" + r.status + ")"), { code: "unauthenticated" });
  const j = await r.json();
  if (!j.id_token || !j.user_id) throw Object.assign(new Error("Auth: токен не обновлён"), { code: "unauthenticated" });
  return { idToken: j.id_token, refreshToken: j.refresh_token || refreshToken, localId: j.user_id };
}

async function ensureAuth(body) {
  const c = body.auth || {};

/* ---------- Firestore REST от имени сессии (Authorization: Bearer idToken) ---------- */
function makeDb(auth) {
  async function call(url, init, retried = false) {
    const r = await fsFetch(url, { ...init, headers: { ...(init?.headers || {}), authorization: `Bearer ${auth.idToken}` } });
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
    /* Запрос с фильтром равенства (резервная ветка для старых правил) */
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
    async bind(userId) { await this.patch(`uids/${auth.localId}`, { userId }); },
  };
}

/* ============================================================
   RBAC: 7 игровых должностей PTD + Developer (99, full_access)
   Матрица прав — Firestore rbac/roles.matrix: { [position]: [perm, …] }
   ============================================================ */
const POSITIONS = {
  student:           { level: 1,  title: "Student of PTD" },
  officer:           { level: 2,  title: "Officer of PTD" },
  instructor:        { level: 3,  title: "Instructor of PTD" },
  dc:                { level: 4,  title: "D.C. of PTD" },
  commander:         { level: 5,  title: "Commander of PTD" },
  assistant_curator: { level: 6,  title: "Assist. Curator of PTD" },
  curator:           { level: 7,  title: "Curator of PTD" },
  developer:         { level: 99, title: "Developer" },
};
const PERM_LABELS = {
  can_submit_reports:       "Сдача отчётов инструктора",
  can_view_own_reports:     "Просмотр своих отчётов",
  can_view_all_reports:     "Просмотр всех отчётов отдела",
  can_review_reports:       "Одобрение / отклонение отчётов",
  can_view_academy_apps:    "Просмотр заявок в Полицейскую Академию",
  can_review_academy_apps:  "Одобрение / отклонение заявок в Академию",
  can_edit_academy_form:    "Настройка формы Академии и открытие/закрытие набора",
  can_view_logs:            "Просмотр живых логов LSPD",
  can_manage_staff:         "Управление составом (назначение/смена должностей ниже своей)",
  can_issue_sanctions:      "Выдача выговоров / санкций внутри отдела",
};
const PERM_KEYS = Object.keys(PERM_LABELS);
/* Пресеты по умолчанию: student/officer/instructor — 1,2; dc — 1,2,3,4,5,6,8;
   commander и assistant_curator — 1…9; curator — все 10. */
const DEFAULT_MATRIX = {
  student:           ["can_submit_reports", "can_view_own_reports"],
  officer:           ["can_submit_reports", "can_view_own_reports"],
  instructor:        ["can_submit_reports", "can_view_own_reports"],
  dc:                ["can_submit_reports", "can_view_own_reports", "can_view_all_reports",
                      "can_review_reports", "can_view_academy_apps", "can_review_academy_apps",
                      "can_view_logs"],
  commander:         PERM_KEYS.slice(0, 9),
  assistant_curator: PERM_KEYS.slice(0, 9),
  curator:           PERM_KEYS.slice(0),
};
const LEGACY_PERM_KEYS = ["approve", "edit_reports", "create_instructors", "build_forms", "set_payouts", "manage_balance"];
/* Старые карты perms продолжают работать как надстройка (безопасная миграция) */
const LEGACY_TO_PERM = {
  approve: ["can_review_reports", "can_view_all_reports", "can_view_academy_apps", "can_review_academy_apps"],
  edit_reports: ["can_view_all_reports"],
  create_instructors: ["can_manage_staff"],
  build_forms: ["can_edit_academy_form"],
};

const normLogin = s => String(s ?? "").toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ").trim();

function positionOf(p) {
  if (!p) return "";
  const k = String(p.position || "");
  if (POSITIONS[k]) return k;
  // Совместимость до миграции: старые role/rank/perms → ближайшая должность
  if (p.role === "developer") return "developer";
  if (p.role === "chief") return "commander";
  if (p.role === "instructor") return "instructor";
  return p?.perms?.approve ? "commander" : "instructor";
}
const isDev = p => positionOf(p) === "developer";
const levelOf = p => POSITIONS[positionOf(p)]?.level || 0;
const titleOf = p => POSITIONS[positionOf(p)]?.title || String(p?.rank || "—");

function normalizeMatrix(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = {};
  for (const key of Object.keys(POSITIONS)) {
    if (key === "developer") continue; // у разработчика всегда full_access
    const list = Array.isArray(src[key]) ? src[key] : DEFAULT_MATRIX[key];
    out[key] = PERM_KEYS.filter(p => list.includes(p));
  }
  return out;
}
const defaultMatrix = () => normalizeMatrix(null);

async function loadMatrix(db) {
  const doc = await db.get("rbac/roles").catch(() => null);
  return normalizeMatrix(doc?.matrix);
}

/* Действующий набор прав: матрица должности + старые perms (миграция) + full_access dev */
function permSet(p, matrix) {
  const set = new Set();
  const pos = positionOf(p);
  if (!pos) return set;
  if (pos === "developer") { PERM_KEYS.forEach(k => set.add(k)); return set; }
  const m = normalizeMatrix(matrix);
  (m[pos] || []).forEach(k => set.add(k));
  const legacy = p?.perms || {};
  for (const [oldKey, mapped] of Object.entries(LEGACY_TO_PERM)) {
    if (legacy[oldKey] === true) mapped.forEach(k => set.add(k));
  }
  return set;
}
const canPerm = (p, perm, matrix) => permSet(p, matrix).has(perm);
const legacyPerm = (p, name) => !!p && (positionOf(p) === "developer" || p?.perms?.[name] === true);

/* Сессия = uids/{localId} -> userId -> профиль + актуальная матрица прав */
async function getSession(db) {
  const bind = await db.get(`uids/${db.localId}`).catch(() => null);
  const userId = bind?.userId || "";
  if (!userId) return { userId: "", profile: null, matrix: defaultMatrix() };
  const profile = await db.get(`users/${userId}`).catch(() => null);
  if (!profile) return { userId, profile: null, matrix: defaultMatrix() };
  const matrix = await loadMatrix(db);
  return { userId, profile, matrix };
}

/* ---------- Авторство отчёта (совместимость старых и новых записей) ---------- */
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

/* Профиль для клиента: без хэшей + должность/уровень + актуальная матрица */
function profileView(u, matrix) {
  const { passHash, salt, ...safe } = u || {};
  const pos = positionOf(safe);
  return {
    ...safe,
    position: pos,
    positionLevel: levelOf(safe),
    positionTitle: titleOf(safe),
    permsList: [...permSet(safe, matrix)],
    legacyPerms: LEGACY_PERM_KEYS.filter(k => safe?.perms?.[k] === true),
    matrix: normalizeMatrix(matrix),
  };
}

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
  const h2 = await sha256Hex(`${s}:${String(body.pass)}`); // пароль без обрезки
  const h3 = djb2Hex(`${s}:${pass}`);
  if (user.passHash !== h1 && user.passHash !== h2 && user.passHash !== h3) {
    return errRes("WRONG_CREDS", "Неверный логин или пароль.");
  }
  // Обязательно: uids/{localId} = { userId } — связка сессии с профилем
  await db.bind(user.id);
  const matrix = await loadMatrix(db);
  return okRes(profileView(user, matrix));
}

async function opRegisterDev(se, db, body) {
  const users = await db.listAll("users");
  if (users.length > 0) return errRes("permission-denied", "Инициализация уже выполнена.", 403);
  const status = await db.get("setup/status").catch(() => null);
  if (status?.initialized) return errRes("permission-denied", "Инициализация уже выполнена.", 403);
  const login = String(body.login || "").trim();
  const pass = String(body.pass ?? "").trim();
  const name = String(body.name || "").trim();
  if (!login || pass.length < 6 || !name) return errRes("invalid-argument", "Заполните все поля (пароль мин. 6 символов).");
  const salt = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
  const perms = { approve: true, edit_reports: true, create_instructors: true, build_forms: true, set_payouts: true, manage_balance: true };
  // ID аккаунта = localId анонимной сессии (правило саморегистрации)
  const created = await db.patch(`users/${db.localId}`, {
    login, salt, passHash: await sha256Hex(`${salt}:${pass}`), name, email: login,
    role: "developer", position: "developer", rank: POSITIONS.developer.title, perms,
  });
  await db.bind(created.id);
  await db.patch("setup/status", { initialized: true, developer: created.id });
  // Матрица прав по умолчанию — создаём сразу (вкладка «Права должностей»)
  await db.get("rbac/roles")
    .then(d => d ? null : db.patch("rbac/roles", { matrix: defaultMatrix(), updatedAt: Date.now(), updatedBy: name }))
    .catch(() => { });
  return okRes(profileView(created, null));
}

const opSetupStatus = async (se, db) => {
  const users = await db.listAll("users");
  return okRes({ done: users.length > 0 });
};

/* Одобрение/отклонение отчёта + выплата */
async function opReview(se, db, body) {
  const p = se.profile;
  if (!canPerm(p, "can_review_reports", se.matrix)) return deny("Нет права одобрять отчёты.");
  const r = await db.get(`reports/${body.id}`).catch(() => null);
  if (!r) return errRes("not-found", "Отчёт не найден.", 404);
  if (ownsReport(r, p) && !canPerm(p, "can_view_all_reports", se.matrix))
    return deny("Нельзя проверять собственный отчёт.");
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

/* Списание с баланса (старое право manage_balance / разработчик) */
async function opDeduct(se, db, body) {
  const p = se.profile;
  if (!legacyPerm(p, "manage_balance")) return deny("Нет права списывать с баланса.");
  const amount = Math.floor(+body.amount || 0);
  if (amount <= 0) return errRes("invalid-argument", "Сумма списания должна быть положительной.");
  const b = await db.get(`balances/${body.userId}`).catch(() => null);
  const current = b?.amount || 0;
  await db.patch(`balances/${body.userId}`, { amount: current - amount });
  await db.add("history", { userId: body.userId, userName: String(body.userName || ""), amount: -amount, type: "deduct",
    reason: String(body.reason || ""), at: Date.now(), by: p.name || "" });
  return okRes(true);
}

/* Список. Отчёты: can_view_all_reports → все; иначе can_view_own_reports → только свои
   (по всем полям автора — ownsReport). Прочие коллекции — как раньше. */
async function opList(se, db, body) {
  const col = String(body.col || "");
  if (!READ_COLS.has(col)) return errRes("invalid-argument", "Коллекция недоступна: " + col);

  const p = se.profile;
  const me = se.userId || "";
  const viewAll = canPerm(p, "can_view_all_reports", se.matrix);
  const ownOnly = col === "reports" && !viewAll;
  if (ownOnly && !canPerm(p, "can_view_own_reports", se.matrix))
    return deny("Нет права просмотра отчётов.");

  let rows;
  if (ownOnly) {
    try {
      rows = await db.listAll(col);
    } catch (ex) {
      if (ex?.code !== "permission-denied") throw ex;
      rows = me ? await db.runQuery(col, [{ field: "instructorId", value: me }]) : [];
    }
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

/* ---------- CRUD с проверкой прав ---------- */
async function opSet(se, db, body) { // создать/перезаписать документ (merge — объединение)
  const col = String(body.col || ""), id = String(body.id || ""), data = body.data || {};
  if (!WRITE_COLS.has(col)) return errRes("invalid-argument", "Коллекция недоступна: " + col);
  const cur = await db.get(`${col}/${id}`).catch(() => null);
  const isCreate = cur === null;
  const p = se.profile, me = se.userId || "";

  if (col === "users") {
    if (isCreate) {
      const pos0 = String(data.position || "student");
      const pos = POSITIONS[pos0] ? pos0 : "student";
      const canCreate = isDev(p) || legacyPerm(p, "create_instructors") || canPerm(p, "can_manage_staff", se.matrix);
      if (!canCreate) return deny("Создавать аккаунты может только руководство или разработчик.");
      if (pos === "developer" || data.role === "developer") {
        if (!isDev(p)) return deny("Создать разработчика может только разработчик.");
      } else if (!isDev(p) && POSITIONS[pos].level >= levelOf(p)) {
        return deny("Можно создавать сотрудников только ниже своей должности.");
      }
      const users = await db.listAll("users");
      if (users.some(u => normLogin(u.login || u.email) === normLogin(data.login || data.email))) {
        return errRes("already-exists", "Такой логин уже занят.");
      }
      // Пароль присылается по HTTPS — сервер сам солит и хэширует
      const pass = String(data.pass ?? "");
      if (pass.length < 6) return errRes("invalid-argument", "Пароль минимум 6 символов.");
      const salt = crypto.randomUUID ? crypto.randomUUID() : String(Date.now());
      data.salt = salt;
      data.passHash = await sha256Hex(`${salt}:${pass}`);
      delete data.pass;
      // Должность — единственный источник прав; персональные доступы выдаёт только разработчик
      data.position = pos;
      data.rank = POSITIONS[pos].title;
      data.role = pos === "developer" ? "developer" : (POSITIONS[pos].level >= 5 ? "chief" : "instructor");
      data.perms = isDev(p) && data.perms && typeof data.perms === "object"
        ? Object.fromEntries(LEGACY_PERM_KEYS.filter(k => data.perms[k] === true).map(k => [k, true]))
        : {};
    } else {
      if (!isDev(p)) return deny("Изменять аккаунты может только разработчик.");
    }
  } else if (col === "form") {
    if (!legacyPerm(p, "build_forms")) return deny("Нет доступа к конструктору форм.");
  } else if (col === "payouts") {
    if (!legacyPerm(p, "set_payouts")) return deny("Нет доступа к настройке выплат.");
  } else if (col === "integrations") {
    if (!isDev(p)) return deny("Только разработчик.");
  } else if (col === "balances") {
    if (!legacyPerm(p, "manage_balance")) return deny("Нет доступа к балансам.");
  } else if (col === "history") {
    if (!isCreate) return deny("Журнал операций изменять нельзя.");
    if (!legacyPerm(p, "manage_balance")) return deny("Нет доступа к журналу.");
  } else if (col === "reports") {
    if (isCreate) {
      if (data.instructorId !== me) return deny("Отчёт можно отправить только от своего имени.");
      if (data.status !== "pending") return deny("Новый отчёт должен иметь статус «на рассмотрении».");
      if (!canPerm(p, "can_submit_reports", se.matrix)) return deny("Нет права сдавать отчёты.");
    } else {
      if (ownsReport(cur, p) && !canPerm(p, "can_view_all_reports", se.matrix))
        return deny("Инструктор не может изменять свой отчёт.");
      if (legacyPerm(p, "edit_reports")) { /* ок */ }
      else if (canPerm(p, "can_review_reports", se.matrix)) {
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
    if (!canPerm(p, "can_submit_reports", se.matrix)) return deny("Нет права сдавать отчёты.");
  } else if (col === "history") {
    if (!legacyPerm(p, "manage_balance")) return deny("Нет доступа к журналу.");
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
    if (!legacyPerm(p, "build_forms")) return deny("Нет доступа к конструктору форм.");
  } else if (col === "payouts") {
    if (!legacyPerm(p, "set_payouts")) return deny("Нет доступа к настройке выплат.");
  } else if (col === "integrations") {
    if (!isDev(p)) return deny("Только разработчик.");
  } else if (col === "balances") {
    if (!legacyPerm(p, "manage_balance")) return deny("Нет доступа к балансам.");
  } else if (col === "history") {
    return deny("Журнал операций изменять нельзя.");
  } else if (col === "reports") {
    if (ownsReport(cur, p) && !canPerm(p, "can_view_all_reports", se.matrix))
      return deny("Инструктор не может изменять свой отчёт.");
    if (legacyPerm(p, "edit_reports")) { /* ок */ }
    else if (canPerm(p, "can_review_reports", se.matrix)) {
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
    if (positionOf(target) === "developer") return deny("Нельзя удалить аккаунт разработчика.");
    if (id === me) return deny("Нельзя удалить свой аккаунт.");
    const mayManage = isDev(p) || (canPerm(p, "can_manage_staff", se.matrix) && levelOf(target) < levelOf(p));
    if (!mayManage) return deny("Недостаточно прав: можно удалять только сотрудников ниже своей должности.");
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
  if (col === "reports" && doc) {
    const viewAll = canPerm(se.profile, "can_view_all_reports", se.matrix);
    const viewOwn = canPerm(se.profile, "can_view_own_reports", se.matrix);
    if (!viewAll && !(viewOwn && ownsReport(doc, se.profile))) return deny();
  }
  return okRes(doc);
}

/* ============================================================
   Публичная форма «Заявление в Полицейскую Академию LSPD»
   Форма: academy_form/current
     { title, description, open, fields: [{id,label,placeholder,type,required,options,system}] }
   Заявки: academy_apps/{ник_в_нижнем_регистре} + answers + formSnapshot
   Лимиты: academy_rl/{хэш IP+браузер}
   ============================================================ */
const ACAD_STATUS_RU = { pending: "На рассмотрении", approved: "Одобрена", rejected: "Отклонена" };
const APPLY_RATE_MS = 10 * 60 * 1000;   // 1 заявка раз в 10 минут
const CAPTCHA_TTL_MS = 15 * 60 * 1000;  // капча действительна 15 минут
const CAPTCHA_SECRET = String(firebaseConfig.apiKey || "").slice(0, 16) + "|lspd-academy-v1";
const NICK_RE = /^[A-Za-zА-Яа-яЁё]{2,20}_[A-Za-zА-Яа-яЁё]{2,20}$/;
const FORM_TYPES = ["text", "number", "screenshot", "select"];
const newFieldId = () => "f_" + (crypto.randomUUID
  ? crypto.randomUUID().replace(/-/g, "").slice(0, 10)
  : String(Date.now()).slice(-10));

/* Ровно 5 обязательных полей по регламенту LSPD (по умолчанию) */
function defaultAcademyForm() {
  return {
    title: "Заявление в Полицейскую Академию LSPD",
    description: "Заполните форму — руководство PTD рассмотрит заявку. Скриншоты загрузите на Imgur (imgur.com) или Yapx (yapx.ru) и вставьте прямые ссылки.",
    open: true,
    fields: [
      { id: "nick", system: "nick", type: "text", label: "Ваш игровой никнейм", placeholder: "John_Carter", required: true, options: [] },
      { id: "level", system: "level", type: "number", label: "Ваш игровой уровень", placeholder: "12", required: true, options: [] },
      { id: "passport", type: "screenshot", label: "Скриншот паспорта", placeholder: "https://imgur.com/…  (/pass + /time)", required: true, options: [] },
      { id: "licenses", type: "screenshot", label: "Скриншот лицензий", placeholder: "https://imgur.com/…  (/licenses + /time)", required: true, options: [] },
      { id: "skills", type: "screenshot", label: "Скриншот навыков владения оружием", placeholder: "https://imgur.com/…  (/myskill + /time)", required: true, options: [] },
    ],
  };
}

function normalizeField(f) {
  const type = FORM_TYPES.includes(f?.type) ? f.type : "text";
  const options = type === "select"
    ? (Array.isArray(f?.options) ? f.options : []).map(o => String(o).trim().slice(0, 120)).filter(Boolean).slice(0, 30)
    : [];
  const field = {
    id: String(f?.id || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || newFieldId(),
    label: String(f?.label || "").trim().slice(0, 160),
    placeholder: String(f?.placeholder || "").trim().slice(0, 200),
    type,
    required: f?.required !== false,
    options,
  };
  if (f?.system === "nick" || f?.system === "level") field.system = f.system;
  return field;
}

/* Актуальная форма: документ из БД, а при его отсутствии — регламент по умолчанию */
async function loadForm(db) {
  const doc = await db.get("academy_form/current").catch(() => null);
  if (!doc) return defaultAcademyForm();
  const fields = (Array.isArray(doc.fields) ? doc.fields : []).map(normalizeField).filter(f => f.label);
  if (!fields.length) return defaultAcademyForm();
  if (!fields.some(f => f.system === "nick")) {
    fields.unshift(defaultAcademyForm().fields.find(f => f.system === "nick"));
  }
  return {
    title: String(doc.title || defaultAcademyForm().title),
    description: String(doc.description || ""),
    open: doc.open !== false,
    fields,
  };
}

/* ---------- Антиспам: stateless-капча (HMAC, без хранения состояния) ---------- */
const enc8 = s => new TextEncoder().encode(s);
const hexOf = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
async function hmacHex(msg) {
  const key = await crypto.subtle.importKey("raw", enc8(CAPTCHA_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hexOf(await crypto.subtle.sign("HMAC", key, enc8(msg)));
}

async function opAcademyCaptcha() {
  const rnd = () => crypto.getRandomValues(new Uint32Array(1))[0] % 9 + 1;
  const a = rnd(), b = rnd(), issuedAt = Date.now();
  return okRes({ a, b, issuedAt, mac: await hmacHex(`${a}:${b}:${issuedAt}`) });
}

/* Ссылка на скриншот: https + популярные хостинги изображений */
function acadCheckLink(url) {
  let u;
  try { u = new URL(String(url ?? "").trim()); } catch { return "вставьте ссылку вида https://…"; }
  if (u.protocol !== "https:") return "ссылка должна начинаться с https:// (загрузите скриншот на Imgur или Yapx)";
  if (u.href.length > 400) return "ссылка слишком длинная";
  const h = u.hostname.toLowerCase();
  const hosts = ["imgur.com", "yapx.ru", "ibb.co", "prnt.sc", "prntscr.com"];
  if (!hosts.some(host => h === host || h.endsWith("." + host)))
    return "загрузите скриншот на один из сервисов: imgur.com, yapx.ru или ibb.co";
  if (/\s/.test(u.href)) return "ссылка не должна содержать пробелы";
  return "";
}

/* Валидация ответов по АКТУАЛЬНОЙ форме → { error, values, nick } */
function validateAcademyAnswers(form, answersIn) {
  const answers = answersIn && typeof answersIn === "object" ? answersIn : {};
  const values = {};
  let nick = "";
  for (const f of form.fields) {
    const raw = answers[f.id];
    if (f.type === "number") {
      const empty = raw === "" || raw === null || raw === undefined;
      const n = Math.round(Number(raw));
      if (empty || !Number.isFinite(n)) {
        if (f.required) return { error: `Заполните поле «${f.label}».` };
        continue;
      }
      if (f.system === "level" && (n < 1 || n > 1000)) return { error: "Укажите игровой уровень от 1 до 1000." };
      if (n < 0 || n > 1e7) return { error: `Поле «${f.label}»: значение вне диапазона.` };
      values[f.id] = n;
      continue;
    }
    const v = String(raw ?? "").trim();
    if (!v) {
      if (f.required) return { error: `Заполните поле «${f.label}».` };
      continue;
    }
    if (f.type === "screenshot") {
      const e = acadCheckLink(v);
      if (e) return { error: `«${f.label}»: ${e}.` };
      values[f.id] = v;
      continue;
    }
    if (f.type === "select") {
      if (!f.options.includes(v)) return { error: `Поле «${f.label}»: выберите вариант из списка.` };
      values[f.id] = v;
      continue;
    }
    if (v.length > 1000) return { error: `Поле «${f.label}»: слишком длинный ответ (до 1000 символов).` };
    values[f.id] = v;
    if (f.system === "nick") {
      if (!NICK_RE.test(v)) return { error: "Никнейм должен быть формата «Имя_Фамилия»." };
      nick = v;
    }
  }
  if (!nick) return { error: "В форме отсутствует системное поле игрового никнейма — сообщите руководству." };
  return { error: "", values, nick };
}

/* Публичное чтение формы (главная страница) */
async function opAcademyFormGet(se, db) {
  return okRes({ form: await loadForm(db) });
}

/* Сохранение формы (конструктор в /ptd) — право can_edit_academy_form */
async function opAcademyFormSave(se, db, body) {
  if (!canPerm(se.profile, "can_edit_academy_form", se.matrix))
    return deny("Нет права настраивать форму Академии.");
  const raw = body.form && typeof body.form === "object" ? body.form : {};
  const fieldsIn = Array.isArray(raw.fields) ? raw.fields : [];
  if (!fieldsIn.length) return errRes("invalid-argument", "Добавьте хотя бы одно поле.");
  if (fieldsIn.length > 40) return errRes("invalid-argument", "Слишком много полей (максимум 40).");
  const fields = [];
  const seen = new Set();
  for (const f of fieldsIn) {
    const nf = normalizeField(f);
    if (!nf.label) return errRes("invalid-argument", "У каждого поля должно быть название.");
    if (nf.type === "select" && !nf.options.length)
      return errRes("invalid-argument", `Поле «${nf.label}»: добавьте хотя бы один вариант выбора.`);
    if (seen.has(nf.id)) nf.id = newFieldId();
    seen.add(nf.id);
    fields.push(nf);
  }
  const nickField = fields.find(f => f.system === "nick");
  if (!nickField)
    return errRes("invalid-argument", "В форме обязано остаться системное поле игрового никнейма (по нему проверяется статус заявки).");
  nickField.type = "text";
  nickField.required = true;
  const saved = {
    title: String(raw.title || "").trim().slice(0, 160) || defaultAcademyForm().title,
    description: String(raw.description || "").trim().slice(0, 500),
    open: raw.open !== false,
    fields,
    updatedAt: Date.now(),
    updatedBy: se.profile.name || "",
  };
  await db.patch("academy_form/current", saved);
  return okRes({ form: { title: saved.title, description: saved.description, open: saved.open, fields: saved.fields } });
}

/* Отправка заявки (публично): honeypot → набор открыт → капча → ответы → лимит → дубли */
async function opAcademyApply(se, db, body, ctx) {
  const d = body.data || {};
  const fail = (code, msg) => errRes(code, msg);

  // 1. Honeypot: бот заполнил невидимое поле — молча «принимаем», но ничего не пишем
  if (String(d.websiteUrl || "").trim()) return okRes({ submitted: false });

  // 2. Набор открыт?
  const form = await loadForm(db);
  if (!form.open) return fail("recruitment-closed", "Набор в Полицейскую Академию временно приостановлен. Следите за объявлениями.");

  // 3. Капча: сверяем HMAC-подпись вопроса и ответ кандидата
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

  // 4. Ответы по АКТУАЛЬНОЙ форме (состав полей задаёт руководство в /ptd)
  const chk = validateAcademyAnswers(form, d.answers);
  if (chk.error) return fail("invalid-answers", chk.error);
  const nick = chk.nick;
  const nameNorm = nick.toLowerCase();

  // 5. Rate limit: IP + отпечаток браузера, состояние в Firestore
  const ip = String(ctx?.ip || "").slice(0, 80);
  const fp = String(d.fp || "").slice(0, 80);
  const rlId = (ip || fp) ? (await sha256Hex(`${ip}|${fp}`)).slice(0, 40) : "";
  if (rlId) {
    const rl = await db.get(`academy_rl/${rlId}`).catch(() => null);
    const left = rl?.at ? APPLY_RATE_MS - (Date.now() - Number(rl.at)) : 0;
    if (left > 0)
      return fail("rate-limited", `Заявку можно отправить не чаще раза в 10 минут. Повторите через ${Math.ceil(left / 60000)} мин.`);
  }

  // 6. Дубликат: заявка этого игрока уже «на рассмотрении»?
  const cur = await db.get(`academy_apps/${nameNorm}`).catch(() => null);
  if (cur && cur.status === "pending")
    return fail("duplicate-pending", `Заявка игрока «${nick}» уже находится на рассмотрении. Повторная отправка будет доступна после решения.`);

  // 7. Запись: ответы + снимок формы (анкета останется читаемой после правок формы)
  const levelField = form.fields.find(f => f.system === "level" || f.id === "level");
  const level = levelField ? Number(chk.values[levelField.id]) || 0 : 0;
  const now = Date.now();
  const code = (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "") : String(Math.random()).slice(2) + now)
    .slice(0, 8).toUpperCase();
  await db.patch(`academy_apps/${nameNorm}`, {
    nick, nameNorm, level,
    answers: chk.values,
    formSnapshot: form.fields,
    status: "pending", comment: "", reviewedBy: "", reviewedAt: 0,
    createdAt: now, updatedAt: now, ipHash: rlId.slice(0, 16), code,
  });
  if (rlId) await db.patch(`academy_rl/${rlId}`, { at: now }).catch(() => { /* лимит — не критично */ });
  return okRes({ submitted: true, code, nick });
}

/* Статус заявки по никнейму (публично) */
async function opAcademyStatus(se, db, body) {
  const nick = String(body.nick || "").trim();
  if (!NICK_RE.test(nick)) return errRes("invalid-nick", "Введите никнейм в формате «Имя_Фамилия».");
  const app = await db.get(`academy_apps/${nick.toLowerCase()}`).catch(() => null);
  if (!app) return errRes("not-found", "Заявка с таким никнеймом не найдена.", 404);
  return okRes({
    nick: app.nick, status: app.status, statusRu: ACAD_STATUS_RU[app.status] || app.status,
    comment: String(app.comment || ""), reviewedBy: String(app.reviewedBy || ""),
    reviewedAt: Number(app.reviewedAt) || 0, createdAt: Number(app.createdAt) || 0,
  });
}

/* Вкладка «Заявки в Академию» — право can_view_academy_apps */
async function opAcademyList(se, db) {
  if (!canPerm(se.profile, "can_view_academy_apps", se.matrix))
    return deny("Нет доступа к заявкам Академии.");
  const rows = await db.listAll("academy_apps");
  rows.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  return okRes(rows);
}

/* Решение по заявке — право can_review_academy_apps */
async function opAcademyReview(se, db, body) {
  const p = se.profile;
  if (!canPerm(p, "can_review_academy_apps", se.matrix))
    return deny("Нет права рассматривать заявки в Академию.");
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

/* ============================================================
   Матрица прав должностей (вкладка «Права должностей», только Developer)
   ============================================================ */
async function opRbacGet(se, db) {
  const matrix = normalizeMatrix(se.matrix);
  return okRes({
    matrix,
    positions: Object.entries(POSITIONS).map(([key, v]) => ({ key, level: v.level, title: v.title })),
    perms: PERM_KEYS.map(key => ({ key, label: PERM_LABELS[key] })),
    me: { position: positionOf(se.profile), level: levelOf(se.profile), perms: [...permSet(se.profile, matrix)] },
  });
}

async function opRbacSave(se, db, body) {
  if (!isDev(se.profile)) return deny("Настраивать матрицу прав может только разработчик.");
  const matrix = normalizeMatrix(body.matrix);
  await db.patch("rbac/roles", { matrix, updatedAt: Date.now(), updatedBy: se.profile.name || "" });
  return okRes({ matrix });
}

/* Назначение/смена должности: только ниже своей по уровню (Developer — любому) */
async function opAssignPosition(se, db, body) {
  const p = se.profile, me = se.userId || "";
  if (!canPerm(p, "can_manage_staff", se.matrix)) return deny("Нет права управлять составом.");
  const id = String(body.id || "");
  const pos = String(body.position || "");
  if (!POSITIONS[pos]) return errRes("invalid-argument", "Неизвестная должность.");
  if (!id) return errRes("invalid-argument", "Не указан сотрудник.");
  if (id === me) return deny("Нельзя изменить собственную должность.");
  const target = await db.get(`users/${id}`).catch(() => null);
  if (!target) return errRes("not-found", "Сотрудник не найден.", 404);
  const dev = isDev(p);
  if (positionOf(target) === "developer" && !dev) return deny("Нельзя изменить должность разработчика.");
  if (pos === "developer" && !dev) return deny("Назначить разработчика может только разработчик.");
  if (!dev) {
    if (levelOf(target) >= levelOf(p)) return deny("Управлять можно только сотрудниками ниже своей должности.");
    if (POSITIONS[pos].level >= levelOf(p)) return deny("Нельзя назначить должность не ниже своей.");
  }
  await db.patch(`users/${id}`, {
    position: pos,
    rank: POSITIONS[pos].title,
    role: pos === "developer" ? "developer" : (POSITIONS[pos].level >= 5 ? "chief" : "instructor"),
    positionUpdatedAt: Date.now(),
    positionUpdatedBy: p.name || "",
  });
  return okRes({ id, position: pos, rank: POSITIONS[pos].title });
}

/* Миграция существующих аккаунтов (идемпотентно, только Developer) */
async function opMigrateRbac(se, db) {
  if (!isDev(se.profile)) return deny("Миграцию может запускать только разработчик.");
  const rbac = await db.get("rbac/roles").catch(() => null);
  if (!rbac) {
    await db.patch("rbac/roles", { matrix: defaultMatrix(), updatedAt: Date.now(), updatedBy: se.profile.name || "" });
  }
  const users = await db.listAll("users");
  let migrated = 0, skipped = 0;
  for (const u of users) {
    if (POSITIONS[String(u.position || "")]) { skipped++; continue; }
    const pos = positionOf(u);
    await db.patch(`users/${u.id}`, {
      position: pos,
      rank: POSITIONS[pos].title,
      role: pos === "developer" ? "developer" : (POSITIONS[pos].level >= 5 ? "chief" : "instructor"),
      migratedAt: Date.now(),
    });
    migrated++;
  }
  const matrix = await loadMatrix(db);
  return okRes({ migrated, skipped, total: users.length, matrix });
}

/* ---------- Точка входа ---------- */
const OPS = {
  login: opLogin, registerDev: opRegisterDev, setupStatus: opSetupStatus,
  list: opList, get: opGet, set: opSet, add: opAdd, update: opUpdate, delete: opDelete,
  review: opReview, deduct: opDeduct,
  academyCaptcha: opAcademyCaptcha, academyApply: opAcademyApply, academyStatus: opAcademyStatus,
  academyList: opAcademyList, academyReview: opAcademyReview,
  academyFormGet: opAcademyFormGet, academyFormSave: opAcademyFormSave,
  rbacGet: opRbacGet, rbacSave: opRbacSave, assignPosition: opAssignPosition, migrateRbac: opMigrateRbac,
};
const PUBLIC_OPS = new Set([
  "login", "registerDev", "setupStatus",
  "academyCaptcha", "academyApply", "academyStatus", "academyFormGet", // главная — без входа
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
