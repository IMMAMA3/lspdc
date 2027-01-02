/**
 * ============================================================
 *  LSPD Center — бизнес-операции API (сервер)
 * ============================================================
 *  Все операции выполняются на сервере и работают с PostgreSQL
 *  через lib/store.ts. Клиент получает только результат.
 *
 *  Сессия: бессрочный HMAC-токен (lib/security.ts), cookie на 10 лет. Ошибка базы
 *  никогда не превращается в «Сессия истекла»: клиенту уходит
 *  unavailable (502), и он повторяет запрос.
 * ============================================================
 */
import {
  allLegacyPerms,
  canPerm,
  defaultMatrix,
  isDev,
  LEGACY_PERM_KEYS,
  legacyPerm,
  levelOf,
  normalizeMatrix,
  permsMeta,
  permSet,
  positionOf,
  positionsMeta,
  POSITIONS,
  type Matrix,
} from "./rbac";
import { applicationCode, hashPassword, isUuid, readSessionToken, sha256Hex, signSession, verifyPassword } from "./security";
import { normalizePrefixes, PREFIX_SETTING_KEY } from "./prefixDesign";
import { normalizeSiteConfig, SITE_CONFIG_KEY } from "./siteConfig";
import {
  deleteApplication,
  deleteFeedback,
  deleteReport,
  deleteUser,
  findApplicationByNick,
  findUserByLogin,
  getApplication,
  getBalance,
  getReport,
  getSetting,
  getUserById,
  insertApplication,
  insertFeedback,
  insertHistory,
  insertNotification,
  insertReport,
  insertSecurityLog,
  insertUser,
  markNotificationsRead,
  markReportsPaid,
  mergeSetting,
  putSetting,
  rateLimitLeft,
  selectApplications,
  selectApplicationsByNick,
  selectBalances,
  selectFeedback,
  selectHistory,
  selectNotifications,
  selectReports,
  selectRolePermissions,
  selectSecurityLogs,
  selectUsers,
  setBalance,
  countUnreadNotifications,
  touchRateLimit,
  updateApplication,
  updateFeedback,
  updateReport,
  updateUser,
  upsertRolePermissions,
  normLogin,
} from "./store";
import {
  APP_KINDS,
  captchaQuestion,
  checkCaptcha,
  kindOf,
  loadForm,
  loadForms,
  loadReportForm,
  NICK_RE,
  otherKindOf,
  saveForm,
  saveReportForm,
  setFormOpen,
  validateAnswers,
} from "./forms";
import { isLogin, isNick, nickKey, normLoginIn, normNick, readableName } from "./text";
import {
  applicationView,
  balanceView,
  historyView,
  notificationView,
  profileView,
  publicUser,
  reportView,
  rosterUser,
  STATUS_RU,
} from "./view";
import type { ApplicationRow, ReportRow, UserRow } from "./types";

export interface Session {
  userId: string;
  profile: UserRow | null;
  matrix: Matrix;
  token: string;
}

export interface OpContext {
  ip: string;
}

export interface OpResult {
  ok: boolean;
  data?: any;
  code?: string;
  message?: string;
  status?: number;
  /** обновлённый токен сессии (кладётся в ответ верхним уровнем) */
  session?: string;
}

type OpFn = (session: Session, body: any, ctx?: OpContext) => Promise<OpResult>;

export const ok = (data: any, session?: string): OpResult => ({ ok: true, data, session });
export const fail = (code: string, message: string, status = 400): OpResult => ({
  ok: false,
  code,
  message,
  status,
});
export const deny = (message = "Недостаточно прав для этого действия."): OpResult =>
  fail("permission-denied", message, 403);

/* --------------------- Матрица прав (кэш 15 с) --------------------- */

let matrixCache: { at: number; value: Matrix } | null = null;
const MATRIX_TTL_MS = 15_000;

export async function loadMatrix(force = false): Promise<Matrix> {
  if (!force && matrixCache && Date.now() - matrixCache.at < MATRIX_TTL_MS) return matrixCache.value;
  const raw = await selectRolePermissions().catch(() => ({}));
  const value = normalizeMatrix(raw);
  matrixCache = { at: Date.now(), value };
  return value;
}

export const invalidateMatrix = (): void => {
  matrixCache = null;
};

/* ---------------------------- Сессия ---------------------------- */

/** Проверка токена + загрузка профиля и матрицы прав. */
export async function resolveSession(token: string): Promise<Session> {
  const payload = readSessionToken(token);
  if (!payload) return { userId: "", profile: null, matrix: await loadMatrix(), token: "" };
  const profile = await getUserById(payload.uid);
  const matrix = await loadMatrix();
  return { userId: profile?.id || payload.uid, profile, matrix, token: String(token || "") };
}

/** Профиль + свежий токен (скользящее продление срока). */
const withSession = (user: UserRow, matrix: Matrix): any => ({
  ...profileView(user, matrix),
  session: signSession(user),
});

const myNick = (se: Session): string => readableName(se.profile?.nickname || "");
const needProfile = (se: Session): OpResult | null =>
  se.profile ? null : fail("unauthenticated", "Сессия не найдена. Войдите заново.", 401);

/* ------------------------- Уведомления ------------------------- */
/*  Таблица notifications (supabase/schema.sql). Тексты — строго по
    шаблонам: никнеймы берутся «как в базе» (Имя_Фамилия). */

/** Никнейм как в базе: с подчёркиванием, без «очеловечивания». */
const rawNick = (value: unknown): string => String(value ?? "").trim();

