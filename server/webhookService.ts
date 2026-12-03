import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import type {
  PullRequestAnalyzeResponse,
  PullRequestMergeReadinessAssessment,
  SavedReviewSummary,
  WebhookDeliveryRecord,
  WebhookEventType,
} from '../src/types';
import type { ReviewStore } from './reviewStore';

export const VALID_WEBHOOK_EVENTS: readonly WebhookEventType[] = [
  'review.completed',
  'pull_request.review.completed',
  'readiness.assessed',
  'readiness.changed',
  'webhook.test',
] as const;

const VALID_WEBHOOK_EVENT_SET = new Set<string>(VALID_WEBHOOK_EVENTS);
const EPHEMERAL_WEBHOOK_ENCRYPTION_KEY = crypto.randomBytes(32);

export const DEFAULT_WEBHOOK_MAX_ATTEMPTS = 3;
export const DEFAULT_WEBHOOK_BASE_BACKOFF_MS = 400;
export const DEFAULT_WEBHOOK_MAX_BACKOFF_MS = 8_000;
export const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;
export const DEFAULT_SIGNATURE_TOLERANCE_SECONDS = 300;

export class WebhookServiceError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'WebhookServiceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface WebhookSecurityOptions {
  allowInsecureHttpForTest?: boolean;
  env?: NodeJS.ProcessEnv;
}

export function hasConfiguredWebhookEncryptionKey(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return Boolean(
    (env.PRISM_WEBHOOK_SECRET_KEY || '').trim() ||
      (env.GITHUB_TOKEN_SECRET || '').trim()
  );
}

function resolveWebhookAesKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const configured =
    (env.PRISM_WEBHOOK_SECRET_KEY || '').trim() ||
    (env.GITHUB_TOKEN_SECRET || '').trim();
  if (!configured) {
    return EPHEMERAL_WEBHOOK_ENCRYPTION_KEY;
  }
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(configured, 'utf8'),
      Buffer.from('prism-webhook-encryption-salt-v1', 'utf8'),
      Buffer.from('aes-256-gcm-webhook-signing-secret', 'utf8'),
      32
    )
  );
}

export function generateWebhookSigningSecret(): {
  signingSecret: string;
  secretPrefix: string;
} {
  const signingSecret = `whsec_${crypto.randomBytes(24).toString('base64url')}`;
  return {
    signingSecret,
    secretPrefix: signingSecret.slice(0, 12),
  };
}

export function encryptWebhookSecret(
  signingSecret: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const key = resolveWebhookAesKey(env);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(signingSecret, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `whv1:${iv.toString('base64url')}:${authTag.toString('base64url')}:${encrypted.toString('base64url')}`;
}

export function decryptWebhookSecret(
  encoded: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const parts = typeof encoded === 'string' ? encoded.split(':') : [];
  if (parts.length !== 4 || parts[0] !== 'whv1') {
    throw new WebhookServiceError(
      500,
      'WEBHOOK_SECRET_UNREADABLE',
      'Stored webhook signing secret envelope is invalid. Rotate the webhook secret.'
    );
  }
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const authTag = Buffer.from(parts[2], 'base64url');
    const ciphertext = Buffer.from(parts[3], 'base64url');
    const key = resolveWebhookAesKey(env);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch {
    throw new WebhookServiceError(
      500,
      'WEBHOOK_SECRET_UNREADABLE',
      'Stored webhook signing secret could not be decrypted. Rotate the webhook secret to issue a fresh key.'
    );
  }
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    value = (value << 8) + num;
  }
  return value >>> 0;
}

