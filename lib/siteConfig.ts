/**
 * ============================================================
 *  LSPD Center — конфигуратор сайта (Dev Settings)
 * ============================================================
 *  Единый JSON-объект в PostgreSQL: public.app_settings
 *  (key = site_config). Правит ТОЛЬКО Developer на вкладке
 *  «Конфигуратор сайта» (/ptd → «Конфигуратор сайта»).
 *
 *  Читают настройки все страницы:
 *    • op=siteConfigGet   — публичный ответ (тема при загрузке);
 *    • op=sync            — вместе со снимком кабинета;
 *    • op=academyFormGet  — главная страница получает тему
 *                           одним запросом вместе с формами.
 *
 *  Любое поле нормализуется на сервере: мусор (неизвестный цвет,
 *  чужая ссылка, слишком длинный текст) не попадёт в базу и не
 *  сломает вёрстку. Если записи ещё нет — возвращаются безопасные
 *  значения по умолчанию.
 * ============================================================
 */

/** Ключ настройки в app_settings. */
export const SITE_CONFIG_KEY = "site_config";

export type SiteBgStyle = "graphite" | "grid" | "dots" | "glow";
export type SiteParticles = "off" | "snow" | "dust";
export type SiteMotion = "strict" | "default" | "glass";
export type SiteTickerColor = "blue" | "yellow" | "red";

/** Полная конфигурация портала. */
export interface SiteConfig {
  /** 1. Глобальная цветовая тема (Accent Theme Engine). */
  theme: { accent: string; preset: string };
  /** 2. Фон и текстура экрана. */
  background: { style: SiteBgStyle };
  /** 3. Атмосферные частицы. */
  particles: SiteParticles;
  /** 4. Бегущая строка объявлений. */
  ticker: { enabled: boolean; color: SiteTickerColor; text: string };
  /** 5. Режим ЧС / боевой тревоги. */
  lockdown: boolean;
  /** 6. Интенсивность анимаций. */
  motion: SiteMotion;
  /** 7. Шапка и логотип. */
  brand: { logo: string; subtitle: string; terminal: string };
  /** 8. Звуки интерфейса (Web Audio API, без mp3). */
  sounds: { enabled: boolean; click: boolean; notify: boolean; login: boolean; volume?: number };
  /** 9. Виджет «Информация о сервере и руководстве». */
  serverInfo: {
    enabled: boolean;
    ip: string;
    sheriff: string;
    curator: string;
    commander: string;
    forum: string;
    discord: string;
  };
  /** 10. Технические работы. */
  maintenance: { enabled: boolean; reason: string; until: string; allowCurator: boolean };
  /** 11–17. Дизайн и геометрия (расширение). */
  geometry?: { secondary: string; radius: number; borderIntensity: number; density: string; fontScale: number; navbar: string };
  /** 18–23. Интерактив и фишки. */
  interactive?: { cursorSpotlight: boolean; scanlines: boolean; easterEgg: boolean };
  countdown?: { title: string; until: string };
  poll?: { question: string; options: string[] };
  /** 24–29. Главная страница и приём заявок. */
  recruit?: { academyOpen: boolean; contractOpen: boolean; minLvlAcademy: number; minLvlContract: number; cooldownMin: number };
  social?: { url: string; label: string };
  /** 30–35. Отдел PTD, выплаты и защита. */
  staff?: { mvp: string };
  payout?: { baseExam: number; multiplier: number; strictProof: boolean };
  notify?: { pushToasts: boolean };
  security?: { watermark: boolean };
  config?: { version: number };
}

/** Готовые пресеты акцентного цвета (порядок = порядок в панели). */
export const SITE_ACCENTS: Array<{ key: string; label: string; color: string }> = [
  { key: "lspd", label: "Классический LSPD Blue", color: "#3B82F6" },
  { key: "emerald", label: "Тактический Изумруд", color: "#10B981" },
  { key: "violet", label: "Кибер-Фиолет", color: "#8B5CF6" },
  { key: "amber", label: "Янтарь / Золото Штаба", color: "#F59E0B" },
  { key: "red", label: "Красный Код (SWAT / Alert)", color: "#EF4444" },
];

/** Допустимые значения перечислений. */
export const SITE_BACKGROUNDS: SiteBgStyle[] = ["graphite", "grid", "dots", "glow"];
export const SITE_PARTICLES: SiteParticles[] = ["off", "snow", "dust"];
export const SITE_MOTIONS: SiteMotion[] = ["strict", "default", "glass"];
export const SITE_TICKER_COLORS: SiteTickerColor[] = ["blue", "yellow", "red"];