/** Краткая дата отчёта: ДД.ММ (UTC — серверы Vercel живут в UTC). */
function shortDate(value: unknown): string {
  const date = new Date(String(value || ""));
  if (!Number.isFinite(date.getTime())) return "";
  const day = String(date.getUTCDate()).padStart(2, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${day}.${month}`;
}

/** Тип экзамена из снимка формы отчёта (поле с «экзамен» в названии). */
function examTypeOf(report: ReportRow): string {
  const content = (report?.content || {}) as Record<string, any>;
  const answers = (content.answers && typeof content.answers === "object" ? content.answers : {}) as Record<string, any>;
  const snapshot = Array.isArray(content.formSnapshot) ? content.formSnapshot : [];
  const field = snapshot.find((item: any) => item && /экзамен/i.test(String(item.label || "")));

  const candidates: unknown[] = [];
  if (field?.id) candidates.push(answers[String(field.id)]);
  // Снимка формы может не быть (старые отчёты) — тогда ищем поле по ключу ответа
  for (const [key, value] of Object.entries(answers)) {
    if (/exam|экз/i.test(key)) candidates.push(value);
  }
  for (const value of candidates) {
    const text = (Array.isArray(value) ? value.join(", ") : String(value ?? "")).trim();
    if (text) return text;
  }
  return "";
}

/** Запись уведомления: сбой базы не должен ломать основную операцию. */
async function notify(userId: unknown, message: string, type = "info"): Promise<void> {
  const key = rawNick(userId);
  if (!key || !message) return;
  await insertNotification({ userId: key, message, type }).catch(() => {});
}

/** Аудит-запись об удалении: «{Ник} удалил отчёт/заявку #ID». */
async function audit(action: string, se: Session): Promise<void> {
  const nick = rawNick(se.profile?.nickname);
  await insertHistory({
    userId: se.userId,
    userName: nick,
    amount: 0,
    type: "audit",
    reason: `${nick} ${action}`,
    by: nick,
  }).catch(() => {});
}

/* ----------------------------- Вход ----------------------------- */

const WRONG_CREDS = "Неверный логин или пароль.";

export const opLogin: OpFn = async (_se, body) => {
  const login = String(body?.login || "").trim();
  const pass = String(body?.pass ?? "");
  if (!login || !pass) return fail("WRONG_CREDS", WRONG_CREDS);

  // Войти можно по логину или игровому никнейму
  const user = await findUserByLogin(login);
  const ua = String(body?.ua || "").slice(0, 300);
  if (!user) {
    await insertSecurityLog({ nickname: "", login: String(login).slice(0, 64), status: "fail", userAgent: ua }).catch(() => {});
    return fail("WRONG_CREDS", WRONG_CREDS);
  }

  // Мобильные клавиатуры добавляют пробел — проверяем и «как есть», и trim
  let valid = false;
  for (const candidate of [pass, pass.trim()]) {
    if (candidate && (await verifyPassword(user.password, candidate))) {
      valid = true;
      break;
    }
  }
  if (!valid) {
    await insertSecurityLog({
      nickname: String(user.nickname || ""), login: String(user.login || login),
      status: "fail", userAgent: ua,
    }).catch(() => {});
    return fail("WRONG_CREDS", WRONG_CREDS);
  }

  await insertSecurityLog({
    nickname: String(user.nickname || ""), login: String(user.login || login),
    status: "ok", userAgent: ua,
  }).catch(() => {});

  const matrix = await loadMatrix();
  return ok(withSession(user, matrix));
};

/** Проверка/продление сессии (аналог /api/auth/me). */
export const opSessionCheck: OpFn = async (se, body) => {
  const token = String(body?.session || se.token || "").trim();
  const payload = readSessionToken(token);
  if (!payload) return fail("unauthenticated", "Сессия недействительна. Войдите заново.", 401);

  const profile = se.profile && se.profile.id === payload.uid ? se.profile : await getUserById(payload.uid);
  if (!profile) return fail("unauthenticated", "Аккаунт не найден. Войдите заново.", 401);

  const matrix = await loadMatrix();
  return ok(withSession(profile, matrix));
};

export const opLogout: OpFn = async () => ok(true);

/** Первичная инициализация: единственный аккаунт разработчика в пустой базе. */
export const opRegisterDev: OpFn = async (_se, body) => {
  const users = await selectUsers();
  if (users.length) return fail("permission-denied", "Инициализация уже выполнена — база не пуста.", 403);

  const nickname = normNick(body?.nickname || body?.name);
  const login = normLoginIn(body?.login);
  const pass = String(body?.pass ?? body?.password ?? "").trim();
  if (!isNick(nickname)) {
    return fail("invalid-argument", "Игровой никнейм — формат «Имя_Фамилия» (например Loys_Surolev).");
  }
  if (!isLogin(login)) return fail("invalid-argument", "Логин: 3–32 символа — латиница, цифры и . _ -");
  if (pass.length < 6) return fail("invalid-argument", "Пароль минимум 6 символов.");

  const password = await hashPassword(pass);
  const user = await insertUser({
    nickname,
    login,
    password,
    role: "developer",
    legacyPermissions: allLegacyPerms(),
  });

  await putSetting("setup", { initialized: true, developer: user.id, initializedAt: Date.now() }).catch(() => {});
  const existing = await selectRolePermissions().catch(() => ({}));
  if (!Object.keys(existing).length) {
    await upsertRolePermissions(defaultMatrix()).catch(() => {});
    invalidateMatrix();
  }
  const matrix = await loadMatrix(true);
  return ok(withSession(user, matrix));
};

export const opSetupStatus: OpFn = async () => {
  const users = await selectUsers().catch(() => []);
  const marker = await getSetting<any>("setup").catch(() => null);
  return ok({
    done: users.length > 0,
    canBootstrap: users.length === 0,
    initialized: Boolean(marker?.initialized),
  });
};

/* --------------------- Отчёты инструкторов --------------------- */

/**
 * Отчёты по правам сессии:
 *   can_view_all_reports → все отчёты отдела;
 *   иначе can_view_own_reports → только свои (фильтр по author_id).
 */
async function reportsForSession(se: Session, body: any): Promise<OpResult> {
  const viewAll = canPerm(se.profile, "can_view_all_reports", se.matrix);
  const canOwn = canPerm(se.profile, "can_view_own_reports", se.matrix);
  if (!viewAll && !canOwn) return deny("Нет права просмотра отчётов.");

  const rows = viewAll
    ? await selectReports({ limit: 500 })
    : await selectReports({ authorId: se.userId, limit: 500 });

  let list = rows.map(reportView);
  for (const filter of Array.isArray(body?.where) ? body.where : []) {
    const field = String(filter?.field || "");
    if (!field) continue;
    list = list.filter((row) => String(row[field] ?? "") === String(filter?.value ?? ""));
  }
  const sortField = String(body?.sort?.field || "");
  if (sortField) {
    const desc = Boolean(body?.sort?.desc);
    list.sort((a, b) => (desc ? (b[sortField] || 0) - (a[sortField] || 0) : (a[sortField] || 0) - (b[sortField] || 0)));
  }
  if (body?.limit) list = list.slice(0, Math.max(0, Number(body.limit) || list.length));
  return ok(list);
}

/**
 * «Состав отдела» — открытый справочник сотрудников для ВСЕХ вошедших
 * (от Student of PTD и выше). Ответ строго ограничен полями
 * id / nickname / role / created_at: пароли, хэши, логины для входа
 * и любые служебные поля не отдаются никогда.
 * Редактирование состава остаётся только в «Управление → Состав и доступы».
 */
export const opRoster: OpFn = async (se) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  if (!isDev(se.profile) && !canPerm(se.profile, "can_view_roster", se.matrix)) {
    return deny("Раздел «Состав отдела» доступен по праву «Просмотр состава отдела».");
  }
  const rows = await selectUsers();
  const users = rows.map(rosterUser).filter(Boolean);
  return ok({ users, total: users.length });
};

/** Список коллекции (совместимость с прежним клиентом). */
export const opList: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const col = String(body?.col || "");

  switch (col) {
    case "users":
      return ok((await selectUsers()).map(publicUser));
    case "reports":
      return reportsForSession(se, body);
    case "balances": {
      const rows = (await selectBalances()).map(balanceView);
      // Чужие балансы видит только руководство с правом manage_balance
      return ok(legacyPerm(se.profile, "manage_balance") ? rows : rows.filter((row) => row.id === se.userId));
    }
    case "history": {
      const rows = (await selectHistory(200)).map(historyView);
      return ok(legacyPerm(se.profile, "manage_balance") ? rows : rows.filter((row) => row.userId === se.userId));
    }
    case "form":
      return ok(await loadReportForm());
    case "payouts":
      return ok((await getSetting<any>("payouts")) || { values: {} });
    case "integrations":
      return ok((await getSetting<any>("integrations")) || {});
    default:
      return fail("invalid-argument", "Коллекция недоступна: " + col);
  }
};

/** Один документ/запись по идентификатору. */
export const opGet: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const col = String(body?.col || "");
  const id = String(body?.id || "");

  if (col === "users") return ok(publicUser(await getUserById(id)));
  if (col === "reports") {
    const report = await getReport(id);
    if (!report) return ok(null);
    const viewAll = canPerm(se.profile, "can_view_all_reports", se.matrix);
    const canOwn = canPerm(se.profile, "can_view_own_reports", se.matrix);
    const mine = report.author_id && report.author_id === se.userId;
    if (!viewAll && !(canOwn && mine)) return deny();
    return ok(reportView(report));
  }
  if (col === "form") return ok(await loadReportForm());
  if (col === "payouts") return ok((await getSetting<any>("payouts")) || { values: {} });
  if (col === "integrations") return ok((await getSetting<any>("integrations")) || {});
  return fail("invalid-argument", "Коллекция недоступна: " + col);
};

/* --------------------- Изменение отчёта --------------------- */

async function updateReportChecked(se: Session, current: ReportRow, data: any): Promise<OpResult> {
  const viewAll = canPerm(se.profile, "can_view_all_reports", se.matrix);
  const mine = current.author_id && current.author_id === se.userId;
  if (mine && !viewAll) return deny("Инструктор не может изменять свой отчёт.");

  const canEdit = legacyPerm(se.profile, "edit_reports");
  const canReview = canPerm(se.profile, "can_review_reports", se.matrix);
  if (!canEdit && !canReview) return deny("Недостаточно прав для изменения отчёта.");
  if (!canEdit && current.status !== "pending") return deny("Одобрять можно только отчёты «на рассмотрении».");

  const content: Record<string, any> = { ...(current.content || {}) };
  if (data?.answers && typeof data.answers === "object") content.answers = data.answers;
  if (Array.isArray(data?.formSnapshot)) content.formSnapshot = data.formSnapshot;
  await updateReport(current.id, { content });
  return ok(true);
}

/** Единая точка создания отчёта (op=set и op=add). */
async function createReportForSession(se: Session, data: any): Promise<OpResult> {
  const p = se.profile as UserRow;
  if (!canPerm(p, "can_submit_reports", se.matrix)) return deny("Нет права сдавать отчёты.");
  const authorId = String(data?.instructorId || data?.authorId || data?.userId || se.userId);
  if (authorId !== se.userId) return deny("Отчёт можно отправить только от своего имени.");
  const created = await insertReport({
    authorId,
    authorNickname: myNick(se),
    type: String(data?.type || "exam"),
    content: {
      answers: data?.answers && typeof data.answers === "object" ? data.answers : {},
      formSnapshot: Array.isArray(data?.formSnapshot) ? data.formSnapshot : [],
    },
  });
  return ok({ id: created.id });
}

/* ------------------------- Создание/запись ------------------------- */

export const opSet: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const col = String(body?.col || "");
  const id = String(body?.id || "");
  const data = body?.data && typeof body.data === "object" ? body.data : {};
  const p = se.profile as UserRow;

  if (col === "users") {
    const exists = id ? await getUserById(id) : null;
    if (!exists) {
      return opStaffCreate(se, {
        nickname: data.nickname || data.name,
        login: data.login || data.email,
        password: data.password ?? data.pass,
        role: data.position || data.role,
        perms: data.perms,
      });
    }
    if (!isDev(p)) return deny("Изменять аккаунты может только разработчик.");
    return opStaffUpdate(se, {
      id,
      nickname: data.nickname,
      login: data.login,
      password: data.password,
      role: data.position || data.role,
    });
  }

  if (col === "form") {
    if (!legacyPerm(p, "build_forms") && !canPerm(p, "can_edit_academy_form", se.matrix)) {
      return deny("Нет доступа к конструктору форм.");
    }
    try {
      // Нормализуем поля и сохраняем options (radio/checkbox/select) в JSONB app_settings.
      const form = await saveReportForm(data, myNick(se));
      return ok(form);
    } catch (error: any) {
      // Валидация формы — это ошибка запроса (400), а не сбой базы
      if (error?.code === "invalid-argument") return fail("invalid-argument", String(error.message));
      throw error;
    }
  }

  if (col === "payouts") {
    if (!legacyPerm(p, "set_payouts")) return deny("Нет доступа к настройке выплат.");
    // Суммы выплат по вариантам «Тип экзамена»: значения сливаются с уже сохранёнными
    // (mergeSetting делает merge по ключам values), приводим их к неотрицательным числам.
    if (data?.values && typeof data.values === "object") {
      const values: Record<string, number> = {};
      for (const [rawKey, rawValue] of Object.entries(data.values)) {
        const key = String(rawKey ?? "").trim().slice(0, 120);
        if (!key) continue;
        values[key] = Math.max(0, Math.round(Number(rawValue) || 0));
      }
      return ok(await mergeSetting("payouts", { ...data, values }));
    }
    return ok(await mergeSetting("payouts", data));
  }

  if (col === "integrations") {
    if (!isDev(p)) return deny("Только разработчик.");
    return ok(await mergeSetting("integrations", data));
  }

  if (col === "balances") {
    if (!legacyPerm(p, "manage_balance")) return deny("Нет доступа к балансам.");
    await setBalance(String(data.userId || id), Number(data.amount) || 0);
    return ok(true);
  }

  if (col === "history") {
    if (!legacyPerm(p, "manage_balance")) return deny("Нет доступа к журналу.");
    await insertHistory({
      userId: String(data.userId || ""),
      userName: String(data.userName || ""),
      amount: Number(data.amount) || 0,
      type: String(data.type || "manual"),
      reason: String(data.reason || ""),
      by: myNick(se),
    });
    return ok(true);
  }

  if (col === "reports") {
    const current = id ? await getReport(id) : null;
    if (current) return updateReportChecked(se, current, data);
    return createReportForSession(se, data);
  }

  return deny();
};

/** Добавление записи (отчёт / журнал операций). */
export const opAdd: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const col = String(body?.col || "");
  const data = body?.data && typeof body.data === "object" ? body.data : {};
  const p = se.profile as UserRow;

  if (col === "reports") return createReportForSession(se, data);

  if (col === "history") {
    if (!legacyPerm(p, "manage_balance")) return deny("Нет доступа к журналу.");
    await insertHistory({
      userId: String(data.userId || ""),
      userName: String(data.userName || ""),
      amount: Number(data.amount) || 0,
      type: String(data.type || "manual"),
      reason: String(data.reason || ""),
      by: myNick(se),
    });
    return ok(true);
  }

  return deny("Добавление в эту коллекцию выполняется через op=set.");
};

/** Обновление записи. */
export const opUpdate: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const col = String(body?.col || "");
  const id = String(body?.id || "");
  const data = body?.data && typeof body.data === "object" ? body.data : {};

  if (col === "reports") {
    const current = await getReport(id);
    if (!current) return fail("not-found", "Отчёт не найден.", 404);
    return updateReportChecked(se, current, data);
  }
  return opSet(se, body);
};

/** Удаление (сотрудник / отчёт). */
export const opDelete: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const col = String(body?.col || "");
  const id = String(body?.id || "");
  const p = se.profile as UserRow;
  /* Удаление записей: права матрицы (Developer — всегда) */
  const mayWipeReports = isDev(p) || canPerm(p, "can_delete_reports", se.matrix);
  const mayWipeApps = isDev(p) || canPerm(p, "can_delete_academy_apps", se.matrix);

  if (col === "users") {
    const target = await getUserById(id);
    if (!target) return fail("not-found", "Аккаунт не найден.", 404);
    if (positionOf(target) === "developer") return deny("Нельзя удалить аккаунт разработчика.");
    if (id === se.userId) return deny("Нельзя удалить свой аккаунт.");
    const mayManage = isDev(p)
      || ((canPerm(p, "can_delete_users", se.matrix) || canPerm(p, "can_manage_staff", se.matrix))
        && levelOf(target) < levelOf(p));
    if (!mayManage) return deny("Недостаточно прав: можно удалять только сотрудников ниже своей должности.");
    await deleteUser(id);
    return ok(true);
  }

  if (col === "reports") {
    if (!mayWipeReports) return deny("Удалять отчёты можно по праву «Удаление отчётов из базы».");
    const current = await getReport(id);
    if (!current) return fail("not-found", "Отчёт не найден.", 404);
    await deleteReport(id);
    await audit(`удалил отчёт #${id.slice(0, 5).toUpperCase()}`, se);
    return ok(true);
  }

  if (col === "applications") {
    if (!mayWipeApps) return deny("Удалять заявки можно по праву «Удаление заявок из базы».");
    const kind = kindOf(body?.kind) ? kindOf(body.kind)!.key : String(body?.kind || "academy");
    const current = await getApplication(kind, id);
    if (!current) return fail("not-found", "Заявка не найдена.", 404);
    await deleteApplication(current.id);
    await audit(`удалил заявку #${String(current.id).slice(0, 5).toUpperCase()}`, se);
    return ok(true);
  }

  return deny();
};

