# Deploying PRism on Render with Supabase PostgreSQL

This guide walks through deploying PRism as a standalone public web service on **Render** backed by **Supabase PostgreSQL**, while preserving SQLite for local development.

> **Important**: No cloud resources are created automatically by this repository. Follow the steps below in your Supabase and Render accounts when you are ready to deploy.

---

## 1. Architecture Summary

- **Runtime**: Single Docker service (`Dockerfile`, Node.js 22 + Python 3.11 AST engine + Vite production bundle served by Express on `0.0.0.0:${PORT}`).
- **Database Selection**:
  - **When `DATABASE_URL` is set**: PRism connects to PostgreSQL via `pg.Pool` with TLS, runs idempotent advisory-locked schema migrations (`001_initial_schema`, `002_ensure_columns_and_sequences`) tracked in `schema_migrations`, and executes parameterized SQL (`$1..$n`) inside explicit transactions (`BEGIN` / `COMMIT` / `ROLLBACK`).
  - **When `DATABASE_URL` is unset (local dev)**: PRism automatically falls back to local SQLite (`data/prism-reviews.db` or `PRISM_DB_PATH`) without touching or overwriting existing local data.
- **Public REST API**: `/api/v1/external/*` endpoints work directly over HTTPS using `Authorization: Bearer <API_KEY>` or `X-PRism-Api-Key: <API_KEY>` without browser cookies.

---

## 2. Step 1 — Create and Configure Supabase PostgreSQL

