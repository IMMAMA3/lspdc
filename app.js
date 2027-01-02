"use strict";

/* ============ LSPD Center — данные через серверный REST /api/db (Vercel) ============ */
/* Браузер общается ТОЛЬКО с нашими серверными функциями Vercel:
     /api/db      — операции с PostgreSQL (Supabase) и проверка прав;
     /api/auth/*  — вход, проверка сессии, выход;
     /api/logs    — живые логи LSPD.
   Ни ключей базы, ни supabase-js на клиенте нет: прямых запросов к базе из
   браузера не существует, поэтому суточные лимиты и блокировки не влияют. */

import { appConfig } from "./config.js";
import { buildContractBB, copyToClipboard } from "./bbcode.js";
import {
  SITE_DEFAULTS, SITE_ACCENTS, SITE_BACKGROUNDS, SITE_PARTICLES, SITE_MOTIONS, SITE_TICKER_COLORS, SITE_LIMITS,
  normSiteConfig, applyTheme, applyParticles, renderTicker, brandLogoShort, brandSubtitle, createUiSounds,
  accentPalette, maintenanceMarkup, tickCountdowns, hexOf,
} from "./site-theme.js";

const SESSION_KEY = "lspd_session_v2";

/* ---------- База API (относительно домена Vercel / абсолютная с github.io) ---------- */
const vercelBase = String(appConfig?.vercelApiBase || "").trim().replace(/\/+$/, "");
const onVercel = typeof location !== "undefined" && location.origin === vercelBase;
const apiBase = () => onVercel ? "" : vercelBase;
const DB_URL = apiBase() + "/api/db";
const LOGS_URL = apiBase() + "/api/logs";
const LOGS_FALLBACK_URL = String(appConfig?.logsFallbackUrl || "").trim().replace(/\/+$/, "")
  ? String(appConfig.logsFallbackUrl).trim().replace(/\/+$/, "") + "/" : "";

/* ---------- Слой данных: /api/db (таймаут 8 с, до 2 авто-ретраев) ---------- */
/* Сессия — подписанный сервером БЕССРОЧНЫЙ токен: срок годности не проверяется,
   cookie живёт 10 лет, авторизация держится до нажатия кнопки «Выйти». */
const SESSION_TOKEN_KEY = "lspd_session_token_v1";
/* Устаревшие/конфликтующие ключи (включая токены прежней Firebase-версии) */
const LEGACY_AUTH_KEYS = ["lspd_session", "lspd_session_v1", "lspd_token", "lspd_user", "lspd_profile", "token", "auth", "lspd_auth_v1"];
const AUTH_GRACE_MS = 3000; // окно «свежего логина»: ошибки 401 в нём игнорируются
const loadSessionToken = () => { try { return localStorage.getItem(SESSION_TOKEN_KEY) || ""; } catch { return ""; } };
const saveSessionToken = t => { try { t ? localStorage.setItem(SESSION_TOKEN_KEY, String(t)) : localStorage.removeItem(SESSION_TOKEN_KEY); } catch { } };
const clearLegacyAuthKeys = () => {
  try { LEGACY_AUTH_KEYS.forEach(k => localStorage.removeItem(k)); } catch { }
};
const sleepMs = ms => new Promise(r => setTimeout(r, ms));

async function dbCall(body, { timeout = 8000, retries = 2 } = {}) {
  let last = null;
  for (let i = 0; i <= retries; i++) {
    try {
      const resp = await Promise.race([
        fetch(DB_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          // долгоживущий токен прикладываем к КАЖДОМУ запросу — сервер сам
          // проверит подпись (срок сессии не истекает)
          body: JSON.stringify({ ...body, session: body.session || loadSessionToken() }),
        }),
        new Promise((_, rej) => setTimeout(() =>
          rej(Object.assign(new Error("Сервер долго отвечает."), { code: "deadline-exceeded" })), timeout)),
      ]);
      if ([502, 503, 504].includes(resp.status) && i < retries) { await sleepMs(700); continue; }
      const json = await resp.json().catch(() => ({ ok: false, code: "internal", message: "Некорректный ответ сервера" }));
      if (json.session) saveSessionToken(json.session); // актуальный токен сессии
      if (json.data?.session) saveSessionToken(json.data.session); // login / sessionCheck
      if (!json.ok) throw Object.assign(new Error(json.message || "Ошибка базы"), { code: json.code || "internal" });
      return json.data;
    } catch (e) {
      last = e;
      const c = String(e?.code || "");
      const retryable = ["network-request-failed", "unavailable", "internal"].includes(c)
        || e instanceof TypeError; // 429 (resource-exhausted) не ретраим — включаем паузу-бэкофф
      if (retryable && i < retries) { await sleepMs(700); continue; }
      throw e;
    }
  }
  throw last;
}

/* Персональные legacy-доступы (approve / edit_reports / …) больше не выдаются
   через интерфейс: права настраиваются матрицей «Права должностей».
   Клиент лишь учитывает уже сохранённые флаги (см. LEGACY_TO_PERM). */
const FIELD_TYPES = [
  { v: "text",     label: "Короткий ответ" },
  { v: "textarea", label: "Развёрнутый ответ" },
  { v: "radio",    label: "Один из списка" },
  { v: "checkbox", label: "Несколько из списка" },
  { v: "select",   label: "Выпадающий список" },
  { v: "number",   label: "Число" },
];
/* Типы полей, у которых есть список вариантов (options) */
const LIST_TYPES = ["radio", "checkbox", "select"];

/* ---------- Состав PTD (Google Таблица) ---------- */
const PTD_SHEET_URL = "https://docs.google.com/spreadsheets/d/1iDhco5k9M7qyciV6CwlgwHx-V4OL3dmTYrGCyASusUU/gviz/tq?tqx=out:json&gid=1460797577";
const PTD_CACHE_KEY = "lspd_ptd_cache_v3";
const PTD_CACHE_TTL = 5 * 60 * 1000; // 5 минут

// ---------- Логи LSPD (живой журнал с прокси-сервера Saint-Louis) ----------
const LOGS_CACHE_KEY = "lspd_logs_cache_v1";
const LOGS_CACHE_TTL = 2 * 60 * 1000; // 2 минуты
const LOGS_PAGE_SIZE = 50;            // записей на страницу таблицы

// "26.12.26 15:42" -> timestamp (для сортировки новых сверху); нераспознанное — в конец
const logDateVal = d => {
  const m = /^(\d{2})\.(\d{2})\.(\d{2}) (\d{2}):(\d{2})$/.exec(String(d || "").trim());
  return m ? new Date(2000 + +m[3], +m[2] - 1, +m[1], +m[4], +m[5]).getTime() : 0;
};

// Иерархия званий PTD (индекс = старшинство; неизвестные звания идут в конец)
const PTD_RANK_ORDER = [
  "шериф", "полковник", "подполковник", "майор", "капитан",
  "старший лейтенант", "лейтенант", "младший лейтенант",
  "старший прапорщик", "прапорщик",
  "сержант", "младший сержант", "офицер", "кадет",
];

/* ---------- Конфигурация сайта из zero-flash bootstrap ---------- */
/* site-bootstrap.js в <head> уже прочитал SSR/localStorage и выставил
   CSS-переменные. Здесь берём тот же объект синхронно — без мигания. */
const bootSiteConfig = (typeof window !== "undefined" && window.LSPD_SITE && window.LSPD_SITE.config) || null;

/* Гарантированное снятие экрана LSPD OS // SYNC: даже если конфиг
   не пришёл или упал с TypeError — через 2.5 с показываем интерфейс
   с безопасными настройками по умолчанию. */
if (typeof window !== "undefined") {
  setTimeout(() => {
    try {
      document.documentElement.removeAttribute("data-site-boot");
      if (window.LSPD_SITE && typeof window.LSPD_SITE.hydrate === "function") window.LSPD_SITE.hydrate();
      hideBootOverlay();
      const authScreen = document.getElementById("authScreen");
      const appScreen = document.getElementById("appScreen");
      if (authScreen && appScreen && authScreen.classList.contains("hidden") && appScreen.classList.contains("hidden")) {
        showAuth();      // ни один экран не показан — открываем вход
      }
    } catch (error) {
      console.error("[boot] снятие прелоадера:", error);
    }
  }, 2500);
}

/* ---------- Состояние (зеркало данных сервера) ---------- */
const S = {
  profile: null,   // профиль текущего пользователя (таблица users)
  sessionId: localStorage.getItem(SESSION_KEY) || null, // читается синхронно при инициализации — мгновенный вход без мелькания логина
  users: [], form: null, payouts: {}, reports: [], balances: {}, history: [],
  usersLoaded: false,   // список сотрудников получен (до этого — skeleton)
  academyLoaded: false, // заявки получены (до этого — skeleton)
  reportsLoaded: false, // список отчётов получен с сервера (до этого на дашборде — кеш-зеркало)
  academy: [],          // заявки обоих направлений: Академия (academy_apps) и Контракт (contract_apps)
  integrations: {},
  /* «Состав отдела» — открытый справочник сотрудников (id/nickname/role/created_at) */
  roster: { users: [], status: "idle", error: null, loadedAt: 0, q: "", tab: "all", mode: "cards" },
  ptd: { rows: [], status: "idle", error: null, loadedAt: 0, q: "", rankSel: "" }, // состав PTD (кэш Google Таблицы)
  logs: { rows: [], status: "idle", error: null, loadedAt: 0, page: 1, q: "", typeSel: "" }, // живой журнал LSPD
  view: "dash", inApp: false,
  /* Авторизация: окно свежего логина и счётчик 401 (см. guardSession) */
  authGraceUntil: 0,   // до этого времени 401 не выкидывает и не пугает тостом
  authFailures: 0,     // подряд идущие «сессия не найдена»
  sessionOk: false,    // сессия подтверждена сервером (sessionCheck/login)
  sessionReady: false, // вход завершён, можно грузить данные
  matrix: null,   // матрица прав должностей (rbac/roles.matrix)
  acForms: { academy: null, contract: null }, // две независимые формы заявлений (конструктор)
  rbac: null,     // метаданные RBAC от сервера (positions/perms)
  prefixes: (() => {
    /* Синхронный кэш кастомных префиксов: бейджи отрисовываются сразу,
       без скачка со стандартного стиля на кастомный (0 мс). */
    try {
      const raw = JSON.parse(localStorage.getItem("lspdc_custom_prefixes_v1") || "null");
      return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : null;
    } catch { return null; }
  })(), // дизайн префиксов (бейджей) должностей из app_settings
  /* Уведомления (колокольчик в шапке): новые сверху + число непрочитанных.
     seen — id, уже показанные в этой сессии (для push-тостов);
     pollBusy — защита от наложения фоновых запросов. */
  notif: { rows: [], unread: 0, status: "idle", error: null, loadedAt: 0, open: false, seen: new Set(), pollBusy: false },
  siteConfig: normSiteConfig(bootSiteConfig || SITE_DEFAULTS), // конфигуратор сайта (SSR/кэш → site_config)
  siteLoaded: false, // конфигурация получена с сервера
  soundSeen: null,   // счётчики «новых» заявок/отчётов для звука уведомления
  security: [],      // журнал входов (Developer / Curator)
  securityLoaded: false,
  feedback: [],      // книга обращений (Commander+)
  feedbackLoaded: false,
  trainer: null,     // состояние тренажёра экзамена
};

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36));
const fmt = ts => ts ? new Date(ts).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtMoney = n => (n < 0 ? "−" : "") + Math.abs(n || 0).toLocaleString("ru-RU") + " $";

/* ---------- Строгие поля сотрудника (единые по всему проекту) ----------
   nickname — игровой ник «Имя_Фамилия» · login — логин для входа
   password — только на вход · role — должность PTD / Developer */
const NICK_STRICT = /^[A-Za-zА-Яа-яЁё]{2,20}[_ ][A-Za-zА-Яа-яЁё]{2,20}$/;
const LOGIN_STRICT = /^[A-Za-z0-9._-]{3,32}$/;
const nickNorm = v => String(v ?? "").trim().replace(/\s+/g, "_").slice(0, 41);
const loginNorm = v => String(v ?? "").trim().toLowerCase().slice(0, 32);
const nickOf = u => u?.nickname || u?.name || u?.login || "—";
const loginOf = u => u?.login || u?.email || "—";

/* ---------- Должности PTD и права (матрица из БД: rbac/roles) ---------- */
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
const PERM_LIST = [
  ["can_submit_reports", "Сдача отчётов об экзаменах и лекциях"],
  ["can_view_own_reports", "Просмотр своих отчётов"],
  ["can_view_all_reports", "Просмотр всех отчётов отдела"],
  ["can_review_reports", "Одобрение и отклонение отчётов инструкторов"],
  ["can_delete_reports", "Удаление отчётов из базы"],
  ["can_use_exam_trainer", "Доступ к тренажёру экзамена"],
  ["can_view_academy_apps", "Просмотр заявок в Академию и на Контракт"],
  ["can_review_academy_apps", "Одобрение и отклонение заявок"],
  ["can_delete_academy_apps", "Удаление заявок из базы"],
  ["can_manage_feedback", "Просмотр и удаление жалоб/благодарностей"],
  ["can_view_payouts", "Просмотр ведомости выплат и премий"],
  ["can_mark_payouts_paid", "Отметка «Выплачено в игре»"],
  ["can_view_roster", "Просмотр раздела «Состав отдела»"],
  ["can_manage_users", "Назначение и изменение должностей"],
  ["can_delete_users", "Удаление аккаунтов сотрудников"],
  ["can_issue_warnings", "Выдача и снятие выговоров"],
  ["can_view_audit_logs", "Просмотр общих логов действий отдела"],
  ["can_view_security_logs", "Просмотр журнала входов и IP-аудита"],
  ["can_manage_permissions", "Изменение матрицы «Права должностей»"],
  ["can_manage_site_config", "Конфигуратор сайта и кастомные префиксы"],
  ["can_edit_academy_form", "Настройка форм заявлений и приём"],
  ["can_view_logs", "Просмотр живых логов LSPD"],
  ["can_manage_staff", "Управление составом (legacy)"],
  ["can_issue_sanctions", "Выговоры / санкции (legacy)"],
];
/* Новые права: если в БД старая матрица — подставляем дефолты */
const NEW_PERM_CLIENT = [
  "can_delete_reports", "can_use_exam_trainer", "can_delete_academy_apps", "can_manage_feedback",
  "can_view_payouts", "can_mark_payouts_paid", "can_view_roster", "can_manage_users",
  "can_delete_users", "can_issue_warnings", "can_view_audit_logs", "can_view_security_logs",
  "can_manage_permissions", "can_manage_site_config",
];
const PERM_KEYS = PERM_LIST.map(p => p[0]);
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
const LEGACY_TO_PERM = {
  approve: ["can_review_reports", "can_view_all_reports", "can_view_academy_apps", "can_review_academy_apps"],
  edit_reports: ["can_view_all_reports"],
  create_instructors: ["can_manage_staff"],
  build_forms: ["can_edit_academy_form"],
};
const normMatrix = m => {
  const src = m && typeof m === "object" ? m : {};
  const out = {};
  for (const k of Object.keys(POSITIONS)) {
    if (k === "developer") continue;
    const base = DEFAULT_MATRIX[k] || [];
    const stored = Array.isArray(src[k]) ? src[k].map(String) : null;
    /* Старая матрица без новых ключей → подставляем дефолты для новых прав */
    const list = stored
      ? (NEW_PERM_CLIENT.some(p => stored.includes(p)) ? stored : [...stored, ...base.filter(p => NEW_PERM_CLIENT.includes(p))])
      : base;
    out[k] = PERM_KEYS.filter(p => list.includes(p));
  }
  return out;
};
const positionOf = p => {
  if (!p) return "";
  const k = String(p.position || "");
  if (POSITIONS[k]) return k;
  if (p.role === "developer") return "developer";
  if (p.role === "chief") return "commander";
  if (p.role === "instructor") return "instructor";
  return p?.perms?.approve ? "commander" : "instructor";
};
const posLevel = (p = S.profile) => POSITIONS[positionOf(p)]?.level || 0;
const posTitle = p => POSITIONS[positionOf(p)]?.title || String(p?.rank || "—");
const permSet = (p = S.profile) => {
  const set = new Set();
  const pos = positionOf(p);
  if (!pos) return set;
  if (pos === "developer") { PERM_KEYS.forEach(k => set.add(k)); return set; }
  const m = normMatrix(S.matrix);
  (m[pos] || []).forEach(k => set.add(k));
  const legacy = p?.perms || {};
  for (const [oldKey, mapped] of Object.entries(LEGACY_TO_PERM)) {
    if (legacy[oldKey] === true) mapped.forEach(k => set.add(k));
  }
  return set;
};
const can = perm => !!S.profile && permSet().has(perm);
/* Старые персональные доступы (выплаты, конструктор отчётов, аккаунты) */
const legacyCan = name => !!S.profile && (positionOf(S.profile) === "developer" || S.profile.perms?.[name] === true);
const isDev = () => positionOf(S.profile) === "developer";
const myId = () => S.profile?.id;
/* «Младший» состав (Student…Instructor) — не управляет чужими отчётами */
const isInst = () => posLevel() < 4;
const canManagePos = u => {
  if (!u || u.id === myId()) return false;
  if (isDev()) return true;
  if (!(can("can_manage_users") || can("can_manage_staff"))) return false;
  if (positionOf(u) === "developer") return false;
  return posLevel(u) < posLevel();
};
/* Полное удаление записей: права матрицы (Developer — всегда) */
const hasPermission = key => !!S.profile && can(key);
const canDeleteReports = () => isDev() || hasPermission("can_delete_reports");
const canDeleteApps = () => isDev() || hasPermission("can_delete_academy_apps");
const canDeleteRecords = () => canDeleteReports() || canDeleteApps() || hasPermission("can_manage_feedback");
const canManageFeedback = () => isDev() || hasPermission("can_manage_feedback");
const canViewSecurity = () => isDev() || hasPermission("can_view_security_logs");
const canUseTrainer = () => isDev() || hasPermission("can_use_exam_trainer");
const TRASH_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>'
  + '<line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>';
const btnTrashHtml = (attrs, title) =>
  `<button class="btn btn-sm btn-ghost btn-icon btn-trash" ${attrs} title="${esc(title)}" aria-label="${esc(title)}">${TRASH_SVG}</button>`;

/* Ведомость выплат: по праву «Отметка Выплачено в игре» */
const canMarkPayout = () => isDev() || hasPermission("can_mark_payouts_paid");

/* Радар неактива: последняя активность = отчёт или дата создания аккаунта */
const ACTIVE_DAYS = 5;
function lastActivityOf(u) {
  const id = u?.id;
  const nick = String(u?.nickname || "").toLowerCase();
  let last = Number(u?.createdAt) || 0;
  for (const r of S.reports || []) {
    const sameAuthor = (id && r.instructorId === id) || (nick && String(r.instructorName || "").toLowerCase() === nick);
    if (sameAuthor && (r.submittedAt || 0) > last) last = r.submittedAt || 0;
  }
  return last;
}
function activityBadge(u) {
  const last = lastActivityOf(u);
  if (!last) return `<span class="act-tag ok"><i aria-hidden="true"></i>Активен</span>`;
  const days = Math.floor((Date.now() - last) / 86400000);
  return days > ACTIVE_DAYS
    ? `<span class="act-tag idle"><i aria-hidden="true"></i>Неактив ${days} дн.</span>`
    : `<span class="act-tag ok"><i aria-hidden="true"></i>Активен</span>`;
}

/* Сводка «К выплате» по инструкторам (одобрено, но не выдано в игре) */
function payoutSummaryHtml() {
  const map = new Map();
  for (const r of S.reports || []) {
    if (r.status !== "approved" || r.paidOut || Number(r.paid) <= 0) continue;
    const key = r.instructorId || r.instructorName || "—";
    const cur = map.get(key) || { key, nick: r.instructorName || "", sum: 0, count: 0 };
    cur.sum += Number(r.paid) || 0;
    cur.count += 1;
    map.set(key, cur);
  }
  const list = [...map.values()].sort((a, b) => b.sum - a.sum);
  if (!list.length) return "";
  return `<div class="glass card payout-board">
    <b>Ведомость выплат · к выдаче</b>
    <div class="pb-list">
      ${list.map(it => `<div class="pb-row">
        <span class="pb-nick">${esc(it.nick || "—")}</span>
        <span class="pb-sum">${fmtMoney(it.sum)}</span>
        <span class="pb-count">${it.count} отч.</span>
        ${canMarkPayout() && /^[0-9a-f-]{36}$/i.test(String(it.key))
          ? `<button class="btn btn-sm btn-ok" data-pay-mark="${esc(it.key)}">Выплачено в игре</button>`
          : ""}
      </div>`).join("")}
    </div>
  </div>`;
}

/* Удаление записи из Supabase + мгновенное удаление со экрана */
async function deleteRecord(which, id, appKind = "") {
  const allowed = which === "reports" ? canDeleteReports() : canDeleteApps();
  if (!allowed) { toast("Недостаточно прав для удаления этой записи", "bad"); return; }
  if (!id) return;
  if (typeof confirm === "function" && !confirm("Удалить запись навсегда из базы?")) return;
  try {
    await dbCall({ op: "delete", col: which, id, kind: appKind }, { timeout: 10000, retries: 0 });
    if (which === "reports") {
      S.reports = (S.reports || []).filter(r => r.id !== id);
      S.soundSeen = null;                       // пересчёт «новых» для звука
    } else {
      S.academy = (S.academy || []).filter(a => a.id !== id);
      S.academyLoaded = true;
    }
    closeModal();
    try { renderNav(); } catch (error) { console.error("[delete] renderNav:", error); }
    renderView();                               // табы, бейджи и счётчики считаются заново
    if (which === "reports") refetchReports();  // фоновое уточнение списка отчётов
    toast(which === "reports" ? "Отчёт удалён из базы" : "Заявка удалена из базы", "ok");
  } catch (ex) {
    toast(authErrorRu(ex), "bad");
  }
}
/* ============================================================
   Префиксы (бейджи) должностей — вид настраивает Developer
   ============================================================
   Хранятся в PostgreSQL (app_settings → key = role_prefixes) и
   применяются везде: шапка профиля, «Состав и доступы», отчёты,
   модальные окна. Иконки — инлайновые SVG в стиле lucide (без React). */
const PREFIX_ICONS = {
  king: '<path d="M11.56 3.27a.5.5 0 0 1 .88 0l2.95 5.6a1 1 0 0 0 1.52.3l4.28-3.67a.5.5 0 0 1 .8.52l-2.84 10.25a1 1 0 0 1-.95.73H5.81a1 1 0 0 1-.96-.73L2.02 6.02a.5.5 0 0 1 .8-.52l4.27 3.66a1 1 0 0 0 1.52-.3z"/><path d="M5 21h14"/>',
  shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
  guard: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  star: '<path d="M11.53 2.3a.53.53 0 0 1 .94 0l2.31 4.68a2.12 2.12 0 0 0 1.6 1.16l5.16.76a.53.53 0 0 1 .3.9l-3.74 3.64a2.12 2.12 0 0 0-.61 1.88l.88 5.14a.53.53 0 0 1-.77.56l-4.62-2.43a2.12 2.12 0 0 0-1.97 0L6.4 21.01a.53.53 0 0 1-.77-.56l.88-5.14a2.12 2.12 0 0 0-.61-1.88L2.16 9.8a.53.53 0 0 1 .29-.9l5.17-.76a2.12 2.12 0 0 0 1.6-1.16z"/>',
  terminal: '<path d="m4 17 6-6-6-6"/><path d="M12 19h8"/>',
  arrow: '<path d="m6 17 5-5-5-5"/><path d="m13 17 5-5-5-5"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5"/>',
  cap: '<path d="M21.42 10.92a1 1 0 0 0-.02-1.84L12.83 5.18a2 2 0 0 0-1.66 0L2.6 9.08a1 1 0 0 0 0 1.83l8.57 3.91a2 2 0 0 0 1.66 0z"/><path d="M22 10v6"/><path d="M6 12.5V16a6 3 0 0 0 12 0v-3.5"/>',
  cup: '<path d="M6 9h12v4a6 6 0 0 1-12 0z"/><path d="M6 9H4a2 2 0 0 0 0 4h1"/><path d="M18 9h2a2 2 0 0 1 0 4h-1"/><path d="M12 19v3"/><path d="M9 22h6"/>',
  code: '<path d="m18 16 4-4-4-4"/><path d="m6 8-4 4 4 4"/><path d="m14.5 4-5 16"/>',
  bolt: '<path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"/>',
  fire: '<path d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.07-2.14-.22-4.05 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.15.43-2.29 1-3a2.5 2.5 0 0 0 2.5 2.5z"/>',
  key: '<path d="M2.59 17.41A2 2 0 0 0 2 18.83V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.17a2 2 0 0 0 1.41-.59l.81-.81a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/>',
  lock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  gem: '<path d="M6 3h12l4 6-10 13L2 9Z"/><path d="M11 3 8 9l4 13 4-13-3-6"/><path d="M2 9h20"/>',
  jet: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z"/><path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>',
  flag: '<path d="M4 22V4"/><path d="M4 4h11l-1.5 4L15 12H4z"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
};
const PREFIX_ICON_LABELS = {
  king: "Корона", shield: "Щит", guard: "Щит с галочкой", star: "Звезда",
  terminal: "Терминал", arrow: "Шеврон", target: "Мишень", cap: "Академия",
  cup: "Кубок", code: "Код", bolt: "Молния", fire: "Пламя",
  key: "Ключ", lock: "Замок", gem: "Кристалл", jet: "Ракета",
  flag: "Флаг", eye: "Наблюдение",
};
const PREFIX_ICON_KEYS = Object.keys(PREFIX_ICONS);

/* Префиксы по умолчанию — совпадают с серверными (lib/prefixDesign.ts).
   Текст берём из POSITIONS, чтобы название должности никогда не расходилось. */
const PREFIX_DEFAULT = {
  student:           { text: POSITIONS.student.title,           icon: "cap",      color: "#CBD5E1", from: "#94A3B8", to: "#64748B", glow: 0,  shine: false, pulse: false },
  officer:           { text: POSITIONS.officer.title,           icon: "shield",   color: "#93C5FD", from: "#3B82F6", to: "#2563EB", glow: 0,  shine: false, pulse: false },
  instructor:        { text: POSITIONS.instructor.title,        icon: "guard",    color: "#7DD3FC", from: "#0EA5E9", to: "#0891B2", glow: 0,  shine: false, pulse: false },
  dc:                { text: POSITIONS.dc.title,                icon: "star",     color: "#A5B4FC", from: "#6366F1", to: "#4F46E5", glow: 15, shine: false, pulse: false },
  commander:         { text: POSITIONS.commander.title,         icon: "bolt",     color: "#C4B5FD", from: "#8B5CF6", to: "#6D28D9", glow: 30, shine: false, pulse: false },
  assistant_curator: { text: POSITIONS.assistant_curator.title, icon: "cup",      color: "#F0ABFC", from: "#D946EF", to: "#A855F7", glow: 45, shine: true,  pulse: false },
  curator:           { text: POSITIONS.curator.title,           icon: "king",     color: "#FCD34D", from: "#F59E0B", to: "#C99A3C", glow: 55, shine: true,  pulse: true },
  developer:         { text: POSITIONS.developer.title,         icon: "terminal", color: "#E6EAF2", from: "#6F55B8", to: "#9C5480", glow: 70, shine: true,  pulse: true },
};
/* Готовые пресеты (цвет текста + градиент фона) для редактора префиксов */
const PREFIX_PRESETS = [
  { key: "gold",    label: "Золотой",            color: "#FCD34D", from: "#F59E0B", to: "#C99A3C" },
  { key: "violet",  label: "Неоново-фиолетовый", color: "#E9D5FF", from: "#8B5CF6", to: "#DB2777" },
  { key: "police",  label: "Полицейский синий",  color: "#BFDBFE", from: "#2563EB", to: "#0EA5E9" },
  { key: "emerald", label: "Изумрудный",         color: "#A7F3D0", from: "#10B981", to: "#047857" },
  { key: "red",     label: "Красный",            color: "#FECDD3", from: "#E11D48", to: "#7F1D1D" },
];
const HEX6 = /^#[0-9A-Fa-f]{6}$/;
const pfxHex = (v, fallback) => (HEX6.test(String(v ?? "").trim()) ? String(v).trim().toUpperCase() : fallback);
const pfxNum = (v, fallback, min = 0, max = 100) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
};
const pfxBool = (v, fallback) => (v === undefined || v === null ? fallback : v === true);
/* #RRGGBB + прозрачность → rgba() — для градиента фона и свечения */
const hexToRgba = (hex, alpha = 1) => {
  const src = pfxHex(hex, "#4DA3FF").slice(1);
  const num = parseInt(src, 16);
  const a = Math.min(1, Math.max(0, Number(alpha) || 0));
  return `rgba(${(num >> 16) & 255},${(num >> 8) & 255},${num & 255},${a.toFixed(3)})`;
};

/* Нормализация дизайна: 8 должностей, только допустимые поля */
const normPrefixes = raw => {
  const src = raw && typeof raw === "object" ? raw : {};
  const out = {};
  for (const key of Object.keys(POSITIONS)) {
    const def = PREFIX_DEFAULT[key];
    const v = src[key] && typeof src[key] === "object" ? src[key] : {};
    const text = String(v.text ?? def.text).trim().slice(0, 32);
    out[key] = {
      text: text || def.text,
      icon: PREFIX_ICONS[v.icon] ? v.icon : def.icon,
      color: pfxHex(v.color, def.color),
      from: pfxHex(v.from, def.from),
      to: pfxHex(v.to, def.to),
      glow: pfxNum(v.glow, def.glow),
      shine: pfxBool(v.shine, def.shine),
      pulse: pfxBool(v.pulse, def.pulse),
    };
  }
  return out;
};
const prefixOf = pos => (S.prefixes && S.prefixes[pos]) || PREFIX_DEFAULT[pos] || null;

const pfxIcon = (name, cls = "pfx-ico") =>
  `<svg class="${cls}" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor"
    stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PREFIX_ICONS[name] || PREFIX_ICONS.shield}</svg>`;

/* HD-бейдж должности: матовая подложка в цвет роли, чёткая рамка 1px,
   внутренний верхний блик и еле заметное внешнее свечение (не более ~18%).
   Никаких blur/filter/text-shadow — текст и иконка остаются максимально резкими. */
function prefixBadge(pos, cfg, { cls = "", lg = false } = {}) {
  const p = cfg || prefixOf(pos);
  if (!p) return "";
  const glow = pfxNum(p.glow, 0);
  const halo = glow > 0
    ? `, 0 0 ${Math.round(4 + glow * 0.08)}px ${hexToRgba(p.from, 0.04 + glow * 0.0012)}`
    : "";
  const style = `color:${p.color};` +
    `border-color:${hexToRgba(p.color, 0.4)};` +
    `background:linear-gradient(180deg,${hexToRgba(p.from, 0.24)},${hexToRgba(p.to, 0.13)});` +
    `box-shadow:inset 0 1px 0 rgba(255,255,255,.15)${halo};`;
  const classes = ["chip", "pos", "pfx", p.pulse ? "pfx-pulse" : "", p.shine ? "pfx-shine" : "", lg ? "pfx-lg" : "", cls]
    .filter(Boolean).join(" ");
  return `<span class="${classes}" style="${style}">${pfxIcon(p.icon)}<span class="pfx-text">${esc(p.text)}</span></span>`;
}

const posBadge = u => {
  const pos = positionOf(u);
  if (!pos) return "";
  const cls = pos === "developer" ? "pos-dev" : "pos-" + (POSITIONS[pos]?.level || 1);
  return prefixBadge(pos, null, { cls });
};

/* ============================================================
   Шапка профиля: компактная капсула (User Pill) + меню
   ============================================================
   Слева — тактический аватар 36×36 с инициалами и обводкой под
   цвет текущей должности, справа в две строки — ник и мини-бейдж
   должности. Выход из системы живёт внутри выпадающего меню,
   поэтому в самой шапке нет лишних кнопок. */
const userInitials = nick => rosterInitials(nick);

/* Тактический жетон: щит в цвет должности вместо серых инициалов */
const ROSTER_SHIELD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"'
  + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/></svg>';

/* Жетон с цветом роли (для «Состава отдела» и шапки) */
const rosterAvatarHtml = (position, cls = "") => {
  const acc = rosterAccent(position);
  return `<span class="roster-avatar ${cls}" style="--rc-from:${acc.from};--rc-to:${acc.to};--rc-ink:${acc.color}" aria-hidden="true">${ROSTER_SHIELD}</span>`;
};

/* Мини-профиль для таблиц: чистая вертикальная пара «ник + префикс», без аватарок */
const profileCardHtml = (nick, badgeHtml = "") => `
  <div class="cell-profile">
    <b class="cp-nick">${esc(nick || "—")}</b>
    ${badgeHtml ? `<span class="cp-rank">${badgeHtml}</span>` : ""}
  </div>`;

/* Автор в мета-строке модалки: ник и префикс в одну линию, зазор 8px */
const modalAuthorHtml = (nick, badgeHtml = "") => `
  <span class="mm-author">
    <b class="mm-nick">${esc(nick || "—")}</b>
    ${badgeHtml ? `<span class="mm-rank">${badgeHtml}</span>` : ""}
  </span>`;


/* Закрыть меню профиля */
function closeUserMenu() {
  const pill = document.getElementById("userPill");
  const btn = document.getElementById("userPillBtn");
  if (pill) pill.classList.remove("open");
  if (btn) btn.setAttribute("aria-expanded", "false");
}

/* Открыть/закрыть меню профиля по клику на капсулу */
function toggleUserMenu(force) {
  const pill = document.getElementById("userPill");
  const btn = document.getElementById("userPillBtn");
  if (!pill || !btn) return;
  const open = force === undefined ? !pill.classList.contains("open") : !!force;
  pill.classList.toggle("open", open);
  btn.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) { closeNotif(); btn.focus({ preventScroll: true }); }
}

/* Капсула профиля: аватар-инициалы, ник и мини-бейдж должности */
function renderUserChip() {
  const p = S.profile;
  if (!p) return;
  const nick = nickOf(p);
  const acc = rosterAccent(positionOf(p));
  const nameEl = document.getElementById("uiUserName");
  const roleEl = document.getElementById("uiUserRole");
  const avEl = document.getElementById("uiUserAvatar");
  if (nameEl) nameEl.textContent = nick;
  if (roleEl) roleEl.innerHTML = posBadge(p);
  if (avEl) {
    avEl.innerHTML = ROSTER_SHIELD;
    avEl.style.setProperty("--ua-from", acc.from);
    avEl.style.setProperty("--ua-to", acc.to);
    avEl.style.setProperty("--ua-ink", acc.color);
  }
  // Выпадающее меню: ник, должность и уровень доступа
  const menuNick = document.getElementById("uiMenuNick");
  const menuRole = document.getElementById("uiMenuRole");
  const menuLevel = document.getElementById("uiMenuLevel");
  if (menuNick) menuNick.textContent = nick;
  if (menuRole) menuRole.innerHTML = posBadge(p);
  if (menuLevel) {
    const lvl = posLevel(p);
    const title = posTitle(p);
    const rights = permSet(p).size;
    menuLevel.textContent = `Уровень доступа ${lvl} · ${title} · прав: ${rights}/${PERM_KEYS.length}`;
  }
}

/* Обработчики капсулы: клик, клик вне, Escape — навешиваются один раз */
let userPillBound = false;
function bindUserPill() {
  if (userPillBound) return;
  const btn = document.getElementById("userPillBtn");
  if (!btn) return;
  userPillBound = true;
  btn.addEventListener("click", e => { e.stopPropagation(); toggleUserMenu(); });
  document.addEventListener("click", e => { if (!e.target.closest("#userPill")) closeUserMenu(); });
  document.addEventListener("keydown", e => { if (e.key === "Escape") closeUserMenu(); });
}

/* ============================================================
   Уведомления: колокольчик в шапке (слева от капсулы профиля)
   ============================================================
   Данные — таблица `notifications` (Supabase) через серверные
   операции `notifications` (список + счётчик) и `notificationsRead`
   («Прочитать все»). Загрузка: при открытии /ptd и при клике на
   колокольчик. Бесконечного поллинга нет — только эти два события. */

