# Milestones: one per Claude Code session

## How to use this file

- Run each milestone with `/milestone <ID>`.
- A milestone is done only when every acceptance check passes and appears in the session's Verification Report.
- **Effort:**
  - **MAX** means launch the session with `--effort max`. Use it where money, stock, tenancy or security are at stake.
  - **XHIGH** means `--effort xhigh`.
- **Gate** means something the human must supply first. The gates are listed in START-HERE.md.
- If a milestone runs out of context, resume it in a new session. Don't split it yourself.
- **Parallel tracks:** after M14b, Track A (M15→M17) and Track B (M18→M20) can run at the same time in separate git worktrees.

| ID   | Title                                            | Phase  | Effort | Depends on         |
| ---- | ------------------------------------------------ | ------ | ------ | ------------------ |
| M00  | Repo bootstrap and toolchain                     | 0      | XHIGH  | —                  |
| M01  | Database core and multi-org isolation            | 0      | MAX    | M00                |
| M02a | Identity, auth and request context               | 0      | MAX    | M01                |
| M02b | Permissions, audit and approvals                 | 0      | MAX    | M02a               |
| M03  | Ledger core                                      | 0      | MAX    | M02b               |
| M04  | Platform services                                | 0      | XHIGH  | M02b               |
| M05  | Console shell and UI kit                         | 0      | XHIGH  | M02b, M04          |
| M06  | Catalog                                          | 1      | XHIGH  | M05                |
| M07  | Stock ledger, locations and costing              | 1      | MAX    | M03, M06           |
| M08  | Accounts and wallets                             | 1      | MAX    | M03, M05           |
| M09  | Suppliers and purchasing                         | 1      | MAX    | M07, M08           |
| M10  | Order core                                       | 1      | MAX    | M07, M08           |
| M11  | Order desk UI, buyer list, public order intake   | 1      | XHIGH  | M10                |
| M12  | Courier v1 and COD reconciliation                | 1      | MAX    | M11                |
| M13  | ~~Fraud check v1~~ removed, code deleted (D-291) | 1      | XHIGH  | M10                |
| M14a | Data migration and opening balances              | 1      | MAX    | M06–M12            |
| M14b | Deployment, observability, go-live kit           | 1      | XHIGH  | M14a               |
| M15  | Multi-courier, webhooks, tracking                | 2 (A)  | XHIGH  | M12                |
| M16  | Buyer profiles, notifications, basic promo codes | 2 (A)  | XHIGH  | M11                |
| M17  | Advance payments and return reasons (D-291)      | 2 (A)  | XHIGH  | M16                |
| M18  | Marketing                                        | 3 (B)  | XHIGH  | M11                |
| M19  | HR core, attendance, payroll                     | 3 (B)  | MAX    | M08                |
| M20  | Targets, bonus rules, productivity               | 3 (B)  | XHIGH  | M19, M11           |
| M21  | Reseller engine                                  | 4      | MAX    | M10, M12           |
| M22  | Partner portal (reseller)                        | 4      | XHIGH  | M21, M16           |
| M23  | Branches and showroom POS                        | 4      | MAX    | M08, M10           |
| M24  | Analytics, dashboards, leaderboard               | 4      | XHIGH  | M12, M18, M20, M23 |
| M25  | Investors                                        | 5      | MAX    | M08                |
| M26  | Company loans                                    | 5      | XHIGH  | M08, M16           |
| M27  | ~~Message Hub (Chatwoot)~~ removed (D-290)       | 5      | XHIGH  | M11, M13, M16      |
| M28  | ~~Agent activity extension~~ removed (D-292)     | 5      | XHIGH  | M20                |
| M29  | ~~Landing page builder~~ removed (D-290)         | 5      | XHIGH  | M11, M16           |
| M30  | Hardening and launch readiness                   | Launch | MAX    | all                |
| M31  | One ERP per brand (brand edition)                | 6      | MAX    | M30 part 1         |
| M32  | The mother ERP                                   | 6      | MAX    | M31                |
| M33  | Website catalog and content from the ERP         | 6      | XHIGH  | M31                |
| M34  | Website buying: checkout, accounts, payment      | 6      | MAX    | M33                |
| M35  | Website offers, tracking, ncom                   | 6      | MAX    | M33, M34           |
| M36  | Elysium website on the ERP, old data moved       | 6      | MAX    | M34, M35           |
| M37  | Go live: brand servers, mother, switch-over      | 6      | XHIGH  | M31–M36            |
| M38  | Barcode stickers, strict stock, scan-to-pack     | 6      | MAX    | M33                |
| M39  | Catalog management: delete, variant prices       | 6      | MAX    | M38a, M34          |

---

## M00: Repo bootstrap and toolchain

Phase 0 · Effort XHIGH · Depends on: — · Gate: G0 · Architecture: §3, §4, §27, §28

**Goal:** a clean monorepo where `pnpm verify` is the single gate for every later milestone.

**Build**

- pnpm workspace + Turborepo containing every app and package from architecture §4, each as a minimal skeleton that compiles:
  - `server`, with `main.api.ts` serving `/health/live` and `main.worker.ts` logging "ready"
  - Vite placeholders for `console`, `portal` and `pos`
  - a Next.js placeholder for `sites`
  - a WXT placeholder for `extension`
- Shared configuration in `packages/config`:
  - strict TypeScript, including `noUncheckedIndexedAccess`
  - ESLint and Prettier presets
  - path aliases
- Vitest workspace, and Playwright set up for the console with one smoke test.
- `infra/docker-compose.dev.yml` running Postgres 17, Valkey and Gotenberg, each with a healthcheck.
- Per-app config validated with Zod that fails fast on missing variables, plus `.env.example` files.
- `scripts/check-migrations.mjs`: fails if any migration file that exists on `main` has been modified or deleted.
- `pnpm verify`: format check, lint, typecheck, test, build, check-migrations.
- GitHub Actions CI that runs `pnpm verify` against service containers.
- A lint check that forbids emoji characters in UI source and `style={{` in apps.
- `.gitattributes` normalizing the tree to LF (`* text=auto eol=lf`), so Windows checkouts don't fight Prettier.
- The design token foundation in `packages/ui` (D-033, architecture §24): `src/styles/tokens.css` with an OKLCH value for every semantic role in both light and dark, the Tailwind preset that exposes them, the Inter + Hind Siliguri `@font-face` block with `size-adjust`, and a tabular-numeral utility. Tokens only; M05 builds the components on top.
- `scripts/bench.mjs`: a benchmark harness with one fixed method (warmup, fixed sample count, p50/p95/p99, machine and commit recorded), so every later latency acceptance check is measured the same way and comparable across sessions.
- A "Local setup" section in the README. Replace CLAUDE.md's Commands section with the real commands.
- Pin exact versions and use the latest stable releases.

**Acceptance checks**

1. A fresh clone passes this sequence with exit code 0: `pnpm i`, `pnpm setup:env`, compose up, then `pnpm verify`. (`setup:env` belongs in the sequence: config is Zod-validated and fails fast, so the app builds have nothing to read without it.)
2. `pnpm dev` starts everything:
   - the API answers `GET /health/live` with 200
   - the worker logs "ready"
   - the console, portal, pos and sites dev servers respond
3. check-migrations fails when a committed migration is edited. Demonstrate this on a scratch branch, then delete the branch.
4. The CI workflow passes `actionlint`.
5. `packages/ui` defines a token for every semantic role in architecture §24 in both light and dark. A unit test fails if a role exists in one theme and not the other, and the Tailwind preset resolves every one of them.
6. `.gitattributes` normalizes line endings: a file staged with CRLF is stored as LF, and `pnpm format:check` passes on a fresh clone on Windows.
7. `scripts/bench.mjs` runs a trivial workload and prints p50/p95/p99 with its sample count, the commit and the machine.

**Out of scope:** domain tables and authentication.

---

## M01: Database core and multi-org isolation

Phase 0 · Effort MAX · Depends on: M00 · Architecture: §3, §5

**Goal:** prove with tests that one org can never see another org's data.

**Build**

- `packages/db`:
  - Drizzle config with one folder per module schema
  - the generate, migrate and seed scripts
- A bootstrap migration or init script that creates the roles `erp_owner`, `erp_app` and `erp_analytics`, with default privileges.
- `org` schema tables: `organizations`, `branches`, `locations` (basic), `settings`, `feature_flags`.
- Global reference data: Bangladesh divisions, districts and thanas.
- A standard RLS helper, used by every tenant table.
- `withOrg`, `withAnalytics` and `withSystem`.
- A Testcontainers harness: Postgres 17, migrations, a fast reset between tests.
- Seed data: the five orgs, each with an HQ branch and a warehouse location. The seed is idempotent.

**Acceptance checks**

1. In an org A context, both Drizzle and raw SQL select/insert/update/delete on org B rows affect 0 rows or raise an error.
2. With no org context, tenant tables return 0 rows.
3. `erp_app` cannot SET ROLE, disable RLS or bypass policies. The test asserts each of these errors.
4. `erp_analytics` can read all orgs and cannot write.
5. A guard test enumerates every table in tenant schemas and fails on any table without `org_id`, RLS enabled and FORCE RLS. This test stays in the suite for good.
6. Running `pnpm db:migrate && pnpm db:seed` twice succeeds with no duplicate rows.

---

## M02a: Identity, auth and request context

Phase 0 · Effort MAX · Depends on: M01 · Architecture: §6, §25

**Goal:** every request knows who the user is, which org they are acting in, and which roles they hold there.

**Build**

- Better Auth:
  - email or phone plus password; cookie sessions scoped to the parent domain
  - TOTP 2FA, enforced for super_admin, org_admin, accounts and investor, with recovery codes
  - phone OTP through a fake SMS provider; the real one arrives in M16
  - rate limits on login and OTP (§25)
- `iam`:
  - memberships linking user, org, role and branch scope
  - the super_admin flag
  - an org-switch endpoint
  - a request context built from the session: user, active org, roles, branch scope, request id
- Branded login (D-035): the login route or hostname resolves an org, which is then preselected and themed. A user with one membership never sees a switcher.
- A user admin API: org_admin creates or invites users and assigns roles and branch scope.
- CSRF protection for cookie-authenticated mutations: an Origin check plus a double-submit token.
- The test utility `asUser(user, org)`, which produces a request context for later milestones.

**Acceptance checks**

1. Once 2FA is enrolled, a privileged role cannot complete a login without it. Enrolment and recovery codes are both tested.
2. Switching org changes the visible rows (RLS) and the effective roles in the request context.
3. A login at an org-scoped route or hostname preselects that org and carries its branding; an unknown host falls back to the generic login.
4. The session cookie is httpOnly, Secure and SameSite=Lax, and is scoped to the parent domain so the console works inside an iframe.
5. Login and OTP rate limits return 429 past the configured threshold, per IP and per identifier.
6. A cookie-authenticated mutation without a valid CSRF token is rejected.

**Out of scope:** the permission matrix, audit and approvals (M02b).

