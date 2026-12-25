import {
  AiFindingExplanation,
  AnalysisRun,
  ApiKeyScope,
  CodeLanguage,
  CreatedDeveloperApiKeyResponse,
  CreatedDeveloperWebhookResponse,
  DeveloperApiKeySummary,
  DeveloperWebhookEndpoint,
  GitHubAuthStatus,
  GitHubBranchSummary,
  GitHubCommitSummary,
  GitHubFileSource,
  GitHubPaginationInfo,
  GitHubPullRequestFilesResult,
  GitHubPullRequestFilterState,
  GitHubPullRequestMetadata,
  GitHubRateLimitInfo,
  GitHubRepositorySummary,
  GitHubRepositoryTreeResult,
  GitHubSessionTransport,
  OrganizationInsightsData,
  OrganizationInsightsFilters,
  PullRequestAiSummaryOutcome,
  PullRequestAnalyzeResponse,
  PullRequestMergeReadinessAssessment,
  PullRequestReadinessAiOutcome,
  ReviewComparisonResult,
  RotatedWebhookSecretResponse,
  SavedReviewDetail,
  SavedReviewSummary,
  Severity,
  WebhookDeliveryRecord,
  WebhookDeliveryStatus,
  WebhookEventType,
} from '../types';

export interface AnalyzeCodeRequest {
  code: string;
  language: CodeLanguage;
  fileName: string;
  enabledRuleIds: string[];
  ruleSeverities: Record<string, Severity>;
}

export interface BackendHealth {
  status: 'ok' | 'offline';
  engine: string;
  fastapiRunning: boolean;
  mode: string;
  aiConfigured?: boolean;
  aiModel?: string;
  aiTimeoutMs?: number;
  persistenceReady?: boolean;
  storage?: 'PostgreSQL' | 'SQLite' | 'unavailable';
  databaseReachable?: boolean;
  storageMode?: string;
  ephemeralStorageWarning?: boolean;
  githubOAuthConfigured?: boolean;
}

export type AnalyzeCodeResult =
  | {
      ok: true;
      data: AnalysisRun;
    }
  | {
      ok: false;
      code:
        | 'EMPTY_INPUT'
        | 'SYNTAX_ERROR'
        | 'UNSUPPORTED_LANGUAGE'
        | 'PAYLOAD_TOO_LARGE'
        | 'ANALYSIS_TIMEOUT'
        | 'BACKEND_NOT_CONNECTED'
        | 'REQUEST_FAILED';
      message: string;
      endpoint: string;
      line?: number;
      column?: number;
    };

export type ExplainFindingsResult =
  | {
      ok: true;
      model: string;
      generatedAt: string;
      byFindingId: Record<string, AiFindingExplanation>;
      missingFindingIds: string[];
    }
  | {
      ok: false;
      code: string;
      message: string;
      model?: string;
    };

function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== 'undefined' &&
      err instanceof DOMException &&
      err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError') ||
    (typeof err === 'object' &&
      err !== null &&
      'name' in err &&
      (err as { name?: unknown }).name === 'AbortError')
  );
}

export function getApiEndpoints() {
  return {
    healthEndpoint: '/api/v1/health',
    analyzeEndpoint: '/api/v1/reviews/analyze',
    explainEndpoint: '/api/v1/reviews/explain',
    reviewsEndpoint: '/api/v1/reviews',
    compareReviewsEndpoint: '/api/v1/reviews/compare',
    githubAuthStatusEndpoint: '/api/v1/github/auth/status',
    githubAuthUrlEndpoint: '/api/v1/github/auth/url',
    githubCookieProbeEndpoint: '/api/v1/github/auth/cookie-probe',
    githubSessionEndpoint: '/api/v1/github/auth/session',
    githubLogoutEndpoint: '/api/v1/github/auth/logout',
    githubRepositoriesEndpoint: '/api/v1/github/repositories',
    insightsOrganizationEndpoint: '/api/v1/insights/organization',
    developerKeysEndpoint: '/api/v1/developer/keys',
    developerWebhooksEndpoint: '/api/v1/developer/webhooks',
    developerWebhookDeliveriesEndpoint: '/api/v1/developer/webhooks/deliveries',
  };
}


export async function fetchBackendHealth(): Promise<BackendHealth> {
  const { healthEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);

  try {
    const res = await fetch(healthEndpoint, { signal: controller.signal });

    if (!res.ok) {
      return {
        status: 'offline',
        engine: 'Backend Not Connected',
        fastapiRunning: false,
        mode: 'offline',
        aiConfigured: false,
        persistenceReady: false,
        storage: 'unavailable',
        databaseReachable: false,
        storageMode: 'unavailable',
        ephemeralStorageWarning: false,
        githubOAuthConfigured: false,
      };
    }

    const data = (await res.json()) as Partial<BackendHealth>;

    return {
      status: data.status === 'ok' ? 'ok' : 'offline',
      engine: data.engine || 'Python 3.11 AST Engine',
      fastapiRunning: Boolean(data.fastapiRunning),
      mode: data.mode || 'python3-subprocess-bridge',
      aiConfigured: Boolean(data.aiConfigured),
      aiModel: data.aiModel || 'gemini-3.1-flash-lite',
      aiTimeoutMs:
        typeof data.aiTimeoutMs === 'number' && Number.isFinite(data.aiTimeoutMs)
          ? data.aiTimeoutMs
          : undefined,
      persistenceReady: Boolean(data.persistenceReady),
      storage: data.storage || 'unavailable',
      databaseReachable: Boolean(data.databaseReachable),
      storageMode: data.storageMode,
      ephemeralStorageWarning: Boolean(data.ephemeralStorageWarning),
      githubOAuthConfigured: Boolean(data.githubOAuthConfigured),
    };
  } catch {
    return {
      status: 'offline',
      engine: 'Backend Not Connected',
      fastapiRunning: false,
      mode: 'offline',
      aiConfigured: false,
      persistenceReady: false,
      storage: 'unavailable',
      databaseReachable: false,
      storageMode: 'unavailable',
      ephemeralStorageWarning: false,
      githubOAuthConfigured: false,
    };
  } finally {
    clearTimeout(timer);
  }
}


export async function analyzeCodeWithBackend(
  payload: AnalyzeCodeRequest
): Promise<AnalyzeCodeResult> {
  const { analyzeEndpoint } = getApiEndpoints();

  if (!payload.code.trim()) {
    return {
      ok: false,
      code: 'EMPTY_INPUT',
      message:
        'Code editor is empty. Enter Python source code or click "Load Demo Python" before analyzing.',
      endpoint: analyzeEndpoint,
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    const response = await fetch(analyzeEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        code: payload.code,
        language: payload.language,
        file_name: payload.fileName,
        enabled_rule_ids: payload.enabledRuleIds,
        rule_severities: payload.ruleSeverities,
      }),
      signal: controller.signal,
    });

    const body = (await response.json().catch(() => null)) as
      | (AnalysisRun & { code?: string; message?: string; detail?: { code?: string; message?: string; line?: number; column?: number }; line?: number; column?: number })
      | null;

    if (!response.ok) {
      const detail = body?.detail;
      const errCode = (detail?.code || body?.code || 'REQUEST_FAILED') as AnalyzeCodeResult extends {
        ok: false;
        code: infer C;
      }
        ? C
        : never;
      const errMessage =
        detail?.message ||
        body?.message ||
        `Analysis endpoint returned HTTP ${response.status}.`;
      return {
        ok: false,
        code: errCode,
        message: errMessage,
        endpoint: analyzeEndpoint,
        line: detail?.line ?? body?.line,
        column: detail?.column ?? body?.column,
      };
    }

    if (!body) {
      return {
        ok: false,
        code: 'REQUEST_FAILED',
        message: 'Empty response received from analysis backend.',
        endpoint: analyzeEndpoint,
      };
    }

    return { ok: true, data: body };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message:
        'Backend Not Connected. Unable to reach /api/v1/reviews/analyze.',
      endpoint: analyzeEndpoint,
    };
  } finally {
    clearTimeout(timeout);
  }
}

