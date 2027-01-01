/**
 * ============================================================
 *  LSPD Center — HTTP-адаптер Vercel Functions
 * ============================================================
 *  Один и тот же обработчик работает и с классическим Node-API
 *  (req, res), и с Web-стандартом (Request → Response) — поэтому
 *  роут можно развернуть и как Vercel Function, и как Next.js
 *  route handler без правок кода.
 *
 *  Кэш отключён жёстко: ответы базы всегда свежие
 *  (Cache-Control: no-store + CDN/Vercel-CDN no-store).
 * ============================================================
 */

export const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, authorization, x-requested-with",
  "access-control-max-age": "86400",
  vary: "Origin",
};

export const NO_STORE_HEADERS: Record<string, string> = {
  "cache-control": "no-store, no-cache, must-revalidate, max-age=0",
  "cdn-cache-control": "no-store",
  "vercel-cdn-cache-control": "no-store",
  pragma: "no-cache",
  expires: "0",
};

export interface ApiCtx {
  method: string;
  headers: Record<string, string>;
  body: any;
  /** IP клиента (Vercel: x-real-ip / x-forwarded-for) */
  ip: string;
  cookies: Record<string, string>;
  /** Строка запроса, включая «?» (например "?length=250") */
  query: string;
  url: string;
}

export interface ApiResult {
  status?: number;
  body: any;
  headers?: Record<string, string>;
  /** Set-Cookie строки */
  cookies?: string[];
}

type Handler = (ctx: ApiCtx) => Promise<ApiResult>;

const lower = (value: unknown): string => String(value ?? "").toLowerCase();

export function parseCookies(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header || "").split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      out[key] = part.slice(eq + 1).trim();
    }
  }
  return out;
}

function parseJson(text: string): any {
  const raw = String(text || "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function readNodeBody(req: any): Promise<any> {
  const body = req?.body;
  if (body !== undefined && body !== null && body !== "") {
    if (typeof body === "string") return parseJson(body);
    if (Buffer.isBuffer(body)) return parseJson(body.toString("utf8"));
    return body;
  }
  if (typeof req?.on !== "function") return null;
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  if (!chunks.length) return null;
  return parseJson(Buffer.concat(chunks).toString("utf8"));
}

const isWebRequest = (value: any): boolean =>
  typeof Request !== "undefined" && value instanceof Request;


/**
 * Оборачивает обработчик в универсальную функцию Vercel.
 * Возвращает `(req, res) => Promise<void>` для Node-рантайма
 * или `(request) => Promise<Response>` для Web-рантайма.
 */
export function createApiHandler(handler: Handler) {
  return async function apiHandler(reqOrRequest: any, maybeRes?: any): Promise<any> {
    let ctx: ApiCtx;
    let respond: (result: ApiResult) => any;

    if (isWebRequest(reqOrRequest)) {
      const request = reqOrRequest as Request;
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => {
        headers[lower(key)] = value;
      });
      const text = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
      const requestUrl = new URL(request.url);
      ctx = {
        method: String(request.method || "GET").toUpperCase(),
        headers,
        body: parseJson(text),
        ip: (headers["x-real-ip"] || String(headers["x-forwarded-for"] || "").split(",")[0] || "").trim(),
        cookies: parseCookies(headers["cookie"] || ""),
        query: requestUrl.search || "",
        url: requestUrl.pathname + requestUrl.search,
      };
      respond = (result) => {
        const status = result.status || 200;
        const outHeaders: Record<string, string> = {
          ...CORS_HEADERS,
          ...NO_STORE_HEADERS,
          ...(result.headers || {}),
        };
        let payload = "";
        if (status !== 204) {
          payload = typeof result.body === "string" ? result.body : JSON.stringify(result.body ?? null);
          outHeaders["content-type"] = outHeaders["content-type"] || "application/json; charset=utf-8";
        }
        const response = new Response(status === 204 ? null : payload, { status, headers: outHeaders });
        for (const cookie of result.cookies || []) response.headers.append("set-cookie", cookie);
        return response;
      };
    } else {
      const req = reqOrRequest || {};
      const res = maybeRes;
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers || {})) {
        headers[lower(key)] = Array.isArray(value) ? String(value[0]) : String(value ?? "");
      }
      const rawUrl = String(req.url || "");
      const queryIndex = rawUrl.indexOf("?");
      ctx = {
        method: String(req.method || "GET").toUpperCase(),
        headers,
        body: await readNodeBody(req),
        ip: (headers["x-real-ip"] || String(headers["x-forwarded-for"] || "").split(",")[0] || "").trim(),
        cookies: parseCookies(headers["cookie"] || ""),
        query: queryIndex >= 0 ? rawUrl.slice(queryIndex) : "",
        url: rawUrl,
      };
      respond = (result) => {
        const status = result.status || 200;
        const merged: Record<string, string> = { ...CORS_HEADERS, ...NO_STORE_HEADERS, ...(result.headers || {}) };
        if (status !== 204) merged["content-type"] = merged["content-type"] || "application/json; charset=utf-8";
        const cookies = result.cookies || [];
        const payload = status === 204 ? undefined : typeof result.body === "string" ? result.body : JSON.stringify(result.body ?? null);
        if (res && typeof res.setHeader === "function") {
          for (const [key, value] of Object.entries(merged)) res.setHeader(key, value);
          if (cookies.length) res.setHeader("set-cookie", cookies);
          res.statusCode = status;
          res.end(payload);
          return;
        }
        return new Response(payload ?? null, { status, headers: merged });
      };
    }

    // CORS preflight — браузер получает разрешение до основного запроса.
    if (ctx.method === "OPTIONS") return respond({ status: 204, body: null });

    try {
      const result = await handler(ctx);
      return respond(result);
    } catch (error: any) {
      console.error("[api] unhandled error:", error?.code || error?.message || error);
      return respond({
        status: 502,
        body: {
          ok: false,
          code: error?.code || "unavailable",
          message: error?.message || "База временно недоступна. Попробуйте ещё раз.",
        },
      });
    }
  };
}
