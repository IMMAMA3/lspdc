/**
 * ============================================================
 *  LSPD Center — серверная предзагрузка site_config (Edge)
 * ============================================================
 *  У проекта нет Next.js, поэтому роль SSR-провайдера выполняет
 *  Vercel Edge Middleware: до отдачи index.html он читает
 *  app_settings.site_config из Supabase и вставляет объект в
 *  первый HTML-ответ как window.__LSPD_SITE_SERVER_CONFIG__.
 *
 *  site-bootstrap.js в <head> применяет эти значения СРАЗУ,
 *  до первой отрисовки — первый посетитель тоже не видит
 *  стандартную тему ни одного кадра.
 *
 *  Любая ошибка/таймаут → отдаём обычный HTML, а клиентский
 *  bootstrap добирает конфиг из localStorage или /api/db.
 * ============================================================
 */

export const config = {
  // Только точки входа; /ptd/* (deep links) получают конфиг из
  // localStorage/фонового fetch и не создают рекурсию middleware.
  matcher: ["/", "/ptd"],
};

interface SiteConfigPayload {
  [key: string]: unknown;
}

const SETTING_KEY = "site_config";
const CONFIG_TIMEOUT_MS = 1800;

const env = (name: string): string => String(process.env[name] || "").trim();

const withTimeout = async <T>(promise: Promise<T>, ms: number): Promise<T | null> => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/** Прямое чтение Supabase (service_role) с фолбэком на собственный /api/db. */
async function readSiteConfig(origin: string): Promise<SiteConfigPayload | null> {
  const base = env("SUPABASE_URL").replace(/\/+$/, "");
  const key = env("SUPABASE_SERVICE_ROLE_KEY");

  if (base && key) {
    try {
      const response = await fetch(
        `${base}/rest/v1/app_settings?key=eq.${SETTING_KEY}&select=value`,
        {
          headers: { apikey: key, authorization: `Bearer ${key}`, accept: "application/json" },
          cache: "no-store",
        },
      );
      if (response.ok) {
        const rows = (await response.json()) as Array<{ value?: SiteConfigPayload }>;
        const value = rows && rows[0] && rows[0].value;
        if (value && typeof value === "object") return value;
      }
    } catch {
      /* пробуем фолбэк ниже */
    }
  }

  try {
    const response = await fetch(`${origin}/api/db`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op: "siteConfigGet" }),
      cache: "no-store",
    });
    if (response.ok) {
      const json = (await response.json()) as any;
      const value = json && json.ok && json.data ? json.data.config : null;
      if (value && typeof value === "object") return value;
    }
  } catch {
    /* нет конфига — клиент доберёт кэш/сеть */
  }

  return null;
}

export default async function middleware(request: Request): Promise<Response | undefined> {
  const method = String(request.method || "GET").toUpperCase();
  if (method !== "GET" && method !== "HEAD") return;

  const url = new URL(request.url);
  const htmlPath = url.pathname.startsWith("/ptd") ? "/ptd/index.html" : "/index.html";

  try {
    // Статический HTML берём напрямую; .html не матчится middleware — рекурсии нет.
    const asset = await fetch(new URL(htmlPath, url.origin).toString(), { cache: "no-store" });
    if (!asset.ok) return;

    const html = await asset.text();
    const siteConfig = await withTimeout(readSiteConfig(url.origin), CONFIG_TIMEOUT_MS);
    const payload = JSON.stringify(siteConfig ?? null)
      .replace(/</g, "\\u003c")
      .replace(/\u2028/g, "\\u2028")
      .replace(/\u2029/g, "\\u2029");
    const injection = `<script>window.__LSPD_SITE_SERVER_CONFIG__=${payload};</script>`;

    const output = /<head(\s[^>]*)?>/i.test(html)
      ? html.replace(/<head(\s[^>]*)?>/i, (match) => match + injection)
      : injection + html;

    const headers = new Headers(asset.headers);
    [
      "content-length",
      "content-encoding",
      "etag",
      "last-modified",
      "cache-control",
      "cdn-cache-control",
      "vercel-cdn-cache-control",
    ].forEach((name) => headers.delete(name));
    headers.set("content-type", "text/html; charset=utf-8");
    headers.set("cache-control", "no-store, no-cache, must-revalidate, max-age=0");
    headers.set("cdn-cache-control", "no-store");
    headers.set("vercel-cdn-cache-control", "no-store");
    headers.set("x-lspd-site-config", siteConfig ? "preloaded" : "fallback");

    return new Response(method === "HEAD" ? null : output, { status: 200, headers });
  } catch {
    // Любой сбой middleware не должен ломать сайт: отдаём статику как есть.
    return;
  }
}