/**
 * Единый снимок кабинета одним запросом (анти-«слишком много запросов»):
 * users / balances / history / reports / form / payouts / integrations / academy.
 */
export const opSync: OpFn = async (se) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;

  const [users, balances, history, reports, form, payouts, integrations, prefixes, site] = await Promise.all([
    selectUsers().then((rows) => rows.map(publicUser)).catch(() => []),
    selectBalances().then((rows) => rows.map(balanceView)).catch(() => []),
    selectHistory(200).then((rows) => rows.map(historyView)).catch(() => []),
    reportsForSession(se, { sort: { field: "submittedAt", desc: true } })
      .then((result) => (result.ok ? result.data : []))
      .catch(() => []),
    loadReportForm().catch(() => null),
    getSetting<any>("payouts").catch(() => null),
    getSetting<any>("integrations").catch(() => null),
    // Дизайн префиксов (бейджей) должностей: нужен шапке профиля и таблицам
    getSetting<any>(PREFIX_SETTING_KEY).catch(() => null),
    // Конфигуратор сайта: тема, фон, тикер, режим ЧС и тех. работы
    getSetting<any>(SITE_CONFIG_KEY).catch(() => null),
  ]);

  const manageMoney = legacyPerm(se.profile, "manage_balance");
  const out: Record<string, any> = {
    users,
    // Свои баланс и журнал доступны всем, чужие — только руководству
    balances: manageMoney ? balances : balances.filter((row: any) => row.id === se.userId),
    history: manageMoney ? history : history.filter((row: any) => row.userId === se.userId),
    reports,
    form,
    payouts: payouts || { values: {} },
    integrations: integrations || {},
    prefixes: normalizePrefixes(prefixes),
    // Конфигуратор сайта: применяется сразу, без отдельных запросов
    siteConfig: normalizeSiteConfig(site),
  };

  if (canPerm(se.profile, "can_view_academy_apps", se.matrix)) {
    const list = await selectApplications(undefined, 500).catch(() => []);
    out.academy = list.map(applicationView);
  }
  return ok(out);
};

/* -------------------------- Состав PTD -------------------------- */

/** Создание сотрудника: nickname, login, password, role (строгие поля). */
export const opStaffCreate: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const p = se.profile as UserRow;

  const role = String(body?.role || body?.position || "student");
  const nickname = normNick(body?.nickname || body?.name);
  const login = normLoginIn(body?.login || body?.email);
  const password = String(body?.password ?? body?.pass ?? "");

  if (!isNick(nickname)) {
    return fail("invalid-argument", "Игровой никнейм — формат «Имя_Фамилия» (например Loys_Surolev).");
  }
  if (!isLogin(login)) return fail("invalid-argument", "Логин: 3–32 символа — латиница, цифры и . _ -");
  if (password.length < 6) return fail("invalid-argument", "Пароль минимум 6 символов.");
  if (!POSITIONS[role]) return fail("invalid-argument", "Выберите должность из списка PTD.");

  if (!(isDev(p) || canPerm(p, "can_manage_users", se.matrix) || canPerm(p, "can_manage_staff", se.matrix))) {
    return deny("Создавать аккаунты можно по праву «Назначение и изменение должностей».");
  }
  if (role === "developer" && !isDev(p)) return deny("Создать разработчика может только разработчик.");
  if (!isDev(p) && POSITIONS[role].level >= levelOf(p)) {
    return deny("Создавать можно только сотрудников ниже своей должности.");
  }

  const users = await selectUsers();
  if (users.some((user) => normLoginIn(user.login) === login)) {
    return fail("already-exists", "Такой логин уже занят.");
  }
  if (users.some((user) => normNick(user.nickname).toLowerCase() === nickname.toLowerCase())) {
    return fail("already-exists", "Такой игровой никнейм уже занят.");
  }

  const legacyPermissions =
    isDev(p) && body?.perms && typeof body.perms === "object"
      ? Object.fromEntries(LEGACY_PERM_KEYS.filter((key) => body.perms[key] === true).map((key) => [key, true]))
      : {};

  const created = await insertUser({
    nickname,
    login,
    password: await hashPassword(password),
    role,
    legacyPermissions,
  });
  return ok({ user: publicUser(created) });
};

