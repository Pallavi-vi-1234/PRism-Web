import { randomUUID } from 'node:crypto';
import type { Express, Request, Response as ExpressResponse } from 'express';
import type {
  AnalysisRun,
  CodeFinding,
  FindingDiffLineKind,
  FindingDiffScope,
  GitHubBranchSummary,
  GitHubCommitSummary,
  GitHubDiffPatchUnavailableReason,
  GitHubFileSource,
  GitHubPaginationInfo,
  GitHubPullRequestChangedFile,
  GitHubPullRequestFilesResult,
  GitHubPullRequestFileStatus,
  GitHubPullRequestFilterState,
  GitHubPullRequestMetadata,
  GitHubRateLimitInfo,
  GitHubRepositorySummary,
  GitHubRepositoryTreeResult,
  GitHubTreeEntry,
  PullRequestAiExplanationOutcome,
  PullRequestAiSummaryOutcome,
  PullRequestAnalyzeResponse,
  PullRequestDifferentialResult,
  PullRequestFileAnalysisResult,
  PullRequestMergeReadinessAssessment,
  PullRequestReadinessAiOutcome,
} from '../src/types';
import { assessPullRequestMergeReadiness } from '../src/utils/prMergeReadiness';
import { compareSavedReviews } from '../src/utils/reviewComparison';
import {
  explainFindingsWithGemini,
  GEMINI_MODEL,
  GeminiExplainerError,
  generateReadinessRecommendationsWithGemini,
  MAX_FINDINGS_PER_EXPLAIN,
  resolveGeminiTimeoutMs,
  summarizePullRequestWithGemini,
} from './geminiExplainer';
import {
  decryptGitHubToken,
  getGitHubAuthConfig,
  GitHubAuthError,
  refreshSessionTokenIfPossible,
  resolveRequestSession,
  serializeSecureCookie,
  SESSION_COOKIE_NAME,
} from './githubAuth';
import { executePythonAnalysisBridge } from './pythonBridge';
import { ReviewStoreError, type ReviewStore, type StoredGitHubSessionRecord } from './reviewStore';
import {
  isBinaryDiffPatch,
  parseUnifiedDiff,
  UnifiedDiffParseError,
} from './unifiedDiffParser';
import {
  dispatchWebhooksForPullRequestReview,
  type WebhookDispatchRuntimeDeps,
} from './webhookService';

export const GITHUB_API_BASE = 'https://api.github.com';
export const MAX_SOURCE_FILE_BYTES = 200_000;
export const MAX_GITHUB_API_RESPONSE_BYTES = 5_000_000;
export const MAX_PR_PER_PAGE = 50;
export const MAX_PR_PAGE = 100;
export const MAX_PR_FILES_PER_PAGE = 50;
export const MAX_PR_FILES_PAGE = 60;
export const MAX_PR_FILES_RESPONSE_BYTES = 2_000_000;
export const MAX_FILE_PATCH_BYTES = 500_000;
export const MAX_PR_ANALYZE_FILES = 20;
const MAX_PR_SCAN_PAGES_FOR_PATHS = 5;
const GITHUB_API_TIMEOUT_MS = 10_000;
const OWNER_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;
const COMMIT_SHA_RE = /^[0-9a-fA-F]{40,64}$/;
const POSITIVE_INT_RE = /^[1-9]\d{0,9}$/;
const VALID_PR_STATES = new Set<GitHubPullRequestFilterState>(['open', 'closed', 'all']);
const VALID_PR_FILE_STATUSES = new Set<GitHubPullRequestFileStatus>([
  'added',
  'removed',
  'modified',
  'renamed',
  'copied',
  'changed',
  'unchanged',
]);

export class GitHubApiError extends Error {
  statusCode: number;
  code: string;
  rateLimitResetAt?: string | null;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    rateLimitResetAt?: string | null
  ) {
    super(message);
    this.name = 'GitHubApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.rateLimitResetAt = rateLimitResetAt;
  }
}

export function validateOwnerOrRepoName(value: string, field: 'owner' | 'repo'): string {
  const clean = typeof value === 'string' ? value.trim() : '';
  if (
    !clean ||
    clean === '.' ||
    clean === '..' ||
    clean.includes('..') ||
    clean.includes('/') ||
    clean.includes('\\') ||
    !OWNER_REPO_RE.test(clean)
  ) {
    throw new GitHubApiError(
      400,
      'INVALID_REPOSITORY_IDENTIFIER',
      `Invalid GitHub ${field} identifier.`
    );
  }
  return clean;
}

export function validateBranchName(branch: string): string {
  const clean = typeof branch === 'string' ? branch.trim() : '';
  if (
    !clean ||
    clean.length > 250 ||
    clean.startsWith('/') ||
    clean.endsWith('/') ||
    clean.includes('..') ||
    clean.includes('\\') ||
    clean.includes('?') ||
    clean.includes('#') ||
    /[\x00-\x20\x7f]/.test(clean)
  ) {
    throw new GitHubApiError(
      400,
      'INVALID_BRANCH_NAME',
      'Invalid GitHub branch name.'
    );
  }
  return clean;
}

export function validateCommitSha(sha: string): string {
  const clean = typeof sha === 'string' ? sha.trim() : '';
  if (!COMMIT_SHA_RE.test(clean)) {
    throw new GitHubApiError(
      400,
      'INVALID_COMMIT_SHA',
      'A valid full 40-to-64 character hexadecimal commit SHA is required. Branch refs are rejected for source pinning.'
    );
  }
  return clean.toLowerCase();
}

export function validateRepoFilePath(filePath: string): string {
  const clean = typeof filePath === 'string' ? filePath.trim() : '';
  if (
    !clean ||
    clean.length > 500 ||
    clean.startsWith('/') ||
    clean.endsWith('/') ||
    clean.includes('\\') ||
    clean.includes('?') ||
    clean.includes('#') ||
    /[\x00-\x1f\x7f]/.test(clean) ||
    /%(?:2e|2f|5c)/i.test(clean)
  ) {
    throw new GitHubApiError(
      400,
      'INVALID_FILE_PATH',
      'Invalid repository file path.'
    );
  }

  const segments = clean.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new GitHubApiError(
        400,
        'INVALID_FILE_PATH',
        'Repository file path contains forbidden traversal or empty segments.'
      );
    }
  }

  return segments.join('/');
}

export function validatePullRequestNumber(rawNumber: unknown): number {
  const clean =
    typeof rawNumber === 'number'
      ? Number.isInteger(rawNumber)
        ? String(rawNumber)
        : ''
      : typeof rawNumber === 'string'
      ? rawNumber.trim()
      : '';

  if (!POSITIVE_INT_RE.test(clean)) {
    throw new GitHubApiError(
      400,
      'INVALID_PULL_REQUEST_NUMBER',
      'Pull request number must be a positive integer.'
    );
  }

  const parsed = Number(clean);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 2_147_483_647) {
    throw new GitHubApiError(
      400,
      'INVALID_PULL_REQUEST_NUMBER',
      'Pull request number is out of valid range.'
    );
  }

  return parsed;
}

export function validatePullRequestState(rawState: unknown): GitHubPullRequestFilterState {
  if (rawState === undefined || rawState === null || rawState === '') {
    return 'open';
  }
  if (typeof rawState !== 'string') {
    throw new GitHubApiError(
      400,
      'INVALID_PULL_REQUEST_STATE',
      "Pull request state filter must be 'open', 'closed', or 'all'."
    );
  }
  const clean = rawState.trim().toLowerCase() as GitHubPullRequestFilterState;
  if (!VALID_PR_STATES.has(clean)) {
    throw new GitHubApiError(
      400,
      'INVALID_PULL_REQUEST_STATE',
      "Pull request state filter must be 'open', 'closed', or 'all'."
    );
  }
  return clean;
}

function sanitizeGitHubWebUrl(rawUrl: unknown, fallback: string): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return fallback;
  try {
    const parsed = new URL(rawUrl.trim());
    if (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'github.com' || parsed.hostname.endsWith('.github.com'))
    ) {
      return parsed.toString();
    }
    return fallback;
  } catch {
    return fallback;
  }
}

function sanitizeGitHubAvatarUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'avatars.githubusercontent.com' ||
        parsed.hostname === 'github.com' ||
        parsed.hostname.endsWith('.githubusercontent.com'))
    ) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico',
  '.pdf', '.zip', '.gz', '.tar', '.tgz', '.7z', '.rar',
  '.jar', '.apk', '.aab', '.dex', '.so', '.dll', '.exe',
  '.bin', '.class', '.pyc', '.pyo', '.pyd', '.whl',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.wav', '.mov', '.avi',
  '.sqlite', '.db', '.keystore', '.jks',
]);

const EXTENSION_LANGUAGE_MAP: Record<string, string> = {
  '.py': 'Python',
  '.pyw': 'Python (pyw)',
  '.pyi': 'Python Stub',
  '.kt': 'Kotlin',
  '.kts': 'Kotlin Script',
  '.java': 'Java',
  '.xml': 'XML',
  '.gradle': 'Gradle',
  '.ts': 'TypeScript',
  '.tsx': 'TypeScript JSX',
  '.js': 'JavaScript',
  '.jsx': 'JavaScript JSX',
  '.json': 'JSON',
  '.md': 'Markdown',
  '.yml': 'YAML',
  '.yaml': 'YAML',
  '.toml': 'TOML',
  '.ini': 'INI',
  '.cfg': 'Config',
  '.properties': 'Properties',
  '.sh': 'Shell',
  '.sql': 'SQL',
  '.txt': 'Text',
  '.html': 'HTML',
  '.css': 'CSS',
  '.c': 'C',
  '.cpp': 'C++',
  '.h': 'C/C++ Header',
  '.rs': 'Rust',
  '.go': 'Go',
};

export function classifyRepoFile(filePath: string): {
  isSupportedPython: boolean;
  isBinaryExtension: boolean;
  languageLabel: string;
} {
  const fileName = filePath.split('/').pop() || filePath;
  const lower = fileName.toLowerCase();
  const dotIdx = lower.lastIndexOf('.');
  const ext = dotIdx >= 0 ? lower.slice(dotIdx) : '';

  if (ext === '.py') {
    return {
      isSupportedPython: true,
      isBinaryExtension: false,
      languageLabel: 'Python',
    };
  }

  if (BINARY_EXTENSIONS.has(ext)) {
    return {
      isSupportedPython: false,
      isBinaryExtension: true,
      languageLabel: 'Binary',
    };
  }

  if (ext && EXTENSION_LANGUAGE_MAP[ext]) {
    return {
      isSupportedPython: false,
      isBinaryExtension: false,
      languageLabel: EXTENSION_LANGUAGE_MAP[ext],
    };
  }

  if (lower === 'dockerfile') {
    return { isSupportedPython: false, isBinaryExtension: false, languageLabel: 'Docker' };
  }
  if (lower === '.gitignore') {
    return { isSupportedPython: false, isBinaryExtension: false, languageLabel: 'Git Config' };
  }

  return {
    isSupportedPython: false,
    isBinaryExtension: false,
    languageLabel: ext ? ext.slice(1).toUpperCase() : 'Text / Other',
  };
}

export function parsePaginationParams(raw: {
  page?: unknown;
  perPage?: unknown;
  defaultPerPage?: number;
  maxPerPage?: number;
  maxPage?: number;
}): { page: number; perPage: number } {
  const defaultPerPage = raw.defaultPerPage ?? 20;
  const maxPerPage = raw.maxPerPage ?? 100;
  const maxPage = raw.maxPage ?? 1000;

  let page = 1;
  if (raw.page !== undefined && raw.page !== '') {
    const n = Number(raw.page);
    if (!Number.isInteger(n) || n < 1 || n > maxPage) {
      throw new GitHubApiError(
        400,
        'INVALID_PAGINATION',
        `page must be an integer between 1 and ${maxPage}.`
      );
    }
    page = n;
  }

  let perPage = defaultPerPage;
  if (raw.perPage !== undefined && raw.perPage !== '') {
    const n = Number(raw.perPage);
    if (!Number.isInteger(n) || n < 1 || n > maxPerPage) {
      throw new GitHubApiError(
        400,
        'INVALID_PAGINATION',
        `perPage must be an integer between 1 and ${maxPerPage}.`
      );
    }
    perPage = n;
  }

  return { page, perPage };
}

export function parseGitHubLinkHeader(
  linkHeader: string | null,
  currentPage: number,
  perPage: number
): GitHubPaginationInfo {
  let nextPage: number | null = null;
  let prevPage: number | null = null;
  let lastPage: number | null = null;

  if (linkHeader && typeof linkHeader === 'string') {
    for (const part of linkHeader.split(',')) {
      const match = part.match(/<([^>]+)>\s*;\s*rel="([^"]+)"/);
      if (!match) continue;
      const [, urlStr, rel] = match;
      try {
        const parsed = new URL(urlStr);
        const pageNum = Number(parsed.searchParams.get('page'));
        if (!Number.isInteger(pageNum) || pageNum < 1) continue;
        if (rel === 'next') nextPage = pageNum;
        else if (rel === 'prev') prevPage = pageNum;
        else if (rel === 'last') lastPage = pageNum;
      } catch {
        // Ignore malformed Link URL entries
      }
    }
  }

  if (prevPage === null && currentPage > 1) {
    prevPage = currentPage - 1;
  }

  return {
    page: currentPage,
    perPage,
    hasNextPage: nextPage !== null,
    hasPrevPage: currentPage > 1 && prevPage !== null,
    nextPage,
    prevPage,
    lastPage,
  };
}

function parseRateLimitHeaders(headers: Headers): GitHubRateLimitInfo {
  const remainingRaw = headers.get('x-ratelimit-remaining');
  const resetRaw = headers.get('x-ratelimit-reset');
  const remaining =
    remainingRaw !== null && remainingRaw.trim() !== '' && Number.isFinite(Number(remainingRaw))
      ? Number(remainingRaw)
      : null;
  const resetEpoch =
    resetRaw !== null && resetRaw.trim() !== '' && Number.isFinite(Number(resetRaw))
      ? Number(resetRaw)
      : null;
  return {
    remaining,
    resetAt: resetEpoch ? new Date(resetEpoch * 1000).toISOString() : null,
  };
}

