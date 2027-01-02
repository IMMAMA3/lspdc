# LSPD Center · Evolve RP

Публичный сайт департамента + закрытый кабинет PTD. Данные хранятся в **Supabase (PostgreSQL)**,
а обращается к ним **только сервер** (Vercel Functions в папке `api/`). Браузер не знает ни адреса
базы, ни ключей — прямых запросов из клиента нет вообще, поэтому суточные лимиты, блокировки
и «сессия истекла» больше не влияют на работу сайта.

## Архитектура

```
Браузер (index.html, /ptd, app.js, landing.js)
        │  fetch  (только свой домен)
        ▼
Vercel Functions  ────────────────────────────────────────────
  /api/db            POST  { op, ... }      — все операции + проверка прав
  /api/auth/login    POST  { login, pass }  — вход, бессрочный токен сессии
  /api/auth/me       GET|POST               — проверка сессии
  /api/auth/logout   POST                   — выход (сброс cookie)
  /api/logs          GET                    — живые логи LSPD (Evolve RP)
  /api/health        GET                    — диагностика подключения к БД
        │  service_role (только на сервере)
        ▼
Supabase PostgreSQL: users, role_permissions, reports, applications,
                     app_settings, balances, history, rate_limits
```

* `lib/supabaseServer.ts` — единственное место, где создаётся клиент Supabase
  (`SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY`, формат `sb_secret_…`).
* RLS включён на всех таблицах, политик для `anon`/`authenticated` нет, права у этих ролей отозваны:
  из браузера прочитать данные невозможно даже с publishable-ключом.
* Кэш отключён: `export const dynamic = 'force-dynamic'`, `revalidate = 0`
  и заголовки `Cache-Control: no-store` (+ CDN/Vercel-CDN) на всех `/api/*`.

## Структура проекта

```
api/
  db.ts              единый шлюз операций (login, list, set, review, academy…)
  auth/login.ts      вход по логину и паролю
  auth/me.ts         проверка/продление сессии
  auth/logout.ts     выход
  logs.ts            прокси живого журнала LSPD
  health.ts          диагностика: конфиг + доступность таблиц
lib/
  supabaseServer.ts  серверный клиент Supabase (service_role)
  store.ts           запросы к PostgreSQL + маппинг ошибок
  ops.ts             бизнес-операции и проверки прав
  rbac.ts            7 должностей PTD + Developer, матрица прав
  security.ts        scrypt-пароли, бессрочная HMAC-сессия, капча
  forms.ts           формы (отчёт, Академия, Контракт) и валидация ответов
  siteConfig.ts      конфигуратор сайта: схема, дефолты и нормализация
  view.ts            строки БД → объекты для интерфейса
  http.ts            адаптер Vercel Functions (Node и Web) + no-store
  apiResult.ts       единый формат ответа и коды ошибок
  text.ts, types.ts  нормализация строк, типы таблиц
app.js, landing.js, bbcode.js, config.js, site-theme.js,
site-bootstrap.js    zero-flash чтение site_config до первой отрисовки
middleware.ts        SSR-предзагрузка site_config (Vercel Edge)
index.html, ptd/index.html, setup.html
supabase/schema.sql  схема БД (выполнить один раз в SQL Editor)
scripts/             локальные проверки (импорты, self-test на in-memory БД)
```

## Быстрый старт

### 1. База (Supabase)

