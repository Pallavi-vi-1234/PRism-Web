import { resolve } from 'node:path';
import type {
  AiFindingExplanation,
  AnalysisRun,
  ApiKeyScope,
  CodeFinding,
  CodeLanguage,
  DeveloperApiKeyStatus,
  DeveloperApiKeySummary,
  DeveloperWebhookEndpoint,
  FindingDiffLineKind,
  FindingDiffScope,
  MergeReadinessStatus,
  OrganizationInsightsData,
  OrganizationInsightsFilters,
  PullRequestAiSummaryOutcome,
  PullRequestAnalyzeResponse,
  PullRequestFileAnalysisResult,
  PullRequestMergeReadinessAssessment,
  PullRequestReadinessAiOutcome,
  ReviewComparisonResult,
  SavedReviewDetail,
  SavedReviewSummary,
  Severity,
  SeverityCounts,
  WebhookDeliveryRecord,
  WebhookDeliveryStatus,
  WebhookEventType,
} from '../src/types';
import {
  aggregateOrganizationInsights,
  normalizeOrganizationInsightsFilters,
  type PersistedPrReviewRecordForInsights,
} from '../src/utils/organizationInsights';
import {
  compareSavedReviews,
  computeSeverityCounts,
} from '../src/utils/reviewComparison';
import {
  type DatabaseAdapter,
  type DatabaseDialect,
  type PgPoolLike,
  PostgresDatabaseAdapter,
  redactDatabaseUrlSecrets,
  runPostgresMigrations,
  SqliteDatabaseAdapter,
  type SqlExecutor,
} from './dbAdapter';

export const DEFAULT_PRISM_DB_PATH = resolve(process.cwd(), 'data/prism-reviews.db');

export class ReviewStoreError extends Error {
  statusCode: number;
  code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'ReviewStoreError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface ReviewHistoryQueryFilters {
  q?: string;
  fileName?: string;
  dateFrom?: string;
  dateTo?: string;
  severity?: Severity | 'all';
  language?: CodeLanguage | 'all';
  status?: 'blocked' | 'changes-requested' | 'passed' | 'all';
  limit?: number;
}

const VALID_LANGUAGES = new Set<string>(['python', 'typescript', 'go', 'sql']);
const VALID_SEVERITIES = new Set<string>(['critical', 'high', 'medium', 'low']);
const VALID_STATUSES = new Set<string>(['blocked', 'changes-requested', 'passed']);
const VALID_DIFF_SCOPES = new Set<string>(['in-diff', 'context-preexisting', 'patch-unavailable']);
const VALID_DIFF_LINE_KINDS = new Set<string>(['added', 'modified']);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

interface ReviewRow {
  analysis_id: string;
  title: string;
  file_name: string;
  language: string;
  source: string;
  engine: string;
  timestamp: string;
  created_at_iso: string;
  lines_analyzed: number;
  duration_ms: number;
  analysis_score: number;
  status: string;
  critical_count: number;
  high_count: number;
  medium_count: number;
  low_count: number;
  source_code?: string;
  findings_json?: string;
  ai_explanation_count?: number | string;
  ai_model?: string | null;
  source_type?: string | null;
  repo_full_name?: string | null;
  repo_owner?: string | null;
  repo_name?: string | null;
  pull_number?: number | null;
  branch?: string | null;
  base_branch?: string | null;
  head_branch?: string | null;
  commit_sha?: string | null;
  base_sha?: string | null;
  head_sha?: string | null;
  file_path?: string | null;
  source_revision?: string | null;
  comparison_json?: string | null;
}

export interface StoredOAuthStateRecord {
  state: string;
  redirectUri: string;
  openerOrigin: string;
  flowId?: string | null;
  createdAtMs: number;
  expiresAtMs: number;
}

export interface StoredOAuthFlowResult {
  flowId: string;
  status: 'success' | 'error';
  sessionId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  openerOrigin: string;
  expiresAtMs: number;
}

export interface StoredGitHubSessionRecord {
  sessionId: string;
  githubUserId: number;
  login: string;
  displayName: string | null;
  avatarUrl: string | null;
  scopes: string[];
  tokenType: string;
  accessTokenEnc: string;
  refreshTokenEnc: string | null;
  tokenExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
}

interface ExplanationRow {
  analysis_id: string;
  finding_id: string;
  model: string;
  generated_at: string;
  simple_explanation: string;
  why_it_matters: string;
  remediation_approach: string;
  corrected_code_example: string | null;
}

function isDatabaseAdapter(value: unknown): value is DatabaseAdapter {
  return Boolean(
    value &&
      typeof value === 'object' &&
      'dialect' in value &&
      'inTransaction' in value &&
      'get' in value &&
      'all' in value &&
      'run' in value &&
      'exec' in value
  );
}