async function resolveActiveAccessToken(
  store: ReviewStore,
  session: StoredGitHubSessionRecord,
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch
): Promise<string> {
  const config = getGitHubAuthConfig(env);
  if (!config.tokenSecret || !config.secretSeparationValid) {
    throw new GitHubApiError(
      503,
      'GITHUB_OAUTH_NOT_CONFIGURED',
      'GitHub server encryption keys are not properly configured.'
    );
  }

  // Proactively refresh if GitHub App user-to-server token is already past expiry
  if (session.tokenExpiresAt && Date.parse(session.tokenExpiresAt) <= Date.now() + 30_000) {
    const refreshed = await refreshSessionTokenIfPossible(store, session, env, fetchImpl);
    if (refreshed) return refreshed.accessToken;
  }

  try {
    return decryptGitHubToken(
      session.accessTokenEnc,
      config.tokenSecret,
      config.sessionSecret
    );
  } catch (err) {
    if (err instanceof GitHubAuthError) {
      throw new GitHubApiError(err.statusCode, err.code, err.message);
    }
    throw new GitHubApiError(
      401,
      'GITHUB_TOKEN_UNREADABLE',
      'Stored GitHub session token could not be read. Please reconnect GitHub.'
    );
  }
}

async function fetchGitHubReadOnlyJson<T>(opts: {
  url: string;
  store: ReviewStore;
  session: StoredGitHubSessionRecord;
  resourceContext?: 'repository' | 'pull_requests';
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<{ data: T; headers: Headers; rateLimit: GitHubRateLimitInfo }> {
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;

  let token = await resolveActiveAccessToken(opts.store, opts.session, env, fetchImpl);

  const execute = async (bearerToken: string): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GITHUB_API_TIMEOUT_MS);
    try {
      return await fetchImpl(opts.url, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${bearerToken}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'PRism-Code-Review',
        },
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        throw new GitHubApiError(
          504,
          'GITHUB_API_TIMEOUT',
          'GitHub API request timed out. Please retry.'
        );
      }
      throw new GitHubApiError(
        502,
        'GITHUB_API_UNREACHABLE',
        'Unable to reach GitHub API from PRism backend.'
      );
    } finally {
      clearTimeout(timer);
    }
  };

  let res = await execute(token);
  if (res.status === 401) {
    const refreshed = await refreshSessionTokenIfPossible(
      opts.store,
      opts.session,
      env,
      fetchImpl
    );
    if (refreshed) {
      token = refreshed.accessToken;
      res = await execute(token);
    }
  }

  const rateLimit = parseRateLimitHeaders(res.headers);

  if (res.status === 401) {
    await opts.store.deleteGitHubSession(opts.session.sessionId);
    throw new GitHubApiError(
      401,
      'GITHUB_TOKEN_EXPIRED',
      'Your GitHub App session has expired or was revoked. Please reconnect GitHub.'
    );
  }

  const contentLengthRaw = res.headers.get('content-length');
  if (contentLengthRaw && Number.isFinite(Number(contentLengthRaw))) {
    if (Number(contentLengthRaw) > MAX_GITHUB_API_RESPONSE_BYTES) {
      throw new GitHubApiError(
        413,
        'GITHUB_RESPONSE_TOO_LARGE',
        'GitHub API response exceeded the 5 MB safety limit.'
      );
    }
  }

  const rawText = await res.text();
  if (Buffer.byteLength(rawText, 'utf-8') > MAX_GITHUB_API_RESPONSE_BYTES) {
    throw new GitHubApiError(
      413,
      'GITHUB_RESPONSE_TOO_LARGE',
      'GitHub API response exceeded the 5 MB safety limit.'
    );
  }

  let body: (T & { message?: string }) | null = null;
  if (rawText.trim()) {
    try {
      body = JSON.parse(rawText) as T & { message?: string };
    } catch {
      body = null;
    }
  }

  if (res.status === 429 || (res.status === 403 && rateLimit.remaining === 0)) {
    const resetLabel = rateLimit.resetAt
      ? ` Rate limit resets at ${rateLimit.resetAt}.`
      : '';
    throw new GitHubApiError(
      429,
      'GITHUB_RATE_LIMITED',
      `GitHub API rate limit exceeded.${resetLabel}`,
      rateLimit.resetAt
    );
  }

  if (res.status === 403) {
    const default403 =
      opts.resourceContext === 'pull_requests'
        ? 'GitHub App installation or Pull requests (Read-only) permission approval is required to access pull requests. Check your GitHub App installation permissions and click Refresh Status.'
        : 'GitHub App installation or permission approval is required for this resource. Ensure the GitHub App is installed on the target account/repository with Contents (Read-only) and Metadata (Read-only) approved.';
    const upstreamMsg =
      typeof body?.message === 'string' && body.message.trim()
        ? body.message.trim().slice(0, 240)
        : '';
    throw new GitHubApiError(
      403,
      'GITHUB_PERMISSION_DENIED',
      opts.resourceContext === 'pull_requests' &&
        upstreamMsg.toLowerCase().includes('not accessible by integration')
        ? default403
        : upstreamMsg || default403
    );
  }

  if (res.status === 404) {
    throw new GitHubApiError(
      404,
      'GITHUB_RESOURCE_NOT_FOUND',
      opts.resourceContext === 'pull_requests'
        ? 'Repository or pull request was not found, or your GitHub App installation does not have access to it.'
        : 'Repository, commit, or file path was not found, or your GitHub App installation does not have access to it.'
    );
  }

  if (res.status === 409) {
    throw new GitHubApiError(
      409,
      'GITHUB_EMPTY_REPOSITORY',
      body?.message || 'Git repository or commit tree is currently empty.'
    );
  }

  if (res.status === 422) {
    const detailText =
      typeof body?.message === 'string' && body.message.trim()
        ? body.message.trim().slice(0, 240)
        : 'GitHub rejected the request parameters as unprocessable.';
    throw new GitHubApiError(422, 'GITHUB_UNPROCESSABLE_ENTITY', detailText);
  }

  if (!res.ok || body === null) {
    throw new GitHubApiError(
      res.status >= 500 ? 502 : res.status,
      'GITHUB_API_ERROR',
      body?.message || `GitHub API returned HTTP ${res.status}.`
    );
  }

  return { data: body as T, headers: res.headers, rateLimit };
}

interface RawGitHubRepo {
  id: number;
  name: string;
  full_name: string;
  owner?: { login?: string };
  description?: string | null;
  visibility?: string;
  private?: boolean;
  default_branch?: string;
  updated_at?: string;
  pushed_at?: string | null;
  html_url?: string;
  language?: string | null;
}

function mapRawRepo(r: RawGitHubRepo): GitHubRepositorySummary {
  const vis =
    r.visibility === 'private' || r.visibility === 'internal' || r.visibility === 'public'
      ? r.visibility
      : r.private
      ? 'private'
      : 'public';

  return {
    id: r.id,
    name: r.name,
    fullName: r.full_name,
    owner: r.owner?.login || r.full_name.split('/')[0] || '',
    description: r.description ?? null,
    visibility: vis,
    isPrivate: Boolean(r.private),
    defaultBranch: r.default_branch || 'main',
    updatedAt: r.updated_at || new Date().toISOString(),
    pushedAt: r.pushed_at ?? null,
    htmlUrl: r.html_url || `https://github.com/${r.full_name}`,
    language: r.language ?? null,
  };
}