/** Изменение сотрудника: ник / логин / пароль / должность. */
export const opStaffUpdate: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const p = se.profile as UserRow;

  const id = String(body?.id || "");
  if (!id) return fail("invalid-argument", "Не указан сотрудник.");
  const target = await getUserById(id);
  if (!target) return fail("not-found", "Сотрудник не найден.", 404);

  /* Снимок «до» обновления: нужен для уведомления о смене должности
     (объект target может быть изменён самим updateUser). */
  const before = { position: positionOf(target), nickname: String(target.nickname || "") };

  const dev = isDev(p);
  const mayManage = dev || ((canPerm(p, "can_manage_users", se.matrix) || canPerm(p, "can_manage_staff", se.matrix)) && levelOf(target) < levelOf(p));
  if (!mayManage) return deny("Недостаточно прав для изменения этого сотрудника.");
  if (positionOf(target) === "developer" && !dev) return deny("Нельзя изменить аккаунт разработчика.");

  const patch: Record<string, any> = {};
  const needList = body?.nickname !== undefined || body?.login !== undefined;
  const users = needList ? await selectUsers() : [];

  if (body?.nickname !== undefined) {
    const nickname = normNick(body.nickname);
    if (!isNick(nickname)) return fail("invalid-argument", "Игровой никнейм — формат «Имя_Фамилия».");
    if (users.some((user) => user.id !== id && normNick(user.nickname).toLowerCase() === nickname.toLowerCase())) {
      return fail("already-exists", "Такой игровой никнейм уже занят.");
    }
    patch.nickname = nickname;
  }

  if (body?.login !== undefined) {
    const login = normLoginIn(body.login);
    if (!isLogin(login)) return fail("invalid-argument", "Логин: 3–32 символа (латиница, цифры, . _ -).");
    if (users.some((user) => user.id !== id && normLoginIn(user.login) === login)) {
      return fail("already-exists", "Такой логин уже занят.");
    }
    patch.login = login;
  }

  if (body?.password) {
    if (String(body.password).length < 6) return fail("invalid-argument", "Пароль минимум 6 символов.");
    patch.password = await hashPassword(String(body.password));
  }

  if (body?.role !== undefined || body?.position !== undefined) {
    const role = String(body.role || body.position);
    if (!POSITIONS[role]) return fail("invalid-argument", "Неизвестная должность.");
    if (id === se.userId) return deny("Нельзя изменить собственную должность — попросите руководство или Developer.");
    if (role === "developer" && !dev) return deny("Назначить разработчика может только разработчик.");
    if (!dev && POSITIONS[role].level >= levelOf(p)) return deny("Нельзя назначить должность не ниже своей.");
    patch.role = role;
  }

  if (!Object.keys(patch).length) return fail("invalid-argument", "Нет изменений для сохранения.");
  const fresh = await updateUser(id, patch);

  /* Смена должности → персональное уведомление сотруднику (notifications).
     Текст строго по шаблону:
     «{TargetNickname}, твоя должность изменена на: {NewRole}. Изменил: {ActorNickname}» */
  if (patch.role && patch.role !== before.position) {
    const targetNick = rawNick(patch.nickname || before.nickname);
    const newRole = POSITIONS[patch.role]?.title || String(patch.role);
    const actorNick = rawNick(se.profile?.nickname);
    await notify(id, `${targetNick}, твоя должность изменена на: ${newRole}. Изменил: ${actorNick}`, "role");
  }

  return ok({ user: publicUser(fresh || { ...target, ...patch }) });
};

/** Назначение/смена должности (обёртка над staffUpdate). */
export const opAssignPosition: OpFn = async (se, body) => {
  const position = String(body?.role || body?.position || "");
  if (!POSITIONS[position]) return fail("invalid-argument", "Неизвестная должность.");
  const id = String(body?.id || "");
  if (!id) return fail("invalid-argument", "Не указан сотрудник.");
  const result = await opStaffUpdate(se, { id, role: position });
  if (!result.ok) return result;
  return ok({ id, position, rank: POSITIONS[position].title, user: result.data?.user || null });
};

/* ------------------- Дисциплинарные взыскания ------------------- */
/*  Жёсткие правила отдела:
 *   • предупреждение → +1; на 3/3 счётчик обнуляется, включается бессрочная
 *     блокировка выдачи предупреждений и начисляется выговор;
 *   • выговор → +1; на 3/3 сотрудник переводится на Officer of PTD,
 *     счётчики обнуляются;
 *   • снятие → −1 (не ниже нуля); warnings_locked НЕ сбрасывается. */

const WARN_LIMIT = 3;
const REPRIMAND_LIMIT = 3;

export const opSanction: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const p = se.profile as UserRow;

  const mayIssue =
    isDev(p) || canPerm(p, "can_issue_warnings", se.matrix) || canPerm(p, "can_issue_sanctions", se.matrix);
  if (!mayIssue) return deny("Взыскания выдаются по праву «Выдача и снятие выговоров».");

  const id = String(body?.id || "");
  if (!id) return fail("invalid-argument", "Не указан сотрудник.");
  const target = await getUserById(id);
  if (!target) return fail("not-found", "Сотрудник не найден.", 404);
  if (target.id === se.userId) return deny("Нельзя выдавать взыскания самому себе.");
  if (positionOf(target) === "developer" && !isDev(p)) return deny("Нельзя выдавать взыскания разработчику.");
  if (!isDev(p) && levelOf(target) >= levelOf(p)) {
    return deny("Взыскания выдаются только сотрудникам ниже вашей должности.");
  }

  const kind = String(body?.kind || "");
  if (kind !== "warning" && kind !== "reprimand") return fail("invalid-argument", "Выберите тип взыскания.");
  const remove = body?.action === "remove";
  const reason = String(body?.reason || "").trim().slice(0, 500);
  if (!reason) return fail("invalid-argument", "Укажите причину.");

  let warnings = Math.max(0, Number(target.warnings_count) || 0);
  let reprimands = Math.max(0, Number(target.reprimands_count) || 0);
  let locked = target.warnings_locked === true;
  const targetNick = rawNick(target.nickname);
  const actorNick = rawNick(se.profile?.nickname);
  const patch: Record<string, any> = {};
  const notes: Array<{ message: string; type: string }> = [];
  const logs: string[] = [];

  /* Выговор: +1 → проверка лимита (3/3 → перевод на Officer of PTD). */
  const addReprimand = (via: string): void => {
    reprimands += 1;
    notes.push({
      message: `${targetNick}, вам выдан выговор (${reprimands}/${REPRIMAND_LIMIT}). Причина: ${reason}. Выдал: ${actorNick}`,
      type: "reprimand",
    });
    logs.push(`${via}выговор ${targetNick} (${reprimands}/${REPRIMAND_LIMIT}) — ${reason}`);
    if (reprimands < REPRIMAND_LIMIT) return;
    reprimands = 0;
    warnings = 0;
    patch.role = "officer";
    notes.push({
      message: `${targetNick}, вы получили ${REPRIMAND_LIMIT}/${REPRIMAND_LIMIT} выговоров — вы переведены на должность Officer of PTD.`,
      type: "role",
    });
    logs.push(`перевёл ${targetNick} на Officer of PTD (${REPRIMAND_LIMIT}/${REPRIMAND_LIMIT} выговоров)`);
  };

  if (remove) {
    if (kind === "warning") {
      warnings = Math.max(0, warnings - 1);
      notes.push({
        message: `${targetNick}, с вас снято предупреждение. Причина: ${reason}. Снял: ${actorNick}`,
        type: "warning",
      });
      logs.push(`снял предупреждение с ${targetNick} — ${reason}`);
    } else {
      reprimands = Math.max(0, reprimands - 1);
      notes.push({
        message: `${targetNick}, с вас снят выговор. Причина: ${reason}. Снял: ${actorNick}`,
        type: "warning",
      });
      logs.push(`снял выговор с ${targetNick} — ${reason}`);
    }
  } else if (kind === "warning") {
    if (locked) {
      return fail(
        "failed-precondition",
        "Выдача предупреждений заблокирована — выдавайте только выговоры",
        409,
      );
    }
    warnings += 1;
    notes.push({
      message: `${targetNick}, вам выдано предупреждение (${warnings}/${WARN_LIMIT}). Причина: ${reason}. Выдал: ${actorNick}`,
      type: "warning",
    });
    logs.push(`выдал предупреждение ${targetNick} (${warnings}/${WARN_LIMIT}) — ${reason}`);
    if (warnings >= WARN_LIMIT) {
      warnings = 0;
      locked = true;
      addReprimand(`лимит предупреждений (${WARN_LIMIT}/${WARN_LIMIT}) → `);
    }
  } else {
    addReprimand("");
  }

  patch.warnings_count = warnings;
  patch.reprimands_count = reprimands;
  patch.warnings_locked = locked;

  const fresh = await updateUser(id, patch);
  for (const note of notes) await notify(id, note.message, note.type);
  for (const log of logs) await audit(log, se);

  return ok({ user: publicUser(fresh || { ...target, ...patch }) });
};

/* ------------------------ Отчёты: проверка ------------------------ */

/** Одобрение/отклонение отчёта + начисление выплаты на баланс. */
export const opReview: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const p = se.profile as UserRow;
  if (!canPerm(p, "can_review_reports", se.matrix)) return deny("Нет права одобрять отчёты.");

  const report = await getReport(String(body?.id || ""));
  if (!report) return fail("not-found", "Отчёт не найден.", 404);
  if (report.author_id === se.userId && !canPerm(p, "can_view_all_reports", se.matrix)) {
    return deny("Нельзя проверять собственный отчёт.");
  }
  if (report.status !== "pending") return fail("failed-precondition", "Отчёт уже обработан.");

  const approve = body?.approve === true;
  const comment = String(body?.comment || "").slice(0, 1000);
  const payout = approve ? Math.max(0, Math.floor(Number(body?.paid) || 0)) : 0;

  await updateReport(report.id, {
    status: approve ? "approved" : "rejected",
    review_comment: comment,
    reviewer_nickname: myNick(se),
    reviewed_at: new Date().toISOString(),
    payout,
  });

  if (approve && payout > 0 && report.author_id) {
    const current = await getBalance(report.author_id).catch(() => 0);
    await setBalance(report.author_id, current + payout).catch(() => {});
    await insertHistory({
      userId: report.author_id,
      userName: report.author_nickname,
      amount: payout,
      type: "accrual",
      reason: `Одобрен отчёт #${report.id.slice(0, 5).toUpperCase()}`,
      by: myNick(se),
    }).catch(() => {});
  }

  /* Уведомление автору отчёта (notifications). Текст строго по шаблону:
     «{AuthorNickname}, ваш отчёт ({ДД.ММ, тип экзамена}) был одобрен|отклонён. Рассмотрел: {ReviewerNickname}» */
  if (report.author_id) {
    // Никнейм автора — «как в базе» (Имя_Фамилия): берём из users, а если
    // сотрудник удалён — из самого отчёта (author_nickname).
    const author = await getUserById(report.author_id).catch(() => null);
    const authorNick = rawNick(author?.nickname || report.author_nickname);
    const meta = [shortDate(report.created_at), examTypeOf(report)].filter(Boolean).join(", ");
    const details = meta ? `(${meta})` : `#${String(report.id).slice(0, 5).toUpperCase()}`;
    const reviewerNick = rawNick(se.profile?.nickname);
    const verdict = approve ? "был одобрен" : "был отклонён";
    const reason = !approve && comment ? `. Причина: ${comment}` : "";
    await notify(
      report.author_id,
      `${authorNick}, ваш отчёт ${details} ${verdict}. Рассмотрел: ${reviewerNick}${reason}`,
      approve ? "report-approved" : "report-rejected",
    );
  }

  return ok(true);
};

