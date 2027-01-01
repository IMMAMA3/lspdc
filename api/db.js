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
//  Формы заявлений — динамические, две независимые:
//    academy_form/current  → заявки в Полицейскую Академию (academy_apps)
//    contract_form/current → заявки на контрактную службу (contract_apps)
// ============================================================
export const config = { runtime: "edge" };

import { firebaseConfig } from "../firebase-config.js";

const PROJECT = firebaseConfig.projectId;
const API_KEY = firebaseConfig.apiKey;
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const IDP_SIGNUP = "https://identitytoolkit.googleapis.com/v1/accounts:signUp";
const IDP_TOKEN = "https://securetoken.googleapis.com/v1/token";

const CORS = { "access-control-allow-origin": "*", "access-control-max-age": "86400" };
/* Никакого кэша: каждое чтение — свежие данные из Firestore (иначе после
   «Назначить»/«Сохранить» браузер и CDN Vercel отдавали старую версию и
   изменения «откатывались»). */
const NO_STORE = {
  "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
  "cdn-cache-control": "no-store",
  "vercel-cdn-cache-control": "no-store",
  pragma: "no-cache",
  expires: "0",
  vary: "Origin",
};
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { ...CORS, ...NO_STORE, "content-type": "application/json; charset=utf-8" },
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
    /* PATCH = ЧАСТИЧНОЕ обновление (updateMask) — остальные поля документа
       сохраняются. Раньше PATCH без updateMask полностью заменял документ,
       из-за чего при смене должности пропадали login/name/salt/passHash,
       а формы и матрица прав «откатывались» к дефолту. */
    async patch(p, fields, { merge = true } = {}) {
      const keys = Object.keys(fields || {});
      if (!keys.length) return null;
      const mask = merge ? "&" + keys.map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join("&") : "";
      const r = await call(path(p, mask), {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ fields: toFields(fields) }),
      });
      return docToPlain(await mustJson(r, "Firestore"));
    },
    /* Полная замена документа (только для создания/явной перезаписи) */
    async replace(p, fields) {
      const r = await call(path(p), {
        method: "PATCH", headers: { "content-type": "application/json" },
        body: JSON.stringify({ fields: toFields(fields) }),
      });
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
    /* Последние N документов по полю (orderBy + limit) — Firestore читает
       только нужные документы, а не всю коллекцию (экономия квоты) */
    async listRecent(col, field, limit = 200) {
      const r = await call(`${BASE}:runQuery?key=${API_KEY}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          structuredQuery: {
            from: [{ collectionId: col, allDescendants: false }],
            orderBy: [{ field: { fieldPath: field }, direction: "DESCENDING" }],
            limit,
          },
        }),
      });
      const j = await mustJson(r, "Firestore");
      return (Array.isArray(j) ? j : []).filter(e => e.document).map(e => docToPlain(e.document));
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
  can_view_academy_apps:    "Просмотр заявок (Академия и Контракт)",
  can_review_academy_apps:  "Одобрение / отклонение заявок (Академия и Контракт)",
  can_edit_academy_form:    "Настройка форм заявлений и приём (Академия и Контракт)",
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

/* ============================================================
   СТРОГИЕ ПОЛЯ СОТРУДНИКА (единый источник правды)
     nickname — игровой ник «Имя_Фамилия» (ЛОГИН ОТОБРАЖЕНИЯ, колонка «Сотрудник»)
     login    — логин для входа (колонка «Логин»)
     password — только на вход; в БД хранится salt + passHash
     role     — одна из 7 должностей PTD или developer
   ============================================================ */
const NICK_STRICT = /^[A-Za-zА-Яа-яЁё]{2,20}[_ ][A-Za-zА-Яа-яЁё]{2,20}$/;
const LOGIN_STRICT = /^[A-Za-z0-9._-]{3,32}$/;
const trimStr = (v, max = 160) => String(v ?? "").trim().slice(0, max);
const normNick = v => trimStr(v, 41).replace(/\s+/g, "_");
const normLoginIn = v => trimStr(v, 32).toLowerCase();
const isNick = v => NICK_STRICT.test(String(v ?? "").trim());
const isLogin = v => LOGIN_STRICT.test(String(v ?? "").trim());
const readableName = nick => String(nick || "").replace(/_/g, " ").trim();

/* Публичный вид сотрудника (без salt/passHash) — список, профиль, ответы API */
function safeUser(u) {
  if (!u) return null;
  const pos = positionOf(u);
  const nick = u.nickname || u.name || u.login || "";
  return {
    id: u.id,
    nickname: nick,
    name: u.name || readableName(u.nickname) || u.login || "",
    login: u.login || u.email || "",
    position: pos,
    positionLevel: POSITIONS[pos]?.level || 0,
    positionTitle: POSITIONS[pos]?.title || u.rank || "—",
    rank: POSITIONS[pos]?.title || u.rank || "—",
    role: u.role || (pos === "developer" ? "developer" : "instructor"),
    perms: u.perms && typeof u.perms === "object" ? u.perms : {},
    positionUpdatedAt: Number(u.positionUpdatedAt) || 0,
    positionUpdatedBy: String(u.positionUpdatedBy || ""),
    createdAt: Number(u.createdAt) || 0,
  };
}

async function hashPassword(pass) {
  const salt = crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random();
  return { salt, passHash: await sha256Hex(`${salt}:${String(pass)}`) };
}

/* Валидация «сырых» полей сотрудника → { error } | { nick, log } */
function checkStaffInput({ nickname, login, password, role }) {
  const nick = normNick(nickname);
  const log = normLoginIn(login);
  if (!isNick(nick)) return { error: "Игровой никнейм — формат «Имя_Фамилия» (например Loys_Surolev)." };
  if (!isLogin(log)) return { error: "Логин: 3–32 символа — латиница, цифры и . _ -" };
  if (password !== undefined && String(password ?? "").length < 6) return { error: "Пароль минимум 6 символов." };
  if (role !== undefined && !POSITIONS[String(role)]) return { error: "Выберите должность из списка PTD." };
  return { nick, log };
}

const loginKeysOf = u => [u?.login, u?.email, u?.nickname, u?.name]
  .map(v => String(v || "").toLowerCase()).filter(Boolean);

async function findUserForLogin(db, input) {
  const users = await db.listAll("users");
  const raw = String(input || "").trim();
  const norm = normLogin(raw);
  let user = users.find(u => loginKeysOf(u).includes(raw.toLowerCase()));
  if (!user) user = users.find(u => loginKeysOf(u).some(v => normLogin(v) === norm));
  return user || null;
}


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

/* ============================================================
   Долгоживущая сессия (30 дней) — HMAC-токен поверх Firebase-сессии.
   Firebase idToken живёт 1 час, анонимная сессия может смениться при
   обновлении токена → без этого токена «сессия истекала» сама по себе.
   Секрет детерминированный (на базе конфига проекта) — не требует env,
   поэтому не бывает «несовпадения JWT_SECRET» между деплоями.
   ============================================================ */
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 дней
const SESSION_SECRET = "lspd-session-v1|" + String(firebaseConfig.projectId || "lspd-center") + "|" + String(firebaseConfig.apiKey || "");

const b64uEnc = s => btoa(unescape(encodeURIComponent(s))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64uDec = t => decodeURIComponent(escape(atob(String(t).replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, ""))));

/* Токен сессии: { uid, nickname, login, role, exp } + HMAC-подпись */
async function signSession(user) {
  const payload = {
    uid: user.id,
    nickname: user.nickname || user.name || "",
    login: user.login || user.email || "",
    role: positionOf(user),
    exp: Date.now() + SESSION_TTL_MS,
  };
  const body = b64uEnc(JSON.stringify(payload));
  return `${body}.${await hmacHex(`session:${SESSION_SECRET}:${body}`)}`;
}

async function readSessionToken(token) {
  const [body, mac] = String(token || "").split(".");
  if (!body || !mac) return null;
  const expected = await hmacHex(`session:${SESSION_SECRET}:${body}`);
  if (expected !== mac) return null;                    // подпись не сходится
  try {
    const p = JSON.parse(b64uDec(body));
    if (!p || !p.uid) return null;
    if (Number(p.exp) <= Date.now()) return null;       // срок истёк (30 дней)
    return p;
  } catch { return null; }
}

/* Чтение с ретраем: сбой Firestore не должен выглядеть как «нет сессии» */
async function readWithRetry(db, path, attempts = 2) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    try { return await db.get(path); } catch (ex) { last = ex; }
  }
  throw last || Object.assign(new Error("Firestore недоступен"), { code: "unavailable" });
}

/* Сессия = uids/{localId} -> userId -> профиль + актуальная матрица прав.
   Быстрый путь: валидный 30-дневный токен уже содержит uid — не тратим лишнее
   чтение Firestore на uids (это была основная причина 429 resource-exhausted).
   Если привязка потеряна (обновился anon-сеанс Firebase), но клиент прислал
   валидный session-токен — привязка восстанавливается автоматически. */
async function getSession(db, body = {}) {
  const tokenUser = await readSessionToken(body?.session);

  // --- Быстрый путь по токену: 2 чтения (users + rbac) вместо 3 ---
  if (tokenUser?.uid) {
    let profile = null;
    try { profile = await readWithRetry(db, `users/${tokenUser.uid}`); }
    catch { throw Object.assign(new Error("Firestore upstream timeout"), { code: "unavailable" }); }
    if (!profile) return { userId: tokenUser.uid, profile: null, matrix: defaultMatrix() };
    const matrix = await loadMatrix(db).catch(() => defaultMatrix());
    return { userId: tokenUser.uid, profile, matrix };
  }

  // --- Медленный путь (клиент без токена): привязка uids ---
  let bind = null;
  let bindError = null;
  try { bind = await readWithRetry(db, `uids/${db.localId}`); }
  catch (ex) { bindError = ex; }

  let userId = bind?.userId || "";
  if (!userId && bindError) {
    // база не ответила — это НЕ потеря сессии, пусть клиент повторит
    throw Object.assign(new Error("Firestore upstream timeout"), { code: "unavailable" });
  }
  if (!userId) return { userId: "", profile: null, matrix: defaultMatrix() };

  let profile = null;
  try { profile = await readWithRetry(db, `users/${userId}`); }
  catch { throw Object.assign(new Error("Firestore upstream timeout"), { code: "unavailable" }); }
  if (!profile) return { userId, profile: null, matrix: defaultMatrix() };

  const matrix = await loadMatrix(db).catch(() => defaultMatrix());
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
    nickname: safe.nickname || safe.name || safe.login || "",
    name: safe.name || readableName(safe.nickname) || safe.login || "",
    login: safe.login || safe.email || "",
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
  // Войти можно по логину, email или игровому никнейму
  const user = await findUserForLogin(db, login);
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
  // nickname/login/role попадают в долгоживущий session-токен (30 дней)
  return okRes({ ...profileView(user, matrix), session: await signSession(user) });
}

/* Проверка текущей сессии (аналог /api/auth/me): подтверждает долгоживущий
   токен, при необходимости восстанавливает привязку uids и продлевает срок. */
async function opSessionCheck(se, db, body) {
  const payload = await readSessionToken(body?.session);
  if (!payload) return errRes("unauthenticated", "Сессия недействительна. Войдите заново.", 401);
  let profile = se.profile && se.profile.id === payload.uid ? se.profile : null;
  if (!profile) profile = await db.get(`users/${payload.uid}`).catch(() => null);
  if (!profile) return errRes("unauthenticated", "Аккаунт не найден. Войдите заново.", 401);
  await db.bind(profile.id).catch(() => { });
  const matrix = await loadMatrix(db).catch(() => defaultMatrix());
  return okRes({ ...profileView(profile, matrix), session: await signSession(profile) });
}

async function opRegisterDev(se, db, body) {
  const users = await db.listAll("users");
  /* Единственная инициализация: только когда база ПОЛНОСТЬЮ пустая.
     Ничего существующего не перезаписываем. */
  if (users.length > 0) return errRes("permission-denied", "Инициализация уже выполнена — база не пуста.", 403);
  const login = normLoginIn(body.login);
  const pass = String(body.pass ?? "").trim();
  const v = checkStaffInput({ nickname: body.nickname || body.name, login, password: pass, role: "developer" });
  if (v.error) return errRes("invalid-argument", v.error);
  const { salt, passHash } = await hashPassword(pass);
  const perms = { approve: true, edit_reports: true, create_instructors: true, build_forms: true, set_payouts: true, manage_balance: true };
  // ID аккаунта = localId анонимной сессии (правило саморегистрации)
  const created = await db.patch(`users/${db.localId}`, {
    nickname: v.nick, name: readableName(v.nick), login: v.log, email: v.log,
    salt, passHash,
    role: "developer", position: "developer", rank: POSITIONS.developer.title, perms,
    createdAt: Date.now(),
  });
  await db.bind(created.id);
  await db.patch("setup/status", { initialized: true, developer: created.id, initializedAt: Date.now() });
  // Матрица прав по умолчанию — создаём ТОЛЬКО если её ещё нет
  const rbac = await db.get("rbac/roles").catch(() => null);
  if (!rbac?.matrix) {
    await db.patch("rbac/roles", { matrix: defaultMatrix(), updatedAt: Date.now(), updatedBy: readableName(v.nick) });
  }
  return okRes({ ...profileView(created, await loadMatrix(db)), session: await signSession(created) });
}

const opSetupStatus = async (se, db) => {
  const users = await db.listAll("users").catch(() => []);
  const marker = await db.get("setup/status").catch(() => null);
  return okRes({
    done: users.length > 0,
    // bootstrap разрешён только если сотрудников нет вообще (дефолты не перетирают данные)
    canBootstrap: users.length === 0,
    initialized: !!marker?.initialized,
  });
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
  // Сотрудники уходят клиенту БЕЗ соли/хэша пароля (утечка исключена)
  if (col === "users") rows = rows.map(u => safeUser(u));
  return okRes(rows);
}

/* ---------- CRUD с проверкой прав ---------- */
/* Создание сотрудника со СТРОГИМИ полями: nickname, login, password, role.
   Права: Developer или руководство с can_manage_staff (только ниже своей должности). */
async function opStaffCreate(se, db, body) {
  const p = se.profile;
  const role = String(body.role || body.position || "student");
  const v = checkStaffInput({
    nickname: body.nickname || body.name,
    login: body.login || body.email,
    password: body.password ?? body.pass,
    role,
  });
  if (v.error) return errRes("invalid-argument", v.error);
  if (!(isDev(p) || canPerm(p, "can_manage_staff", se.matrix)))
    return deny("Создавать аккаунты может руководство с правом «Управление составом» или Developer.");
  if (role === "developer" && !isDev(p)) return deny("Создать разработчика может только разработчик.");
  if (!isDev(p) && POSITIONS[role].level >= levelOf(p))
    return deny("Создавать можно только сотрудников ниже своей должности.");

  const users = await db.listAll("users");
  if (users.some(u => normLoginIn(u.login || u.email) === v.log))
    return errRes("already-exists", "Такой логин уже занят.");
  if (users.some(u => normNick(u.nickname || u.name).toLowerCase() === v.nick.toLowerCase()))
    return errRes("already-exists", "Такой игровой никнейм уже занят.");

  const { salt, passHash } = await hashPassword(body.password ?? body.pass);
  const id = crypto.randomUUID ? crypto.randomUUID() : "u_" + Date.now().toString(36);
  const rec = {
    nickname: v.nick,
    name: readableName(v.nick),
    login: v.log,
    email: v.log,
    salt,
    passHash,
    position: role,
    rank: POSITIONS[role].title,
    role: role === "developer" ? "developer" : (POSITIONS[role].level >= 5 ? "chief" : "instructor"),
    perms: isDev(p) && body.perms && typeof body.perms === "object"
      ? Object.fromEntries(LEGACY_PERM_KEYS.filter(k => body.perms[k] === true).map(k => [k, true]))
      : {},
    createdAt: Date.now(),
    createdBy: p.nickname || p.name || "",
  };
  const created = await db.patch(`users/${id}`, rec); // merge-PATCH по новому id = создание
  return okRes({ user: safeUser(created || { id, ...rec }) });
}

/* Изменение сотрудника: ник / логин / пароль / должность. Всё через merge-PATCH,
   поэтому остальные поля документа не теряются (баг «пропали ники и логины»). */
async function opStaffUpdate(se, db, body) {
  const p = se.profile;
  const id = String(body.id || "");
  if (!id) return errRes("invalid-argument", "Не указан сотрудник.");
  const target = await db.get(`users/${id}`).catch(() => null);
  if (!target) return errRes("not-found", "Сотрудник не найден.", 404);

  const dev = isDev(p);
  const mayManage = dev || (canPerm(p, "can_manage_staff", se.matrix) && levelOf(target) < levelOf(p));
  if (!mayManage) return deny("Недостаточно прав для изменения этого сотрудника.");
  if (positionOf(target) === "developer" && !dev) return deny("Нельзя изменить аккаунт разработчика.");

  const patch = {};
  const users = (body.nickname !== undefined || body.login !== undefined) ? await db.listAll("users") : [];

  if (body.nickname !== undefined) {
    const nick = normNick(body.nickname);
    if (!isNick(nick)) return errRes("invalid-argument", "Игровой никнейм — формат «Имя_Фамилия».");
    if (users.some(u => u.id !== id && normNick(u.nickname || u.name).toLowerCase() === nick.toLowerCase()))
      return errRes("already-exists", "Такой игровой никнейм уже занят.");
    patch.nickname = nick;
    patch.name = readableName(nick);
  }
  if (body.login !== undefined) {
    const log = normLoginIn(body.login);
    if (!isLogin(log)) return errRes("invalid-argument", "Логин: 3–32 символа (латиница, цифры, . _ -).");
    if (users.some(u => u.id !== id && normLoginIn(u.login || u.email) === log))
      return errRes("already-exists", "Такой логин уже занят.");
    patch.login = log;
    patch.email = log;
  }
  if (body.password) {
    if (String(body.password).length < 6) return errRes("invalid-argument", "Пароль минимум 6 символов.");
    const { salt, passHash } = await hashPassword(body.password);
    patch.salt = salt;
    patch.passHash = passHash;
  }
  if (body.role !== undefined || body.position !== undefined) {
    const role = String(body.role || body.position);
    if (!POSITIONS[role]) return errRes("invalid-argument", "Неизвестная должность.");
    if (id === (se.userId || "")) return deny("Нельзя изменить собственную должность — попросите руководство или Developer.");
    if (role === "developer" && !dev) return deny("Назначить разработчика может только разработчик.");
    if (!dev && POSITIONS[role].level >= levelOf(p)) return deny("Нельзя назначить должность не ниже своей.");
    patch.position = role;
    patch.rank = POSITIONS[role].title;
    patch.role = role === "developer" ? "developer" : (POSITIONS[role].level >= 5 ? "chief" : "instructor");
    patch.positionUpdatedAt = Date.now();
    patch.positionUpdatedBy = p.nickname || p.name || "";
  }
  if (!Object.keys(patch).length) return errRes("invalid-argument", "Нет изменений для сохранения.");

  await db.patch(`users/${id}`, patch);
  const fresh = await db.get(`users/${id}`).catch(() => null);
  return okRes({ user: safeUser(fresh || { ...target, ...patch }) });
}

async function opSet(se, db, body) { // создать/перезаписать документ (merge — объединение)
  const col = String(body.col || ""), id = String(body.id || ""), data = body.data || {};
  if (!WRITE_COLS.has(col)) return errRes("invalid-argument", "Коллекция недоступна: " + col);
  const cur = await db.get(`${col}/${id}`).catch(() => null);
  const isCreate = cur === null;
  const p = se.profile, me = se.userId || "";

  if (col === "users") {
    // Любая запись сотрудника идёт через строгие операции (единые поля)
    if (isCreate)
      return opStaffCreate(se, db, {
        ...data,
        nickname: data.nickname || data.name,
        login: data.login || data.email,
        password: data.password ?? data.pass,
        role: data.position || data.role,
      });
    if (!isDev(p)) return deny("Изменять аккаунты может только разработчик.");
    return opStaffUpdate(se, db, {
      id,
      nickname: data.nickname,
      login: data.login,
      password: data.password,
      role: data.position || data.role,
    });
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
    return opStaffUpdate(se, db, { id, ...data, role: data.position || data.role });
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
   Единый снимок кабинета ОДНИМ запросом (вместо 8 отдельных вызовов).
   Это главный фикс ошибки «Слишком много запросов»: раньше каждый тик
   опроса порождал 8 Edge-вызовов, и каждый читал uids + users + rbac →
   быстро упирались в квоту Firestore (429 resource-exhausted).
   ============================================================ */
async function opSync(se, db) {
  const p = se.profile;
  if (!p) return deny("Сессия не найдена.");
  const pick = async (col, extra = {}) => {
    const r = await opList(se, db, { col, ...extra });
    return r.ok ? r.data : null;
  };
  const [users, balances, reports] = await Promise.all([
    pick("users"),
    pick("balances"),
    pick("reports", { sort: { field: "submittedAt", desc: true } }),
  ]);
  // history: последние 200 записей запросом с лимитом (а не чтение всей коллекции)
  let history = null;
  try { history = await db.listRecent("history", "at", 200); }
  catch { history = await pick("history", { limit: 200, sort: { field: "at", desc: true } }); }
  const getCurrent = async col => {
    const r = await opGet(se, db, { col, id: "current" });
    return r.ok ? r.data : null;
  };
  const out = {
    users, balances, history, reports,
    form: await getCurrent("form"),
    payouts: await getCurrent("payouts"),
    integrations: await getCurrent("integrations"),
  };
  if (canPerm(p, "can_view_academy_apps", se.matrix)) {
    const r = await opAcademyList(se, db, {});
    out.academy = r.ok ? r.data : null;
  }
  return okRes(out);
}

/* ============================================================
   Публичные заявления: ДВА независимых направления
     1) Полицейская Академия  — форма academy_form/current  → заявки academy_apps/{ник}
     2) Контрактная служба    — форма contract_form/current → заявки contract_apps/{ник}
   Каждое направление имеет свой список полей, свой статус приёма (open) и
   свой ярлык; общие правила: honeypot, капча, rate limit, блокировка дублей.
   ============================================================ */
const ACAD_STATUS_RU = { pending: "На рассмотрении", approved: "Одобрено", rejected: "Отклонено" };
const APPLY_RATE_MS = 10 * 60 * 1000;   // 1 заявка раз в 10 минут (на направление)
const CAPTCHA_TTL_MS = 15 * 60 * 1000;  // капча действительна 15 минут
const CAPTCHA_SECRET = String(firebaseConfig.apiKey || "").slice(0, 16) + "|lspd-academy-v1";
const NICK_RE = /^[A-Za-zА-Яа-яЁё]{2,20}_[A-Za-zА-Яа-яЁё]{2,20}$/;
const FORM_TYPES = ["text", "number", "screenshot", "select"];
const newFieldId = () => "f_" + (crypto.randomUUID
  ? crypto.randomUUID().replace(/-/g, "").slice(0, 10)
  : String(Date.now()).slice(-10));

/* Общие поля обоих направлений (никнейм и уровень — системные: по никнейму
   работают проверка статуса и блокировка дублей, по уровню — фильтры в /ptd) */
const F_NICK = { id: "nick", system: "nick", type: "text", label: "Ваш игровой никнейм", placeholder: "John_Carter", required: true, options: [] };
const F_LEVEL = { id: "level", system: "level", type: "number", label: "Ваш игровой уровень", placeholder: "12", required: true, options: [] };
const F_PASS = { id: "passport", type: "screenshot", label: "Скриншот паспорта", placeholder: "https://imgur.com/…  (/pass + /time)", required: true, options: [] };
const F_LIC = { id: "licenses", type: "screenshot", label: "Скриншот лицензий", placeholder: "https://imgur.com/…  (/licenses + /time)", required: true, options: [] };
const F_SKILL = { id: "skills", type: "screenshot", label: "Скриншот навыков владения оружием", placeholder: "https://imgur.com/…  (/myskill + /time)", required: true, options: [] };

/* ---------- Контрактная служба: 4 секции / 17 полей (регламент) ---------- */
const CONTRACT_SECTIONS = {
  1: "I. Контактная информация",
  2: "II. Персональная информация",
  3: "III. ООС Информация",
  4: "IV. Соглашение и подпись",
};
const YES_NO = ["Да", "Нет"];
const AGREEMENT_RULES = "Я соглашаюсь со всеми правилами и условиями полицейского департамента. " +
  "Также уверяю, что все данные мною ответы в этой заявке являются правдивыми, " +
  "и я не имею конфликтов с департаментом, а также не состою в черном списке";

const cf = (id, section, label, extra = {}) => ({
  id, section, label, type: "text", required: true, options: [], ...extra,
});

/* Стандартный шаблон контракта: правится в конструкторе /ptd, id полей
   фиксированы — по ним строится BB-код для форума и синтетический ник. */
const CONTRACT_FIELDS = () => [
  /* I. Контактная информация */
  cf("firstName", 1, "Ваше полное имя", { system: "firstName", placeholder: "John" }),
  cf("lastName", 1, "Ваша полная фамилия", { system: "lastName", placeholder: "Carter" }),
  cf("birthDate", 1, "Дата вашего рождения", { placeholder: "01.01.99" }),
  cf("gender", 1, "Ваш пол", { type: "select", options: ["Мужской", "Женский"] }),
  cf("phone", 1, "Контактный телефон", { placeholder: "555-0123" }),
  /* II. Персональная информация */
  cf("hasGroundLicense", 2, "Имеется ли у Вас разрешение на владение наземным транспортом?", { type: "select", options: YES_NO }),
  cf("hasAirLicense", 2, "Имеется ли у Вас лицензия на управления авиацией?", { type: "select", options: YES_NO }),
  cf("hasWeaponLicense", 2, "Имеется ли у Вас лицензия на ношение огнестрельного оружия?", { type: "select", options: YES_NO }),
  cf("priorService", 2, "Служили ли Вы в силовых структурах? [ Если да, перечислите в каких ]", { placeholder: "Нет / LSPD, 2023" }),
  /* III. ООС Информация */
  cf("level", 3, "Ваш игровой уровень", { type: "number", system: "level", placeholder: "12" }),
  cf("passport", 3, "Скриншот паспорта", { type: "screenshot", placeholder: "https://imgur.com/…  (/showpass + /time)" }),
  cf("licenses", 3, "Скриншот лицензий", { type: "screenshot", placeholder: "https://imgur.com/…  (/licenses + /time)" }),
  cf("skills", 3, "Скриншот навыков владения оружием", { type: "screenshot", placeholder: "https://imgur.com/…  (/myskill + /time)" }),
  /* IV. Соглашение и подпись */
  cf("agreeRules", 4, AGREEMENT_RULES, { type: "select", options: YES_NO, system: "agree" }),
  cf("agreeTerms", 4, "Я принимаю условия данного заявления", { type: "select", options: YES_NO, system: "agree" }),
  cf("date", 4, "Дата заполнения", { placeholder: "дд.мм.гг", system: "date", required: false }),
  cf("signature", 4, "Подпись", { placeholder: "John Carter" }),
];

/* Реестр направлений приёма. Порядок ключей = порядок блоков на главной. */
const APP_KINDS = {
  academy: {
    key: "academy",
    label: "Академия",
    fullLabel: "Полицейская Академия",
    badge: "🎓",
    formDoc: "academy_form/current",
    appCol: "academy_apps",
    defaultOpen: true,   // по ТЗ: Академия открыта по умолчанию
    defaultTitle: "Заявление в Полицейскую Академию LSPD",
    defaultDescription: "Заполните форму — руководство PTD рассмотрит заявку. Скриншоты загрузите на Imgur (imgur.com) или Yapx (yapx.ru) и вставьте прямые ссылки.",
    defaultFields: () => [F_NICK, F_LEVEL, F_PASS, F_LIC, F_SKILL],
  },
  contract: {
    key: "contract",
    label: "Контракт",
    fullLabel: "Контрактная служба",
    badge: "📄",
    formDoc: "contract_form/current",
    appCol: "contract_apps",
    defaultOpen: false,  // по ТЗ: контрактная служба закрыта по умолчанию
    defaultTitle: "CONTRACT SERVICE AND INITIAL SCREENING FORM",
    defaultDescription: "Заполните все 4 секции формы. Скриншоты загрузите на Imgur (imgur.com) или Yapx (yapx.ru), обязательно с командой /time. Заявка автоматически связывается с ником «Имя_Фамилия» из первых двух полей.",
    defaultFields: () => CONTRACT_FIELDS(),
  },
};
const KIND_KEYS = Object.keys(APP_KINDS);
const DEFAULT_KIND = "academy";
const kindOf = k => (APP_KINDS[String(k ?? "").trim()] || null);
const otherKindOf = key => (key === "academy" ? APP_KINDS.contract : APP_KINDS.academy);

/* Форма по умолчанию (регламент LSPD) для указанного направления */
function defaultFormOf(kind) {
  const def = APP_KINDS[kind] || APP_KINDS[DEFAULT_KIND];
  return {
    kind: def.key,
    kindLabel: def.label,
    title: def.defaultTitle,
    description: def.defaultDescription,
    open: def.defaultOpen,
    fields: def.defaultFields(),
  };
}


function normalizeField(f) {
  const type = FORM_TYPES.includes(f?.type) ? f.type : "text";
  const options = type === "select"
    ? (Array.isArray(f?.options) ? f.options : []).map(o => String(o).trim().slice(0, 120)).filter(Boolean).slice(0, 30)
    : [];
  const field = {
    id: String(f?.id || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || newFieldId(),
    label: String(f?.label || "").trim().slice(0, 400),
    placeholder: String(f?.placeholder || "").trim().slice(0, 200),
    type,
    required: f?.required !== false,
    options,
  };
  // Секция формы (1–4) — для группировки на главной и в BB-коде
  const sec = Number(f?.section);
  if (Number.isInteger(sec) && sec >= 1 && sec <= 9) field.section = sec;
  // Системные поля: ник/уровень + синтетический ник из имени и фамилии + согласия
  const SYSTEM_KEYS = ["nick", "level", "firstName", "lastName", "agree", "date"];
  if (SYSTEM_KEYS.includes(f?.system)) field.system = f.system;
  return field;
}

/* Актуальная форма направления: документ из БД, а при его отсутствии — регламент.
   Формы независимы: правка полей Академии не меняет поля Контракта. */
async function loadForm(db, kind = DEFAULT_KIND) {
  const def = APP_KINDS[kind] || APP_KINDS[DEFAULT_KIND];
  const fallback = defaultFormOf(def.key);
  const doc = await db.get(def.formDoc).catch(() => null);
  if (!doc) return fallback;
  const fields = (Array.isArray(doc.fields) ? doc.fields : []).map(normalizeField).filter(f => f.label);
  if (!fields.length) return fallback;
  // Ник: либо явное поле nick, либо пара «Имя» + «Фамилия» (контракт) — иначе добавим nick
  const hasNick = fields.some(f => f.system === "nick");
  const hasNamePair = fields.some(f => f.system === "firstName") && fields.some(f => f.system === "lastName");
  if (!hasNick && !hasNamePair) {
    fields.unshift({ ...F_NICK });
  }
  return {
    kind: def.key,
    kindLabel: def.label,
    title: String(doc.title || fallback.title),
    description: String(doc.description || ""),
    open: typeof doc.open === "boolean" ? doc.open : def.defaultOpen,
    fields,
  };
}

/* Публичный вид формы (без служебных полей документа) */
const formView = (saved, def) => ({
  kind: def.key,
  kindLabel: def.label,
  title: saved.title,
  description: saved.description,
  open: saved.open,
  fields: saved.fields,
});

/* Обе формы сразу — главная страница рисует два независимых раздела */
async function loadForms(db) {
  const forms = {};
  for (const key of KIND_KEYS) forms[key] = await loadForm(db, key);
  return forms;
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

/* Валидация ответов по АКТУАЛЬНОЙ форме → { error, values, nick }
   Ник берётся из системного поля nick, а если его нет — синтезируется
   из «Имя» + «Фамилия» (форма контрактной службы). */
function validateAcademyAnswers(form, answersIn) {
  const answers = answersIn && typeof answersIn === "object" ? answersIn : {};
  const values = {};
  const sys = key => form.fields.find(f => f.system === key);
  const nickField = sys("nick");
  const firstField = sys("firstName");
  const lastField = sys("lastName");
  const dateField = sys("date");
  let nick = "";
  let first = "";
  let last = "";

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
    let v = String(raw ?? "").trim();
    if (!v) {
      // дата заполнения — подставляем текущую, если поле оставили пустым
      if (f.system === "date") {
        v = new Date().toLocaleDateString("ru-RU");
        values[f.id] = v;
        continue;
      }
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
      if (f.system === "agree" && v !== "Да")
        return { error: "Для отправки заявки необходимо согласие — выберите «Да» в разделе «Соглашение»." };
      values[f.id] = v;
      continue;
    }
    if (v.length > 1000) return { error: `Поле «${f.label}»: слишком длинный ответ (до 1000 символов).` };
    values[f.id] = v;
    if (f.system === "nick") {
      if (!NICK_RE.test(v)) return { error: "Никнейм должен быть формата «Имя_Фамилия»." };
      nick = v;
    }
    if (f.system === "firstName") first = v;
    if (f.system === "lastName") last = v;
  }

  // Синтетический ник «Имя_Фамилия» (заявка и проверка статуса по нему)
  if (!nick && first && last) {
    const syn = normNick(`${first}_${last}`);
    if (!NICK_RE.test(syn))
      return { error: "Имя и фамилия должны содержать только буквы (например John_Carter)." };
    nick = syn;
  }
  if (!nick) return { error: "В форме нет игрового никнейма (поля «Имя» и «Фамилия») — сообщите руководству." };
  if (dateField && !values[dateField.id]) values[dateField.id] = new Date().toLocaleDateString("ru-RU");
  return { error: "", values, nick };
}

/* Публичное чтение форм (главная страница). Без kind — обе формы сразу. */
async function opAcademyFormGet(se, db, body) {
  const only = kindOf(body?.kind);
  if (only) {
    const form = await loadForm(db, only.key);
    return okRes({ form, forms: { [only.key]: form } });
  }
  const forms = await loadForms(db);
  return okRes({ forms, form: forms[DEFAULT_KIND] }); // form — обратная совместимость
}

/* Сохранение формы направления (конструктор в /ptd) — право can_edit_academy_form */
async function opAcademyFormSave(se, db, body) {
  if (!canPerm(se.profile, "can_edit_academy_form", se.matrix))
    return deny("Нет права настраивать формы заявлений.");
  const def = kindOf(body?.kind) || APP_KINDS[DEFAULT_KIND];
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
  const nameFields = fields.filter(f => f.system === "firstName" || f.system === "lastName");
  if (!nickField && nameFields.length < 2)
    return errRes("invalid-argument", "В форме нужен либо никнейм, либо пара полей «Имя» + «Фамилия» — по ним проверяется статус заявки и блокируются дубли.");
  if (nickField) {
    nickField.type = "text";
    nickField.required = true;
  } else {
    // ник синтезируется из имени и фамилии → оба поля обязательны и текстовые
    nameFields.forEach(f => { f.type = "text"; f.required = true; });
  }
  const prev = await db.get(def.formDoc).catch(() => null);
  const saved = {
    kind: def.key,
    title: String(raw.title || "").trim().slice(0, 160) || String(prev?.title || "").slice(0, 160) || def.defaultTitle,
    description: String(raw.description || "").trim().slice(0, 500),
    // Статус приёма меняется отдельными переключателями (opAcademyOpenSet) —
    // сохранение формы его не сбрасывает
    open: typeof raw.open === "boolean"
      ? raw.open
      : (typeof prev?.open === "boolean" ? prev.open : def.defaultOpen),
    fields,
    updatedAt: Date.now(),
    updatedBy: se.profile.name || "",
  };
  await db.patch(def.formDoc, saved);
  return okRes({ form: formView(saved, def) });
}

/* Открытие/закрытие приёма по направлению (два независимых переключателя в /ptd) */
async function opAcademyOpenSet(se, db, body) {
  if (!canPerm(se.profile, "can_edit_academy_form", se.matrix))
    return deny("Нет права открывать или закрывать приём заявлений.");
  const def = kindOf(body?.kind);
  if (!def) return errRes("invalid-argument", "Неизвестное направление приёма.");
  const open = body.open === true;
  const prev = await db.get(def.formDoc).catch(() => null);
  const base = prev ? (({ id, ...rest }) => rest)(prev) : (() => {
    const f = defaultFormOf(def.key);
    return { kind: def.key, title: f.title, description: f.description, fields: f.fields };
  })();
  await db.patch(def.formDoc, {
    ...base,
    open,
    updatedAt: Date.now(),
    updatedBy: se.profile.name || "",
  });
  return okRes({ kind: def.key, open });
}

/* Отправка заявки (публично): honeypot → приём открыт → капча → ответы → лимит → дубли */
async function opAcademyApply(se, db, body, ctx) {
  const d = body.data || {};
  const fail = (code, msg) => errRes(code, msg);
  const def = kindOf(d.kind) || APP_KINDS[DEFAULT_KIND];

  // 1. Honeypot: бот заполнил невидимое поле — молча «принимаем», но ничего не пишем
  if (String(d.websiteUrl || "").trim()) return okRes({ submitted: false });

  // 2. Приём по этому направлению открыт?
  const form = await loadForm(db, def.key);
  if (!form.open)
    return fail("recruitment-closed", `Приём заявлений «${def.fullLabel}» временно закрыт. Следите за объявлениями.`);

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

  // 4. Ответы по АКТУАЛЬНОЙ форме этого направления (состав полей задаёт руководство)
  const chk = validateAcademyAnswers(form, d.answers);
  if (chk.error) return fail("invalid-answers", chk.error);
  const nick = chk.nick;
  const nameNorm = nick.toLowerCase();

  // 5. Rate limit: IP + отпечаток браузера, отдельно для каждого направления
  const ip = String(ctx?.ip || "").slice(0, 80);
  const fp = String(d.fp || "").slice(0, 80);
  const fpHash = (ip || fp) ? (await sha256Hex(`${def.key}|${ip}|${fp}`)).slice(0, 40) : "";
  const rlDoc = fpHash ? `academy_rl/${def.key}_${fpHash}` : "";
  if (rlDoc) {
    const rl = await db.get(rlDoc).catch(() => null);
    const left = rl?.at ? APPLY_RATE_MS - (Date.now() - Number(rl.at)) : 0;
    if (left > 0)
      return fail("rate-limited", `Заявку можно отправить не чаще раза в 10 минут. Повторите через ${Math.ceil(left / 60000)} мин.`);
  }

  // 6. Дубликаты: «на рассмотрении» по этому направлению или по второму
  const cur = await db.get(`${def.appCol}/${nameNorm}`).catch(() => null);
  if (cur && cur.status === "pending")
    return fail("duplicate-pending", `Заявка игрока «${nick}» на «${def.fullLabel}» уже находится на рассмотрении. Повторная отправка будет доступна после решения.`);
  const otherDef = otherKindOf(def.key);
  const otherCur = await db.get(`${otherDef.appCol}/${nameNorm}`).catch(() => null);
  if (otherCur && otherCur.status === "pending")
    return fail("duplicate-pending", `У игрока «${nick}» уже есть заявка на «${otherDef.fullLabel}» на рассмотрении — дождитесь решения руководства.`);

  // 7. Запись: ответы + снимок формы (анкета останется читаемой после правок формы)
  const levelField = form.fields.find(f => f.system === "level" || f.id === "level");
  const level = levelField ? Number(chk.values[levelField.id]) || 0 : 0;
  const now = Date.now();
  const code = (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "") : String(Math.random()).slice(2) + now)
    .slice(0, 8).toUpperCase();
  await db.patch(`${def.appCol}/${nameNorm}`, {
    nick, nameNorm, level,
    kind: def.key, kindLabel: def.label,
    answers: chk.values,
    formSnapshot: form.fields,
    status: "pending", comment: "", reviewedBy: "", reviewedAt: 0,
    createdAt: now, updatedAt: now, ipHash: fpHash.slice(0, 16), code,
  });
  if (rlDoc) await db.patch(rlDoc, { at: now, kind: def.key }).catch(() => { /* лимит — не критично */ });
  return okRes({ submitted: true, code, nick, kind: def.key, kindLabel: def.label });
}

/* Статус заявки по никнейму (публично): ищем сразу в обоих направлениях —
   кандидат видит, куда подана заявка (Академия или Контракт), статус и комментарий */
async function opAcademyStatus(se, db, body) {
  const nick = String(body.nick || "").trim();
  if (!NICK_RE.test(nick)) return errRes("invalid-nick", "Введите никнейм в формате «Имя_Фамилия».");
  const key = nick.toLowerCase();
  const apps = [];
  for (const def of Object.values(APP_KINDS)) {
    const app = await db.get(`${def.appCol}/${key}`).catch(() => null);
    if (!app) continue;
    const isContract = def.key === "contract";
    apps.push({
      kind: def.key,
      kindRu: def.label,
      kindFullRu: def.fullLabel,
      nick: app.nick,
      status: app.status,
      statusRu: ACAD_STATUS_RU[app.status] || app.status,
      comment: String(app.comment || ""),
      reviewedBy: String(app.reviewedBy || ""),
      reviewedAt: Number(app.reviewedAt) || 0,
      createdAt: Number(app.createdAt) || 0,
      level: Number(app.level) || 0,
      code: String(app.code || ""),
      // Для контракта возвращаем ответы и снимок формы — из них на главной
      // кнопкой «Скопировать BB-код» собирается заявка для форума
      ...(isContract ? {
        answers: app.answers && typeof app.answers === "object" ? app.answers : {},
        formSnapshot: Array.isArray(app.formSnapshot) ? app.formSnapshot : [],
      } : {}),
    });
  }
  if (!apps.length) return errRes("not-found", "Заявка с таким никнеймом не найдена.", 404);
  apps.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  // Плоские поля первой (самой свежей) заявки — для обратной совместимости
  return okRes({ nick, apps, ...apps[0] });
}

/* Вкладка «Заявки» — право can_view_academy_apps; отдаём заявки обоих направлений
   с ярлыком типа (kind/kindRu), фильтрация «Все / Академия / Контракт» — на клиенте */
async function opAcademyList(se, db, body) {
  if (!canPerm(se.profile, "can_view_academy_apps", se.matrix))
    return deny("Нет доступа к заявкам.");
  const only = kindOf(body?.kind);
  const defs = only ? [only] : Object.values(APP_KINDS);
  const rows = [];
  for (const def of defs) {
    const list = await db.listAll(def.appCol).catch(() => []);
    for (const r of list) rows.push({ ...r, kind: def.key, kindRu: def.label });
  }
  rows.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  return okRes(rows);
}

/* Решение по заявке — право can_review_academy_apps (kind указывает коллекцию) */
async function opAcademyReview(se, db, body) {
  const p = se.profile;
  if (!canPerm(p, "can_review_academy_apps", se.matrix))
    return deny("Нет права рассматривать заявки.");
  const def = kindOf(body?.kind) || APP_KINDS[DEFAULT_KIND];
  const approve = !!body.approve;
  const comment = String(body.comment || "").trim().slice(0, 500);
  if (!approve && !comment) return errRes("invalid-argument", "Укажите причину отклонения.");
  const id = String(body.id || "").trim().toLowerCase();
  if (!/^[a-zа-яё0-9_.-]{3,60}$/.test(id)) return errRes("invalid-argument", "Некорректный идентификатор заявки.");
  const target = approve ? "approved" : "rejected";
  const path = `${def.appCol}/${id}`;
  const cur = await db.get(path).catch(() => null);
  if (!cur) return errRes("not-found", "Заявка не найдена.", 404);
  if (cur.status === target) return errRes("failed-precondition", "Заявка уже в этом статусе.");
  await db.patch(path, {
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
  const id = String(body.id || "");
  const pos = String(body.role || body.position || "");
  if (!POSITIONS[pos]) return errRes("invalid-argument", "Неизвестная должность.");
  if (!id) return errRes("invalid-argument", "Не указан сотрудник.");
  // Ускоренный путь: смена должности = та же строгая операция правки сотрудника
  const res = await opStaffUpdate(se, db, { id, role: pos });
  if (!res.ok) return res;
  return okRes({ id, position: pos, rank: POSITIONS[pos].title, user: res.data?.user || null });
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
  sync: opSync, // единый снимок кабинета одним запросом (анти-429)
  staffCreate: opStaffCreate, staffUpdate: opStaffUpdate,
  sessionCheck: opSessionCheck,
  review: opReview, deduct: opDeduct,
  academyCaptcha: opAcademyCaptcha, academyApply: opAcademyApply, academyStatus: opAcademyStatus,
  academyList: opAcademyList, academyReview: opAcademyReview,
  academyFormGet: opAcademyFormGet, academyFormSave: opAcademyFormSave, academyOpenSet: opAcademyOpenSet,
  rbacGet: opRbacGet, rbacSave: opRbacSave, assignPosition: opAssignPosition, migrateRbac: opMigrateRbac,
};
const PUBLIC_OPS = new Set([
  "login", "registerDev", "setupStatus",
  "academyCaptcha", "academyApply", "academyStatus", "academyFormGet", // главная — без входа
  "sessionCheck", // проверка/восстановление сессии по долгоживущему токену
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
    const se = await getSession(db, body);
    // База не ответила — это не потеря сессии: отдаём 502, клиент повторит сам
    if (se.error === "unavailable") {
      return json({ ...errRes("unavailable", "База временно недоступна. Повторяем…", 502), auth: authOut(auth) });
    }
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
      "unavailable": "База временно недоступна. Повторяем…",
      "unauthenticated": "Сессия истекла. Войдите заново.",
      "permission-denied": "База отклонила запрос (permission-denied). Сообщите разработчику.",
    };
    // 429 отдаём как 429: клиент НЕ ретраит сразу, а включает паузу-бэкофф
    const status = code === "unauthenticated" ? 401 : (code === "resource-exhausted" ? 429 : 502);
    return json({ ...errRes(code, msgMap[code] || ex?.message || "Ошибка обращения к базе.", status),
      auth: authOut(auth) });
  }
}