export async function listUserRepositories(opts: {
  store: ReviewStore;
  session: StoredGitHubSessionRecord;
  page?: unknown;
  perPage?: unknown;
  q?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<{
  repositories: GitHubRepositorySummary[];
  pagination: GitHubPaginationInfo;
  rateLimit: GitHubRateLimitInfo;
  filteredByQuery: boolean;
}> {
  const { page, perPage } = parsePaginationParams({
    page: opts.page,
    perPage: opts.perPage,
    defaultPerPage: 20,
    maxPerPage: 100,
  });

  const cleanQuery = typeof opts.q === 'string' ? opts.q.trim().slice(0, 120).toLowerCase() : '';

  if (!cleanQuery) {
    const params = new URLSearchParams({
      sort: 'updated',
      direction: 'desc',
      affiliation: 'owner,collaborator,organization_member',
      per_page: String(perPage),
      page: String(page),
    });

    const { data, headers, rateLimit } = await fetchGitHubReadOnlyJson<RawGitHubRepo[]>({
      url: `${GITHUB_API_BASE}/user/repos?${params.toString()}`,
      store: opts.store,
      session: opts.session,
      env: opts.env,
      fetchImpl: opts.fetchImpl,
    });

    const repositories = Array.isArray(data) ? data.map(mapRawRepo) : [];
    const pagination = parseGitHubLinkHeader(headers.get('link'), page, perPage);

    return {
      repositories,
      pagination,
      rateLimit,
      filteredByQuery: false,
    };
  }

  // Server-side filtered search across accessible user/installation repositories
  // (avoids Search API's 30 req/min limit and preserves GitHub App installation scoping)
  const collected: GitHubRepositorySummary[] = [];
  let rateLimit: GitHubRateLimitInfo = { remaining: null, resetAt: null };
  const maxScanPages = 5;

  for (let scanPage = 1; scanPage <= maxScanPages; scanPage++) {
    const params = new URLSearchParams({
      sort: 'updated',
      direction: 'desc',
      affiliation: 'owner,collaborator,organization_member',
      per_page: '100',
      page: String(scanPage),
    });

    const res = await fetchGitHubReadOnlyJson<RawGitHubRepo[]>({
      url: `${GITHUB_API_BASE}/user/repos?${params.toString()}`,
      store: opts.store,
      session: opts.session,
      env: opts.env,
      fetchImpl: opts.fetchImpl,
    });
    rateLimit = res.rateLimit;

    const batch = Array.isArray(res.data) ? res.data.map(mapRawRepo) : [];
    collected.push(...batch);

    const linkInfo = parseGitHubLinkHeader(res.headers.get('link'), scanPage, 100);
    if (!linkInfo.hasNextPage || batch.length < 100) {
      break;
    }
  }

  const matched = collected.filter(
    (repo) =>
      repo.fullName.toLowerCase().includes(cleanQuery) ||
      (repo.description || '').toLowerCase().includes(cleanQuery)
  );

  const totalCount = matched.length;
  const lastPage = Math.max(1, Math.ceil(totalCount / perPage));
  const start = (page - 1) * perPage;
  const pagedRepos = matched.slice(start, start + perPage);

  return {
    repositories: pagedRepos,
    pagination: {
      page,
      perPage,
      hasNextPage: page < lastPage,
      hasPrevPage: page > 1,
      nextPage: page < lastPage ? page + 1 : null,
      prevPage: page > 1 ? page - 1 : null,
      lastPage,
      totalCount,
    },
    rateLimit,
    filteredByQuery: true,
  };
}

interface RawGitHubBranch {
  name: string;
  commit?: { sha?: string };
  protected?: boolean;
}

export async function listRepositoryBranches(opts: {
  store: ReviewStore;
  session: StoredGitHubSessionRecord;
  owner: string;
  repo: string;
  page?: unknown;
  perPage?: unknown;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<{
  branches: GitHubBranchSummary[];
  pagination: GitHubPaginationInfo;
  rateLimit: GitHubRateLimitInfo;
}> {
  const owner = validateOwnerOrRepoName(opts.owner, 'owner');
  const repo = validateOwnerOrRepoName(opts.repo, 'repo');
  const { page, perPage } = parsePaginationParams({
    page: opts.page,
    perPage: opts.perPage,
    defaultPerPage: 30,
    maxPerPage: 100,
  });

  const params = new URLSearchParams({
    per_page: String(perPage),
    page: String(page),
  });

  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repo
  )}/branches?${params.toString()}`;

  const { data, headers, rateLimit } = await fetchGitHubReadOnlyJson<RawGitHubBranch[]>({
    url,
    store: opts.store,
    session: opts.session,
    env: opts.env,
    fetchImpl: opts.fetchImpl,
  });

  const branches: GitHubBranchSummary[] = Array.isArray(data)
    ? data.map((b) => ({
        name: b.name,
        commitSha: b.commit?.sha || '',
        isProtected: Boolean(b.protected),
      }))
    : [];

  return {
    branches,
    pagination: parseGitHubLinkHeader(headers.get('link'), page, perPage),
    rateLimit,
  };
}

interface RawGitHubCommit {
  sha: string;
  html_url?: string;
  commit?: {
    message?: string;
    author?: {
      name?: string;
      date?: string;
    };
    committer?: {
      date?: string;
    };
  };
  author?: {
    login?: string;
    avatar_url?: string;
  } | null;
}

export async function listBranchCommits(opts: {
  store: ReviewStore;
  session: StoredGitHubSessionRecord;
  owner: string;
  repo: string;
  branch: string;
  page?: unknown;
  perPage?: unknown;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<{
  branch: string;
  commits: GitHubCommitSummary[];
  pagination: GitHubPaginationInfo;
  rateLimit: GitHubRateLimitInfo;
}> {
  const owner = validateOwnerOrRepoName(opts.owner, 'owner');
  const repo = validateOwnerOrRepoName(opts.repo, 'repo');
  const branch = validateBranchName(opts.branch);
  const { page, perPage } = parsePaginationParams({
    page: opts.page,
    perPage: opts.perPage,
    defaultPerPage: 20,
    maxPerPage: 100,
  });

  const params = new URLSearchParams({
    sha: branch,
    per_page: String(perPage),
    page: String(page),
  });

  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repo
  )}/commits?${params.toString()}`;

  const { data, headers, rateLimit } = await fetchGitHubReadOnlyJson<RawGitHubCommit[]>({
    url,
    store: opts.store,
    session: opts.session,
    env: opts.env,
    fetchImpl: opts.fetchImpl,
  });

  const commits: GitHubCommitSummary[] = Array.isArray(data)
    ? data.map((c) => {
        const message = c.commit?.message || '(no commit message)';
        const headline = message.split(/\r?\n/)[0] || '(no commit message)';
        return {
          sha: c.sha,
          shortSha: c.sha.slice(0, 7),
          message,
          headline,
          authorName: c.commit?.author?.name || c.author?.login || 'Unknown author',
          authorLogin: c.author?.login ?? null,
          authorAvatarUrl: c.author?.avatar_url ?? null,
          date: c.commit?.author?.date || c.commit?.committer?.date || null,
          htmlUrl: c.html_url || `https://github.com/${owner}/${repo}/commit/${c.sha}`,
        };
      })
    : [];

  return {
    branch,
    commits,
    pagination: parseGitHubLinkHeader(headers.get('link'), page, perPage),
    rateLimit,
  };
}

interface RawGitHubTreeNode {
  path?: string;
  mode?: string;
  type?: string;
  sha?: string;
  size?: number;
}

interface RawGitHubTreeResponse {
  sha?: string;
  truncated?: boolean;
  tree?: RawGitHubTreeNode[];
}

export async function getRepositoryTree(opts: {
  store: ReviewStore;
  session: StoredGitHubSessionRecord;
  owner: string;
  repo: string;
  commitSha: string;
  treeSha?: string;
  recursive?: boolean;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<GitHubRepositoryTreeResult> {
  const owner = validateOwnerOrRepoName(opts.owner, 'owner');
  const repo = validateOwnerOrRepoName(opts.repo, 'repo');
  const commitSha = validateCommitSha(opts.commitSha);
  const targetTreeSha = opts.treeSha ? validateCommitSha(opts.treeSha) : commitSha;
  const recursive = opts.recursive !== false;

  const query = recursive ? '?recursive=1' : '';
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repo
  )}/git/trees/${encodeURIComponent(targetTreeSha)}${query}`;

  const { data, rateLimit } = await fetchGitHubReadOnlyJson<RawGitHubTreeResponse>({
    url,
    store: opts.store,
    session: opts.session,
    env: opts.env,
    fetchImpl: opts.fetchImpl,
  });

  const rawTree = Array.isArray(data.tree) ? data.tree : [];
  const entries: GitHubTreeEntry[] = [];

  for (const node of rawTree) {
    if (!node || typeof node.path !== 'string' || !node.path.trim()) continue;
    if (node.type !== 'tree' && node.type !== 'blob') continue;
    const cleanPath = node.path.trim();
    const lastSlash = cleanPath.lastIndexOf('/');
    const name = lastSlash >= 0 ? cleanPath.slice(lastSlash + 1) : cleanPath;
    const parentPath = lastSlash >= 0 ? cleanPath.slice(0, lastSlash) : '';

    if (node.type === 'tree') {
      entries.push({
        path: cleanPath,
        name,
        parentPath,
        type: 'tree',
        sha: node.sha || '',
        size: null,
        languageLabel: 'Folder',
        isSupportedPython: false,
      });
    } else {
      const classified = classifyRepoFile(cleanPath);
      entries.push({
        path: cleanPath,
        name,
        parentPath,
        type: 'blob',
        sha: node.sha || '',
        size: typeof node.size === 'number' && Number.isFinite(node.size) ? node.size : null,
        languageLabel: classified.languageLabel,
        isSupportedPython: classified.isSupportedPython,
      });
    }
  }

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'tree' ? -1 : 1;
    return a.path.localeCompare(b.path);
  });

  const pythonFileCount = entries.filter((e) => e.type === 'blob' && e.isSupportedPython).length;

  return {
    owner,
    repo,
    commitSha,
    treeSha: data.sha || targetTreeSha,
    truncated: Boolean(data.truncated),
    entries,
    pythonFileCount,
    totalCount: entries.length,
    rateLimit,
  };
}

interface RawGitHubContentFile {
  type?: string;
  encoding?: string;
  size?: number;
  name?: string;
  path?: string;
  content?: string;
  sha?: string;
  html_url?: string;
}

export async function getRepositoryFileSource(opts: {
  store: ReviewStore;
  session: StoredGitHubSessionRecord;
  owner: string;
  repo: string;
  commitSha: string;
  path: string;
  branch?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<GitHubFileSource> {
  const owner = validateOwnerOrRepoName(opts.owner, 'owner');
  const repo = validateOwnerOrRepoName(opts.repo, 'repo');
  const commitSha = validateCommitSha(opts.commitSha);
  const cleanPath = validateRepoFilePath(opts.path);
  const cleanBranch = opts.branch ? validateBranchName(opts.branch) : null;

  const classified = classifyRepoFile(cleanPath);
  if (classified.isBinaryExtension) {
    throw new GitHubApiError(
      422,
      'BINARY_FILE_UNSUPPORTED',
      `Binary file '${cleanPath}' (${classified.languageLabel}) cannot be inspected or analyzed as source code.`
    );
  }
  if (!classified.isSupportedPython) {
    throw new GitHubApiError(
      422,
      'UNSUPPORTED_FILE_LANGUAGE',
      `${classified.languageLabel} file '${cleanPath}' is not supported by the deterministic Python 3.11 AST analyzer. Select a .py Python file.`
    );
  }

  const encodedPath = cleanPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');

  // Strictly pin `ref` to the validated immutable commitSha — never a moving branch
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repo
  )}/contents/${encodedPath}?ref=${encodeURIComponent(commitSha)}`;

  const { data, rateLimit } = await fetchGitHubReadOnlyJson<RawGitHubContentFile | unknown[]>({
    url,
    store: opts.store,
    session: opts.session,
    env: opts.env,
    fetchImpl: opts.fetchImpl,
  });

  if (Array.isArray(data) || !data || data.type !== 'file') {
    throw new GitHubApiError(
      400,
      'PATH_NOT_A_FILE',
      `'${cleanPath}' is not a regular file at commit ${commitSha.slice(0, 7)}.`
    );
  }

  if (typeof data.size === 'number' && data.size > MAX_SOURCE_FILE_BYTES) {
    throw new GitHubApiError(
      413,
      'FILE_TOO_LARGE',
      `File '${cleanPath}' (${data.size.toLocaleString()} bytes) exceeds PRism's 200 KB read-only analysis limit.`
    );
  }

  if (data.encoding === 'none' || (typeof data.size === 'number' && data.size > 0 && !data.content)) {
    throw new GitHubApiError(
      413,
      'FILE_TOO_LARGE',
      `File '${cleanPath}' exceeds GitHub Contents inline limit (200 KB max supported).`
    );
  }

  const base64Clean = typeof data.content === 'string' ? data.content.replace(/\s+/g, '') : '';
  const decodedBuffer = base64Clean ? Buffer.from(base64Clean, 'base64') : Buffer.alloc(0);

  if (decodedBuffer.byteLength > MAX_SOURCE_FILE_BYTES) {
    throw new GitHubApiError(
      413,
      'FILE_TOO_LARGE',
      `Decoded file '${cleanPath}' (${decodedBuffer.byteLength.toLocaleString()} bytes) exceeds the 200 KB limit.`
    );
  }

  if (decodedBuffer.includes(0)) {
    throw new GitHubApiError(
      422,
      'BINARY_FILE_UNSUPPORTED',
      `File '${cleanPath}' contains binary NUL bytes and cannot be inspected as Python source.`
    );
  }

  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(decodedBuffer);
  } catch {
    throw new GitHubApiError(
      422,
      'BINARY_FILE_UNSUPPORTED',
      `File '${cleanPath}' is not valid UTF-8 text and cannot be inspected as Python source.`
    );
  }

  const linesCount =
    content.length === 0 ? 0 : content.replace(/\r\n?/g, '\n').split('\n').length;
  const fileName = cleanPath.split('/').pop() || cleanPath;

  return {
    owner,
    repo,
    repoFullName: `${owner}/${repo}`,
    commitSha,
    branch: cleanBranch,
    path: cleanPath,
    fileName,
    sha: data.sha || commitSha,
    size: typeof data.size === 'number' ? data.size : decodedBuffer.byteLength,
    linesCount,
    language: 'python',
    content,
    htmlUrl:
      data.html_url ||
      `https://github.com/${owner}/${repo}/blob/${commitSha}/${encodedPath}`,
    rateLimit,
  };
}

interface RawGitHubPullRequest {
  id?: number;
  number?: number;
  title?: string;
  body?: string | null;
  state?: string;
  draft?: boolean;
  merged_at?: string | null;
  created_at?: string;
  updated_at?: string;
  html_url?: string;
  user?: {
    login?: string;
    avatar_url?: string | null;
    html_url?: string | null;
  } | null;
  base?: {
    ref?: string;
    sha?: string;
    repo?: { full_name?: string | null } | null;
  } | null;
  head?: {
    ref?: string;
    sha?: string;
    repo?: { full_name?: string | null } | null;
  } | null;
  changed_files?: number;
  additions?: number;
  deletions?: number;
  commits?: number;
}

function mapRawPullRequest(
  raw: RawGitHubPullRequest,
  owner: string,
  repo: string,
  pinnedAt: string
): GitHubPullRequestMetadata {
  if (!raw || typeof raw !== 'object' || typeof raw.number !== 'number' || !Number.isInteger(raw.number) || raw.number < 1) {
    throw new GitHubApiError(
      502,
      'GITHUB_INVALID_PR_METADATA',
      'GitHub returned malformed pull request metadata (missing PR number).'
    );
  }

  const baseShaRaw = raw.base?.sha;
  const headShaRaw = raw.head?.sha;
  if (typeof baseShaRaw !== 'string' || typeof headShaRaw !== 'string') {
    throw new GitHubApiError(
      502,
      'GITHUB_INVALID_PR_METADATA',
      `Pull request #${raw.number} is missing required base/head commit SHAs for pinning.`
    );
  }

  let baseSha: string;
  let headSha: string;
  try {
    baseSha = validateCommitSha(baseShaRaw);
    headSha = validateCommitSha(headShaRaw);
  } catch {
    throw new GitHubApiError(
      502,
      'GITHUB_INVALID_PR_METADATA',
      `Pull request #${raw.number} returned invalid base or head commit SHA.`
    );
  }

  const prState: 'open' | 'closed' = raw.state === 'closed' ? 'closed' : 'open';
  const mergedAt = typeof raw.merged_at === 'string' && raw.merged_at.trim() ? raw.merged_at : null;
  const fallbackPrUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pull/${raw.number}`;

  return {
    id: typeof raw.id === 'number' && Number.isFinite(raw.id) ? raw.id : raw.number,
    number: raw.number,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title : `Pull Request #${raw.number}`,
    body: typeof raw.body === 'string' ? raw.body : null,
    author: {
      login: raw.user?.login || 'ghost',
      avatarUrl: sanitizeGitHubAvatarUrl(raw.user?.avatar_url),
      htmlUrl: raw.user?.html_url
        ? sanitizeGitHubWebUrl(raw.user.html_url, 'https://github.com')
        : null,
    },
    state: prState,
    draft: Boolean(raw.draft),
    mergedAt,
    isMerged: Boolean(mergedAt),
    createdAt: raw.created_at || pinnedAt,
    updatedAt: raw.updated_at || raw.created_at || pinnedAt,
    baseBranch: typeof raw.base?.ref === 'string' && raw.base.ref.trim() ? raw.base.ref.trim() : 'main',
    headBranch: typeof raw.head?.ref === 'string' && raw.head.ref.trim() ? raw.head.ref.trim() : 'head',
    baseSha,
    headSha,
    baseRepoFullName: raw.base?.repo?.full_name ?? `${owner}/${repo}`,
    headRepoFullName: raw.head?.repo?.full_name ?? null,
    pinnedAt,
    htmlUrl: sanitizeGitHubWebUrl(raw.html_url, fallbackPrUrl),
    ...(typeof raw.changed_files === 'number' ? { changedFiles: raw.changed_files } : {}),
    ...(typeof raw.additions === 'number' ? { additions: raw.additions } : {}),
    ...(typeof raw.deletions === 'number' ? { deletions: raw.deletions } : {}),
    ...(typeof raw.commits === 'number' ? { commitsCount: raw.commits } : {}),
  };
}

export async function listRepositoryPullRequests(opts: {
  store: ReviewStore;
  session: StoredGitHubSessionRecord;
  owner: string;
  repo: string;
  state?: unknown;
  page?: unknown;
  perPage?: unknown;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<{
  owner: string;
  repo: string;
  repoFullName: string;
  state: GitHubPullRequestFilterState;
  pullRequests: GitHubPullRequestMetadata[];
  pagination: GitHubPaginationInfo;
  rateLimit: GitHubRateLimitInfo;
}> {
  const owner = validateOwnerOrRepoName(opts.owner, 'owner');
  const repo = validateOwnerOrRepoName(opts.repo, 'repo');
  const state = validatePullRequestState(opts.state);
  const { page, perPage } = parsePaginationParams({
    page: opts.page,
    perPage: opts.perPage,
    defaultPerPage: 20,
    maxPerPage: MAX_PR_PER_PAGE,
    maxPage: MAX_PR_PAGE,
  });

  const params = new URLSearchParams({
    state,
    sort: 'updated',
    direction: 'desc',
    per_page: String(perPage),
    page: String(page),
  });

  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repo
  )}/pulls?${params.toString()}`;

  const { data, headers, rateLimit } = await fetchGitHubReadOnlyJson<RawGitHubPullRequest[]>({
    url,
    store: opts.store,
    session: opts.session,
    resourceContext: 'pull_requests',
    env: opts.env,
    fetchImpl: opts.fetchImpl,
  });

  if (!Array.isArray(data)) {
    throw new GitHubApiError(
      502,
      'GITHUB_INVALID_PR_METADATA',
      'GitHub returned an unexpected response format while listing pull requests.'
    );
  }

  const pinnedAt = new Date().toISOString();
  const pullRequests = data.map((raw) => mapRawPullRequest(raw, owner, repo, pinnedAt));

  return {
    owner,
    repo,
    repoFullName: `${owner}/${repo}`,
    state,
    pullRequests,
    pagination: parseGitHubLinkHeader(headers.get('link'), page, perPage),
    rateLimit,
  };
}

export async function getRepositoryPullRequest(opts: {
  store: ReviewStore;
  session: StoredGitHubSessionRecord;
  owner: string;
  repo: string;
  pullNumber: unknown;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<{
  owner: string;
  repo: string;
  repoFullName: string;
  pullRequest: GitHubPullRequestMetadata;
  rateLimit: GitHubRateLimitInfo;
}> {
  const owner = validateOwnerOrRepoName(opts.owner, 'owner');
  const repo = validateOwnerOrRepoName(opts.repo, 'repo');
  const pullNumber = validatePullRequestNumber(opts.pullNumber);

  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repo
  )}/pulls/${pullNumber}`;

  const { data, rateLimit } = await fetchGitHubReadOnlyJson<RawGitHubPullRequest>({
    url,
    store: opts.store,
    session: opts.session,
    resourceContext: 'pull_requests',
    env: opts.env,
    fetchImpl: opts.fetchImpl,
  });

  const pinnedAt = new Date().toISOString();
  const pullRequest = mapRawPullRequest(data, owner, repo, pinnedAt);

  return {
    owner,
    repo,
    repoFullName: `${owner}/${repo}`,
    pullRequest,
    rateLimit,
  };
}

