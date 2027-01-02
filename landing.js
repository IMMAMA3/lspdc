"use strict";

/* ============ LSPD Center — публичная главная страница (Evolve RP) ============ */
/* Без авторизации. На главной ДВА независимых направления приёма:
     • 📄 Контрактная служба  — форма contract_form/current → заявки contract_apps
     • 🎓 Полицейская Академия — форма academy_form/current  → заявки academy_apps
   Список полей и статус приёма (Открыт / Закрыт) задаёт руководство в /ptd,
   поэтому обе формы меняются без правки кода. Антиспам у каждой формы свой:
   honeypot, контрольный вопрос, кулдаун 10 минут и блокировка дублей (на сервере).
   Проверка статуса ищет заявку сразу по обоим направлениям. */

import { appConfig } from "./config.js";
import { buildContractBB, copyToClipboard } from "./bbcode.js";
import {
  SITE_DEFAULTS, normSiteConfig, applyTheme, applyParticles, renderTicker,
  brandLogoShort, brandSubtitle, createUiSounds, maintenanceMarkup, tickCountdowns,
} from "./site-theme.js";

const vercelBase = String(appConfig?.vercelApiBase || "").trim().replace(/\/+$/, "");
const onVercel = typeof location !== "undefined" && location.origin === vercelBase;
const apiBase = () => onVercel ? "" : vercelBase;
const DB_URL = apiBase() + "/api/db";

const sleepMs = ms => new Promise(r => setTimeout(r, ms));

const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = ts => ts ? new Date(ts).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", year: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";

// Отпечаток браузера для rate limit (стабильный, не персональный)
const FP_KEY = "lspd_acad_fp_v1";
function browserFp() {
  try {
    let v = localStorage.getItem(FP_KEY);
    if (!v) {
      v = (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36));
      localStorage.setItem(FP_KEY, v);
    }
    return v;
  } catch { return ""; }
}

/* Локальный (браузерный) кулдаун между заявками — отдельный для каждого
   направления. Первая линия rate limit; авторитетная проверка — на сервере
   (таблица rate_limits: направление + хэш IP/отпечатка браузера). */
const APPLY_COOLDOWN_MS = 10 * 60 * 1000; // те же 10 минут, что и на сервере
const cooldownKey = kind => `lspd_apply_at_v1_${kind}`;
const markApplied = kind => { try { localStorage.setItem(cooldownKey(kind), String(Date.now())); } catch { } };
const lastApplyLeft = kind => {
  try {
    const at = +localStorage.getItem(cooldownKey(kind)) || 0;
    return at > 0 ? APPLY_COOLDOWN_MS - (Date.now() - at) : 0;
  } catch { return 0; }
};

async function dbCall(body, { timeout = 12000, retries = 1 } = {}) {
  let last = null;
  for (let i = 0; i <= retries; i++) {
    try {
      const resp = await Promise.race([
        fetch(DB_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...body }),
        }),
        new Promise((_, rej) => setTimeout(() =>
          rej(Object.assign(new Error("Сервер долго отвечает. Проверьте соединение."), { code: "deadline-exceeded" })), timeout)),
      ]);
      if ([502, 503, 504].includes(resp.status) && i < retries) { await sleepMs(700); continue; }
      const json = await resp.json().catch(() => ({ ok: false, message: "Некорректный ответ сервера" }));
      if (!json.ok) throw Object.assign(new Error(json.message || "Ошибка сервера"), { code: json.code || "internal" });
      return json.data;
    } catch (e) {
      last = e;
      if (e instanceof TypeError && i < retries) { await sleepMs(700); continue; }
      throw e;
    }
  }
  throw last;
}

/* ---------- Тосты ---------- */
function toast(msg, type = "") {
  const root = document.getElementById("toastRoot");
  if (!root) return;
  const el = document.createElement("div");
  el.className = "toast " + type;
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 320); }, 3600);
}

/* ============================================================
   Конфигуратор сайта: тема, шапка, тикер, ЧС, виджет сервера
   и режим технических работ (настройки приходят в academyFormGet)
   ============================================================ */
