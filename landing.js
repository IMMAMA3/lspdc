"use strict";

/* ============ LSPD Center — публичная главная страница (Evolve RP) ============ */
/* Без авторизации: hero, требования, форма заявления в Полицейскую Академию
   и проверка статуса. Список полей формы приходит из БД (academy_form/current),
   поэтому руководство меняет его в /ptd без правки кода. */

import { firebaseConfig } from "./firebase-config.js";

const vercelBase = String(firebaseConfig?.vercelApiBase || "").trim().replace(/\/+$/, "");
const onVercel = typeof location !== "undefined" && location.origin === vercelBase;
const apiBase = () => onVercel ? "" : vercelBase;
const DB_URL = apiBase() + "/api/db";

/* Анонимная сессия (хэндшейк с сервером) — хранится локально, как в кабинете */
const AUTH_KEY = "lspd_auth_v1";
const loadAuth = () => { try { return JSON.parse(localStorage.getItem(AUTH_KEY) || "null") || null; } catch { return null; } };
const saveAuth = a => { try { a ? localStorage.setItem(AUTH_KEY, JSON.stringify(a)) : localStorage.removeItem(AUTH_KEY); } catch { } };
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

/* Локальный (браузерный) кулдаун между заявками — первая линия rate limit.
   Авторитетная проверка остаётся на сервере (api/db.js, Firestore academy_rl). */
const COOLDOWN_KEY = "lspd_acad_last_v1";
const APPLY_COOLDOWN_MS = 10 * 60 * 1000; // те же 10 минут, что и на сервере
const markApplied = () => { try { localStorage.setItem(COOLDOWN_KEY, String(Date.now())); } catch { } };
const lastApplyLeft = () => {
  try {
    const at = +localStorage.getItem(COOLDOWN_KEY) || 0;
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
          body: JSON.stringify({ ...body, auth: loadAuth() }),
        }),
        new Promise((_, rej) => setTimeout(() =>
          rej(Object.assign(new Error("Сервер долго отвечает. Проверьте соединение."), { code: "deadline-exceeded" })), timeout)),
      ]);
      if ([502, 503, 504].includes(resp.status) && i < retries) { await sleepMs(700); continue; }
      const json = await resp.json().catch(() => ({ ok: false, message: "Некорректный ответ сервера" }));
      if (json.auth) saveAuth(json.auth);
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

/* ---------- Блёстки (как в кабинете) ---------- */
function initSparkles() {
  const box = document.getElementById("sparkles");
  if (!box) return;
  const n = window.innerWidth < 760 ? 18 : 42;
  let html = "";
  for (let i = 0; i < n; i++) {
    const size = (2 + Math.random() * 3).toFixed(1);
    html += `<span class="spark" style="left:${(Math.random() * 100).toFixed(2)}%;top:${(Math.random() * 100).toFixed(2)}%;width:${size}px;height:${size}px;animation-duration:${(3 + Math.random() * 5).toFixed(2)}s;animation-delay:${(Math.random() * 6).toFixed(2)}s"></span>`;
  }
  box.innerHTML = html;
}

/* ---------- Капча ---------- */
let captcha = null; // { a, b, issuedAt, mac }

async function loadCaptcha() {
  const label = document.getElementById("af_captcha_label");
  const input = document.getElementById("af_captcha");
  if (label) label.textContent = "Загрузка вопроса…";
  if (input) input.value = "";
  try {
    captcha = await dbCall({ op: "academyCaptcha" }, { timeout: 9000, retries: 2 });
    if (label) label.textContent = `Контрольный вопрос: сколько будет ${captcha.a} + ${captcha.b}? *`;
  } catch (ex) {
    captcha = null;
    if (label) label.textContent = "Не удалось загрузить вопрос — нажмите ⟳";
  }
}

/* ============================================================
   Динамическая форма заявления (поля приходят из academy_form/current)
   ============================================================ */
