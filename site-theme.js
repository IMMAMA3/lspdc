"use strict";

/* ============================================================
   LSPD Center — тема и визуальные настройки сайта (site_config)
   ============================================================
   Общий модуль главной страницы (landing.js) и кабинета (app.js):
     • нормализация конфигурации (зеркало lib/siteConfig.ts);
     • цвета через CSS-переменные на корне (--accent-color и др.);
     • фон (графит / сетка / точки / свечение);
     • частицы (снег / пыль) — только CSS, без canvas и таймеров;
     • бегущая строка объявлений;
     • звуки интерфейса через Web Audio API (без внешних .mp3);
     • экран «LSPD OS // SYSTEM MAINTENANCE».

   Никаких ключей базы здесь нет: модуль работает только с
   уже полученным объектом настроек из /api/db.
   ============================================================ */

export const SITE_DEFAULTS = {
  theme: { accent: "#3B82F6", preset: "lspd" },
  background: { style: "graphite" },
  particles: "off",
  ticker: { enabled: false, color: "blue", text: "" },
  lockdown: false,
  motion: "default",
  brand: { logo: "LSPD Center", subtitle: "Evolve RP · Saint-Louis", terminal: "LSPD OS" },
  sounds: { enabled: false, click: true, notify: true, login: true },
  serverInfo: { enabled: false, ip: "", sheriff: "", curator: "", commander: "", forum: "", discord: "" },
  maintenance: { enabled: false, reason: "", until: "", allowCurator: true },
};

export const SITE_ACCENTS = [
  { key: "lspd", label: "Классический LSPD Blue", color: "#3B82F6" },
  { key: "emerald", label: "Тактический Изумруд", color: "#10B981" },
  { key: "violet", label: "Кибер-Фиолет", color: "#8B5CF6" },
  { key: "amber", label: "Янтарь / Золото Штаба", color: "#F59E0B" },
  { key: "red", label: "Красный Код (SWAT / Alert)", color: "#EF4444" },
];

export const SITE_BACKGROUNDS = [
  { key: "graphite", label: "Матовый графит", hint: "Спокойный режим без отвлечения" },
  { key: "grid", label: "Тактическая сетка", hint: "Еле заметная инженерная сетка" },
  { key: "dots", label: "Точечная матрица", hint: "Мелкие тактические точки" },
  { key: "glow", label: "Радиальное свечение", hint: "Мягкий свет сверху в цвет темы" },
];

export const SITE_PARTICLES = [
  { key: "off", label: "Выключено", hint: "Статика — без частиц и анимаций" },
  { key: "snow", label: "Зимний снег", hint: "Лёгкий новогодний вайб" },
  { key: "dust", label: "Искры / пыль", hint: "Тактическая пыль в цвет темы" },
];

export const SITE_MOTIONS = [
  { key: "strict", label: "Строгий", hint: "Zero Motion: мгновенные переходы, без бликов" },
  { key: "default", label: "Сбалансированный", hint: "Плавные hover-эффекты по умолчанию" },
  { key: "glass", label: "Ультра-стекло", hint: "Прозрачные карточки и мягкая подсветка" },
];

export const SITE_TICKER_COLORS = [
  { key: "blue", label: "Синий" },
  { key: "yellow", label: "Жёлтый" },
  { key: "red", label: "Красный" },
];

export const SITE_LIMITS = {
  ticker: 240,
  brandLogo: 40,
  brandSubtitle: 60,
  brandTerminal: 32,
  serverField: 48,
  link: 240,
  maintenanceReason: 240,
};

const HEX_RE = /^#[0-9A-Fa-f]{6}$/;