const CLIENT_EXPLAIN_TIMEOUT_MS = 95_000;
const inFlightExplainMap = new Map<string, Promise<ExplainFindingsResult>>();

export async function explainFindingsWithGemini(
  analysis: AnalysisRun
): Promise<ExplainFindingsResult> {
  if (analysis.findings.length === 0) {
    return {
      ok: false,
      code: 'EMPTY_FINDINGS',
      message: 'No AST findings exist in this analysis run to explain.',
    };
  }

  const dedupeKey = `${analysis.id}:${analysis.findings.map((f) => f.id).join(',')}`;
  const existingRequest = inFlightExplainMap.get(dedupeKey);
  if (existingRequest) {
    return existingRequest;
  }

  const requestPromise = (async (): Promise<ExplainFindingsResult> => {
    const { explainEndpoint } = getApiEndpoints();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), CLIENT_EXPLAIN_TIMEOUT_MS);

    try {
      const response = await fetch(explainEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          analysisId: analysis.id,
          fileName: analysis.fileName,
          language: analysis.language,
          code: analysis.code,
          findings: analysis.findings,
        }),
        signal: controller.signal,
      });

      const body = (await response.json().catch(() => null)) as
        | {
            model?: string;
            generatedAt?: string;
            explanations?: AiFindingExplanation[];
            missingFindingIds?: string[];
            code?: string;
            message?: string;
          }
        | null;

      if (!response.ok) {
        return {
          ok: false,
          code: body?.code || 'EXPLAIN_REQUEST_FAILED',
          message:
            body?.message || `AI explanation endpoint returned HTTP ${response.status}.`,
          model: body?.model,
        };
      }

      if (!body || !Array.isArray(body.explanations)) {
        return {
          ok: false,
          code: 'GEMINI_INVALID_RESPONSE',
          message: 'AI explanation endpoint returned an unexpected payload format.',
          model: body?.model,
        };
      }

      // Defensive client-side reconciliation: accept explanations ONLY for existing AST finding IDs
      const validFindingIds = new Set(analysis.findings.map((f) => f.id));
      const byFindingId: Record<string, AiFindingExplanation> = {};
      for (const item of body.explanations) {
        if (
          item &&
          typeof item.findingId === 'string' &&
          validFindingIds.has(item.findingId) &&
          typeof item.simpleExplanation === 'string' &&
          typeof item.whyItMatters === 'string' &&
          typeof item.remediationApproach === 'string'
        ) {
          byFindingId[item.findingId] = item;
        }
      }

      const missingFindingIds = analysis.findings
        .map((f) => f.id)
        .filter((id) => !byFindingId[id]);

      return {
        ok: true,
        model: body.model || 'gemini-3.1-flash-lite',
        generatedAt: body.generatedAt || new Date().toISOString(),
        byFindingId,
        missingFindingIds,
      };
    } catch (err) {
      if (isAbortError(err)) {
        return {
          ok: false,
          code: 'GEMINI_TIMEOUT',
          model: 'gemini-3.1-flash-lite',
          message: `AI explanation request timed out after ${CLIENT_EXPLAIN_TIMEOUT_MS}ms waiting for the PRism backend (model=gemini-3.1-flash-lite).`,
        };
      }
      return {
        ok: false,
        code: 'BACKEND_NOT_CONNECTED',
        message: 'Unable to reach /api/v1/reviews/explain on the PRism backend.',
      };
    } finally {
      clearTimeout(timeout);
    }
  })().finally(() => {
    inFlightExplainMap.delete(dedupeKey);
  });

  inFlightExplainMap.set(dedupeKey, requestPromise);
  return requestPromise;
}

export interface ReviewHistoryFilters {
  q?: string;
  fileName?: string;
  dateFrom?: string;
  dateTo?: string;
  severity?: Severity | 'all';
  language?: CodeLanguage | 'all';
  status?: 'blocked' | 'changes-requested' | 'passed' | 'all';
  limit?: number;
}

export type FetchReviewHistoryResult =
  | { ok: true; reviews: SavedReviewSummary[] }
  | { ok: false; code: string; message: string };

export async function fetchReviewHistory(
  filters: ReviewHistoryFilters = {}
): Promise<FetchReviewHistoryResult> {
  const { reviewsEndpoint } = getApiEndpoints();
  const params = new URLSearchParams();
  if (filters.q?.trim()) params.set('q', filters.q.trim());
  if (filters.fileName?.trim()) params.set('fileName', filters.fileName.trim());
  if (filters.dateFrom?.trim()) params.set('dateFrom', filters.dateFrom.trim());
  if (filters.dateTo?.trim()) params.set('dateTo', filters.dateTo.trim());
  if (filters.severity && filters.severity !== 'all') params.set('severity', filters.severity);
  if (filters.language && filters.language !== 'all') params.set('language', filters.language);
  if (filters.status && filters.status !== 'all') params.set('status', filters.status);
  if (filters.limit) params.set('limit', String(filters.limit));

  const queryStr = params.toString();
  const url = queryStr ? `${reviewsEndpoint}?${queryStr}` : reviewsEndpoint;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url, { signal: controller.signal });
    const body = (await res.json().catch(() => null)) as
      | { reviews?: SavedReviewSummary[]; code?: string; message?: string }
      | null;

    if (!res.ok) {
      return {
        ok: false,
        code: body?.code || 'HISTORY_FETCH_FAILED',
        message: body?.message || `Failed to load persistent reviews (HTTP ${res.status}).`,
      };
    }

    return {
      ok: true,
      reviews: Array.isArray(body?.reviews) ? body.reviews : [],
    };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach /api/v1/reviews on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export type FetchSavedReviewResult =
  | { ok: true; detail: SavedReviewDetail }
  | { ok: false; code: string; message: string };