const NICK_RE = /^[A-Za-zА-Яа-яЁё]{2,20}_[A-Za-zА-Яа-яЁё]{2,20}$/;
const SCREEN_HOSTS = ["imgur.com", "yapx.ru", "ibb.co", "prnt.sc", "prntscr.com"];

let FORM = null; // { title, description, open, fields: [{id,label,placeholder,type,required,options,system}] }

function fieldHtml(f) {
  const req = f.required ? " *" : "";
  const need = f.required ? "required" : "";
  const ph = esc(f.placeholder || "");
  const head = `<span>${esc(f.label)}${req}</span>`;
  if (f.type === "number")
    return `<label class="field">${head}<input type="number" inputmode="numeric" data-fid="${esc(f.id)}" placeholder="${ph}" ${need}></label>`;
  if (f.type === "select")
    return `<label class="field">${head}<select data-fid="${esc(f.id)}" ${need}>
        <option value="">— выберите —</option>
        ${(f.options || []).map(o => `<option value="${esc(o)}">${esc(o)}</option>`).join("")}
      </select></label>`;
  if (f.type === "screenshot")
    return `<label class="field">${head}<input type="url" data-fid="${esc(f.id)}" placeholder="${ph || "https://imgur.com/…"}" ${need}></label>`;
  return `<label class="field">${head}<input type="text" data-fid="${esc(f.id)}" placeholder="${ph}" maxlength="1000" ${need}></label>`;
}

function renderForm(form) {
  FORM = form;
  const title = document.getElementById("af_title");
  const desc = document.getElementById("af_desc");
  const box = document.getElementById("afFields");
  const formEl = document.getElementById("applyForm");
  const closed = document.getElementById("afClosed");
  if (!form) { if (desc) desc.textContent = "Форма временно недоступна."; return; }
  if (title) title.textContent = form.title || "Заявление в Полицейскую Академию LSPD";
  if (desc) desc.textContent = form.description || "";
  // Набор закрыт — вместо формы плашка о приостановке приёма
  if (form.open === false) {
    formEl?.classList.add("hidden");
    closed?.classList.remove("hidden");
    return;
  }
  closed?.classList.add("hidden");
  formEl?.classList.remove("hidden");
  if (box) box.innerHTML = (form.fields || []).map(fieldHtml).join("");
}

async function loadForm() {
  const desc = document.getElementById("af_desc");
  try {
    const res = await dbCall({ op: "academyFormGet" }, { timeout: 9000, retries: 2 });
    renderForm(res?.form || null);
  } catch (ex) {
    if (desc) desc.textContent = "Не удалось загрузить форму — обновите страницу позже.";
    console.error("Форма Академии:", ex?.code || ex?.message || ex);
  }
}

