"use strict";

/* ============ LSPD Center — данные через серверный REST /api/db (Vercel) ============ */
/* Firebase SDK в браузере больше НЕ используется: ни один запрос не уходит напрямую
   на *.googleapis.com / *.firebaseio.com — клиент общается только с нашим сервером
   Vercel (api/db.js — Firestore REST + проверка прав, api/logs.js — логи). */

import { firebaseConfig } from "./firebase-config.js";

const SESSION_KEY = "lspd_session_v2";

/* ---------- База API (относительно домена Vercel / абсолютная с github.io) ---------- */
const vercelBase = String(firebaseConfig?.vercelApiBase || "").trim().replace(/\/+$/, "");
const onVercel = typeof location !== "undefined" && location.origin === vercelBase;
const apiBase = () => onVercel ? "" : vercelBase;
const DB_URL = apiBase() + "/api/db";
const LOGS_URL = apiBase() + "/api/logs"; // Vercel Edge-функция api/logs.js — основной путь
const LOGS_FALLBACK_URL = String(firebaseConfig?.proxyFallbackUrl || "").trim().replace(/\/+$/, "")
  ? String(firebaseConfig.proxyFallbackUrl).trim().replace(/\/+$/, "") + "/" : ""; // запасной workers.dev

/* ---------- Слой данных: /api/db (таймаут 8 с, до 2 авто-ретраев) ---------- */
/* Анонимная сессия Firebase поддерживается СЕРВЕРОМ (Firebase Auth REST):
   клиент хранит и передаёт idToken/refreshToken/localId (lspd_auth_v1),
   сервер обновляет токен при истечении и сам пишет uids/{localId} → userId. */
const AUTH_KEY = "lspd_auth_v1";
const loadAuth = () => { try { return JSON.parse(localStorage.getItem(AUTH_KEY) || "null") || null; } catch { return null; } };
const saveAuth = a => { try { a ? localStorage.setItem(AUTH_KEY, JSON.stringify(a)) : localStorage.removeItem(AUTH_KEY); } catch { } };
const sleepMs = ms => new Promise(r => setTimeout(r, ms));

async function dbCall(body, { timeout = 8000, retries = 2 } = {}) {
  let last = null;
  for (let i = 0; i <= retries; i++) {
    try {
      const resp = await Promise.race([
        fetch(DB_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...body, auth: loadAuth() }),
        }),
        new Promise((_, rej) => setTimeout(() =>
          rej(Object.assign(new Error("Сервер долго отвечает."), { code: "deadline-exceeded" })), timeout)),
      ]);
      if ([502, 503, 504].includes(resp.status) && i < retries) { await sleepMs(700); continue; }
      const json = await resp.json().catch(() => ({ ok: false, code: "internal", message: "Некорректный ответ сервера" }));
      if (json.auth) saveAuth(json.auth); // сервер мог обновить токен сессии
      if (!json.ok) throw Object.assign(new Error(json.message || "Ошибка базы"), { code: json.code || "internal" });
      return json.data;
    } catch (e) {
      last = e;
      const c = String(e?.code || "");
      const retryable = ["network-request-failed", "unavailable", "internal", "resource-exhausted"].includes(c)
        || e instanceof TypeError; // таймаут и права — не ретраим, отдаём пользователю
      if (retryable && i < retries) { await sleepMs(700); continue; }
      throw e;
    }
  }
  throw last;
}

const PERMS = [
  { key: "approve",            label: "Одобрение / отклонение отчётов" },
  { key: "edit_reports",       label: "Редактирование отчётов" },
  { key: "create_instructors", label: "Создание аккаунтов инструкторов" },
  { key: "build_forms",        label: "Конструктор форм" },
  { key: "set_payouts",        label: "Настройка выплат за экзамены" },
  { key: "manage_balance",     label: "Списание с баланса сотрудников" },
];

const FIELD_TYPES = [
  { v: "text",     label: "Короткий ответ" },
  { v: "textarea", label: "Развёрнутый ответ" },
  { v: "radio",    label: "Один из списка" },
  { v: "checkbox", label: "Несколько из списка" },
  { v: "select",   label: "Выпадающий список" },
  { v: "number",   label: "Число" },
];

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

/* ---------- Состояние (зеркало Firestore) ---------- */
const S = {
  profile: null,   // документ users/{id} текущего пользователя
  sessionId: localStorage.getItem(SESSION_KEY) || null, // читается синхронно при инициализации — мгновенный вход без мелькания логина
  users: [], form: null, payouts: {}, reports: [], balances: {}, history: [],
  reportsLoaded: false, // список отчётов получен с сервера (до этого на дашборде — кеш-зеркало)
  academy: [],          // заявки в Полицейскую Академию (только для руководства/разработчика)
  integrations: {},
  ptd: { rows: [], status: "idle", error: null, loadedAt: 0, q: "", rankSel: "" }, // состав PTD (кэш Google Таблицы)
  logs: { rows: [], status: "idle", error: null, loadedAt: 0, page: 1, q: "", typeSel: "" }, // живой журнал LSPD
  view: "dash", inApp: false,
};

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36));
const fmt = ts => ts ? new Date(ts).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtMoney = n => (n < 0 ? "−" : "") + Math.abs(n || 0).toLocaleString("ru-RU") + " $";