/* ------------------------------------------------------------
   Тактическая карточка уведомления
   ------------------------------------------------------------
   Тексты создаются сервером строго по шаблонам (lib/ops.ts):
     · «{Ник}, твоя должность изменена на: {Должность}. Изменил: {Ник}»
     · «{Ник}, ваш отчёт ({ДД.ММ, тип}) был одобрен. Рассмотрел: {Ник}»
     · «{Ник}, ваш отчёт ({ДД.ММ, тип}) был отклонён. Рассмотрел: {Ник}. Причина: …»
   Разбираем строку на акценты: ник получателя, статус, должность,
   детали в скобках, автор решения и причина. Тип берём из `type`
   (role / report-approved / report-rejected; понимаем и role_change /
   report_approved), а при его отсутствии — из самого текста. */

const NOTIF_ROLE_RE = /^(.+?), твоя должность изменена на: (.+?)\. Изменил: (.+)$/;
const NOTIF_REPORT_RE = /^(.+?), ваш отчёт \((.+?)\) (был одобрен|был отклонён)\. Рассмотрел: ([\s\S]*?)(?:\. Причина: ([\s\S]+))?$/;

/* Инлайновые иконки в стиле lucide (в проекте нет React — только SVG) */
const NOTIF_SVG = {
  shieldCheck: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/></svg>`,
  userCheck: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><polyline points="16 11 18 13 22 9"/></svg>`,
};

/* Разбор уведомления: kind (approved | rejected | role | info) + части текста */
function notifParse(n) {
  const message = String(n?.message || "");
  const type = String(n?.type || "info").toLowerCase().replace(/_/g, "-");
  const out = { kind: "info", nick: "", badge: "", detail: "", actor: "", action: "", reason: "" };

  if (type === "role" || type === "role-change") out.kind = "role";
  else if (type === "report-approved") out.kind = "approved";
  else if (type === "report-rejected") out.kind = "rejected";

  const role = NOTIF_ROLE_RE.exec(message);
  if (role) {
    return { ...out, kind: "role", nick: role[1], badge: role[2], actor: role[3], action: "Изменил" };
  }
  const report = NOTIF_REPORT_RE.exec(message);
  if (report) {
    return {
      ...out,
      kind: report[3] === "был одобрен" ? "approved" : "rejected",
      nick: report[1],
      detail: report[2],
      actor: String(report[4] || "").trim(),
      action: "Рассмотрел",
      reason: String(report[5] || "").trim(),
    };
  }
  // Текст не по шаблону (служебное уведомление): тип берём из поля type
  if (/был одобрен/.test(message)) out.kind = "approved";
  else if (/был отклонён/.test(message)) out.kind = "rejected";
  else if (/твоя должность изменена/.test(message)) out.kind = "role";
  return out;
}

/* Карточка уведомления: грань-акцент по статусу, акценты в тексте,
   выделение непрочитанных и мета-строка «автор решения + время». */
function notifHtml(n) {
  const p = notifParse(n);
  const unread = !n?.isRead;
  const stamp = n?.createdAt ? fmt(n.createdAt) : "—";
  const iso = n?.createdAt ? new Date(n.createdAt).toISOString() : "";

  let title = "";
  let sub = "";
  if (p.kind === "approved" || p.kind === "rejected") {
    const [when, ...rest] = p.detail.split(/,\s*/);
    const exam = rest.join(", ");
    const details = p.detail
      ? ` <span class="nc-detail">(<span class="nc-when">${esc(when)}</span>${exam ? `, ${esc(exam)}` : ""})</span>`
      : "";
    const statusText = p.kind === "approved" ? "был одобрен" : "был отклонён";
    title = `<b class="nc-nick">${esc(p.nick)}</b>, ваш отчёт${details} ` +
      `<span class="${p.kind === "approved" ? "nc-ok" : "nc-bad"}">${statusText}</span>`;
  } else if (p.kind === "role") {
    const roleKey = Object.keys(POSITIONS).find(k => POSITIONS[k].title === String(p.badge || "").trim()) || "";
    title = `<b class="nc-nick">${esc(p.nick)}</b> ` +
      (roleKey
        ? `<span class="nc-prefix">${prefixBadge(roleKey)}</span>`
        : `<span class="nc-badge">${esc(p.badge)}</span>`);
    sub = `<div class="nc-sub">твоя должность изменена</div>`;
  } else {
    title = `<span class="nc-plain">${esc(n?.message || "")}</span>`;
  }

  const reason = p.reason ? `<div class="nc-reason">Причина: ${esc(p.reason)}</div>` : "";
  const actor = p.actor
    ? `<span class="nc-actor">${p.kind === "role" ? NOTIF_SVG.userCheck : NOTIF_SVG.shieldCheck}` +
      `${esc(p.action)}: <b>${esc(p.actor)}</b></span>`
    : `<span class="nc-actor nc-muted">${NOTIF_SVG.shieldCheck}Система</span>`;

  return `<article class="notif-card ${p.kind}${unread ? " unread" : ""}">
      <div class="nc-title">${title}</div>
      ${sub}
      ${reason}
      <div class="notif-meta">
        ${actor}
        <time class="nc-time"${iso ? ` datetime="${iso}"` : ""}>${esc(stamp)}</time>
      </div>
      ${unread ? `<span class="nc-ping ${p.kind}" title="Непрочитанное" aria-label="Непрочитанное"></span>` : ""}
    </article>`;
}

/* Счётчик на колокольчике: виден только при непрочитанных */
function renderNotifBadge() {
  const badge = document.getElementById("notifBadge");
  const btn = document.getElementById("notifBtn");
  const unread = Math.max(0, Number(S.notif.unread) || 0);
  if (badge) {
    badge.hidden = unread <= 0;
    badge.textContent = unread > 99 ? "99+" : String(unread);
  }
  if (btn) btn.classList.toggle("has-unread", unread > 0);
}

/* Список уведомлений в выпадающем окне */
function renderNotifList() {
  const list = document.getElementById("notifList");
  if (!list) return;
  if (S.notif.error) { list.innerHTML = `<div class="notif-empty">${esc(S.notif.error)}</div>`; return; }
  if (!S.notif.rows.length) {
    list.innerHTML = S.notif.status === "loading"
      ? `<div class="notif-empty">Загружаем уведомления…</div>`
      : `<div class="notif-empty">Новых уведомлений пока нет</div>`;
    return;
  }
  list.innerHTML = S.notif.rows.map(notifHtml).join("");
}

/* ------------------------------------------------------------
   Push-уведомления: карточка в правом нижнем углу экрана
   ------------------------------------------------------------
   Показываем только те уведомления, которых ещё не было в этой
   сессии (S.notif.seen). Живёт 6 секунд, закрывается крестиком,
   при появлении — тихий сигнал, если Developer включил звуки. */

const NOTIF_PUSH_TTL = 6000;   // 6 с на карточку
const NOTIF_PUSH_MAX = 3;      // не больше трёх подряд
let notifPushRoot = null;

function ensureNotifPushRoot() {
  if (typeof document === "undefined") return null;
  let root = document.getElementById("notifPushRoot");
  if (!root || typeof root.appendChild !== "function") {
    if (typeof document.createElement !== "function") return null;
    root = document.createElement("div");
    root.id = "notifPushRoot";
    root.className = "notif-push-root";
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", "Новые уведомления");
    if (document.body) document.body.appendChild(root);
  }
  notifPushRoot = root;
  return root;
}

/* Push-карточка: та же тактическая вёрстка + крестик закрытия */
function notifPushHtml(n) {
  return `<div class="notif-push" role="status" aria-live="polite">
      <button class="notif-push-close" type="button" data-notif-close aria-label="Закрыть уведомление" title="Закрыть">×</button>
      ${notifHtml(n)}
    </div>`;
}

function dismissPush(el) {
  if (!el || el.classList.contains("out")) return;
  el.classList.add("out");
  setTimeout(() => { if (el.remove) el.remove(); }, 260);
}

/* Показ push-карточек: initial — при открытии страницы (максимум одна) */
function pushNotify(list, { initial = false } = {}) {
  const items = (Array.isArray(list) ? list : [])
    .filter(item => item && item.isRead === false)
    .slice(0, initial ? 1 : NOTIF_PUSH_MAX);
  if (!items.length) return;

  if (S.siteConfig?.notify?.pushToasts === false) return;   // push выключен в конфигураторе
  const root = ensureNotifPushRoot();
  if (!root) return;

  items.forEach((item, index) => {
    const el = document.createElement("div");
    el.className = "notif-push-item";
    el.innerHTML = notifPushHtml(item);
    root.appendChild(el);

    // Старше трёх карточек не держим
    const all = root.querySelectorAll ? root.querySelectorAll(".notif-push-item") : [];
    if (all.length > NOTIF_PUSH_MAX) {
      for (let i = 0; i <= all.length - NOTIF_PUSH_MAX - 1; i++) dismissPush(all[i]);
    }

    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => el.classList.add("in"));
    else el.classList.add("in");

    const close = el.querySelector ? el.querySelector("[data-notif-close]") : null;
    if (close) close.onclick = () => dismissPush(el);

    setTimeout(() => dismissPush(el), NOTIF_PUSH_TTL + index * 250);
  });

  sounds.notify(); // тихий двухнотный сигнал, если звуки включены Developer'ом
}

/* ------------------------------------------------------------
   Фоновая проверка непрочитанных (раз в 18 с, только активная вкладка)
   ------------------------------------------------------------ */

const NOTIF_POLL_MS = 18000;
let notifPollTimer = null;
let notifVisibilityBound = false;

const notifTabVisible = () => {
  try { return typeof document === "undefined" || document.visibilityState !== "hidden"; }
  catch { return true; }
};

function stopNotifPolling() {
  if (notifPollTimer) { clearInterval(notifPollTimer); notifPollTimer = null; }
}

function startNotifPolling() {
  stopNotifPolling();
  const tick = () => {
    if (!S.profile || !S.inApp) return;
    if (!notifTabVisible()) return;          // вкладка в фоне — запросы не шлём
    if (S.notif.pollBusy) return;            // предыдущий запрос ещё в полёте
    S.notif.pollBusy = true;
    loadNotifications({ silent: true }).finally(() => { S.notif.pollBusy = false; });
  };
  notifPollTimer = setInterval(tick, NOTIF_POLL_MS);
  if (!notifVisibilityBound && typeof document !== "undefined" && document.addEventListener) {
    notifVisibilityBound = true;
    document.addEventListener("visibilitychange", () => { if (notifTabVisible()) tick(); });
  }
}

/* Загрузка уведомлений с сервера (silent — без скелетона при обновлении) */
async function loadNotifications({ silent = false } = {}) {
  if (!S.profile) return;
  if (!silent) { S.notif.status = "loading"; renderNotifList(); }
  try {
    const res = await dbCall({ op: "notifications", limit: 40 }, { timeout: 8000, retries: 1 });
    const rows = Array.isArray(res?.notifications) ? res.notifications : [];
    const booted = S.notif.status === "ready";           // уже был успешный снимок
    const fresh = rows.filter(item => item?.id && !S.notif.seen.has(item.id));
    rows.forEach(item => { if (item?.id) S.notif.seen.add(item.id); });

    S.notif.rows = rows;
    S.notif.unread = Math.max(0, Number(res?.unread) || 0);
    S.notif.status = "ready";
    S.notif.error = null;
    S.notif.loadedAt = Date.now();

    renderNotifBadge();
    if (S.notif.open) renderNotifList();              // список перерисовываем только когда попап открыт
    if (fresh.length) pushNotify(fresh, { initial: !booted });   // новые — push-карточкой
  } catch (ex) {
    S.notif.status = "error";
    // При фоновой проверке не затираем уже показанный список ошибкой
    if (!silent || !S.notif.rows.length) {
      S.notif.error = ex?.code === "schema"
        ? "Таблица notifications не создана — выполните supabase/schema.sql"
        : (ex?.message || "Не удалось загрузить уведомления");
    }
    renderNotifBadge();
    renderNotifList();
  }
}

/* «Прочитать все»: обнуляет счётчик и выделение (Supabase → is_read = true) */
async function readAllNotifications() {
  const prevRows = S.notif.rows.map(r => ({ ...r }));
  const prevUnread = S.notif.unread;
  S.notif.rows = S.notif.rows.map(r => ({ ...r, isRead: true }));
  S.notif.unread = 0;
  renderNotifBadge();
  renderNotifList();
  try {
    await dbCall({ op: "notificationsRead" }, { timeout: 10000, retries: 0 });
  } catch (ex) {
    S.notif.rows = prevRows; // откат при сбое сети/базы
    S.notif.unread = prevUnread;
    renderNotifBadge();
    renderNotifList();
    toast(authErrorRu(ex), "bad");
  }
}

function closeNotif() {
  S.notif.open = false;
  const wrap = document.getElementById("notifWrap");
  const btn = document.getElementById("notifBtn");
  const menu = document.getElementById("notifMenu");
  if (wrap) wrap.classList.remove("open");
  if (btn) btn.setAttribute("aria-expanded", "false");
  if (menu) menu.hidden = true;          // display:none — окно не участвует в раскладке шапки
}

async function toggleNotif(force) {
  const wrap = document.getElementById("notifWrap");
  const btn = document.getElementById("notifBtn");
  const menu = document.getElementById("notifMenu");
  const open = force === undefined ? !S.notif.open : !!force;
  S.notif.open = open;
  if (wrap) wrap.classList.toggle("open", open);
  if (btn) btn.setAttribute("aria-expanded", open ? "true" : "false");
  if (menu) menu.hidden = !open;         // открытие строго по клику (isOpen === true)
  if (!open) return;
  closeUserMenu();                                     // два поповера одновременно не открываем
  renderNotifList();
  await loadNotifications({ silent: !!S.notif.rows.length }); // свежие данные при каждом открытии
}

/* Обработчики: навешиваются один раз (клик, клик вне, Escape) */
let notifBound = false;
function bindNotifications() {
  if (notifBound) return;
  const btn = document.getElementById("notifBtn");
  if (!btn) return;
  notifBound = true;
  btn.addEventListener("click", e => { e.stopPropagation(); toggleNotif(); });
  const readAll = document.getElementById("notifReadAll");
  if (readAll) readAll.addEventListener("click", e => { e.stopPropagation(); readAllNotifications(); });
  document.addEventListener("click", e => { if (!e.target.closest("#notifWrap")) closeNotif(); });
  document.addEventListener("keydown", e => { if (e.key === "Escape") closeNotif(); });
  renderNotifBadge();
  renderNotifList();
}

/* Применение дизайна с сервера: шапка + таблицы. Несохранённый черновик
   редактора не сбрасываем — иначе фоновый опрос стирал бы правки. */
function applyPrefixes(raw) {
  S.prefixes = normPrefixes(raw);
  /* Кэш для мгновенной отрисовки при следующем открытии / F5 */
  try { localStorage.setItem("lspdc_custom_prefixes_v1", JSON.stringify(S.prefixes)); } catch { }
  if (S.view !== "prefixes") pfxDraft = null;
  renderUserChip();
  if (S.view === "users") updateUsersTable();
  if (S.view === "roster") renderRosterBody(); // бейджи в карточках состава отдела
}

/* Загрузка дизайна префиксов (app_settings → role_prefixes) */
async function loadPrefixes() {
  try {
    const res = await dbCall({ op: "prefixesGet" });
    if (res?.prefixes) applyPrefixes(res.prefixes);
  } catch (e) {
    console.error("Префиксы:", e?.code || e?.message || e);
  }
  return S.prefixes;
}

/* ============================================================
   Конфигуратор сайта (Dev Settings) — app_settings → site_config
   ============================================================
   Тема, фон, частицы, тикер, режим ЧС, анимации, шапка, звуки,
   виджет сервера и тех. работы. Читается при старте (siteConfigGet),
   приходит в снимке `sync` и применяется мгновенно через CSS-переменные. */
const sounds = createUiSounds(() => (S.view === "site" && siteDraft) || S.siteConfig || SITE_DEFAULTS);

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

/* Шапка и логотип: на странице входа и в кабинете */
function applyBranding(cfg) {
  const logo = brandLogoShort(cfg.brand.logo);
  const sub = brandSubtitle(cfg.brand.subtitle);
  setText("brandLogo", logo);
  setText("brandSub", sub);
  setText("authBrandLogo", logo);
  setText("authBrandSub", sub);
}

/* Пульсирующий статус CODE RED в шапке + красная тактическая рамка */
function applyStatus(cfg) {
  const bar = document.getElementById("osStatus");
  const body = typeof document !== "undefined" ? document.body : null;
  if (body && body.classList) body.classList.toggle("lockdown", !!cfg.lockdown);
  if (!bar) return;
  if (!cfg.lockdown) {
    if ("hidden" in bar) bar.hidden = true;
    bar.className = "os-status";
    bar.innerHTML = "";
    return;
  }
  if ("hidden" in bar) bar.hidden = false;
  bar.className = "os-status code-red";
  bar.innerHTML =
    `<span class="os-status-dot"></span>` +
    `<span class="os-status-text">CODE RED <span class="sep">//</span> TACTICAL ALERT</span>`;
}

/* Бегущая строка объявлений (над контентом кабинета) */
function applyTickerBar(cfg) {
  renderTicker(document.getElementById("siteTicker"), cfg);
}

/* Тех. работы: Developer (и при желании Curator of PTD) работают дальше */
function maintenanceBlocked(cfg = S.siteConfig) {
  const config = cfg || SITE_DEFAULTS;
  if (!config.maintenance?.enabled) return false;
  const position = positionOf(S.profile);
  if (position === "developer") return false;
  if (config.maintenance.allowCurator && position === "curator") return false;
  return true;
}

let siteCountdownTimer = null;
function syncCountdownTimer() {
  const need = S.inApp && maintenanceBlocked() && !!S.siteConfig.maintenance.until;
  if (need && !siteCountdownTimer) {
    siteCountdownTimer = setInterval(() => tickCountdowns(document), 1000);
  } else if (!need && siteCountdownTimer) {
    clearInterval(siteCountdownTimer);
    siteCountdownTimer = null;
  }
}

/* Визуальная часть — тема, фон, частицы, шапка, тикер, статус */
function applyVisuals(cfg) {
  try { applyTheme(cfg); } catch { /* тема не должна ломать интерфейс */ }
  try { applyParticles(cfg); } catch { /* частицы необязательны */ }
  applyBranding(cfg);
  applyExtras(cfg);
  applyStatus(cfg);
  applyTickerBar(cfg);
  syncCountdownTimer();
}

/* Кэш для следующего F5: пишем только реальный конфиг, не стартовые дефолты */
function persistSiteConfig(cfg) {
  try {
    const boot = typeof window !== "undefined" ? window.LSPD_SITE : null;
    if (!boot || typeof boot.saveLocal !== "function") return;
    const normalized = normSiteConfig(cfg);
    const isDefault = JSON.stringify(normalized) === JSON.stringify(normSiteConfig(SITE_DEFAULTS));
    if (!boot.config && isDefault) return; // первый ответ ещё не пришёл — не кэшируем дефолт
    boot.saveLocal(normalized, true); // silent: интерфейс уже применён выше
  } catch {
    /* localStorage недоступен — работаем без кэша */
  }
}

/* Сохранённая конфигурация: применяется целиком (после save/sync/старта) */
function applySiteConfig(raw, { rerender = true } = {}) {
  const prev = S.siteConfig || SITE_DEFAULTS;
  const cfg = normSiteConfig(raw);
  const first = !S.siteLoaded;
  const changed = first || JSON.stringify(prev) !== JSON.stringify(cfg);
  S.siteConfig = cfg;
  S.siteLoaded = true;
  persistSiteConfig(cfg); // кэш самовосстанавливается, даже если его очистили
  // Фоновый sync без изменений не трогает тикер/шапку (иначе перезапускалась бы бегущая строка)
  if (!changed) return;
  applyVisuals(cfg);
  if (!S.inApp || !rerender) return;
  const maintenanceChanged = maintenanceBlocked(prev) !== maintenanceBlocked(cfg);
  const lockdownChanged = !!prev.lockdown !== !!cfg.lockdown;
  if (maintenanceChanged) {
    renderNav();
    renderView();
  } else if (lockdownChanged) {
    renderNav();
    safeRenderView();
  }
}

/* Живое превью из панели: визуально применяем черновик, не сохраняя его */
function previewSiteConfig(cfg) {
  applyVisuals(normSiteConfig(cfg));
}

/* Загрузка конфигурации при старте: bootstrap уже сделал запрос (или SSR),
   поэтому здесь только дожидаемся результата — без второго запроса. */
async function loadSiteConfig() {
  try {
    const boot = typeof window !== "undefined" ? window.LSPD_SITE : null;
    if (boot && boot.ready) {
      const cfg = await boot.ready;
      if (cfg) applySiteConfig(cfg);
      return S.siteConfig;
    }
    const res = await dbCall({ op: "siteConfigGet" }, { timeout: 9000, retries: 1 });
    if (res?.config) applySiteConfig(res.config);
  } catch (e) {
    console.error("Конфигуратор сайта:", e?.code || e?.message || e);
  }
  return S.siteConfig;
}

/* Звук уведомления: выросло число заявок/отчётов «на рассмотрении» */
function maybeNotifyNew() {
  const pendingApps = Array.isArray(S.academy) ? S.academy.filter(a => a.status === "pending").length : 0;
  const pendingReports = (S.reports || []).filter(r => r.status === "pending").length;
  const prev = S.soundSeen;
  S.soundSeen = { apps: pendingApps, reports: pendingReports };
  if (!prev) return; // первый снимок — просто запоминаем
  if (pendingApps > prev.apps || pendingReports > prev.reports) sounds.notify();
}
/* Варианты поля (options) — только непустые строки, без дублей */
const fieldOptions = f => {
  const seen = new Set();
  return (Array.isArray(f?.options) ? f.options : [])
    .map(o => String(o ?? "").trim())
    .filter(o => (o && !seen.has(o) ? (seen.add(o), true) : false));
};
/* Поле «Тип экзамена»: по названию → по слову «экзамен» → по id → первое поле со списком.
   Именно его варианты задают выплаты на вкладке «Выплаты». */
const examField = () => {
  const list = (S.form?.fields || []).filter(f => LIST_TYPES.includes(f.type) && fieldOptions(f).length);
  return list.find(f => /тип\s+экзамена/i.test(String(f.label || "")))
    || list.find(f => /экзамен/i.test(String(f.label || "")))
    || list.find(f => /exam/i.test(String(f.id || "")))
    || list[0] || null;
};
/* Все сохранённые варианты поля «Тип экзамена» (в порядке формы, без дублей) */
const examOptions = () => fieldOptions(examField());
const balanceOf = id => S.balances[id] || 0;

function defaultForm() {
  return {
    title: "Отчёт о принятии экзамена",
    description: "Заполняется инструктором после проведения экзамена с курсантом.",
    fields: [
      { id: uid(), type: "text", label: "Nick Name курсанта", required: true, options: [] },
      { id: uid(), type: "radio", label: "Экзамен", required: true, options: ["Лекция", "Теория", "Арест", "10-55"] },
      { id: uid(), type: "radio", label: "Результат", required: true, options: ["Сдал", "Не сдал"] },
      { id: uid(), type: "number", label: "Балл (из 100)", required: true, options: [] },
      { id: uid(), type: "text", label: "Ссылка на доказательство", required: false, options: [] },
      { id: uid(), type: "textarea", label: "Комментарий инструктора", required: false, options: [] },
    ],
  };
}

/* ---------- Блёстки / тосты / модалки ---------- */
function initSparkles() {
  const box = document.getElementById("sparkles");
  const n = window.innerWidth < 760 ? 12 : 22;
  let html = "";
  for (let i = 0; i < n; i++) {
    const size = (2 + Math.random() * 3).toFixed(1);
    html += `<span class="spark" style="left:${(Math.random() * 100).toFixed(2)}%;top:${(Math.random() * 100).toFixed(2)}%;width:${size}px;height:${size}px;animation-duration:${(3 + Math.random() * 5).toFixed(2)}s;animation-delay:${(Math.random() * 6).toFixed(2)}s"></span>`;
  }
  box.innerHTML = html;
}

function toast(msg, type = "") {
  const root = document.getElementById("toastRoot");
  const el = document.createElement("div");
  el.className = "toast " + type;
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 320); }, 3200);
}

function openModal(html) {
  closeModal();
  const root = document.getElementById("modalRoot");
  root.innerHTML = `<div class="modal-overlay" id="modalOverlay"><div class="modal glass">${html}</div></div>`;
  const ov = document.getElementById("modalOverlay");
  ov.addEventListener("mousedown", e => { if (e.target.id === "modalOverlay") closeModal(); });
  ov.querySelectorAll("[data-close]").forEach(b => b.onclick = closeModal);
}
function closeModal() { document.getElementById("modalRoot").innerHTML = ""; }
/* ---------- Auth ---------- */
/* Ошибки приходят с сервера уже на русском; здесь только фолбэк */
const authErrorRu = ex => ex?.message || "Произошла ошибка. Попробуйте ещё раз.";

function initAuth() {
  const form = document.getElementById("loginForm");
  const submit = document.getElementById("authSubmit");
  const err = document.getElementById("loginError");
  if (!form || !submit || !err) return;

  /* Страховка: если обработчик submit не навесился (сторонний сбой модуля),
     кнопка всё равно отправит форму. */
  submit.addEventListener("click", e => {
    if (form.onsubmit) return;
    e.preventDefault();
    if (typeof form.requestSubmit === "function") form.requestSubmit();
    else form.submit();
  });

  form.onsubmit = async e => {
    e.preventDefault();
    err.hidden = true;
    const original = submit.innerHTML;
    submit.disabled = true;
    submit.innerHTML = "⏳ Вход...";
    try {
      /* 1. Чистим конфликтующие старые ключи и сессию перед новым входом */
      stopPolling();
      clearLegacyAuthKeys();
      localStorage.removeItem(SESSION_KEY);
      saveSessionToken(null);
      S.sessionId = null;
      S.profile = null;
      S.sessionOk = false;
      S.authFailures = 0;

      // Мобильные клавиатуры часто добавляют пробел после автоподстановки — обрезаем
      const login = document.getElementById("loginLogin").value.trim();
      const pass = document.getElementById("loginPass").value.trim();
      submit.innerHTML = "🔌 Подключение...";
      submit.innerHTML = "🔎 Проверка данных...";

      /* 2. Сервер проверяет пароль (scrypt), выдаёт бессрочный токен сессии
            и возвращает профиль с актуальной матрицей прав */
      const profile = await dbCall({ op: "login", login, pass, ua: String(navigator.userAgent || "").slice(0, 300) }, { timeout: 10000, retries: 0 });
      if (!profile?.id) throw Object.assign(new Error("Неверный логин или пароль."), { code: "WRONG_CREDS" });

      /* 3. Сначала ГАРАНТИРОВАННО сохраняем сессию (sync localStorage) ... */
      localStorage.setItem(SESSION_KEY, profile.id);
      if (profile.session) saveSessionToken(profile.session);
      S.sessionId = profile.id;
      S.profile = profile;
      S.matrix = profile.matrix || S.matrix; // сервер уже прислал актуальную матрицу
      S.sessionOk = true;
      S.sessionReady = true;
      /* ... и только потом разрешаем фоновые запросы: 3 секунды после логина
         ответ 401 не приводит к выходу (защита от гонки при старте) */
      S.authGraceUntil = Date.now() + AUTH_GRACE_MS;
      S.authFailures = 0;

      toast(`Добро пожаловать, ${profile.nickname || profile.name}!`, "ok");
      sounds.unlock();
      sounds.login();                   // звук входа в LSPD OS (если включён)
      enterApp();                       // интерфейс рисуем из уже полученного профиля
      startPolling({ delay: 400 });     // данные — следующим тиком, не в том же кадре
    } catch (ex) {
      const msg = ex?.message || "Ошибка входа.";
      err.hidden = false;
      err.textContent = msg;
      toast(msg, "bad");
      if (ex?.code && ex.code !== "WRONG_CREDS") console.error("Ошибка входа (сеть/база):", ex);
    }
    submit.disabled = false;
    submit.innerHTML = original;
  };
}

/* ---------- Распознавание сетевых/правовых сбоев убрано: ошибки приходят
   с сервера уже готовыми русскими сообщениями (/api/db) ---------- */

/* ---------- Сессия: проверка/самовосстановление и защита от ложных 401 ---------- */

/* Проверка сессии по бессрочному токену (аналог /api/auth/me).
   Сервер возвращает актуальный профиль и токен. */
async function sessionCheck() {
  const token = loadSessionToken();
  if (!token) return false;
  try {
    const p = await dbCall({ op: "sessionCheck", session: token }, { timeout: 8000, retries: 1 });
    if (!p?.id) return false;
    S.profile = { ...(S.profile || {}), ...p };
    S.sessionId = p.id;
    try { localStorage.setItem(SESSION_KEY, p.id); } catch { }
    if (p.matrix) S.matrix = p.matrix;
    S.sessionOk = true;
    S.authFailures = 0;
    if (!S.inApp) enterApp();
    return true;
  } catch { return false; }
}

/* Единая точка обработки «сессия не найдена».
   Возвращает true, если ошибку нужно ПРОИГНОРИРОВАТЬ (сессия жива/ещё прогревается).
   Автологаут отключён: сессия бессрочная, из кабинета можно выйти только
   кнопкой «Выйти» — фоновые 401 не выкидывают пользователя и не пугают тостом. */
async function guardSession(ex) {
  if (ex?.code !== "unauthenticated") return true;      // не про сессию
  if (!S.sessionReady) return true;                     // инициализация ещё идёт
  if (Date.now() < S.authGraceUntil) return true;       // окно свежего логина (3 с)
  if (loadSessionToken()) await sessionCheck().catch(() => false); // тихо обновим профиль/токен
  return true; // doLogout() вызывается только кнопкой «Выйти»
}

function doLogout() {
  closeUserMenu(); // меню профиля закрываем сразу
  closeNotif();    // и выпадающий список уведомлений
  stopPolling(); // опрос сервера прежнего пользователя останавливаем
  stopNotifPolling(); // фоновую проверку уведомлений тоже
  // Серверная сессия хранится в подписанном токене: просим сервер удалить cookie
  fetch(apiBase() + "/api/auth/logout", { method: "POST", credentials: "include" }).catch(() => { });
  saveSessionToken(null); // долгоживущий токен сбрасываем и на клиенте
  appRendered = false; // следующий вход перерисует интерфейс с нуля
  S.sessionId = null;
  S.profile = null;
  S.reports = [];
  S.academy = [];
  S.reportsLoaded = false;
  S.sessionOk = false;
  S.sessionReady = false;
  S.authFailures = 0;
  S.authGraceUntil = 0;
  // Уведомления предыдущего пользователя не показываем следующему
  S.notif = { rows: [], unread: 0, status: "idle", error: null, loadedAt: 0, open: false, seen: new Set(), pollBusy: false };
  const pushRoot = document.getElementById("notifPushRoot");
  if (pushRoot) pushRoot.innerHTML = "";   // убираем всплывшие push-карточки
  renderNotifBadge();
  renderNotifList();
  S.view = "dash"; // экран входа живёт по адресу /ptd
  // Несохранённое превью конфигуратора не переносим на экран входа
  siteDraft = null;
  siteDirty = false;
  applyVisuals(S.siteConfig);
  localStorage.removeItem(SESSION_KEY);
  syncUrl(true);
  showAuth();
}

function showAuth() {
  S.inApp = false;
  hideBootOverlay();
  document.getElementById("appScreen").classList.add("hidden");
  document.getElementById("authScreen").classList.remove("hidden");
}

/* ---------- Оверлей загрузки поверх дашборда (пока устанавливается связь) ---------- */
let bootTimer = null;
function showBootOverlay() {
  if (document.getElementById("bootOverlay")) return;
  const el = document.createElement("div");
  el.id = "bootOverlay";
  el.className = "boot-overlay";
  el.innerHTML = `<div class="boot-box">
    <div class="boot-spinner"></div>
    <div class="boot-text">Подключение к серверу…</div>
  </div>`;
  document.body.appendChild(el);
  // Страхующий таймаут: оверлей в любом случае снимется через 2.5с и не заблокирует интерфейс
  bootTimer = setTimeout(() => {
    bootTimer = null;
    if (!S.profile) showAuth(); // сессия так и не подтвердилась — возвращаем экран входа
    hideBootOverlay();
  }, 2500);
}

function hideBootOverlay() {
  if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
  const el = document.getElementById("bootOverlay");
  if (!el) return;
  el.classList.add("out");            // плавный fade-out 250 мс
  setTimeout(() => el.remove(), 300);
}

let appRendered = false;
function enterApp() {
  if (!S.profile) return;
  if (!S.inApp) {
    S.inApp = true;
    // Глубокие ссылки /ptd/<раздел>: после обновления открывается тот же раздел
    const fromUrl = viewFromUrl();
    S.view = navTabs().some(t => t.id === fromUrl) ? fromUrl : "dash";
    syncUrl(true);
    document.getElementById("authScreen").classList.add("hidden");
    document.getElementById("appScreen").classList.remove("hidden");
    document.getElementById("btnLogout").onclick = doLogout;
  }
  // Шапка профиля — точечно, БЕЗ перерисовки вью (иначе фоновый опрос сбрасывал формы)
  renderUserChip();
  if (!appRendered) {
    appRendered = true; // полный рендер интерфейса — один раз за вход
    renderNav();
    renderView();
    refetchReports(); // загрузка отчётов под новые права (профиль уже известен)
    // Уведомления: первый снимок при открытии /ptd + фоновая проверка (18 с)
    loadNotifications();
    startNotifPolling();
    // Матрица прав из БД: после ответа уточняем набор вкладок и перерисовываем
    loadRbac().then(() => { renderNav(); safeRenderView(); });
    // Дизайн префиксов (бейджей должностей) — шапка профиля и таблицы
    loadPrefixes().then(() => { renderUserChip(); safeRenderView(); });
  }
  hideBootOverlay(); // данные загружены — снимаем оверлей и открываем готовый дашборд
}

/* ---------- Защита форм от фонового обновления (поллинга) ---------- */
/* Пока пользователь заполняет форму / держит фокус в поле / открыта модалка —
   фоновое обновление данных НЕ перерисовывает экран и не сбрасывает введённое. */
const editingGuard = () => {
  const ae = document.activeElement;
  if (ae && !ae.disabled && ["INPUT", "TEXTAREA", "SELECT"].includes(ae.tagName)) return true;
  if (document.getElementById("modalOverlay")) return true; // открыто модальное окно
  return false;
};
// Экраны с формами: полный рендер запрещён всегда (только точечные обновления списков)
const isFormView = () => ["fill", "users", "security", "trainer", "feedback", "builder", "payroll", "academy_form", "rbac", "prefixes", "roster", "site"].includes(S.view);
// Перерисовать вью, только если это не собьёт ввод пользователя
const safeRenderView = () => {
  if (!S.inApp || isFormView() || editingGuard()) return;
  renderView();
};

/* Точечное обновление фонового списка сотрудников (справа от формы создания аккаунта) */
function updateUsersTable() {
  if (!S.inApp || S.view !== "users") return;
  const wrap = document.querySelector("#views .table-wrap.cardify");
  if (!wrap) return;
  wrap.innerHTML = usersTableHtml(); // форму слева не трогаем
  bindUsersTable();
}

/* ---------- Синхронизация кабинета: ОДИН запрос `sync` вместо 8 ---------- */
/* Каждый тик отправляет один серверный вызов `sync`, который отдаёт
   users/balances/history/reports/form/payouts/integrations/academy сразу —
   вместо восьми отдельных запросов к базе. Интервал 30 с, не чаще одного
   запроса в 4 с; при 429 — тихая пауза-бэкофф (30 → 60 → 150 с). */
let pollTimer = null, pollBusy = false, lastPollAt = 0;
let pollPauseSteps = 0;        // 0 — норма; далее шаги паузы по 30 с
let pollPausedUntil = 0;
let syncThrottleToastAt = 0;
const POLL_MS = 30000;   // было 6 с × 8 запросов; теперь 1 запрос раз в 30 с
const MIN_POLL_GAP = 4000;
const SYNC_TIMEOUT = 15000;