function collectAnswers() {
  const out = {};
  for (const f of FORM?.fields || []) {
    const el = document.querySelector(`#afFields [data-fid="${f.id}"]`);
    if (!el) continue;
    out[f.id] = f.type === "number" ? (el.value === "" ? "" : Number(el.value)) : el.value.trim();
  }
  return out;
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

/* ---------- Отправка заявления ---------- */
function initApplyForm() {
  const form = document.getElementById("applyForm");
  if (!form) return;
  const errBox = document.getElementById("af_error");
  const submit = document.getElementById("af_submit");
  const refresh = document.getElementById("af_captcha_refresh");
  const clear = document.getElementById("af_clear");
  if (refresh) refresh.onclick = loadCaptcha;

  const showErr = m => { errBox.hidden = false; errBox.textContent = m; toast(m, "bad"); };
  const hideErr = () => { errBox.hidden = true; errBox.textContent = ""; };

  // «Очистить форму» — сброс полей, ошибок и результата проверки статуса
  if (clear) clear.onclick = () => {
    form.reset();
    hideErr();
    document.getElementById("sf_result")?.classList.add("hidden");
    loadCaptcha();
  };

  form.onsubmit = async e => {
    e.preventDefault();
    hideErr();
    if (!FORM) return showErr("Форма ещё не загружена — обновите страницу.");
    if (FORM.open === false) return showErr("Набор в Академию приостановлен.");

    const answers = collectAnswers();
    const bad = validateAnswers(FORM, answers);
    if (bad) return showErr(bad);

    const websiteUrl = document.getElementById("af_website")?.value.trim() ?? ""; // honeypot
    const answer = document.getElementById("af_captcha").value.trim();
    if (!captcha) return showErr("Контрольный вопрос не загружен — нажмите ⟳ и попробуйте снова.");
    if (answer === "") return showErr("Ответьте на контрольный вопрос.");

    const leftMs = lastApplyLeft();
    if (leftMs > 0)
      return showErr(`Заявку можно отправлять не чаще раза в 10 минут. Повторите через ${Math.ceil(leftMs / 60000)} мин.`);

    const original = submit.innerHTML;
    submit.disabled = true;
    submit.innerHTML = "⏳ Отправка...";
    try {
      const res = await dbCall({
        op: "academyApply",
        data: {
          answers,
          websiteUrl,
          fp: browserFp(),
          captcha: { a: captcha.a, b: captcha.b, issuedAt: captcha.issuedAt, mac: captcha.mac, answer: +answer },
        },
      }, { timeout: 15000, retries: 0 });
      markApplied();
      if (res?.submitted === false) { // сработал honeypot — молчаливый «успех»
        form.classList.add("hidden");
        toast("Заявление отправлено", "ok");
        return;
      }
      form.classList.add("hidden");
      const box = document.getElementById("af_result");
      box.classList.remove("hidden");
      box.innerHTML = `<b>Заявление отправлено ✅</b>
        <span>Игрок <b>${esc(res.nick)}</b>, заявка принята на рассмотрение.</span>
        <span class="code">${esc(res.code)}</span>
        <span class="muted">Сохраните код заявки. Статус можно проверить ниже по никнейму — он обновится сразу после решения руководства PTD.</span>
        <button class="btn btn-sm" type="button" id="af_again">Отправить ещё одну заявку</button>`;
      const again = document.getElementById("af_again");
      if (again) again.onclick = () => {
        box.classList.add("hidden");
        form.reset();
        form.classList.remove("hidden");
        loadCaptcha();
      };
      toast("Заявление отправлено!", "ok");
      const sf = document.getElementById("sf_nick");
      if (sf) sf.value = res.nick;
    } catch (ex) {
      showErr(ex?.message || "Не удалось отправить заявление.");
      if (["captcha-wrong", "captcha-invalid", "captcha-expired"].includes(ex?.code)) loadCaptcha();
      if (ex?.code === "recruitment-closed") loadForm(); // набор закрыли только что
    }
    submit.disabled = false;
    submit.innerHTML = original;
  };
}

/* ---------- Проверка статуса по никнейму ---------- */
const ST_CLASS = { pending: "pending", approved: "approved", rejected: "rejected" };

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
      box.classList.remove("hidden");
      box.innerHTML = `
        <div class="status-row">
          <b>${esc(st.nick)}</b>
          <span class="chip ${ST_CLASS[st.status] || "neutral"}">● ${esc(st.statusRu || st.status)}</span>
        </div>
        <span class="muted" style="font-size:12.5px">Подана: ${fmt(st.createdAt)}${st.reviewedAt ? ` · Решение: ${fmt(st.reviewedAt)}` : ""}</span>
        ${st.comment ? `<div class="comment"><b>Комментарий проверяющего${st.reviewedBy ? ` (${esc(st.reviewedBy)})` : ""}:</b><br>${esc(st.comment)}</div>` : ""}
        ${st.status === "pending" ? `<span class="hint">Заявка ещё рассматривается. Проверьте статус позже — решение появится здесь.</span>` : ""}`;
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
initSparkles();
initApplyForm();
initStatusCheck();
loadForm();
loadCaptcha();