const bootSiteConfig = (typeof window !== "undefined" && window.LSPD_SITE && window.LSPD_SITE.config) || null;
let siteConfig = normSiteConfig(bootSiteConfig || SITE_DEFAULTS);
let siteReady = false;
const sounds = createUiSounds(() => siteConfig);
let maintenanceTimer = null;

const setText = (id, text) => {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
};

function applyBranding(cfg) {
  // Бейдж «LSPD» уже слева, поэтому из текста логотипа убираем дубль «LSPD»
  setText("brandLogo", brandLogoShort(cfg.brand.logo));
  setText("brandSub", brandSubtitle(cfg.brand.subtitle));
  setText("lspdOsLabel", cfg.brand.terminal);
}

function applyStatus(cfg) {
  const bar = document.getElementById("osStatus");
  const notice = document.getElementById("lockdownNotice");
  document.body.classList.toggle("lockdown", !!cfg.lockdown);
  if (bar) {
    if (cfg.lockdown) {
      bar.hidden = false;
      bar.className = "os-status code-red";
      bar.innerHTML =
        `<span class="os-status-dot"></span>` +
        `<span class="os-status-text">CODE RED <span class="sep">//</span> TACTICAL ALERT</span>`;
    } else {
      bar.hidden = true;
      bar.className = "os-status";
      bar.innerHTML = "";
    }
  }
  if (notice) {
    notice.hidden = !cfg.lockdown;
    notice.innerHTML = cfg.lockdown
      ? `<span class="lockdown-banner-dot"></span><b>CODE RED // TACTICAL ALERT</b>
         <span>В Лос-Сантосе действует режим повышенной готовности. Соблюдайте тактический протокол и следите за объявлениями руководства.</span>`
      : "";
  }
}

function applyServerInfo(cfg) {
  const box = document.getElementById("serverInfo");
  if (!box) return;
  const info = cfg.serverInfo;
  if (!info.enabled) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  box.hidden = false;
  const row = (label, value) =>
    value ? `<div class="server-info-row"><span>${esc(label)}</span><b>${esc(value)}</b></div>` : "";
  const links = [];
  if (info.forum) links.push(`<a class="btn btn-sm" href="${esc(info.forum)}" target="_blank" rel="noopener">Официальный форум</a>`);
  if (info.discord) links.push(`<a class="btn btn-sm" href="${esc(info.discord)}" target="_blank" rel="noopener">Discord</a>`);
  box.innerHTML = `<h3>📡 Информация о сервере и руководстве</h3>
    <p class="muted" style="margin:-4px 0 4px">Актуальные контакты департамента на сервере Evolve RP · Saint-Louis.</p>
    <div class="server-info-grid">
      ${row("IP сервера Evolve RP", info.ip)}
      ${row("Шериф LSPD", info.sheriff)}
      ${row("Куратор PTD", info.curator)}
      ${row("Командир PTD", info.commander)}
    </div>
    ${links.length ? `<div class="server-info-links">${links.join("")}</div>` : ""}`;
}

function applyMaintenance(cfg) {
  const on = !!cfg.maintenance.enabled;
  document.body.classList.toggle("maintenance-on", on);
  let screen = document.getElementById("maintenanceScreen");
  if (!on) {
    if (screen && screen.remove) screen.remove();
    if (maintenanceTimer) { clearInterval(maintenanceTimer); maintenanceTimer = null; }
    return;
  }
  if (!screen) {
    screen = document.createElement("section");
    screen.id = "maintenanceScreen";
    screen.className = "maintenance-screen";
    document.body.appendChild(screen);
  }
  screen.innerHTML = maintenanceMarkup(cfg, { loginHref: "ptd/" });
  tickCountdowns(screen);
  if (!maintenanceTimer) maintenanceTimer = setInterval(() => tickCountdowns(screen), 1000);
}

/* Кэш для следующего F5: не пишем стартовые дефолты до первого ответа */
function persistSiteConfig(cfg) {
  try {
    const boot = window.LSPD_SITE;
    if (!boot || typeof boot.saveLocal !== "function") return;
    const normalized = normSiteConfig(cfg);
    const isDefault = JSON.stringify(normalized) === JSON.stringify(normSiteConfig(SITE_DEFAULTS));
    if (!boot.config && isDefault) return;
    boot.saveLocal(normalized, true);
  } catch {
    /* localStorage недоступен — работаем без кэша */
  }
}

