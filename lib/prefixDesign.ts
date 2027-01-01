/**
 * ============================================================
 *  LSPD Center — дизайн префиксов (бейджей) должностей
 * ============================================================
 *  Настройки хранятся в PostgreSQL: public.app_settings
 *  (key = role_prefixes, JSONB). Правит только Developer на вкладке
 *  «Дизайн префиксов» (/ptd/prefixes), читают все вошедшие —
 *  бейджи показываются в шапке профиля, таблице состава, отчётах
 *  и модальных окнах.
 *
 *  Серверная нормализация защищает интерфейс от мусора:
 *  любое поле приводится к допустимому значению или к дефолту.
 * ============================================================
 */
import { POSITIONS } from "./rbac";

/** Одна настройка префикса (бейджа) должности. */
export interface PrefixDesign {
  text: string;
  icon: string;
  color: string;
  from: string;
  to: string;
  glow: number;
  shine: boolean;
  pulse: boolean;
}

/** Ключ настройки в app_settings. */
export const PREFIX_SETTING_KEY = "role_prefixes";

/** Допустимый набор иконок (ключи повторяют клиентский набор в app.js). */
export const ICON_KEYS: string[] = [
  "king", "shield", "guard", "star", "terminal", "arrow", "target", "cap",
  "cup", "code", "bolt", "fire", "key", "lock", "gem", "jet", "flag", "eye",
];

/** Префиксы по умолчанию — совпадают с премиальным видом LSPD OS.
    Текст берём из POSITIONS, чтобы название должности никогда не расходилось. */
export const PREFIX_DEFAULTS: Record<string, PrefixDesign> = {
  student: {
    text: POSITIONS.student.title, icon: "cap",
    color: "#CBD5E1", from: "#94A3B8", to: "#64748B",
    glow: 0, shine: false, pulse: false,
  },
  officer: {
    text: POSITIONS.officer.title, icon: "shield",
    color: "#93C5FD", from: "#3B82F6", to: "#2563EB",
    glow: 0, shine: false, pulse: false,
  },
  instructor: {
    text: POSITIONS.instructor.title, icon: "guard",
    color: "#7DD3FC", from: "#0EA5E9", to: "#0891B2",
    glow: 0, shine: false, pulse: false,
  },
  dc: {
    text: POSITIONS.dc.title, icon: "star",
    color: "#A5B4FC", from: "#6366F1", to: "#4F46E5",
    glow: 15, shine: false, pulse: false,
  },
  commander: {
    text: POSITIONS.commander.title, icon: "bolt",
    color: "#C4B5FD", from: "#8B5CF6", to: "#6D28D9",
    glow: 30, shine: false, pulse: false,
  },
  assistant_curator: {
    text: POSITIONS.assistant_curator.title, icon: "cup",
    color: "#F0ABFC", from: "#D946EF", to: "#A855F7",
    glow: 45, shine: true, pulse: false,
  },
  curator: {
    text: POSITIONS.curator.title, icon: "king",
    color: "#FCD34D", from: "#F59E0B", to: "#C99A3C",
    glow: 55, shine: true, pulse: true,
  },
  developer: {
    text: POSITIONS.developer.title, icon: "terminal",
    color: "#E6EAF2", from: "#6F55B8", to: "#9C5480",
    glow: 70, shine: true, pulse: true,
  },
};

const HEX_RE = /^#[0-9A-Fa-f]{6}$/;

const hexOf = (value: unknown, fallback: string): string => {
  const text = String(value ?? "").trim().toUpperCase();
  return HEX_RE.test(text) ? text : fallback;
};

const numOf = (value: unknown, fallback: number, min: number, max: number): number => {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.round(num)));
};

const boolOf = (value: unknown, fallback: boolean): boolean => {
  if (value === undefined || value === null) return fallback;
  return value === true || value === "true" || value === 1;
};

/** Приводит любые данные к строгому виду: 8 должностей, допустимые поля. */
export function normalizePrefixes(raw: unknown): Record<string, PrefixDesign> {
  const src = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const out: Record<string, PrefixDesign> = {};
  for (const key of Object.keys(POSITIONS)) {
    const def = PREFIX_DEFAULTS[key];
    const value = src[key] && typeof src[key] === "object" ? (src[key] as Record<string, unknown>) : {};
    const icon = String(value.icon ?? "").trim();
    const text = String(value.text ?? def.text).trim().slice(0, 32);
    out[key] = {
      text: text || def.text,
      icon: ICON_KEYS.includes(icon) ? icon : def.icon,
      color: hexOf(value.color, def.color),
      from: hexOf(value.from, def.from),
      to: hexOf(value.to, def.to),
      glow: numOf(value.glow, def.glow, 0, 100),
      shine: boolOf(value.shine, def.shine),
      pulse: boolOf(value.pulse, def.pulse),
    };
  }
  return out;
}

/** Дефолтные префиксы (если в базе ещё нет строки). */
export const defaultPrefixes = (): Record<string, PrefixDesign> => normalizePrefixes(null);

/** Ключи иконок — для клиента и проверок. */
export const prefixIconKeys = (): string[] => ICON_KEYS.slice();
