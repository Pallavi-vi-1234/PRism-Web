import type {
  AiFindingExplanation,
  AiReviewExplanationState,
  AnalysisRun,
  CodeFinding,
  FindingDiffLineKind,
  FindingDiffScope,
  GitHubDiffPatchUnavailableReason,
  GitHubPaginationInfo,
  GitHubPullRequestChangedFile,
  GitHubPullRequestFilterState,
  GitHubPullRequestMetadata,
  GitHubRateLimitInfo,
  PullRequestAiExplanationOutcome,
  PullRequestAiReviewSummary,
  PullRequestAiSummaryOutcome,
  PullRequestAnalyzeResponse,
  PullRequestFileAnalysisResult,
  ReviewComparisonResult,
  SavedReviewSummary,
  Severity,
  SeverityCounts,
} from '../types';
import type { FetchGitHubPullRequestsResult } from '../services/prismApi';

export interface PrFileStatusBadge {
  key: string;
  label: string;
  tone: 'emerald' | 'sky' | 'amber' | 'rose' | 'indigo' | 'neutral';
}

export type FindingDifferentialStatus =
  | 'new'
  | 'resolved'
  | 'persistent'
  | 'severity-changed';

export interface FindingDifferentialBadgeInfo {
  status: FindingDifferentialStatus;
  label: string;
  lineDelta?: number;
  previousSeverity?: Severity;
  currentSeverity?: Severity;
}

export type GeminiErrorCategory = 'timeout' | 'quota' | 'auth' | 'provider';

export interface GeminiErrorDisplayMeta {
  category: GeminiErrorCategory;
  code: string;
  label: string;
  title: string;
  detail: string;
  hint: string;
  tone: 'amber' | 'rose' | 'neutral';
}

export interface PerFileGeminiStatusBadge {
  status: PullRequestAiExplanationOutcome['status'];
  category?: GeminiErrorCategory;
  label: string;
  tone: 'emerald' | 'amber' | 'rose' | 'neutral';
}

export interface PullRequestOverallSummary {
  analyzedRuns: AnalysisRun[];
  overallScore: number | null;
  gateDecision: AnalysisRun['status'] | null;
  severityCounts: SeverityCounts;
  totalFindings: number;
  aiSuccessFilesCount: number;
  aiErrorFilesCount: number;
  aiSkippedFilesCount: number;
  aiTimeoutFilesCount: number;
  aiQuotaFilesCount: number;
  aiAuthErrorFilesCount: number;
  aiProviderErrorFilesCount: number;
  firstAiError: { code: string; message: string } | null;
}

/**
 * Validates external GitHub web URLs strictly before rendering anchor links.
 * Rejects javascript:, data:, http:, arbitrary hosts, and relative paths.
 */
export function sanitizeExternalGitHubUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'github.com' && !host.endsWith('.github.com')) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

export function getPrFileStatusBadges(
  file: Pick<
    GitHubPullRequestChangedFile,
    | 'status'
    | 'isRenamed'
    | 'isDeleted'
    | 'isBinary'
    | 'patchAvailable'
    | 'patchUnavailableReason'
    | 'isSupportedPython'
    | 'languageLabel'
  >
): PrFileStatusBadge[] {
  const badges: PrFileStatusBadge[] = [];

  if (file.isRenamed || file.status === 'renamed') {
    badges.push({ key: 'renamed', label: 'Renamed', tone: 'indigo' });
  } else if (file.status === 'added') {
    badges.push({ key: 'added', label: 'Added', tone: 'emerald' });
  } else if (file.isDeleted || file.status === 'removed') {
    badges.push({ key: 'deleted', label: 'Deleted', tone: 'rose' });
  } else if (file.status === 'modified') {
    badges.push({ key: 'modified', label: 'Modified', tone: 'sky' });
  } else {
    badges.push({
      key: file.status,
      label: file.status.charAt(0).toUpperCase() + file.status.slice(1),
      tone: 'neutral',
    });
  }

  if (file.isBinary || file.patchUnavailableReason === 'binary-file') {
    badges.push({ key: 'binary', label: 'Binary', tone: 'amber' });
  }

  if (!file.patchAvailable) {
    badges.push({
      key: 'patch-unavailable',
      label: 'Patch Unavailable',
      tone: 'amber',
    });
  }

  badges.push(
    file.isSupportedPython && !file.isDeleted && !file.isBinary
      ? { key: 'python-ast', label: 'Python · AST Ready', tone: 'emerald' }
      : {
          key: 'lang',
          label: `${file.languageLabel}${file.isDeleted ? ' · Deleted' : ''}`,
          tone: 'neutral',
        }
  );

  return badges;
}