function isBlockedIpv4(ip: string): boolean {
  const intVal = ipv4ToInt(ip);
  if (intVal === null) return true;
  const o1 = (intVal >>> 24) & 0xff;
  const o2 = (intVal >>> 16) & 0xff;

  if (o1 === 0) return true; // 0.0.0.0/8
  if (o1 === 10) return true; // 10.0.0.0/8 private
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return true; // 100.64.0.0/10 CGNAT
  if (o1 === 127) return true; // 127.0.0.0/8 loopback
  if (o1 === 169 && o2 === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return true; // 172.16.0.0/12 private
  if (o1 === 192 && o2 === 0) return true; // 192.0.0.0/24 IETF / TEST-NET
  if (o1 === 192 && o2 === 168) return true; // 192.168.0.0/16 private
  if (o1 === 198 && (o2 === 18 || o2 === 19)) return true; // 198.18.0.0/15 benchmark
  if (o1 >= 224) return true; // multicast / reserved
  return false;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const cleaned = rawIp.trim().replace(/^\[/, '').replace(/\]$/, '').split('%')[0].toLowerCase();
  const ipVersion = net.isIP(cleaned);
  if (ipVersion === 4) {
    return isBlockedIpv4(cleaned);
  }
  if (ipVersion === 6) {
    if (cleaned === '::' || cleaned === '::1') return true;
    if (cleaned.startsWith('::ffff:')) {
      const v4Part = cleaned.slice('::ffff:'.length);
      if (net.isIP(v4Part) === 4) {
        return isBlockedIpv4(v4Part);
      }
      return true;
    }
    if (cleaned.startsWith('fc') || cleaned.startsWith('fd')) return true; // ULA fc00::/7
    if (
      cleaned.startsWith('fe8') ||
      cleaned.startsWith('fe9') ||
      cleaned.startsWith('fea') ||
      cleaned.startsWith('feb')
    ) {
      return true; // Link-local fe80::/10
    }
    if (cleaned.startsWith('ff')) return true; // Multicast
    return false;
  }
  return true;
}

function isExplicitLocalLoopbackHost(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1';
}

export function validateWebhookTargetUrl(
  rawUrl: string,
  opts: WebhookSecurityOptions = {}
): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.trim().length > 1000) {
    throw new WebhookServiceError(
      400,
      'INVALID_WEBHOOK_URL',
      'Webhook URL must be a valid HTTPS URL (max 1000 characters).'
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new WebhookServiceError(400, 'INVALID_WEBHOOK_URL', 'Webhook URL is malformed.');
  }

  if (parsed.username || parsed.password) {
    throw new WebhookServiceError(
      400,
      'INVALID_WEBHOOK_URL',
      'Webhook URL must not include embedded credentials.'
    );
  }

  const allowLoopbackTest = Boolean(opts.allowInsecureHttpForTest);
  const hostname = parsed.hostname.toLowerCase();
  const isLoopbackTestTarget = allowLoopbackTest && isExplicitLocalLoopbackHost(hostname);

  if (parsed.protocol !== 'https:' && !(isLoopbackTestTarget && parsed.protocol === 'http:')) {
    throw new WebhookServiceError(
      400,
      'INSECURE_WEBHOOK_URL',
      'Webhook endpoints must use HTTPS.'
    );
  }

  if (!hostname) {
    throw new WebhookServiceError(400, 'INVALID_WEBHOOK_URL', 'Webhook URL is missing a hostname.');
  }

  if (!isLoopbackTestTarget) {
    if (
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal') ||
      hostname === 'metadata' ||
      hostname === 'metadata.google.internal' ||
      !hostname.includes('.')
    ) {
      throw new WebhookServiceError(
        400,
        'SSRF_TARGET_BLOCKED',
        `Webhook target hostname '${hostname}' is blocked by SSRF policy.`
      );
    }

    const strippedHost = hostname.replace(/^\[/, '').replace(/\]$/, '');
    if (net.isIP(strippedHost) !== 0 && isBlockedIpAddress(strippedHost)) {
      throw new WebhookServiceError(
        400,
        'SSRF_TARGET_BLOCKED',
        `Webhook target IP '${strippedHost}' is in a private, loopback, or link-local range.`
      );
    }
  }

  return parsed.toString();
}