const can = p => !!(S.profile && (S.profile.role === "developer" || S.profile.perms?.[p]));
const isDev = () => S.profile?.role === "developer";
const myId = () => S.profile?.id;
const isInst = () => S.profile?.role === "instructor";
const examField = () => (S.form?.fields || []).find(f => f.type === "radio") || null;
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
  const n = window.innerWidth < 760 ? 18 : 42;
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

  form.onsubmit = async e => {
    e.preventDefault();
    err.hidden = true;
    const original = submit.innerHTML;
    submit.disabled = true;
    submit.innerHTML = "⏳ Вход...";
    try {
      // Сброс зависших/битых старых сессий перед ручным входом
      localStorage.removeItem(SESSION_KEY);
      S.sessionId = null;
      S.profile = null;
      // Мобильные клавиатуры часто добавляют пробел после автоподстановки — обрезаем
      const login = document.getElementById("loginLogin").value.trim();
      const pass = document.getElementById("loginPass").value.trim();
      // Этап 1: подключение (на кнопке видно, если застряло)
      submit.innerHTML = "🔌 Подключение...";
      // Этап 2: сервер сам ищет пользователя, сверяет хэш и связывает сессию с профилем
      submit.innerHTML = "🔎 Проверка данных...";
      const profile = await dbCall({ op: "login", login, pass }, { timeout: 8000 });
      if (!profile) throw Object.assign(new Error("Неверный логин или пароль."), { code: "WRONG_CREDS" });
      // Сессия записывается гарантированно и синхронно — мгновенный вход в кабинет
      localStorage.setItem(SESSION_KEY, profile.id);
      S.sessionId = profile.id;
      S.profile = profile;
      toast(`Добро пожаловать, ${profile.name}!`, "ok");
      enterApp();
      startPolling();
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
   с сервера уже готовыми русскими сообщениями (api/db.js) ---------- */

function doLogout() {
  stopPolling(); // опрос сервера прежнего пользователя останавливаем
  saveAuth(null); // анонимная сессия Firebase (токены) больше не нужна
  appRendered = false; // следующий вход перерисует интерфейс с нуля
  S.sessionId = null;
  S.profile = null;
  S.reports = [];
  S.academy = [];
  S.reportsLoaded = false;
  S.view = "dash"; // экран входа живёт по адресу /ptd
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
  // Страхующий таймаут: оверлей в любом случае снимется через 4.5с и не заблокирует интерфейс
  bootTimer = setTimeout(() => {
    bootTimer = null;
    if (!S.profile) showAuth(); // сессия так и не подтвердилась — возвращаем экран входа
    hideBootOverlay();
  }, 4500);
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
  document.getElementById("uiUserName").textContent = S.profile.name;
  document.getElementById("uiUserRole").textContent = S.profile.rank;
  document.getElementById("uiUserAvatar").textContent = S.profile.name.trim().charAt(0).toUpperCase();
  if (!appRendered) {
    appRendered = true; // полный рендер интерфейса — один раз за вход
    renderNav();
    renderView();
    refetchReports(); // загрузка отчётов под новые права (профиль уже известен)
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
const isFormView = () => ["fill", "users", "builder", "payroll"].includes(S.view);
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

/* ---------- Опрос сервера /api/db вместо onSnapshot ---------- */
/* WebChannel-соединения Firebase SDK часто зависали на мобильном интернете и VPN.
   Теперь данные — обычные fetch с таймаутом и ретраями, обновление — циклический
   опрос каждые 6 секунд (всегда свежий срез с сервера, без живых соединений). */
let pollTimer = null, pollBusy = false;
const POLL_MS = 6000;

const applyUsers = users => {
  S.users = Array.isArray(users) ? users : [];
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
      if (document.getElementById("uiUserName").textContent !== me.name) {
        document.getElementById("uiUserName").textContent = me.name;
        document.getElementById("uiUserRole").textContent = me.rank;
        document.getElementById("uiUserAvatar").textContent = me.name.trim().charAt(0).toUpperCase();
      }
      if (S.view === "users") updateUsersTable(); // фоновый список сотрудников справа
      return;
    } else if (S.profile || S.inApp) {
      // Сессия есть, но профиль не найден (аккаунт удалён разработчиком)
      toast("Ваш аккаунт был удалён", "bad");
      doLogout();
      return;
    }
  }
};

const applyMeta = async () => {
  const [form, payouts, integrations] = await Promise.all([
    dbCall({ op: "get", col: "form", id: "current" }),
    dbCall({ op: "get", col: "payouts", id: "current" }),
    dbCall({ op: "get", col: "integrations", id: "current" }),
  ]);
  S.form = form || null;
  S.payouts = payouts?.values || {};
  S.integrations = integrations || {};
  if (!S.form && isDev()) {
    // Формы нет — разработчик создаёт дефолтную (права проверяет сервер)
    dbCall({ op: "set", col: "form", id: "current", data: defaultForm() })
      .catch(e => console.error("Не удалось создать форму по умолчанию:", e));
  }
};

async function pollNow() {
  if (!S.inApp || pollBusy) return;
  pollBusy = true;
  try {
    const [users, balances, history] = await Promise.all([
      dbCall({ op: "list", col: "users" }),
      dbCall({ op: "list", col: "balances" }),
      dbCall({ op: "list", col: "history", limit: 200, sort: { field: "at", desc: true } }),
    ]);
    applyUsers(users);
    if (!S.inApp) return; // вышли из аккаунта во время опроса
    S.balances = {};
    (Array.isArray(balances) ? balances : []).forEach(b => { S.balances[b.id] = b.amount || 0; });
    S.history = Array.isArray(history) ? history : [];
    // Отчёты — отдельным запросом: сбой выборки не должен обнулять весь кабинет.
    // Раньше отчёты шли в общем Promise.all вместе с users/balances/history:
    // одна ошибка (например, отказ правил на фильтр instructorId) валила весь опрос,
    // applyReports() не вызывался и у инструктора оставался пустой список.
    try {
      applyReports(await dbCall({ op: "list", col: "reports", sort: { field: "submittedAt", desc: true } }));
    } catch (ex) {
      console.error("Ошибка загрузки отчётов:", ex?.code || ex?.message || ex);
      S.reportsLoaded = true; // не залипаем в состоянии «загрузка / по кешу»
      if (ex?.code === "unauthenticated") { toast("Сессия истекла. Войдите заново.", "bad"); doLogout(); return; }
    }
    await applyMeta();
    // Заявки в Академию подтягиваем только тем, кому доступна вкладка
    if (can("approve")) {
      try { S.academy = await dbCall({ op: "academyList" }); } catch (e) { console.error("Заявки Академии:", e?.message || e); }
    }
    if (S.view === "users") updateUsersTable(); // фоновый список справа, форму не трогаем
    safeRenderView(); // полный рендер — только если пользователь не в форме/вводе
  } catch (ex) {
    console.error("Ошибка опроса сервера:", ex?.code || ex?.message || ex);
    // Потеря сессии (токены/привязка uids) — возвращаем пользователя на экран входа
    if (ex?.code === "unauthenticated") { toast("Сессия истекла. Войдите заново.", "bad"); doLogout(); }
  } finally {
    pollBusy = false;
  }
}

function startPolling() {
  if (pollTimer) return;
  pollNow();
  pollTimer = setInterval(pollNow, POLL_MS);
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
const VIEWS_URL = ["dash", "reports", "fill", "payroll", "staff", "logs", "cadets", "builder", "users", "academy"];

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
  S.view = view;
  window.scrollTo({ top: 0 });
  syncUrl();
  renderNav();
  renderView();
}
window.addEventListener("popstate", () => {
  if (!S.inApp) return;
  S.view = viewFromUrl();
  renderNav();
  renderView();
});

/* ---------- Навигация ---------- */
function navTabs() {
  const tabs = [{ id: "dash", label: "📊 Обзор" }];
  tabs.push({ id: "reports", label: "🗂 Отчёты" });
  tabs.push({ id: "fill", label: "📝 Отправить" });
  tabs.push({ id: "payroll", label: "💰 Выплаты" });
  tabs.push({ id: "staff", label: "🛡 Состав PTD" });
  tabs.push({ id: "logs", label: "📜 Логи LSPD" });
  if (can("approve")) tabs.push({ id: "academy", label: "🎓 Заявки в Академию" });
  if (can("approve")) tabs.push({ id: "cadets", label: "🎓 Кадеты" });
  if (can("build_forms")) tabs.push({ id: "builder", label: "🧩 Конструктор" });
  // Панель доступов недоступна роли «инструктор», даже если галочка была выдана
  if (can("create_instructors") && !isInst()) tabs.push({ id: "users", label: "👥 Пользователи" });
  return tabs;
}

function renderNav() {
  const tabs = navTabs();
  const nav = document.getElementById("navTabs");
  nav.innerHTML = tabs.map(t => `<button class="tab ${t.id === S.view ? "active" : ""}" data-view="${t.id}">${t.label}</button>`).join("");
  const onTab = b => go(b.dataset.view);
  nav.querySelectorAll(".tab").forEach(b => b.onclick = () => onTab(b));

  // Мобильное меню (плитки в выдвижной панели) — рендерим тот же список вкладок
  const mnav = document.getElementById("mobileNav");
  if (mnav) {
    mnav.innerHTML = tabs.map(t =>
      `<button class="m-tile ${t.id === S.view ? "active" : ""}" data-view="${t.id}">${t.label}</button>`).join("");
    mnav.querySelectorAll(".m-tile").forEach(b => b.onclick = () => { closeMobileNav(); onTab(b); });
  }
}

/* ---------- Мобильная навигация (бургер / выдвижная панель) ---------- */
function toggleMobileNav() {
  const d = document.getElementById("mobileNav");
  const ov = document.getElementById("drawerOverlay");
  if (!d) return;
  const open = d.classList.toggle("open");
  if (ov) ov.classList.toggle("show", open);
  const burger = document.getElementById("btnBurger");
  if (burger) burger.textContent = open ? "✕" : "☰";
}

function closeMobileNav() {
  document.getElementById("mobileNav")?.classList.remove("open");
  document.getElementById("drawerOverlay")?.classList.remove("show");
  const burger = document.getElementById("btnBurger");
  if (burger) burger.textContent = "☰";
}

function renderView() {
  if (!S.inApp) return;
  const v = document.getElementById("views");
  v.className = "content view-anim";
  if (S.view === "dash")     { v.innerHTML = viewDash(); bindDash(); }
  if (S.view === "reports")  { v.innerHTML = viewReports(); bindReports(); }
  if (S.view === "fill")     { v.innerHTML = viewFill(); bindFill(); }
  if (S.view === "payroll")  { v.innerHTML = viewPayroll(); bindPayroll(); }
  if (S.view === "cadets")   v.innerHTML = viewCadets();
  if (S.view === "staff")    { v.innerHTML = viewPtd(); bindPtd(); }
  if (S.view === "logs")     { v.innerHTML = viewLogs(); bindLogs(); }
  if (S.view === "builder")  { v.innerHTML = viewBuilder(); bindBuilder(); }
  if (S.view === "users")    { v.innerHTML = viewUsers(); bindUsers(); }
  if (S.view === "academy")  { v.innerHTML = viewAcademy(); bindAcademy(); }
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
  if (can("approve")) return S.reports;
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

function viewDash() {
  const s = reportStats();
  const scope = can("approve") ? "Все отчёты системы" : "Ваши отчёты";
  return `
  <div class="page-head">
    <h2 class="grad-text">Привет, ${esc(S.profile.name)}! 👋</h2>
    <span class="chip rank">${esc(S.profile.rank)}</span>
  </div>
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
      ${can("build_forms") ? `<button class="btn" data-go="builder">🧩 Конструктор</button>` : ""}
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
      <td data-l="Инструктор">${esc(inst ? inst.name : r.instructorName || "—")}<span class="sub">${esc(inst ? inst.rank : "")}</span></td>
      <td data-l="Курсант">${esc(firstVal.length > 24 ? firstVal.slice(0, 24) + "…" : firstVal)}</td>
      <td data-l="Статус">${statusChip(r.status)}</td>
      <td><div class="fb-toolbar">
        <button class="btn btn-sm" data-view-r="${r.id}">Просмотр</button>
        ${can("edit_reports") && !(isMyReport(r) && isInst()) ? `<button class="btn btn-sm" data-edit-r="${r.id}">✏️</button>` : ""}
        ${can("approve") && r.status === "pending" && !(isMyReport(r) && isInst()) ? `
          <button class="btn btn-sm btn-ok" data-approve-r="${r.id}">Одобрить</button>
          <button class="btn btn-sm btn-bad" data-reject-r="${r.id}">Отклонить</button>` : ""}
      </div></td>
    </tr>`;
  }).join("");

  const filters = [["all", "Все"], ["pending", "На рассмотрении"], ["approved", "Одобрены"], ["rejected", "Отклонены"]]
    .map(([k, l]) => `<button class="tab ${filter === k ? "active" : ""}" data-f="${k}">${l}</button>`).join("");

  return `
  <div class="page-head"><h2 class="grad-text">${can("approve") ? "Все отчёты" : "Мои отчёты"}</h2></div>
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
  const editable = editMode && can("edit_reports");
  const review = (approveMode || rejectMode) && can("approve");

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
  const paid = approveMode && ex ? (S.payouts[r.answers?.[ex.id]] || 0) : 0;

  openModal(`
    <h3>${title}</h3>
    <div class="modal-sub">#${r.id.slice(0, 5).toUpperCase()} · ${esc(inst ? inst.name + " · " + inst.rank : r.instructorName || "")} · ${fmt(r.submittedAt)} ${statusChip(r.status)}</div>
    <div class="qa" id="reviewAnswers">${qa}</div>
    ${approveMode && paid > 0 ? `<div class="hint" style="margin-top:10px">💡 При одобрении инструктору будет зачислено <b style="color:var(--ok)">${fmtMoney(paid)}</b></div>` : ""}
    ${review ? `<div class="review-box" style="margin-top:14px">
        <label class="field"><span>Комментарий ${rejectMode ? "(обязателен при отклонении)" : "(необязательно)"}</span>
        <textarea id="reviewComment" placeholder="Ваш комментарий…">${esc(r.comment || "")}</textarea></label>
      </div>` : (r.comment && r.status !== "pending" ? `<div class="review-box" style="margin-top:14px">
        <label class="field"><span>Комментарий проверяющего</span><textarea disabled>${esc(r.comment)}</textarea></label></div>` : "")}
    <div class="modal-actions">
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

  const doBtn = document.getElementById("doReview");
  if (doBtn) doBtn.onclick = async () => {
    const comment = document.getElementById("reviewComment").value.trim();
    if (rejectMode && !comment) { toast("Укажите причину отклонения", "bad"); return; }
    doBtn.disabled = true;
    doBtn.textContent = "⏳ Сохранение...";
    try {
      // Одобрение/отклонение выполняет сервер (api/db.js): проверка прав, статус,
      // комментарий и зачисление выплаты — одним вызовом
      await dbCall({ op: "review", id: r.id, approve: !rejectMode, comment, paid });
      refetchReports();
      if (rejectMode) toast("Отчёт отклонён", "bad");
      else toast(`Отчёт одобрен ✅${paid > 0 ? ` · зачислено +${fmtMoney(paid)}` : ""}`, "ok");
      closeModal();
    } catch (ex) { doBtn.disabled = false; doBtn.textContent = rejectMode ? "Отклонить" : "Одобрить"; toast(authErrorRu(ex), "bad"); }
  };
}

/* ---------- Конструктор форм (как в Google Forms) ---------- */
let draft = null;

function viewBuilder() {
  if (!S.form && !isDev()) return `<div class="page-head"><h2 class="grad-text">🧩 Конструктор форм</h2></div>` + noForm();
  if (!draft) {
    const src = S.form || defaultForm();
    draft = JSON.parse(JSON.stringify(src));
    delete draft.id;
  }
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
    ${["radio", "checkbox", "select"].includes(fl.type) ? `
      <div class="grid" style="gap:8px">
        ${fl.options.map((o, oi) => `<div class="opt-row">
            <span>${fl.type === "checkbox" ? "☑" : "○"}</span>
            <input type="text" data-act="opt" data-oi="${oi}" value="${esc(o)}" placeholder="Вариант ${oi + 1}">
            <button class="btn btn-bad" data-act="optdel" data-oi="${oi}">✕</button>
          </div>`).join("")}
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
  if (!draft) {
    const src = S.form || defaultForm();
    draft = JSON.parse(JSON.stringify(src));
    delete draft.id;
  }
  const rerender = () => { renderNav(); renderView(); };

  document.getElementById("fbTitle").oninput = e => draft.title = e.target.value;
  document.getElementById("fbDesc").oninput = e => draft.description = e.target.value;

  document.getElementById("saveBuilder").onclick = async () => {
    if (!draft.title.trim()) { toast("Укажите название формы", "bad"); return; }
    try {
      await dbCall({ op: "set", col: "form", id: "current", data: JSON.parse(JSON.stringify(draft)) });
      draft = null;
      toast("Форма сохранена ✅", "ok");
    } catch (ex) { toast(authErrorRu(ex), "bad"); }
  };
  document.getElementById("resetBuilder").onclick = () => { draft = JSON.parse(JSON.stringify(S.form)); rerender(); };

  document.querySelectorAll("[data-add]").forEach(b => b.onclick = () => {
    const t = b.dataset.add;
    draft.fields.push({ id: uid(), type: t, label: "Новый вопрос", required: false, options: ["radio", "checkbox", "select"].includes(t) ? ["Вариант 1", "Вариант 2"] : [] });
    rerender();
  });

  document.querySelectorAll("#fbFields [data-act]").forEach(el => {
    const i = +el.closest(".fb-field").dataset.i;
    const fl = draft.fields[i];
    const act = el.dataset.act;
    if (act === "label") el.oninput = e => fl.label = e.target.value;
    if (act === "req") el.onchange = e => fl.required = e.target.checked;
    if (act === "type") el.onchange = e => { fl.type = e.target.value; if (["radio", "checkbox", "select"].includes(fl.type) && !fl.options.length) fl.options = ["Вариант 1", "Вариант 2"]; rerender(); };
    if (act === "up") el.onclick = () => { [draft.fields[i - 1], draft.fields[i]] = [draft.fields[i], draft.fields[i - 1]]; rerender(); };
    if (act === "down") el.onclick = () => { [draft.fields[i + 1], draft.fields[i]] = [draft.fields[i], draft.fields[i + 1]]; rerender(); };
    if (act === "del") el.onclick = () => { draft.fields.splice(i, 1); rerender(); };
    if (act === "opt") el.oninput = e => fl.options[+el.dataset.oi] = e.target.value;
    if (act === "optadd") el.onclick = () => { fl.options.push("Вариант " + (fl.options.length + 1)); rerender(); };
    if (act === "optdel") el.onclick = () => { fl.options.splice(+el.dataset.oi, 1); rerender(); };
  });
}
/* ---------- Панель пользователей (выдача доступов) ---------- */
function viewUsers() {
  return `
  <div class="page-head"><h2 class="grad-text">👥 Пользователи и доступы</h2></div>
  <div class="grid grid-2" style="align-items:start">
    <form class="glass card" id="userForm" style="display:grid;gap:14px">
      <b>Создать аккаунт</b>
      <label class="field"><span>Логин</span><input id="uEmail" type="text" placeholder="ivanov" required></label>
      <label class="field"><span>Пароль (мин. 6 символов)</span><input id="uPass" type="text" placeholder="••••••" required></label>
      <div class="grid grid-2">
        <label class="field"><span>Имя (IC)</span><input id="uName" placeholder="Иван Петров" required></label>
        <label class="field"><span>Звание</span><input id="uRank" placeholder="Instructor" value="Instructor" required></label>
      </div>
      ${isDev() ? `<label class="field"><span>Роль</span>
        <select id="uRole">
          <option value="instructor">Инструктор</option>
          <option value="chief">Руководство (звание выше инструктора)</option>
        </select></label>` : `<input type="hidden" id="uRole" value="instructor">`}
      <div><span style="font-size:12px;font-weight:600;color:var(--muted);text-transform:uppercase;letter-spacing:.6px">Выдать доступы</span>
        <div class="grid" style="gap:8px;margin-top:8px">
          ${PERMS.map(p => `<label class="check-row"><input type="checkbox" data-perm="${p.key}"> ${p.label}</label>`).join("")}
        </div>
      </div>
      <button class="btn btn-primary btn-block shine" type="submit">Создать аккаунт <span class="arrow">→</span></button>
      <div id="userError" class="form-error" hidden></div>
    </form>
    <div class="glass table-wrap cardify">
      ${usersTableHtml()}
    </div>
  </div>`;
}

/* Разметка списка сотрудников — общая для рендера вью и фоновых обновлений */
function usersTableHtml() {
  return `<table>
        <thead><tr><th>Сотрудник</th><th>Логин</th><th>Доступы</th><th></th></tr></thead>
        <tbody>
          ${S.users.map(u => `<tr>
            <td data-l="Сотрудник">${esc(u.name)}<span class="sub">${esc(u.rank)}</span></td>
            <td data-l="Логин"><code style="background:var(--glass-2);padding:2px 8px;border-radius:8px;font-size:12px">${esc(u.email || "—")}</code></td>
            <td data-l="Доступы">${u.role === "developer" ? `<span class="chip rank">DEV</span>` : PERMS.filter(p => u.perms?.[p.key]).map(p => `<span class="chip rank" style="margin:2px">${esc(p.label.split(" / ")[0].split(" ")[0])}</span>`).join("") || `<span class="muted" style="font-size:12px">— нет —</span>`}</td>
            <td>${u.id !== myId() ? `<button class="btn btn-sm btn-bad" data-del-u="${u.id}">✕</button>` : `<span class="muted" style="font-size:12px">это вы</span>`}</td>
          </tr>`).join("")}
        </tbody>
      </table>
      <div class="hint" style="padding:12px 14px;border-top:1px solid var(--stroke)">Сотрудники с ролью «Руководство» всегда могут одобрять/отклонять отчёты. Разработчик имеет все доступы.</div>`;
}

function bindUsers() {
  document.getElementById("userForm").addEventListener("submit", async e => {
    e.preventDefault();
    const err = document.getElementById("userError");
    err.hidden = true;
    const login = document.getElementById("uEmail").value.trim();
    const pass = document.getElementById("uPass").value.trim();
    const name = document.getElementById("uName").value.trim();
    const rank = document.getElementById("uRank").value.trim() || "Instructor";
    const role = document.getElementById("uRole").value;
    const perms = {};
    document.querySelectorAll("[data-perm]").forEach(c => { if (c.checked) perms[c.dataset.perm] = true; });
    if (role === "chief") perms.approve = true;
    const submit = e.target.querySelector('button[type="submit"]');
    const original = submit.innerHTML;
    submit.disabled = true;
    submit.innerHTML = "⏳ Регистрация...";
    try {
      if (pass.length < 6) throw new Error("Пароль минимум 6 символов.");
      if (!login) throw new Error("Укажите логин.");
      if (S.users.some(u => (u.login || "").toLowerCase() === login.toLowerCase())) throw new Error("Такой логин уже занят.");
      const salt = uid();
      await dbCall({
        op: "set", col: "users", id: uid(),
        data: { login, pass, name, rank, email: login, role, perms }, // пароль хэширует сервер
      });
      toast(`Аккаунт «${name}» создан ✅`, "ok");
      // Мгновенно обновляем локальный список, чтобы новый аккаунт был виден без ожидания опроса
      try {
        S.users = await dbCall({ op: "list", col: "users" });
        updateUsersTable(); // точечно: только список справа, форма и её поля не тронуты
      } catch { /* цикл опроса обновит список позже */ }
      e.target.reset();
    } catch (ex) {
      err.hidden = false;
      err.textContent = ex?.message || "Не удалось создать аккаунт.";
      toast(ex?.code ? authErrorRu(ex) : (ex?.message || "Не удалось создать аккаунт."), "bad");
    }
    submit.disabled = false;
    submit.innerHTML = original;
  });

  bindUsersTable();
}
/* Перепривязка обработчиков фонового списка сотрудников (после точечного обновления) */
function bindUsersTable() {
  document.querySelectorAll("[data-del-u]").forEach(b => b.onclick = async () => {
    const u = S.users.find(x => x.id === b.dataset.delU);
    if (!u) return;
    if (u.role === "developer") { toast("Нельзя удалить аккаунт разработчика", "bad"); return; }
    try {
      await dbCall({ op: "delete", col: "users", id: u.id });
      toast(`Аккаунт «${u.name}» удалён`, "bad");
    } catch (ex) { toast(authErrorRu(ex), "bad"); }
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
  if (!ex || !nf || !ex.options.length) return null;
  const rank = s => s === "approved" ? 2 : s === "pending" ? 1 : 0;
  const map = {};
  for (const r of S.reports) {
    const name = (r.answers?.[nf.id] || "").trim();
    const exam = r.answers?.[ex.id];
    if (!name || !exam) continue;
    if (!map[name]) map[name] = {};
    if (!map[name][exam] || rank(r.status) > rank(map[name][exam])) map[name][exam] = r.status;
  }
  return { map, options: ex.options };
}

function viewCadets() {
  const st = cadetStats();
  if (!st) return `<div class="page-head"><h2 class="grad-text">🎓 Кадеты</h2></div>
    <div class="glass empty">Список кадетов строится по полю «Экзамен» (тип «Один из списка») и полю с именем курсанта в конструкторе 🧩</div>`;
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
        <td data-l="Инициатор"><b>${esc(r.who)}</b></td>
        <td data-l="Сотрудник"><b>${esc(r.whom)}</b></td>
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

/* ---------- Заявки в Полицейскую Академию (главная страница → /ptd) ---------- */
const ACAD_STATUS_RU = { pending: "На рассмотрении", approved: "Одобрена", rejected: "Отклонена" };
const acadStatusChip = s => `<span class="chip ${s}">● ${ACAD_STATUS_RU[s] || s}</span>`;
const acadDay = ts => ts ? new Date(ts).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";

function viewAcademy() {
  const filter = window.__acadFilter || "pending";
  const all = S.academy || [];
  const list = filter === "all" ? all : all.filter(a => a.status === filter);
  const cnt = st => all.filter(a => a.status === st).length;
  const filters = [["pending", "На рассмотрении"], ["approved", "Одобрены"], ["rejected", "Отклонены"], ["all", "Все"]]
    .map(([k, l]) => `<button class="tab ${filter === k ? "active" : ""}" data-af="${k}">${l}${k === "all" ? "" : ` · ${cnt(k)}`}</button>`).join("");

  const rows = list.map(a => `<tr>
      <td data-l="Кандидат"><b>${esc(a.nick)}</b><span class="sub">${acadDay(a.createdAt)} · код ${esc(a.code || "—")}</span></td>
      <td data-l="Возраст / LVL">${esc(a.age ?? "—")} лет<span class="sub">LVL ${esc(a.level ?? "—")}</span></td>
      <td data-l="Связь"><span style="word-break:break-word">${esc(a.contact || "—")}</span></td>
      <td data-l="Статус">${acadStatusChip(a.status)}</td>
      <td><div class="fb-toolbar">
        <button class="btn btn-sm" data-acad-view="${esc(a.id)}">Анкета</button>
        ${a.status === "pending" ? `
          <button class="btn btn-sm btn-ok" data-acad-ok="${esc(a.id)}">Одобрить</button>
          <button class="btn btn-sm btn-bad" data-acad-no="${esc(a.id)}">Отклонить</button>` : ""}
      </div></td>
    </tr>`).join("");

  return `
  <div class="page-head">
    <h2 class="grad-text">🎓 Заявки в Академию</h2>
    <span class="chip rank">${all.length} всего · ${cnt("pending")} ждут решения</span>
  </div>
  <div class="tabs" style="justify-content:flex-start">${filters}</div>
  <div class="glass table-wrap cardify">
    ${list.length ? `<table>
      <thead><tr><th>Кандидат</th><th>Возраст / LVL</th><th>Связь</th><th>Статус</th><th>Действия</th></tr></thead>
      <tbody>${rows}</tbody></table>` : `<div class="empty">Заявок в этом статусе нет 🎓</div>`}
  </div>
  <div class="glass card hint">Анкеты приходят с публичной главной страницы: игрок заполняет форму и скриншоты (статистика/паспорт, лицензии, тир), затем руководство одобряет или отклоняет заявку. Статус и комментарий проверяющего кандидат видит на главной странице по своему никнейму.</div>`;
}

function bindAcademy() {
  document.querySelectorAll("[data-af]").forEach(b => b.onclick = () => { window.__acadFilter = b.dataset.af; renderView(); });
  document.querySelectorAll("[data-acad-view]").forEach(b => b.onclick = () => openAcademyReview(b.dataset.acadView));
  document.querySelectorAll("[data-acad-ok]").forEach(b => b.onclick = () => openAcademyReview(b.dataset.acadOk, "approve"));
  document.querySelectorAll("[data-acad-no]").forEach(b => b.onclick = () => openAcademyReview(b.dataset.acadNo, "reject"));
}

const acadShot = (label, url) => `<div class="qa-item"><div class="q">${label}</div>
  <div class="a"><a class="link-grad" href="${esc(url || "#")}" target="_blank" rel="noopener noreferrer">Открыть скриншот ↗</a></div></div>`;

function openAcademyReview(id, mode = "") {
  const a = (S.academy || []).find(x => x.id === id);
  if (!a) return;
  const accept = mode === "approve", reject = mode === "reject";
  const title = accept ? "Одобрить заявку" : reject ? "Отклонить заявку" : "Заявка в Академию";
  openModal(`
    <h3>${title}</h3>
    <div class="modal-sub">${esc(a.nick)} · ${esc(a.age ?? "?")} лет · LVL ${esc(a.level ?? "?")} · ${acadDay(a.createdAt)} ${acadStatusChip(a.status)}</div>
    <div class="qa">
      <div class="qa-item"><div class="q">Связь (VK / Discord)</div><div class="a" style="word-break:break-word">${esc(a.contact || "—")}</div></div>
      ${acadShot("Статистика / паспорт (/pass + /time)", a.statShot)}
      ${acadShot("Лицензии (/licenses + /time)", a.licShot)}
      ${acadShot("Выписка из тира (/myskill + /time)", a.skillShot)}
      <div class="qa-item"><div class="q">Почему хочет вступить в LSPD</div><div class="a">${esc(a.about || "—")}</div></div>
    </div>
    ${(accept || reject) ? `<div class="review-box" style="margin-top:14px">
        <label class="field"><span>Комментарий ${reject ? "(обязателен при отклонении)" : "(необязательно)"}</span>
        <textarea id="acadComment" placeholder="Комментарий кандидату…">${esc(a.comment || "")}</textarea></label>
      </div>`
      : (a.comment ? `<div class="review-box" style="margin-top:14px">
        <label class="field"><span>Комментарий проверяющего (${esc(a.reviewedBy || "—")})</span><textarea disabled>${esc(a.comment)}</textarea></label></div>` : "")}
    <div class="modal-actions">
      <button class="btn btn-ghost" data-close>Закрыть</button>
      ${(accept || reject) ? `<button class="btn ${reject ? "btn-bad" : "btn-ok"}" id="acadDo">${reject ? "Отклонить" : "Одобрить"}</button>` : ""}
    </div>`);

  const doBtn = document.getElementById("acadDo");
  if (!doBtn) return;
  doBtn.onclick = async () => {
    const comment = document.getElementById("acadComment").value.trim();
    if (reject && !comment) { toast("Укажите причину отклонения", "bad"); return; }
    doBtn.disabled = true;
    doBtn.textContent = "⏳ Сохранение...";
    try {
      await dbCall({ op: "academyReview", id: a.id, approve: accept, comment });
      S.academy = await dbCall({ op: "academyList" });
      closeModal();
      toast(reject ? "Заявка отклонена" : "Заявка одобрена ✅", reject ? "bad" : "ok");
      if (S.view === "academy") renderView();
    } catch (ex) {
      doBtn.disabled = false;
      doBtn.textContent = reject ? "Отклонить" : "Одобрить";
      toast(authErrorRu(ex), "bad");
    }
  };
}

/* ---------- Выплаты и баланс ---------- */
function viewPayroll() {
  const manage = can("manage_balance");
  const setPays = can("set_payouts");
  const ex = examField();

  const payoutEditor = setPays ? `
  <div class="glass card" style="display:grid;gap:12px">
    <b>💰 Стоимость экзаменов</b>
    <span class="hint">${ex ? "Сумма зачисляется инструктору на баланс автоматически при одобрении отчёта." : "В форме нет поля типа «Один из списка» — добавьте его в конструкторе, чтобы задать выплаты."}</span>
    ${ex ? ex.options.map(o => `
      <label class="field"><span>${esc(o)}</span>
        <input type="number" data-pay="${esc(o)}" value="${S.payouts[o] ?? 0}" min="0" step="100"></label>`).join("") : ""}
    ${ex ? `<button class="btn btn-primary shine" id="savePayouts">Сохранить выплаты</button>` : ""}
  </div>` : "";

  const balancesBlock = manage ? `
  <div class="glass table-wrap cardify">
    <table>
      <thead><tr><th>Сотрудник</th><th>Баланс</th><th></th></tr></thead>
      <tbody>
        ${S.users.filter(u => u.role !== "developer").map(u => `<tr>
          <td data-l="Сотрудник">${esc(u.name)}<span class="sub">${esc(u.rank)}</span></td>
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
    try {
      await dbCall({ op: "set", col: "payouts", id: "current", data: { values }, merge: true });
      toast("Стоимость экзаменов обновлена ✅", "ok");
    } catch (ex) { toast(authErrorRu(ex), "bad"); }
  };
  document.querySelectorAll("[data-deduct]").forEach(b => b.onclick = () => openDeduct(b.dataset.deduct));
}

function openDeduct(userId) {
  const u = S.users.find(x => x.id === userId);
  if (!u) return;
  openModal(`
    <h3>Списание с баланса</h3>
    <div class="modal-sub">${esc(u.name)} · ${esc(u.rank)} · баланс: <b style="color:${balanceOf(u.id) < 0 ? "var(--bad)" : "var(--ok)"}">${fmtMoney(balanceOf(u.id))}</b></div>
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
      await refetchReports(); // свежие балансы/журнал подтянут и циклы опроса
      pollNow();
      closeModal();
      toast(`Списано ${fmtMoney(amount)} — ${u.name}`, "bad");
    } catch (ex) { toast(authErrorRu(ex), "bad"); }
    btn.disabled = false;
    btn.textContent = "Списать";
  };
}
/* ---------- Инициализация ---------- */
initSparkles();
initAuth();
// Мобильная навигация: бургер и закрытие по клику на затемнение
document.getElementById("btnBurger").onclick = toggleMobileNav;
document.getElementById("drawerOverlay").onclick = closeMobileNav;

/* Моментальный вход: сессия уже прочитана синхронно при инициализации состояния,
   поэтому при сохранённой сессии дашборд показывается с первого же кадра —
   экран авторизации полностью пропускается, поверх висит оверлей подключения. */
if (S.sessionId) {
  S.inApp = true;
  document.getElementById("authScreen").classList.add("hidden");
  document.getElementById("appScreen").classList.remove("hidden");
  document.getElementById("btnLogout").onclick = doLogout;
  showBootOverlay();
  startPolling(); // опрос подтянет профиль/данные и вызовет enterApp (снимет оверлей)
}