export function describePatchUnavailableReason(
  reason: GitHubDiffPatchUnavailableReason | null
): string {
  switch (reason) {
    case 'binary-file':
      return 'GitHub marks this file as binary; unified text diffs and Python AST parsing are unavailable.';
    case 'rename-without-diff':
      return 'This file was renamed without content changes, so GitHub did not emit a diff patch.';
    case 'patch-too-large':
      return 'GitHub omitted the unified diff patch because this file diff exceeds patch size limits.';
    case 'patch-omitted':
    default:
      return 'GitHub did not include a unified diff patch for this file. AST analysis can still classify findings as patch-unavailable when the head file is fetchable.';
  }
}

export function getFindingDiffScopeMeta(
  diffScope?: FindingDiffScope,
  diffLineKind?: FindingDiffLineKind | null
): {
  label: string;
  tone: 'rose' | 'amber' | 'slate';
} | null {
  if (!diffScope) return null;
  if (diffScope === 'in-diff') {
    return {
      label:
        diffLineKind === 'added'
          ? 'In Diff · Added'
          : diffLineKind === 'modified'
          ? 'In Diff · Modified'
          : 'In Diff',
      tone: 'rose',
    };
  }
  if (diffScope === 'context-preexisting') {
    return {
      label: 'Context · Pre-existing',
      tone: 'slate',
    };
  }
  return {
    label: 'Patch Unavailable',
    tone: 'amber',
  };
}

export function buildFindingDifferentialMap(
  comparison: ReviewComparisonResult | null | undefined
): Map<string, FindingDifferentialBadgeInfo> {
  const map = new Map<string, FindingDifferentialBadgeInfo>();
  if (!comparison) return map;

  for (const item of comparison.newFindings) {
    map.set(item.finding.id, {
      status: 'new',
      label: 'New in PR',
    });
  }

  for (const item of comparison.persistentFindings) {
    map.set(item.targetFinding.id, {
      status: 'persistent',
      label:
        item.lineDelta === 0
          ? 'Persistent'
          : `Persistent (${item.lineDelta > 0 ? `+${item.lineDelta}` : item.lineDelta}L)`,
      lineDelta: item.lineDelta,
    });
  }

  for (const item of comparison.severityChanges) {
    map.set(item.targetFinding.id, {
      status: 'severity-changed',
      label: `Severity: ${item.previousSeverity} → ${item.currentSeverity}`,
      lineDelta: item.lineDelta,
      previousSeverity: item.previousSeverity,
      currentSeverity: item.currentSeverity,
    });
  }

  return map;
}

export function getDifferentialToneClasses(status: FindingDifferentialStatus): string {
  switch (status) {
    case 'new':
      return 'bg-rose-500/15 text-rose-200 border-rose-500/40';
    case 'resolved':
      return 'bg-emerald-500/15 text-emerald-200 border-emerald-500/40';
    case 'severity-changed':
      return 'bg-amber-500/15 text-amber-200 border-amber-500/40';
    case 'persistent':
    default:
      return 'bg-[#38BDF8]/12 text-[#38BDF8] border-[#38BDF8]/35';
  }
}