export async function assertSafeWebhookDnsResolution(
  targetUrl: string,
  opts: {
    allowInsecureHttpForTest?: boolean;
    lookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  } = {}
): Promise<void> {
  const parsed = new URL(targetUrl);
  const hostname = parsed.hostname.replace(/^\[/, '').replace(/\]$/, '');
  if (opts.allowInsecureHttpForTest && isExplicitLocalLoopbackHost(hostname)) {
    return;
  }

  if (net.isIP(hostname) !== 0) {
    if (isBlockedIpAddress(hostname)) {
      throw new WebhookServiceError(
        400,
        'SSRF_TARGET_BLOCKED',
        'Webhook target IP is blocked by SSRF policy.'
      );
    }
    return;
  }

  const lookup =
    opts.lookupFn ??
    (async (h: string) => {
      return dns.lookup(h, { all: true });
    });

  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(hostname);
  } catch {
    throw new WebhookServiceError(
      502,
      'WEBHOOK_DNS_FAILED',
      `Failed to resolve webhook hostname '${hostname}'.`
    );
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new WebhookServiceError(
      502,
      'WEBHOOK_DNS_FAILED',
      `No DNS records found for webhook hostname '${hostname}'.`
    );
  }

  for (const rec of records) {
    if (isBlockedIpAddress(rec.address)) {
      throw new WebhookServiceError(
        400,
        'SSRF_TARGET_BLOCKED',
        'Webhook target resolved to a blocked private, loopback, or link-local address.'
      );
    }
  }
}

export function validateCreateWebhookInput(
  rawBody: unknown,
  opts: WebhookSecurityOptions = {}
): {
  url: string;
  description: string | null;
  events: WebhookEventType[];
} {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new WebhookServiceError(400, 'INVALID_REQUEST', 'Expected a JSON object body.');
  }
  const body = rawBody as Record<string, unknown>;
  const url = validateWebhookTargetUrl(typeof body.url === 'string' ? body.url : '', opts);

  let description: string | null = null;
  if (typeof body.description === 'string' && body.description.trim()) {
    description = body.description.trim().slice(0, 200);
  }

  if (!Array.isArray(body.events) || body.events.length === 0) {
    throw new WebhookServiceError(
      400,
      'INVALID_WEBHOOK_EVENTS',
      `events must be a non-empty array from: ${VALID_WEBHOOK_EVENTS.join(', ')}.`
    );
  }

  const events: WebhookEventType[] = [];
  for (const item of body.events) {
    if (typeof item !== 'string' || !VALID_WEBHOOK_EVENT_SET.has(item.trim())) {
      throw new WebhookServiceError(
        400,
        'INVALID_WEBHOOK_EVENT',
        `Unsupported webhook event '${String(item)}'.`
      );
    }
    const cleanEvent = item.trim() as WebhookEventType;
    if (!events.includes(cleanEvent)) {
      events.push(cleanEvent);
    }
  }

  return { url, description, events };
}

export function signWebhookPayload(
  secret: string,
  rawBody: string,
  timestampSec = Math.floor(Date.now() / 1000)
): {
  timestampSec: number;
  signatureV1: string;
  signatureHeader: string;
} {
  const signedPayload = `${timestampSec}.${rawBody}`;
  const signatureV1 = crypto
    .createHmac('sha256', secret)
    .update(signedPayload, 'utf8')
    .digest('hex');
  return {
    timestampSec,
    signatureV1,
    signatureHeader: `t=${timestampSec},v1=${signatureV1}`,
  };
}

export function verifyWebhookSignature(params: {
  payload: string;
  signatureHeader: string;
  secret: string;
  nowSec?: number;
  toleranceSeconds?: number;
}): { valid: true; timestampSec: number } | { valid: false; reason: string } {
  if (
    typeof params.signatureHeader !== 'string' ||
    !params.signatureHeader.trim() ||
    typeof params.secret !== 'string' ||
    !params.secret
  ) {
    return { valid: false, reason: 'MALFORMED_SIGNATURE' };
  }

  const parts = params.signatureHeader.split(',').map((p) => p.trim());
  let timestampStr = '';
  const signatures: string[] = [];

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const k = part.slice(0, eqIdx).trim();
    const v = part.slice(eqIdx + 1).trim();
    if (k === 't') timestampStr = v;
    if (k === 'v1') signatures.push(v);
  }

  if (!/^\d{9,12}$/.test(timestampStr) || signatures.length === 0) {
    return { valid: false, reason: 'MALFORMED_SIGNATURE' };
  }

  const timestampSec = Number(timestampStr);
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const tolerance = params.toleranceSeconds ?? DEFAULT_SIGNATURE_TOLERANCE_SECONDS;

  if (Math.abs(nowSec - timestampSec) > tolerance) {
    return { valid: false, reason: 'TIMESTAMP_OUT_OF_RANGE' };
  }

  const expectedHex = crypto
    .createHmac('sha256', params.secret)
    .update(`${timestampSec}.${params.payload}`, 'utf8')
    .digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  for (const sig of signatures) {
    if (!/^[0-9a-f]{64}$/i.test(sig)) continue;
    const sigBuf = Buffer.from(sig.toLowerCase(), 'hex');
    if (sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      return { valid: true, timestampSec };
    }
  }

  return { valid: false, reason: 'SIGNATURE_MISMATCH' };
}

function shouldRetryHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export interface WebhookDispatchRuntimeDeps {
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  lookupFn?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  requestTimeoutMs?: number;
  allowInsecureHttpForTest?: boolean;
  env?: NodeJS.ProcessEnv;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function summarizeEventPayload(eventType: WebhookEventType, data: Record<string, unknown>): string {
  if (eventType === 'webhook.test') {
    return 'Signed test verification event';
  }
  const repo = typeof data.repoFullName === 'string' ? data.repoFullName : '';
  const pull = typeof data.pullNumber === 'number' ? `PR #${data.pullNumber}` : '';
  const file = typeof data.fileName === 'string' ? data.fileName : '';
  const status = typeof data.status === 'string' ? data.status : '';
  return [repo, pull, file, status].filter(Boolean).join(' · ').slice(0, 180) || eventType;
}

export async function deliverWebhookEvent(params: {
  store: ReviewStore;
  webhookId: string;
  url: string;
  secretEnc: string;
  eventType: WebhookEventType;
  eventId?: string;
  data: Record<string, unknown>;
  deps?: WebhookDispatchRuntimeDeps;
}): Promise<WebhookDeliveryRecord> {
  const deps = params.deps ?? {};
  const fetchFn = deps.fetchImpl ?? fetch;
  const sleepFn = deps.sleepImpl ?? defaultSleep;
  const maxAttempts = Math.min(5, Math.max(1, deps.maxAttempts ?? DEFAULT_WEBHOOK_MAX_ATTEMPTS));
  const baseBackoffMs = Math.min(
    5000,
    Math.max(0, deps.baseBackoffMs ?? DEFAULT_WEBHOOK_BASE_BACKOFF_MS)
  );
  const maxBackoffMs = Math.min(
    15_000,
    Math.max(baseBackoffMs, deps.maxBackoffMs ?? DEFAULT_WEBHOOK_MAX_BACKOFF_MS)
  );
  const timeoutMs = Math.min(15_000, Math.max(200, deps.requestTimeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS));

  const deliveryId = `dlv_${crypto.randomBytes(10).toString('hex')}`;
  const eventId = params.eventId || `evt_${crypto.randomBytes(10).toString('hex')}`;
  const createdAt = new Date().toISOString();

  const initialRecord: WebhookDeliveryRecord = {
    deliveryId,
    webhookId: params.webhookId,
    webhookUrl: params.url,
    eventType: params.eventType,
    eventId,
    payloadSummary: summarizeEventPayload(params.eventType, params.data),
    status: 'pending',
    attemptCount: 0,
    maxAttempts,
    httpStatus: null,
    errorCode: null,
    errorMessage: null,
    nextRetryAt: null,
    lastAttemptAt: null,
    createdAt,
    durationMs: null,
  };
  await params.store.createWebhookDelivery(initialRecord);

  let signingSecret: string;
  try {
    signingSecret = decryptWebhookSecret(params.secretEnc, deps.env);
  } catch (err) {
    const updated = await params.store.updateWebhookDelivery(deliveryId, {
      status: 'failed',
      attemptCount: 0,
      httpStatus: null,
      errorCode: err instanceof WebhookServiceError ? err.code : 'WEBHOOK_SECRET_ERROR',
      errorMessage:
        err instanceof Error ? err.message : 'Unable to decrypt webhook signing secret.',
      nextRetryAt: null,
      lastAttemptAt: new Date().toISOString(),
      durationMs: 0,
    });
    return updated ?? { ...initialRecord, status: 'failed' };
  }

  const envelope = {
    id: eventId,
    deliveryId,
    event: params.eventType,
    createdAt,
    apiVersion: 'v1',
    data: params.data,
  };
  const rawBody = JSON.stringify(envelope);

  let finalRecord: WebhookDeliveryRecord | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const attemptStartedAt = Date.now();
    const timestampSec = Math.floor(attemptStartedAt / 1000);
    const { signatureHeader } = signWebhookPayload(signingSecret, rawBody, timestampSec);

    let httpStatus: number | null = null;
    let errorCode: string | null = null;
    let errorMessage: string | null = null;
    let retryable = false;

    try {
      validateWebhookTargetUrl(params.url, {
        allowInsecureHttpForTest: deps.allowInsecureHttpForTest,
        env: deps.env,
      });
      await assertSafeWebhookDnsResolution(params.url, {
        allowInsecureHttpForTest: deps.allowInsecureHttpForTest,
        lookupFn: deps.lookupFn,
      });

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchFn(params.url, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'PRism-Webhook/1.0',
            'X-PRism-Event': params.eventType,
            'X-PRism-Delivery': deliveryId,
            'X-PRism-Timestamp': String(timestampSec),
            'X-PRism-Signature': signatureHeader,
          },
          body: rawBody,
          signal: controller.signal,
        });

        httpStatus = res.status;
        if (res.ok) {
          const durationMs = Math.max(0, Date.now() - attemptStartedAt);
          finalRecord = await params.store.updateWebhookDelivery(deliveryId, {
            status: 'delivered',
            attemptCount: attempt,
            httpStatus,
            errorCode: null,
            errorMessage: null,
            nextRetryAt: null,
            lastAttemptAt: new Date().toISOString(),
            durationMs,
          });
          return (
            finalRecord ?? {
              ...initialRecord,
              status: 'delivered',
              attemptCount: attempt,
              httpStatus,
              durationMs,
            }
          );
        }

        errorCode = `HTTP_${res.status}`;
        errorMessage = `Webhook receiver responded with HTTP ${res.status}.`;
        retryable = shouldRetryHttpStatus(res.status);
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      if (err instanceof WebhookServiceError) {
        errorCode = err.code;
        errorMessage = err.message;
        retryable = err.code !== 'SSRF_TARGET_BLOCKED' && err.code !== 'INSECURE_WEBHOOK_URL';
      } else if (
        err instanceof Error &&
        (err.name === 'AbortError' || err.message.toLowerCase().includes('abort'))
      ) {
        errorCode = 'WEBHOOK_TIMEOUT';
        errorMessage = `Webhook request timed out after ${timeoutMs}ms.`;
        retryable = true;
      } else {
        errorCode = 'WEBHOOK_NETWORK_ERROR';
        errorMessage = err instanceof Error ? err.message.slice(0, 220) : 'Network failure';
        retryable = true;
      }
    }

    const durationMs = Math.max(0, Date.now() - attemptStartedAt);
    const hasMoreAttempts = attempt < maxAttempts && retryable;
    const backoffDelayMs = hasMoreAttempts
      ? Math.min(maxBackoffMs, baseBackoffMs * 2 ** (attempt - 1))
      : 0;
    const nextRetryAt = hasMoreAttempts
      ? new Date(Date.now() + backoffDelayMs).toISOString()
      : null;

    finalRecord = await params.store.updateWebhookDelivery(deliveryId, {
      status: hasMoreAttempts ? 'retrying' : 'failed',
      attemptCount: attempt,
      httpStatus,
      errorCode,
      errorMessage,
      nextRetryAt,
      lastAttemptAt: new Date().toISOString(),
      durationMs,
    });

    if (!hasMoreAttempts) {
      return (
        finalRecord ?? {
          ...initialRecord,
          status: 'failed',
          attemptCount: attempt,
          httpStatus,
          errorCode,
          errorMessage,
          durationMs,
        }
      );
    }

    if (backoffDelayMs > 0) {
      await sleepFn(backoffDelayMs);
    }
  }

  return finalRecord ?? { ...initialRecord, status: 'failed' };
}