/** Списание с баланса (право manage_balance / Developer). */
export const opDeduct: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const p = se.profile as UserRow;
  if (!legacyPerm(p, "manage_balance")) return deny("Нет права списывать с баланса.");

  const userId = String(body?.userId || "");
  if (!userId) return fail("invalid-argument", "Не указан сотрудник.");
  const amount = Math.floor(Number(body?.amount) || 0);
  if (amount <= 0) return fail("invalid-argument", "Сумма списания должна быть положительной.");

  const current = await getBalance(userId);
  await setBalance(userId, current - amount);
  await insertHistory({
    userId,
    userName: String(body?.userName || ""),
    amount: -amount,
    type: "deduct",
    reason: String(body?.reason || "").slice(0, 300),
    by: myNick(se),
  });
  return ok(true);
};

/* ------------------------ Матрица прав ------------------------ */

export const opRbacGet: OpFn = async (se) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const matrix = normalizeMatrix(se.matrix);
  return ok({
    matrix,
    positions: positionsMeta(),
    perms: permsMeta(),
    me: {
      position: positionOf(se.profile),
      level: levelOf(se.profile),
      perms: [...permSet(se.profile, matrix)],
    },
  });
};

export const opRbacSave: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  if (!isDev(se.profile)) return deny("Настраивать матрицу прав может только разработчик.");
  const matrix = normalizeMatrix(body?.matrix);
  await upsertRolePermissions(matrix);
  invalidateMatrix();
  return ok({ matrix });
};

/** Дизайн префиксов (бейджей) должностей — читают все вошедшие. */
export const opPrefixesGet: OpFn = async (se) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const raw = await getSetting<any>(PREFIX_SETTING_KEY).catch(() => null);
  return ok({ prefixes: normalizePrefixes(raw) });
};

/** Сохранение дизайна префиксов — только Developer. */
export const opPrefixesSave: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  if (!isDev(se.profile)) return deny("Настраивать дизайн префиксов может только Developer.");
  const prefixes = normalizePrefixes(body?.prefixes);
  await putSetting(PREFIX_SETTING_KEY, prefixes);
  return ok({ prefixes });
};

/* --------------------- Конфигуратор сайта --------------------- */

/**
 * Публичное чтение конфигурации сайта: тема, фон, частицы, тикер,
 * режим ЧС, шапка, звуки, виджет сервера и тех. работы.
 * Используется при загрузке страниц — без входа и лишних запросов.
 */
export const opSiteConfigGet: OpFn = async () => {
  const raw = await getSetting<any>(SITE_CONFIG_KEY).catch(() => null);
  return ok({ config: normalizeSiteConfig(raw) });
};

/**
 * Сохранение конфигурации — только Developer.
 * body.reset === true записывает безопасные значения по умолчанию
 * («Сбросить всё к стандарту»).
 */
export const opSiteConfigSave: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  if (!isDev(se.profile)) return deny("Настраивать конфигуратор сайта может только Developer.");
  const config = normalizeSiteConfig(body?.reset === true ? null : body?.config);
  await putSetting(SITE_CONFIG_KEY, config);
  return ok({ config });
};

/** Идемпотентная миграция: приводит роли к 7 должностям PTD + Developer. */
export const opMigrateRbac: OpFn = async (se) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  if (!isDev(se.profile)) return deny("Миграцию может запускать только разработчик.");

  const existing = await selectRolePermissions().catch(() => ({}));
  if (!Object.keys(existing).length) await upsertRolePermissions(defaultMatrix()).catch(() => {});
  invalidateMatrix();

  const users = await selectUsers();
  let migrated = 0;
  let skipped = 0;
  for (const user of users) {
    const position = positionOf(user);
    if (String(user.role || "") === position && POSITIONS[position]) {
      skipped++;
      continue;
    }
    await updateUser(user.id, { role: position });
    migrated++;
  }
  const matrix = await loadMatrix(true);
  return ok({ migrated, skipped, total: users.length, matrix });
};

/* ============================================================
   Публичные заявления: два независимых направления
     1) Полицейская Академия — academy_form → applications(app_type=academy)
     2) Контрактная служба   — contract_form → applications(app_type=contract)
   ============================================================ */

/** Кулдаун между заявками одного направления (IP + отпечаток браузера). */
export const APPLY_RATE_MS = 10 * 60 * 1000;

export const opAcademyCaptcha: OpFn = async () => ok(await captchaQuestion());

/**
 * Публичное чтение форм (главная страница). Вместе с формами отдаём
 * конфигурацию сайта — тема, тикер, тех. работы и виджет сервера
 * приходят одним запросом, без дополнительных циклов.
 */
export const opAcademyFormGet: OpFn = async (_se, body) => {
  const site = normalizeSiteConfig(await getSetting<any>(SITE_CONFIG_KEY).catch(() => null));
  const only = kindOf(body?.kind);
  if (only) {
    const form = await loadForm(only.key);
    return ok({ form, forms: { [only.key]: form }, site });
  }
  const forms = await loadForms();
  return ok({ forms, form: forms[APP_KINDS.academy.key], site });
};

/** Сохранение формы направления (конструктор в /ptd). */
export const opAcademyFormSave: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  if (!canPerm(se.profile, "can_edit_academy_form", se.matrix)) {
    return deny("Нет права настраивать формы заявлений.");
  }
  try {
    const form = await saveForm(String(body?.kind || ""), body?.form, myNick(se));
    return ok({ form });
  } catch (error: any) {
    // Валидация формы — это ошибка запроса (400), а не сбой базы
    if (error?.code === "invalid-argument") return fail("invalid-argument", String(error.message));
    throw error;
  }
};

/** Открытие/закрытие приёма по направлению. */
export const opAcademyOpenSet: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  if (!canPerm(se.profile, "can_edit_academy_form", se.matrix)) {
    return deny("Нет права открывать или закрывать приём заявлений.");
  }
  const def = kindOf(body?.kind);
  if (!def) return fail("invalid-argument", "Неизвестное направление приёма.");
  const form = await setFormOpen(def.key, body?.open === true, myNick(se));
  return ok({ kind: def.key, open: form.open });
};

/** Отправка заявки (публично): honeypot → приём → капча → ответы → лимит → дубли. */
export const opAcademyApply: OpFn = async (_se, body, ctx) => {
  const data = body?.data && typeof body.data === "object" ? body.data : {};
  const def = kindOf(data.kind) || APP_KINDS.academy;

  // 1. Honeypot: бот заполнил невидимое поле — молча «принимаем», но не пишем
  if (String(data.websiteUrl || "").trim()) return ok({ submitted: false });

  // 2. Приём по направлению открыт?
  const form = await loadForm(def.key);
  if (!form.open) {
    return fail("recruitment-closed", `Приём заявлений «${def.fullLabel}» временно закрыт. Следите за объявлениями.`);
  }

  // 3. Контрольный вопрос
  const captcha = await checkCaptcha(data.captcha);
  if (captcha.code) return fail(captcha.code, captcha.error);

  // 4. Ответы по актуальной форме
  const checked = validateAnswers(form, data.answers);
  if (checked.error) return fail("invalid-answers", checked.error);
  const nick = checked.nick;
  const nicknameNorm = nickKey(nick);

  // 5. Кулдаун: IP + отпечаток браузера, отдельно для каждого направления
  const ip = String(ctx?.ip || "").slice(0, 80);
  const fingerprint = String(data.fp || "").slice(0, 80);
  const ipHash = ip || fingerprint ? sha256Hex(`${def.key}|${ip}|${fingerprint}`).slice(0, 40) : "";
  if (ipHash) {
    const left = await rateLimitLeft(`${def.key}:${ipHash}`, APPLY_RATE_MS);
    if (left > 0) {
      return fail(
        "rate-limited",
        `Заявку можно отправить не чаще раза в 10 минут. Повторите через ${Math.ceil(left / 60000)} мин.`,
      );
    }
  }

  // 6. Дубли: «на рассмотрении» по этому направлению или по второму
  const current = await findApplicationByNick(def.key, nicknameNorm);
  if (current && current.status === "pending") {
    return fail(
      "duplicate-pending",
      `Заявка игрока «${nick}» на «${def.fullLabel}» уже находится на рассмотрении. Повторная отправка будет доступна после решения.`,
    );
  }
  const otherDef = otherKindOf(def.key);
  const otherCurrent = await findApplicationByNick(otherDef.key, nicknameNorm);
  if (otherCurrent && otherCurrent.status === "pending") {
    return fail(
      "duplicate-pending",
      `У игрока «${nick}» уже есть заявка на «${otherDef.fullLabel}» на рассмотрении — дождитесь решения руководства.`,
    );
  }

  // 7. Запись: ответы + снимок формы (анкета останется читаемой после правок)
  const levelField = form.fields.find((field) => field.system === "level" || field.id === "level");
  const level = levelField ? Number(checked.values[levelField.id]) || 0 : 0;
  const code = applicationCode();
  try {
    await insertApplication({
      appType: def.key,
      nickname: nick,
      nicknameNorm,
      level,
      answers: checked.values,
      formSnapshot: form.fields,
      ipHash: ipHash.slice(0, 16),
      code,
    });
  } catch (error: any) {
    if (error?.code === "already-exists") {
      return fail("duplicate-pending", `Заявка игрока «${nick}» уже находится на рассмотрении.`);
    }
    throw error;
  }
  if (ipHash) await touchRateLimit(`${def.key}:${ipHash}`);

  return ok({ submitted: true, code, nick, kind: def.key, kindLabel: def.label });
};

