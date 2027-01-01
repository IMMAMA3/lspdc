/**
 * ============================================================
 *  LSPD Center — формы: отчёт инструктора и два направления приёма
 * ============================================================
 *  Формы хранятся в app_settings (JSONB) и правятся в конструкторе /ptd:
 *    report_form   — отчёт инструктора (кабинет)
 *    academy_form  — заявление в Полицейскую Академию (открыто по умолчанию)
 *    contract_form — заявление на Контрактную службу (закрыто по умолчанию)
 *  Если в базе формы нет, используется регламент по умолчанию.
 * ============================================================
 */
import { randomInt } from "node:crypto";
import { getSetting, putSetting } from "./store";
import { hmacHex, sessionSecret } from "./security";
import { normNick } from "./text";

export const FORM_TYPES = ["text", "number", "screenshot", "select"];
/** Типы полей формы отчёта инструктора (кабинет, шире, чем у заявок). */
export const REPORT_FIELD_TYPES = ["text", "textarea", "radio", "checkbox", "select", "number"];
/** Типы полей со списком вариантов (options) — для них варианты сохраняются всегда. */
export const OPTION_FIELD_TYPES = ["select", "radio", "checkbox"];
export const ACADEMY_KIND = "academy";
export const CONTRACT_KIND = "contract";
export const KIND_KEYS = [ACADEMY_KIND, CONTRACT_KIND];

export const NICK_RE = /^[A-Za-zА-Яа-яЁё]{2,20}_[A-Za-zА-Яа-яЁё]{2,20}$/;

const newFieldId = (): string =>
  "f_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);

export interface FormField {
  id: string;
  label: string;
  placeholder?: string;
  type: string;
  required: boolean;
  options: string[];
  section?: number;
  system?: string;
}

export interface FormDoc {
  kind: string;
  title: string;
  description: string;
  open: boolean;
  fields: FormField[];
}

/* ---------------------- Отчёт инструктора ---------------------- */

export const REPORT_FORM_KEY = "report_form";

/** Стабильные id полей: по ним считаются выплаты и строится статистика. */
export const defaultReportForm = (): FormDoc => ({
  kind: "report",
  title: "Отчёт о принятии экзамена",
  description: "Заполняется инструктором после проведения экзамена с курсантом.",
  open: true,
  fields: [
    { id: "cadet", type: "text", label: "Nick Name курсанта", placeholder: "John_Carter", required: true, options: [] },
    { id: "exam", type: "radio", label: "Экзамен", placeholder: "", required: true, options: ["Лекция", "Теория", "Арест", "10-55"] },
    { id: "result", type: "radio", label: "Результат", placeholder: "", required: true, options: ["Сдал", "Не сдал"] },
    { id: "score", type: "number", label: "Балл (из 100)", placeholder: "", required: true, options: [] },
    { id: "proof", type: "text", label: "Ссылка на доказательство", placeholder: "https://imgur.com/…", required: false, options: [] },
    { id: "note", type: "textarea", label: "Комментарий инструктора", placeholder: "", required: false, options: [] },
  ],
});

/* ------------------- Полицейская Академия ---------------------- */

const F_NICK = { id: "nick", system: "nick", type: "text", label: "Ваш игровой никнейм", placeholder: "John_Carter", required: true, options: [] };
const F_LEVEL = { id: "level", system: "level", type: "number", label: "Ваш игровой уровень", placeholder: "12", required: true, options: [] };
const F_PASS = { id: "passport", type: "screenshot", label: "Скриншот паспорта", placeholder: "https://imgur.com/…  (/pass + /time)", required: true, options: [] };
const F_LIC = { id: "licenses", type: "screenshot", label: "Скриншот лицензий", placeholder: "https://imgur.com/…  (/licenses + /time)", required: true, options: [] };
const F_SKILL = { id: "skills", type: "screenshot", label: "Скриншот навыков владения оружием", placeholder: "https://imgur.com/…  (/myskill + /time)", required: true, options: [] };