function applySiteConfig(raw) {
  const next = normSiteConfig(raw);
  const first = !siteReady;
  const changed = first || JSON.stringify(siteConfig) !== JSON.stringify(next);
  siteReady = true;
  siteConfig = next;
  persistSiteConfig(next); // кэш самовосстанавливается, даже если его очистили
  // academyFormGet/bootstrap присылают конфиг повторно — не перерисовываем тикер зря
  if (!changed) return;
  applyTheme(siteConfig);
  applyParticles(siteConfig);
  applyBranding(siteConfig);
  applyStatus(siteConfig);
  renderTicker(document.getElementById("siteTicker"), siteConfig);
  applyServerInfo(siteConfig);
  applyMaintenance(siteConfig);
}

/* ---------- Блёстки (как в кабинете) ---------- */
function initSparkles() {
  const box = document.getElementById("sparkles");
  if (!box) return;
  const n = window.innerWidth < 760 ? 12 : 22;
  let html = "";
  for (let i = 0; i < n; i++) {
    const size = (2 + Math.random() * 3).toFixed(1);
    html += `<span class="spark" style="left:${(Math.random() * 100).toFixed(2)}%;top:${(Math.random() * 100).toFixed(2)}%;width:${size}px;height:${size}px;animation-duration:${(3 + Math.random() * 5).toFixed(2)}s;animation-delay:${(Math.random() * 6).toFixed(2)}s"></span>`;
  }
  box.innerHTML = html;
}

/* ============================================================
   Карточка направления: форма, антиспам и отправка
   ============================================================ */
const NICK_RE = /^[A-Za-zА-Яа-яЁё]{2,20}_[A-Za-zА-Яа-яЁё]{2,20}$/;
const SCREEN_HOSTS = ["imgur.com", "yapx.ru", "ibb.co", "prnt.sc", "prntscr.com"];

const SECTION_TITLES = {
  1: "I. Контактная информация",
  2: "II. Персональная информация",
  3: "III. ООС Информация",
  4: "IV. Соглашение и подпись",
};

function fieldHtml(f) {
  const req = f.required ? " *" : "";
  const need = f.required ? "required" : "";
  const ph = esc(f.placeholder || "");
  const head = `<span>${esc(f.label)}${req}</span>`;
  const sys = f.system ? ` data-sys="${esc(f.system)}"` : "";
  if (f.type === "number")
    return `<label class="field">${head}<input type="number" inputmode="numeric" data-fid="${esc(f.id)}"${sys} placeholder="${ph}" ${need}></label>`;
  if (f.type === "select")
    return `<label class="field">${head}<select data-fid="${esc(f.id)}"${sys} ${need}>
        <option value="">— выберите —</option>
        ${(f.options || []).map(o => `<option value="${esc(o)}">${esc(o)}</option>`).join("")}
      </select></label>`;
  if (f.type === "screenshot")
    return `<label class="field">${head}<input type="url" data-fid="${esc(f.id)}"${sys} placeholder="${ph || "https://imgur.com/…"}" ${need}></label>`;
  return `<label class="field">${head}<input type="text" data-fid="${esc(f.id)}"${sys} placeholder="${ph}" maxlength="1000" ${need}></label>`;
}

/* Поля формы с заголовками секций (I–IV у контракта) */
function fieldsHtml(fields) {
  const out = [];
  let current = null;
  for (const f of fields || []) {
    const sec = Number(f.section) || 0;
    if (sec && sec !== current) {
      current = sec;
      out.push(`<div class="form-section"><span class="form-section-title">${esc(SECTION_TITLES[sec] || `Секция ${sec}`)}</span></div>`);
    }
    out.push(fieldHtml(f));
  }
  return out.join("");
}

