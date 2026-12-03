# Deploying PRism as a Public Google Cloud Run Service

Deploying PRism as its own Google Cloud Run service removes Google AI Studio's interactive `ais-dev-*` `Cookie check` proxy from the request path so server-to-server clients (`Invoke-RestMethod`, `curl`, CI/CD runners) can call `/api/v1/*` directly using PRism API keys (`Authorization: Bearer <key>` or `X-PRism-Api-Key`), without browser cookies or interactive login.

---

## 1. Architecture & Security Posture

- **Unified Container (`Dockerfile`)**: Runs the Node.js 22 Express server (`server.ts` via `./node_modules/.bin/tsx`) serving the built Vite SPA (`dist/`), REST API endpoints (`/api/v1/*`), and the built-in Python 3.11 AST static analyzer (`backend/analyzer.py`) on `0.0.0.0:$PORT` (default `8080` on Cloud Run).
- **Cloud Run Public Ingress + App-Layer Auth**:
  - Cloud Run `--allow-unauthenticated` only allows HTTP requests to reach Express without a Google Cloud IAM token or AI Studio browser cookie.
  - All external REST API endpoints (`/api/v1/external/*`, `/api/v1/pull-requests/*`, `/api/v1/repositories/:owner/:repo/pulls/:pullNumber/differential`, `/api/v1/repositories/:owner/:repo/pulls/:pullNumber/readiness`) still strictly enforce PRism SHA-256 API key validation, scopes (`reviews:read`, `pull_requests:read`, `insights:read`), and per-key sliding-window rate limiting.
- **Secrets Stay Server-Side**: `GEMINI_API_KEY`, `GITHUB_CLIENT_SECRET`, `GITHUB_TOKEN_SECRET`, `SESSION_SECRET`, and `PRISM_WEBHOOK_SECRET_KEY` are injected via Google Secret Manager and are never exposed in frontend code, logs, or API responses.
- **Read-Only GitHub App Integration**: OAuth flows remain strictly read-only (`Contents: Read-only`, `Metadata: Read-only`, `Pull requests: Read-only`, no repository write scopes).

---

## 2. Production Storage Strategy (Persistent Filestore NFS for SQLite)

Cloud Run's local container filesystem (`data/prism-reviews.db`) is **ephemeral**—all saved reviews, API keys, webhooks, and sessions are wiped when a container scales to zero, restarts, or rolls out a new revision.

### Option A: Single-Instance Cloud Run + Google Cloud Filestore NFS (Supported Today)
Because PRism currently persists state in `node:sqlite` (`ReviewStore` in `server/reviewStore.ts`):
1. Provision a **Filestore** NFS instance (`BASIC_HDD`, minimum 1 TB) in the **exact same region and VPC network** as your Cloud Run service.
2. Attach the Filestore NFS share to Cloud Run at `/mnt/prism-data` via Direct VPC Egress (`--network` + `--subnet` + `--add-volume` + `--add-volume-mount`).
3. Set `PRISM_DB_PATH=/mnt/prism-data/prism-reviews.db`.
4. Set `PRISM_SQLITE_JOURNAL_MODE=DELETE` (`WAL` requires shared-memory `shm` mmap semantics that are unreliable across NFS; `DELETE` is safe on NFS).
5. **Enforce `--max-instances=1`** so only one container instance writes to the SQLite file at a time (you can set `--min-instances=0` or `1` depending on cold-start tolerance).
6. **Ensure NFS mount permissions allow non-root writes**: The container runs as non-root user `prism`. On a brand-new Filestore share owned by `root:root` (`0755`), either make the exported subdirectory writable or mount/initialize permissions before first DB creation so `ReviewStore` does not fail with `DATABASE_INIT_FAILED`.
7. **Never use Cloud Storage FUSE for SQLite**: GCS FUSE does not support POSIX byte-range file locking required by SQLite and will cause locking failures or database corruption.