interface RawGitHubPullRequestFile {
  sha?: string | null;
  filename?: string;
  previous_filename?: string | null;
  status?: string;
  additions?: number;
  deletions?: number;
  changes?: number;
  patch?: string | null;
}

function mapRawPullRequestFile(raw: RawGitHubPullRequestFile): GitHubPullRequestChangedFile {
  if (!raw || typeof raw !== 'object') {
    throw new GitHubApiError(
      502,
      'GITHUB_INVALID_PR_FILES',
      'GitHub returned a malformed pull request changed-file entry.'
    );
  }

  const filename = validateRepoFilePath(typeof raw.filename === 'string' ? raw.filename : '');
  const previousFilename =
    typeof raw.previous_filename === 'string' && raw.previous_filename.trim() !== ''
      ? validateRepoFilePath(raw.previous_filename)
      : null;

  const rawStatus = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : '';
  if (!VALID_PR_FILE_STATUSES.has(rawStatus as GitHubPullRequestFileStatus)) {
    throw new GitHubApiError(
      502,
      'GITHUB_INVALID_PR_FILES',
      `Pull request file '${filename}' reported an unrecognized status '${rawStatus || 'unknown'}'.`
    );
  }
  const status = rawStatus as GitHubPullRequestFileStatus;

  const additions =
    typeof raw.additions === 'number' && Number.isFinite(raw.additions) && raw.additions >= 0
      ? Math.trunc(raw.additions)
      : 0;
  const deletions =
    typeof raw.deletions === 'number' && Number.isFinite(raw.deletions) && raw.deletions >= 0
      ? Math.trunc(raw.deletions)
      : 0;
  const changes =
    typeof raw.changes === 'number' && Number.isFinite(raw.changes) && raw.changes >= 0
      ? Math.trunc(raw.changes)
      : additions + deletions;

  const sha =
    typeof raw.sha === 'string' && COMMIT_SHA_RE.test(raw.sha.trim())
      ? raw.sha.trim().toLowerCase()
      : null;

  const classified = classifyRepoFile(filename);
  const isDeleted = status === 'removed';
  const isRenamed = status === 'renamed';
  const rawPatch = typeof raw.patch === 'string' ? raw.patch : null;

  let isBinary = classified.isBinaryExtension;
  let patch: string | null = null;
  let patchAvailable = false;
  let patchUnavailableReason: GitHubDiffPatchUnavailableReason | null = null;
  let diff: GitHubPullRequestChangedFile['diff'] = null;

  if (rawPatch !== null && rawPatch.length > 0) {
    if (isBinaryDiffPatch(rawPatch) || (classified.isBinaryExtension && !rawPatch.includes('@@'))) {
      isBinary = true;
      patchUnavailableReason = 'binary-file';
    } else if (Buffer.byteLength(rawPatch, 'utf-8') > MAX_FILE_PATCH_BYTES) {
      patchUnavailableReason = 'patch-too-large';
    } else {
      try {
        diff = parseUnifiedDiff(rawPatch);
      } catch (err) {
        if (err instanceof UnifiedDiffParseError) {
          throw new GitHubApiError(
            502,
            'INVALID_UNIFIED_DIFF',
            `Unified diff patch for '${filename}' could not be parsed: ${err.message}`
          );
        }
        throw err;
      }
      isBinary = false;
      patch = rawPatch;
      patchAvailable = true;
    }
  } else {
    if (classified.isBinaryExtension) {
      patchUnavailableReason = 'binary-file';
    } else if (isRenamed && changes === 0) {
      patchUnavailableReason = 'rename-without-diff';
    } else {
      patchUnavailableReason = 'patch-omitted';
    }
  }

  return {
    filename,
    previousFilename,
    status,
    additions,
    deletions,
    changes,
    sha,
    patch,
    patchAvailable,
    patchUnavailableReason,
    isBinary,
    isDeleted,
    isRenamed,
    isSupportedPython: classified.isSupportedPython,
    languageLabel: classified.languageLabel,
    diff,
  };
}

export async function getRepositoryPullRequestFiles(opts: {
  store: ReviewStore;
  session: StoredGitHubSessionRecord;
  owner: string;
  repo: string;
  pullNumber: unknown;
  page?: unknown;
  perPage?: unknown;
  prefetchedPullRequest?: GitHubPullRequestMetadata;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<GitHubPullRequestFilesResult> {
  const owner = validateOwnerOrRepoName(opts.owner, 'owner');
  const repo = validateOwnerOrRepoName(opts.repo, 'repo');
  const pullNumber = validatePullRequestNumber(opts.pullNumber);
  const { page, perPage } = parsePaginationParams({
    page: opts.page,
    perPage: opts.perPage,
    defaultPerPage: 30,
    maxPerPage: MAX_PR_FILES_PER_PAGE,
    maxPage: MAX_PR_FILES_PAGE,
  });

  // Pin immutable baseSha & headSha once before listing changed files
  const pinnedPullRequest =
    opts.prefetchedPullRequest ??
    (
      await getRepositoryPullRequest({
        store: opts.store,
        session: opts.session,
        owner,
        repo,
        pullNumber,
        env: opts.env,
        fetchImpl: opts.fetchImpl,
      })
    ).pullRequest;

  const activeSession = (await opts.store.getGitHubSession(opts.session.sessionId)) ?? opts.session;
  const params = new URLSearchParams({
    per_page: String(perPage),
    page: String(page),
  });

  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(
    repo
  )}/pulls/${pullNumber}/files?${params.toString()}`;

  const { data, headers, rateLimit } = await fetchGitHubReadOnlyJson<RawGitHubPullRequestFile[]>({
    url,
    store: opts.store,
    session: activeSession,
    resourceContext: 'pull_requests',
    env: opts.env,
    fetchImpl: opts.fetchImpl,
  });

  if (!Array.isArray(data)) {
    throw new GitHubApiError(
      502,
      'GITHUB_INVALID_PR_FILES',
      'GitHub returned an unexpected response format while fetching pull request changed files.'
    );
  }

  const files = data.map(mapRawPullRequestFile);
  const patchAvailableCount = files.filter((f) => f.patchAvailable).length;
  const patchUnavailableCount = files.length - patchAvailableCount;
  const pythonChangedCount = files.filter((f) => f.isSupportedPython).length;
  const totalAdditions = files.reduce((sum, f) => sum + f.additions, 0);
  const totalDeletions = files.reduce((sum, f) => sum + f.deletions, 0);
  const totalChangedLinesInPage = files.reduce(
    (sum, f) => sum + (f.diff ? f.diff.changedLineNumbers.length : 0),
    0
  );

  const result: GitHubPullRequestFilesResult = {
    owner,
    repo,
    repoFullName: `${owner}/${repo}`,
    pullNumber,
    baseBranch: pinnedPullRequest.baseBranch,
    headBranch: pinnedPullRequest.headBranch,
    baseSha: pinnedPullRequest.baseSha,
    headSha: pinnedPullRequest.headSha,
    pinnedAt: pinnedPullRequest.pinnedAt,
    files,
    summary: {
      fileCount: files.length,
      patchAvailableCount,
      patchUnavailableCount,
      pythonChangedCount,
      totalAdditions,
      totalDeletions,
      totalChangedLinesInPage,
    },
    pagination: parseGitHubLinkHeader(headers.get('link'), page, perPage),
    rateLimit,
  };

  if (Buffer.byteLength(JSON.stringify(result), 'utf-8') > MAX_PR_FILES_RESPONSE_BYTES) {
    throw new GitHubApiError(
      413,
      'PR_FILES_RESPONSE_TOO_LARGE',
      'Pull request changed-files payload exceeded the 2 MB response safety limit. Request a smaller perPage size.'
    );
  }

  return result;
}

function sendGitHubApiError(res: ExpressResponse, err: unknown, fallbackMessage: string) {
  if (err instanceof GitHubApiError) {
    if (err.code === 'GITHUB_TOKEN_EXPIRED' || err.code === 'GITHUB_TOKEN_UNREADABLE') {
      res.setHeader('Set-Cookie', serializeSecureCookie(SESSION_COOKIE_NAME, '', 0));
    }
    res.status(err.statusCode).json({
      code: err.code,
      message: err.message,
      ...(err.rateLimitResetAt ? { rateLimitResetAt: err.rateLimitResetAt } : {}),
    });
    return;
  }
  if (err instanceof ReviewStoreError) {
    res.status(err.statusCode).json({
      code: err.code,
      message: err.message,
    });
    return;
  }
  res.status(500).json({
    code: 'GITHUB_API_BRIDGE_ERROR',
    message: fallbackMessage,
  });
}

export type AnalyzePythonBridgeFn = typeof executePythonAnalysisBridge;
export type ExplainFindingsFn = typeof explainFindingsWithGemini;
export type SummarizePullRequestFn = typeof summarizePullRequestWithGemini;
export type GenerateReadinessRecommendationsFn = typeof generateReadinessRecommendationsWithGemini;

const FATAL_GITHUB_PR_ERROR_CODES = new Set([
  'GITHUB_TOKEN_EXPIRED',
  'GITHUB_TOKEN_UNREADABLE',
  'GITHUB_OAUTH_NOT_CONFIGURED',
  'GITHUB_RATE_LIMITED',
  'GITHUB_PERMISSION_DENIED',
  'GITHUB_API_TIMEOUT',
  'GITHUB_API_UNREACHABLE',
]);

export function classifyFindingsAgainstDiff(
  findings: readonly CodeFinding[],
  file: Pick<GitHubPullRequestChangedFile, 'patchAvailable' | 'diff'>
): CodeFinding[] {
  if (!file.patchAvailable || !file.diff) {
    return findings.map((finding) => ({
      ...finding,
      diffScope: 'patch-unavailable' as FindingDiffScope,
      diffLineKind: null,
    }));
  }

  const addedSet = new Set<number>(file.diff.addedLineNumbers);
  const modifiedSet = new Set<number>(file.diff.modifiedLineNumbers);
  const changedSet = new Set<number>(file.diff.changedLineNumbers);

  return findings.map((finding) => {
    if (addedSet.has(finding.line)) {
      return {
        ...finding,
        diffScope: 'in-diff' as FindingDiffScope,
        diffLineKind: 'added' as FindingDiffLineKind,
      };
    }
    if (modifiedSet.has(finding.line) || changedSet.has(finding.line)) {
      return {
        ...finding,
        diffScope: 'in-diff' as FindingDiffScope,
        diffLineKind: 'modified' as FindingDiffLineKind,
      };
    }
    return {
      ...finding,
      diffScope: 'context-preexisting' as FindingDiffScope,
      diffLineKind: null,
    };
  });
}

export function comparePullRequestFileRevisions(opts: {
  repoFullName: string;
  baseFilePath: string;
  headFilePath: string;
  isRenamed: boolean;
  baseSha: string;
  headSha: string;
  baseBlobSha: string | null;
  baseRun: AnalysisRun;
  headRun: AnalysisRun;
}): PullRequestDifferentialResult {
  if (
    opts.baseRun.repoFullName !== opts.repoFullName ||
    opts.headRun.repoFullName !== opts.repoFullName
  ) {
    throw new GitHubApiError(
      500,
      'INVALID_DIFFERENTIAL_COMPARISON',
      'Cannot compute differential comparison across different repositories.'
    );
  }

  if (opts.baseFilePath !== opts.headFilePath && !opts.isRenamed) {
    throw new GitHubApiError(
      500,
      'INVALID_DIFFERENTIAL_COMPARISON',
      `Cannot compare mismatched file paths '${opts.baseFilePath}' and '${opts.headFilePath}' without explicit rename provenance.`
    );
  }

  if (
    (opts.baseRun.filePath && opts.baseRun.filePath !== opts.baseFilePath) ||
    (opts.headRun.filePath && opts.headRun.filePath !== opts.headFilePath)
  ) {
    throw new GitHubApiError(
      500,
      'INVALID_DIFFERENTIAL_COMPARISON',
      'Analysis run file provenance does not match expected pull request comparison paths.'
    );
  }

  const comparison = compareSavedReviews(opts.baseRun, opts.headRun);
  const s = comparison.summary;
  const message = `Compared base (${opts.baseSha.slice(0, 7)}) -> head (${opts.headSha.slice(
    0,
    7
  )}): ${s.newCount} new, ${s.resolvedCount} resolved, ${s.persistentCount} persistent, ${
    s.severityChangedCount
  } severity-changed.`;

  return {
    status: 'compared',
    reason: 'compared',
    message,
    baseFilePath: opts.baseFilePath,
    headFilePath: opts.headFilePath,
    baseCommitSha: opts.baseSha,
    headCommitSha: opts.headSha,
    baseBlobSha: opts.baseBlobSha,
    comparison,
  };
}

function buildStampedPullRequestRun(opts: {
  rawAnalysis: Record<string, unknown>;
  owner: string;
  repo: string;
  pullNumber: number;
  baseBranch: string;
  headBranch: string;
  baseSha: string;
  headSha: string;
  commitSha: string;
  branch: string;
  filePath: string;
  blobSha: string;
  code: string;
  findings: CodeFinding[];
}): AnalysisRun {
  const r = opts.rawAnalysis;
  const repoFullName = `${opts.owner}/${opts.repo}`;
  return {
    id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `run-${randomUUID().slice(0, 8)}`,
    title: `${repoFullName} · PR #${opts.pullNumber} · ${opts.filePath} @ ${opts.commitSha.slice(0, 7)}`,
    fileName: opts.filePath,
    language: 'python',
    source: (typeof r.source === 'string' && r.source.trim()
      ? r.source
      : 'Python 3.11 AST Engine') as AnalysisRun['source'],
    engine:
      typeof r.engine === 'string' && r.engine.trim() ? r.engine : 'Python 3.11 AST Engine',
    timestamp:
      typeof r.timestamp === 'string' && r.timestamp.trim()
        ? r.timestamp
        : new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC',
    linesAnalyzed:
      typeof r.linesAnalyzed === 'number' && Number.isFinite(r.linesAnalyzed)
        ? Math.max(0, Math.floor(r.linesAnalyzed))
        : opts.code.length === 0
        ? 0
        : opts.code.replace(/\r\n?/g, '\n').split('\n').length,
    durationMs:
      typeof r.durationMs === 'number' && Number.isFinite(r.durationMs)
        ? Math.max(0, Math.floor(r.durationMs))
        : 1,
    qualityScore:
      typeof r.qualityScore === 'number' && Number.isFinite(r.qualityScore)
        ? Math.min(100, Math.max(0, Math.floor(r.qualityScore)))
        : 100,
    code: opts.code,
    findings: opts.findings,
    status: (r.status === 'blocked' || r.status === 'changes-requested' || r.status === 'passed'
      ? r.status
      : 'passed') as AnalysisRun['status'],
    sourceType: 'github',
    repoFullName,
    repoOwner: opts.owner,
    repoName: opts.repo,
    pullNumber: opts.pullNumber,
    branch: opts.branch,
    baseBranch: opts.baseBranch,
    headBranch: opts.headBranch,
    commitSha: opts.commitSha,
    baseSha: opts.baseSha,
    headSha: opts.headSha,
    filePath: opts.filePath,
    sourceRevision: opts.blobSha,
  };
}