export function getGeminiErrorDisplayMeta(
  code: string,
  message: string,
  model?: string
): GeminiErrorDisplayMeta {
  const normalizedCode = (code || 'GEMINI_UPSTREAM_ERROR').trim();
  const safeDetail = (message || '').trim() || 'Gemini explanation request did not succeed.';
  const modelNote = model ? ` (${model})` : '';

  if (normalizedCode === 'GEMINI_TIMEOUT' || normalizedCode === 'GEMINI_REQUEST_CANCELED') {
    const isCanceled = normalizedCode === 'GEMINI_REQUEST_CANCELED';
    return {
      category: 'timeout',
      code: normalizedCode,
      label: isCanceled ? 'AI Canceled' : 'AI Timeout',
      title: isCanceled
        ? `Gemini Request Canceled${modelNote}`
        : `Gemini Request Timed Out${modelNote}`,
      detail: safeDetail,
     hint: isCanceled
  ? 'The AI explanation request was canceled before completion. Deterministic AST findings and persistent review history remain complete.'
  : 'The upstream Gemini request exceeded the configured timeout budget. Deterministic AST findings and persistent review history remain complete.',
tone: 'amber',
    };
  }

  if (
    normalizedCode === 'GEMINI_RATE_LIMITED' ||
    /quota|rate\s*limit|resource_exhausted|\b429\b/i.test(safeDetail)
  ) {
    return {
      category: 'quota',
      code: normalizedCode,
      label: 'AI Quota / Rate Limit',
      title: `Gemini Quota / Rate Limit Exceeded${modelNote}`,
      detail: safeDetail,
      hint: 'Wait briefly before retrying or verify Gemini API quota in Settings > Secrets. Deterministic AST findings remain complete.',
      tone: 'amber',
    };
  }

  if (normalizedCode === 'GEMINI_AUTH_ERROR' || normalizedCode === 'GEMINI_NOT_CONFIGURED') {
    const notConfigured = normalizedCode === 'GEMINI_NOT_CONFIGURED';
    return {
      category: 'auth',
      code: normalizedCode,
      label: notConfigured ? 'AI Not Configured' : 'AI Auth Error',
      title: notConfigured
        ? 'Gemini Service Not Configured'
        : `Gemini Authentication Error${modelNote}`,
      detail: safeDetail,
      hint: 'Check server-side GEMINI_API_KEY configuration. Deterministic Python AST analysis remains fully operational.',
      tone: 'rose',
    };
  }

  const providerTitle =
    normalizedCode === 'GEMINI_MODEL_NOT_FOUND'
      ? `Gemini Model Not Found${modelNote}`
      : normalizedCode === 'GEMINI_UNAVAILABLE'
      ? `Gemini Service Temporarily Unavailable${modelNote}`
      : normalizedCode === 'GEMINI_INVALID_RESPONSE'
      ? `Gemini Returned Unusable Format${modelNote}`
      : `Gemini Provider Error${modelNote}`;

  return {
    category: 'provider',
    code: normalizedCode,
    label: 'AI Provider Error',
    title: providerTitle,
    detail: safeDetail,
    hint: 'Upstream provider error while generating AI guidance. Retry shortly; deterministic AST findings remain complete.',
    tone: 'rose',
  };
}

export function getPerFileGeminiStatusBadge(
  outcome: PullRequestAiExplanationOutcome
): PerFileGeminiStatusBadge {
  if (outcome.status === 'success') {
    const count = outcome.explanations.length;
    const total = count + outcome.missingFindingIds.length;
    return {
      status: 'success',
      label:
        outcome.missingFindingIds.length > 0
          ? `AI Partial (${count}/${total})`
          : `AI Explained (${count})`,
      tone: 'emerald',
    };
  }

  if (outcome.status === 'error') {
    const meta = getGeminiErrorDisplayMeta(outcome.code, outcome.message, outcome.model);
    return {
      status: 'error',
      category: meta.category,
      label: meta.label,
      tone: meta.tone,
    };
  }

  if (outcome.status === 'skipped-no-findings') {
    return {
      status: 'skipped-no-findings',
      label: 'AI Skipped · 0 Findings',
      tone: 'neutral',
    };
  }

  return {
    status: 'not-requested',
    label: 'AI Not Requested',
    tone: 'neutral',
  };
}

