"use strict";

/* ============ LSPD Center — публичная главная страница (Evolve RP) ============ */
/* Без авторизации: hero, требования, форма заявления в Полицейскую Академию
   и проверка статуса. Серверный шлюз — тот же /api/db (Vercel). */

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
   Авторитетная проверка остаётся на сервере (api/db.js, Firestore academy_rl),
   здесь лишь не тратим запрос пользователя впустую. */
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

/* ---------- Отправка заявления ---------- */
const NICK_RE = /^[A-Za-zА-Яа-яЁё]{2,20}_[A-Za-zА-Яа-яЁё]{2,20}$/;

function initApplyForm() {
  const form = document.getElementById("applyForm");
  if (!form) return;
  const errBox = document.getElementById("af_error");
  const submit = document.getElementById("af_submit");
  const refresh = document.getElementById("af_captcha_refresh");
  if (refresh) refresh.onclick = loadCaptcha;

  const showErr = m => { errBox.hidden = false; errBox.textContent = m; toast(m, "bad"); };
  const hideErr = () => { errBox.hidden = true; errBox.textContent = ""; };

  form.onsubmit = async e => {
    e.preventDefault();
    hideErr();
    const val = id => document.getElementById(id)?.value.trim() ?? "";
    const nick = val("af_nick");
    const age = Math.round(+val("af_age") || 0);
    const level = Math.round(+val("af_level") || 0);
    const statShot = val("af_stat"), licShot = val("af_lic"), skillShot = val("af_skill");
    const contact = val("af_contact"), about = val("af_about");
    const websiteUrl = val("af_website"); // honeypot — должен остаться пустым
    const answer = val("af_captcha");

    if (!NICK_RE.test(nick)) return showErr("Никнейм должен быть формата «Имя_Фамилия».");
    if (age < 12 || age > 80) return showErr("Укажите возраст (OOC) от 12 до 80.");
    if (level < 1 || level > 100) return showErr("Укажите игровой уровень (LVL) от 1 до 100.");
    for (const [u, n] of [[statShot, "статистики / паспорта"], [licShot, "лицензий"], [skillShot, "выписки из тира"]]) {
      if (!/^https:\/\//i.test(u)) return showErr(`Скриншот ${n}: вставьте ссылку https:// (Imgur или Yapx).`);
    }
    if (contact.length < 3) return showErr("Укажите ссылку на VK или Discord.");
    if (about.length < 20) return showErr("Опишите подробнее, почему хотите вступить в LSPD.");
    if (!captcha) return showErr("Контрольный вопрос не загружен — нажмите ⟳ и попробуйте снова.");
    if (answer === "") return showErr("Ответьте на контрольный вопрос.");

    // Клиентский rate limit (localStorage): сервер дополнительно проверит свой лимит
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
          nick, age, level, statShot, licShot, skillShot, contact, about,
          websiteUrl, fp: browserFp(),
          captcha: { a: captcha.a, b: captcha.b, issuedAt: captcha.issuedAt, mac: captcha.mac, answer: +answer },
        },
      }, { timeout: 15000, retries: 0 });
      markApplied(); // фиксируем время отправки для клиентского кулдауна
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
      if (sf) sf.value = nick;
    } catch (ex) {
      showErr(ex?.message || "Не удалось отправить заявление.");
      if (["captcha-wrong", "captcha-invalid", "captcha-expired"].includes(ex?.code)) loadCaptcha();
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
loadCaptcha();