function normalizeAnalyzePathsInput(rawPaths: unknown): string[] | undefined {
  if (rawPaths === undefined) return undefined;
  if (!Array.isArray(rawPaths) || rawPaths.length === 0) {
    throw new GitHubApiError(
      400,
      'INVALID_PR_ANALYZE_PATHS',
      'paths must be a non-empty array of repository file paths.'
    );
  }
  if (rawPaths.length > MAX_PR_ANALYZE_FILES) {
    throw new GitHubApiError(
      400,
      'TOO_MANY_PR_ANALYZE_FILES',
      `A maximum of ${MAX_PR_ANALYZE_FILES} file paths can be requested per pull request analysis.`
    );
  }

  const seen = new Set<string>();
  const validated: string[] = [];
  for (const item of rawPaths) {
    if (typeof item !== 'string') {
      throw new GitHubApiError(
        400,
        'INVALID_FILE_PATH',
        'Every entry in paths must be a string repository file path.'
      );
    }
    const clean = validateRepoFilePath(item);
    if (!seen.has(clean)) {
      seen.add(clean);
      validated.push(clean);
    }
  }
  return validated;
}

export async function analyzePullRequestFiles(opts: {
  store: ReviewStore;
  session: StoredGitHubSessionRecord;
  owner: string;
  repo: string;
  pullNumber: unknown;
  paths?: unknown;
  enabledRuleIds?: unknown;
  ruleSeverities?: unknown;
  page?: unknown;
  perPage?: unknown;
  includeBaseComparison?: boolean;
  includeAiExplanations?: boolean;
  includeAiSummary?: boolean;
  includeAiReadiness?: boolean;
  signal?: AbortSignal;
  analyzePython?: AnalyzePythonBridgeFn;
  explainFindings?: ExplainFindingsFn;
  summarizePullRequest?: SummarizePullRequestFn;
  generateReadinessRecommendations?: GenerateReadinessRecommendationsFn;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  webhookDeps?: WebhookDispatchRuntimeDeps;
}): Promise<PullRequestAnalyzeResponse> {
  const owner = validateOwnerOrRepoName(opts.owner, 'owner');
  const repo = validateOwnerOrRepoName(opts.repo, 'repo');
  const pullNumber = validatePullRequestNumber(opts.pullNumber);
  const { page, perPage } = parsePaginationParams({
    page: opts.page,
    perPage: opts.perPage,
    defaultPerPage: 30,
    maxPerPage: MAX_PR_FILES_PER_PAGE,
    maxPage: MAX_PR_FILES_PAGE,
  });
  const requestedPaths = normalizeAnalyzePathsInput(opts.paths);

  const enabledRuleIds = Array.isArray(opts.enabledRuleIds)
    ? opts.enabledRuleIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : undefined;
  const ruleSeverities =
    opts.ruleSeverities &&
    typeof opts.ruleSeverities === 'object' &&
    !Array.isArray(opts.ruleSeverities)
      ? Object.fromEntries(
          Object.entries(opts.ruleSeverities as Record<string, unknown>).filter(
            (entry): entry is [string, string] =>
              typeof entry[0] === 'string' && typeof entry[1] === 'string'
          )
        )
      : undefined;

  const includeBaseComparison = opts.includeBaseComparison !== false;
  const includeAiExplanations = opts.includeAiExplanations === true;
  const shouldSummarizePr = opts.includeAiSummary ?? includeAiExplanations;
  const shouldGenerateReadinessAi = opts.includeAiReadiness ?? shouldSummarizePr;
  const analyzeBridge = opts.analyzePython ?? executePythonAnalysisBridge;
  const explainFn = opts.explainFindings ?? explainFindingsWithGemini;
  const summarizePrFn = opts.summarizePullRequest ?? summarizePullRequestWithGemini;
  const readinessAiFn =
    opts.generateReadinessRecommendations ?? generateReadinessRecommendationsWithGemini;

  // Step 1: Retrieve PR metadata ONCE and pin immutable baseSha & headSha
  const prMeta = await getRepositoryPullRequest({
    store: opts.store,
    session: opts.session,
    owner,
    repo,
    pullNumber,
    env: opts.env,
    fetchImpl: opts.fetchImpl,
  });
  const pr = prMeta.pullRequest;
  const baseSha = pr.baseSha;
  const headSha = pr.headSha;
  const repoFullName = `${owner}/${repo}`;

  // Step 2: Retrieve changed files via existing Phase 4.2 pipeline using pinned PR metadata
  const currentSession = async () =>
    (await opts.store.getGitHubSession(opts.session.sessionId)) ?? opts.session;
  const firstFilesPage = await getRepositoryPullRequestFiles({
    store: opts.store,
    session: await currentSession(),
    owner,
    repo,
    pullNumber,
    page,
    perPage,
    prefetchedPullRequest: pr,
    env: opts.env,
    fetchImpl: opts.fetchImpl,
  });

  let latestPagination = firstFilesPage.pagination;
  let latestRateLimit = firstFilesPage.rateLimit;
  const changedFilesByPath = new Map<string, GitHubPullRequestChangedFile>();
  for (const f of firstFilesPage.files) {
    changedFilesByPath.set(f.filename, f);
  }

  // If specific paths were requested without a pinned page, allow bounded multi-page scan to locate them
  if (requestedPaths && opts.page === undefined) {
    let scanPage = page;
    let hasNext = firstFilesPage.pagination.hasNextPage;
    while (
      hasNext &&
      scanPage < MAX_PR_SCAN_PAGES_FOR_PATHS &&
      requestedPaths.some((p) => !changedFilesByPath.has(p))
    ) {
      scanPage += 1;
      const nextPageRes = await getRepositoryPullRequestFiles({
        store: opts.store,
        session: await currentSession(),
        owner,
        repo,
        pullNumber,
        page: scanPage,
        perPage,
        prefetchedPullRequest: pr,
        env: opts.env,
        fetchImpl: opts.fetchImpl,
      });
      latestRateLimit = nextPageRes.rateLimit;
      for (const f of nextPageRes.files) {
        changedFilesByPath.set(f.filename, f);
      }
      hasNext = nextPageRes.pagination.hasNextPage;
      if (nextPageRes.files.length === 0) break;
    }
  }

  let targetFiles: GitHubPullRequestChangedFile[];
  if (requestedPaths) {
    const missing = requestedPaths.filter((p) => !changedFilesByPath.has(p));
    if (missing.length > 0) {
      throw new GitHubApiError(
        404,
        'PR_FILE_NOT_IN_PULL_REQUEST',
        `Requested path(s) are not part of Pull Request #${pullNumber}: ${missing.join(', ')}.`
      );
    }
    targetFiles = requestedPaths.map((p) => changedFilesByPath.get(p)!);
  } else {
    targetFiles = firstFilesPage.files;
  }

  const fileResults: PullRequestFileAnalysisResult[] = [];
  let analyzedPythonCount = 0;
  const perFileAiTimeoutMs = resolveGeminiTimeoutMs(undefined, opts.env);
  const prAiDeadlineAt =
    Date.now() + Math.min(165_000, Math.max(perFileAiTimeoutMs, perFileAiTimeoutMs * 2));
  let nonRetryableAiConfigError: { code: string; message: string; model: string } | null = null;

  for (const file of targetFiles) {
    const baseCommonFields = {
      filename: file.filename,
      previousFilename: file.previousFilename,
      fileStatus: file.status,
      languageLabel: file.languageLabel,
      isSupportedPython: file.isSupportedPython,
      isBinary: file.isBinary,
      isDeleted: file.isDeleted,
      isRenamed: file.isRenamed,
      patchAvailable: file.patchAvailable,
      patchUnavailableReason: file.patchUnavailableReason,
      blobSha: file.sha,
      changedLineNumbers: file.diff ? file.diff.changedLineNumbers : [],
      addedLineNumbers: file.diff ? file.diff.addedLineNumbers : [],
      modifiedLineNumbers: file.diff ? file.diff.modifiedLineNumbers : [],
    };

    const makeSkipped = (
      code: string,
      message: string
    ): PullRequestFileAnalysisResult => ({
      ...baseCommonFields,
      analysisStatus: 'skipped',
      skipOrErrorCode: code,
      skipOrErrorMessage: message,
      analysisRun: null,
      findingCounts: { total: 0, inDiff: 0, contextPreexisting: 0, patchUnavailable: 0 },
      differential: null,
      aiExplanations: { status: 'not-requested' },
    });

    if (file.isDeleted) {
      fileResults.push(
        makeSkipped(
          'DELETED_FILE',
          `File '${file.filename}' was deleted in PR #${pullNumber} and has no head source to analyze.`
        )
      );
      continue;
    }

    if (file.isBinary) {
      fileResults.push(
        makeSkipped(
          'BINARY_FILE_UNSUPPORTED',
          `Binary file '${file.filename}' (${file.languageLabel}) is excluded from AST analysis.`
        )
      );
      continue;
    }

    if (!file.isSupportedPython) {
      fileResults.push(
        makeSkipped(
          'UNSUPPORTED_FILE_LANGUAGE',
          `${file.languageLabel} file '${file.filename}' is skipped because the deterministic AST analyzer supports Python (.py) files.`
        )
      );
      continue;
    }

    if (analyzedPythonCount >= MAX_PR_ANALYZE_FILES) {
      fileResults.push(
        makeSkipped(
          'MAX_ANALYZE_FILES_EXCEEDED',
          `Skipped '${file.filename}' because at most ${MAX_PR_ANALYZE_FILES} Python files are analyzed per request.`
        )
      );
      continue;
    }

    analyzedPythonCount += 1;

    // Fetch head file strictly at pinned headSha
    let headSource: GitHubFileSource;
    try {
      headSource = await getRepositoryFileSource({
        store: opts.store,
        session: await currentSession(),
        owner,
        repo,
        commitSha: headSha,
        path: file.filename,
        branch: pr.headBranch,
        env: opts.env,
        fetchImpl: opts.fetchImpl,
      });
      latestRateLimit = headSource.rateLimit;
    } catch (err) {
      if (err instanceof GitHubApiError && FATAL_GITHUB_PR_ERROR_CODES.has(err.code)) {
        throw err;
      }
      fileResults.push({
        ...baseCommonFields,
        analysisStatus: 'error',
        skipOrErrorCode: err instanceof GitHubApiError ? err.code : 'HEAD_SOURCE_FETCH_FAILED',
        skipOrErrorMessage:
          err instanceof Error
            ? err.message
            : `Failed to fetch head source for '${file.filename}' at commit ${headSha.slice(0, 7)}.`,
        analysisRun: null,
        findingCounts: { total: 0, inDiff: 0, contextPreexisting: 0, patchUnavailable: 0 },
        differential: null,
        aiExplanations: { status: 'not-requested' },
      });
      continue;
    }

    if (!headSource.content.trim()) {
      fileResults.push(
        makeSkipped(
          'EMPTY_INPUT',
          `Python file '${file.filename}' at head commit ${headSha.slice(0, 7)} is empty and has no statements to analyze.`
        )
      );
      continue;
    }

    // Analyze full head Python file with deterministic Python 3.11 AST analyzer
    const headAnalyzeRes = await analyzeBridge({
      code: headSource.content,
      language: 'python',
      file_name: file.filename,
      enabled_rule_ids: enabledRuleIds,
      rule_severities: ruleSeverities,
    });

    if (!headAnalyzeRes.ok) {
      fileResults.push({
        ...baseCommonFields,
        blobSha: headSource.sha,
        analysisStatus: 'error',
        skipOrErrorCode: headAnalyzeRes.code,
        skipOrErrorMessage: headAnalyzeRes.message,
        analysisRun: null,
        findingCounts: { total: 0, inDiff: 0, contextPreexisting: 0, patchUnavailable: 0 },
        differential: null,
        aiExplanations: { status: 'not-requested' },
      });
      continue;
    }

    const rawHeadFindings = Array.isArray(headAnalyzeRes.data.findings)
      ? (headAnalyzeRes.data.findings as CodeFinding[])
      : [];
    const classifiedFindings = classifyFindingsAgainstDiff(rawHeadFindings, file);

    const headRun = buildStampedPullRequestRun({
      rawAnalysis: headAnalyzeRes.data,
      owner,
      repo,
      pullNumber,
      baseBranch: pr.baseBranch,
      headBranch: pr.headBranch,
      baseSha,
      headSha,
      commitSha: headSha,
      branch: pr.headBranch,
      filePath: file.filename,
      blobSha: headSource.sha,
      code: headSource.content,
      findings: classifiedFindings,
    });

    // Optional differential base-vs-head comparison
    let differential: PullRequestDifferentialResult;
    if (!includeBaseComparison) {
      differential = {
        status: 'unavailable',
        reason: 'disabled',
        message: 'Base commit comparison was disabled for this request.',
        baseFilePath: file.isRenamed ? file.previousFilename : file.filename,
        headFilePath: file.filename,
        baseCommitSha: baseSha,
        headCommitSha: headSha,
        baseBlobSha: null,
        comparison: null,
      };
    } else if (file.status === 'added') {
      differential = {
        status: 'not-applicable',
        reason: 'added-file',
        message: `File '${file.filename}' was newly added in PR #${pullNumber}; no base revision exists at ${baseSha.slice(
          0,
          7
        )}.`,
        baseFilePath: null,
        headFilePath: file.filename,
        baseCommitSha: baseSha,
        headCommitSha: headSha,
        baseBlobSha: null,
        comparison: null,
      };
    } else if (file.isRenamed && !file.previousFilename) {
      differential = {
        status: 'unavailable',
        reason: 'base-file-missing',
        message: `Renamed file '${file.filename}' is missing previous filename metadata for base commit comparison.`,
        baseFilePath: null,
        headFilePath: file.filename,
        baseCommitSha: baseSha,
        headCommitSha: headSha,
        baseBlobSha: null,
        comparison: null,
      };
    } else {
      const basePath =
        file.isRenamed && file.previousFilename ? file.previousFilename : file.filename;
      const baseClass = classifyRepoFile(basePath);

      if (baseClass.isBinaryExtension) {
        differential = {
          status: 'unavailable',
          reason: 'base-binary-file',
          message: `Previous file '${basePath}' at base commit ${baseSha.slice(
            0,
            7
          )} is binary and cannot be AST-compared.`,
          baseFilePath: basePath,
          headFilePath: file.filename,
          baseCommitSha: baseSha,
          headCommitSha: headSha,
          baseBlobSha: null,
          comparison: null,
        };
      } else if (!baseClass.isSupportedPython) {
        differential = {
          status: 'unavailable',
          reason: 'base-unsupported-language',
          message: `Previous file '${basePath}' (${baseClass.languageLabel}) at base commit ${baseSha.slice(
            0,
            7
          )} is not Python and cannot be AST-compared.`,
          baseFilePath: basePath,
          headFilePath: file.filename,
          baseCommitSha: baseSha,
          headCommitSha: headSha,
          baseBlobSha: null,
          comparison: null,
        };
      } else {
        let baseSource: GitHubFileSource | null = null;
        let baseUnavailable: PullRequestDifferentialResult | null = null;
        try {
          baseSource = await getRepositoryFileSource({
            store: opts.store,
            session: await currentSession(),
            owner,
            repo,
            commitSha: baseSha,
            path: basePath,
            branch: pr.baseBranch,
            env: opts.env,
            fetchImpl: opts.fetchImpl,
          });
          latestRateLimit = baseSource.rateLimit;
        } catch (err) {
          if (err instanceof GitHubApiError && FATAL_GITHUB_PR_ERROR_CODES.has(err.code)) {
            throw err;
          }
          let reason: PullRequestDifferentialResult['reason'] = 'base-analysis-error';
          if (err instanceof GitHubApiError) {
            if (err.code === 'GITHUB_RESOURCE_NOT_FOUND' || err.code === 'PATH_NOT_A_FILE') {
              reason = 'base-file-missing';
            } else if (err.code === 'FILE_TOO_LARGE') {
              reason = 'base-file-too-large';
            } else if (err.code === 'BINARY_FILE_UNSUPPORTED') {
              reason = 'base-binary-file';
            } else if (err.code === 'UNSUPPORTED_FILE_LANGUAGE') {
              reason = 'base-unsupported-language';
            }
          }
          baseUnavailable = {
            status: 'unavailable',
            reason,
            message:
              err instanceof Error
                ? `Base comparison unavailable: ${err.message}`
                : 'Base revision could not be retrieved for comparison.',
            baseFilePath: basePath,
            headFilePath: file.filename,
            baseCommitSha: baseSha,
            headCommitSha: headSha,
            baseBlobSha: null,
            comparison: null,
          };
        }

        if (baseUnavailable) {
          differential = baseUnavailable;
        } else if (baseSource && !baseSource.content.trim()) {
          const emptyBaseRun = buildStampedPullRequestRun({
            rawAnalysis: {
              id: `base-empty-${randomUUID().slice(0, 8)}`,
              status: 'passed',
              qualityScore: 100,
              linesAnalyzed: 0,
              durationMs: 1,
            },
            owner,
            repo,
            pullNumber,
            baseBranch: pr.baseBranch,
            headBranch: pr.headBranch,
            baseSha,
            headSha,
            commitSha: baseSha,
            branch: pr.baseBranch,
            filePath: basePath,
            blobSha: baseSource.sha,
            code: '',
            findings: [],
          });
          differential = comparePullRequestFileRevisions({
            repoFullName,
            baseFilePath: basePath,
            headFilePath: file.filename,
            isRenamed: file.isRenamed,
            baseSha,
            headSha,
            baseBlobSha: baseSource.sha,
            baseRun: emptyBaseRun,
            headRun,
          });
        } else if (baseSource) {
          const baseAnalyzeRes = await analyzeBridge({
            code: baseSource.content,
            language: 'python',
            file_name: basePath,
            enabled_rule_ids: enabledRuleIds,
            rule_severities: ruleSeverities,
          });

          if (!baseAnalyzeRes.ok) {
            differential = {
              status: 'unavailable',
              reason: 'base-analysis-error',
              message: `Base revision '${basePath}' at ${baseSha.slice(
                0,
                7
              )} failed AST analysis (${baseAnalyzeRes.code}): ${baseAnalyzeRes.message}`,
              baseFilePath: basePath,
              headFilePath: file.filename,
              baseCommitSha: baseSha,
              headCommitSha: headSha,
              baseBlobSha: baseSource.sha,
              comparison: null,
            };
          } else {
            const baseFindings = Array.isArray(baseAnalyzeRes.data.findings)
              ? (baseAnalyzeRes.data.findings as CodeFinding[])
              : [];
            const baseRun = buildStampedPullRequestRun({
              rawAnalysis: baseAnalyzeRes.data,
              owner,
              repo,
              pullNumber,
              baseBranch: pr.baseBranch,
              headBranch: pr.headBranch,
              baseSha,
              headSha,
              commitSha: baseSha,
              branch: pr.baseBranch,
              filePath: basePath,
              blobSha: baseSource.sha,
              code: baseSource.content,
              findings: baseFindings,
            });
            differential = comparePullRequestFileRevisions({
              repoFullName,
              baseFilePath: basePath,
              headFilePath: file.filename,
              isRenamed: file.isRenamed,
              baseSha,
              headSha,
              baseBlobSha: baseSource.sha,
              baseRun,
              headRun,
            });
          }
        } else {
          differential = {
            status: 'unavailable',
            reason: 'base-file-missing',
            message: 'Base revision source was unavailable.',
            baseFilePath: basePath,
            headFilePath: file.filename,
            baseCommitSha: baseSha,
            headCommitSha: headSha,
            baseBlobSha: null,
            comparison: null,
          };
        }
      }
    }

    if (differential.comparison) {
      headRun.prComparison = differential.comparison;
    }

    // Persist deterministic head file review with full PR provenance
    await opts.store.saveAnalysisRun(headRun);

    // Optional server-side Gemini explanations — must never abort deterministic AST or persistence
    let aiOutcome: PullRequestAiExplanationOutcome;
    if (!includeAiExplanations) {
      aiOutcome = { status: 'not-requested' };
    } else if (classifiedFindings.length === 0) {
      aiOutcome = { status: 'skipped-no-findings' };
    } else if (opts.signal?.aborted) {
      aiOutcome = {
        status: 'error',
        code: 'GEMINI_REQUEST_CANCELED',
        message: 'Gemini explanation request was canceled before completing.',
        model: GEMINI_MODEL,
      };
    } else if (nonRetryableAiConfigError) {
      aiOutcome = {
        status: 'error',
        ...nonRetryableAiConfigError,
      };
    } else {
      const remainingPrAiBudgetMs = prAiDeadlineAt - Date.now();
      if (remainingPrAiBudgetMs < 1_000) {
        aiOutcome = {
          status: 'error',
          code: 'GEMINI_TIMEOUT',
          message: `Gemini explanation batch budget exceeded while reviewing prior files (model=${GEMINI_MODEL}). Deterministic AST findings remain saved.`,
          model: GEMINI_MODEL,
        };
      } else {
        const targetFindings = classifiedFindings.slice(0, MAX_FINDINGS_PER_EXPLAIN);
        const truncatedIds = classifiedFindings
          .slice(MAX_FINDINGS_PER_EXPLAIN)
          .map((f) => f.id);
        try {
          const explPayload = await explainFn(
            {
              analysisId: headRun.id,
              fileName: file.filename,
              language: 'python',
              code: headSource.content,
              findings: targetFindings,
            },
            {
              signal: opts.signal,
              env: opts.env,
              timeoutMs: Math.min(perFileAiTimeoutMs, remainingPrAiBudgetMs),
            }
          );
          let explPersisted = false;
          try {
            const saveRes = await opts.store.saveAiExplanations(
              headRun.id,
              explPayload.model,
              explPayload.generatedAt,
              explPayload.explanations
            );
            explPersisted = saveRes.persisted;
          } catch {
            explPersisted = false;
          }
          aiOutcome = {
            status: 'success',
            model: explPayload.model,
            generatedAt: explPayload.generatedAt,
            explanations: explPayload.explanations,
            missingFindingIds: [...explPayload.missingFindingIds, ...truncatedIds],
            persisted: explPersisted,
          };
        } catch (explErr) {
          if (explErr instanceof GeminiExplainerError) {
            if (
              explErr.code === 'GEMINI_NOT_CONFIGURED' ||
              explErr.code === 'GEMINI_AUTH_ERROR'
            ) {
              nonRetryableAiConfigError = {
                code: explErr.code,
                message: explErr.message,
                model: explErr.model,
              };
            }
            aiOutcome = {
              status: 'error',
              code: explErr.code,
              message: explErr.message,
              model: explErr.model,
            };
          } else {
            aiOutcome = {
              status: 'error',
              code: 'EXPLAIN_BRIDGE_ERROR',
              message:
                'AI explanation service failed; deterministic AST findings remain preserved.',
              model: GEMINI_MODEL,
            };
          }
        }
      }
    }

    const inDiff = classifiedFindings.filter((f) => f.diffScope === 'in-diff').length;
    const contextPreexisting = classifiedFindings.filter(
      (f) => f.diffScope === 'context-preexisting'
    ).length;
    const patchUnavailable = classifiedFindings.filter(
      (f) => f.diffScope === 'patch-unavailable'
    ).length;

    fileResults.push({
      ...baseCommonFields,
      blobSha: headSource.sha,
      analysisStatus: 'analyzed',
      analysisRun: headRun,
      findingCounts: {
        total: classifiedFindings.length,
        inDiff,
        contextPreexisting,
        patchUnavailable,
      },
      differential,
      aiExplanations: aiOutcome,
    });
  }

  const analyzedFilesCount = fileResults.filter((f) => f.analysisStatus === 'analyzed').length;
  const skippedFilesCount = fileResults.filter((f) => f.analysisStatus === 'skipped').length;
  const errorFilesCount = fileResults.filter((f) => f.analysisStatus === 'error').length;
  const totalFindings = fileResults.reduce((s, f) => s + f.findingCounts.total, 0);
  const inDiffFindingsCount = fileResults.reduce((s, f) => s + f.findingCounts.inDiff, 0);
  const contextPreexistingFindingsCount = fileResults.reduce(
    (s, f) => s + f.findingCounts.contextPreexisting,
    0
  );
  const patchUnavailableFindingsCount = fileResults.reduce(
    (s, f) => s + f.findingCounts.patchUnavailable,
    0
  );

  const comparedFiles = fileResults.filter((f) => f.differential?.comparison);
  const response: PullRequestAnalyzeResponse = {
    prReviewId: `pr-rev-${randomUUID().slice(0, 12)}`,
    owner,
    repo,
    repoFullName,
    pullNumber,
    title: pr.title,
    state: pr.state,
    baseBranch: pr.baseBranch,
    headBranch: pr.headBranch,
    baseSha,
    headSha,
    pinnedAt: pr.pinnedAt,
    analyzedAt: new Date().toISOString(),
    summary: {
      changedFilesInspected: fileResults.length,
      analyzedFilesCount,
      skippedFilesCount,
      errorFilesCount,
      totalFindings,
      inDiffFindingsCount,
      contextPreexistingFindingsCount,
      patchUnavailableFindingsCount,
      differentialSummary: {
        comparedFilesCount: comparedFiles.length,
        newFindingsCount: comparedFiles.reduce(
          (s, f) => s + (f.differential?.comparison?.summary.newCount ?? 0),
          0
        ),
        resolvedFindingsCount: comparedFiles.reduce(
          (s, f) => s + (f.differential?.comparison?.summary.resolvedCount ?? 0),
          0
        ),
        persistentFindingsCount: comparedFiles.reduce(
          (s, f) => s + (f.differential?.comparison?.summary.persistentCount ?? 0),
          0
        ),
        severityChangedCount: comparedFiles.reduce(
          (s, f) => s + (f.differential?.comparison?.summary.severityChangedCount ?? 0),
          0
        ),
      },
    },
    files: fileResults,
    pagination: latestPagination,
    rateLimit: latestRateLimit,
    persisted: true,
  };

  const deterministicReadiness: PullRequestMergeReadinessAssessment =
    assessPullRequestMergeReadiness(response, {
      existingAiRecommendations: { status: 'not-requested' },
    });
  response.mergeReadiness = deterministicReadiness;

  const previousReadiness = await opts.store.getPreviousMergeReadinessForPr(
    response.repoFullName,
    response.pullNumber,
    response.prReviewId
  );

  await opts.store.savePullRequestReview(response);

  void dispatchWebhooksForPullRequestReview({
    store: opts.store,
    prReview: response,
    previousReadiness,
    deps: opts.webhookDeps,
  }).catch(() => {
    // Non-fatal webhook dispatch failure
  });

  let aiSummaryOutcome: PullRequestAiSummaryOutcome;
  if (!shouldSummarizePr) {
    aiSummaryOutcome = { status: 'not-requested' };
  } else if (opts.signal?.aborted) {
    aiSummaryOutcome = {
      status: 'error',
      code: 'GEMINI_REQUEST_CANCELED',
      message: 'Gemini PR summary request was canceled before starting.',
      model: GEMINI_MODEL,
    };
  } else {
    try {
      const summaryTimeoutMs = Math.min(
        perFileAiTimeoutMs,
        Math.max(5_000, prAiDeadlineAt - Date.now())
      );
      aiSummaryOutcome = await summarizePrFn(response, {
        signal: opts.signal,
        env: opts.env,
        timeoutMs: summaryTimeoutMs,
      });
    } catch (sumErr) {
      if (sumErr instanceof GeminiExplainerError) {
        aiSummaryOutcome = {
          status: 'error',
          code: sumErr.code,
          message: sumErr.message,
          model: sumErr.model,
        };
      } else {
        aiSummaryOutcome = {
          status: 'error',
          code: 'GEMINI_PR_SUMMARY_FAILED',
          message:
            'AI pull request summary service failed; deterministic AST findings remain preserved.',
          model: GEMINI_MODEL,
        };
      }
    }
  }

  response.aiReviewSummary = aiSummaryOutcome;
  try {
    await opts.store.updatePullRequestAiSummary(response.prReviewId, aiSummaryOutcome);
  } catch {
    // Non-fatal: deterministic PR review & per-file SQLite records remain committed
  }

  let readinessAiOutcome: PullRequestReadinessAiOutcome;
  if (!shouldGenerateReadinessAi) {
    readinessAiOutcome = { status: 'not-requested' };
  } else if (opts.signal?.aborted) {
    readinessAiOutcome = {
      status: 'error',
      code: 'GEMINI_REQUEST_CANCELED',
      message: 'Gemini merge readiness recommendation request was canceled before starting.',
      model: GEMINI_MODEL,
    };
  } else {
    try {
      const readinessTimeoutMs = Math.min(
        perFileAiTimeoutMs,
        Math.max(5_000, prAiDeadlineAt - Date.now())
      );
      readinessAiOutcome = await readinessAiFn(response, deterministicReadiness, {
        signal: opts.signal,
        env: opts.env,
        timeoutMs: readinessTimeoutMs,
      });
    } catch (recErr) {
      if (recErr instanceof GeminiExplainerError) {
        readinessAiOutcome = {
          status: 'error',
          code: recErr.code,
          message: recErr.message,
          model: recErr.model,
        };
      } else {
        readinessAiOutcome = {
          status: 'error',
          code: 'GEMINI_READINESS_AI_FAILED',
          message:
            'AI readiness recommendation service failed; deterministic readiness status and risk score remain intact.',
          model: GEMINI_MODEL,
        };
      }
    }
  }

  deterministicReadiness.aiRecommendations = readinessAiOutcome;
  try {
    await opts.store.updateMergeReadinessAiRecommendations(response.prReviewId, readinessAiOutcome);
  } catch {
    // Non-fatal: deterministic readiness status & risk score remain persisted in SQLite
  }

  return response;
}