/** Статус заявки по никнейму (публично): ищем сразу в обоих направлениях. */
export const opAcademyStatus: OpFn = async (_se, body) => {
  const nick = String(body?.nick || "").trim();
  if (!NICK_RE.test(nick)) return fail("invalid-nick", "Введите никнейм в формате «Имя_Фамилия».");

  const rows = await selectApplicationsByNick(nickKey(nick));
  if (!rows.length) return fail("not-found", "Заявка с таким никнеймом не найдена.", 404);

  const apps = rows.map((row) => {
    const view = applicationView(row);
    const base = {
      kind: view.kind,
      kindRu: view.kindRu,
      kindFullRu: view.kindFullRu,
      nick: view.nick,
      status: view.status,
      statusRu: STATUS_RU[view.status] || view.status,
      comment: view.comment,
      reviewedBy: view.reviewedBy,
      reviewedAt: view.reviewedAt,
      createdAt: view.createdAt,
      level: view.level,
      code: view.code,
    };
    // Ответы и снимок формы — только для контракта (из них собирается BB-код)
    return view.kind === "contract"
      ? { ...base, answers: view.answers, formSnapshot: view.formSnapshot }
      : base;
  });
  apps.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return ok({ nick, apps, ...apps[0] });
};

/** Вкладка «Заявки» (право can_view_academy_apps). */
export const opAcademyList: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  if (!canPerm(se.profile, "can_view_academy_apps", se.matrix)) return deny("Нет доступа к заявкам.");

  const only = kindOf(body?.kind);
  const rows = await selectApplications(only ? only.key : undefined, 500);
  return ok(
    rows.map((row) => {
      const view = applicationView(row);
      return { ...view, statusRu: STATUS_RU[view.status] || view.status };
    }),
  );
};

/** Решение по заявке (право can_review_academy_apps). */
export const opAcademyReview: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  if (!canPerm(se.profile, "can_review_academy_apps", se.matrix)) return deny("Нет права рассматривать заявки.");

  const def = kindOf(body?.kind) || APP_KINDS.academy;
  const approve = body?.approve === true;
  const comment = String(body?.comment || "").trim().slice(0, 500);
  if (!approve && !comment) return fail("invalid-argument", "Укажите причину отклонения.");

  const id = String(body?.id || "").trim();
  if (!id) return fail("invalid-argument", "Некорректный идентификатор заявки.");

  const application = await getApplication(def.key, id);
  if (!application) return fail("not-found", "Заявка не найдена.", 404);

  const target = approve ? "approved" : "rejected";
  if (application.status === target) return fail("failed-precondition", "Заявка уже в этом статусе.");

  await updateApplication(application.id, {
    status: target,
    review_comment: comment,
    reviewer_nickname: myNick(se),
    reviewed_at: new Date().toISOString(),
  });
  return ok(true);
};

/* ------------------------------------------------------------
   Уведомления (колокольчик в шапке /ptd)
   ------------------------------------------------------------
   Список читается при открытии /ptd и при клике на колокольчик —
   фонового опроса нет. «Прочитать все» — одна операция.
   ------------------------------------------------------------ */

/** Уведомления текущего пользователя (новые сверху) + непрочитанные. */
export const opNotificationsList: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;

  const limit = Math.min(100, Math.max(1, Math.floor(Number(body?.limit) || 40)));
  const [rows, unread] = await Promise.all([
    selectNotifications(se.userId, limit),
    countUnreadNotifications(se.userId).catch(() => 0),
  ]);
  return ok({ notifications: rows.map(notificationView).filter(Boolean), unread });
};

/** «Прочитать все»: помечает все уведомления пользователя прочитанными. */
export const opNotificationsRead: OpFn = async (se) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  await markNotificationsRead(se.userId);
  return ok({ unread: 0 });
};

/* ------------------------------------------------------------
   Ведомость выплат: отметка «Выплачено в игре» (Commander и выше)
   ------------------------------------------------------------ */

export const opPayoutMark: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const p = se.profile as UserRow;
  const myLevel = levelOf(p);
  if (!(isDev(p) || canPerm(p, "can_mark_payouts_paid", se.matrix))) {
    return deny("Подтверждать выплаты можно по праву «Отметка Выплачено в игре».");
  }

  const userId = String(body?.userId || "").trim();
  if (!userId) return fail("invalid-argument", "Не указан сотрудник.");

  const target = await getUserById(userId);
  const targetNick = rawNick(target?.nickname || "");
  const reports = await selectReports({ authorId: userId, limit: 2000 });
  const pending = reports.filter((r) => r.status === "approved" && Number(r.payout) > 0 && r.paid_out !== true);
  if (!pending.length) return ok({ sum: 0, count: 0 });

  const sum = pending.reduce((acc, r) => acc + (Number(r.payout) || 0), 0);
  const actor = rawNick(se.profile?.nickname);
  await markReportsPaid(pending.map((r) => r.id), actor);
  await audit(`подтвердил выплату ${sum}$ сотруднику ${targetNick}`, se);
  await notify(
    userId,
    `${targetNick}, выплата ${sum}$ подтверждена. Подтвердил: ${actor}`,
    "payout",
  );
  return ok({ sum, count: pending.length });
};

/* ------------------------------------------------------------
   Безопасность и входы (Developer / Curator of PTD)
   ------------------------------------------------------------ */

export const opSecurityLogs: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const p = se.profile as UserRow;
  if (!(isDev(p) || canPerm(p, "can_view_security_logs", se.matrix))) {
    return deny("Журнал входов доступен по праву «Журнал входов и IP-аудит».");
  }
  const limit = Math.min(500, Math.max(1, Math.floor(Number(body?.limit) || 300)));
  const rows = await selectSecurityLogs(limit);
  return ok(rows.map((row) => ({
    id: row.id,
    nickname: row.nickname || "",
    login: row.login || "",
    status: row.status === "fail" ? "fail" : "ok",
    userAgent: row.user_agent || "",
    at: Date.parse(String(row.created_at || "")) || 0,
  })));
};

/* ------------------------------------------------------------
   Книга благодарностей и жалоб (публичная, с анти-спамом)
   ------------------------------------------------------------ */

export const FEEDBACK_RATE_MS = 30 * 60 * 1000;   // 1 отправка / 30 минут
const FEEDBACK_ROLES_LEVEL = 5;                    // Commander и выше

const canSeeFeedback = (p: UserRow, matrix?: unknown): boolean =>
  isDev(p) || canPerm(p, "can_manage_feedback", matrix || {});

export const opFeedbackCaptcha: OpFn = async () => ok(await captchaQuestion());

export const opFeedbackSend: OpFn = async (_se, body, ctx) => {
  const data = body?.data && typeof body.data === "object" ? body.data : (body || {});
  if (String(data?.hp || "").trim()) return ok({ silent: true });        // honeypot: тихий отказ

  const kind = data?.kind === "complaint" ? "complaint" : "thanks";
  const targetNick = normNick(data?.targetNick);
  const authorNick = normNick(data?.authorNick);
  const message = String(data?.message || "").trim().replace(/\s+/g, " ");
  const proof = String(data?.proof || "").trim().slice(0, 240);

  if (!isNick(targetNick) || !isNick(authorNick)) {
    return fail("invalid-argument", "Укажите ник сотрудника PTD и свой игровой ник (Имя_Фамилия).");
  }
  if (message.length < 20) return fail("invalid-argument", "Сообщение слишком короткое — минимум 20 символов.");
  if (/^(.)\1{9,}$/.test(message) || new Set(message.toLowerCase().replace(/\s/g, "")).size <= 2) {
    return fail("invalid-argument", "Похоже на флуд: напишите осмысленный текст.");
  }
  if (kind === "complaint" && !/^https?:\/\/\S+$/i.test(proof)) {
    return fail("invalid-argument", "Для жалобы обязательна ссылка на доказательства.");
  }

  const captcha = await checkCaptcha(data?.captcha);
  if (captcha.code) return fail(captcha.code, captcha.error);

  const ipKey = `feedback:${sha256Hex(String(ctx?.ip || "unknown")).slice(0, 24)}`;
  const left = await rateLimitLeft(ipKey, FEEDBACK_RATE_MS);
  if (left > 0) {
    return fail("rate-limited", `Повторно отправить можно через ${Math.ceil(left / 60000)} мин.`);
  }

  await insertFeedback({ kind, targetNick, authorNick, message, proofUrl: proof, ipHash: ipKey });
  await touchRateLimit(ipKey);
  return ok({ sent: true });
};