export const defaultAcademyForm = (): FormDoc => ({
  kind: ACADEMY_KIND,
  title: "Заявление в Полицейскую Академию LSPD",
  description:
    "Заполните форму — руководство PTD рассмотрит заявку. Скриншоты загрузите на Imgur (imgur.com) или Yapx (yapx.ru) и вставьте прямые ссылки.",
  open: true,
  fields: [{ ...F_NICK }, { ...F_LEVEL }, { ...F_PASS }, { ...F_LIC }, { ...F_SKILL }] as FormField[],
});

/* --------------------- Контрактная служба ---------------------- */

export const CONTRACT_SECTIONS: Record<number, string> = {
  1: "I. Контактная информация",
  2: "II. Персональная информация",
  3: "III. ООС Информация",
  4: "IV. Соглашение и подпись",
};

const YES_NO = ["Да", "Нет"];
const AGREEMENT_RULES =
  "Я соглашаюсь со всеми правилами и условиями полицейского департамента. " +
  "Также уверяю, что все данные мною ответы в этой заявке являются правдивыми, " +
  "и я не имею конфликтов с департаментом, а также не состою в черном списке";

const cf = (id: string, section: number, label: string, extra: Partial<FormField> = {}): FormField => ({
  id,
  section,
  label,
  type: "text",
  required: true,
  options: [],
  ...extra,
});

/** Стандартный шаблон контракта: 17 полей в 4 секциях (правится в конструкторе). */
export const contractFields = (): FormField[] => [
  /* I. Контактная информация */
  cf("firstName", 1, "Ваше полное имя", { system: "firstName", placeholder: "John" }),
  cf("lastName", 1, "Ваша полная фамилия", { system: "lastName", placeholder: "Carter" }),
  cf("birthDate", 1, "Дата вашего рождения", { placeholder: "01.01.99" }),
  cf("gender", 1, "Ваш пол", { type: "select", options: ["Мужской", "Женский"] }),
  cf("phone", 1, "Контактный телефон", { placeholder: "555-0123" }),
  /* II. Персональная информация */
  cf("hasGroundLicense", 2, "Имеется ли у Вас разрешение на владение наземным транспортом?", { type: "select", options: YES_NO }),
  cf("hasAirLicense", 2, "Имеется ли у Вас лицензия на управления авиацией?", { type: "select", options: YES_NO }),
  cf("hasWeaponLicense", 2, "Имеется ли у Вас лицензия на ношение огнестрельного оружия?", { type: "select", options: YES_NO }),
  cf("priorService", 2, "Служили ли Вы в силовых структурах? [ Если да, перечислите в каких ]", { placeholder: "Нет / LSPD, 2023" }),
  /* III. ООС Информация */
  cf("level", 3, "Ваш игровой уровень", { type: "number", system: "level", placeholder: "12" }),
  cf("passport", 3, "Скриншот паспорта", { type: "screenshot", placeholder: "https://imgur.com/…  (/showpass + /time)" }),
  cf("licenses", 3, "Скриншот лицензий", { type: "screenshot", placeholder: "https://imgur.com/…  (/licenses + /time)" }),
  cf("skills", 3, "Скриншот навыков владения оружием", { type: "screenshot", placeholder: "https://imgur.com/…  (/myskill + /time)" }),
  /* IV. Соглашение и подпись */
  cf("agreeRules", 4, AGREEMENT_RULES, { type: "select", options: YES_NO, system: "agree" }),
  cf("agreeTerms", 4, "Я принимаю условия данного заявления", { type: "select", options: YES_NO, system: "agree" }),
  cf("date", 4, "Дата заполнения", { placeholder: "дд.мм.гг", system: "date", required: false }),
  cf("signature", 4, "Подпись", { placeholder: "John Carter" }),
];

export const defaultContractForm = (): FormDoc => ({
  kind: CONTRACT_KIND,
  title: "CONTRACT SERVICE AND INITIAL SCREENING FORM",
  description:
    "Заполните все 4 секции формы. Скриншоты загрузите на Imgur (imgur.com) или Yapx (yapx.ru), " +
    "обязательно с командой /time. Заявка автоматически связывается с ником «Имя_Фамилия» из первых двух полей.",
  open: false,
  fields: contractFields(),
});

