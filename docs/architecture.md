# Elysium Mother ERP: Architecture and Engineering Spec

This file is the source of truth for how the system is built. Read the sections your milestone cites; you don't need the whole file every session.

When sources conflict, this is the order of precedence:

1. A RESOLVED row in `docs/decisions.md`
2. This file
3. The client's original spec in `docs/client-spec/`
4. Your own assumptions

When you assume something, add a row to `docs/decisions.md`.

## Contents

1. Product scope (client spec in English)
2. Glossary
3. System architecture
4. Repository layout
5. Multi-org tenancy and data access
6. Identity, roles and permissions
7. Money and the ledger
8. Inventory and costing
9. Orders, delivery and couriers
10. Customers, fraud, notifications and promotions
11. Marketing
12. HR, payroll, targets and productivity
13. Reseller engine (Beownz)
14. Branches and showroom POS
15. Investors and company loans
16. Unified inbox (M42) and agent activity
17. Landing pages
18. Analytics and leaderboard
19. Realtime event catalog
20. Background jobs
21. Integrations
22. Files and documents
23. API conventions
24. Frontend conventions
25. Security
26. Observability and operations
27. Testing strategy
28. Environments and deployment
29. Performance targets
30. One ERP per brand and the mother ERP
31. The brand's website, run from its ERP

---

## 1. Product scope (client spec in English)

The client runs five fashion brands in Bangladesh, called sister orgs: Elysium Lifestyle BD, Oura Lifestyle, Orvo, Wear X Clothing and Beownz. They want one "mother ERP" that runs three things together:

- full e-commerce operations (mostly COD orders from Facebook, WhatsApp and landing pages)
- showroom accounting
- a reseller platform for Beownz

Each sister org operates as its own unit.

The client's release approach puts every module in the development scope but releases them in phases, so Phase 1 can run live while later phases are developed in parallel.

### Role matrix (client)

| Role             | Access                                                                    |
| ---------------- | ------------------------------------------------------------------------- |
| Super Admin      | Every module in every org; full overview                                  |
| Sales            | Own orders, own performance, targets, to-dos                              |
| Accounts         | All accounts, wallets, payments, tasks                                    |
| Marketing        | Own campaign performance, leads, to-dos                                   |
| HR               | Employees, salary, attendance, loans, targets                             |
| Branch Manager   | Own showroom's income, expenses and performance                           |
| Sister Org Admin | Own org's full dashboard, plus a leaderboard comparing it with other orgs |
| Reseller         | Products and stock quantity only; enters own orders                       |
| Investor         | Own investment, profit share, documents                                   |

We add a `warehouse` role for packing, dispatch, returns receiving and stock counts (decision D-004).

### Modules by client phase

**Phase 1: Core operations (MVP)**

1. Products / Catalog
   - Add a product with name, description, selling price and images. The purchase price is **not** entered here.
   - Manage categories and attributes (size, colour, variants).
   - Generate SKUs automatically.
2. Supplier
   - Supply entries record product, quantity and unit purchase price. This is the **only** place purchase price enters the system, and it updates stock automatically.
   - Supplier profile with contacts and history.
   - Supplier accounts track payments, dues and advances.
   - Supplier returns, with the account adjusted to match.
3. Sales / Order
   - Create orders tagged by channel (Landing Page, Facebook, WhatsApp).
   - Status pipeline: Pending → Confirmed → Shipped → Delivered / Returned / Cancelled.
   - Buyer list that can be filtered and exported by product and size.
4. Accounts
   - Daily cash in/out.
   - Wallets for bKash, bank and hand cash, kept separately per showroom and per org, with a consolidated view.
   - Petty cash, with a photo of the invoice uploaded.
   - Payables and receivables.

The client notes that these four modules are the data foundation for everything else. Correct tracking of inventory movement, order flow and cash flow matters most.

**Phase 2: Buyer intelligence and delivery** 5. Delivery

- A confirmed order is entered with the courier automatically.
- Status updates automatically when payment is received (via courier API or webhook where possible).
- Stock updates automatically when a return is received.
- Live tracking view.

6. Buyer profile
   - Purchase history: what, when, how much, how often.
   - Automatic birthday and anniversary reminders that trigger discount offers.
   - Re-engagement suggestions: buyers who haven't purchased within a set time.
7. Fraud check
   - Return and cancel history by phone number and address.
   - Later: integration with the couriers' shared blacklist database.

**Phase 3: Marketing and HR** 8. Marketing

- Record ad cost per campaign.
- Analytics: cost vs sales vs order count, cost per order, ROAS.
- Leads: segment reports by product, size, age and profession.

9. HR
   - Employees, salary, employees' personal loans, attendance.
   - Targets: a monthly target splits automatically into weekly targets; bonus rules can be configured.
   - Productivity: order pickup time (from notification to action) and orders handled per hour or minute.

**Phase 4: Scale** 10. Beownz reseller engine - Resellers see only products and stock quantity. - Pricing: reseller price = product price + wholesale margin, calculated automatically. - Charge slab per order by number of pieces (1, 2, 3). - Resellers enter their own orders, and the invoice is issued in the reseller's own name. - Payout: selling price − reseller price − charge = reseller income, calculated automatically. - Reseller performance report: pieces and taka ordered by each reseller. 11. Branch / showroom - Each showroom is a separate unit with its own income and expenses, stock and staff performance. 12. Sister-org multi-login - Each org (Oura, Orvo, Wear X, …) has its own login and performance dashboard. - Cross-org leaderboard showing who is ahead, with suggestions for how to improve.

**Phase 5: Investors, loans, communication and growth** 13. Investors - Investment records and uploaded legal documents. - Profit-share payment history. - Withdrawal requests and their processing. 14. Company loans - Personal and bank loans, instalment schedules, payment reminders. 15. Message Hub - Unified inbox for Facebook, WhatsApp, Instagram, Telegram, TikTok and Google. - Agent activity tracking: time spent on the assigned platform, with visits to other sites logged in reports. 16. Promotion and landing page builder - Drag-and-drop landing page builder. - Promo codes and offers managed per campaign.

### Binding data rules from the client

- **Product → Supplier → Inventory:** purchase price comes only from supply entries. It is never visible in the product master and is hidden from Sales.
- **Order → Delivery → Accounts:** these three modules stay in tight sync.
  - Confirming an order reduces inventory and creates the courier entry.
  - Received payment appears in accounts automatically.
- **Reseller order → Beownz inventory:** reseller orders reduce Beownz's main stock. Resellers own no stock.
- **Multi-org isolation:** each org's data is isolated. Only Super Admin and the leaderboard aggregation read across orgs.

### Deliberate deviations from the client's suggestions

Explain these to the client. Each is logged in decisions.md.

- We build a custom system rather than on ERPNext or Odoo (D-001).
- Org isolation uses PostgreSQL row-level security in one schema per module, not a schema per org (D-002).
- Revenue is recognized on delivery (D-003).
- Some features arrive earlier than the client planned:
  - courier v1 and a basic fraud check move into Phase 1
  - minimal promo codes move into Phase 2
  - multi-org and branches exist in the data model from day one

---

## 2. Glossary

- **Org:** a sister company (tenant).
- **Branch:** a showroom or warehouse unit of an org.
- **Location:** a place that holds stock, usually one per branch, plus `damaged` and `in_transit` locations.
- **Poisha:** 1/100 taka. All money is stored as integer poisha.
- **COD:** cash on delivery. The courier collects the cash and later settles with the merchant, minus its charges.
- **Consignment / parcel:** one courier booking for an order.
- **Settlement:** a courier payout batch covering many delivered consignments.
- **Wallet:** a cash-like asset account (hand cash, bank, bKash) held at org or branch level.
- **WAC:** weighted average cost per SKU per org.
- **Business date:** the calendar date in Asia/Dhaka (UTC+6, no daylight saving).
- **Party:** the counterparty on a ledger line: supplier, courier, reseller, investor, employee or lender.
- **Approval:** an action one user requests and a user whose role may decide that type approves (D-954: the requester too, with the permission).
- **Trust score:** 0–100, where higher means a safer customer.

---

## 3. System architecture

### Shape

The system is a TypeScript modular monolith: one codebase and one PostgreSQL database, deployed as separate processes.

> **Since M31 (D-469, D-470), production runs one deployment per brand:** the same codebase, its own processes and its own database, holding that one brand (and at most the training org). Row-level security and `org_id` stay. The cross-brand views moved to a separate mother ERP. See §30.

- **`api`** (NestJS on Fastify): REST + OpenAPI, authentication, and the Socket.IO realtime gateway.
- **`worker`** (same codebase, different entrypoint): pg-boss consumers and cron schedules. It owns **all** outbound integration calls.
- **Frontends:**
  - `console` (staff SPA)
  - `portal` (reseller and investor PWA)
  - `pos` (showroom PWA)
  - `sites` (Next.js public landing pages)
  - `extension` (Chrome MV3 agent tracker)
- **Supporting services:**
  - Valkey: cache, rate limits, Socket.IO adapter
  - Gotenberg: HTML → PDF
  - Chatwoot: Message Hub, from Phase 5

### Why this shape

- **ERPNext would cover only the simplest modules well.** It handles the standard ERP modules, but for this client those are the simplest ones. The differentiating modules would all be custom anyway, built inside Frappe's conventions and permission model.
- **Tight sync needs one database.** The Order → Delivery → Accounts requirement is about transactional consistency, and one database with atomic transactions is the cheapest way to guarantee it.

See D-001 and D-002.

### Module rules

- Each domain module lives in `apps/server/src/modules/<module>/` and owns exactly one Postgres schema.
- Modules call each other only through the other module's exported interface, `<module>.api.ts`. Never import another module's repository or tables.
- When changes must be atomic, the calling service passes its transaction to the callee's transactional API (`fn(tx, …)`). Examples:
  - confirming an order and reserving its stock
  - receiving a supply, recording the stock movement and posting the journal
- External calls never happen inside a DB transaction. Enqueue a pg-boss job inside the transaction and let the worker call out.
- **Events:**
  - Events are written to `events.outbox` inside the transaction.
  - A dispatcher publishes them after commit to in-process handlers, the realtime gateway and the analytics rollups.
  - Every event carries `id, org_id, type, occurred_at, actor_user_id, payload`.
  - The outbox doubles as the domain event log that productivity metrics are computed from.

### Module → schema map

| Module     | Schema     | Owns                                                                          |
| ---------- | ---------- | ----------------------------------------------------------------------------- |
| org        | org        | organizations, branches, locations, settings, feature flags, per-org branding |
| iam        | iam        | Better Auth tables, memberships, sign-in resets, API keys, devices            |
| audit      | audit      | audit log                                                                     |
| approvals  | approvals  | maker-checker requests                                                        |
| events     | events     | outbox and event log                                                          |
| files      | files      | file objects                                                                  |
| catalog    | catalog    | categories, attributes, products, SKUs, prices, images                        |
| inventory  | inventory  | movements, levels, reservations, costs, counts                                |
| supply     | supply     | suppliers, supply entries, supplier returns, supplier payments                |
| ledger     | ledger     | accounts, journals, lines, periods                                            |
| sales      | sales      | customers (org-scoped), orders, order lines, delivery zones                   |
| delivery   | delivery   | courier accounts, consignments, status events, settlements                    |
| fraud      | fraud      | phone signals, provider checks, rules; **cross-org by design** (§5)           |
| crm        | sales      | buyer stats, segments, occasions — built inside `orders` (D-211)              |
| notify     | notify     | templates, messages, opt-outs                                                 |
| promo      | promo      | promo codes, redemptions                                                      |
| marketing  | marketing  | campaigns, ad spend, leads                                                    |
| hr         | hr         | employees, attendance, payroll, employee loans, targets, bonus rules          |
| reseller   | reseller   | resellers, margin rules, slabs, earnings, payouts                             |
| pos        | pos        | registers, shifts, POS sync                                                   |
| investor   | investor   | investors, investments, distributions, withdrawals                            |
| loans      | loans      | lenders, company loans, instalments, payments, reminders (M26, D-293, D-302)  |
| inbox      | inbox      | channels, contacts, conversations, messages, notes, interests (M42, D-730)    |
| landing    | landing    | pages, versions, domains                                                      |
| analytics  | analytics  | rollups, leaderboard snapshots, insights                                      |
| storefront | storefront | website settings, hero slides, menu, size charts, old ids, site keys (§31)    |
| migration  | migration  | imported files and the one opening of a brand's books (M14a, D-215)           |

---

## 4. Repository layout

```
apps/
  server/          NestJS: src/main.api.ts, src/main.worker.ts, src/modules/*, src/platform/*
  console/         React + Vite SPA (staff)
  portal/          React + Vite PWA (resellers, investors)
  pos/             React + Vite PWA (showrooms)
  sites/           Next.js App Router (landing pages)
  extension/       WXT Chrome MV3 extension (agent activity)
packages/
  db/              Drizzle schema per module, migrations, RLS, roles, seed, withOrg()
  domain/          Pure business logic: money, posting rules, state machines, pricing,
                   payouts, costing, schedules, scoring, target splits
  contracts/       Zod schemas and DTO types, permission matrix (CASL), error codes, event types
  api-client/      Generated typed client from OpenAPI, plus TanStack Query hooks
  ui/              shadcn/ui components, Tailwind preset, fonts, formatting components
  i18n/            English messages (D-750), money/date/number formatters
  integrations/    Adapters behind interfaces: couriers, fraud providers, SMS, Meta, Chatwoot,
                   payment
  landing-blocks/  Puck components shared by the console editor and the sites renderer
  config/          tsconfig, eslint, prettier presets
infra/             docker-compose.dev.yml, Dockerfiles, deploy config, Chatwoot compose (Phase 5)
scripts/           check-migrations and other verify helpers
docs/              this spec, milestones, decisions, progress, plans, runbooks
```

Rule: anything with arithmetic, rules or state lives in `packages/domain` as a pure function with exhaustive tests. NestJS services only orchestrate I/O around those functions.

---

## 5. Multi-org tenancy and data access

### Tenant tables

- Every tenant table has `org_id uuid not null` (FK to `org.organizations`, indexed). Many also have `branch_id uuid null`.
- Every tenant table gets RLS:

```sql
alter table <schema>.<table> enable row level security;
alter table <schema>.<table> force row level security;
create policy org_isolation on <schema>.<table>
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
```

- The `nullif` is load-bearing (D-043). `set_config(..., true)` is transaction-local, so once a connection has set `app.org_id` and the transaction has ended, the setting reverts to the **empty string**, not to unset. A bare `current_setting(...)::uuid` then raises `invalid input syntax for type uuid: ""` on every reused pooled connection — which is every connection in production after its first request. `nullif` makes both the never-set and the reset case resolve to NULL.
- With the setting absent or empty the policy returns **zero rows**. Never write a policy that returns all rows when the setting is missing.
- Policies are generated by `tenantTableSql()` in `packages/db/src/rls.ts`, never hand-written. A policy that differs by one character fails silently: it returns rows rather than throwing, and the wrong rows look like the right ones.

### Database roles

| Role            | Used by                                                                                                                                              | Rights                                                                                                                                                                    |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `erp_owner`     | Migrations and seeds only; the app never connects as it                                                                                              | Owns all objects. **NOSUPERUSER and NOBYPASSRLS** (D-042): a superuser bypasses FORCE RLS, which would make every policy above a no-op for the role that owns the tables. |
| `erp_app`       | The running app                                                                                                                                      | No BYPASSRLS. INSERT/SELECT only on append-only tables (ledger, stock movements, audit, outbox).                                                                          |
| `erp_analytics` | Read-only access across orgs, through a separate pool; since M31 nothing in a brand's ERP uses it, and the mother ERP reads a brand through it (§30) | SELECT only, with policies that allow all orgs                                                                                                                            |

### Access helpers

- `withOrg(ctx, fn)`:
  - opens a transaction on the `erp_app` pool
  - runs `select set_config('app.org_id', $1, true), set_config('app.user_id', $2, true), set_config('app.request_id', $3, true)`
  - then calls `fn(tx)`
  - every tenant query goes through it
- `withAnalytics(fn)`: read-only cross-org access.
- `withSystem(fn)`: owner access, for migrations and seeds only.

### Cross-org by design (the only exceptions)

1. `fraud.phone_signals` and `fraud.provider_checks`: aggregated counts keyed by an HMAC of the normalized phone number. Every org can read them. They contain no order details, names or addresses.
2. The `analytics.daily_org` rollup, read through `erp_analytics` (D-329); the other rollups are single-brand.
3. ~~Super Admin consolidated views (wallet totals, P&L across orgs) through `erp_analytics`.~~ Removed from the brand's ERP by M31 (D-471): each brand runs on its own database, and the mother ERP builds the combined views from each brand's read-only role (§30). Every write is still scoped to exactly one org.
4. `iam` users and memberships: one user can belong to several orgs with different roles.
5. The org list and reference data (districts and thanas) are global.

### Required tests (M01, extended by every later milestone)

- A guard test lists every table in the tenant schemas and fails if any lacks `org_id`, RLS enabled or FORCE RLS.
- In an org A context, neither the ORM nor raw SQL can read or write org B rows.
- With no context set, tenant tables return 0 rows.
- `erp_app` cannot SET ROLE, disable RLS or bypass policies.
- `erp_analytics` cannot write.

---

## 6. Identity, roles and permissions

### Authentication

Authentication uses Better Auth:

- email or phone plus password
- TOTP two-factor authentication
- phone OTP through the SMS adapter, for resellers

Sessions:

- live in httpOnly, Secure, SameSite=Lax cookies
- are scoped to the parent domain, so the console works inside the Chatwoot iframe

2FA is **required** for `super_admin` always, and for the membership roles each brand's security setting names (M40, D-691): `org_admin`, `accounts` and `investor` until a super admin changes it at **Settings → Security** (`GET`/`PUT /v1/security/two-factor-policy`, subject `SecurityPolicy`, which no membership role holds, D-692). The choice is one `org.settings` row (`security.two_factor`); a missing or unreadable row is the default. One reader decides "must this person use two-step": `twoFactorStanding` in `packages/db/src/auth`, which takes every active role the person holds and checks each against **its own brand's** policy (`twoFactorRequirementFor` in `@elysium/domain/iam`), and refuses to read a policy outside that brand's context. The enrolment wall, the scanner's sign-in and device check, the Staff list's `twoFactorRequired` and My account's "Turn off" all ask it. Switching a role on walls its unenrolled people at their next request; switching it off removes nobody's factor. The second-admin rule for resets (D-404) and trust-vote eligibility (two-step on) do not depend on the policy.

It is enforced as an **enrolment wall on the request path**, not by refusing the session (D-051). A privileged user who has not enrolled receives a session, but `mustEnrolTwoFactor()` refuses every route outside `/api/auth` with `403 TWO_FACTOR_ENROLMENT_REQUIRED`, and no request context is built, so a route that forgot its own guard still sees no org. The reason is mechanical: enrolling TOTP runs behind Better Auth's session middleware, so refusing the session would leave an org_admin created by another org_admin with no way in at all. The check reads live rather than caching on the session, so granting a privileged role walls that user on their next request rather than at their next sign-in, and it fails closed on an unknown user id.

Once enrolled, the second factor is enforced by the plugin itself: sign-in returns `twoFactorRedirect` and **no session**, and the session is created only by `verify-totp` or `verify-backup-code`. Ten recovery codes are issued at enrolment, shown exactly once, and each is single use.

**Registration is closed (D-057).** There is no self-service sign-up: this is a staff ERP, and an open sign-up was also the enabling half of an account pre-hijacking attack. An `org_admin` — and only an `org_admin` (D-058) — creates a user through `POST /v1/users`, which returns a one-time invite token. The recipient redeems it to set their own password. An existing identity is reused when a colleague joins a second brand, but never when the row holds credentials and belongs to no org.

**Staff accounts (gaps-users-auth, D-400 to D-409).** An org admin manages the brand's people at `/users`: `GET /v1/users` lists them, `PUT /v1/users/:id/roles` replaces a person's roles and branch scope (every role granted or reshaped names the admin as its granter, D-077), and `POST /v1/users/:id/deactivate` switches a leaver off — their roles here end, their open resets are withdrawn, and their sessions end at once (every session, link and remembered device when this was their last brand). Nobody changes their own access, and only a super admin changes a super admin.