export const opFeedbackList: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  if (!canSeeFeedback(se.profile as UserRow, se.matrix)) return deny("Обращения доступны по праву «Жалобы и благодарности».");
  const limit = Math.min(500, Math.max(1, Math.floor(Number(body?.limit) || 300)));
  const rows = await selectFeedback(limit);
  return ok(rows.map((row) => ({
    id: row.id,
    kind: row.kind === "complaint" ? "complaint" : "thanks",
    targetNick: row.target_nick || "",
    authorNick: row.author_nick || "",
    message: row.message || "",
    proof: row.proof_url || "",
    status: row.status === "reviewed" ? "reviewed" : "new",
    at: Date.parse(String(row.created_at || "")) || 0,
  })));
};

export const opFeedbackMark: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  if (!canSeeFeedback(se.profile as UserRow, se.matrix)) return deny("Недостаточно прав.");
  const id = String(body?.id || "").trim();
  if (!id) return fail("invalid-argument", "Не указано обращение.");
  const status = body?.status === "new" ? "new" : "reviewed";
  await updateFeedback(id, { status });
  return ok({ id, status });
};

export const opFeedbackDelete: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  if (!canSeeFeedback(se.profile as UserRow, se.matrix)) return deny("Недостаточно прав.");
  const id = String(body?.id || "").trim();
  if (!id) return fail("invalid-argument", "Не указано обращение.");
  await deleteFeedback(id);
  await audit(`удалил обращение #${id.slice(0, 5).toUpperCase()}`, se);
  return ok(true);
};

/* ============================================================
   Веб-терминал PTD (LSPD OS Console)
   ============================================================
   Все команды проверяют права в матрице role_permissions и иерархию
   рангов на СЕРВЕРЕ: клиент получает либо результат, либо отказ. */

const TERM_DENY = "У вас недостаточно прав для использования данной команды.";

type TermKind = "ok" | "err" | "muted" | "accent";
type TermLine = { t: string; k: TermKind };

/** ID должности (1–7, 99) → ключ роли в базе */
const ROLE_BY_ID: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (const [key, meta] of Object.entries(POSITIONS)) map[String(meta.level)] = key;
  return map;
})();

const posIdOf = (row: UserRow): string => String(POSITIONS[positionOf(row)]?.level || 0);
const posTitleOf = (row: UserRow): string => POSITIONS[positionOf(row)]?.title || String(positionOf(row) || "—");
const termPad = (value: unknown, width: number): string => {
  const text = String(value ?? "");
  return text.length >= width ? text.slice(0, width - 1) + "…" : text + " ".repeat(width - text.length);
};
const termDate = (value: unknown): string => {
  const date = new Date(String(value ?? ""));
  if (!Number.isFinite(date.getTime())) return "—";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(date.getUTCDate())}.${p(date.getUTCMonth() + 1)}.${date.getUTCFullYear()}`;
};

/** Поиск сотрудника по игровому никнейму (без учёта регистра). */
async function findUserByNickname(input: string): Promise<UserRow | null> {
  const key = normNick(input).toLowerCase();
  if (!key) return null;
  const users = await selectUsers();
  return users.find((user) => normNick(user.nickname).toLowerCase() === key) || null;
}

/** Активность: последний отчёт или дата вступления (порог 5 дней). */
function activityOf(rows: ReportRow[], createdAt: unknown): { active: boolean; last: string } {
  let last = Date.parse(String(createdAt || "")) || 0;
  for (const row of rows) last = Math.max(last, Date.parse(String(row.created_at || "")) || 0);
  if (!last) return { active: false, last: "—" };
  const days = Math.floor((Date.now() - last) / 86400000);
  return { active: days <= 5, last: termDate(new Date(last).toISOString()) };
}

export const opTerminal: OpFn = async (se, body) => {
  const blocked = needProfile(se);
  if (blocked) return blocked;
  const p = se.profile as UserRow;
  const me = rawNick(p.nickname);
  const dev = isDev(p);

  const raw = String(body?.cmd ?? "").trim();
  if (!raw) return ok({ lines: [] });

  const parts = raw.split(/\s+/);
  const cmd = String(parts[0] || "").toLowerCase();
  const arg1 = String(parts[1] || "").trim();
  const arg2 = String(parts[2] || "").trim();
  const reason = parts.slice(2).join(" ").trim();
  const may = (perm: string): boolean => dev || canPerm(p, perm, se.matrix);
  const say = (t: string, k: TermKind = "muted"): TermLine => ({ t, k });
  const denied = (): OpResult => ok({ lines: [say(TERM_DENY, "err")] });

  /** Цель действия: ник обязателен, ранг строго ниже исполнителя. */
  const targetOf = async (nick: string): Promise<{ target: UserRow } | { error: OpResult }> => {
    if (!nick) return { error: ok({ lines: [say("Формат: <Nick_Name> — игровой ник через подчёркивание.", "err")] }) };
    const target = await findUserByNickname(nick);
    if (!target) return { error: ok({ lines: [say(`Сотрудник «${nick}» не найден.`, "err")] }) };
    if (target.id === se.userId) return { error: denied() };
    if (!dev && (positionOf(target) === "developer" || levelOf(target) >= levelOf(p))) return { error: denied() };
    return { target };
  };

  switch (cmd) {
    /* ------------------------------ help ------------------------------ */
    case "help":
      return ok({
        lines: [
          say(`PS LSPD-OS:\\PTD\\${me}> help`, "accent"),
          say(""),
          say("Доступные команды:", "ok"),
          say("  help                        — эта справка"),
          say("  clear                       — очистить окно терминала"),
          say("  me | info                   — карточка текущего сотрудника"),
          say("  roster [фильтр]             — состав PTD (право can_view_roster)"),
          say("  check <Nick_Name>           — досье сотрудника (право can_view_roster)"),
          say("  set <Nick_Name> <id>        — сменить должность (право can_manage_users)"),
          say("  warn <Nick_Name> <причина>  — +1 предупреждение (право can_issue_warnings)"),
          say("  unwarn <Nick_Name> <причина> — −1 предупреждение (право can_issue_warnings)"),
          say("  reprimand <Nick_Name> <причина> — +1 выговор (право can_issue_warnings)"),
          say("  unreprimand <Nick_Name> <причина> — −1 выговор (право can_issue_warnings)"),
          say("  logs [N]                    — последние аудит-логи (право can_view_audit_logs)"),
          say("  delreport <ID_отчёта>       — удалить отчёт (право can_delete_reports)"),
          say("  delapp <ID_заявки>          — удалить заявку (право can_delete_academy_apps)"),
          say(""),
          say("ID должностей:", "ok"),
          say("  1 — Student of PTD        5 — Commander of PTD"),
          say("  2 — Officer of PTD        6 — Assist. Curator of PTD"),
          say("  3 — Instructor of PTD     7 — Curator of PTD"),
          say("  4 — D.C. of PTD          99 — Developer"),
          say(""),
          say("Примеры:", "ok"),
          say("  set Loys_Surolev 3"),
          say("  warn Loys_Surolev Нарушение регламента PTD"),
          say("  check Loys_Surolev"),
        ],
      });

    /* ----------------------------- clear ----------------------------- */
    case "clear":
      return ok({ lines: [], clear: true });

    /* ---------------------------- me / info --------------------------- */
    case "me":
    case "info": {
      const rows = await selectReports({ authorId: se.userId, limit: 500 });
      const approved = rows.filter((row) => row.status === "approved").length;
      const act = activityOf(rows, p.created_at);
      return ok({
        lines: [
          say(`Карточка: ${me}`, "accent"),
          say("────────────────────────────────────────"),
          say(`Должность : ${posTitleOf(p)} (ID ${posIdOf(p)})`, "ok"),
          say(`Вступление: ${termDate(p.created_at)}`),
          say(`Предупреж.: ${Math.max(0, Number(p.warnings_count) || 0)}/3${p.warnings_locked ? " (выдача заблокирована)" : ""}`),
          say(`Выговоры  : ${Math.max(0, Number(p.reprimands_count) || 0)}/3`),
          say(`Отчёты    : ${rows.length} (одобрено ${approved})`),
          say(`Активность: ${act.last} · ${act.active ? "Активен" : "Неактивен"}`),
        ],
      });
    }

    /* ----------------------------- roster ---------------------------- */
    case "roster": {
      if (!may("can_view_roster")) return denied();
      const query = String(arg1 || "").toLowerCase();
      const users = await selectUsers();
      const reports = await selectReports({ limit: 2000 }).catch(() => [] as ReportRow[]);
      const rows = users
        .filter((user) => {
          if (!query) return true;
          return String(user.nickname || "").toLowerCase().includes(query)
            || posTitleOf(user).toLowerCase().includes(query);
        })
        .sort((a, b) => levelOf(b) - levelOf(a) || String(a.nickname).localeCompare(String(b.nickname), "ru"));

      const lines: TermLine[] = [
        say(`Состав PTD — ${rows.length} чел.${query ? ` · фильтр «${arg1}»` : ""}`, "accent"),
        say(`${termPad("Ник", 22)}${termPad("Должность", 24)}${termPad("Выг", 7)}Статус`, "ok"),
        say("─".repeat(66)),
      ];
      for (const user of rows) {
        const own = reports.filter((row) => row.author_id === user.id || row.author_nickname === user.nickname);
        const act = activityOf(own, user.created_at);
        lines.push(say(
          `${termPad(user.nickname, 22)}${termPad(posTitleOf(user), 24)}`
          + `${termPad(`${Math.max(0, Number(user.reprimands_count) || 0)}/3`, 7)}`
          + `${act.active ? "Активен" : `Неактив ${act.last}`}`,
        ));
      }
      return ok({ lines });
    }

    /* ------------------------------ check ---------------------------- */
    case "check": {
      if (!may("can_view_roster")) return denied();
      if (!arg1) return ok({ lines: [say("Формат: check <Nick_Name>", "err")] });
      const own = normNick(arg1).toLowerCase() === normNick(p.nickname).toLowerCase();
      const target = own ? p : await findUserByNickname(arg1);
      if (!target) return ok({ lines: [say(`Сотрудник «${arg1}» не найден.`, "err")] });
      if (!own && !dev && (positionOf(target) === "developer" || levelOf(target) > levelOf(p))) return denied();
      const rows = await selectReports({ authorId: target.id, limit: 500 });
      const approved = rows.filter((row) => row.status === "approved").length;
      const act = activityOf(rows, target.created_at);
      return ok({
        lines: [
          say(`Досье: ${target.nickname}`, "accent"),
          say("────────────────────────────────────────"),
          say(`Должность : ${posTitleOf(target)} (ID ${posIdOf(target)})`, "ok"),
          say(`Вступление: ${termDate(target.created_at)}`),
          say(`Предупреж.: ${Math.max(0, Number(target.warnings_count) || 0)}/3${target.warnings_locked ? " (выдача заблокирована)" : ""}`),
          say(`Выговоры  : ${Math.max(0, Number(target.reprimands_count) || 0)}/3`),
          say(`Отчёты    : ${rows.length} (одобрено ${approved})`),
          say(`Активность: ${act.last} · ${act.active ? "Активен" : "Неактивен"}`),
        ],
      });
    }

    /* ------------------------------- set ----------------------------- */
    case "set": {
      if (!may("can_manage_users") && !may("can_manage_staff")) return denied();
      if (!arg1 || !arg2) return ok({ lines: [say("Формат: set <Nick_Name> <idДолжности>", "err")] });
      const role = ROLE_BY_ID[arg2];
      if (!role) {
        return ok({
          lines: [
            say(`Некорректный ID должности: «${arg2}».`, "err"),
            say("Валидные ID: 1–7 и 99", "muted"),
            say("  1 — Student · 2 — Officer · 3 — Instructor · 4 — D.C.", "muted"),
            say("  5 — Commander · 6 — Assist. Curator · 7 — Curator · 99 — Developer", "muted"),
            say("Синтаксис: set <Nick_Name> <id>   (пример: set Loys_Surolev 3)", "muted"),
          ],
        });
      }
      const found = await targetOf(arg1);
      if ("error" in found) return found.error;
      const result = await opAssignPosition(se, { id: found.target.id, role });
      if (!result.ok) {
        return ok({ lines: [say(result.code === "permission-denied" ? TERM_DENY : String(result.message || "Не удалось изменить должность."), "err")] });
      }
      const title = POSITIONS[role]?.title || role;
      return ok({
        lines: [say(`Пользователю ${found.target.nickname} установлена группа ${arg2} (${title})`, "ok")],
        user: result.data?.user || null,
      });
    }

    /* --------------------- warn / unwarn / reprimand ------------------ */
    case "warn":
    case "unwarn":
    case "reprimand":
    case "unreprimand": {
      if (!may("can_issue_warnings")) return denied();
      if (!arg1 || !reason) {
        return ok({ lines: [say(`Формат: ${cmd} <Nick_Name> <причина>`, "err")] });
      }
      const found = await targetOf(arg1);
      if ("error" in found) return found.error;
      const kind = cmd.includes("reprimand") ? "reprimand" : "warning";
      const action = cmd.startsWith("un") ? "remove" : "add";
      const result = await opSanction(se, { id: found.target.id, kind, action, reason });
      if (!result.ok) {
        return ok({ lines: [say(result.code === "permission-denied" ? TERM_DENY : String(result.message || "Не удалось выполнить действие."), "err")] });
      }
      const user = (result.data?.user || {}) as any;
      const what = kind === "warning" ? "предупреждение" : "выговор";
      const counter = kind === "warning"
        ? `${Math.max(0, Number(user.warningsCount) || 0)}/3`
        : `${Math.max(0, Number(user.reprimandsCount) || 0)}/3`;
      const lines: TermLine[] = [
        say(`${action === "add" ? "Выдано" : "Снято"}: ${what} · ${found.target.nickname} (${counter})`, "ok"),
        say(`Причина: ${reason}`),
      ];
      if (action === "add" && kind === "warning" && user.warningsLocked === true && counter === "0/3") {
        lines.push(say("3/3 предупреждений → начислен выговор, выдача предупреждений заблокирована", "accent"));
      }
      if (action === "add" && kind === "reprimand" && user.position === "officer") {
        lines.push(say("3/3 выговоров → сотрудник переведён на Officer of PTD", "accent"));
      }
      lines.push(say("Уведомление отправлено, запись добавлена в аудит-логи"));
      return ok({ lines, user: user?.id ? user : null });
    }

    /* ------------------------------ logs ----------------------------- */
    case "logs": {
      if (!may("can_view_audit_logs")) return denied();
      const want = Math.min(50, Math.max(1, Math.floor(Number(arg1) || 10)));
      const rows = (await selectHistory(200)).map(historyView).filter((row: any) => row.type === "audit");
      const list = rows.slice(0, want);
      const lines: TermLine[] = [
        say(`Аудит-логи PTD — последние ${list.length} записей`, "accent"),
        say("─".repeat(66)),
      ];
      if (!list.length) lines.push(say("Записей пока нет."));
      for (const row of list) {
        lines.push(say(`${termDate(new Date(row.at).toISOString())}  ${row.reason || "—"}`));
      }
      return ok({ lines });
    }

    /* --------------------- delreport / delapp ------------------------ */
    case "delreport":
    case "delapp": {
      const isReport = cmd === "delreport";
      if (!may(isReport ? "can_delete_reports" : "can_delete_academy_apps")) return denied();
      const id = String(arg1 || "").trim();
      if (!id) return ok({ lines: [say(`Формат: ${cmd} <ID>`, "err")] });
      if (isReport) {
        const result = await opDelete(se, { col: "reports", id });
        if (!result.ok) {
          return ok({ lines: [say(result.code === "permission-denied" ? TERM_DENY : String(result.message || "Отчёт не найден."), "err")] });
        }
        return ok({ lines: [say(`Отчёт #${id.slice(0, 5).toUpperCase()} удалён`, "ok")], refresh: "reports" });
      }
      let result = await opDelete(se, { col: "applications", id, kind: "academy" });
      if (!result.ok && result.code === "not-found") {
        result = await opDelete(se, { col: "applications", id, kind: "contract" });
      }
      if (!result.ok) {
        return ok({ lines: [say(result.code === "permission-denied" ? TERM_DENY : String(result.message || "Заявка не найдена."), "err")] });
      }
      return ok({ lines: [say(`Заявка #${id.slice(0, 5).toUpperCase()} удалена`, "ok")], refresh: "applications" });
    }

    default:
      return ok({ lines: [say(`Команда «${cmd}» не найдена. Введите «help» для списка команд.`, "err")] });
  }
};

