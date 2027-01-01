/**
 * ============================================================
 *  LSPD Center — серверный клиент Supabase (PostgreSQL)
 * ============================================================
 *  Модуль используется ТОЛЬКО в Vercel Functions (/api/*).
 *  В браузер он не попадает: в клиентском коде нет ни импортов
 *  supabase-js, ни ключей. Все запросы к базе идут через
 *  серверный шлюз /api/db.
 *
 *  Переменные окружения (Vercel → Project → Settings → Environment Variables):
 *    SUPABASE_URL              — https://<project-ref>.supabase.co
 *    SUPABASE_SERVICE_ROLE_KEY — новый секретный ключ sb_secret_… (или service_role JWT)
 *
 *  service_role обходит RLS, поэтому таблицы закрыты для anon/authenticated
 *  (см. supabase/schema.sql): из браузера прочитать данные невозможно.
 * ============================================================
 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/** Имена переменных окружения, которые принимаются как «URL проекта». */
const URL_VARS = ["SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_URL", "SUPABASE_PROJECT_URL"];
/** Имена переменных окружения, которые принимаются как «секретный ключ». */
const KEY_VARS = [
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_SERVICE_KEY",
  "SUPABASE_SECRET_KEY",
  "SUPABASE_KEY",
];

/** Таймаут одного запроса к Supabase (мс). Холодный старт не должен «вешать» функцию. */
const REQUEST_TIMEOUT_MS = 12000;

function readEnv(names: string[]): string {
  for (const name of names) {
    const value = process.env[name];
    if (value && String(value).trim()) return String(value).trim();
  }
  return "";
}

/** Нормализованный URL проекта Supabase (без завершающего слэша). */
export function supabaseUrl(): string {
  let url = readEnv(URL_VARS);
  if (!url) return "";
  if (!/^https?:\/\//i.test(url)) url = "https://" + url;
  return url.replace(/\/+$/, "");
}

/** Секретный серверный ключ (service_role / sb_secret_…). */
export function supabaseServiceKey(): string {
  return readEnv(KEY_VARS);
}

/** Настроен ли проект (есть и URL, и ключ). */
export const isSupabaseConfigured = (): boolean => Boolean(supabaseUrl() && supabaseServiceKey());

/** Ошибка конфигурации — отдаётся клиенту как понятное сообщение, а не 500-стек. */
export class SupabaseConfigError extends Error {
  code = "internal";
  constructor(message: string) {
    super(message);
    this.name = "SupabaseConfigError";
  }
}

/** Ref проекта (используется как детерминированный фолбэк для SESSION_SECRET). */
export function supabaseProjectRef(): string {
  const url = supabaseUrl();
  const m = /^https?:\/\/([a-z0-9-]+)\.supabase\./i.exec(url);
  return m ? m[1] : "";
}

/** fetch с таймаутом: «зависший» запрос превращается в понятную ошибку. */
const fetchWithTimeout: typeof fetch = async (input: any, init: any = {}) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
};

let cachedClient: SupabaseClient | null = null;
let cachedKey = "";

/**
 * Единственный (на инстанс функции) клиент Supabase с правами service_role.
 * Клиент переиспользуется между «тёплыми» вызовами — это заметно ускоряет
 * повторные запросы и снижает нагрузку на пул соединений Postgres.
 */
export function getSupabase(): SupabaseClient {
  const url = supabaseUrl();
  const key = supabaseServiceKey();

  if (!url || !key) {
    throw new SupabaseConfigError(
      "База не настроена: задайте переменные окружения SUPABASE_URL и SUPABASE_SERVICE_ROLE_KEY " +
      "в настройках проекта Vercel (Settings → Environment Variables) и перезапустите деплой.",
    );
  }
  // Ключ мог смениться (reconnect) — пересоздаём клиент.
  if (cachedClient && cachedKey === key) return cachedClient;

  cachedClient = createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    db: { schema: "public" },
    global: {
      fetch: fetchWithTimeout,
      headers: { "x-application-name": "lspd-center" },
    },
  });
  cachedKey = key;
  return cachedClient;
}

/** Короткая диагностика конфигурации (без утечки секрета) — для /api/health. */
export function supabaseDiagnostics(): Record<string, unknown> {
  const key = supabaseServiceKey();
  return {
    configured: isSupabaseConfigured(),
    url: supabaseUrl() ? supabaseUrl().replace(/\/\/([^.]+)\./, "//$1.") : "",
    projectRef: supabaseProjectRef(),
    keyType: !key ? "none" : key.startsWith("sb_secret_") ? "sb_secret" : key.startsWith("sb_publishable_") ? "publishable(!)" : "jwt",
    node: process.version,
  };
}