---

## M02b: Permissions, audit and approvals

Phase 0 · Effort MAX · Depends on: M02a · Architecture: §6, §25

**Goal:** cost fields cannot leak, every mutation is recorded, and money-moving actions need a second person.

**Build**

- The CASL matrix in `packages/contracts/src/permissions/`, taken from architecture §6, plus:
  - a NestJS guard and decorators
  - `serializeFor()`
  - the lists `COST_FIELDS` and `RESELLER_VISIBLE_FIELDS`
- Test utilities: `asRole(role, org)` and `assertNoCostFields(json)`.
- A route-coverage gate, `scripts/check-route-matrix.mjs`: it enumerates every registered route and fails if one lacks a declared ability or a matrix test. It joins `pnpm verify`, so coverage is continuous from here instead of being discovered at M30.
- An audit module and interceptor that redacts sensitive fields.
- An approvals module:
  - request and decide APIs
  - a database constraint that the requester ≠ approver
  - per-org thresholds
  - events on request and on decision
- A demo resource carrying cost fields, for the matrix suite to exercise.

**Acceptance checks**

1. A role-matrix suite, generated from the matrix, asserts allowed or forbidden for every role × capability on the demo resource.
2. The demo resource returns cost fields to accounts, and `assertNoCostFields` passes for sales, marketing, warehouse and reseller.
3. Every mutation in the tests writes an audit row, with sensitive fields redacted.
4. A requester approving their own request fails at the database level, not only in the service.
5. Requests below and above an org's threshold behave differently, and both emit their events.
6. `check-route-matrix` fails on a route added without an ability declaration. Demonstrate it, then revert.
7. `/security-review` has been run on the diff, and every high-severity finding is resolved.

---

## M03: Ledger core

Phase 0 · Effort MAX · Depends on: M02b · Architecture: §7, §27

**Goal:** a double-entry ledger that the database itself refuses to corrupt.

**Build**

- `packages/domain/src/money`:
  - the `Poisha` type
  - `add`, `sub`, `sum`, `mulQty`, `percentOf` (basis points, half away from zero)
  - `allocate`
  - parse helpers
- `packages/i18n`: `formatMoney` with ৳ and lakh/crore grouping.
- `ledger` schema:
  - accounts (with subtypes), journals, journal_lines, periods
  - the deferred balance trigger
  - immutability (REVOKE plus trigger)
  - the period-lock trigger
  - the idempotency unique index
- The chart-of-accounts template, seeded per org, with a hand-cash wallet per branch.
- `ledger.post(tx, draft)`, idempotent.
- `reverse(journalId, reason)`.
- Period close, and reopen through approval.
- Queries:
  - account ledger, trial balance, party balance
  - cash book per wallet, day book (by business date)
- `JournalDraft` validation, plus one example posting rule (cash in) to prove the whole pipeline works.

**Acceptance checks**

1. fast-check: random sequences of valid drafts always leave the trial balance at zero, and every journal balances.
2. An unbalanced journal inserted with raw SQL fails at commit.
3. UPDATE and DELETE on journals and lines fail for `erp_app`.
4. Posting into a closed period fails. Reopening goes through approval.
5. Posting the same idempotency key twice returns the same journal and leaves one row.
6. `allocate` parts always sum exactly to the total. The rounding helpers are tested at .5 boundaries.
7. An event at 23:30 UTC on the 1st has a business date of the 2nd (Dhaka).
8. `formatMoney(12345678)` returns `৳1,23,456.78`.
9. `/security-review` has been run on the diff, and every high-severity finding is resolved.

---

## M04: Platform services

Phase 0 · Effort XHIGH · Depends on: M02b · Architecture: §3, §19, §20, §22, §23

**Goal:** the shared plumbing every module reuses: jobs, events, realtime, files, PDFs, i18n and the typed client.

**Build**

- pg-boss:
  - queue registration per module
  - `enqueue(tx, queue, payload, opts)` inside an existing transaction
  - default retry, backoff and dead-letter settings
  - cron in Asia/Dhaka
  - wiring in the worker entrypoint
  - a failed-jobs admin API
- Events:
  - an outbox table and a post-commit dispatcher
  - in-process subscribers
  - a bridge to the realtime gateway
  - event Zod schemas in `packages/contracts/src/events.ts`
- Realtime gateway at `/rt`:
  - cookie authentication
  - server-assigned rooms (§19)
  - the Valkey adapter
  - an emit helper that validates payloads against the event schemas
- Files:
  - a storage driver interface (`local`, `r2`)
  - presigned upload and download endpoints with authorization
  - an image job (sharp variants, EXIF stripped)
- PDF:
  - a Gotenberg client and an HTML template renderer with embedded Bangla fonts
  - a sample invoice template that includes Bangla text
- i18n: bn/en scaffolding, a missing-key checker, and Asia/Dhaka date helpers.
- API layer:
  - OpenAPI generated from the contracts
  - `packages/api-client` generation with a CI drift check
  - problem+json errors
  - Idempotency-Key middleware
  - Valkey rate limiting
- Feature flags: `org.feature_flags` plus a helper (D-031).

**Acceptance checks**

1. A job enqueued inside a transaction that rolls back never runs. After a commit it runs exactly once.
2. A job that keeps failing retries with backoff, lands in the dead-letter queue and emits `job.failed`.
3. Realtime rooms are enforced:
   - a test client receives events for its own org and role only
   - a client from another org receives nothing
   - clients cannot join arbitrary rooms
4. Downloading a private file without permission returns 403. With permission, the endpoint returns a signed URL that has expired by the end of the test.
5. The sample invoice PDF renders, and page 1 is rasterized to `docs/review/M04-bangla-invoice.png` for the human to check Bangla shaping.
6. The api-client regenerates with no diff, and the i18n missing-key check passes.

---

## M05: Console shell and UI kit

Phase 0 · Effort XHIGH · Depends on: M02b, M04 · Architecture: §24

**Goal:** the staff app frame that every module's screens plug into.

**Build**

- Console:
  - Vite + React + TanStack Router (file routes) + TanStack Query
  - login and 2FA screens
  - org switcher
  - navigation driven by CASL
  - layout with sidebar, topbar and command palette
  - bn/en toggle, light/dark theme
- `packages/ui`:
  - shadcn/ui, a Tailwind preset and Bangla font setup
  - DataTable: server pagination, filters kept in the URL, column visibility, export hook
  - form kit (React Hook Form + Zod) with fields for phone, money, date, select and async combobox
  - Money, DateTime, StatusBadge, FileUpload (presigned), EmptyState, ErrorState, PermissionGate, ConfirmDialog
- A realtime client hook, the notifications inbox shell, and an approvals inbox page.
- The design system from architecture §24 realized on the M00 tokens: type scale, density, motion, focus treatment, and designed loading / empty / error / permission-denied states. shadcn components are re-tuned to the tokens, not left at library defaults.
- Per-org theming (D-034): the accent, logo and login branding follow the active org, read from `org.organizations.brand`.
- `scripts/screenshot-review.mjs`, which renders the review screenshot set into `docs/review/M05/`.

**Acceptance checks**

1. Navigation follows role and org (Playwright):
   - a sales user sees Orders and Customers but not Accounts
   - accounts sees Accounts
   - switching org updates the navigation and the data
2. In a DataTable demo, filters persist in the URL across a reload.
3. Every UI string key exists in both bn and en (CI check).
4. The lint check passes: no inline styles and no emoji characters in UI source.
5. The initial route bundle size is reported in the progress entry, against a target of ≤ 250 KB gzipped.
6. Contrast: an automated pass over the token set asserts WCAG AA for every foreground/background pair in both themes, and an axe scan of the shell, login, a DataTable page and a form reports zero serious or critical violations.
7. Keyboard: a Playwright run reaches every primary action on the shell, login and a DataTable page using the keyboard alone, with a visible focus ring at each stop. The command palette opens by shortcut and navigates.
8. Theme parity: a test asserts that no component resolves a colour outside the token set, so light and dark stay in step by construction.
9. Typography: a mixed bn/en string renders on one optical baseline (`size-adjust` applied), and every money value uses tabular numerals.
10. The review screenshot set — shell, login, DataTable, form, empty, error and command palette, in both themes — is written to `docs/review/M05/` for the human to judge by eye.

---

## M06: Catalog

Phase 1 · Effort XHIGH · Depends on: M05 · Architecture: §6, §8, §22

**Goal:** a catalog anyone can search in seconds, with no purchase cost anywhere in it.

**Build**

- `catalog` schema:
  - a category tree
  - attributes and their values (size, colour, custom)
  - products
  - SKUs as a variant matrix
  - barcodes (Code128)
  - a selling price per SKU, with price history
  - images (public files)
- A SKU generator in the domain layer, with a per-org pattern such as `{ORG}-{CAT}-{SEQ4}-{COLOR}-{SIZE}` and uniqueness per org.
- API and console screens:
  - categories and attributes
  - product create/edit with a variant matrix generator
  - bulk price edit
  - image upload and ordering
  - barcode label sheet PDF
  - product list with pg_trgm search and filters
- CSV import in two steps: a dry-run report, then an atomic commit.

**Acceptance checks**

1. A 3-colour × 5-size matrix creates 15 unique SKUs. Adding a size later creates only the new SKUs.
2. SKU search stays under 200 ms p95 on 20k seeded SKUs, measured by `scripts/bench.mjs` so the method matches every other latency check. The sample count and numbers go in the progress entry.
3. No catalog table or endpoint has any cost column, and `assertNoCostFields` passes for every role.
4. The CSV dry-run reports row-level errors, and the commit is all-or-nothing.
5. E2E: a product created with variants and images appears in the list and in search.

---

## M07: Stock ledger, locations and costing

Phase 1 · Effort MAX · Depends on: M03, M06 · Architecture: §5, §7, §8

**Goal:** every unit is traceable and stock can never go negative, even under concurrent orders.

**Build**

- Locations management, including the `damaged` and `in_transit` kinds.
- Movements, levels, reservations and WAC, exactly as in §8. Movements and levels are append-only where specified.
- An internal reservation API for later modules.
- Adjustments with approval, posted through posting rules for write-offs and gains.
- Two-step transfers.
- Count sessions with variance approval.
- A nightly reconciliation job with a drift alert, and the `stock.low` event.
- Stock views:
  - available quantity for all roles
  - cost and stock value only for cost roles

**Acceptance checks**

1. 50 parallel reservations for the last 10 units, run against real Postgres, produce exactly 10 successes.
2. Property test: random sequences of movements never leave `on_hand` negative, and levels always equal Σ movements.
3. The worked WAC example in §8 reproduces to the exact poisha, including the purchase price variance on the supplier return.
4. An adjustment above the threshold creates an approval request. It applies and posts only after approval.
5. Drift injected by the owner role in a test is detected by the reconciliation job, which raises an alert.
6. Sales sees available quantity with no cost or value fields.

---

## M08: Accounts and wallets

