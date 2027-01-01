-- ============================================================
--  LSPD Center — схема PostgreSQL для Supabase
--  Выполните этот файл в Supabase → SQL Editor (один раз).
--
--  Скрипт БЕЗОПАСЕН ДЛЯ ПОВТОРНОГО ЗАПУСКА и для уже существующих
--  таблиц: сначала создаются недостающие таблицы, затем добавляются
--  недостающие колонки (add column if not exists), данные бэкфиллятся,
--  и только после этого создаются индексы. Ошибка «column … does not
--  exist» на существующей базе больше не возникает.
--
--  Доступ к таблицам имеет ТОЛЬКО серверный шлюз /api/db
--  (service_role обходит RLS; политик для anon/authenticated нет,
--  поэтому из браузера данные прочитать невозможно).
-- ============================================================
create extension if not exists pgcrypto;

-- ============================================================
--  1. Таблицы (для нового проекта)
-- ============================================================

-- ---------- Сотрудники ----------
create table if not exists public.users (
  id                 uuid primary key default gen_random_uuid(),
  nickname           text not null,                        -- игровой ник «Имя_Фамилия»
  login              text not null unique,                 -- логин для входа (латиница)
  password           text not null,                        -- scrypt$<salt>$<hash>
  role               text not null default 'student',
  legacy_permissions jsonb not null default '{}'::jsonb,   -- старые персональные доступы
  created_at         timestamptz not null default now()
);

-- ---------- Матрица прав должностей ----------
create table if not exists public.role_permissions (
  role        text primary key,
  permissions jsonb not null default '[]'::jsonb,
  updated_at  timestamptz not null default now()
);

-- ---------- Отчёты инструкторов ----------
create table if not exists public.reports (
  id                uuid primary key default gen_random_uuid(),
  author_id         uuid,
  author_nickname   text not null default '',
  type              text default 'exam',
  content           jsonb not null default '{}'::jsonb,    -- { answers, formSnapshot }
  status            text not null default 'pending',
  reviewer_nickname text,
  review_comment    text,
  payout            integer not null default 0,
  created_at        timestamptz not null default now(),
  reviewed_at       timestamptz
);

-- ---------- Заявки (Академия и Контракт) ----------
create table if not exists public.applications (
  id                uuid primary key default gen_random_uuid(),
  app_type          text not null default 'academy',
  nickname          text not null default '',
  nickname_norm     text not null default '',
  level             integer not null default 0,
  answers           jsonb not null default '{}'::jsonb,
  form_snapshot     jsonb not null default '[]'::jsonb,
  status            text not null default 'pending',
  reviewer_nickname text,
  review_comment    text,
  ip_hash           text,
  code              text,
  created_at        timestamptz not null default now(),
  reviewed_at       timestamptz
);