/** Ограничения длины — совпадают с maxlength в панели. */
export const SITE_LIMITS = {
  ticker: 240,
  brandLogo: 40,
  brandSubtitle: 60,
  brandTerminal: 32,
  serverField: 48,
  link: 240,
  maintenanceReason: 240,
};

/** Безопасные значения по умолчанию (используются, если строки в БД ещё нет). */
export const DEFAULT_SITE_CONFIG: SiteConfig = {
  theme: { accent: "#3B82F6", preset: "lspd" },
  background: { style: "graphite" },
  particles: "off",
  ticker: { enabled: false, color: "blue", text: "" },
  lockdown: false,
  motion: "default",
  brand: {
    logo: "LSPD Center",
    subtitle: "Evolve RP · Saint-Louis",
    terminal: "LSPD OS",
  },
  sounds: { enabled: false, click: true, notify: true, login: true, volume: 65 },
  serverInfo: {
    enabled: false,
    ip: "",
    sheriff: "",
    curator: "",
    commander: "",
    forum: "",
    discord: "",
  },
  maintenance: { enabled: false, reason: "", until: "", allowCurator: true },
};

const HEX_RE = /^#[0-9A-Fa-f]{6}$/;

const recordOf = (value: unknown): Record<string, any> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {};

const hexOf = (value: unknown, fallback: string): string => {
  const text = String(value ?? "").trim().toUpperCase();
  return HEX_RE.test(text) ? text : fallback;
};

const boolOf = (value: unknown, fallback: boolean): boolean => {
  if (value === undefined || value === null) return fallback;
  return value === true || value === "true" || value === 1 || value === "1";
};

const textOf = (value: unknown, fallback: string, max: number): string => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text ? text.slice(0, max) : fallback;
};

const oneOf = <T extends string>(value: unknown, list: readonly T[], fallback: T): T => {
  const text = String(value ?? "") as T;
  return list.includes(text) ? text : fallback;
};