export async function dispatchEventToSubscribedWebhooks(params: {
  store: ReviewStore;
  eventType: WebhookEventType;
  data: Record<string, unknown>;
  deps?: WebhookDispatchRuntimeDeps;
}): Promise<WebhookDeliveryRecord[]> {
  const targets = await params.store.listActiveWebhooksForEvent(params.eventType);
  if (targets.length === 0) return [];

  const deliveries = await Promise.all(
    targets.map((target) =>
      deliverWebhookEvent({
        store: params.store,
        webhookId: target.endpoint.webhookId,
        url: target.endpoint.url,
        secretEnc: target.secretEnc,
        eventType: params.eventType,
        data: params.data,
        deps: params.deps,
      })
    )
  );
  return deliveries;
}

export async function dispatchWebhooksForStandaloneReview(params: {
  store: ReviewStore;
  summary: SavedReviewSummary;
  deps?: WebhookDispatchRuntimeDeps;
}): Promise<WebhookDeliveryRecord[]> {
  return dispatchEventToSubscribedWebhooks({
    store: params.store,
    eventType: 'review.completed',
    data: {
      analysisId: params.summary.analysisId,
      title: params.summary.title,
      fileName: params.summary.fileName,
      language: params.summary.language,
      analysisScore: params.summary.analysisScore,
      status: params.summary.status,
      severityCounts: params.summary.severityCounts,
      findingsCount: params.summary.findingsCount,
      sourceType: params.summary.sourceType ?? 'local',
      ...(params.summary.repoFullName ? { repoFullName: params.summary.repoFullName } : {}),
      ...(params.summary.commitSha ? { commitSha: params.summary.commitSha } : {}),
      createdAt: params.summary.createdAtIso,
    },
    deps: params.deps,
  });
}