/* Сегодняшняя дата в формате дд.мм.гг */
function todayShort() {
  const d = new Date();
  const p = n => String(n).padStart(2, "0");
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${String(d.getFullYear()).slice(-2)}`;
}

/* Клиентская валидация (сервер повторно проверяет по актуальной форме) */
function validateAnswers(form, answers) {
  for (const f of form.fields) {
    const v = answers[f.id];
    if (f.type === "number") {
      const empty = v === "" || v === null || v === undefined;
      if (empty || !Number.isFinite(Number(v))) {
        if (f.required) return `Заполните поле «${f.label}».`;
        continue;
      }
      if (f.system === "level" && (v < 1 || v > 1000)) return "Укажите игровой уровень от 1 до 1000.";
      continue;
    }
    const s = String(v ?? "").trim();
    if (!s) { if (f.required) return `Заполните поле «${f.label}».`; continue; }
    if (f.system === "nick" && !NICK_RE.test(s)) return "Никнейм должен быть формата «Имя_Фамилия».";
    if (f.type === "screenshot") {
      let u = null;
      try { u = new URL(s); } catch { return `«${f.label}»: вставьте ссылку вида https://…`; }
      if (u.protocol !== "https:") return `«${f.label}»: ссылка должна начинаться с https://`;
      const h = u.hostname.toLowerCase();
      if (!SCREEN_HOSTS.some(host => h === host || h.endsWith("." + host)))
        return `«${f.label}»: загрузите скриншот на imgur.com или yapx.ru`;
    }
    if (f.type === "select" && !(f.options || []).includes(s)) return `«${f.label}»: выберите вариант из списка.`;
  }
  return "";
}

/* Одна карточка = одно направление. Разметка карточек одинаковая,
   отличается только data-kind — поэтому логика общая. */