### Option B: Multi-Instance Autoscaling Migration (Future HA Upgrade)
If you need `--max-instances > 1` or zero-downtime multi-replica rollouts, migrate `server/reviewStore.ts` from `node:sqlite` (`DatabaseSync`) to a PostgreSQL client targeting **Cloud SQL for PostgreSQL** (keeping the same `ReviewStore` method signatures and parameterized SQL semantics).

---

## 3. Complete Environment Variables & Secret Manager Matrix

Every runtime variable read by `server.ts` and `server/*.ts`:

| Variable | Storage Type | Required | Purpose |
| --- | --- | --- | --- |
| `NODE_ENV` | Env var (`production`) | Yes | Serves compiled `dist/` SPA and enables production startup checks. |
| `PORT` | Cloud Run managed (`8080`) | Auto | Express binds `0.0.0.0:${PORT}`. |
| `APP_URL` | Env var | Yes | Deployed HTTPS URL (`https://<service>-...a.run.app`) for GitHub OAuth callbacks & origin allowlist. |
| `SHARED_APP_URL` | Env var | Optional | Secondary HTTPS origin added to OAuth/CORS allowlist if needed. |
| `PRISM_ALLOWED_ORIGINS` | Env var | Optional | Comma-separated extra HTTPS origins (for example custom domains). |
| `PRISM_DB_PATH` | Env var | Yes (Prod) | Persistent SQLite file path on mounted volume (e.g. `/mnt/prism-data/prism-reviews.db`). |
| `PRISM_SQLITE_JOURNAL_MODE` | Env var | Yes (NFS) | `WAL` (default local disk), `DELETE` (required for Filestore NFS), or `TRUNCATE`. |
| `GEMINI_API_KEY` | Secret Manager | Optional* | Server-side Gemini API key (*deterministic Python AST & REST APIs work without it). |
| `GEMINI_TIMEOUT_MS` | Env var | Optional | Gemini request timeout in ms (`1000`–`180000`, default `60000`). |
| `GITHUB_CLIENT_ID` | Env var / Secret | For GitHub | Read-only GitHub App OAuth Client ID. |
| `GITHUB_CLIENT_SECRET` | Secret Manager | For GitHub | GitHub App OAuth Client Secret. |
| `GITHUB_APP_SLUG` | Env var | Optional | GitHub App URL slug used for direct installation links before any repo is installed. |
| `GITHUB_TOKEN_SECRET` | Secret Manager | Yes (GitHub) | 32+ char random secret for AES-256-GCM GitHub token encryption (must differ from `SESSION_SECRET`). |
| `SESSION_SECRET` | Secret Manager | Yes (GitHub) | 32+ char random secret for HMAC-SHA256 browser session signing (must differ from `GITHUB_TOKEN_SECRET`). |
| `PRISM_WEBHOOK_SECRET_KEY` | Secret Manager | Yes (Webhooks) | 32+ char random secret for AES-256-GCM encryption of outbound webhook signing secrets. |
| `PRISM_FASTAPI_URL` | Env var | Optional | Leave unset to use the built-in Python 3.11 AST Engine subprocess bridge. |
| `PYTHON_BIN` | Env var | Optional | Python executable override (defaults to `python3`). |

---

## 4. Health-Check Endpoints

| Endpoint | Purpose | Healthy | Degraded |
| --- | --- | --- | --- |
| `GET /api/v1/health` | Full readiness + runtime capabilities (used by UI & readiness checks) | `200` JSON (`ready: true`) | `503` JSON (`ready: false`) |
| `GET /api/v1/health/ready` | Strict readiness probe (verifies SQLite `SELECT 1` + Python analyzer) | `200` JSON | `503` JSON |
| `GET /api/v1/health/live` | Liveness / startup probe (HTTP process alive) | `200` JSON | — |
| `GET /healthz` | Standard Cloud Run health alias | `200` JSON | — |

Health endpoints emit `Cache-Control: no-store, private` and never expose secrets, tokens, API keys, or filesystem paths.

---

## 5. Console vs. Cloud Shell Setup Split