export function computePullRequestOverallSummary(
  response: PullRequestAnalyzeResponse
): PullRequestOverallSummary {
  const analyzedRuns: AnalysisRun[] = [];
  const severityCounts: SeverityCounts = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
  };

  let aiSuccessFilesCount = 0;
  let aiErrorFilesCount = 0;
  let aiSkippedFilesCount = 0;
  let aiTimeoutFilesCount = 0;
  let aiQuotaFilesCount = 0;
  let aiAuthErrorFilesCount = 0;
  let aiProviderErrorFilesCount = 0;
  let firstAiError: { code: string; message: string } | null = null;

  for (const fileResult of response.files) {
    if (fileResult.aiExplanations.status === 'success') {
      aiSuccessFilesCount += 1;
    } else if (fileResult.aiExplanations.status === 'skipped-no-findings') {
      aiSkippedFilesCount += 1;
    } else if (fileResult.aiExplanations.status === 'error') {
      aiErrorFilesCount += 1;
      const meta = getGeminiErrorDisplayMeta(
        fileResult.aiExplanations.code,
        fileResult.aiExplanations.message,
        fileResult.aiExplanations.model
      );
      if (meta.category === 'timeout') {
        aiTimeoutFilesCount += 1;
      } else if (meta.category === 'quota') {
        aiQuotaFilesCount += 1;
      } else if (meta.category === 'auth') {
        aiAuthErrorFilesCount += 1;
      } else {
        aiProviderErrorFilesCount += 1;
      }

      if (!firstAiError) {
        firstAiError = {
          code: fileResult.aiExplanations.code,
          message: fileResult.aiExplanations.message,
        };
      }
    }

    if (fileResult.analysisStatus === 'analyzed' && fileResult.analysisRun) {
      analyzedRuns.push(fileResult.analysisRun);
      for (const finding of fileResult.analysisRun.findings) {
        severityCounts[finding.severity] += 1;
      }
    }
  }

  const overallScore =
    analyzedRuns.length > 0
      ? Math.round(
          analyzedRuns.reduce((sum, r) => sum + r.qualityScore, 0) / analyzedRuns.length
        )
      : null;

  let gateDecision: AnalysisRun['status'] | null = null;
  if (analyzedRuns.length > 0) {
    if (analyzedRuns.some((r) => r.status === 'blocked')) {
      gateDecision = 'blocked';
    } else if (analyzedRuns.some((r) => r.status === 'changes-requested')) {
      gateDecision = 'changes-requested';
    } else {
      gateDecision = 'passed';
    }
  }

  const totalFindings =
    severityCounts.critical +
    severityCounts.high +
    severityCounts.medium +
    severityCounts.low;

  return {
    analyzedRuns,
    overallScore,
    gateDecision,
    severityCounts,
    totalFindings,
    aiSuccessFilesCount,
    aiErrorFilesCount,
    aiSkippedFilesCount,
    aiTimeoutFilesCount,
    aiQuotaFilesCount,
    aiAuthErrorFilesCount,
    aiProviderErrorFilesCount,
    firstAiError,
  };
}

export function buildAiStateFromPullRequestOutcome(
  outcome: PullRequestAiExplanationOutcome,
  findings: readonly CodeFinding[]
): AiReviewExplanationState {
  if (outcome.status === 'success') {
    const byFindingId: Record<string, AiFindingExplanation> = {};
    for (const item of outcome.explanations) {
      byFindingId[item.findingId] = item;
    }
    return {
      status: 'success',
      model: outcome.model,
      generatedAt: outcome.generatedAt,
      byFindingId,
      missingFindingIds:
        outcome.missingFindingIds.length > 0
          ? outcome.missingFindingIds
          : findings.map((f) => f.id).filter((id) => !byFindingId[id]),
    };
  }

  if (outcome.status === 'error') {
    return {
      status: 'error',
      code: outcome.code,
      message: outcome.message,
      model: outcome.model,
    };
  }

  return { status: 'idle' };
}

