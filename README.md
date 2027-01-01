# LSPD Center — Evolve-RP

Портал департамента полиции Лос-Сантоса (сервер Saint-Louis, Evolve RP):

- **Главная `/` — публичная** (без входа): информация о LSPD и академии, требования для
  вступления, форма подачи заявления в Полицейскую Академию и проверка статуса заявки.
- **`/ptd` — закрытый раздел PTD** (вход по логину/паролю): отчёты инструкторов,
  одобрение/отклонение, конструктор форм, баланс и выплаты, состав PTD, логи LSPD,
  вкладка «Заявки в Академию» (руководство/разработчик) и панель разработчика.

Данные — **Firestore**, весь обмен через серверный шлюз **`/api/db`** (Vercel Edge).

## Маршруты
| Маршрут | Что находится |
|---|---|
| `/` | Публичная главная: hero, требования, форма заявления в Академию, статус заявки |
| `/ptd` | Экран входа → кабинет PTD (все прежние вкладки) |
| `/ptd/reports`, `/ptd/fill`, `/ptd/payroll`, `/ptd/staff`, `/ptd/logs`, `/ptd/cadets`, `/ptd/builder`, `/ptd/users`, `/ptd/academy` | Прямые ссылки на разделы кабинета (History API + rewrites в `vercel.json`) |
| `/api/db`, `/api/logs` | Серверные Edge-функции (Firestore REST, журнал LSPD) |
| `/setup.html` | Разовое создание аккаунта разработчика |

## Файлы
| Файл | Назначение |
|---|---|
| `index.html` + `landing.js` + `landing.css` | публичная главная (заявления в Академию) |
| `ptd/index.html` | закрытый кабинет PTD (экран входа + shell приложения) |
| `app.js` | вся логика кабинета (вкладки, отчёты, заявки Академии) |
| `styles.css` | общие стили (тёмная тактическая тема, glassmorphism, адаптив) |
| `api/db.js` | серверный шлюз Firestore: операции + антиспам заявок |
| `api/logs.js` | прокси живого журнала LSPD |
| `vercel.json` | rewrites: `/ptd/*` → кабинет (глубокие ссылки) |
| `firebase-config.js` | конфиг проекта Firebase + адрес Vercel |
| `firestore.rules` | правила безопасности Firestore (включая `academy_apps`) |
| `firebase-proxy.js`, `cloudflare-worker.js`, `api/firebase.js` | устаревшие прокси (для отката) |
| `start.bat` | локальный сервер :8080 |


## Настройка (5 минут)
1. Зайдите на https://console.firebase.google.com → **Добавить проект**.
2. В проекте включите:
   - **Authentication** → Sign-in method → **Anonymous** (Анонимный вход) → Включить.
   - **Firestore Database** → Create database → выберите регион → старт в *test mode* (правила заменим на свои).
3. Настройки проекта (шестерёнка) → **Ваши приложения** → иконка `</>` (Web) → зарегистрируйте приложение → скопируйте объект `firebaseConfig`.
4. Вставьте его в файл `firebase-config.js` вместо `PASTE_...`.
5. Опубликуйте правила: Firestore → вкладка **Rules** → вставьте содержимое `firestore.rules` → **Publish**.
6. Запустите сайт локально (см. ниже) и откройте страницу.
7. **Аккаунт разработчика создаётся один раз** через служебную страницу
   `http://localhost:8080/setup.html` (на неё нет ссылок с сайта). Если в системе уже есть
   аккаунты — она покажет, что инициализация выполнена. Дальше регистрация закрыта:
   **все аккаунты создаёт разработчик** во вкладке «Пользователи» (логин + пароль),
   а вход выполняется по ним.

## Как устроен вход
- Firebase Auth используется в режиме **Anonymous** — он лишь даёт безопасную сессию для правил доступа (email не нужен).
- Логины и пароли сотрудников хранятся в коллекции `users` (пароль — только в виде хэша SHA-256 с индивидуальной солью).
- Коллекция `uids` связывает анонимную сессию браузера с профилем сотрудника — так правила знают, чьи отчёты чьи.
- Вход в кабинет — только через **`/ptd`** («Отдел PTD» в шапке главной страницы).