1. Создайте проект на [supabase.com](https://supabase.com).
2. **SQL Editor → New query** → вставьте содержимое `supabase/schema.sql` → **Run**.
   Скрипт идемпотентный: таблицы, индексы, матрица прав и базовые настройки создаются один раз.
3. **Project Settings → API**: скопируйте `Project URL` и секретный ключ `sb_secret_…`
   (или `service_role` JWT).

#### Миграция уже существующей базы

`supabase/schema.sql` можно запускать на базе, созданной прошлой версией проекта — он:

* создаёт недостающие таблицы (`create table if not exists`);
* **добавляет недостающие колонки** (`alter table … add column if not exists`) —
  например `applications.nickname_norm`, `applications.level`, `applications.form_snapshot`,
  `applications.code`, `applications.reviewed_at`, `reports.reviewed_at`, `reports.type`;
* заполняет `nickname_norm` из `nickname` (`lower(trim(...))`) и проставляет значения по умолчанию;
* только после этого создаёт индексы, поэтому ошибка `column "nickname_norm" does not exist`
  на существующей базе больше не возникает;
* не перезаписывает существующие настройки и матрицу прав (`on conflict do nothing`).

Данные из Firebase автоматически не переносятся: аккаунты создаются заново через `/setup` и панель
(пароли хранятся в другом формате — scrypt вместо Firebase-хэша).

### 2. Переменные окружения (Vercel → Settings → Environment Variables)

| Переменная | Значение |
|---|---|
| `SUPABASE_URL` | `https://<project-ref>.supabase.co` |
| `SUPABASE_SERVICE_ROLE_KEY` | `sb_secret_…` (секретный ключ!) |
| `SESSION_SECRET` | длинная случайная строка (необязательно, но рекомендуется) |

`SESSION_SECRET` подписывает токен входа. Если он не задан, секрет выводится из проекта Supabase —
значение стабильно между деплоями, поэтому пользователей не «выкидывает» после релиза.
Смена значения разлогинивает все сессии.

### 3. Деплой

```bash
npx vercel --prod
```

После деплоя откройте:

* `/api/health` — должно быть `"ok": true` и все таблицы `ok`;
* `/setup` — создание первого аккаунта (Developer). Работает **только пока таблица `users` пуста**;
* `/ptd` — вход в кабинет;
* `/` — публичная главная с двумя направлениями приёма.

### 4. Локально

```bash
npm install
npm test          # синтаксис клиента + проверка импортов + self-test серверной логики
npx vercel dev    # сайт + API на http://localhost:3000
```

`start.bat` поднимает только статику (без API) — для проверки вёрстки.

### Правило импортов (важно)

`package.json` **не** объявляет `"type": "module"`, поэтому Vercel собирает функции как
**CommonJS** — относительные импорты пишутся без расширения:

```ts
import { createApiHandler } from "../lib/http";   // ✔ так
```

Если когда-нибудь добавите `"type": "module"`, все относительные импорты обязаны получить `.js`
(`"../lib/http.js"`), иначе каждый `/api/*` начнёт отдавать `500 FUNCTION_INVOCATION_FAILED`.
`npm run check:imports` проверяет, что каждый импорт находит файл и экспорт.

**Не меняйте `module`/`moduleResolution` в `tsconfig.json` на `ESNext`/`Bundler`:** Vercel компилирует
функции локальным `tsc` и берёт настройки именно из этого файла. При `ESNext` на выходе получается
ESM-JS при CommonJS-пакете → `SyntaxError: Cannot use import statement outside a module` → 500.
Рабочая связка: `"module": "Node16"`, `"moduleResolution": "Node16"` и **без** `"type": "module"`.

## API

Единый формат ответа:

```json
{ "ok": true,  "data": { }, "session": "…" }
{ "ok": false, "code": "permission-denied", "message": "Недостаточно прав для этого действия." }
```

`session` — обновлённый токен (клиент сохраняет его и отправляет в поле `session` каждого запроса;
дополнительно ставится httpOnly-cookie `lspd_session`).

### `POST /api/db`

| `op` | Назначение | Права |
|---|---|---|
| `login` | вход по логину/нику и паролю | — |
| `sessionCheck` | проверка и продление сессии | — |
| `registerDev` | первый аккаунт Developer | только пустая база |
| `setupStatus` | состояние инициализации | — |
| `sync` | снимок кабинета одним запросом | вход |
| `list`, `get` | чтение (`users`, `reports`, `balances`, `history`, `form`, `payouts`, `integrations`) | вход + права |
| `set`, `add`, `update`, `delete` | запись (отчёты, формы, выплаты, журнал, сотрудники) | права должности |
| `staffCreate`, `staffUpdate`, `assignPosition` | состав PTD | `can_manage_staff` / Developer |
| `roster` | состав отдела для всех вошедших: только `id`, `nickname`, `role`, `created_at` | вход (от Student of PTD) |
| `review` | одобрение/отклонение отчёта + выплата (уведомление автору) | `can_review_reports` |
| `deduct` | списание с баланса | `manage_balance` |
| `notifications` | уведомления текущего пользователя (новые сверху) + `unread` | вход |
| `notificationsRead` | «Прочитать все» — все уведомления пользователя `is_read = true` | вход |
| `rbacGet`, `rbacSave` | матрица прав | чтение — вход, запись — Developer |
| `migrateRbac` | приведение ролей к 7 должностям | Developer |
| `prefixesGet`, `prefixesSave` | дизайн префиксов (бейджей) должностей | чтение — вход, запись — Developer |
| `siteConfigGet` | конфигуратор сайта (тема, фон, тикер, ЧС, тех. работы) | — |
| `siteConfigSave` | сохранение конфигуратора, `reset: true` — сброс к стандарту | Developer |
| `academyFormGet` | публичные формы (Академия + Контракт) + `site` (конфигурация сайта) | — |
| `academyCaptcha` | контрольный вопрос с HMAC-подписью | — |
| `academyApply` | отправка заявки | — |
| `academyStatus` | статус заявки по никнейму | — |
| `academyList`, `academyReview` | заявки и решения | `can_view_academy_apps` / `can_review_academy_apps` |
| `academyFormSave`, `academyOpenSet` | конструктор форм и приём | `can_edit_academy_form` |

Коды ошибок: `WRONG_CREDS`, `unauthenticated` (401), `permission-denied` (403), `invalid-argument` (400),
`not-found` (404), `already-exists` / `failed-precondition` (409), `resource-exhausted` (429),
`unavailable` (502), `recruitment-closed`, `captcha-invalid` / `captcha-expired` / `captcha-wrong`,
`invalid-answers`, `rate-limited`, `duplicate-pending`.

### Отдельные роуты входа

```bash
# вход
curl -X POST https://lspdc.vercel.app/api/auth/login \
  -H "content-type: application/json" \
  -d '{"login":"loys","pass":"secret123"}'

# проверка/продление сессии
curl https://lspdc.vercel.app/api/auth/me -H "cookie: lspd_session=<token>"

# выход
curl -X POST https://lspdc.vercel.app/api/auth/logout
```

## Таблицы

| Таблица | Поля |
|---|---|
| `users` | `id`, `nickname`, `login`, `password` (scrypt), `role`, `legacy_permissions`, `created_at` |
| `role_permissions` | `role`, `permissions` (jsonb-массив), `updated_at` |
| `reports` | `id`, `author_id`, `author_nickname`, `type`, `content` (`{answers, formSnapshot}`), `status`, `reviewer_nickname`, `review_comment`, `payout`, `created_at`, `reviewed_at` |
| `applications` | `id`, `app_type` (`academy`/`contract`), `nickname`, `nickname_norm`, `level`, `answers`, `form_snapshot`, `status`, `reviewer_nickname`, `review_comment`, `ip_hash`, `code`, `created_at`, `reviewed_at` |
| `app_settings` | `key` (`report_form`, `academy_form`, `contract_form`, `payouts`, `integrations`, `setup`, `role_prefixes`, `site_config`), `value`, `updated_at` |
| `balances` | `user_id`, `amount` |
| `history` | `id`, `user_id`, `user_name`, `amount`, `type`, `reason`, `at`, `by` |
| `rate_limits` | `key`, `at` — кулдаун публичных заявок (10 минут) |
| `notifications` | `id`, `user_id` (получатель), `message`, `type` (`info`/`role`/`report-approved`/`report-rejected`), `is_read`, `created_at` — колокольчик в шапке `/ptd` |

Индексы и ограничения (`users.login` unique, `lower(nickname)` unique,
одна pending-заявка на направление и ник) создаются в `supabase/schema.sql`.

## Должности и права

| Должность (`role`) | Уровень | По умолчанию |
|---|---|---|
| `student` — Student of PTD | 1 | сдача и просмотр своих отчётов |
| `officer` — Officer of PTD | 2 | то же |
| `instructor` — Instructor of PTD | 3 | то же |
| `dc` — D.C. of PTD | 4 | + все отчёты, одобрение отчётов и заявок, логи |
| `commander` — Commander of PTD | 5 | + формы заявлений, управление составом |
| `assistant_curator` — Assist. Curator of PTD | 6 | как commander |
| `curator` — Curator of PTD | 7 | все 10 прав |
| `developer` — Developer | 99 | полный доступ (в матрице не участвует) |

Права: `can_submit_reports`, `can_view_own_reports`, `can_view_all_reports`, `can_review_reports`,
`can_view_academy_apps`, `can_review_academy_apps`, `can_edit_academy_form`, `can_view_logs`,
`can_manage_staff`, `can_issue_sanctions`.

Матрица правится на вкладке **«Права должностей»** (только Developer) и хранится в `role_permissions`.
Назначать должности можно только **ниже своей** (Developer — любому), себе должность изменить нельзя.
Старые персональные флаги (`approve`, `edit_reports`, `create_instructors`, `build_forms`,
`set_payouts`, `manage_balance`) продолжают работать как надстройка — данные из прежней версии
не теряются, кнопка «Мигрировать» приводит роли к новой модели.

### Дизайн префиксов (бейджей должностей)

Вкладка **«Дизайн префиксов»** (`/ptd/prefixes`, только Developer) — визуальный редактор бейджа
для каждой из 8 должностей:

| Настройка | Значение |
|---|---|
| `text` | отображаемый текст (`Curator of PTD`, `DEV // ROOT`, …), до 32 символов |
| `icon` | `king`, `shield`, `guard`, `star`, `terminal`, `arrow`, `target`, `cap`, `cup`, `code`, `bolt`, `fire`, `key`, `lock`, `gem`, `jet`, `flag`, `eye` (инлайновые SVG в стиле lucide) |
| `color` | цвет текста (`#RRGGBB`) |
| `from`, `to` | градиент фона (`#RRGGBB`) |
| `glow` | сила неонового свечения, 0…100 |
| `shine` | переливающийся блик |
| `pulse` | пульсация свечения |

Готовые пресеты: Золотой, Неоново-фиолетовый, Полицейский синий, Изумрудный, Красный.
Настройки лежат в `app_settings` под ключом `role_prefixes` и нормализуются на сервере
(`lib/prefixDesign.ts`), поэтому мусор из запроса не попадёт в базу. Применяются сразу после
сохранения: капсула профиля справа вверху, «Состав отдела», «Состав и доступы», отчёты, выплаты
и модальные окна.

**HD-вид бейджа:** матовая подложка в цвет роли (без «неона» и `blur`), чёткая рамка `1px`,
внутренний верхний блик `inset 0 1px 0 rgba(255,255,255,.15)` и внешнее свечение не более ~18%
(параметр `glow` 0…100 плавно масштабирует его). Иконки — инлайновые SVG в стиле lucide со
`stroke-width="2.2"`, текст `font-weight:600` и `antialiased` — без `text-shadow`, поэтому
символы остаются резкими. Блик (`shine`) срабатывает **один раз при наведении**: в покое
интерфейс статичен (бесконечная пульсация `pulse` отключена, класс сохранён для совместимости).
Палитра раздела — Eye-Comfort Dark: фон `#111318` / панели `#161922`, текст `#E2E8F0`.

### Конфигуратор сайта (`/ptd/site`, только Developer)

Вкладка **«Конфигуратор сайта»** (`/ptd/site`, уровень 99) — эксклюзивная панель
Dev Settings. Настройки лежат единым JSON-объектом в `app_settings` под ключом
`site_config` и нормализуются на сервере (`lib/siteConfig.ts`), поэтому битый
цвет, чужая ссылка или слишком длинный текст в базу не попадут. Если записи нет,
`siteConfigGet` сам отдаёт безопасные значения по умолчанию.

| № | Настройка | Что меняет |
|---|---|---|
| 1 | Accent Theme Engine | акцент темы пресетами (`#3B82F6`, `#10B981`, `#8B5CF6`, `#F59E0B`, `#EF4444`) или своим HEX; кнопки, рамки, вкладки и индикаторы |
| 2 | Background FX | матовый графит, тактическая сетка, точечная матрица, радиальное свечение сверху |
| 3 | Weather & Particles | выключено / зимний снег / тактические искры-пыль (только CSS, без canvas) |
| 4 | Announcement Ticker | бегущая строка на главной и в `/ptd`, цвета «синий / жёлтый / красный» |
| 5 | Code Red / Lockdown | пульсирующий `CODE RED // TACTICAL ALERT` в шапке, красная рамка экрана, уведомление о ЧС на главной |
| 6 | Motion & Glass | «Строгий» (Zero Motion), «Сбалансированный», «Ультра-стекло» |
| 7 | Brand & Header | текст логотипа, подзаголовок сервера и текст кнопки входа `LSPD OS` |
| 8 | UI Sound FX | мастер-тумблер + клик, уведомление о новой заявке/отчёте и звук входа (Web Audio API, без `.mp3`) |
| 9 | Сервер и руководство | IP Evolve RP, Шериф LSPD, Куратор и Командир PTD, форум и Discord — виджет на главной |
| 10 | Maintenance Mode | закрывает портал экраном `LSPD OS // SYSTEM MAINTENANCE` (причина + таймер); Developer и, по желанию, Curator of PTD сохраняют доступ к `/ptd` |

Как это устроено:

* **Одна загрузка при старте.** `/ptd` делает один `siteConfigGet` до входа
  (тема экрана логина), дальше конфигурация приходит внутри снимка `sync` — без
  отдельных циклов запросов. Главная получает её вместе с формами в
  `academyFormGet` (поле `site`).
* **CSS-переменные на корне.** `site-theme.js` выставляет `--accent-color`,
  `--accent-strong`, `--accent-soft`, `--accent-line`, `--accent-glow`,
  `--accent-rgb` и атрибуты `data-bg` / `data-motion` на `<html>`. Ни вёрстка,
  ни шрифты не меняются — перекрашиваются только акцентные элементы.
* **Живое превью.** Правки в панели применяются мгновенно, но не сохраняются,
  пока не нажата «Сохранить конфигурацию»; уход из раздела возвращает
  сохранённый дизайн. Во время редактирования снимок `sync` не затирает черновик.
* **Защита от поломки.** «Сбросить всё к стандарту» через `siteConfigSave`
  (`reset: true`) записывает дефолты и сразу применяет их ко всем страницам.
* **Тех. работы.** Обычные роли видят только экран обслуживания (навигация и
  данные кабинета скрыты), Developer всегда работает, Curator of PTD — если
  включён тумблер «Пускать Curator of PTD».

### Мгновенная загрузка настроек (Zero-Flash)

Настройки `site_config` применяются **до первой отрисовки**, без кадра стандартной темы:

* **`site-bootstrap.js`** — классический (не module) скрипт в `<head>`. Синхронно
  читает `localStorage["lspdc_site_config_v1"]`, сразу выставляет
  `--accent-color`, `data-bg`, `data-motion`, `data-lockdown` на `<html>`.
  Повторный вход и `F5` открываются уже в нужной теме.
* **`middleware.ts`** (Vercel Edge Middleware) — серверная предзагрузка для
  **самых первых посетителей**: до отдачи `/` и `/ptd` читает `site_config`
  из Supabase и вставляет `window.__LSPD_SITE_SERVER_CONFIG__` в первый
  HTML-ответ (аналог SSR-провайдера для статического проекта). Любой сбой
  middleware безопасно отдаёт обычный HTML.
* **Анти-мерцание.** Пока конфиг не применён, `<html data-site-boot>` скрывает
  `body`; для первого визита показывается нейтральный `LSPD OS // SYNC`, а не
  стандартный дизайн. После применения конфига `app.js` / `landing.js` вызывают
  `LSPD_SITE.hydrate()` и страница открывается. Есть страховочный таймаут.
* **Фоновая синхронизация.** При старте bootstrap сверяет кэш с `/api/db`
  (`siteConfigGet`, `no-store`), при изменениях обновляет `localStorage` и
  рассылает подписчикам `lspd:site-config`. `sync` кабинета и
  `academyFormGet` главной тоже несут свежий `site_config`.
* **Сохранение Developer'ом** сразу пишет Supabase и `localStorage`
  (`LSPD_SITE.saveLocal`), а событие `storage` применяет изменения во всех
  открытых вкладках без перезагрузки.

### Раздел «Состав отдела» (`/ptd/roster`)

Открытый справочник сотрудников для **всех** вошедших — от `Student of PTD` (ур. 1) и выше.
Изменение должностей по-прежнему только в «Управление → Состав и доступы».

* компактная панель статистики: всего сотрудников + разбивка по ключевым должностям;
* поиск по никнейму и табы-фильтры «Все / Руководство / Инструкторы / Офицеры и кадеты»;
* карточки сотрудников (1 → 2 → 3 колонки) или табличный вид — переключатель «Карточки / Таблица»;
* в карточке: тактический аватар с инициалами, игровой ник `Name_Surname`, актуальный
  префикс должности из «Дизайна префиксов» и дата регистрации;
* системная роль `Developer` показывается отдельным техническим бейджем.

Безопасность: данные приходят только из операции `roster`, которая отдаёт строго
`id`, `nickname`, `role`, `created_at` — логины для входа, пароли, хэши и служебные поля
в ответ не попадают никогда (`rosterUser` в `lib/view.ts`).

### Уведомления (колокольчик в шапке `/ptd`)

Колокольчик стоит непосредственно слева от капсулы профиля и показывает красный счётчик
непрочитанных. Данные — таблица `notifications` (читается операциями `notifications` и
`notificationsRead` через серверный `/api/db`).

* записи создаёт **сервер в момент события** (`opStaffUpdate` / `opReview`) — не браузер;
* первый снимок — при открытии `/ptd`, далее фоновая проверка **раз в 18 с** и только когда
  вкладка активна (`visibilityState !== "hidden"`); при возврате на вкладку — сразу;
* попап: заголовок «Уведомления», «Прочитать все», карточки (новые сверху) с точным временем;
  пусто → «Новых уведомлений пока нет»;
* новые непрочитанные, которых ещё не было в этой сессии, дополнительно показываются
  **push-карточкой в правом нижнем углу** (6 с, крестик, при включённых звуках — тихий сигнал
  `sounds.notify()` из настроек Developer);
* «Прочитать все» оптимистично обнуляет счётчик и помечает записи `is_read = true` в Supabase.

Записи создаются сервером автоматически (`lib/ops.ts`):

| Событие | Получатель | Текст |
|---|---|---|
| смена должности (`staffUpdate` / `assignPosition`) | сотрудник | `{Ник}, твоя должность изменена на: {Должность}. Изменил: {Ник автора}` |
| отчёт одобрен (`review`) | автор отчёта | `{Ник}, ваш отчёт ({ДД.ММ, тип экзамена}) был одобрен. Рассмотрел: {Ник проверяющего}` |
| отчёт отклонён (`review`) | автор отчёта | `… был отклонён. Рассмотрел: {Ник}` + `. Причина: {комментарий}`, если указана |

Короткий SQL для существующей базы: `supabase/notifications.sql` (он же — часть
`supabase/schema.sql`).

### Сортировка «Управление → Состав и доступы»

Таблица строится строго по убыванию должности: `Developer` (99) → `Curator of PTD` (7) →
`Assist. Curator of PTD` (6) → `Commander of PTD` (5) → `D.C. of PTD` (4) →
`Instructor of PTD` (3) → `Officer of PTD` (2) → `Student of PTD` (1). При одинаковой
должности — по алфавиту никнейма. Порядок пересчитывается на каждом рендере, поэтому после
смены должности через модалку таблица перестраивается сразу, без перезагрузки.

## Сессия и пароли

* Пароль хранится как `scrypt$<salt>$<hash>` (совместимость: `sha256$<salt>$<hash>`, `djb2$…`).
* Токен сессии — `base64url(payload).HMAC-SHA256`, подпись на `SESSION_SECRET`. Токен
  **бессрочный**: срок годности не проверяется, cookie ставится с `Max-Age=315360000` (10 лет).
* Автовыход отключён: «Сессия истекла» не появляется, пользователь остаётся в кабинете,
  пока сам не нажмёт «Выйти» (`/api/auth/logout` + очистка `localStorage`).
* Сбой базы отдаётся как `502 unavailable`, а не `401` — клиент повторяет запрос и не выкидывает
  пользователя. `401` бывает только при недействительной подписи или удалённом аккаунте.
* Одинарный сбой сети не разлогинивает: клиент терпит один «промах» и лечит сессию по токену.

## Публичная главная

Два независимых направления приёма:

| Направление | Ключ формы | По умолчанию | Полей |
|---|---|---|---|
| 🎓 Полицейская Академия | `academy_form` | **открыто** | 5 |
| 📄 Контрактная служба | `contract_form` | **закрыто** | 17 (4 секции) |

* Состав полей и статус приёма задаются в `/ptd → «Формы заявок»` (право `can_edit_academy_form`),
  поэтому формы меняются без правки кода. Снимок формы сохраняется в заявке — анкета читается
  даже после изменения формы.
* Кнопка **«BB-код»** собирает готовое сообщение для форума из ответов контрактной заявки
  (`bbcode.js`).
* Антиспам (проверяется на сервере): honeypot → приём открыт → HMAC-капча (15 минут) →
  валидация ответов и ссылок на скриншоты (imgur/yapx/ibb/prnt) → кулдаун 10 минут
  (IP + отпечаток браузера, таблица `rate_limits`) → запрет дублей «на рассмотрении».
* Проверка статуса ищет заявку сразу в обоих направлениях по никнейму.

## Кэширование отключено

Все ответы `/api/*` уходят с `Cache-Control: no-store, no-cache, must-revalidate, max-age=0`,
`CDN-Cache-Control: no-store`, `Vercel-CDN-Cache-Control: no-store` (см. `lib/http.ts` и `vercel.json`),
в роутах стоит `export const dynamic = "force-dynamic"` и `revalidate = 0`.
Поэтому после «Сохранить» / «Назначить» интерфейс всегда показывает свежие данные.

## Проверки перед деплоем

```bash
npm run check           # синтаксис клиентских файлов
npm run check:imports   # все импорты/экспорты между модулями на месте
npm run selftest        # полный сценарий на in-memory БД (вход, состав, отчёты, заявки, RBAC)
npm run typecheck       # проверка типов (нужен npm install)
```

`selftest` собирает `lib/*.ts` во временную папку `.selftest`, подкладывает эмуляцию
`@supabase/supabase-js` и прогоняет ~65 проверок — удобно запускать без реальной базы.

## Если что-то не работает

| Симптом | Причина и решение |
|---|---|
| `500` «База не настроена» | не заданы `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` (Environment Variables → Redeploy) |
| `column "nickname_norm" does not exist` при запуске схемы | база создана прошлой версией проекта — запустите обновлённый `supabase/schema.sql` (он добавляет колонки через `add column if not exists`) |
| В SQL Editor появились `NOTICE` про индексы | в старых данных есть дубли ников или pending-заявок: индексы не созданы, но API работает (дубли проверяются кодом). Уберите дубли и запустите схему снова |
| `/api/health` показывает `error: …` у таблиц | не выполнен `supabase/schema.sql` |
| `permission denied for table users` | использован publishable/anon-ключ вместо `sb_secret_…` |
| `Неверный логин или пароль` при верных данных | в `users.password` лежит хэш другого формата — задайте пароль заново через панель |
| Заявки «закрыты», хотя должны быть открыты | переключатель приёма на вкладке «Формы заявок» |
| Вход срабатывает, но кабинет пуст | `/api/health` → таблицы; проверьте консоль Vercel (`[api/db] …`) |
| `500 FUNCTION_INVOCATION_FAILED` на всех `/api/*` | функции собираются как CommonJS. Если в `package.json` появился `"type": "module"` — добавьте `.js` в относительные импорты или уберите `"type"`. Проверьте `npm run check:imports` |

## Безопасность

* `service_role`-ключ существует только в переменных окружения Vercel и в `lib/supabaseServer.ts`;
  в клиентском коде его нет.
* Все проверки прав дублируются на сервере: должность, уровень, авторство отчёта, матрица прав.
* Сотрудники отдаются клиенту без `password`; пароли не логируются.
* RLS + отозванные права у `anon`/`authenticated` закрывают прямой доступ к таблицам.
* Публичные эндпоинты защищены капчей, honeypot, кулдауном и проверкой формата данных.

## Важно

* **Первый аккаунт = Developer.** Откройте `/setup` сразу после деплоя: bootstrap работает только
  на пустой таблице `users`, позже новые аккаунты создаёт Developer в панели.
* Смена `SESSION_SECRET` разлогинивает всех — это ожидаемое поведение.
* Удаление сотрудника убирает его профиль и баланс (`on delete cascade`), отчёты остаются
  с `author_id = null` и сохранённым ником.
