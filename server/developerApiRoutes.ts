import crypto from 'node:crypto';
import type { Express, NextFunction, Request, Response } from 'express';
import type {
  ApiKeyScope,
  OrganizationInsightsFilters,
  PullRequestAnalyzeResponse,
  WebhookDeliveryStatus,
  WebhookEventType,
} from '../src/types';
import {
  applyRateLimitHeaders,
  authenticateDeveloperApiKeyRequest,
  DeveloperApiError,
  extractApiKeyCredential,
  generateDeveloperApiKeyRecord,
  SlidingWindowRateLimiter,
  validateCreateApiKeyInput,
  verifySameOriginManagementRequest,
} from './developerApiSecurity';
import { ReviewStore, ReviewStoreError, type ReviewHistoryQueryFilters } from './reviewStore';
import {
  deliverWebhookEvent,
  encryptWebhookSecret,
  generateWebhookSigningSecret,
  VALID_WEBHOOK_EVENTS,
  validateCreateWebhookInput,
  type WebhookDispatchRuntimeDeps,
  WebhookServiceError,
} from './webhookService';

const VALID_OWNER_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const VALID_REPO_FULL_NAME_RE = /^[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,140}$/;
const VALID_SHA_RE = /^[0-9a-fA-F]{7,64}$/;
const VALID_ID_RE = /^[A-Za-z0-9._:-]{3,120}$/;

function buildPullRequestDifferentialResponse(prReview: PullRequestAnalyzeResponse) {
  return {
    apiVersion: 'v1' as const,
    prReviewId: prReview.prReviewId,
    owner: prReview.owner,
    repo: prReview.repo,
    repoFullName: prReview.repoFullName,
    pullNumber: prReview.pullNumber,
    title: prReview.title,
    state: prReview.state,
    baseBranch: prReview.baseBranch,
    headBranch: prReview.headBranch,
    baseSha: prReview.baseSha,
    headSha: prReview.headSha,
    pinnedAt: prReview.pinnedAt,
    analyzedAt: prReview.analyzedAt,
    summary: prReview.summary,
    differentialSummary: prReview.summary.differentialSummary,
    files: prReview.files.map((file) => ({
      filename: file.filename,
      previousFilename: file.previousFilename,
      fileStatus: file.fileStatus,
      languageLabel: file.languageLabel,
      isSupportedPython: file.isSupportedPython,
      isBinary: file.isBinary,
      isDeleted: file.isDeleted,
      isRenamed: file.isRenamed,
      analysisStatus: file.analysisStatus,
      ...(file.skipOrErrorCode ? { skipOrErrorCode: file.skipOrErrorCode } : {}),
      ...(file.skipOrErrorMessage ? { skipOrErrorMessage: file.skipOrErrorMessage } : {}),
      findingCounts: file.findingCounts,
      differential: file.differential,
    })),
  };
}

function sendDeveloperRouteError(res: Response, err: unknown, fallbackMessage: string): void {
  if (err instanceof DeveloperApiError || err instanceof WebhookServiceError || err instanceof ReviewStoreError) {
    res.status(err.statusCode).json({
      code: err.code,
      message: err.message,
    });
    return;
  }
  res.status(500).json({
    code: 'DEVELOPER_API_ERROR',
    message: fallbackMessage,
  });
}

function parsePositiveIntParam(raw: unknown, fieldName: string): number {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1) {
    throw new DeveloperApiError(
      400,
      'INVALID_PARAMETER',
      `${fieldName} must be a positive integer.`
    );
  }
  return num;
}

function parseLimitQuery(raw: unknown, defaultLimit = 50): number {
  if (raw === undefined || raw === '') return defaultLimit;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
    throw new DeveloperApiError(
      400,
      'INVALID_LIMIT',
      'limit must be an integer between 1 and 200.'
    );
  }
  return parsed;
}

export interface RegisterDeveloperApiRoutesDeps {
  rateLimiter?: SlidingWindowRateLimiter;
  webhookDeps?: WebhookDispatchRuntimeDeps;
  env?: NodeJS.ProcessEnv;
}