function setupCard(root) {
  const kind = root.dataset.kind;
  const role = name => root.querySelector(`[data-role="${name}"]`);
  const ui = {
    badge: role("badge"), desc: role("desc"), closed: role("closed"), openBtn: role("openBtn"),
    form: role("form"), fields: role("fields"), hp: role("hp"),
    capLabel: role("captchaLabel"), capInput: role("captcha"), capRefresh: role("captchaRefresh"),
    submit: role("submit"), clear: role("clear"), error: role("error"), result: role("result"),
  };
  const state = { form: null, captcha: null, wanted: false }; // wanted = пользователь раскрыл форму

  const showErr = msg => { if (ui.error) { ui.error.hidden = false; ui.error.textContent = msg; } toast(msg, "bad"); };
  const hideErr = () => { if (ui.error) { ui.error.hidden = true; ui.error.textContent = ""; } };

  /* Контрольный вопрос грузим только когда он реально нужен (форма раскрыта) */
  async function loadCaptcha() {
    if (!state.wanted) return;
    if (ui.capLabel) ui.capLabel.textContent = "Загрузка вопроса…";
    if (ui.capInput) ui.capInput.value = "";
    try {
      state.captcha = await dbCall({ op: "academyCaptcha" }, { timeout: 9000, retries: 2 });
      if (ui.capLabel)
        ui.capLabel.textContent = `Контрольный вопрос: сколько будет ${state.captcha.a} + ${state.captcha.b}? *`;
    } catch {
      state.captcha = null;
      if (ui.capLabel) ui.capLabel.textContent = "Не удалось загрузить вопрос — нажмите ⟳";
    }
  }

  /* Отрисовка состояния: бейдж ОТКРЫТА/ЗАКРЫТА, плашка, кнопка, поля */
  function paint() {
    const form = state.form;
    if (!form) return;
    const open = form.open !== false;
    if (ui.desc && form.description) ui.desc.textContent = form.description;
    if (ui.badge) {
      ui.badge.textContent = open ? "Открыта" : "Закрыта";
      ui.badge.className = `chip st ${open ? "st-open" : "st-closed"}`;
    }
    if (ui.closed) ui.closed.classList.toggle("hidden", open);
    if (!open) { // приём закрыт: только плашка, без кнопки и формы
      ui.form?.classList.add("hidden");
      ui.openBtn?.classList.add("hidden");
      return;
    }
    if (ui.fields) ui.fields.innerHTML = fieldsHtml(form.fields);
    ui.openBtn?.classList.toggle("hidden", state.wanted);
    ui.form?.classList.toggle("hidden", !state.wanted);
    if (state.wanted) autofillDate();
  }

  /* Дата заполнения — автоподстановка текущей даты */
  function autofillDate() {
    root.querySelectorAll('[data-sys="date"]').forEach(el => {
      if (!el.value) el.value = todayShort();
    });
  }

  async function openForm() {
    if (!state.form || state.form.open === false) return;
    state.wanted = true;
    paint();
    await loadCaptcha();
    ui.fields?.querySelector("input, select")?.focus();
  }

  function collectAnswers() {
    const out = {};
    for (const f of state.form?.fields || []) {
      const el = root.querySelector(`[data-role="fields"] [data-fid="${f.id}"]`);
      if (!el) continue;
      out[f.id] = f.type === "number" ? (el.value === "" ? "" : Number(el.value)) : el.value.trim();
    }
    return out;
  }

  function showResult(res) {
    const box = ui.result;
    if (!box) return;
    box.classList.remove("hidden");
    box.innerHTML = `<b>Заявление отправлено ✅</b>
      <span>Направление: <b>${esc(res.kindLabel || state.form?.kindLabel || "")}</b>. Игрок <b>${esc(res.nick)}</b> — заявка принята на рассмотрение.</span>
      <span class="code">${esc(res.code)}</span>
      <span class="muted">Сохраните код заявки. Статус можно проверить ниже по никнейму — он обновится сразу после решения руководства PTD.</span>
      <button class="btn btn-sm" type="button" data-role="again">Отправить ещё одну заявку</button>`;
    const again = box.querySelector('[data-role="again"]');
    if (again) again.onclick = async () => {
      box.classList.add("hidden");
      ui.form?.reset();
      hideErr();
      state.captcha = null;
      state.wanted = true;
      paint();
      await loadCaptcha();
      ui.form?.classList.remove("hidden");
      ui.openBtn?.classList.add("hidden");
    };
    const sf = document.getElementById("sf_nick");
    if (sf) sf.value = res.nick;
  }

  async function submit(e) {
    e.preventDefault();
    hideErr();
    const form = state.form;
    if (!form) return showErr("Форма ещё не загружена — обновите страницу.");
    if (form.open === false) return showErr("Приём заявлений по этому направлению приостановлен.");

    const answers = collectAnswers();
    const bad = validateAnswers(form, answers);
    if (bad) return showErr(bad);

    const websiteUrl = ui.hp?.value.trim() ?? ""; // honeypot
    const value = ui.capInput?.value.trim() ?? "";
    if (!state.captcha) return showErr("Контрольный вопрос не загружен — нажмите ⟳ и попробуйте снова.");
    if (value === "") return showErr("Ответьте на контрольный вопрос.");

    const leftMs = lastApplyLeft(kind);
    if (leftMs > 0)
      return showErr(`Заявку можно отправлять не чаще раза в 10 минут. Повторите через ${Math.ceil(leftMs / 60000)} мин.`);

    const original = ui.submit.innerHTML;
    ui.submit.disabled = true;
    ui.submit.innerHTML = "⏳ Отправка...";
    try {
      const c = state.captcha;
      const res = await dbCall({
        op: "academyApply",
        data: {
          kind,
          answers,
          websiteUrl,
          fp: browserFp(),
          captcha: { a: c.a, b: c.b, issuedAt: c.issuedAt, mac: c.mac, answer: +value },
        },
      }, { timeout: 15000, retries: 0 });
      markApplied(kind);
      state.wanted = false;
      ui.form.classList.add("hidden");
      ui.openBtn?.classList.add("hidden");
      if (res?.submitted === false) { // сработал honeypot — молчаливый «успех»
        toast("Заявление отправлено", "ok");
        return;
      }
      showResult(res);
      toast("Заявление отправлено!", "ok");
    } catch (ex) {
      showErr(ex?.message || "Не удалось отправить заявление.");
      if (["captcha-wrong", "captcha-invalid", "captcha-expired"].includes(ex?.code)) loadCaptcha();
      if (ex?.code === "recruitment-closed") loadForms(); // приём закрыли только что
    }
    ui.submit.disabled = false;
    ui.submit.innerHTML = original;
  }

  if (ui.openBtn) ui.openBtn.onclick = openForm;
  if (ui.capRefresh) ui.capRefresh.onclick = loadCaptcha;
  if (ui.clear) ui.clear.onclick = async () => {
    ui.form?.reset();
    hideErr();
    state.captcha = null;
    autofillDate();
    await loadCaptcha();
  };
  if (ui.form) ui.form.onsubmit = submit;

  return {
    root,
    kind,
    setForm(form) { state.form = form; paint(); },
    isOpen: () => !!state.form && state.form.open !== false,
  };
}

