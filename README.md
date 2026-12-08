# Voice AI Operations Hub

Multi-tenant SaaS platform for managing AI-powered voice operations.

**GTM agent core (current lock):** one xAI voice layer, one Master Voice Agent runtime (`2.0.0` / `grok-voice-think-fast-2.0`), a fully tested `core-receptionist`, and a shared tool library that built agents pull from. Public small-business website copy is last. See [xAI voice runtime](docs/launch/xai-voice-runtime.md) and [tool library](docs/launch/tool-library.md).

**Shop vertical docs:** first templates are barbershop and nail salon (no healthcare). The voice agent acts only through QVO's in-app tools. Spec, ADR, and template matrix live in [`docs/shop/`](docs/shop/).

## Tech Stack

- **Frontend:** React 19 + Vite + Tailwind CSS 4 + Zustand
- **Backend:** Express 5 + TypeScript (Admin API on port 3002, Voice Gateway on port 3001)
- **Database:** PostgreSQL (Replit local for dev, Supabase for production)
- **Auth:** JWT-based authentication with bcrypt password hashing
- **Voice:** xAI Grok Voice Agent API + Twilio Media Streams
- **Billing:** Stripe integration

## Development

```bash
npm run dev
```

This starts all three services:
- Vite dev server (port 5000)
- Admin API (port 3002)
- Voice Gateway (port 3001)

### Git hooks (one-time per checkout)

```bash
bash scripts/git-hooks/install.sh
```

Installs a pre-push hook that runs `tsc --noEmit -p client-app/tsconfig.json`
and rejects pushes that introduce **new** type errors relative to the upstream
tip. Pre-existing errors don't block (the hook does a baseline diff). Bypass
with `SKIP_TSC_HOOK=1 git push` or `git push --no-verify` when you really need
to. See `scripts/git-hooks/pre-push` for the rationale.

## Database

```bash
npm run db:migrate    # Run migrations
npm run db:seed       # Seed demo data
```

Tenant isolation / RLS suites (throwaway Postgres) are documented in
[`docs/testing/db-security.md`](docs/testing/db-security.md) and run on every
PR via `.github/workflows/db-security.yml`:

```bash
npm run db:setup-ci-roles   # anon / authenticated / service_role / qvo_app
npm run db:verify-rls       # SELECT + INSERT isolation probes
npm run test:security:db    # tenantIsolation + cross-tenant HTTP + qvo_app RLS
```

### RLS application role (`qvo_app`)

The app must **not** connect as `postgres`. That role has `rolbypassrls=true`, so every tenant RLS policy is ignored and the daily isolation suite (`runAllIsolationTests`) fails `Connected role subject to RLS`. That is the only expected failure: the `Cross-tenant read blocked on <table>` probes run as the NOBYPASSRLS `platform_rls_tester` role while the pool bypasses RLS, so they pass unless a policy really leaks. A probe that gets `permission denied` (a missing grant) fails with `Probe could not read <table>`.

| Env var | Role after rollout |
|---------|--------------------|
| `PLATFORM_DB_POOL_URL` (production, Render `qvo-secrets`) / `DATABASE_URL` (development only) | Restricted `qvo_app` (`LOGIN`, `NOBYPASSRLS`) |
| `DATABASE_URL_PRIVILEGED` | Current `postgres` URL (migrations, workers, platform-admin, seeds, pre-tenant webhooks, voice number lookup) |

**Rollout, verification and rollback:** follow [`docs/runbooks/qvo-app-rls-rollout.md`](docs/runbooks/qvo-app-rls-rollout.md) step by step (Render first; Replit is legacy/fallback).

Authenticated tenant requests run inside `runWithTenantScope(tenantId)` (set by `requireTenantContext` / API-key auth), so `getPlatformPool()` queries and checked-out clients there run as `qvo_app` bound to `app.tenant_id`. Outside a tenant scope (webhooks, public routes, voice gateway, platform admins, schedulers) `getPlatformPool()` calls go to the privileged pool, as before the switch. See the runbook's last section. Explicit transactions must `BEGIN` and `SET LOCAL app.tenant_id` via `withTenantContext` / `withTenantClient`. Cross-tenant work must use `withPrivilegedClient` / `getPrivilegedPool()`.

## Linting

```bash
npm run lint          # Lint client-app/src and platform/
npm run lint:rules    # Self-test for the custom ESLint rules
```

### Currency formatting (`local/no-cents-divided-by-100`, `local/no-dollars-times-100`)

All monetary values in this codebase are stored as **integer cents**. The
shared helpers `client-app/src/lib/formatCurrency.ts` and
`platform/core/formatCurrency.ts` are the **single allowed place** for
the `* 100` / `/ 100` math that converts between cents and dollars.
Inline conversions in product code are the most common source of
off-by-100x bugs (see BL-023), so we enforce both directions with two
custom ESLint rules.

#### cents → dollars (display)

**Do this:**

```ts
import { formatCurrency } from '@/lib/formatCurrency';

<span>{formatCurrency(invoice.totalCents)}</span>
```

**Not this:**

```ts
// ❌ ESLint will fail CI (local/no-cents-divided-by-100)
<span>${(invoice.totalCents / 100).toFixed(2)}</span>
```

#### dollars → cents (input / persistence)

**Do this:**

```ts
import { dollarsToCents } from '@/lib/formatCurrency';

onChange={(e) => updateField('priceCents', dollarsToCents(e.target.value))}
```

**Not this:**

```ts
// ❌ ESLint will fail CI (local/no-dollars-times-100)
onChange={(e) =>
  updateField('priceCents', Math.round(parseFloat(e.target.value || '0') * 100))
}
```

`dollarsToCents` accepts a `number`, `bigint`, or string (including
empty/invalid input, which it normalizes to `0`), runs `Math.round`,
and returns integer cents.

#### Legitimate exceptions

The only common exception today is binding a cents amount into an HTML
`<input type="number">`, which needs a primitive dollar value rather
than a formatted string. In that case, add an inline disable with a
short justification:

```tsx
<input
  type="number"
  step="0.01"
  // eslint-disable-next-line local/no-cents-divided-by-100 -- HTML number input needs a primitive dollar value
  value={(form.priceCents / 100).toFixed(2)}
  onChange={(e) => updateField('priceCents', dollarsToCents(e.target.value))}
/>
```

If you genuinely need inline `<x> * 100` math (e.g. building a fixture
in a test that this lint config doesn't cover anyway), pair it with:

```ts
// eslint-disable-next-line local/no-dollars-times-100 -- <reason>
```

The rules live at `tools/eslint-rules/no-cents-divided-by-100.js` and
`tools/eslint-rules/no-dollars-times-100.js` and are wired up via
`eslint.config.mjs`. Their self-tests run via `npm run lint:rules`.

## Project Structure

```
client-app/     # React frontend (Vite)
server/         # Express servers
  admin-api/    # Admin API (port 3002)
  voice-gateway/# Voice Gateway (port 3001)
platform/       # Core platform modules
  audit/        # Audit logging
  billing/      # Stripe billing
  core/         # Environment config, RBAC
  db/           # Database connection pool
  tenant/       # Tenant management
  storage/      # Object storage adapter (S3 / local disk / Replit sidecar)
migrations/     # SQL migration files (001-120; 120 = qvo_app NOBYPASSRLS role)
scripts/        # Migration runner, seed scripts
```

<!-- Control run only. No product change. -->