- **A session needs an active account with an active role somewhere** (D-401): Better Auth's `session.create.before` hook refuses anything else with `403 ACCOUNT_INACTIVE`, after the password is checked. Super admins hold no membership and are exempt. This is a refusal of the session, unlike the enrolment wall, because nothing a deactivated account could do with one is legitimate.
- **Password links come only from an admin** (D-402). There is no email adapter (D-212), so `POST /v1/users/:id/password-link` hands the admin a one-time link, minted in the action's own transaction, to pass on: an invite sent again for someone who never set a password (72 hours), or a reset (1 hour) that voids the old password and ends every session at once. A new link voids earlier ones, redeeming one ends sessions again, and the token rides in the URL fragment (`/accept-invite#token=…`, `/reset-password#token=…`), which no browser sends to a server. Better Auth's public `/request-password-reset` path and the phone-number plugin's reset pair are disabled. An admin may ask for 20 resets an hour and a person may be reset 5 times a day, per brand, counted from `iam.credential_resets`.
- **A lost phone** (D-403): `POST /v1/users/:id/two-factor/reset` removes the enrolled factor, ends sessions and forgets remembered devices; the next sign-in meets the enrolment wall again if the role needs one.
- **A reset happens at once** (D-954, replacing D-404): whoever may reset a person's sign-in does it, with no second admin. **Only a super admin resets a super admin, or someone who also works in another brand** (D-405), because a password opens every brand they belong to. A reset raised before D-954 that still waits is replaced by the next one. Every action takes a per-person lock and decides on facts read in its own transaction.
- **No trust votes, no invite lineage** (D-954, replacing D-077, D-410's use and D-654 to D-656): who granted whom is kept on record (`iam.membership_granters`) but decides nothing.
- **Super admins make and remove super admins, at once** (D-954, replacing the votes of D-659, D-666 and D-685 to D-689). Any active super admin with two-step sign-in makes an active admin of the brand a super admin, removes another super admin, or steps down. Nobody is left as no super admin: the last one cannot step down or be removed, and an owner is never removed here. Removal ends super admin power only: an admin role in the brand stays, and the person's sessions end. The flag changes only through `iam.promote_super_admin` and `iam.demote_super_admin` (migration 0170), owner-role functions under one advisory lock that check the rule again.

**My account (M40, D-693 to D-698).** Every signed-in person manages their own sign-in at `/account` (`/v1/account`, `@AuthenticatedOnly`, each statement naming the caller's own id): the name; the password through Better Auth's `/change-password` (optionally ending the other sessions); two-step sign-in — set up through Better Auth's enrolment; then every change with the password and the code the authenticator shows now, never a recovery code: **new recovery codes** (`POST /v1/account/two-factor/recovery-codes`), **set up on a new phone** (`POST /v1/account/two-factor/replace`, then `/replace/confirm` with the new phone's code: the new secret waits ten minutes, encrypted as Better Auth stores one, and replaces the old only when it answers) and **turn off** (`POST /v1/account/two-factor/turn-off`, refused while anything requires it). Better Auth's password-only `/two-factor/disable`, `/get-totp-uri` and `/generate-backup-codes` HTTP paths are closed (`disabledPaths`), and a session whose factor is on cannot check codes through `/verify-totp` or `/verify-backup-code` (a `before` hook), since Better Auth counts no failures there. Wrong codes count toward Better Auth's per-account lockout, and the routes are limited per address and per session. **Devices** lists the person's live sessions with the browser and system from the user agent and the address masked to /24 (IPv6 /48), the raw values never leaving the server; any other device can be signed out, or all of them. `iam.two_factors.enabled_at` (migrations 0140, 0141) is stamped by a trigger when a factor becomes verified or its secret is replaced. On Staff, an admin can **sign a person out everywhere** (`POST /v1/users/:id/sign-out-everywhere`, every session, D-696) and **turn off** two-step for someone nothing requires it of (`POST /v1/users/:id/two-factor/turn-off`, otherwise a reset with the same rules and second admin, D-697). Every change is audited in the brand being worked in.

**Rate limits are per identifier as well as per IP (D-056).** Both buckets are counted on the credential endpoints and either can reject. Per-IP alone is close to useless against a botnet — credential stuffing gets the full allowance per address — and actively harmful in Bangladesh, where most mobile traffic shares a handful of carrier NAT addresses, so one attacker would lock out a whole network. The per-identifier bucket makes attacking one account expensive however many addresses the attacker has; the per-IP bucket stops one address walking a list of accounts. The store is in memory per process until M04 moves it to Valkey.

**Browser origins (D-053, D-054).** The console, portal and POS are served from their own origins and talk to this API cross-origin with cookies. Two consequences are load-bearing rather than incidental:

- Every browser app must sit on the **same registrable domain** as the API. The CSRF double-submit token is a cookie the client reads with script and echoes as a header; cookies are scoped by host and ignore ports, so an app on another registrable domain cannot read it.
- CORS echoes the origin exactly, with `credentials: true`. `*` is rejected by the browser once credentials are involved, and without credentials the session cookie is never sent and every request looks anonymous. The same list serves CORS, CSRF and Better Auth, so "which origins are ours" has one answer.
- That list is **enumerated, never patterned** (D-054): `TRUSTED_ORIGINS` plus one origin per active brand hostname, resolved at boot. A `*.<domain>` wildcard is not equivalent and was rejected — the parent-domain CSRF cookie already lets a sibling host read the token, and CORS is the control that stops it using the token. The hosts under this domain are not all ours: landing sites on Vercel (D-026) and Chatwoot (§16) both live there.

**Branded login (D-035).** The client asked for a separate login per sister org. One identity with several memberships is the right model underneath, so we meet the intent at the surface: when the login route or hostname identifies an org, that org is preselected and the screen carries its branding (§24). Users with one membership never see a switcher; multi-org users still get one after login.

The hostname comes from the **caller**, not from the API's own `Host` header (D-052): the console is served from `<org>.<domain>` while the API answers on `api.<domain>`, so reading our own header would resolve every branded login to an org named "api". The endpoint is unauthenticated by necessity — it runs before anyone has signed in — and returns only what a login page may show: display name, accent, logo. An unknown host falls back to the generic login rather than failing, because a misconfigured DNS record must not mean nobody can sign in.

### Request context

- After login the user picks an active org with the org switcher, unless the login route already identified one (D-035). The choice is stored **on the session row**, not in a client-readable cookie: a client-controlled org id would make every RLS policy in the system advisory. The switch endpoint re-checks membership rather than trusting the request, and answers the same error whether the org does not exist or the user simply has no membership in it, so it cannot be used as a membership oracle.
- Nothing on the request path connects as `erp_owner` (D-059). The global `iam` tables are reached with `withGlobal()`, which is `erp_app` with no org chosen; `withSystem()` is for migrations, seeds and the guard.
- The context is rebuilt from the session on **every** request rather than cached. A session outlives a membership change, and this is the only place that notices: a revoked membership stops being honoured on the next request.
- Every request resolves `membership(user, org)` into roles plus branch scope. Empty branch scope means the whole org, not "no branches".
- Listing the orgs a user may enter happens **before** any org is chosen, which is why `iam.memberships` carries a second, SELECT-only policy scoped to `app.user_id` (D-050). It is the §5 exception 4 identity carve-out and nothing wider: a user reads their own memberships across orgs and nobody else's.
- Membership roles: `super_admin` (global), `org_admin`, `sales`, `accounts`, `marketing`, `hr`, `branch_manager`, `warehouse`, `reseller`, `investor`.

### Authorization

- CASL abilities come from one declarative matrix in `packages/contracts/src/permissions/`.
- The server enforces them with a guard plus `serializeFor(ability, subject, data)`, which removes any field the ability can't read.
- The UI uses the same definitions only to hide controls.
- Scope qualifiers:
  - `own`: `created_by` or `assigned_to` is the user
  - `branch`: `branch_id` is within the user's branch scope
  - `org`: the whole active org
- **Row scope is mandatory (D-061).** The guard can only answer "may this caller act on _some_ row of this subject". It therefore hands the caller's scope filter (`scopeFilterFor`, unioned across roles) to the handler, which applies it with `scopeWhere(request, columns)` for a query or `assertInScope(request, row)` for one row. `ScopeInterceptor` refuses to send a scoped caller's response if the handler applied neither — including for a `create`, whose handler asserts the row it inserts. Branch scope is per membership role, never merged across roles (D-075). Every module maps its table's `created_by` / `assigned_to` / `branch_id` columns once and passes them in.
- **Route coverage (D-070).** Every route declares `@RequireAbility`, `@AuthenticatedOnly` or `@Public` (never two that contradict), and every non-public route is listed in `route-matrix.manifest.ts` with a fixture in the generated route-matrix suite. `check-route-matrix` fails the build otherwise.

### Protected fields

- **COST fields** are readable only with `read:cost` (super_admin, org_admin, accounts):
  - `unit_cost_poisha`, `wac_poisha`, `cogs_poisha`, `gross_profit_poisha`, `stock_value_poisha`
  - supply line prices
  - supplier balances
- **Reseller-visible catalog fields** (nothing else): SKU id, SKU code, product name, images, attributes, `reseller_price_poisha`, `available_qty`.
- **Investors** only ever see rows where `investor_id` is their own.

### Permission matrix

This summary is authoritative until M02b writes the code matrix. After that, the code is authoritative and any change needs a decision row.

| Capability                         | super_admin | org_admin      | sales                                        | accounts                    | marketing    | hr      | branch_manager                 | warehouse           | reseller            | investor |
| ---------------------------------- | ----------- | -------------- | -------------------------------------------- | --------------------------- | ------------ | ------- | ------------------------------ | ------------------- | ------------------- | -------- |
| Catalog read (no cost)             | all         | org            | org                                          | org                         | org          | —       | org                            | org                 | limited fields      | —        |
| Catalog write, prices              | all         | org            | —                                            | —                           | —            | —       | —                              | —                   | —                   | —        |
| Cost, WAC, stock value, margins    | all         | org            | —                                            | org                         | —            | —       | —                              | —                   | —                   | —        |
| Stock availability                 | all         | org            | org                                          | org                         | org          | —       | org                            | org                 | Beownz only         | —        |
| Stock adjust / transfer / count    | all         | org + approve  | —                                            | read                        | —            | —       | request (branch)               | request             | —                   | —        |
| Supply entries, suppliers          | all         | org            | —                                            | org                         | —            | —       | —                              | qty-only drafts     | —                   | —        |
| Orders                             | all         | org            | read org (D-725); act own + unassigned queue | read                        | read         | —       | branch                         | pack, ship, returns | own (portal)        | —        |
| Customers, buyer history           | all         | org            | customers of own orders                      | read                        | org          | —       | branch                         | —                   | own end customers   | —        |
| Buyer list export                  | all         | org            | —                                            | —                           | org          | —       | —                              | —                   | —                   | —        |
| Fraud trust badge and reasons      | all         | org            | yes                                          | read                        | —            | —       | branch                         | —                   | badge on own orders | —        |
| Fraud block override               | all         | org            | —                                            | —                           | —            | —       | —                              | —                   | —                   | —        |
| Wallets, cash entries, petty cash  | all         | org            | —                                            | org                         | —            | —       | own branch wallets             | —                   | —                   | —        |
| Ledger reports, P&L, balance sheet | all         | org            | —                                            | org                         | —            | —       | branch P&L without cost detail | —                   | —                   | —        |
| Period close, reopen request       | all         | org            | —                                            | org                         | —            | —       | —                              | —                   | —                   | —        |
| Courier settlements                | all         | org            | —                                            | org                         | —            | —       | —                              | —                   | —                   | —        |
| Campaigns, ad spend, leads         | all         | org            | —                                            | spend entry                 | org          | —       | —                              | —                   | —                   | —        |
| Landing pages, promo codes         | all         | org            | apply codes                                  | —                           | org          | —       | apply at POS                   | —                   | —                   | —        |
| Employees, attendance, payroll     | all         | org            | own                                          | payroll posting and payment | own          | org     | branch staff                   | own                 | —                   | —        |
| Targets and bonus rules            | all         | org            | own progress                                 | —                           | own progress | org     | branch progress                | —                   | —                   | —        |
| Reseller admin, payouts            | all         | Beownz org     | —                                            | Beownz org                  | —            | —       | —                              | —                   | own                 | —        |
| Investors                          | all         | org (read)     | —                                            | org                         | —            | —       | —                              | —                   | —                   | own      |
| Company loans                      | all         | org            | —                                            | org                         | —            | —       | —                              | —                   | —                   | —        |
| Approvals (as checker)             | all         | org            | —                                            | payments                    | —            | payroll | branch items under threshold   | —                   | —                   | —        |
| Org dashboard (analytics)          | all         | org            | —                                            | —                           | —            | —       | —                              | —                   | —                   | —        |
| Users, roles, settings             | all         | org            | —                                            | —                           | —            | —       | —                              | —                   | —                   | —        |
| Website (M33, D-508)               | all         | org            | read                                         | —                           | org          | —       | —                              | —                   | —                   | —        |
| Branch name, switch off (M39a)     | all         | org            | —                                            | —                           | —            | —       | —                              | —                   | —                   | —        |
| Inbox conversations (M42, D-736)   | all         | org + reassign | org                                          | —                           | —            | —       | —                              | —                   | —                   | —        |
| Inbox channels and Meta secrets    | all         | org            | —                                            | —                           | —            | —       | —                              | —                   | —                   | —        |
| Own presence at the desk (M41)     | all         | own            | own                                          | —                           | own          | —       | own                            | own                 | —                   | —        |
| Order workflow, team board (M41)   | all         | org            | —                                            | —                           | —            | —       | read (branch, D-726)           | —                   | —                   | —        |

M39a (D-621, D-630 to D-633): deleting a row nothing uses is the org admin's alone (`delete
Catalog`, `Supply`, `LandingPage`, `Campaign`); the website's own rows keep D-508's `delete
Storefront` (org_admin and marketing). Archiving and restoring are the row's `update`. The
`Branch` subject is new.

### Approvals

Each org configures its own thresholds. These actions go through approvals:

- wallet adjustments, including a cash out by anyone whose wallet reach is narrower than the brand (D-362)
- stock write-offs and gains
- supplier payments above the threshold
- courier settlement posting
- daily closing variances
- back-dated entries
- payroll runs and bonuses
- reseller payout batches
- investor withdrawals and distributions
- company loan repayments above the threshold (M26, D-298)
- fraud block overrides
- reopening a closed period (super_admin only)

**The permission is the rule (D-954).** Anyone whose role may decide a type decides it, within their scope, the person who raised it included; there is no "somebody else must" rule anywhere (approvals, advances, loans, staff loans, payout details, investor withdrawals, bonus rules, the till's review items). A trigger freezes a decided request's terms and decision and records the signed-in person as the decider.

Separation of duties outside the approvals table (M30): an employee's payout details, linked login and leaving date are payroll's to change, not a branch manager's (D-363); a branch-scoped caller records no transfer charge (D-362); the order desk has no discount ceiling: whoever may work an order prices it (D-1033, replacing D-364); and a short collection a person types, at the desk or on a parcel, needs a reason and stays within a ceiling of its own (D-365).

How thresholds behave (D-062, D-065, D-068):

- Only `org_admin` sets a threshold (`PUT /v1/approvals/thresholds`, subject `ApprovalThreshold`). Lowering one applies at once; raising one, or setting the first, is a `threshold_change` request an org admin approves (D-073). Each request records the threshold in force when it was raised.
- **Under** the threshold, a request is recorded `auto_approved`: audited, both events emitted, no checker. **At or above** it, with no threshold configured, it is `pending`. Amounts are compared by magnitude.
- A payment a person types is compared together with what the same person already moved under the same rule that business day without a checker: a supplier payment with their earlier payments to that supplier, petty cash and a branch cash out with their earlier ones, under a per-person lock (D-415). A request the owning module has decided to hold is raised with `holdForChecker` and is pending whatever the thresholds say by then (D-418).
- Never auto-approved, whatever the threshold (D-071): reopening a period, bonus rules, threshold changes and back-dated entries (sign-in resets no longer go through approvals, D-954). The database refuses a threshold for them and an auto-approved row of them. A request's terms are fixed from the moment it is raised.
- Who may raise is per type (`REQUESTER_TYPES`, D-072). A type whose amount the owning module derives (stock write-offs and gains, settlements, closing variances, payroll, payout batches) is always held when its amount was typed by a person.
- Who may check is per type (`CHECKER_TYPES`): accounts decides payments, hr decides payroll and bonuses, branch_manager decides branch items (stock write-offs and gains, closing variances), org_admin decides everything except reopening a period, which only super_admin decides.
- A branch manager is a branch-tier checker: only branch items (never auto-approved, D-076) whose amount the owning module derived, carrying a `branch_id` in the branch manager membership's own scope (D-075), and only under both the captured and the current threshold for the type.
- A requester's type rights and branch scope come from the same role: a type may be raised only for the branches of the roles allowed to raise it.
- An executor acts on `amount_poisha` and nothing else; a payload may not carry its own amount (D-078).
- A WAC-valued amount (stock write-off or gain) is withheld from roles without `read:cost` (D-074).

---

## 7. Money and the ledger

### Money

- Columns are `bigint`, named `*_poisha`. TypeScript uses `Poisha`, a branded `bigint` built only through `poisha()`, which refuses fractions and anything beyond ±9e15 (D-079).
- `packages/domain/src/money` provides:
  - `add`, `sub`, `sum`
  - `mulQty`
  - `percentOf(amount, basisPoints)`, rounding half away from zero to whole poisha
  - `allocate(total, weights)`, largest-remainder, so the parts always sum exactly
  - `parseTaka` (lakh/crore grouping, ৳, Bangla digits; at most two decimals) and `parsePoisha`
- `toFixed` and `parseFloat` are lint errors outside this module (`elysium/no-float-money`, D-090).
- Formatting lives in `packages/i18n`: ৳ with lakh/crore grouping, e.g. `৳1,23,456.78`.
- Currency is BDT only (D-028).

### Chart of accounts

Each org gets a chart seeded from a template in `packages/db/src/seed/coa-template.ts` (D-084): 41 system accounts (M14a added `3350 Opening balance equity`, D-213) with stable codes (1xxx assets, 2xxx liabilities, 3xxx equity, 4xxx income, 5xxx expenses) plus hand cash `1010-<branch code>` for every branch. Accounts have stable `code`s and `subtype`s. Orgs can add accounts but can't delete any (`erp_app` holds no DELETE), and an account can be renamed or deactivated but never change its class, subtype, branch or party type. Subtypes marked as party subtypes below require a party of that type on every line, and a branch-level account requires its branch on every line.

System subtypes:

| Class       | Subtypes                                                                                                                                                                                                                                                                                                                                                                           |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Assets      | `wallet_cash` (per branch)<br>`wallet_bank`<br>`wallet_bkash`<br>`wallet_mfs_other` (optional, e.g. Nagad)<br>`courier_receivable` (party: courier)<br>`inventory`<br>`goods_in_transit`<br>`supplier_advance` (party: supplier)<br>`employee_loan_receivable` (party: employee)<br>`other_receivable`                                                                             |
| Liabilities | `supplier_payable` (party: supplier)<br>`reseller_payable` (party: reseller)<br>`salary_payable`<br>`investor_payable` (party: investor)<br>`loan_payable` (party: lender)<br>`customer_advance`<br>`other_payable`                                                                                                                                                                |
| Equity      | `owner_capital`<br>`investor_capital` (party: investor)<br>`retained_earnings`<br>`opening_equity` (M14a, D-213)<br>`profit_distribution`                                                                                                                                                                                                                                          |
| Income      | `sales_revenue`<br>`sales_discounts` (contra-revenue)<br>`delivery_charge_income`<br>`other_income`<br>`inventory_adjustment_gain`                                                                                                                                                                                                                                                 |
| Expenses    | `cogs`<br>`courier_charges`<br>`return_charges`<br>`ad_spend`<br>`salary_expense`<br>`bonus_expense`<br>`interest_expense`<br>`inventory_writeoff`<br>`purchase_price_variance`<br>`cash_over_short`<br>`bank_charges`<br>`operating_expense`: the operating categories (rent, utilities, packaging, transport, misc) as one account each, used by petty cash and cash out (D-084) |

### Journal model

- `ledger.journals`:
  - `id, org_id, business_date, source_type, source_id, idempotency_key`
  - `memo, reverses_journal_id, content_hash, created_by, created_txid, created_at`
  - unique `(org_id, idempotency_key)`; unique `(org_id, reverses_journal_id)` so a journal is reversed at most once
- `ledger.journal_lines`:
  - `id, journal_id, org_id, line_no, account_id, branch_id`
  - `party_type, party_id`
  - `debit_poisha >= 0, credit_poisha >= 0`, with a CHECK that exactly one of them is > 0
  - `memo`
- The database enforces (migration 0014, D-080):
  - A deferred constraint trigger: each journal has ≥ 2 lines and total debits equal total credits.
  - No UPDATE or DELETE for `erp_app`, via REVOKE plus a trigger that raises for every role.
  - Lines are added only by the transaction that created their journal (`created_txid`), so a posted journal cannot grow a balanced pair of lines later; each line must match its account's party type, branch and active flag.
  - A period-lock trigger: a journal dated in or before any closed month is rejected (D-093), under a per-org advisory lock that posts take shared and closes and reopens take exclusively. Posting requires READ COMMITTED.
  - Approval rows are born pending with database-stamped times, and a reopen rests only on an approval decided by an acting platform super admin (migration 0015, D-094).
- `ledger.post(tx, draft)` is the only writer.
  - Drafts come from pure posting-rule functions in `packages/domain/src/posting/`, one file per business event.
  - Posting an existing idempotency key returns the existing journal and writes nothing. The same key with different content is refused with `IDEMPOTENCY_CONFLICT` (`content_hash`, D-082).
  - Other modules post through `LedgerApi` (`apps/server/src/modules/ledger/ledger.api.ts`). No HTTP route posts or reverses an arbitrary journal (D-088).
  - Key format: `<source_type>:<source_id>:<event>`, e.g. `order:<uuid>:delivered`.
- Reversals create a new journal with `reverses_journal_id` set.

### Posting rules (canonical)

W = the wallet account used.

| Business event                                                                   | Journal                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Supply received (Σ line qty × that line's unit cost; M39b: each variant its own) | Dr Inventory / Cr Supplier payable (supplier)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Supplier advance paid                                                            | Dr Supplier advance / Cr W                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Advance applied to a supply                                                      | Dr Supplier payable / Cr Supplier advance                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Supplier paid                                                                    | Dr Supplier payable / Cr W                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Supplier return                                                                  | Dr Supplier payable (qty × original unit cost)<br>Cr Inventory (qty × current WAC)<br>Dr or Cr Purchase price variance (the difference)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Order handed to courier                                                          | Dr Goods in transit / Cr Inventory (qty × WAC at handover; this value is recorded on the movement)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Delivered (full)                                                                 | Dr Courier receivable (COD collected) + Dr Customer advance (if an advance was taken)<br>Cr Sales revenue (net item value) + Cr Delivery charge income<br>and Dr COGS / Cr Goods in transit<br>A delivery that earned nothing (D-1035): the cost pair alone; nothing at all posts no journal                                                                                                                                                                                                                                                                                                                                      |
| Partially delivered                                                              | Delivered lines post as above. Any difference between the courier-reported collection and the computed value posts to Sales discounts, with a reason. Undelivered lines follow the return path. A courier's partial names no pieces, so it is booked as every piece kept and the collection short (`deliveredLinesFor`). Since M58 a courier's partial books nothing while the brand reviews outcomes: the outcome review books the truth (D-1037).                                                                                                                                                                               |
| Return received (sellable or damaged)                                            | Dr Inventory / Cr Goods in transit (at dispatch value), for the pieces still with the courier. Damaged units go to the `damaged` location; writing them off is a separate step that needs approval. Received only at the return station (D-1027).                                                                                                                                                                                                                                                                                                                                                                                 |
| Pieces of a partial delivery came back (D-1028)                                  | Dr Sales revenue (net value before − after, `partialReturnAmounts`) / Cr Sales discounts (the same, less any advance released) + Cr Other payables (advance paid for those pieces: owed to the buyer, D-1029)<br>and Dr Inventory / Cr COGS (the pieces at dispatch value). `order:<id>:partial_returned`.                                                                                                                                                                                                                                                                                                                        |
| Paid return (M58, D-1040)                                                        | Dr Courier receivable (the courier) / Cr Delivery charge income: every piece back, the buyer paid (part of) the delivery charge. `order:<id>:paid_return`. What the courier owes is a collection adjustment.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Outcome review of a booked order (M58, D-1041)                                   | The order's live delivery bookings reversed (the ledger's reversals), then one journal `order:<id>:reviewed_<n>`: the kept pieces' delivery as above (the charge paid is delivery income, D-1039) or the paid return's pair; pieces already back that a reversed take-back restocked, Dr Inventory / Cr Goods in transit; on a received parcel, pieces neither kept nor back, Dr Other receivables / Cr Goods in transit.                                                                                                                                                                                                         |
| Pieces not in a returned parcel (D-1030)                                         | Dr Other receivables (courier claim) / Cr Goods in transit (at dispatch value), on a short receipt. `order:<id>:return_short`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Customer return received (M59, D-1054, D-1060)                                   | Dr Sales revenue (N: the pieces' value as their delivery booked it, `receiveTakeback`) / Cr Customer advance (N − S − C: owed to the buyer as credit, D-1055) + Cr Delivery charge income (C: the return charge the buyer bears, never above N − S) + Cr Sales discounts (S: the pieces' share of a short collection, Dr for an over-collection)<br>and Dr Inventory / Cr COGS (the pieces at dispatch value). Nothing posts when the agent opens the take-back. `order_takeback:<id>:received`.                                                                                                                                  |
| Buyer credit refunded (M59, D-1055)                                              | Dr Customer advance / Cr W, when accounts pays a refund of a buyer's credit. Credit spent on a later order posts nothing of its own: it is that order's advance, applied by its delivery journal. `buyer_refund:<id>:paid`.                                                                                                                                                                                                                                                                                                                                                                                                       |
| Exchange swapped (M59, D-1056)                                                   | In the exchange order's (B's) delivery transaction, before B's own delivery journal: Dr Sales revenue (N: the old pieces' value as the original's delivery booked it) / Cr Sales discounts (N − P, their share of a short collection, signed) + Cr Customer advance (P: the credit fixed when the exchange opened)<br>and Dr Goods in transit / Cr COGS (the old pieces at dispatch value: with B's rider). B's delivery spends the credit as its advance; what it does not use (the leftover) is recorded on the take-back and given at the receipt below. B cancelled or returned posts nothing. `order_takeback:<id>:swapped`. |
| Exchange's old pieces received (M59, D-1057)                                     | Dr Inventory (the pieces that came back) + Dr Other receivables (a courier claim for any that did not, D-1030) / Cr Goods in transit (at dispatch value). The leftover becomes the buyer's credit, or a refund request, now (D-1068). `order_takeback:<id>:received`.                                                                                                                                                                                                                                                                                                                                                             |
| Exchange attached (D-1070)                                                       | An order sent as an exchange before M59 (B), delivered already, attached to the order it exchanged: the swap above, then Dr Customer advance / Cr Sales revenue (U: the part of B's order discount that was the exchange's credit, now B's advance; B's delivery booked its sale net of U and applied no advance). A B on its way posts nothing when attached: its delivery swaps. `order_takeback:<id>:attached`.                                                                                                                                                                                                                |
| Courier charges (from settlement)                                                | Dr Courier charges and Dr Return charges / Cr Courier receivable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| COD settlement received                                                          | Dr W (bank or bKash) / Cr Courier receivable (net)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Advance received before delivery                                                 | Dr W / Cr Customer advance, when accounts **verifies** the claim an agent recorded; a claim alone posts nothing (D-230)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Advance at the order's ending                                                    | Kept (per org policy, at most the delivery charge): Dr Customer advance / Cr Other income. Owed back: stays in Customer advance until the refund is paid, then Dr Customer advance / Cr W (D-232)                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Advance verification undone                                                      | The reversal of its received journal, and the COD restored; only before the parcel moves (D-236)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| POS sale                                                                         | Dr W (branch) / Cr Sales revenue, and Dr COGS / Cr Inventory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| POS return (D-169)                                                               | Dr Sales revenue / Cr W (the tender refunded), and Dr Inventory / Cr COGS at the unit cost the sale recorded. An exchange is a return and a new sale, two journals. Taken only at the branch that made the sale.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Cash in (category)                                                               | Dr W / Cr income account                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Cash out / petty cash (category)                                                 | Dr expense account / Cr W (receipt required)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Wallet transfer                                                                  | Dr W2 (+ Dr Bank charges) / Cr W1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Daily closing variance                                                           | Dr or Cr Cash over/short against W (approval required)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Ad spend recorded                                                                | Dr Ad spend / Cr W or Cr Other payable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Payroll posted                                                                   | Dr Salary expense + Dr Bonus expense<br>Cr Salary payable + Cr Employee loan receivable (deductions)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Salary paid                                                                      | Dr Salary payable / Cr W                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Employee loan disbursed                                                          | Dr Employee loan receivable / Cr W                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Reseller order delivered                                                         | Dr Courier receivable (Σ customer selling price + delivery charge)<br>Cr Sales revenue (Σ reseller price + slab charge)<br>Cr Delivery charge income<br>Cr Reseller payable (reseller income)<br>and Dr COGS / Cr Goods in transit                                                                                                                                                                                                                                                                                                                                                                                                |
| Reseller order returned                                                          | No income accrues. Any return fee is charged to the reseller per policy (D-016): Dr Reseller payable / Cr Other income.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Reseller payout                                                                  | Dr Reseller payable / Cr W                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Investor capital received                                                        | Dr W / Cr Investor capital (investor)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Profit distribution declared                                                     | Dr Profit distribution / Cr Investor payable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Distribution or withdrawal paid                                                  | Dr Investor payable (or Investor capital) / Cr W                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Company loan received                                                            | Dr W / Cr Loan payable (lender)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Loan instalment paid                                                             | Dr Loan payable (principal) + Dr Interest expense / Cr W, one whole instalment, keyed per instalment; interest expensed when paid (D-295, D-297)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Stock write-off / count loss                                                     | Dr Inventory write-off / Cr Inventory (approval required)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Stock gain                                                                       | Dr Inventory / Cr Inventory adjustment gain (approval required)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Opening count correction (D-955)                                                 | Loss: Dr Opening balance equity / Cr Inventory; found: Dr Inventory / Cr Opening balance equity. Only while the opening stock window is open. A posted write-off moved here is reversed and re-posted.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Stock in hand at the start (M38a)                                                | Dr Inventory / Cr Opening balance equity (Σ qty × cost per piece), one journal per entry keyed `stock_in_hand:<entry>:posted`, only while the brand's opening stock window is open (D-602)                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Stock in hand reversed (M38a)                                                    | The ledger's reversal of the entry's journal (Dr Opening balance equity / Cr Inventory), after an approved `stock_in_hand_reversal`, while the window is open, only while each SKU still averages to the entry's cost (D-602)                                                                                                                                                                                                                                                                                                                                                                                                     |
| Website payment (SSLCommerz)                                                     | The same posting as a verified advance: Dr SSLCommerz clearing (`1120`, `wallet_mfs_other`) / Cr Customer advance, when the Order Validation API confirms the exact amount; recorded by `storefront:checkout`, decided by `gateway:sslcommerz`. Accounts moves the clearing balance to the bank with a wallet transfer when SSLCommerz settles (D-526)                                                                                                                                                                                                                                                                            |

Accounting policies:

- Revenue is recognized **on delivery** (D-003).
- Sales are recorded net of discounts. The discount amount is kept on the order for reporting.

### Reports

All reports filter by org, branch and a range of business dates. They apply the caller's row scope to each line's `branch_id`, and a caller without `read:cost` gets no rows for cost-bearing subtypes (inventory, goods in transit, supplier advance and payable, COGS, write-off, price variance, adjustment gain) and no supplier balances, with `costWithheld: true` (D-085). M03 serves the account ledger, trial balance, party balances, day book, wallet balances and cash book per wallet (`/v1/ledger/*`):

- day book
- cash book per wallet
- wallet balances (the consolidated view across brands moved to the mother ERP with M31, D-471)
- account ledger
- party statements: supplier, courier, reseller, investor, employee, lender
- receivable and payable aging (0–7, 8–30, 31–60, 60+ days), by open item: a settlement clears the oldest amount still open, and money paid ahead is shown apart, never aged (D-193)
- trial balance
- P&L by org and by branch (consolidated across brands: the mother ERP, §30)
- balance sheet
- stock valuation (cost roles only)
- COD reconciliation: delivered vs settled vs outstanding, by courier

### Opening balances (M14a)

A brand that has traded for years opens its books here once, before go-live (D-213 to D-223):

- Six importers, each a dry run and an all-or-nothing commit: SKUs and customers apply on commit; opening stock, supplier dues and advances, wallet balances and courier COD in transit are **staged** in `migration.batches` (D-215).
- One posting writes every staged file's `opening_balance` movements and **one** journal dated the evening before go-live (today or yesterday, D-221): assets debited, liabilities credited, the difference to `3350 Opening balance equity` (D-213). Its key is the org's, so a brand opens once; balance files close afterwards.
- A SKU opens at one cost (D-216), so the journal's inventory line equals the inventory module's valuation to the poisha.
- The reconciliation puts imported, journal and module figures side by side per line (D-222); the accountant's sign-off is recorded once, only when every line agrees.
- Run by the implementation team through `pnpm migration` and `pnpm demo:org` (D-214), not a screen. The training org (`is_training`) is seeded from anonymised files through the same importers and is left out of consolidated reads (D-223).
- A brand that starts fresh instead (D-561) counts its stock in through **stock in hand** (§8, D-602): one journal per entry against the same `3350 Opening balance equity`, never M14a's one opening journal.

### Periods and dates

- Periods close monthly. `org_admin` or `accounts` closes them (`update LedgerPeriod`, D-083), once the month has ended in Asia/Dhaka; reopening needs super_admin approval.
  - A `ledger.periods` row appears when a month is first closed; a month without one is open.
  - Closing a month locks every date before it; reopening is latest-first, one month at a time (D-093).
  - Reopening is a `period_reopen` approval request, raised only through `POST /v1/ledger/periods/reopen`. Its approval reopens the period in the same transaction, through the executor the ledger registers with the approvals module. The database refuses closed → open unless an approved `period_reopen` for that period, raised and decided after the close, is named (D-081).
- `business_date = (occurred_at at time zone 'Asia/Dhaka')::date`, computed in the domain layer.
- Back-dating is allowed only into open periods. Anything earlier than yesterday needs approval (configurable).

---

## 8. Inventory and costing

### Tables

- `org.locations`: `org_id, branch_id, kind` (`warehouse | showroom | damaged | in_transit`), name. Lives in the `org` schema, not `inventory`: a location is a fact about an org's physical footprint that inventory then uses (D-046).
- `inventory.stock_levels`:
  - `(org_id, sku_id, location_id)` is the primary key
  - columns `on_hand, reserved`
  - CHECKs: `on_hand >= 0`, `reserved >= 0`, `reserved <= on_hand`
- `inventory.stock_movements` (append-only):
  - `qty_delta`, `unit_cost_poisha` (cost role only), `ref_type`, `ref_id`, `created_by`
  - `kind` is one of: `opening_balance, supply_receipt, supplier_return, dispatch, customer_return, pos_sale, pos_return, transfer_out, transfer_in, adjustment_gain, adjustment_loss, count_correction`
- `inventory.sku_costs`: `(org_id, sku_id)`, `wac_poisha`, `qty_basis`.
- `inventory.reservations`:
  - `org_id, sku_id, location_id, qty`
  - `ref_type, ref_id`
  - `status`: `active | consumed | released`
- `inventory.opening_stock_windows` (M38a): one row per brand, `status open | closed`, who closed it and when, the approval that reopened it last; no row means open (D-602).
- `inventory.stock_in_hand_entries` and `…_lines` (M38a): a location and its lines (SKU, qty, `unit_cost_poisha`, null on a draft); `draft | posted | reversed`, the journal once posted, the ledger's reversal of it and the approval once reversed; the id is the client's key (D-602).
- `inventory.count_scans` (M38a, append-only): one row per scan on a count, keyed by the scanning device (D-606).

### Rules

- Every movement updates `stock_levels` in the same transaction. A nightly job recomputes levels from movements and alerts on any drift.
- Reserve with one conditional statement. Zero rows updated means `STOCK_INSUFFICIENT`. Never SELECT and then UPDATE.

```sql
update inventory.stock_levels set reserved = reserved + $qty
where org_id = $org and sku_id = $sku and location_id = $loc and on_hand - reserved >= $qty;
```

- Fulfilment location:
  - orders use the org's default fulfilment location, which can be overridden per order
  - POS uses its branch location
  - reseller orders use the Beownz location
- **WAC:**
  - On a supply receipt: `new_wac = round((qty_basis × wac + q × unit_cost) / (qty_basis + q))`, where `qty_basis` is the org-wide on-hand before the receipt (treat negative as 0).
  - Customer returns re-enter at the cost they were dispatched at and blend into WAC the same way.
  - Transfers don't change WAC.
- **Supplier return:** stock leaves at the current WAC, and the supplier is credited at the original line cost. The difference goes to purchase price variance.
- **Adjustments and counts:**
  - A count session freezes a snapshot and staff enter counted quantities.
  - The variance becomes adjustment movements, which need approval.
- **Transfers** are two steps: `transfer_out` to the `in_transit` location, then `transfer_in` at the destination. A brand's first transfer creates its org-level `IN-TRANSIT` location when it has none (D-428).
- **Stock already in hand** (M38a, D-602): while the brand's **opening stock window** is open (a new brand starts open), stock it already holds is entered per location at a cost per piece (> 0): `opening_balance` movements at that cost, blended into WAC exactly as a receipt, and one journal per entry, Dr Inventory / Cr Opening balance equity. Warehouse saves quantity-only drafts; `read:cost` prices and posts (D-005's split). An org admin closes the window once everything is counted in (audited); from then on it is refused (`OPENING_STOCK_CLOSED`, by the service, by `InventoryApi` for stock in hand and M14a's opening, and by triggers), and reopening is an `opening_stock_reopen` approval, for that close, a second admin decides (D-608). A brand that had already opened its books or moved stock when M38a arrived starts closed (migration 0114). Posting a draft repeats the pieces and location its poster read (`STOCK_IN_HAND_CHANGED` otherwise). A posted entry made by mistake is reversed while the window is open by an approved `stock_in_hand_reversal`: the same pieces out at the entry's cost (`adjustment_loss`) and the ledger's reversal of its journal, refused once a SKU averages to another cost, when an exact reversal is no longer possible; the window does not close while a reversal waits (D-602).
- **A new product's first stock** is either stock in hand (while the window is open) or a supply receipt (supplier, cost per piece), from the new-product form or the product page (D-421, D-601). After the window closes, stock arrives only from suppliers, transfers, returns and approved adjustments.
- **Low stock:** each SKU has a reorder level per location. Crossing it emits `stock.low`.
- **The detailed stock view** (D-1076, Stock → Detailed view, `/stock/explore`,
  `GET /v1/inventory/stock/explore`, `read Stock`): the same stock counted any way round by the pure
  `exploreStock` (`@elysium/domain/inventory`).
  - **Grouped by** category (a tree; a category holds everything below it), product, variant, location
    or any attribute the brand uses (size, colour); **split across** the locations or an attribute's
    values; **narrowed by** category, location, attribute value, words, and how it stands (in stock,
    low, out, running out within 14 days, not selling).
  - **On hand** counts every location, so the total agrees with the valuation and account 1300;
    **available** is warehouses and showrooms less what orders hold. An archived or draft variant
    counts only while pieces of it are held. Sold is dispatches and till sales, came back is customer
    and till returns, over 7, 30 or 90 days; **days left** is what is available at the pace it went,
    less what came back to a place it can be sold from (a piece back damaged is gone). A damaged or
    in-transit location is never "out".
  - It is read-only and stores nothing. Catalog facts come through `CATALOG_API`. The value at cost
    goes through `serializeFor()`; a role without `read:cost` gets neither the figure nor an order
    sorted by it. A caller who is only a partner (`isPartnerOnly`: a reseller) is refused: the view
    carries the brand's own price and pace (§13).
- **Worked WAC example (use it in tests):**
  - Starting position: on-hand 10 @ ৳500.00 (50,000 poisha).
  - Receive 30 @ ৳540.00.
  - New WAC = (10×50000 + 30×54000) / 40 = 53,000 poisha (৳530.00).
  - Dispatch 5 at 53,000.
  - A supplier return of 3 from the second lot credits the supplier 3×54,000 and removes inventory at 3×53,000. The 3,000-poisha difference goes to purchase price variance (credit).

### Variant prices and buying prices (M39b)

D-635 to D-646. The selling side lives in the catalog, purchase cost in supply and inventory
(invariant 5), and the two meet only on a screen that may show both.

- **Selling price and regular price** (`catalog.skus`): `price_poisha` is what the variant sells
  for; `compare_at_poisha` (nullable, D-640) is a regular ("was") price the website strikes
  through, a selling-side figure, so the catalog may hold it. A CHECK keeps it above the price
  (`skus_compare_at_above_price`). Migration 0121 widens the price-history trigger to it: a row
  whenever either changes (`compare_at_from_poisha`, `compare_at_to_poisha`), with the reason
  the request gave. `PUT /v1/catalog/prices` reprices up to 500 variants (price, regular price
  or both) in one transaction with one reason; the regular price is checked against the price
  it will sit beside, under a row lock (`CATALOG_PRICE_INVALID` names the SKU).
- **Prices at creation** (D-635): `POST /v1/catalog/products` takes a regular price for the
  product and, per variant (`variantPrices`, D-422), a price and regular price. The console
  fills them by size and by colour (row > size > colour > main price), by chosen rows, and by
  copying a row down; the arithmetic is `@elysium/domain/pricing`, shared with the server.
- **Bulk changes** (D-636): `planBulkPrices` (set, add or subtract an amount, raise or lower by
  basis points, round to a step, half away from zero through `divideRounded`) previews a change
  on chosen variants and refuses a result of zero or less, or one that leaves a regular price at
  or under the price. The console saves the preview in one `PUT /v1/catalog/prices`.
  `GET /v1/catalog/products/:id/price-history` is the product's one history.
- **Variants added later** (D-639): `POST /v1/catalog/products/:id/variants` codes new variants
  in the axis order the product's existing codes use (read back from a code by
  `axisOrderFromCode`), whatever order the request lists the axes in. A new variant's price is
  the request's, else the same size's in the product's active variants (the price most of them
  carry), else the request's main price, else the price most active variants carry: never the
  cheapest and never an archived variant's (`newVariantPrice`). The answer lists the variants
  that no longer match (`orphanedSkus`) for the console to offer to archive.
  `PATCH /v1/catalog/skus` (served by inventory, like the scan lookup) archives or restores up to
  500 variants together and refuses while orders hold pieces of any of them
  (`CATALOG_SKU_HELD`, the stock rows locked for the check).
- **Buying price per variant on every receipt** (D-637): a supply receipt and stock in hand
  already posted each line at its own cost; the receive dialog, Supply → Entries and the
  new-product form (supplier or in hand) now send one per variant, so each variant's WAC moves by
  its own figure. Nothing else changed in the WAC rule above.
- **Standard buying price** (D-638): `supply.sku_purchase_prices` (per SKU, optionally per
  supplier; unique per SKU and supplier, "any supplier" being null; RLS; composite keys that
  cascade from a deleted SKU or supplier). It only **prefills** a receipt line: the supplier's
  standard, else any supplier's, else the last price the variant was bought at
  (`InventoryApi.lastReceiptCosts`: the newest costed supply receipt or opening / in-hand
  movement), else blank (`prefillUnitCost`). It never feeds WAC or a journal. Routes, all
  `read Cost` (writing also needs `update Supply`): `GET /v1/supply/sku-costs?skuIds=&supplierId=`
  (standards, last price with its date and supplier, WAC, the prefill), `PUT /v1/supply/sku-costs`,
  and a spreadsheet `GET …/export`, `POST …/import/dry-run`, `POST …/import` (all or nothing).
  `standardUnitCostPoisha`, `lastUnitCostPoisha`, `prefillUnitCostPoisha` and `marginBps` are in
  `COST_FIELDS`. The catalog's own price importer still refuses any cost column.
- **Margin** is worked out in the browser from the WAC (or the last buying price) the supply
  route sends a cost role and the selling price everyone sees; no route sends a margin.
- **Parent SKU** (D-661): a product's SKU codes without the variant segments (`ELY-HAWA-0020`,
  `parentSkuCode`), on product responses and list rows as `parentSku` (read back from its codes,
  `productParentSku`). Every new product's slug is it in lower case (`ely-hawa-0020`), whatever
  the request sends; names may repeat.
- **Duplicate** (D-641, D-662): `POST /v1/catalog/products/:id/duplicate { name?, copies? }`
  makes 1 to 50 copies in one transaction, on consecutive sequences;
  `POST /v1/catalog/products/duplicate { productIds, copies }` (D-663) does it for up to 100
  products in the order given, all or nothing, at most 200 new products. Each copy has the
  category, description, weight, website fields (off the website), size chart, photos with
  their colours, and every active variant with its price and regular price, coded under the
  copy's own sequence in the source's segment order with new barcodes. No stock, cost, orders,
  history or old addresses. The copy is a draft. A variant with an archived size, colour or list
  is left out (M39a's D-624), and a product in an archived category is not copied (D-623); the
  bulk route also refuses an archived product.
- **Weights** (D-645): `products.weight_grams` and an optional `skus.weight_grams`; a courier
  booking declares Σ qty × weight (`parcelWeightGrams`, through `CatalogApi.skuWeights`) or the
  courier's default when any line has none.
- **Photos per colour** (D-643): `product_images.colour_value_id` (a colour value; cleared if the
  value is deleted); `PUT /v1/catalog/products/:id/images/:imageId/colour`.
- **A category's default size chart** (D-646): `categories.default_size_chart_id`, written with
  the category's website fields; a product created in the category starts with it.
- **The product list** (D-642): a photo, the stock (`GET /v1/inventory/stock/products`, scoped
  like the stock page), the website switch and the price range per row; row and bulk actions
  through `PATCH /v1/catalog/products` (status, category; `update Catalog`; never into an
  archived category) and `PUT /v1/storefront/products` (shown on the website, size chart;
  `update Storefront`). **Delete** on the list, the product page and each variant row is M39a's
  (below): its dialog reads `GET …/usage` and deletes only what nothing uses, offering Archive
  otherwise.

### Barcodes, stickers and scanning (M38a)

- **Barcodes** (D-603): every SKU is created with an internal EAN-13 — `2` (GS1's in-store prefix), an eleven-digit per-brand sequence from `catalog.sku_settings.last_barcode_sequence` (one upsert, never read then written), the check digit — unless a supplier's barcode is given. Pure arithmetic in `@elysium/domain/barcode` (`internalEan13`, `isValidEan13`, `ean13Svg`); `catalog.internal_ean13()` repeats it in SQL for the backfill. A typed barcode in the internal range is refused.
- **Lookup** (D-609): `GET /v1/catalog/lookup?code=` resolves a barcode or a SKU code to the product, the variant, the selling price and (with `read Stock`) where its pieces are; no cost without `read:cost`.
- **Stickers** (D-604, D-650 to D-652): `POST /v1/catalog/labels` with a `medium` — thermal rolls `38x25`, `40x30`, `45x35`, `50x25` mm or `custom` with `widthMm` × `heightMm` (25–110 × 15–100 mm, one decimal; one sticker per PDF page, the page the sticker's size, no margin) or A4 sheets `3x8` and `4x10` with a start position — at most 1,000 a PDF, and an optional `extraLine` (40 characters) on every sticker. Each carries the brand's short name (from its org row), the product name, the variant, the price on request, the EAN-13 with its digits and the SKU code. Where each goes is `stickerLayout` in `@elysium/domain/barcode`, one rule for every size that the PDF and the console's preview both draw from: bars are whole modules sized in 203 dpi dots (never under 0.25 mm or 5 mm tall), lines give way least important first, and a size that cannot hold a scannable barcode is refused. Offered with one sticker per piece wherever pieces arrive.
- **Scanning** (D-605, D-606): the console tells a scanner from typing (≥ 8 characters, ≤ 35 ms apart, ended by Enter, not inside a text box); a scan opens the product at its variant, or, on a stock screen, adds the line or one more piece. A count is counted by scanning (`POST /v1/inventory/counts/:id/scans`, one piece per scan, idempotent per scan); a typed correction over a counted figure carries a note. "Scan with camera" uses the browser's `BarcodeDetector` where there is one.

### Deleting and archiving (M39a)

**The rule** (D-620): anything never used is really deleted; anything used by stock, orders,
the till, supply or the books is archived instead (hidden from new work, kept on everything that
used it), and the answer says what uses it. Branches and ledger accounts are never deleted.

- **Asked, not assumed** (D-621). The owner of a row exports a registry built on
  `ReferenceRegistry` (`platform/references/references.ts`): `CatalogReferences` (categories,
  lists, values, products, SKUs), `LocationReferences`, `DiscountReferences` (discounts and flash
  sales). Every module that points at those rows registers a checker when it starts and counts
  **its own** rows (invariant 12): inventory, orders, the till, supply, couriers, promotions,
  the website, marketing and the ncom.bd marketplace for the catalog; orders, the till, supply,
  couriers, the website and the marketplace for locations; orders and the website for
  discounts. (M35b's campaign links and ncom holds joined at integration.) `GET …/:id/usage` returns the counts by
  reason with a few names (`UsageReport` in `@elysium/contracts`); the delete asks again.
- **Inside the delete's transaction:** lock the rows (`for update`, in id order); count the
  owner's own uses, then every checker's; refuse with `*_IN_USE` (409) and the counts in words;
  let each checker release what exists only because of the row (the old site's ids); delete;
  write the audit row **with the deleted row's content** (`before`), because after a hard delete
  nothing else holds it (contact details excepted, invariant 10), and one row per product an
  empty-and-delete moved. A reference committing first is counted; one arriving after the lock
  waits and then fails on its foreign key. A delete refused by a foreign key the counts missed
  (SQLSTATE 23503 on the deleting side) answers the same `*_IN_USE`, never a 500.
- **Cascades only from a deleted parent** (D-627). A SKU's price history and its empty stock
  rows, a location's empty stock rows, a discount's tiers and a flash sale's items cascade from
  their parent (0118); `erp_app` holds no DELETE on them, and 0119's triggers refuse any other
  delete of them — a price row while its SKU exists, a stock row holding or reserving a piece,
  or while its SKU and location both exist — for every role. Every other foreign key stays
  `restrict`; a test reads the foreign keys into the catalog from `pg_constraint` and fails on
  one that no checker counts.
- **Categories** (D-623): delete when no product (any status), subcategory, menu entry or live
  discount names it; **Empty and delete** moves its products to a target (or none), its
  subcategories up to its parent (a slug taken there becomes `-2`, `-3`), points its menu
  entries at the target (or removes them, audited), then deletes, in one transaction. A live
  discount naming it refuses: discount scopes are terms and are never rewritten (D-541).
  Archive and Restore are explicit; an archived category refuses new products and takes its
  products off the website (§31). Products keep their printed codes, and a variant added later
  takes the prefix the product's codes already have (`skuCodePrefix`).
- **Lists and values** (D-624): `is_active` on both; delete when no variant carries it; archive
  hides it from every picker for a new variant and the server refuses one that names it, with
  "also archive the N variants" in the same call; values reorder.
- **Products and SKUs** (D-625): deleted only when no stock movement, level holding stock,
  stock document, order line, till line, supply line, courier return line, flash sale item,
  live discount, live campaign or lead names any of its SKUs; its values, images, price
  history, empty stock rows and old ids go with it. Otherwise archive (D-423). A new product's
  address is its parent SKU in lower case (D-661); one another product holds takes the
  product's number after it (`freeProductSlug`, D-626, D-653).
- **Locations** (D-629), **suppliers** (D-630), **discounts and flash sales** (D-631), **SMS
  templates and ad campaigns** (D-632): deleted when never used; otherwise switched off or
  archived (a discount comes back paused; a flash sale gains `archived_at`). **Size charts and
  the menu** are the website's (§31). A supplier the books name as a party (an opening due)
  stays; so does a campaign an order's recorded source names. **Branches** (D-633) are renamed
  and switched off once nothing runs there (tills, open shifts, money in any of their wallet
  accounts, staff, stock); a switched-off branch opens no till and no shift. **Expense and
  income heads** (D-634) are added, renamed and archived, never deleted (§7).
- **Who:** `delete <Subject>` deletes (org_admin; M39a adds it for `Supply`, `LandingPage` and
  `Campaign`); `update <Subject>` asks what uses a row and archives or restores it; the new
  `Branch` subject is org_admin's.
- **The console:** one `DeleteOrArchive` dialog (`apps/console/src/ui/delete-or-archive.tsx`)
  asks for the usage first and offers only what can work: Delete, Empty and delete with a
  target picker, Archive (with the variants option), Restore.

---

## 9. Orders, delivery and couriers

### Customers (`sales.customers`)

- Org-scoped buyer records, keyed by phone normalized to E.164 with libphonenumber-js.
- Validation accepts Bangla digits (০-৯), spaces, dashes and the prefixes +880, 880 and 0.
- Fields:
  - name
  - addresses, each with district, thana/upazila, area and full text
  - optional: birthday, anniversary, gender, age band, profession
  - tags
- The same person appears as separate rows in different orgs. The only cross-org link is the fraud phone hash (D-032).
- **Numbers and people (M48, D-870 to D-889).** A buyer has several numbers in `sales.customer_phones`, ranked (1 is the primary, whose copy is `customers.phone_e164`), each with its kind, whose it is (own, household, relative, work, someone_else, other), the staff's note ("Needs details" until written) and its source; a retired number stays in the history and finds nobody. One number may be several people's: `phone_e164` is not unique. `ORDERS_API.buyerCandidates` lists everyone a number names; screens with a person in front of them let the staff choose, and automatic paths take the person whose primary own number it is, else whoever ordered last, flagging the order `buyer_check = 'shared_number'` when they had to choose. Supervisors change an order's buyer (the counts move with it) and merge two records of one person (`merged_into_customer_id`, never deleted; `customer.merged` moves calls, inbox contacts and website accounts).
- **Details, email and the address book (M49, D-891 to D-895).** `customers.email` (staff-written, apart from a website account's own); `customerDetailsSchema` is the one shape for the buyer page and the inbox, where `null` clears a value. The address book has its own routes (add, replace, make default, remove; the first is the default, removing the default promotes the oldest). The inbox edits the linked buyer through the conversation (D-890), and the buyer page lists the buyer's chats and their notes.

### Orders (`sales.orders`)

| Group                | Fields                                                                                                                                                                          |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity             | `org_id, branch_id`, `order_no` (per-org sequence, e.g. `OUR-2609-00042`)                                                                                                       |
| Channel              | `channel` (`facebook, whatsapp, instagram, tiktok, landing_page, website, phone, walk_in, reseller`)                                                                            |
| Source               | `source` jsonb: page id, campaign id, ad id, UTMs, landing page id, inbox conversation id (M42)                                                                                 |
| Customer and address | `customer_id` (the buyer), the recipient's snapshot (`ship_*`, its own phone), `delivery_zone_id`; M48: `placed_for`, `recipient_customer_id`, `placed_for_note`, `buyer_check` |
| Amounts              | `delivery_charge_poisha, discount_poisha, promo_code_id, advance_paid_poisha, cod_amount_poisha`                                                                                |
| Status               | `status, hold_reason`                                                                                                                                                           |
| Fraud                | `trust_score, fraud_decision`                                                                                                                                                   |
| People               | `assigned_to, created_by`                                                                                                                                                       |
| Timestamps           | `confirmed_by/at, packed_at, handed_over_at, delivered_at, returned_at, cancelled_at, cancel_reason`                                                                            |
| Reseller             | `reseller_id`                                                                                                                                                                   |
| Links                | `exchange_of_order_id`                                                                                                                                                          |
| Other                | `notes`                                                                                                                                                                         |

- **Order lines:** `sku_id, qty, unit_price_poisha` (the selling price, or the reseller's customer price), `discount_poisha, delivered_qty, returned_qty`. Reseller lines also carry `reseller_price_poisha`.
- **Totals** are computed in the domain layer: `COD = items − discount + delivery − advance`. The domain rejects a negative COD.

### State machine (`packages/domain/src/orders/state.ts`)

Implement this as an exhaustive, tested transition table:

| From                                   | To                  | Trigger                                                                                                                                                             | Effects                                                                                 |
| -------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| pending                                | confirmed           | Agent confirms. The fraud decision must allow it, or an override with a reason is given.                                                                            | Reserve stock. If the org setting is `on_confirm`, enqueue courier booking.             |
| pending                                | cancelled           | Agent                                                                                                                                                               | None                                                                                    |
| confirmed                              | on_hold             | Agent or fraud rule                                                                                                                                                 | Keep the reservation                                                                    |
| on_hold                                | confirmed           | Agent                                                                                                                                                               | None                                                                                    |
| confirmed                              | packed              | Warehouse, once every lot's label is printed with its consignment (D-928)                                                                                           | None (`on_pack` booking is retired, D-928)                                              |
| confirmed, packed                      | cancelled           | Agent or admin                                                                                                                                                      | Release the reservation. Enqueue a courier cancel if the order was booked.              |
| confirmed, packed                      | shipped             | Handover to courier: a person's only from `packed`, a courier's own pickup from either                                                                              | Consume the reservation, create the dispatch movement, post goods in transit            |
| shipped                                | delivered           | Courier status                                                                                                                                                      | Post revenue, delivery income and COGS; update customer stats                           |
| shipped                                | partially_delivered | Courier status plus delivered lines                                                                                                                                 | Post the delivered part; the rest follows the return path                               |
| shipped                                | return_in_transit   | Courier status                                                                                                                                                      | None                                                                                    |
| return_in_transit, partially_delivered | returned            | Warehouse receives and inspects                                                                                                                                     | Stock back to sellable or damaged; post the return                                      |
| delivered                              | exchange            | Its exchange order (B) is delivered (the courier's word or a person's) or partly delivered (a person's only: a courier's partial is held, D-1068) (`exchange`, M59) | The swap (`swap_exchange`, D-1056) in B's delivery transaction, before B's journal      |
| shipped                                | return_in_transit   | Outcome review: a paid return (`start_paid_return`, M58)                                                                                                            | Post the paid return (D-1040)                                                           |
| partially_delivered, return_in_transit | delivered           | Outcome review corrects a booked order (`review_deliver`, M58)                                                                                                      | Reverse the delivery bookings and post the review's (D-1041)                            |
| partially_delivered                    | delivered           | Attached as an exchange order: the courier called it partly delivered, every piece booked as kept (`exchange_delivered`, D-1073)                                    | None: its books are a full delivery’s already                                           |
| delivered, return_in_transit           | partially_delivered | Outcome review (`review_deliver_partially`, M58)                                                                                                                    | As above                                                                                |
| delivered, partially_delivered         | return_in_transit   | Outcome review (`review_return`, M58)                                                                                                                               | As above                                                                                |
| delivered                              | returned            | A customer return's receipt brings every delivered piece back (`customer_return`, M59)                                                                              | Only the status: the receipt already restocked, posted and recorded the reason (D-1054) |

Notes:

- Once an order is shipped it can't be cancelled; it becomes a return.
- The hub's order of work (D-928): confirmed, booked with the courier (on Confirm by default, D-927), its label printed with the consignment, packed, handed over. Ready for label lists only booked orders and a label prints only with a consignment; Pack (the desk's and the station's) needs every lot's label printed; a person's Ship and the courier's Confirm handover need the order packed.
- Every transition writes an outbox event and an audit row.
- Until courier sync covers a status, staff can set `delivered`, `partially_delivered` and `returned` manually, with a reason. The postings are the same.
- M17 adds three effects to the table (D-232 to D-234): `apply_advances` after the delivery postings (each verified advance records its share of what the delivery applied, oldest first, after any exchange credit), `settle_advances` on every cancel and every received return (what is left is kept or owed back, per the brand's policy), and `record_return_reason` on `receive_return` and `exchange`, which the machine refuses without a reason code from the fixed list.

### Advances and return reasons (M17)

- `sales.order_advances`: one row per payment a buyer sent ahead. An agent records the claim (method, transaction id, amount); accounts verifies it into a wallet or rejects it; the recorder never verifies. Statuses `pending → verified | rejected`, `verified → applied | refund_due | forfeited | voided`, `refund_due → refunded`, kept by a trigger. Only verification posts and lowers the COD, and only before the parcel moves with no live booking (D-230, D-231, D-236).
- `sales.order_returns`: one row per returned or exchanged order, with a reason code from a fixed list of eleven and the free-text note; a deferred trigger refuses a status update into `returned` or `exchange` without one. `GET /v1/orders/return-reasons` reports by reason (D-234).

### The order workflow: ownership, presence and auto-assign (M41)

The sales desk (orders, customers, messages) and the fulfilment hub (slips, packing, labels, the courier) work apart; one person handles each order at a time (D-710 to D-724).

- **Ownership.** The owner is `assigned_to` (since `assigned_at`). Every desk write (edit, confirm, hold, release hold, cancel, exchange, an advance claim, a verification call, each order of a bulk confirm) asks one gate, `OwnershipGate.check`: a non-owner is refused `409 ORDER_HANDLED_BY_OTHER` naming the owner unless the request carries `x-acknowledge-owner: 1`; with it the act goes through, `order.acted_over_owner` is audited in the act's transaction and the owner's room is told. The hub's fulfilment moves (pack, ship, deliver, returns, the packing station, the courier) are not gated. GETs have no side effects: "Take this order" is `POST /v1/orders/:id/claim`; the loser of a race is told who won. The owner releases (`POST /v1/orders/:id/release`) or hands over; org_admin and branch_manager reassign (`assignmentDecision`).
- **Colleagues' orders (D-725).** A sales agent reads every order of the brand (`read Order` at `org`), a colleague's under "Handled by …", and acts on their own and the unassigned queue (`create`/`update Order` at `own`, plus the queue). The desk's acts and a hand-over lock the order in the route's scope widened by what the sales role reads, for a caller holding sales only (`deskActScopeSql`; never by another role's read, so a branch manager who is also accounts acts only on their branches), so on a colleague's order the owner's gate answers, never a 404; a supervisor reassigns only orders in their own scope; the hub's moves keep the route's scope, and the order view offers a sales agent only the desk's moves there (`transitionsFor`). Every queue (`GET /v1/orders?queue=`) lists the orders the caller may work on (`orderActScopeFor`); the plain list ("Every agent" on Orders → List) is every order they may read. Which buyers they may open is unchanged (`read Customer`, "customers of own orders"; the inbox links a typed phone through `buyerReachScopeFor`). No order view carries cost (invariant 5).
- **Presence** (`team.presence`, module `team`): the console reports its tab's visibility and idle seconds every 30 s (`POST /v1/team/presence`); `presenceState` derives active (input within 2 min), idle, or away (no report for 90 s); "Not taking orders" is the person's switch. Only state changes are audited. **Desk profiles** (`team.desk_profiles`): work types (orders, messages) and the hub's stock location, on the Staff page.
- **Auto-assign** (`sales.workflow_settings`, off by default; 45-second offers; 25 open orders per person): `pickAssignee` (`@elysium/domain/assignment`, generic for orders and conversations) offers a new order to the least-loaded available person with the orders work type. `sales.order_offers`: one live offer per order and per person; answered once (accepted, declined, expired, withdrawn); accepting is one conditional statement while the order is pending and nobody's. Decline and expiry move it on; with nobody eligible it waits in New. Jobs `orders.offer_dispatch`, `orders.offer_expire`, `orders.offer_sweep` (§20).
- **Calls** (`sales.call_attempts`, append-only): outcome, call-back time, note; the order carries the queue's summary. Due call-backs come first in the desk's queues.
- **Queues.** `GET /v1/orders?queue=` new, mine, verifying, callbacks, confirmed_today (the desk) and hub_print, hub_packing, hub_packed, hub_handed (the hub, at the caller's hub location); rows carry the hub stage the desk follows. `POST /v1/orders/mark-printed` moves printed slips to Packing; the courier hand-over is a scan list over `bulk-transition`. The supervisors' team board is `GET /v1/orders/team-board` (`read OrderWorkflow`): an org admin sees everyone; a branch manager (`branch` scope, D-726) sees the people whose roles are limited to one of their branches, and a branch manager kept to no branch sees the whole brand.

### Courier outcome reviews (M58)

A courier's word that a parcel was partly delivered or is coming back is not booked as it stands: Steadfast says "partially delivered" whenever its rider collected anything, usually only the delivery charge with every piece back (D-1031, D-1037). A person calls the buyer and records what happened (D-1037 to D-1048):

- **Opening.** While `sales.workflow_settings.reviews_enabled` is on (the default), any courier's `partial_delivered` leaves the order `shipped` and opens a review (`courier.outcome_reviews`); a courier's return moves the order back as before and opens a return review; a delivery opens none. One open review per order; it follows the courier's word until done, and a word after that is recorded and flags it. `POST /v1/courier/reviews/backfill` opens reviews for parcels already reported (D-1045).
- **Who.** Offered like a new order from its own tables and jobs (`courier.outcome_review_offers`, `courier.review_offer_*`, §20): the order's own agent first when active, else the least loaded; its own holder, acted over only with `x-acknowledge-owner: 1` (D-1043). Calls to the buyer are logged on the review (`courier.outcome_review_calls`). The team board shows each person's open reviews and the ones waiting (`BoardLoadsRegistry`, filled by the courier module), and §33's staff activity counts the reviews each person saved and puts them on their timeline (D-1048).
- **What.** Took everything, took some (kept pieces per line), returned everything with the delivery charge paid (full or part), or returned everything with nothing paid. Each kept line is priced at the order's price, the regular price, a running flash price or a typed one, with the offers the kept pieces still qualify for; the total paid is worked out by `reviewPlan` (`packages/domain/src/orders/outcome-review.ts`), never typed (D-1044).
- **Booking.** A shipped order's first booking goes through §9's own rows with the review's figures (the charge paid is delivery income, D-1039; a paid return, D-1040); a booked order is corrected by reversal and re-booking (D-1041). What the courier owes for the parcel is its delivery's `collected_poisha` or, when that is already set or there is no delivery, an append-only `courier.collection_adjustments` row; the settlement matcher and the COD reconciliation read the figure plus the adjustments.
- **The return station** refuses a bag whose partial is still held, and the review jumps the queue (D-1042).

### Returns after delivery and courier exchanges (M59)

Everything here is the agent's, after the buyer calls: nothing is offered on the website, the storefront API, the shopper's account or by SMS (D-1054).

- **Take-backs** (`sales.order_takebacks`): a customer return (`customer_return`) or an exchange (`exchange`), at most one open per order, never while an outcome review is open. A customer return names the pieces, the reason, how they come back (`courier_pickup`, asked of the courier by the `courier.return_request` job and never retried, D-1058 and D-1062; `customer_sends`; `in_hand`) and the return charge the buyer bears. Nothing posts until the return station receives the pieces (§7).
- **Buyer credit** (`sales.buyer_credit_balances`, the append-only `sales.buyer_credit_entries`): what the brand owes a buyer, held in Customer advance. Accounts refunds it from a wallet (`sales.buyer_refunds`), or a later order spends it as its advance; that order's cancel or courier return gives it back (D-1055, D-1063).
- **An exchange** (D-1056): the agent picks the pieces coming back and the new pieces on `/orders/:id/exchange`. The credit P (what the buyer paid for the pieces, D-1060) is fixed then, and order B is created confirmed with `exchange_of_order_id`, advance min(P, payable) and COD `new + charge − P` (never below 0). Its delivery charge is the original's unless the agent changes it. B keeps the original's buyer while the exchange is open, never takes other credit, and an outcome review never redoes it or the original. B delivered swaps (§7); a courier's partial on B, and the courier's later words but `delivered`, book nothing until a person records what happened (D-1068); B cancelled or refused calls the exchange off, with nothing posted. The leftover is the buyer's once the old pieces are received.
- **Booking an exchange** (D-1053): Steadfast's API has no exchange, so by default (`orders.exchange_booking` = `by_hand`, Settings → Order workflow) B's booking leaves a failed consignment row with code `EXCHANGE_BY_HAND` and no job. The order's parcel panel shows the details to copy into the courier's panel, and the consignment ID typed back is checked with the courier before it is saved (D-1026's route). B's label prints only after that. `api` books it like any order.
- **The return station** (D-1057) opens a take-back by the original's label, the exchange's label or the order number. A packing session carries its take-back (`packing.sessions.takeback_id`). An exchange's bag is refused until B is delivered, and a missing piece becomes a courier claim.
- **Opened at the hub** (D-1071): a customer return's inspection is finished once every piece the return expects is scanned back and no bag is open (`returnInspectionFinished`). Only then is the agent's cancel refused (only the station's Receive ends it). Short of that, the cancel cancels the inspection in the same transaction: its open bag stops recording (`closed`) and the session becomes `cancelled`. A cancelled session takes no scan or recording and never changes; its scans and video are kept. The trigger allows `open` → `cancelled` only for a take-back's session whose take-back is cancelled.
- **An exchange made before M59** (D-1070): one sent as an ordinary order B, the old pieces' value taken off it as an order discount, is attached on A's returns card (`/orders/:id/attach-exchange`). B becomes A's exchange order: the part U of its order discount that was the credit P moves to its advance (its COD unchanged) and the take-back opens on A. A delivered B swaps at once and posts `order_takeback:<id>:attached` (Dr Customer advance / Cr Sales revenue, U); a B on its way swaps at its delivery. The leftover P − U is the buyer's at the station receipt, and an attach that leaves one is a supervisor's; U never comes from what B's offers give. A B its courier called partly delivered, every piece of it booked as kept and its whole COD collected, is made `delivered` by the attach, posting nothing, and goes on as a delivered one (D-1073).
- **Settled at the door** (D-1072): when an old-way exchange order B was delivered and its buyer kept a mix, the same attach also takes the pieces of B refused at the door and what B's rider collected (its COD cut at the courier by phone). The credit is what the buyer paid for every piece back, both orders'; B's typed discount and what the rider did not collect were that credit (`planExchangeDoor`), the rest is the leftover and what the credit cannot cover a short collection. Journals `swapped`, `attached`, `refused` (B's pieces) and `door` (Cr Courier receivable / Dr Customer advance, Sales discounts), with the courier's expected collection lowered in the same transaction (`ParcelCollectionRegistry`, `courier.collection_adjustments`). One take-back carries both orders' pieces, so the station receives the whole bag as one return.
- Events: `order.takeback_opened`, `order.takeback_received`, `order.exchange_swapped` and `order.exchange_attached` (ids, and the delivery date where a day is recounted) through the outbox, heard by the order screens, the analytics rollups, the sales targets and the performance stats (D-1064).

### Delivery zones and charges

- Each org defines its own zones, each with a charge and a default courier.
- An order that names no courier goes with one rule's answer (`deliveryFallbackCourier`, D-952): its zone's default, else the brand's default chosen in Settings → Couriers (`org.settings` `orders.default_courier`, saved with the zones' defaults), else the one courier the active zones name, else the brand's only active courier. A new order is given it, a booking gives it to an order that has none (audited), and a delivery is posted against it. A brand needs no zone for its orders to reach its courier.
- Example zones: Inside Dhaka, Dhaka suburbs, Outside Dhaka (seed placeholders, D-009).
- An address is one written line (D-953): no district or thana is asked anywhere. The person taking the order picks the delivery zone, which sets the charge (the website picks one of its three priced zones). The district/thana → zone mapping stays for orders that still arrive with a district and thana (an older website, ncom.bd, intake), seeded and editable.

### Couriers (`packages/integrations/couriers`)

```ts
interface CourierAdapter {
  code: string; // 'steadfast' | 'pathao' | 'redx' | …
  createParcel(input: ParcelInput): Promise<ParcelResult>; // idempotent on our order id
  cancelParcel?(ref: ParcelRef): Promise<void>;
  getStatus(ref: ParcelRef): Promise<NormalizedStatus>;
  parseWebhook?(req: RawRequest): Promise<NormalizedEvent[]>; // must verify authenticity
  fetchSettlements?(since: Date): Promise<SettlementBatch[]>;
  parseSettlementFile?(file: Buffer, name: string): Promise<SettlementBatch>;
}
```

- Normalized statuses: `booked, pickup_pending, picked_up, in_transit, out_for_delivery, hold, delivered, partial_delivered, return_in_transit, returned_to_merchant, cancelled, unknown`. For `unknown`, keep the raw status.
- Build every adapter from the courier's **official docs**, using credentials the user provides. If the docs are missing, work from recorded fixtures and mark the adapter UNVERIFIED in decisions.md.
- **Webhooks:**
  - verify authenticity the way that courier specifies
  - store the raw payload
  - dedupe on `(courier, consignment, status, occurred_at)`
  - process in a job with idempotent transitions
- **Polling fallback:** parcels with no update for N hours get polled.
- **Status → order (D-390, D-391):** a status that proves the parcel left us (`picked_up`, `in_transit`, `out_for_delivery`, `delivered`, `partial_delivered`, `return_in_transit`, `returned_to_merchant`) ships a `confirmed` or `packed` order first (§9's `ship`, with its dispatch and handover journal), then applies what the status means from `shipped`, in one transaction through the order state machine. `booked`, `pickup_pending`, `hold`, `cancelled` and `unknown` move nothing before shipment, and a held order is never moved. A person confirming the handover ships the order the same way.
- **Settlement import:** parse the file or API data → match consignments → produce an exceptions report (unmatched, amount mismatch) → approval → posting.

---

## 10. Customers, fraud, notifications and promotions

> The fraud check (M13, and the fraud half of M17) is removed from scope and its code deleted (D-291). The Fraud subsection below is kept for reference only.

### Fraud

- `fraud.phone_signals` (cross-org):
  - key: `phone_hash`, where `phone_hash = HMAC-SHA256(server_secret, e164)`
  - columns: `orders_total, delivered, returned, cancelled, last_incident_at, manual_flags jsonb, updated_at`
  - maintained from order events
- `fraud.provider_checks`:
  - `(phone_hash, provider)`, `total, delivered, returned_or_cancelled, ratio, fetched_at, raw jsonb`
  - 72-hour TTL by default
  - providers implement `FraudSignalProvider`
  - The first provider was to be Steadfast through the user's `fraudjs` package (D-010). The fraud module was deleted (D-291); since D-918 a buyer's delivery record is read live from Steadfast's official `fraud_check/score/{phone}` through the courier adapter, as advice on the order desk and order page, with nothing stored.
- `fraud.address_signals` (Phase 2, v2): trigram similarity on normalized addresses to catch repeat-return addresses.
- **Trust score:** a pure function that returns 0–100 plus `reasons[]`. It combines:
  - internal delivery ratio, weighted by volume
  - provider ratios
  - recent returns
  - manual flags
  - first-order status
- **Org rules** map score bands to a decision: `allow`, `warn`, `require_advance` (collect the delivery charge in advance) or `block`. A block can only be overridden by org_admin, with a reason. Defaults are in D-011.
- **UX:** the order desk shows the badge within 300 ms from cache and refreshes stale data in the background.

### CRM (Phase 2)

- Buyer stats: orders, delivered, LTV, AOV, first and last order, favourite categories and sizes.
- RFM segments recomputed nightly.
- Occasions (birthday, anniversary):
  - a daily job at 09:00 Asia/Dhaka issues a personal promo code and sends a notification
  - it runs at most once per customer per occasion per year
- Re-engagement lists (no purchase in N days, plus filters) export to CSV, and from Phase 3 to a Meta custom audience using hashed phones.
- **Customers by size** (D-1079): the Customers list (`GET /v1/customers?sizes=M,XL`) narrows to those who bought any of the chosen sizes, shows the sizes each one bought, and counts them. The sizes offered are the ones the brand's variants carry (`GET /v1/customers/sizes`), one per code across its size lists. A piece counts while its order is on the way (`ON_THE_WAY_STATUSES`) and, once the parcel has its outcome, while the buyer holds it (the line's delivered quantity). `GET /v1/customers/export` is the filtered list as CSV or Excel: `export BuyerExport`, audited, capped like the buyer list, without numbers that opted out.

### Notifications (`notify`)

- Channels: `sms` (BD gateway adapter), `whatsapp_template` (Phase 5), `in_app`.
- Templates in English with variables (D-750, D-755); a template written in Bangla is refused.
- Opt-out list.
- Delivery log that keeps the provider message id.
- Rate limits.
- Quiet hours 21:00–09:00 Asia/Dhaka for everything except OTPs.

### Promotions (`promo`)

- **Discounts** (`promo.codes`, M16, extended in M35a, D-540, D-541):
  - method `code` (the buyer types it) or `automatic` (the website applies it whenever it is eligible; the desk does not, D-544)
  - kinds `percent | flat | free_delivery | buy_x_get_y | tiered` (tiers in `promo.discount_tiers`)
  - minimum order and quantity, first order only (D-543), a ceiling, usage limits total and per buyer, a date window and an instant window
  - scope to SKUs, products or categories (a category covers its sub-categories) and to channels
  - stacking with priority, a campaign link, personal single-use codes
- **One engine** (`packages/domain/src/promo/discounts.ts`, D-540): the old website's `computeDiscounts` in integer poisha. The best single discount, or every stackable one together when that gives at least as much; each stacked discount comes off its own lines only. Every percentage rounds once, half away from zero, through `percentOf`. M16's `validatePromo` is a view of it; a differential test holds it to the old engine.
- A redemption ledger records each use. A use is taken with a conditional UPDATE (`used_count < total_limit`) in the order's transaction; the per-buyer limit and the first-order rule are re-checked under that row lock. A cancel gives the uses back once.
- **Flash sales** (`promo.flash_sales`, `promo.flash_sale_items`, `promo.flash_claims`, D-542): per SKU a sale price and a unit limit or all stock. The cheapest live offer below the shelf price wins, then the one ending soonest. Checkout claims units per order line with a conditional UPDATE (`units_sold + qty <= unit_limit`, live by the database clock) inside a savepoint, all or nothing; the order's cancel and received return give units back exactly once (`release_flash_units`).
- Applied at the order desk (codes, Phase 2), the website (M34), and later the POS and landing pages. Console: Campaigns → Discounts and Flash sales (D-549).

---

## 11. Marketing

- Entities:
  - campaigns: platform, external ids, products, dates
  - daily ad spend: manual entry or Meta Marketing API import
  - leads: source, phone, product and size interest, age band, profession, status
- **Attribution priority:**
  1. a campaign set explicitly on the order, by an agent or from a landing page
  2. the ad referral from a click-to-message ad, when the channel exposes it
  3. `utm_campaign` mapping
  4. none
- **Metric definitions (exact):**
  - `spend` = Σ ad spend in the period
  - `confirmed_orders` = orders that reached confirmed
  - `delivered_orders`, and `delivered_revenue` = Σ delivered net item value (excluding delivery charges)
  - `CPO` = spend / confirmed_orders
  - `CPDO` = spend / delivered_orders
  - `ROAS` = delivered_revenue / spend. This is the primary ROAS. Placed-order ROAS is shown second, labelled as optimistic.
  - `return_rate` = returned / (delivered + returned)
- **Meta Conversions API:** when an order is delivered, send a purchase conversion.
  - `event_id` = order id
  - identifiers are hashed (phone, plus name and city where consented)
  - `value` = delivered revenue, currency BDT
  - confirm Meta's current event-time rules in its docs
  - log responses and never send PII in clear text
  - credentials are per org
- **As built (M18):**
  - attribution is resolved when read, from the order's recorded source, its promo code's campaign and the brand's current mappings (D-250, D-251); an id that names nothing falls through
  - spend is one figure per (campaign, Dhaka day); a person's figure is never overwritten by the import (D-252), and nothing posts to the ledger (D-253)
  - each event counts in the period it happened in; ratios are null only on a zero denominator (D-255)
  - the CAPI event and its identifiers are D-256; the delivery hook is D-262; the hashed audience export is D-259
- **The tracking hub (M54, D-957 to D-973)** replaced both Conversions API senders (M18's delivered
  Purchase and M35b's website Purchase). Module and schema `tracking`:
  - `settings` (per brand: the Purchase stage, default **confirmed**; stage × platform routes; the
    website's browser-event routes and paths; test mode; consent; retention), `destinations` (one
    per platform: Meta, GA4, and M54b's TikTok and Google Ads; ids, a sealed secret, a test code),
    `events` (one per order stage, refund, browser event; unique event id), `deliveries` (one per
    event and platform, each its own `tracking.deliver` job; sent and skipped are final), and
    `order_signals` (the checkout's browser and click ids, IP and user agent, sealed, 60 days).
  - It hears `order.created` and `order.status_changed` from the outbox for every channel. The
    Purchase stage is sent as `Purchase` under `purchase_<order no>` (the website's id); other
    stages as `OrderPlaced`, `OrderConfirmed`, `OrderDelivered`, `OrderReturned`, `OrderCancelled`.
    Value is net item value after discounts, excluding delivery (D-960). A cancel or a return
    after a sent purchase is a GA4 `refund` for what the buyer did not keep (D-967).
  - Storefront hands it the checkout's signals and payments through `TRACKING_API`; the website's
    `/storefront/v1/events` and `/tracking/config` delegate to it. Storefront and marketing hand
    over their old settings once through `TrackingLegacySources` (D-961).
  - `TRACKING_PROVIDER=fake` (the default) records sends; `live` needs `TRACKING_ENABLED=true`
    (D-968). Console: Settings → Tracking, and the order page's Tracking card. Runbook:
    `docs/runbooks/tracking.md`.

---

## 12. HR, payroll, targets and productivity

- **Employees:**
  - org, branch, user link, designation, join date, salary structure
  - payout details (bank or bKash) encrypted at application level
- **Attendance:**
  - manual entry
  - CSV import from the biometric device software
  - optional device push later
- **Working-day calendar** per org.
- Leave management is out of scope (D-030).
- **Payroll:**
  - salary structures made of components and deductions (D-029)
  - payroll runs go `draft → approved (maker-checker) → posted → paid`
  - payslip PDF in English (D-750)
  - employee loans with schedules and automatic deduction
  - bonuses come from the rules below
- **Targets:**
  - monthly, per employee or team, on one metric: `confirmed_orders`, `delivered_orders` or `delivered_revenue`
  - split into weeks by the working days in each week, using largest remainder so the weeks sum exactly
  - progress comes from rollups of the orders each member confirmed and delivered, credited to the agent who confirmed (D-272)
  - built in the HR module and the `hr` schema (D-270); team targets track progress and pay no bonus yet (D-273)
- **Bonus rules:** versioned JSON, evaluated by a pure function, with a preview and an approval before they feed payroll. Example:

```json
{
  "metric": "delivered_orders",
  "tiers": [
    { "gte_pct": 100, "amount_poisha": 200000 },
    { "gte_pct": 120, "per_unit_above_target_poisha": 5000 }
  ]
}
```

- **Productivity:**
  - pickup time = first agent action (claim, confirm or cancel) − the time the order was created or assigned
  - for each agent: median and p90 pickup time, and orders handled per active hour
  - computed from outbox events; reassignments reset the clock for the new assignee
  - an active hour is an Asia/Dhaka clock hour with at least one desk action (D-276); the outbox records each event's actor (D-277)

---

## 13. Reseller engine (Beownz)

- **Reseller** (org = Beownz):
  - business name (printed on invoices), contact, phone (used for login)
  - payout method, encrypted: bKash or bank
  - status: `pending, active, suspended`
  - tier
- **Pricing:** `reseller_price = product_price + wholesale_margin`.
  - The margin rule is resolved by specificity: SKU > product > category > tier default.
  - A margin is either fixed poisha or a percentage, rounded with the money helpers.
  - The reseller sees only the resolved reseller price.
- **Charge slabs** per order by piece count (1 pc, 2 pcs, 3+ pcs), configurable (D-018).
- **Reseller order:**
  - end-customer details, items, a selling price per item (must be ≥ reseller price), delivery zone
  - the fraud check applies
  - stock is reserved from the Beownz location
  - the invoice PDF carries the reseller's business name
  - booked with the courier under Beownz's account
- **Earnings:**
  - `income = Σ(selling − reseller price) − slab charge`, then less the delivery charge if the policy says the reseller bears it (D-015)
  - lifecycle: `accrued` (on delivery) → `available` (after the courier settles that consignment, D-017) → `requested` → `paid`
  - returns reverse the accrual and apply the return-fee policy (D-016)
- **Payouts:**
  - the reseller requests a payout from the available balance, above a minimum
  - the org approves it (maker-checker)
  - approved payouts go into a payout batch and are posted
- **Performance report:** pieces, taka, delivery rate and return rate per reseller.

---

## 14. Branches and showroom POS

- A branch is a showroom unit with its own location, wallets (hand cash, bKash), staff and P&L. Branch managers don't see cost detail (D-014).
- **POS PWA:**
  - open a register or shift with opening cash; close with a cash count
  - barcode scanning (keyboard wedge), cart
  - discounts within the user's permission, promo codes
  - split payment across cash, bKash and card (posted as bank)
  - 80 mm receipts via print CSS
  - returns and exchanges by receipt lookup
- **Offline:**
  - sales queue in IndexedDB with a client UUID and an idempotency key
  - the server is authoritative
  - if stock is short at sync, the conflict becomes a manager review item; it is never silently dropped

---

## 15. Investors and company loans

### Investors

- Investor profile with KYC documents.
- Investments per org: amount, date, terms (D-019), lock-in, private documents.
- Distributions are declared per period per org, approved, then paid.
- Withdrawal requests go `requested → reviewed → approved (maker-checker) → paid`, or are rejected. Only `paid` posts to the ledger (D-117): an approval is a decision, not a payment. Whoever holds the permission does each step (D-954).
- The investor portal (inside the `portal` app, at `/investor`) shows the investor their own position, investments with their lock-in, documents (via signed URLs), the distributions declared to them and their withdrawal requests, one brand at a time (D-310, D-311). Investors read; the brand's accounts team raises a withdrawal request for them (D-312).
- 2FA is mandatory.

### Company loans

- A loan has a lender (bank, person or other, D-293), principal, annual rate in basis points, method (`flat | reducing`, D-020), tenure in months, the wallet it arrived in and a first due date. Recording it posts the receipt at once and writes the schedule in the same transaction (D-296).
- A pure function generates the schedule (`packages/domain/src/loans`, D-294): monthly, flat or reducing balance, integer poisha, largest remainder (flat) or last-instalment rounding (reducing). Principal sums exactly to the loan amount, which a deferred trigger checks again at commit (D-302).
- Reminders go out N days before each due date (default 3), in-app (`loan.instalment_due`) and via SMS through the notify module, exactly once per instalment (D-300).
- Payment postings split principal and interest (D-295). One whole instalment at a time, in order (D-297), through a `loan_repayment` approval when the brand's threshold requires it (D-298, D-299).
- Statements: schedule, repayments and totals, with the ledger's balance for the lender beside the schedules' (D-301).
- A loan recorded by mistake is voided once, by reversing its receipt journal, while nothing is repaid or waiting (D-304).

---

## 16. Unified inbox (M42) and agent activity

> The Chatwoot Message Hub (M27) and the agent activity extension (M28) are removed from scope (D-290, D-292). The owner's brief of 2026-10-11 brings the inbox back as the ERP's own module (M42, D-730): no Chatwoot.

### Unified inbox (M42, D-730 to D-747)

Messenger, Instagram and WhatsApp in one list in the brand's ERP (`apps/server/src/modules/inbox`, schema `inbox`, the console's `/inbox`), built on Meta's official APIs and UNVERIFIED until a brand's real app is tested (decisions.md, Unverified integrations).

- **Channels (D-731, D-733):** the Facebook Page (Messenger Send API), the Instagram professional account linked to it (the Messenger API for Instagram: the Page's edge and token, the IGSID as recipient), and the WhatsApp Business number (Cloud API). Settings → Inbox holds the Meta app secret, the verify token and each channel's id and token, sealed under the platform's sealed box and shown only as "Set" with a fingerprint (`InboxChannel`, org_admin).
- **One webhook per brand (D-732):** `GET`/`POST /webhooks/meta/<org id>`. The subscription check echoes `hub.challenge` for the brand's verify token. A notification's raw bytes are checked against `X-Hub-Signature-256` (HMAC-SHA256 under the app secret, also over Meta's escaped-unicode form), stored in `inbox.webhook_events` (unique by hash, so a repeat is ignored) and threaded by `inbox.process_webhook`. Messages are unique by Meta's id. nginx forwards `/webhooks/`.
- **Data:** `contacts` (stage, saved phone, a link to `sales.customers`, captured address, tags), `identities` (PSID, IGSID or wa_id per channel), `conversations` (one per identity: `assigned_to`, open/closed, last message, last inbound for the window, unread), `messages` (direction, text, attachment metadata, Meta's id, delivery status), `notes` (append-only), `interests` (a product, optionally a SKU). Every table `org_id` with RLS ENABLE and FORCE and composite foreign keys.
- **Replies (D-734, D-746; invariant 6):** written `queued` with the browser's id and sent by `inbox.send_message` after the commit. Free text only within 24 hours of the customer's last message (Messenger's standard window, WhatsApp's customer service window); otherwise 409 `INBOX_WINDOW_CLOSED` with the reason, and the job checks again before it calls Meta. Templates and message tags are out of scope. Receipts and statuses move a reply forward only (D-735).
- **Ownership (D-736, D-737):** sales and org_admin read and answer the whole inbox (`Conversation` at `org`). Take, release, hand over, close; taking over, releasing or handing over someone else's needs `ConversationAssignment` (org_admin). Any write on someone else's conversation needs `x-acknowledge-owner: 1` (else 409 `INBOX_OWNER_ACK_REQUIRED`); with it, the audit row names the owner and the owner's room hears `inbox.owner_overridden`. Auto-offer is the `CONVERSATION_OFFER` port, bound to M41's engine (D-748).
- **Auto-offer (D-748):** `ConversationOffersService` (module `inbox`) offers a conversation nobody has, when its customer writes, to one person at a time: `pickAssignee` with kind `conversation` over `TEAM_API`'s people, so only someone active, not paused, holding sales or org_admin and with **messages** among their work types, under the cap of open conversations, not holding a live conversation offer and not having passed on this one. The brand's one switch, countdown and cap are M41's (`sales.workflow_settings`, off by default, read through `ORDERS_API`). `inbox.conversation_offers`: one live offer per conversation and per person, answered once (trigger), never deleted; accepting is one conditional statement while the conversation is open and nobody's, so a take and an accept cannot both win; a take, a hand-over or a close withdraws the live offer, a release offers it again. `GET /v1/inbox/offers/mine`, `POST /v1/inbox/offers/:id/accept|decline` (`read`/`update Conversation`); the work dock shows the same card as for an order. Jobs `inbox.offer_dispatch`, `inbox.offer_expire`, `inbox.offer_sweep` (§20); the sweep also withdraws live offers in a brand that switched auto-assign off.
- **Customer panel (D-738 to D-742):** phones found in the chat (`extractBdPhones`; a WhatsApp id too), saved in one click and matched to the brand's buyer by phone; the address with district and thana pickers; the buyer's brand-wide counters and spend, and their last ten orders the viewer may open (`OrdersApi.customerPanel`, the buyer profile's rule; a typed phone links only a buyer the viewer may open); dated notes; product interests with live price, sizes in stock and photo (`CatalogApi.productSummaries`, `webSkus`, `OrdersApi.deskAvailability`); tags; the stage (Visitor, Lead, Customer, Not qualified, Fraud), Customer set by `order.created` and Fraud sticky and shown red, with the order desk warned for that phone. Create order opens the desk prefilled from `GET /v1/inbox/conversations/:id/order-draft`; the order's `source.inboxConversationId` links it back.

### The alive inbox (M44a, D-760 to D-767)

- **Layout (D-760):** the shell's fill mode for `/inbox`: list, thread and customer panel fill the viewport under the header, each scrolling on its own; below 64rem they take turns. The thread follows the newest message unless the person scrolled up.
- **Names and photos (D-761, D-762):** `inbox.fetch_profile` asks Meta's User Profile API (Messenger: `first_name,last_name,profile_pic`; Instagram: `name,username,profile_pic`; the Page token) after a person's message when never asked or not for three days, outside any transaction; `inbox.profile_sweep` every six hours. WhatsApp's name comes in the webhook. Kept on `inbox.contacts` (`avatar_url`, `handle`, `profile_fetched_at`); a typed name is never overwritten. `inbox.contact_updated` tells the screens. UNVERIFIED.
- **Saved replies (D-763):** `inbox.saved_replies` (RLS), subject `SavedReply` (org_admin writes, sales reads and uses), five routes under `/v1/inbox/saved-replies`; `/` in the reply box, placeholders `{name}`, `{order_number}`, `{total}`, `{phone}` filled in the browser, usage counted.
- **Alive (D-764 to D-767):** `GET /v1/inbox/unread` feeds the tab's title; `inbox.message_received` carries its direction. The console's live layer (`apps/console/src/alive/`): Web Audio tones, each person's mute and volume, desktop alerts while the tab is hidden, motion that stops under reduced motion, all in lazy chunks. Bangla in any text is marked `lang="bn"` (Hind Siliguri, no negative tracking).

### The inbox workspace (M49, D-890 to D-897)

- **Layout (D-896):** the list, thread and panel are rounded cards on the canvas (`inbox.css`, loaded with the inbox's chunk); on a phone they are the screen. The panel is a header (photo, name, stage menu, number with Call, Create order, Customer page) and three WAI-ARIA tabs, Customer, Order and Notes, kept mounted so the draft and its keys survive a switch; Alt+P brings Order forward.
- **The customer card (D-890 to D-892):** the panel read carries the linked buyer's card (`ORDERS_API.customerCard`) or, before the link, the people on the saved number. Ten routes under `/v1/inbox/conversations/:id/customer…` edit the buyer through the conversation's rule (`update Conversation`, D-737) with the buyer page's own services in `decided` mode; each write is audited by the orders module and by the inbox, and `inbox.contact_updated` refreshes the other screens on the chat.
- **Search (D-897):** `GET /v1/inbox/products?q&offset` pages every match (20 a page, exact hits first, stable order); the console's lists load the next page as their own scroll area nears its end.

### Agent activity

- A Chrome MV3 extension (built with WXT), force-installed by Chrome policy on office PCs. Each device is enrolled to one employee with a one-time code.
- Heartbeats record the active tab's **domain only**, idle/active state and window focus. They are taken every 30 s and sent in batches every 2 min, with an offline buffer.
- The server aggregates time on assigned platforms (an allowlist per role: the ERP console, Meta Business Suite, courier portals, …) against other domains, and reports per agent per day.
- Never capture URL paths, page content, keystrokes or screenshots.
- A signed staff policy is required before rollout (D-022).

---

## 17. Landing pages

> Removed from scope (D-290). Kept for reference only; do not build.

- **Editor:** Puck in the console.
- **Blocks** (`packages/landing-blocks`): Hero, ProductShowcase (live price and stock), VariantPicker + OrderForm, Countdown, Benefits, Testimonials, FAQ, TrustBadges, VideoEmbed, StickyOrderBar.
- **Storage:**
  - `landing.pages`: `org_id, slug, domain_id, status draft|published, current_version_id, seo, tracking config`
  - `landing.page_versions`: `puck_json, created_by`
  - `landing.domains`: hostname → org
- **Rendering:** `apps/sites` (Next.js App Router) resolves the org from the hostname and renders the published version statically. Publishing triggers on-demand revalidation through a signed webhook.
- **Order form:** posts to the public intake API with a Turnstile token. Pixel and CAPI events are deduplicated by `event_id`.

---

## 18. Analytics and leaderboard

- **Rollups:** `analytics.daily_org`, `daily_branch`, `daily_channel`, `daily_campaign`, `daily_agent`, one row per org per Asia/Dhaka day (and per branch, channel, campaign or agent). The `analytics.rollup` job rebuilds an org's days from the owning modules' `*.api.ts` — delete and insert in one `withOrg()` transaction — on order events (per org per ten-second bucket), nightly for the last seven days, and on request for up to 92 days (D-320). Each figure counts on the day its event happened (D-321).
- **Org dashboard** (`read Dashboard`, org_admin; D-325):
  - orders: placed, confirmed, delivered, returned, cancelled after confirming
  - sales: orders confirmed each Dhaka day and not cancelled since, at goods value after discounts, by day, by the person who confirmed them, and today's whatever the period; read live from the orders, so a cancellation takes an order out of its day at once (D-1032)
  - delivered revenue (the money side), and gross profit (cost roles only)
  - AOV, return rate and delivery success
  - CPO, CPDO, ROAS
  - cash position, and stock value (cost roles only), read live (D-330)
  - by channel, showroom and campaign; best sellers; agent performance
- **Consolidated dashboard and leaderboard: moved to the mother ERP (M31, D-471).** A brand's ERP runs on its own database and knows no other brand, so `GET /v1/analytics/consolidated` and `GET /v1/analytics/leaderboard` are gone, with their screens and the `Leaderboard` permission. What follows describes them as M24 built them; M32 rebuilds them in the mother. The ranking's pure functions stay in `packages/domain/src/analytics/leaderboard.ts`.
- **Leaderboard (cross-org, M24; now the mother's):**
  - compares normalized metrics: month-over-month revenue growth %, delivery success rate, return rate, ROAS, CPDO, AOV growth, pickup time (D-322). Response time left with the Message Hub (D-290).
  - ranks each metric, plus a composite score with configurable weights (D-323)
  - org admins see other orgs' **normalized metrics and ranks only**, never their raw financials (D-023, built as D-324)
  - computed on read from the rollups through `erp_analytics`; the only cross-org reads are the analytics module's (D-329)
- **Insights:**
  - rule-based suggestions, pure functions in `packages/domain/src/analytics/insights.ts` (D-326), e.g. "return rate outside Dhaka is 9 pp above your usual → require an advance delivery charge for outside-Dhaka COD". Since M31 a month is measured against the brand's own three months before it (`insightBaseline`), never against other brands (D-471); the narrative's payload (v2) carries no rank
  - an optional LLM narrative behind the flag `analytics.llm_narrative`, generated only from an allow-listed metrics payload (no PII) and cached daily; only a fake provider exists (D-327)
- **Export:** the brand's daily rollup as CSV or XLSX (D-328), with each day's sales appended (D-1032).

---

## 19. Realtime event catalog

### Transport and authorization

- Socket.IO namespace `/rt` on the API, with the Valkey adapter so it works across multiple instances.
- The handshake authenticates with the session cookie. The **server** puts the socket in rooms based on the user's memberships; clients never choose rooms.

### Rooms

- `user:{userId}`
- `org:{orgId}:role:{role}`
- `org:{orgId}:branch:{branchId}`
- `reseller:{resellerId}`
- `super`

### Rules

- Emit only after commit, from the outbox dispatcher.
- Payloads contain ids plus only those display fields every recipient role is allowed to see: never cost, never full addresses.
- Clients refetch details over REST, where authorization is enforced.
- Throttle high-frequency events to at most one per second per key.
- Every event type has a Zod schema in `packages/contracts/src/events.ts`.

### Catalog

| Event                                                            | Rooms                                                                                                                                                             | Payload                                                | Purpose                                   |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------- |
| `order.created`                                                  | `org:role:sales`, `org:role:org_admin`                                                                                                                            | id, order_no, channel, total, created_at               | New-order alert; starts the pickup timer  |
| `order.assigned` / `order.claimed`                               | `org:role:sales`, `user:{assignee}`                                                                                                                               | id, assignee                                           | Queue ownership                           |
| `order.status_changed`                                           | `org:role:sales`, `org:role:warehouse`<br>`org:role:accounts` (delivered and returned only)<br>`reseller:{id}` (reseller orders)<br>`org:branch:{b}` (POS orders) | id, from, to, at                                       | Live lists and dashboards                 |
| `order.edited`                                                   | `org:role:sales`, `org:role:warehouse`                                                                                                                            | id, order_no, at                                       | Live lists; ncom.bd hears its edits       |
| `order.offered` / `order.offer_closed`                           | `user:{offeree}`                                                                                                                                                  | offer id, order id, order no, deadline                 | The offer card (M41, D-717)               |
| `order.acted_over_owner`                                         | `user:{owner}`                                                                                                                                                    | order id, order no, actor, act                         | Somebody worked on your order (D-710)     |
| `order.released`                                                 | `org:role:sales`, `org:role:org_admin`, `org:role:branch_manager`                                                                                                 | id, order_no                                           | Back in New (D-712)                       |
| `team.presence_changed`                                          | `org:role:org_admin`, `org:role:branch_manager`                                                                                                                   | user id, state, paused                                 | The team board; auto-assign (D-713)       |
| `order.fraud_flagged`                                            | `org:role:sales`, `org:role:org_admin`                                                                                                                            | id, trust_score, decision                              | Review queue                              |
| `delivery.updated`                                               | `org:role:sales`, `reseller:{id}`                                                                                                                                 | order id, normalized status, at                        | Tracking view                             |
| `delivery.booking_failed`                                        | `org:role:sales`, `org:role:org_admin`                                                                                                                            | order id, courier, error code                          | Fix and retry                             |
| `settlement.imported`                                            | `org:role:accounts`                                                                                                                                               | batch id, totals, exception count                      | Reconciliation                            |
| `stock.available_changed`                                        | `org:role:sales`, `org:role:warehouse`; Beownz resellers for Beownz SKUs (throttled)                                                                              | sku id, location id, available                         | Live availability                         |
| `stock.low`                                                      | `org:role:org_admin`, `org:role:warehouse`                                                                                                                        | sku id, location, available, reorder level             | Replenishment                             |
| `wallet.balance_changed`                                         | `org:role:accounts`, `org:branch:{b}` (branch wallets)                                                                                                            | account id, balance                                    | Cash position                             |
| `approval.requested`                                             | `user:{each eligible checker}`                                                                                                                                    | request id, type, amount                               | Approvals inbox                           |
| `approval.decided`                                               | `user:{requester}`                                                                                                                                                | request id, decision                                   | Status                                    |
| `target.progress`                                                | `user:{employee}`, `org:role:hr`                                                                                                                                  | target id, achieved, pct                               | Progress widgets                          |
| `leaderboard.updated`                                            | —                                                                                                                                                                 | —                                                      | Removed with the leaderboard (M31, D-471) |
| `payout.updated`                                                 | `reseller:{id}`, `org:role:accounts`                                                                                                                              | payout id, status                                      | Reseller portal                           |
| `investor.withdrawal.updated`                                    | `user:{investor user}`                                                                                                                                            | request id, status                                     | Investor portal                           |
| `pos.sale_synced` / `pos.sync_conflict`                          | `org:branch:{b}`                                                                                                                                                  | sale id / conflict id                                  | POS status                                |
| `loan.instalment_due`                                            | `org:role:accounts`, `org:role:org_admin`                                                                                                                         | loan id, instalment id, seq, due, amount               | Loan reminder in the inbox (D-300)        |
| `inbox.message_received`                                         | `org:role:sales`, `org:role:org_admin`, `user:{assignee}`                                                                                                         | conversation id, channel, assignee, at, direction      | Live inbox (M42, D-743; direction D-764)  |
| `inbox.message_status`                                           | `org:role:sales`, `org:role:org_admin`                                                                                                                            | conversation id, message id, status                    | Sent, delivered, read, failed             |
| `inbox.conversation_changed`                                     | `org:role:sales`, `org:role:org_admin`, `user:{assignee}`, `user:{previous}`                                                                                      | conversation id, assignee, status, at                  | Taken, released, handed over, closed      |
| `inbox.owner_overridden`                                         | `user:{owner}`                                                                                                                                                    | conversation id, owner, actor, action                  | The owner is told (D-737)                 |
| `inbox.conversation_offered` / `inbox.conversation_offer_closed` | `user:{offeree}`                                                                                                                                                  | offer id, conversation id, person, deadline or outcome | The dock's conversation card (D-748)      |
| `inbox.contact_updated`                                          | `org:role:sales`, `org:role:org_admin`                                                                                                                            | contact id, up to ten conversation ids                 | A name or photo from Meta (M44a, D-761)   |
| `notification.created`                                           | `user:{id}`                                                                                                                                                       | notification id, title key                             | In-app inbox                              |
| `job.failed`                                                     | `org:role:org_admin`, `super`                                                                                                                                     | job type, ref, error code                              | Operations                                |

---

## 20. Background jobs

Jobs run on pg-boss, with queues named `module.action`.

- Every job is idempotent, retries with exponential backoff and has a dead-letter queue.
- A job that lands in the dead-letter queue emits `job.failed`.
- Cron schedules run in Asia/Dhaka time.

| Queue / cron                      | When                                                                                         | Notes                                                                              |
| --------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `delivery.book_parcel`            | On event                                                                                     | 5 retries, then dead-letter → booking_failed                                       |
| `delivery.process_webhook`        | On receipt                                                                                   | Raw payload is stored before processing                                            |
| `delivery.poll_status`            | Every 30 min for stale active parcels                                                        | Respects courier rate limits                                                       |
| `delivery.import_settlement`      | On upload or API fetch                                                                       | Needs approval before posting                                                      |
| `inventory.reconcile_levels`      | Nightly 02:00                                                                                | Drift alert                                                                        |
| `crm.schedule_segments`           | Nightly 02:30, one `crm.score_segments` per brand                                            | Segments replaced, never accumulated (D-211)                                       |
| `crm.schedule_greetings`          | Daily 09:00, one `crm.greet_occasions` per brand                                             | One greeting per buyer per occasion per year                                       |
| `marketing.schedule_spend_import` | Daily 06:00, one `marketing.import_meta_spend` per brand                                     | The last three days, re-imported (D-254)                                           |
| `marketing.import_meta_spend`     | From the schedule, or on request                                                             | Idempotent per (campaign, day) (D-252)                                             |
| `marketing.capi_delivered`        | Enqueued in the delivering transaction                                                       | One Purchase per order, sent once (D-262)                                          |
| `analytics.rollup`                | On order events, per org per 10 s bucket                                                     | Rebuilds the org's days, idempotent (D-320)                                        |
| `analytics.schedule_rollup`       | Nightly 03:00, one `analytics.rollup` per brand                                              | The last 7 days (D-320)                                                            |
| `hr.refresh_target_progress`      | On an order status change, per brand per 10 s bucket                                         | Recomputes; `target.progress` on change (D-279)                                    |
| `loans.schedule_reminders`        | Daily 10:00, one `loans.remind_instalments` per brand                                        | Once per instalment, in-app and SMS (D-300)                                        |
| `notify.send`                     | On demand                                                                                    | Respects quiet hours                                                               |
| `files.process_image`             | On upload                                                                                    | sharp variants, EXIF stripped                                                      |
| `packing.purge_videos`            | Daily 04:15                                                                                  | Videos past expiry; uploads unattached for 24 h                                    |
| `files.remove_object`             | After the deleting commit                                                                    | The stored bytes of a deleted file                                                 |
| `packing.camera_cut`              | When an IP camera's packing window closes (D-672)                                            | Worked by the camera process, not the worker                                       |
| `orders.offer_dispatch`           | A decline, a release, auto-assign switched on (M41)                                          | Offers one order, or every waiting one (D-717)                                     |
| `orders.offer_expire`             | An offer's deadline (`startAfter`)                                                           | Lapses it and offers the next person                                               |
| `orders.offer_sweep`              | Every minute, every brand                                                                    | Missed deadlines; orders waiting for someone                                       |
| `courier.review_offer_dispatch`   | A review opened, declined or released (M58)                                                  | Offer the review to the right person                                               |
| `courier.review_offer_expire`     | An offer's deadline                                                                          | Lapse it and move the review on                                                    |
| `courier.review_offer_sweep`      | Every minute, every brand                                                                    | Missed deadlines; reviews waiting for someone                                      |
| `inbox.offer_dispatch`            | A new message in a conversation nobody has, a decline, a release (D-748)                     | Offers one conversation, or every waiting one                                      |
| `inbox.offer_expire`              | A conversation offer's deadline (`startAfter`)                                               | Lapses it and offers the next person                                               |
| `inbox.offer_sweep`               | Every minute, every brand                                                                    | Missed deadlines; waiting conversations; withdraws offers where auto-assign is off |
| `inbox.fetch_profile`             | After a Messenger or Instagram message from someone never asked about, or not for three days | Their name and photo from Meta's User Profile API (M44a, D-761)                    |
| `inbox.profile_sweep`             | Every six hours, every brand                                                                 | Queues the people who wrote in 30 days whose photo may have expired                |
| `ops.backup_verify`               | Weekly (staging)                                                                             | Restore to a scratch database and verify                                           |

---

## 21. Integrations

| Integration                                      | Phase       | Interface                       | Notes                                                      |
| ------------------------------------------------ | ----------- | ------------------------------- | ---------------------------------------------------------- |
| Couriers (Steadfast, Pathao, RedX; others later) | 1–2         | CourierAdapter                  | Official docs and user credentials only                    |
| Delivery records (Steadfast fraud check, D-918)  | 1–2         | CourierAdapter.deliveryRecord   | Cached 30 min per phone, no table                          |
| Cloudflare Turnstile, R2                         | 1           | —                               |                                                            |
| BD SMS gateway                                   | 2           | SmsProvider                     | Branded sender IDs need approval, so apply early (D-012)   |
| Advance payment gateway (bKash or aggregator)    | 2, optional | PaymentProvider                 | Only if the client wants online collection (D-013)         |
| Meta Marketing API, Conversions API              | 3           | MetaGateway (unverified, D-257) | System-user tokens per org, sealed                         |
| Biometric attendance                             | 3           | AttendanceImporter              | CSV first                                                  |
| LLM for insight narratives                       | 4, optional | InsightNarrator                 | Metrics only, feature-flagged                              |
| Meta messaging (Messenger, Instagram, WhatsApp)  | M42         | MessagingGateway                | One signed webhook in, replies by a job (D-731, D-732)     |
| WhatsApp Cloud API templates                     | 5           | WhatsAppProvider                | For templated notifications if Chatwoot doesn't cover them |

Rules for every integration:

- Every adapter has a fake implementation for tests and local development.
- Secrets come from config.
- Outbound calls run only in workers. The exceptions are synchronous fraud cache reads and Turnstile verification.
- Log request ids. Never log secrets or full PII.

---

## 22. Files and documents

- **Storage driver:** an interface with a `local` driver (development and tests) and an `r2` driver (staging and production).
  - Private bucket (receipts, invoices, legal documents, KYC, payslips): served only through short-lived signed URLs after an authorization check. The generic `GET /v1/files/:id/download` serves a file someone else uploaded only to a holder of the purpose's ability across the brand; a narrower holder reaches such a document through the owning module's route, which checks the row first (D-413).
  - Public bucket (product images, landing page assets): served through the CDN.
  - Packing videos (M38b, D-613): purpose `packing-video`, never public, `video/webm` or `video/mp4` up to 90 MiB, read only through the order's packing record under `read PackingVideo`, deleted seven days after the order ends (D-612).
  - An IP camera's packing video (M38c, D-672) is produced on the server, not uploaded: the camera process joins the buffered segments into MP4 parts of at most 86 MiB and keeps each through `FilesApi.storeProduced` (the same type, ceiling, purpose and sniffing checks as an upload; the row, the bytes and the stored mark each on their own, no transaction across the write), owned by the packer who made the first accepted scan. Retention, the orphan sweep and playback treat it like any other packing video.
  - The brand website's images (M33, D-507): `GET /media/<org id>/<file id>/<thumb|card|full>` serves the re-encoded sizes of a stored, public file whose purpose is `product-image`, `category-image` or `storefront-image`, with a year's immutable caching; every other file is the same 404. Never an original.
- **Uploads:**
  - presigned PUT, with size and MIME limits; the finalize reads at most the type's ceiling (D-417)
  - each upload creates a `files.objects` row with sha256, owner and visibility
  - images are re-encoded with sharp into thumb (160), card (640), full (1600) and xl (2560, D-1052) sizes, WebP at quality 82 (xl 88), with EXIF stripped
- **PDFs:**
  - HTML templates are rendered on the server and converted by **Gotenberg** (headless Chromium), at their exact paper size (to Chromium's 1/75-inch print grid): invoices and payslips A4, the packing slip A4 or A5, parcel and courier labels 4 × 6 in, stickers their roll or sheet (D-752)
  - in formal English with money as `Tk 1,250.00` through `takaText` (D-750, D-751), set in Inter alone, uploaded with each page; a buyer's own Bangla text falls back to the renderer's Noto Sans Bengali (D-753)
  - black ink, 1 px rules, tabular figures on amounts: they print cleanly on laser and thermal printers alike
  - the order's documents lead with the order number and its Code 128 barcode (the code the packing station opens), the cash to collect, and the recipient large and bold, then the courier and its numbers, the items and the totals (D-752)
  - templates: invoice, packing slip, parcel label, courier label, the QR label sheet, stickers, reseller invoice, payslip, statements
  - every printed document, the till's receipt included, ends with one small centred line, the developer's credit `Developed by tech.enfinito.com` (`DOCUMENT_CREDIT`, D-956); on a sticker it is the layout's last row and the first to give way
  - every template takes the active org's `brand` block (§24) for legal name, address, VAT number and footer, and the logo (the block's, else the website's, D-754). The reseller invoice substitutes the reseller's business name (§13).

---

## 23. API conventions

- **Resources:** REST under `/v1` with plural kebab-case resources.
- **Lists:**
  - cursor pagination: `?cursor=&limit=50`, maximum 200
  - Zod-validated filters
  - a whitelist of sortable fields
- **Errors:** RFC 9457 problem+json, with stable `code`s from `packages/contracts/src/errors.ts`, e.g. `STOCK_INSUFFICIENT`, `ORDER_TRANSITION_INVALID`, `PERIOD_CLOSED`, `APPROVAL_REQUIRED`. Until M04, error bodies carry `{ code, message }` (D-087).
- **Idempotency:** mutations accept an `Idempotency-Key` header, stored for 24 hours per user and route.
- **Typed client:** OpenAPI is generated from the contracts, and `packages/api-client` is regenerated from it. CI fails on drift. Frontends use only the generated client.
- **Public API** (`/public/v1/*`):
  - a per-site API key
  - an HMAC signature over body + timestamp, with a 5-minute window
  - a Turnstile token for browser forms
  - rate limits per IP and per phone
  - an idempotency key is required
- **Webhooks** (`/hooks/v1/<provider>`): verify per provider, keep the raw body, return 2xx fast, and process in a worker.

---

## 24. Frontend conventions

### Core stack

- React + TypeScript on Vite
- TanStack Router: typed routes, with filters kept in URL search params
- TanStack Query for server state
- React Hook Form with the shared Zod schemas
- TanStack Table for grids

### Design principles (D-033)

Staff operate this product for eight hours a day, so "premium" here means confidence and calm, not decoration. Five rules settle every visual question:

1. **Restraint.** Neutral chrome, one accent. Colour carries meaning -- status, money direction, destructive -- and is never decoration. A rainbow ERP reads cheap and makes status colours meaningless.
2. **Density that respects the operator.** Table rows are 36 px, not 64. Compactness comes from a tight type scale and line height, never from removing breathing room around the content region. More rows on screen is a feature, not a compromise.
3. **Depth by hairline, not shadow.** 1 px low-contrast borders separate regions. Shadows appear only on floating layers: popover, dialog, command palette, toast.
4. **The keyboard is the premium feature.** A command palette, visible shortcut hints and a focus ring you can actually see. The order desk's 30-second target depends on this, not on decoration.
5. **Every state is designed.** Loading, empty, error and permission-denied are screens, not afterthoughts. Skeletons are shaped like the content they replace; a bare spinner is a last resort.

### Design tokens

Tokens live in `packages/ui/src/styles/tokens.css` and reach components through the Tailwind preset. No component hard-codes a colour, radius, shadow or duration.

- **Colour is OKLCH**, as CSS custom properties. Every semantic role (`--background`, `--foreground`, `--muted`, `--border`, `--ring`, `--primary`, `--destructive`, `--success`, `--warning`) has a light and a dark value. Accent shades are _derived_ from one hue and chroma pair, so changing an org's brand hue re-derives hover, active, subtle background, ring and foreground-on-accent with their contrast intact. This is what makes five brands cost one design system instead of five.
- **Type:** Inter for every word and numeral, self-hosted as subset woff2 with `font-display: swap`. The product is English only (D-750); Hind Siliguri stays in the stack, with a `size-adjust` that matches Inter, only to draw text a person typed in Bangla (a buyer's name or address).
- **Numerals:** `font-variant-numeric: tabular-nums` on every money value, quantity, metric tile and numeric table column. Money columns are right-aligned.
- **Radius:** one `--radius` (8 px) with derived `sm`/`md`/`lg`. **Spacing:** a 4 px base scale.
- **Motion:** 120-200 ms, ease-out, on enter, exit and state change only. Everything honours `prefers-reduced-motion`.
- **Themes:** light and dark are both first-class and maintained together. Dark is a designed theme, not an inversion. Theme follows the OS by default and is overridable per user.

### Accessibility floor

Enforced in CI wherever it is testable.

- Text meets WCAG AA contrast (4.5:1 body, 3:1 large text and UI boundaries) in both themes.
- Every interactive element is reachable and operable by keyboard, with a visible focus ring.
- Dialogs trap focus and restore it on close. Icon-only buttons carry accessible names.
- Hit targets are at least 40 px in the POS and portal (touch) and at least 28 px in the console (pointer).
- Colour is never the only signal: a status badge pairs its colour with a label.

### UI rules

- shadcn/ui and Tailwind only: no CSS modules, no inline style objects. shadcn components are re-tuned to these tokens when adopted, never left at library defaults.
- Icons from lucide-react only, at a consistent stroke width and size scale.
- Never use emojis as UI elements.

### Per-org branding (D-034)

`org.organizations.brand` (jsonb) holds `logo_file_id`, `logo_dark_file_id`, `accent` (OKLCH hue and chroma), `legal_name`, `address`, `vat_no` and `invoice_footer`. It drives:

- the console, portal and POS accent and logo for the active org
- the login screen when the org is known from the route or hostname (§6)
- every document template in §22: invoice, packing slip, label, reseller invoice, payslip, statements (printed in black ink, so the accent does not reach paper; the brand shows in its name and logo, D-752)

Chrome stays neutral in every org. The brand shows in the accent, the logo and the documents. Brand values are data, so adding a sixth brand is a row, not a release.

### Language (D-750, superseding D-036)

- **English only, everywhere** (the owner, 2026-10-11): the console, the till, the portals, every document, SMS, email and receipt. There is no language switch.
- Every string goes through `packages/i18n`, whose one locale is `en`. `scripts/check-i18n.mjs` fails on a missing key, on any catalogue but `en`, and on Bangla text in a value.
- Latin digits always. Bangla digits a person types into a phone or tracking field are still read.
- District and thana names are printed and shown in English (`name_en`); the `name_bn` columns stay as data for the website (D-756).

### Formatting

- Money on screens renders through `<Money>` / `formatMoney` (`৳1,23,456.78`); on paper and in messages through `takaText` (`Tk 123,456.78`, D-751)
- Dates display in Asia/Dhaka

### Permissions

The UI uses the shared CASL definitions to hide or disable controls. Security never depends on the UI.

### Order desk

- Keyboard-first, with shortcuts shown in the app
- Target: a trained agent enters an order in under 30 seconds

### Every screen

Handles loading, empty, error and permission-denied states. Routes are code-split.

### PWAs (portal, pos)

Installable, with an offline shell and web push (Android first).

---

## 25. Security

- **Authentication and sessions:**
  - as in §6
  - CSRF protection for cookie-authenticated mutations (Origin checks plus a double-submit token)
  - strict CORS and security headers
  - rate limits on login, OTP and the public API, per visitor address: `TRUSTED_PROXY_COUNT` hops are trusted (a hop function, since Fastify reads a bare number as "trust nothing", D-479), and every deployment reaches the API only through its proxy
- **Application-level encryption** (AES-256-GCM, key from the secret manager, key id stored for rotation) applies to:
  - national ID numbers
  - bank account and bKash payout numbers
  - investor KYC fields
- **Secrets** are never committed. `.env.example` lists names only.
- **Audit log:** every mutation records actor, org, action, entity, before/after (with sensitive fields redacted), IP and user agent.
  - Services write their entry inside the mutation's transaction (`AuditService.record(tx, …)`); the interceptor is a net for routes that do not, and strips cost fields before writing (D-064).
  - Redaction removes credential-named fields and masks phone numbers both under phone-named keys and anywhere in free text.
  - Switching org is audited into the org being entered. Better Auth's credential events (sign-in, second factor, 2FA changes, password set or changed, sign-out) are audited into every org the user belongs to, without the request body (D-066).
- **Controls:** maker-checker (§6) and period locks (§7).
- **Reviews:**
  - CI scans dependencies
  - Claude Code's `/security-review` runs at M02a, M02b, M03, M14b and M30
- **Backups:**
  - managed point-in-time recovery, plus a nightly logical dump to a second provider
  - the restore drill must be documented and actually performed before go-live
- **Privacy:**
  - mask phones in logs (017******89)
  - analytics exports and LLM inputs carry no PII
  - agent tracking is domain-only (§16)

---

## 26. Observability and operations

- **Logging:** pino structured logs carrying request id, org id and user id, with redaction: credential-named fields removed at any depth and every phone number in the written line masked (D-346).
- **Errors:** Sentry on the server, errors only, through one `reportError` seam (5xx, dead-lettered jobs, failed boots), scrubbed before sending and off without `SENTRY_DSN`. The SPAs' browser reporting is deferred (D-344).
- **Tracing:** OpenTelemetry traces and metrics over OTLP (incoming requests and outbound calls, URLs scrubbed), configured by the standard `OTEL_*` variables and off without an endpoint (D-344). Both start from `node --import ./dist/instrument.js`.
- **Health endpoints:**
  - `/health/live`
  - `/health/ready`, which checks the database (as `erp_app`), Valkey and pg-boss's schema; 503 names the failing check and nothing else (D-345). kamal-proxy gates a release on it.
- **Failed jobs:** a view in the console for super_admin, with retry.
- **Uptime and alerts:**
  - uptime monitoring
  - alert rules for job failures, stock drift, settlement exceptions, error-rate spikes and slow queries

---

## 27. Testing strategy

| Layer        | Tooling                                                | What it covers                                                                                                       |
| ------------ | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Unit         | Vitest                                                 | Everything in `packages/domain`                                                                                      |
| Property     | fast-check                                             | Money allocation, posting balance, WAC, reservations, schedules, target splits                                       |
| Integration  | Vitest + Testcontainers Postgres                       | RLS, grants, triggers, repositories and services with real transactions and concurrency                              |
| API          | Role-matrix tests generated from the permission matrix | `assertNoCostFields` on every catalog, order and stock response for non-cost roles                                   |
| E2E          | Playwright                                             | Each milestone's critical flows; the PWAs are also tested offline                                                    |
| Adapters     | Contract tests with recorded fixtures                  | Live sandbox tests run behind env flags and are skipped (with a note) when credentials are missing                   |
| Golden books | Scripted business days                                 | Supply → orders → deliveries → returns → settlements → payroll, asserting exact trial-balance, stock and P&L numbers |

`pnpm verify` runs format check, lint, typecheck, unit and integration tests, build, the migration-immutability check, the schema-drift check and the route-matrix gate. It must pass before anything merges to main.

---

## 28. Environments and deployment

- **Local:**
  - Docker Compose runs Postgres 17, Valkey and Gotenberg (Chatwoot optional from Phase 5)
  - `pnpm dev` starts every app
- **Staging and production** (Singapore region):
  - managed PostgreSQL with point-in-time recovery; the three roles are created by `bootstrap.sql` run by the provider's admin, which need not be a superuser (D-341)
  - one server image for the API and the worker (`infra/docker/server.Dockerfile`, D-340); production on two VMs, `web` (API, Valkey, Gotenberg) and `jobs` (worker), staging on one, deployed with Kamal (`infra/kamal/`, D-343)
  - console, portal and pos (static builds) on Cloudflare Pages by direct upload, each with a generated `_headers` (CSP and security headers, D-347)
  - Cloudflare in front: DNS, WAF, TLS (Full (strict) with an Origin CA certificate), Turnstile, R2
  - keep production off shared agency servers
- **Migrations** run as a release step using the owner role: `main.release.js`, run by Kamal's `pre-deploy` hook from the new image before anything boots, migrates under an advisory lock and installs the job queues (D-340). The app runs as `erp_app`; only the worker role holds the owner URL.
- **Backups:** point-in-time recovery, plus a nightly `pg_dump` as `erp_backup` (BYPASSRLS, read-only), encrypted, to a second provider (D-342).
- **Feature flags:** an `org.feature_flags` table (D-031), so unfinished modules can ship dark.
- **Preview:** before staging exists, the whole ERP can run on one Docker host (`infra/docker-compose.preview.yml`: Postgres, Valkey, Gotenberg, API, worker and a one-shot release step, behind the host's own nginx, which serves the SPAs and the API on one origin over HTTPS; `infra/preview/deploy.sh` deploys a commit), for people to try it; it is not production (D-352).
- **One ERP per brand (M31, D-474):** on the brands server each brand is its own Compose project `erp-<slug>` (`infra/brand/`), with its own Postgres 17, Valkey, Gotenberg, API, worker, files volume, `.env.brand`, nginx site and certificate. See §30.
- **Runbooks** in `docs/runbooks/`: deploy, rollback, restore, secret rotation, courier outage, month-end close, go-live, monitoring, queue policy, preview server, brand deploy.

---

## 29. Performance targets

| Operation                                            | Target                                               |
| ---------------------------------------------------- | ---------------------------------------------------- |
| Order desk customer lookup + fraud badge (cache hit) | p95 < 300 ms                                         |
| SKU search                                           | p95 < 200 ms on 20k SKUs                             |
| Order save                                           | p95 < 400 ms                                         |
| Public intake API                                    | p95 < 500 ms at 20 req/s sustained                   |
| Reports over 12 months of one org                    | p95 < 3 s (use rollups)                              |
| Console first load                                   | < 2.5 s on 4G; initial route bundle ≤ 250 KB gzipped |

---

## 30. One ERP per brand and the mother ERP

The owner's instruction of 2026-10-05 (D-469): every business gets its own ERP, with its own server processes, database and domain, and none of them ever presents itself as a child, connects to another brand or gives a clue that a mother ERP exists. A separate mother ERP lets the owner see and handle every brand. The code stays one codebase; this section is what changed for the brand's ERP (M31) and, below, the mother's (M32).

### A deployment is one brand (D-470)

- `ERP_BRAND_SLUG` names the deployment's brand. The API and the worker read every `org.organizations` row before they start and refuse unless the database holds that brand and no other real one; the training org (`is_training`) may sit beside it (`checkBrandDeployment`, `platform/brand/deployment.ts`). A switched-off second brand counts. The error names the problem for the operator.
- Unset keeps the many-brand mode the tests and local development use; nothing else changes with it.
- `pnpm db:seed --brand <slug>` (or `SEED_BRANDS`) seeds one brand: its chart of accounts with a hand-cash wallet, its head office and warehouse, and its delivery zones. `preview:seed --brand <slug>` and `preview:local --brand <slug>` do the same for a preview and keep its books checks.
- With the slug set, the login branding answers that brand whatever host or slug is asked about, and the trusted origins are `TRUSTED_ORIGINS` alone (no per-brand hostnames).
- Row-level security and `org_id` stay: they cost nothing with one brand per database, keep the training org apart, and removing them would be a rewrite with no gain.

### What left the brand's ERP (D-471)

`GET /v1/analytics/consolidated`, `GET /v1/analytics/leaderboard`, `GET /v1/accounts/reports/consolidated-wallets` and `GET /v1/accounts/reports/consolidated-profit-and-loss`, with their service paths, route-matrix entries, fixtures, OpenAPI operations and client methods; the console's all-brands dashboard, leaderboard and all-brands accounts screens, their tabs, palette entry and messages; the `Leaderboard` permission subject (the matrix now holds no `all` scope for any membership role). They answer 404. The insight rules measure a month against the brand's own three months before it, and the narrative carries no rank among brands. `erp_analytics` stays: it is how the mother reads a brand.

### White label (D-472)

Nothing a brand's staff, shoppers or website developer can see names the product's old name or another brand. The brand's own name comes from its `org.organizations` row at run time:

- the authenticator app's issuer and the sign-in text (`createAuth({ brandName })`), page titles (`document.title` from the branding or the till's receipt header), the login screens' name and legal line (nothing when no brand is known), recovery-code file names (`<slug>-recovery-codes.txt`), the payslip;
- browser-visible names are neutral: the CSRF cookie and header `erp_csrf` / `x-csrf-token`; local storage `erp-theme`, `erp-locale`, `erp-pos-locale`, `erp-portal-locale`, `erp-sidebar`, `erp-nav-groups`, `erp-palette-recent` (an older build's value is moved across once, matched by its shape, `packages/ui/src/lib/storage.ts`); the till's IndexedDB `erp-pos` (an older build's database on the origin is copied on every start in one transaction, and deleted only once the till holds it alone and the copy took everything in it; the till's browser tests hold queued sales through the move, an older tab left open included) and shell cache `erp-pos-shell-v1`; the intake headers `X-Api-Key`, `X-Api-Timestamp`, `X-Api-Signature` (the first integration's names still read); the OpenAPI title `ERP API` and its `x-ability` / `x-body-type` keys;
- copy that only made sense with several brands in one database is reworded;
- `pnpm check:white-label` (in `pnpm verify`) scans the built console, till and portal and the shared locale files for the old name (Latin and Bangla) and the brands' names, and fails on a published source map.

Internal names that never reach a browser stay: the `@elysium/*` packages, Nest symbols, deterministic-id namespaces and the HMAC derivation labels (changing one would invalidate every issued file URL and site key).

### The owner sign-in link (D-473)

The owner reaches a brand without a password of their own there:

- **Format** (`packages/domain/src/iam/owner-link.ts`, shared with the minter): `<payload>.<signature>`, base64url; the payload is `{ v, aud, sub, name, jti, iat, exp }`; Ed25519 over the payload's base64url text; at most 120 seconds long, 30 seconds of clock skew.
- **Brand side** (`modules/iam/owner-link.*`): `POST /v1/auth/owner-link { token }`, public, off (404) unless `OWNER_LINK_PUBLIC_KEY` (base64 SPKI DER, Ed25519) is set, which also needs `ERP_BRAND_SLUG`; rate-limited per address. It verifies the signature, then audience = `ERP_BRAND_SLUG` and the window, then spends the `jti` in `iam.owner_link_uses` (`on conflict do nothing`; pruned after a day), with the owner found or made in the same statement by `iam.accept_owner_link` (an owner-role function, migration 0105: the application role can neither write the single-use record nor set `is_super_admin` or `is_owner`), then opens the session inside Better Auth (`createOwnerSession`, a server-only endpoint no HTTP path reaches) so its row and cookie are a normal sign-in's, lands it in the brand and audits `auth.owner_link_signed_in`. Every refusal is the same 401; the reason is logged.
- **An owner** (D-476) is a super admin with `is_owner`, no password and no membership (triggers refuse both): never on the Staff screen, never given a role or an invite, and shown as "Owner" on orders and resets to everyone but another owner (`IamApi.ownersAmong`). An address that belongs to a staff account or a local super admin is never taken over.
- **Staff by name** (D-898): a record keeps a person's id and every screen shows their name, never the id. The server names people through `IamApi.nameBook` (whoever holds or ever held a role in the brand and every super admin, enabled or not; an owner is "Owner"); the console names any other id through `GET /v1/staff-names` (`useStaffNames`), an owner's name only to another owner.
- **Staff lifecycle** (D-1023): revoking the last active role releases live terminal, scanner and desk/hub assignments, open desk-order and inbox ownership, and unanswered offers in the same brand transaction; completed history remains attributed. The phone extension and the employee record's sign-in link are kept: missed calls are attributed through the one, payroll's target bonus and mistakes through the other. Permanent removal after deactivation requires three timed warnings and a typed name; it erases sign-in credentials and account profile and keeps an immutable anonymous `Deleted staff` identity for history. Shared-brand accounts and super admins must not be removed through this flow. Earlier inactive assignments are repaired by migration 0178.
- **The session** (`iam.sessions.owner_link`, only an owner's, fixed at creation by a trigger) passes the enrolment wall — the minter enforced the second factor — lasts two hours from creation and is never extended: the cookie is a "don't remember me" one, and `resolveIdentity` refuses an owner-link session older than two hours whatever its expiry says.
- Nothing in the brand's code or copy names a mother ERP: it is an "owner sign-in link".

### Deployment shape (D-474, D-475)

`infra/brand/`: `docker-compose.brand.yml` (project `erp-<slug>`), `.env.brand.example`, `new-brand.sh <slug> <admin-host>` (fresh secrets, the next free loopback port), `nginx-brand.conf` (the admin host: console `/`, portal `/portal/`, till `/pos/`, and `/v1`, `/api/auth`, `/public/v1`, `/storefront`, `/media`, `/health`, `/socket.io` to the API), `deploy.sh` and `server-deploy.sh` (one brand or all), and `nginx-website-admin-redirect.conf`. The admin host defaults to `admin.<brand domain>`, and the website's `/admin` redirects there. Cookies are scoped to the admin host (`APP_DOMAIN`), never the website's domain. `docs/runbooks/brand-deploy.md`.

### The mother ERP (M32)

A separate website, server and database for the owner and the people the owner trusts (D-480). The brands never call it and never learn it exists.

- **Apps.** `apps/mother-server` (NestJS on Fastify; API, worker and CLI entrypoints) with its own database `elysium_mother` (roles `mother_owner` and `mother_app`; migrations in `apps/mother-server/migrations`, append-only audit trigger), and `apps/mother-console` (React + Vite on `@elysium/ui`, its own bn + en catalogue, D-494). `packages/mother-shared` holds the request schemas, error codes, wire shapes and pure arithmetic (D-495). No brand workspace depends on a mother package (`scripts/mother-separation.test.mjs`).
- **People** (D-487 to D-489). Better Auth with TOTP required for everyone and asked at every sign-in (no trusted devices), no sign-up, 8-hour sessions, every sign-in audited. `mother:bootstrap` makes the first owner; owners invite others. An owner's two-step reset is asked by one owner and decided by a third; `mother:people reset-two-factor` is the break-glass path.
- **My account** (M40, D-701 to D-705). Each owner changes their own name, password, two-step sign-in and devices through `/v1/account`, never through Better Auth's own account routes, which are closed (`DISABLED_AUTH_PATHS`, among them `/two-factor/disable`) or, for the factor routes, walled from an enrolled session. Whatever changes how a person signs in asks for both factors: the password and a code held now. A password change signs the other devices out unless the owner unticks it. Two-step sign-in cannot be turned off: it moves to a new phone in two steps (proof now, then the new phone's first code; the old phone works until then; the other devices can be signed out with it) and its recovery codes are renewed and shown once. Devices lists every session with the browser and system, a masked address, signed-in and last-active times (`auth.sessions.last_active_at`, touched at most once a minute), this one marked; one or all others can be signed out. Every change is audited; each check runs under the person's lock, and five wrong answers in fifteen minutes stop the checks for that person.
- **Reading a brand** (D-481 to D-483, D-690, D-700). The brand registry holds each brand's slug, name, admin URL and an `erp_analytics` read connection sealed with AES-256-GCM (`MOTHER_SECRETS_KEY`). A brand is added, its connection changed and its owner-link key made or replaced only on the mother's server, by the operator's CLI (`brands add`, `set-connection`, `rotate-key`, with `list` and `test`), the connection read from the environment and shown only as its fingerprint; the API has no route for any of the three. The path is an SSH tunnel to a tunnel-only account on the brands server, limited to the brands' reporting ports, which a brand publishes on 127.0.0.1 only when its `.env.brand` sets `BRAND_REPORTING_DB_PORT` (D-499). The brand's migration `0131_reporting_reads` grants `erp_analytics` only non-personal, non-cost columns. Before every read the mother checks the brand's applied migrations against its own journal and refuses a mismatch.
- **Pulled figures** (D-484 to D-486). The worker pulls every 10 minutes and nightly, one job per brand: `brand_daily`, `brand_daily_channel`, `brand_daily_campaign` and a `brand_snapshot` (cash by wallet kind, stock value, courier COD, payables, receivables, open orders, head count, SKUs). A brand that fails keeps its last figures, shown with their age.
- **Screens.** Overview (totals and a row per brand for today, the week, the month or a range; a trend chart with a line per brand, D-496), leaderboard across brands (D-322's rules, D-492), brand pages with live lists read straight from the brand, accounts across brands from each brand's ledger (D-493), Brands (says that brands are added on the server; rename, staff console address, read or not, test the connection, read again), People, My account, Activity.
- **Owner links** (D-490). "Open <brand> ERP" mints the 60-second, single-use assertion of the format above for the brand's slug with the brand's private key (sealed in the registry), opened at `<admin URL>/owner-link#token=…` with no Referer. The brand holds only the public key.
- **Deployment** (D-491, D-497, D-498). One origin behind nginx (`Referrer-Policy: no-referrer`, CSP `script-src 'self'`); `infra/mother/` and `docs/runbooks/mother-deploy.md`. Brands and the mother deploy from one commit, brands first.

---

## 31. The brand's website, run from its ERP

M33 (D-500 to D-512), after D-469: each brand's ERP is its website's back office, and the
website keeps no database of its own. This section covers what a shopper **looks at** and, from
M34, what a shopper **buys**; offers, campaign links, tracking and the ncom.bd connector (M35)
and the website's conversion (M36) build on it. Landing pages are ncom.bd's (D-550): the ERP
builds none, and §17 stays out of scope.

### The module

`storefront` owns the `storefront` schema (tenant tables, RLS from `tenantTableSql()`,
composite foreign keys):

- `settings`, one row per brand: site information, social links, announcement bar, promo
  banner, testimonials, the shipping rule and the payment methods, as JSON sections validated by
  the contract schemas and parsed defensively (a section that does not parse falls back to its
  default). No row means the defaults, which name nothing but the brand itself.
- `web_locations`: where the website sells from (default: the brand's first active warehouse,
  the order desk's own default).
- `hero_slides`, `nav_items` (link, category or dropdown; two levels; only a dropdown holds
  items), `size_charts`, `legacy_ids (kind, legacy_id, erp_id)` for M36's importer and M35's
  connector, and `site_keys`.

The website fields of a product and a category are catalog columns (D-500, D-501):
`web_visible` (separate from `status`, off for a new product), `featured`, `new_arrival`,
`gender`, `material`, `care_instructions`, `tags`, `size_chart_id`, `seo_title`,
`seo_description` and `previous_slugs`; a category gains `web_visible`, `featured`, `gender`,
`description` and a picture. `previous_slugs` is written by a trigger only: a slug a product
leaves joins its history, and a slug a product takes is released from every other product's
history, so an address is in at most one place and a redirect never chooses
(`packages/domain/src/storefront/slugs.ts` is the same rule, property-tested).

The module reaches the catalog, inventory, the delivery zones and the files only through
`CATALOG_API`, `INVENTORY_API`, `ORDERS_API` and `FilesService` (invariant 12), and exports
`STOREFRONT_API` (web locations, the shipping rule, old ids) for M34 to M36. The rules are pure
functions in `packages/domain/src/storefront/`: `availableForWeb`, `storefrontPrice`, the slug
history, the shipping rule, the list's parameters and cursor, tags, safe links, size charts,
the category tree and the menu.

### The read API

`/storefront/v1/*`, server to server (`docs/storefront-api.md`): products (filters, sorts,
cursor or numbered pages with a total), a product by slug (variants with live availability at
the web locations; an old slug answers `{ redirect: { slug } }`), the category tree, search, the
site in one answer, a size chart, districts and thanas.

- **Who may read.** A website key (`pk_<org id>_…`) and `sha256=HMAC(secret, timestamp.METHOD.
path?query)` in `X-Api-Key`, `X-Api-Timestamp`, `X-Api-Signature`, ±5 minutes; a write (M34)
  adds the idempotency key and the raw body. The secret is derived from the intake's master key
  under the website's own label, so it is never stored, a landing-page key cannot read and a
  website key cannot post landing-page orders (D-509). Every failure is the same 401. The key
  id names its org, so the lookup runs inside that org's `withOrg()`: no cross-org read.
- **What it may send.** Every answer passes `serializeForStorefront`: an allow-list
  (`STOREFRONT_VISIBLE_FIELDS`) applied at every depth, then the cost deny-list. The cost sweep
  drives every signed route (invariant 5).
- **Money** is `{ poisha, taka }` strings. **Availability** is
  `Σ max(0, on_hand − reserved)` over the web locations, read live on every call (D-510).
- **Caching.** `ETag` over the bytes, `Cache-Control: private, max-age=30,
stale-while-revalidate=300`, `304` on a match; `site` is also kept thirty seconds per brand in
  the process and forgotten on every write through it.
- **Rate limits** per source address before the signature and per key after it (Valkey, D-056's
  fallback; per-process counters refused in production).
- **One transaction per answer.** Everything an answer reads (catalog, inventory, files, the
  module's own tables) goes through the caller's `tx`; a second `withOrg` inside one would hold
  a pooled connection while waiting for another, and ten concurrent shop pages would starve the
  pool (the M33 ledger audit's H1, tested with 24 concurrent signed reads).
- **Audit.** Issuing and revoking a website key and saving the settings write their audit rows
  inside the same transaction; a settings row records the delivery fees, the payment switches,
  the web locations and the Site URL under names the audit's redaction leaves alone.
- **From the server** (D-582). `node dist/main.admin.js website-key --label …` issues a key
  through the same service method as Website → Connection and prints only
  `ERP_SITE_KEY_ID=…` and `ERP_SITE_SECRET=…` on stdout, for piping into the website's env
  file; `website-site-url --url https://…` saves Settings' Site URL through the same lock, merge
  and audit as a console save. Both act for `ERP_BRAND_SLUG` (else the database's one brand)
  as the system actor `system:admin-cli`, with `via: 'cli'` on the audit row.

### Images

`GET /media/<org id>/<file id>/<thumb|card|full|xl>` (§22, D-507, D-1052): public website images only, the
re-encoded sizes only, a year's immutable cache. A found variant's key and hash are kept ten
minutes in the process and each address may ask 1,200 times a minute, so a flood that skipped
the CDN cannot starve the API's pool. Only the people who manage the website may upload a
`storefront-image` or `category-image` (`createRequires` in `files.policy.ts`): a public image
is served on the brand's domain the moment it is stored. The storefront API hands out absolute URLs
under `STOREFRONT_MEDIA_BASE_URL` (default `API_PUBLIC_URL`), so a CDN can sit in front.

### The console

**Website** (Sell group; `read Storefront`): Settings (a section per form, each with its own
Save), Hero slides and Menu (drag or arrows to reorder), Size charts (a grid editor) and
Connection (keys: the secret shown once, revoke). The product page's **Website** card and Catalog
setup's **Website** dialog per category write the catalog's web fields under
`update Storefront`: org_admin and marketing decide what the website shows; the catalog itself
stays org_admin's (D-508).

The slug triggers read and release other products of the same brand under row-level security,
so anything that writes products in bulk (M36's importer) must write them inside that brand's
`withOrg()`: under `withSystem` with no org set, the history would not see the other products.

### Prices on the website (M39b)

D-640. A variant's shown price is `storefrontPrice`: the live flash offer that undercuts the
shelf price (`bestFlashOffer` on `PromoApi.liveFlashOffers`, the same choice the cart charges
by), else the shelf price; struck through is, with a flash price, the higher of the shelf price
and the regular price, without one the regular price, else nothing. The product page's variants,
the cards (`price.min`/`max` are what a shopper pays now; `compareAt` sits beside the lowest;
`onSale` when any size is discounted) and the cart's lines all use it. The `onSale` filter
lists products with an active SKU whose regular price is above its price or which a live flash
sale undercuts (promo's live offers reach the catalog's filter as data,
`PromoApi.liveFlashSkuPrices`). The product page also groups its photos by colour
(`galleries`, each image's `colour`).

### Buying (M34)

D-520 to D-539. The website's server prices carts, places orders, signs shoppers in and starts
online payments through signed `POST` and `PATCH` routes under the same prefix and keys
(`docs/storefront-api.md`). The ERP sets no cookie for the website and keeps no shopper session:
the account routes answer with an account id and the website keeps its own session.

- **Tables** (`storefront` schema, RLS, composite foreign keys): `customer_accounts` (one per
  lower-cased email per brand, bcrypt hash, verified-at, `google_sub` allowed only once
  verified, linked to `sales.customers`), `account_codes` (HMAC of the email code or SHA-256 of
  the reset token, expiry, tries, used once), `web_orders` (the website's facts about an order:
  account, email, locale, payment method; written once), `order_view_tokens` (SHA-256),
  `checkout_submissions` (idempotency: key, request hash, order), `gateway_settings`
  (SSLCommerz per brand, the store password sealed) and `payment_sessions` (our transaction
  id, amount, status `initiating → ready → validating → paid | refused`, or `failed`,
  `cancelled`, `expired`). `notify` gains `email_settings` and `emails` (the outbox and log).
- **Pricing.** `quoteCart` in `packages/domain/src/storefront/cart.ts` is the one rule for the
  quote and the checkout: shelf or flash price per line, M35a's `quoteDiscounts` on the charged
  prices and the delivery fee, the website's zone fee and free-shipping threshold, and the
  total the order's COD will equal (property-tested against `computeOrderTotals`).
- **The checkout** is one `withOrg` transaction: claim the idempotency key, re-price and refuse
  a moved figure (`409 CART_REPRICED` with the new quote), create the order through
  `OrdersApi.createOrder` (`channel = website`, `pending`), hold its stock at one web location
  with the atomic conditional reserve (`stock_held_at`), `redeem` the discounts, then
  `claimFlashUnits`, write `web_orders` and the view token, queue the "placed" email, and for
  SSLCommerz the 60-minute unpaid timer. A held order's confirm reserves nothing and its
  pending cancel releases the hold: the state machine takes `stockHeld` (D-532, invariant 7).
- **Payments.** `init` records a session and enqueues `storefront.sslcommerz_open`; the worker
  calls SSLCommerz with no transaction open (invariant 6) while the route waits on the row
  outside any transaction. The shopper's return (relayed by the website) and the public IPN
  (`/storefront/ipn/sslcommerz/<org id>`) only move the session to `validating` and enqueue
  `storefront.sslcommerz_validate`, which
  asks the Order Validation API and accepts VALID or VALIDATED for this transaction, in BDT,
  for exactly the session's amount, which must still be what the order collects
  (`judgeValidation`). Accepted, it becomes a verified `sslcommerz` advance through
  `OrdersApi.recordGatewayAdvance` and §7's advance posting into the SSLCommerz clearing
  wallet, and the COD drops by it (D-526). Money SSLCommerz took that the order does not accept,
  or that lands on an ended order, is booked the same way and owed back in full. A sandbox
  store takes no money unless the installation allows it. `storefront.expire_unpaid` cancels an
  online order still pending and unpaid after 60 minutes, never while a payment is being checked.
  The console's lists of accounts, emails and payments need an org-wide reach (D-533).
- **Accounts.** bcrypt cost 12 (`bcryptjs`, which also checks the old site's `$2a$`/`$2b$`
  hashes), email codes as HMACs under a key derived from `INTAKE_KEY_SECRET`, reset and view
  tokens as SHA-256 of 32 random bytes; Google links only to a verified address (D-522).
  Per-shopper limits count the `client.ip` the website signs into the body (D-534).
- **Email.** `notify`'s SMTP channel (nodemailer) per brand, English templates (D-750) in
  `packages/domain/src/notify/emails.ts`, written in the caller's transaction and sent by
  `notify.send_email` with the body sealed until sent (D-529, D-530).
- **Secrets.** `STOREFRONT_CREDENTIALS_KEY` seals the SSLCommerz and SMTP passwords and queued
  email bodies (AES-256-GCM, bound to brand, row and field); changing them is
  `update WebsiteCredentials`, org_admin only (D-528).
- **The console.** Website → Payments (SSLCommerz, the IPN address, the online payments),
  Email (the server, a test, the log) and Customers (the accounts); a website order's page
  shows its account and payments, a buyer's profile its website account.
- **The old site's shoppers.** `pnpm migration legacy-customers --org <slug> dry-run|commit
--file <users.json>` imports accounts with their bcrypt hashes and buyers by phone (D-531).

### Deletes and archives on the website (M39a)

- **An archived category takes its products off the website** until they are moved or it is
  restored (D-623): `webWhere` and a cart line's `sellable` require that no category above the
  product, its own included, is archived. A category only switched off the website still hides
  just itself and its subtree from the menu and the filter (D-501).
- **Size charts** (D-628): the usage names the products a chart is on (the console links them);
  **Empty and delete** gives them another chart, or none, through `CatalogApi.reassignSizeChart`,
  then deletes the chart, its grid kept in the audit row. A plain delete of a chart in use names
  its products in the refusal.
- **The menu**: deleting a dropdown deletes its items (0103's cascade); the console asks
  `GET /v1/storefront/nav-items/:id/usage` and says how many go, and the audit row keeps the
  item and every child. A category's menu entries move with the category's "Empty and delete".
- **Old ids** (`legacy_ids`) of a deleted category, product, variant, discount, flash sale or
  size chart are forgotten in the same transaction. A location the website sells from is kept
  until Website → Settings stops using it.
- **Flash sales**: an archived sale is switched off, leaves the list and every website read.
- **Campaign links** (M35b's `storefront.custom_links`, joined at integration) keep the
  category a link opens (its foreign key) and the products it highlights (its id list), switched
  off or not: the usage names the link by title and code (`campaign_links`), and neither a
  delete nor "Empty and delete" goes ahead, because a link already shared in ads is never
  re-pointed or trimmed by a delete. The person edits or deletes the link first, or archives.
- **ncom.bd** (§31's marketplace): a hold, live or ended, keeps the SKUs it held and the place
  it held them at (`marketplace_holds`, the marketplace module's checker); ncom's product
  listing leaves out an archived category's products, as the website does.

### Campaign links, tracking, the marketplace and packing (M35b)

D-551 to D-556. Four pieces the old website ran, now the ERP's:

- **Campaign links** (`storefront.custom_links`): a five-digit code per brand (unique, drawn
  at random, `^[1-9][0-9]{4}$`) on the shop, a category or a path of the site, with up to 24
  highlighted products, a banner and a pop-up (its picture a public `campaign-asset`), and a
  visit counter. The website reads one with `GET /storefront/v1/custom-links/{code}` and counts a
  visit with a signed `POST`. Console: Website → Campaign links (`Storefront`).
- **Tracking** — since M54 the tracking hub's (§11, D-959); what follows is M35b's design, kept
  for its history (`storefront.tracking_settings`, `storefront.tracking_events`): the Meta pixel and
  Conversions API and GA4 with its Measurement Protocol, per brand. The access token and API
  secret are sealed (`STOREFRONT_CREDENTIALS_KEY`). The website forwards its browser events
  (`POST /storefront/v1/events`); the ERP writes the log row with personal data already
  normalised and hashed (`packages/domain/src/storefront/tracking.ts`), the outgoing payload
  sealed, and enqueues `storefront.tracking_send` in the same transaction; the worker sends with
  no transaction open (invariant 6) and clears the payload. `Purchase` is the ERP's own, written
  in the checkout's and the ncom handover's transaction with event id `purchase_<orderNo>`; an
  SSLCommerz order's waits (`waiting`) until the payment is booked. `storefront.tracking_purge`
  drops rows past the brand's retention nightly. `STOREFRONT_TRACKING_PROVIDER=fake` (the
  default) records sends without making them; `live` needs `STOREFRONT_TRACKING_ENABLED=true`.
  Console: Website → Tracking, with the event log.
- **The ncom.bd connector** (module `marketplace`, schema `marketplace`; `docs/ncom-connector.md`):
  contract 1 under `/ncom/<org id>/…`, HMAC-signed both ways (`verifyNcomSignature`, ±300 s,
  raw body captured before parsing). Reads go through `CATALOG_API` (`marketplaceProducts`) and
  the live availability at the web locations; ids are the old website's where `legacy_ids`
  has them. `ncom_holds` hold stock with the inventory's reserve (`ref_type = 'ncom_hold'`) and
  give back exactly that once. `ncom_orders` ties an ERP order (`channel = marketplace`, created
  by `marketplace:ncom`) to ncom's id, revision and idempotency key; edits and cancels go through
  `OrdersApi.editOrder` and the state machine, with a revision check. The order's money is
  `ncomOrderMoney`: the brand's goods at ncom's prices, the discount capped at the goods, COD =
  goods + delivery, other shops' lines kept aside. Amounts that are missing, malformed or do
  not add up are refused, never read as zero; the order discount is split between the brand's
  lines and other shops' by value (`allocate`), so the COD and the other shops' part add up to
  ncom's total exactly. Status changes and a person's edits (`order.status_changed`,
  `order.edited`) reach ncom through `ncom_outbox` (written in the change's transaction,
  sealed, delivered by `marketplace.ncom_send` with backoff, `ncomDeliveryOutcome`); an inbound
  edit or cancel the order can no longer take is refused under a savepoint and leaves a warning
  on the order. Every connector answer has its cost fields stripped (`withoutCostFields`). Triggers keep each row's
  identity fixed and its revision moving forward. Console: Website → Marketplace (secrets are
  `update WebsiteCredentials`).
- **Packing** (module `packing`, schema `packing`): `scanner_devices` holds the packing scanner
  app's bearer tokens (`sdt_<org>_<random>`, SHA-256 stored, 30 days, revocable). The app signs
  in with email, password and, where the role requires it, the authenticator code
  (`POST /v1/scanner/sign-in`, Better Auth's own checks, no session kept), then reads
  `GET /v1/scanner/shipment?code=` in the person's own order scope (order number or the
  courier's parcel codes). Those three routes are exempt from CSRF and allow any origin without
  credentials (the app is not a browser page). The app as it ships calls the old site's
  `/api/admin/scanner/login` and `/shipment`, which the ERP serves too, answering refusals as
  `{ error, code }`. The console's **Orders → Scan** does the same
  lookup and pairs or signs out phones. `POST /v1/packing/labels` renders the old site's label
  sheet (eight paper sizes, QR codes drawn in-house from `uqr`) through Gotenberg.

### Scan-to-pack and the packing video (M38b, D-610 to D-619)

- **The packing station** (console Orders → Pack, `/v1/packing/sessions`): a session opens for a
  confirmed order; each scan (a sticker's EAN-13 or the SKU code) is judged by `judgePackScan`
  (`packages/domain/src/packing`): a SKU not on the order, or one piece too many, is refused and
  recorded; `packing.scans` is append-only. When `packProgress` says every line is complete the
  session completes and the order moves to `packed` through `OrdersApi.transition(…, 'pack')`,
  exactly once under concurrent finishes. The order's Pack button and bulk pack still work
  (D-618, ASSUMED).
- **The packing video** (D-611, D-613): while a session is open the browser records the camera
  (MediaRecorder, about 720p and 1 Mbit/s, at most 15 minutes) with the order number, time and
  packer drawn on; parts queue in IndexedDB and upload as private `packing-video` files
  (`video/webm` or `video/mp4`, at most 90 MiB, sniffed); the order page plays it through a
  signed URL. Watching is the `PackingVideo` subject (§6): org_admin reads and sets the
  station's settings, warehouse reads across the brand, and a sales agent reads only the
  videos of their own orders (D-614). Recording is on by default
  (`packing.settings.video_enabled`, D-615).
- **Retention** (D-612): `packingVideoExpiry` keeps a video until seven days after the order is
  delivered, partly delivered, returned or cancelled; `packing.purge_videos` (§20) deletes the
  expired ones with an audit row, and the stored bytes go after commit (`files.remove_object`).
  The same run sweeps uploads no video names after 24 hours (a retried upload's first copy),
  each audited; one failure is logged and the run carries on. Storage is the brand server's
  disk until R2 is on (D-619). Resellers see no packing records (D-665).

### The packing table's IP camera (M38c, D-668 to D-676)

- **The cameras** (`packing.cameras`, Orders → Pack → Settings → IP cameras, org_admin under
  `update PackingVideo`): a name, an `rtsp://` address that never carries credentials
  (`rtspUrlSchema` and a database check), a user name and a password sealed with the brand's
  credentials key, write-only and shown as a fingerprint (D-669); switched off, never deleted.
  Whoever packs reads names and states (`GET /v1/packing/cameras`).
- **The station** (D-670): each desk chooses its recording source (this computer's camera or an
  IP camera, `erp.pack.source`) and opens the order with it; the camera is then ready and the
  browser records nothing. The first scan `judgePackScan` **accepts** sets
  `recording_from` = that scan's time − 2 s, in its transaction; no refusal ever does. Finishing
  sets `recording_to` (at most 15 minutes after the start) and enqueues `packing.camera_cut` in
  the finishing transaction; a recording left open is closed at 15 minutes by the camera process
  (D-671). Triggers hold the window: set once, the camera fixed once recording, at most 15
  minutes.
- **The camera process** (`node dist/main.camera.js`, the brand compose file's `camera` service,
  D-672, D-676): ffmpeg copies each enabled camera's RTSP stream (TCP, video only, no
  re-encoding) into one-second MPEG-TS segments named by their wall-clock span, in a buffer
  that keeps the last minute and every uncut window back to its start (never more than half an
  hour). It writes each camera's state (ready, offline with a reason, off; D-673), reconnects
  with a backoff, reloads the settings every 10 s, and works `packing.camera_cut`: the
  segments overlapping the window (starting at or before it) joined into MP4 parts, kept as
  private packing videos and filed as the session's `camera` parts (`packing.videos.source`,
  D-674). Its log never carries a camera's password (masked, tested). Its ffmpeg is Debian's, in
  the server image (D-675).
- **After the ledger audit** (D-677 to D-682): ffmpeg reads the camera's address from a private
  0600 list removed seconds after it started, never its command line; it runs with `PATH` and
  `TZ` only and the protocols `file,rtsp,tcp` (`file` for the cut); the camera process has its
  own configuration and the compose network `camera` with Postgres only; addresses on loopback,
  link-local, one-word names and the like are refused, and checked again before each
  connection; a stored password does not follow the address to another host or port; each
  buffer is capped at 2 GiB with a 5 GiB free-disk floor (`disk_low`), eight cameras per brand;
  migration 0136 holds the start to the session's first accepted scan on a camera that is on,
  and the camera fixed once a piece is in the box.
- **Live view and deleting** (D-683, D-684): while a desk's source is an IP camera the Pack
  screen shows it near-live: `GET /v1/packing/cameras/:id/preview` (`update Order`) records the
  demand (`preview_wanted_until`, at most every 5 s) and serves the newest JPEG under 5 s old
  from the `camera-preview` volume, which a second, demand-driven ffmpeg per camera in the camera
  process writes (3 frames a second, 640 wide, opened as safely as the recording, stopped 20 s
  after the last look; the recording never depends on it). `DELETE /v1/packing/cameras/:id`
  (org_admin) marks a camera deleted (migration 0137), off and without its password, gone from
  every list; refused while it records; past videos keep playing.

### Labels and Packaging: terminals, printers and lots (M46, D-800 to D-825)

- **Two areas, one module.** Labels (`/labels`) and Packaging (`/packaging`) are console areas
  under `read PackingTerminal`; the server side is the packing module (schema `packing`).
  Orders → Hub and Orders → Pack moved into Packaging; the IP cameras into Packaging → Cameras.
- **Terminals** (`packing.terminals`, kind `packing` or `label`, a hub location or every
  location): people assigned (`terminal_members`), a packing terminal's cameras
  (`cameras.terminal_id`), a terminal's printers, and the computers bound to it
  (`terminal_devices`: a `tdt_…` token kept as its SHA-256, sent as `x-terminal-device`,
  confirmed by a check-in every 30 s that records who is signed in there). At a bound computer
  only an assigned person or a supervisor works (`TERMINAL_NOT_ASSIGNED`). The live card joins
  the computers seen in the last 90 s with M41's presence.
- **Printers** (`packing.printers`): IPP/IPPS (a PDF by Print-Job), raw TCP 9100–9109 (TSPL,
  ZPL or ESC/POS, the page as one 1-bit bitmap rendered by Gotenberg's screenshot at the
  printer's dots) or a browser print station; paper, dpi, documents, copies; an IPPS password
  sealed with the brand's credentials key. Addresses are IPv4 on the private LAN ranges only and
  refused again at send time on the worker's own networks (D-812). Probed every minute.
- **The print queue and log** (`packing.print_jobs`): queued → sending → printed or failed, each
  job written in the transaction that asks for it with its delivery queued there (`labels.send`
  for a network printer, `labels.job_changed` for a print station); the worker renders and sends
  with no transaction open and tries three times. A reprint needs a reason; the rows are the log
  (a trigger keeps what was printed, where and why fixed).
- **Auto-print** (D-817, D-914): the confirm's transaction tells the orders module's
  `ParcelObserverRegistry` (`orderConfirmed`); packing records the order in `label_orders`
  (Ready for label, no consignment yet) and, unless a consignment will come back (the confirm
  queued its booking, or the brand books by hand and the order's courier can be booked here,
  `CourierBookingPort.canBook`), enqueues `labels.auto_print`. The courier's booking transaction
  (`parcelBooked`) fills the consignment and enqueues it; a booking that fails for good
  (`bookingFailed`) enqueues it without one. It prints each lot's label on the online label
  terminal with the shortest queue at the order's location (any label terminal for an order with
  no location), once per order and lot, never again once a lot is printed or queued.
- **Lots** (D-805 to D-808): `order_lots` (1–20), the lot code `<order no>-L<n>` on each lot's
  slip and label ("LOT 2 OF 3"); packing fills one lot at a time (`scans.lot_no`,
  `lot_closures`) and Finish needs every lot closed; the handover (`handover_scans`) ships an
  order through the state machine only once every lot is scanned, and a person's Ship of a
  multi-lot order is refused through the orders module's `HandoverGuardRegistry`. One
  consignment per order; no courier is sent a lot count (none documents one, D-809).
- **Who says how many lots** (M52, D-941 to D-945): every order starts as one lot. Above the brand's
  limit (`packing.settings.lot_ask_above_pieces`; null asks nobody) a person's Confirm says how many,
  saved in the confirm's transaction through `HandoverGuard.settleLots`; only that route asks. The
  packer's revision sends the order to the top of Ready for label, derived from `print_jobs` (its
  last label printed at another count), and every lot's label prints again; the station's
  `labelsAwaited` holds label scans and Close lot until they are printed. A page stands only while
  no page was printed at another count after it, and a code of the whole order is refused on an
  order in several lots, so an old sticker does not come back. A count is never more than the
  pieces can fill and is fixed once the order is packed. A piece that would leave a later lot
  without one of its own is refused before it goes in (`judgeLotPiece`, D-1049), and a Pack from
  outside the station waits while the station has started an order in several lots and not closed
  every lot (`judgePackLots`, D-1050), so no order is packed with lots that never were.
- **Lot by lot** (M53, D-946 to D-950): a label's and a slip's barcode is the order's ten digits and
  two for the lot, `00` for an order in one lot and `01` to `20` for each of several; a code printed
  for another count is refused. Lots may go to the courier on different days (the handover lists an
  order until every lot went, and a lot is recorded after a courier's status shipped it), and each
  lot's record is on the order page. One order stays one consignment, one COD and one return receipt
  (D-950, open).
- **Booking, printing and the handover, as run** (D-900 to D-905): Settings → Order workflow
  chooses when the courier is booked (`orders.courier_booking`: on confirm, the default since
  D-927, or by hand; on pack retired, D-928), and booking is what puts an order in Ready for label. A browser printer prints from every page of a
  computer bound to its label terminal (the work dock's `BackgroundPrintStation`), so its Online
  is printing: from the tab in front, one print at a time by a Web Lock taken only for that print
  and never waited for, and from a tab behind only where Chrome prints without a dialog (D-1051:
  a print from a tab behind freezes it until its dialog is answered). A job left being sent with
  no word for two minutes can be printed again from the queue. The courier portal (`/courier-portal`)
  ships each order the moment its last lot is scanned. Every ship records the parcel's
  handover on its consignment (without waiting on its row). A parcel the courier has never said
  it had (every word read through today's vocabulary) the brand's hours after its handover
  (default 5; Steadfast's `in_review`, never `pending`) is asked about once more and then
  flagged, once: listed first as `not_received` in the stuck-parcel queue and told to the org
  admins and the branch managers whose branches cover it (`delivery.not_received_sweep`,
  `parcel.not_received`). The packing slip's barcode is a strip of its own, 0.5 mm a bar,
  readable when the slip is shrunk onto a 4 × 6 label.

### Label to label, the pause, one video per lot, and the return station (M51, D-930 to D-936)

- **Label to label** (D-930): at the packing station a scan of the parcel's own label (order
  number or digits, courier codes, a lot's code, `readOrderLabel`) is judged by the server
  (`judgePackLabelScan`): it starts the open lot's recording, or stops it and closes the lot
  (the last lot's finishes the order). The scan that opens the order counts. A piece before the
  label is `PACKING_LABEL_FIRST`; a refused label is a `label` scan (`packing.scans.outcome`).
- **Recordings** (`packing.recordings`, D-932, D-933): one per session and lot, started at the
  label scan's own instant (the trigger checks the scan), its source (an IP camera that is on, or
  this computer's camera), whether a video is expected, and the idle time; stopped once (label,
  closed, finished, received, timed out), never past fifteen minutes. Every video part names its
  recording and lot (`packing.videos.recording_id`, `lot_no`).
- **The pause** (D-931): `recordingSpans` turns a recording's events (its lot's scans) into
  stretches: each runs to the next event or the idle time (`packing.settings.idle_pause_ms`,
  10 s default), whichever is first. The browser pauses and resumes its `MediaRecorder` on those
  edges (the camera opens with the order; one part per lot); an IP camera's lot is cut along the
  stretches (two seconds of lead each) by `packing.camera_cut` with `recordingId`, enqueued in the
  stopping transaction, and the camera process stops an IP camera's lot at fifteen minutes. The
  buffer keeps every uncut lot back to two seconds before its start.
- **The return station** (D-934, Packaging → Returns, `/v1/packing/returns`): a packing session of
  kind `return` (one per order; opened for an order on its way back or partly delivered,
  completed only with it returned). The label starts a bag's recording (`judgeReturnLabelScan`,
  bags in any order, one at a time); pieces are judged by `judgePackScan` against
  `OrdersApi.returnableLines` (quantities only); Receive books the courier module's receipt
  through `COURIER_API.receiveReturn` (`ReturnsService.receiveIn`: receipt, `receive_return`,
  stock back at the dispatch cost, the journal) in the transaction that completes the session.
  A return's video is kept thirty days after the receipt (D-935). The order page shows it beside
  the packing record.
- **The one way in, and by hand** (D-1027): the station is the only place a return is received
  (Courier → Returns and the order page's receive dialog, and their routes, are gone; the order
  page's Receive return opens the station). A parcel whose label and stickers the buyer tore off
  is found in the station's list of orders on their way back or partly delivered (by order
  number, name or phone; a consignment ID in the scan box), its bag opened and closed by hand
  (`POST …/:id/bag`: a `label` scan with no code starts the recording, `closed` stops it) and
  each piece added from the list (`POST …/:id/additions`: an accepted scan with no code, judged
  by `judgePackScan`).
- **A partial delivery's pieces** (D-1028 to D-1030): `returnableLines` carries `outstandingQty`
  (still with the courier: what should come back) and `returnableQty` (also the pieces counted as
  kept, on a partly delivered order). The receipt splits each SKU with `splitReturn`: from
  transit (§7's return), from delivered (`orderPartialReturnDraft`, the line's `delivered_qty`
  and the buyer's lifetime value lowered) and missing (`returnShortDraft`, a courier claim).
- **Nothing stranded** (D-937 to D-939): a return's bag reopens at its own label until the receipt
  is booked, each reopening a new `take` of the lot's recording with its own video; the same label
  within two seconds is the scanner's repeat and changes nothing. A receipt's sellable units go to
  the order's location, else the warehouse it was fulfilled from
  (`OrdersApi.fulfilmentLocationOf`). `ParcelObserver.orderReturned` closes an open inspection
  whichever route received the order; both routes lock consignment, order, session. A receipt
  short of what went out, or with a bag unopened, needs `acknowledgeShort`.

## 32. Phone calls through Envo (M47, D-830 to D-862)

Staff call customers from the ERP through Envo, the owner's own SIP service. The `telephony`
module (schema `telephony`) owns it; buyers and orders come through `ORDERS_API` (with M41's owner
gate), people through `IAM_API`, the inbox through `INBOX_API` and emails through `STOREFRONT_API`
(invariant 12). Envo is never asked
inside a transaction (invariant 6).

- **Connections** (`telephony.connections`, Settings → Calls, `Telephony`): a base URL (an https
  origin on a public name, resolved and refused when it points inside, D-830), the API key and the
  webhook secret sealed write-only (fingerprints only; a new address needs the key again), an
  enable switch, the Test (Envo's `/ping`, extensions and numbers), the webhook address, and the
  last test, webhook, refused signature and sync. One Envo SIP server per brand (D-854).
- **Extensions** (`telephony.extension_assignments`, `PhoneExtension`): one person per extension
  and one extension per person, given by a supervisor, with Envo's live presence (cached ten
  seconds, D-847); a holder names a call only while they still place calls and held it when it
  started (D-846).
- **Calls** (`telephony.calls`, `PhoneCall`, D-837): one row per call, from a person's Call
  (`first_seen = click`, written before Envo is asked, D-834) or Envo's first word about it
  (`webhook`, `sync`); matched to its click, customer and order once (D-835); its progress moves
  forward only (`phoneCallProgress` in the domain, and a trigger), append-only otherwise, never
  deleted. Supervisors see every call, sales their own and their orders' (D-841). An inbound call
  becomes a person's when their browser phone answered it and Envo shows it talking on their phone
  (D-836).
- **Routes** (`/v1/telephony`, D-831): `connections` (list, create, `PUT :id`, `POST :id/test`),
  `connections/:id/extensions` (the list with presence; `PUT` and `DELETE :extension` give and
  take one off), `assignments`, `connections/:id/live` and `…/live/:callId/hangup` (supervisors),
  `me` and `phone/token` (the person's own extension only, D-843), `POST lookup` (the screen pop,
  D-843), `POST calls` (a Call, D-834), `POST calls/answered` (the claim, D-836), `GET calls` and
  `POST calls/search` (the log; a phone only in the POST body, D-845), `calls/:id`,
  `calls/:id/recording` (D-858, D-841), `GET calls/wrap-ups` and `POST calls/:id/wrap-up` (D-859)
  and `POST caller-panel` (D-860). A person with no
  extension gets `TELEPHONY_NO_EXTENSION`; Envo's refusals answer 424 with Envo's reason, masked.
- **Webhooks** (`POST /webhooks/envo/<org>/<connection>`, `telephony.webhook_events`, D-832): raw
  body, HMAC-SHA256, five minutes, stored once per call and event, applied by
  `telephony.process_webhook`; bodies deleted thirty days after they were processed (D-851).
- **Recordings stay with Envo** (D-858): a call keeps Envo's `recording_url` only on the
  connection's own host; `calls/:id/recording` streams Envo's `/api/v1/recordings/<id>` with the
  key, outside any transaction, Range passed through, nothing stored. Envo's 404 is
  `TELEPHONY_RECORDING_UNAVAILABLE`. The console shows a **Play** button that opens the player at a
  fixed width and starts it; starting one pauses the other (D-1074).
- **The dial pad** (D-1075): in the top bar for a person with an extension, and on the Calls page
  for everyone who may call. It takes a Bangladeshi mobile number, typed or tapped, and calls through
  `POST calls` like every Call. While a number or a name is typed, `POST suggest` (`create
PhoneCall`; the text only in the body, `no-store`, not audited) offers at most eight buyers with
  those digits in any of their numbers (the numbers that begin so first) or those letters in their
  name (`dialSearch` in the domain: three digits or two letters at least), only those the person may
  open (`buyerReachScopeFor`, D-740).
  Choosing one fills the number; Call or Enter dials.
- **Wrap-ups** (D-859): after a call its person picks one of M41's five results (the domain's
  `suggestWrapUp` preselected), a note and a call-back time; set once on the call, and M41's
  attempt is recorded through `ORDERS_API` when the call's order is still callable.
- **The caller panel** (D-860): the buyer's pinned note (`sales.customers.pinned_note`, `PUT
/v1/customers/:id/pinned-note`), facts, all orders (paged), addresses, phones, emails, socials,
  conversations and calls with their wrap-ups; full to supervisors and to sales who reach the
  buyer or are on a call with the phone, minimal otherwise; whoever sees the full panel may
  write its note (D-863, telephony's `CallerPanelService.pin`). Platform logos are `ChannelMark`'s
  inline SVGs (D-861).
- **The inbox's go-ahead** (D-862): a Call with a conversation runs `INBOX_API.guardCall` in the
  Call's transaction (409 `INBOX_OWNER_ACK_REQUIRED` until `x-acknowledge-owner: 1`).
- **Jobs** (`telephony.queues.ts`): `process_webhook`; `sync_sweep` every five minutes (each
  enabled connection's history, oldest window first, the cursor two hours behind now, D-839);
  `webhook_retention` nightly (webhook bodies, D-851).
- **The console**: Call buttons (D-848), the order's phone calls inside M41's verification calls
  (the wrap-up form, D-859), the work dock's lazy WrapUpCard and CallerPanel (D-859, D-860), the
  Calls page (D-845), Settings → Calls, the Staff screen's
  Extension column, and the web phone (D-843): Envo's widget, headless, from the connection's
  `/embed/phone.js`, with a token for the person's own extension, registering on Envo's SIP domain
  (`wss://call.enfinito.cloud` by default), all allowed by the console's CSP path by path (D-844).
  Realtime is `telephony.call_changed`, ids only (D-850).

## 33. Staff activity (M57, D-1000 to D-1022)

What each person did, how long they worked, and what went wrong, for any period, in the console's **Staff activity** (People section). Module `staff-activity`; presence history in `team`.

- **Where the figures come from.** Nothing is copied. Each module hands over its own facts through its `*.api.ts` (invariant 12, D-1006):
  - `OrdersApi`: order events by actor (created, confirmed, cancelled), orders handed to someone (`assigned_at`), pieces and net items of what they confirmed and how those orders ended, call attempts, offers answered or left to expire, returns recorded.
  - `InboxApi.staffFacts`: messages a person sent, conversations, notes, and the customers' **waits** (D-1008).
  - `TelephonyApi` (new): Envo calls by person, talk seconds, wrap-ups, and missed inbound calls by extension holder.
  - `PackingApi`: packing sessions completed (`pack`), return-station sessions (`return`), scans by outcome, lots closed, handover scans, labels and reprints.
  - `CourierApi`: returned parcels received.
  - `TeamApi.presenceSpans`: hours.
- **Presence history** (`team.presence_spans`, D-1005): the console's heartbeat (M41) folded by `spanStep` into spans of `active` or `idle`, each with the "Not taking orders" flag. Written under the person's presence row lock, so spans never overlap; only a span's end moves (trigger); purged after 400 days (`team.purge_spans`). Active + idle + offline is the period exactly; paused is part of online.
- **A period** is Asia/Dhaka dates `from` to `to` inclusive, at most 92 days (a timeline: 7 days). Each module reads in its own transaction, side by side (D-1010).
- **Figures** (`@elysium/domain/staff-activity`): per person, actions (decisions and pieces of work a mistake could be made in), mistakes per 100 actions in tenths, delivery rate of what they confirmed, the desks they worked at; team medians (nearest rank) over people who worked; competition ranks.
- **Mistakes** (D-1002, D-1003): twelve rules, each a pure function with a stable key `kind:source id`; computed on read, never stored. Only an org admin's review is stored (`staff_activity.mistake_reviews`). Counts use unreviewed and confirmed; pay uses confirmed only. A review answers only for the person it was made against (D-1017), and an org admin's own mistakes are reviewed by another (D-1020). Thresholds per brand (`staff_activity.settings`, D-1004).
- **Who sees what** (D-1000): `read StaffActivity` at `org` (org_admin, hr) sees everyone; every other desk role at `own` sees their page, timeline and mistakes and their desk's comparison table (headline figures and ranks, names or "Colleague n" per the brand, no id but theirs). A person's page or timeline for anyone else answers 404; the team table answers 403 `STAFF_ACTIVITY_TEAM_ONLY`. No phone number, message body or cost in any answer.
- **Bonuses** (D-1001): a bonus rule's optional `mistakes` block takes `per_mistake_poisha` off per confirmed mistake of its `kinds` in the month, up to `max_poisha`, never below zero, only with the brand's **Mistakes reduce bonuses** on (off by default). The award keeps the switch, the deduction and the mistakes' keys (`hr.bonus_awards`), so a later review never moves an applied bonus.
- **Speed** (check 5): `pnpm bench staff-activity`, a busy brand's month, team table p95 ≤ 1.5 s.
