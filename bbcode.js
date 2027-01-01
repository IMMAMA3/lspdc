"use strict";

/* ============ LSPD Center — BB-код заявки «Контрактная служба» ============ */
/* Общий модуль для главной страницы (landing.js) и кабинета (app.js):
   собирает готовое сообщение для форума из ответов кандидата.
   Значения берутся по фиксированным id полей, а если поле переименовали —
   по системному ключу или по началу текста вопроса (fallback). */

const DASH = "—";
const clean = v => String(v ?? "").replace(/\r/g, "").trim();
const val = v => {
  if (Array.isArray(v)) return v.filter(Boolean).map(clean).join(", ") || DASH;
  const s = clean(v);
  return s || DASH;
};
const link = v => {
  const s = clean(v);
  return /^https?:\/\//i.test(s) ? s : "";
};

/* Поиск ответа: 1) по id, 2) по system, 3) по началу текста вопроса */
export function pickAnswer(fields, answers, { id, system, match } = {}) {
  const list = Array.isArray(fields) ? fields : [];
  const byId = id && list.find(f => f.id === id);
  const bySys = !byId && system && list.find(f => f.system === system);
  const byText = !byId && !bySys && match &&
    list.find(f => String(f.label || "").toLowerCase().startsWith(String(match).toLowerCase()));
  const field = byId || bySys || byText || (id ? { id } : null);
  if (!field) return "";
  const raw = answers?.[field.id];
  return Array.isArray(raw) ? raw.join(", ") : clean(raw);
}

export function contractAnswers(app) {
  const fields = Array.isArray(app?.formSnapshot) ? app.formSnapshot : [];
  const answers = app?.answers && typeof app.answers === "object" ? app.answers : {};
  const get = q => pickAnswer(fields, answers, q);
  const nick = clean(app?.nick || "");
  const nickParts = nick.split("_");
  return {
    firstName: get({ id: "firstName", system: "firstName", match: "ваше полное имя" }) || nickParts[0] || "",
    lastName: get({ id: "lastName", system: "lastName", match: "ваша полная фамилия" }) || nickParts[1] || "",
    birthDate: get({ id: "birthDate", match: "дата вашего рождения" }),
    gender: get({ id: "gender", match: "ваш пол" }),
    phone: get({ id: "phone", match: "контактный телефон" }),
    hasGroundLicense: get({ id: "hasGroundLicense", match: "наземным транспортом" }),
    hasAirLicense: get({ id: "hasAirLicense", match: "авиаци" }),
    hasWeaponLicense: get({ id: "hasWeaponLicense", match: "огнестрельного оружия" }),
    priorService: get({ id: "priorService", match: "силовых структурах" }),
    level: get({ id: "level", system: "level", match: "игровой уровень" }) || (app?.level ? String(app.level) : ""),
    passport: link(get({ id: "passport", match: "паспорт" })),
    licenses: link(get({ id: "licenses", match: "лицензи" })),
    skills: link(get({ id: "skills", match: "навыков владения оружием" })),
    agreeRules: get({ id: "agreeRules", system: "agree", match: "я соглашаюсь" }),
    agreeTerms: get({ id: "agreeTerms", match: "я принимаю условия" }),
    date: get({ id: "date", system: "date", match: "дата заполнения" }) || formatToday(),
    signature: get({ id: "signature", match: "подпись" }),
  };
}

export function formatToday(d = new Date()) {
  const p = n => String(n).padStart(2, "0");
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${String(d.getFullYear()).slice(-2)}`;
}

/* Готовый BB-код для форума (CONTRACT SERVICE AND INITIAL SCREENING FORM) */
export function buildContractBB(app) {
  const a = contractAnswers(app);
  const st = v => val(v);
  const url = (u, tag) => (u ? `[URL=${u}]LINK[/URL]` : `${DASH}${tag || ""}`);
  return [
    "[CENTER][FONT=trebuchet ms][SIZE=3][COLOR=#abafde]CONTRACT[/COLOR] SERVIE AND INITIAL SCREENING FORM[/CENTER]",
    "",
    "I. Контактная информация.",
    "[indent]",
    `[COLOR=#abafde]Ваше полное имя[/COLOR]: ${st(a.firstName)}.`,
    `[COLOR=#abafde]Ваша полная фамилия[/COLOR]: ${st(a.lastName)}.`,
    `[COLOR=#abafde]Дата вашего рождения[/COLOR]: ${st(a.birthDate)}.`,
    `[COLOR=#abafde]Ваш пол[/COLOR]: ${st(a.gender)}.`,
    `[COLOR=#abafde]Контактный телефон[/COLOR]: ${st(a.phone)}.`,
    "[/indent]",
    "",
    "II. Персональная информация.",
    "[indent]",
    `[COLOR=#abafde]Имеется ли у Вас разрешение на владение наземным транспортом?[/COLOR]: ${st(a.hasGroundLicense)}.`,
    `[COLOR=#abafde]Имеется ли у Вас лицензия на управления авиацией?[/COLOR]: ${st(a.hasAirLicense)}.`,
    `[COLOR=#abafde]Имеется ли у Вас лицензия на ношение огнестрельного оружия?[/COLOR]: ${st(a.hasWeaponLicense)}.`,
    `[COLOR=#abafde]Служили ли Вы в силовых структурах? [ Если да, перечислите в каких ][/COLOR]: ${st(a.priorService)}.`,
    "[/indent]",
    "",
    "III. ООС Информация.",
    "[indent]",
    `[COLOR=#abafde]Ваш игровой уровень[/COLOR]: ${st(a.level)}.`,
    `[COLOR=#abafde]Скриншот паспорта[/COLOR] [ /showpass] — ${url(a.passport)}`,
    `[COLOR=#abafde]Скриншот лицензий[/COLOR] [ /licenses ] — ${url(a.licenses)}`,
    `[COLOR=#abafde]Скриншот навыков владения оружием[/COLOR] [ /myskill ] — ${url(a.skills)}`,
    "[/indent]",
    "",
    "IV. Соглашение.",
    "[indent]",
    `[COLOR=#abafde]Я соглашаюсь со всеми правилами и условиями полицейского департамента. Также уверяю, что все данные мною ответы в этой заявке являются правдивыми, и я не имею конфликтов с департаментом, а также не состою в черном списке[/COLOR]: ${st(a.agreeRules)}.`,
    `[COLOR=#abafde]Я принимаю условия данного заявления[/COLOR]: ${st(a.agreeTerms)}.`,
    "[/indent]",
    "",
    `[RIGHT][COLOR=#abafde]Дата:[/COLOR] ${st(a.date)}`,
    `[COLOR=#abafde]Подпись:[/COLOR] ${st(a.signature)}[/SIZE][/FONT][/RIGHT]`,
  ].join("\n");
}

/* Копирование в буфер: Clipboard API + фолбэк для старых браузеров/HTTP */
export async function copyToClipboard(text) {
  const s = String(text ?? "");
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(s);
      return true;
    }
  } catch { /* переходим к фолбэку */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = s;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch { return false; }
}