const applyUsers = users => {
  S.users = Array.isArray(users) ? users : [];
  S.usersLoaded = true;
  if (S.sessionId) {
    const me = S.users.find(x => x.id === S.sessionId);
    if (me) {
      if (!S.profile) {
        // Первый вход / восстановление сессии — полный рендер интерфейса один раз
        S.profile = me;
        enterApp();
        return;
      }
      // Фоновое обновление: профиль обновляем тихо, формы и вью НЕ трогаем
      S.profile = me;
      if (document.getElementById("uiUserName").textContent !== nickOf(me)) renderUserChip();
      if (S.view === "users") updateUsersTable(); // фоновый список сотрудников справа
      return;
    } else if (S.profile || S.inApp) {
      // Профиль не найден в снимке (устаревшие данные/сбой) — из системы НЕ выкидываем:
      // автовыход отключён, выйти можно только кнопкой «Выйти».
      return;
    }
  }
};

/* Применение единого снимка `sync` ко всем разделам кабинета */
const applySync = data => {
  if (!data || typeof data !== "object") return;
  if (Array.isArray(data.users)) applyUsers(data.users);
  if (Array.isArray(data.balances)) {
    S.balances = {};
    data.balances.forEach(b => { S.balances[b.id] = b.amount || 0; });
  }
  if (Array.isArray(data.history)) S.history = data.history;
  if (Array.isArray(data.reports)) applyReports(data.reports);
  if ("form" in data) S.form = data.form || null;
  if (data.payouts !== undefined) S.payouts = data.payouts?.values || {};
  if (data.integrations !== undefined) S.integrations = data.integrations || {};
  if (Array.isArray(data.academy)) { S.academy = data.academy; S.academyLoaded = true; }
  // Дизайн префиксов (бейджей) должностей — применяется к шапке и таблицам
  if (data.prefixes) applyPrefixes(data.prefixes);
  // Конфигуратор сайта: тема, тикер, режим ЧС и тех. работы.
  // Пока Developer редактирует черновик — серверный снимок его не затирает.
  if (data.siteConfig && !(S.view === "site" && siteDirty)) applySiteConfig(data.siteConfig);
  maybeNotifyNew(); // тихий звук, если появились новые заявки/отчёты
  if (!S.form && isDev()) {
    dbCall({ op: "set", col: "form", id: "current", data: defaultForm() })
      .catch(e => console.error("Не удалось создать форму по умолчанию:", e));
  }
};

async function pollNow({ force = false } = {}) {
  if (!S.inApp || pollBusy) return;
  // Фоновая вкладка не грузит сеть/батарею: при возврате — опрос
  if (typeof document !== "undefined" && document.hidden) return;
  // «Окно свежего логина» — не долбим сервер и не рискуем ложным 401
  if (Date.now() < S.authGraceUntil) return;
  // Пауза после 429: ждём, пока серверный лимит запросов не отпустит
  if (Date.now() < pollPausedUntil) return;
  // Не чаще одного запроса в MIN_POLL_GAP (кроме явного force)
  if (!force && Date.now() - lastPollAt < MIN_POLL_GAP) return;
  pollBusy = true;
  lastPollAt = Date.now();
  try {
    const data = await dbCall({ op: "sync" }, { timeout: SYNC_TIMEOUT, retries: 1 });
    S.authFailures = 0;          // успешная синхронизация = сессия жива
    pollPauseSteps = 0;
    pollPausedUntil = 0;
    applySync(data);
    if (S.view === "users") updateUsersTable(); // фоновый список справа
    safeRenderView();                           // полный рендер — только вне форм
  } catch (ex) {
    /* 429 от сервера: тихо ждём, интерфейс продолжает работать на
       последних данных; красный тост — максимум один раз в 10 минут */
    if (ex?.code === "resource-exhausted") {
      pollPauseSteps = Math.min(pollPauseSteps + 1, 5);
      const pauseSec = pollPauseSteps * 30;
      pollPausedUntil = Date.now() + pauseSec * 1000;
      console.warn(`Сервер ограничил частоту запросов — пауза ${pauseSec} с`);
      if (Date.now() > syncThrottleToastAt) {
        syncThrottleToastAt = Date.now() + 10 * 60 * 1000;
        toast(`Сервер ограничил частоту запросов — обновление приостановлено на ${pauseSec} с.`, "");
      }
      return;
    }
    console.error("Ошибка синхронизации:", ex?.code || ex?.message || ex);
    await guardSession(ex);
  } finally {
    pollBusy = false;
  }
}

function startPolling({ delay = 0 } = {}) {
  if (pollTimer) return;
  /* Первый тик — сразу после «окна свежего логина» (а не через POLL_MS),
     чтобы кабинет наполнился данными через ~3 секунды после входа */
  const firstAt = Math.max(delay, S.authGraceUntil - Date.now() + 250, 0);
  setTimeout(() => pollNow({ force: true }), firstAt);
  pollTimer = setInterval(pollNow, POLL_MS);
  // Вернулись на вкладку — сразу свежие данные (без ожидания тика)
  if (typeof document !== "undefined" && !startPolling._vis) {
    startPolling._vis = true;
    document.addEventListener("visibilitychange", () => { if (!document.hidden) pollNow({ force: true }); });
  }
}
function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

// Отчёты: сервер сам фильтрует «только свои» для инструктора (без составных индексов)
const applyReports = (rows) => {
  S.reports = (Array.isArray(rows) ? rows : [])
    .slice() // сортировка «от новых к старым» на клиенте
    .sort((a, b) => (b.submittedAt || 0) - (a.submittedAt || 0));
  S.reportsLoaded = true;
  saveReportsMirror();
  safeRenderView(); // фильтры отчётов живут в window.__repFilter и переживают рендер
};

// Актуальная перезагрузка отчётов с сервера (после отправки/обработки отчёта)
async function refetchReports() {
  try {
    applyReports(await dbCall({ op: "list", col: "reports", sort: { field: "submittedAt", desc: true } }));
  } catch (ex) {
    console.error("Ошибка перезагрузки отчётов:", ex?.code || ex?.message || ex);
    /* цикл опроса догонит позже — не блокируем пользователя */
  }
}

/* ---------- URL-роутер раздела /ptd (History API) ---------- */
/* Маршруты: /ptd (обзор) и /ptd/<раздел>. Приложение теперь живёт только
   под этим маршрутом; главная «/» — публичная страница landing. */
const PTD_BASE = (() => {
  const p = String(location.pathname || "/");
  const i = p.indexOf("/ptd");
  return i >= 0 ? p.slice(0, i) + "/ptd" : "/ptd";
})();
const VIEWS_URL = ["dash", "reports", "fill", "payroll", "staff", "roster", "logs", "cadets", "builder", "users", "security", "trainer", "feedback", "academy", "academy_form", "rbac", "prefixes", "site"];

function viewFromUrl() {
  const p = String(location.pathname || "");
  const m = /^.*\/ptd\/([a-z]+)\/?$/.exec(p);
  return m && VIEWS_URL.includes(m[1]) ? m[1] : "dash";
}
function syncUrl(replace = false) {
  const url = S.view === "dash" ? PTD_BASE : `${PTD_BASE}/${S.view}`;
  try { (replace ? history.replaceState : history.pushState)({ view: S.view }, "", url); } catch { /* file:// — без URL */ }
}
// Переход на раздел: состояние + URL + отрисовка (единая точка для всех кнопок)
function go(view) {
  // Уходим из конфигуратора без сохранения — возвращаем сохранённый дизайн
  if (S.view === "site" && view !== "site" && siteDraft) {
    siteDraft = null;
    siteDirty = false;
    applyVisuals(S.siteConfig);
  }
  S.view = view;
  window.scrollTo({ top: 0 });
  syncUrl();
  renderNav();
  renderView();
}
window.addEventListener("popstate", () => {
  if (!S.inApp) return;
  const next = viewFromUrl();
  // «Назад» из конфигуратора: несохранённое превью откатываем к сохранённому
  if (S.view === "site" && next !== "site" && siteDraft) {
    siteDraft = null;
    siteDirty = false;
    applyVisuals(S.siteConfig);
  }
  S.view = next;
  renderNav();
  renderView();
});

/* ============================================================
   Навигация LSPD OS — 5 компактных групп строго в одну строку:
   1 одиночная кнопка («Обзор») + 4 выпадающих меню.
   Иконки — инлайновые SVG в стиле lucide (16px, stroke 1.75, currentColor):
   без внешних зависимостей и без React-сборки.
   ============================================================ */
const NAV_ICONS = {
  dashboard: '<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>',
  reports: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M16 13H8"/><path d="M16 17H8"/><path d="M10 9H8"/>',
  send: '<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.4 2.6a1 1 0 0 1 3 3l-9 9a2 2 0 0 1-.9.5l-2.9.9a.5.5 0 0 1-.6-.6l.9-2.9a2 2 0 0 1 .5-.9z"/>',
  wallet: '<path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2"/><path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4"/>',
  academy: '<path d="M21.4 10.9a1 1 0 0 0 0-1.8L12.8 5.2a2 2 0 0 0-1.6 0L2.6 9.1a1 1 0 0 0 0 1.8l8.6 3.9a2 2 0 0 0 1.6 0z"/><path d="M22 10v6"/><path d="M6 12.5V16a6 3 0 0 0 12 0v-3.5"/>',
  cadets: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="m16 11 2 2 4-4"/>',
  forms: '<rect width="8" height="4" x="8" y="2" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><path d="M12 11h4"/><path d="M12 16h4"/><path d="M8 11h.01"/><path d="M8 16h.01"/>',
  builder: '<rect width="7" height="7" x="14" y="3" rx="1"/><path d="M10 21V8a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5a1 1 0 0 0-1-1H3"/>',
  staff: '<path d="M20 13c0 5-3.5 7.5-7.7 9a1 1 0 0 1-.6 0C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.2-2.7a1.2 1.2 0 0 1 1.6 0C14.5 3.8 17 5 19 5a1 1 0 0 1 1 1z"/>',
  logs: '<path d="M15 12h-5"/><path d="M15 8h-5"/><path d="M19 17V5a2 2 0 0 0-2-2H4"/><path d="M8 21h12a2 2 0 0 0 2-2v-1a1 1 0 0 0-1-1H11a1 1 0 0 0-1 1v1a2 2 0 1 1-4 0V5a2 2 0 1 0-4 0v2a1 1 0 0 0 1 1h3"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9"/><path d="M16 3.1a4 4 0 0 1 0 7.8"/>',
  rbac: '<path d="M2.6 17.4A2 2 0 0 0 2 18.8V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.2a2 2 0 0 0 1.4-.6l.8-.8a6.5 6.5 0 1 0-4-4z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/>',
  palette: '<circle cx="13.5" cy="6.5" r=".5" fill="currentColor"/><circle cx="17.5" cy="10.5" r=".5" fill="currentColor"/><circle cx="8.5" cy="7.5" r=".5" fill="currentColor"/><circle cx="6.5" cy="12.5" r=".5" fill="currentColor"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.83-.44-1.12-.29-.29-.44-.65-.44-1.13a1.64 1.64 0 0 1 1.67-1.67h2c3.05 0 5.55-2.5 5.55-5.55C21.97 6.01 17.46 2 12 2z"/>',
  settings: '<path d="M20 7h-9"/><path d="M14 17H5"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
};

const navIcon = (name, cls = "nav-ico") =>
  `<svg class="${cls}" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${NAV_ICONS[name] || ""}</svg>`;

/* 5 смысловых групп. Пункты и сами группы фильтруются правами:
   если в группе не осталось доступных разделов — она не показывается. */
function navGroups() {
  if (maintenanceBlocked()) return []; // тех. работы: обычные роли видят только экран обслуживания
  const groups = [
    {
      id: "g-dash", label: "Обзор", icon: "dashboard",
      items: [{ id: "dash", label: "Обзор", icon: "dashboard" }],
    },
    {
      id: "g-reports", label: "Отчёты и выплаты", icon: "reports",
      items: [
        can("can_view_own_reports") || can("can_view_all_reports") ? { id: "reports", label: "Отчёты", icon: "reports" } : null,
        can("can_submit_reports") ? { id: "fill", label: "Отправить отчёт", icon: "send" } : null,
        legacyCan("manage_balance") || legacyCan("set_payouts") ? { id: "payroll", label: "Выплаты", icon: "wallet" } : null,
      ],
    },
    {
      id: "g-academy", label: "Академия и заявки", icon: "academy",
      items: [
        can("can_view_academy_apps") ? { id: "academy", label: "Заявки", icon: "academy" } : null,
        can("can_view_all_reports") ? { id: "cadets", label: "Кадеты", icon: "cadets" } : null,
        can("can_edit_academy_form") ? { id: "academy_form", label: "Формы заявок", icon: "forms" } : null,
        legacyCan("build_forms") ? { id: "builder", label: "Конструктор", icon: "builder" } : null,
      ],
    },
    {
      id: "g-dept", label: "Отдел и логи", icon: "staff",
      items: [
        // «Состав отдела» — открыт всем вошедшим (от Student of PTD, ур. 1)
        { id: "roster", label: "Состав отдела", icon: "users" },
        { id: "staff", label: "Состав PTD", icon: "staff" },
        can("can_view_logs") ? { id: "logs", label: "Логи LSPD", icon: "logs" } : null,
      ],
    },
    {
      id: "g-admin", label: "Управление", icon: "users",
      items: [
        isDev() || legacyCan("create_instructors") || can("can_manage_users") || can("can_manage_staff") || can("can_delete_users")
          ? { id: "users", label: "Состав и доступы", icon: "users" } : null,
        canViewSecurity()
          ? { id: "security", label: "Безопасность и входы", icon: "rbac" } : null,
        canUseTrainer() ? { id: "trainer", label: "Тренажёр экзамена", icon: "cap" } : null,
        canManageFeedback() ? { id: "feedback", label: "Обращения", icon: "eye" } : null,
        isDev() || can("can_manage_permissions") ? { id: "rbac", label: "Права должностей", icon: "rbac" } : null,
        isDev() || can("can_manage_site_config") ? { id: "prefixes", label: "Дизайн префиксов", icon: "palette" } : null,
        isDev() ? { id: "site", label: "Конфигуратор сайта", icon: "settings" } : null,
      ],
    },
  ];
  return groups
    .map(g => ({ ...g, items: (g.items || []).filter(Boolean) }))
    .filter(g => g.items.length);
}

/* Плоский список доступных разделов (для мобильного меню и проверки deep-link) */
const navTabs = () => navGroups().flatMap(g =>
  g.items.map(i => ({ ...i, group: g.label, groupIcon: g.icon })));

let navBound = false;
const hoverCapable = () =>
  typeof window !== "undefined" && window.matchMedia("(hover:hover) and (min-width:1025px)").matches;

function closeNavMenus() {
  document.querySelectorAll("#navTabs .nav-item.open").forEach(item => {
    item.classList.remove("open");
    item.querySelector(".nav-toggle")?.setAttribute("aria-expanded", "false");
  });
}
function openNavMenu(item) {
  if (!item) return;
  item.classList.add("open");
  item.querySelector(".nav-toggle")?.setAttribute("aria-expanded", "true");
}

function bindNavOnce() {
  if (navBound) return;
  navBound = true;
  const nav = document.getElementById("navTabs");
  if (!nav) return;
  // клик вне меню / Escape — закрыть
  document.addEventListener("click", e => { if (!e.target.closest("#navTabs .nav-item")) closeNavMenus(); });
  document.addEventListener("keydown", e => { if (e.key === "Escape") { closeNavMenus(); closeMobileNav(); } });
  // наведение — только на устройствах с мышью и на десктопной ширине
  nav.addEventListener("mouseover", e => {
    if (!hoverCapable()) return;
    const item = e.target.closest(".nav-item");
    if (!item || item.classList.contains("open")) return;
    closeNavMenus();
    openNavMenu(item);
  });
  nav.addEventListener("mouseleave", () => { if (hoverCapable()) closeNavMenus(); });
  // ArrowDown с кнопки — сразу в первый пункт меню (доступность с клавиатуры)
  nav.addEventListener("keydown", e => {
    if (e.key !== "ArrowDown") return;
    const item = e.target.closest(".nav-item");
    if (!item) return;
    e.preventDefault();
    openNavMenu(item);
    item.querySelector(".nav-menu-item")?.focus();
  });
}

function renderNav() {
  const groups = navGroups();
  const nav = document.getElementById("navTabs");
  if (!nav) return;
  const activeGroup = groups.find(g => g.items.some(i => i.id === S.view));

  nav.innerHTML = groups.map(g => {
    const active = activeGroup?.id === g.id;
    // если в группе доступен один раздел — обычная кнопка, без «пустого» дропдауна
    if (g.items.length === 1) {
      const item = g.items[0];
      return `<button class="nav-btn ${active ? "active" : ""}" data-view="${item.id}" title="${esc(g.label)}">
        ${navIcon(item.icon)}<span class="nav-label">${esc(g.label)}</span></button>`;
    }
    return `<div class="nav-item" data-group="${g.id}">
      <button class="nav-btn nav-toggle ${active ? "active" : ""}" data-toggle="${g.id}"
              aria-haspopup="true" aria-expanded="false" title="${esc(g.label)}">
        ${navIcon(g.icon)}<span class="nav-label">${esc(g.label)}</span>${navIcon("chevron", "nav-chev")}
      </button>
      <div class="nav-menu" role="menu" aria-label="${esc(g.label)}">
        ${g.items.map(i => `<button class="nav-menu-item ${i.id === S.view ? "active" : ""}" role="menuitem"
            data-view="${i.id}" ${i.id === S.view ? 'aria-current="page"' : ""}>
          ${navIcon(i.icon, "nav-menu-ico")}<span>${esc(i.label)}</span></button>`).join("")}
      </div>
    </div>`;
  }).join("");

  nav.querySelectorAll("[data-view]").forEach(b => b.onclick = () => { closeNavMenus(); go(b.dataset.view); });
  nav.querySelectorAll("[data-toggle]").forEach(b => b.onclick = e => {
    e.preventDefault();
    e.stopPropagation();
    const item = b.closest(".nav-item");
    const wasOpen = item.classList.contains("open");
    closeNavMenus();
    if (!wasOpen) openNavMenu(item);
  });
  bindNavOnce();

  /* Мобильное меню: группы с заголовками и плитками-иконками */
  const mnav = document.getElementById("mobileNav");
  if (mnav) {
    mnav.innerHTML = groups.map(g => `
      <div class="m-group">
        <span class="m-group-title">${navIcon(g.icon, "nav-menu-ico")}${esc(g.label)}</span>
        ${g.items.map(i => `<button class="m-tile ${i.id === S.view ? "active" : ""}" data-view="${i.id}">
          ${navIcon(i.icon, "nav-menu-ico")}<span>${esc(i.label)}</span></button>`).join("")}
      </div>`).join("");
    mnav.querySelectorAll(".m-tile").forEach(b => b.onclick = () => { closeMobileNav(); closeNavMenus(); go(b.dataset.view); });
  }
}

/* ---------- Мобильная навигация (бургер / выдвижная панель) ---------- */
const BURGER_SVG = {
  menu: '<line x1="4" x2="20" y1="6" y2="6"/><line x1="4" x2="20" y1="12" y2="12"/><line x1="4" x2="20" y1="18" y2="18"/>',
  close: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
};
function setBurgerIcon(open) {
  const b = document.getElementById("btnBurger");
  if (!b) return;
  b.setAttribute("aria-expanded", open ? "true" : "false");
  b.setAttribute("aria-label", open ? "Закрыть меню" : "Открыть меню");
  b.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
    stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${open ? BURGER_SVG.close : BURGER_SVG.menu}</svg>`;
}

function toggleMobileNav() {
  const d = document.getElementById("mobileNav");
  const ov = document.getElementById("drawerOverlay");
  if (!d) return;
  const open = d.classList.toggle("open");
  if (ov) ov.classList.toggle("show", open);
  setBurgerIcon(open);
}

function closeMobileNav() {
  const d = document.getElementById("mobileNav");
  if (!d || !d.classList.contains("open")) { setBurgerIcon(false); return; }
  d.classList.remove("open");
  document.getElementById("drawerOverlay")?.classList.remove("show");
  setBurgerIcon(false);
}

function renderView() {
  if (!S.inApp) return;
  const v = document.getElementById("views");
  v.className = "content view-anim";
  try {
    // Тех. работы: обычные роли не видят содержимое кабинета вообще
    if (maintenanceBlocked()) { v.innerHTML = viewMaintenance(); return; }
    if (S.view === "dash")     { v.innerHTML = viewDash(); bindDash(); }
    if (S.view === "reports")  { v.innerHTML = viewReports() + payoutSummaryHtml(); bindReports(); }
    if (S.view === "fill")     { v.innerHTML = viewFill(); bindFill(); }
    if (S.view === "payroll")  { v.innerHTML = viewPayroll(); bindPayroll(); }
    if (S.view === "cadets")   v.innerHTML = viewCadets();
    if (S.view === "roster")   { v.innerHTML = viewRoster(); bindRoster(); }
    if (S.view === "staff")    { v.innerHTML = viewPtd(); bindPtd(); }
    if (S.view === "logs")     { v.innerHTML = viewLogs(); bindLogs(); }
    if (S.view === "builder")  { v.innerHTML = viewBuilder(); bindBuilder(); }
    if (S.view === "users")    { v.innerHTML = viewUsers(); bindUsers(); }
    if (S.view === "academy")  { v.innerHTML = viewAcademy(); bindAcademy(); }
    if (S.view === "academy_form") { v.innerHTML = viewAcademyForm(); bindAcademyForm(); }
    if (S.view === "rbac")     { v.innerHTML = viewRbac(); bindRbac(); }
    if (S.view === "prefixes") { v.innerHTML = viewPrefixes(); bindPrefixes(); }
    if (S.view === "security") { v.innerHTML = viewSecurity(); bindSecurity(); }
    if (S.view === "trainer")  { v.innerHTML = viewTrainer(); bindTrainer(); }
    if (S.view === "feedback") { v.innerHTML = viewFeedback(); bindFeedback(); }
    if (S.view === "site")     { v.innerHTML = viewSite(); bindSite(); }
  } catch (ex) {
    /* Ошибка рендера одного раздела не должна выглядеть как «кнопка не работает» */
    console.error("Рендер раздела «" + S.view + "»:", ex);
    v.innerHTML = `<div class="page-head"><h2 class="grad-text">Раздел недоступен</h2></div>
      <div class="glass empty">Не удалось открыть раздел «${esc(S.view)}».<br>
      Обновите страницу (F5). Если ошибка повторяется — сообщите Developer.</div>`;
  }
}
/* ---------- Технические работы: экран для обычных ролей ---------- */
function viewMaintenance() {
  return `<div class="site-maintenance-inline">${maintenanceMarkup(S.siteConfig, { loginHref: "", inline: true })}</div>`;
}

/* ---------- Статусы / роутер-хелперы ---------- */
const STATUS_RU = { pending: "На рассмотрении", approved: "Одобрен", rejected: "Отклонён" };
const statusChip = s => `<span class="chip ${s}">● ${STATUS_RU[s] || s}</span>`;
const noForm = () => `<div class="glass empty">Форма ещё не настроена — разработчик задаст поля в конструкторе 🧩</div>`;

/* ---------- Обзор ---------- */
// Зеркало счётчиков отчётов в localStorage: показывает актуальные числа сразу после
// открытия дашборда на мобильном интернете, пока onSnapshot(getDocs) ещё не ответил.
const REPORTS_MIRROR_KEY = "lspd_reports_mirror_v1";

// Нормализация строки для сопоставления авторов: без учёта регистра,
// подчёркивания приравнены пробелам, пробелы схлопнуты (Loys_Surolev == "Loys Surolev")
const normAuthor = s => String(s ?? "").toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ").trim();

// Все возможные идентификаторы текущего пользователя (uid, логин, ник)
const myAuthorKeys = () => {
  const p = S.profile || {};
  return [
    p.id, p.uid, p.userId, p.login, p.email, p.name, p.nick, p.author,
  ].map(v => normAuthor(v)).filter(Boolean);
};

// Универсальный фильтр «моих» отчётов: совпадение по ЛЮБОМУ из полей автора
// (userId/uid/login/nick/author/instructor/instructorId/instructorName) —
// работает и для старых, и для новых отчётов, без учёта регистра и «_»/пробелов
const isMyReport = r => {
  const keys = myAuthorKeys();
  if (!keys.length) return false;
  const fields = [
    r.instructorId, r.userId, r.uid, r.authorId, r.login, r.nick,
    r.author, r.instructor, r.instructorName, r.userName,
  ];
  return fields.some(f => f && keys.includes(normAuthor(f)));
};

const myReportList = () => {
  if (can("can_view_all_reports")) return S.reports;
  return S.reports.filter(isMyReport);
};

function saveReportsMirror() {
  if (!S.profile) return;
  const list = myReportList();
  try {
    const m = JSON.parse(localStorage.getItem(REPORTS_MIRROR_KEY) || "{}");
    m[S.profile.id] = {
      total: list.length,
      pending: list.filter(r => r.status === "pending").length,
      approved: list.filter(r => r.status === "approved").length,
      rejected: list.filter(r => r.status === "rejected").length,
      at: Date.now(),
    };
    localStorage.setItem(REPORTS_MIRROR_KEY, JSON.stringify(m));
  } catch { /* хранилище недоступно — не критично */ }
}

function readReportsMirror() {
  try {
    const m = JSON.parse(localStorage.getItem(REPORTS_MIRROR_KEY) || "{}");
    return m[myId()] || null;
  } catch { return null; }
}

function reportStats() {
  const list = myReportList();
  if (!S.reportsLoaded) {
    // Список ещё едет по сети — показываем сохранённые значения вместо «0 отчётов»
    const m = readReportsMirror();
    return m || { total: list.length, pending: 0, approved: 0, rejected: 0 };
  }
  return {
    total: list.length,
    pending: list.filter(r => r.status === "pending").length,
    approved: list.filter(r => r.status === "approved").length,
    rejected: list.filter(r => r.status === "rejected").length,
  };
}

/* ============================================================
   Расширенные фишки конфигуратора: водяной знак, пасхалка,
   подсветка курсора, таймер и опрос на «Обзоре»
   ============================================================ */

const siteMvpNick = () => String(S.siteConfig?.staff?.mvp || "").trim().toLowerCase();
const isMvp = nick => !!siteMvpNick() && String(nick || "").trim().toLowerCase() === siteMvpNick();

function applyExtras(cfg) {
  const c = cfg || S.siteConfig || {};
  const nick = String(S.profile?.nickname || "");
  let mark = document.getElementById("ptdWatermark");
  if (c.security?.watermark && nick) {
    if (!mark && document.body) {
      mark = document.createElement("div");
      mark.id = "ptdWatermark";
      mark.className = "ptd-watermark";
      mark.setAttribute("aria-hidden", "true");
      document.body.appendChild(mark);
    }
    if (mark) mark.textContent = nick;
  } else if (mark && mark.remove) mark.remove();
  if (c.interactive?.easterEgg !== false) bindLogoEgg();
  bindSpotlight();
  startCountdownTicker();
}

let logoEggBound = false;
function bindLogoEgg() {
  if (logoEggBound || typeof document === "undefined") return;
  const logo = document.querySelector && document.querySelector(".topbar .brand-link");
  if (!logo) return;
  logoEggBound = true;
  let hits = 0, last = 0;
  logo.addEventListener("click", e => {
    if (S.siteConfig?.interactive?.easterEgg === false) return;
    const now = Date.now();
    if (now - last > 1500) hits = 0;
    last = now;
    if (++hits < 5) return;
    hits = 0;
    e.preventDefault();
    confettiBurst();
  });
}

function confettiBurst() {
  if (typeof document === "undefined" || !document.body) return;
  const box = document.createElement("div");
  box.className = "ptd-confetti";
  box.setAttribute("aria-hidden", "true");
  const colors = ["var(--accent-color,#3B82F6)", "var(--secondary-color,#8B5CF6)", "#FCD34D"];
  box.innerHTML = Array.from({ length: 28 }).map((_, i) =>
    `<i style="--x:${Math.round(Math.random() * 100)}%;--d:${(Math.random() * 0.6).toFixed(2)}s;` +
    `--r:${Math.round(Math.random() * 360)}deg;background:${colors[i % 3]}"></i>`).join("");
  document.body.appendChild(box);
  sounds.notify();
  setTimeout(() => box.remove(), 1800);
}

let spotlightBound = false;
function bindSpotlight() {
  if (spotlightBound || typeof document === "undefined" || !document.addEventListener) return;
  spotlightBound = true;
  let frame = 0;
  document.addEventListener("pointermove", e => {
    if (!String(document.documentElement?.dataset?.fx || "").includes("spotlight")) return;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const el = e.target instanceof Element ? e.target.closest(".glass, .notif-card, .roster-card") : null;
      if (!el) return;
      const r = el.getBoundingClientRect();
      el.style.setProperty("--mx", `${Math.round(e.clientX - r.left)}px`);
      el.style.setProperty("--my", `${Math.round(e.clientY - r.top)}px`);
    });
  }, { passive: true });
}