export function findSavedPrReviewsForHead(
  savedReviews: readonly SavedReviewSummary[],
  repoFullName: string | null | undefined,
  pullNumber: number | null | undefined,
  headSha: string | null | undefined
): SavedReviewSummary[] {
  if (!repoFullName || pullNumber === null || pullNumber === undefined || !headSha) {
    return [];
  }
  const normalizedRepo = repoFullName.toLowerCase();
  const normalizedSha = headSha.toLowerCase();
  return savedReviews.filter(
    (item) =>
      item.sourceType === 'github' &&
      item.pullNumber === pullNumber &&
      (item.repoFullName || '').toLowerCase() === normalizedRepo &&
      (item.headSha || '').toLowerCase() === normalizedSha
  );
}

export function normalizePullRequestError(params: {
  code: string;
  message: string;
  rateLimitResetAt?: string | null;
  context: 'prs' | 'detail' | 'files' | 'analyze';
}): {
  title: string;
  code: string;
  message: string;
  rateLimitResetAt?: string | null;
  requiresReconnect: boolean;
} {
  const { code, message, rateLimitResetAt, context } = params;
  const requiresReconnect =
    code === 'GITHUB_TOKEN_EXPIRED' ||
    code === 'GITHUB_SESSION_REQUIRED' ||
    code === 'GITHUB_TOKEN_UNREADABLE';

  if (code === 'GITHUB_RATE_LIMITED') {
    return {
      title: 'GitHub API Rate Limit Exceeded',
      code,
      message,
      rateLimitResetAt,
      requiresReconnect: false,
    };
  }
  if (code === 'GITHUB_PERMISSION_DENIED') {
    return {
      title: 'Pull Request Permission Required',
      code,
      message,
      rateLimitResetAt,
      requiresReconnect: false,
    };
  }
  if (requiresReconnect) {
    return {
      title: 'GitHub Session Expired or Missing',
      code,
      message,
      rateLimitResetAt,
      requiresReconnect: true,
    };
  }
  if (code === 'INVALID_REQUEST' || code === 'PR_FILE_NOT_IN_PULL_REQUEST') {
    return {
      title: 'Invalid Pull Request Selection',
      code,
      message,
      rateLimitResetAt,
      requiresReconnect: false,
    };
  }

  const defaultTitles: Record<typeof context, string> = {
    prs: 'Unable to Load Pull Requests',
    detail: 'Unable to Load Pull Request Metadata',
    files: 'Unable to Load Changed Files',
    analyze: 'Pull Request Analysis Failed',
  };

  return {
    title: defaultTitles[context],
    code,
    message,
    rateLimitResetAt,
    requiresReconnect: false,
  };
}

export function isEligibleForSingleFilePrAnalysis(
  file: Pick<GitHubPullRequestChangedFile, 'isSupportedPython' | 'isDeleted' | 'isBinary'> | null
): boolean {
  if (!file) return false;
  return file.isSupportedPython && !file.isDeleted && !file.isBinary;
}

export function collectAnalyzedRunsFromPrResponse(
  response: PullRequestAnalyzeResponse
): AnalysisRun[] {
  return response.files
    .filter(
      (f): f is PullRequestFileAnalysisResult & { analysisRun: AnalysisRun } =>
        f.analysisStatus === 'analyzed' && f.analysisRun !== null
    )
    .map((f) => f.analysisRun);
}

export type NormalizedPullRequestError = ReturnType<typeof normalizePullRequestError>;

export interface PullRequestListState {
  repoKey: string | null;
  filterState: GitHubPullRequestFilterState;
  page: number;
  activeRequestSeq: number;
  loading: boolean;
  error: NormalizedPullRequestError | null;
  pullRequests: GitHubPullRequestMetadata[];
  pagination: GitHubPaginationInfo | null;
}

