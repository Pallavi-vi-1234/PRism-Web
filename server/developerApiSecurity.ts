import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import type { ApiKeyScope } from '../src/types';
import { getAllowedOrigins } from './githubAuth';
import type { ReviewStore } from './reviewStore';

export const VALID_API_KEY_SCOPES: readonly ApiKeyScope[] = [
  'reviews:read',
  'pull_requests:read',
  'insights:read',
] as const;

const VALID_SCOPE_SET = new Set<string>(VALID_API_KEY_SCOPES);
const API_KEY_FORMAT_RE = /^(prism_live_[0-9a-f]{8})_([A-Za-z0-9_-]{24,80})$/;

export class DeveloperApiError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'DeveloperApiError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function hashDeveloperApiKey(plaintextKey: string): string {
  return crypto.createHash('sha256').update(plaintextKey, 'utf8').digest('hex');
}

export function validateCreateApiKeyInput(rawBody: unknown): {
  label: string;
  scopes: ApiKeyScope[];
  expiresInDays: number | null;
  expiresAtIsoOverride: string | null;
  rateLimitPerMin: number;
} {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new DeveloperApiError(400, 'INVALID_REQUEST', 'Expected a JSON object body.');
  }

  const body = rawBody as Record<string, unknown>;
  const label = typeof body.label === 'string' ? body.label.trim() : '';
  if (!label || label.length > 120) {
    throw new DeveloperApiError(
      400,
      'INVALID_KEY_LABEL',
      'API key label is required and must be 1 to 120 characters.'
    );
  }

  if (!Array.isArray(body.scopes) || body.scopes.length === 0) {
    throw new DeveloperApiError(
      400,
      'INVALID_API_KEY_SCOPES',
      `scopes must be a non-empty array from: ${VALID_API_KEY_SCOPES.join(', ')}.`
    );
  }

  const dedupedScopes: ApiKeyScope[] = [];
  for (const item of body.scopes) {
    if (typeof item !== 'string' || !VALID_SCOPE_SET.has(item.trim())) {
      throw new DeveloperApiError(
        400,
        'INVALID_API_KEY_SCOPE',
        `Unsupported API key scope '${String(item)}'. Allowed scopes: ${VALID_API_KEY_SCOPES.join(', ')}.`
      );
    }
    const cleanScope = item.trim() as ApiKeyScope;
    if (!dedupedScopes.includes(cleanScope)) {
      dedupedScopes.push(cleanScope);
    }
  }

  let expiresInDays: number | null = 90;
  let expiresAtIsoOverride: string | null = null;

  if (body.expiresAt !== undefined && body.expiresAt !== null) {
    if (typeof body.expiresAt !== 'string' || !body.expiresAt.trim()) {
      throw new DeveloperApiError(
        400,
        'INVALID_EXPIRATION',
        'expiresAt must be a valid ISO-8601 timestamp string in the future.'
      );
    }
    const parsedMs = Date.parse(body.expiresAt.trim());
    if (!Number.isFinite(parsedMs) || parsedMs <= Date.now()) {
      throw new DeveloperApiError(
        400,
        'INVALID_EXPIRATION',
        'expiresAt must be a valid future ISO-8601 timestamp.'
      );
    }
    expiresAtIsoOverride = new Date(parsedMs).toISOString();
    expiresInDays = null;
  } else if (body.expiresInDays === null) {
    expiresInDays = null;
  } else if (body.expiresInDays !== undefined) {
    if (
      typeof body.expiresInDays !== 'number' ||
      !Number.isInteger(body.expiresInDays) ||
      body.expiresInDays < 1 ||
      body.expiresInDays > 365
    ) {
      throw new DeveloperApiError(
        400,
        'INVALID_EXPIRATION',
        'expiresInDays must be null (no expiration) or an integer between 1 and 365.'
      );
    }
    expiresInDays = body.expiresInDays;
  }

  let rateLimitPerMin = 60;
  if (body.rateLimitPerMin !== undefined) {
    if (
      typeof body.rateLimitPerMin !== 'number' ||
      !Number.isInteger(body.rateLimitPerMin) ||
      body.rateLimitPerMin < 1 ||
      body.rateLimitPerMin > 600
    ) {
      throw new DeveloperApiError(
        400,
        'INVALID_RATE_LIMIT',
        'rateLimitPerMin must be an integer between 1 and 600.'
      );
    }
    rateLimitPerMin = body.rateLimitPerMin;
  }

  return {
    label,
    scopes: dedupedScopes,
    expiresInDays,
    expiresAtIsoOverride,
    rateLimitPerMin,
  };
}