/* Таймер обратного отсчёта (тик 1 c, только при активной вкладке) */
let countdownTimer = null;
function countdownText(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return `${d}д ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}
function tickDashCountdowns() {
  tickCountdowns(document);
}
function startCountdownTicker() {
  if (countdownTimer) return;
  countdownTimer = setInterval(() => {
    if (typeof document !== "undefined" && document.hidden) return;
    if (document.querySelector("[data-countdown]")) tickDashCountdowns();
  }, 1000);
}

/* Быстрый опрос: голос в localStorage, проценты — от общего числа */
const POLL_KEY = "lspd_poll_v1";
function pollState(count) {
  try {
    const raw = JSON.parse(localStorage.getItem(POLL_KEY) || "{}");
    const votes = Array.isArray(raw.votes) ? raw.votes.slice(0, count).map(n => Number(n) || 0) : [];
    while (votes.length < count) votes.push(0);
    return { my: Number.isInteger(raw.my) ? raw.my : -1, votes };
  } catch { return { my: -1, votes: new Array(count).fill(0) }; }
}
function pollSave(state) { try { localStorage.setItem(POLL_KEY, JSON.stringify(state)); } catch { } }
function pollVote(idx) {
  const opts = (S.siteConfig?.poll?.options || []).filter(Boolean);
  const state = pollState(opts.length);
  if (state.my === idx) return;
  if (state.my >= 0 && state.votes[state.my] > 0) state.votes[state.my]--;
  state.votes[idx] = (state.votes[idx] || 0) + 1;
  state.my = idx;
  pollSave(state);
  if (S.view === "dash") renderView();
}

function dashExtrasHtml() {
  const c = S.siteConfig || {};
  const parts = [];
  const until = Date.parse(String(c.countdown?.until || ""));
  if (Number.isFinite(until) && until > Date.now()) {
    parts.push(`<div class="glass card ptd-countdown">
      <span class="pc-label">${esc(c.countdown?.title || "До события")}</span>
      <b class="pc-value" data-countdown="${until}">${esc(countdownText(until - Date.now()))}</b>
    </div>`);
  }
  const opts = (c.poll?.options || []).filter(Boolean);
  if (String(c.poll?.question || "").trim() && opts.length) {
    const state = pollState(opts.length);
    const total = state.votes.reduce((a, b) => a + b, 0);
    const denom = total || 1;
    parts.push(`<div class="glass card ptd-poll">
      <b class="pp-question">${esc(c.poll.question)}</b>
      <div class="pp-options">
        ${opts.map((o, i) => {
          const pct = Math.round((state.votes[i] || 0) / denom * 100);
          return `<button class="pp-opt ${state.my === i ? "voted" : ""}" data-poll-vote="${i}">
            <span class="pp-name">${esc(o)}</span><span class="pp-pct">${pct}%</span>
            <i class="pp-bar" style="width:${pct}%"></i></button>`;
        }).join("")}
      </div>
      <span class="hint">Голосов: ${total}</span>
    </div>`);
  }
  return parts.join("");
}

/* ============================================================
   Тренажёр экзамена (12 вопросов, строго без 10-66)
   ============================================================ */
const EXAM_QUESTIONS = [
  { q: "Что означает код 10-55?", a: ["Трафик-стоп (остановка ТС)", "ДТП с пострадавшими", "Погоня за подозреваемым"], k: 0, e: "10-55 — трафик-стоп по инициативе сотрудника." },
  { q: "С чего начинается корректный трафик-стоп?", a: ["С требования выйти из машины", "С представления и указания причины остановки", "С проверки багажника"], k: 1, e: "Сначала представление (имя, звание) и причина остановки." },
  { q: "Как правильно остановить транспорт?", a: ["Перекрыть полосу своим авто", "Выбрать безопасное место и включить спецсигналы", "Остановиться вплотную к водителю"], k: 1, e: "Безопасное место, дистанция и предупреждающие сигналы." },
  { q: "Как обращаться к гражданину по Уставу LSPD?", a: ["На «ты», сокращённо", "На «Вы», вежливо и по регламенту", "Как удобно сотруднику"], k: 1, e: "Устав требует вежливого обращения на «Вы»." },
  { q: "Когда разрешено применять физическую силу (ФП)?", a: ["При любом неповиновении", "Только при реальной угрозе жизни/здоровью", "Всегда после второго вопроса"], k: 1, e: "Сила — только соразмерно реальной угрозе." },
  { q: "Огнестрельное оружие применяется…", a: ["При угрозе жизни сотрудника или граждан", "При отказе показать документы", "При оскорблении сотрудника"], k: 0, e: "Оружие — крайняя мера при угрозе жизни." },
  { q: "Код 10-20 означает…", a: ["Местоположение", "Нужна помощь", "Задержанный"], k: 0, e: "10-20 — сообщение о местоположении." },
  { q: "Код 10-4 означает…", a: ["Принято / понял", "Отбой", "Погоня"], k: 0, e: "10-4 — подтверждение приёма информации." },
  { q: "Код 10-50 означает…", a: ["ДТП", "Патрулирование", "Остановка ТС"], k: 0, e: "10-50 — дорожно-транспортное происшествие." },
  { q: "Код 10-15 означает…", a: ["Задержанный под стражей", "Конец смены", "Проверка документов"], k: 0, e: "10-15 — задержанный / лицо под стражей." },
  { q: "Водитель отказался предоставить документы. Действия?", a: ["Отпустить без последствий", "Зафиксировать отказ, доложить старшему и действовать по регламенту", "Сразу применить оружие"], k: 1, e: "Отказ фиксируется, решение — по регламенту с докладом." },
  { q: "Какое правило НЕ относится к трафик-стопу?", a: ["Проверка документов и причины остановки", "Безопасная дистанция и наблюдение", "Обыск багажника без оснований"], k: 2, e: "Обыск без оснований запрещён Уставом." },
];

function viewTrainer() {
  if (!S.trainer) S.trainer = { answers: [], done: false };
  const st = S.trainer;
  const score = st.answers.reduce((n, a, i) => n + (a === EXAM_QUESTIONS[i].k ? 1 : 0), 0);
  const wrong = st.answers.map((a, i) => (a !== EXAM_QUESTIONS[i].k ? i : -1)).filter(i => i >= 0);
  const passed = score >= 10;

  if (!st.done) {
    return `
    <div class="page-head">
      <h2 class="grad-text">🎓 Тренажёр экзамена</h2>
      <span class="chip rank">${EXAM_QUESTIONS.length} вопросов · проходной 10/12</span>
    </div>
    <div class="glass card trainer-list">
      ${EXAM_QUESTIONS.map((item, i) => `<div class="tr-q">
        <b>${i + 1}. ${esc(item.q)}</b>
        <div class="tr-opts">${item.a.map((v, j) => `
          <label class="tr-opt"><input type="radio" name="q${i}" value="${j}"><span>${esc(v)}</span></label>`).join("")}</div>
      </div>`).join("")}
      <button class="btn btn-primary shine" id="trainerSubmit" type="button">Проверить ответы</button>
    </div>`;
  }

  return `
  <div class="page-head">
    <h2 class="grad-text">🎓 Тренажёр экзамена</h2>
    <span class="chip rank">${EXAM_QUESTIONS.length} вопросов · проходной 10/12</span>
  </div>
  <div class="glass card trainer-result ${passed ? "ok" : "bad"}">
    <b>${score}/${EXAM_QUESTIONS.length} — ${passed ? "Сдано ✅" : "Не сдано ✖"}</b>
    <span class="hint">${passed ? "Отличный результат — допускаетесь к экзамену у инструктора." : "Повторите материал и попробуйте снова (проходной балл — 10/12)."}</span>
    ${wrong.length ? `<div class="trainer-review">${wrong.map(i => `
      <div class="tr-row">
        <b>${i + 1}. ${esc(EXAM_QUESTIONS[i].q)}</b>
        <span class="tr-bad">Ваш ответ: ${esc(EXAM_QUESTIONS[i].a[st.answers[i]] ?? "—")}</span>
        <span class="tr-ok">Верно: ${esc(EXAM_QUESTIONS[i].a[EXAM_QUESTIONS[i].k])}</span>
        <span class="hint">${esc(EXAM_QUESTIONS[i].e)}</span>
      </div>`).join("")}</div>` : ""}
    <button class="btn btn-primary shine" id="trainerRestart" type="button">Пройти заново</button>
  </div>`;
}

function bindTrainer() {
  if (!S.trainer) S.trainer = { answers: [], done: false };
  const submit = document.getElementById("trainerSubmit");
  if (submit) submit.onclick = () => {
    const answers = EXAM_QUESTIONS.map((_, i) => {
      const el = document.querySelector(`input[name="q${i}"]:checked`);
      return el ? Number(el.value) : -1;
    });
    S.trainer = { answers, done: true };
    renderView();
  };
  const restart = document.getElementById("trainerRestart");
  if (restart) restart.onclick = () => { S.trainer = { answers: [], done: false }; renderView(); };
}

/* Статистика инструктора + ТОП-3 недели */
function instructorStats(byId, byNick) {
  const nick = String(byNick || "").toLowerCase();
  const list = (S.reports || []).filter(r =>
    (byId && r.instructorId === byId) || (nick && String(r.instructorName || "").toLowerCase() === nick));
  const ex = examField();
  const examValue = r => String((ex ? r.answers?.[ex.id] : r.answers?.exam) ?? "");
  const approved = list.filter(r => r.status === "approved");
  const count = re => approved.filter(r => re.test(examValue(r))).length;

  const weekAgo = Date.now() - 7 * 86400000;
  const weekly = new Map();
  for (const r of approved) {
    if ((r.submittedAt || 0) < weekAgo) continue;
    const key = r.instructorId || r.instructorName || "—";
    weekly.set(key, (weekly.get(key) || 0) + 1);
  }
  const top = [...weekly.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
  const rank = top.findIndex(([key]) => (byId && key === byId) || (nick && String(key).toLowerCase() === nick)) + 1;

  return {
    total: list.length,
    approved: approved.length,
    pct: list.length ? Math.round(approved.length / list.length * 100) : 0,
    lectures: count(/лекц/i),
    traffic: count(/трафик|10-55/i),
    theory: count(/теор/i),
    rank,
  };
}

const statsCardHtml = (title, st) => `<div class="glass card stats-card">
  <b>${esc(title)}</b>
  <div class="st-grid">
    <span><em>${st.lectures}</em>Лекции</span>
    <span><em>${st.traffic}</em>Трафик-стоп</span>
    <span><em>${st.theory}</em>Теория</span>
    <span><em>${st.pct}%</em>Одобрено</span>
  </div>
  <span class="hint">${st.rank ? `Место в ТОП-3 недели: #${st.rank}` : "В ТОП-3 недели пока не входит"} · отчётов: ${st.total}</span>
</div>`;

/* ============================================================
   Обращения на главной (жалобы и благодарности) — Commander+
   ============================================================ */
function viewFeedback() {
  if (!canManageFeedback()) {
    return `<div class="page-head"><h2 class="grad-text">📨 Обращения</h2></div>
      <div class="glass empty">Раздел доступен Commander of PTD и выше.</div>`;
  }
  const rows = S.feedback || [];
  const kindChip = k => k === "complaint"
    ? `<span class="chip rejected">Жалоба</span>`
    : `<span class="chip approved">Благодарность</span>`;
  return `
  <div class="page-head">
    <h2 class="grad-text">📨 Благодарности и жалобы</h2>
    <div class="fb-toolbar">
      <span class="chip rank">${rows.filter(r => r.status === "new").length} новых</span>
      <button class="btn btn-sm" id="fbRefresh" type="button">⟳ Обновить</button>
    </div>
  </div>
  <div class="glass table-wrap cardify">
    ${rows.length ? `<table>
      <thead><tr><th>Дата</th><th>Тип</th><th>Сотрудник</th><th>От кого</th><th>Сообщение</th><th>Доказательства</th><th></th></tr></thead>
      <tbody>${rows.map(r => `<tr class="${r.status === "new" ? "row-pending" : ""}">
        <td data-l="Дата" class="muted" style="white-space:nowrap">${esc(fmt(r.at))}</td>
        <td data-l="Тип">${kindChip(r.kind)}</td>
        <td data-l="Сотрудник"><b>${esc(r.targetNick || "—")}</b></td>
        <td data-l="От кого">${esc(r.authorNick || "—")}</td>
        <td data-l="Сообщение" style="max-width:420px">${esc(r.message || "")}</td>
        <td data-l="Доказательства">${r.proof ? `<a class="link-grad" href="${esc(r.proof)}" target="_blank" rel="noopener noreferrer">Ссылка ↗</a>` : "—"}</td>
        <td><div class="fb-toolbar">
          <button class="btn btn-sm ${r.status === "new" ? "btn-ok" : ""}" data-fb-mark="${esc(r.id)}" data-fb-status="${r.status === "new" ? "reviewed" : "new"}">${r.status === "new" ? "Рассмотрено" : "Вернуть"}</button>
          ${btnTrashHtml(`data-fb-del="${esc(r.id)}"`, "Удалить обращение")}
        </div></td>
      </tr>`).join("")}</tbody></table>`
      : (S.feedbackLoaded ? `<div class="empty">Обращений пока нет</div>` : skeletonRows(6, 4))}
  </div>`;
}

function bindFeedback() {
  const btn = document.getElementById("fbRefresh");
  if (btn) btn.onclick = () => loadFeedback();
  if (!S.feedbackLoaded) loadFeedback();
}

async function loadFeedback() {
  try {
    const rows = await dbCall({ op: "feedbackList" }, { timeout: 10000, retries: 0 });
    S.feedback = Array.isArray(rows) ? rows : [];
    S.feedbackLoaded = true;
  } catch (ex) {
    toast(authErrorRu(ex), "bad");
  }
  if (S.view === "feedback") renderView();
}

function viewDash() {
  const s = reportStats();
  const scope = can("can_view_all_reports") ? "Все отчёты системы" : "Ваши отчёты";
  return `
  <div class="page-head">
    <h2 class="grad-text">Привет, ${esc(S.profile.name)}! 👋</h2>
    ${posBadge(S.profile)}
    ${isMvp(nickOf(S.profile)) ? `<span class="chip mvp">MVP недели</span>` : ""}
  </div>
  ${dashExtrasHtml()}
  ${statsCardHtml("Моя эффективность", instructorStats(myId(), S.profile?.nickname))}
  ${S.siteConfig.lockdown ? `<div class="lockdown-banner">
    <span class="lockdown-banner-dot"></span>
    <b>CODE RED // TACTICAL ALERT</b>
    <span>В Лос-Сантосе действует режим повышенной готовности. Соблюдайте тактический протокол и следите за указаниями руководства.</span>
  </div>` : ""}
  <div class="grid grid-3">
    <div class="glass stat"><span class="ico">🗂</span><b>${s.total}</b><span>${scope}${S.reportsLoaded ? "" : " <span class='muted' style='font-size:11px'>(по кешу)</span>"}</span></div>
    <div class="glass stat"><span class="ico">⏳</span><b>${s.pending}</b><span>На рассмотрении</span></div>
    <div class="glass stat"><span class="ico">✅</span><b>${s.approved}</b><span>Одобрено</span></div>
    <div class="glass stat"><span class="ico">❌</span><b>${s.rejected}</b><span>Отклонено</span></div>
    <div class="glass stat"><span class="ico">💰</span><b>${fmtMoney(balanceOf(myId()))}</b><span>Баланс</span></div>
  </div>
  ${S.form ? `<div class="glass card">
    <h3 style="margin-bottom:6px">${esc(S.form.title)}</h3>
    <p class="muted" style="margin-bottom:14px">${esc(S.form.description)}</p>
    <div class="fb-toolbar">
      <button class="btn btn-primary shine" data-go="fill">Заполнить отчёт <span class="arrow">→</span></button>
      <button class="btn" data-go="reports">Смотреть отчёты</button>
      ${legacyCan("build_forms") ? `<button class="btn" data-go="builder">🧩 Конструктор</button>` : ""}
    </div>
  </div>` : noForm()}`;
}

function bindDash() {
  document.querySelectorAll("[data-go]").forEach(b => b.onclick = () => go(b.dataset.go));
}

/* ---------- Отчёты ---------- */
function visibleReports() {
  return myReportList();
}

function viewReports() {
  const list = visibleReports();
  const filter = window.__repFilter || "all";
  const filtered = filter === "all" ? list : list.filter(r => r.status === filter);
  const rows = filtered.map(r => {
    const inst = S.users.find(u => u.id === r.instructorId);
    const f0 = S.form?.fields?.[0];
    const firstVal = f0 ? String(r.answers?.[f0.id] ?? "—") : "—";
    return `<tr>
      <td data-l="Отчёт">#${r.id.slice(0, 5).toUpperCase()}<span class="sub">${fmt(r.submittedAt)}</span></td>
      <td data-l="Инструктор">${profileCardHtml(inst ? nickOf(inst) : (r.instructorName || "—"), inst ? posBadge(inst) : "")}</td>
      <td data-l="Курсант">${esc(firstVal.length > 24 ? firstVal.slice(0, 24) + "…" : firstVal)}</td>
      <td data-l="Статус">${statusChip(r.status)}</td>
      <td><div class="fb-toolbar">
        <button class="btn btn-sm" data-view-r="${r.id}">Просмотр</button>
        ${canDeleteReports() ? btnTrashHtml(`data-del-r="${esc(r.id)}"`, "Удалить отчёт навсегда") : ""}
        ${legacyCan("edit_reports") && !(isMyReport(r) && isInst()) ? `<button class="btn btn-sm" data-edit-r="${r.id}">✏️</button>` : ""}
        ${can("can_review_reports") && r.status === "pending" && !(isMyReport(r) && isInst()) ? `
          <button class="btn btn-sm btn-ok" data-approve-r="${r.id}">Одобрить</button>
          <button class="btn btn-sm btn-bad" data-reject-r="${r.id}">Отклонить</button>` : ""}
      </div></td>
    </tr>`;
  }).join("");

  const filters = [["all", "Все"], ["pending", "На рассмотрении"], ["approved", "Одобрены"], ["rejected", "Отклонены"]]
    .map(([k, l]) => `<button class="tab ${filter === k ? "active" : ""}" data-f="${k}">${l}</button>`).join("");

  return `
  <div class="page-head"><h2 class="grad-text">${can("can_view_all_reports") ? "Все отчёты" : "Мои отчёты"}</h2></div>
  <div class="tabs" style="justify-content:flex-start">${filters}</div>
  <div class="glass table-wrap cardify">
    ${filtered.length ? `<table>
      <thead><tr><th>Отчёт</th><th>Инструктор</th><th>Курсант</th><th>Статус</th><th>Действия</th></tr></thead>
      <tbody>${rows}</tbody></table>` : `<div class="empty">Пока нет отчётов 🗂</div>`}
  </div>`;
}

function bindReports() {
  document.querySelectorAll("[data-f]").forEach(b => b.onclick = () => { window.__repFilter = b.dataset.f; renderView(); });
  document.querySelectorAll("[data-view-r],[data-edit-r]").forEach(b => b.onclick = () => openReview(b.dataset.viewR || b.dataset.editR, !!b.dataset.editR, false, false));
  document.querySelectorAll("[data-approve-r]").forEach(b => b.onclick = () => openReview(b.dataset.approveR, false, true, false));
  document.querySelectorAll("[data-reject-r]").forEach(b => b.onclick = () => openReview(b.dataset.rejectR, false, false, true));
}
/* ---------- Рендер одного поля формы ---------- */
function renderAnswerInput(f, val, { disabled = false, name = "ans" } = {}) {
  const d = disabled ? "disabled" : "";
  if (f.type === "textarea") return `<textarea name="${name}" data-fid="${f.id}" ${d}>${esc(val ?? "")}</textarea>`;
  if (f.type === "select") return `<select name="${name}" data-fid="${f.id}" ${d}>
      <option value="">— выберите —</option>
      ${f.options.map(o => `<option ${val === o ? "selected" : ""}>${esc(o)}</option>`).join("")}
    </select>`;
  if (f.type === "radio") return f.options.map(o => `
      <label class="check-row"><input type="radio" name="${name}_${f.id}" value="${esc(o)}" data-fid="${f.id}" ${val === o ? "checked" : ""} ${d}> ${esc(o)}</label>`).join("");
  if (f.type === "checkbox") return f.options.map(o => `
      <label class="check-row"><input type="checkbox" name="${name}_${f.id}" value="${esc(o)}" data-fid="${f.id}" ${(val || []).includes(o) ? "checked" : ""} ${d}> ${esc(o)}</label>`).join("");
  return `<input type="${f.type}" name="${name}" data-fid="${f.id}" value="${esc(val ?? "")}" ${d}>`;
}

function collectAnswers(scopeEl, fields) {
  const answers = {};
  for (const f of fields) {
    if (f.type === "radio") answers[f.id] = scopeEl.querySelector(`[data-fid="${f.id}"]:checked`)?.value ?? "";
    else if (f.type === "checkbox")
      answers[f.id] = [...scopeEl.querySelectorAll(`[data-fid="${f.id}"]`)].filter(i => i.checked).map(i => i.value);
    else answers[f.id] = scopeEl.querySelector(`[data-fid="${f.id}"]`)?.value ?? "";
  }
  return answers;
}

/* ---------- Отправить отчёт ---------- */
function viewFill() {
  if (!can("can_submit_reports"))
    return `<div class="page-head"><h2 class="grad-text">Отправить отчёт</h2></div>
      <div class="glass empty">У вашей должности нет права «Сдача отчётов инструктора» (can_submit_reports).</div>`;
  if (!S.form) return `<div class="page-head"><h2 class="grad-text">Отправить отчёт</h2></div>` + noForm();
  const f = S.form;
  return `
  <div class="page-head"><h2 class="grad-text">Отправить отчёт</h2></div>
  <div class="grid grid-2" style="align-items:start">
    <form class="glass card" id="fillForm" style="display:grid;gap:16px">
      <div><h3 style="font-size:19px">${esc(f.title)}</h3><p class="muted" style="margin-top:4px">${esc(f.description)}</p></div>
      ${f.fields.map(fl => `<div class="field"><span>${esc(fl.label)} ${fl.required ? '<i style="color:var(--bad)">*</i>' : ""}</span>${renderAnswerInput(fl)}</div>`).join("")}
      <hr class="divider">
      <button class="btn btn-primary btn-block shine" type="submit">Отправить на рассмотрение <span class="arrow">→</span></button>
      <div id="fillError" class="form-error" hidden></div>
    </form>
    <div class="glass card hint" style="display:grid;gap:10px">
      <b>Как это работает</b>
      <span>1. Инструктор заполняет отчёт об экзамене и отправляет его.</span>
      <span>2. Отчёт получает статус <b>«На рассмотрении»</b>.</span>
      <span>3. Звание выше Инструктора (или тот, кому выдан доступ) одобряет или отклоняет отчёт.</span>
      <span>4. При одобрении сумма за экзамен зачисляется на баланс автоматически.</span>
      <span>5. Руководитель со спец. доступом списывает с баланса (например, после выплаты в игре).</span>
    </div>
  </div>`;
}

function bindFill() {
  document.getElementById("fillForm").addEventListener("submit", async e => {
    e.preventDefault();
    const err = document.getElementById("fillError");
    const submit = e.target.querySelector('button[type="submit"]');
    const answers = collectAnswers(e.target, S.form.fields);
    const missing = S.form.fields.filter(f => {
      if (!f.required) return false;
      const v = answers[f.id];
      return f.type === "checkbox" ? !v.length : !String(v).trim();
    });
    if (missing.length) {
      err.hidden = false;
      err.textContent = "Заполните обязательные поля: " + missing.map(f => f.label).join(", ");
      return;
    }
    const original = submit.innerHTML;
    submit.disabled = true;
    submit.innerHTML = "⏳ Отправка...";
    try {
      // Записываем ВСЕ идентификаторы автора; сервер проверяет, что отчёт от своего имени
      await dbCall({
        op: "add", col: "reports",
        data: {
          instructorId: myId(), instructorName: S.profile.name,
          userId: myId(), uid: myId(), authorId: myId(),
          login: S.profile.login || S.profile.email || "",
          nick: S.profile.name, author: S.profile.name,
          instructor: S.profile.name,
          answers, status: "pending", submittedAt: Date.now(),
          reviewedBy: null, reviewedAt: null, comment: "",
        },
      });
      // Принудительный рефетч с сервера (в обход кеша)
      await refetchReports();
      toast("Отчёт отправлен на рассмотрение!", "ok");
      go("reports");
    } catch (ex) { toast(authErrorRu(ex), "bad"); }
    submit.disabled = false;
    submit.innerHTML = original;
  });
}
/* ---------- Просмотр / одобрение / отклонение / редактирование ---------- */
function openReview(id, editMode, approveMode = false, rejectMode = false) {
  const r = S.reports.find(x => x.id === id);
  if (!r || !S.form) return;
  // Защита: инструктор не может проверять, одобрять или редактировать собственный отчёт
  // (руководство и разработчик — могут)
  if (isMyReport(r) && isInst() && (editMode || approveMode || rejectMode)) {
    toast("Инструктор не может проверять свой отчёт", "bad");
    return;
  }
  const inst = S.users.find(u => u.id === r.instructorId);
  const editable = editMode && legacyCan("edit_reports");
  const review = (approveMode || rejectMode) && can("can_review_reports");

  const qa = S.form.fields.map(f => {
    const v = r.answers?.[f.id] ?? "";
    const shown = f.type === "checkbox" ? ((v || []).join(", ") || "—") : (String(v) || "—");
    return `<div class="qa-item"><div class="q">${esc(f.label)}${f.required ? " *" : ""}</div>
      ${editable ? `<div style="margin-top:6px">${renderAnswerInput(f, v)}</div>`
        : `<div class="a">${esc(shown)}</div>`}
    </div>`;
  }).join("");

  const title = approveMode ? "Одобрить отчёт" : rejectMode ? "Отклонить отчёт" : editable ? "Редактирование отчёта" : "Просмотр отчёта";
  const ex = examField();
  const payCfg = S.siteConfig?.payout || {};
  const basePay = Math.round((Number(payCfg.baseExam) || 0) * (Number(payCfg.multiplier) || 1));
  const paid = approveMode ? ((ex ? (S.payouts[r.answers?.[ex.id]] || 0) : 0) || basePay) : 0;

  openModal(`
    <h3>${title}</h3>
    <div class="modal-sub modal-meta">
      <span class="mm-id">#${r.id.slice(0, 5).toUpperCase()}</span>
      <span class="mm-sep" aria-hidden="true"></span>
      ${modalAuthorHtml(inst ? nickOf(inst) : (r.instructorName || "—"), inst ? posBadge(inst) : "")}
      <span class="mm-sep" aria-hidden="true"></span>
      <span class="mm-date">${fmt(r.submittedAt)}</span>
      <span class="mm-sep" aria-hidden="true"></span>
      ${statusChip(r.status)}
    </div>
    <div class="qa" id="reviewAnswers">${qa}</div>
    ${approveMode && paid > 0 ? `<div class="hint" style="margin-top:10px">💡 При одобрении инструктору будет зачислено <b style="color:var(--ok)">${fmtMoney(paid)}</b></div>` : ""}
    ${review ? `<div class="review-box" style="margin-top:14px">
        <label class="field"><span>Комментарий ${rejectMode ? "(обязателен при отклонении)" : "(необязательно)"}</span>
        <textarea id="reviewComment" placeholder="Ваш комментарий…">${esc(r.comment || "")}</textarea></label>
      </div>` : (r.comment && r.status !== "pending" ? `<div class="review-box" style="margin-top:14px">
        <label class="field"><span>Комментарий проверяющего</span><textarea disabled>${esc(r.comment)}</textarea></label></div>` : "")}
    <div class="modal-actions">
      ${canDeleteReports() ? btnTrashHtml('id="delReport"', "Удалить отчёт навсегда") : ""}
      <button class="btn btn-ghost" data-close>Закрыть</button>
      ${editable ? `<button class="btn btn-primary shine" id="saveEdit">Сохранить изменения</button>` : ""}
      ${review ? `<button class="btn ${rejectMode ? "btn-bad" : "btn-ok"}" id="doReview">${rejectMode ? "Отклонить" : "Одобрить"}</button>` : ""}
    </div>`);

  const saveBtn = document.getElementById("saveEdit");
  if (saveBtn) saveBtn.onclick = async () => {
    saveBtn.disabled = true;
    try {
      await dbCall({ op: "update", col: "reports", id: r.id, data: { answers: collectAnswers(document.getElementById("reviewAnswers"), S.form.fields) } });
      refetchReports();
      closeModal(); toast("Отчёт обновлён", "ok");
    } catch (ex) { toast(authErrorRu(ex), "bad"); }
    saveBtn.disabled = false;
  };

  const delRep = document.getElementById("delReport");
  if (delRep) delRep.onclick = () => deleteRecord("reports", r.id);

  const doBtn = document.getElementById("doReview");
  if (doBtn) doBtn.onclick = async () => {
    const comment = document.getElementById("reviewComment").value.trim();
    if (rejectMode && !comment) { toast("Укажите причину отклонения", "bad"); return; }
    /* Optimistic UI: статус отчёта меняется мгновенно, сервер догоняет фоном */
    const prev = { status: r.status, comment: r.comment, reviewedBy: r.reviewedBy, reviewedAt: r.reviewedAt };
    Object.assign(r, {
      status: rejectMode ? "rejected" : "approved",
      comment,
      reviewedBy: S.profile?.name || "",
      reviewedAt: Date.now(),
    });
    closeModal();
    if (S.view === "reports") renderView();
    if (rejectMode) toast("Отчёт отклонён", "bad");
    else toast(`Отчёт одобрен ✅${paid > 0 ? ` · зачислено +${fmtMoney(paid)}` : ""}`, "ok");
    try {
      await dbCall({ op: "review", id: r.id, approve: !rejectMode, comment, paid }, { timeout: 12000, retries: 0 });
      refetchReports(); // фоновое уточнение (не блокирует интерфейс)
    } catch (ex) {
      Object.assign(r, prev); // откат
      if (S.view === "reports") renderView();
      toast(authErrorRu(ex), "bad");
    }
  };
}

/* ---------- Конструктор форм (как в Google Forms) ---------- */
let draft = null;

/* Копия формы для редактирования: у списочных полей всегда есть массив options
   (в старых сохранённых формах он мог потеряться — тогда восстановим пустым). */
const draftFrom = src => {
  const copy = JSON.parse(JSON.stringify(src || {}));
  delete copy.id;
  copy.title = String(copy.title || "");
  copy.description = String(copy.description || "");
  copy.fields = (Array.isArray(copy.fields) ? copy.fields : []).map(fl => ({
    ...fl,
    id: fl.id || uid(),
    type: fl.type || "text",
    label: String(fl.label || ""),
    required: !!fl.required,
    options: LIST_TYPES.includes(fl.type)
      ? (Array.isArray(fl.options) ? fl.options.map(o => String(o ?? "")) : [])
      : [],
  }));
  return copy;
};

function viewBuilder() {
  if (!S.form && !isDev()) return `<div class="page-head"><h2 class="grad-text">🧩 Конструктор форм</h2></div>` + noForm();
  if (!draft) draft = draftFrom(S.form || defaultForm());
  const f = draft;
  const fieldCard = (fl, i) => `
  <div class="fb-field glass" data-i="${i}">
    <div class="fb-head">
      <input type="text" data-act="label" value="${esc(fl.label)}" placeholder="Текст вопроса / поля">
      <select data-act="type">
        ${FIELD_TYPES.map(t => `<option value="${t.v}" ${fl.type === t.v ? "selected" : ""}>${t.label}</option>`).join("")}
      </select>
      <label class="check-row"><input type="checkbox" data-act="req" ${fl.required ? "checked" : ""}> Обязательное</label>
      <div class="fb-row">
        <button class="btn btn-ghost" data-act="up" ${i === 0 ? "disabled" : ""}>↑</button>
        <button class="btn btn-ghost" data-act="down" ${i === f.fields.length - 1 ? "disabled" : ""}>↓</button>
        <button class="btn btn-bad" data-act="del">✕</button>
      </div>
    </div>
    ${LIST_TYPES.includes(fl.type) ? `
      <div class="grid" style="gap:8px">
        ${fl.options.map((o, oi) => `<div class="opt-row">
            <span>${fl.type === "checkbox" ? "☑" : "○"}</span>
            <input type="text" data-act="opt" data-oi="${oi}" value="${esc(o)}" placeholder="Вариант ${oi + 1}" maxlength="120">
            <button class="btn btn-bad" data-act="optdel" data-oi="${oi}" title="Удалить вариант">✕</button>
          </div>`).join("")}
        ${fl.options.length ? "" : `<span class="hint">Вариантов пока нет — нажмите «＋ Вариант», чтобы добавить.</span>`}
        <button class="btn optadd" data-act="optadd">＋ Вариант</button>
      </div>` : ""}
  </div>`;

  return `
  <div class="page-head">
    <h2 class="grad-text">🧩 Конструктор форм</h2>
    <div class="fb-toolbar">
      <button class="btn btn-ghost" id="resetBuilder">Сбросить</button>
      <button class="btn btn-primary shine" id="saveBuilder">Сохранить форму</button>
    </div>
  </div>
  <div class="glass card form-meta">
    <label class="field"><span>Название формы</span><input id="fbTitle" value="${esc(f.title)}"></label>
    <label class="field"><span>Описание</span><textarea id="fbDesc" style="min-height:60px">${esc(f.description)}</textarea></label>
  </div>
  <div class="grid" id="fbFields">${f.fields.length ? f.fields.map(fieldCard).join("") : `<div class="glass empty">Полей пока нет — добавьте первое ниже 👇</div>`}</div>
  <div class="glass card">
    <b style="display:block;margin-bottom:10px">Добавить поле:</b>
    <div class="fb-toolbar">
      ${FIELD_TYPES.map(t => `<button class="btn btn-sm" data-add="${t.v}">＋ ${t.label}</button>`).join("")}
    </div>
    <hr class="divider" style="margin:14px 0">
    <span class="hint">Изменения применяются после нажатия «Сохранить форму» и сразу видны всем сотрудникам. Уже отправленные отчёты сохраняют свои ответы.</span>
  </div>`;
}

function bindBuilder() {
  if (!draft) draft = draftFrom(S.form || defaultForm());
  const rerender = () => { renderNav(); renderView(); };

  document.getElementById("fbTitle").oninput = e => draft.title = e.target.value;
  document.getElementById("fbDesc").oninput = e => draft.description = e.target.value;

  document.getElementById("saveBuilder").onclick = async () => {
    if (!draft.title.trim()) { toast("Укажите название формы", "bad"); return; }
    const empty = draft.fields.find(fl => LIST_TYPES.includes(fl.type) && !fieldOptions(fl).length);
    if (empty) { toast(`Поле «${empty.label || "без названия"}»: добавьте хотя бы один вариант`, "bad"); return; }
    const btn = document.getElementById("saveBuilder");
    btn.disabled = true;
    btn.textContent = "⏳ Сохранение...";
    try {
      // options у radio/checkbox/select уходят на сервер как массив строк (JSONB app_settings)
      const data = JSON.parse(JSON.stringify(draft));
      data.fields = data.fields.map(fl => LIST_TYPES.includes(fl.type)
        ? { ...fl, options: fl.options.map(o => String(o).trim()).filter(Boolean) }
        : { ...fl, options: [] });
      const saved = await dbCall({ op: "set", col: "form", id: "current", data });
      // Сервер возвращает актуальную форму — сразу обновляем S.form,
      // чтобы варианты были видны и в конструкторе, и на вкладке «Выплаты»
      if (saved && Array.isArray(saved.fields)) S.form = saved;
      draft = null;
      toast("Форма сохранена ✅", "ok");
      renderView();
    } catch (ex) {
      btn.disabled = false;
      btn.textContent = "Сохранить форму";
      toast(authErrorRu(ex), "bad");
    }
  };
  document.getElementById("resetBuilder").onclick = () => { draft = draftFrom(S.form || defaultForm()); rerender(); };

  document.querySelectorAll("[data-add]").forEach(b => b.onclick = () => {
    const t = b.dataset.add;
    draft.fields.push({ id: uid(), type: t, label: "Новый вопрос", required: false, options: LIST_TYPES.includes(t) ? ["Вариант 1", "Вариант 2"] : [] });
    rerender();
  });

  document.querySelectorAll("#fbFields [data-act]").forEach(el => {
    const i = +el.closest(".fb-field").dataset.i;
    const fl = draft.fields[i];
    const act = el.dataset.act;
    if (act === "label") el.oninput = e => fl.label = e.target.value;
    if (act === "req") el.onchange = e => fl.required = e.target.checked;
    if (act === "type") el.onchange = e => {
      fl.type = e.target.value;
      if (LIST_TYPES.includes(fl.type) && !fieldOptions(fl).length) fl.options = ["Вариант 1", "Вариант 2"];
      rerender();
    };
    if (act === "up") el.onclick = () => { [draft.fields[i - 1], draft.fields[i]] = [draft.fields[i], draft.fields[i - 1]]; rerender(); };
    if (act === "down") el.onclick = () => { [draft.fields[i + 1], draft.fields[i]] = [draft.fields[i], draft.fields[i + 1]]; rerender(); };
    if (act === "del") el.onclick = () => { draft.fields.splice(i, 1); rerender(); };
    if (act === "opt") el.oninput = e => {
      if (!Array.isArray(fl.options)) fl.options = [];
      fl.options[+el.dataset.oi] = e.target.value;
    };
    if (act === "optadd") el.onclick = () => {
      if (!Array.isArray(fl.options)) fl.options = [];
      fl.options.push("Вариант " + (fl.options.length + 1));
      rerender();
      const inputs = document.querySelectorAll(`.fb-field[data-i="${i}"] [data-act="opt"]`);
      inputs[inputs.length - 1]?.focus();
    };
    if (act === "optdel") el.onclick = () => { fl.options.splice(+el.dataset.oi, 1); rerender(); };
  });
}
/* ---------- Пользователи, должности и доступы ---------- */
const posOptionsHtml = (includeDev, selected = "") => Object.entries(POSITIONS)
  .filter(([k]) => includeDev || k !== "developer")
  .map(([k, v]) => `<option value="${k}" ${k === selected ? "selected" : ""}>${esc(v.title)} · ур. ${v.level}</option>`)
  .join("");

/* ---------- Дисциплинарные взыскания: счётчики и бейджи ---------- */
const DISC_WARN_MAX = 3;
const DISC_REP_MAX = 3;
const warningsOf = u => Math.max(0, +u?.warningsCount || 0);
const reprimandsOf = u => Math.max(0, +u?.reprimandsCount || 0);
const warningsLockedOf = u => u?.warningsLocked === true;
/* Компактные индикаторы взысканий (только если есть что показывать) */
const discBadgesHtml = u => {
  const w = warningsOf(u), r = reprimandsOf(u), locked = warningsLockedOf(u);
  if (!w && !r && !locked) return "";
  return `<span class="disc-badges">
    ${w ? `<span class="disc-badge disc-warn" title="Предупреждения: ${w} из ${DISC_WARN_MAX}">Пред: ${w}/${DISC_WARN_MAX}</span>` : ""}
    ${r ? `<span class="disc-badge disc-rep" title="Выговоры: ${r} из ${DISC_REP_MAX}">Выг: ${r}/${DISC_REP_MAX}</span>` : ""}
    ${locked && !w ? `<span class="disc-badge disc-lock" title="Выдача предупреждений заблокирована — выдавайте только выговоры">Пред: блок</span>` : ""}
  </span>`;
};
/* Взыскания: право матрицы + только сотрудники строго ниже по рангу */
const canSanction = u => {
  if (!u || u.id === myId()) return false;
  if (isDev()) return true;
  if (!(can("can_issue_warnings") || can("can_issue_sanctions"))) return false;
  if (positionOf(u) === "developer") return false;
  return posLevel(u) < posLevel();
};

function viewUsers() {
  const myLvl = posLevel();
  // Создавать можно только должности строго ниже своей (Developer — любые)
  const creatable = Object.entries(POSITIONS)
    .filter(([k, v]) => isDev() || (k !== "developer" && v.level < myLvl))
    .map(([k, v]) => `<option value="${k}" ${k === "student" ? "selected" : ""}>${esc(v.title)} · ур. ${v.level}</option>`)
    .join("");
  const canCreate = isDev() || legacyCan("create_instructors") || can("can_manage_users") || can("can_manage_staff");
  return `
  <div class="page-head"><h2 class="grad-text">👥 Состав и доступы</h2>
    ${posBadge(S.profile)}
  </div>
  <div class="grid users-layout" style="align-items:start">
    ${canCreate ? `<form class="glass card glow-card" id="userForm" style="display:grid;gap:14px" autocomplete="off">
      <b>Создать аккаунт</b>
      <label class="field"><span>Игровой никнейм</span><input id="uNick" placeholder="Ivan_Petrov" maxlength="41" required></label>
      <div class="grid grid-2">
        <label class="field"><span>Логин для входа</span><input id="uLogin" placeholder="ivan" maxlength="32" required></label>
        <label class="field"><span>Пароль (мин. 6)</span><input id="uPass" type="text" placeholder="••••••" required></label>
      </div>
      <label class="field"><span>Должность (role)</span><select id="uPosition">${creatable}</select></label>
      <div class="hint">Права новой должности настраиваются в матрице «Права должностей» — персональные legacy-доступы больше не нужны.</div>
      <button class="btn btn-primary btn-block shine" type="submit">Создать аккаунт <span class="arrow">→</span></button>
      <div id="userError" class="form-error" hidden></div>
    </form>` : `<div class="glass card hint">Создавать аккаунты может Developer или руководитель с правом «Управление составом» (can_manage_staff).</div>`}
    <div class="glass table-wrap cardify">
      ${usersTableHtml()}
    </div>
  </div>`;
}

/* Skeleton на время первой загрузки — вместо «Загрузка...» */
const skeletonRows = (cols = 4, rows = 4) => `
  <div class="skel-list" aria-hidden="true">
    ${Array.from({ length: rows }).map(() => `<div class="skel-row-item">
      ${Array.from({ length: cols }).map((_, i) => `<span class="skel" style="width:${[70, 45, 55, 35][i % 4]}%"></span>`).join("")}
    </div>`).join("")}
  </div>`;

/* Порядок строк таблицы «Состав и доступы»: строго по убыванию должности
   Developer (99) → Curator (7) → Assist. Curator (6) → Commander (5) →
   D.C. (4) → Instructor (3) → Officer (2) → Student (1).
   Внутри одной должности — по алфавиту никнейма (А→Я).
   Порядок пересчитывается на каждом рендере, поэтому после смены должности
   через модалку таблица перестраивается мгновенно (без перезагрузки). */
const staffRank = u => POSITIONS[positionOf(u)]?.level || 0;
const sortStaffRows = list => list.slice().sort((a, b) => {
  const la = staffRank(a), lb = staffRank(b);
  if (la !== lb) return lb - la;                       // старшие должности — выше
  return nickOf(a).localeCompare(nickOf(b), "ru", { sensitivity: "base" }); // внутри — по алфавиту
});

/* Разметка списка сотрудников — общая для рендера вью и фоновых обновлений.
   Колонки строго: «Сотрудник» (один основной ник), «Логин», «Должность» (бейдж).
   В «Действиях» — только ✏️ (ник / пароль / должность в одном окне) и удаление. */
function usersTableHtml() {
  if (!S.usersLoaded) return skeletonRows(4, 4);
  if (!S.users.length) return `<div class="empty">Сотрудников пока нет — создайте первый аккаунт 👤</div>`;
  const rows = sortStaffRows(S.users).map(u => {
    /* Developer может редактировать и собственную строку */
    const canEdit = canManagePos(u) || (isDev() && u.id === myId());
    const editsOrder = !!u.pending; // оптимистичная строка «в процессе»
    return `<tr class="${editsOrder ? "row-pending" : ""}" data-uid="${esc(u.id)}">
      <td data-l="Сотрудник">
        <div class="staff-id">
          <b class="cp-nick">${esc(nickOf(u))}</b>
          <span class="staff-rank">${posBadge(u)}</span>
          ${discBadgesHtml(u)}
          ${activityBadge(u)}
        </div>
      </td>
      <td data-l="Логин"><span class="staff-login">${esc(loginOf(u))}</span></td>
      <td><div class="tbl-actions">
        ${canEdit ? `<button class="tbl-act" data-staff-edit="${esc(u.id)}" title="Изменить ник, логин, пароль и должность" aria-label="Изменить сотрудника">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"
               stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>
        </button>` : ""}
        ${canSanction(u) ? `<button class="tbl-act" data-sanction="${esc(u.id)}" title="Взыскания: предупреждения и выговоры" aria-label="Взыскания">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"
               stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v18"/><path d="M5 7h14"/><path d="M5 7l-3 6a3 3 0 0 0 6 0z"/><path d="M19 7l-3 6a3 3 0 0 0 6 0z"/></svg>
        </button>` : ""}
        ${u.id !== myId() && (isDev() || can("can_delete_users") || can("can_manage_users") || can("can_manage_staff")) ? `<button class="tbl-act danger" data-del-u="${esc(u.id)}" title="Удалить аккаунт" aria-label="Удалить аккаунт">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"
               stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>
        </button>` : `<span class="muted" style="font-size:12px">это вы</span>`}
      </div></td>
    </tr>`;
  }).join("");
  return `<table class="staff-table">
      <thead><tr><th>Сотрудник</th><th>Логин</th><th class="th-act">Действия</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <details class="staff-hint">
      <summary>Как работают права и редактирование</summary>
      <div class="hint">Права определяет матрица «Права должностей». Назначать можно только должности ниже своей: Curator управляет всеми до Assist. Curator, Developer — любыми. Ник, логин, пароль и должность меняются в одном окне (✏️).</div>
    </details>`;
}

function bindUsers() {
  const form = document.getElementById("userForm");
  if (form) form.addEventListener("submit", async e => {
    e.preventDefault();
    const err = document.getElementById("userError");
    err.hidden = true;
    const nickname = nickNorm(document.getElementById("uNick").value);
    const login = loginNorm(document.getElementById("uLogin").value);
    const pass = document.getElementById("uPass").value.trim();
    const role = document.getElementById("uPosition")?.value || "student";
    const submit = e.target.querySelector('button[type="submit"]');
    const original = submit.innerHTML;
    const fail = msg => { err.hidden = false; err.textContent = msg; toast(msg, "bad"); };

    // Валидация по тем же правилам, что и на сервере
    if (!NICK_STRICT.test(nickname)) return fail("Игровой никнейм — формат «Имя_Фамилия», например Ivan_Petrov.");
    if (!LOGIN_STRICT.test(login)) return fail("Логин: 3–32 символа — латиница, цифры и . _ -");
    if (pass.length < 6) return fail("Пароль минимум 6 символов.");
    if (!POSITIONS[role]) return fail("Выберите должность.");
    if (S.users.some(u => loginOf(u).toLowerCase() === login)) return fail("Такой логин уже занят.");
    if (S.users.some(u => nickOf(u).toLowerCase() === nickname.toLowerCase())) return fail("Такой игровой никнейм уже занят.");

    /* Optimistic UI: строка появляется сразу (0 мс), сервер подтверждает фоном */
    const tempId = "tmp_" + uid();
    const optimistic = {
      id: tempId, nickname, name: nickname.replace(/_/g, " "), login,
      position: role, positionLevel: POSITIONS[role].level,
      positionTitle: POSITIONS[role].title, rank: POSITIONS[role].title,
      pending: true,
    };
    S.users = [optimistic, ...S.users];
    updateUsersTable();
    submit.disabled = true;
    submit.innerHTML = "⏳ Создание...";
    try {
      const res = await dbCall({ op: "staffCreate", nickname, login, password: pass, role }, { timeout: 10000, retries: 0 });
      const created = res?.user;
      S.users = S.users.map(u => u.id === tempId ? (created || { ...optimistic, pending: false }) : u);
      updateUsersTable();
      toast(`Аккаунт «${nickname}» создан ✅`, "ok");
      e.target.reset();
      dbCall({ op: "list", col: "users" })
        .then(rows => { applyUsers(rows); updateUsersTable(); })
        .catch(() => { /* цикл опроса догонит */ });
    } catch (ex) {
      S.users = S.users.filter(u => u.id !== tempId); // откат оптимистичной строки
      updateUsersTable();
      fail(ex?.code ? authErrorRu(ex) : (ex?.message || "Не удалось создать аккаунт."));
    }
    submit.disabled = false;
    submit.innerHTML = original;
  });

  bindUsersTable();
}

/* Изменение сотрудника (ник / логин / пароль / должность) — can_manage_staff */
function openStaffEdit(id) {
  const u = S.users.find(x => x.id === id);
  if (!u) return;
  openModal(`
    <h3>Изменить сотрудника</h3>
    <div class="modal-sub modal-meta">
      ${modalAuthorHtml(nickOf(u), posBadge(u))}
      ${discBadgesHtml(u) ? `<span class="mm-sep" aria-hidden="true"></span>${discBadgesHtml(u)}` : ""}
    </div>
    <div class="grid" style="gap:12px">
      <label class="field"><span>Игровой никнейм</span><input id="seNick" value="${esc(nickOf(u))}" maxlength="41"></label>
      <label class="field"><span>Логин для входа</span><input id="seLogin" value="${esc(loginOf(u))}" maxlength="32"></label>
      <label class="field"><span>Новый пароль (пусто — не менять)</span><input id="sePass" type="text" placeholder="••••••"></label>
      ${canManagePos(u) ? `<label class="field"><span>Должность (role)</span><select id="seRole">${posOptionsHtml(isDev(), positionOf(u))}</select></label>` : ""}
    </div>
    <div class="modal-actions">
      <button class="btn btn-ghost" data-close>Отмена</button>
      ${canSanction(u) ? `<button class="btn btn-ghost" id="seDisc">⚖️ Взыскания</button>` : ""}
      <button class="btn btn-primary shine" id="seSave">Сохранить</button>
    </div>`);
  const discBtn = document.getElementById("seDisc");
  if (discBtn) discBtn.onclick = () => openSanction(id);
  const btn = document.getElementById("seSave");
  btn.onclick = async () => {
    const nickname = nickNorm(document.getElementById("seNick").value);
    const login = loginNorm(document.getElementById("seLogin").value);
    const password = document.getElementById("sePass").value.trim();
    const role = document.getElementById("seRole")?.value;
    if (!NICK_STRICT.test(nickname)) { toast("Никнейм — формат «Имя_Фамилия»", "bad"); return; }
    if (!LOGIN_STRICT.test(login)) { toast("Логин: 3–32 символа (латиница, цифры, . _ -)", "bad"); return; }
    if (password && password.length < 6) { toast("Пароль минимум 6 символов", "bad"); return; }

    /* Optimistic UI: новые ник/логин/должность видны сразу */
    const prev = { ...u };
    Object.assign(u, {
      nickname, name: nickname.replace(/_/g, " "), login,
      ...(role ? {
        position: role, positionTitle: POSITIONS[role].title,
        rank: POSITIONS[role].title, positionLevel: POSITIONS[role].level,
      } : {}),
    });
    updateUsersTable();
    closeModal();
    toast("Изменения сохранены ✅", "ok");
    btn.disabled = true;
    try {
      const body = { op: "staffUpdate", id, nickname, login };
      if (password) body.password = password;
      if (role) body.role = role;
      const res = await dbCall(body, { timeout: 10000, retries: 0 });
      if (res?.user) Object.assign(u, res.user);
      updateUsersTable();
      dbCall({ op: "list", col: "users" })
        .then(rows => { applyUsers(rows); updateUsersTable(); })
        .catch(() => { });
    } catch (ex) {
      Object.assign(u, prev); // откат при ошибке сервера
      updateUsersTable();
      toast(authErrorRu(ex), "bad");
    }
    btn.disabled = false;
  };
}

/* Модалка взысканий: предупреждения (лимит 3) и выговоры (лимит 3) */
function openSanction(id) {
  const u = S.users.find(x => x.id === id);
  if (!u) return;
  if (!canSanction(u)) { toast("Недостаточно прав для взысканий этому сотруднику", "bad"); return; }
  const locked = warningsLockedOf(u);
  openModal(`
    <h3>Дисциплинарные взыскания</h3>
    <div class="modal-sub modal-meta">
      ${modalAuthorHtml(nickOf(u), posBadge(u))}
      <span class="mm-sep" aria-hidden="true"></span>
      <span class="mm-date">${discBadgesHtml(u) || "взысканий нет"}</span>
    </div>
    <div class="grid" style="gap:12px">
      <div class="disc-grid">
        <button class="btn btn-sm disc-warn-btn" data-disc-add="warning" ${locked ? "disabled" : ""}
          title="${locked ? "Выдача предупреждений заблокирована — выдавайте только выговоры" : "Выдать предупреждение"}">+1 Предупреждение</button>
        <button class="btn btn-sm btn-bad" data-disc-add="reprimand" title="Выдать выговор">+1 Выговор</button>
        <button class="btn btn-sm btn-ghost" data-disc-remove="warning" title="Снять предупреждение">−1 Предупреждение</button>
        <button class="btn btn-sm btn-ghost" data-disc-remove="reprimand" title="Снять выговор">−1 Выговор</button>
      </div>
      ${locked ? `<div class="hint disc-lock-hint">Выдача предупреждений заблокирована — выдавайте только выговоры</div>` : ""}
      <label class="field"><span>Причина (обязательно)</span><textarea id="discReason" placeholder="Например: нарушение регламента PTD"></textarea></label>
      <div id="discError" class="form-error" hidden></div>
      <div class="hint">3 предупреждения → автоматически выговор и блокировка предупреждений. 3 выговора → перевод на Officer of PTD.</div>
    </div>
    <div class="modal-actions"><button class="btn btn-ghost" data-close>Закрыть</button></div>`);

  const reasonEl = document.getElementById("discReason");
  const errEl = document.getElementById("discError");
  const buttons = [...document.querySelectorAll("[data-disc-add],[data-disc-remove]")];
  const fail = msg => { errEl.hidden = false; errEl.textContent = msg; toast(msg, "bad"); };

  const send = async (kind, action, btn) => {
    const reason = reasonEl.value.trim();
    errEl.hidden = true;
    if (!reason) return fail("Укажите причину взыскания");
    if (action === "add" && kind === "warning" && locked) {
      return fail("Выдача предупреждений заблокирована — выдавайте только выговоры");
    }
    const label = btn ? btn.innerHTML : "";
    buttons.forEach(b => { b.disabled = true; });
    if (btn) btn.innerHTML = "⏳ Отправка...";
    try {
      const res = await dbCall({ op: "sanction", id: u.id, kind, action, reason }, { timeout: 10000, retries: 0 });
      if (res?.user) Object.assign(u, res.user);
      /* «Состав отдела»: счётчики и должность обновляем без лишнего запроса */
      if (S.view === "roster" && Array.isArray(S.roster.users)) {
        S.roster.users = S.roster.users.map(x => x.id === u.id ? {
          ...x, role: positionOf(u),
          warningsCount: warningsOf(u), reprimandsCount: reprimandsOf(u), warningsLocked: warningsLockedOf(u),
        } : x);
        renderRosterBody();
      }
      closeModal();
      const what = kind === "warning" ? "предупреждение" : "выговор";
      toast(action === "add" ? `Выдан ${what}: ${nickOf(u)}` : `Снят ${what}: ${nickOf(u)}`, action === "add" ? "bad" : "ok");
      dbCall({ op: "list", col: "users" })
        .then(rows => { applyUsers(rows); updateUsersTable(); })
        .catch(() => { });
    } catch (ex) {
      buttons.forEach(b => { b.disabled = false; });
      if (btn) btn.innerHTML = label;
      fail(authErrorRu(ex));
    }
  };

  buttons.forEach(b => b.onclick = () => {
    const kind = b.dataset.discAdd || b.dataset.discRemove;
    send(kind, b.dataset.discAdd ? "add" : "remove", b);
  });
}

/* Перепривязка обработчиков списка сотрудников (оптимистичные действия) */
function bindUsersTable() {
  document.querySelectorAll("[data-staff-edit]").forEach(b => b.onclick = () => openStaffEdit(b.dataset.staffEdit));
  document.querySelectorAll("[data-sanction]").forEach(b => b.onclick = () => openSanction(b.dataset.sanction));
  document.querySelectorAll("[data-del-u]").forEach(b => b.onclick = async () => {
    const u = S.users.find(x => x.id === b.dataset.delU);
    if (!u) return;
    if (positionOf(u) === "developer") { toast("Нельзя удалить аккаунт разработчика", "bad"); return; }
    const snapshot = S.users.slice();
    S.users = S.users.filter(x => x.id !== u.id); // optimistic удаление
    updateUsersTable();
    try {
      await dbCall({ op: "delete", col: "users", id: u.id }, { timeout: 10000, retries: 0 });
      toast(`Аккаунт «${nickOf(u)}» удалён`, "bad");
    } catch (ex) {
      S.users = snapshot; // откат
      updateUsersTable();
      toast(authErrorRu(ex), "bad");
    }
  });
}
/* ---------- Лист кадетов (сводка по сданным экзаменам) ---------- */
function cadetNameField() {
  const fields = S.form?.fields || [];
  return fields.find(f => f.type === "text" && /курсант/i.test(f.label || ""))
      || fields.find(f => f.type === "text")
      || fields[0] || null;
}

function cadetStats() {
  const ex = examField(), nf = cadetNameField();
  const options = examOptions();
  if (!ex || !nf || !options.length) return null;
  const rank = s => s === "approved" ? 2 : s === "pending" ? 1 : 0;
  const map = {};
  for (const r of S.reports) {
    const name = (r.answers?.[nf.id] || "").trim();
    const exam = r.answers?.[ex.id];
    if (!name || !exam) continue;
    if (!map[name]) map[name] = {};
    if (!map[name][exam] || rank(r.status) > rank(map[name][exam])) map[name][exam] = r.status;
  }
  return { map, options };
}

function viewCadets() {
  const st = cadetStats();
  if (!st) return `<div class="page-head"><h2 class="grad-text">🎓 Кадеты</h2></div>
    <div class="glass empty">Список кадетов строится по полю «Тип экзамена» (тип «Один из списка») и полю с именем курсанта в конструкторе 🧩</div>`;
  const rows = Object.entries(st.map)
    .sort((a, b) => a[0].localeCompare(b[0], "ru"))
    .map(([name, exams]) => {
      const passed = st.options.filter(o => exams[o] === "approved").length;
      const done = passed === st.options.length;
      const cells = st.options.map(o => {
        const s = exams[o];
        const ico = s === "approved" ? `<span style="color:var(--ok);font-weight:800">✔</span>`
          : s === "pending" ? `<span style="color:#fbbf24">⏳</span>`
          : s === "rejected" ? `<span style="color:var(--bad)">✖</span>`
          : `<span class="muted">—</span>`;
        return `<td style="text-align:center">${ico}</td>`;
      }).join("");
      return `<tr>
        <td>${esc(name)}</td>${cells}
        <td>${done ? `<span class="chip approved">🎓 Готов к повышению</span>` : `<span class="chip rank">${passed}/${st.options.length} сдано</span>`}</td>
      </tr>`;
    }).join("");

  return `
  <div class="page-head"><h2 class="grad-text">🎓 Кадеты</h2></div>
  <div class="glass table-wrap">
    ${rows ? `<table>
      <thead><tr><th>Курсант</th>${st.options.map(o => `<th style="text-align:center">${esc(o)}</th>`).join("")}<th>Статус</th></tr></thead>
      <tbody>${rows}</tbody></table>` : `<div class="empty">Пока нет отчётов по кадетам 🎓</div>`}
  </div>
  <div class="glass card hint">Список обновляется автоматически: <span style="color:var(--ok)">✔</span> — экзамен сдан (отчёт одобрен), <span style="color:#fbbf24">⏳</span> — отчёт на рассмотрении, <span style="color:var(--bad)">✖</span> — отклонён, «—» — ещё не сдавал. «Готов к повышению» — сданы все типы экзаменов.</div>`;
}

/* ============================================================
   «Состав отдела» — открытый справочник сотрудников PTD
   ============================================================
   Доступен ВСЕМ вошедшим: от Student of PTD (ур. 1) и выше.
   Данные приходят ТОЛЬКО из серверной операции `roster`:
   id · nickname · role · created_at — ни логинов для входа, ни
   паролей/хэшей, ни служебных полей. Редактирование состава
   остаётся в «Управление → Состав и доступы». */
const ROSTER_TTL = 60 * 1000; // справочник меняется редко: 60 с свежести

/* Табы-фильтры по ключевым должностям (уровни PTD) */
const ROSTER_TABS = [
  { id: "all",         label: "Все",               levels: null },
  { id: "command",     label: "Руководство",       levels: [5, 6, 7] },
  { id: "instructors", label: "Инструкторы",       levels: [3, 4] },
  { id: "officers",    label: "Офицеры и кадеты",  levels: [1, 2] },
];

const rosterLevelOf = u => POSITIONS[u?.role]?.level || 0;
/* Инициалы ника: «Loys_Surolev» → «LS» (тактический аватар без картинок) */
const rosterInitials = nick => {
  const parts = String(nick || "").replace(/_/g, " ").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "??";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0].charAt(0) + parts[1].charAt(0)).toUpperCase();
};
/* created_at приходит ISO-строкой; допускаем и число (мс) */
const rosterTs = v => (typeof v === "number" ? v : (Date.parse(String(v || "")) || 0));
const rosterDate = v => { const t = rosterTs(v); return t ? fmt(t) : "—"; };
/* Акцент карточки = цвета префикса должности из «Дизайна префиксов» */
const rosterAccent = role => {
  const p = prefixOf(role) || {};
  return { from: p.from || "#3B82F6", to: p.to || "#8B5CF6", color: p.color || "#EAF0FF" };
};

/* Бейдж должности: Developer — отдельный аккуратный технический, остальные —
   настроенный префикс (цвет, градиент, иконка, свечение из role_prefixes) */
const ROSTER_DEV_BADGE = `<span class="chip roster-dev" title="Системная роль"><svg viewBox="0 0 24 24" width="13" height="13"
  fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="m4 17 6-6-6-6"/><path d="M12 19h8"/></svg><span>Developer</span></span>`;

function rosterBadge(u) {
  const role = String(u?.role || "");
  if (role === "developer") return ROSTER_DEV_BADGE;
  if (!POSITIONS[role]) return `<span class="chip neutral">без должности</span>`;
  return posBadge({ position: role });
}

/* Отфильтрованный и отсортированный список: строго по иерархии сверху вниз
   (Curator, ур. 7 … Student, ур. 1; Developer — как системная роль вверху) */
function rosterFiltered() {
  const q = String(S.roster.q || "").trim().toLowerCase();
  const tab = ROSTER_TABS.find(t => t.id === (S.roster.tab || "all")) || ROSTER_TABS[0];
  return (Array.isArray(S.roster.users) ? S.roster.users : [])
    .filter(u => !q || String(u.nickname || "").toLowerCase().includes(q))
    .filter(u => !tab.levels || tab.levels.includes(rosterLevelOf(u)))
    .sort((a, b) => {
      const la = rosterLevelOf(a), lb = rosterLevelOf(b);
      if (la !== lb) return lb - la;
      return String(a.nickname || "").localeCompare(String(b.nickname || ""), "ru");
    });
}

/* Компактная панель статистики: всего + разбивка по ключевым должностям */
function rosterStatsHtml() {
  const all = Array.isArray(S.roster.users) ? S.roster.users : [];
  const count = levels => all.filter(u => levels.includes(rosterLevelOf(u))).length;
  const bones = [
    { b: all.length,         label: "Всего сотрудников", ico: "users",   cls: "is-total" },
    { b: count([7, 6, 5]),   label: "Руководство",       ico: "staff",   cls: "" },
    { b: count([4, 3]),      label: "Инструкторы",       ico: "academy", cls: "" },
    { b: count([2, 1]),      label: "Офицеры и кадеты",  ico: "cadets",  cls: "" },
  ];
  const dev = count([99]);
  return bones.map(s => `<div class="glass roster-stat ${s.cls}">
      <span class="roster-stat-ico">${navIcon(s.ico, "nav-ico")}</span>
      <b>${s.b}</b>
      <span class="roster-stat-label">${esc(s.label)}</span>
    </div>`).join("") + (dev ? `<div class="glass roster-stat is-dev">
      <span class="roster-stat-ico">${pfxIcon("terminal", "nav-ico")}</span>
      <b>${dev}</b>
      <span class="roster-stat-label">Developer</span>
    </div>` : "");
}

/* Премиальная карточка сотрудника: тактический аватар, ник, префикс, дата */
function rosterCardHtml(u) {
  const acc = rosterAccent(u.role);
  const dev = String(u.role || "") === "developer";
  const me = u.id === myId();
  const nick = String(u.nickname || "—");
  return `<article class="roster-card${dev ? " is-dev" : ""}${me ? " is-me" : ""}"
      style="--rc-from:${acc.from};--rc-to:${acc.to};--rc-ink:${acc.color}">
    <div class="roster-card-top">
      <span class="roster-avatar" aria-hidden="true">${ROSTER_SHIELD}</span>
      <div class="roster-id">
        <b class="roster-nick" title="${esc(nick)}">${esc(nick)}</b>
        ${isMvp(nick) ? `<span class="chip mvp">MVP</span>` : ""}
        ${activityBadge({ id: u.id, nickname: nick, createdAt: u.createdAt })}
        ${discBadgesHtml(u)}
        <span class="roster-stat-line">${(() => {
          const st = instructorStats(u.id, nick);
          return `Лекции ${st.lectures} · 10-55 ${st.traffic} · Теория ${st.theory} · ${st.pct}% одобрено`;
        })()}</span>
        <span class="roster-date">В системе с ${esc(rosterDate(u.created_at))}</span>
      </div>
      ${me ? `<span class="roster-me" title="Это вы">вы</span>` : ""}
    </div>
    <div class="roster-card-foot">${rosterBadge(u)}</div>
  </article>`;
}

/* Компактный табличный вид — для тех, кому удобнее списком */
function rosterTableHtml(list) {
  return `<div class="glass table-wrap cardify roster-table">
    <table>
      <thead><tr><th>Сотрудник</th><th>Должность</th><th>В системе с</th></tr></thead>
      <tbody>${list.map(u => `<tr>
        <td data-l="Сотрудник"><div class="roster-cell">
          <span class="roster-avatar sm" aria-hidden="true">${ROSTER_SHIELD}</span>
          <b class="cell-nick">${esc(u.nickname || "—")}</b>
          ${discBadgesHtml(u)}
        </div></td>
        <td data-l="Должность">${rosterBadge(u)}</td>
        <td data-l="В системе с" class="muted">${esc(rosterDate(u.created_at))}</td>
      </tr>`).join("")}</tbody>
    </table>
  </div>`;
}

/* ---------- Раздел «Состав отдела»: вид, статистика, карточки ---------- */
function viewRoster() {
  const mode = S.roster.mode === "table" ? "table" : "cards";
  const tab = S.roster.tab || "all";
  const tabs = ROSTER_TABS.map(t =>
    `<button class="tab ${t.id === tab ? "active" : ""}" data-roster-tab="${t.id}" role="tab"
       aria-selected="${t.id === tab ? "true" : "false"}">${esc(t.label)}</button>`).join("");
  return `
  <div class="page-head">
    <div class="roster-head">
      <h2 class="grad-text">Состав отдела</h2>
      <span class="hint">Справочник сотрудников PTD · просмотр открыт всему отделу, изменение должностей — в «Управление → Состав и доступы»</span>
    </div>
    <div class="fb-toolbar">
      <div class="roster-mode" role="group" aria-label="Вид списка">
        <button type="button" class="roster-mode-btn ${mode === "cards" ? "active" : ""}" data-roster-mode="cards"
          aria-pressed="${mode === "cards" ? "true" : "false"}" title="Карточки">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.75"
               stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/>
            <rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/>
          </svg><span>Карточки</span>
        </button>
        <button type="button" class="roster-mode-btn ${mode === "table" ? "active" : ""}" data-roster-mode="table"
          aria-pressed="${mode === "table" ? "true" : "false"}" title="Таблица">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.75"
               stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 3v18"/><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/>
          </svg><span>Таблица</span>
        </button>
      </div>
      <button class="btn btn-ghost btn-sm" id="rosterRefresh" type="button" title="Обновить список">⟳ Обновить</button>
    </div>
  </div>
  <div id="rosterStats" class="roster-stats" aria-live="polite"></div>
  <div class="glass card roster-bar">
    <label class="roster-search">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8"
           stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>
      </svg>
      <input id="rosterSearch" type="search" placeholder="Поиск по никнейму…" aria-label="Поиск по никнейму"
             value="${esc(S.roster.q || "")}" autocomplete="off" spellcheck="false">
    </label>
    <div class="tabs roster-tabs" role="tablist">${tabs}</div>
  </div>
  <div id="rosterBody"></div>
  <div class="glass card hint">Префиксы должностей и их цвета настраивает Developer в разделе «Дизайн префиксов» — здесь они показываются точно так же. Персональные данные (логины, пароли) в этом справочнике не отображаются.</div>`;
}

/* Перерисовка только данных раздела: поиск и фильтры остаются на месте */
function renderRosterBody() {
  const statsEl = document.getElementById("rosterStats");
  const bodyEl = document.getElementById("rosterBody");
  if (!statsEl || !bodyEl) return; // раздел уже закрыт
  const loading = S.roster.status === "loading" && !(S.roster.users || []).length;
  const refresh = document.getElementById("rosterRefresh");
  if (refresh) {
    refresh.disabled = loading;
    refresh.textContent = loading ? "⏳ Загрузка…" : "⟳ Обновить";
  }

  if (S.roster.status === "error" && !(S.roster.users || []).length) {
    statsEl.innerHTML = "";
    bodyEl.innerHTML = `<div class="glass empty">⚠️ Не удалось загрузить состав отдела (${esc(S.roster.error || "нет соединения")}).<br>
      Проверьте соединение и попробуйте снова.
      <div style="margin-top:14px"><button class="btn btn-primary shine" id="rosterRetry" type="button">Повторить</button></div></div>`;
    const retry = document.getElementById("rosterRetry");
    if (retry) retry.onclick = () => loadRoster(true);
    return;
  }

  statsEl.innerHTML = rosterStatsHtml();

  if (loading) {
    bodyEl.innerHTML = `<div class="roster-grid">${Array.from({ length: 6 }).map(() => `
      <div class="glass roster-card skel-card" aria-hidden="true">
        <div class="roster-card-top">
          <span class="roster-avatar skel" style="border:none"></span>
          <div class="roster-id"><span class="skel" style="width:70%"></span><span class="skel" style="width:48%"></span></div>
        </div>
        <div class="roster-card-foot"><span class="skel" style="width:56%"></span></div>
      </div>`).join("")}</div>`;
    return;
  }

  const list = rosterFiltered();
  if (!list.length) {
    const any = (S.roster.users || []).length;
    bodyEl.innerHTML = `<div class="glass empty">${any
      ? "Ничего не найдено — измените поиск или фильтр 🔍"
      : "В базе пока нет сотрудников 👤"}</div>`;
    return;
  }

  bodyEl.innerHTML = S.roster.mode === "table"
    ? rosterTableHtml(list)
    : `<div class="roster-grid">${list.map(rosterCardHtml).join("")}</div>`;
}

/* Загрузка справочника: ТОЛЬКО id · nickname · role · created_at (op=roster) */
async function loadRoster(force = false) {
  if (!S.inApp) return;
  if (!force && S.roster.status === "ready" && Date.now() - S.roster.loadedAt < ROSTER_TTL) return;
  S.roster.status = "loading";
  S.roster.error = null;
  renderRosterBody();
  try {
    const res = await dbCall({ op: "roster" }, { timeout: 10000, retries: 1 });
    S.roster.users = (Array.isArray(res?.users) ? res.users : [])
      .filter(u => u && u.id && u.nickname)
      .map(u => ({
        id: String(u.id), nickname: String(u.nickname), role: String(u.role || ""), created_at: u.created_at || "",
        warningsCount: Math.max(0, +u.warningsCount || 0),
        reprimandsCount: Math.max(0, +u.reprimandsCount || 0),
        warningsLocked: u.warningsLocked === true,
      }));
    S.roster.loadedAt = Date.now();
    S.roster.status = "ready";
  } catch (ex) {
    /* auth-ошибки разбирает общий guardSession, здесь — только состояние раздела */
    console.error("Состав отдела:", ex?.code || ex?.message || ex);
    S.roster.status = "error";
    S.roster.error = ex?.message || "нет соединения";
    guardSession(ex);
  }
  renderRosterBody();
}

/* Обработчики раздела: поиск, табы должностей, переключатель «Карточки / Таблица» */
function bindRoster() {
  const search = document.getElementById("rosterSearch");
  if (search) search.oninput = e => { S.roster.q = e.target.value; renderRosterBody(); };

  document.querySelectorAll("[data-roster-tab]").forEach(b => b.onclick = () => {
    S.roster.tab = b.dataset.rosterTab;
    document.querySelectorAll("[data-roster-tab]").forEach(x => {
      const on = x === b;
      x.classList.toggle("active", on);
      x.setAttribute("aria-selected", on ? "true" : "false");
    });
    renderRosterBody();
  });

  document.querySelectorAll("[data-roster-mode]").forEach(b => b.onclick = () => {
    S.roster.mode = b.dataset.rosterMode === "table" ? "table" : "cards";
    document.querySelectorAll("[data-roster-mode]").forEach(x => {
      const on = x === b;
      x.classList.toggle("active", on);
      x.setAttribute("aria-pressed", on ? "true" : "false");
    });
    renderRosterBody();
  });

  const refresh = document.getElementById("rosterRefresh");
  if (refresh) refresh.onclick = () => loadRoster(true);

  // Первый вход в раздел или истёк кэш — запрашиваем сервер; иначе рисуем из состояния
  if (S.roster.status === "idle" || Date.now() - S.roster.loadedAt > ROSTER_TTL) loadRoster();
  else renderRosterBody();
}

/* ---------- Состав PTD (Google Таблица) ---------- */
const ptdClean = s => String(s ?? "").replace(/\s+/g, " ").trim();
const ptdBadNick = v => { const s = ptdClean(v).toLowerCase(); return !s || s === "-" || s === "—" || s === "имя фамилия"; };
const ptdBadRank = v => { const s = ptdClean(v).toLowerCase(); return !s || s === "-" || s === "—" || s === "звание"; };

// Ячейка выговоров/предупреждений: "0 / 3" — нейтрально, больше нуля — бейдж (оранжевый, при максимуме — красный)
function ptdDiscipCell(v, label = "") {
  const n = parseInt(String(v), 10);
  if (!n || isNaN(n)) return `<td data-l="${label}" class="muted">${esc(v)}</td>`;
  const max = parseInt(String(v).split("/")[1], 10);
  const cls = !isNaN(max) && n >= max ? "rejected" : "pending";
  return `<td data-l="${label}"><span class="chip ${cls}">${esc(v)}</span></td>`;
}

// Загрузка состава из открытой Google Таблицы (Google Visualization API — без проблем с CORS)
async function fetchPtdStaff(force = false) {
  // Чистим кэши прошлых версий (устаревшие структура/лист)
  try { sessionStorage.removeItem("lspd_ptd_cache_v1"); sessionStorage.removeItem("lspd_ptd_cache_v2"); } catch { }
  if (!force) {
    try {
      const raw = sessionStorage.getItem(PTD_CACHE_KEY);
      if (raw) {
        const c = JSON.parse(raw);
        if (Date.now() - c.ts < PTD_CACHE_TTL && Array.isArray(c.rows)) {
          S.ptd = { rows: c.rows, status: "ready", error: null, loadedAt: c.ts };
          return;
        }
      }
    } catch { /* кэш повреждён — грузим заново */ }
  }
  S.ptd = { rows: S.ptd.rows, status: "loading", error: null, loadedAt: 0 };
  renderPtdBody();
  try {
    const resp = await fetch(PTD_SHEET_URL);
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    const text = await resp.text();
    // Снимаем JSONP-обёртку вида /*O_o*/\ngoogle.visualization.Query.setResponse({...});
    const json = JSON.parse(text.substring(47).slice(0, -2));
    const rows = (json.table?.rows || []).map(r => {
      const c = r.c || [];
      return {
        nick: ptdClean(c[2]?.v),                                     // C  — Никнейм
        rank: ptdClean(c[4]?.v),                                     // E  — Звание
        pos:  ptdClean(c[6]?.v) || "—",                              // G  — Должность
        term: c[9]  ? ptdClean(c[9].f  ?? c[9].v  ?? "") : "",       // J  — Срок повышения (форматированная дата)
        repr: c[25] ? ptdClean(c[25].f ?? c[25].v ?? "") : "",       // Z  — Выговоры ("0 / 3")
        warn: c[26] ? ptdClean(c[26].f ?? c[26].v ?? "") : "",       // AA — Предупреждения ("0 / 3")
      };
    })
    .filter(p => !ptdBadNick(p.nick) && !ptdBadRank(p.rank))         // шапки, объединённые заголовки, пустые слоты
    .map(p => ({ nick: p.nick, rank: p.rank, pos: p.pos, term: p.term || "—", repr: p.repr || "0 / 3", warn: p.warn || "0 / 3" }))
    // Сортировка: от старшего звания к младшему, внутри звания — по никнейму (А→Я)
    .sort((a, b) => {
      const ra = PTD_RANK_ORDER.indexOf(a.rank.toLowerCase().trim());
      const rb = PTD_RANK_ORDER.indexOf(b.rank.toLowerCase().trim());
      const ka = ra === -1 ? PTD_RANK_ORDER.length : ra;          // неизвестные звания — в конец
      const kb = rb === -1 ? PTD_RANK_ORDER.length : rb;
      return ka !== kb ? ka - kb : a.nick.localeCompare(b.nick, "ru");
    });
    S.ptd = { rows, status: "ready", error: null, loadedAt: Date.now() };
    try { sessionStorage.setItem(PTD_CACHE_KEY, JSON.stringify({ ts: S.ptd.loadedAt, rows })); } catch { }
  } catch (ex) {
    S.ptd = { rows: S.ptd.rows, status: "error", error: ex?.message || "нет соединения", loadedAt: 0 };
  }
  renderPtdBody();
}

function viewPtd() {
  return `
  <div class="page-head">
    <h2 class="grad-text">🛡 Состав PTD</h2>
    <span class="chip rank" id="ptdCount"></span>
  </div>
  <div class="glass card">
    <div class="fb-toolbar">
      <label class="field" style="flex:2;min-width:220px;margin:0"><span>Поиск по никнейму</span>
        <input id="ptdSearch" type="text" placeholder="Начните вводить ник…" value="${esc(S.ptd.q || "")}"></label>
      <label class="field" style="flex:1;min-width:180px;margin:0"><span>Звание</span>
        <select id="ptdRank"><option value="">Все звания</option></select></label>
      <button class="btn" id="ptdRefresh" title="Обновить данные из таблицы">⟳ Обновить</button>
    </div>
  </div>
  <div id="ptdBody"></div>`;
}

function bindPtd() {
  document.getElementById("ptdRefresh").onclick = () => fetchPtdStaff(true);
  document.getElementById("ptdSearch").oninput = e => { S.ptd.q = e.target.value; renderPtdBody(); };
  document.getElementById("ptdRank").onchange = e => { S.ptd.rankSel = e.target.value; renderPtdBody(); };
  if (S.ptd.status === "idle") fetchPtdStaff();
  else renderPtdBody();
}

function ptdRankOptions() {
  const sel = document.getElementById("ptdRank");
  if (!sel) return;
  const cur = S.ptd.rankSel || sel.value;
  const ranks = [...new Set(S.ptd.rows.map(r => r.rank))].sort((a, b) => a.localeCompare(b, "ru"));
  sel.innerHTML = `<option value="">Все звания</option>` + ranks.map(r => `<option value="${esc(r)}">${esc(r)}</option>`).join("");
  if (ranks.includes(cur)) sel.value = cur;
}

function renderPtdBody() {
  const box = document.getElementById("ptdBody");
  if (!box) return; // вкладку уже покинули — рендер не нужен
  const head = document.getElementById("ptdCount");
  const refresh = document.getElementById("ptdRefresh");

  if (S.ptd.status === "loading") {
    if (refresh) { refresh.disabled = true; refresh.textContent = "⏳ Загрузка…"; }
    if (head) head.textContent = "загрузка…";
    box.innerHTML = `<div class="glass table-wrap">${
      Array.from({ length: 6 }).map(() =>
        `<div class="skel-row"><span class="skel"></span><span class="skel" style="max-width:140px"></span><span class="skel" style="max-width:160px"></span><span class="skel" style="max-width:120px"></span><span class="skel" style="max-width:80px"></span><span class="skel" style="max-width:110px"></span></div>`
      ).join("")}</div>`;
    return;
  }

  if (refresh) { refresh.disabled = false; refresh.textContent = "⟳ Обновить"; }

  if (S.ptd.status === "error") {
    if (head) head.textContent = "";
    box.innerHTML = `<div class="glass empty">⚠️ Не удалось загрузить состав PTD (${esc(S.ptd.error)}).<br>
      Проверьте соединение — возможно, Google Таблица временно недоступна.
      <br><button class="btn btn-primary shine" id="ptdRetry" style="margin-top:14px">Повторить</button></div>`;
    const retry = document.getElementById("ptdRetry");
    if (retry) retry.onclick = () => fetchPtdStaff(true);
    return;
  }

  ptdRankOptions();
  const q = String(S.ptd.q || "").trim().toLowerCase();
  const rankSel = S.ptd.rankSel || "";
  const list = S.ptd.rows.filter(r =>
    (!q || r.nick.toLowerCase().includes(q)) && (!rankSel || r.rank === rankSel));
  if (head) head.textContent = list.length === S.ptd.rows.length
    ? `${S.ptd.rows.length} чел.`
    : `${list.length} из ${S.ptd.rows.length}`;

  box.innerHTML = `<div class="glass table-wrap cardify">${
    list.length ? `<table>
      <thead><tr><th>Никнейм</th><th>Звание</th><th>Должность</th><th>Срок повышения</th><th>Выговоры</th><th>Предупреждения</th></tr></thead>
      <tbody>${list.map(r => `<tr>
        <td data-l="Никнейм"><b>${esc(r.nick)}</b></td>
        <td data-l="Звание"><span class="chip rank">${esc(r.rank)}</span></td>
        <td data-l="Должность">${esc(r.pos)}</td>
        <td data-l="Срок повышения" class="muted">${esc(r.term)}</td>
        ${ptdDiscipCell(r.repr, "Выговоры")}
        ${ptdDiscipCell(r.warn, "Предупреждения")}
      </tr>`).join("")}</tbody></table>`
    : `<div class="empty">${S.ptd.rows.length ? "Ничего не найдено — измените поиск или фильтр 🔍" : "Список состава пока пуст"}</div>`}</div>
  <div class="glass card hint">Данные подгружаются из Google Таблицы, отсортированы от старшего звания к младшему и кэшируются на 5 минут. Обновить вручную — кнопка «⟳ Обновить».</div>`;
}

/* ---------- Логи LSPD (живой журнал Saint-Louis) ---------- */
// Очистка ячейки от HTML-тегов (сервер присылает бейджи вида <span class="badge ...">LSPD</span>)
const logStrip = s => String(s ?? "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
// Принятие/invite: сравниваем по границе слова, чтобы «Перевод (iinvite)» не считался приглашением
const isInviteAction = a => /принятие/i.test(a) || /(^|[^\p{L}])invite/iu.test(a);
const isRankAction = a => /изменение ранга/i.test(a);
const isFireAction = a => /увольнение/i.test(a);
const logActionChip = a => isInviteAction(a) ? `<span class="chip approved">${esc(a)}</span>`
  : isRankAction(a) ? `<span class="chip rank">${esc(a)}</span>`
  : isFireAction(a) ? `<span class="chip rejected">${esc(a)}</span>`
  : `<span class="chip neutral">${esc(a)}</span>`;

// Ячейка «Изменение ранга»: «старый → новый», при отсутствии одной из сторон — что есть
function logRankCell(oldR, newR) {
  const o = logStrip(oldR), n = logStrip(newR);
  if (o && n) return `${esc(o)} <span class="arrow" style="color:var(--muted)">→</span> <b>${esc(n)}</b>`;
  if (n) return esc(n);
  if (o) return esc(o);
  return `<span class="muted">—</span>`;
}

// Загрузка журнала с прокси-сервера (кэш 2 минуты, чтобы не дёргать сервер при переключении вкладок)
async function fetchLogs(force = false) {
  if (!force) {
    try {
      const raw = sessionStorage.getItem(LOGS_CACHE_KEY);
      if (raw) {
        const c = JSON.parse(raw);
        if (Date.now() - c.ts < LOGS_CACHE_TTL && Array.isArray(c.rows)) {
          S.logs = { rows: c.rows, status: "ready", error: null, loadedAt: c.ts };
          return;
        }
      }
    } catch { /* кэш повреждён — грузим заново */ }
  }
  S.logs = { rows: S.logs.rows, status: "loading", error: null, loadedAt: 0 };
  renderLogsBody();
  try {
    // Основной путь — Vercel Edge /api/logs; при недоступности — запасной workers.dev
    const urls = LOGS_FALLBACK_URL ? [LOGS_URL, LOGS_FALLBACK_URL] : [LOGS_URL];
    let resp = null, lastErr = null;
    for (const u of urls) {
      try {
        const r = await fetch(u);
        if (r.ok) { resp = r; break; }
        lastErr = new Error("HTTP " + r.status);
      } catch (e) { lastErr = e; }
    }
    if (!resp) throw lastErr || new Error("нет соединения");
    const json = JSON.parse(await resp.text());
    if (json.error) throw new Error(json.error); // антибот-защита апстрима или сбой прокси
    const rows = (json.data || [])
      .filter(r => logStrip(r[0]) === "LSPD")   // только записи организации LSPD
      .map(r => ({
        date:  logStrip(r[7]),  // [7] Дата и время
        who:   logStrip(r[1]),  // [1] Инициатор
        whom:  logStrip(r[2]),  // [2] Сотрудник
        act:   logStrip(r[3]),  // [3] Действие
        oldR:  logStrip(r[4]),  // [4] Старый ранг
        newR:  logStrip(r[5]),  // [5] Новый ранг
        why:   logStrip(r[6]),  // [6] Причина
      }));
    // Сортировка по дате строго от новых к старым
    rows.sort((a, b) => logDateVal(b.date) - logDateVal(a.date));
    S.logs = { rows, status: "ready", error: null, loadedAt: Date.now() };
    try { sessionStorage.setItem(LOGS_CACHE_KEY, JSON.stringify({ ts: S.logs.loadedAt, rows })); } catch { }
  } catch (ex) {
    S.logs = { rows: S.logs.rows, status: "error", error: ex?.message || "нет соединения", loadedAt: 0 };
  }
  renderLogsBody();
}

function viewLogs() {
  return `
  <div class="page-head">
    <h2 class="grad-text">📜 Логи LSPD</h2>
    <span class="chip rank" id="logsCount"></span>
  </div>
  <div class="glass card">
    <div class="fb-toolbar">
      <label class="field" style="flex:2;min-width:220px;margin:0"><span>Поиск по нику</span>
        <input id="logsSearch" type="text" placeholder="Инициатор или сотрудник…" value="${esc(S.logs.q || "")}"></label>
      <label class="field" style="flex:1;min-width:190px;margin:0"><span>Тип действия</span>
        <select id="logsType">
          <option value="" ${S.logs.typeSel === "" ? "selected" : ""}>Все действия</option>
          <option value="rank" ${S.logs.typeSel === "rank" ? "selected" : ""}>Изменение ранга</option>
          <option value="invite" ${S.logs.typeSel === "invite" ? "selected" : ""}>Принятие</option>
          <option value="fire" ${S.logs.typeSel === "fire" ? "selected" : ""}>Увольнение</option>
        </select></label>
      <button class="btn" id="logsRefresh" title="Запросить свежие данные с сервера">⟳ Обновить</button>
    </div>
  </div>
  <div id="logsBody"></div>`;
}

function bindLogs() {
  document.getElementById("logsRefresh").onclick = () => fetchLogs(true);
  document.getElementById("logsSearch").oninput = e => { S.logs.page = 1; S.logs.q = e.target.value; renderLogsBody(); };
  document.getElementById("logsType").onchange = e => { S.logs.page = 1; S.logs.typeSel = e.target.value; renderLogsBody(); };
  if (S.logs.status === "idle") fetchLogs();
  else renderLogsBody();
}

function renderLogsBody() {
  const box = document.getElementById("logsBody");
  if (!box) return; // вкладку уже покинули — рендер не нужен
  const head = document.getElementById("logsCount");
  const refresh = document.getElementById("logsRefresh");

  if (S.logs.status === "loading") {
    if (refresh) { refresh.disabled = true; refresh.textContent = "⏳ Загрузка…"; }
    if (head) head.textContent = "загрузка…";
    box.innerHTML = `<div class="glass table-wrap">${
      Array.from({ length: 8 }).map(() =>
        `<div class="skel-row"><span class="skel" style="max-width:120px"></span><span class="skel" style="max-width:150px"></span><span class="skel" style="max-width:150px"></span><span class="skel" style="max-width:170px"></span><span class="skel"></span><span class="skel" style="max-width:120px"></span></div>`
      ).join("")}</div>`;
    return;
  }

  if (refresh) { refresh.disabled = false; refresh.textContent = "⟳ Обновить"; }

  if (S.logs.status === "error") {
    if (head) head.textContent = "";
    box.innerHTML = `<div class="glass empty">⚠️ Не удалось загрузить журнал LSPD (${esc(S.logs.error)}).<br>
      Проверьте соединение — возможно, сервер логов временно недоступен.
      <br><button class="btn btn-primary shine" id="logsRetry" style="margin-top:14px">Повторить</button></div>`;
    const retry = document.getElementById("logsRetry");
    if (retry) retry.onclick = () => fetchLogs(true);
    return;
  }

  // Фильтры: поиск по нику (инициатор + сотрудник) и тип действия — по ВСЕМУ загруженному массиву
  const q = String(S.logs.q || "").trim().toLowerCase();
  const type = S.logs.typeSel || "";
  const list = S.logs.rows.filter(r =>
    (!q || r.who.toLowerCase().includes(q) || r.whom.toLowerCase().includes(q)) &&
    (!type || (type === "rank" && isRankAction(r.act)) ||
             (type === "invite" && isInviteAction(r.act)) ||
             (type === "fire" && isFireAction(r.act))));

  // Счётчик сверху — реальное общее число полученных записей (data.length)
  if (head) head.textContent = `${S.logs.rows.length} записей`;

  // Пагинация: показываем по 50 записей, фильтры считаются по всему массиву
  const pages = Math.max(1, Math.ceil(list.length / LOGS_PAGE_SIZE));
  S.logs.page = Math.min(Math.max(1, S.logs.page || 1), pages);
  const start = (S.logs.page - 1) * LOGS_PAGE_SIZE;
  const shown = list.slice(start, start + LOGS_PAGE_SIZE);

  box.innerHTML = `<div class="glass table-wrap cardify">${
    shown.length ? `<table>
      <thead><tr><th>Дата</th><th>Инициатор</th><th>Сотрудник</th><th>Действие</th><th>Изменение ранга</th><th>Причина</th></tr></thead>
      <tbody>${shown.map(r => `<tr>
        <td data-l="Дата" class="muted" style="white-space:nowrap">${esc(r.date)}</td>
        <td data-l="Инициатор">${profileCardHtml(r.who)}</td>
        <td data-l="Сотрудник">${profileCardHtml(r.whom)}</td>
        <td data-l="Действие">${logActionChip(r.act)}</td>
        <td data-l="Изменение ранга">${logRankCell(r.oldR, r.newR)}</td>
        <td data-l="Причина" class="muted">${esc(r.why || "—")}</td>
      </tr>`).join("")}</tbody></table>`
    : `<div class="empty">${S.logs.rows.length ? "Ничего не найдено — измените поиск или фильтр 🔍" : "Журнал пока пуст"}</div>`}</div>
  ${pages > 1 || list.length !== S.logs.rows.length ? `<div class="glass card" style="display:flex;gap:10px;align-items:center;justify-content:center;flex-wrap:wrap">
    <button class="btn btn-sm" id="logsPrev" ${S.logs.page <= 1 ? "disabled" : ""}>← Назад</button>
    <span class="chip rank">Стр. ${S.logs.page} из ${pages}</span>
    <span class="hint">Найдено: ${list.length} из ${S.logs.rows.length}</span>
    <button class="btn btn-sm" id="logsNext" ${S.logs.page >= pages ? "disabled" : ""}>Вперёд →</button>
  </div>` : ""}
  <div class="glass card hint">Живой журнал действий организации с сервера Saint-Louis (все логи LSPD, отсортированы от новых к старым). Поиск и фильтры работают по всему массиву; в таблице — по 50 записей на страницу. Кэшируется на 2 минуты; обновить вручную — кнопка «⟳ Обновить».</div>`;

  const prev = document.getElementById("logsPrev");
  const next = document.getElementById("logsNext");
  if (prev) prev.onclick = () => { S.logs.page--; renderLogsBody(); };
  if (next) next.onclick = () => { S.logs.page++; renderLogsBody(); };
}

/* ---------- Заявки департамента: два независимых направления (главная → /ptd) ---------- */
const ACAD_STATUS_RU = { pending: "На рассмотрении", approved: "Одобрено", rejected: "Отклонено" };
const acadStatusChip = s => `<span class="chip ${s}">● ${ACAD_STATUS_RU[s] || s}</span>`;
const acadDay = ts => ts ? new Date(ts).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";

/* Ярлыки типов заявок + фильтр «Все / Академия / Контракт» */
const APP_KIND = {
  academy:  { label: "Академия", short: "🎓 Академия", cls: "kind-academy" },
  contract: { label: "Контракт", short: "📄 Контракт", cls: "kind-contract" },
};
const kindOfApp = a => (APP_KIND[a?.kind] ? a.kind : "academy"); // старые заявки = Академия
const kindBadge = a => {
  const k = APP_KIND[kindOfApp(a)];
  return `<span class="chip kind ${k.cls}">${k.short}</span>`;
};
const acadKindFilter = () => (window.__acadKind === "academy" || window.__acadKind === "contract") ? window.__acadKind : "all";
const acadStatusFilter = () => window.__acadFilter || "pending";

function viewAcademy() {
  const statusFilter = acadStatusFilter();
  const kindFilter = acadKindFilter();
  const all = S.academy || [];
  const byKind = kindFilter === "all" ? all : all.filter(a => kindOfApp(a) === kindFilter);
  const list = statusFilter === "all" ? byKind : byKind.filter(a => a.status === statusFilter);
  const cnt = st => byKind.filter(a => a.status === st).length;
  const kindCnt = k => all.filter(a => kindOfApp(a) === k).length;

  const statusTabs = [["pending", "На рассмотрении"], ["approved", "Одобрены"], ["rejected", "Отклонены"], ["all", "Все"]]
    .map(([k, l]) => `<button class="tab ${statusFilter === k ? "active" : ""}" data-af="${k}">${l}${k === "all" ? "" : ` · ${cnt(k)}`}</button>`).join("");
  const kindTabs = [["all", `Все · ${all.length}`], ["academy", `🎓 Академия · ${kindCnt("academy")}`], ["contract", `📄 Контракт · ${kindCnt("contract")}`]]
    .map(([k, l]) => `<button class="tab ${kindFilter === k ? "active" : ""}" data-ak="${k}">${l}</button>`).join("");

  const canReview = can("can_review_academy_apps");
  const rows = list.map(a => {
    const kind = kindOfApp(a);
    return `<tr>
      <td data-l="Направление">${kindBadge(a)}</td>
      <td data-l="Кандидат"><b>${esc(a.nick)}</b><span class="sub">${acadDay(a.createdAt)} · код ${esc(a.code || "—")}</span></td>
      <td data-l="Уровень">LVL ${esc(a.level ?? "—")}<span class="sub">полей: ${(a.formSnapshot || []).length || Object.keys(a.answers || {}).length || "—"}</span></td>
      <td data-l="Статус">${acadStatusChip(a.status)}</td>
      <td><div class="fb-toolbar">
        <button class="btn btn-sm" data-acad-view="${esc(a.id)}" data-acad-kind="${kind}">Анкета</button>
        ${canDeleteApps() ? btnTrashHtml(`data-del-a="${esc(a.id)}" data-del-kind="${kind}"`, "Удалить заявку навсегда") : ""}
        ${canReview && a.status === "pending" ? `
          <button class="btn btn-sm btn-ok" data-acad-ok="${esc(a.id)}" data-acad-kind="${kind}">Одобрить</button>
          <button class="btn btn-sm btn-bad" data-acad-no="${esc(a.id)}" data-acad-kind="${kind}">Отклонить</button>` : ""}
      </div></td>
    </tr>`;
  }).join("");

  return `
  <div class="page-head">
    <h2 class="grad-text">📥 Заявки в департамент</h2>
    <span class="chip rank">${byKind.length} всего · ${cnt("pending")} ждут решения</span>
  </div>
  <div class="tabs" style="justify-content:flex-start">${kindTabs}</div>
  <div class="tabs" style="justify-content:flex-start">${statusTabs}</div>
  <div class="glass table-wrap cardify">
    ${!S.academyLoaded ? skeletonRows(4, 4) : list.length ? `<table>
      <thead><tr><th>Направление</th><th>Кандидат</th><th>Уровень</th><th>Статус</th><th>Действия</th></tr></thead>
      <tbody>${rows}</tbody></table>` : `<div class="empty">Заявок по этому фильтру нет 📥</div>`}
  </div>
  <div class="glass card hint">Анкеты приходят с публичной главной страницы по двум независимым формам — «🎓 Полицейская Академия» и «📄 Контрактная служба» (вкладка «🧾 Формы заявок»). Ответы сохраняются вместе со снимком формы, поэтому читаются даже после её изменения. Статус и комментарий проверяющего кандидат видит на главной по своему никнейму.</div>`;
}

function bindAcademy() {
  document.querySelectorAll("[data-af]").forEach(b => b.onclick = () => { window.__acadFilter = b.dataset.af; renderView(); });
  document.querySelectorAll("[data-ak]").forEach(b => b.onclick = () => { window.__acadKind = b.dataset.ak; renderView(); });
  document.querySelectorAll("[data-acad-view]").forEach(b => b.onclick = () => openAcademyReview(b.dataset.acadView, "", b.dataset.acadKind));
  document.querySelectorAll("[data-acad-ok]").forEach(b => b.onclick = () => openAcademyReview(b.dataset.acadOk, "approve", b.dataset.acadKind));
  document.querySelectorAll("[data-acad-no]").forEach(b => b.onclick = () => openAcademyReview(b.dataset.acadNo, "reject", b.dataset.acadKind));
}


const acadShot = (label, url) => `<div class="qa-item"><div class="q">${label}</div>
  <div class="a"><a class="link-grad" href="${esc(url || "#")}" target="_blank" rel="noopener noreferrer">Открыть скриншот ↗</a></div></div>`;

/* Ответы кандидата по снимку формы заявки; для старых заявок — прежний формат.
   Поля группируются по секциям (I–IV у контрактной службы). */
const AC_SECTION_TITLES = {
  1: "I. Контактная информация",
  2: "II. Персональная информация",
  3: "III. ООС Информация",
  4: "IV. Соглашение и подпись",
};

function academyQaHtml(a) {
  const snap = Array.isArray(a.formSnapshot) && a.formSnapshot.length ? a.formSnapshot : null;
  if (snap) {
    let current = null;
    return snap.map(f => {
      const raw = a.answers?.[f.id];
      const shown = Array.isArray(raw) ? raw.join(", ") : String(raw ?? "");
      const parts = [];
      const sec = Number(f.section) || 0;
      if (sec && sec !== current) {
        current = sec;
        parts.push(`<div class="qa-section">${esc(AC_SECTION_TITLES[sec] || `Секция ${sec}`)}</div>`);
      }
      if (f.type === "screenshot") {
        parts.push(`<div class="qa-item"><div class="q">${esc(f.label)}</div><div class="a">
          ${shown ? `<a class="link-grad" href="${esc(shown)}" target="_blank" rel="noopener noreferrer">Открыть скриншот ↗</a>` : "—"}</div></div>`);
      } else {
        parts.push(`<div class="qa-item"><div class="q">${esc(f.label)}</div><div class="a">${esc(shown || "—")}</div></div>`);
      }
      return parts.join("");
    }).join("");
  }
  return `
    <div class="qa-item"><div class="q">Возраст (OOC)</div><div class="a">${esc(a.age ?? "—")}</div></div>
    ${acadShot("Статистика / паспорт (/pass + /time)", a.statShot)}
    ${acadShot("Лицензии (/licenses + /time)", a.licShot)}
    ${acadShot("Выписка из тира (/myskill + /time)", a.skillShot)}
    <div class="qa-item"><div class="q">Связь (VK / Discord)</div><div class="a" style="word-break:break-word">${esc(a.contact || "—")}</div></div>
    <div class="qa-item"><div class="q">Почему хочет вступить в LSPD</div><div class="a">${esc(a.about || "—")}</div></div>`;
}

function openAcademyReview(id, mode = "", kind = "") {
  const a = (S.academy || []).find(x => x.id === id);
  if (!a) return;
  const appKind = kind || kindOfApp(a);
  const kdef = APP_KIND[appKind] || APP_KIND.academy;
  const accept = mode === "approve", reject = mode === "reject";
  const title = accept ? `Одобрить заявку · ${kdef.label}`
    : reject ? `Отклонить заявку · ${kdef.label}` : `Заявка · ${kdef.label}`;
  openModal(`
    <h3>${title}</h3>
    <div class="modal-sub">${kindBadge(a)} ${esc(a.nick)} · LVL ${esc(a.level ?? "?")} · ${acadDay(a.createdAt)} ${acadStatusChip(a.status)}</div>
    <div class="qa">${academyQaHtml(a)}</div>
    ${(accept || reject) ? `<div class="review-box" style="margin-top:14px">
        <label class="field"><span>Комментарий ${reject ? "(обязателен при отклонении)" : "(необязательно)"}</span>
        <textarea id="acadComment" placeholder="Комментарий кандидату…">${esc(a.comment || "")}</textarea></label>
      </div>`
      : (a.comment ? `<div class="review-box" style="margin-top:14px">
        <label class="field"><span>Комментарий проверяющего (${esc(a.reviewedBy || "—")})</span><textarea disabled>${esc(a.comment)}</textarea></label></div>` : "")}
    <div class="modal-actions">
      ${appKind === "contract" ? `<button class="btn btn-ghost" id="acadBB" title="Готовый BB-код для форума">📋 BB-код</button>` : ""}
      ${canDeleteApps() ? btnTrashHtml('id="delAcad"', "Удалить заявку навсегда") : ""}
      <button class="btn btn-ghost" data-close>Закрыть</button>
      ${(accept || reject) ? `<button class="btn ${reject ? "btn-bad" : "btn-ok"}" id="acadDo">${reject ? "Отклонить" : "Одобрить"}</button>` : ""}
    </div>`);

  const delAcad = document.getElementById("delAcad");
  if (delAcad) delAcad.onclick = () => deleteRecord("applications", a.id, appKind);

  // Копирование готового BB-кода (только для контрактной службы)
  const bbBtn = document.getElementById("acadBB");
  if (bbBtn) bbBtn.onclick = async () => {
    const ok = await copyToClipboard(buildContractBB({ ...a, kind: "contract" }));
    toast(ok ? "BB-код скопирован в буфер обмена" : "Не удалось скопировать. Разрешите доступ к буферу.", ok ? "ok" : "bad");
  };

  const doBtn = document.getElementById("acadDo");
  if (!doBtn) return;
  doBtn.onclick = async () => {
    const comment = document.getElementById("acadComment").value.trim();
    if (reject && !comment) { toast("Укажите причину отклонения", "bad"); return; }
    /* Optimistic UI: статус заявки меняется сразу, запись уходит фоном */
    const prev = { status: a.status, comment: a.comment, reviewedBy: a.reviewedBy, reviewedAt: a.reviewedAt };
    Object.assign(a, {
      status: accept ? "approved" : "rejected",
      comment,
      reviewedBy: S.profile?.name || "",
      reviewedAt: Date.now(),
    });
    closeModal();
    if (S.view === "academy") renderView();
    toast(reject ? "Заявка отклонена" : "Заявка одобрена ✅", reject ? "bad" : "ok");
    try {
      await dbCall({ op: "academyReview", kind: appKind, id: a.id, approve: accept, comment }, { timeout: 10000, retries: 0 });
      dbCall({ op: "academyList" })
        .then(rows => { S.academy = rows; S.academyLoaded = true; safeRenderView(); })
        .catch(() => { });
    } catch (ex) {
      Object.assign(a, prev); // откат при ошибке
      if (S.view === "academy") renderView();
      toast(authErrorRu(ex), "bad");
    }
  };
}

/* ============================================================
   Вкладка «Формы заявок»: ДВА независимых конструктора
   (Академия + Контрактная служба) — право can_edit_academy_form
   ============================================================ */
const acDrafts = { academy: null, contract: null }; // черновики форм по направлениям
const AC_TYPES = [["text", "Текст"], ["number", "Число"], ["screenshot", "Ссылка на скриншот"], ["select", "Выбор из списка"]];
const AC_SECTIONS = { 1: "I. Контакт", 2: "II. Персональная", 3: "III. ООС", 4: "IV. Соглашение" };

/* Направление, открытое в конструкторе */
const acKind = () => (window.__acfKind === "contract" ? "contract" : "academy");
const acFormOf = kind => (S.acForms || {})[kind] || null;

async function ensureAcForms(force = false) {
  if (!force && S.acForms?.academy && S.acForms?.contract) return S.acForms;
  try {
    const res = await dbCall({ op: "academyFormGet" });
    S.acForms = { academy: res?.forms?.academy || null, contract: res?.forms?.contract || null };
  } catch (ex) { console.error("Формы заявок:", ex?.code || ex?.message || ex); }
  return S.acForms;
}

/* Переключатель статуса приёма — независимо для каждого направления */
async function setAcOpen(kind, open, done) {
  try {
    await dbCall({ op: "academyOpenSet", kind, open });
    const form = acFormOf(kind);
    if (form) form.open = open;
    if (acDrafts[kind]) acDrafts[kind].open = open;
    toast(`${kind === "contract" ? "Контрактная служба" : "Академия"}: приём ${open ? "открыт ✅" : "закрыт ⏸"}`, open ? "ok" : "");
  } catch (ex) { toast(authErrorRu(ex), "bad"); }
  done?.();
}

function acFieldCard(f, i, total) {
  const sys = f.system === "nick" || f.system === "level";
  const sec = Number(f.section) || "";
  return `<div class="glass fb-field" data-fi="${i}">
    <div class="fb-head">
      <input type="text" data-act="label" value="${esc(f.label)}" placeholder="Название вопроса">
      <select data-act="type" ${sys ? "disabled" : ""}>
        ${AC_TYPES.map(([v, l]) => `<option value="${v}" ${f.type === v ? "selected" : ""}>${l}</option>`).join("")}
      </select>
      <select data-act="section" title="Секция формы (группировка на главной и в BB-коде)">
        <option value="">Без секции</option>
        ${[1, 2, 3, 4, 5].map(n => `<option value="${n}" ${sec === n ? "selected" : ""}>${esc(AC_SECTIONS[n] || "Секция " + n)}</option>`).join("")}
      </select>
      <label class="check-row"><input type="checkbox" data-act="req" ${f.required ? "checked" : ""}> Обязательный</label>
      <div class="fb-row">
        <button class="btn btn-ghost" type="button" data-act="up" ${i === 0 ? "disabled" : ""}>↑</button>
        <button class="btn btn-ghost" type="button" data-act="down" ${i === total - 1 ? "disabled" : ""}>↓</button>
        ${sys ? "" : `<button class="btn btn-bad" type="button" data-act="del">✕</button>`}
      </div>
    </div>
    <label class="field" style="margin:0"><span>Подсказка (placeholder)</span>
      <input type="text" data-act="ph" value="${esc(f.placeholder || "")}" placeholder="https://imgur.com/…">
    </label>
    ${f.type === "select" ? `<div class="grid" style="gap:8px">
      ${(f.options || []).map((o, oi) => `<div class="opt-row">
        <span>○</span>
        <input type="text" data-act="opt" data-oi="${oi}" value="${esc(o)}" placeholder="Вариант ${oi + 1}">
        <button class="btn btn-bad" type="button" data-act="optdel" data-oi="${oi}">✕</button>
      </div>`).join("")}
      <button class="btn optadd" type="button" data-act="optadd">＋ Вариант</button>
    </div>` : ""}
    ${sys ? `<span class="hint">Системное поле (${f.system === "nick" ? "никнейм" : "уровень"}) — удалить нельзя: по никнейму работают проверка статуса и блокировка дублей.</span>` : ""}
  </div>`;
}

let acFormLoading = false;
function viewAcademyForm() {
  if (!S.acForms?.academy || !S.acForms?.contract) {
    if (!acFormLoading) {
      acFormLoading = true;
      ensureAcForms().then(() => { acFormLoading = false; if (S.view === "academy_form") renderView(); });
    }
    return `<div class="page-head"><h2 class="grad-text">🧾 Формы заявок</h2></div><div class="glass empty">Загрузка форм…</div>`;
  }
  const kind = acKind();
  if (!acDrafts[kind]) acDrafts[kind] = JSON.parse(JSON.stringify(acFormOf(kind)));
  const f = acDrafts[kind];
  const isOpen = k => acFormOf(k)?.open !== false;
  const kindTabs = [["academy", "🎓 Академия"], ["contract", "📄 Контрактная служба"]]
    .map(([k, l]) => `<button class="tab ${kind === k ? "active" : ""}" data-acfk="${k}">${l}</button>`).join("");
  const toggle = (k, label) => {
    const open = isOpen(k);
    return `<label class="check-row" style="gap:8px"><input type="checkbox" data-open-kind="${k}" ${open ? "checked" : ""}>
      ${label}: <b style="color:${open ? "var(--ok)" : "var(--bad)"}">${open ? "Открыта" : "Закрыта"}</b></label>`;
  };
  return `
  <div class="page-head">
    <h2 class="grad-text">🧾 Формы заявок</h2>
    <div class="fb-toolbar">
      <button class="btn btn-ghost" id="afReload" type="button">Сбросить</button>
      <button class="btn btn-primary shine" id="afSave" type="button">Сохранить форму</button>
    </div>
  </div>
  <div class="glass card" style="display:grid;gap:12px">
    <b>Статус приёма заявлений</b>
    <div class="grid grid-2">
      ${toggle("academy", "Академия")}
      ${toggle("contract", "Контрактная служба")}
    </div>
    <div class="hint">Переключатели независимы и применяются сразу. Закрытое направление показывает на главной красный бейдж <b>ЗАКРЫТА</b> и плашку вместо формы, открытое — зелёный <b>ОТКРЫТА</b> и кнопку подачи заявления.</div>
  </div>
  <div class="tabs" style="justify-content:flex-start">${kindTabs}</div>
  <div class="glass card" style="display:grid;gap:12px">
    <label class="field"><span>Заголовок формы · ${esc(APP_KIND[kind]?.label || kind)}</span><input id="acfTitle" value="${esc(f.title || "")}"></label>
    <label class="field"><span>Описание</span><textarea id="acfDesc" style="min-height:60px">${esc(f.description || "")}</textarea></label>
    <div class="hint">Формы Академии и Контракта независимы: заголовок, описание и список вопросов правятся отдельно. Изменения сразу появятся на главной; ответы кандидатов сохраняются вместе со снимком формы и не теряются при её правках.</div>
  </div>
  <div class="grid">${f.fields.map((fl, i) => acFieldCard(fl, i, f.fields.length)).join("")}</div>
  <div class="glass card">
    <b style="display:block;margin-bottom:10px">Добавить поле в форму «${esc(APP_KIND[kind]?.label || kind)}»:</b>
    <div class="fb-toolbar">
      ${AC_TYPES.map(([v, l]) => `<button class="btn btn-sm" type="button" data-addf="${v}">＋ ${l}</button>`).join("")}
    </div>
  </div>`;
}

function bindAcademyForm() {
  if (!S.acForms?.academy || !S.acForms?.contract) return;
  const kind = acKind();
  if (!acDrafts[kind]) acDrafts[kind] = JSON.parse(JSON.stringify(acFormOf(kind)));
  const draft = acDrafts[kind];
  const rerender = () => { renderNav(); renderView(); };

  // Переключение направления в конструкторе (у каждого свой черновик)
  document.querySelectorAll("[data-acfk]").forEach(b => b.onclick = () => {
    window.__acfKind = b.dataset.acfk === "contract" ? "contract" : "academy";
    rerender();
  });

  // Два независимых переключателя приёма — сохраняются сразу
  document.querySelectorAll("[data-open-kind]").forEach(cb => cb.onchange = () => {
    const k = cb.dataset.openKind;
    cb.disabled = true;
    setAcOpen(k, cb.checked, () => { cb.disabled = false; rerender(); });
  });

  const t = document.getElementById("acfTitle");
  const d = document.getElementById("acfDesc");
  if (t) t.oninput = e => draft.title = e.target.value;
  if (d) d.oninput = e => draft.description = e.target.value;

  document.getElementById("afReload").onclick = () => { acDrafts[kind] = null; rerender(); };
  document.getElementById("afSave").onclick = async () => {
    const btn = document.getElementById("afSave");
    btn.disabled = true;
    btn.textContent = "⏳ Сохранение...";
    try {
      const res = await dbCall({ op: "academyFormSave", kind, form: draft });
      S.acForms[kind] = res.form;
      acDrafts[kind] = null;
      toast(`Форма «${APP_KIND[kind]?.label || kind}» сохранена — она уже на главной ✅`, "ok");
      renderView();
    } catch (ex) { toast(authErrorRu(ex), "bad"); }
    btn.disabled = false;
    btn.textContent = "Сохранить форму";
  };
  document.querySelectorAll("[data-addf]").forEach(b => b.onclick = () => {
    const type = b.dataset.addf;
    draft.fields.push({
      id: "f_" + (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, "").slice(0, 10) : String(Date.now()).slice(-10)),
      label: "Новый вопрос", placeholder: "", type, required: false,
      options: type === "select" ? ["Вариант 1", "Вариант 2"] : [],
    });
    rerender();
  });
  document.querySelectorAll("#views .fb-field [data-act]").forEach(el => {
    const i = +el.closest(".fb-field").dataset.fi;
    const fl = draft.fields[i];
    if (!fl) return;
    const act = el.dataset.act;
    if (act === "label") el.oninput = e => fl.label = e.target.value;
    if (act === "ph") el.oninput = e => fl.placeholder = e.target.value;
    if (act === "req") el.onchange = e => fl.required = e.target.checked;
    if (act === "section") el.onchange = e => {
      const n = Number(e.target.value);
      if (n) fl.section = n; else delete fl.section;
    };
    if (act === "type") el.onchange = e => {
      fl.type = e.target.value;
      if (fl.type === "select" && !(fl.options || []).length) fl.options = ["Вариант 1", "Вариант 2"];
      if (fl.type !== "select") fl.options = [];
      rerender();
    };
    if (act === "up") el.onclick = () => { [draft.fields[i - 1], draft.fields[i]] = [draft.fields[i], draft.fields[i - 1]]; rerender(); };
    if (act === "down") el.onclick = () => { [draft.fields[i + 1], draft.fields[i]] = [draft.fields[i], draft.fields[i + 1]]; rerender(); };
    if (act === "del") el.onclick = () => { draft.fields.splice(i, 1); rerender(); };
    if (act === "opt") el.oninput = e => fl.options[+el.dataset.oi] = e.target.value;
    if (act === "optadd") el.onclick = () => { fl.options.push("Вариант " + (fl.options.length + 1)); rerender(); };
    if (act === "optdel") el.onclick = () => { fl.options.splice(+el.dataset.oi, 1); rerender(); };
  });
}