export type PullRequestListAction =
  | {
      type: 'RESET_FOR_REPO';
      repoKey: string;
      nextRequestSeq: number;
    }
  | {
      type: 'CHANGE_FILTER';
      filterState: GitHubPullRequestFilterState;
      nextRequestSeq: number;
    }
  | {
      type: 'CHANGE_PAGE';
      page: number;
      nextRequestSeq: number;
    }
  | {
      type: 'REFRESH';
      nextRequestSeq: number;
    }
  | {
      type: 'FETCH_SUCCESS';
      requestSeq: number;
      pullRequests: GitHubPullRequestMetadata[];
      pagination: GitHubPaginationInfo;
    }
  | {
      type: 'FETCH_ERROR';
      requestSeq: number;
      error: NormalizedPullRequestError;
    }
  | {
      type: 'FETCH_ABORTED';
      requestSeq: number;
    };

export function createInitialPullRequestListState(): PullRequestListState {
  return {
    repoKey: null,
    filterState: 'open',
    page: 1,
    activeRequestSeq: 0,
    loading: false,
    error: null,
    pullRequests: [],
    pagination: null,
  };
}

export function pullRequestListReducer(
  state: PullRequestListState,
  action: PullRequestListAction
): PullRequestListState {
  switch (action.type) {
    case 'RESET_FOR_REPO':
      return {
        repoKey: action.repoKey,
        filterState: 'open',
        page: 1,
        activeRequestSeq: action.nextRequestSeq,
        loading: true,
        error: null,
        pullRequests: [],
        pagination: null,
      };

    case 'CHANGE_FILTER':
      return {
        ...state,
        filterState: action.filterState,
        page: 1,
        activeRequestSeq: action.nextRequestSeq,
        loading: true,
        error: null,
      };

    case 'CHANGE_PAGE':
      return {
        ...state,
        page: action.page,
        activeRequestSeq: action.nextRequestSeq,
        loading: true,
        error: null,
      };

    case 'REFRESH':
      return {
        ...state,
        activeRequestSeq: action.nextRequestSeq,
        loading: true,
        error: null,
      };

    case 'FETCH_SUCCESS':
      if (action.requestSeq !== state.activeRequestSeq) {
        return state;
      }
      return {
        ...state,
        loading: false,
        error: null,
        pullRequests: action.pullRequests,
        pagination: action.pagination,
      };

    case 'FETCH_ERROR':
      if (action.requestSeq !== state.activeRequestSeq) {
        return state;
      }
      return {
        ...state,
        loading: false,
        error: action.error,
        pullRequests: [],
        pagination: null,
      };

    case 'FETCH_ABORTED':
      if (action.requestSeq !== state.activeRequestSeq) {
        return state;
      }
      return {
        ...state,
        loading: false,
        error: normalizePullRequestError({
          code: 'REQUEST_ABORTED',
          message: 'Pull requests request was canceled before completing. Please retry.',
          context: 'prs',
        }),
      };

    default:
      return state;
  }
}

export type PullRequestListFetcher = (opts: {
  owner: string;
  repo: string;
  state?: GitHubPullRequestFilterState;
  page?: number;
  perPage?: number;
  fallbackSessionToken?: string | null;
  signal?: AbortSignal;
}) => Promise<FetchGitHubPullRequestsResult>;