Phase 1 · Effort MAX · Depends on: M03, M05 · Architecture: §6, §7

**Goal:** the client's daily cash picture is correct per wallet, per branch and per org.

**Build**

- Wallet setup per org and branch: hand cash, bank, bKash, and optional other mobile wallets.
- Cash in/out entries by category.
- Wallet transfers, with optional bank charges.
- Petty cash with a required receipt photo (private file) and approval above the threshold.
- Payables and receivables by party, with aging buckets.
- Reports: day book, cash book, trial balance, P&L (org and branch), balance sheet.
- Super-admin consolidated wallets and P&L through the analytics role.
- Daily closing:
  - counted cash per wallet
  - variance → approval → cash over/short posting
- Period-close UI.
- Console screens for all of the above.

**Acceptance checks**

1. A scripted day of entries leaves every cash book closing balance equal to its ledger balance, and the trial balance at zero.
2. Petty cash without a receipt is rejected. The receipt is private and needs permission to view.
3. The super-admin consolidated wallet total equals the sum of the orgs' totals (3-org test).
4. A closing variance needs approval and posts to cash over/short.
5. Role-matrix tests:
   - accounts can use everything in this milestone
   - sales gets 403 on every accounts route
   - a branch manager sees only their own branch's wallets
6. E2E: a cash out with a receipt appears in the day book and the P&L.

---

## M09: Suppliers and purchasing

Phase 1 · Effort MAX · Depends on: M07, M08 · Gate: — · Architecture: §7, §8

**Goal:** purchase cost enters the system in exactly one place, and supplier balances tie to the ledger.

**Build**

- Suppliers: profile, contacts, notes, documents.
- Supply entries: a header (supplier, date, location, invoice number, attachment) and lines (SKU, qty, unit cost). One transaction:
  - creates the movements
  - updates WAC
  - posts Dr Inventory / Cr Supplier payable
- Qty-only receipt drafts from warehouse, completed with prices by accounts (D-005).
- Supplier advances and payments, and applying an advance to a supply.
- Supplier returns: stock leaves at WAC, the supplier is credited at the original cost, and the variance is posted.
- Supplier statement and list with due and advance balances.

**Acceptance checks**

1. Fault injection: making the journal step fail leaves no stock, cost or supplier change behind.
2. Supplier statement closing balances equal ledger party balances (scenario test).
3. The supplier return in the §8 example posts the variance correctly.
4. Cost visibility:
   - warehouse and sales never receive unit cost from any endpoint
   - warehouse can create qty-only drafts
5. The scenario advance → supply → apply advance → payment leaves the correct due and advance.
6. E2E: accounts enters a 3-line supply, and stock and supplier due update.

---

## M10: Order core

Phase 1 · Effort MAX · Depends on: M07, M08 · Architecture: §7, §9

**Goal:** orders move through a proven state machine, and every step keeps stock and books in sync.

**Build**

- Customers:
  - phone normalization, including Bangla digits
  - addresses using district/thana reference data
- Delivery zones and charges (D-009 placeholders).
- Orders and lines:
  - per-org order numbering
  - totals computed in the domain layer
- The state machine as an exhaustive table (§9), with guards.
- Order operations:
  - reservation on confirm; hold and cancel
  - assign and claim
  - events to the outbox
- Invoice and packing slip PDFs in Bangla.
- An availability read API for order entry.
- Manual transitions to shipped, delivered, partially delivered and returned (with reason), each making the correct movements and postings. These are the fallback until M12.
- Exchange orders: `delivered → exchange` creates a linked order, returns the original units to stock at their dispatch cost and dispatches the replacement, posting any price difference.

**Acceptance checks**

1. Every (from, to) pair in the transition table is asserted allowed or forbidden.
2. Concurrent confirms on scarce stock never oversell.
3. Property test: COD = items − discount + delivery − advance, and a negative result is rejected.
4. Golden books: supply → 3 orders → ship all → 2 delivered, 1 returned. The trial balance, stock and P&L (revenue, delivery income, COGS, gross profit) all match hand-computed numbers.
5. Partial delivery posts only the delivered lines, and a collection difference posts to Sales discounts.
6. 10 phone formats normalize correctly, including `+8801…`, `01…`, spaced and dashed forms and Bangla digits. Invalid numbers are rejected.
7. Exchange: a delivered order exchanged for a different SKU returns the original units at dispatch cost, dispatches the replacement, posts the price difference and leaves the trial balance at zero.

---

## M11: Order desk UI, buyer list, public order intake

Phase 1 · Effort XHIGH · Depends on: M10 · Architecture: §9, §19, §23, §24

**Goal:** an agent can take an order from a Facebook or WhatsApp chat in under 30 seconds, and landing pages can post orders safely.

**Build**

- Order desk, keyboard-first:
  - phone → customer and history
  - address autocomplete
  - SKU search with live availability
  - automatic zone and charge
  - totals; save as pending or confirm
  - shortcuts help overlay
- Queue of unassigned orders, with claim.
- Order list with filters: status, channel, date, agent, zone.
- Order detail with a timeline (status history plus audit).
- Bulk confirm and bulk print of invoices and labels.
- Duplicate warning for the same phone and SKU within 24 hours.
- A fraud badge slot in the order desk, rendering an "unavailable" state until M13 fills it, so M13 adds a provider rather than reworking the desk.
- Buyer list filtered by product, SKU, size, date and channel, exported as CSV or XLSX.
- Public intake API (§23):
  - site API keys, HMAC, Turnstile, rate limits, idempotency
  - an integration doc for landing-page developers in `docs/public-api.md`
- Realtime updates in the queue and lists.

**Acceptance checks**

1. E2E, keyboard only: phone to confirmed order. The scripted run reports its time as a server-plus-render latency budget and stays under 30 s. It measures the app, not an operator, so a human-timed run happens at the pilot and its number goes in the progress log.
2. Buyer list export counts match a direct SQL count for the same filters.
3. Public API behaviour:
   - a signed request creates a pending `landing_page` order with UTMs
   - a bad signature returns 401
   - a replayed idempotency key returns the same order
   - exceeding the limit returns 429
4. A new order appears in a second sales session's queue without a refresh (two browser contexts).
5. Sales sees only their own orders plus the unassigned queue (matrix test).

---

## M12: Courier v1 and COD reconciliation

Phase 1 · Effort MAX · Depends on: M11 · Gate: G1 · Architecture: §7, §9, §20, §21

**Goal:** cash held by the courier is tracked from booking through settlement into the right wallet.

**Build**

- Courier accounts per org, with encrypted credentials.
- The `CourierAdapter` interface, a fake adapter, and the primary courier's adapter (D-006), built from the courier's official docs.
- A booking job (on_confirm or on_pack) with retries, a dead-letter queue and the `delivery.booking_failed` alert.
- Status sync by webhook if the courier supports it, otherwise polling, with a normalized mapping table.
- Tracking timeline on the order detail.
- Handover confirmation.
- A returns receiving screen with inspection (sellable or damaged) and the postings.
- Settlement file import for the primary courier:
  - matching
  - exceptions report
  - approval
  - postings for charges and the net amount to the wallet
  - business dates per D-037: a settlement posts on its own date, and if that period is closed it posts to the earliest open period while keeping the original date as a reference field
- Courier receivable aging and the COD reconciliation report.

**Acceptance checks**

1. Adapter contract tests pass against recorded fixtures. A live sandbox smoke test runs if credentials exist; otherwise it is skipped and noted in the report.
2. Every provider status is covered by a mapping test.
3. Duplicate webhooks or polls never double-transition or double-post.
4. Importing a sample settlement file gives matched totals equal to the file totals and lists every mismatch. Posting happens only after approval. A settlement dated inside a closed period posts to the earliest open period and keeps its original date (D-037).
5. E2E scenario: book → deliver → settle leaves that consignment's courier receivable at zero, and the P&L shows the courier charges.
6. A booking that fails after all retries raises `delivery.booking_failed` and flags the order.

---

## M13: Fraud check v1

**Removed from scope by the owner on 2026-10-02 (D-291). The code built for it was deleted on branch `remove-fraud`. Do not build.**

Phase 1 · Effort XHIGH · Depends on: M10 · Gate: G2 · Architecture: §5, §10

**Goal:** an agent sees how trustworthy a phone number is, across all five brands, before confirming.

**Build**

- Phone hashing with HMAC.
- Cross-org `phone_signals`, maintained from order events.
- The `FraudSignalProvider` interface and a Steadfast provider (wrapping `fraudjs` if the user provides it, D-010), with a TTL cache and throttling.
- The trust score function and per-org rule bands (D-011).
- The badge and its reasons in the order desk.
- A confirm guard: a block needs an org_admin override with a reason, which is audited.
- The `order.fraud_flagged` event.

**Acceptance checks**

1. Table-driven score tests: a new customer, 10/10 delivered, 3/5 returned, a provider-only result, a manual flag.
2. Returns in org A lower the trust score in org B, and org B sees counts only: no org A order data (API test).
3. When the provider times out, the badge falls back to an internal-only score marked "provider unavailable", and the order desk keeps working.
4. A cached lookup stays under 300 ms p95, measured by `scripts/bench.mjs` with its sample count recorded.
5. A block override needs org_admin and records the reason in the audit log.

---

## M14a: Data migration and opening balances

Phase 1 · Effort MAX · Depends on: M06–M12 · Gate: G3 · Architecture: §7, §8, §25

**Goal:** the pilot brand starts with books and stock its accountant will sign.

**Build**

- Importers, each with a dry run and an atomic commit:
  - SKUs
  - opening stock per location with unit cost
  - supplier dues and advances
  - wallet balances
  - courier COD still in transit
  - customers, with their historical order outcomes
- An opening-balance journal dated the evening before go-live.
- A reconciliation report for the accountant to sign off.
- A demo org for training, seeded from anonymized data.

**Acceptance checks**

1. A dry-run import of the sample data shows a balanced opening trial balance, and stock value = Σ(qty × cost).
2. A bad row anywhere in an importer leaves no partial state: the commit is all-or-nothing.
3. Re-running an importer with the same file is idempotent and creates no duplicates.
4. The opening-balance journal's trial balance is zero, and its inventory total equals the inventory module's stock valuation to the poisha.
5. The reconciliation report is generated and reviewed. **Human:** the client's accountant signs it off before go-live.

---

## M14b: Deployment, observability, go-live kit

Phase 1 · Effort XHIGH · Depends on: M14a · Gate: G3 · Architecture: §25, §26, §28

**Goal:** Phase 1 can run in production, and there is a way back that someone has actually walked.

**Build**

- Deployment:
  - production Dockerfiles
  - Kamal config for api, worker, Valkey and Gotenberg
  - Cloudflare Pages config for the SPAs
  - separate database roles on managed Postgres
  - migrations run as a release step
- Observability: Sentry, OpenTelemetry, pino redaction, health checks, uptime checks.
- Backup and restore runbook, with a drill executed on staging.
- Runbooks in `docs/runbooks/`.