/* ============================================================
   Вкладка «Права должностей» — матрица (только Developer)
   ============================================================ */
let rbacDraft = null;
let rbacSaveTimer = null;

/* Автосохранение матрицы (debounce 800 мс): чекбокс срабатывает мгновенно,
   запись на сервер уходит фоном — без кнопок и «откатов» после F5. */
function scheduleRbacSave() {
  clearTimeout(rbacSaveTimer);
  rbacSaveTimer = setTimeout(autoSaveRbac, 800);
}
async function autoSaveRbac() {
  if (!rbacDraft || !isDev()) return;
  const payload = JSON.parse(JSON.stringify(rbacDraft));
  try {
    const res = await dbCall({ op: "rbacSave", matrix: payload }, { timeout: 10000, retries: 0 });
    S.matrix = res?.matrix || payload;
    document.querySelectorAll("#views table.matrix td.cell-pending").forEach(td => td.classList.remove("cell-pending"));
    toast("Матрица прав сохранена ✅", "ok");
  } catch (ex) {
    toast(authErrorRu(ex), "bad");
  }
}

async function loadRbac() {
  try {
    const r = await dbCall({ op: "rbacGet" });
    if (r?.matrix) S.matrix = r.matrix;
    if (Array.isArray(r?.positions)) S.rbac = { positions: r.positions, perms: r.perms || [] };
  } catch (e) { console.error("RBAC:", e?.code || e?.message || e); }
  return S.matrix;
}