## Доступ к отчётам (важно — не ломать)
- Инструктор видит **только свои** отчёты: `api/db.js` → `opList()` при `ownOnly`
  читает коллекцию `reports` и фильтрует через `ownsReport()` — совпадение по
  **любому** полю автора (`instructorId/userId/uid/authorId/login/nick/author/
  instructor/instructorName/userName`) с любым идентификатором профиля
  (`id/uid/userId/login/email/name/nick/author`), без учёта регистра и с
  приравниванием `_` к пробелу. Так находятся и новые отчёты
  (`instructorId` = id документа профиля), и старые (автор записан ником/логином).
- Руководство с правом `can_view_all_reports` получает все отчёты;
  младший состав (`Student/Officer/Instructor`, уровень < 4) — только свои.
- Правило Firestore для `reports` — `allow read: if authOk()`: браузер к базе
  напрямую не ходит, ограничение выдачи делает серверный шлюз. **Не возвращайте**
  в правила условие `resource.data.instructorId == myUserId()`: на документах без
  этого поля оно даёт ОШИБКУ правил (= `permission-denied` на всю выборку), из-за
  чего у инструкторов пропадал список отчётов. Все обращения к полям в правилах —
  только через `.get(field, default)` (карта `perms` есть не у всех старых аккаунтов).
- В `app.js` отчёты загружаются отдельным запросом от `users/balances/history`:
  сбой выборки отчётов не должен обнулять весь опрос (`pollNow`).

## Должности PTD и матрица прав (RBAC)
7 игровых должностей + Developer (полный доступ вне иерархии):

| Ключ `position` | Должность | Уровень |
|---|---|---|
| `student` | Student of PTD | 1 |
| `officer` | Officer of PTD | 2 |
| `instructor` | Instructor of PTD | 3 |
| `dc` | D.C. of PTD | 4 |
| `commander` | Commander of PTD | 5 |
| `assistant_curator` | Assist. Curator of PTD | 6 |
| `curator` | Curator of PTD | 7 |
| `developer` | Developer | 99 (full_access) |

Матрица прав хранится в Firestore: **`rbac/roles`** → `{ matrix: { student: [...], …, curator: [...] } }`.
Права (10): `can_submit_reports`, `can_view_own_reports`, `can_view_all_reports`,
`can_review_reports`, `can_view_academy_apps`, `can_review_academy_apps`,
`can_edit_academy_form`, `can_view_logs`, `can_manage_staff`, `can_issue_sanctions`.

Пресеты по умолчанию: Student/Officer/Instructor — 1,2 · D.C. — 1,2,3,4,5,6,8 ·
Commander и Assist. Curator — 1–9 · Curator — все 10 · Developer — всегда все (матрица на него не действует).

- Проверка прав — **на сервере** (`api/db.js`: `permSet()/canPerm()` в каждой операции)
  и **на клиенте** (`app.js`: те же пресеты, скрытие вкладок и кнопок).
- Вкладка **«🔐 Права должностей»** видна только Developer: таблица «право × должность»
  с чекбоксами; сохранение — операция `rbacSave`.
- Вкладка **«👥 Состав и доступы»**: создание аккаунта с выбором должности и назначение
  должности (`assignPosition`). Субординация: менять можно только должности **строго ниже**
  своей (Curator [7] → до Assist. Curator [6]), Developer — любые; себя менять нельзя.
- Безопасная миграция старых аккаунтов: кнопка **«Мигрировать аккаунты»** (операция
  `migrateRbac`, идемпотентна) проставляет `position` по старым `role/rank/perms`:
  `developer → developer`, `chief → commander`, `instructor → instructor`.
  Пока миграция не выполнена, сервер сам вычисляет должность «на лету» (`positionOf`),
  а старые карты `perms` (`approve`, `edit_reports`, `create_instructors`, `build_forms`)
  продолжают работать как надстройка — никто не теряет доступ.