1. Sign in to [Supabase](https://supabase.com/) and create a new project (choose a region close to your Render region, e.g., **US East** or **Singapore**).
2. Save the **Database Password** in your password manager (never commit it to Git).
3. Open **Project Settings → Connect** (or the **Connect** button in the top bar):
   - **Recommended for Render (IPv4 compatibility + connection pooling)**: Select **Session pooler** (typically port `5432`, host like `aws-0-<region>.pooler.supabase.com`, username `postgres.<project-ref>`).
   - **Transaction pooler (port `6543`)**: Also supported because PRism avoids prepared statement names (`statement_name`) on pooled queries.
   - Copy the connection string URI and replace `[YOUR-PASSWORD]` with your database password.
4. **TLS Certificate Verification (Required/Enabled by Default)**:
   - PRism keeps TLS certificate verification enabled (`rejectUnauthorized: true`) by default for all remote PostgreSQL hosts, including Supabase Session Pooler. Do **not** set `DATABASE_SSL_REJECT_UNAUTHORIZED=false` in production.
   - If your Supabase Session Pooler connection requires Supabase's root CA (`self-signed certificate in certificate chain`):
     1. In Supabase Dashboard, open **Project Settings → Database → SSL Configuration** and click **Download SSL certificate** (saves `prod-ca-2021.crt`).
     2. **Option A (Render Secret File — Recommended)**: In **Render → Service → Environment → Secret Files**, add a secret file named `supabase-ca.crt` (mounted at `/etc/secrets/supabase-ca.crt`) containing the downloaded certificate PEM. PRism automatically reads `/etc/secrets/supabase-ca.crt` in production and configures `pg.Pool` with `{ rejectUnauthorized: true, ca }`.
     3. **Option B (Environment Variable)**: Encode `prod-ca-2021.crt` as single-line base64 (`base64 -w0 prod-ca-2021.crt` or `[Convert]::ToBase64String([IO.File]::ReadAllBytes("prod-ca-2021.crt"))`) or `\n`-escaped PEM, and set it as `DATABASE_CA_CERT` (or specify a custom path with `DATABASE_CA_CERT_PATH`).

---

## 3. Step 2 — Deploy PRism on Render

### Option A: Deploy via Render Blueprint (`render.yaml`)

1. Push this repository (including `render.yaml` and `Dockerfile`) to GitHub.
2. In the [Render Dashboard](https://dashboard.render.com/), click **New → Blueprint** and select your repository.
3. Render reads `render.yaml`, configures a **Docker** Web Service (`prism-api`) with health check path `/api/v1/health/ready` (which verifies PostgreSQL database reachability via `SELECT 1` and returns HTTP `503` if unavailable), and prompts you for the `sync: false` secrets:
   - `DATABASE_URL` — Supabase Session Pooler PostgreSQL connection string (`postgresql://postgres.<ref>:<password>@...pooler.supabase.com:5432/postgres`).
   - `APP_URL` — Your Render service HTTPS URL (after the first deploy creates `https://<service>.onrender.com`, paste that exact origin here and trigger a quick redeploy/restart so GitHub OAuth callbacks match).
   - `GEMINI_API_KEY` — Your server-side Gemini API key (optional; AI explanations/summaries remain optional and non-blocking).
   - `GITHUB_CLIENT_ID` — Your read-only GitHub App Client ID.
   - `GITHUB_CLIENT_SECRET` — Your GitHub App Client Secret.
   - `GITHUB_APP_SLUG` — Your GitHub App URL slug (for install links).
4. `GITHUB_TOKEN_SECRET`, `SESSION_SECRET`, and `PRISM_WEBHOOK_SECRET_KEY` are auto-generated as independent secrets by `generateValue: true` in `render.yaml`. Never reuse `SESSION_SECRET` as `GITHUB_TOKEN_SECRET`.

### Option B: Manual Docker Web Service on Render

1. In Render Dashboard, click **New → Web Service**.
2. Connect your repository, set **Language / Runtime** to **Docker** (uses `./Dockerfile`).
3. Set **Health Check Path** to `/api/v1/health/ready`.
4. Add all environment variables listed in `.env.example` under **Environment** (including `DATABASE_CA_CERT` if Supabase requires its root CA).

---

## 4. Step 3 — Update GitHub App OAuth Callback URL

Once Render assigns your live HTTPS URL (for example `https://prism-api.onrender.com`):

1. Set `APP_URL=https://prism-api.onrender.com` (no trailing slash) in Render Environment Variables.
2. Open your **GitHub App Settings → Identifying and authorizing users → Callback URL** and add:
   ```
   https://prism-api.onrender.com/api/v1/github/auth/callback
   ```
3. Confirm your GitHub App permissions remain **strictly Read-only**:
   - **Repository permissions**:
     - `Contents`: Read-only
     - `Metadata`: Read-only
     - `Pull requests`: Read-only

---

## 5. Step 4 — Verify Production Health & API Access

1. **Check `/api/v1/health`**:
   Open `https://<your-render-service>.onrender.com/api/v1/health` and verify:
   - `"status": "ok"`
   - `"ready": true`
   - `"storage": "PostgreSQL"`
   - `"storageMode": "postgres-database-url"`
   - `"databaseReachable": true`
   - `"ephemeralStorageWarning": false`
   - `"cookieFreeApiReady": true`
   *(No database credentials, API keys, or secrets are ever returned in `/api/v1/health`.)*

2. **Generate an API Key in PRism**:
   Open `https://<your-render-service>.onrender.com`, go to **API & Webhooks**, and generate a scoped key (`reviews:read`, `pull_requests:read`, `insights:read`). Copy it once when shown.

3. **Test Cookie-Free REST API via PowerShell**:
   ```powershell
   $env:PRISM_API_KEY = "prism_live_..."
   Invoke-RestMethod `
     -Uri "https://<your-render-service>.onrender.com/api/v1/external/reviews" `
     -Headers @{ Authorization = "Bearer $env:PRISM_API_KEY" }
   ```
   You should receive JSON (`apiVersion: "v1"`, `reviews: [...]`) with no cookie or HTML redirects.

---

## 6. Local Development (SQLite Preserved)

For local development, keep `DATABASE_URL` unset in your local `.env`:
- PRism continues using local SQLite (`data/prism-reviews.db`), leaving all existing local review history untouched.
- To test PostgreSQL locally against a local or test Postgres instance without touching production data, run:
  ```bash
  TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/prism_test" npm test
  ```