function viewRbac() {
  if (!isDev())
    return `<div class="page-head"><h2 class="grad-text">🔐 Права должностей</h2></div>
      <div class="glass empty">Раздел доступен только Developer.</div>`;
  if (!rbacDraft) rbacDraft = normMatrix(S.matrix);
  const heads = Object.keys(POSITIONS).filter(k => k !== "developer");
  const rows = PERM_LIST.map(([key, label]) => `<tr>
      <td data-l="Право"><b>${esc(label)}</b><span class="sub">${key}</span></td>
      ${heads.map(pos => `<td style="text-align:center"><input type="checkbox" data-mx="${pos}" data-mperm="${key}" ${rbacDraft[pos].includes(key) ? "checked" : ""}></td>`).join("")}
    </tr>`).join("");
  return `
  <div class="page-head">
    <h2 class="grad-text">🔐 Матрица прав должностей</h2>
    <div class="fb-toolbar">
      <button class="btn btn-ghost" id="mxReload" type="button">Сбросить</button>
      <button class="btn btn-primary shine" id="mxSave" type="button">Сохранить матрицу</button>
      <button class="btn" id="mxMigrate" type="button" title="Проставить должность существующим аккаунтам">Мигрировать аккаунты</button>
    </div>
  </div>
  <div class="glass table-wrap matrix-wrap">
    <table class="matrix">
      <thead><tr><th>Право</th>${heads.map(k => `<th style="text-align:center">${esc(POSITIONS[k].title.replace(" of PTD", ""))}<span class="sub">ур. ${POSITIONS[k].level}</span></th>`).join("")}</tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>
  <div class="glass card hint">Developer всегда имеет полный доступ и в матрице не участвует (и не может снять права у себя). Рядовой состав сдаёт и видит только свои отчёты; D.C. — плюс просмотр/одобрение отчётов и заявок; Commander/Assist. Curator — управление составом; Curator — все права. Изменения проверяются и на сервере (/api/db).</div>`;
}