**Acceptance checks**

1. The staging deploy has green health endpoints. The human confirms the URL.
2. The restore drill has been executed on staging and documented with timings.
3. A rollback to the previous release has been executed on staging and documented.
4. `/security-review` has been run with no open high-severity findings.
5. The runbooks exist: deploy, rollback, restore, secret rotation, courier outage, month-end close.

**After M14b (human):** pilot one brand for 2–3 weeks. Log issues as follow-ups and run fix sessions before moving on.

---

## M15: Multi-courier, webhooks, tracking (Track A)

Phase 2 · Effort XHIGH · Depends on: M12 · Gate: G5 · Architecture: §9, §21

**Build**

- Adapters for the remaining couriers (D-006).
- Zone → courier rules.
- Bulk booking and label printing.
- A public tracking page in the portal app: order number plus the last 4 digits of the phone.
- Automatic settlement fetch where the courier's API supports it.
- Courier performance report: delivery rate, average days and return rate, by zone.
- A stuck-parcel queue: active consignments with no status change in N days, with bulk re-poll, an escalation note and a courier-ready export. This is where COD cash actually goes missing.

**Acceptance checks**

1. Contract tests and complete mapping tables for each adapter.
2. Courier selection rule tests.
3. The tracking page leaks nothing without the correct phone digits.
4. Settlement fetch is idempotent.
5. Seeded consignments past the staleness threshold appear in the stuck-parcel queue, and fresh ones do not.

---

## M16: Buyer profiles, notifications, basic promo codes (Track A)

Phase 2 · Effort XHIGH · Depends on: M11 · Gate: G5 · Architecture: §10

**Build**

- Buyer stats and a profile page.
- The RFM job.
- Birthday and anniversary capture, and the daily occasions job.
- The `notify` module:
  - a real SMS adapter plus a fake
  - bn/en templates
  - opt-outs, quiet hours, delivery log
- Minimal promo codes: percent, flat and free delivery, with limits, validity and personal codes. Validated in the domain layer and applied in the order desk.
- A re-engagement list builder with export.

**Acceptance checks**

1. RFM segment tests.
2. The occasions job is idempotent: one code and one message per customer per occasion per year.
3. Table-driven promo validation tests: expired, limit reached, minimum order not met, wrong channel.
4. Quiet hours are respected.
5. E2E: a promo code applied in the order desk.

---

## M17: Advance payments and return reasons (Track A)

Phase 2 · Effort XHIGH · Depends on: M16 · Architecture: §7, §10

The fraud half of this milestone (more providers, address signals, the rule engine and
`require_advance`) was removed with the fraud check (D-291). What remains is accounting.

**Build**

- Advance recording: the agent captures the bKash transaction id and accounts verifies it (a gateway is optional, D-013).
- The advance posts to customer advance and is applied on delivery.
- Return-reason capture and analytics.

**Acceptance checks**

1. Advance scenario (golden books): the advance is applied on delivery and refunded on cancel, per policy.
2. An unverified advance never reaches the books.
3. Return reasons are captured on every return and reported by reason.

---

## M18: Marketing (Track B)

Phase 3 · Effort XHIGH · Depends on: M11 · Gate: G6 · Architecture: §11

**Build**

- Campaigns and manual spend entry.
- A Meta spend import job, with a token per org.
- Attribution resolution (priority order in §11).
- A marketing dashboard using the exact metric definitions: CPO, CPDO, delivered ROAS, return rate.
- Leads, with segment reports by product, size, age band and profession.
- The CAPI delivered-purchase sender.
- Hashed custom-audience export.

**Acceptance checks**

1. The metric functions reproduce hand-computed values on a fixture dataset.
2. Spend import is idempotent per (campaign, date).
3. A snapshot test of the CAPI payload shows no plaintext PII and a stable event_id.
4. Attribution priority tests.

---

## M19: HR core, attendance, payroll (Track B)

Phase 3 · Effort MAX · Depends on: M08 · Gate: G7 · Architecture: §7, §12

**Build**

- Employees, with encrypted fields.
- Attendance: manual entry plus CSV import mapping.
- A working-day calendar.
- Salary structures (D-029).
- The payroll run: draft → approve → post → pay, with loan deductions and bonus inputs.
- Payslip PDF in Bangla.
- Employee loans and their schedules.
- All postings.

**Acceptance checks**

1. Scenario: 3 employees, 1 loan and some absences produce exact net pay and journals.
2. A payroll run cannot be posted twice.
3. Encrypted fields are unreadable in a raw database query.
4. HR and accounts permissions follow the matrix.

---

## M20: Targets, bonus rules, productivity (Track B)

Phase 3 · Effort XHIGH · Depends on: M19, M11 · Architecture: §12, §19

**Build**

- Targets.
- The weekly split, weighted by working days using largest remainder.
- A progress rollup and the `target.progress` event.
- The bonus rule DSL: evaluator, preview and approval, feeding payroll.
- Productivity metrics from events: pickup time and orders per active hour.
- An agent dashboard and HR reports.

**Acceptance checks**

1. Property test: the weekly split sums exactly for random months and targets.
2. Table-driven bonus evaluator tests.
3. Pickup time is correct on seeded event streams, including reassignment.
4. An agent sees only their own stats.

---

## M21: Reseller engine

Phase 4 · Effort MAX · Depends on: M10, M12 · Gate: G8 · Architecture: §7, §13

**Build**

- Reseller accounts and onboarding approval.
- Margin rules resolved by specificity.
- Charge slabs.
- The reseller order service: validation, fraud check, reservation from the Beownz location.
- A white-label invoice PDF.
- The earnings lifecycle with postings: accrue, make available, reverse, return fee (D-015–D-018).
- Payout requests, approval and batches.
- Beownz admin screens.
- The performance report.

**Acceptance checks**

1. Pricing resolution tests: specificity order, and rounding for percent vs fixed margins.
2. Property test: income = Σ(selling − reseller price) − slab − policy charges.
3. Scenario: a delivered, a returned and a partially delivered reseller order leave the reseller balance equal to the ledger's reseller payable.
4. A reseller can never see cost or another reseller's data (API tests).

---

## M22: Partner portal (reseller)

Phase 4 · Effort XHIGH · Depends on: M21, M16 · Architecture: §13, §19, §24

**Build**

- The `portal` PWA:
  - phone OTP login, using the real SMS adapter
  - catalog with reseller-visible fields only and live availability
  - mobile-first order entry
  - orders and tracking
  - earnings and payout requests
  - performance
- Installable, with web push.

**Acceptance checks**

1. Mobile-viewport E2E: log in → place an order → receive the pushed status update.
2. A Playwright network assertion shows no cost or foreign fields in any response.
3. The PWA meets installability criteria: an audit confirms the manifest, icons, start URL, display mode and a registered service worker, with the tool and version recorded.

---

## M23: Branches and showroom POS

Phase 4 · Effort MAX · Depends on: M08, M10 · Architecture: §7, §14

**Build**

- Branch dashboards (D-014).
- The `pos` PWA:
  - shifts
  - barcode scanning and cart
  - permission-bound discounts and promo codes
  - split payment
  - 80 mm receipts
  - returns and exchanges
- An offline queue with idempotent sync and conflict review.
- POS postings.
- Branch daily closing.

**Acceptance checks**

1. Offline E2E:
   - three sales made offline sync exactly once after reconnecting
   - stock and wallets are correct afterwards
2. Re-sync attempts never double-post.
3. A stock shortfall at sync creates a review item.
4. A receipt prints through the print CSS.

---

## M24: Analytics, dashboards, leaderboard

Phase 4 · Effort XHIGH · Depends on: M12, M18, M20, M23 · Architecture: §18, §19

**Build**

- Rollups and their jobs.
- The org admin dashboard and the super-admin consolidated dashboard.
- The leaderboard: normalized metrics, a composite score with configurable weights, visibility per D-023.
- Insight rules.
- An optional LLM narrative behind a feature flag.
- Exports.

**Acceptance checks**

1. Rollups equal direct queries on seeded data.
2. Leaderboard visibility follows D-023.
3. Unit tests for the insight rules.
4. A test proves the LLM payload contains no PII.

---

## M25: Investors

Phase 5 · Effort MAX · Depends on: M08 · Gate: G9 · Architecture: §7, §15

**Build**

- Investors, investments per org, documents.
- Distributions (D-019).
- Withdrawals with maker-checker.
- Postings.
- Investor pages in the portal, with 2FA mandatory.
- Statements.

**Acceptance checks**

1. An investor sees only their own data (API and E2E).
2. The withdrawal flow posts correctly through approval.
3. Documents are available only through signed URLs.

---

## M26: Company loans

Phase 5 · Effort XHIGH · Depends on: M08, M16 · Architecture: §7, §15

**Build**

- Loans.
- Flat and reducing-balance schedules.
- The reminders job.
- Payment postings split into principal and interest.
- Statements.

**Acceptance checks**

1. Property test: Σ principal = the loan amount.
2. A reducing-balance example matches a hand-computed table.
3. Each reminder fires once per instalment.
4. Postings are correct.

---

## M27: Message Hub (Chatwoot)

**Removed from scope by the owner on 2026-10-02 (D-290). Do not build.**

Phase 5 · Effort XHIGH · Depends on: M11, M13, M16 · Gate: G10 · Architecture: §16

**Build**

- Chatwoot compose file, and a runbook for per-org inbox setup.
- The ERP side panel at `/embed/chatwoot`: customer profile and history, fraud badge, recent orders, prefilled create-order form.
- A webhook receiver that links conversations to customers and computes response-time stats.
- Conversation ids stored on orders created from the panel.
- Build against Chatwoot's current docs.

**Acceptance checks**

1. Inside the Chatwoot iframe on the same parent domain, the panel loads with the ERP session and creates an order linked to the conversation.
2. Webhook verification and idempotency tests.
3. Response-time metrics match a fixture.

---

## M28: Agent activity extension

**Removed from scope by the owner on 2026-10-02 (D-292). Do not build.**

Phase 5 · Effort XHIGH · Depends on: M20 · Gate: G11 · Architecture: §16

**Build**

- The WXT extension:
  - enrolment with a one-time code
  - domain-only heartbeats with idle/active state and focus
  - batching and an offline buffer
- API endpoints.
- A per-role allowlist.
- Daily reports.
- A guide for force-installing through Chrome policy.

**Acceptance checks**

1. Domain extraction strips paths and queries (unit tests).
2. Unenrolled devices are rejected.
3. Reports match seeded heartbeats.
4. A database assertion proves no URL paths are stored.

---

## M29: Landing page builder and promotions

**Removed from scope by the owner on 2026-10-02 (D-290). Do not build.**

Phase 5 · Effort XHIGH · Depends on: M11, M16 · Gate: G12 · Architecture: §17, §10

**Build**