export async function executePullRequestListFetch(opts: {
  owner: string;
  repo: string;
  filterState: GitHubPullRequestFilterState;
  page: number;
  perPage?: number;
  requestSeq: number;
  getActiveRequestSeq: () => number;
  fallbackSessionToken?: string | null;
  signal: AbortSignal;
  fetcher: PullRequestListFetcher;
  dispatch: (action: PullRequestListAction) => void;
  onRateLimitUpdate?: (rateLimit: GitHubRateLimitInfo) => void;
  onSessionInvalid?: () => void;
}): Promise<void> {
  try {
    const res = await opts.fetcher({
      owner: opts.owner,
      repo: opts.repo,
      state: opts.filterState,
      page: opts.page,
      perPage: opts.perPage ?? 10,
      fallbackSessionToken: opts.fallbackSessionToken,
      signal: opts.signal,
    });

    if (opts.requestSeq !== opts.getActiveRequestSeq()) {
      return;
    }

    if (opts.signal.aborted) {
      opts.dispatch({ type: 'FETCH_ABORTED', requestSeq: opts.requestSeq });
      return;
    }

    if (!res.ok) {
      if (res.code === 'REQUEST_ABORTED') {
        opts.dispatch({ type: 'FETCH_ABORTED', requestSeq: opts.requestSeq });
        return;
      }
      const normalized = normalizePullRequestError({
        code: res.code,
        message: res.message,
        rateLimitResetAt: res.rateLimitResetAt,
        context: 'prs',
      });
      opts.dispatch({
        type: 'FETCH_ERROR',
        requestSeq: opts.requestSeq,
        error: normalized,
      });
      if (normalized.requiresReconnect) {
        opts.onSessionInvalid?.();
      }
      return;
    }

    opts.dispatch({
      type: 'FETCH_SUCCESS',
      requestSeq: opts.requestSeq,
      pullRequests: res.pullRequests,
      pagination: res.pagination,
    });
    opts.onRateLimitUpdate?.(res.rateLimit);
  } catch (err) {
    if (opts.requestSeq !== opts.getActiveRequestSeq()) {
      return;
    }
    const message =
      err instanceof Error && err.message
        ? err.message
        : 'Unexpected error while loading pull requests.';
    opts.dispatch({
      type: 'FETCH_ERROR',
      requestSeq: opts.requestSeq,
      error: normalizePullRequestError({
        code: 'GITHUB_PULL_REQUESTS_FETCH_FAILED',
        message,
        context: 'prs',
      }),
    });
  }
}

export interface PullRequestSeverityFindingEntry {
  filename: string;
  analysisRun: AnalysisRun;
  finding: CodeFinding;
  differentialBadge: FindingDifferentialBadgeInfo | null;
  aiState: AiReviewExplanationState;
  aiExplanation?: AiFindingExplanation;
}

export interface PullRequestFindingsBySeverityGroup {
  severity: Severity;
  label: string;
  entries: PullRequestSeverityFindingEntry[];
}

const ORDERED_SEVERITIES: Array<{ severity: Severity; label: string }> = [
  { severity: 'critical', label: 'Critical Severity' },
  { severity: 'high', label: 'High Severity' },
  { severity: 'medium', label: 'Medium Severity' },
  { severity: 'low', label: 'Low Severity' },
];

export function groupPullRequestFindingsBySeverity(
  response: PullRequestAnalyzeResponse
): PullRequestFindingsBySeverityGroup[] {
  const buckets: Record<Severity, PullRequestSeverityFindingEntry[]> = {
    critical: [],
    high: [],
    medium: [],
    low: [],
  };

  for (const fileResult of response.files) {
    if (fileResult.analysisStatus !== 'analyzed' || !fileResult.analysisRun) {
      continue;
    }
    const analysisRun = fileResult.analysisRun;
    const differentialMap = buildFindingDifferentialMap(fileResult.differential?.comparison);
    const aiState = buildAiStateFromPullRequestOutcome(
      fileResult.aiExplanations,
      analysisRun.findings
    );

    for (const finding of analysisRun.findings) {
      const aiExplanation =
        aiState.status === 'success' ? aiState.byFindingId[finding.id] : undefined;
      buckets[finding.severity].push({
        filename: fileResult.filename,
        analysisRun,
        finding,
        differentialBadge: differentialMap.get(finding.id) ?? null,
        aiState,
        ...(aiExplanation ? { aiExplanation } : {}),
      });
    }
  }

  return ORDERED_SEVERITIES.map(({ severity, label }) => ({
    severity,
    label,
    entries: buckets[severity].sort(
      (a, b) =>
        a.filename.localeCompare(b.filename) ||
        a.finding.line - b.finding.line ||
        a.finding.column - b.finding.column ||
        a.finding.ruleId.localeCompare(b.finding.ruleId) ||
        a.finding.id.localeCompare(b.finding.id)
    ),
  }));
}

export interface PullRequestResolvedFindingEntry {
  filename: string;
  baseFilePath: string;
  matchKey: string;
  finding: CodeFinding;
}