function bindRbac() {
  if (!isDev() || !rbacDraft) return;
  document.querySelectorAll("[data-mx]").forEach(cb => cb.onchange = () => {
    const pos = cb.dataset.mx, perm = cb.dataset.mperm;
    const set = new Set(rbacDraft[pos]);
    if (cb.checked) set.add(perm); else set.delete(perm);
    rbacDraft[pos] = PERM_KEYS.filter(k => set.has(k));
    // Optimistic UI: чекбокс уже переключён, автосохранение уходит фоном
    cb.closest("td")?.classList.add("cell-pending");
    scheduleRbacSave();
  });
  const reload = document.getElementById("mxReload");
  if (reload) reload.onclick = () => { rbacDraft = null; renderView(); };
  const save = document.getElementById("mxSave");
  if (save) save.onclick = async () => {
    clearTimeout(rbacSaveTimer);
    save.disabled = true;
    save.textContent = "⏳ Сохранение...";
    try {
      const res = await dbCall({ op: "rbacSave", matrix: rbacDraft }, { timeout: 10000, retries: 0 });
      S.matrix = res.matrix;
      rbacDraft = null;
      toast("Матрица прав сохранена ✅", "ok");
      renderNav();
      renderView();
    } catch (ex) { toast(authErrorRu(ex), "bad"); }
    save.disabled = false;
    save.textContent = "Сохранить матрицу";
  };
  const mig = document.getElementById("mxMigrate");
  if (mig) mig.onclick = async () => {
    mig.disabled = true;
    mig.textContent = "⏳ Миграция...";
    try {
      const r = await dbCall({ op: "migrateRbac" });
      toast(`Миграция: обновлено ${r.migrated}, уже было ${r.skipped} из ${r.total}`, "ok");
      if (r.matrix) S.matrix = r.matrix;
      S.users = await dbCall({ op: "list", col: "users" });
      rbacDraft = null;
      renderNav();
      renderView();
    } catch (ex) { toast(authErrorRu(ex), "bad"); }
    mig.disabled = false;
    mig.textContent = "Мигрировать аккаунты";
  };
}

/* ============================================================
   Вкладка «Дизайн префиксов» — редактор бейджей (только Developer)
   ============================================================ */
let pfxDraft = null;    // черновик дизайна (все 8 должностей)
let pfxSel = "curator"; // выбранная должность в редакторе

const pfxPositions = () => Object.keys(POSITIONS);
/* Черновик: берём сохранённый дизайн один раз, дальше правим локально */
const pfxDraftInit = () => {
  if (!pfxDraft) pfxDraft = normPrefixes(S.prefixes);
  if (!pfxDraft[pfxSel]) pfxSel = "curator";
  return pfxDraft;
};

function pfxTab(pos) {
  const cfg = pfxDraft[pos];
  return `<button type="button" class="pfx-tab ${pos === pfxSel ? "active" : ""}" data-pfx-sel="${pos}">
    <span class="pfx-tab-name">${esc(cfg.text)}</span>
    <span class="pfx-tab-key">${esc(POSITIONS[pos].title.replace(" of PTD", ""))} · ур. ${POSITIONS[pos].level}</span>
  </button>`;
}

function viewPrefixes() {
  if (!isDev())
    return `<div class="page-head"><h2 class="grad-text">🎨 Дизайн префиксов</h2></div>
      <div class="glass empty">Раздел доступен только Developer.</div>`;
  const draft = pfxDraftInit();
  const cur = draft[pfxSel];
  return `
  <div class="page-head">
    <h2 class="grad-text">🎨 Дизайн префиксов</h2>
    <div class="fb-toolbar">
      <button class="btn btn-ghost" id="pfxReset" type="button">Сбросить к дефолту</button>
      <button class="btn btn-primary shine" id="pfxSave" type="button">Сохранить префиксы</button>
    </div>
  </div>
  <div class="grid grid-2" style="align-items:start">
    <div class="glass card pfx-editor">
      <div class="pfx-tabs">${pfxPositions().map(pfxTab).join("")}</div>
      <label class="field"><span>Текст префикса</span>
        <input id="pfxText" type="text" maxlength="32" value="${esc(cur.text)}" placeholder="Curator of PTD или DEV // ROOT"></label>
      <div class="field"><span>Иконка</span>
        <div class="pfx-icons">
          ${PREFIX_ICON_KEYS.map(k => `<button type="button" class="pfx-icon-btn ${cur.icon === k ? "active" : ""}"
            data-pfx-icon="${k}" title="${esc(PREFIX_ICON_LABELS[k] || k)}" aria-label="${esc(PREFIX_ICON_LABELS[k] || k)}">
            ${pfxIcon(k, "pfx-ico-lg")}</button>`).join("")}
        </div>
      </div>
      <div class="grid grid-3 pfx-colors">
        <label class="field"><span>Цвет текста</span><input id="pfxColor" type="color" value="${cur.color}"></label>
        <label class="field"><span>Градиент: от</span><input id="pfxFrom" type="color" value="${cur.from}"></label>
        <label class="field"><span>Градиент: до</span><input id="pfxTo" type="color" value="${cur.to}"></label>
      </div>
      <div class="field"><span>Готовые пресеты</span>
        <div class="pfx-presets">
          ${PREFIX_PRESETS.map(p => `<button type="button" class="pfx-preset" data-pfx-preset="${p.key}"
            style="--p-c:${p.color};--p-a:${p.from};--p-b:${p.to}">${esc(p.label)}</button>`).join("")}
        </div>
      </div>
      <label class="field"><span>Свечение (glow): <b id="pfxGlowVal">${cur.glow}%</b></span>
        <input id="pfxGlow" type="range" min="0" max="100" step="5" value="${cur.glow}"></label>
      <div class="grid grid-2">
        <label class="check-row"><input type="checkbox" id="pfxShine" ${cur.shine ? "checked" : ""}> Переливающийся блик</label>
        <label class="check-row"><input type="checkbox" id="pfxPulse" ${cur.pulse ? "checked" : ""}> Пульсация свечения</label>
      </div>
      <div class="hint">HD-стиль: матовая подложка в цвет роли, рамка 1px, внутренний блик и свечение не более ~18%. Блик срабатывает только при наведении — в покое интерфейс статичен. Применяется сразу: капсула профиля, «Состав отдела», «Состав и доступы», отчёты и модальные окна.</div>
    </div>
    <div class="glass card pfx-preview-card">
      <b>Живое превью</b>
      <div id="pfxPreview">${prefixPreviewHtml()}</div>
    </div>
  </div>`;
}

/* Живое превью: шапка профиля, таблица состава и крупный бейдж */
function prefixPreviewHtml() {
  const draft = pfxDraftInit();
  const cur = draft[pfxSel];
  const nick = nickOf(S.profile) || "Ivan_Petrov";
  const login = loginOf(S.profile) || "ivan";
  return `
  <div class="pfx-preview">
    <span class="pfx-preview-label">Шапка профиля (справа вверху)</span>
    <div class="pfx-preview-row pfx-preview-head">
      <span class="user-pill preview">
        <span class="user-pill-btn">
          <span class="user-avatar" style="--ua-from:${cur.from};--ua-to:${cur.to};--ua-ink:${cur.color}">${esc(userInitials(nick))}</span>
          <span class="user-pill-text">
            <b>${esc(nick)}</b>
            <span class="user-pill-role">${prefixBadge(pfxSel, cur)}</span>
          </span>
        </span>
      </span>
    </div>
    <span class="pfx-preview-label">Таблица «Состав и доступы»</span>
    <div class="pfx-preview-table">
      <table><tbody><tr>
        <td><b class="cell-nick">${esc(nick)}</b></td>
        <td><code class="login-code">${esc(login)}</code></td>
        <td>${prefixBadge(pfxSel, cur)}</td>
      </tr></tbody></table>
    </div>
    <span class="pfx-preview-label">Крупный вид (отчёты и модальные окна)</span>
    <div class="pfx-preview-row">${prefixBadge(pfxSel, cur, { lg: true })}</div>
    <div class="hint">Должность: <b>${esc(POSITIONS[pfxSel].title)}</b> · уровень ${POSITIONS[pfxSel].level}</div>
  </div>`;
}

function bindPrefixes() {
  if (!isDev()) return;
  const draft = pfxDraftInit();
  const cur = draft[pfxSel];
  // Перерисовываем только превью — поле ввода не теряет фокус
  const paint = () => {
    const box = document.getElementById("pfxPreview");
    if (box) box.innerHTML = prefixPreviewHtml();
  };

  document.querySelectorAll("[data-pfx-sel]").forEach(b => b.onclick = () => { pfxSel = b.dataset.pfxSel; renderView(); });
  document.querySelectorAll("[data-pfx-icon]").forEach(b => b.onclick = () => { cur.icon = b.dataset.pfxIcon; renderView(); });
  document.querySelectorAll("[data-pfx-preset]").forEach(b => b.onclick = () => {
    const preset = PREFIX_PRESETS.find(x => x.key === b.dataset.pfxPreset);
    if (!preset) return;
    Object.assign(cur, { color: preset.color, from: preset.from, to: preset.to });
    renderView();
  });

  const text = document.getElementById("pfxText");
  if (text) text.oninput = e => { cur.text = e.target.value.slice(0, 32); paint(); };

  const bindColor = (id, field) => {
    const el = document.getElementById(id);
    if (el) el.oninput = e => { cur[field] = pfxHex(e.target.value, cur[field]); paint(); };
  };
  bindColor("pfxColor", "color");
  bindColor("pfxFrom", "from");
  bindColor("pfxTo", "to");

  const glow = document.getElementById("pfxGlow");
  if (glow) glow.oninput = e => {
    cur.glow = pfxNum(e.target.value, 0);
    const out = document.getElementById("pfxGlowVal");
    if (out) out.textContent = cur.glow + "%";
    paint();
  };
  const shine = document.getElementById("pfxShine");
  if (shine) shine.onchange = e => { cur.shine = e.target.checked; paint(); };
  const pulse = document.getElementById("pfxPulse");
  if (pulse) pulse.onchange = e => { cur.pulse = e.target.checked; paint(); };

  const reset = document.getElementById("pfxReset");
  if (reset) reset.onclick = () => {
    pfxDraft = normPrefixes(null);
    renderView();
    toast("Черновик сброшен к префиксам по умолчанию — нажмите «Сохранить префиксы»", "");
  };

  const save = document.getElementById("pfxSave");
  if (save) save.onclick = async () => {
    const original = save.innerHTML;
    save.disabled = true;
    save.innerHTML = "⏳ Сохранение...";
    try {
      const res = await dbCall({ op: "prefixesSave", prefixes: pfxDraft }, { timeout: 10000, retries: 0 });
      S.prefixes = normPrefixes(res?.prefixes || pfxDraft);
      try { localStorage.setItem("lspdc_custom_prefixes_v1", JSON.stringify(S.prefixes)); } catch { }
      pfxDraft = normPrefixes(S.prefixes);
      renderUserChip();
      toast("Дизайн префиксов сохранён ✅", "ok");
      renderView();
    } catch (ex) {
      toast(authErrorRu(ex), "bad");
    }
    save.disabled = false;
    save.innerHTML = original;
  };
}

/* ============================================================
   Вкладка «Конфигуратор сайта» (Dev Settings) — только Developer
   ============================================================
   Единый JSON app_settings → site_config. Все правки применяются
   мгновенно (живое превью) и сохраняются кнопкой; сброс возвращает
   безопасные значения по умолчанию. */
let siteDraft = null;
let siteDirty = false;

const siteDraftInit = () => {
  if (!siteDraft) siteDraft = normSiteConfig(S.siteConfig);
  return siteDraft;
};
const sitePresetKey = hex =>
  SITE_ACCENTS.find(preset => preset.color.toUpperCase() === String(hex || "").toUpperCase())?.key || "custom";

const siteCard = (num, title, hint, body) => `
  <section class="glass card sc-card">
    <div class="sc-card-head">
      <div class="sc-title"><span class="sc-num">${String(num).padStart(2, "0")}</span><span>${esc(title)}</span></div>
    </div>
    <p class="sc-sub">${esc(hint)}</p>
    ${body}
  </section>`;

const siteSeg = (attr, options, current) => `<div class="sc-seg">${options.map(o => `
  <button type="button" class="sc-seg-btn ${current === o.key ? "active" : ""}" data-${attr}="${o.key}">
    <b>${esc(o.label)}</b><span>${esc(o.hint || "")}</span>
  </button>`).join("")}</div>`;

const siteSwitch = (id, checked, title, hint = "") => `
  <label class="sc-toggle" for="${id}">
    <span class="sc-toggle-text"><b>${esc(title)}</b>${hint ? `<span>${esc(hint)}</span>` : ""}</span>
    <span class="sc-switch"><input type="checkbox" id="${id}" ${checked ? "checked" : ""}><i></i></span>
  </label>`;

const siteInput = (id, label, value, { max = 80, placeholder = "", type = "text" } = {}) => `
  <label class="field"><span>${esc(label)}</span>
    <input id="${id}" type="${type}" maxlength="${max}" value="${esc(value)}" placeholder="${esc(placeholder)}"></label>`;

const siteTextarea = (id, label, value, max, placeholder = "") => `
  <label class="field"><span>${esc(label)}</span>
    <textarea id="${id}" maxlength="${max}" placeholder="${esc(placeholder)}">${esc(value)}</textarea></label>`;