export async function dispatchWebhooksForPullRequestReview(params: {
  store: ReviewStore;
  prReview: PullRequestAnalyzeResponse;
  previousReadiness: PullRequestMergeReadinessAssessment | null;
  deps?: WebhookDispatchRuntimeDeps;
}): Promise<WebhookDeliveryRecord[]> {
  const allDeliveries: WebhookDeliveryRecord[] = [];

  const prCompletedDeliveries = await dispatchEventToSubscribedWebhooks({
    store: params.store,
    eventType: 'pull_request.review.completed',
    data: {
      prReviewId: params.prReview.prReviewId,
      repoFullName: params.prReview.repoFullName,
      pullNumber: params.prReview.pullNumber,
      title: params.prReview.title,
      baseBranch: params.prReview.baseBranch,
      headBranch: params.prReview.headBranch,
      baseSha: params.prReview.baseSha,
      headSha: params.prReview.headSha,
      analyzedAt: params.prReview.analyzedAt,
      summary: params.prReview.summary,
    },
    deps: params.deps,
  });
  allDeliveries.push(...prCompletedDeliveries);

  const readiness = params.prReview.mergeReadiness;
  if (readiness) {
    const readinessDeliveries = await dispatchEventToSubscribedWebhooks({
      store: params.store,
      eventType: 'readiness.assessed',
      data: {
        assessmentId: readiness.assessmentId,
        prReviewId: readiness.prReviewId,
        repoFullName: readiness.repoFullName,
        pullNumber: readiness.pullNumber,
        baseSha: readiness.baseSha,
        headSha: readiness.headSha,
        status: readiness.status,
        riskScore: readiness.riskScore,
        assessedAt: readiness.assessedAt,
        summaryExplanation: readiness.summaryExplanation,
      },
      deps: params.deps,
    });
    allDeliveries.push(...readinessDeliveries);

    const prev = params.previousReadiness;
    const statusChanged = !prev || prev.status !== readiness.status;
    const scoreChanged = !prev || prev.riskScore !== readiness.riskScore;
    if (statusChanged || scoreChanged) {
      const changedDeliveries = await dispatchEventToSubscribedWebhooks({
        store: params.store,
        eventType: 'readiness.changed',
        data: {
          assessmentId: readiness.assessmentId,
          prReviewId: readiness.prReviewId,
          repoFullName: readiness.repoFullName,
          pullNumber: readiness.pullNumber,
          baseSha: readiness.baseSha,
          headSha: readiness.headSha,
          previousStatus: prev?.status ?? null,
          status: readiness.status,
          previousRiskScore: prev?.riskScore ?? null,
          riskScore: readiness.riskScore,
          assessedAt: readiness.assessedAt,
          summaryExplanation: readiness.summaryExplanation,
        },
        deps: params.deps,
      });
      allDeliveries.push(...changedDeliveries);
    }
  }

  return allDeliveries;
}