### Структура хранилища (Firestore, без SQL)
```
users/{id}        { login, salt, passHash, name, email, role, rank, position?,
                    perms?, positionUpdatedAt?, positionUpdatedBy?, migratedAt? }
rbac/roles        { matrix: { student:[…], officer:[…], instructor:[…], dc:[…],
                              commander:[…], assistant_curator:[…], curator:[…] },
                    updatedAt, updatedBy }
academy_form/current { title, description, open: true|false,
                    fields: [ { id, label, placeholder, type, required, options, system? } ],
                    updatedAt, updatedBy }
academy_apps/{nick} { nick, nameNorm, level, answers: {fieldId: value},
                    formSnapshot: [fields…], status, comment, reviewedBy,
                    reviewedAt, createdAt, updatedAt, code, ipHash }
academy_rl/{hash}  { at }              // rate limit (IP+браузер → время)
```

> SQL-миграция не требуется (Firestore): структура выше создаётся автоматически
> первым сохранением формы/матрицы, а `position` существующих аккаунтов проставляется
> операцией `migrateRbac` (кнопка в «Права должностей») или при первом входе — вычислением.

## Заявки в Полицейскую Академию (публичная форма `/`)
**Форма динамическая**: список полей берётся из `academy_form/current` (а без документа —
регламент по умолчанию: никнейм, уровень, паспорт `/pass`+`/time`, лицензии `/licenses`+`/time`,
навыки владения оружием `/myskill`+`/time`; все 5 полей обязательные).
Главная читает форму публичной операцией `academyFormGet`, кнопки — «Отправить» и «Очистить форму».

Конструктор — вкладка **«🧾 Форма Академии»** в `/ptd` (право `can_edit_academy_form`):
переключатель **«Набор в академию: Открыт/Закрыт»** (при закрытии на главной вместо формы
показывается плашка о приостановке приёма), добавление полей (тип: текст / число / ссылка на
скриншот / выбор из списка; название, placeholder, «Обязательный»), изменение порядка
(↑/↓) и удаление. Системное поле никнейма удалить нельзя — по нему работают проверка статуса
и блокировка дублей. Сохранение — `academyFormSave`; изменения на главной видны сразу.

Заявки — коллекция `academy_apps` (ID = никнейм в нижнем регистре) с `answers` и
`formSnapshot` (снимок формы на момент отправки — старые анкеты читаются после правок формы),
лимиты отправки — `academy_rl` (хэш IP+браузера → время последней заявки).

Антиспам (проверяется на сервере в `api/db.js`, операция `academyApply`):
1. **Honeypot** — скрытое поле `website_url`; если заполнено — тихий отказ без записи.
2. **Мини-капча** — «сколько будет a + b»: вопрос приходит с подписью HMAC
   (`academyCaptcha`), ответ и подпись сверяются на сервере (stateless, TTL 15 мин).
3. **Rate limiting** — не чаще 1 заявки в 10 минут с одного IP и браузера:
   на клиенте — кулдаун в `localStorage` (`lspd_acad_last_v1`), на сервере —
   IP из заголовков Vercel + отпечаток браузера (`lspd_acad_fp_v1`), состояние в
   Firestore `academy_rl` (переживает холодный старт Edge).
4. **Дубликаты** — если заявка этого никнейма уже «на рассмотрении», повтор блокируется.

Статус заявки кандидат проверяет на главной по никнейму (`academyStatus`):
«На рассмотрении / Одобрена / Отклонена» + комментарий проверяющего.
Руководство (право `approve`) видит все анкеты во вкладке **«Заявки в Академию»**
(`/ptd/academy`) и выносит решение с комментарием (`academyReview`).

> **После деплоя обязательно опубликуйте обновлённые `firestore.rules`** —
> в них добавлены коллекции `academy_apps` и `academy_rl`; без публикации
> сервер получит `permission-denied` на все операции заявок.