const siteToLocalInput = value => {
  const ms = Date.parse(String(value || ""));
  if (!Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
const siteFromLocalInput = value => {
  const ms = Date.parse(String(value || ""));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
};

function siteSectionsHtml(cur, tab = siteTab) {
  const sections = [
    siteCard(1, "Цветовая тема портала", "Accent Theme Engine: кнопки, рамки, индикаторы и активные вкладки используют выбранный акцент.", `
      <div class="sc-swatches">
        ${SITE_ACCENTS.map(p => `<button type="button" class="sc-swatch ${cur.theme.accent === p.color ? "active" : ""}"
          data-site-accent="${p.key}" style="--sw:${p.color}"><span>${esc(p.label)}</span></button>`).join("")}
      </div>
      <div class="sc-color">
        <input id="siteAccentColor" type="color" value="${cur.theme.accent}" aria-label="Свой акцентный цвет">
        <label class="field" style="flex:1"><span>Свой HEX-цвет</span>
          <input id="siteAccentHex" type="text" maxlength="7" value="${cur.theme.accent}" placeholder="#3B82F6"></label>
      </div>`),
    siteCard(2, "Стиль фона и текстура экрана", "Background FX: оформление заднего плана на всех страницах портала.",
      siteSeg("site-bg", SITE_BACKGROUNDS, cur.background.style)),
    siteCard(3, "Атмосферные эффекты и частицы", "Weather & Particles: только CSS-анимации, без canvas. Режим «Выключено» полностью убирает слой частиц.",
      siteSeg("site-particles", SITE_PARTICLES, cur.particles)),
    siteCard(4, "Бегущая строка объявлений", "Announcement Ticker: информационная плашка на главной странице и над кабинетом /ptd.",
      siteSwitch("siteTickerOn", cur.ticker.enabled, "Показывать бегущую строку", "Плашка появляется сверху и плавно прокручивает текст") +
      siteSeg("site-ticker-color", SITE_TICKER_COLORS, cur.ticker.color) +
      siteTextarea("siteTickerText", `Текст объявления (до ${SITE_LIMITS.ticker} символов)`, cur.ticker.text, SITE_LIMITS.ticker,
        "Открыт набор в Полицейскую Академию! Подавайте заявки онлайн")),
    siteCard(5, "Режим «Боевая тревога / ЧС»", "Code Red / Lockdown: повышенная готовность всего портала одним тумблером.",
      siteSwitch("siteLockdown", cur.lockdown, "CODE RED // TACTICAL ALERT",
        "Пульсирующий индикатор в шапке, красная рамка экрана и уведомление о ЧС на главной") +
      `<div class="sc-note danger">Режим не блокирует сайт — это визуальный сигнал состава. Для закрытия портала используйте «Технические работы» внизу.</div>`),
    siteCard(6, "Интенсивность анимаций", "Motion & Glass: скорость переходов и прозрачность карточек.",
      siteSeg("site-motion", SITE_MOTIONS, cur.motion)),
    siteCard(7, "Шапка и логотип", "Brand & Header: текст логотипа, подзаголовок сервера и кнопка входа в терминал.",
      `<div class="grid grid-2">
        ${siteInput("siteBrandLogo", "Текст логотипа", cur.brand.logo, { max: SITE_LIMITS.brandLogo, placeholder: "LSPD · PTD HQ" })}
        ${siteInput("siteBrandSub", "Подзаголовок сервера", cur.brand.subtitle, { max: SITE_LIMITS.brandSubtitle, placeholder: "Evolve RP · Saint-Louis" })}
      </div>
      ${siteInput("siteBrandTerminal", "Текст кнопки входа в терминал", cur.brand.terminal, { max: SITE_LIMITS.brandTerminal, placeholder: "Терминал PTD" })}
      <div class="sc-brand-preview">
        <span class="badge-lspd small">LSPD</span>
        <span class="brand-text">${esc(brandLogoShort(cur.brand.logo))} <em>${esc(brandSubtitle(cur.brand.subtitle))}</em></span>
        <span class="lspd-os-btn is-sample">${esc(cur.brand.terminal)}</span>
      </div>`),
    siteCard(8, "Звуковые эффекты интерфейса", "UI Sound FX: генерируются через Web Audio API — внешних mp3-файлов нет, 404 исключены.",
      siteSwitch("siteSoundsOn", cur.sounds.enabled, "Включить звуки интерфейса", "Мастер-переключатель всех эффектов LSPD OS") +
      `<div class="grid grid-2">
        ${siteSwitch("siteSoundClick", cur.sounds.click, "Клик по кнопкам", "Тихий тактический щелчок")}
        ${siteSwitch("siteSoundNotify", cur.sounds.notify, "Новая заявка / отчёт", "Мягкое двухнотное уведомление")}
      </div>
      ${siteSwitch("siteSoundLogin", cur.sounds.login, "Вход в LSPD OS", "Короткий звук авторизации")}
      <div class="fb-toolbar">
        <button class="btn btn-sm" type="button" data-sound-test="click">▶ Проверить клик</button>
        <button class="btn btn-sm" type="button" data-sound-test="notify">▶ Проверить уведомление</button>
        <button class="btn btn-sm" type="button" data-sound-test="login">▶ Проверить вход</button>
      </div>`),
    siteCard(9, "Информация о сервере и руководстве", "Виджет на главной странице: IP сервера, Шериф LSPD, Куратор и Командир PTD, форум и Discord.",
      siteSwitch("siteServerOn", cur.serverInfo.enabled, "Показывать виджет на главной", "Дополнительный информационный блок под направлениями приёма") +
      `<div class="grid grid-2">
        ${siteInput("siteServerIp", "IP сервера Evolve RP", cur.serverInfo.ip, { max: SITE_LIMITS.serverField, placeholder: "play.evolve-rp.com" })}
        ${siteInput("siteServerSheriff", "Шериф LSPD", cur.serverInfo.sheriff, { max: SITE_LIMITS.serverField, placeholder: "John_Carter" })}
        ${siteInput("siteServerCurator", "Куратор PTD", cur.serverInfo.curator, { max: SITE_LIMITS.serverField, placeholder: "Loys_Surolev" })}
        ${siteInput("siteServerCommander", "Командир PTD", cur.serverInfo.commander, { max: SITE_LIMITS.serverField, placeholder: "Ivan_Petrov" })}
        ${siteInput("siteServerForum", "Форум (ссылка)", cur.serverInfo.forum, { max: SITE_LIMITS.link, placeholder: "https://forum.evolve-rp.com" })}
        ${siteInput("siteServerDiscord", "Discord (ссылка)", cur.serverInfo.discord, { max: SITE_LIMITS.link, placeholder: "https://discord.gg/evolve" })}
      </div>`),
    siteCard(10, "Технические работы", "Maintenance Mode: закрывает портал для игроков. Developer и (при желании) Curator of PTD сохраняют доступ к /ptd.",
      siteSwitch("siteMaintOn", cur.maintenance.enabled, "Закрыть сайт на тех. обслуживание",
        "Игроки увидят экран LSPD OS // SYSTEM MAINTENANCE вместо главной") +
      siteTextarea("siteMaintReason", `Причина работ (до ${SITE_LIMITS.maintenanceReason} символов)`, cur.maintenance.reason,
        SITE_LIMITS.maintenanceReason, "Обновляем базу данных и панель PTD. Вернёмся через час.") +
      `<div class="grid grid-2">
        ${siteInput("siteMaintUntil", "Окончание работ (таймер)", siteToLocalInput(cur.maintenance.until), { type: "datetime-local", max: 40 })}
        <div class="sc-note">Пустая дата — экран покажет только причину, без таймера.</div>
      </div>
      ${siteSwitch("siteMaintCurator", cur.maintenance.allowCurator, "Пускать Curator of PTD",
        "Если выключено — доступ к сайту сохраняет только Developer")}
      <div class="sc-note danger">Перед включением проверьте, что у вас есть доступ Developer: выйти из портала игрокам можно одним тумблером.</div>`),
  ];
  const order = { design: [1, 2, 3, 6, 7], interactive: [8], main: [4, 9], staff: [5, 10] };
  const own = (order[tab] || order.design).map(n => sections[n - 1] || "").join("");
  return own + siteExtraSectionsHtml(cur, tab);
}

/* ============================================================
   Расширенные настройки (25 новых) — 4 вкладки конфигуратора
   ============================================================ */

let siteTab = "design";
const SITE_TABS = [
  ["design", "🎛 Дизайн и геометрия"],
  ["interactive", "✨ Интерактив и фишки"],
  ["main", "🏠 Главная и заявки"],
  ["staff", "🛡 Отдел PTD и защита"],
];

const siteRange = (id, label, value, min, max, step = 1, unit = "") => `
  <label class="field"><span>${esc(label)} <em class="hint" style="font-style:normal">· <b id="${id}Out">${esc(value)}</b>${unit}</em></span>
    <input id="${id}" type="range" min="${min}" max="${max}" step="${step}" value="${value}"></label>`;

const siteNumber = (id, label, value, min, max) => `
  <label class="field"><span>${esc(label)}</span>
    <input id="${id}" type="number" min="${min}" max="${max}" value="${esc(value)}"></label>`;

const siteExtraSectionsHtml = (cur, tab = siteTab) => {
  const geo = cur.geometry || {};
  const fx = cur.interactive || {};
  const rec = cur.recruit || {};
  const pay = cur.payout || {};
  const design = [
    siteCard(11, "Готовые пресеты темы", "Theme Presets: стиль портала в один клик + свой HEX-акцент.", `
      <div class="sc-swatches">
        ${SITE_ACCENTS.map(p => `<button type="button" class="sc-swatch ${cur.theme.accent === p.color ? "active" : ""}"
          data-site-accent="${p.key}" style="--sw:${p.color}"><span>${esc(p.label)}</span></button>`).join("")}
      </div>`),
    siteCard(12, "Второй цвет градиентов", "Secondary Color: перелив кнопок и индикаторов.", `
      <div class="sc-color">
        <input id="siteSecondary" type="color" value="${geo.secondary || "#8B5CF6"}" aria-label="Второй цвет">
        <label class="field" style="flex:1"><span>Второй HEX-цвет</span>
          <input id="siteSecondaryHex" type="text" maxlength="7" value="${geo.secondary || "#8B5CF6"}"></label>
      </div>`),
    siteCard(13, "Геометрия углов", "Border Radius: строгий, сбалансированный или мягкий интерфейс.",
      siteSeg("site-radius", [{ key: "4", label: "Строгий", hint: "4px" }, { key: "12", label: "Сбалансированный", hint: "12px" }, { key: "20", label: "Мягкий", hint: "20px" }], String(geo.radius || 12))),
    siteCard(14, "Яркость и толщина граней", "Border Intensity: контраст рамок карточек и таблиц.",
      siteRange("siteBorderIntensity", "Контраст рамок", geo.borderIntensity || 10, 5, 30, 1, "%")),
    siteCard(15, "Плотность интерфейса", "UI Density: компактно или просторно.",
      siteSeg("site-density", [{ key: "compact", label: "Компактный", hint: "плотнее" }, { key: "normal", label: "Просторный", hint: "с воздухом" }], geo.density || "normal")),
    siteCard(16, "Размер шрифта интерфейса", "Font Scale: 90% / 100% / 110%.",
      siteSeg("site-fontscale", [{ key: "90", label: "Компактный", hint: "90%" }, { key: "100", label: "Стандартный", hint: "100%" }, { key: "110", label: "Крупный", hint: "110%" }], String(geo.fontScale || 100))),
    siteCard(17, "Позиция верхней шапки", "Navbar Style: sticky или плавающая капсула.",
      siteSeg("site-navbar", [{ key: "sticky", label: "Sticky", hint: "прилипает" }, { key: "floating", label: "Плавающая", hint: "с отступом" }], geo.navbar || "sticky")),
  ];
  const inter = [
    siteCard(18, "Подсветка курсора на карточках", "Cursor Spotlight: мягкое пятно в акцентный цвет (60 FPS).",
      siteSwitch("siteSpotlight", fx.cursorSpotlight, "Включить подсветку", "Только CSS-переменные и opacity")),
    siteCard(19, "Таймер обратного отсчёта", "Event Countdown: тактический таймер на «Обзоре».",
      siteInput("siteCountdownTitle", "Заголовок", cur.countdown?.title || "", { max: 80, placeholder: "До передачи поста Командира PTD" }) +
      siteInput("siteCountdownUntil", "Дата и время", siteToLocalInput(cur.countdown?.until || ""), { type: "datetime-local", max: 40 })),
    siteCard(20, "Быстрый опрос состава", "Quick Poll: голосование на «Обзоре» с живыми процентами.",
      siteInput("sitePollQuestion", "Вопрос", cur.poll?.question || "", { max: 120, placeholder: "Когда проводим общий сбор?" }) +
      `<div class="grid grid-3">
        ${[0, 1, 2].map(i => siteInput(`sitePollOpt${i}`, `Вариант ${i + 1}`, cur.poll?.options?.[i] || "", { max: 48 })).join("")}
      </div>`),
    siteCard(21, "Эффект CRT-терминала", "Scanlines: еле заметные линии поверх фона.",
      siteSwitch("siteScanlines", fx.scanlines, "Включить сканлайны", "Тонкая текстура, читаемость не страдает")),
    siteCard(22, "Громкость звуков", "Sound Volume: громкость эффектов Web Audio API.",
      siteRange("siteVolume", "Громкость", cur.sounds?.volume ?? 65, 10, 100, 5, "%")),
    siteCard(23, "Пасхалка на логотип", "Logo Easter Egg: 5 быстрых кликов — конфетти в цветах портала.",
      siteSwitch("siteEasterEgg", fx.easterEgg !== false, "Включить пасхалку", "Окно 1.5 секунды")),
  ];
  const main = [
    siteCard(24, "Статус приёма заявок", "Recruitment: мгновенно открывает/закрывает формы на главной.",
      siteSwitch("siteAcademyOpen", rec.academyOpen !== false, "🎓 Полицейская Академия открыта", "Бейдж и форма на главной") +
      siteSwitch("siteContractOpen", rec.contractOpen !== false, "📄 Контрактная служба открыта", "Бейдж и форма на главной")),
    siteCard(25, "Минимальные уровни", "Requirements: уровень игрока для подачи заявки.", `
      <div class="grid grid-2">
        ${siteNumber("siteMinLvlAcademy", "Мин. уровень для Академии", rec.minLvlAcademy ?? 1, 1, 99)}
        ${siteNumber("siteMinLvlContract", "Мин. уровень для Контракта", rec.minLvlContract ?? 1, 1, 99)}
      </div>`),
    siteCard(26, "Анти-спам кулдаун", "Form Cooldown: повторная отправка заявки с одного браузера.",
      siteNumber("siteCooldownMin", "Кулдаун (минут)", rec.cooldownMin ?? 15, 0, 1440)),
    siteCard(27, "Кнопка связи на главной", "Social Link: Discord / ВК / форум — своя ссылка и подпись.", `
      <div class="grid grid-2">
        ${siteInput("siteSocialLabel", "Подпись кнопки", cur.social?.label || "", { max: 32, placeholder: "Discord PTD" })}
        ${siteInput("siteSocialUrl", "Ссылка", cur.social?.url || "", { max: SITE_LIMITS.link, placeholder: "https://discord.gg/…" })}
      </div>`),
  ];
  const staff = [
    siteCard(28, "Доска почёта — MVP недели", "MVP: золотая рамка и бейдж в «Составе отдела» и на «Обзоре».",
      siteInput("siteMvp", "Ник лучшего сотрудника", cur.staff?.mvp || "", { max: SITE_LIMITS.serverField, placeholder: "Ivan_Petrov" })),
    siteCard(29, "Калькулятор премий", "Payout Config: базовая ставка за экзамен и множитель выплат.", `
      <div class="grid grid-2">
        ${siteNumber("siteBaseExam", "Базовая ставка ($)", pay.baseExam ?? 0, 0, 1000000)}
        <label class="field"><span>Множитель выплат</span><select id="siteMultiplier">
          ${[1, 1.5, 2].map(m => `<option value="${m}" ${Number(pay.multiplier || 1) === m ? "selected" : ""}>x${m.toFixed(1)}</option>`).join("")}
        </select></label>
      </div>`),
    siteCard(30, "Проверка домена доказательств", "Strict Proof Domains: только imgur.com, yapx.ru, ibb.co.",
      siteSwitch("siteStrictProof", pay.strictProof, "Только проверенные фотохостинги", "Отклонять остальные ссылки в отчётах")),
    siteCard(31, "Push-уведомления", "Push Toasts: всплывающие карточки в правом нижнем углу.",
      siteSwitch("sitePushToasts", cur.notify?.pushToasts !== false, "Показывать push-карточки", "Колокольчик работает всегда")),
    siteCard(32, "Водяной знак безопасности", "Confidential Watermark: диагональный ник на фоне /ptd.",
      siteSwitch("siteWatermark", cur.security?.watermark, "Включить водяной знак", "Подпись ника поверх закрытого раздела")),
    siteCard(33, "Принудительное обновление интерфейса", "Config Version: пушит новую версию конфига всем открытым вкладкам.", `
      <div class="fb-toolbar">
        <button class="btn btn-sm" type="button" id="siteBumpVersion">⟳ Обновить у всех (v${esc(cur.config?.version || 1)})</button>
        <span class="hint">Вкладки подтянут настройки без F5.</span>
      </div>`),
  ];
  const map = { design, interactive: inter, main, staff };
  return (map[tab] || design).join("");
};

/* Живое превью интерфейса: шапка, тикер, карточки и акцентная кнопка */
function sitePreviewHtml() {
  const cfg = siteDraftInit();
  const pal = accentPalette(cfg.theme.accent);
  const tickerOn = cfg.ticker.enabled && String(cfg.ticker.text || "").trim();
  return `<div class="sc-stage sc-bg-${cfg.background.style} sc-motion-${cfg.motion}"
      style="--pv:${pal.accent};--pv-strong:${pal.strong};--pv-soft:${pal.soft};--pv-line:${pal.line};--pv-ink:${pal.ink}">
    <div class="sc-mock-topbar">
      <span class="sc-mock-logo">LSPD</span>
      <span class="sc-mock-brand"><b>${esc(brandLogoShort(cfg.brand.logo))}</b><em>${esc(brandSubtitle(cfg.brand.subtitle))}</em></span>
      ${cfg.lockdown
        ? `<span class="os-status code-red is-preview"><span class="os-status-dot"></span><span class="os-status-text">CODE RED</span></span>`
        : `<span class="sc-mock-pill">LIVE</span>`}
    </div>
    <div class="sc-mock-ticker ${tickerOn ? "on" : "off"} ${cfg.ticker.color}">
      <b>INFO</b><span>${esc(tickerOn ? cfg.ticker.text : "Бегущая строка выключена")}</span>
    </div>
    <div class="sc-mock-cards">
      <div class="sc-mock-card"><b>Приём в департамент</b>
        <span>Кнопка и активная вкладка окрашены в акцент темы.</span>
        <i class="sc-mock-btn">Подать заявление →</i></div>
      <div class="sc-mock-card"><b>${esc(cfg.brand.terminal)}</b>
        <span>Кнопка входа в терминал на главной странице.</span>
        <i class="sc-mock-btn ghost">Войти</i></div>
    </div>
    <div class="sc-mock-foot">${cfg.motion === "strict" ? "Zero Motion" : cfg.motion === "glass" ? "Glass &amp; Glow" : "Default"}
      · ${esc(cfg.background.style)} · ${cfg.particles === "off" ? "без частиц" : cfg.particles === "snow" ? "снег" : "пыль"}${cfg.maintenance.enabled ? " · ТЕХ. РАБОТЫ" : ""}</div>
  </div>`;
}

/* ============================================================
   Безопасность и входы (Developer / Curator of PTD)
   ============================================================ */
function viewSecurity() {
  if (!canViewSecurity()) {
    return `<div class="page-head"><h2 class="grad-text">🛡 Безопасность и входы</h2></div>
      <div class="glass empty">Раздел доступен Developer и Curator of PTD.</div>`;
  }
  const rows = S.security || [];
  return `
  <div class="page-head">
    <h2 class="grad-text">🛡 Безопасность и входы</h2>
    <div class="fb-toolbar"><button class="btn btn-sm" id="secRefresh" type="button">⟳ Обновить</button></div>
  </div>
  <div class="glass table-wrap cardify">
    ${rows.length ? `<table>
      <thead><tr><th>Время</th><th>Сотрудник</th><th>Логин</th><th>Статус</th><th>Устройство</th></tr></thead>
      <tbody>${rows.map(r => `<tr>
        <td data-l="Время" class="muted" style="white-space:nowrap">${esc(fmt(r.at))}</td>
        <td data-l="Сотрудник"><b>${esc(r.nickname || "—")}</b></td>
        <td data-l="Логин"><code class="login-code">${esc(r.login || "—")}</code></td>
        <td data-l="Статус"><span class="chip ${r.status === "ok" ? "approved" : "rejected"}">${r.status === "ok" ? "Успешный вход" : "Неверный пароль"}</span></td>
        <td data-l="Устройство" class="muted" style="max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.userAgent || "—")}</td>
      </tr>`).join("")}</tbody></table>`
      : (S.securityLoaded ? `<div class="empty">Записей пока нет</div>` : skeletonRows(5, 5))}
  </div>
  <div class="glass card hint">Журнал входов: ник, логин, устройство (User-Agent), статус и точное время. Фиксируются успешные входы и попытки с неверным паролем.</div>`;
}

function bindSecurity() {
  const btn = document.getElementById("secRefresh");
  if (btn) btn.onclick = () => loadSecurityLogs();
  if (!S.securityLoaded) loadSecurityLogs();
}

async function loadSecurityLogs() {
  try {
    const rows = await dbCall({ op: "securityLogs" }, { timeout: 10000, retries: 0 });
    S.security = Array.isArray(rows) ? rows : [];
    S.securityLoaded = true;
  } catch (ex) {
    toast(authErrorRu(ex), "bad");
  }
  if (S.view === "security") renderView();
}

function viewSite() {
  if (!(isDev() || can("can_manage_site_config")))
    return `<div class="page-head"><h2 class="grad-text">⚙️ Конфигуратор сайта</h2></div>
      <div class="glass empty">Раздел доступен только Developer.</div>`;
  const cur = siteDraftInit();
  return `
  <div class="page-head">
    <h2 class="grad-text">⚙️ Конфигуратор сайта</h2>
    <div class="fb-toolbar">
      <span id="siteDirtyChip" class="chip pending" ${siteDirty ? "" : "hidden"}>● Не сохранено</span>
      <button class="btn btn-ghost" id="siteReset" type="button">Сбросить всё к стандарту</button>
      <button class="btn btn-primary shine" id="siteSave" type="button">Сохранить конфигурацию</button>
    </div>
  </div>
  <div class="grid sc-layout">
    <div>
      <div class="tabs sc-tabs" style="justify-content:flex-start;margin-bottom:12px">
        ${SITE_TABS.map(([key, label]) => `<button class="tab ${siteTab === key ? "active" : ""}" data-site-tab="${key}">${label}</button>`).join("")}
      </div>
      <div class="site-config">${siteSectionsHtml(cur)}</div>
    </div>
    <aside class="sc-preview">
      <div class="glass card sc-preview-card">
        <div class="sc-preview-head"><b>Живое превью</b><span>Изменения применяются мгновенно</span></div>
        <div id="sitePreviewBox">${sitePreviewHtml()}</div>
      </div>
      <div class="glass card hint">Черновик не сохраняется автоматически: нажмите «Сохранить конфигурацию». «Сбросить всё к стандарту» вернёт безопасный дизайн. Конфигурация хранится в Supabase (app_settings → site_config).</div>
    </aside>
  </div>`;
}

/* ---------- Обработчики панели «Конфигуратор сайта» ---------- */
function markSiteDirty() {
  if (!siteDirty) {
    siteDirty = true;
    const chip = document.getElementById("siteDirtyChip");
    if (chip) chip.hidden = false;
  }
}

function bindSite() {
  if (!isDev()) return;
  const draft = siteDraftInit();
  const paint = () => {
    const box = document.getElementById("sitePreviewBox");
    if (box) box.innerHTML = sitePreviewHtml();
  };
  const touch = ({ rerender = false } = {}) => {
    markSiteDirty();
    previewSiteConfig(draft); // мгновенно применяем черновик ко всему порталу
    paint();
    if (rerender) renderView(); // обновляем активные состояния переключателей
  };

  // 1. Accent Theme Engine — пресеты и свой HEX
  document.querySelectorAll("[data-site-accent]").forEach(b => b.onclick = () => {
    const preset = SITE_ACCENTS.find(p => p.key === b.dataset.siteAccent);
    if (!preset) return;
    draft.theme = { accent: preset.color, preset: preset.key };
    touch({ rerender: true });
  });
  const color = document.getElementById("siteAccentColor");
  const hexInput = document.getElementById("siteAccentHex");
  if (color) color.oninput = e => {
    const hex = hexOf(e.target.value, draft.theme.accent);
    draft.theme = { accent: hex, preset: sitePresetKey(hex) };
    if (hexInput) hexInput.value = hex;
    touch();
  };
  if (hexInput) hexInput.oninput = e => {
    const raw = String(e.target.value || "").trim().toUpperCase();
    if (!/^#[0-9A-F]{6}$/.test(raw)) return; // ждём полный HEX
    draft.theme = { accent: raw, preset: sitePresetKey(raw) };
    if (color) color.value = raw;
    touch();
  };

  // 2-4, 6. Сегментированные переключатели
  document.querySelectorAll("[data-site-bg]").forEach(b => b.onclick = () => {
    draft.background = { style: b.dataset.siteBg };
    touch({ rerender: true });
  });
  document.querySelectorAll("[data-site-particles]").forEach(b => b.onclick = () => {
    draft.particles = b.dataset.siteParticles;
    touch({ rerender: true });
  });
  document.querySelectorAll("[data-site-motion]").forEach(b => b.onclick = () => {
    draft.motion = b.dataset.siteMotion;
    touch({ rerender: true });
  });
  document.querySelectorAll("[data-site-ticker-color]").forEach(b => b.onclick = () => {
    draft.ticker.color = b.dataset.siteTickerColor;
    touch({ rerender: true });
  });

  // 4-10. Тумблеры
  const bindCheck = (id, fn) => {
    const el = document.getElementById(id);
    if (el) el.onchange = e => { fn(e.target.checked); touch({ rerender: true }); };
  };
  bindCheck("siteTickerOn", v => { draft.ticker.enabled = v; });
  bindCheck("siteLockdown", v => { draft.lockdown = v; });
  bindCheck("siteSoundsOn", v => { draft.sounds.enabled = v; });
  bindCheck("siteSoundClick", v => { draft.sounds.click = v; });
  bindCheck("siteSoundNotify", v => { draft.sounds.notify = v; });
  bindCheck("siteSoundLogin", v => { draft.sounds.login = v; });
  bindCheck("siteServerOn", v => { draft.serverInfo.enabled = v; });
  bindCheck("siteMaintOn", v => { draft.maintenance.enabled = v; });
  bindCheck("siteMaintCurator", v => { draft.maintenance.allowCurator = v; });

  // 4, 7, 9, 10. Текстовые поля (без перерисовки — фокус не теряется)
  const bindText = (id, fn) => {
    const el = document.getElementById(id);
    if (el) el.oninput = e => { fn(String(e.target.value ?? "")); touch(); };
  };
  bindText("siteTickerText", v => { draft.ticker.text = v.slice(0, SITE_LIMITS.ticker); });
  bindText("siteBrandLogo", v => { draft.brand.logo = v.slice(0, SITE_LIMITS.brandLogo); });
  bindText("siteBrandSub", v => { draft.brand.subtitle = v.slice(0, SITE_LIMITS.brandSubtitle); });
  bindText("siteBrandTerminal", v => { draft.brand.terminal = v.slice(0, SITE_LIMITS.brandTerminal); });
  bindText("siteServerIp", v => { draft.serverInfo.ip = v.slice(0, SITE_LIMITS.serverField); });
  bindText("siteServerSheriff", v => { draft.serverInfo.sheriff = v.slice(0, SITE_LIMITS.serverField); });
  bindText("siteServerCurator", v => { draft.serverInfo.curator = v.slice(0, SITE_LIMITS.serverField); });
  bindText("siteServerCommander", v => { draft.serverInfo.commander = v.slice(0, SITE_LIMITS.serverField); });
  bindText("siteServerForum", v => { draft.serverInfo.forum = v.slice(0, SITE_LIMITS.link); });
  bindText("siteServerDiscord", v => { draft.serverInfo.discord = v.slice(0, SITE_LIMITS.link); });
  bindText("siteMaintReason", v => { draft.maintenance.reason = v.slice(0, SITE_LIMITS.maintenanceReason); });

  const until = document.getElementById("siteMaintUntil");
  if (until) until.oninput = e => {
    draft.maintenance.until = siteFromLocalInput(e.target.value);
    markSiteDirty();
  };

  // 8. Проверка звуков (Web Audio API, без внешних файлов)
  document.querySelectorAll("[data-sound-test]").forEach(b => b.onclick = () => {
    sounds.unlock();
    sounds.test(b.dataset.soundTest);
  });

  // Вкладки конфигуратора (Дизайн / Интерактив / Главная / Отдел PTD)
  document.querySelectorAll("[data-site-tab]").forEach(b => b.onclick = () => {
    siteTab = b.dataset.siteTab;
    renderView();
    bindSite();
  });

  /* ---- 11–35. Расширенные настройки ---- */
  const geoDraft = () => (draft.geometry = { ...(draft.geometry || {}) });
  const fxDraft = () => (draft.interactive = { ...(draft.interactive || {}) });
  const recDraft = () => (draft.recruit = { ...(draft.recruit || {}) });
  const payDraft = () => (draft.payout = { ...(draft.payout || {}) });

  document.querySelectorAll("[data-site-radius]").forEach(b => b.onclick = () => {
    geoDraft().radius = Number(b.dataset.siteRadius);
    touch({ rerender: true });
  });
  document.querySelectorAll("[data-site-density]").forEach(b => b.onclick = () => {
    geoDraft().density = b.dataset.siteDensity;
    touch({ rerender: true });
  });
  document.querySelectorAll("[data-site-fontscale]").forEach(b => b.onclick = () => {
    geoDraft().fontScale = Number(b.dataset.siteFontscale);
    touch({ rerender: true });
  });
  document.querySelectorAll("[data-site-navbar]").forEach(b => b.onclick = () => {
    geoDraft().navbar = b.dataset.siteNavbar;
    touch({ rerender: true });
  });

  const secColor = document.getElementById("siteSecondary");
  const secHex = document.getElementById("siteSecondaryHex");
  const setSecondary = hex => { geoDraft().secondary = hex; touch(); };
  if (secColor) secColor.oninput = e => {
    const hex = hexOf(e.target.value, "#8B5CF6");
    if (secHex) secHex.value = hex;
    setSecondary(hex);
  };
  if (secHex) secHex.oninput = e => {
    const raw = String(e.target.value || "").trim().toUpperCase();
    if (!/^#[0-9A-F]{6}$/.test(raw)) return;
    if (secColor) secColor.value = raw;
    setSecondary(raw);
  };

  const borderInput = document.getElementById("siteBorderIntensity");
  if (borderInput) borderInput.oninput = e => {
    const val = Math.min(30, Math.max(5, Number(e.target.value) || 10));
    geoDraft().borderIntensity = val;
    const out = document.getElementById("siteBorderIntensityOut");
    if (out) out.textContent = String(val);
    touch();
  };
  const volumeInput = document.getElementById("siteVolume");
  if (volumeInput) volumeInput.oninput = e => {
    const val = Math.min(100, Math.max(10, Number(e.target.value) || 65));
    draft.sounds = { ...(draft.sounds || {}), volume: val };
    const out = document.getElementById("siteVolumeOut");
    if (out) out.textContent = String(val);
    markSiteDirty();
    sounds.unlock();
    sounds.test("click");            // мгновенно слышно новую громкость
    previewSiteConfig(draft);
  };

  const bindExtraSwitch = (id, apply) => {
    const el = document.getElementById(id);
    if (el) el.onchange = () => { apply(el.checked); touch({ rerender: true }); };
  };
  bindExtraSwitch("siteSpotlight", v => { fxDraft().cursorSpotlight = v; });
  bindExtraSwitch("siteScanlines", v => { fxDraft().scanlines = v; });
  bindExtraSwitch("siteEasterEgg", v => { fxDraft().easterEgg = v; });
  bindExtraSwitch("siteAcademyOpen", v => { recDraft().academyOpen = v; });
  bindExtraSwitch("siteContractOpen", v => { recDraft().contractOpen = v; });
  bindExtraSwitch("siteStrictProof", v => { payDraft().strictProof = v; });
  bindExtraSwitch("sitePushToasts", v => { draft.notify = { ...(draft.notify || {}), pushToasts: v }; });
  bindExtraSwitch("siteWatermark", v => { draft.security = { ...(draft.security || {}), watermark: v }; });

  const bindExtraText = (id, apply) => {
    const el = document.getElementById(id);
    if (el) el.oninput = () => { apply(el.value); markSiteDirty(); previewSiteConfig(draft); };
  };
  bindExtraText("siteCountdownTitle", v => { draft.countdown = { ...(draft.countdown || {}), title: v }; });
  bindExtraText("siteCountdownUntil", v => { draft.countdown = { ...(draft.countdown || {}), until: siteFromLocalInput(v) }; });
  bindExtraText("sitePollQuestion", v => { draft.poll = { ...(draft.poll || {}), question: v }; });
  [0, 1, 2].forEach(i => bindExtraText(`sitePollOpt${i}`, v => {
    const opts = [...((draft.poll && draft.poll.options) || ["", "", ""])];
    opts[i] = v;
    draft.poll = { ...(draft.poll || {}), options: opts };
  }));
  bindExtraText("siteSocialLabel", v => { draft.social = { ...(draft.social || {}), label: v }; });
  bindExtraText("siteSocialUrl", v => { draft.social = { ...(draft.social || {}), url: v }; });
  bindExtraText("siteMvp", v => { draft.staff = { ...(draft.staff || {}), mvp: v }; });

  const bindExtraNum = (id, apply) => {
    const el = document.getElementById(id);
    if (el) el.oninput = () => { apply(Number(el.value) || 0); markSiteDirty(); };
  };
  bindExtraNum("siteMinLvlAcademy", v => { recDraft().minLvlAcademy = v; });
  bindExtraNum("siteMinLvlContract", v => { recDraft().minLvlContract = v; });
  bindExtraNum("siteCooldownMin", v => { recDraft().cooldownMin = v; });
  bindExtraNum("siteBaseExam", v => { payDraft().baseExam = v; });
  const multi = document.getElementById("siteMultiplier");
  if (multi) multi.onchange = () => { payDraft().multiplier = Number(multi.value) || 1; markSiteDirty(); };

  const bump = document.getElementById("siteBumpVersion");
  if (bump) bump.onclick = async () => {
    bump.disabled = true;
    try {
      const next = { ...(draft.config || {}), version: (Number(draft.config?.version) || 1) + 1 };
      const res = await dbCall({ op: "siteConfigSave", config: { ...draft, config: next } }, { timeout: 12000, retries: 0 });
      siteDraft = null;
      siteDirty = false;
      applySiteConfig(normSiteConfig(res?.config || { ...draft, config: next }));
      toast(`Конфиг обновлён у всех · v${next.version}`, "ok");
      renderView();
    } catch (ex) { toast(authErrorRu(ex), "bad"); }
    bump.disabled = false;
  };


  const save = document.getElementById("siteSave");
  if (save) save.onclick = async () => {
    const original = save.innerHTML;
    save.disabled = true;
    save.innerHTML = "⏳ Сохранение...";
    try {
      const res = await dbCall({ op: "siteConfigSave", config: draft }, { timeout: 12000, retries: 0 });
      siteDraft = null;
      siteDirty = false;
      // applySiteConfig увидит старый S.siteConfig → применит и запишет кэш (localStorage)
      applySiteConfig(normSiteConfig(res?.config || draft));
      toast("Конфигурация сайта сохранена ✅", "ok");
      renderView();
    } catch (ex) {
      toast(authErrorRu(ex), "bad");
    }
    save.disabled = false;
    save.innerHTML = original;
  };

  // Сброс ВСЕХ настроек к безопасному стандарту (с подтверждением)
  const reset = document.getElementById("siteReset");
  if (reset) reset.onclick = () => {
    openModal(`<h3>Сбросить всё к стандарту?</h3>
      <p class="modal-sub">Дизайн, фон, частицы, тикер, режим ЧС, звуки, шапка, виджет сервера и тех. работы
      вернутся к безопасным значениям по умолчанию. Действие применяется сразу для всех посетителей.</p>
      <div class="modal-actions">
        <button class="btn" type="button" data-close>Отмена</button>
        <button class="btn btn-bad" id="siteResetYes" type="button">Сбросить всё</button>
      </div>`);
    const yes = document.getElementById("siteResetYes");
    if (yes) yes.onclick = async () => {
      yes.disabled = true;
      yes.textContent = "⏳ Сброс...";
      try {
        const res = await dbCall({ op: "siteConfigSave", reset: true }, { timeout: 12000, retries: 0 });
        siteDraft = null;
        siteDirty = false;
        applySiteConfig(normSiteConfig(res?.config || SITE_DEFAULTS));
        closeModal();
        toast("Все настройки сброшены к стандарту ✅", "ok");
        renderView();
      } catch (ex) {
        toast(authErrorRu(ex), "bad");
        yes.disabled = false;
        yes.textContent = "Сбросить всё";
      }
    };
  };
}

/* ---------- Выплаты и баланс ---------- */
function viewPayroll() {
  const manage = legacyCan("manage_balance");
  const setPays = legacyCan("set_payouts");
  // Варианты берутся из поля «Тип экзамена» формы отчётов (radio/select/checkbox)
  const exField = examField();
  const options = examOptions();

  const payoutEditor = setPays ? `
  <div class="glass card" style="display:grid;gap:12px">
    <b>💰 Стоимость экзаменов</b>
    <span class="hint">${options.length
      ? `Варианты взяты из поля «${esc(exField.label || "Тип экзамена")}» формы отчётов. Сумма зачисляется инструктору на баланс автоматически при одобрении отчёта.`
      : "В форме отчётов нет поля со списком вариантов — добавьте поле «Тип экзамена» (Один из списка) и заполните варианты в конструкторе."}</span>
    ${options.map(o => `
      <label class="field"><span>${esc(o)} <em class="hint" style="font-style:normal">· сумма в $</em></span>
        <input type="number" data-pay="${esc(o)}" value="${Number(S.payouts[o]) || 0}" min="0" step="100" placeholder="Сумма в $"></label>`).join("")}
    ${options.length ? `<button class="btn btn-primary shine" id="savePayouts">Сохранить выплаты</button>` : ""}
  </div>` : "";

  const balancesBlock = manage ? `
  <div class="glass table-wrap cardify">
    <table>
      <thead><tr><th>Сотрудник</th><th>Баланс</th><th></th></tr></thead>
      <tbody>
        ${S.users.filter(u => u.role !== "developer").map(u => `<tr>
          <td data-l="Сотрудник">${profileCardHtml(nickOf(u), posBadge(u))}</td>
          <td data-l="Баланс" style="font-weight:800;color:${balanceOf(u.id) < 0 ? "var(--bad)" : "var(--ok)"}">${fmtMoney(balanceOf(u.id))}</td>
          <td><button class="btn btn-sm btn-bad" data-deduct="${u.id}">Списать</button></td>
        </tr>`).join("")}
      </tbody>
    </table>
  </div>` : `
  <div class="glass stat" style="justify-items:center;text-align:center;padding:26px">
    <span class="ico">💰</span><b>${fmtMoney(balanceOf(myId()))}</b><span>Ваш баланс</span>
  </div>`;

  const hist = (manage ? S.history : S.history.filter(h => h.userId === myId())).slice(0, 15);
  const histRows = hist.map(h => `
    <tr>
      <td data-l="Дата">${fmt(h.at)}</td>
      ${manage ? `<td data-l="Сотрудник">${esc(h.userName || "—")}</td>` : ""}
      <td data-l="Сумма" style="font-weight:800;color:${h.amount >= 0 ? "var(--ok)" : "var(--bad)"}">${h.amount >= 0 ? "+" : ""}${fmtMoney(h.amount)}</td>
      <td data-l="Основание">${esc(h.reason || (h.type === "accrual" ? "Одобрен отчёт" : "Списание"))}<span class="sub">кем: ${esc(h.by)}</span></td>
    </tr>`).join("");

  return `
  <div class="page-head"><h2 class="grad-text">💰 Выплаты</h2></div>
  <div class="grid grid-2" style="align-items:start">
    <div class="grid">
      ${payoutEditor}
      ${balancesBlock}
    </div>
    <div class="glass table-wrap cardify">
      ${hist.length ? `<table>
        <thead><tr><th>Дата</th>${manage ? "<th>Сотрудник</th>" : ""}<th>Сумма</th><th>Основание</th></tr></thead>
        <tbody>${histRows}</tbody></table>` : `<div class="empty">Операций пока нет 💫</div>`}
    </div>
  </div>`;
}

function bindPayroll() {
  const saveBtn = document.getElementById("savePayouts");
  if (saveBtn) saveBtn.onclick = async () => {
    const values = {};
    document.querySelectorAll("[data-pay]").forEach(i => { values[i.dataset.pay] = Math.max(0, +i.value || 0); });
    saveBtn.disabled = true;
    saveBtn.textContent = "⏳ Сохранение...";
    try {
      await dbCall({ op: "set", col: "payouts", id: "current", data: { values }, merge: true });
      S.payouts = { ...S.payouts, ...values };
      toast("Стоимость экзаменов обновлена ✅", "ok");
    } catch (ex) { toast(authErrorRu(ex), "bad"); }
    saveBtn.disabled = false;
    saveBtn.textContent = "Сохранить выплаты";
  };
  document.querySelectorAll("[data-deduct]").forEach(b => b.onclick = () => openDeduct(b.dataset.deduct));
}

function openDeduct(userId) {
  const u = S.users.find(x => x.id === userId);
  if (!u) return;
  openModal(`
    <h3>Списание с баланса</h3>
    <div class="modal-sub modal-meta">
      ${modalAuthorHtml(nickOf(u), posBadge(u))}
      <span class="mm-sep" aria-hidden="true"></span>
      <span class="mm-date">баланс: <b style="color:${balanceOf(u.id) < 0 ? "var(--bad)" : "var(--ok)"}">${fmtMoney(balanceOf(u.id))}</b></span>
    </div>
    <div class="review-box">
      <label class="field"><span>Сумма ($)</span><input type="number" id="deductAmount" min="1" step="100" placeholder="например, 5000"></label>
      <label class="field"><span>Причина (обязательно)</span><textarea id="deductReason" placeholder="Например: выплачено в игре"></textarea></label>
    </div>
    <div class="modal-actions">
      <button class="btn btn-ghost" data-close>Отмена</button>
      <button class="btn btn-bad" id="doDeduct">Списать</button>
    </div>`);
  document.getElementById("doDeduct").onclick = async () => {
    const amount = Math.floor(+document.getElementById("deductAmount").value || 0);
    const reason = document.getElementById("deductReason").value.trim();
    if (amount <= 0) { toast("Укажите сумму больше нуля", "bad"); return; }
    if (!reason) { toast("Укажите причину списания", "bad"); return; }
    const btn = document.getElementById("doDeduct");
    btn.disabled = true;
    btn.textContent = "⏳ Списание...";
    try {
      // Списание выполняет сервер: правка баланса + запись в журнал одним вызовом
      await dbCall({ op: "deduct", userId: u.id, userName: u.name, amount, reason });
      await refetchReports(); // свежие балансы/журнал подтянут и цикл синхронизации
      pollNow({ force: true });
      closeModal();
      toast(`Списано ${fmtMoney(amount)} — ${u.name}`, "bad");
    } catch (ex) { toast(authErrorRu(ex), "bad"); }
    btn.disabled = false;
    btn.textContent = "Списать";
  };
}
/* ---------- LSPD OS Console: встроенный веб-терминал PTD ---------- */
const OSC_COMMANDS = [
  "help", "clear", "me", "info", "roster", "check", "set",
  "warn", "unwarn", "reprimand", "unreprimand", "logs", "delreport", "delapp",
];
const osc = { open: false, hist: [], idx: 0, busy: false, expanded: false, greeted: false };

function oscEls() {
  return {
    panel: document.getElementById("osConsole"),
    body: document.getElementById("oscBody"),
    form: document.getElementById("oscForm"),
    input: document.getElementById("oscInput"),
    title: document.getElementById("oscTitle"),
    prompt: document.getElementById("oscPrompt"),
  };
}

/* Строка заголовка: PS LSPD-OS:\PTD\{Nick}> */
function oscPromptText() {
  const nick = nickOf(S.profile) || "guest";
  return `PS LSPD-OS:\\PTD\\${nick}>`;
}

/* Вывод строки: cmd — команда, ok — успех, err — ошибка/отказ, accent/muted — системное */
function oscAppend(text, kind = "muted") {
  const { body } = oscEls();
  if (!body) return;
  const row = document.createElement("div");
  row.className = "osc-line osc-" + (kind || "muted");
  row.textContent = String(text ?? "");
  body.appendChild(row);
  while (body.childElementCount > 800) body.removeChild(body.firstElementChild);
  body.scrollTop = body.scrollHeight;
}

function oscClear() {
  const { body } = oscEls();
  if (body) body.innerHTML = "";
}

function oscOpen() {
  const { panel, title, prompt, input } = oscEls();
  if (!panel || !S.inApp) return;
  panel.hidden = false;
  panel.classList.add("is-open");
  document.documentElement.classList.add("osc-open");
  const line = oscPromptText();
  if (title) title.textContent = line;
  if (prompt) prompt.textContent = line.slice(0, line.length - 1) + ">";
  const termBtn = document.getElementById("termBtn");
  if (termBtn) termBtn.setAttribute("aria-expanded", "true");
  if (!osc.greeted) {
    osc.greeted = true;
    oscAppend("LSPD OS Console · оболочка PTD", "accent");
    oscAppend("help — список команд · Tab — автодополнение · ↑/↓ — история · Esc — закрыть", "muted");
  }
  osc.open = true;
  if (input) { input.value = ""; input.focus({ preventScroll: true }); }
}

function oscClose() {
  const { panel } = oscEls();
  if (!panel) return;
  panel.classList.remove("is-open");
  panel.hidden = true;
  document.documentElement.classList.remove("osc-open");
  osc.open = false;
  const termBtn = document.getElementById("termBtn");
  if (termBtn) { termBtn.setAttribute("aria-expanded", "false"); termBtn.focus({ preventScroll: true }); }
}

function oscToggle() {
  if (osc.open) oscClose(); else oscOpen();
}

/* Выполнение команды: разбор и проверка прав — на сервере (op terminal) */
async function oscRun(raw) {
  const cmd = String(raw || "").trim();
  if (!cmd) return;
  const { input } = oscEls();
  oscAppend(oscPromptText() + " " + cmd, "cmd");
  osc.hist.push(cmd);
  if (osc.hist.length > 100) osc.hist.shift();
  osc.idx = osc.hist.length;
  if (/^clear$/i.test(cmd)) { oscClear(); return; }
  osc.busy = true;
  if (input) input.disabled = true;
  try {
    const res = await dbCall({ op: "terminal", cmd }, { timeout: 15000, retries: 0 });
    if (res?.clear) oscClear();
    const lines = Array.isArray(res?.lines) ? res.lines : [];
    for (const line of lines) oscAppend(line?.t ?? "", line?.k || "muted");
    if (!lines.length) oscAppend("(пустой ответ)", "muted");
    if (res?.user) {
      const local = S.users.find(x => x.id === res.user.id);
      if (local) Object.assign(local, res.user);
      updateUsersTable();
      if (S.view === "roster") loadRoster(true);
    }
    if (res?.refresh) pollNow({ force: true }); // счётчики сайта обновятся фоном
  } catch (ex) {
    oscAppend(authErrorRu(ex), "err");
  }
  osc.busy = false;
  if (input) { input.disabled = false; input.value = ""; input.focus({ preventScroll: true }); }
}

/* Tab — автодополнение команды, ↑/↓ — история */
function oscOnKey(e) {
  const { input } = oscEls();
  if (!input) return;
  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    if (!osc.hist.length) return;
    e.preventDefault();
    osc.idx = e.key === "ArrowUp"
      ? Math.max(0, osc.idx - 1)
      : Math.min(osc.hist.length, osc.idx + 1);
    input.value = osc.hist[osc.idx] || "";
    input.setSelectionRange(input.value.length, input.value.length);
    return;
  }
  if (e.key === "Tab") {
    e.preventDefault();
    const parts = input.value.split(/\s+/);
    const token = (parts[0] || "").toLowerCase();
    const hits = OSC_COMMANDS.filter(c => c.startsWith(token));
    if (!hits.length) return;
    if (hits.length === 1) {
      parts[0] = hits[0];
      input.value = parts.join(" ").trim() + " ";
      input.setSelectionRange(input.value.length, input.value.length);
    } else {
      oscAppend(hits.join("  "), "accent");
    }
  }
}

function initConsole() {
  const termBtn = document.getElementById("termBtn");
  if (termBtn) termBtn.onclick = () => oscToggle();
  const closeBtn = document.getElementById("oscClose");
  if (closeBtn) closeBtn.onclick = () => oscClose();
  const pinBtn = document.getElementById("oscPin");
  if (pinBtn) pinBtn.onclick = () => {
    const { panel } = oscEls();
    if (!panel) return;
    osc.expanded = !osc.expanded;
    panel.classList.toggle("is-expanded", osc.expanded);
    pinBtn.textContent = osc.expanded ? "▣" : "▢";
  };
  const form = document.getElementById("oscForm");
  if (form) form.addEventListener("submit", e => {
    e.preventDefault();
    oscRun(document.getElementById("oscInput")?.value);
  });
  const input = document.getElementById("oscInput");
  if (input) input.addEventListener("keydown", oscOnKey);

  /* Горячие клавиши: ` (ё) — открыть/закрыть, Esc — закрыть */
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && osc.open) { e.preventDefault(); oscClose(); return; }
    if (e.key !== "`" && e.key !== "ё" && e.key !== "Ё") return;
    if (e.ctrlKey || e.altKey || e.metaKey || !S.inApp) return;
    const el = document.activeElement;
    const typing = !!el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable === true);
    if (typing) return;
    e.preventDefault();
    oscToggle();
  });
}

/* ---------- Инициализация ---------- */
// Конфигуратор сайта: берём уже применённый bootstrap-конфиг (SSR/кэш),
// подписываемся на фоновые обновления и снимаем анти-мерцающий экран.
/* Форма входа инициализируется ПЕРВОЙ: даже если любой из блоков ниже
   упадёт, кнопка «Войти →» продолжит работать. */
try { initAuth(); } catch (error) { console.error("[boot] initAuth:", error); }
try { initConsole(); } catch (error) { console.error("[boot] initConsole:", error); }

try {
  applySiteConfig(S.siteConfig, { rerender: false });
} catch (error) {
  console.error("[site_config] применение дефолтов:", error);
  S.siteConfig = normSiteConfig(SITE_DEFAULTS);
}
if (typeof window !== "undefined" && window.LSPD_SITE && window.LSPD_SITE.subscribe) {
  window.LSPD_SITE.subscribe(cfg => {
    try { applySiteConfig(cfg); } catch (error) { console.error("[site_config] подписка:", error); }
  });
}
loadSiteConfig();
if (typeof window !== "undefined" && window.LSPD_SITE && window.LSPD_SITE.hydrate) {
  window.LSPD_SITE.hydrate();
}

/* UI Sound FX: контекст AudioContext создаём по первому жесту пользователя,
   клик по кнопкам озвучиваем делигированием (без внешних mp3-файлов). */
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("pointerdown", () => sounds.unlock(), { once: true });
  document.addEventListener("click", e => {
    const target = e.target && typeof e.target.closest === "function"
      ? e.target.closest("button, .btn, .tab, .nav-btn, .nav-menu-item, [data-view], a.lspd-os-btn")
      : null;
    if (target) sounds.click();
  }, true);
}

initSparkles();
initAuth();
bindUserPill(); // капсула профиля в шапке: клик, клик вне, Escape
bindNotifications(); // колокольчик уведомлений: клик, «Прочитать все», клик вне, Escape
/* Удаление записей (Developer / Curator of PTD) — делегирование по всей странице */
document.addEventListener("click", e => {
  const target = e.target && typeof e.target.closest === "function" ? e.target : null;
  if (!target) return;
  const rep = target.closest("[data-del-r]");
  if (rep) { e.stopPropagation(); deleteRecord("reports", rep.dataset.delR); return; }
  const app = target.closest("[data-del-a]");
  if (app) { e.stopPropagation(); deleteRecord("applications", app.dataset.delA, app.dataset.delKind || ""); return; }
  const vote = target.closest("[data-poll-vote]");
  if (vote) { e.stopPropagation(); pollVote(Number(vote.dataset.pollVote)); return; }
  const payMark = target.closest("[data-pay-mark]");
  if (payMark) {
    e.stopPropagation();
    const userId = payMark.dataset.payMark;
    if (!confirm("Подтвердить выплату «Выдано в игре»?")) return;
    dbCall({ op: "payoutMark", userId }, { timeout: 12000, retries: 0 })
      .then(res => {
        S.reports = (S.reports || []).map(r => (r.instructorId === userId && r.status === "approved" ? { ...r, paidOut: true } : r));
        toast(`Выплата подтверждена · ${fmtMoney(Number(res?.sum) || 0)}`, "ok");
        if (S.view === "reports") renderView();
      })
      .catch(ex => toast(authErrorRu(ex), "bad"));
    return;
  }
  const fbMark = target.closest("[data-fb-mark]");
  if (fbMark) {
    e.stopPropagation();
    const id = fbMark.dataset.fbMark;
    const status = fbMark.dataset.fbStatus || "reviewed";
    dbCall({ op: "feedbackMark", id, status }, { timeout: 10000, retries: 0 })
      .then(() => {
        S.feedback = (S.feedback || []).map(r => (r.id === id ? { ...r, status } : r));
        if (S.view === "feedback") renderView();
      })
      .catch(ex => toast(authErrorRu(ex), "bad"));
    return;
  }
  const fbDel = target.closest("[data-fb-del]");
  if (fbDel) {
    e.stopPropagation();
    if (!confirm("Удалить обращение навсегда?")) return;
    dbCall({ op: "feedbackDelete", id: fbDel.dataset.fbDel }, { timeout: 10000, retries: 0 })
      .then(() => {
        S.feedback = (S.feedback || []).filter(r => r.id !== fbDel.dataset.fbDel);
        if (S.view === "feedback") renderView();
        toast("Обращение удалено", "ok");
      })
      .catch(ex => toast(authErrorRu(ex), "bad"));
  }
}, true);
// Мобильная навигация: бургер и закрытие по клику на затемнение
document.getElementById("btnBurger").onclick = toggleMobileNav;
document.getElementById("drawerOverlay").onclick = closeMobileNav;

/* Моментальный вход: сессия уже прочитана синхронно при инициализации состояния,
   поэтому при сохранённой сессии дашборд показывается с первого же кадра —
   экран авторизации полностью пропускается, поверх висит оверлей подключения. */
if (S.sessionId) {
  S.inApp = true;
  S.sessionReady = true;
  S.authGraceUntil = Date.now() + AUTH_GRACE_MS; // первые секунды не выкидываем из системы
  document.getElementById("authScreen").classList.add("hidden");
  document.getElementById("appScreen").classList.remove("hidden");
  document.getElementById("btnLogout").onclick = doLogout;
  /* Каркас рисуем сразу (без ожидания Supabase): навигация уточнится после sessionCheck */
  try { renderNav(); } catch (error) { console.error("[boot] renderNav:", error); }
  showBootOverlay();
  /* Сначала подтверждаем сессию по бессрочному токену,
     затем запускаем опрос данных. */
  sessionCheck()
    .then(ok => { if (ok) enterApp(); })
    .finally(() => startPolling({ delay: 200 }));
}