### A. Perform in Google Cloud Console (and GitHub)
1. **Project & Billing**: Open **Google Cloud Console** -> select or create your target **Project** -> open **Billing** and ensure an active **Billing Account** is linked (Filestore, Artifact Registry, Cloud Build, Secret Manager, and Cloud Run require billing).
2. **Region & VPC Check**: Pick one region (for example `us-central1` or `asia-east1`) and verify the `default` VPC network/subnet (or a dedicated VPC subnet) exists in that region.
3. **Open Cloud Shell** from the top-right toolbar in Google Cloud Console, upload or `git clone` this repository, and `cd` into the project root (containing `Dockerfile`).
4. **GitHub App (only if using GitHub integration)**: In your GitHub App settings, confirm permissions are strictly **Repository Contents: Read-only**, **Metadata: Read-only**, and **Pull requests: Read-only**. After deployment (Step 6 below), add `<SERVICE_URL>/api/v1/github/auth/callback` as the **Callback URL**.

### B. Run in Google Cloud Shell (Exact Ordered Commands)

#### Step 1: Set Project, Region & Enable Required APIs
```bash
export PROJECT_ID="your-gcp-project-id"
export REGION="us-central1"
export ZONE="${REGION}-a"
export SERVICE_NAME="prism-api"
export SA_NAME="prism-runner"
export SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

gcloud config set project "$PROJECT_ID"

gcloud services enable \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com \
  file.googleapis.com \
  compute.googleapis.com
```

#### Step 2: Create Dedicated Service Account & Secret Manager Secrets
Create strictly separate cryptographic secrets (`GITHUB_TOKEN_SECRET`, `SESSION_SECRET`, `PRISM_WEBHOOK_SECRET_KEY`) and store provider secrets interactively without putting values in shell history:

```bash
gcloud iam service-accounts create "$SA_NAME" \
  --display-name="PRism Cloud Run Service Account"

# Generate and store distinct 256-bit cryptographic secrets directly in Secret Manager
openssl rand -hex 32 | tr -d '\n' | gcloud secrets create prism-github-token-secret --data-file=-
openssl rand -hex 32 | tr -d '\n' | gcloud secrets create prism-session-secret --data-file=-
openssl rand -hex 32 | tr -d '\n' | gcloud secrets create prism-webhook-secret-key --data-file=-

# Create secrets for external APIs, then enter each value via stdin (paste, then Ctrl+D)
gcloud secrets create prism-gemini-api-key --replication-policy="automatic"
gcloud secrets versions add prism-gemini-api-key --data-file=-

gcloud secrets create prism-github-client-secret --replication-policy="automatic"
gcloud secrets versions add prism-github-client-secret --data-file=-

# Grant least-privilege secretAccessor ONLY to prism-runner
for SECRET in \
  prism-github-token-secret \
  prism-session-secret \
  prism-webhook-secret-key \
  prism-gemini-api-key \
  prism-github-client-secret; do
  gcloud secrets add-iam-policy-binding "$SECRET" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="roles/secretmanager.secretAccessor"
done
```

#### Step 3: Create Persistent Filestore NFS Instance (Required for Persistent SQLite)
> Skip this step ONLY if deploying a temporary stateless/ephemeral test container (or if migrating to Cloud SQL). Note that Filestore `BASIC_HDD` has a 1 TB minimum capacity and recurring monthly cost.

```bash
gcloud filestore instances create prism-nfs \
  --zone="$ZONE" \
  --tier=BASIC_HDD \
  --file-share=name="prism_data",capacity=1TB \
  --network=name="default"

export FILESTORE_IP=$(gcloud filestore instances describe prism-nfs \
  --zone="$ZONE" \
  --format="value(networks[0].ipAddresses[0])")
echo "Filestore NFS IP: $FILESTORE_IP"
```