/* ============================================================
   Загрузка обеих форм приёма
   ============================================================ */
let cards = [];
const cardByKind = k => cards.find(c => c.kind === k);

async function loadForms() {
  try {
    const res = await dbCall({ op: "academyFormGet" }, { timeout: 9000, retries: 2 });
    // Конфигурация сайта приходит вместе с формами: тема, тикер, ЧС, тех. работы
    if (res?.site) applySiteConfig(res.site);
    // Сервер отдаёт обе формы (forms); форма Академии продублирована в form — совместимость
    const forms = res?.forms || (res?.form ? { academy: res.form } : {});
    for (const key of Object.keys(forms)) cardByKind(key)?.setForm(forms[key]);
  } catch (ex) {
    console.error("Формы заявлений:", ex?.code || ex?.message || ex);
    cards.forEach(c => {
      const d = c.root.querySelector('[data-role="desc"]');
      if (d) d.textContent = "Не удалось загрузить данные формы — обновите страницу позже.";
    });
  }
}

/* ============================================================
   Проверка статуса по никнейму (ищет заявку в обоих направлениях)
   ============================================================ */
const ST_CLASS = { pending: "pending", approved: "approved", rejected: "rejected" };
const KIND_CLASS = { academy: "kind-academy", contract: "kind-contract" };
const KIND_ICON = { academy: "🎓", contract: "📄" };

function appStatusHtml(a, idx) {
  const canBB = a.kind === "contract" && a.answers && Object.keys(a.answers).length;
  return `
    <div class="status-app">
      <div class="status-row">
        <span class="chip kind ${KIND_CLASS[a.kind] || "neutral"}">${KIND_ICON[a.kind] || "📄"} ${esc(a.kindFullRu || a.kindRu || "Заявка")}</span>
        <b>${esc(a.nick)}</b>
        <span class="chip ${ST_CLASS[a.status] || "neutral"}">● ${esc(a.statusRu || a.status)}</span>
      </div>
      <span class="muted" style="font-size:12.5px">
        Подана: ${fmt(a.createdAt)}${a.reviewedAt ? ` · Решение: ${fmt(a.reviewedAt)}` : ""}${a.reviewedBy ? ` · Проверил: ${esc(a.reviewedBy)}` : ""}
      </span>
      ${a.comment ? `<div class="comment"><b>Комментарий проверяющего:</b><br>${esc(a.comment)}</div>` : ""}
      ${a.status === "pending" ? `<span class="hint">Заявка ещё рассматривается. Проверьте статус позже — решение появится здесь.</span>` : ""}
      ${canBB ? `<div class="fb-toolbar" style="margin-top:4px">
        <button class="btn btn-sm" type="button" data-bb="${idx}">📋 Скопировать BB-код для форума</button>
      </div>` : ""}
    </div>`;
}

function initStatusCheck() {
  const btn = document.getElementById("sf_check");
  const input = document.getElementById("sf_nick");
  const box = document.getElementById("sf_result");
  if (!btn || !input || !box) return;

  const run = async () => {
    const nick = input.value.trim();
    if (!NICK_RE.test(nick)) { toast("Введите никнейм в формате «Имя_Фамилия»", "bad"); return; }
    btn.disabled = true;
    btn.textContent = "⏳ Проверка...";
    try {
      const st = await dbCall({ op: "academyStatus", nick }, { timeout: 9000, retries: 0 });
      const apps = Array.isArray(st?.apps) && st.apps.length ? st.apps : [st];
      box.classList.remove("hidden");
      box.innerHTML = apps.map((a, i) => appStatusHtml(a, i)).join("");
      // Кнопка «Скопировать BB-код» для заявки на контрактную службу
      box.querySelectorAll("[data-bb]").forEach(btn => btn.onclick = async () => {
        const app = apps[Number(btn.dataset.bb)];
        if (!app) return;
        const ok = await copyToClipboard(buildContractBB(app));
        toast(ok ? "BB-код скопирован — вставьте его на форум" : "Не удалось скопировать. Разрешите доступ к буферу.", ok ? "ok" : "bad");
      });
    } catch (ex) {
      box.classList.remove("hidden");
      box.innerHTML = `<span class="form-error">${esc(ex?.message || "Заявка не найдена.")}</span>`;
    }
    btn.disabled = false;
    btn.textContent = "Проверить статус";
  };
  btn.onclick = run;
  input.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); run(); } });
}

