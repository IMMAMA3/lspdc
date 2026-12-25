# LSPD Center

Внутренний портал LSPD Evolve-RP: Инструкторы отправляют отчёты о принятии
экзамена, старший состав одобряет или отклоняет их в одном окне.

## Start and check

```sh
npm install
npm run dev
npm run typecheck
npm run build
bun test
```

(`bun test` needs Bun installed; everything else runs on plain Node + npm.)

Open the URL printed by Vite. The server binds to `0.0.0.0` for Cloud previews
and runs the Worker with a local D1 database. On the first visit the app offers
to create the developer account (`/api/auth/setup`); other accounts are issued
from the «Доступы» section with a temporary password that must be changed at
first sign-in.

## How it works

- `src/client/main.tsx` — the app shell: session flow, navigation, data loading.
- `src/client/AuthScreen.tsx` — sign-in, first-run setup and password change.
- `src/client/Reports.tsx` — report list, filters, review and editing.
- `src/client/SubmitReport.tsx` — filling the current exam report form.
- `src/client/FormBuilder.tsx` — developer-only report form constructor.
- `src/client/AccessView.tsx` — accounts, permissions, password resets.
- `src/client/PtdStaff.tsx` — «Состав PTD»: staff list loaded client-side from
  the public Google Sheet via the Visualization API, with search, rank filter,
  skeleton loading, error retry and a 5-minute sessionStorage cache.
- `src/worker/app.ts` — the private API: sessions, reports, form, accounts.
- `src/worker/auth.ts` — PBKDF2 passwords, session cookies, origin checks.
- `src/worker/db.ts` — the D1 schema and row mapping.
- `src/shared/types.ts` — API types shared by browser and server.

Roles: the developer has full access; «Старший состав» can review reports and
(optionally) edit them or create instructor accounts; instructors submit their
own reports. All queries bind parameters, mutations require a same-origin
request and every private route answers `private, no-store`.

## Verify before publishing

`bun test` uses a real local D1 database through Miniflare to verify setup,
sign-in, forced password change, report isolation between users, permission
checks, review flow, account management, origin checks and validation. Also
verify the sign-in, refresh and sign-out flows in a browser after publishing.
Publishing and real-account checks require the owner's authorization.

## Publish

1. Build with `npm run build` (Vite + Worker bundle, cleaned by `scripts/postbuild.mjs`).
2. **GitHub Pages (static):** publish the `dist/client/` folder (Settings →
   Pages, or a `gh-pages` branch / Actions workflow). `base: './'` in
   `vite.config.ts` keeps asset paths relative. Note that Pages serves only
   static files: the login/reports API needs the Worker part (below), while the
   «Состав PTD» tab works anywhere because it loads the public Google Sheet
   client-side.
3. **Full app (login, reports):** host the Worker on Cloudflare (`wrangler.jsonc`
   + `src/worker/` with a D1 `DB` binding) and keep the Pages build as the
   assets. After provisioning, verify sign-in, the forced temporary-password
   change and sign-out in a browser, plus two real accounts' isolation.