export const escHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const recordOf = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
export const hexOf = (value, fallback) => {
  const text = String(value ?? "").trim().toUpperCase();
  return HEX_RE.test(text) ? text : fallback;
};
const boolOf = (value, fallback) => (value === undefined || value === null ? fallback : value === "true" || value === 1 || value === "1" || value === true);
const textOf = (value, fallback, max) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : fallback;
};
const oneOf = (value, list, fallback) => (list.includes(String(value ?? "")) ? String(value) : fallback);
const linkOf = (value) => {
  let text = String(value ?? "").trim().slice(0, SITE_LIMITS.link);
  if (!text) return "";
  if (!/^https?:\/\//i.test(text)) text = "https://" + text;
  try {
    const url = new URL(text);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "";
    return url.toString().slice(0, SITE_LIMITS.link);
  } catch {
    return "";
  }
};
const isoOf = (value) => {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
};
const accentKeyOf = (color) =>
  SITE_ACCENTS.find((preset) => preset.color.toUpperCase() === color.toUpperCase())?.key || "custom";

/** Нормализация конфигурации на клиенте (зеркало lib/siteConfig.ts). */
export function normSiteConfig(raw) {
  const src = recordOf(raw);
  const theme = recordOf(src.theme);
  const background = recordOf(src.background);
  const ticker = recordOf(src.ticker);
  const brand = recordOf(src.brand);
  const sounds = recordOf(src.sounds);
  const serverInfo = recordOf(src.serverInfo);
  const maintenance = recordOf(src.maintenance);

  const presetByKey = SITE_ACCENTS.find((preset) => preset.key === String(theme.preset || ""));
  const hadAccent = HEX_RE.test(String(theme.accent ?? "").trim().toUpperCase());
  const accent = hexOf(theme.accent, presetByKey?.color || SITE_DEFAULTS.theme.accent);
  const preset = hadAccent || !presetByKey ? accentKeyOf(accent) : presetByKey.key;

  return {
    theme: { accent, preset },
    background: { style: oneOf(background.style, SITE_BACKGROUNDS.map((b) => b.key), "graphite") },
    particles: oneOf(src.particles, SITE_PARTICLES.map((p) => p.key), "off"),
    ticker: {
      enabled: boolOf(ticker.enabled, false),
      color: oneOf(ticker.color, SITE_TICKER_COLORS.map((c) => c.key), "blue"),
      text: textOf(ticker.text, "", SITE_LIMITS.ticker),
    },
    lockdown: boolOf(src.lockdown, false),
    motion: oneOf(src.motion, SITE_MOTIONS.map((m) => m.key), "default"),
    brand: {
      logo: textOf(brand.logo, SITE_DEFAULTS.brand.logo, SITE_LIMITS.brandLogo),
      subtitle: textOf(brand.subtitle, SITE_DEFAULTS.brand.subtitle, SITE_LIMITS.brandSubtitle),
      terminal: textOf(brand.terminal, SITE_DEFAULTS.brand.terminal, SITE_LIMITS.brandTerminal),
    },
    sounds: {
      enabled: boolOf(sounds.enabled, SITE_DEFAULTS.sounds.enabled),
      click: boolOf(sounds.click, SITE_DEFAULTS.sounds.click),
      notify: boolOf(sounds.notify, SITE_DEFAULTS.sounds.notify),
      login: boolOf(sounds.login, SITE_DEFAULTS.sounds.login),
    },
    serverInfo: {
      enabled: boolOf(serverInfo.enabled, SITE_DEFAULTS.serverInfo.enabled),
      ip: textOf(serverInfo.ip, "", SITE_LIMITS.serverField),
      sheriff: textOf(serverInfo.sheriff, "", SITE_LIMITS.serverField),
      curator: textOf(serverInfo.curator, "", SITE_LIMITS.serverField),
      commander: textOf(serverInfo.commander, "", SITE_LIMITS.serverField),
      forum: linkOf(serverInfo.forum),
      discord: linkOf(serverInfo.discord),
    },
    maintenance: {
      enabled: boolOf(maintenance.enabled, false),
      reason: textOf(maintenance.reason, "", SITE_LIMITS.maintenanceReason),
      until: isoOf(maintenance.until),
      allowCurator: boolOf(maintenance.allowCurator, SITE_DEFAULTS.maintenance.allowCurator),
    },
  };
}

export const defaultSiteConfig = () => normSiteConfig(null);

/* ============================================================
   Accent Theme Engine: HEX → CSS-переменные на корне
   ============================================================ */

const hexToRgb = (hex) => {
  const src = hexOf(hex, SITE_DEFAULTS.theme.accent).slice(1);
  const num = parseInt(src, 16);
  return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
};

/** Смещение яркости: amount от -1 (чёрный) до +1 (белый). */
const shadeHex = (hex, amount) => {
  const { r, g, b } = hexToRgb(hex);
  const mix = (channel) => {
    const target = amount < 0 ? 0 : 255;
    const value = Math.round(channel + (target - channel) * Math.abs(amount));
    return Math.max(0, Math.min(255, value));
  };
  const to2 = (value) => value.toString(16).padStart(2, "0").toUpperCase();
  return `#${to2(mix(r))}${to2(mix(g))}${to2(mix(b))}`;
};

/** Контрастный текст для заливки акцентом (#0B1220 или #FFFFFF). */
const contrastInk = ({ r, g, b }) => {
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return lum > 0.62 ? "#0B1220" : "#FFFFFF";
};

/** Палитра акцента — используется панелью для живого превью. */
export function accentPalette(hex) {
  const accent = hexOf(hex, SITE_DEFAULTS.theme.accent);
  const rgb = hexToRgb(accent);
  return {
    accent,
    strong: shadeHex(accent, -0.24),
    light: shadeHex(accent, 0.3),
    soft: `rgba(${rgb.r},${rgb.g},${rgb.b},0.16)`,
    line: `rgba(${rgb.r},${rgb.g},${rgb.b},0.45)`,
    glow: `rgba(${rgb.r},${rgb.g},${rgb.b},0.3)`,
    ink: contrastInk(rgb),
  };
}

/**
 * Применяет конфигурацию к корню документа: только CSS-переменные и
 * data-атрибуты (data-bg / data-motion). Вёрстка и шрифты не меняются.
 */
export function applyTheme(config, root) {
  const cfg = config || SITE_DEFAULTS;
  const doc = typeof document !== "undefined" ? document : null;
  const host = root || (doc && (doc.documentElement || doc.body));
  if (!host || !host.style) return;
  const palette = accentPalette(cfg.theme?.accent);
  host.style.setProperty("--accent-color", palette.accent);
  host.style.setProperty("--accent-strong", palette.strong);
  host.style.setProperty("--accent-light", palette.light);
  host.style.setProperty("--accent-soft", palette.soft);
  host.style.setProperty("--accent-line", palette.line);
  host.style.setProperty("--accent-glow", palette.glow);
  host.style.setProperty("--accent-ink", palette.ink);
  const rgb = hexToRgb(palette.accent);
  host.style.setProperty("--accent-rgb", `${rgb.r},${rgb.g},${rgb.b}`);
  if (host.dataset) {
    host.dataset.bg = cfg.background?.style || "graphite";
    host.dataset.motion = cfg.motion || "default";
  }
}

/* ============================================================
   Атмосферные частицы: только CSS-анимации, без canvas и таймеров
   ============================================================ */

const particleRuns = new WeakMap();
let particlePauseBound = false;

/* Пауза частиц при скрытии вкладки: анимации останавливаются, GPU отдыхает */
function bindParticlePause() {
  if (particlePauseBound) return;
  if (typeof document === "undefined" || !document.addEventListener) return;
  particlePauseBound = true;
  const sync = () => {
    const root = document.documentElement;
    if (!root) return;
    if (document.hidden) root.setAttribute("data-fx-paused", "");
    else root.removeAttribute("data-fx-paused");
  };
  document.addEventListener("visibilitychange", sync);
  sync();
}

export function applyParticles(config, doc) {
  const cfg = config || SITE_DEFAULTS;
  const d = doc || (typeof document !== "undefined" ? document : null);
  if (!d || !d.body || typeof d.createElement !== "function") return;
  const style = cfg.particles === "snow" || cfg.particles === "dust" ? cfg.particles : "off";
  let box = typeof d.getElementById === "function" ? d.getElementById("siteParticles") : null;

  if (style === "off") {
    if (box && box.parentNode && typeof box.parentNode.removeChild === "function") box.parentNode.removeChild(box);
    else if (box && typeof box.remove === "function") box.remove();
    return;
  }

  if (!box) {
    box = d.createElement("div");
    box.id = "siteParticles";
    box.className = "site-particles";
    if (box.setAttribute) box.setAttribute("aria-hidden", "true");
    d.body.appendChild(box);
  }

  const signature = `${style}|${(typeof window !== "undefined" && window.innerWidth) || 1280}`;
  if (particleRuns.get(box) === signature) return; // не пересобираем на каждом sync
  particleRuns.set(box, signature);

  box.className = `site-particles particles-${style}`;
  const count = (typeof window !== "undefined" && window.innerWidth) < 760 ? 12 : 22;
  const html = [];
  for (let i = 0; i < count; i++) {
    const size = style === "snow" ? 2 + Math.random() * 3 : 1.5 + Math.random() * 2;
    const distance = style === "snow" ? 9 + Math.random() * 10 : 5 + Math.random() * 8;
    const drift = Math.round(Math.random() * 120 - 60);
    html.push(
      `<span class="fx-${style}" style="left:${(Math.random() * 100).toFixed(2)}%;` +
        `top:${(Math.random() * 100).toFixed(2)}%;width:${size.toFixed(1)}px;height:${size.toFixed(1)}px;` +
        `animation-duration:${distance.toFixed(2)}s;animation-delay:${(-Math.random() * distance).toFixed(2)}s;` +
        `--drift:${drift}px;--dx:${Math.round(drift * 0.45)}px"></span>`,
    );
  }
  box.innerHTML = html.join("");
  bindParticlePause();
}

/* ============================================================
   Бегущая строка объявлений (главная и /ptd)
   ============================================================ */

export function renderTicker(el, config) {
  if (!el) return;
  const cfg = config || SITE_DEFAULTS;
  const ticker = cfg.ticker || {};
  const text = String(ticker.text || "").trim();
  if (!ticker.enabled || !text) {
    if ("hidden" in el) el.hidden = true;
    el.innerHTML = "";
    el.className = "site-ticker";
    return;
  }
  if ("hidden" in el) el.hidden = false;
  el.className = `site-ticker ticker-${ticker.color || "blue"}`;
  el.innerHTML =
    `<span class="ticker-badge">LSPD · INFO</span>` +
    `<div class="ticker-track"><span class="ticker-run">${escHtml(text)}</span></div>` +
    `<span class="ticker-live" aria-hidden="true"></span>`;
}

/* ============================================================
   Шапка: логотип и подзаголовок
   ============================================================ */

export const brandLogoShort = (logo) => {
  const text = String(logo || "").trim() || SITE_DEFAULTS.brand.logo;
  return text.replace(/^LSPD\s*(?:·|\||-|:)?\s*/i, "").trim() || "Center";
};

export const brandSubtitle = (subtitle) => {
  const text = String(subtitle || "").trim() || SITE_DEFAULTS.brand.subtitle;
  return `· ${text}`;
};

/* ============================================================
   UI Sound FX: Web Audio API, без внешних .mp3 (никаких 404)
   ============================================================ */

let audioCtx = null;

export function createUiSounds(getConfig) {
  const ensure = () => {
    if (typeof window === "undefined") return null;
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return null;
    try {
      if (!audioCtx) audioCtx = new Ctor();
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
      return audioCtx;
    } catch {
      return null;
    }
  };

  const tone = (freq, duration, { type = "sine", gain = 0.04, delay = 0, slide = 0 } = {}) => {
    const ctx = ensure();
    if (!ctx) return;
    try {
      const start = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const amp = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, start);
      if (slide) osc.frequency.exponentialRampToValueAtTime(Math.max(40, slide), start + duration);
      amp.gain.setValueAtTime(0.0001, start);
      amp.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain), start + 0.012);
      amp.gain.exponentialRampToValueAtTime(0.0001, start + duration);
      osc.connect(amp);
      amp.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + duration + 0.03);
    } catch {
      /* звук не критичен: интерфейс продолжает работать */
    }
  };

  const config = () => {
    try {
      const value = typeof getConfig === "function" ? getConfig() : getConfig;
      return normSiteConfig(value || SITE_DEFAULTS);
    } catch {
      return SITE_DEFAULTS;
    }
  };
  const on = (key) => {
    const s = config().sounds || {};
    return Boolean(s.enabled && s[key]);
  };

  const clickTone = () => tone(880, 0.055, { type: "triangle", gain: 0.022, slide: 700 });
  const notifyTone = () => {
    tone(659.25, 0.1, { type: "sine", gain: 0.03 });
    tone(987.77, 0.16, { type: "sine", gain: 0.028, delay: 0.09 });
  };
  const loginTone = () => {
    tone(523.25, 0.11, { type: "triangle", gain: 0.03 });
    tone(783.99, 0.14, { type: "triangle", gain: 0.03, delay: 0.1 });
    tone(1046.5, 0.2, { type: "sine", gain: 0.026, delay: 0.2 });
  };

  return {
    /** Разблокировка AudioContext по первому жесту пользователя. */
    unlock() {
      ensure();
    },
    click() {
      if (on("click")) clickTone();
    },
    notify() {
      if (on("notify")) notifyTone();
    },
    login() {
      if (on("login")) loginTone();
    },
    /** Проверка звука в панели — играет даже при выключенном мастере. */
    test(kind) {
      if (kind === "notify") notifyTone();
      else if (kind === "login") loginTone();
      else clickTone();
    },
  };
}