- `packages/landing-blocks`.
- The Puck editor in the console, with preview.
- Page versions and publishing.
- The `sites` app: multi-domain rendering with ISR and on-demand revalidation.
- The order form, posting to the intake API with Turnstile.
- Pixel and CAPI deduplication.
- The full promo engine: campaign offers and auto-apply.
- Landing analytics.

**Acceptance checks**

1. E2E:
   - build a page in the editor and publish it
   - the page is served on a test domain
   - an order submitted from it appears with the `landing_page` channel and its campaign
2. Drafts are never publicly accessible.
3. A sample page scores Lighthouse mobile performance ≥ 90, with the Lighthouse version and throttling preset pinned in the script and recorded in the report.

---

## M30: Hardening and launch readiness

Launch · Effort MAX · Depends on: all · Architecture: §25–§29

**Build**

- `/security-review`, plus `/code-review` on high-risk modules, with fixes.
- k6 load tests for the order desk APIs and public intake.
- A confirmation run of the `check-route-matrix` gate from M02b, plus a report listing every route with its ability and test.
- A production-like restore drill.
- Alert rules and retention policies.
- An accessibility pass.
- Training guides and a go-live checklist.

**Acceptance checks**

1. The §29 targets are met, or each gap is documented with a plan.
2. No open high-severity findings.
3. The `check-route-matrix` gate, in `pnpm verify` since M02b, is green, and the route report is attached.
4. The restore drill's timing is documented.
5. The go-live checklist is signed off by the human.

---

# Wave 3: one ERP per brand, the mother ERP, the website (D-469)

Added on 2026-10-05 from the owner's instruction (D-469). Overview in `docs/plans/wave3.md`;
each milestone's plan in `docs/plans/M31.md` to `M37.md` holds the detail.

## M31: One ERP per brand (brand edition)

Phase 6 · Effort MAX · Depends on: M30 part 1 · Architecture: §30

**Build**

- A deployment names its brand (`ERP_BRAND_SLUG`) and refuses to start beside another real brand; `db:seed --brand`.
- The all-brands routes and screens leave the brand ERP (consolidated wallets and P&L, group dashboard, leaderboard).
- White label: nothing a brand's staff, shoppers or website developer can see names Elysium (unless the brand is Elysium) or another brand.
- Owner sign-in link: a short-lived Ed25519-signed assertion, checked with a public key in the brand's env, single use.
- `infra/brand/`: one compose project per brand with its own Postgres.

**Acceptance checks**

1. A brand deployment beside a second real brand refuses to start.
2. The cross-brand routes answer 404 and have no screens.
3. A brand build of the console, till and portal contains no `elysium` and no other brand's name.
4. A valid owner link signs in once; expired, replayed, wrong-audience, wrong-key or tampered links are refused alike; owners are not listed as staff.
5. `pnpm verify` green; ledger-auditor on the tenancy and auth diff.

## M32: The mother ERP

Phase 6 · Effort MAX · Depends on: M31 · Architecture: §30

**Build**

- `apps/mother-server` and `apps/mother-console`, with their own database, sign-in (TOTP for everyone) and owners.
- Brand registry with encrypted read-only connections and owner-link keys; a worker pulls each brand's rollups and snapshots.
- Overview, leaderboard, brand pages with live lists, accounts across brands, "Open brand ERP".
- `infra/mother/`.

**Acceptance checks**

1. Overview totals equal the sum of each brand's own dashboard for the same range.
2. "Open brand ERP" signs the owner in, once.
3. The mother's read role cannot write to a brand database.
4. An unreachable brand shows its last figures with their age; the others still load.
5. No brand process or page calls the mother.
6. `pnpm verify` green; ledger-auditor on the consolidated money reads.

## M33: Website catalog and content from the ERP

Phase 6 · Effort XHIGH · Depends on: M31 · Architecture: §31

**Build**

- Web fields on products and categories, size charts, website settings, hero slides, menu, old-id map.
- The signed, server-to-server storefront read API; public images.
- The console's Website section and the product page's Website card.

**Acceptance checks**

1. Hidden products never reach the storefront; shown ones carry live available quantity at the web locations only.
2. An old slug redirects.
3. Bad signatures, stale timestamps and revoked keys are 401; no storefront response carries a cost field.
4. Settings, hero, menu and size charts round-trip through the console (stack spec, screenshots).
5. `pnpm verify` green; ledger-auditor on the tenancy diff.

## M34: Website buying: checkout, accounts, payment

Phase 6 · Effort MAX · Depends on: M33 · Architecture: §31

**Build**

- Cart quote and checkout priced by the ERP; stock held at placement; shopper order view.
- Website customer accounts (email code, Google link, password reset), linked to buyers.
- SSLCommerz with server validation and IPN, posted as a verified advance; SMTP emails.

**Acceptance checks**

1. A quote and its order agree to the poisha; a price change in between is `409 CART_REPRICED`.
2. Racing for the last unit: one order, one `409 OUT_OF_STOCK`, stock never negative.
3. A payment whose validated amount differs from the order is refused; a correct one posts and lowers the COD amount.
4. Account flows work end to end; codes and tokens are stored hashed.
5. `pnpm verify` green; ledger-auditor on the money and stock diff.

## M35: Website offers, tracking, ncom

Phase 6 · Effort MAX · Depends on: M33, M34 · Architecture: §31

Built in two parts (plan `docs/plans/M35.md`): M35a, flash sales and discounts (checks 1, 2
and 6 for them); M35b, the rest.

**Build**

- Flash sales, the old site's discount engine in integer poisha, campaign links. (Landing pages: none; they are ncom.bd's, D-550.)
- Meta pixel/CAPI and GA4 settings and server events; the ncom.bd connector; the packing scanner routes and Scan page; order labels.

**Acceptance checks**

1. A 5-unit flash sale sells exactly 5 under 20 concurrent checkouts; a cancel gives the unit back.
2. The ported discount engine matches the old one on recorded carts.
3. Withdrawn: the owner dropped the landing pages (D-550).
4. The old site's `ncom-check.mjs` passes against the ERP.
5. Scanner sign-in and lookup work; a revoked token is refused.
6. `pnpm verify` green; ledger-auditor on pricing, stock and promo.

## M36: The new Elysium website on the ERP

Phase 6 · Effort MAX · Depends on: M34, M35 · Amended on 2026-10-05 (D-561: start fresh; D-550: no landing pages)

**Build**