/* ---------- Инициализация ---------- */
// Уже применённый bootstrap-конфиг (SSR/кэш) + тихая синхронизация
applySiteConfig(siteConfig);
if (typeof window !== "undefined" && window.LSPD_SITE && window.LSPD_SITE.subscribe) {
  window.LSPD_SITE.subscribe(cfg => applySiteConfig(cfg));
}
if (typeof window !== "undefined" && window.LSPD_SITE && window.LSPD_SITE.hydrate) {
  window.LSPD_SITE.hydrate();
}

/* UI Sound FX: контекст создаём по первому жесту, клики озвучиваем без mp3 */
document.addEventListener("pointerdown", () => sounds.unlock(), { once: true });
document.addEventListener("click", e => {
  const target = e.target && typeof e.target.closest === "function"
    ? e.target.closest("button, .btn, .tab, a.lspd-os-btn")
    : null;
  if (target) sounds.click();
}, true);

/* ============================================================
   Книга благодарностей и жалоб на сотрудников PTD (главная)
   ============================================================ */
const LF_KEY = "lspd_feedback_at_v1";
const LF_COOLDOWN = 30 * 60 * 1000;

function lfApiUrl() {
  try {
    const base = String(window.__LSPD_API_BASE__ || "").replace(/\/+$/, "");
    if (base) return base + "/api/db";
    const origin = window.location && window.location.origin;
    return origin === "https://lspdc.vercel.app" ? "/api/db" : "https://lspdc.vercel.app/api/db";
  } catch (error) {
    return "/api/db";
  }
}

async function lfCall(body) {
  const resp = await fetch(lfApiUrl(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    credentials: "same-origin",
  });
  const json = await resp.json().catch(() => ({ ok: false, message: "Сервер недоступен" }));
  if (!json.ok) throw Object.assign(new Error(json.message || "Ошибка отправки"), { code: json.code });
  return json.data;
}