/* ============================================================
   Технические работы: таймер и разметка экрана
   ============================================================ */

const pad2 = (value) => String(Math.max(0, Math.floor(value))).padStart(2, "0");

export function countdownParts(until) {
  const ms = Date.parse(String(until || ""));
  if (!Number.isFinite(ms)) return null;
  const left = ms - Date.now();
  if (left <= 0) return { done: true };
  const total = Math.floor(left / 1000);
  return {
    done: false,
    days: Math.floor(total / 86400),
    hours: Math.floor((total % 86400) / 3600),
    minutes: Math.floor((total % 3600) / 60),
    seconds: total % 60,
  };
}

export function countdownHtml(until) {
  const parts = countdownParts(until);
  if (!parts) return "";
  if (parts.done) return `<div class="maintenance-timer done"><b>Работы завершаются…</b></div>`;
  const cells = [
    ["days", "дн.", parts.days],
    ["hours", "ч.", parts.hours],
    ["minutes", "мин.", parts.minutes],
    ["seconds", "сек.", parts.seconds],
  ];
  return `<div class="maintenance-timer">${cells
    .map(([key, label, value]) => `<span class="timer-cell timer-${key}"><b>${pad2(value)}</b><span>${label}</span></span>`)
    .join("")}</div>`;
}

/** Обновляет все таймеры внутри контейнера (раз в секунду). */
export function tickCountdowns(root) {
  const doc = root || (typeof document !== "undefined" ? document : null);
  if (!doc || typeof doc.querySelectorAll !== "function") return;
  doc.querySelectorAll("[data-countdown]").forEach((el) => {
    el.innerHTML = countdownHtml(el.dataset.countdown);
  });
}

/** Разметка экрана «LSPD OS // SYSTEM MAINTENANCE». */
export function maintenanceMarkup(config, { loginHref = "ptd/", inline = false } = {}) {
  const cfg = config || SITE_DEFAULTS;
  const m = cfg.maintenance || {};
  const reason = m.reason
    ? escHtml(m.reason)
    : "Портал временно закрыт на техническое обслуживание. Скоро вернёмся.";
  const login = loginHref
    ? `<div class="maintenance-actions"><a class="btn btn-primary shine" href="${escHtml(loginHref)}">Вход для руководства <span class="arrow">→</span></a></div>`
    : "";
  const note = `Developer${m.allowCurator ? " и Curator of PTD" : ""} могут войти в LSPD OS и продолжить управление сайтом.`;
  return `<div class="maintenance-box${inline ? " is-inline" : ""}">
    <span class="maintenance-code">LSPD OS // SYSTEM MAINTENANCE</span>
    <h1 class="maintenance-title">Технические работы</h1>
    <p class="maintenance-reason">${reason}</p>
    ${m.until ? `<div data-countdown="${escHtml(m.until)}">${countdownHtml(m.until)}</div>` : ""}
    ${login}
    <span class="maintenance-note">${note}</span>
  </div>`;
}