/* ============================================================
   Реестр операций и публичный список
   ============================================================ */

export const OPS: Record<string, OpFn> = {
  // вход и сессия
  login: opLogin,
  sessionCheck: opSessionCheck,
  logout: opLogout,
  registerDev: opRegisterDev,
  setupStatus: opSetupStatus,
  // данные кабинета
  list: opList,
  get: opGet,
  set: opSet,
  add: opAdd,
  update: opUpdate,
  delete: opDelete,
  sync: opSync,
  // состав PTD
  roster: opRoster,
  staffCreate: opStaffCreate,
  staffUpdate: opStaffUpdate,
  assignPosition: opAssignPosition,
  sanction: opSanction,
  terminal: opTerminal,
  // отчёты и выплаты
  review: opReview,
  deduct: opDeduct,
  // уведомления (колокольчик в шапке)
  notifications: opNotificationsList,
  notificationsRead: opNotificationsRead,
  // ведомость выплат и аудит безопасности
  payoutMark: opPayoutMark,
  securityLogs: opSecurityLogs,
  // книга благодарностей и жалоб
  feedbackCaptcha: opFeedbackCaptcha,
  feedbackSend: opFeedbackSend,
  feedbackList: opFeedbackList,
  feedbackMark: opFeedbackMark,
  feedbackDelete: opFeedbackDelete,
  // матрица прав
  rbacGet: opRbacGet,
  rbacSave: opRbacSave,
  migrateRbac: opMigrateRbac,
  // дизайн префиксов (бейджей) должностей
  prefixesGet: opPrefixesGet,
  prefixesSave: opPrefixesSave,
  // конфигуратор сайта (тема, фон, тикер, режим ЧС, тех. работы)
  siteConfigGet: opSiteConfigGet,
  siteConfigSave: opSiteConfigSave,
  // публичные заявления
  academyCaptcha: opAcademyCaptcha,
  academyApply: opAcademyApply,
  academyStatus: opAcademyStatus,
  academyList: opAcademyList,
  academyReview: opAcademyReview,
  academyFormGet: opAcademyFormGet,
  academyFormSave: opAcademyFormSave,
  academyOpenSet: opAcademyOpenSet,
};

/** Операции без входа (главная страница, вход, проверка сессии). */
export const PUBLIC_OPS = new Set<string>([
  "login",
  "logout",
  "sessionCheck",
  "registerDev",
  "setupStatus",
  "academyCaptcha",
  "academyApply",
  "academyStatus",
  "academyFormGet",
  "siteConfigGet",
  "feedbackCaptcha",
  "feedbackSend",
]);