*(Important for non-root UID)*: Ensure `/prism_data` on the Filestore export allows writes from the container's `prism` user (for example by running a one-time mount from a GCE instance in `default` VPC and setting `chmod 775` / `chown` on a subdirectory, or configuring Filestore root/user permissions before starting Cloud Run).

#### Step 4: Create Artifact Registry Repo & Build Container Image
```bash
gcloud artifacts repositories create prism-repo \
  --repository-format=docker \
  --location="$REGION"

gcloud builds submit \
  --tag "${REGION}-docker.pkg.dev/${PROJECT_ID}/prism-repo/prism:latest" .
```

#### Step 5: Deploy Cloud Run Service (Public Ingress + App-Layer PRism API Keys)
With Filestore NFS mounted at `/mnt/prism-data`:
```bash
gcloud run deploy "$SERVICE_NAME" \
  --image "${REGION}-docker.pkg.dev/${PROJECT_ID}/prism-repo/prism:latest" \
  --region "$REGION" \
  --platform managed \
  --service-account "$SA_EMAIL" \
  --ingress all \
  --allow-unauthenticated \
  --port 8080 \
  --cpu 1 \
  --memory 1Gi \
  --max-instances 1 \
  --network default \
  --subnet default \
  --vpc-egress private-ranges-only \
  --add-volume "name=prism-nfs-vol,type=nfs,location=${FILESTORE_IP}:/prism_data" \
  --add-volume-mount "volume=prism-nfs-vol,mount-path=/mnt/prism-data" \
  --set-env-vars "NODE_ENV=production,PRISM_DB_PATH=/mnt/prism-data/prism-reviews.db,PRISM_SQLITE_JOURNAL_MODE=DELETE,GITHUB_CLIENT_ID=YOUR_GITHUB_CLIENT_ID,GITHUB_APP_SLUG=YOUR_GITHUB_APP_SLUG" \
  --set-secrets "GEMINI_API_KEY=prism-gemini-api-key:latest,GITHUB_CLIENT_SECRET=prism-github-client-secret:latest,GITHUB_TOKEN_SECRET=prism-github-token-secret:latest,SESSION_SECRET=prism-session-secret:latest,PRISM_WEBHOOK_SECRET_KEY=prism-webhook-secret-key:latest"
```

#### Step 6: Set `APP_URL` to the Deployed HTTPS URL
```bash
export SERVICE_URL=$(gcloud run services describe "$SERVICE_NAME" \
  --region "$REGION" \
  --format="value(status.url)")
echo "Deployed URL: $SERVICE_URL"

gcloud run services update "$SERVICE_NAME" \
  --region "$REGION" \
  --update-env-vars "APP_URL=${SERVICE_URL}"
```
Then add `${SERVICE_URL}/api/v1/github/auth/callback` in your GitHub App **Callback URL** settings in the browser.

---

## 6. Post-Deployment Verification (No Browser Cookies Required)

1. **Check health endpoint**:
   ```powershell
   Invoke-RestMethod -Method Get -Uri "$SERVICE_URL/api/v1/health"
   ```
   Confirm `status` is `"ok"`, `cookieFreeApiReady` is `true`, `databaseReachable` is `true`, and `ephemeralStorageWarning` is `false`.

2. **Confirm unauthenticated API request returns PRism JSON `401` (never HTML)**:
   ```powershell
   try {
     Invoke-RestMethod -Method Get -Uri "$SERVICE_URL/api/v1/external/reviews"
   } catch {
     $_.ErrorDetails.Message
   }
   ```
   Expected JSON: `{"code":"MISSING_API_KEY",...}`.

3. **Issue a scoped API key in PRism UI -> Developer API & Webhooks (`reviews:read`), then verify PowerShell Bearer auth**:
   ```powershell
   $headers = @{
     Authorization = "Bearer $env:PRISM_API_KEY"
     Accept        = "application/json"
   }
   Invoke-RestMethod -Method Get -Uri "$SERVICE_URL/api/v1/external/reviews" -Headers $headers
   ```
   Expected JSON: `{"apiVersion":"v1","reviews":[...]}`.