## Деплой и маршрут `/ptd` (почему бывает 404)
Проект — **статический сайт** (без Next.js / React / сборки): на Vercel загружаются файлы
как есть. `/ptd` работает только если в деплое есть **`ptd/index.html`** и применён
`vercel.json` с rewrites. Частая причина `404: NOT_FOUND` на `/ptd` — папка `ptd/`
не попала в загруженную сборку (drag&drop отдельных файлов, `ptd/` не закоммичена в
Git-репозиторий, или в Vercel в настройках проекта указан не тот Root/Output Directory).

Проверка деплоя: откройте `https://<домен>/ptd/index.html` — если 404, файла в деплое нет
(никакие rewrites это не исправят); если 200, а `/ptd` — 404, проверьте `vercel.json`.

Правила маршрутизации (`vercel.json`, минимальный безопасный набор):
- `trailingSlash: false` — `/ptd/` → 308 на `/ptd` (канонический адрес без слеша);
- rewrites `/ptd` и `/ptd/:path*` → `/ptd/index.html` (прямые ссылки на разделы
  кабинета: `/ptd/academy`, `/ptd/logs` и т.д.).

> Не добавляйте в `vercel.json` regex-паттерны вида `"/ptd(.*)"` (headers) и правила
> с завершающим слешем `"/ptd/"`: валидатор Vercel может отклонить такой конфиг,
> и **весь деплой падает** (`Vercel – Deployment has failed`), хотя статические
> файлы при этом целы. Используйте только именованные параметры (`:path*`).

> **НЕ** используйте SPA-правило `{"source": "/(.*)", "destination": "/index.html"}`:
> оно подменит все маршруты публичной главной (включая `/ptd`, `/api/db`) и скроет реальные 404.