export function generateDeveloperApiKeyRecord(params: {
  label: string;
  scopes: ApiKeyScope[];
  expiresInDays: number | null;
  expiresAtIsoOverride?: string | null;
  rateLimitPerMin?: number;
  now?: Date;
}): {
  keyId: string;
  label: string;
  keyPrefix: string;
  keyHash: string;
  plaintextKey: string;
  scopes: ApiKeyScope[];
  rateLimitPerMin: number;
  createdAtIso: string;
  expiresAtIso: string | null;
} {
  const now = params.now ?? new Date();
  const createdAtIso = now.toISOString();
  const prefixId = crypto.randomBytes(4).toString('hex');
  const secretPart = crypto.randomBytes(24).toString('base64url');
  const keyPrefix = `prism_live_${prefixId}`;
  const plaintextKey = `${keyPrefix}_${secretPart}`;
  const keyHash = hashDeveloperApiKey(plaintextKey);
  const keyId = `key_${crypto.randomBytes(10).toString('hex')}`;

  let expiresAtIso: string | null = null;
  if (params.expiresAtIsoOverride) {
    expiresAtIso = params.expiresAtIsoOverride;
  } else if (typeof params.expiresInDays === 'number') {
    expiresAtIso = new Date(now.getTime() + params.expiresInDays * 24 * 60 * 60 * 1000).toISOString();
  }

  return {
    keyId,
    label: params.label,
    keyPrefix,
    keyHash,
    plaintextKey,
    scopes: [...params.scopes],
    rateLimitPerMin: params.rateLimitPerMin ?? 60,
    createdAtIso,
    expiresAtIso,
  };
}

export function extractApiKeyCredential(req: Request): {
  provided: boolean;
  token: string;
} {
  const authHeader =
    typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
  if (authHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    return {
      provided: true,
      token: match ? match[1].trim() : '',
    };
  }

  const customHeader = req.headers['x-prism-api-key'];
  if (typeof customHeader === 'string' && customHeader.trim()) {
    return {
      provided: true,
      token: customHeader.trim(),
    };
  }
  if (Array.isArray(customHeader) && typeof customHeader[0] === 'string' && customHeader[0].trim()) {
    return {
      provided: true,
      token: customHeader[0].trim(),
    };
  }

  return {
    provided: false,
    token: '',
  };
}

export interface RateLimitCheckResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetEpochSec: number;
  retryAfterSec: number;
}

export class SlidingWindowRateLimiter {
  private readonly windowMs: number;
  private readonly buckets = new Map<string, number[]>();

  constructor(windowMs = 60_000) {
    this.windowMs = windowMs;
  }

  consume(bucketKey: string, limit: number, nowMs = Date.now()): RateLimitCheckResult {
    const safeLimit = Math.max(1, Math.floor(limit));
    const cutoff = nowMs - this.windowMs;
    const existing = this.buckets.get(bucketKey) ?? [];
    const active = existing.filter((ts) => ts > cutoff);

    if (active.length >= safeLimit) {
      const oldestInWindow = active[0] ?? nowMs;
      const resetMs = oldestInWindow + this.windowMs;
      const retryAfterSec = Math.max(1, Math.ceil((resetMs - nowMs) / 1000));
      this.buckets.set(bucketKey, active);
      return {
        allowed: false,
        limit: safeLimit,
        remaining: 0,
        resetEpochSec: Math.ceil(resetMs / 1000),
        retryAfterSec,
      };
    }

    active.push(nowMs);
    this.buckets.set(bucketKey, active);
    const oldestInWindow = active[0] ?? nowMs;
    const resetMs = oldestInWindow + this.windowMs;
    return {
      allowed: true,
      limit: safeLimit,
      remaining: Math.max(0, safeLimit - active.length),
      resetEpochSec: Math.ceil(resetMs / 1000),
      retryAfterSec: 0,
    };
  }

  clear(): void {
    this.buckets.clear();
  }
}

export function applyRateLimitHeaders(res: Response, rate: RateLimitCheckResult): void {
  res.setHeader('X-RateLimit-Limit', String(rate.limit));
  res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
  res.setHeader('X-RateLimit-Reset', String(rate.resetEpochSec));
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.retryAfterSec));
  }
}

export interface AuthenticatedApiClient {
  keyId: string;
  label: string;
  keyPrefix: string;
  scopes: ApiKeyScope[];
  rateLimitPerMin: number;
}

export type AuthenticateApiKeyOutcome =
  | {
      ok: true;
      client: AuthenticatedApiClient;
      rateLimit: RateLimitCheckResult;
    }
  | {
      ok: false;
      statusCode: number;
      code: string;
      message: string;
      rateLimit?: RateLimitCheckResult;
    };