export async function fetchSavedReview(analysisId: string): Promise<FetchSavedReviewResult> {
  const { reviewsEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${reviewsEndpoint}/${encodeURIComponent(analysisId)}`, {
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | (SavedReviewDetail & { code?: string; message?: string })
      | null;

    if (!res.ok || !body || !body.analysisRun) {
      return {
        ok: false,
        code: body?.code || 'REVIEW_LOAD_FAILED',
        message: body?.message || `Failed to reopen saved review (HTTP ${res.status}).`,
      };
    }

    return { ok: true, detail: body };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to load saved review from PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export type CompareReviewsApiResult =
  | { ok: true; comparison: ReviewComparisonResult }
  | { ok: false; code: string; message: string };

export async function compareReviewsWithBackend(
  baselineId: string,
  targetId: string
): Promise<CompareReviewsApiResult> {
  const { compareReviewsEndpoint } = getApiEndpoints();
  const params = new URLSearchParams({
    baselineId,
    targetId,
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${compareReviewsEndpoint}?${params.toString()}`, {
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | (ReviewComparisonResult & { code?: string; message?: string })
      | null;

    if (!res.ok || !body || !body.summary) {
      return {
        ok: false,
        code: body?.code || 'COMPARE_FAILED',
        message: body?.message || `Failed to compare saved reviews (HTTP ${res.status}).`,
      };
    }

    return { ok: true, comparison: body };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to compare reviews on PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

function buildGitHubSessionHeaders(
  fallbackSessionToken?: string | null
): Record<string, string> {
  if (!fallbackSessionToken) return {};
  return {
    'X-PRism-GitHub-Session': fallbackSessionToken,
  };
}

export type FetchGitHubAuthStatusResult =
  | { ok: true; status: GitHubAuthStatus }
  | { ok: false; code: string; message: string };

export async function fetchGitHubAuthStatus(
  fallbackSessionToken?: string | null
): Promise<FetchGitHubAuthStatusResult> {
  const { githubAuthStatusEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(githubAuthStatusEndpoint, {
      method: 'GET',
      credentials: 'include',
      headers: buildGitHubSessionHeaders(fallbackSessionToken),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | (GitHubAuthStatus & { code?: string; message?: string })
      | null;

    if (!res.ok || !body || typeof body.configured !== 'boolean') {
      return {
        ok: false,
        code: body?.code || 'GITHUB_STATUS_FAILED',
        message:
          body?.message || `Failed to read GitHub auth status (HTTP ${res.status}).`,
      };
    }

    return { ok: true, status: body };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach /api/v1/github/auth/status on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export type ProbeGitHubCookiesResult =
  | { ok: true; cookieSupported: boolean }
  | { ok: false; code: string; message: string };

export async function probeGitHubCookies(): Promise<ProbeGitHubCookiesResult> {
  const { githubCookieProbeEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const setRes = await fetch(githubCookieProbeEndpoint, {
      method: 'POST',
      credentials: 'include',
      signal: controller.signal,
    });
    if (!setRes.ok) {
      return {
        ok: false,
        code: 'COOKIE_PROBE_SET_FAILED',
        message: `Cookie probe initialization returned HTTP ${setRes.status}.`,
      };
    }

    const checkRes = await fetch(githubCookieProbeEndpoint, {
      method: 'GET',
      credentials: 'include',
      signal: controller.signal,
    });
    const body = (await checkRes.json().catch(() => null)) as
      | { cookieSupported?: boolean; code?: string; message?: string }
      | null;

    if (!checkRes.ok || !body) {
      return {
        ok: false,
        code: body?.code || 'COOKIE_PROBE_CHECK_FAILED',
        message: body?.message || `Cookie probe verification returned HTTP ${checkRes.status}.`,
      };
    }

    return { ok: true, cookieSupported: Boolean(body.cookieSupported) };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to test iframe cookie support with PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export type FetchGitHubAuthUrlResult =
  | {
      ok: true;
      authorizeUrl: string;
      redirectUri: string;
      openerOrigin: string;
      expiresAtMs: number;
      flowId: string;
    }
  | { ok: false; code: string; message: string };

export async function fetchGitHubAuthUrl(
  origin: string
): Promise<FetchGitHubAuthUrlResult> {
  const { githubAuthUrlEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const params = new URLSearchParams({ origin });
    const res = await fetch(`${githubAuthUrlEndpoint}?${params.toString()}`, {
      method: 'GET',
      credentials: 'include',
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | {
          authorizeUrl?: string;
          redirectUri?: string;
          openerOrigin?: string;
          expiresAtMs?: number;
          flowId?: string;
          code?: string;
          message?: string;
        }
      | null;

    if (!res.ok || !body?.authorizeUrl) {
      return {
        ok: false,
        code: body?.code || 'GITHUB_AUTH_URL_FAILED',
        message:
          body?.message ||
          `Unable to initialize GitHub App authorization (HTTP ${res.status}).`,
      };
    }

    return {
      ok: true,
      authorizeUrl: body.authorizeUrl,
      redirectUri: body.redirectUri || '',
      openerOrigin: body.openerOrigin || origin,
      expiresAtMs: body.expiresAtMs || 0,
      flowId: body.flowId || '',
    };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach /api/v1/github/auth/url on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export type CompleteGitHubAuthHandoffResult =
  | {
      ok: true;
      sessionTransport: GitHubSessionTransport;
      fallbackSessionToken?: string;
    }
  | { ok: false; code: string; message: string };

export async function completeGitHubAuthHandoff(params: {
  handoffCode?: string;
  flowId?: string;
  cookieSupported: boolean;
  origin: string;
}): Promise<CompleteGitHubAuthHandoffResult> {
  const { githubSessionEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(githubSessionEndpoint, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        ...(params.handoffCode ? { handoffCode: params.handoffCode } : {}),
        ...(params.flowId ? { flowId: params.flowId } : {}),
        cookieSupported: params.cookieSupported,
        origin: params.origin,
      }),
      signal: controller.signal,
    });

    const body = (await res.json().catch(() => null)) as
      | {
          authenticated?: boolean;
          sessionTransport?: GitHubSessionTransport;
          fallbackSessionToken?: string;
          code?: string;
          message?: string;
        }
      | null;

    if (!res.ok || !body?.authenticated) {
      return {
        ok: false,
        code: body?.code || 'GITHUB_SESSION_FINALIZE_FAILED',
        message:
          body?.message || `Failed to finalize GitHub session (HTTP ${res.status}).`,
      };
    }

    return {
      ok: true,
      sessionTransport: body.sessionTransport || 'http-only-cookie',
      ...(body.fallbackSessionToken ? { fallbackSessionToken: body.fallbackSessionToken } : {}),
    };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to finalize GitHub session with PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function logoutGitHubSession(
  fallbackSessionToken?: string | null
): Promise<{ ok: boolean; message?: string }> {
  const { githubLogoutEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(githubLogoutEndpoint, {
      method: 'POST',
      credentials: 'include',
      headers: buildGitHubSessionHeaders(fallbackSessionToken),
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        ok: false,
        message: `Disconnect request returned HTTP ${res.status}.`,
      };
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      message: 'Unable to reach /api/v1/github/auth/logout on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export type FetchGitHubRepositoriesResult =
  | {
      ok: true;
      repositories: GitHubRepositorySummary[];
      pagination: GitHubPaginationInfo;
      rateLimit: GitHubRateLimitInfo;
      filteredByQuery: boolean;
    }
  | {
      ok: false;
      code: string;
      message: string;
      status?: number;
      rateLimitResetAt?: string | null;
    };

export async function fetchGitHubRepositories(
  opts: {
    page?: number;
    perPage?: number;
    q?: string;
    fallbackSessionToken?: string | null;
    signal?: AbortSignal;
  } = {}
): Promise<FetchGitHubRepositoriesResult> {
  const { githubRepositoriesEndpoint } = getApiEndpoints();
  const params = new URLSearchParams();
  if (opts.page) params.set('page', String(opts.page));
  if (opts.perPage) params.set('perPage', String(opts.perPage));
  if (opts.q?.trim()) params.set('q', opts.q.trim());

  const query = params.toString();
  const url = query ? `${githubRepositoriesEndpoint}?${query}` : githubRepositoriesEndpoint;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: buildGitHubSessionHeaders(opts.fallbackSessionToken),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | {
          repositories?: GitHubRepositorySummary[];
          pagination?: GitHubPaginationInfo;
          rateLimit?: GitHubRateLimitInfo;
          filteredByQuery?: boolean;
          code?: string;
          message?: string;
          rateLimitResetAt?: string | null;
        }
      | null;

    if (!res.ok || !body || !Array.isArray(body.repositories) || !body.pagination) {
      return {
        ok: false,
        code: body?.code || 'GITHUB_REPOS_FETCH_FAILED',
        message:
          body?.message || `Failed to load GitHub repositories (HTTP ${res.status}).`,
        status: res.status,
        rateLimitResetAt: body?.rateLimitResetAt ?? null,
      };
    }

    return {
      ok: true,
      repositories: body.repositories,
      pagination: body.pagination,
      rateLimit: body.rateLimit ?? { remaining: null, resetAt: null },
      filteredByQuery: Boolean(body.filteredByQuery),
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return {
        ok: false,
        code: opts.signal?.aborted ? 'REQUEST_ABORTED' : 'GITHUB_API_TIMEOUT',
        message: opts.signal?.aborted
          ? 'Repository request superseded.'
          : 'GitHub repository request timed out. Please retry.',
      };
    }
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach /api/v1/github/repositories on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export type FetchGitHubBranchesResult =
  | {
      ok: true;
      branches: GitHubBranchSummary[];
      pagination: GitHubPaginationInfo;
      rateLimit: GitHubRateLimitInfo;
    }
  | {
      ok: false;
      code: string;
      message: string;
      status?: number;
      rateLimitResetAt?: string | null;
    };

export async function fetchGitHubBranches(opts: {
  owner: string;
  repo: string;
  page?: number;
  perPage?: number;
  fallbackSessionToken?: string | null;
  signal?: AbortSignal;
}): Promise<FetchGitHubBranchesResult> {
  const { githubRepositoriesEndpoint } = getApiEndpoints();
  const params = new URLSearchParams();
  if (opts.page) params.set('page', String(opts.page));
  if (opts.perPage) params.set('perPage', String(opts.perPage));

  const query = params.toString();
  const baseUrl = `${githubRepositoriesEndpoint}/${encodeURIComponent(
    opts.owner
  )}/${encodeURIComponent(opts.repo)}/branches`;
  const url = query ? `${baseUrl}?${query}` : baseUrl;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: buildGitHubSessionHeaders(opts.fallbackSessionToken),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | {
          branches?: GitHubBranchSummary[];
          pagination?: GitHubPaginationInfo;
          rateLimit?: GitHubRateLimitInfo;
          code?: string;
          message?: string;
          rateLimitResetAt?: string | null;
        }
      | null;

    if (!res.ok || !body || !Array.isArray(body.branches) || !body.pagination) {
      return {
        ok: false,
        code: body?.code || 'GITHUB_BRANCHES_FETCH_FAILED',
        message:
          body?.message || `Failed to load branches for ${opts.owner}/${opts.repo} (HTTP ${res.status}).`,
        status: res.status,
        rateLimitResetAt: body?.rateLimitResetAt ?? null,
      };
    }

    return {
      ok: true,
      branches: body.branches,
      pagination: body.pagination,
      rateLimit: body.rateLimit ?? { remaining: null, resetAt: null },
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return {
        ok: false,
        code: opts.signal?.aborted ? 'REQUEST_ABORTED' : 'GITHUB_API_TIMEOUT',
        message: opts.signal?.aborted
          ? 'Branch request superseded.'
          : 'GitHub branch request timed out. Please retry.',
      };
    }
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach GitHub branches endpoint on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export type FetchGitHubCommitsResult =
  | {
      ok: true;
      branch: string;
      commits: GitHubCommitSummary[];
      pagination: GitHubPaginationInfo;
      rateLimit: GitHubRateLimitInfo;
    }
  | {
      ok: false;
      code: string;
      message: string;
      status?: number;
      rateLimitResetAt?: string | null;
    };

export async function fetchGitHubCommits(opts: {
  owner: string;
  repo: string;
  branch: string;
  page?: number;
  perPage?: number;
  fallbackSessionToken?: string | null;
  signal?: AbortSignal;
}): Promise<FetchGitHubCommitsResult> {
  const { githubRepositoriesEndpoint } = getApiEndpoints();
  const params = new URLSearchParams({
    branch: opts.branch,
  });
  if (opts.page) params.set('page', String(opts.page));
  if (opts.perPage) params.set('perPage', String(opts.perPage));

  const url = `${githubRepositoriesEndpoint}/${encodeURIComponent(
    opts.owner
  )}/${encodeURIComponent(opts.repo)}/commits?${params.toString()}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: buildGitHubSessionHeaders(opts.fallbackSessionToken),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | {
          branch?: string;
          commits?: GitHubCommitSummary[];
          pagination?: GitHubPaginationInfo;
          rateLimit?: GitHubRateLimitInfo;
          code?: string;
          message?: string;
          rateLimitResetAt?: string | null;
        }
      | null;

    if (!res.ok || !body || !Array.isArray(body.commits) || !body.pagination) {
      return {
        ok: false,
        code: body?.code || 'GITHUB_COMMITS_FETCH_FAILED',
        message:
          body?.message ||
          `Failed to load commits for ${opts.owner}/${opts.repo}@${opts.branch} (HTTP ${res.status}).`,
        status: res.status,
        rateLimitResetAt: body?.rateLimitResetAt ?? null,
      };
    }

    return {
      ok: true,
      branch: body.branch || opts.branch,
      commits: body.commits,
      pagination: body.pagination,
      rateLimit: body.rateLimit ?? { remaining: null, resetAt: null },
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return {
        ok: false,
        code: opts.signal?.aborted ? 'REQUEST_ABORTED' : 'GITHUB_API_TIMEOUT',
        message: opts.signal?.aborted
          ? 'Commits request superseded.'
          : 'GitHub commits request timed out. Please retry.',
      };
    }
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach GitHub commits endpoint on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export type FetchGitHubRepositoryTreeResult =
  | {
      ok: true;
      tree: GitHubRepositoryTreeResult;
    }
  | {
      ok: false;
      code: string;
      message: string;
      status?: number;
      rateLimitResetAt?: string | null;
    };

export async function fetchGitHubRepositoryTree(opts: {
  owner: string;
  repo: string;
  commitSha: string;
  treeSha?: string;
  recursive?: boolean;
  fallbackSessionToken?: string | null;
  signal?: AbortSignal;
}): Promise<FetchGitHubRepositoryTreeResult> {
  const { githubRepositoriesEndpoint } = getApiEndpoints();
  const params = new URLSearchParams({
    commitSha: opts.commitSha,
  });
  if (opts.treeSha) params.set('treeSha', opts.treeSha);
  if (opts.recursive === false) params.set('recursive', 'false');

  const url = `${githubRepositoriesEndpoint}/${encodeURIComponent(
    opts.owner
  )}/${encodeURIComponent(opts.repo)}/tree?${params.toString()}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: buildGitHubSessionHeaders(opts.fallbackSessionToken),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | (GitHubRepositoryTreeResult & {
          code?: string;
          message?: string;
          rateLimitResetAt?: string | null;
        })
      | null;

    if (!res.ok || !body || !Array.isArray(body.entries)) {
      return {
        ok: false,
        code: body?.code || 'GITHUB_TREE_FETCH_FAILED',
        message:
          body?.message ||
          `Failed to load repository file tree for ${opts.owner}/${opts.repo} (HTTP ${res.status}).`,
        status: res.status,
        rateLimitResetAt: body?.rateLimitResetAt ?? null,
      };
    }

    return { ok: true, tree: body };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return {
        ok: false,
        code: opts.signal?.aborted ? 'REQUEST_ABORTED' : 'GITHUB_API_TIMEOUT',
        message: opts.signal?.aborted
          ? 'Tree request superseded.'
          : 'GitHub file tree request timed out. Please retry.',
      };
    }
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach GitHub tree endpoint on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export type FetchGitHubFileSourceResult =
  | {
      ok: true;
      file: GitHubFileSource;
    }
  | {
      ok: false;
      code: string;
      message: string;
      status?: number;
      rateLimitResetAt?: string | null;
    };

export async function fetchGitHubFileSource(opts: {
  owner: string;
  repo: string;
  commitSha: string;
  path: string;
  branch?: string;
  fallbackSessionToken?: string | null;
  signal?: AbortSignal;
}): Promise<FetchGitHubFileSourceResult> {
  const { githubRepositoriesEndpoint } = getApiEndpoints();
  const params = new URLSearchParams({
    commitSha: opts.commitSha,
    path: opts.path,
  });
  if (opts.branch) params.set('branch', opts.branch);

  const url = `${githubRepositoriesEndpoint}/${encodeURIComponent(
    opts.owner
  )}/${encodeURIComponent(opts.repo)}/file?${params.toString()}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: buildGitHubSessionHeaders(opts.fallbackSessionToken),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | (GitHubFileSource & {
          code?: string;
          message?: string;
          rateLimitResetAt?: string | null;
        })
      | null;

    if (!res.ok || !body || typeof body.content !== 'string') {
      return {
        ok: false,
        code: body?.code || 'GITHUB_FILE_FETCH_FAILED',
        message:
          body?.message || `Failed to load file '${opts.path}' (HTTP ${res.status}).`,
        status: res.status,
        rateLimitResetAt: body?.rateLimitResetAt ?? null,
      };
    }

    return { ok: true, file: body };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return {
        ok: false,
        code: opts.signal?.aborted ? 'REQUEST_ABORTED' : 'GITHUB_API_TIMEOUT',
        message: opts.signal?.aborted
          ? 'File source request superseded.'
          : 'GitHub file request timed out. Please retry.',
      };
    }
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach GitHub file endpoint on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export type AnalyzeGitHubFileResult =
  | {
      ok: true;
      data: AnalysisRun;
    }
  | {
      ok: false;
      code: string;
      message: string;
      status?: number;
      line?: number;
      column?: number;
      rateLimitResetAt?: string | null;
    };

export async function analyzeGitHubFile(opts: {
  owner: string;
  repo: string;
  commitSha: string;
  path: string;
  branch?: string;
  enabledRuleIds: string[];
  ruleSeverities: Record<string, Severity>;
  fallbackSessionToken?: string | null;
}): Promise<AnalyzeGitHubFileResult> {
  const { githubRepositoriesEndpoint } = getApiEndpoints();
  const url = `${githubRepositoriesEndpoint}/${encodeURIComponent(
    opts.owner
  )}/${encodeURIComponent(opts.repo)}/analyze`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);

  try {
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...buildGitHubSessionHeaders(opts.fallbackSessionToken),
      },
      body: JSON.stringify({
        commitSha: opts.commitSha,
        path: opts.path,
        ...(opts.branch ? { branch: opts.branch } : {}),
        enabled_rule_ids: opts.enabledRuleIds,
        rule_severities: opts.ruleSeverities,
      }),
      signal: controller.signal,
    });

    const body = (await res.json().catch(() => null)) as
      | (AnalysisRun & {
          code?: string;
          message?: string;
          line?: number;
          column?: number;
          rateLimitResetAt?: string | null;
        })
      | null;

    if (!res.ok || !body || !Array.isArray(body.findings)) {
      return {
        ok: false,
        code: body?.code || 'GITHUB_ANALYZE_FAILED',
        message:
          body?.message ||
          `Failed to analyze '${opts.path}' at commit ${opts.commitSha.slice(0, 7)} (HTTP ${res.status}).`,
        status: res.status,
        line: body?.line,
        column: body?.column,
        rateLimitResetAt: body?.rateLimitResetAt ?? null,
      };
    }

    return { ok: true, data: body };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return {
        ok: false,
        code: 'ANALYSIS_TIMEOUT',
        message: 'GitHub file AST analysis request timed out. Please retry.',
      };
    }
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach GitHub file analyzer endpoint on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}


export type FetchGitHubPullRequestsResult =
  | {
      ok: true;
      owner: string;
      repo: string;
      repoFullName: string;
      state: GitHubPullRequestFilterState;
      pullRequests: GitHubPullRequestMetadata[];
      pagination: GitHubPaginationInfo;
      rateLimit: GitHubRateLimitInfo;
    }
  | {
      ok: false;
      code: string;
      message: string;
      status?: number;
      rateLimitResetAt?: string | null;
    };

export async function fetchGitHubPullRequests(opts: {
  owner: string;
  repo: string;
  state?: GitHubPullRequestFilterState;
  page?: number;
  perPage?: number;
  fallbackSessionToken?: string | null;
  signal?: AbortSignal;
}): Promise<FetchGitHubPullRequestsResult> {
  const { githubRepositoriesEndpoint } = getApiEndpoints();
  const params = new URLSearchParams();
  if (opts.state) params.set('state', opts.state);
  if (opts.page) params.set('page', String(opts.page));
  if (opts.perPage) params.set('perPage', String(opts.perPage));

  const query = params.toString();
  const baseUrl = `${githubRepositoriesEndpoint}/${encodeURIComponent(
    opts.owner
  )}/${encodeURIComponent(opts.repo)}/pulls`;
  const url = query ? `${baseUrl}?${query}` : baseUrl;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: buildGitHubSessionHeaders(opts.fallbackSessionToken),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | {
          owner?: string;
          repo?: string;
          repoFullName?: string;
          state?: GitHubPullRequestFilterState;
          pullRequests?: GitHubPullRequestMetadata[];
          pagination?: GitHubPaginationInfo;
          rateLimit?: GitHubRateLimitInfo;
          code?: string;
          message?: string;
          rateLimitResetAt?: string | null;
        }
      | null;

    if (!res.ok || !body || !Array.isArray(body.pullRequests) || !body.pagination) {
      return {
        ok: false,
        code: body?.code || 'GITHUB_PULL_REQUESTS_FETCH_FAILED',
        message:
          body?.message ||
          `Failed to load pull requests for ${opts.owner}/${opts.repo} (HTTP ${res.status}).`,
        status: res.status,
        rateLimitResetAt: body?.rateLimitResetAt ?? null,
      };
    }

    return {
      ok: true,
      owner: body.owner || opts.owner,
      repo: body.repo || opts.repo,
      repoFullName: body.repoFullName || `${opts.owner}/${opts.repo}`,
      state: body.state || opts.state || 'open',
      pullRequests: body.pullRequests,
      pagination: body.pagination,
      rateLimit: body.rateLimit ?? { remaining: null, resetAt: null },
    };
  } catch (err) {
    if (isAbortError(err)) {
      return {
        ok: false,
        code: opts.signal?.aborted ? 'REQUEST_ABORTED' : 'GITHUB_API_TIMEOUT',
        message: opts.signal?.aborted
          ? 'Pull requests request superseded.'
          : 'GitHub pull requests request timed out. Please retry.',
      };
    }
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach GitHub pull requests endpoint on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export type FetchGitHubPullRequestMetadataResult =
  | {
      ok: true;
      owner: string;
      repo: string;
      repoFullName: string;
      pullRequest: GitHubPullRequestMetadata;
      rateLimit: GitHubRateLimitInfo;
    }
  | {
      ok: false;
      code: string;
      message: string;
      status?: number;
      rateLimitResetAt?: string | null;
    };

export async function fetchGitHubPullRequestMetadata(opts: {
  owner: string;
  repo: string;
  pullNumber: number;
  fallbackSessionToken?: string | null;
  signal?: AbortSignal;
}): Promise<FetchGitHubPullRequestMetadataResult> {
  const { githubRepositoriesEndpoint } = getApiEndpoints();
  const url = `${githubRepositoriesEndpoint}/${encodeURIComponent(
    opts.owner
  )}/${encodeURIComponent(opts.repo)}/pulls/${encodeURIComponent(String(opts.pullNumber))}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: buildGitHubSessionHeaders(opts.fallbackSessionToken),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | {
          owner?: string;
          repo?: string;
          repoFullName?: string;
          pullRequest?: GitHubPullRequestMetadata;
          rateLimit?: GitHubRateLimitInfo;
          code?: string;
          message?: string;
          rateLimitResetAt?: string | null;
        }
      | null;

    if (!res.ok || !body || !body.pullRequest) {
      return {
        ok: false,
        code: body?.code || 'GITHUB_PULL_REQUEST_DETAIL_FAILED',
        message:
          body?.message ||
          `Failed to load pull request #${opts.pullNumber} for ${opts.owner}/${opts.repo} (HTTP ${res.status}).`,
        status: res.status,
        rateLimitResetAt: body?.rateLimitResetAt ?? null,
      };
    }

    return {
      ok: true,
      owner: body.owner || opts.owner,
      repo: body.repo || opts.repo,
      repoFullName: body.repoFullName || `${opts.owner}/${opts.repo}`,
      pullRequest: body.pullRequest,
      rateLimit: body.rateLimit ?? { remaining: null, resetAt: null },
    };
  } catch (err) {
    if (isAbortError(err)) {
      return {
        ok: false,
        code: opts.signal?.aborted ? 'REQUEST_ABORTED' : 'GITHUB_API_TIMEOUT',
        message: opts.signal?.aborted
          ? 'Pull request metadata request superseded.'
          : 'GitHub pull request metadata request timed out. Please retry.',
      };
    }
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach GitHub pull request metadata endpoint on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export type FetchGitHubPullRequestFilesResult =
  | {
      ok: true;
      result: GitHubPullRequestFilesResult;
    }
  | {
      ok: false;
      code: string;
      message: string;
      status?: number;
      rateLimitResetAt?: string | null;
    };

export async function fetchGitHubPullRequestFiles(opts: {
  owner: string;
  repo: string;
  pullNumber: number;
  page?: number;
  perPage?: number;
  fallbackSessionToken?: string | null;
  signal?: AbortSignal;
}): Promise<FetchGitHubPullRequestFilesResult> {
  const { githubRepositoriesEndpoint } = getApiEndpoints();
  const params = new URLSearchParams();
  if (opts.page) params.set('page', String(opts.page));
  if (opts.perPage) params.set('perPage', String(opts.perPage));

  const query = params.toString();
  const baseUrl = `${githubRepositoriesEndpoint}/${encodeURIComponent(
    opts.owner
  )}/${encodeURIComponent(opts.repo)}/pulls/${encodeURIComponent(String(opts.pullNumber))}/files`;
  const url = query ? `${baseUrl}?${query}` : baseUrl;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: buildGitHubSessionHeaders(opts.fallbackSessionToken),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | (GitHubPullRequestFilesResult & {
          code?: string;
          message?: string;
          rateLimitResetAt?: string | null;
        })
      | null;

    if (!res.ok || !body || !Array.isArray(body.files) || !body.pagination) {
      return {
        ok: false,
        code: body?.code || 'GITHUB_PULL_REQUEST_FILES_FETCH_FAILED',
        message:
          body?.message ||
          `Failed to load changed files for PR #${opts.pullNumber} in ${opts.owner}/${opts.repo} (HTTP ${res.status}).`,
        status: res.status,
        rateLimitResetAt: body?.rateLimitResetAt ?? null,
      };
    }

    return {
      ok: true,
      result: body,
    };
  } catch (err) {
    if (isAbortError(err)) {
      return {
        ok: false,
        code: opts.signal?.aborted ? 'REQUEST_ABORTED' : 'GITHUB_API_TIMEOUT',
        message: opts.signal?.aborted
          ? 'Pull request changed files request superseded.'
          : 'GitHub pull request changed files request timed out. Please retry.',
      };
    }
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach GitHub pull request changed files endpoint on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export type AnalyzeGitHubPullRequestResult =
  | {
      ok: true;
      result: PullRequestAnalyzeResponse;
    }
  | {
      ok: false;
      code: string;
      message: string;
      status?: number;
      rateLimitResetAt?: string | null;
    };

export async function analyzeGitHubPullRequest(opts: {
  owner: string;
  repo: string;
  pullNumber: number;
  paths?: string[];
  enabledRuleIds: string[];
  ruleSeverities: Record<string, Severity>;
  page?: number;
  perPage?: number;
  includeBaseComparison?: boolean;
  includeAiExplanations?: boolean;
  includeAiSummary?: boolean;
  fallbackSessionToken?: string | null;
  signal?: AbortSignal;
}): Promise<AnalyzeGitHubPullRequestResult> {
  const { githubRepositoriesEndpoint } = getApiEndpoints();
  const url = `${githubRepositoriesEndpoint}/${encodeURIComponent(
    opts.owner
  )}/${encodeURIComponent(opts.repo)}/pulls/${encodeURIComponent(String(opts.pullNumber))}/analyze`;

  const controller = new AbortController();
  const includeAi = opts.includeAiExplanations === true || opts.includeAiSummary === true;
  const timeoutMs = includeAi ? 180_000 : 60_000;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    // Strictly send only repo/PR coordinates and rule settings; never send source code or tokens.
    const requestPayload = {
      ...(opts.paths && opts.paths.length > 0 ? { paths: opts.paths } : {}),
      enabled_rule_ids: opts.enabledRuleIds,
      rule_severities: opts.ruleSeverities,
      ...(opts.page !== undefined ? { page: opts.page } : {}),
      ...(opts.perPage !== undefined ? { perPage: opts.perPage } : {}),
      includeBaseComparison: opts.includeBaseComparison !== false,
      includeAiExplanations: opts.includeAiExplanations === true,
      includeAiSummary: opts.includeAiSummary ?? opts.includeAiExplanations === true,
      includeAiReadiness: opts.includeAiSummary ?? opts.includeAiExplanations === true,
    };

    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...buildGitHubSessionHeaders(opts.fallbackSessionToken),
      },
      body: JSON.stringify(requestPayload),
      signal: controller.signal,
    });

    const body = (await res.json().catch(() => null)) as
      | (PullRequestAnalyzeResponse & {
          code?: string;
          message?: string;
          rateLimitResetAt?: string | null;
        })
      | null;

    if (!res.ok || !body || !Array.isArray(body.files) || !body.summary) {
      return {
        ok: false,
        code: body?.code || 'GITHUB_PR_ANALYZE_FAILED',
        message:
          body?.message ||
          `Failed to analyze Pull Request #${opts.pullNumber} in ${opts.owner}/${opts.repo} (HTTP ${res.status}).`,
        status: res.status,
        rateLimitResetAt: body?.rateLimitResetAt ?? null,
      };
    }

    return {
      ok: true,
      result: body,
    };
  } catch (err) {
    if (isAbortError(err)) {
      return {
        ok: false,
        code: opts.signal?.aborted ? 'REQUEST_ABORTED' : 'ANALYSIS_TIMEOUT',
        message: opts.signal?.aborted
          ? 'Pull request analysis request canceled.'
          : 'Pull request AST analysis timed out. Try analyzing fewer files or disabling AI explanations for a large PR.',
      };
    }
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach GitHub pull request analyzer endpoint on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export type GeneratePullRequestAiSummaryResult =
  | {
      ok: true;
      prReviewId: string;
      aiReviewSummary: PullRequestAiSummaryOutcome;
    }
  | {
      ok: false;
      code: string;
      message: string;
      model?: string;
    };

const CLIENT_PR_SUMMARY_TIMEOUT_MS = 95_000;

export async function generatePullRequestAiSummary(opts: {
  owner: string;
  repo: string;
  pullNumber: number;
  prReviewId: string;
  fallbackSessionToken?: string | null;
  signal?: AbortSignal;
}): Promise<GeneratePullRequestAiSummaryResult> {
  const { githubRepositoriesEndpoint } = getApiEndpoints();
  const url = `${githubRepositoriesEndpoint}/${encodeURIComponent(
    opts.owner
  )}/${encodeURIComponent(opts.repo)}/pulls/${encodeURIComponent(String(opts.pullNumber))}/summary`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CLIENT_PR_SUMMARY_TIMEOUT_MS);
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...buildGitHubSessionHeaders(opts.fallbackSessionToken),
      },
      body: JSON.stringify({
        prReviewId: opts.prReviewId,
      }),
      signal: controller.signal,
    });

    const body = (await res.json().catch(() => null)) as
      | {
          ok?: boolean;
          prReviewId?: string;
          aiReviewSummary?: PullRequestAiSummaryOutcome;
          code?: string;
          message?: string;
          model?: string;
        }
      | null;

    if (!res.ok || !body?.aiReviewSummary) {
      return {
        ok: false,
        code: body?.code || 'GEMINI_PR_SUMMARY_FAILED',
        message:
          body?.message || `AI PR review summary endpoint returned HTTP ${res.status}.`,
        model: body?.model,
      };
    }

    return {
      ok: true,
      prReviewId: body.prReviewId || opts.prReviewId,
      aiReviewSummary: body.aiReviewSummary,
    };
  } catch (err) {
    if (isAbortError(err)) {
      if (opts.signal?.aborted) {
        return {
          ok: false,
          code: 'REQUEST_ABORTED',
          message: 'AI pull request summary request was canceled.',
        };
      }
      return {
        ok: false,
        code: 'GEMINI_TIMEOUT',
        model: 'gemini-3.1-flash-lite',
        message: `AI pull request summary timed out after ${CLIENT_PR_SUMMARY_TIMEOUT_MS}ms waiting for the PRism backend (model=gemini-3.1-flash-lite).`,
      };
    }
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach GitHub PR AI summary endpoint on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export type FetchPullRequestMergeReadinessResult =
  | {
      ok: true;
      latest: PullRequestMergeReadinessAssessment | null;
      assessments: PullRequestMergeReadinessAssessment[];
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

export async function fetchPullRequestMergeReadiness(opts: {
  owner: string;
  repo: string;
  pullNumber: number;
  prReviewId?: string;
  headSha?: string;
  fallbackSessionToken?: string | null;
  signal?: AbortSignal;
}): Promise<FetchPullRequestMergeReadinessResult> {
  const { githubRepositoriesEndpoint } = getApiEndpoints();
  const params = new URLSearchParams();
  if (opts.prReviewId) params.set('prReviewId', opts.prReviewId);
  if (opts.headSha) params.set('headSha', opts.headSha);

  const query = params.toString();
  const baseUrl = `${githubRepositoriesEndpoint}/${encodeURIComponent(
    opts.owner
  )}/${encodeURIComponent(opts.repo)}/pulls/${encodeURIComponent(String(opts.pullNumber))}/readiness`;
  const url = query ? `${baseUrl}?${query}` : baseUrl;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: buildGitHubSessionHeaders(opts.fallbackSessionToken),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | {
          ok?: boolean;
          latest?: PullRequestMergeReadinessAssessment | null;
          assessments?: PullRequestMergeReadinessAssessment[];
          code?: string;
          message?: string;
        }
      | null;

    if (!res.ok || !body || !Array.isArray(body.assessments)) {
      return {
        ok: false,
        code: body?.code || 'PR_READINESS_FETCH_FAILED',
        message:
          body?.message ||
          `Failed to load merge readiness for PR #${opts.pullNumber} (HTTP ${res.status}).`,
      };
    }

    return {
      ok: true,
      latest: body.latest ?? null,
      assessments: body.assessments,
    };
  } catch (err) {
    if (isAbortError(err)) {
      return {
        ok: false,
        code: opts.signal?.aborted ? 'REQUEST_ABORTED' : 'GITHUB_API_TIMEOUT',
        message: opts.signal?.aborted
          ? 'Merge readiness fetch canceled.'
          : 'Merge readiness lookup timed out. Please retry.',
      };
    }
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach GitHub PR merge readiness endpoint on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export type GeneratePullRequestReadinessAiResult =
  | {
      ok: true;
      prReviewId: string;
      aiRecommendations: PullRequestReadinessAiOutcome;
      mergeReadiness?: PullRequestMergeReadinessAssessment;
    }
  | {
      ok: false;
      code: string;
      message: string;
      model?: string;
    };

export async function generatePullRequestReadinessRecommendations(opts: {
  owner: string;
  repo: string;
  pullNumber: number;
  prReviewId: string;
  fallbackSessionToken?: string | null;
  signal?: AbortSignal;
}): Promise<GeneratePullRequestReadinessAiResult> {
  const { githubRepositoriesEndpoint } = getApiEndpoints();
  const url = `${githubRepositoriesEndpoint}/${encodeURIComponent(
    opts.owner
  )}/${encodeURIComponent(opts.repo)}/pulls/${encodeURIComponent(
    String(opts.pullNumber)
  )}/readiness/recommendations`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CLIENT_PR_SUMMARY_TIMEOUT_MS);
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...buildGitHubSessionHeaders(opts.fallbackSessionToken),
      },
      body: JSON.stringify({
        prReviewId: opts.prReviewId,
      }),
      signal: controller.signal,
    });

    const body = (await res.json().catch(() => null)) as
      | {
          ok?: boolean;
          prReviewId?: string;
          aiRecommendations?: PullRequestReadinessAiOutcome;
          mergeReadiness?: PullRequestMergeReadinessAssessment;
          code?: string;
          message?: string;
          model?: string;
        }
      | null;

    if (!res.ok || !body?.aiRecommendations) {
      return {
        ok: false,
        code: body?.code || 'GEMINI_READINESS_AI_FAILED',
        message:
          body?.message ||
          `AI merge readiness recommendations endpoint returned HTTP ${res.status}.`,
        model: body?.model,
      };
    }

    return {
      ok: true,
      prReviewId: body.prReviewId || opts.prReviewId,
      aiRecommendations: body.aiRecommendations,
      ...(body.mergeReadiness ? { mergeReadiness: body.mergeReadiness } : {}),
    };
  } catch (err) {
    if (isAbortError(err)) {
      if (opts.signal?.aborted) {
        return {
          ok: false,
          code: 'REQUEST_ABORTED',
          message: 'AI merge readiness recommendations request was canceled.',
        };
      }
      return {
        ok: false,
        code: 'GEMINI_TIMEOUT',
        model: 'gemini-3.1-flash-lite',
        message: `AI merge readiness recommendations timed out after ${CLIENT_PR_SUMMARY_TIMEOUT_MS}ms waiting for the PRism backend (model=gemini-3.1-flash-lite).`,
      };
    }
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach GitHub PR merge readiness recommendations endpoint on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

export type FetchOrganizationInsightsResult =
  | {
      ok: true;
      insights: OrganizationInsightsData;
    }
  | {
      ok: false;
      code: string;
      message: string;
    };

export async function fetchOrganizationInsights(
  filters: OrganizationInsightsFilters = {},
  opts: { signal?: AbortSignal } = {}
): Promise<FetchOrganizationInsightsResult> {
  const { insightsOrganizationEndpoint } = getApiEndpoints();
  const params = new URLSearchParams();
  if (filters.repoFullName?.trim() && filters.repoFullName.trim().toLowerCase() !== 'all') {
    params.set('repo', filters.repoFullName.trim());
  }
  if (filters.dateFrom?.trim()) {
    params.set('dateFrom', filters.dateFrom.trim());
  }
  if (filters.dateTo?.trim()) {
    params.set('dateTo', filters.dateTo.trim());
  }

  const query = params.toString();
  const url = query ? `${insightsOrganizationEndpoint}?${query}` : insightsOrganizationEndpoint;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | (OrganizationInsightsData & { code?: string; message?: string })
      | null;

    if (!res.ok || !body || !body.overview) {
      return {
        ok: false,
        code: body?.code || 'ORGANIZATION_INSIGHTS_FETCH_FAILED',
        message:
          body?.message ||
         `Failed to load organization insights from persistent storage (HTTP ${res.status}).`,
      };
    }

    return {
      ok: true,
      insights: body,
    };
  } catch (err) {
    if (isAbortError(err)) {
      return {
        ok: false,
        code: opts.signal?.aborted ? 'REQUEST_ABORTED' : 'INSIGHTS_TIMEOUT',
        message: opts.signal?.aborted
          ? 'Organization insights request superseded.'
          : 'Organization insights request timed out. Please retry.',
      };
    }
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach /api/v1/insights/organization on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }
}

// Phase 8: Developer API Keys & Signed Webhooks Management Client APIs
export type ApiActionResult<T> =
  | ({ ok: true } & T)
  | { ok: false; code: string; message: string };

export async function fetchDeveloperApiKeys(): Promise<
  ApiActionResult<{ keys: DeveloperApiKeySummary[] }>
> {
  const { developerKeysEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(developerKeysEndpoint, {
      method: 'GET',
      credentials: 'include',
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | { keys?: DeveloperApiKeySummary[]; code?: string; message?: string }
      | null;
    if (!res.ok || !body || !Array.isArray(body.keys)) {
      return {
        ok: false,
        code: body?.code || 'DEVELOPER_KEYS_FETCH_FAILED',
        message: body?.message || `Failed to load API keys (HTTP ${res.status}).`,
      };
    }
    return { ok: true, keys: body.keys };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach /api/v1/developer/keys on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function createDeveloperApiKey(params: {
  label: string;
  scopes: ApiKeyScope[];
  expiresInDays: number | null;
  rateLimitPerMin?: number;
}): Promise<ApiActionResult<{ created: CreatedDeveloperApiKeyResponse }>> {
  const { developerKeysEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(developerKeysEndpoint, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | (CreatedDeveloperApiKeyResponse & { code?: string; message?: string })
      | null;
    if (!res.ok || !body || !body.key || !body.plaintextKey) {
      return {
        ok: false,
        code: body?.code || 'API_KEY_CREATE_FAILED',
        message: body?.message || `Failed to create API key (HTTP ${res.status}).`,
      };
    }
    return { ok: true, created: body };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach /api/v1/developer/keys on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function revokeDeveloperApiKey(
  keyId: string
): Promise<ApiActionResult<{ key: DeveloperApiKeySummary }>> {
  const { developerKeysEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${developerKeysEndpoint}/${encodeURIComponent(keyId)}/revoke`, {
      method: 'POST',
      credentials: 'include',
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | { key?: DeveloperApiKeySummary; code?: string; message?: string }
      | null;
    if (!res.ok || !body?.key) {
      return {
        ok: false,
        code: body?.code || 'API_KEY_REVOKE_FAILED',
        message: body?.message || `Failed to revoke API key (HTTP ${res.status}).`,
      };
    }
    return { ok: true, key: body.key };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach revoke endpoint on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchDeveloperWebhooks(): Promise<
  ApiActionResult<{ webhooks: DeveloperWebhookEndpoint[] }>
> {
  const { developerWebhooksEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(developerWebhooksEndpoint, {
      method: 'GET',
      credentials: 'include',
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | { webhooks?: DeveloperWebhookEndpoint[]; code?: string; message?: string }
      | null;
    if (!res.ok || !body || !Array.isArray(body.webhooks)) {
      return {
        ok: false,
        code: body?.code || 'WEBHOOKS_FETCH_FAILED',
        message: body?.message || `Failed to load webhooks (HTTP ${res.status}).`,
      };
    }
    return { ok: true, webhooks: body.webhooks };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach /api/v1/developer/webhooks on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function createDeveloperWebhook(params: {
  url: string;
  description?: string;
  events: WebhookEventType[];
}): Promise<ApiActionResult<{ created: CreatedDeveloperWebhookResponse }>> {
  const { developerWebhooksEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(developerWebhooksEndpoint, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | (CreatedDeveloperWebhookResponse & { code?: string; message?: string })
      | null;
    if (!res.ok || !body?.webhook || !body.signingSecret) {
      return {
        ok: false,
        code: body?.code || 'WEBHOOK_CREATE_FAILED',
        message: body?.message || `Failed to register webhook (HTTP ${res.status}).`,
      };
    }
    return { ok: true, created: body };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach /api/v1/developer/webhooks on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function updateDeveloperWebhook(
  webhookId: string,
  patch: { active?: boolean; events?: WebhookEventType[]; description?: string | null }
): Promise<ApiActionResult<{ webhook: DeveloperWebhookEndpoint }>> {
  const { developerWebhooksEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${developerWebhooksEndpoint}/${encodeURIComponent(webhookId)}`, {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | { webhook?: DeveloperWebhookEndpoint; code?: string; message?: string }
      | null;
    if (!res.ok || !body?.webhook) {
      return {
        ok: false,
        code: body?.code || 'WEBHOOK_UPDATE_FAILED',
        message: body?.message || `Failed to update webhook (HTTP ${res.status}).`,
      };
    }
    return { ok: true, webhook: body.webhook };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to reach webhook update endpoint on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function deleteDeveloperWebhook(
  webhookId: string
): Promise<ApiActionResult<{ webhookId: string }>> {
  const { developerWebhooksEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${developerWebhooksEndpoint}/${encodeURIComponent(webhookId)}`, {
      method: 'DELETE',
      credentials: 'include',
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | { deleted?: boolean; webhookId?: string; code?: string; message?: string }
      | null;
    if (!res.ok || !body?.deleted) {
      return {
        ok: false,
        code: body?.code || 'WEBHOOK_DELETE_FAILED',
        message: body?.message || `Failed to delete webhook (HTTP ${res.status}).`,
      };
    }
    return { ok: true, webhookId };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to delete webhook on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function rotateDeveloperWebhookSecret(
  webhookId: string
): Promise<ApiActionResult<{ rotated: RotatedWebhookSecretResponse }>> {
  const { developerWebhooksEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(
      `${developerWebhooksEndpoint}/${encodeURIComponent(webhookId)}/rotate-secret`,
      {
        method: 'POST',
        credentials: 'include',
        signal: controller.signal,
      }
    );
    const body = (await res.json().catch(() => null)) as
      | (RotatedWebhookSecretResponse & { code?: string; message?: string })
      | null;
    if (!res.ok || !body?.webhook || !body.signingSecret) {
      return {
        ok: false,
        code: body?.code || 'WEBHOOK_ROTATE_FAILED',
        message: body?.message || `Failed to rotate signing secret (HTTP ${res.status}).`,
      };
    }
    return { ok: true, rotated: body };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to rotate webhook secret on the PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function testDeveloperWebhook(
  webhookId: string
): Promise<ApiActionResult<{ delivery: WebhookDeliveryRecord }>> {
  const { developerWebhooksEndpoint } = getApiEndpoints();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(`${developerWebhooksEndpoint}/${encodeURIComponent(webhookId)}/test`, {
      method: 'POST',
      credentials: 'include',
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | { delivery?: WebhookDeliveryRecord; code?: string; message?: string }
      | null;
    if (!res.ok || !body?.delivery) {
      return {
        ok: false,
        code: body?.code || 'WEBHOOK_TEST_FAILED',
        message: body?.message || `Failed to send test webhook (HTTP ${res.status}).`,
      };
    }
    return { ok: true, delivery: body.delivery };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to dispatch test webhook via PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchWebhookDeliveries(opts: {
  webhookId?: string;
  status?: WebhookDeliveryStatus;
  limit?: number;
} = {}): Promise<ApiActionResult<{ deliveries: WebhookDeliveryRecord[] }>> {
  const { developerWebhookDeliveriesEndpoint } = getApiEndpoints();
  const params = new URLSearchParams();
  if (opts.webhookId) params.set('webhookId', opts.webhookId);
  if (opts.status) params.set('status', opts.status);
  if (opts.limit) params.set('limit', String(opts.limit));
  const query = params.toString();
  const url = query
    ? `${developerWebhookDeliveriesEndpoint}?${query}`
    : developerWebhookDeliveriesEndpoint;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => null)) as
      | { deliveries?: WebhookDeliveryRecord[]; code?: string; message?: string }
      | null;
    if (!res.ok || !body || !Array.isArray(body.deliveries)) {
      return {
        ok: false,
        code: body?.code || 'WEBHOOK_DELIVERIES_FETCH_FAILED',
        message: body?.message || `Failed to load webhook deliveries (HTTP ${res.status}).`,
      };
    }
    return { ok: true, deliveries: body.deliveries };
  } catch {
    return {
      ok: false,
      code: 'BACKEND_NOT_CONNECTED',
      message: 'Unable to load webhook delivery history from PRism backend.',
    };
  } finally {
    clearTimeout(timeout);
  }
}