function initFeedbackForm() {
  const host = document.querySelector("main") || document.body;
  if (!host || document.getElementById("landFeedback")) return;

  const wrap = document.createElement("section");
  wrap.id = "landFeedback";
  wrap.className = "glass card land-feedback";
  wrap.innerHTML = `
    <h3>Благодарности и жалобы на сотрудников PTD</h3>
    <div class="lf-kinds">
      <button type="button" class="lf-kind active" data-lf-kind="thanks">Благодарность</button>
      <button type="button" class="lf-kind" data-lf-kind="complaint">Жалоба</button>
    </div>
    <div class="lf-grid">
      <label class="field"><span>Ник сотрудника PTD</span><input id="lfTarget" maxlength="41" placeholder="Ivan_Petrov"></label>
      <label class="field"><span>Ваш игровой ник</span><input id="lfAuthor" maxlength="41" placeholder="John_Carter"></label>
    </div>
    <label class="field"><span>Сообщение (минимум 20 символов)</span>
      <textarea id="lfMessage" maxlength="1000" placeholder="Опишите ситуацию по существу…"></textarea></label>
    <label class="field"><span>Ссылка на доказательства (обязательна для жалобы)</span>
      <input id="lfProof" maxlength="240" placeholder="https://imgur.com/…"></label>
    <input class="lf-hp" id="lfHp" type="text" tabindex="-1" autocomplete="off" aria-hidden="true">
    <div class="lf-captcha">
      <span id="lfCaptchaQ">Проверка: …</span>
      <input id="lfCaptchaA" type="text" inputmode="numeric" placeholder="ответ" autocomplete="off">
      <button type="button" class="lf-kind" id="lfCaptchaReload">↻</button>
    </div>
    <button class="btn btn-primary shine" id="lfSubmit" type="button">Отправить обращение</button>
    <div class="lf-error" id="lfError" hidden></div>
    <div class="lf-note">Одно обращение раз в 30 минут. Сообщения проверяются руководством PTD (Commander и выше).</div>`;
  host.appendChild(wrap);

  const el = id => wrap.querySelector(id);
  const err = el("#lfError");
  let kind = "thanks";
  let captcha = null;

  const paintKind = () => wrap.querySelectorAll("[data-lf-kind]").forEach(b =>
    b.classList.toggle("active", b.dataset.lfKind === kind));

  const loadCaptcha = async () => {
    el("#lfCaptchaQ").textContent = "Проверка: …";
    try {
      captcha = await lfCall({ op: "feedbackCaptcha" });
      el("#lfCaptchaQ").textContent = `Проверка: ${captcha.a} + ${captcha.b} = ?`;
    } catch (error) {
      captcha = null;
      el("#lfCaptchaQ").textContent = "Проверка недоступна — обновите страницу";
    }
  };

  wrap.querySelectorAll("[data-lf-kind]").forEach(b => b.onclick = () => { kind = b.dataset.lfKind; paintKind(); });
  el("#lfCaptchaReload").onclick = loadCaptcha;
  loadCaptcha();

  el("#lfSubmit").onclick = async () => {
    const btn = el("#lfSubmit");
    const fail = msg => { err.className = "lf-error"; err.hidden = false; err.textContent = msg; };
    err.hidden = true;

    const nick = /^[A-Za-zА-Яа-яЁё]{2,20}[_ ][A-Za-zА-Яа-яЁё]{2,20}$/;
    const targetNick = el("#lfTarget").value.trim();
    const authorNick = el("#lfAuthor").value.trim();
    const message = el("#lfMessage").value.trim();
    const proof = el("#lfProof").value.trim();
    const hp = el("#lfHp").value.trim();
    const answer = el("#lfCaptchaA").value.trim();

    if (!nick.test(targetNick) || !nick.test(authorNick)) return fail("Укажите ник сотрудника и свой игровой ник в формате Имя_Фамилия.");
    if (message.length < 20) return fail("Сообщение слишком короткое — минимум 20 символов.");
    if (/^(.)\1{9,}$/.test(message)) return fail("Похоже на флуд: напишите осмысленный текст.");
    if (kind === "complaint" && !/^https?:\/\/\S+$/i.test(proof)) return fail("Для жалобы нужна ссылка на доказательства.");
    if (!captcha) return fail("Проверка недоступна — обновите страницу.");
    if (!answer) return fail("Введите ответ на проверочный вопрос.");

    const last = Number(localStorage.getItem(LF_KEY) || 0);
    if (last && Date.now() - last < LF_COOLDOWN) {
      return fail(`Повторно отправить можно через ${Math.ceil((LF_COOLDOWN - (Date.now() - last)) / 60000)} мин.`);
    }

    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = "⏳ Отправка…";
    try {
      await lfCall({
        op: "feedbackSend",
        data: {
          kind, targetNick, authorNick, message, proof, hp,
          captcha: { answer: Number(answer), mac: captcha.mac, issuedAt: captcha.issuedAt },
        },
      });
      localStorage.setItem(LF_KEY, String(Date.now()));
      el("#lfMessage").value = "";
      el("#lfProof").value = "";
      el("#lfCaptchaA").value = "";
      err.className = "lf-note";
      err.hidden = false;
      err.textContent = "Обращение отправлено — руководство PTD рассмотрит его. Спасибо!";
      loadCaptcha();
    } catch (error) {
      fail(error?.message || "Не удалось отправить обращение.");
    }
    btn.disabled = false;
    btn.textContent = original;
  };
}

initSparkles();
initFeedbackForm();
cards = [...document.querySelectorAll(".land-app[data-kind]")].map(setupCard);
initStatusCheck();
loadForms();

/* Компактная кнопка «Проверить статус заявки»: плавный переход и фокус в поле ника */
document.querySelectorAll('a[href="#status"]').forEach(link => {
  link.addEventListener("click", () => {
    setTimeout(() => document.getElementById("sf_nick")?.focus({ preventScroll: true }), 320);
  });
});