export async function authenticateDeveloperApiKeyRequest(params: {
  req: Request;
  store: ReviewStore;
  requiredScope: ApiKeyScope;
  rateLimiter: SlidingWindowRateLimiter;
  nowMs?: number;
}): Promise<AuthenticateApiKeyOutcome> {
  const nowMs = params.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const credential = extractApiKeyCredential(params.req);

  if (!credential.provided) {
    return {
      ok: false,
      statusCode: 401,
      code: 'MISSING_API_KEY',
      message:
        'Authentication required. Provide a PRism API key via Authorization: Bearer <key> or X-PRism-Api-Key.',
    };
  }

  const parsedMatch = API_KEY_FORMAT_RE.exec(credential.token);
  if (!parsedMatch) {
    return {
      ok: false,
      statusCode: 401,
      code: 'INVALID_API_KEY',
      message: 'Malformed or invalid PRism API key.',
    };
  }

  const keyPrefix = parsedMatch[1];
  const stored = await params.store.findDeveloperApiKeyForAuthByPrefix(keyPrefix);
  if (!stored) {
    return {
      ok: false,
      statusCode: 401,
      code: 'INVALID_API_KEY',
      message: 'Invalid PRism API key.',
    };
  }

  const candidateHashHex = hashDeveloperApiKey(credential.token);
  const storedBuf = Buffer.from(stored.keyHash, 'hex');
  const candidateBuf = Buffer.from(candidateHashHex, 'hex');
  if (storedBuf.length === 0 || storedBuf.length !== candidateBuf.length) {
    return {
      ok: false,
      statusCode: 401,
      code: 'INVALID_API_KEY',
      message: 'Invalid PRism API key.',
    };
  }
  if (!crypto.timingSafeEqual(storedBuf, candidateBuf)) {
    return {
      ok: false,
      statusCode: 401,
      code: 'INVALID_API_KEY',
      message: 'Invalid PRism API key.',
    };
  }

  if (stored.revokedAtIso) {
    return {
      ok: false,
      statusCode: 401,
      code: 'API_KEY_REVOKED',
      message: 'This PRism API key has been revoked.',
    };
  }

  if (stored.expiresAtIso && stored.expiresAtIso <= nowIso) {
    return {
      ok: false,
      statusCode: 401,
      code: 'API_KEY_EXPIRED',
      message: 'This PRism API key has expired.',
    };
  }

  if (!stored.scopes.includes(params.requiredScope)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'INSUFFICIENT_SCOPE',
      message: `API key lacks required permission scope '${params.requiredScope}'.`,
    };
  }

  const rateLimit = params.rateLimiter.consume(stored.keyId, stored.rateLimitPerMin, nowMs);
  if (!rateLimit.allowed) {
    return {
      ok: false,
      statusCode: 429,
      code: 'RATE_LIMIT_EXCEEDED',
      message: `API rate limit exceeded (${rateLimit.limit} requests/min). Retry after ${rateLimit.retryAfterSec}s.`,
      rateLimit,
    };
  }

  await params.store.touchDeveloperApiKeyLastUsed(stored.keyId, nowIso);

  return {
    ok: true,
    client: {
      keyId: stored.keyId,
      label: stored.label,
      keyPrefix: stored.keyPrefix,
      scopes: stored.scopes,
      rateLimitPerMin: stored.rateLimitPerMin,
    },
    rateLimit,
  };
}

export function verifySameOriginManagementRequest(
  req: Request,
  env: NodeJS.ProcessEnv = process.env
): { ok: true } | { ok: false; statusCode: number; code: string; message: string } {
  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (!originHeader) {
    return { ok: true };
  }

  let parsedOrigin: string;
  try {
    parsedOrigin = new URL(originHeader).origin;
  } catch {
    return {
      ok: false,
      statusCode: 403,
      code: 'ORIGIN_NOT_ALLOWED',
      message: 'Invalid Origin header on developer management request.',
    };
  }

  const allowed = new Set(getAllowedOrigins(env));
  const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
  if (hostHeader) {
    allowed.add(`https://${hostHeader}`);
    allowed.add(`http://${hostHeader}`);
  }

  if (!allowed.has(parsedOrigin)) {
    return {
      ok: false,
      statusCode: 403,
      code: 'ORIGIN_NOT_ALLOWED',
      message: `Cross-origin request from '${parsedOrigin}' is not allowed for developer credential management.`,
    };
  }

  return { ok: true };
}