-- ---------- Настройки (формы, выплаты, интеграции, инициализация) ----------
create table if not exists public.app_settings (
  key        text primary key,
  value      jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- ---------- Балансы и журнал операций ----------
create table if not exists public.balances (
  user_id uuid primary key,
  amount  bigint not null default 0
);

create table if not exists public.history (
  id        uuid primary key default gen_random_uuid(),
  user_id   uuid,
  user_name text,
  amount    bigint not null default 0,
  type      text,
  reason    text,
  at        timestamptz not null default now(),
  "by"      text
);

-- ---------- Антиспам публичных заявок ----------
create table if not exists public.rate_limits (
  key text primary key,
  at  timestamptz not null default now()
);

-- ============================================================
--  2. Миграция существующих таблиц: недостающие колонки
--     (для баз, созданных прошлой версией проекта)
-- ============================================================
alter table public.users            add column if not exists nickname text;
alter table public.users            add column if not exists login text;
alter table public.users            add column if not exists password text;
alter table public.users            add column if not exists role text;
alter table public.users            add column if not exists legacy_permissions jsonb;
alter table public.users            add column if not exists created_at timestamptz;

alter table public.role_permissions add column if not exists permissions jsonb;
alter table public.role_permissions add column if not exists updated_at timestamptz;

alter table public.reports          add column if not exists author_id uuid;
alter table public.reports          add column if not exists author_nickname text;
alter table public.reports          add column if not exists type text;
alter table public.reports          add column if not exists content jsonb;
alter table public.reports          add column if not exists status text;
alter table public.reports          add column if not exists reviewer_nickname text;
alter table public.reports          add column if not exists review_comment text;
alter table public.reports          add column if not exists payout integer;
alter table public.reports          add column if not exists created_at timestamptz;
alter table public.reports          add column if not exists reviewed_at timestamptz;

alter table public.applications     add column if not exists app_type text;
alter table public.applications     add column if not exists nickname text;
alter table public.applications     add column if not exists nickname_norm text;
alter table public.applications     add column if not exists level integer;
alter table public.applications     add column if not exists answers jsonb;
alter table public.applications     add column if not exists form_snapshot jsonb;
alter table public.applications     add column if not exists status text;
alter table public.applications     add column if not exists reviewer_nickname text;
alter table public.applications     add column if not exists review_comment text;
alter table public.applications     add column if not exists ip_hash text;
alter table public.applications     add column if not exists code text;
alter table public.applications     add column if not exists created_at timestamptz;
alter table public.applications     add column if not exists reviewed_at timestamptz;

alter table public.app_settings     add column if not exists value jsonb;
alter table public.app_settings     add column if not exists updated_at timestamptz;

alter table public.balances         add column if not exists amount bigint;

alter table public.history          add column if not exists user_id uuid;
alter table public.history          add column if not exists user_name text;
alter table public.history          add column if not exists amount bigint;
alter table public.history          add column if not exists type text;
alter table public.history          add column if not exists reason text;
alter table public.history          add column if not exists at timestamptz;
alter table public.history          add column if not exists "by" text;

alter table public.rate_limits      add column if not exists at timestamptz;

-- ============================================================
--  3. Значения по умолчанию и бэкфилл существующих строк
--     (после этого NOT NULL-ограничения безопасны)
-- ============================================================

-- ---------- users ----------
do $$
begin
  update public.users set legacy_permissions = '{}'::jsonb where legacy_permissions is null;
  alter table public.users alter column legacy_permissions set default '{}'::jsonb;
  alter table public.users alter column legacy_permissions set not null;

  update public.users set role = 'student' where role is null or role = '';
  alter table public.users alter column role set default 'student';
  alter table public.users alter column role set not null;

  update public.users set created_at = now() where created_at is null;
  alter table public.users alter column created_at set default now();
  alter table public.users alter column created_at set not null;
exception when others then
  raise notice 'users: часть ограничений не применена (%)', sqlerrm;
end $$;

-- ---------- role_permissions ----------
do $$
begin
  update public.role_permissions set permissions = '[]'::jsonb where permissions is null;
  alter table public.role_permissions alter column permissions set default '[]'::jsonb;
  alter table public.role_permissions alter column permissions set not null;

  update public.role_permissions set updated_at = now() where updated_at is null;
  alter table public.role_permissions alter column updated_at set default now();
  alter table public.role_permissions alter column updated_at set not null;
exception when others then
  raise notice 'role_permissions: часть ограничений не применена (%)', sqlerrm;
end $$;

-- ---------- reports ----------
do $$
begin
  update public.reports set author_nickname = '' where author_nickname is null;
  alter table public.reports alter column author_nickname set default '';
  alter table public.reports alter column author_nickname set not null;

  update public.reports set type = 'exam' where type is null;
  alter table public.reports alter column type set default 'exam';

  update public.reports set content = '{}'::jsonb where content is null;
  alter table public.reports alter column content set default '{}'::jsonb;
  alter table public.reports alter column content set not null;

  update public.reports set status = 'pending' where status is null;
  alter table public.reports alter column status set default 'pending';
  alter table public.reports alter column status set not null;

  update public.reports set payout = 0 where payout is null;
  alter table public.reports alter column payout set default 0;
  alter table public.reports alter column payout set not null;

  update public.reports set created_at = now() where created_at is null;
  alter table public.reports alter column created_at set default now();
  alter table public.reports alter column created_at set not null;
exception when others then
  raise notice 'reports: часть ограничений не применена (%)', sqlerrm;
end $$;

-- ---------- applications ----------
do $$
begin
  update public.applications set app_type = 'academy' where app_type is null or app_type = '';
  alter table public.applications alter column app_type set default 'academy';
  alter table public.applications alter column app_type set not null;

  update public.applications set nickname = '' where nickname is null;
  alter table public.applications alter column nickname set default '';
  alter table public.applications alter column nickname set not null;

  -- Ключевой шаг миграции: нормализованный ник для поиска статуса и защиты от дублей.
  -- Для пустых ников берём «id:<uuid>», чтобы значение осталось уникальным.
  update public.applications
     set nickname_norm = coalesce(nullif(lower(trim(nickname)), ''), 'id:' || id::text)
   where nickname_norm is null or nickname_norm = '';
  alter table public.applications alter column nickname_norm set default '';
  alter table public.applications alter column nickname_norm set not null;

  update public.applications set level = 0 where level is null;
  alter table public.applications alter column level set default 0;
  alter table public.applications alter column level set not null;

  update public.applications set answers = '{}'::jsonb where answers is null;
  alter table public.applications alter column answers set default '{}'::jsonb;
  alter table public.applications alter column answers set not null;

  update public.applications set form_snapshot = '[]'::jsonb where form_snapshot is null;
  alter table public.applications alter column form_snapshot set default '[]'::jsonb;
  alter table public.applications alter column form_snapshot set not null;

  update public.applications set status = 'pending' where status is null;
  alter table public.applications alter column status set default 'pending';
  alter table public.applications alter column status set not null;

  update public.applications set created_at = now() where created_at is null;
  alter table public.applications alter column created_at set default now();
  alter table public.applications alter column created_at set not null;
exception when others then
  raise notice 'applications: часть ограничений не применена (%)', sqlerrm;
end $$;

-- ---------- app_settings ----------
do $$
begin
  update public.app_settings set value = '{}'::jsonb where value is null;
  alter table public.app_settings alter column value set default '{}'::jsonb;
  alter table public.app_settings alter column value set not null;

  update public.app_settings set updated_at = now() where updated_at is null;
  alter table public.app_settings alter column updated_at set default now();
  alter table public.app_settings alter column updated_at set not null;
exception when others then
  raise notice 'app_settings: часть ограничений не применена (%)', sqlerrm;
end $$;

-- ---------- balances ----------
do $$
begin
  update public.balances set amount = 0 where amount is null;
  alter table public.balances alter column amount set default 0;
  alter table public.balances alter column amount set not null;
exception when others then
  raise notice 'balances: часть ограничений не применена (%)', sqlerrm;
end $$;

-- ---------- history ----------
do $$
begin
  update public.history set amount = 0 where amount is null;
  alter table public.history alter column amount set default 0;
  alter table public.history alter column amount set not null;

  update public.history set at = now() where at is null;
  alter table public.history alter column at set default now();
  alter table public.history alter column at set not null;
exception when others then
  raise notice 'history: часть ограничений не применена (%)', sqlerrm;
end $$;

-- ---------- rate_limits ----------
do $$
begin
  update public.rate_limits set at = now() where at is null;
  alter table public.rate_limits alter column at set default now();
  alter table public.rate_limits alter column at set not null;
exception when others then
  raise notice 'rate_limits: часть ограничений не применена (%)', sqlerrm;
end $$;

-- ============================================================
--  4. Индексы (создаются ПОСЛЕ колонок и бэкфилла)
-- ============================================================
create index if not exists users_role on public.users (role);
create index if not exists reports_status_created on public.reports (status, created_at desc);
create index if not exists reports_author_created on public.reports (author_id, created_at desc);
create index if not exists applications_created on public.applications (created_at desc);
create index if not exists applications_nick on public.applications (nickname_norm);
create index if not exists history_at on public.history (at desc);

-- Уникальные индексы: если в старых данных есть дубли, скрипт НЕ упадёт —
-- выведет NOTICE и продолжит (данные важнее индекса).
do $$
begin
  create unique index if not exists users_nickname_lower on public.users (lower(nickname));
exception when others then
  raise notice 'users_nickname_lower не создан: %', sqlerrm;
end $$;

do $$
begin
  create unique index if not exists applications_pending_uniq
    on public.applications (app_type, nickname_norm) where status = 'pending';
exception when others then
  raise notice 'applications_pending_uniq не создан: %', sqlerrm;
end $$;

-- ============================================================
--  5. RLS: наружу всё закрыто (работает только service_role)
-- ============================================================
alter table public.users            enable row level security;
alter table public.role_permissions enable row level security;
alter table public.reports          enable row level security;
alter table public.applications     enable row level security;
alter table public.app_settings     enable row level security;
alter table public.balances         enable row level security;
alter table public.history          enable row level security;
alter table public.rate_limits      enable row level security;

do $$
begin
  revoke all on public.users, public.role_permissions, public.reports,
                public.applications, public.app_settings, public.balances,
                public.history, public.rate_limits
    from anon, authenticated;
exception when others then
  raise notice 'revoke для anon/authenticated пропущен: %', sqlerrm;
end $$;

-- ============================================================
--  6. Базовые данные (существующие значения не перезаписываются).
--     Блоки обёрнуты в DO: если в старой базе другой тип колонки,
--     скрипт не откатит всё, а выведет NOTICE — сервер применит
--     встроенные значения по умолчанию.
-- ============================================================
do $$
begin
  insert into public.role_permissions (role, permissions) values
    ('student',           '["can_submit_reports","can_view_own_reports"]'::jsonb),
    ('officer',           '["can_submit_reports","can_view_own_reports"]'::jsonb),
    ('instructor',        '["can_submit_reports","can_view_own_reports"]'::jsonb),
    ('dc',                '["can_submit_reports","can_view_own_reports","can_view_all_reports","can_review_reports","can_view_academy_apps","can_review_academy_apps","can_view_logs"]'::jsonb),
    ('commander',         '["can_submit_reports","can_view_own_reports","can_view_all_reports","can_review_reports","can_view_academy_apps","can_review_academy_apps","can_edit_academy_form","can_view_logs","can_manage_staff"]'::jsonb),
    ('assistant_curator', '["can_submit_reports","can_view_own_reports","can_view_all_reports","can_review_reports","can_view_academy_apps","can_review_academy_apps","can_edit_academy_form","can_view_logs","can_manage_staff"]'::jsonb),
    ('curator',           '["can_submit_reports","can_view_own_reports","can_view_all_reports","can_review_reports","can_view_academy_apps","can_review_academy_apps","can_edit_academy_form","can_view_logs","can_manage_staff","can_issue_sanctions"]'::jsonb)
  on conflict (role) do nothing;
exception when others then
  raise notice 'Матрица прав не заполнена (%); сервер применит значения по умолчанию.', sqlerrm;
end $$;

do $$
begin
  insert into public.app_settings (key, value) values
    ('report_form', '{
       "title": "Отчёт о принятии экзамена",
       "description": "Заполняется инструктором после проведения экзамена с курсантом.",
       "fields": [
         {"id":"cadet","type":"text","label":"Nick Name курсанта","placeholder":"John_Carter","required":true,"options":[]},
         {"id":"exam","type":"radio","label":"Экзамен","placeholder":"","required":true,"options":["Лекция","Теория","Арест","10-55"]},
         {"id":"result","type":"radio","label":"Результат","placeholder":"","required":true,"options":["Сдал","Не сдал"]},
         {"id":"score","type":"number","label":"Балл (из 100)","placeholder":"","required":true,"options":[]},
         {"id":"proof","type":"text","label":"Ссылка на доказательство","placeholder":"https://imgur.com/…","required":false,"options":[]},
         {"id":"note","type":"textarea","label":"Комментарий инструктора","placeholder":"","required":false,"options":[]}
       ]
     }'::jsonb),
    ('payouts',       '{"values":{}}'::jsonb),
    ('integrations',  '{}'::jsonb),
    ('academy_form',  '{"open":true,"title":"Заявление в Полицейскую Академию LSPD","description":"Заполните форму — руководство PTD рассмотрит заявку. Скриншоты загрузите на Imgur (imgur.com) или Yapx (yapx.ru) и вставьте прямые ссылки.","fields":[]}'::jsonb),
    ('contract_form', '{"open":false,"title":"CONTRACT SERVICE AND INITIAL SCREENING FORM","description":"Заполните все 4 секции формы. Скриншоты — с командой /time.","fields":[]}'::jsonb),
    ('setup',         '{"initialized":false}'::jsonb)
  on conflict (key) do nothing;
exception when others then
  raise notice 'Базовые настройки не заполнены (%); сервер использует встроенные значения.', sqlerrm;
end $$;

-- ============================================================
--  7. Проверка результата (можно выполнить отдельно)
--     select table_name from information_schema.tables
--      where table_schema = 'public' order by 1;              -- 8 таблиц
--
--     select column_name from information_schema.columns
--      where table_schema = 'public' and table_name = 'applications'
--      order by ordinal_position;                             -- nickname_norm на месте
--
--     select role, jsonb_array_length(permissions)
--       from public.role_permissions order by role;           -- матрица прав
-- ============================================================