const SEVERITY_ORDER: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export function collectPullRequestResolvedEntries(
  response: PullRequestAnalyzeResponse
): PullRequestResolvedFindingEntry[] {
  const resolved: PullRequestResolvedFindingEntry[] = [];
  for (const fileResult of response.files) {
    const items = fileResult.differential?.comparison?.resolvedFindings ?? [];
    for (const item of items) {
      resolved.push({
        filename: fileResult.filename,
        baseFilePath: fileResult.differential?.baseFilePath || fileResult.filename,
        matchKey: item.matchKey,
        finding: item.finding,
      });
    }
  }
  return resolved.sort(
    (a, b) =>
      SEVERITY_ORDER[a.finding.severity] - SEVERITY_ORDER[b.finding.severity] ||
      a.filename.localeCompare(b.filename) ||
      a.finding.line - b.finding.line
  );
}

export interface PullRequestCoverageUnanalyzedFile {
  filename: string;
  fileStatus: PullRequestFileAnalysisResult['fileStatus'];
  languageLabel: string;
  analysisStatus: 'skipped' | 'error';
  code: string;
  message: string;
}

export interface PullRequestCoverageUncomparedFile {
  filename: string;
  status: 'not-applicable' | 'unavailable';
  reason: string;
  message: string;
}

export interface PullRequestCoverageNotices {
  unanalyzedFiles: PullRequestCoverageUnanalyzedFile[];
  uncomparedFiles: PullRequestCoverageUncomparedFile[];
  hasCoverageGaps: boolean;
}

export function collectPullRequestCoverageNotices(
  response: PullRequestAnalyzeResponse
): PullRequestCoverageNotices {
  const unanalyzedFiles: PullRequestCoverageUnanalyzedFile[] = [];
  const uncomparedFiles: PullRequestCoverageUncomparedFile[] = [];

  for (const fileResult of response.files) {
    if (fileResult.analysisStatus !== 'analyzed') {
      unanalyzedFiles.push({
        filename: fileResult.filename,
        fileStatus: fileResult.fileStatus,
        languageLabel: fileResult.languageLabel,
        analysisStatus: fileResult.analysisStatus,
        code:
          fileResult.skipOrErrorCode ||
          (fileResult.analysisStatus === 'error' ? 'ANALYSIS_ERROR' : 'SKIPPED'),
        message:
          fileResult.skipOrErrorMessage ||
          `${fileResult.languageLabel} file '${fileResult.filename}' was not AST-analyzed and is NOT verified clean.`,
      });
    } else if (fileResult.differential && fileResult.differential.status !== 'compared') {
      uncomparedFiles.push({
        filename: fileResult.filename,
        status: fileResult.differential.status,
        reason: fileResult.differential.reason,
        message: fileResult.differential.message,
      });
    }
  }

  return {
    unanalyzedFiles,
    uncomparedFiles,
    hasCoverageGaps: unanalyzedFiles.length > 0 || uncomparedFiles.length > 0,
  };
}

export type PullRequestAiSummaryViewModel =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'insufficient-evidence'; reason: 'no-analyzed-files'; message: string }
  | { status: 'success'; summary: PullRequestAiReviewSummary }
  | {
      status: 'error';
      code: string;
      message: string;
      model?: string;
      errorMeta: GeminiErrorDisplayMeta;
    };

export function buildPrSummaryViewState(
  outcome: PullRequestAiSummaryOutcome | undefined,
  loading: boolean
): PullRequestAiSummaryViewModel {
  if (loading) {
    return { status: 'loading' };
  }
  if (!outcome || outcome.status === 'not-requested') {
    return { status: 'idle' };
  }
  if (outcome.status === 'insufficient-evidence') {
    return {
      status: 'insufficient-evidence',
      reason: outcome.reason,
      message: outcome.message,
    };
  }
  if (outcome.status === 'success') {
    return {
      status: 'success',
      summary: outcome.summary,
    };
  }
  return {
    status: 'error',
    code: outcome.code,
    message: outcome.message,
    model: outcome.model,
    errorMeta: getGeminiErrorDisplayMeta(outcome.code, outcome.message, outcome.model),
  };
}