/** Реестр направлений: порядок ключей = порядок блоков на главной. */
export const APP_KINDS: Record<string, { key: string; settingKey: string; label: string; fullLabel: string; badge: string; defaultOpen: boolean }> = {
  [ACADEMY_KIND]: {
    key: ACADEMY_KIND,
    settingKey: "academy_form",
    label: "Академия",
    fullLabel: "Полицейская Академия",
    badge: "🎓",
    defaultOpen: true,
  },
  [CONTRACT_KIND]: {
    key: CONTRACT_KIND,
    settingKey: "contract_form",
    label: "Контракт",
    fullLabel: "Контрактная служба",
    badge: "📄",
    defaultOpen: false,
  },
};

export const kindOf = (kind: unknown) => APP_KINDS[String(kind ?? "").trim()] || null;
export const otherKindOf = (key: string) => (key === ACADEMY_KIND ? APP_KINDS[CONTRACT_KIND] : APP_KINDS[ACADEMY_KIND]);

/** Приведение поля формы к безопасному виду. */
export function normalizeField(field: any, allowedTypes: string[] = FORM_TYPES): FormField {
  const type = allowedTypes.includes(field?.type) ? String(field.type) : "text";
  // Варианты выбора сохраняем для ВСЕХ списочных типов (radio/checkbox/select).
  // Раньше массив options обнулялся для radio — из-за этого после перезагрузки
  // страницы пропадали варианты поля «Тип экзамена» и выплаты по ним.
  const rawOptions = Array.isArray(field?.options) ? field.options : [];
  const listOptions: string[] = rawOptions
    .map((option: unknown) => String(option ?? "").trim().slice(0, 120))
    .filter((option: string) => option.length > 0);
  const options: string[] = OPTION_FIELD_TYPES.includes(type)
    ? Array.from(new Set<string>(listOptions)).slice(0, 30)
    : [];
  const out: FormField = {
    id: String(field?.id || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || newFieldId(),
    label: String(field?.label || "").trim().slice(0, 400),
    placeholder: String(field?.placeholder || "").trim().slice(0, 200),
    type,
    required: field?.required !== false,
    options,
  };
  const section = Number(field?.section);
  if (Number.isInteger(section) && section >= 1 && section <= 9) out.section = section;
  const SYSTEM_KEYS = ["nick", "level", "firstName", "lastName", "agree", "date"];
  if (SYSTEM_KEYS.includes(field?.system)) out.system = String(field.system);
  return out;
}

export const defaultFormOf = (kind: string): FormDoc =>
  kind === CONTRACT_KIND ? defaultContractForm() : defaultAcademyForm();

/**
 * Актуальная форма направления: JSONB из app_settings, а при его отсутствии —
 * регламент по умолчанию. Ник обязателен: по нему ищется статус и блокируются
 * дубли (либо явное поле nick, либо пара «Имя» + «Фамилия»).
 */
export async function loadForm(kind: string): Promise<FormDoc> {
  const def = kindOf(kind) || APP_KINDS[ACADEMY_KIND];
  const fallback = defaultFormOf(def.key);
  const saved = await getSetting<any>(def.settingKey).catch(() => null);
  if (!saved || !Array.isArray(saved.fields) || !saved.fields.length) return fallback;

  const fields = saved.fields.map((field: any) => normalizeField(field)).filter((field: FormField) => field.label);
  if (!fields.length) return fallback;

  const hasNick = fields.some((field) => field.system === "nick");
  const hasNamePair =
    fields.some((field) => field.system === "firstName") && fields.some((field) => field.system === "lastName");
  if (!hasNick && !hasNamePair) fields.unshift({ ...F_NICK } as FormField);

  return {
    kind: def.key,
    title: String(saved.title || fallback.title),
    description: String(saved.description ?? fallback.description),
    open: typeof saved.open === "boolean" ? saved.open : def.defaultOpen,
    fields,
  };
}

/** Обе формы сразу — главная страница рисует два независимых блока. */
export async function loadForms(): Promise<Record<string, FormDoc>> {
  const out: Record<string, FormDoc> = {};
  for (const key of KIND_KEYS) out[key] = await loadForm(key);
  return out;
}

/** Отчёт инструктора (форма кабинета). */
export async function loadReportForm(): Promise<FormDoc> {
  const saved = await getSetting<any>(REPORT_FORM_KEY).catch(() => null);
  if (!saved || !Array.isArray(saved.fields) || !saved.fields.length) return defaultReportForm();
  // Типы radio/textarea/checkbox — валидные для формы отчёта (не только для заявок),
  // а options сохраняются для radio/checkbox/select (см. normalizeField).
  const fields = saved.fields.map((field: any) => normalizeField(field, REPORT_FIELD_TYPES)).filter((field: FormField) => field.label);
  if (!fields.length) return defaultReportForm();
  const base = defaultReportForm();
  return {
    kind: "report",
    title: String(saved.title || base.title),
    description: String(saved.description ?? base.description),
    open: true,
    fields,
  };
}

/**
 * Сохранение формы отчёта инструктора из конструктора /ptd.
 * Массив options у полей «Один из списка» (radio), «Несколько из списка» (checkbox)
 * и «Выпадающий список» (select) нормализуется и сохраняется в JSONB app_settings.
 */
export async function saveReportForm(raw: any, updatedBy: string): Promise<FormDoc> {
  const prev = await loadReportForm();
  const input = raw && typeof raw === "object" ? raw : {};
  const fieldsIn = Array.isArray(input.fields) ? input.fields : [];
  if (!fieldsIn.length) throw Object.assign(new Error("Добавьте хотя бы одно поле."), { code: "invalid-argument" });
  if (fieldsIn.length > 40) {
    throw Object.assign(new Error("Слишком много полей (максимум 40)."), { code: "invalid-argument" });
  }

  const fields: FormField[] = [];
  const seen = new Set<string>();
  for (const field of fieldsIn) {
    const normalized = normalizeField(field, REPORT_FIELD_TYPES);
    if (!normalized.label) {
      throw Object.assign(new Error("У каждого поля должно быть название."), { code: "invalid-argument" });
    }
    if (OPTION_FIELD_TYPES.includes(normalized.type) && !normalized.options.length) {
      throw Object.assign(new Error(`Поле «${normalized.label}»: добавьте хотя бы один вариант выбора.`), {
        code: "invalid-argument",
      });
    }
    if (seen.has(normalized.id)) normalized.id = newFieldId();
    seen.add(normalized.id);
    fields.push(normalized);
  }

  const saved = {
    title: String(input.title || "").trim().slice(0, 160) || prev.title,
    description: String(input.description ?? prev.description).trim().slice(0, 500),
    fields,
    updatedAt: Date.now(),
    updatedBy,
  };
  await putSetting(REPORT_FORM_KEY, saved);
  return { kind: "report", title: saved.title, description: saved.description, open: true, fields: saved.fields };
}

/** Сохранение формы направления из конструктора /ptd. */
export async function saveForm(kind: string, raw: any, updatedBy: string): Promise<FormDoc> {
  const def = kindOf(kind) || APP_KINDS[ACADEMY_KIND];
  const prev = await loadForm(def.key);
  const input = raw && typeof raw === "object" ? raw : {};
  const fieldsIn = Array.isArray(input.fields) ? input.fields : [];
  if (!fieldsIn.length) throw Object.assign(new Error("Добавьте хотя бы одно поле."), { code: "invalid-argument" });
  if (fieldsIn.length > 40) {
    throw Object.assign(new Error("Слишком много полей (максимум 40)."), { code: "invalid-argument" });
  }

  const fields: FormField[] = [];
  const seen = new Set<string>();
  for (const field of fieldsIn) {
    const normalized = normalizeField(field);
    if (!normalized.label) {
      throw Object.assign(new Error("У каждого поля должно быть название."), { code: "invalid-argument" });
    }
    if (OPTION_FIELD_TYPES.includes(normalized.type) && !normalized.options.length) {
      throw Object.assign(new Error(`Поле «${normalized.label}»: добавьте хотя бы один вариант выбора.`), {
        code: "invalid-argument",
      });
    }
    if (seen.has(normalized.id)) normalized.id = newFieldId();
    seen.add(normalized.id);
    fields.push(normalized);
  }

  const nickField = fields.find((field) => field.system === "nick");
  const nameFields = fields.filter((field) => field.system === "firstName" || field.system === "lastName");
  if (!nickField && nameFields.length < 2) {
    throw Object.assign(
      new Error(
        "В форме нужен либо никнейм, либо пара полей «Имя» + «Фамилия» — по ним проверяется статус заявки и блокируются дубли.",
      ),
      { code: "invalid-argument" },
    );
  }
  if (nickField) {
    nickField.type = "text";
    nickField.required = true;
  } else {
    nameFields.forEach((field) => {
      field.type = "text";
      field.required = true;
    });
  }

  const saved = {
    title: String(input.title || "").trim().slice(0, 160) || prev.title,
    description: String(input.description || "").trim().slice(0, 500),
    open: typeof input.open === "boolean" ? input.open : prev.open,
    fields,
    updatedAt: Date.now(),
    updatedBy,
  };
  await putSetting(def.settingKey, saved);
  return { kind: def.key, title: saved.title, description: saved.description, open: saved.open, fields: saved.fields };
}

/** Открытие/закрытие приёма по направлению (независимые переключатели). */
export async function setFormOpen(kind: string, open: boolean, updatedBy: string): Promise<FormDoc> {
  const def = kindOf(kind);
  if (!def) throw Object.assign(new Error("Неизвестное направление приёма."), { code: "invalid-argument" });
  const current = await loadForm(def.key);
  const saved = {
    title: current.title,
    description: current.description,
    open: open === true,
    fields: current.fields,
    updatedAt: Date.now(),
    updatedBy,
  };
  await putSetting(def.settingKey, saved);
  return { ...current, open: saved.open };
}

/* --------------------- Проверка ответов ------------------------ */

export const SCREENSHOT_HOSTS = ["imgur.com", "yapx.ru", "ibb.co", "prnt.sc", "prntscr.com"];

/** Ссылка на скриншот: только https и популярные хостинги изображений. */
export function checkScreenshotLink(url: unknown): string {
  let parsed: URL;
  try {
    parsed = new URL(String(url ?? "").trim());
  } catch {
    return "вставьте ссылку вида https://…";
  }
  if (parsed.protocol !== "https:") {
    return "ссылка должна начинаться с https:// (загрузите скриншот на Imgur или Yapx)";
  }
  if (parsed.href.length > 400) return "ссылка слишком длинная";
  const host = parsed.hostname.toLowerCase();
  if (!SCREENSHOT_HOSTS.some((allowed) => host === allowed || host.endsWith("." + allowed))) {
    return "загрузите скриншот на один из сервисов: imgur.com, yapx.ru или ibb.co";
  }
  if (/\s/.test(parsed.href)) return "ссылка не должна содержать пробелы";
  return "";
}

export interface AnswersCheck {
  error: string;
  values: Record<string, unknown>;
  nick: string;
}

/**
 * Валидация ответов по АКТУАЛЬНОЙ форме направления.
 * Ник берётся из системного поля nick, а если его нет — синтезируется
 * из «Имя» + «Фамилия» (форма контрактной службы).
 */
export function validateAnswers(form: FormDoc, answersIn: unknown): AnswersCheck {
  const answers = answersIn && typeof answersIn === "object" ? (answersIn as Record<string, unknown>) : {};
  const values: Record<string, unknown> = {};
  const sys = (key: string) => form.fields.find((field) => field.system === key);
  const dateField = sys("date");
  let nick = "";
  let first = "";
  let last = "";

  for (const field of form.fields) {
    const raw = answers[field.id];
    if (field.type === "number") {
      const empty = raw === "" || raw === null || raw === undefined;
      const num = Math.round(Number(raw));
      if (empty || !Number.isFinite(num)) {
        if (field.required) return { error: `Заполните поле «${field.label}».`, values, nick };
        continue;
      }
      if (field.system === "level" && (num < 1 || num > 1000)) {
        return { error: "Укажите игровой уровень от 1 до 1000.", values, nick };
      }
      if (num < 0 || num > 1e7) return { error: `Поле «${field.label}»: значение вне диапазона.`, values, nick };
      values[field.id] = num;
      continue;
    }

    let value = String(raw ?? "").trim();
    if (!value) {
      if (field.system === "date") {
        value = new Date().toLocaleDateString("ru-RU");
        values[field.id] = value;
        continue;
      }
      if (field.required) return { error: `Заполните поле «${field.label}».`, values, nick };
      continue;
    }
    if (field.type === "screenshot") {
      const problem = checkScreenshotLink(value);
      if (problem) return { error: `«${field.label}»: ${problem}.`, values, nick };
      values[field.id] = value;
      continue;
    }
    if (field.type === "select") {
      if (!field.options.includes(value)) {
        return { error: `Поле «${field.label}»: выберите вариант из списка.`, values, nick };
      }
      if (field.system === "agree" && value !== "Да") {
        return {
          error: "Для отправки заявки необходимо согласие — выберите «Да» в разделе «Соглашение».",
          values,
          nick,
        };
      }
      values[field.id] = value;
      continue;
    }
    if (value.length > 1000) {
      return { error: `Поле «${field.label}»: слишком длинный ответ (до 1000 символов).`, values, nick };
    }
    values[field.id] = value;
    if (field.system === "nick") {
      if (!NICK_RE.test(value)) return { error: "Никнейм должен быть формата «Имя_Фамилия».", values, nick };
      nick = value;
    }
    if (field.system === "firstName") first = value;
    if (field.system === "lastName") last = value;
  }

  if (!nick && first && last) {
    const synthetic = normNick(`${first}_${last}`);
    if (!NICK_RE.test(synthetic)) {
      return { error: "Имя и фамилия должны содержать только буквы (например John_Carter).", values, nick };
    }
    nick = synthetic;
  }
  if (!nick) {
    return {
      error: "В форме нет игрового никнейма (поля «Имя» и «Фамилия») — сообщите руководству.",
      values,
      nick,
    };
  }
  if (dateField && !values[dateField.id]) values[dateField.id] = new Date().toLocaleDateString("ru-RU");
  return { error: "", values, nick };
}

/* ---------------------------- Капча ---------------------------- */

export const CAPTCHA_TTL_MS = 15 * 60 * 1000;

const captchaSecret = (): string => `${sessionSecret()}|lspd-captcha-v1`;

/** Stateless-капча: вопрос подписан HMAC, состояние на сервере не хранится. */
export async function captchaQuestion(): Promise<{ a: number; b: number; issuedAt: number; mac: string }> {
  const a = randomInt(1, 10);
  const b = randomInt(1, 10);
  const issuedAt = Date.now();
  return { a, b, issuedAt, mac: hmacHex(captchaSecret(), `${a}:${b}:${issuedAt}`) };
}

/** Проверка ответа на контрольный вопрос. Возвращает код ошибки или "". */
export async function checkCaptcha(captcha: any): Promise<{ code: string; error: string }> {
  if (!captcha || typeof captcha !== "object") {
    return { code: "captcha-invalid", error: "Обновите страницу и попробуйте снова." };
  }
  const a = Number(captcha.a);
  const b = Number(captcha.b);
  const issuedAt = Number(captcha.issuedAt);
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(issuedAt)) {
    return { code: "captcha-invalid", error: "Обновите страницу и попробуйте снова." };
  }
  if (Date.now() - issuedAt > CAPTCHA_TTL_MS) {
    return { code: "captcha-expired", error: "Контрольный вопрос устарел. Обновите страницу." };
  }
  if ((await hmacHex(captchaSecret(), `${a}:${b}:${issuedAt}`)) !== String(captcha.mac || "")) {
    return { code: "captcha-invalid", error: "Контрольный вопрос недействителен. Обновите страницу." };
  }
  if (Number(captcha.answer) !== a + b) {
    return { code: "captcha-wrong", error: "Неверный ответ на контрольный вопрос." };
  }
  return { code: "", error: "" };
}