- The website (`D:\Projects\elysium`, branch `erp-storefront`) reads and writes only through the brand ERP's signed storefront API; its admin panel, database, demo kit and landing pages go; `/admin` redirects to the ERP.
- Nothing old is imported except, optionally, the customers (M34's `pnpm migration legacy-customers`).
- A deploy kit for `demo.elysium-lifestyle.bd` on the brands server.

**Acceptance checks**

1. A Playwright pass of the shopper journeys against a brand ERP: browse, search, product, cart, checkout (COD), sign up with the emailed code, sign in, reset password, account orders, an old address redirecting, `/admin` going to the ERP.
2. No database connection and no admin route left in the website (a check in its CI).
3. The website builds and lints; the ERP's `pnpm verify` stays green.

## M37: Go live: brand servers, mother, switch-over

Phase 6 · Effort XHIGH · Depends on: M31–M36 · Gate: owner's servers, domains, credentials, switch-over date

**Build**

- The brands server and the mother server installed; the Elysium switch-over runbook rehearsed, then run with the owner.

**Acceptance checks**

1. Each brand deployment passes its health checks and the bundle scan.
2. The mother shows Elysium's figures and opens its ERP.
3. The switch-over is rehearsed on staging with timings.

## M38: Barcode stickers, strict stock, scan-to-pack and packing video

Phase 6 · Effort MAX · Depends on: M33, catalog-stock-ux · Decisions D-600 to D-619

**Build**

- M38a: the complete new-product form; stock in hand at a cost per piece while the opening stock window is open; an EAN-13 for every SKU; stickers for thermal rolls (38 × 25, 40 × 30, 50 × 25 mm) and A4 sheets; the scanner anywhere in the console and on stock screens.
- M38b: the packing station (scan each piece against the order), the packing video kept until seven days after delivery.

**Acceptance checks**

1. Stock in hand posts one balanced journal per entry and offers one sticker per piece.
2. Every SKU has a valid, unique EAN-13; scanning it opens the variant.
3. Sticker PDFs have the exact page size per medium.
4. Stock in hand is refused once the window is closed.
5. A wrong or extra scan at packing is refused; a complete order becomes packed.
6. The packing video is deleted seven days after delivery.
7. `pnpm verify` green; ledger-auditor on the posting, the window and the packing transition.

## M39: Catalog management the way a fashion brand works

Phase 6 · Effort MAX · Depends on: M38a, M34 · Decisions D-620 to D-649

**Build**

- M39a: delete when unused, archive when used, everywhere a brand keeps a list; "empty and delete" for categories and size charts; a reference port so the catalog asks other modules.
- M39b: prices by size or colour and in bulk; buying price per variant on every receipt; a standard buying price in supply; regular (compare-at) price; duplicate product; product list row and bulk actions; per-colour photos; variant barcode, weight, default size chart.

**Acceptance checks**

1. Unused rows delete; used rows archive with the reason; nothing referenced by stock, orders, POS, supply or journals can be deleted.
2. A category in use is emptied into another and deleted in one transaction.
3. Prices by size in one step; a bulk +10% previewed and saved, with history.
4. Per-variant buying prices on a receipt give the right WAC; cost and margin only for read:cost.
5. A standard buying price pre-fills the next receipt and never appears in a catalog response.
6. Duplicate product copies variants and prices, not stock.
7. The website shows regular-price and flash-sale strike-throughs; "On sale" works.
8. `pnpm verify` green; ledger-auditor; stack specs with screenshots; acceptance-auditor.

## M41: Order workflow, ownership and auto-assignment

Phase 7 · Effort MAX · Depends on: M16, M38b · Decisions D-710 to D-729

The owner's brief of 2026-10-11. The sales desk (orders, customers, messages) and the fulfilment hub (slips, packing, labels, courier handover) work about 2 km apart, so an order moves from one team to the other once it is confirmed. One person handles each order at a time.

**Build**

- Two desks: the sales desk (each person's work types: orders, messages or both) and the fulfilment hub (at its stock location). Stage queues: New, Verifying, Confirmed, then at the hub To print, Packing, Packed, Handed to courier.
- Ownership: the first person to open an unassigned order takes it. Everyone else sees who has it. Every action they try asks them to acknowledge the owner first; the server refuses it without that, audits it with it, and tells the owner. The owner can release or hand over the order, and a supervisor can reassign it.
- Verification calls: each call attempt logged (reached, no answer, busy, wrong number, call back at a time), with the attempt count and the call-back time shown in the queue.
- Presence: the console reports whether each person is active, idle or away in the ERP (only the ERP tab, never other websites).
- Auto-assign (a brand setting): a new order is offered to the active person with the fewest open orders. They accept or decline within a countdown; on a decline or a timeout it goes to the next person; with nobody active it waits in the queue.
- Team board for supervisors: who is active, idle or away, their open orders, today's confirmed orders, outstanding offers, and reassignment.
- Hub handoff: confirmed orders appear in the hub's queue at its location; bulk slip printing; the packing station; handover to the courier.

**Acceptance checks**

1. Two people taking the same new order at once: exactly one succeeds, and the other sees who has it.
2. A non-owner's action without the acknowledgement is refused; with it, it succeeds, is audited and the owner is told in real time.
3. Auto-assign offers to the least-loaded active person and never to an idle or away one; a decline or an expiry moves the offer on; an accept is atomic.
4. Call attempts are recorded and shown, and call-back times order the queue.
5. The hub sees confirmed orders at its location, and the sales desk sees the hub's progress.
6. `pnpm verify` green; ledger-auditor (permissions, tenancy); a stack spec with screenshots; acceptance-auditor.

## M42: Unified inbox and customer panel

Phase 7 · Effort MAX · Depends on: M41 (for auto-offer), M16 · Decisions D-730 to D-749

**Build**

- Facebook Messenger, Instagram and WhatsApp through Meta's official APIs: one signed webhook in, replies sent by a job after commit, and the 24-hour messaging window respected. Channel credentials are entered in Settings and sealed. The adapters stay marked unverified until real credentials are tested.
- One inbox for every channel, filtered by mine, unassigned, channel, stage and unread. Conversations are assigned like orders: take it, ownership warnings, and (after M41) auto-offer to people whose work types include messages.
- Contact stages: Visitor, Lead, Customer (automatic once they have ordered), Not qualified, Fraud.
- Right panel: phones and addresses found in the messages, saved in one click; the matched customer with every order, delivery and return record and spend; dated notes with who wrote them; the products they are interested in (live price, sizes in stock, photo); tags; an order created from the chat, prefilled.

**Acceptance checks**

1. A signed webhook for each channel opens or threads a conversation; a bad signature is refused; a repeated delivery is ignored.
2. A reply is sent by a job after commit; free text outside the 24-hour window is refused with the reason.
3. A phone number in a message matches an existing customer and shows their orders; the contact becomes Customer when an order is placed from the chat.
4. Notes and product interests are saved and shown with live catalog data.
5. RLS on every new table; `pnpm verify` green; ledger-auditor (tenancy, permissions); a stack spec with screenshots; acceptance-auditor.

## M43: Premium order documents, English only

Phase 7 · Effort HIGH · Depends on: M38b · Decisions D-750 to D-759

The owner's decision of 2026-10-11: the brands never wanted Bangla. Everything, invoices above all, is in formal English with a clean, premium design.

**Build**

- A redesigned order slip, invoice and parcel label: order number, cash to collect, and the customer's name, phone and address large and bold; the order barcode; the courier and consignment; a clean items table and totals; the brand's name.
- English everywhere: documents, SMS, emails, till receipts, website account messages and district names. The console's language switch and the Bangla locale are removed.

**Acceptance checks**

1. Slip PDFs show the order number, cash to collect, name, phone and address in large bold type; the barcode scans at the packing station; page sizes are exact.
2. No Bangla characters (U+0980 to U+09FF) in any rendered document, SMS or email.
3. The console has no language switch, and the i18n check passes with English only.
4. `pnpm verify` green; screenshots of each document; acceptance-auditor.

## M44: A fast, alive inbox for the sales desk

Phase 7 · Effort MAX · Depends on: M42, M41 · Decisions D-760 to D-779

The owner's brief of 2026-10-12, after the first real Messenger chat: the screens feel flat; make them alive (motion, sound, notifications) and make selling from a chat as fast as possible. Customers and staff may write in Bangla.

**Build**

- M44a, the inbox itself:
  - fix the inbox's height and scrolling, and fetch each sender's name and photo;
  - motion: messages slide in, presence and unread counts animate; reduced motion respected;
  - sounds made in the browser for a new message, an offer and a sent reply, with a mute switch per person;
  - desktop notifications when the tab is hidden;
  - Bangla typed by customers or staff shown in a proper Bangla font;
  - saved replies: a shared library with shortcuts typed after "/", placeholders (name, order number, total) and usage counts.
- M44b, selling from the chat:
  - sizes, measurements, quantities, phones and addresses detected in English and Bangla messages, offered in a side card to add in one click;
  - a measurement turned into a size through the product's size chart;
  - an instant product picker (name, SKU or barcode; photo, price and sizes in stock) driven by the keyboard;
  - a draft order in the panel (items, sizes, quantities, delivery charge, discount, advance) placed without leaving the chat.

**Acceptance checks**

1. The inbox fills the window and scrolls inside its panes; senders show their names.
2. A new message animates in and plays its sound unless muted; a hidden tab gets a desktop notification.
3. A saved reply is inserted with "/" and its placeholders filled.
4. "XL", "L size", "chest 42" and their Bangla forms are detected and added with the right size and quantity.
5. An order is placed from the panel's draft in under 30 seconds of clicks.

## M45: Voice messages and calls in the inbox

Phase 7 · Effort MAX · Depends on: M42 · Decisions D-780 to D-799

**Build**

- Voice messages received from Messenger, Instagram and WhatsApp are stored and played in the thread; staff record one in the browser and it is sent in each channel's accepted format.
- Calls from Messenger and WhatsApp (and Instagram where Meta offers it) ring in the console: answer or decline in the browser, with each call, missed or answered, kept in the conversation. Built from Meta's official calling documentation and marked unverified until tested.

**Acceptance checks**

1. A voice message from each channel plays in the thread; a recorded one is sent and its delivery recorded.
2. An incoming call rings for the conversation's owner (or everyone on the desk when unassigned), can be answered or declined, and is logged.

## M46: Labels and Packaging, with terminals, printers and lots

Phase 7 · Effort MAX · Depends on: M38b, M38c, M41, M43 · Decisions D-800 to D-829

The owner's brief of 2026-10-17. Label printing and packing become their own areas. Each has several terminals, with people assigned to them. A parcel label prints by itself once the courier gives the order its consignment. An order that needs several bags gets one slip and label per lot.

**Build**

- **Labels** (its own tab):
  - label terminals and printers (network printers reached from the brand server on the hub's LAN, and a browser print station as the fallback);
  - automatic printing the moment an order has its consignment;
  - a print queue, and reprints with a reason;
  - a log of every print: what, which lot, which printer and terminal, who or automatic, when, and how many times.
- **Packaging** (its own tab; the pack station moves here):
  - packing terminals, each with one or more IP cameras;
  - people assigned to terminals, and a computer bound to its terminal;
  - the packing queue, packing by lot, and handover that needs every lot scanned;
  - a live view of each terminal (who is on it, camera and printer state, orders per hour).
- **Lots:** the label printer or the packer sets how many bags an order needs. Each lot gets its own slip and label ("Lot 2 of 3") with its own barcode. The order is packed only when every lot is packed, and handed over only when every lot is scanned.

**Acceptance checks**

1. An order that gets its consignment is queued and printed on its terminal's printer without a click, and the print is logged.
2. A reprint is logged with its reason and count; the log answers "how many times, when, by whom, where".
3. An order split into 3 lots prints 3 slips and labels; packing and handover refuse until every lot is done.
4. People are assigned to terminals; a terminal's cameras record its packing; the terminal view shows who is working there.
5. Printers are reachable only on private LAN addresses; printing never runs inside a database transaction.

## M47: Phone calls through Envo

Phase 7 · Effort MAX · Depends on: M41, M42 · Decisions D-830 to D-862

The owner's brief of 2026-10-18. Staff call customers from the ERP through Envo, the owner's own SIP service (`https://envo.enfinito.cloud`; its API and widget are documented in its Developers page, and its source is the reference). Each brand's ERP holds its own Envo connection, each staff member gets an extension, and every call is logged with its recording.

**Build**

- **Connections** (Settings → Calls): one or more Envo connections per brand, each with its base URL, API key and webhook secret (sealed, write-only, shown as fingerprints), a test that reads its extensions and numbers, and the webhook address to paste into Envo.
- **Extensions:** the connection's extensions, with live presence, assigned to the brand's staff (one person per extension, one extension per person).
- **Calling:** a Call button wherever a customer's phone is shown (the order page, the order desk's verification calls, the customer, the inbox's customer panel). It rings the agent's extension, then dials the customer (Envo's `POST /api/v1/calls`). A phone inside the console (Envo's embedded widget, with a token minted by the ERP for the signed-in person's extension) answers incoming calls and opens the caller's customer and orders.
- **Logs and recordings:** Envo's signed webhooks record each call (direction, numbers, extension, person, answered, talk time) against the customer and their orders, and M41's call log takes it. Each recording stays with Envo and is played through from Envo where the call is shown (D-858). After each call its person wraps it up (D-859), and a caller panel shows the caller's orders, details and call history (D-860). A sync reads Envo's call history to fill any missed webhook. A Calls page lists every call with filters, the live calls and each extension's state.

**Acceptance checks**

1. A connection is saved with its secrets sealed; the test answers its extensions; a wrong key is refused with a clear reason.
2. An extension is assigned to a person; their Call button rings their extension, then the customer; a person with no extension is told so.
3. A signed `call.ended` webhook is logged against the customer and order with its person; a bad signature or an old timestamp is refused; a repeated delivery is logged once.
4. The recording is played through from Envo, never stored in the ERP, from the order page and the Calls page, only for roles that may hear it (D-858).
5. No call to Envo runs inside a database transaction, and no API key, webhook secret or full phone number reaches a log.

## M48: Customer numbers and people

Phase 7 · Effort MAX · Depends on: M47 · Decisions D-870 to D-889

The owner's ask of 2026-10-19: "a customer can have multiple numbers like primary, secondary, tertiary and so on but each number must have a details written by staff like why this customer use that. also some time this can happen with same number another person ordered from the same home or their relatives. also this can happen someone ordered on behalf of them and put the address and number someone else. please find all possibilities and solve them."

**Build**

- **Several numbers per person:** `sales.customer_phones`, ranked, each with its kind, whose it is, the staff's note, its source and who added it; Add (with a required note), Make primary, Edit and Retire with a reason on the buyer page's Numbers card; automatic numbers marked "Needs details".
- **One number, several people:** the buyer's phone no longer unique; a resolver in `ORDERS_API` (candidates and the automatic pick); the desk's and the inbox's chooser; the shared-number flag on the desk; search by any number.
- **Orders for someone else:** the buyer apart from the recipient (`placed_for`, `recipient_customer_id`, `placed_for_note`); the desk's "For someone else"; ncom's two phones; Call buyer and Call recipient on the order page.
- **Correcting mistakes:** a supervisor's Change buyer (counts moved) and Merge with… (numbers, addresses, orders, notes; other modules follow on `customer.merged`).
- **The caller panel:** the person's numbers with their notes, and everyone on the calling number with a switch.

**Acceptance checks**

1. A buyer gets a second number with a note; a number without a note is refused from the Numbers card; Make primary moves the buyer's phone to it; another brand sees none of it (RLS).
2. A number on two people lists both at the desk; an order by that phone alone goes to the primary own number's person and is flagged "check the buyer: shared number"; "Buyer is right" clears it; a retired number finds nobody.
3. An order for someone else keeps the buyer and the recipient apart, and the recipient's number joins the buyer's only when ticked.
4. A supervisor changes an order's buyer and the counts move; a sales agent is refused. A merge moves the other record's orders, numbers and a telephony call to the kept record.
5. Every new route is in the route matrix with a fixture; no number or note text reaches an audit row.

## M49: The inbox workspace and the customer in the chat

Phase 7 · Effort HIGH · Depends on: M48 · Decisions D-890 to D-897

The owner's ask of 2026-10-19: a rounder, organised inbox that looks like a messaging platform; a premium customer panel; every product a search finds, in its own infinite scroll; and the customer's numbers, email, addresses and other details seen and edited from the inbox, connected to customer management, products, orders and notes.

**Build**

- **The look:** three rounded panes on the canvas; the list's title, live dot, views, pill search and filter pills; rounded rows; a one-line thread header with round actions; rounder bubbles on the canvas; one rounded reply field. Inbox-only styles in the lazy stylesheet.
- **The panel:** an identity header with the stage menu, number and Call, Create order and Customer page; tabs Customer, Order and Notes; each section a card.
- **The customer card:** the linked buyer's details (with the new email), numbers and address book, edited through the conversation (D-890); Save as customer, This is them, Not this customer (D-892); the chat takes the buyer's name when it has none.
- **The address book and the email:** on the buyer page too (D-893, D-894), with a Chats card listing the buyer's conversations and their notes (D-895).
- **Every product:** the picker and "Interested in" page through every match as they scroll (D-897).

**Acceptance checks**

1. A sales agent who cannot open a buyer on the buyer page corrects that buyer's details, numbers and addresses from a chat linked to them; the buyer page shows the same record; no email or address line reaches an audit row.
2. Someone else's chat needs the go-ahead; an unlinked chat has no card to edit; another brand sees nothing.
3. Save as customer makes and links a new buyer with the chat's address; a person on the saved number is linked only when they use it; Not this customer unlinks and keeps the number.
4. The buyer page's address book adds, replaces, makes default and removes, always keeping one default.
5. A search matching 25 products lists all 25 over two pages, none twice.
6. The inbox stack spec passes with the new panel, its screenshots in both themes and no serious or critical accessibility violation; the first download stays within 250 KB.

## M50: Order edit, replace and returns with offers

The owner's request of 2026-10-31 (plan: `docs/plans/M50.md`; D-921 to D-925).

- **Edit:** an order before packing is edited in place on `/orders/$orderId/edit`: items, delivery charge, the person's discount, and the offers it qualifies for (D-921).
- **Change a packed order:** the same screen cancels it and creates a confirmed replacement in one transaction, each naming the other (D-922).
- **Return items:** `/orders/$orderId/return` marks the pieces the buyer gave back (or scans them), re-prices what was kept with the offers panel and a new delivery charge, and records the partial delivery or the whole return (D-924).
- **Product picker:** every product with its photo, sizes, colours, prices, SKUs and stock, a page at a time; search by name, SKU, barcode or slug; on the desk too (D-923).
- **Scans:** a scan fills the page's search box wherever focus is (D-925).

**Acceptance checks**

1. An edit that drops a piece lists the offer the order no longer qualifies for with its reason and refuses it on save; the chosen offer is applied, the old use given back, and the same code can be applied again later.
2. A packed order changed is cancelled and a confirmed replacement created in one transaction; an unpacked order is refused there.
3. A return quote for a parcel with the courier gives nothing to collect for a whole return and, for a partial one, the kept goods less the chosen offer plus the typed charge, beside §7's expectation.
4. The picker lists every product with nothing typed and finds one by barcode; a scan with focus anywhere on a list page fills its search box.
5. Typecheck, lint, the route matrix, i18n, migrations, schema drift, the API client and the first-download budget pass.

## M51: Label-to-label recording, per-lot videos and the return station

The owner's request of 2026-11-01 (plan: `docs/plans/M51.md`; D-930 to D-936).

- **Label to label:** the parcel's label starts each lot's recording, every piece is scanned, the label again stops it; a piece before the label is refused (D-930).
- **The pause:** ten seconds with no scan (the brand's setting) pauses the video; the next scan resumes it, for this computer's camera and the IP cameras alike (D-931).
- **One video per lot:** an order in several lots keeps a video per lot, all under the one order (D-932, D-933).
- **The return station:** Packaging → Returns opens a returned parcel the same way, checks every piece against what went out and receives it into stock with the damaged ones marked, in one transaction (D-934, D-935).

**Acceptance checks**

1. A piece before the label is refused; the label starts lot 1's recording at its own instant; the label again stops it and the order is packed.
2. A two-lot order: lot 2's label is refused while lot 1 is open; lot 1's label closes it and stops its recording; lot 2 is filmed on its own.
3. The database refuses a recording without its label scan, a second stop, and a video part of another lot's recording.
4. The return station opens a returning parcel by its label, refuses a piece that did not go out, and stops at the label; an order not on its way back is refused.
5. The recording's stretches never overlap, lie inside it, and never pause within the idle time of an event (property test).
6. Receive books what was scanned: stock split between the shelf and the damaged shelf, one journal at the dispatch value, one receipt, the session closed, no cost in the answer; a failure after that rolls all of it back.
7. An order with no location of its own is received; a short receipt needs its acknowledgement; a bag stopped by mistake or by its fifteen minutes reopens; the scanner's repeat changes nothing.
8. An order received from another page ends its inspection; both routes at once book it once, with no deadlock.
9. In a real browser with a fake camera, the recorder is recording from the label, paused after the idle time, recording again at the next scan, stopped by the label again, and each lot uploads its own video.
10. Typecheck, lint, i18n, migrations, schema drift, the route matrix, the API client, the white-label check and the first-download budget pass.

## M52: Who says how many lots, and a revised count goes back to Labels

The owner's request of 2026-11-01 (plan: `docs/plans/M52.md`; D-941 to D-945).

- **The first answer:** every order starts as one lot; an order with more pieces than the brand's limit is asked how many lots when a person confirms it (D-941).
- **The last word:** the packer's revised count sends the order to the top of Ready for label, marked; every lot's label prints again; the table waits and is told when they are out (D-942).
- **A count that can be packed:** never more lots than the pieces can fill, whoever sets it (D-943), and fixed once the order is packed (D-944).
- **Only the new labels work:** after a revision the old sticker starts and closes nothing, then or after the new ones print, and does not come back (D-945).

**Acceptance checks**

1. No limit asks nobody and the order stays one lot; at the limit exactly nobody is asked; above it a person's Confirm is refused `ORDER_LOTS_REQUIRED` until it says how many, and the answer is saved.
2. An answer of more lots than pieces is refused; a confirm refused for stock takes its answer back with it.
3. Only the Confirm route asks, not the orders module's own transition; bulk confirm reports the refusal against that order alone and confirms the others; asked and answered over HTTP, with the answer audited.
4. The limit is kept when only the video setting is saved, and cleared when told to.
5. A packer's revision lists the order first in Ready for label with the old count, who and when; an order that simply waited longer is not marked.
6. While the new labels are out, the old label starts and closes nothing and says what to wait for, Close lot is refused and a piece still goes in; once printed the order leaves the list and the same table packs it lot by lot to `packed`.
7. Changing the count back before anything printed makes the old labels good again; after others printed the order is listed again and packing waits for its new label.
8. In a real browser: the Lots dialog says what a change does, the station shows it is waiting with Finish and Close lot disabled, the old label is refused while the recorder runs on, and the station hears the labels by itself.
9. On the order page: a confirm the server takes asks nothing; above the limit it asks and confirms again with the answer; more lots than pieces cannot be sent; any other refusal stays a refusal.
10. A code of the whole order is refused on an order in several lots, and a one-lot order keeps it; a packed order's count is refused up and down; a count past what the pieces left can fill is refused; pages queued for the old count are cancelled and the new ones print through the real route with no reason asked.
11. Typecheck, lint, i18n, migrations, schema drift, the route matrix, the API client, the white-label check and the first-download budget pass.

## M53: Two lot digits on every label, and lots kept through the courier and returns

The owner's request of 2026-11-02 (plan: `docs/plans/M53.md`; D-946 to D-950).

- **Two digits on every label:** `00` for an order in one lot, `01` to `20` for each of several, after the order's ten (D-946).
- **Lots on different days:** a lot left behind stays on the handover's list; one still at the hub when a courier's status ships the order is still recorded (D-947).
- **Lot by lot on the record:** contents, packing, handover and what came back, on the order page and at the return station; a partial delivery fills from the lots delivered (D-948).
- **Open:** a consignment per lot and stock back per lot move money, and wait for the owner's rules (D-950).

**Acceptance checks**

1. An order in one lot is packed from its `00` label, start to finish; a label printed before this, with ten digits, still works.
2. The `00` of an old sticker is refused on an order now in several lots, and a lot's own code on an order now in one, at the table and the handover.
3. A label's and a slip's bars decode to twelve digits at six dots a bar; an invoice's to the order's ten.
4. An order with a lot left behind stays on the handover's list days later.
5. A lot still at the hub is recorded after a courier's status shipped the order; a third scan is a repeat; a delivered order, a one-lot order and an unpacked order take none.
6. The order's record says what went in each lot, when it was packed and handed and by whom, and reads an order packed at the desk.
7. A partial delivery's quantities are what the lots ticked hold, never more than the order has.
8. A brand that chose nothing is asked above five pieces; saving only the video setting keeps that; emptying the field asks nobody.
9. Typecheck, lint, i18n, migrations, schema drift, the route matrix, the API client, the white-label check and the first-download budget pass.

## M54: One tracking hub for every channel

The owner's request of 2026-11-09 and 2026-11-10 (plan: `docs/plans/M54.md`; D-957 to D-973). Built in two parts: M54a (checks 1 to 7) and M54b (checks 8 to 10). Next: M55 CRM leads pipeline, then M56 after-sales service.

**Build**

- **One place:** Settings → Tracking per brand: Meta, GA4, TikTok and Google Ads destinations, the stage that counts as `Purchase` (default confirmed, D-957), stage events per destination, the website's routes and paths, test mode, consent and retention. Website → Tracking and Marketing → Meta's conversions move there without re-entry.
- **Every channel:** the `tracking` module hears every order's placed, confirmed, delivered, returned and cancelled stage from the outbox, writes each event once and delivers it to each destination on its own job.
- **The website's part:** checkout keeps the browser and click ids for later stages and the UTMs and campaign link on the order; the browser stops firing `Purchase` unless it is the placed stage.
- **Cancels and returns:** GA4 refunds, Google Ads restatements, stage events to Meta and TikTok.
- **Ads in chats:** the inbox keeps the click-to-message referral, the order made from the chat carries the ad, and its events go to Meta as business messaging.
- **Watching:** the event log, each destination's week, Retry, Send test event, and a Tracking card on the order page; the live switches in the brand deploy kit.

**Acceptance checks**

1. A desk, a chat, a phone, a website and an ncom order, each confirmed, make exactly one `Purchase` per enabled destination, even with `order.status_changed` delivered twice; their placed, delivered, returned and cancelled stages make their own events where switched on; a brand with tracking off gets none.
2. A website order's server `Purchase`, sent at confirmation, carries the checkout's `fbp`, `fbc`, IP, user agent and page URL; its UTMs and campaign link are on the order, and the marketing dashboard attributes it; the website's config turns the browser `Purchase` off.
3. A cancel or return after a sent `Purchase` gives GA4 one `refund` (the difference for a partial delivery) and Meta the stage event; a purchase never sent gets no refund (its cancel is still a stage event, D-967).
4. A payload snapshot per platform holds no plaintext phone, email or name, a stable event id and the value in BDT to the poisha; an event past a platform's time limit is skipped with the reason.
5. Secrets are sealed, write-only and shown as fingerprints; only org_admin changes a destination's ids or secrets; marketing switches and reads the log; another brand sees nothing (RLS on every new table).
6. A brand's existing Website → Tracking and Marketing → Meta settings appear in Settings → Tracking without being entered again; an old website (no new fields) keeps working.
7. `fake` is the default and `live` needs both switches, passed by the brand compose file; Send test event uses the destination's test code; a failed delivery is retried on its own and by Retry.
8. TikTok: a website order goes as `web` with `ttclid` and `ttp`, a chat order as `offline`; Google Ads: a website order with a `gclid` goes through the Data Manager API with its value in the account's currency (D-971), and is restated after a partial delivery.
9. A signed referral webhook for each channel stores the ad on its conversation; the thread shows it; Create order prefills the ad; with a messaging dataset the chat order's events go as `business_messaging` with that channel's ids.
10. `pnpm verify` green; the route matrix, i18n, API client and first-download budget pass; `tracking.stack.ts` with screenshots in `docs/review/M54/`; ledger-auditor (tenancy, permissions); acceptance-auditor.

---

## M57: Staff activity and mistakes

The owner's request of 2026-11-10 (plan: `docs/plans/M57.md`; D-1000 to D-1022). Built ahead of M54b, M55 and M56. Depends on: M20, M41, M42, M46, M47, M51.

**Build**

- **Staff activity** in the console: a team table for any period (hours online, active, idle and paused; orders taken, confirmed and cancelled, pieces, delivery rate; messages, conversations, first reply; calls and talk time; packed, pieces packed, pack time; returns received and closed; mistakes per 100 actions), each person's page (against the team median and the last period, by day, an hour × weekday heatmap, the live strip), their minute-by-minute timeline linked to each order, conversation, call and packing video, and a CSV export.
- **Presence history:** the console's heartbeat (M41) kept as spans, so hours in the ERP can be told for any past day.
- **Mistakes:** rules per desk (wrong piece scanned, wrong item shipped, address or phone not verified, confirmed without a call, cancelled after confirming, call-back missed, slow first reply, conversation left unanswered, missed call, call not wrapped up, offer left to time out, packed without video), each attributed to one person and linked to its evidence; an org admin confirms or dismisses each; thresholds per brand.
- **Comparison:** each person's page has their desk's comparison table (headline figures and rank only), which is all a staff member sees of colleagues; names or "Colleague n" per a brand setting.
- **Bonuses:** behind a brand switch (off by default), a bonus rule's optional `mistakes` block takes a set amount off the bonus per confirmed mistake, capped and never below zero, frozen with the award on approval.

**Acceptance checks**

1. On seeded activity across every desk, each team-table figure equals a direct SQL query on the source tables.
2. Presence property tests: spans never overlap; active + idle + offline equals the period, and paused time is part of online (D-1005); a heartbeat gap beyond the away threshold ends a span. A heartbeat stream with idle, a pause and a gap gives the expected hours on real Postgres.
3. Every mistake rule passes table-driven tests, including reassigned orders and handed-over conversations; each detected mistake links to its evidence; a dismissed mistake leaves the counts and keeps its review and audit row.
4. A staff member reading another person's page, timeline or mistakes is refused (404, the scope's answer, no oracle) and the team table with 403; the route matrix covers every route; a response sweep finds no full phone number, message body or cost field; another brand sees nothing (RLS on every new table).
5. `pnpm bench staff-activity` p95 ≤ 1.5 s for 60 people × 31 days at §29's sizes.
6. With the switch on, a rule with a `mistakes` block pays less by exactly the confirmed mistakes, never below zero, in a payroll run on real Postgres; a review changed after approval leaves the award; with the switch off the same run pays the full bonus.
7. A staff member's page shows the comparison table with headline figures only, and colleagues' names hidden when the brand setting says so.
8. `pnpm verify` green; `staff-activity.stack.ts` with screenshots in `docs/review/M57/`; ledger-auditor (permissions, tenancy, payroll); acceptance-auditor.

## M58: Courier outcome reviews

The owner's request of 2026-11-18 (plan: `docs/plans/M58.md`; D-1037 to D-1045). Depends on: M15, M17, M41, M47, M50, M51.

Steadfast reports `partial_delivered` whenever its rider collected anything, usually only the delivery charge with every piece coming back, and `cancelled` when nothing was collected; its partial's `cod_amount` is the full COD (D-1031). The ERP booked those as sales of every piece at the full COD.

**Build**

- **No booking on a courier's partial:** any courier's `partial_delivered` posts nothing and opens an outcome review; a courier's return moves the order to `return_in_transit` as before and opens one too. The review follows the courier's word until it is done and is flagged when the courier changes it afterwards.
- **Assignment:** a review is offered to the order's own agent when active, else to the least-loaded active person (M41's countdown, decline and expiry), from its own task and offer tables; a dock card, a Reviews tab, the team board, staff activity counts.
- **The review screen:** call the buyer and log the attempts; record took everything, took some (per line), returned everything with the delivery charge paid (full or part), or returned everything with nothing paid; price each kept line (order, regular, flash or typed price) with the offers the kept pieces qualify for; the total paid is worked out and shown beside the courier's figure.
- **Books:** a delivery, a partial delivery or a paid return (Dr Courier receivable / Cr Delivery charge income, new) from the review's figures; the delivery charge paid is delivery income; the total paid is the parcel's collected amount.
- **Corrections:** an order already booked on the courier's word (and a review redone by an org admin) gets a true-up journal, an append-only collection adjustment the settlement reads, the status that follows the truth (six new machine rows, three review triggers) and corrected buyer counters; a backfill command opens reviews for the existing orders.
- **Return station:** waits for an open partial review; afterwards expects exactly the pieces not kept.
- **Steadfast's clock:** its `updated_at` is Dhaka time.

**Acceptance checks**

1. A Steadfast `partial_delivered` webhook opens a review and posts no journal; a `cancelled` moves the order to `return_in_transit` and opens one; a `delivered` opens none.
2. A review is offered to the order's own agent when active, else to the least-loaded active person, never to an idle or away one; decline and expiry move it on; accept is atomic; two people taking it: exactly one succeeds.
3. Each outcome books as the plan's table on real Postgres (a kept piece re-priced after losing a bundle offer; a paid return of part of the charge; a plain return; a full delivery reported as partial), and the parcel's collected amount equals the total paid.
4. Correcting an order booked on the courier's word (`partially_delivered`, and `returned` after a D-1028 take-back) lands every account where the review-first booking does (property test and real Postgres); a settlement line for the corrected amount matches.
5. The return station refuses a bag whose partial review is open, and once it is done expects exactly the pieces not kept.
6. A courier's word that changes after the review moves nothing and flags the review.
7. Steadfast's `updated_at` "2026-11-10 15:55:21" is stored as 09:55:21 UTC.
8. The backfill command run twice on a copy of Elysiam's data opens each review once.
9. `pnpm verify` green; ledger-auditor (ledger, inventory, permissions); `outcome-review.stack.ts` with screenshots in `docs/review/M58/`; acceptance-auditor.

## M59: Customer returns after delivery, and courier exchanges

The owner's request of 2026-12-07 (plan: `docs/plans/M59.md`; D-1053 to D-1059). Depends on: M17, M50, M51, M58. Built in two parts: M59a (customer returns, buyer credit and refunds) and M59b (courier exchanges).

Steadfast's API guide (21 endpoints) has no exchange: an exchange parcel is booked in its panel, delivered to the customer, and the old pieces come back under a consignment the ERP calls delivered, which the return station refuses. A delivered order cannot be returned at all.

**Build**

- **Customer return:** on a delivered or partly delivered order, the pieces coming back, the reason, how they come back (courier pickup through the API where the courier takes it, else booked by hand; sent by the customer; in hand) and the return charge the customer bears. Nothing posts until the pieces reach the return station.
- **What the buyer is owed:** the returned pieces' value as delivered less the charge, as a refund accounts pays from a wallet or as credit a later order spends; the agent chooses.
- **Courier exchange:** the pieces coming back and the new pieces; an EXCHANGE order booked by hand in the courier's panel by default (its consignment ID entered and checked); the swap posts when it is delivered, and is called off when it comes back.
- **Return station:** opens a take-back by the original's label, the exchange's label or the order number, and receives what came back.

**Acceptance checks**

1. A customer return opened on a delivered 2-piece order posts nothing. Received at the station by its order number with 1 piece back, it books Dr Inventory / Cr COGS at the dispatch cost and Dr Sales revenue N / Cr Customer advance N − C / Cr Delivery charge income C. The order stays delivered with 1 piece, and the second piece returned later makes it `returned`. The trial balance is 0 (real Postgres and the property test).
2. A refund paid from a wallet clears the buyer's balance and cannot be paid twice or above the balance. Credit spent on a later order lowers its COD; that order's cancel gives it back; two orders racing for the same credit: exactly one gets it.
3. A courier pickup sends Steadfast's return request from a job, never in a transaction. A refusal leaves "book by hand" with Steadfast's words; an acceptance records its request.
4. An exchange of a delivered order creates a confirmed EXCHANGE order with COD `new + charge − credit`, booked by hand. Its label is refused until a consignment ID Steadfast knows is entered.
5. A Steadfast `delivered` webhook for the exchange moves the original to `exchange` and books the swap before the exchange's delivery. Either label at the station receives the old pieces into stock, and a missing piece becomes a courier claim. The trial balance is 0 and Customer advance holds only the leftover.
6. The exchange refused calls it off. The original's journals and status are unchanged and nothing is left in Customer advance.
7. The station still refuses a delivered order with no take-back, and refuses an exchange's bag with the reason while the exchange is not delivered.
8. `pnpm verify` green; ledger-auditor (ledger, inventory, permissions, tenancy); `returns-exchange.stack.ts` with screenshots in `docs/review/M59/`; acceptance-auditor.