const SQLITE_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS reviews (
    analysis_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    file_name TEXT NOT NULL,
    language TEXT NOT NULL,
    source TEXT NOT NULL,
    engine TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    created_at_iso TEXT NOT NULL,
    lines_analyzed INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    analysis_score INTEGER NOT NULL,
    status TEXT NOT NULL,
    critical_count INTEGER NOT NULL DEFAULT 0,
    high_count INTEGER NOT NULL DEFAULT 0,
    medium_count INTEGER NOT NULL DEFAULT 0,
    low_count INTEGER NOT NULL DEFAULT 0,
    source_code TEXT NOT NULL,
    findings_json TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_reviews_created_at
    ON reviews(created_at_iso DESC);

  CREATE INDEX IF NOT EXISTS idx_reviews_file_name
    ON reviews(file_name);

  CREATE TABLE IF NOT EXISTS ai_explanations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    analysis_id TEXT NOT NULL,
    finding_id TEXT NOT NULL,
    model TEXT NOT NULL,
    generated_at TEXT NOT NULL,
    simple_explanation TEXT NOT NULL,
    why_it_matters TEXT NOT NULL,
    remediation_approach TEXT NOT NULL,
    corrected_code_example TEXT,
    FOREIGN KEY (analysis_id) REFERENCES reviews(analysis_id) ON DELETE CASCADE,
    UNIQUE (analysis_id, finding_id)
  );

  CREATE INDEX IF NOT EXISTS idx_ai_explanations_analysis_id
    ON ai_explanations(analysis_id);

  CREATE TABLE IF NOT EXISTS github_oauth_states (
    state TEXT PRIMARY KEY,
    redirect_uri TEXT NOT NULL,
    opener_origin TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS github_sessions (
    session_id TEXT PRIMARY KEY,
    github_user_id INTEGER NOT NULL,
    login TEXT NOT NULL,
    display_name TEXT,
    avatar_url TEXT,
    scopes TEXT NOT NULL,
    token_type TEXT NOT NULL,
    access_token_enc TEXT NOT NULL,
    refresh_token_enc TEXT,
    token_expires_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS github_auth_handoffs (
    handoff_code TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    opener_origin TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    FOREIGN KEY (session_id) REFERENCES github_sessions(session_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS github_oauth_flow_results (
    flow_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    session_id TEXT,
    error_code TEXT,
    error_message TEXT,
    opener_origin TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    FOREIGN KEY (session_id) REFERENCES github_sessions(session_id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS pull_request_reviews (
    pr_review_id TEXT PRIMARY KEY,
    repo_owner TEXT NOT NULL,
    repo_name TEXT NOT NULL,
    repo_full_name TEXT NOT NULL,
    pull_number INTEGER NOT NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL,
    base_branch TEXT NOT NULL,
    head_branch TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    pinned_at TEXT NOT NULL,
    analyzed_at_iso TEXT NOT NULL,
    summary_json TEXT NOT NULL,
    files_json TEXT NOT NULL,
    ai_summary_json TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_pr_reviews_lookup
    ON pull_request_reviews(repo_full_name, pull_number, analyzed_at_iso DESC);

  CREATE TABLE IF NOT EXISTS pr_merge_readiness (
    assessment_id TEXT PRIMARY KEY,
    pr_review_id TEXT NOT NULL UNIQUE,
    repo_owner TEXT NOT NULL,
    repo_name TEXT NOT NULL,
    repo_full_name TEXT NOT NULL,
    pull_number INTEGER NOT NULL,
    base_sha TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    readiness_status TEXT NOT NULL,
    risk_score INTEGER NOT NULL,
    assessment_json TEXT NOT NULL,
    ai_recommendations_json TEXT,
    assessed_at_iso TEXT NOT NULL,
    updated_at_iso TEXT NOT NULL,
    FOREIGN KEY (pr_review_id) REFERENCES pull_request_reviews(pr_review_id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_pr_merge_readiness_lookup
    ON pr_merge_readiness(repo_full_name, pull_number, head_sha, assessed_at_iso DESC);

  CREATE TABLE IF NOT EXISTS developer_api_keys (
    key_id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    scopes_json TEXT NOT NULL,
    rate_limit_per_min INTEGER NOT NULL DEFAULT 60,
    created_at_iso TEXT NOT NULL,
    expires_at_iso TEXT,
    revoked_at_iso TEXT,
    last_used_at_iso TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_developer_api_keys_prefix
    ON developer_api_keys(key_prefix);

  CREATE INDEX IF NOT EXISTS idx_developer_api_keys_created
    ON developer_api_keys(created_at_iso DESC);

  CREATE TABLE IF NOT EXISTS developer_webhooks (
    webhook_id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    description TEXT,
    events_json TEXT NOT NULL,
    secret_enc TEXT NOT NULL,
    secret_prefix TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at_iso TEXT NOT NULL,
    updated_at_iso TEXT NOT NULL,
    secret_rotated_at_iso TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_developer_webhooks_created
    ON developer_webhooks(created_at_iso DESC);

  CREATE TABLE IF NOT EXISTS webhook_deliveries (
    delivery_id TEXT PRIMARY KEY,
    webhook_id TEXT NOT NULL,
    webhook_url TEXT NOT NULL,
    event_type TEXT NOT NULL,
    event_id TEXT NOT NULL,
    payload_summary TEXT,
    status TEXT NOT NULL,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    http_status INTEGER,
    error_code TEXT,
    error_message TEXT,
    next_retry_at_iso TEXT,
    last_attempt_at_iso TEXT,
    created_at_iso TEXT NOT NULL,
    duration_ms INTEGER,
    FOREIGN KEY (webhook_id) REFERENCES developer_webhooks(webhook_id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook
    ON webhook_deliveries(webhook_id, created_at_iso DESC);

  CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_created
    ON webhook_deliveries(created_at_iso DESC);
`;

const SQLITE_REVIEWS_PROVENANCE_MIGRATIONS: ReadonlyArray<{ name: string; sql: string }> = [
  { name: 'source_type', sql: "ALTER TABLE reviews ADD COLUMN source_type TEXT NOT NULL DEFAULT 'local';" },
  { name: 'repo_full_name', sql: 'ALTER TABLE reviews ADD COLUMN repo_full_name TEXT;' },
  { name: 'repo_owner', sql: 'ALTER TABLE reviews ADD COLUMN repo_owner TEXT;' },
  { name: 'repo_name', sql: 'ALTER TABLE reviews ADD COLUMN repo_name TEXT;' },
  { name: 'pull_number', sql: 'ALTER TABLE reviews ADD COLUMN pull_number INTEGER;' },
  { name: 'branch', sql: 'ALTER TABLE reviews ADD COLUMN branch TEXT;' },
  { name: 'base_branch', sql: 'ALTER TABLE reviews ADD COLUMN base_branch TEXT;' },
  { name: 'head_branch', sql: 'ALTER TABLE reviews ADD COLUMN head_branch TEXT;' },
  { name: 'commit_sha', sql: 'ALTER TABLE reviews ADD COLUMN commit_sha TEXT;' },
  { name: 'base_sha', sql: 'ALTER TABLE reviews ADD COLUMN base_sha TEXT;' },
  { name: 'head_sha', sql: 'ALTER TABLE reviews ADD COLUMN head_sha TEXT;' },
  { name: 'file_path', sql: 'ALTER TABLE reviews ADD COLUMN file_path TEXT;' },
  { name: 'source_revision', sql: 'ALTER TABLE reviews ADD COLUMN source_revision TEXT;' },
  { name: 'comparison_json', sql: 'ALTER TABLE reviews ADD COLUMN comparison_json TEXT;' },
];

function validateAnalysisRunForPersistence(raw: unknown): AnalysisRun {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ReviewStoreError(400, 'INVALID_REVIEW_RECORD', 'Analysis payload must be an object.');
  }

  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim().slice(0, 120) : '';
  const title = typeof r.title === 'string' ? r.title.trim().slice(0, 260) : '';
  const fileName = typeof r.fileName === 'string' ? r.fileName.trim().slice(0, 260) : '';
  const language = typeof r.language === 'string' ? r.language.trim() : '';
  const source = typeof r.source === 'string' ? r.source.trim().slice(0, 120) : '';
  const engine = typeof r.engine === 'string' && r.engine.trim() ? r.engine.trim().slice(0, 120) : source;
  const timestamp = typeof r.timestamp === 'string' ? r.timestamp.trim().slice(0, 80) : '';
  const code = typeof r.code === 'string' ? r.code : '';
  const status = typeof r.status === 'string' ? r.status.trim() : '';
  const linesAnalyzed =
    typeof r.linesAnalyzed === 'number' && Number.isFinite(r.linesAnalyzed)
      ? Math.max(0, Math.floor(r.linesAnalyzed))
      : 0;
  const durationMs =
    typeof r.durationMs === 'number' && Number.isFinite(r.durationMs)
      ? Math.max(0, Math.floor(r.durationMs))
      : 0;
  const qualityScore =
    typeof r.qualityScore === 'number' && Number.isFinite(r.qualityScore)
      ? Math.min(100, Math.max(0, Math.floor(r.qualityScore)))
      : 0;

  if (
    !id ||
    !fileName ||
    !VALID_LANGUAGES.has(language) ||
    !timestamp ||
    !VALID_STATUSES.has(status) ||
    !Array.isArray(r.findings)
  ) {
    throw new ReviewStoreError(
      400,
      'INVALID_REVIEW_RECORD',
      'Analysis run is missing required fields (id, fileName, language, timestamp, status, or findings).'
    );
  }

  // Never insert DEMO DATA records into persistent review history
  if (source === 'DEMO DATA') {
    throw new ReviewStoreError(
      400,
      'DEMO_DATA_REJECTED',
      'Demo records cannot be inserted into persistent review history.'
    );
  }

  const findings: CodeFinding[] = [];
  for (const item of r.findings) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ReviewStoreError(400, 'INVALID_FINDING_RECORD', 'Finding must be an object.');
    }
    const f = item as Record<string, unknown>;
    const fid = typeof f.id === 'string' ? f.id.trim() : '';
    const ruleId = typeof f.ruleId === 'string' ? f.ruleId.trim() : '';
    const fTitle = typeof f.title === 'string' ? f.title.trim() : '';
    const severity = typeof f.severity === 'string' ? f.severity.trim() : '';
    const category = typeof f.category === 'string' ? f.category.trim() : '';
    const line = typeof f.line === 'number' && Number.isFinite(f.line) ? Math.floor(f.line) : 0;
    const column =
      typeof f.column === 'number' && Number.isFinite(f.column) ? Math.max(1, Math.floor(f.column)) : 1;
    const lineContent = typeof f.lineContent === 'string' ? f.lineContent : '';
    const description = typeof f.description === 'string' ? f.description : '';
    const recommendation = typeof f.recommendation === 'string' ? f.recommendation : '';
    const suggestedFix = typeof f.suggestedFix === 'string' ? f.suggestedFix : undefined;

    const diffScope =
      typeof f.diffScope === 'string' && VALID_DIFF_SCOPES.has(f.diffScope.trim())
        ? (f.diffScope.trim() as FindingDiffScope)
        : undefined;
    const diffLineKind =
      f.diffLineKind === null
        ? null
        : typeof f.diffLineKind === 'string' && VALID_DIFF_LINE_KINDS.has(f.diffLineKind.trim())
        ? (f.diffLineKind.trim() as FindingDiffLineKind)
        : undefined;

    if (!fid || !ruleId || !fTitle || !VALID_SEVERITIES.has(severity) || line < 1) {
      throw new ReviewStoreError(
        400,
        'INVALID_FINDING_RECORD',
        'Finding is missing required deterministic attributes.'
      );
    }

    findings.push({
      id: fid,
      ruleId,
      title: fTitle,
      severity: severity as Severity,
      category: category as CodeFinding['category'],
      line,
      column,
      lineContent,
      description,
      recommendation,
      ...(suggestedFix !== undefined ? { suggestedFix } : {}),
      ...(diffScope !== undefined ? { diffScope } : {}),
      ...(diffLineKind !== undefined ? { diffLineKind } : {}),
    });
  }

  const sourceType = r.sourceType === 'github' ? 'github' : 'local';
  const repoFullName =
    typeof r.repoFullName === 'string' && r.repoFullName.trim()
      ? r.repoFullName.trim().slice(0, 260)
      : undefined;
  const repoOwner =
    typeof r.repoOwner === 'string' && r.repoOwner.trim()
      ? r.repoOwner.trim().slice(0, 120)
      : undefined;
  const repoName =
    typeof r.repoName === 'string' && r.repoName.trim()
      ? r.repoName.trim().slice(0, 120)
      : undefined;
  const pullNumber =
    typeof r.pullNumber === 'number' && Number.isInteger(r.pullNumber) && r.pullNumber > 0
      ? r.pullNumber
      : undefined;
  const branch =
    typeof r.branch === 'string' && r.branch.trim()
      ? r.branch.trim().slice(0, 140)
      : undefined;
  const baseBranch =
    typeof r.baseBranch === 'string' && r.baseBranch.trim()
      ? r.baseBranch.trim().slice(0, 140)
      : undefined;
  const headBranch =
    typeof r.headBranch === 'string' && r.headBranch.trim()
      ? r.headBranch.trim().slice(0, 140)
      : undefined;
  const commitSha =
    typeof r.commitSha === 'string' && r.commitSha.trim()
      ? r.commitSha.trim().slice(0, 80)
      : undefined;
  const baseSha =
    typeof r.baseSha === 'string' && r.baseSha.trim()
      ? r.baseSha.trim().slice(0, 80)
      : undefined;
  const headSha =
    typeof r.headSha === 'string' && r.headSha.trim()
      ? r.headSha.trim().slice(0, 80)
      : undefined;
  const filePath =
    typeof r.filePath === 'string' && r.filePath.trim()
      ? r.filePath.trim().slice(0, 400)
      : undefined;
  const sourceRevision =
    typeof r.sourceRevision === 'string' && r.sourceRevision.trim()
      ? r.sourceRevision.trim().slice(0, 120)
      : undefined;
  const prComparison =
    r.prComparison && typeof r.prComparison === 'object' && !Array.isArray(r.prComparison)
      ? (r.prComparison as ReviewComparisonResult)
      : undefined;

  return {
    id,
    title: title || `${fileName} (${language})`,
    fileName,
    language: language as CodeLanguage,
    source: source as AnalysisRun['source'],
    engine,
    timestamp,
    linesAnalyzed,
    durationMs,
    qualityScore,
    code,
    findings,
    status: status as AnalysisRun['status'],
    sourceType,
    ...(repoFullName ? { repoFullName } : {}),
    ...(repoOwner ? { repoOwner } : {}),
    ...(repoName ? { repoName } : {}),
    ...(pullNumber !== undefined ? { pullNumber } : {}),
    ...(branch ? { branch } : {}),
    ...(baseBranch ? { baseBranch } : {}),
    ...(headBranch ? { headBranch } : {}),
    ...(commitSha ? { commitSha } : {}),
    ...(baseSha ? { baseSha } : {}),
    ...(headSha ? { headSha } : {}),
    ...(filePath ? { filePath } : {}),
    ...(sourceRevision ? { sourceRevision } : {}),
    ...(prComparison ? { prComparison } : {}),
  };
}

function parseComparisonJson(raw?: string | null): ReviewComparisonResult | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as ReviewComparisonResult;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function parseAiSummaryJson(raw?: string | null): PullRequestAiSummaryOutcome | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as { status?: unknown }).status === 'string'
    ) {
      return parsed as PullRequestAiSummaryOutcome;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function parseReadinessAiJson(raw?: string | null): PullRequestReadinessAiOutcome | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as { status?: unknown }).status === 'string'
    ) {
      return parsed as PullRequestReadinessAiOutcome;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function parseMergeReadinessRow(row: {
  assessment_json: string;
  ai_recommendations_json: string | null;
}): PullRequestMergeReadinessAssessment | undefined {
  try {
    const parsed = JSON.parse(row.assessment_json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return undefined;
    }
    const assessment = parsed as PullRequestMergeReadinessAssessment;
    const aiRecs = parseReadinessAiJson(row.ai_recommendations_json);
    if (aiRecs) {
      return {
        ...assessment,
        aiRecommendations: aiRecs,
      };
    }
    return assessment;
  } catch {
    return undefined;
  }
}

function deriveCreatedAtIso(timestamp: string): string {
  const normalized = timestamp.endsWith(' UTC')
    ? timestamp.replace(' UTC', 'Z').replace(' ', 'T')
    : timestamp;
  const parsed = Date.parse(normalized);
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

function rowToSummary(row: ReviewRow, findingsCount?: number): SavedReviewSummary {
  const criticalCount = Number(row.critical_count ?? 0);
  const highCount = Number(row.high_count ?? 0);
  const mediumCount = Number(row.medium_count ?? 0);
  const lowCount = Number(row.low_count ?? 0);
  const severityCounts: SeverityCounts = {
    critical: criticalCount,
    high: highCount,
    medium: mediumCount,
    low: lowCount,
  };
  const totalFindings =
    findingsCount ??
    criticalCount + highCount + mediumCount + lowCount;
  const prComparison = parseComparisonJson(row.comparison_json);
  const pullNumber =
    row.pull_number !== null && row.pull_number !== undefined && Number.isFinite(Number(row.pull_number))
      ? Number(row.pull_number)
      : undefined;

  return {
    analysisId: row.analysis_id,
    title: row.title,
    fileName: row.file_name,
    language: row.language as CodeLanguage,
    source: row.source as AnalysisRun['source'],
    engine: row.engine,
    timestamp: row.timestamp,
    createdAtIso: row.created_at_iso,
    linesAnalyzed: Number(row.lines_analyzed ?? 0),
    durationMs: Number(row.duration_ms ?? 0),
    analysisScore: Number(row.analysis_score ?? 0),
    status: row.status as SavedReviewSummary['status'],
    severityCounts,
    findingsCount: totalFindings,
    aiExplanationCount: Number(row.ai_explanation_count ?? 0),
    ...(row.ai_model ? { aiModel: row.ai_model } : {}),
    sourceType: row.source_type === 'github' ? 'github' : 'local',
    ...(row.repo_full_name ? { repoFullName: row.repo_full_name } : {}),
    ...(row.repo_owner ? { repoOwner: row.repo_owner } : {}),
    ...(row.repo_name ? { repoName: row.repo_name } : {}),
    ...(pullNumber !== undefined ? { pullNumber } : {}),
    ...(row.branch ? { branch: row.branch } : {}),
    ...(row.base_branch ? { baseBranch: row.base_branch } : {}),
    ...(row.head_branch ? { headBranch: row.head_branch } : {}),
    ...(row.commit_sha ? { commitSha: row.commit_sha } : {}),
    ...(row.base_sha ? { baseSha: row.base_sha } : {}),
    ...(row.head_sha ? { headSha: row.head_sha } : {}),
    ...(row.file_path ? { filePath: row.file_path } : {}),
    ...(row.source_revision ? { sourceRevision: row.source_revision } : {}),
    ...(prComparison ? { prComparison } : {}),
  };
}

export class ReviewStore {
  private readonly adapter: DatabaseAdapter;
  readonly backendType: DatabaseDialect;
  private readonly initPromise: Promise<void>;
  private readonly rawUrlToRedact?: string;
  private closed = false;

  constructor(
    dbPathOrAdapter: string | DatabaseAdapter = process.env.PRISM_DB_PATH?.trim() || DEFAULT_PRISM_DB_PATH,
    env: NodeJS.ProcessEnv = process.env,
    rawUrlToRedact?: string
  ) {
    this.rawUrlToRedact = rawUrlToRedact;

    if (isDatabaseAdapter(dbPathOrAdapter)) {
      this.adapter = dbPathOrAdapter;
      this.backendType = dbPathOrAdapter.dialect;
      this.initPromise = this.initializeAdapter();
      return;
    }

    try {
      const sqliteAdapter = new SqliteDatabaseAdapter(dbPathOrAdapter, env);
      this.adapter = sqliteAdapter;
      this.backendType = 'sqlite';
      this.initSqliteSchemaSync(sqliteAdapter);
      this.initPromise = Promise.resolve();
    } catch (err) {
      const safeDetail = redactDatabaseUrlSecrets(
        err instanceof Error ? err.message : 'SQLite init failure',
        this.rawUrlToRedact
      );
      throw new ReviewStoreError(
        503,
        'DATABASE_INIT_FAILED',
        `Unable to initialize persistent SQLite review history database: ${safeDetail}`
      );
    }
  }

  static async create(options?: {
    dbPath?: string;
    databaseUrl?: string;
    pgPool?: PgPoolLike;
    env?: NodeJS.ProcessEnv;
  }): Promise<ReviewStore> {
    const env = options?.env ?? process.env;
    const rawUrl = (options?.databaseUrl ?? env.DATABASE_URL ?? '').trim();

    if (options?.pgPool || rawUrl) {
      let adapter: PostgresDatabaseAdapter;
      try {
        adapter = options?.pgPool
          ? new PostgresDatabaseAdapter(options.pgPool, rawUrl || undefined)
          : new PostgresDatabaseAdapter({ databaseUrl: rawUrl, env });
      } catch (err) {
        const safeDetail = redactDatabaseUrlSecrets(
          err instanceof Error ? err.message : 'Invalid PostgreSQL configuration',
          rawUrl
        );
        throw new ReviewStoreError(
          503,
          'DATABASE_INIT_FAILED',
          `Unable to configure PostgreSQL database connection: ${safeDetail}`
        );
      }

      const store = new ReviewStore(adapter, env, rawUrl || undefined);
      try {
        await store.ensureInitialized();
      } catch (err) {
        await store.close().catch(() => {});
        throw err;
      }
      return store;
    }

    const sqlitePath =
      options?.dbPath?.trim() ||
      (env.PRISM_DB_PATH || '').trim() ||
      DEFAULT_PRISM_DB_PATH;
    return new ReviewStore(sqlitePath, env);
  }

  private get seqCol(): 'seq' | 'rowid' {
    return this.backendType === 'postgres' ? 'seq' : 'rowid';
  }

  private sanitizeErrMsg(err: unknown): string {
    return redactDatabaseUrlSecrets(
      err instanceof Error ? err.message : String(err),
      this.rawUrlToRedact
    );
  }

  private initSqliteSchemaSync(sqliteAdapter: SqliteDatabaseAdapter): void {
    sqliteAdapter.execSync(SQLITE_SCHEMA_DDL);

    const reviewsCols = new Set(
      sqliteAdapter.allSync<{ name: string }>('PRAGMA table_info(reviews)').map((c) => c.name)
    );
    const missingReviewCols = SQLITE_REVIEWS_PROVENANCE_MIGRATIONS.filter(
      (m) => !reviewsCols.has(m.name)
    );
    sqliteAdapter.execSync('BEGIN IMMEDIATE');
    try {
      for (const m of missingReviewCols) {
        sqliteAdapter.execSync(m.sql);
      }
      sqliteAdapter.execSync(
        'CREATE INDEX IF NOT EXISTS idx_reviews_repo_path ON reviews(repo_full_name, file_path);'
      );
      sqliteAdapter.execSync(
        'CREATE INDEX IF NOT EXISTS idx_reviews_pr ON reviews(repo_full_name, pull_number, head_sha);'
      );

      const oauthCols = new Set(
        sqliteAdapter
          .allSync<{ name: string }>('PRAGMA table_info(github_oauth_states)')
          .map((c) => c.name)
      );
      if (!oauthCols.has('flow_id')) {
        sqliteAdapter.execSync('ALTER TABLE github_oauth_states ADD COLUMN flow_id TEXT;');
      }

      const prCols = new Set(
        sqliteAdapter
          .allSync<{ name: string }>('PRAGMA table_info(pull_request_reviews)')
          .map((c) => c.name)
      );
      if (!prCols.has('ai_summary_json')) {
        sqliteAdapter.execSync('ALTER TABLE pull_request_reviews ADD COLUMN ai_summary_json TEXT;');
      }
      sqliteAdapter.execSync('COMMIT');
    } catch (err) {
      try {
        sqliteAdapter.execSync('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }

  private async initializeAdapter(): Promise<void> {
    try {
      if (this.adapter.dialect === 'postgres') {
        await runPostgresMigrations(this.adapter);
        return;
      }

      await this.adapter.exec(SQLITE_SCHEMA_DDL);
      await this.adapter.inTransaction(async (tx) => {
        const reviewsCols = new Set(
          (await tx.all<{ name: string }>('PRAGMA table_info(reviews)')).map((c) => c.name)
        );
        for (const m of SQLITE_REVIEWS_PROVENANCE_MIGRATIONS) {
          if (!reviewsCols.has(m.name)) {
            await tx.exec(m.sql);
          }
        }
        await tx.exec(
          'CREATE INDEX IF NOT EXISTS idx_reviews_repo_path ON reviews(repo_full_name, file_path);'
        );
        await tx.exec(
          'CREATE INDEX IF NOT EXISTS idx_reviews_pr ON reviews(repo_full_name, pull_number, head_sha);'
        );

        const oauthCols = new Set(
          (await tx.all<{ name: string }>('PRAGMA table_info(github_oauth_states)')).map(
            (c) => c.name
          )
        );
        if (!oauthCols.has('flow_id')) {
          await tx.exec('ALTER TABLE github_oauth_states ADD COLUMN flow_id TEXT;');
        }

        const prCols = new Set(
          (await tx.all<{ name: string }>('PRAGMA table_info(pull_request_reviews)')).map(
            (c) => c.name
          )
        );
        if (!prCols.has('ai_summary_json')) {
          await tx.exec('ALTER TABLE pull_request_reviews ADD COLUMN ai_summary_json TEXT;');
        }
      });
    } catch (err) {
      throw new ReviewStoreError(
        503,
        'DATABASE_INIT_FAILED',
        `Unable to initialize persistent ${this.adapter.dialect} review history database: ${this.sanitizeErrMsg(err)}`
      );
    }
  }

  async ensureInitialized(): Promise<void> {
    await this.initPromise;
  }

  async saveAnalysisRun(
    rawRun: unknown,
    createdAtIsoOverride?: string
  ): Promise<SavedReviewSummary> {
    await this.ensureInitialized();
    const run = validateAnalysisRunForPersistence(rawRun);
    const counts = computeSeverityCounts(run.findings);
    const createdAtIso = createdAtIsoOverride || deriveCreatedAtIso(run.timestamp);
    const findingsJson = JSON.stringify(run.findings);
    const comparisonJson = run.prComparison ? JSON.stringify(run.prComparison) : null;

    try {
      return await this.adapter.inTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO reviews (
            analysis_id,
            title,
            file_name,
            language,
            source,
            engine,
            timestamp,
            created_at_iso,
            lines_analyzed,
            duration_ms,
            analysis_score,
            status,
            critical_count,
            high_count,
            medium_count,
            low_count,
            source_code,
            findings_json,
            source_type,
            repo_full_name,
            repo_owner,
            repo_name,
            pull_number,
            branch,
            base_branch,
            head_branch,
            commit_sha,
            base_sha,
            head_sha,
            file_path,
            source_revision,
            comparison_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(analysis_id) DO UPDATE SET
            title = excluded.title,
            file_name = excluded.file_name,
            language = excluded.language,
            source = excluded.source,
            engine = excluded.engine,
            timestamp = excluded.timestamp,
            lines_analyzed = excluded.lines_analyzed,
            duration_ms = excluded.duration_ms,
            analysis_score = excluded.analysis_score,
            status = excluded.status,
            critical_count = excluded.critical_count,
            high_count = excluded.high_count,
            medium_count = excluded.medium_count,
            low_count = excluded.low_count,
            source_code = excluded.source_code,
            findings_json = excluded.findings_json,
            source_type = excluded.source_type,
            repo_full_name = excluded.repo_full_name,
            repo_owner = excluded.repo_owner,
            repo_name = excluded.repo_name,
            pull_number = excluded.pull_number,
            branch = excluded.branch,
            base_branch = excluded.base_branch,
            head_branch = excluded.head_branch,
            commit_sha = excluded.commit_sha,
            base_sha = excluded.base_sha,
            head_sha = excluded.head_sha,
            file_path = excluded.file_path,
            source_revision = excluded.source_revision,
            comparison_json = excluded.comparison_json`,
          [
            run.id,
            run.title,
            run.fileName,
            run.language,
            run.source,
            run.engine || run.source,
            run.timestamp,
            createdAtIso,
            run.linesAnalyzed,
            run.durationMs,
            run.qualityScore,
            run.status,
            counts.critical,
            counts.high,
            counts.medium,
            counts.low,
            run.code,
            findingsJson,
            run.sourceType || 'local',
            run.repoFullName ?? null,
            run.repoOwner ?? null,
            run.repoName ?? null,
            run.pullNumber ?? null,
            run.branch ?? null,
            run.baseBranch ?? null,
            run.headBranch ?? null,
            run.commitSha ?? null,
            run.baseSha ?? null,
            run.headSha ?? null,
            run.filePath ?? null,
            run.sourceRevision ?? null,
            comparisonJson,
          ]
        );

        return {
          analysisId: run.id,
          title: run.title,
          fileName: run.fileName,
          language: run.language,
          source: run.source,
          engine: run.engine || run.source,
          timestamp: run.timestamp,
          createdAtIso,
          linesAnalyzed: run.linesAnalyzed,
          durationMs: run.durationMs,
          analysisScore: run.qualityScore,
          status: run.status,
          severityCounts: counts,
          findingsCount: run.findings.length,
          aiExplanationCount: 0,
          sourceType: run.sourceType || 'local',
          ...(run.repoFullName ? { repoFullName: run.repoFullName } : {}),
          ...(run.repoOwner ? { repoOwner: run.repoOwner } : {}),
          ...(run.repoName ? { repoName: run.repoName } : {}),
          ...(run.pullNumber !== undefined ? { pullNumber: run.pullNumber } : {}),
          ...(run.branch ? { branch: run.branch } : {}),
          ...(run.baseBranch ? { baseBranch: run.baseBranch } : {}),
          ...(run.headBranch ? { headBranch: run.headBranch } : {}),
          ...(run.commitSha ? { commitSha: run.commitSha } : {}),
          ...(run.baseSha ? { baseSha: run.baseSha } : {}),
          ...(run.headSha ? { headSha: run.headSha } : {}),
          ...(run.filePath ? { filePath: run.filePath } : {}),
          ...(run.sourceRevision ? { sourceRevision: run.sourceRevision } : {}),
          ...(run.prComparison ? { prComparison: run.prComparison } : {}),
        };
      });
    } catch (err) {
      if (err instanceof ReviewStoreError) throw err;
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        `Failed to persist analysis review into ${this.backendType} storage: ${this.sanitizeErrMsg(err)}`
      );
    }
  }

  async saveAiExplanations(
    analysisId: string | undefined,
    model: string,
    generatedAt: string,
    explanations: readonly AiFindingExplanation[]
  ): Promise<{ persisted: boolean; savedCount: number }> {
    await this.ensureInitialized();
    const cleanAnalysisId = typeof analysisId === 'string' ? analysisId.trim() : '';
    if (!cleanAnalysisId || explanations.length === 0) {
      return { persisted: false, savedCount: 0 };
    }

    try {
      return await this.adapter.inTransaction(async (tx) => {
        const existing = await tx.get<{ analysis_id: string; findings_json: string }>(
          'SELECT analysis_id, findings_json FROM reviews WHERE analysis_id = ?',
          [cleanAnalysisId]
        );

        if (!existing) {
          return { persisted: false, savedCount: 0 };
        }

        const storedFindings = JSON.parse(existing.findings_json) as CodeFinding[];
        const validFindingIds = new Set(storedFindings.map((f) => f.id));

        const upsertSql = `
          INSERT INTO ai_explanations (
            analysis_id,
            finding_id,
            model,
            generated_at,
            simple_explanation,
            why_it_matters,
            remediation_approach,
            corrected_code_example
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(analysis_id, finding_id) DO UPDATE SET
            model = excluded.model,
            generated_at = excluded.generated_at,
            simple_explanation = excluded.simple_explanation,
            why_it_matters = excluded.why_it_matters,
            remediation_approach = excluded.remediation_approach,
            corrected_code_example = excluded.corrected_code_example
        `;

        let savedCount = 0;
        for (const item of explanations) {
          if (!validFindingIds.has(item.findingId)) continue;
          await tx.run(upsertSql, [
            cleanAnalysisId,
            item.findingId,
            model.trim().slice(0, 120),
            generatedAt.trim().slice(0, 80),
            item.simpleExplanation,
            item.whyItMatters,
            item.remediationApproach,
            item.correctedCodeExample ?? null,
          ]);
          savedCount++;
        }

        return { persisted: savedCount > 0, savedCount };
      });
    } catch (err) {
      if (err instanceof ReviewStoreError) throw err;
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        `Failed to persist Gemini AI explanations into ${this.backendType} storage: ${this.sanitizeErrMsg(err)}`
      );
    }
  }

  async listReviews(filters: ReviewHistoryQueryFilters = {}): Promise<SavedReviewSummary[]> {
    await this.ensureInitialized();
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    const q = typeof filters.q === 'string' ? filters.q.trim().toLowerCase() : '';
    if (q) {
      const pattern = `%${q}%`;
      clauses.push(
        "(LOWER(r.file_name) LIKE ? OR LOWER(r.title) LIKE ? OR LOWER(r.analysis_id) LIKE ? OR LOWER(COALESCE(r.repo_full_name, '')) LIKE ? OR LOWER(COALESCE(r.file_path, '')) LIKE ? OR LOWER(COALESCE(r.commit_sha, '')) LIKE ? OR LOWER(COALESCE(r.base_sha, '')) LIKE ? OR LOWER(COALESCE(r.head_sha, '')) LIKE ? OR COALESCE(CAST(r.pull_number AS TEXT), '') LIKE ?)"
      );
      params.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
    }

    const fileName =
      typeof filters.fileName === 'string' ? filters.fileName.trim().toLowerCase() : '';
    if (fileName) {
      clauses.push('LOWER(r.file_name) LIKE ?');
      params.push(`%${fileName}%`);
    }

    const dateFrom = typeof filters.dateFrom === 'string' ? filters.dateFrom.trim() : '';
    if (dateFrom) {
      if (!ISO_DATE_RE.test(dateFrom)) {
        throw new ReviewStoreError(400, 'INVALID_DATE_FILTER', 'dateFrom must use YYYY-MM-DD format.');
      }
      clauses.push('substr(r.created_at_iso, 1, 10) >= ?');
      params.push(dateFrom);
    }

    const dateTo = typeof filters.dateTo === 'string' ? filters.dateTo.trim() : '';
    if (dateTo) {
      if (!ISO_DATE_RE.test(dateTo)) {
        throw new ReviewStoreError(400, 'INVALID_DATE_FILTER', 'dateTo must use YYYY-MM-DD format.');
      }
      clauses.push('substr(r.created_at_iso, 1, 10) <= ?');
      params.push(dateTo);
    }

    if (filters.severity && filters.severity !== 'all') {
      if (!VALID_SEVERITIES.has(filters.severity)) {
        throw new ReviewStoreError(400, 'INVALID_SEVERITY_FILTER', 'Invalid severity filter value.');
      }
      if (filters.severity === 'critical') clauses.push('r.critical_count > 0');
      else if (filters.severity === 'high') clauses.push('r.high_count > 0');
      else if (filters.severity === 'medium') clauses.push('r.medium_count > 0');
      else if (filters.severity === 'low') clauses.push('r.low_count > 0');
    }

    if (filters.language && filters.language !== 'all') {
      if (!VALID_LANGUAGES.has(filters.language)) {
        throw new ReviewStoreError(400, 'INVALID_LANGUAGE_FILTER', 'Invalid language filter value.');
      }
      clauses.push('r.language = ?');
      params.push(filters.language);
    }

    if (filters.status && filters.status !== 'all') {
      if (!VALID_STATUSES.has(filters.status)) {
        throw new ReviewStoreError(400, 'INVALID_STATUS_FILTER', 'Invalid status filter value.');
      }
      clauses.push('r.status = ?');
      params.push(filters.status);
    }

    const limit =
      typeof filters.limit === 'number' && Number.isFinite(filters.limit)
        ? Math.min(200, Math.max(1, Math.floor(filters.limit)))
        : 100;

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `
      SELECT
        r.analysis_id,
        r.title,
        r.file_name,
        r.language,
        r.source,
        r.engine,
        r.timestamp,
        r.created_at_iso,
        r.lines_analyzed,
        r.duration_ms,
        r.analysis_score,
        r.status,
        r.critical_count,
        r.high_count,
        r.medium_count,
        r.low_count,
        r.source_type,
        r.repo_full_name,
        r.repo_owner,
        r.repo_name,
        r.pull_number,
        r.branch,
        r.base_branch,
        r.head_branch,
        r.commit_sha,
        r.base_sha,
        r.head_sha,
        r.file_path,
        r.source_revision,
        r.comparison_json,
        (SELECT COUNT(*) FROM ai_explanations e WHERE e.analysis_id = r.analysis_id) AS ai_explanation_count,
        (SELECT e2.model FROM ai_explanations e2 WHERE e2.analysis_id = r.analysis_id ORDER BY e2.id DESC LIMIT 1) AS ai_model
      FROM reviews r
      ${whereSql}
      ORDER BY r.created_at_iso DESC, r.${this.seqCol} DESC
      LIMIT ?
    `;

    try {
      const rows = await this.adapter.all<ReviewRow>(sql, [...params, limit]);
      return rows.map((row) => rowToSummary(row));
    } catch (err) {
      if (err instanceof ReviewStoreError) throw err;
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        `Failed to query persistent review history from ${this.backendType}: ${this.sanitizeErrMsg(err)}`
      );
    }
  }

  async getReviewById(analysisId: string): Promise<SavedReviewDetail | null> {
    await this.ensureInitialized();
    const cleanId = typeof analysisId === 'string' ? analysisId.trim() : '';
    if (!cleanId) {
      throw new ReviewStoreError(400, 'INVALID_ANALYSIS_ID', 'Analysis ID is required.');
    }

    try {
      const row = await this.adapter.get<ReviewRow>(
        `SELECT
          analysis_id,
          title,
          file_name,
          language,
          source,
          engine,
          timestamp,
          created_at_iso,
          lines_analyzed,
          duration_ms,
          analysis_score,
          status,
          critical_count,
          high_count,
          medium_count,
          low_count,
          source_code,
          findings_json,
          source_type,
          repo_full_name,
          repo_owner,
          repo_name,
          pull_number,
          branch,
          base_branch,
          head_branch,
          commit_sha,
          base_sha,
          head_sha,
          file_path,
          source_revision,
          comparison_json
        FROM reviews
        WHERE analysis_id = ?`,
        [cleanId]
      );
      if (!row) return null;

      const findings = JSON.parse(row.findings_json || '[]') as CodeFinding[];
      const prComparison = parseComparisonJson(row.comparison_json);

      const explRows = await this.adapter.all<ExplanationRow>(
        `SELECT
          analysis_id,
          finding_id,
          model,
          generated_at,
          simple_explanation,
          why_it_matters,
          remediation_approach,
          corrected_code_example
        FROM ai_explanations
        WHERE analysis_id = ?
        ORDER BY id ASC`,
        [cleanId]
      );

      const byFindingId: Record<string, AiFindingExplanation> = {};
      let latestModel = '';
      let latestGeneratedAt = '';

      for (const e of explRows) {
        latestModel = e.model;
        latestGeneratedAt = e.generated_at;
        byFindingId[e.finding_id] = {
          findingId: e.finding_id,
          simpleExplanation: e.simple_explanation,
          whyItMatters: e.why_it_matters,
          remediationApproach: e.remediation_approach,
          ...(e.corrected_code_example ? { correctedCodeExample: e.corrected_code_example } : {}),
        };
      }

      const explCount = Object.keys(byFindingId).length;
      const summary = rowToSummary(
        {
          ...row,
          ai_explanation_count: explCount,
          ai_model: latestModel || null,
        },
        findings.length
      );

      const pullNumber =
        row.pull_number !== null && row.pull_number !== undefined && Number.isFinite(Number(row.pull_number))
          ? Number(row.pull_number)
          : undefined;

      const analysisRun: AnalysisRun = {
        id: row.analysis_id,
        title: row.title,
        fileName: row.file_name,
        language: row.language as CodeLanguage,
        source: row.source as AnalysisRun['source'],
        engine: row.engine,
        timestamp: row.timestamp,
        linesAnalyzed: Number(row.lines_analyzed ?? 0),
        durationMs: Number(row.duration_ms ?? 0),
        qualityScore: Number(row.analysis_score ?? 0),
        code: row.source_code || '',
        findings,
        status: row.status as AnalysisRun['status'],
        sourceType: row.source_type === 'github' ? 'github' : 'local',
        ...(row.repo_full_name ? { repoFullName: row.repo_full_name } : {}),
        ...(row.repo_owner ? { repoOwner: row.repo_owner } : {}),
        ...(row.repo_name ? { repoName: row.repo_name } : {}),
        ...(pullNumber !== undefined ? { pullNumber } : {}),
        ...(row.branch ? { branch: row.branch } : {}),
        ...(row.base_branch ? { baseBranch: row.base_branch } : {}),
        ...(row.head_branch ? { headBranch: row.head_branch } : {}),
        ...(row.commit_sha ? { commitSha: row.commit_sha } : {}),
        ...(row.base_sha ? { baseSha: row.base_sha } : {}),
        ...(row.head_sha ? { headSha: row.head_sha } : {}),
        ...(row.file_path ? { filePath: row.file_path } : {}),
        ...(row.source_revision ? { sourceRevision: row.source_revision } : {}),
        ...(prComparison ? { prComparison } : {}),
      };

      return {
        summary,
        analysisRun,
        aiExplanations:
          explCount > 0
            ? {
                model: latestModel,
                generatedAt: latestGeneratedAt,
                byFindingId,
                count: explCount,
              }
            : null,
      };
    } catch (err) {
      if (err instanceof ReviewStoreError) throw err;
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        `Failed to load saved review from ${this.backendType}: ${this.sanitizeErrMsg(err)}`
      );
    }
  }

  async compareReviews(baselineId: string, targetId: string): Promise<ReviewComparisonResult> {
    await this.ensureInitialized();
    const cleanBaseline = typeof baselineId === 'string' ? baselineId.trim() : '';
    const cleanTarget = typeof targetId === 'string' ? targetId.trim() : '';

    if (!cleanBaseline || !cleanTarget) {
      throw new ReviewStoreError(
        400,
        'INVALID_COMPARE_REQUEST',
        'Both baselineId and targetId are required to compare reviews.'
      );
    }

    const baseline = await this.getReviewById(cleanBaseline);
    if (!baseline) {
      throw new ReviewStoreError(
        404,
        'BASELINE_REVIEW_NOT_FOUND',
        `Baseline review '${cleanBaseline}' was not found in persistent history.`
      );
    }

    const target = await this.getReviewById(cleanTarget);
    if (!target) {
      throw new ReviewStoreError(
        404,
        'TARGET_REVIEW_NOT_FOUND',
        `Target review '${cleanTarget}' was not found in persistent history.`
      );
    }

    return compareSavedReviews(
      baseline.analysisRun,
      target.analysisRun,
      baseline.summary,
      target.summary
    );
  }

  async savePullRequestReview(record: PullRequestAnalyzeResponse): Promise<void> {
    await this.ensureInitialized();
    const prReviewId = typeof record.prReviewId === 'string' ? record.prReviewId.trim().slice(0, 120) : '';
    const repoFullName =
      typeof record.repoFullName === 'string' ? record.repoFullName.trim().slice(0, 260) : '';
    if (
      !prReviewId ||
      !repoFullName ||
      !Number.isInteger(record.pullNumber) ||
      record.pullNumber < 1 ||
      !record.baseSha ||
      !record.headSha
    ) {
      throw new ReviewStoreError(
        400,
        'INVALID_PR_REVIEW_RECORD',
        'Pull request review record is missing required identifiers or pinned commit SHAs.'
      );
    }

    const aiSummaryJson = record.aiReviewSummary
      ? JSON.stringify(record.aiReviewSummary)
      : null;

    try {
      await this.adapter.inTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO pull_request_reviews (
            pr_review_id,
            repo_owner,
            repo_name,
            repo_full_name,
            pull_number,
            title,
            state,
            base_branch,
            head_branch,
            base_sha,
            head_sha,
            pinned_at,
            analyzed_at_iso,
            summary_json,
            files_json,
            ai_summary_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(pr_review_id) DO UPDATE SET
            title = excluded.title,
            state = excluded.state,
            base_branch = excluded.base_branch,
            head_branch = excluded.head_branch,
            base_sha = excluded.base_sha,
            head_sha = excluded.head_sha,
            pinned_at = excluded.pinned_at,
            analyzed_at_iso = excluded.analyzed_at_iso,
            summary_json = excluded.summary_json,
            files_json = excluded.files_json,
            ai_summary_json = COALESCE(excluded.ai_summary_json, pull_request_reviews.ai_summary_json)`,
          [
            prReviewId,
            record.owner.trim().slice(0, 120),
            record.repo.trim().slice(0, 120),
            repoFullName,
            record.pullNumber,
            record.title.trim().slice(0, 300),
            record.state,
            record.baseBranch.trim().slice(0, 140),
            record.headBranch.trim().slice(0, 140),
            record.baseSha.trim().slice(0, 80),
            record.headSha.trim().slice(0, 80),
            record.pinnedAt,
            record.analyzedAt,
            JSON.stringify(record.summary),
            JSON.stringify(record.files),
            aiSummaryJson,
          ]
        );

        if (record.mergeReadiness) {
          await this.upsertMergeReadinessInTx(tx, record.mergeReadiness);
        }
      });
    } catch (err) {
      if (err instanceof ReviewStoreError) throw err;
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        `Failed to persist pull request review record into ${this.backendType}: ${this.sanitizeErrMsg(err)}`
      );
    }
  }

  private async upsertMergeReadinessInTx(
    tx: SqlExecutor,
    assessment: PullRequestMergeReadinessAssessment
  ): Promise<void> {
    const assessmentWithoutAi: PullRequestMergeReadinessAssessment = {
      ...assessment,
    };
    delete assessmentWithoutAi.aiRecommendations;

    const aiRecsJson = assessment.aiRecommendations
      ? JSON.stringify(assessment.aiRecommendations)
      : null;
    const nowIso = new Date().toISOString();

    await tx.run(
      `INSERT INTO pr_merge_readiness (
        assessment_id,
        pr_review_id,
        repo_owner,
        repo_name,
        repo_full_name,
        pull_number,
        base_sha,
        head_sha,
        readiness_status,
        risk_score,
        assessment_json,
        ai_recommendations_json,
        assessed_at_iso,
        updated_at_iso
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pr_review_id) DO UPDATE SET
        assessment_id = excluded.assessment_id,
        base_sha = excluded.base_sha,
        head_sha = excluded.head_sha,
        readiness_status = excluded.readiness_status,
        risk_score = excluded.risk_score,
        assessment_json = excluded.assessment_json,
        ai_recommendations_json = COALESCE(excluded.ai_recommendations_json, pr_merge_readiness.ai_recommendations_json),
        assessed_at_iso = excluded.assessed_at_iso,
        updated_at_iso = excluded.updated_at_iso`,
      [
        assessment.assessmentId.trim().slice(0, 120),
        assessment.prReviewId.trim().slice(0, 120),
        assessment.repoOwner.trim().slice(0, 120),
        assessment.repoName.trim().slice(0, 120),
        assessment.repoFullName.trim().slice(0, 260),
        assessment.pullNumber,
        assessment.baseSha.trim().slice(0, 80),
        assessment.headSha.trim().slice(0, 80),
        assessment.status,
        Math.min(100, Math.max(0, Math.round(assessment.riskScore))),
        JSON.stringify(assessmentWithoutAi),
        aiRecsJson,
        assessment.assessedAt,
        nowIso,
      ]
    );
  }

  async saveMergeReadinessAssessment(
    assessment: PullRequestMergeReadinessAssessment
  ): Promise<void> {
    await this.ensureInitialized();
    if (
      !assessment ||
      !assessment.assessmentId?.trim() ||
      !assessment.prReviewId?.trim() ||
      !assessment.repoFullName?.trim() ||
      !Number.isInteger(assessment.pullNumber) ||
      assessment.pullNumber < 1 ||
      !assessment.baseSha?.trim() ||
      !assessment.headSha?.trim()
    ) {
      throw new ReviewStoreError(
        400,
        'INVALID_READINESS_RECORD',
        'Merge readiness assessment record is missing required identifiers or pinned commit SHAs.'
      );
    }

    try {
      await this.adapter.inTransaction(async (tx) => {
        await this.upsertMergeReadinessInTx(tx, assessment);
      });
    } catch (err) {
      if (err instanceof ReviewStoreError) throw err;
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        `Failed to persist PR merge readiness assessment into ${this.backendType}: ${this.sanitizeErrMsg(err)}`
      );
    }
  }

  async updateMergeReadinessAiRecommendations(
    prReviewId: string,
    outcome: PullRequestReadinessAiOutcome
  ): Promise<boolean> {
    await this.ensureInitialized();
    const cleanId = typeof prReviewId === 'string' ? prReviewId.trim() : '';
    if (!cleanId) {
      throw new ReviewStoreError(
        400,
        'INVALID_PR_REVIEW_ID',
        'Pull request review ID is required.'
      );
    }

    try {
      return await this.adapter.inTransaction(async (tx) => {
        const res = await tx.run(
          'UPDATE pr_merge_readiness SET ai_recommendations_json = ?, updated_at_iso = ? WHERE pr_review_id = ?',
          [JSON.stringify(outcome), new Date().toISOString(), cleanId]
        );
        return res.changes > 0;
      });
    } catch (err) {
      if (err instanceof ReviewStoreError) throw err;
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        `Failed to persist PR merge readiness AI recommendations into ${this.backendType}.`
      );
    }
  }

  async getMergeReadinessByPrReviewId(
    prReviewId: string
  ): Promise<PullRequestMergeReadinessAssessment | null> {
    await this.ensureInitialized();
    const cleanId = typeof prReviewId === 'string' ? prReviewId.trim() : '';
    if (!cleanId) {
      throw new ReviewStoreError(400, 'INVALID_PR_REVIEW_ID', 'Pull request review ID is required.');
    }

    try {
      const row = await this.adapter.get<{
        assessment_json: string;
        ai_recommendations_json: string | null;
      }>(
        `SELECT assessment_json, ai_recommendations_json
         FROM pr_merge_readiness
         WHERE pr_review_id = ?`,
        [cleanId]
      );

      if (!row) return null;
      return parseMergeReadinessRow(row) ?? null;
    } catch (err) {
      if (err instanceof ReviewStoreError) throw err;
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        `Failed to load PR merge readiness assessment from ${this.backendType}.`
      );
    }
  }

  async listMergeReadinessAssessments(
    filters: {
      repoFullName?: string;
      pullNumber?: number;
      headSha?: string;
      status?: MergeReadinessStatus;
      limit?: number;
    } = {}
  ): Promise<PullRequestMergeReadinessAssessment[]> {
    await this.ensureInitialized();
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (typeof filters.repoFullName === 'string' && filters.repoFullName.trim()) {
      clauses.push('LOWER(repo_full_name) = ?');
      params.push(filters.repoFullName.trim().toLowerCase());
    }
    if (
      typeof filters.pullNumber === 'number' &&
      Number.isInteger(filters.pullNumber) &&
      filters.pullNumber > 0
    ) {
      clauses.push('pull_number = ?');
      params.push(filters.pullNumber);
    }
    if (typeof filters.headSha === 'string' && filters.headSha.trim()) {
      clauses.push('head_sha = ?');
      params.push(filters.headSha.trim());
    }
    if (typeof filters.status === 'string' && filters.status.trim()) {
      clauses.push('readiness_status = ?');
      params.push(filters.status.trim());
    }

    const limit =
      typeof filters.limit === 'number' && Number.isFinite(filters.limit)
        ? Math.min(200, Math.max(1, Math.floor(filters.limit)))
        : 50;

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const rows = await this.adapter.all<{
        assessment_json: string;
        ai_recommendations_json: string | null;
      }>(
        `SELECT assessment_json, ai_recommendations_json
         FROM pr_merge_readiness
         ${whereSql}
         ORDER BY assessed_at_iso DESC, ${this.seqCol} DESC
         LIMIT ?`,
        [...params, limit]
      );

      return rows
        .map((row) => parseMergeReadinessRow(row))
        .filter((item): item is PullRequestMergeReadinessAssessment => Boolean(item));
    } catch (err) {
      if (err instanceof ReviewStoreError) throw err;
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        `Failed to query PR merge readiness assessments from ${this.backendType}.`
      );
    }
  }

  async updatePullRequestAiSummary(
    prReviewId: string,
    outcome: PullRequestAiSummaryOutcome
  ): Promise<boolean> {
    await this.ensureInitialized();
    const cleanId = typeof prReviewId === 'string' ? prReviewId.trim() : '';
    if (!cleanId) {
      throw new ReviewStoreError(
        400,
        'INVALID_PR_REVIEW_ID',
        'Pull request review ID is required.'
      );
    }

    try {
      return await this.adapter.inTransaction(async (tx) => {
        const res = await tx.run(
          'UPDATE pull_request_reviews SET ai_summary_json = ? WHERE pr_review_id = ?',
          [JSON.stringify(outcome), cleanId]
        );
        return res.changes > 0;
      });
    } catch (err) {
      if (err instanceof ReviewStoreError) throw err;
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        `Failed to persist PR AI summary outcome into ${this.backendType}.`
      );
    }
  }

  async getPullRequestReviewById(prReviewId: string): Promise<PullRequestAnalyzeResponse | null> {
    await this.ensureInitialized();
    const cleanId = typeof prReviewId === 'string' ? prReviewId.trim() : '';
    if (!cleanId) {
      throw new ReviewStoreError(400, 'INVALID_PR_REVIEW_ID', 'Pull request review ID is required.');
    }

    try {
      const row = await this.adapter.get<{
        pr_review_id: string;
        repo_owner: string;
        repo_name: string;
        repo_full_name: string;
        pull_number: number;
        title: string;
        state: 'open' | 'closed';
        base_branch: string;
        head_branch: string;
        base_sha: string;
        head_sha: string;
        pinned_at: string;
        analyzed_at_iso: string;
        summary_json: string;
        files_json: string;
        ai_summary_json: string | null;
      }>(
        `SELECT
          pr_review_id,
          repo_owner,
          repo_name,
          repo_full_name,
          pull_number,
          title,
          state,
          base_branch,
          head_branch,
          base_sha,
          head_sha,
          pinned_at,
          analyzed_at_iso,
          summary_json,
          files_json,
          ai_summary_json
        FROM pull_request_reviews
        WHERE pr_review_id = ?`,
        [cleanId]
      );

      if (!row) return null;

      const summary = JSON.parse(row.summary_json) as PullRequestAnalyzeResponse['summary'];
      const files = JSON.parse(row.files_json) as PullRequestFileAnalysisResult[];
      const aiReviewSummary = parseAiSummaryJson(row.ai_summary_json);
      const mergeReadiness = (await this.getMergeReadinessByPrReviewId(row.pr_review_id)) ?? undefined;

      return {
        prReviewId: row.pr_review_id,
        owner: row.repo_owner,
        repo: row.repo_name,
        repoFullName: row.repo_full_name,
        pullNumber: Number(row.pull_number),
        title: row.title,
        state: row.state,
        baseBranch: row.base_branch,
        headBranch: row.head_branch,
        baseSha: row.base_sha,
        headSha: row.head_sha,
        pinnedAt: row.pinned_at,
        analyzedAt: row.analyzed_at_iso,
        summary,
        files,
        ...(aiReviewSummary ? { aiReviewSummary } : {}),
        ...(mergeReadiness ? { mergeReadiness } : {}),
        pagination: {
          page: 1,
          perPage: files.length || 30,
          hasNextPage: false,
          hasPrevPage: false,
          nextPage: null,
          prevPage: null,
          lastPage: 1,
        },
        rateLimit: {
          remaining: null,
          resetAt: null,
        },
        persisted: true,
      };
    } catch (err) {
      if (err instanceof ReviewStoreError) throw err;
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        `Failed to load pull request review from ${this.backendType}.`
      );
    }
  }

  async listPullRequestReviews(
    filters: { repoFullName?: string; pullNumber?: number; limit?: number } = {}
  ): Promise<Array<Omit<PullRequestAnalyzeResponse, 'files' | 'pagination' | 'rateLimit'>>> {
    await this.ensureInitialized();
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (typeof filters.repoFullName === 'string' && filters.repoFullName.trim()) {
      clauses.push('LOWER(repo_full_name) = ?');
      params.push(filters.repoFullName.trim().toLowerCase());
    }
    if (
      typeof filters.pullNumber === 'number' &&
      Number.isInteger(filters.pullNumber) &&
      filters.pullNumber > 0
    ) {
      clauses.push('pull_number = ?');
      params.push(filters.pullNumber);
    }

    const limit =
      typeof filters.limit === 'number' && Number.isFinite(filters.limit)
        ? Math.min(200, Math.max(1, Math.floor(filters.limit)))
        : 50;

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const rows = await this.adapter.all<{
        pr_review_id: string;
        repo_owner: string;
        repo_name: string;
        repo_full_name: string;
        pull_number: number;
        title: string;
        state: 'open' | 'closed';
        base_branch: string;
        head_branch: string;
        base_sha: string;
        head_sha: string;
        pinned_at: string;
        analyzed_at_iso: string;
        summary_json: string;
      }>(
        `SELECT
          pr_review_id,
          repo_owner,
          repo_name,
          repo_full_name,
          pull_number,
          title,
          state,
          base_branch,
          head_branch,
          base_sha,
          head_sha,
          pinned_at,
          analyzed_at_iso,
          summary_json
        FROM pull_request_reviews
        ${whereSql}
        ORDER BY analyzed_at_iso DESC, ${this.seqCol} DESC
        LIMIT ?`,
        [...params, limit]
      );

      return rows.map((row) => ({
        prReviewId: row.pr_review_id,
        owner: row.repo_owner,
        repo: row.repo_name,
        repoFullName: row.repo_full_name,
        pullNumber: Number(row.pull_number),
        title: row.title,
        state: row.state,
        baseBranch: row.base_branch,
        headBranch: row.head_branch,
        baseSha: row.base_sha,
        headSha: row.head_sha,
        pinnedAt: row.pinned_at,
        analyzedAt: row.analyzed_at_iso,
        summary: JSON.parse(row.summary_json) as PullRequestAnalyzeResponse['summary'],
        persisted: true,
      }));
    } catch (err) {
      if (err instanceof ReviewStoreError) throw err;
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        `Failed to query pull request reviews from ${this.backendType}.`
      );
    }
  }

  async getOrganizationInsights(
    filters: OrganizationInsightsFilters = {}
  ): Promise<OrganizationInsightsData> {
    await this.ensureInitialized();
    const normalized = normalizeOrganizationInsightsFilters(filters);
    if (normalized.validationError) {
      throw new ReviewStoreError(400, 'INVALID_INSIGHTS_FILTER', normalized.validationError);
    }

    try {
      const repoRows = await this.adapter.all<{ repo_full_name: string }>(
        `SELECT DISTINCT repo_full_name
         FROM pull_request_reviews
         WHERE TRIM(repo_full_name) != ''`
      );
      const availableRepositories = repoRows
        .map((r) => r.repo_full_name)
        .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

      const boundsRow = await this.adapter.get<{
        total_count: number | string;
        earliest_date: string | null;
        latest_date: string | null;
      }>(
        `SELECT
           COUNT(*) AS total_count,
           MIN(substr(analyzed_at_iso, 1, 10)) AS earliest_date,
           MAX(substr(analyzed_at_iso, 1, 10)) AS latest_date
         FROM pull_request_reviews`
      );

      const standaloneCountsRow = await this.adapter.get<{
        standalone_github_count: number | string | null;
        standalone_local_count: number | string | null;
      }>(
        `SELECT
           SUM(CASE WHEN source_type = 'github' AND pull_number IS NULL THEN 1 ELSE 0 END) AS standalone_github_count,
           SUM(CASE WHEN (source_type != 'github' OR source_type IS NULL) AND pull_number IS NULL THEN 1 ELSE 0 END) AS standalone_local_count
         FROM reviews
         WHERE source != 'DEMO DATA'`
      );

      const standaloneRepoRows = await this.adapter.all<{ repo_full_name: string }>(
        `SELECT DISTINCT repo_full_name
         FROM reviews
         WHERE source != 'DEMO DATA'
           AND source_type = 'github'
           AND pull_number IS NULL
           AND repo_full_name IS NOT NULL
           AND TRIM(repo_full_name) != ''`
      );
      const standaloneGitHubRepositories = standaloneRepoRows
        .map((r) => r.repo_full_name)
        .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

      const clauses: string[] = [];
      const params: Array<string | number> = [];

      if (normalized.repoFullName) {
        clauses.push('LOWER(pr.repo_full_name) = ?');
        params.push(normalized.repoFullName.toLowerCase());
      }
      if (normalized.dateFrom) {
        clauses.push('substr(pr.analyzed_at_iso, 1, 10) >= ?');
        params.push(normalized.dateFrom);
      }
      if (normalized.dateTo) {
        clauses.push('substr(pr.analyzed_at_iso, 1, 10) <= ?');
        params.push(normalized.dateTo);
      }

      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = await this.adapter.all<{
        pr_review_id: string;
        repo_owner: string;
        repo_name: string;
        repo_full_name: string;
        pull_number: number;
        title: string;
        state: 'open' | 'closed';
        base_branch: string;
        head_branch: string;
        base_sha: string;
        head_sha: string;
        analyzed_at_iso: string;
        summary_json: string;
        files_json: string;
        assessment_json: string | null;
        ai_recommendations_json: string | null;
      }>(
        `SELECT
           pr.pr_review_id,
           pr.repo_owner,
           pr.repo_name,
           pr.repo_full_name,
           pr.pull_number,
           pr.title,
           pr.state,
           pr.base_branch,
           pr.head_branch,
           pr.base_sha,
           pr.head_sha,
           pr.analyzed_at_iso,
           pr.summary_json,
           pr.files_json,
           mr.assessment_json,
           mr.ai_recommendations_json
         FROM pull_request_reviews pr
         LEFT JOIN pr_merge_readiness mr
           ON mr.pr_review_id = pr.pr_review_id
         ${whereSql}
         ORDER BY pr.analyzed_at_iso DESC, pr.${this.seqCol} DESC
         LIMIT 2000`,
        params
      );

      const records: PersistedPrReviewRecordForInsights[] = rows.map((row) => {
        let parsedSummary: PullRequestAnalyzeResponse['summary'];
        try {
          parsedSummary = JSON.parse(row.summary_json) as PullRequestAnalyzeResponse['summary'];
        } catch {
          parsedSummary = {
            changedFilesInspected: 0,
            analyzedFilesCount: 0,
            skippedFilesCount: 0,
            errorFilesCount: 0,
            totalFindings: 0,
            inDiffFindingsCount: 0,
            contextPreexistingFindingsCount: 0,
            patchUnavailableFindingsCount: 0,
            differentialSummary: {
              comparedFilesCount: 0,
              newFindingsCount: 0,
              resolvedFindingsCount: 0,
              persistentFindingsCount: 0,
              severityChangedCount: 0,
            },
          };
        }

        let parsedFiles: PullRequestFileAnalysisResult[] = [];
        try {
          const candidate = JSON.parse(row.files_json) as unknown;
          if (Array.isArray(candidate)) {
            parsedFiles = candidate as PullRequestFileAnalysisResult[];
          }
        } catch {
          parsedFiles = [];
        }

        const mergeReadiness =
          typeof row.assessment_json === 'string' && row.assessment_json.trim()
            ? parseMergeReadinessRow({
                assessment_json: row.assessment_json,
                ai_recommendations_json: row.ai_recommendations_json,
              }) ?? null
            : null;

        return {
          prReviewId: row.pr_review_id,
          repoOwner: row.repo_owner,
          repoName: row.repo_name,
          repoFullName: row.repo_full_name,
          pullNumber: Number(row.pull_number),
          title: row.title,
          state: row.state,
          baseBranch: row.base_branch,
          headBranch: row.head_branch,
          baseSha: row.base_sha,
          headSha: row.head_sha,
          analyzedAt: row.analyzed_at_iso,
          summary: parsedSummary,
          files: parsedFiles,
          mergeReadiness,
        };
      });

      return aggregateOrganizationInsights({
        reviews: records,
        filters: {
          ...(normalized.repoFullName ? { repoFullName: normalized.repoFullName } : {}),
          ...(normalized.dateFrom ? { dateFrom: normalized.dateFrom } : {}),
          ...(normalized.dateTo ? { dateTo: normalized.dateTo } : {}),
        },
        availableRepositoriesOverride: availableRepositories,
        dateBoundsOverride: {
          earliestDate: boundsRow?.earliest_date ?? null,
          latestDate: boundsRow?.latest_date ?? null,
        },
        totalPersistedPrReviewsInDb: Number(boundsRow?.total_count ?? 0),
        standaloneContext: {
          standaloneGitHubScansCount: Number(standaloneCountsRow?.standalone_github_count ?? 0),
          standaloneLocalScansCount: Number(standaloneCountsRow?.standalone_local_count ?? 0),
          standaloneGitHubRepositories,
        },
      });
    } catch (err) {
      if (err instanceof ReviewStoreError) throw err;
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        `Failed to aggregate organization security and quality insights from ${this.backendType}: ${this.sanitizeErrMsg(err)}`
      );
    }
  }

  async createOAuthState(record: StoredOAuthStateRecord): Promise<void> {
    await this.ensureInitialized();
    try {
      await this.adapter.inTransaction(async (tx) => {
        await tx.run('DELETE FROM github_oauth_states WHERE expires_at_ms <= ?', [Date.now()]);
        await tx.run(
          `INSERT INTO github_oauth_states (
            state,
            redirect_uri,
            opener_origin,
            flow_id,
            created_at_ms,
            expires_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?)`,
          [
            record.state,
            record.redirectUri,
            record.openerOrigin,
            record.flowId ?? null,
            record.createdAtMs,
            record.expiresAtMs,
          ]
        );
      });
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        'Failed to store GitHub OAuth state.'
      );
    }
  }

  async consumeOAuthState(
    state: string,
    nowMs = Date.now()
  ): Promise<StoredOAuthStateRecord | null> {
    await this.ensureInitialized();
    const cleanState = typeof state === 'string' ? state.trim() : '';
    if (!cleanState) return null;

    try {
      return await this.adapter.inTransaction(async (tx) => {
        const row = await tx.get<{
          state: string;
          redirect_uri: string;
          opener_origin: string;
          flow_id: string | null;
          created_at_ms: number | string;
          expires_at_ms: number | string;
        }>(
          `SELECT state, redirect_uri, opener_origin, flow_id, created_at_ms, expires_at_ms
           FROM github_oauth_states
           WHERE state = ?`,
          [cleanState]
        );

        await tx.run('DELETE FROM github_oauth_states WHERE state = ?', [cleanState]);

        const expiresAtMs = row ? Number(row.expires_at_ms) : 0;
        if (!row || expiresAtMs <= nowMs) {
          return null;
        }

        return {
          state: row.state,
          redirectUri: row.redirect_uri,
          openerOrigin: row.opener_origin,
          flowId: row.flow_id,
          createdAtMs: Number(row.created_at_ms),
          expiresAtMs,
        };
      });
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        'Failed to verify GitHub OAuth state.'
      );
    }
  }

  async upsertGitHubSession(session: StoredGitHubSessionRecord): Promise<void> {
    await this.ensureInitialized();
    try {
      await this.adapter.inTransaction(async (tx) => {
        await tx.run('DELETE FROM github_sessions WHERE expires_at <= ?', [
          new Date().toISOString(),
        ]);

        await tx.run(
          `INSERT INTO github_sessions (
            session_id,
            github_user_id,
            login,
            display_name,
            avatar_url,
            scopes,
            token_type,
            access_token_enc,
            refresh_token_enc,
            token_expires_at,
            created_at,
            updated_at,
            expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET
            github_user_id = excluded.github_user_id,
            login = excluded.login,
            display_name = excluded.display_name,
            avatar_url = excluded.avatar_url,
            scopes = excluded.scopes,
            token_type = excluded.token_type,
            access_token_enc = excluded.access_token_enc,
            refresh_token_enc = excluded.refresh_token_enc,
            token_expires_at = excluded.token_expires_at,
            updated_at = excluded.updated_at,
            expires_at = excluded.expires_at`,
          [
            session.sessionId,
            session.githubUserId,
            session.login,
            session.displayName,
            session.avatarUrl,
            JSON.stringify(session.scopes),
            session.tokenType,
            session.accessTokenEnc,
            session.refreshTokenEnc,
            session.tokenExpiresAt,
            session.createdAt,
            session.updatedAt,
            session.expiresAt,
          ]
        );
      });
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        'Failed to persist GitHub session.'
      );
    }
  }

  async getGitHubSession(
    sessionId: string,
    nowIso = new Date().toISOString()
  ): Promise<StoredGitHubSessionRecord | null> {
    await this.ensureInitialized();
    const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!cleanId) return null;

    try {
      const row = await this.adapter.get<{
        session_id: string;
        github_user_id: number | string;
        login: string;
        display_name: string | null;
        avatar_url: string | null;
        scopes: string;
        token_type: string;
        access_token_enc: string;
        refresh_token_enc: string | null;
        token_expires_at: string | null;
        created_at: string;
        updated_at: string;
        expires_at: string;
      }>(
        `SELECT
          session_id,
          github_user_id,
          login,
          display_name,
          avatar_url,
          scopes,
          token_type,
          access_token_enc,
          refresh_token_enc,
          token_expires_at,
          created_at,
          updated_at,
          expires_at
        FROM github_sessions
        WHERE session_id = ?`,
        [cleanId]
      );

      if (!row) return null;
      if (row.expires_at <= nowIso) {
        await this.deleteGitHubSession(cleanId);
        return null;
      }

      let parsedScopes: string[] = [];
      try {
        const rawScopes = JSON.parse(row.scopes);
        if (Array.isArray(rawScopes)) {
          parsedScopes = rawScopes.filter((s): s is string => typeof s === 'string');
        }
      } catch {
        parsedScopes = [];
      }

      return {
        sessionId: row.session_id,
        githubUserId: Number(row.github_user_id),
        login: row.login,
        displayName: row.display_name,
        avatarUrl: row.avatar_url,
        scopes: parsedScopes,
        tokenType: row.token_type,
        accessTokenEnc: row.access_token_enc,
        refreshTokenEnc: row.refresh_token_enc,
        tokenExpiresAt: row.token_expires_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        expiresAt: row.expires_at,
      };
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        'Failed to read GitHub session.'
      );
    }
  }

  async deleteGitHubSession(sessionId: string): Promise<void> {
    await this.ensureInitialized();
    const cleanId = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!cleanId) return;
    try {
      await this.adapter.inTransaction(async (tx) => {
        await tx.run('DELETE FROM github_sessions WHERE session_id = ?', [cleanId]);
      });
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        'Failed to remove GitHub session.'
      );
    }
  }

  async createAuthHandoff(record: {
    handoffCode: string;
    sessionId: string;
    openerOrigin: string;
    expiresAtMs: number;
  }): Promise<void> {
    await this.ensureInitialized();
    try {
      await this.adapter.inTransaction(async (tx) => {
        await tx.run('DELETE FROM github_auth_handoffs WHERE expires_at_ms <= ?', [Date.now()]);
        await tx.run(
          `INSERT INTO github_auth_handoffs (
            handoff_code,
            session_id,
            opener_origin,
            expires_at_ms
          ) VALUES (?, ?, ?, ?)`,
          [record.handoffCode, record.sessionId, record.openerOrigin, record.expiresAtMs]
        );
      });
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        'Failed to create GitHub auth handoff token.'
      );
    }
  }

  async consumeAuthHandoff(
    handoffCode: string,
    expectedOpenerOrigin: string,
    nowMs = Date.now()
  ): Promise<{ sessionId: string } | null> {
    await this.ensureInitialized();
    const cleanCode = typeof handoffCode === 'string' ? handoffCode.trim() : '';
    if (!cleanCode) return null;

    try {
      return await this.adapter.inTransaction(async (tx) => {
        const row = await tx.get<{
          handoff_code: string;
          session_id: string;
          opener_origin: string;
          expires_at_ms: number | string;
        }>(
          `SELECT handoff_code, session_id, opener_origin, expires_at_ms
           FROM github_auth_handoffs
           WHERE handoff_code = ?`,
          [cleanCode]
        );

        await tx.run('DELETE FROM github_auth_handoffs WHERE handoff_code = ?', [cleanCode]);

        if (!row || Number(row.expires_at_ms) <= nowMs) return null;
        if (row.opener_origin !== expectedOpenerOrigin) return null;

        // Enforce strict single-use across both handoffCode and flowId channels
        await tx.run('DELETE FROM github_oauth_flow_results WHERE session_id = ?', [
          row.session_id,
        ]);

        return { sessionId: row.session_id };
      });
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        'Failed to consume GitHub auth handoff token.'
      );
    }
  }

  async saveAuthFlowResult(record: StoredOAuthFlowResult): Promise<void> {
    await this.ensureInitialized();
    try {
      await this.adapter.inTransaction(async (tx) => {
        await tx.run('DELETE FROM github_oauth_flow_results WHERE expires_at_ms <= ?', [
          Date.now(),
        ]);
        await tx.run(
          `INSERT INTO github_oauth_flow_results (
            flow_id,
            status,
            session_id,
            error_code,
            error_message,
            opener_origin,
            expires_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(flow_id) DO UPDATE SET
            status = excluded.status,
            session_id = excluded.session_id,
            error_code = excluded.error_code,
            error_message = excluded.error_message,
            opener_origin = excluded.opener_origin,
            expires_at_ms = excluded.expires_at_ms`,
          [
            record.flowId,
            record.status,
            record.sessionId,
            record.errorCode,
            record.errorMessage,
            record.openerOrigin,
            record.expiresAtMs,
          ]
        );
      });
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        'Failed to store GitHub OAuth flow completion state.'
      );
    }
  }

  async consumeAuthFlowResult(
    flowId: string,
    expectedOpenerOrigin: string,
    nowMs = Date.now()
  ): Promise<StoredOAuthFlowResult | null> {
    await this.ensureInitialized();
    const cleanFlowId = typeof flowId === 'string' ? flowId.trim() : '';
    if (!cleanFlowId) return null;

    try {
      return await this.adapter.inTransaction(async (tx) => {
        const row = await tx.get<{
          flow_id: string;
          status: string;
          session_id: string | null;
          error_code: string | null;
          error_message: string | null;
          opener_origin: string;
          expires_at_ms: number | string;
        }>(
          `SELECT flow_id, status, session_id, error_code, error_message, opener_origin, expires_at_ms
           FROM github_oauth_flow_results
           WHERE flow_id = ?`,
          [cleanFlowId]
        );

        await tx.run('DELETE FROM github_oauth_flow_results WHERE flow_id = ?', [cleanFlowId]);

        const expiresAtMs = row ? Number(row.expires_at_ms) : 0;
        if (!row || expiresAtMs <= nowMs) return null;
        if (row.opener_origin !== expectedOpenerOrigin) return null;

        if (row.session_id) {
          await tx.run('DELETE FROM github_auth_handoffs WHERE session_id = ?', [row.session_id]);
        }

        return {
          flowId: row.flow_id,
          status: row.status === 'error' ? 'error' : 'success',
          sessionId: row.session_id,
          errorCode: row.error_code,
          errorMessage: row.error_message,
          openerOrigin: row.opener_origin,
          expiresAtMs,
        };
      });
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        'Failed to consume GitHub auth flow completion state.'
      );
    }
  }

  async getPreviousMergeReadinessForPr(
    repoFullName: string,
    pullNumber: number,
    excludePrReviewId?: string
  ): Promise<PullRequestMergeReadinessAssessment | null> {
    await this.ensureInitialized();
    const cleanRepo = typeof repoFullName === 'string' ? repoFullName.trim().toLowerCase() : '';
    if (!cleanRepo || !Number.isInteger(pullNumber) || pullNumber < 1) {
      return null;
    }

    try {
      const sql = excludePrReviewId
        ? `SELECT assessment_json, ai_recommendations_json
           FROM pr_merge_readiness
           WHERE LOWER(repo_full_name) = ? AND pull_number = ? AND pr_review_id != ?
           ORDER BY assessed_at_iso DESC, ${this.seqCol} DESC
           LIMIT 1`
        : `SELECT assessment_json, ai_recommendations_json
           FROM pr_merge_readiness
           WHERE LOWER(repo_full_name) = ? AND pull_number = ?
           ORDER BY assessed_at_iso DESC, ${this.seqCol} DESC
           LIMIT 1`;
      const row = await this.adapter.get<{
        assessment_json: string;
        ai_recommendations_json: string | null;
      }>(
        sql,
        excludePrReviewId ? [cleanRepo, pullNumber, excludePrReviewId] : [cleanRepo, pullNumber]
      );

      if (!row) return null;
      return parseMergeReadinessRow(row) ?? null;
    } catch {
      return null;
    }
  }

  private mapApiKeyRowToSummary(
    row: {
      key_id: string;
      label: string;
      key_prefix: string;
      scopes_json: string;
      rate_limit_per_min: number | string;
      created_at_iso: string;
      expires_at_iso: string | null;
      revoked_at_iso: string | null;
      last_used_at_iso: string | null;
    },
    nowIso = new Date().toISOString()
  ): DeveloperApiKeySummary {
    let scopes: ApiKeyScope[] = [];
    try {
      const parsed = JSON.parse(row.scopes_json);
      if (Array.isArray(parsed)) {
        scopes = parsed.filter(
          (s): s is ApiKeyScope =>
            s === 'reviews:read' || s === 'pull_requests:read' || s === 'insights:read'
        );
      }
    } catch {
      scopes = [];
    }

    let status: DeveloperApiKeyStatus = 'active';
    if (row.revoked_at_iso) {
      status = 'revoked';
    } else if (row.expires_at_iso && row.expires_at_iso <= nowIso) {
      status = 'expired';
    }

    return {
      keyId: row.key_id,
      label: row.label,
      keyPrefix: row.key_prefix,
      scopes,
      rateLimitPerMin: Number(row.rate_limit_per_min),
      createdAt: row.created_at_iso,
      expiresAt: row.expires_at_iso,
      revokedAt: row.revoked_at_iso,
      lastUsedAt: row.last_used_at_iso,
      status,
    };
  }

  async createDeveloperApiKey(record: {
    keyId: string;
    label: string;
    keyPrefix: string;
    keyHash: string;
    scopes: ApiKeyScope[];
    rateLimitPerMin: number;
    createdAtIso: string;
    expiresAtIso: string | null;
  }): Promise<DeveloperApiKeySummary> {
    await this.ensureInitialized();
    try {
      return await this.adapter.inTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO developer_api_keys (
            key_id,
            label,
            key_prefix,
            key_hash,
            scopes_json,
            rate_limit_per_min,
            created_at_iso,
            expires_at_iso,
            revoked_at_iso,
            last_used_at_iso
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
          [
            record.keyId,
            record.label,
            record.keyPrefix,
            record.keyHash,
            JSON.stringify(record.scopes),
            record.rateLimitPerMin,
            record.createdAtIso,
            record.expiresAtIso,
          ]
        );

        return {
          keyId: record.keyId,
          label: record.label,
          keyPrefix: record.keyPrefix,
          scopes: [...record.scopes],
          rateLimitPerMin: record.rateLimitPerMin,
          createdAt: record.createdAtIso,
          expiresAt: record.expiresAtIso,
          revokedAt: null,
          lastUsedAt: null,
          status:
            record.expiresAtIso && record.expiresAtIso <= new Date().toISOString()
              ? 'expired'
              : 'active',
        };
      });
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        `Failed to store developer API key metadata in ${this.backendType}.`
      );
    }
  }

  async listDeveloperApiKeys(
    nowIso = new Date().toISOString()
  ): Promise<DeveloperApiKeySummary[]> {
    await this.ensureInitialized();
    try {
      const rows = await this.adapter.all<{
        key_id: string;
        label: string;
        key_prefix: string;
        scopes_json: string;
        rate_limit_per_min: number | string;
        created_at_iso: string;
        expires_at_iso: string | null;
        revoked_at_iso: string | null;
        last_used_at_iso: string | null;
      }>(
        `SELECT
          key_id,
          label,
          key_prefix,
          scopes_json,
          rate_limit_per_min,
          created_at_iso,
          expires_at_iso,
          revoked_at_iso,
          last_used_at_iso
        FROM developer_api_keys
        ORDER BY created_at_iso DESC, ${this.seqCol} DESC
        LIMIT 200`
      );

      return rows.map((r) => this.mapApiKeyRowToSummary(r, nowIso));
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        `Failed to list developer API keys from ${this.backendType}.`
      );
    }
  }

  async findDeveloperApiKeyForAuthByPrefix(keyPrefix: string): Promise<{
    keyId: string;
    label: string;
    keyPrefix: string;
    keyHash: string;
    scopes: ApiKeyScope[];
    rateLimitPerMin: number;
    createdAtIso: string;
    expiresAtIso: string | null;
    revokedAtIso: string | null;
    lastUsedAtIso: string | null;
  } | null> {
    await this.ensureInitialized();
    const cleanPrefix = typeof keyPrefix === 'string' ? keyPrefix.trim() : '';
    if (!cleanPrefix) return null;

    try {
      const row = await this.adapter.get<{
        key_id: string;
        label: string;
        key_prefix: string;
        key_hash: string;
        scopes_json: string;
        rate_limit_per_min: number | string;
        created_at_iso: string;
        expires_at_iso: string | null;
        revoked_at_iso: string | null;
        last_used_at_iso: string | null;
      }>(
        `SELECT
          key_id,
          label,
          key_prefix,
          key_hash,
          scopes_json,
          rate_limit_per_min,
          created_at_iso,
          expires_at_iso,
          revoked_at_iso,
          last_used_at_iso
        FROM developer_api_keys
        WHERE key_prefix = ?`,
        [cleanPrefix]
      );

      if (!row) return null;
      const summary = this.mapApiKeyRowToSummary(row);
      return {
        keyId: row.key_id,
        label: row.label,
        keyPrefix: row.key_prefix,
        keyHash: row.key_hash,
        scopes: summary.scopes,
        rateLimitPerMin: Number(row.rate_limit_per_min),
        createdAtIso: row.created_at_iso,
        expiresAtIso: row.expires_at_iso,
        revokedAtIso: row.revoked_at_iso,
        lastUsedAtIso: row.last_used_at_iso,
      };
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        `Failed to verify developer API key against ${this.backendType}.`
      );
    }
  }

  async touchDeveloperApiKeyLastUsed(
    keyId: string,
    usedAtIso = new Date().toISOString()
  ): Promise<void> {
    await this.ensureInitialized();
    const cleanId = typeof keyId === 'string' ? keyId.trim() : '';
    if (!cleanId) return;
    try {
      await this.adapter.run(
        'UPDATE developer_api_keys SET last_used_at_iso = ? WHERE key_id = ?',
        [usedAtIso, cleanId]
      );
    } catch {
      // Non-fatal usage timestamp update
    }
  }

  async revokeDeveloperApiKey(
    keyId: string,
    revokedAtIso = new Date().toISOString()
  ): Promise<DeveloperApiKeySummary | null> {
    await this.ensureInitialized();
    const cleanId = typeof keyId === 'string' ? keyId.trim() : '';
    if (!cleanId) {
      throw new ReviewStoreError(400, 'INVALID_KEY_ID', 'API key ID is required.');
    }

    try {
      return await this.adapter.inTransaction(async (tx) => {
        const existing = await tx.get<{
          key_id: string;
          label: string;
          key_prefix: string;
          scopes_json: string;
          rate_limit_per_min: number | string;
          created_at_iso: string;
          expires_at_iso: string | null;
          revoked_at_iso: string | null;
          last_used_at_iso: string | null;
        }>(
          `SELECT
            key_id,
            label,
            key_prefix,
            scopes_json,
            rate_limit_per_min,
            created_at_iso,
            expires_at_iso,
            revoked_at_iso,
            last_used_at_iso
          FROM developer_api_keys
          WHERE key_id = ?`,
          [cleanId]
        );

        if (!existing) return null;

        const effectiveRevokedAt = existing.revoked_at_iso ?? revokedAtIso;
        if (!existing.revoked_at_iso) {
          await tx.run(
            'UPDATE developer_api_keys SET revoked_at_iso = ? WHERE key_id = ?',
            [effectiveRevokedAt, cleanId]
          );
        }

        return this.mapApiKeyRowToSummary({
          ...existing,
          revoked_at_iso: effectiveRevokedAt,
        });
      });
    } catch (err) {
      if (err instanceof ReviewStoreError) throw err;
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        `Failed to revoke developer API key in ${this.backendType}.`
      );
    }
  }

  private mapWebhookRow(row: {
    webhook_id: string;
    url: string;
    description: string | null;
    events_json: string;
    secret_prefix: string;
    active: number | string;
    created_at_iso: string;
    updated_at_iso: string;
    secret_rotated_at_iso: string | null;
    last_delivery_status?: string | null;
    last_delivery_at?: string | null;
    last_http_status?: number | string | null;
  }): DeveloperWebhookEndpoint {
    let events: WebhookEventType[] = [];
    try {
      const parsed = JSON.parse(row.events_json);
      if (Array.isArray(parsed)) {
        events = parsed.filter(
          (e): e is WebhookEventType =>
            e === 'review.completed' ||
            e === 'pull_request.review.completed' ||
            e === 'readiness.assessed' ||
            e === 'readiness.changed' ||
            e === 'webhook.test'
        );
      }
    } catch {
      events = [];
    }

    const lastStatus =
      row.last_delivery_status === 'pending' ||
      row.last_delivery_status === 'retrying' ||
      row.last_delivery_status === 'delivered' ||
      row.last_delivery_status === 'failed'
        ? (row.last_delivery_status as WebhookDeliveryStatus)
        : null;

    const lastHttpStatus =
      row.last_http_status !== null &&
      row.last_http_status !== undefined &&
      Number.isFinite(Number(row.last_http_status))
        ? Number(row.last_http_status)
        : null;

    return {
      webhookId: row.webhook_id,
      url: row.url,
      description: row.description,
      events,
      secretPrefix: row.secret_prefix,
      active: Boolean(Number(row.active)),
      createdAt: row.created_at_iso,
      updatedAt: row.updated_at_iso,
      secretRotatedAt: row.secret_rotated_at_iso,
      lastDeliveryStatus: lastStatus,
      lastDeliveryAt: row.last_delivery_at ?? null,
      lastHttpStatus,
    };
  }

  async createDeveloperWebhook(record: {
    webhookId: string;
    url: string;
    description: string | null;
    events: WebhookEventType[];
    secretEnc: string;
    secretPrefix: string;
    active: boolean;
    createdAtIso: string;
  }): Promise<DeveloperWebhookEndpoint> {
    await this.ensureInitialized();
    try {
      return await this.adapter.inTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO developer_webhooks (
            webhook_id,
            url,
            description,
            events_json,
            secret_enc,
            secret_prefix,
            active,
            created_at_iso,
            updated_at_iso,
            secret_rotated_at_iso
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          [
            record.webhookId,
            record.url,
            record.description,
            JSON.stringify(record.events),
            record.secretEnc,
            record.secretPrefix,
            record.active ? 1 : 0,
            record.createdAtIso,
            record.createdAtIso,
          ]
        );

        return {
          webhookId: record.webhookId,
          url: record.url,
          description: record.description,
          events: [...record.events],
          secretPrefix: record.secretPrefix,
          active: record.active,
          createdAt: record.createdAtIso,
          updatedAt: record.createdAtIso,
          secretRotatedAt: null,
          lastDeliveryStatus: null,
          lastDeliveryAt: null,
          lastHttpStatus: null,
        };
      });
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        `Failed to persist webhook endpoint configuration in ${this.backendType}.`
      );
    }
  }

  async listDeveloperWebhooks(): Promise<DeveloperWebhookEndpoint[]> {
    await this.ensureInitialized();
    try {
      const rows = await this.adapter.all<{
        webhook_id: string;
        url: string;
        description: string | null;
        events_json: string;
        secret_prefix: string;
        active: number;
        created_at_iso: string;
        updated_at_iso: string;
        secret_rotated_at_iso: string | null;
        last_delivery_status: string | null;
        last_delivery_at: string | null;
        last_http_status: number | null;
      }>(
        `SELECT
          w.webhook_id,
          w.url,
          w.description,
          w.events_json,
          w.secret_prefix,
          w.active,
          w.created_at_iso,
          w.updated_at_iso,
          w.secret_rotated_at_iso,
          (SELECT d.status FROM webhook_deliveries d WHERE d.webhook_id = w.webhook_id ORDER BY d.created_at_iso DESC, d.${this.seqCol} DESC LIMIT 1) AS last_delivery_status,
          (SELECT d.last_attempt_at_iso FROM webhook_deliveries d WHERE d.webhook_id = w.webhook_id ORDER BY d.created_at_iso DESC, d.${this.seqCol} DESC LIMIT 1) AS last_delivery_at,
          (SELECT d.http_status FROM webhook_deliveries d WHERE d.webhook_id = w.webhook_id ORDER BY d.created_at_iso DESC, d.${this.seqCol} DESC LIMIT 1) AS last_http_status
        FROM developer_webhooks w
        ORDER BY w.created_at_iso DESC, w.${this.seqCol} DESC
        LIMIT 100`
      );

      return rows.map((r) => this.mapWebhookRow(r));
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        `Failed to list developer webhooks from ${this.backendType}.`
      );
    }
  }

  async getDeveloperWebhookById(webhookId: string): Promise<DeveloperWebhookEndpoint | null> {
    await this.ensureInitialized();
    const cleanId = typeof webhookId === 'string' ? webhookId.trim() : '';
    if (!cleanId) return null;

    try {
      const row = await this.adapter.get<{
        webhook_id: string;
        url: string;
        description: string | null;
        events_json: string;
        secret_prefix: string;
        active: number;
        created_at_iso: string;
        updated_at_iso: string;
        secret_rotated_at_iso: string | null;
        last_delivery_status: string | null;
        last_delivery_at: string | null;
        last_http_status: number | null;
      }>(
        `SELECT
          w.webhook_id,
          w.url,
          w.description,
          w.events_json,
          w.secret_prefix,
          w.active,
          w.created_at_iso,
          w.updated_at_iso,
          w.secret_rotated_at_iso,
          (SELECT d.status FROM webhook_deliveries d WHERE d.webhook_id = w.webhook_id ORDER BY d.created_at_iso DESC, d.${this.seqCol} DESC LIMIT 1) AS last_delivery_status,
          (SELECT d.last_attempt_at_iso FROM webhook_deliveries d WHERE d.webhook_id = w.webhook_id ORDER BY d.created_at_iso DESC, d.${this.seqCol} DESC LIMIT 1) AS last_delivery_at,
          (SELECT d.http_status FROM webhook_deliveries d WHERE d.webhook_id = w.webhook_id ORDER BY d.created_at_iso DESC, d.${this.seqCol} DESC LIMIT 1) AS last_http_status
        FROM developer_webhooks w
        WHERE w.webhook_id = ?`,
        [cleanId]
      );

      return row ? this.mapWebhookRow(row) : null;
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        `Failed to load webhook endpoint from ${this.backendType}.`
      );
    }
  }

  async getDeveloperWebhookWithSecretForDelivery(
    webhookId: string
  ): Promise<{ endpoint: DeveloperWebhookEndpoint; secretEnc: string } | null> {
    await this.ensureInitialized();
    const cleanId = typeof webhookId === 'string' ? webhookId.trim() : '';
    if (!cleanId) return null;

    try {
      const row = await this.adapter.get<{
        webhook_id: string;
        url: string;
        description: string | null;
        events_json: string;
        secret_enc: string;
        secret_prefix: string;
        active: number;
        created_at_iso: string;
        updated_at_iso: string;
        secret_rotated_at_iso: string | null;
      }>(
        `SELECT
          webhook_id,
          url,
          description,
          events_json,
          secret_enc,
          secret_prefix,
          active,
          created_at_iso,
          updated_at_iso,
          secret_rotated_at_iso
        FROM developer_webhooks
        WHERE webhook_id = ?`,
        [cleanId]
      );

      if (!row) return null;
      return {
        endpoint: this.mapWebhookRow(row),
        secretEnc: row.secret_enc,
      };
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        `Failed to load webhook signing configuration from ${this.backendType}.`
      );
    }
  }

  async listActiveWebhooksForEvent(
    eventType: WebhookEventType
  ): Promise<Array<{ endpoint: DeveloperWebhookEndpoint; secretEnc: string }>> {
    await this.ensureInitialized();
    try {
      const rows = await this.adapter.all<{
        webhook_id: string;
        url: string;
        description: string | null;
        events_json: string;
        secret_enc: string;
        secret_prefix: string;
        active: number;
        created_at_iso: string;
        updated_at_iso: string;
        secret_rotated_at_iso: string | null;
      }>(
        `SELECT
          webhook_id,
          url,
          description,
          events_json,
          secret_enc,
          secret_prefix,
          active,
          created_at_iso,
          updated_at_iso,
          secret_rotated_at_iso
        FROM developer_webhooks
        WHERE active = 1
        ORDER BY created_at_iso DESC`
      );

      return rows
        .map((row) => ({
          endpoint: this.mapWebhookRow(row),
          secretEnc: row.secret_enc,
        }))
        .filter((item) => item.endpoint.events.includes(eventType));
    } catch {
      return [];
    }
  }

  async updateDeveloperWebhook(
    webhookId: string,
    patch: {
      active?: boolean;
      events?: WebhookEventType[];
      description?: string | null;
    }
  ): Promise<DeveloperWebhookEndpoint | null> {
    await this.ensureInitialized();
    const cleanId = typeof webhookId === 'string' ? webhookId.trim() : '';
    if (!cleanId) {
      throw new ReviewStoreError(400, 'INVALID_WEBHOOK_ID', 'Webhook ID is required.');
    }

    try {
      const updated = await this.adapter.inTransaction(async (tx) => {
        const current = await tx.get<{
          webhook_id: string;
          active: number;
          events_json: string;
          description: string | null;
        }>(
          'SELECT webhook_id, active, events_json, description FROM developer_webhooks WHERE webhook_id = ?',
          [cleanId]
        );
        if (!current) return false;

        const nextActive = typeof patch.active === 'boolean' ? (patch.active ? 1 : 0) : Number(current.active);
        const nextEventsJson = patch.events ? JSON.stringify(patch.events) : current.events_json;
        const nextDescription =
          patch.description !== undefined ? patch.description : current.description;
        const nowIso = new Date().toISOString();

        await tx.run(
          `UPDATE developer_webhooks
           SET active = ?, events_json = ?, description = ?, updated_at_iso = ?
           WHERE webhook_id = ?`,
          [nextActive, nextEventsJson, nextDescription, nowIso, cleanId]
        );
        return true;
      });

      return updated ? await this.getDeveloperWebhookById(cleanId) : null;
    } catch (err) {
      if (err instanceof ReviewStoreError) throw err;
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        `Failed to update developer webhook endpoint in ${this.backendType}.`
      );
    }
  }

  async rotateDeveloperWebhookSecret(
    webhookId: string,
    secretEnc: string,
    secretPrefix: string,
    rotatedAtIso = new Date().toISOString()
  ): Promise<DeveloperWebhookEndpoint | null> {
    await this.ensureInitialized();
    const cleanId = typeof webhookId === 'string' ? webhookId.trim() : '';
    if (!cleanId) {
      throw new ReviewStoreError(400, 'INVALID_WEBHOOK_ID', 'Webhook ID is required.');
    }

    try {
      const updated = await this.adapter.inTransaction(async (tx) => {
        const res = await tx.run(
          `UPDATE developer_webhooks
           SET secret_enc = ?, secret_prefix = ?, secret_rotated_at_iso = ?, updated_at_iso = ?
           WHERE webhook_id = ?`,
          [secretEnc, secretPrefix, rotatedAtIso, rotatedAtIso, cleanId]
        );
        return res.changes > 0;
      });
      return updated ? await this.getDeveloperWebhookById(cleanId) : null;
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        `Failed to rotate webhook signing secret in ${this.backendType}.`
      );
    }
  }

  async deleteDeveloperWebhook(webhookId: string): Promise<boolean> {
    await this.ensureInitialized();
    const cleanId = typeof webhookId === 'string' ? webhookId.trim() : '';
    if (!cleanId) {
      throw new ReviewStoreError(400, 'INVALID_WEBHOOK_ID', 'Webhook ID is required.');
    }

    try {
      return await this.adapter.inTransaction(async (tx) => {
        const res = await tx.run(
          'DELETE FROM developer_webhooks WHERE webhook_id = ?',
          [cleanId]
        );
        return res.changes > 0;
      });
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_WRITE_FAILED',
        `Failed to delete developer webhook from ${this.backendType}.`
      );
    }
  }

  async createWebhookDelivery(record: WebhookDeliveryRecord): Promise<void> {
    await this.ensureInitialized();
    try {
      await this.adapter.inTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO webhook_deliveries (
            delivery_id,
            webhook_id,
            webhook_url,
            event_type,
            event_id,
            payload_summary,
            status,
            attempt_count,
            max_attempts,
            http_status,
            error_code,
            error_message,
            next_retry_at_iso,
            last_attempt_at_iso,
            created_at_iso,
            duration_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            record.deliveryId,
            record.webhookId,
            record.webhookUrl,
            record.eventType,
            record.eventId,
            record.payloadSummary ?? null,
            record.status,
            record.attemptCount,
            record.maxAttempts,
            record.httpStatus,
            record.errorCode,
            record.errorMessage,
            record.nextRetryAt,
            record.lastAttemptAt,
            record.createdAt,
            record.durationMs,
          ]
        );
      });
    } catch {
      // Delivery logging errors should not break analysis pipeline
    }
  }

  async updateWebhookDelivery(
    deliveryId: string,
    patch: {
      status: WebhookDeliveryStatus;
      attemptCount: number;
      httpStatus: number | null;
      errorCode: string | null;
      errorMessage: string | null;
      nextRetryAt: string | null;
      lastAttemptAt: string | null;
      durationMs: number | null;
    }
  ): Promise<WebhookDeliveryRecord | null> {
    await this.ensureInitialized();
    try {
      await this.adapter.inTransaction(async (tx) => {
        await tx.run(
          `UPDATE webhook_deliveries
           SET status = ?,
               attempt_count = ?,
               http_status = ?,
               error_code = ?,
               error_message = ?,
               next_retry_at_iso = ?,
               last_attempt_at_iso = ?,
               duration_ms = ?
           WHERE delivery_id = ?`,
          [
            patch.status,
            patch.attemptCount,
            patch.httpStatus,
            patch.errorCode,
            patch.errorMessage,
            patch.nextRetryAt,
            patch.lastAttemptAt,
            patch.durationMs,
            deliveryId,
          ]
        );
      });

      const row = await this.adapter.get<{
        delivery_id: string;
        webhook_id: string;
        webhook_url: string;
        event_type: WebhookEventType;
        event_id: string;
        payload_summary: string | null;
        status: WebhookDeliveryStatus;
        attempt_count: number | string;
        max_attempts: number | string;
        http_status: number | string | null;
        error_code: string | null;
        error_message: string | null;
        next_retry_at_iso: string | null;
        last_attempt_at_iso: string | null;
        created_at_iso: string;
        duration_ms: number | string | null;
      }>(
        `SELECT
          delivery_id,
          webhook_id,
          webhook_url,
          event_type,
          event_id,
          payload_summary,
          status,
          attempt_count,
          max_attempts,
          http_status,
          error_code,
          error_message,
          next_retry_at_iso,
          last_attempt_at_iso,
          created_at_iso,
          duration_ms
        FROM webhook_deliveries
        WHERE delivery_id = ?`,
        [deliveryId]
      );

      if (!row) return null;
      return {
        deliveryId: row.delivery_id,
        webhookId: row.webhook_id,
        webhookUrl: row.webhook_url,
        eventType: row.event_type,
        eventId: row.event_id,
        ...(row.payload_summary ? { payloadSummary: row.payload_summary } : {}),
        status: row.status,
        attemptCount: Number(row.attempt_count),
        maxAttempts: Number(row.max_attempts),
        httpStatus:
          row.http_status !== null && row.http_status !== undefined ? Number(row.http_status) : null,
        errorCode: row.error_code,
        errorMessage: row.error_message,
        nextRetryAt: row.next_retry_at_iso,
        lastAttemptAt: row.last_attempt_at_iso,
        createdAt: row.created_at_iso,
        durationMs:
          row.duration_ms !== null && row.duration_ms !== undefined ? Number(row.duration_ms) : null,
      };
    } catch {
      return null;
    }
  }

  async listWebhookDeliveries(
    filters: { webhookId?: string; status?: WebhookDeliveryStatus; limit?: number } = {}
  ): Promise<WebhookDeliveryRecord[]> {
    await this.ensureInitialized();
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (typeof filters.webhookId === 'string' && filters.webhookId.trim()) {
      clauses.push('webhook_id = ?');
      params.push(filters.webhookId.trim());
    }
    if (
      filters.status === 'pending' ||
      filters.status === 'retrying' ||
      filters.status === 'delivered' ||
      filters.status === 'failed'
    ) {
      clauses.push('status = ?');
      params.push(filters.status);
    }

    const limit =
      typeof filters.limit === 'number' && Number.isFinite(filters.limit)
        ? Math.min(200, Math.max(1, Math.floor(filters.limit)))
        : 50;

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    try {
      const rows = await this.adapter.all<{
        delivery_id: string;
        webhook_id: string;
        webhook_url: string;
        event_type: WebhookEventType;
        event_id: string;
        payload_summary: string | null;
        status: WebhookDeliveryStatus;
        attempt_count: number | string;
        max_attempts: number | string;
        http_status: number | string | null;
        error_code: string | null;
        error_message: string | null;
        next_retry_at_iso: string | null;
        last_attempt_at_iso: string | null;
        created_at_iso: string;
        duration_ms: number | string | null;
      }>(
        `SELECT
          delivery_id,
          webhook_id,
          webhook_url,
          event_type,
          event_id,
          payload_summary,
          status,
          attempt_count,
          max_attempts,
          http_status,
          error_code,
          error_message,
          next_retry_at_iso,
          last_attempt_at_iso,
          created_at_iso,
          duration_ms
        FROM webhook_deliveries
        ${whereSql}
        ORDER BY created_at_iso DESC, ${this.seqCol} DESC
        LIMIT ?`,
        [...params, limit]
      );

      return rows.map((row) => ({
        deliveryId: row.delivery_id,
        webhookId: row.webhook_id,
        webhookUrl: row.webhook_url,
        eventType: row.event_type,
        eventId: row.event_id,
        ...(row.payload_summary ? { payloadSummary: row.payload_summary } : {}),
        status: row.status,
        attemptCount: Number(row.attempt_count),
        maxAttempts: Number(row.max_attempts),
        httpStatus:
          row.http_status !== null && row.http_status !== undefined ? Number(row.http_status) : null,
        errorCode: row.error_code,
        errorMessage: row.error_message,
        nextRetryAt: row.next_retry_at_iso,
        lastAttemptAt: row.last_attempt_at_iso,
        createdAt: row.created_at_iso,
        durationMs:
          row.duration_ms !== null && row.duration_ms !== undefined ? Number(row.duration_ms) : null,
      }));
    } catch {
      throw new ReviewStoreError(
        500,
        'DATABASE_READ_FAILED',
        `Failed to load webhook delivery history from ${this.backendType}.`
      );
    }
  }

  async ping(): Promise<boolean> {
    if (this.closed) return false;
    try {
      await this.ensureInitialized();
      const row = await this.adapter.get<{ ok?: number | string }>('SELECT 1 AS ok');
      return Number(row?.ok) === 1;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.adapter.close();
  }
}