/** Ссылка: пусто / http(s) / «discord.gg/…» → безопасный абсолютный URL. */
const linkOf = (value: unknown): string => {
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

/** Дата ISO: некорректная строка → пусто (таймер не показывается). */
const isoOf = (value: unknown): string => {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
};

const accentKeyOf = (color: string): string =>
  SITE_ACCENTS.find((preset) => preset.color.toUpperCase() === color.toUpperCase())?.key || "custom";

/**
 * Приводит любые данные к строгому виду. Пресет акцента считается
 * валидным только тогда, когда цвет совпадает с его палитрой —
 * поэтому «свой HEX» никогда не превращается в чужой пресет.
 */
const numOf = (value: unknown, fallback: number, min: number, max: number): number => {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
};
const densityOf = (value: unknown, fallback: string): string =>
  ["compact", "normal"].includes(String(value ?? "")) ? String(value) : fallback;
const scaleOf = (value: unknown, fallback: number): number => {
  const num = Number(value);
  return [90, 100, 110].includes(num) ? num : fallback;
};
const navbarOf = (value: unknown, fallback: string): string =>
  ["sticky", "floating"].includes(String(value ?? "")) ? String(value) : fallback;
const multiOf = (value: unknown, fallback: number): number => {
  const num = Number(value);
  return [1, 1.5, 2].includes(num) ? num : fallback;
};
const optionsOf = (value: unknown, max: number, len: number): string[] => {
  const list = Array.isArray(value) ? value : [];
  return list.slice(0, max).map((item) => String(item ?? "").replace(/\s+/g, " ").trim().slice(0, len));
};

export function normalizeSiteConfig(raw: unknown): SiteConfig {
  const src = recordOf(raw);
  const theme = recordOf(src.theme);
  const background = recordOf(src.background);
  const ticker = recordOf(src.ticker);
  const brand = recordOf(src.brand);
  const sounds = recordOf(src.sounds);
  const serverInfo = recordOf(src.serverInfo);
  const maintenance = recordOf(src.maintenance);
  const geometry = recordOf(src.geometry);
  const interactive = recordOf(src.interactive);
  const countdown = recordOf(src.countdown);
  const poll = recordOf(src.poll);
  const recruit = recordOf(src.recruit);
  const social = recordOf(src.social);
  const staff = recordOf(src.staff);
  const payout = recordOf(src.payout);
  const notify = recordOf(src.notify);
  const security = recordOf(src.security);
  const config = recordOf(src.config);

  const presetByKey = SITE_ACCENTS.find((preset) => preset.key === String(theme.preset || ""));
  const hadAccent = HEX_RE.test(String(theme.accent ?? "").trim().toUpperCase());
  const accent = hexOf(theme.accent, presetByKey?.color || DEFAULT_SITE_CONFIG.theme.accent);
  const preset = hadAccent || !presetByKey ? accentKeyOf(accent) : presetByKey.key;

  return {
    theme: { accent, preset },
    background: { style: oneOf<SiteBgStyle>(background.style, SITE_BACKGROUNDS, "graphite") },
    particles: oneOf<SiteParticles>(src.particles, SITE_PARTICLES, "off"),
    ticker: {
      enabled: boolOf(ticker.enabled, false),
      color: oneOf<SiteTickerColor>(ticker.color, SITE_TICKER_COLORS, "blue"),
      text: textOf(ticker.text, "", SITE_LIMITS.ticker),
    },
    lockdown: boolOf(src.lockdown, false),
    motion: oneOf<SiteMotion>(src.motion, SITE_MOTIONS, "default"),
    brand: {
      logo: textOf(brand.logo, DEFAULT_SITE_CONFIG.brand.logo, SITE_LIMITS.brandLogo),
      subtitle: textOf(brand.subtitle, DEFAULT_SITE_CONFIG.brand.subtitle, SITE_LIMITS.brandSubtitle),
      terminal: textOf(brand.terminal, DEFAULT_SITE_CONFIG.brand.terminal, SITE_LIMITS.brandTerminal),
    },
    sounds: {
      enabled: boolOf(sounds.enabled, DEFAULT_SITE_CONFIG.sounds.enabled),
      click: boolOf(sounds.click, DEFAULT_SITE_CONFIG.sounds.click),
      notify: boolOf(sounds.notify, DEFAULT_SITE_CONFIG.sounds.notify),
      login: boolOf(sounds.login, DEFAULT_SITE_CONFIG.sounds.login),
      volume: numOf(sounds.volume, 65, 10, 100),
    },
    serverInfo: {
      enabled: boolOf(serverInfo.enabled, DEFAULT_SITE_CONFIG.serverInfo.enabled),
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
      allowCurator: boolOf(maintenance.allowCurator, DEFAULT_SITE_CONFIG.maintenance.allowCurator),
    },
    /* ---- 11–35. Расширенные настройки (Dev Settings) ---- */
    geometry: {
      secondary: hexOf(geometry.secondary, "#8B5CF6"),
      radius: numOf(geometry.radius, 12, 4, 20),
      borderIntensity: numOf(geometry.borderIntensity, 10, 5, 30),
      density: densityOf(geometry.density, "normal"),
      fontScale: scaleOf(geometry.fontScale, 100),
      navbar: navbarOf(geometry.navbar, "sticky"),
    },
    interactive: {
      cursorSpotlight: boolOf(interactive.cursorSpotlight, false),
      scanlines: boolOf(interactive.scanlines, false),
      easterEgg: boolOf(interactive.easterEgg, true),
    },
    countdown: {
      title: textOf(countdown.title, "", 80),
      until: isoOf(countdown.until),
    },
    poll: {
      question: textOf(poll.question, "", 120),
      options: optionsOf(poll.options, 3, 48),
    },
    recruit: {
      academyOpen: boolOf(recruit.academyOpen, true),
      contractOpen: boolOf(recruit.contractOpen, true),
      minLvlAcademy: numOf(recruit.minLvlAcademy, 1, 1, 99),
      minLvlContract: numOf(recruit.minLvlContract, 1, 1, 99),
      cooldownMin: numOf(recruit.cooldownMin, 15, 0, 1440),
    },
    social: {
      url: linkOf(social.url),
      label: textOf(social.label, "", 32),
    },
    staff: { mvp: textOf(staff.mvp, "", SITE_LIMITS.serverField) },
    payout: {
      baseExam: numOf(payout.baseExam, 0, 0, 1_000_000),
      multiplier: multiOf(payout.multiplier, 1),
      strictProof: boolOf(payout.strictProof, false),
    },
    notify: { pushToasts: boolOf(notify.pushToasts, true) },
    security: { watermark: boolOf(security.watermark, false) },
    config: { version: numOf(config.version, 1, 0, 1_000_000) },
  };
}

/** Дефолтная конфигурация (если строки в БД ещё нет). */
export const defaultSiteConfig = (): SiteConfig => normalizeSiteConfig(null);

/** Пресеты для клиента (панель и тема). */
export const siteAccentPresets = (): Array<{ key: string; label: string; color: string }> =>
  SITE_ACCENTS.map((preset) => ({ ...preset }));

/** Разрешён ли вход в кабинет при включённых тех. работах. */
export function maintenanceAllowed(position: string, config: SiteConfig): boolean {
  if (!config.maintenance.enabled) return true;
  if (position === "developer") return true;
  if (config.maintenance.allowCurator && position === "curator") return true;
  return false;
}