## Запуск локально
Модули Firebase не работают при открытии файла двойным кликом (`file://`) — нужен локальный сервер:
- **Вариант 1:** запустите `start.bat` (откроется сервер на http://localhost:8080), или
- **Вариант 2:** в VS Code установите расширение *Live Server* → «Open with Live Server», или
- **Вариант 3:** `npx serve .`

> Локально работает `/ptd` (кабинет и форма входа). «Глубокие» ссылки вида
> `/ptd/academy` при обновлении страницы обрабатывает только Vercel — правила
> находятся в `vercel.json` (rewrites `/ptd/:path*` → `/ptd/index.html`).

## Работа без VPN (Vercel-архитектура)

> **Актуально (серверный шлюз):** Firebase SDK из браузера полностью удалён.
> Вся работа с базой — через серверную Edge-функцию **`/api/db`** (Vercel):
> клиент шлёт команды (`login`, `list`, `set`, `add`, `update`, `delete`, `review`, `deduct`,
> `academyCaptcha`, `academyApply`, `academyStatus`, `academyList`, `academyReview`,
> `academyFormGet`, `academyFormSave`, `rbacGet`, `rbacSave`, `assignPosition`, `migrateRbac`),
> сервер сам ходит в Firestore REST API, проверяет роли и права, конвертирует типы.
> Логи — через `/api/logs`, состав PTD — напрямую с Google Таблицы.
> **В Firebase Console опубликуйте правила из `firestore.rules`** (открытые для REST —
> иначе серверный шлюз получит `permission-denied`; вся проверка прав теперь в `api/db.js`).
> Старые разделы ниже — про прежний Cloudflare-вариант, нужны только для отката.

Симптом: в консоли браузера `net::ERR_CONNECTION_RESET` для `securetoken.googleapis.com`
и «Could not reach Cloud Firestore backend». Так провайдеры в РФ обрывают соединения
с доменами `*.googleapis.com` — без VPN не работают вход и синхронизация. Модули SDK
с `gstatic.com` при этом загружаются нормально.

Решение — свой прокси на **Cloudflare Workers** (бесплатно): сайт общается с прокси,
прокси — с Firebase. Готовый код воркера: файл `cloudflare-worker.js`.

### Настройка (5 минут)
1. Зарегистрируйтесь на https://dash.cloudflare.com (бесплатный тариф подходит).
2. **Workers & Pages → Create application → Create Worker**, имя например `lspd-proxy` → **Deploy** → **Edit code**.
3. Удалите шаблон, вставьте **всё содержимое файла `cloudflare-worker.js`** → **Deploy**.
4. Скопируйте адрес воркера вида `https://lspd-proxy.<ваш-поддомен>.workers.dev`.
   Проверка: откройте его в браузере — должно появиться «LSPD Firebase proxy is running ✔».
   Если `*.workers.dev` недоступен у вашего провайдера — привяжите к воркеру свой домен
   (Settings воркера → **Domains & Routes → Add → Custom domain**) и используйте его адрес.
5. В `firebase-config.js` впишите этот адрес:
   ```js
   proxyUrl: "https://lspd-proxy.<ваш-поддомен>.workers.dev",
   ```
6. Обновите страницу сайта — вход и синхронизация теперь идут через прокси и работают без VPN.

- Если `proxyUrl` пуст — приложение работает по-прежнему напрямую (нужен VPN).
- Если обновление данных в реальном времени работает нестабильно, включите в
  `firebase-config.js`:
  ```js
  proxyForceLongPolling: true,
  ```
  (Firestore перейдёт на long polling — чуть больше трафика, но максимально совместимо с прокси.)
- Проверка прокси без сайта:
  `curl "https://<ваш-воркер>/identitytoolkit.googleapis.com/v1/projects?key=test"` —
  должен вернуться JSON от Google, а не сброс соединения.
- Вариант деплоя через CLI: `npx wrangler deploy` (настройки в `wrangler.toml`).

Альтернатива «без кода» только для своего компьютера: утилиты обхода DPI
(zapret / GoodbyeDPI / ByeDPI) — возвращают доступ к googleapis.com без VPN,
но устанавливать их каждому пользователю нереально, поэтому для общего сайта — прокси.

## Публикация на GitHub Pages (бесплатно)
1. Создайте публичный репозиторий на GitHub (например, `lspd-center`).
2. Загрузите в **корень** репозитория 4 файла: `index.html`, `styles.css`, `app.js`, `firebase-config.js`
   (README, start.bat и rules можно тоже — не помешают).
3. В репозитории: **Settings → Pages → Build and deployment → Source: Deploy from a branch** →
   Branch: `main`, folder: `/ (root)` → **Save**.
4. Через 1–2 минуты сайт откроется по адресу `https://ВАШ_НИК.github.io/lspd-center/`.
5. **Обязательно:** Firebase Console → **Authentication → Settings → Authorized domains → Add domain** →
   введите `ВАШ_НИК.github.io` (без https). Иначе вход с GitHub Pages может блокироваться.
6. Перед деплоем убедитесь, что вы зарегистрировали аккаунт разработчика локально —
   после первой регистрации публичная регистрация автоматически закрывается
   (маркер в `setup/status`), новые аккаунты создаёт только разработчик в панели.

Файл `firebase-config.js` будет виден всем — это нормально: web-ключ Firebase не является
секретом, данные защищают правила Firestore (`firestore.rules`), а не скрытие конфига.

## Публикация через Firebase Hosting (альтернатива)
```
npm install -g firebase-tools
firebase login
firebase init hosting      # public-каталог: текущая папка (.), SPA: No
firebase deploy
```
После деплоя добавьте адрес хостинга в Authentication → Settings → Authorized domains (обычно добавляется автоматически).

## Важно
- **Первый аккаунт = разработчик.** Зарегистрируйте его первым, иначе кто-то другой может это сделать раньше.
- Удаление аккаунта из панели удаляет его профиль и данные, но не учётную запись Firebase Auth (её можно удалить в консоли Firebase → Authentication).
- Правила в `firestore.rules` защищают данные, но клиент Firebase — публичный; не публикуйте ключи доступа сверх необходимого и выдавайте доступы осознанно.