export function registerDeveloperApiRoutes(
  app: Express,
  reviewStore: ReviewStore | null,
  deps: RegisterDeveloperApiRoutesDeps = {}
): void {
  const rateLimiter = deps.rateLimiter ?? new SlidingWindowRateLimiter(60_000);
  const env = deps.env ?? process.env;
  const webhookDeps: WebhookDispatchRuntimeDeps = {
    ...deps.webhookDeps,
    env,
  };

  const requireStore = (res: Response): ReviewStore | null => {
    if (!reviewStore) {
      res.status(503).json({
        code: 'DATABASE_UNAVAILABLE',
       message: 'Persistent database storage is unavailable.',
      });
      return null;
    }
    return reviewStore;
  };

  const requireSameOrigin = (req: Request, res: Response): boolean => {
    const check = verifySameOriginManagementRequest(req, env);
    if (!check.ok) {
      res.status(check.statusCode).json({
        code: check.code,
        message: check.message,
      });
      return false;
    }
    return true;
  };

  const requireExternalApiKey = (requiredScope: ApiKeyScope) => {
    return async (req: Request, res: Response, next: NextFunction) => {
      const store = requireStore(res);
      if (!store) return;

      try {
        const auth = await authenticateDeveloperApiKeyRequest({
          req,
          store,
          requiredScope,
          rateLimiter,
        });

        if (auth.rateLimit) {
          applyRateLimitHeaders(res, auth.rateLimit);
        }

        if (!auth.ok) {
          res.status(auth.statusCode).json({
            code: auth.code,
            message: auth.message,
          });
          return;
        }

        next();
      } catch (err) {
        sendDeveloperRouteError(res, err, 'Failed to authenticate PRism API key.');
      }
    };
  };

  const setExternalApiSecurityHeaders = (res: Response) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Vary', 'Authorization, X-PRism-Api-Key');
  };

  const applyExternalApiSecurityHeaders = (_req: Request, res: Response, next: NextFunction) => {
    setExternalApiSecurityHeaders(res);
    next();
  };

  app.use('/api/v1/external', applyExternalApiSecurityHeaders);
  app.use('/api/v1/pull-requests', applyExternalApiSecurityHeaders);
  app.use('/api/v1/developer', applyExternalApiSecurityHeaders);
  app.use(
    '/api/v1/repositories/:owner/:repo/pulls/:pullNumber/differential',
    applyExternalApiSecurityHeaders
  );
  app.use(
    '/api/v1/repositories/:owner/:repo/pulls/:pullNumber/readiness',
    applyExternalApiSecurityHeaders
  );

  // Enforce strict API key auth on existing /api/v1/reviews* & /api/v1/insights/organization
  // whenever an external client supplies Authorization / X-PRism-Api-Key, while preserving
  // internal browser SPA compatibility when no external credential header is sent.
  const optionalExternalApiKeyGuard = (requiredScope: ApiKeyScope) => {
    const strictGuard = requireExternalApiKey(requiredScope);
    return async (req: Request, res: Response, next: NextFunction) => {
      setExternalApiSecurityHeaders(res);
      const credential = extractApiKeyCredential(req);
      if (!credential.provided) {
        next();
        return;
      }
      await strictGuard(req, res, next);
    };
  };

  app.get('/api/v1/reviews', optionalExternalApiKeyGuard('reviews:read'));
  app.get('/api/v1/reviews/compare', optionalExternalApiKeyGuard('reviews:read'));
  app.get('/api/v1/reviews/:analysisId', optionalExternalApiKeyGuard('reviews:read'));
  app.get('/api/v1/insights/organization', optionalExternalApiKeyGuard('insights:read'));

  // =========================================================================
  // Developer Management Portal Endpoints (API Keys & Signed Webhooks)
  // =========================================================================

  app.get('/api/v1/developer/keys', async (_req: Request, res: Response) => {
    const store = requireStore(res);
    if (!store) return;
    try {
      const keys = await store.listDeveloperApiKeys();
      res.json({ keys });
    } catch (err) {
      sendDeveloperRouteError(res, err, 'Failed to list developer API keys.');
    }
  });

  app.post('/api/v1/developer/keys', async (req: Request, res: Response) => {
    if (!requireSameOrigin(req, res)) return;
    const store = requireStore(res);
    if (!store) return;

    try {
      const input = validateCreateApiKeyInput(req.body);
      const record = generateDeveloperApiKeyRecord({
        label: input.label,
        scopes: input.scopes,
        expiresInDays: input.expiresInDays,
        expiresAtIsoOverride: input.expiresAtIsoOverride,
        rateLimitPerMin: input.rateLimitPerMin,
      });
      const summary = await store.createDeveloperApiKey({
        keyId: record.keyId,
        label: record.label,
        keyPrefix: record.keyPrefix,
        keyHash: record.keyHash,
        scopes: record.scopes,
        rateLimitPerMin: record.rateLimitPerMin,
        createdAtIso: record.createdAtIso,
        expiresAtIso: record.expiresAtIso,
      });

      res.status(201).json({
        key: summary,
        plaintextKey: record.plaintextKey,
        oneTimeWarning:
          'Copy this API key now. For security, PRism stores only a cryptographic hash and will never display this key again.',
      });
    } catch (err) {
      sendDeveloperRouteError(res, err, 'Failed to create developer API key.');
    }
  });

  app.post('/api/v1/developer/keys/:keyId/revoke', async (req: Request, res: Response) => {
    if (!requireSameOrigin(req, res)) return;
    const store = requireStore(res);
    if (!store) return;

    try {
      const keyId = typeof req.params.keyId === 'string' ? req.params.keyId.trim() : '';
      if (!VALID_ID_RE.test(keyId)) {
        throw new DeveloperApiError(400, 'INVALID_KEY_ID', 'Invalid API key ID format.');
      }
      const revoked = await store.revokeDeveloperApiKey(keyId);
      if (!revoked) {
        res.status(404).json({
          code: 'API_KEY_NOT_FOUND',
          message: `API key '${keyId}' was not found.`,
        });
        return;
      }
      res.json({ key: revoked });
    } catch (err) {
      sendDeveloperRouteError(res, err, 'Failed to revoke developer API key.');
    }
  });

  app.get('/api/v1/developer/webhooks', async (_req: Request, res: Response) => {
    const store = requireStore(res);
    if (!store) return;
    try {
      const webhooks = await store.listDeveloperWebhooks();
      res.json({ webhooks });
    } catch (err) {
      sendDeveloperRouteError(res, err, 'Failed to list developer webhooks.');
    }
  });

  app.post('/api/v1/developer/webhooks', async (req: Request, res: Response) => {
    if (!requireSameOrigin(req, res)) return;
    const store = requireStore(res);
    if (!store) return;

    try {
      const input = validateCreateWebhookInput(req.body, {
        allowInsecureHttpForTest: webhookDeps.allowInsecureHttpForTest,
        env,
      });
      const webhookId = `wh_${crypto.randomBytes(10).toString('hex')}`;
      const { signingSecret, secretPrefix } = generateWebhookSigningSecret();
      const secretEnc = encryptWebhookSecret(signingSecret, env);
      const webhook = await store.createDeveloperWebhook({
        webhookId,
        url: input.url,
        description: input.description,
        events: input.events,
        secretEnc,
        secretPrefix,
        active: true,
        createdAtIso: new Date().toISOString(),
      });

      res.status(201).json({
        webhook,
        signingSecret,
        oneTimeWarning:
          'Store this HMAC-SHA256 signing secret securely now. You can rotate it at any time, which immediately replaces the previous secret.',
      });
    } catch (err) {
      sendDeveloperRouteError(res, err, 'Failed to register webhook endpoint.');
    }
  });

  app.patch('/api/v1/developer/webhooks/:webhookId', async (req: Request, res: Response) => {
    if (!requireSameOrigin(req, res)) return;
    const store = requireStore(res);
    if (!store) return;

    try {
      const webhookId = typeof req.params.webhookId === 'string' ? req.params.webhookId.trim() : '';
      if (!VALID_ID_RE.test(webhookId)) {
        throw new WebhookServiceError(400, 'INVALID_WEBHOOK_ID', 'Invalid webhook ID format.');
      }
      const body = req.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new WebhookServiceError(400, 'INVALID_REQUEST', 'Expected a JSON object body.');
      }

      let events: WebhookEventType[] | undefined;
      if (body.events !== undefined) {
        if (!Array.isArray(body.events) || body.events.length === 0) {
          throw new WebhookServiceError(
            400,
            'INVALID_WEBHOOK_EVENTS',
            'events must be a non-empty array.'
          );
        }
        const validSet = new Set<string>(VALID_WEBHOOK_EVENTS);
        const parsedEvents: WebhookEventType[] = [];
        for (const item of body.events) {
          if (typeof item !== 'string' || !validSet.has(item.trim())) {
            throw new WebhookServiceError(
              400,
              'INVALID_WEBHOOK_EVENT',
              `Unsupported webhook event '${String(item)}'.`
            );
          }
          const e = item.trim() as WebhookEventType;
          if (!parsedEvents.includes(e)) parsedEvents.push(e);
        }
        events = parsedEvents;
      }

      const active = typeof body.active === 'boolean' ? body.active : undefined;
      const description =
        body.description === null
          ? null
          : typeof body.description === 'string'
          ? body.description.trim().slice(0, 200) || null
          : undefined;

      if (active === undefined && events === undefined && description === undefined) {
        throw new WebhookServiceError(
          400,
          'INVALID_REQUEST',
          'Provide at least one updatable field (active, events, description).'
        );
      }

      const updated = await store.updateDeveloperWebhook(webhookId, {
        active,
        events,
        description,
      });
      if (!updated) {
        res.status(404).json({
          code: 'WEBHOOK_NOT_FOUND',
          message: `Webhook '${webhookId}' was not found.`,
        });
        return;
      }
      res.json({ webhook: updated });
    } catch (err) {
      sendDeveloperRouteError(res, err, 'Failed to update webhook endpoint.');
    }
  });

  app.delete('/api/v1/developer/webhooks/:webhookId', async (req: Request, res: Response) => {
    if (!requireSameOrigin(req, res)) return;
    const store = requireStore(res);
    if (!store) return;

    try {
      const webhookId = typeof req.params.webhookId === 'string' ? req.params.webhookId.trim() : '';
      if (!VALID_ID_RE.test(webhookId)) {
        throw new WebhookServiceError(400, 'INVALID_WEBHOOK_ID', 'Invalid webhook ID format.');
      }
      const deleted = await store.deleteDeveloperWebhook(webhookId);
      if (!deleted) {
        res.status(404).json({
          code: 'WEBHOOK_NOT_FOUND',
          message: `Webhook '${webhookId}' was not found.`,
        });
        return;
      }
      res.json({ deleted: true, webhookId });
    } catch (err) {
      sendDeveloperRouteError(res, err, 'Failed to delete webhook endpoint.');
    }
  });

  app.post('/api/v1/developer/webhooks/:webhookId/rotate-secret', async (req: Request, res: Response) => {
    if (!requireSameOrigin(req, res)) return;
    const store = requireStore(res);
    if (!store) return;

    try {
      const webhookId = typeof req.params.webhookId === 'string' ? req.params.webhookId.trim() : '';
      if (!VALID_ID_RE.test(webhookId)) {
        throw new WebhookServiceError(400, 'INVALID_WEBHOOK_ID', 'Invalid webhook ID format.');
      }

      const rotatedAt = new Date().toISOString();
      const { signingSecret, secretPrefix } = generateWebhookSigningSecret();
      const secretEnc = encryptWebhookSecret(signingSecret, env);
      const updated = await store.rotateDeveloperWebhookSecret(
        webhookId,
        secretEnc,
        secretPrefix,
        rotatedAt
      );
      if (!updated) {
        res.status(404).json({
          code: 'WEBHOOK_NOT_FOUND',
          message: `Webhook '${webhookId}' was not found.`,
        });
        return;
      }

      res.json({
        webhook: updated,
        signingSecret,
        rotatedAt,
        oneTimeWarning:
          'New webhook signing secret issued. Update your receiver verification configuration immediately; the previous secret is no longer used.',
      });
    } catch (err) {
      sendDeveloperRouteError(res, err, 'Failed to rotate webhook signing secret.');
    }
  });

  app.post('/api/v1/developer/webhooks/:webhookId/test', async (req: Request, res: Response) => {
    if (!requireSameOrigin(req, res)) return;
    const store = requireStore(res);
    if (!store) return;

    try {
      const webhookId = typeof req.params.webhookId === 'string' ? req.params.webhookId.trim() : '';
      if (!VALID_ID_RE.test(webhookId)) {
        throw new WebhookServiceError(400, 'INVALID_WEBHOOK_ID', 'Invalid webhook ID format.');
      }

      const target = await store.getDeveloperWebhookWithSecretForDelivery(webhookId);
      if (!target) {
        res.status(404).json({
          code: 'WEBHOOK_NOT_FOUND',
          message: `Webhook '${webhookId}' was not found.`,
        });
        return;
      }

      const delivery = await deliverWebhookEvent({
        store,
        webhookId: target.endpoint.webhookId,
        url: target.endpoint.url,
        secretEnc: target.secretEnc,
        eventType: 'webhook.test',
        data: {
          message: 'PRism signed webhook verification event',
          webhookId: target.endpoint.webhookId,
          subscribedEvents: target.endpoint.events,
          dispatchedAt: new Date().toISOString(),
        },
        deps: webhookDeps,
      });

      res.json({ delivery });
    } catch (err) {
      sendDeveloperRouteError(res, err, 'Failed to dispatch test webhook event.');
    }
  });

  app.get('/api/v1/developer/webhooks/deliveries', async (req: Request, res: Response) => {
    const store = requireStore(res);
    if (!store) return;

    try {
      const webhookId =
        typeof req.query.webhookId === 'string' && req.query.webhookId.trim()
          ? req.query.webhookId.trim()
          : undefined;
      if (webhookId && !VALID_ID_RE.test(webhookId)) {
        throw new WebhookServiceError(400, 'INVALID_WEBHOOK_ID', 'Invalid webhookId filter.');
      }

      const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim() : '';
      let status: WebhookDeliveryStatus | undefined;
      if (rawStatus) {
        if (
          rawStatus !== 'pending' &&
          rawStatus !== 'retrying' &&
          rawStatus !== 'delivered' &&
          rawStatus !== 'failed'
        ) {
          throw new WebhookServiceError(
            400,
            'INVALID_DELIVERY_STATUS',
            'status filter must be one of pending, retrying, delivered, failed.'
          );
        }
        status = rawStatus;
      }

      const limit = parseLimitQuery(req.query.limit, 50);
      const deliveries = await store.listWebhookDeliveries({
        webhookId,
        status,
        limit,
      });
      res.json({ deliveries });
    } catch (err) {
      sendDeveloperRouteError(res, err, 'Failed to load webhook delivery history.');
    }
  });

  // =========================================================================
  // Strictly API-Key-Authenticated External REST API (/api/v1/external/* + PR/Readiness)
  // =========================================================================

  app.get(
    '/api/v1/external/reviews',
    requireExternalApiKey('reviews:read'),
    async (req: Request, res: Response) => {
      const store = requireStore(res);
      if (!store) return;

      try {
        const limit = parseLimitQuery(req.query.limit, 100);
        const filters: ReviewHistoryQueryFilters = {
          q: typeof req.query.q === 'string' ? req.query.q : undefined,
          fileName: typeof req.query.fileName === 'string' ? req.query.fileName : undefined,
          dateFrom: typeof req.query.dateFrom === 'string' ? req.query.dateFrom : undefined,
          dateTo: typeof req.query.dateTo === 'string' ? req.query.dateTo : undefined,
          severity:
            typeof req.query.severity === 'string'
              ? (req.query.severity as ReviewHistoryQueryFilters['severity'])
              : undefined,
          language:
            typeof req.query.language === 'string'
              ? (req.query.language as ReviewHistoryQueryFilters['language'])
              : undefined,
          status:
            typeof req.query.status === 'string'
              ? (req.query.status as ReviewHistoryQueryFilters['status'])
              : undefined,
          limit,
        };
        const reviews = await store.listReviews(filters);
        res.json({ apiVersion: 'v1', reviews });
      } catch (err) {
        sendDeveloperRouteError(res, err, 'Failed to list saved reviews.');
      }
    }
  );

  app.get(
    '/api/v1/external/reviews/compare',
    requireExternalApiKey('reviews:read'),
    async (req: Request, res: Response) => {
      const store = requireStore(res);
      if (!store) return;

      try {
        const baselineId = typeof req.query.baselineId === 'string' ? req.query.baselineId : '';
        const targetId = typeof req.query.targetId === 'string' ? req.query.targetId : '';
        const comparison = await store.compareReviews(baselineId, targetId);
        res.json({ apiVersion: 'v1', ...comparison });
      } catch (err) {
        sendDeveloperRouteError(res, err, 'Failed to compare saved reviews.');
      }
    }
  );

  app.get(
    '/api/v1/external/reviews/:analysisId',
    requireExternalApiKey('reviews:read'),
    async (req: Request, res: Response) => {
      const store = requireStore(res);
      if (!store) return;

      try {
        const analysisId =
          typeof req.params.analysisId === 'string' ? req.params.analysisId.trim() : '';
        if (!analysisId) {
          throw new DeveloperApiError(400, 'INVALID_ANALYSIS_ID', 'analysisId is required.');
        }
        const detail = await store.getReviewById(analysisId);
        if (!detail) {
          res.status(404).json({
            code: 'REVIEW_NOT_FOUND',
            message: `Saved review '${analysisId}' was not found.`,
          });
          return;
        }
        res.json({ apiVersion: 'v1', ...detail });
      } catch (err) {
        sendDeveloperRouteError(res, err, 'Failed to retrieve saved review.');
      }
    }
  );

  app.get(
    '/api/v1/external/insights/organization',
    requireExternalApiKey('insights:read'),
    async (req: Request, res: Response) => {
      const store = requireStore(res);
      if (!store) return;

      try {
        const rawRepo =
          typeof req.query.repo === 'string'
            ? req.query.repo
            : typeof req.query.repoFullName === 'string'
            ? req.query.repoFullName
            : '';
        const trimmedRepo = rawRepo.trim();

        if (
          trimmedRepo &&
          trimmedRepo.toLowerCase() !== 'all' &&
          !VALID_REPO_FULL_NAME_RE.test(trimmedRepo)
        ) {
          throw new DeveloperApiError(
            400,
            'INVALID_INSIGHTS_FILTER',
            'repo filter must be a valid owner/repository identifier.'
          );
        }

        if (
          (req.query.dateFrom !== undefined && typeof req.query.dateFrom !== 'string') ||
          (req.query.dateTo !== undefined && typeof req.query.dateTo !== 'string')
        ) {
          throw new DeveloperApiError(
            400,
            'INVALID_INSIGHTS_FILTER',
            'dateFrom and dateTo query parameters must be single YYYY-MM-DD strings.'
          );
        }

        const filters: OrganizationInsightsFilters = {
          repoFullName:
            trimmedRepo && trimmedRepo.toLowerCase() !== 'all' ? trimmedRepo : undefined,
          dateFrom: typeof req.query.dateFrom === 'string' ? req.query.dateFrom : undefined,
          dateTo: typeof req.query.dateTo === 'string' ? req.query.dateTo : undefined,
        };
        const insights = await store.getOrganizationInsights(filters);
        res.json({ apiVersion: 'v1', ...insights });
      } catch (err) {
        sendDeveloperRouteError(res, err, 'Failed to retrieve organization insights.');
      }
    }
  );

  // Pull request reviews, differential analysis, & merge-readiness assessments (pull_requests:read)
  app.get(
    '/api/v1/pull-requests',
    requireExternalApiKey('pull_requests:read'),
    async (req: Request, res: Response) => {
      const store = requireStore(res);
      if (!store) return;

      try {
        const repoFullName =
          typeof req.query.repo === 'string'
            ? req.query.repo.trim()
            : typeof req.query.repoFullName === 'string'
            ? req.query.repoFullName.trim()
            : '';
        if (repoFullName && !VALID_REPO_FULL_NAME_RE.test(repoFullName)) {
          throw new DeveloperApiError(
            400,
            'INVALID_REPO_FILTER',
            'repo query parameter must use owner/repo format.'
          );
        }
        const pullNumber =
          req.query.pullNumber !== undefined && req.query.pullNumber !== ''
            ? parsePositiveIntParam(req.query.pullNumber, 'pullNumber')
            : undefined;
        const limit = parseLimitQuery(req.query.limit, 50);

        const pullRequests = await store.listPullRequestReviews({
          ...(repoFullName ? { repoFullName } : {}),
          ...(pullNumber !== undefined ? { pullNumber } : {}),
          limit,
        });
        res.json({ apiVersion: 'v1', pullRequests });
      } catch (err) {
        sendDeveloperRouteError(res, err, 'Failed to list pull request reviews.');
      }
    }
  );

  app.get(
    '/api/v1/pull-requests/:prReviewId',
    requireExternalApiKey('pull_requests:read'),
    async (req: Request, res: Response) => {
      const store = requireStore(res);
      if (!store) return;

      try {
        const prReviewId =
          typeof req.params.prReviewId === 'string' ? req.params.prReviewId.trim() : '';
        if (!VALID_ID_RE.test(prReviewId)) {
          throw new DeveloperApiError(400, 'INVALID_PR_REVIEW_ID', 'Invalid prReviewId format.');
        }
        const prReview = await store.getPullRequestReviewById(prReviewId);
        if (!prReview) {
          res.status(404).json({
            code: 'PR_REVIEW_NOT_FOUND',
            message: `Pull request review '${prReviewId}' was not found.`,
          });
          return;
        }
        res.json({ apiVersion: 'v1', pullRequestReview: prReview });
      } catch (err) {
        sendDeveloperRouteError(res, err, 'Failed to retrieve pull request review.');
      }
    }
  );

  app.get(
    '/api/v1/pull-requests/:prReviewId/differential',
    requireExternalApiKey('pull_requests:read'),
    async (req: Request, res: Response) => {
      const store = requireStore(res);
      if (!store) return;

      try {
        const prReviewId =
          typeof req.params.prReviewId === 'string' ? req.params.prReviewId.trim() : '';
        if (!VALID_ID_RE.test(prReviewId)) {
          throw new DeveloperApiError(400, 'INVALID_PR_REVIEW_ID', 'Invalid prReviewId format.');
        }
        const prReview = await store.getPullRequestReviewById(prReviewId);
        if (!prReview) {
          res.status(404).json({
            code: 'PR_REVIEW_NOT_FOUND',
            message: `Pull request review '${prReviewId}' was not found.`,
          });
          return;
        }
        res.json(buildPullRequestDifferentialResponse(prReview));
      } catch (err) {
        sendDeveloperRouteError(res, err, 'Failed to retrieve PR differential analysis.');
      }
    }
  );

  app.get(
    '/api/v1/pull-requests/:prReviewId/readiness',
    requireExternalApiKey('pull_requests:read'),
    async (req: Request, res: Response) => {
      const store = requireStore(res);
      if (!store) return;

      try {
        const prReviewId =
          typeof req.params.prReviewId === 'string' ? req.params.prReviewId.trim() : '';
        if (!VALID_ID_RE.test(prReviewId)) {
          throw new DeveloperApiError(400, 'INVALID_PR_REVIEW_ID', 'Invalid prReviewId format.');
        }
        const assessment = await store.getMergeReadinessByPrReviewId(prReviewId);
        if (!assessment) {
          res.status(404).json({
            code: 'PR_READINESS_NOT_FOUND',
            message: `No merge readiness assessment found for '${prReviewId}'.`,
          });
          return;
        }
        res.json({ apiVersion: 'v1', assessment });
      } catch (err) {
        sendDeveloperRouteError(res, err, 'Failed to retrieve PR merge readiness assessment.');
      }
    }
  );

  app.get(
    '/api/v1/repositories/:owner/:repo/pulls/:pullNumber/differential',
    requireExternalApiKey('pull_requests:read'),
    async (req: Request, res: Response) => {
      const store = requireStore(res);
      if (!store) return;

      try {
        const owner = typeof req.params.owner === 'string' ? req.params.owner.trim() : '';
        const repo = typeof req.params.repo === 'string' ? req.params.repo.trim() : '';
        if (!VALID_OWNER_REPO_RE.test(owner) || !VALID_OWNER_REPO_RE.test(repo)) {
          throw new DeveloperApiError(400, 'INVALID_REPOSITORY', 'Invalid owner or repository name.');
        }
        const pullNumber = parsePositiveIntParam(req.params.pullNumber, 'pullNumber');
        const requestedPrReviewId =
          typeof req.query.prReviewId === 'string' ? req.query.prReviewId.trim() : '';

        let prReview: PullRequestAnalyzeResponse | null = null;
        if (requestedPrReviewId) {
          if (!VALID_ID_RE.test(requestedPrReviewId)) {
            throw new DeveloperApiError(400, 'INVALID_PR_REVIEW_ID', 'Invalid prReviewId format.');
          }
          prReview = await store.getPullRequestReviewById(requestedPrReviewId);
          if (
            prReview &&
            (prReview.repoFullName.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ||
              prReview.pullNumber !== pullNumber)
          ) {
            prReview = null;
          }
        } else {
          const list = await store.listPullRequestReviews({
            repoFullName: `${owner}/${repo}`,
            pullNumber,
            limit: 1,
          });
          if (list.length > 0) {
            prReview = await store.getPullRequestReviewById(list[0].prReviewId);
          }
        }

        if (!prReview) {
          res.status(404).json({
            code: 'PR_REVIEW_NOT_FOUND',
            message: `No persisted PR analysis found for ${owner}/${repo} PR #${pullNumber}.`,
          });
          return;
        }

        res.json(buildPullRequestDifferentialResponse(prReview));
      } catch (err) {
        sendDeveloperRouteError(res, err, 'Failed to retrieve PR differential analysis.');
      }
    }
  );

  app.get(
    '/api/v1/repositories/:owner/:repo/pulls/:pullNumber/readiness',
    requireExternalApiKey('pull_requests:read'),
    async (req: Request, res: Response) => {
      const store = requireStore(res);
      if (!store) return;

      try {
        const owner = typeof req.params.owner === 'string' ? req.params.owner.trim() : '';
        const repo = typeof req.params.repo === 'string' ? req.params.repo.trim() : '';
        if (!VALID_OWNER_REPO_RE.test(owner) || !VALID_OWNER_REPO_RE.test(repo)) {
          throw new DeveloperApiError(400, 'INVALID_REPOSITORY', 'Invalid owner or repository name.');
        }
        const pullNumber = parsePositiveIntParam(req.params.pullNumber, 'pullNumber');
        const headSha = typeof req.query.headSha === 'string' ? req.query.headSha.trim() : '';
        if (headSha && !VALID_SHA_RE.test(headSha)) {
          throw new DeveloperApiError(400, 'INVALID_COMMIT_SHA', 'headSha must be a valid hex SHA.');
        }

        const assessments = await store.listMergeReadinessAssessments({
          repoFullName: `${owner}/${repo}`,
          pullNumber,
          ...(headSha ? { headSha } : {}),
          limit: parseLimitQuery(req.query.limit, 20),
        });

        res.json({
          apiVersion: 'v1',
          latest: assessments[0] ?? null,
          assessments,
        });
      } catch (err) {
        sendDeveloperRouteError(res, err, 'Failed to retrieve PR merge readiness assessments.');
      }
    }
  );
}
