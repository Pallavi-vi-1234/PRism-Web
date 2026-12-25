import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  explainFindingsWithGemini,
  GEMINI_MODEL,
  GeminiExplainerError,
  resolveGeminiTimeoutMs,
  validateExplainRequest,
} from './server/geminiExplainer';
import {
  ReviewHistoryQueryFilters,
  ReviewStore,
  ReviewStoreError,
} from './server/reviewStore';
import {
  getGitHubAuthConfig,
  registerGitHubAuthRoutes,
} from './server/githubAuth';
import { registerGitHubBrowseRoutes } from './server/githubClient';
import { registerDeveloperApiRoutes } from './server/developerApiRoutes';
import { registerOrganizationInsightsRoutes } from './server/organizationInsightsRoutes';
import { executePythonAnalysisBridge, resolveExternalFastApiUrl } from './server/pythonBridge';
import {
  buildProductionHealthPayload,
  collectProductionStartupWarnings,
  isAnalyzerScriptPresent,
} from './server/productionConfig';
import { dispatchWebhooksForStandaloneReview } from './server/webhookService';

const rootDir = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const MAX_CODE_BYTES = 200_000;
const VALID_LANGUAGES = new Set(['python', 'typescript', 'go', 'sql']);

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);

  app.use(express.json({ limit: '512kb' }));

  // Malformed JSON error handler
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof SyntaxError && 'body' in err) {
      res.status(400).json({
        code: 'INVALID_JSON',
        message: 'Malformed JSON request body.',
      });
      return;
    }
    next(err);
  });

  let reviewStore: ReviewStore | null = null;
  try {
    reviewStore = await ReviewStore.create({ env: process.env });
  } catch (err) {
    console.error(
      '[PRism DB init]',
      err instanceof Error ? err.message : 'Database initialization failed'
    );
  }

  const sendStoreError = (res: Response, err: unknown, fallbackMessage: string) => {
    if (err instanceof ReviewStoreError) {
      res.status(err.statusCode).json({
        code: err.code,
        message: err.message,
      });
      return;
    }
    res.status(500).json({
      code: 'DATABASE_ERROR',
      message: fallbackMessage,
    });
  };

  const externalFastApiUrl = resolveExternalFastApiUrl();
  const analyzerScriptReady = isAnalyzerScriptPresent(rootDir);

  const computeHealth = async () => {
    const ghConfig = getGitHubAuthConfig();
    return buildProductionHealthPayload({
      env: process.env,
      reviewStore,
      externalFastApiUrl,
      analyzerScriptReady,
      githubOAuthConfigured: ghConfig.configured,
      aiModel: GEMINI_MODEL,
      aiTimeoutMs: resolveGeminiTimeoutMs(),
    });
  };

  const sendHealthReadiness = async (_req: Request, res: Response) => {
    const health = await computeHealth();
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    res.status(health.ready ? 200 : 503).json(health);
  };

  const sendHealthLiveness = (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    res.status(200).json({
      status: 'ok',
      service: 'prism',
      cookieFreeApiReady: true,
      checkedAt: new Date().toISOString(),
    });
  };

  app.get('/api/v1/health', sendHealthReadiness);
  app.get('/api/v1/health/ready', sendHealthReadiness);
  app.get('/api/v1/health/live', sendHealthLiveness);
  app.get('/healthz', sendHealthLiveness);

  // Phase 1: GitHub App OAuth & Secure Session Endpoints
  registerGitHubAuthRoutes(app, reviewStore);

  // Phase 2: Read-Only Live GitHub Repository, Branch & Commit Browsing
  registerGitHubBrowseRoutes(app, reviewStore);

  // Phase 8: Secure Developer API Keys, Scoped External REST API & Signed Webhooks
  registerDeveloperApiRoutes(app, reviewStore);

  // Phase 7: Organization-Level Security & Code Quality Insights (Read-Only Database Aggregation)
  registerOrganizationInsightsRoutes(app, reviewStore);

  app.post('/api/v1/reviews/analyze', async (req: Request, res: Response) => {
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object') {
      res.status(400).json({
        code: 'INVALID_REQUEST',
        message: 'Expected a JSON object body.',
      });
      return;
    }

    const code = typeof body.code === 'string' ? body.code : '';
    const language = typeof body.language === 'string' ? body.language : 'python';
    const fileName =
      typeof body.file_name === 'string' && body.file_name.trim()
        ? body.file_name.trim().slice(0, 260)
        : 'untitled.py';

    if (!code.trim()) {
      res.status(400).json({
        code: 'EMPTY_INPUT',
        message: 'Code editor is empty. Enter Python code before analyzing.',
      });
      return;
    }

    if (Buffer.byteLength(code, 'utf-8') > MAX_CODE_BYTES) {
      res.status(413).json({
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Source code exceeds the 200 KB analysis limit.',
      });
      return;
    }

    if (!VALID_LANGUAGES.has(language)) {
      res.status(400).json({
        code: 'INVALID_LANGUAGE',
        message: `Unsupported language parameter '${language}'.`,
      });
      return;
    }

    const enabledRuleIds = Array.isArray(body.enabled_rule_ids)
      ? body.enabled_rule_ids.filter((id): id is string => typeof id === 'string')
      : undefined;

    const ruleSeverities =
      body.rule_severities && typeof body.rule_severities === 'object' && !Array.isArray(body.rule_severities)
        ? (body.rule_severities as Record<string, string>)
        : undefined;

    const result = await executePythonAnalysisBridge(
      {
        code,
        language,
        file_name: fileName,
        enabled_rule_ids: enabledRuleIds,
        rule_severities: ruleSeverities,
      },
      externalFastApiUrl
    );

    if (!result.ok) {
      res.status(result.statusCode).json({
        code: result.code,
        message: result.message,
        line: result.line,
        column: result.column,
      });
      return;
    }

    if (reviewStore) {
      try {
        const savedSummary = await reviewStore.saveAnalysisRun(result.data);
        void dispatchWebhooksForStandaloneReview({
          store: reviewStore,
          summary: savedSummary,
        }).catch(() => {
          // Non-fatal webhook dispatch failure
        });
      } catch (storeErr) {
        console.error(
          '[PRism DB saveAnalysisRun]',
          storeErr instanceof Error ? storeErr.message : 'Database write error'
        );
      }
    }

    res.json(result.data);
  });

  app.post('/api/v1/reviews/explain', async (req: Request, res: Response) => {
    const reqAbortController = new AbortController();
    const onResponseClose = () => {
      if (!res.writableEnded) {
        reqAbortController.abort(new Error('CLIENT_DISCONNECTED'));
      }
    };
    res.on('close', onResponseClose);

    try {
      const validated = validateExplainRequest(req.body);
      const explanationPayload = await explainFindingsWithGemini(validated, {
        signal: reqAbortController.signal,
      });
      let persisted = false;
      if (reviewStore && explanationPayload.analysisId) {
        try {
          const saveResult = await reviewStore.saveAiExplanations(
            explanationPayload.analysisId,
            explanationPayload.model,
            explanationPayload.generatedAt,
            explanationPayload.explanations
          );
          persisted = saveResult.persisted;
        } catch (storeErr) {
          console.error(
            '[PRism DB saveAiExplanations]',
            storeErr instanceof Error ? storeErr.message : 'Database write error'
          );
        }
      }
      if (res.writableEnded || res.destroyed) return;
      res.json({
        ...explanationPayload,
        persisted,
      });
    } catch (err) {
      if (res.writableEnded || res.destroyed) return;
      if (err instanceof GeminiExplainerError) {
        res.status(err.statusCode).json({
          code: err.code,
          message: err.message,
          model: err.model,
        });
        return;
      }
      res.status(500).json({
        code: 'EXPLAIN_BRIDGE_ERROR',
        message: 'Unexpected server error while generating AI finding explanations.',
        model: GEMINI_MODEL,
      });
    } finally {
      res.off('close', onResponseClose);
    }
  });

  app.get('/api/v1/reviews', async (req: Request, res: Response) => {
    if (!reviewStore) {
      res.status(503).json({
        code: 'DATABASE_UNAVAILABLE',
        message: 'Persistent review storage is unavailable.',
      });
      return;
    }

    try {
      const rawLimit = typeof req.query.limit === 'string' ? req.query.limit.trim() : '';
      let parsedLimit: number | undefined;
      if (rawLimit) {
        const n = Number(rawLimit);
        if (!Number.isInteger(n) || n < 1 || n > 200) {
          res.status(400).json({
            code: 'INVALID_LIMIT',
            message: 'limit must be an integer between 1 and 200.',
          });
          return;
        }
        parsedLimit = n;
      }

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
        limit: parsedLimit,
      };

      const reviews = await reviewStore.listReviews(filters);
      res.json({ reviews });
    } catch (err) {
      sendStoreError(res, err, 'Failed to query persistent review history.');
    }
  });

  app.get('/api/v1/reviews/compare', async (req: Request, res: Response) => {
    if (!reviewStore) {
      res.status(503).json({
        code: 'DATABASE_UNAVAILABLE',
        message: 'Persistent review storage is unavailable.',
      });
      return;
    }

    try {
      const baselineId = typeof req.query.baselineId === 'string' ? req.query.baselineId : '';
      const targetId = typeof req.query.targetId === 'string' ? req.query.targetId : '';
      const comparison = await reviewStore.compareReviews(baselineId, targetId);
      res.json(comparison);
    } catch (err) {
      sendStoreError(res, err, 'Failed to compare saved reviews.');
    }
  });

  app.get('/api/v1/reviews/:analysisId', async (req: Request, res: Response) => {
    if (!reviewStore) {
      res.status(503).json({
        code: 'DATABASE_UNAVAILABLE',
        message: 'Persistent review storage is unavailable.',
      });
      return;
    }

    try {
      const analysisId = typeof req.params.analysisId === 'string' ? req.params.analysisId : '';
      const detail = await reviewStore.getReviewById(analysisId);
      if (!detail) {
        res.status(404).json({
          code: 'REVIEW_NOT_FOUND',
          message: `Saved review '${analysisId}' was not found in persistent history.`,
        });
        return;
      }
      res.json(detail);
    } catch (err) {
      sendStoreError(res, err, 'Failed to load saved review.');
    }
  });

  // Ensure unknown /api/* requests always return structured JSON 404 rather than SPA HTML
  app.use('/api', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    res.status(404).json({
      code: 'API_ENDPOINT_NOT_FOUND',
      message: 'Requested PRism API endpoint was not found.',
    });
  });

  // Serve Vite dev middleware in development or static dist/ in production
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = resolve(rootDir, 'dist');
    if (existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('/{*splat}', (_req: Request, res: Response) => {
        res.sendFile(resolve(distDir, 'index.html'));
      });
    }
  }

  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    const dbLabel = reviewStore ? (reviewStore.backendType === 'postgres' ? 'PostgreSQL' : 'SQLite') : 'DB Unavailable';
    console.log(
      `PRism server listening on http://0.0.0.0:${PORT} (${externalFastApiUrl ? 'FastAPI Proxy' : 'Python 3.11 AST Engine'}, ${dbLabel})`
    );
    void computeHealth().then((health) => {
      const startupWarnings = collectProductionStartupWarnings(health, process.env);
      for (const warning of startupWarnings) {
        console.warn(`[PRism production config] ${warning}`);
      }
    });
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}; closing PRism server...`);
    httpServer.close(() => {
      void (async () => {
        try {
          await reviewStore?.close();
        } catch {
          // Ignore close errors during shutdown
        }
        process.exit(0);
      })();
    });
    setTimeout(() => {
      void (async () => {
        try {
          await reviewStore?.close();
        } catch {
          // Ignore close errors during forced exit
        }
        process.exit(0);
      })();
    }, 8_000).unref();
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

startServer();