export function registerGitHubBrowseRoutes(
  app: Express,
  reviewStore: ReviewStore | null,
  deps?: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
    analyzePython?: AnalyzePythonBridgeFn;
    explainFindings?: ExplainFindingsFn;
    summarizePullRequest?: SummarizePullRequestFn;
    generateReadinessRecommendations?: GenerateReadinessRecommendationsFn;
    webhookDeps?: WebhookDispatchRuntimeDeps;
  }
) {
  const analyzeBridge = deps?.analyzePython ?? executePythonAnalysisBridge;
  const explainFindings = deps?.explainFindings ?? explainFindingsWithGemini;
  const summarizePullRequest = deps?.summarizePullRequest ?? summarizePullRequestWithGemini;
  const generateReadinessRecommendations =
    deps?.generateReadinessRecommendations ?? generateReadinessRecommendationsWithGemini;

  const requireSession = async (
    req: Request,
    res: ExpressResponse
  ): Promise<{ store: ReviewStore; session: StoredGitHubSessionRecord } | null> => {
    if (!reviewStore) {
      res.status(503).json({
        code: 'DATABASE_UNAVAILABLE',
        message: 'Persistent review storage is unavailable for GitHub browsing.',
      });
      return null;
    }
    const { session } = await resolveRequestSession(
      req,
      reviewStore,
      deps?.env
    );
    if (!session) {
      res.status(401).json({
        code: 'GITHUB_SESSION_REQUIRED',
        message:
          'Connect a GitHub App session to browse repositories, branches, commits, and files.',
      });
      return null;
    }
    return { store: reviewStore, session };
  };

  app.get('/api/v1/github/repositories', async (req: Request, res: ExpressResponse) => {
    const resolved = await requireSession(req, res);
    if (!resolved) return;

    try {
      const result = await listUserRepositories({
        store: resolved.store,
        session: resolved.session,
        page: req.query.page,
        perPage: req.query.perPage,
        q: typeof req.query.q === 'string' ? req.query.q : undefined,
        env: deps?.env,
        fetchImpl: deps?.fetchImpl,
      });
      res.json(result);
    } catch (err) {
      sendGitHubApiError(res, err, 'Failed to fetch GitHub repositories.');
    }
  });

  app.get('/api/v1/github/repositories/:owner/:repo/branches', async (req: Request, res: ExpressResponse) => {
    const resolved = await requireSession(req, res);
    if (!resolved) return;

    try {
      const result = await listRepositoryBranches({
        store: resolved.store,
        session: resolved.session,
        owner: typeof req.params.owner === 'string' ? req.params.owner : '',
        repo: typeof req.params.repo === 'string' ? req.params.repo : '',
        page: req.query.page,
        perPage: req.query.perPage,
        env: deps?.env,
        fetchImpl: deps?.fetchImpl,
      });
      res.json(result);
    } catch (err) {
      sendGitHubApiError(res, err, 'Failed to fetch repository branches.');
    }
  });

  app.get('/api/v1/github/repositories/:owner/:repo/commits', async (req: Request, res: ExpressResponse) => {
    const resolved = await requireSession(req, res);
    if (!resolved) return;

    try {
      const result = await listBranchCommits({
        store: resolved.store,
        session: resolved.session,
        owner: typeof req.params.owner === 'string' ? req.params.owner : '',
        repo: typeof req.params.repo === 'string' ? req.params.repo : '',
        branch: typeof req.query.branch === 'string' ? req.query.branch : '',
        page: req.query.page,
        perPage: req.query.perPage,
        env: deps?.env,
        fetchImpl: deps?.fetchImpl,
      });
      res.json(result);
    } catch (err) {
      sendGitHubApiError(res, err, 'Failed to fetch branch commits.');
    }
  });

  app.get('/api/v1/github/repositories/:owner/:repo/tree', async (req: Request, res: ExpressResponse) => {
    const resolved = await requireSession(req, res);
    if (!resolved) return;

    try {
      const recursiveRaw = typeof req.query.recursive === 'string' ? req.query.recursive.trim() : '';
      const recursive = recursiveRaw !== 'false' && recursiveRaw !== '0';

      const result = await getRepositoryTree({
        store: resolved.store,
        session: resolved.session,
        owner: typeof req.params.owner === 'string' ? req.params.owner : '',
        repo: typeof req.params.repo === 'string' ? req.params.repo : '',
        commitSha: typeof req.query.commitSha === 'string' ? req.query.commitSha : '',
        treeSha: typeof req.query.treeSha === 'string' && req.query.treeSha.trim() ? req.query.treeSha : undefined,
        recursive,
        env: deps?.env,
        fetchImpl: deps?.fetchImpl,
      });
      res.json(result);
    } catch (err) {
      sendGitHubApiError(res, err, 'Failed to fetch repository file tree.');
    }
  });

  app.get('/api/v1/github/repositories/:owner/:repo/file', async (req: Request, res: ExpressResponse) => {
    const resolved = await requireSession(req, res);
    if (!resolved) return;

    try {
      const result = await getRepositoryFileSource({
        store: resolved.store,
        session: resolved.session,
        owner: typeof req.params.owner === 'string' ? req.params.owner : '',
        repo: typeof req.params.repo === 'string' ? req.params.repo : '',
        commitSha: typeof req.query.commitSha === 'string' ? req.query.commitSha : '',
        path: typeof req.query.path === 'string' ? req.query.path : '',
        branch: typeof req.query.branch === 'string' && req.query.branch.trim() ? req.query.branch : undefined,
        env: deps?.env,
        fetchImpl: deps?.fetchImpl,
      });
      res.json(result);
    } catch (err) {
      sendGitHubApiError(res, err, 'Failed to fetch repository file source.');
    }
  });

  app.post('/api/v1/github/repositories/:owner/:repo/analyze', async (req: Request, res: ExpressResponse) => {
    const resolved = await requireSession(req, res);
    if (!resolved) return;

    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      res.status(400).json({
        code: 'INVALID_REQUEST',
        message: 'Expected a JSON object body.',
      });
      return;
    }

    try {
      const commitSha = typeof body.commitSha === 'string' ? body.commitSha : '';
      const path = typeof body.path === 'string' ? body.path : '';
      const branch =
        typeof body.branch === 'string' && body.branch.trim() ? body.branch : undefined;

      const enabledRuleIds = Array.isArray(body.enabled_rule_ids)
        ? body.enabled_rule_ids.filter((id): id is string => typeof id === 'string')
        : undefined;

      const ruleSeverities =
        body.rule_severities &&
        typeof body.rule_severities === 'object' &&
        !Array.isArray(body.rule_severities)
          ? (body.rule_severities as Record<string, string>)
          : undefined;

      // Always fetch verified immutable source from GitHub by commitSha (never trust client-submitted source or branch provenance)
      const fileSource = await getRepositoryFileSource({
        store: resolved.store,
        session: resolved.session,
        owner: typeof req.params.owner === 'string' ? req.params.owner : '',
        repo: typeof req.params.repo === 'string' ? req.params.repo : '',
        commitSha,
        path,
        branch,
        env: deps?.env,
        fetchImpl: deps?.fetchImpl,
      });

      if (!fileSource.content.trim()) {
        res.status(400).json({
          code: 'EMPTY_INPUT',
          message: `Python file '${fileSource.path}' is empty and has no statements to analyze.`,
        });
        return;
      }

      const analysisResult = await analyzeBridge({
        code: fileSource.content,
        language: 'python',
        file_name: fileSource.path,
        enabled_rule_ids: enabledRuleIds,
        rule_severities: ruleSeverities,
      });

      if (!analysisResult.ok) {
        res.status(analysisResult.statusCode).json({
          code: analysisResult.code,
          message: analysisResult.message,
          line: analysisResult.line,
          column: analysisResult.column,
        });
        return;
      }

      const stampedRun: Record<string, unknown> = {
        ...analysisResult.data,
        title: `${fileSource.repoFullName} · ${fileSource.path} @ ${fileSource.commitSha.slice(0, 7)}`,
        fileName: fileSource.path,
        sourceType: 'github',
        repoFullName: fileSource.repoFullName,
        ...(fileSource.branch ? { branch: fileSource.branch } : {}),
        commitSha: fileSource.commitSha,
        filePath: fileSource.path,
        sourceRevision: fileSource.sha,
      };

      await resolved.store.saveAnalysisRun(stampedRun);
      res.json(stampedRun);
    } catch (err) {
      sendGitHubApiError(res, err, 'Failed to analyze GitHub repository file.');
    }
  });

  // Phase 4.1: Read-Only Pull Request Listing & Pinned Metadata Retrieval
  app.get('/api/v1/github/repositories/:owner/:repo/pulls', async (req: Request, res: ExpressResponse) => {
    const resolved = await requireSession(req, res);
    if (!resolved) return;

    try {
      const result = await listRepositoryPullRequests({
        store: resolved.store,
        session: resolved.session,
        owner: typeof req.params.owner === 'string' ? req.params.owner : '',
        repo: typeof req.params.repo === 'string' ? req.params.repo : '',
        state: req.query.state,
        page: req.query.page,
        perPage: req.query.perPage ?? req.query.per_page,
        env: deps?.env,
        fetchImpl: deps?.fetchImpl,
      });
      res.json(result);
    } catch (err) {
      sendGitHubApiError(res, err, 'Failed to fetch repository pull requests.');
    }
  });

  app.get(
    '/api/v1/github/repositories/:owner/:repo/pulls/:pullNumber',
    async (req: Request, res: ExpressResponse) => {
      const resolved = await requireSession(req, res);
      if (!resolved) return;

      try {
        const result = await getRepositoryPullRequest({
          store: resolved.store,
          session: resolved.session,
          owner: typeof req.params.owner === 'string' ? req.params.owner : '',
          repo: typeof req.params.repo === 'string' ? req.params.repo : '',
          pullNumber: req.params.pullNumber,
          env: deps?.env,
          fetchImpl: deps?.fetchImpl,
        });
        res.json(result);
      } catch (err) {
        sendGitHubApiError(res, err, 'Failed to fetch pull request metadata.');
      }
    }
  );

  // Phase 4.2: Read-Only Pull Request Changed Files & Unified Diff Parsing
  app.get(
    '/api/v1/github/repositories/:owner/:repo/pulls/:pullNumber/files',
    async (req: Request, res: ExpressResponse) => {
      const resolved = await requireSession(req, res);
      if (!resolved) return;

      try {
        const result = await getRepositoryPullRequestFiles({
          store: resolved.store,
          session: resolved.session,
          owner: typeof req.params.owner === 'string' ? req.params.owner : '',
          repo: typeof req.params.repo === 'string' ? req.params.repo : '',
          pullNumber: req.params.pullNumber,
          page: req.query.page,
          perPage: req.query.perPage ?? req.query.per_page,
          env: deps?.env,
          fetchImpl: deps?.fetchImpl,
        });
        res.json(result);
      } catch (err) {
        sendGitHubApiError(res, err, 'Failed to fetch pull request changed files.');
      }
    }
  );

  // Phase 4.3: Commit-Pinned Pull Request AST Analysis & Differential Comparison
  app.post(
    '/api/v1/github/repositories/:owner/:repo/pulls/:pullNumber/analyze',
    async (req: Request, res: ExpressResponse) => {
      const resolved = await requireSession(req, res);
      if (!resolved) return;

      if (
        req.body !== undefined &&
        (req.body === null || typeof req.body !== 'object' || Array.isArray(req.body))
      ) {
        res.status(400).json({
          code: 'INVALID_REQUEST',
          message: 'Expected a JSON object body.',
        });
        return;
      }

      const body = (req.body as Record<string, unknown> | undefined) ?? {};
      const reqAbortController = new AbortController();
      const onResponseClose = () => {
        if (!res.writableEnded) {
          reqAbortController.abort(new Error('CLIENT_DISCONNECTED'));
        }
      };
      res.on('close', onResponseClose);

      try {
        const result = await analyzePullRequestFiles({
          store: resolved.store,
          session: resolved.session,
          owner: typeof req.params.owner === 'string' ? req.params.owner : '',
          repo: typeof req.params.repo === 'string' ? req.params.repo : '',
          pullNumber: req.params.pullNumber,
          paths: body.paths,
          enabledRuleIds: body.enabled_rule_ids,
          ruleSeverities: body.rule_severities,
          page: body.page ?? req.query.page,
          perPage: body.perPage ?? body.per_page ?? req.query.perPage ?? req.query.per_page,
          includeBaseComparison: body.includeBaseComparison !== false,
          includeAiExplanations: body.includeAiExplanations === true,
          includeAiSummary:
            typeof body.includeAiSummary === 'boolean' ? body.includeAiSummary : undefined,
          includeAiReadiness:
            typeof body.includeAiReadiness === 'boolean' ? body.includeAiReadiness : undefined,
          signal: reqAbortController.signal,
          analyzePython: analyzeBridge,
          explainFindings,
          summarizePullRequest,
          generateReadinessRecommendations,
          env: deps?.env,
          fetchImpl: deps?.fetchImpl,
          webhookDeps: deps?.webhookDeps,
        });
        if (res.writableEnded || res.destroyed) return;
        res.json(result);
      } catch (err) {
        if (res.writableEnded || res.destroyed) return;
        sendGitHubApiError(res, err, 'Failed to analyze pull request files.');
      } finally {
        res.off('close', onResponseClose);
      }
    }
  );

  // Phase 5: On-demand Gemini PR Review Summary grounded strictly in persisted PR AST results
  app.post(
    '/api/v1/github/repositories/:owner/:repo/pulls/:pullNumber/summary',
    async (req: Request, res: ExpressResponse) => {
      const resolved = await requireSession(req, res);
      if (!resolved) return;

      const body = req.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({
          code: 'INVALID_REQUEST',
          message: 'Expected a JSON object body with prReviewId.',
        });
        return;
      }

      const prReviewId =
        typeof body.prReviewId === 'string' ? body.prReviewId.trim() : '';
      if (!prReviewId) {
        res.status(400).json({
          code: 'INVALID_PR_REVIEW_ID',
          message: 'prReviewId is required to generate a PR review summary.',
        });
        return;
      }

      let owner: string;
      let repo: string;
      let pullNumber: number;
      try {
        owner = validateOwnerOrRepoName(
          typeof req.params.owner === 'string' ? req.params.owner : '',
          'owner'
        );
        repo = validateOwnerOrRepoName(
          typeof req.params.repo === 'string' ? req.params.repo : '',
          'repo'
        );
        pullNumber = validatePullRequestNumber(req.params.pullNumber);
      } catch (err) {
        sendGitHubApiError(res, err, 'Invalid repository or pull request parameters.');
        return;
      }

      const expectedRepoFullName = `${owner}/${repo}`.toLowerCase();
      let savedReview: PullRequestAnalyzeResponse | null = null;
      try {
        savedReview = await resolved.store.getPullRequestReviewById(prReviewId);
      } catch (err) {
        sendGitHubApiError(res, err, 'Failed to load persisted PR analysis.');
        return;
      }

      if (
        !savedReview ||
        savedReview.repoFullName.toLowerCase() !== expectedRepoFullName ||
        savedReview.pullNumber !== pullNumber
      ) {
        res.status(404).json({
          code: 'PR_REVIEW_NOT_FOUND',
          message: `Saved PR analysis '${prReviewId}' was not found for ${owner}/${repo} PR #${pullNumber}.`,
        });
        return;
      }

      const reqAbortController = new AbortController();
      const onResponseClose = () => {
        if (!res.writableEnded) {
          reqAbortController.abort(new Error('CLIENT_DISCONNECTED'));
        }
      };
      res.on('close', onResponseClose);

      try {
        const outcome = await summarizePullRequest(savedReview, {
          signal: reqAbortController.signal,
          env: deps?.env,
        });

        try {
          await resolved.store.updatePullRequestAiSummary(savedReview.prReviewId, outcome);
        } catch {
          // Non-fatal persistence update
        }

        if (res.writableEnded || res.destroyed) return;
        res.json({
          ok: true,
          prReviewId: savedReview.prReviewId,
          aiReviewSummary: outcome,
        });
      } catch (err) {
        if (err instanceof GeminiExplainerError) {
          const errorOutcome: PullRequestAiSummaryOutcome = {
            status: 'error',
            code: err.code,
            message: err.message,
            model: err.model,
          };
          try {
            await resolved.store.updatePullRequestAiSummary(savedReview.prReviewId, errorOutcome);
          } catch {
            // Non-fatal
          }
          if (res.writableEnded || res.destroyed) return;
          res.status(err.statusCode).json({
            code: err.code,
            message: err.message,
            model: err.model,
          });
          return;
        }
        if (res.writableEnded || res.destroyed) return;
        sendGitHubApiError(res, err, 'Failed to generate AI PR review summary.');
      } finally {
        res.off('close', onResponseClose);
      }
    }
  );

  // Phase 6: Read persisted deterministic merge readiness assessment(s) for a PR
  app.get(
    '/api/v1/github/repositories/:owner/:repo/pulls/:pullNumber/readiness',
    async (req: Request, res: ExpressResponse) => {
      const resolved = await requireSession(req, res);
      if (!resolved) return;

      let owner: string;
      let repo: string;
      let pullNumber: number;
      try {
        owner = validateOwnerOrRepoName(
          typeof req.params.owner === 'string' ? req.params.owner : '',
          'owner'
        );
        repo = validateOwnerOrRepoName(
          typeof req.params.repo === 'string' ? req.params.repo : '',
          'repo'
        );
        pullNumber = validatePullRequestNumber(req.params.pullNumber);
      } catch (err) {
        sendGitHubApiError(res, err, 'Invalid repository or pull request parameters.');
        return;
      }

      const prReviewId =
        typeof req.query.prReviewId === 'string' ? req.query.prReviewId.trim() : '';
      const headSha =
        typeof req.query.headSha === 'string' ? req.query.headSha.trim() : '';

      try {
        if (prReviewId) {
          const single = await resolved.store.getMergeReadinessByPrReviewId(prReviewId);
          if (
            !single ||
            single.repoFullName.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ||
            single.pullNumber !== pullNumber
          ) {
            res.status(404).json({
              code: 'PR_READINESS_NOT_FOUND',
              message: `No saved merge readiness assessment found for PR review '${prReviewId}'.`,
            });
            return;
          }
          res.json({
            ok: true,
            latest: single,
            assessments: [single],
          });
          return;
        }

        const assessments = await resolved.store.listMergeReadinessAssessments({
          repoFullName: `${owner}/${repo}`,
          pullNumber,
          ...(headSha ? { headSha } : {}),
          limit: 10,
        });
        res.json({
          ok: true,
          latest: assessments[0] ?? null,
          assessments,
        });
      } catch (err) {
        sendGitHubApiError(res, err, 'Failed to read PR merge readiness assessments from SQLite.');
      }
    }
  );

  // Phase 6: On-demand Gemini Merge Readiness Recommendations (never computes or overrides status/riskScore)
  app.post(
    '/api/v1/github/repositories/:owner/:repo/pulls/:pullNumber/readiness/recommendations',
    async (req: Request, res: ExpressResponse) => {
      const resolved = await requireSession(req, res);
      if (!resolved) return;

      const body = req.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({
          code: 'INVALID_REQUEST',
          message: 'Expected a JSON object body with prReviewId.',
        });
        return;
      }

      const prReviewId =
        typeof body.prReviewId === 'string' ? body.prReviewId.trim() : '';
      if (!prReviewId) {
        res.status(400).json({
          code: 'INVALID_PR_REVIEW_ID',
          message: 'prReviewId is required to generate merge readiness recommendations.',
        });
        return;
      }

      let owner: string;
      let repo: string;
      let pullNumber: number;
      try {
        owner = validateOwnerOrRepoName(
          typeof req.params.owner === 'string' ? req.params.owner : '',
          'owner'
        );
        repo = validateOwnerOrRepoName(
          typeof req.params.repo === 'string' ? req.params.repo : '',
          'repo'
        );
        pullNumber = validatePullRequestNumber(req.params.pullNumber);
      } catch (err) {
        sendGitHubApiError(res, err, 'Invalid repository or pull request parameters.');
        return;
      }

      const expectedRepoFullName = `${owner}/${repo}`.toLowerCase();
      let savedReview: PullRequestAnalyzeResponse | null = null;
      try {
        savedReview = await resolved.store.getPullRequestReviewById(prReviewId);
      } catch (err) {
        sendGitHubApiError(res, err, 'Failed to load persisted PR analysis.');
        return;
      }

      if (
        !savedReview ||
        savedReview.repoFullName.toLowerCase() !== expectedRepoFullName ||
        savedReview.pullNumber !== pullNumber
      ) {
        res.status(404).json({
          code: 'PR_REVIEW_NOT_FOUND',
          message: `Saved PR analysis '${prReviewId}' was not found for ${owner}/${repo} PR #${pullNumber}.`,
        });
        return;
      }

      let assessment = savedReview.mergeReadiness;
      if (!assessment) {
        assessment = assessPullRequestMergeReadiness(savedReview);
        try {
          await resolved.store.saveMergeReadinessAssessment(assessment);
        } catch (err) {
          sendGitHubApiError(res, err, 'Failed to persist deterministic merge readiness.');
          return;
        }
      }

      const reqAbortController = new AbortController();
      const onResponseClose = () => {
        if (!res.writableEnded) {
          reqAbortController.abort(new Error('CLIENT_DISCONNECTED'));
        }
      };
      res.on('close', onResponseClose);

      try {
        const outcome = await generateReadinessRecommendations(savedReview, assessment, {
          signal: reqAbortController.signal,
          env: deps?.env,
        });

        try {
          await resolved.store.updateMergeReadinessAiRecommendations(savedReview.prReviewId, outcome);
        } catch {
          // Non-fatal persistence update
        }

        if (res.writableEnded || res.destroyed) return;
        res.json({
          ok: true,
          prReviewId: savedReview.prReviewId,
          mergeReadiness: {
            ...assessment,
            aiRecommendations: outcome,
          },
          aiRecommendations: outcome,
        });
      } catch (err) {
        if (err instanceof GeminiExplainerError) {
          const errorOutcome: PullRequestReadinessAiOutcome = {
            status: 'error',
            code: err.code,
            message: err.message,
            model: err.model,
          };
          try {
            await resolved.store.updateMergeReadinessAiRecommendations(
              savedReview.prReviewId,
              errorOutcome
            );
          } catch {
            // Non-fatal
          }
          if (res.writableEnded || res.destroyed) return;
          res.status(err.statusCode).json({
            code: err.code,
            message: err.message,
            model: err.model,
          });
          return;
        }
        if (res.writableEnded || res.destroyed) return;
        sendGitHubApiError(res, err, 'Failed to generate AI merge readiness recommendations.');
      } finally {
        res.off('close', onResponseClose);
      }
    }
  );
}

