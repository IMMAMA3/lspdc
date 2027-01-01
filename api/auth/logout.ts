/**
 * ============================================================
 *  LSPD Center — выход: POST /api/auth/logout
 * ============================================================
 *  Сессия хранится в подписанном токене, серверного состояния нет,
 *  поэтому выход = удаление cookie. Клиент дополнительно стирает
 *  токен из localStorage.
 * ============================================================
 */
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { createApiHandler } from "../../lib/http";
import { clearSessionCookie } from "../../lib/apiResult";

export default createApiHandler(async () => ({
  status: 200,
  body: { ok: true, data: { loggedOut: true } },
  cookies: [clearSessionCookie()],
}));
