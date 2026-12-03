export type NavSectionId =
  | 'dashboard'
  | 'organization-insights'
  | 'code-review'
  | 'analysis-results'
  | 'review-history'
  | 'rule-engine'
  | 'github-integration'
  | 'merge-queue'
  | 'api-webhooks'
  | 'organization-settings';

export type CodeLanguage = 'python' | 'typescript' | 'go' | 'sql';

export type Severity = 'critical' | 'high' | 'medium' | 'low';

export type RuleCategory = 'Security' | 'Reliability' | 'Performance' | 'Maintainability';

export type FindingDiffScope = 'in-diff' | 'context-preexisting' | 'patch-unavailable';

export type FindingDiffLineKind = 'added' | 'modified';

export interface CodeFinding {
  id: string;
  ruleId: string;
  title: string;
  severity: Severity;
  category: RuleCategory;
  line: number;
  column: number;
  lineContent: string;
  description: string;
  recommendation: string;
  suggestedFix?: string;
  diffScope?: FindingDiffScope;
  diffLineKind?: FindingDiffLineKind | null;
}

export interface AiFindingExplanation {
  findingId: string;
  simpleExplanation: string;
  whyItMatters: string;
  remediationApproach: string;
  correctedCodeExample?: string;
}

export type AiReviewExplanationState =
  | { status: 'idle' }
  | { status: 'loading' }
  | {
      status: 'success';
      model: string;
      generatedAt: string;
      byFindingId: Record<string, AiFindingExplanation>;
      missingFindingIds: string[];
    }
  | {
      status: 'error';
      code: string;
      message: string;
      model?: string;
    };

export interface AnalysisRun {
  id: string;
  title: string;
  fileName: string;
  language: CodeLanguage;
  source: 'DEMO DATA' | 'Python 3.11 AST Engine' | 'FastAPI Backend';
  engine?: string;
  timestamp: string;
  linesAnalyzed: number;
  durationMs: number;
  qualityScore: number;
  code: string;
  findings: CodeFinding[];
  status: 'blocked' | 'changes-requested' | 'passed';
  sourceType?: 'local' | 'github';
  repoFullName?: string;
  repoOwner?: string;
  repoName?: string;
  pullNumber?: number;
  branch?: string;
  baseBranch?: string;
  headBranch?: string;
  commitSha?: string;
  baseSha?: string;
  headSha?: string;
  filePath?: string;
  sourceRevision?: string;
  prComparison?: ReviewComparisonResult;
}

export interface GitHubAuthUser {
  id: number;
  login: string;
  name?: string | null;
  avatarUrl?: string | null;
}

export type GitHubSessionTransport = 'http-only-cookie' | 'bearer-fallback' | 'none';

export type GitHubSessionState = 'connected' | 'disconnected' | 'expired' | 'invalid';

export type GitHubAppInstallationStatus =
  | 'installed'
  | 'not-installed'
  | 'suspended'
  | 'permissions-required'
  | 'unknown';

export interface GitHubInstallationSummary {
  installationCount: number;
  accounts: string[];
  appSlug: string | null;
  manageUrl: string;
  permissions: {
    contents: string | null;
    metadata: string | null;
    pullRequests: string | null;
  };
  missingPermissions: string[];
}

export interface GitHubAuthStatus {
  configured: boolean;
  missingConfigKeys: string[];
  secretSeparationValid: boolean;
  authenticated: boolean;
  sessionState?: GitHubSessionState;
  installationStatus?: GitHubAppInstallationStatus;
  prPermissionsApproved?: boolean | null;
  installationSummary?: GitHubInstallationSummary | null;
  authType: 'github-app';
  permissionModel: string;
  callbackPaths: string[];
  allowedOrigins: string[];
  sessionTransport: GitHubSessionTransport;
  cookieSupported?: boolean | null;
  user: GitHubAuthUser | null;
  scopes: string[];
  tokenExpiresAt?: string | null;
  authErrorCode?: string;
  authErrorMessage?: string;
}

export interface GitHubRepositorySummary {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  description: string | null;
  visibility: 'public' | 'private' | 'internal';
  isPrivate: boolean;
  defaultBranch: string;
  updatedAt: string;
  pushedAt: string | null;
  htmlUrl: string;
  language: string | null;
}

export interface GitHubBranchSummary {
  name: string;
  commitSha: string;
  isProtected: boolean;
}

export interface GitHubCommitSummary {
  sha: string;
  shortSha: string;
  message: string;
  headline: string;
  authorName: string;
  authorLogin: string | null;
  authorAvatarUrl: string | null;
  date: string | null;
  htmlUrl: string;
}

export interface GitHubPaginationInfo {
  page: number;
  perPage: number;
  hasNextPage: boolean;
  hasPrevPage: boolean;
  nextPage: number | null;
  prevPage: number | null;
  lastPage: number | null;
  totalCount?: number;
}

export interface GitHubRateLimitInfo {
  remaining: number | null;
  resetAt: string | null;
}

export interface GitHubTreeEntry {
  path: string;
  name: string;
  parentPath: string;
  type: 'tree' | 'blob';
  sha: string;
  size: number | null;
  languageLabel: string;
  isSupportedPython: boolean;
}

export interface GitHubRepositoryTreeResult {
  owner: string;
  repo: string;
  commitSha: string;
  treeSha: string;
  truncated: boolean;
  entries: GitHubTreeEntry[];
  pythonFileCount: number;
  totalCount: number;
  rateLimit: GitHubRateLimitInfo;
}

export interface GitHubFileSource {
  owner: string;
  repo: string;
  repoFullName: string;
  commitSha: string;
  branch?: string | null;
  path: string;
  fileName: string;
  sha: string;
  size: number;
  linesCount: number;
  language: 'python';
  content: string;
  htmlUrl: string;
  rateLimit: GitHubRateLimitInfo;
}

export type GitHubPullRequestFilterState = 'open' | 'closed' | 'all';

export interface GitHubPullRequestAuthor {
  login: string;
  avatarUrl: string | null;
  htmlUrl: string | null;
}

export interface GitHubPullRequestMetadata {
  id: number;
  number: number;
  title: string;
  body: string | null;
  author: GitHubPullRequestAuthor;
  state: 'open' | 'closed';
  draft: boolean;
  mergedAt: string | null;
  isMerged: boolean;
  createdAt: string;
  updatedAt: string;
  baseBranch: string;
  headBranch: string;
  baseSha: string;
  headSha: string;
  baseRepoFullName: string | null;
  headRepoFullName: string | null;
  pinnedAt: string;
  htmlUrl: string;
  changedFiles?: number | null;
  additions?: number | null;
  deletions?: number | null;
  commitsCount?: number | null;
}

export type GitHubPullRequestFileStatus =
  | 'added'
  | 'removed'
  | 'modified'
  | 'renamed'
  | 'copied'
  | 'changed'
  | 'unchanged';

export type GitHubDiffPatchUnavailableReason =
  | 'binary-file'
  | 'rename-without-diff'
  | 'patch-too-large'
  | 'patch-omitted';

export type UnifiedDiffLineType = 'context' | 'add' | 'delete';

export interface UnifiedDiffLine {
  type: UnifiedDiffLineType;
  isModified: boolean;
  oldLineNumber: number | null;
  newLineNumber: number | null;
  content: string;
  noNewlineAtEndOfFile?: boolean;
}

export interface UnifiedDiffHunk {
  header: string;
  headerContext: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: UnifiedDiffLine[];
  addedLineNumbers: number[];
  modifiedLineNumbers: number[];
  changedLineNumbers: number[];
  deletedLineNumbers: number[];
  hasNoNewlineMarker: boolean;
}

export interface UnifiedDiffParseResult {
  hunks: UnifiedDiffHunk[];
  addedLineNumbers: number[];
  modifiedLineNumbers: number[];
  changedLineNumbers: number[];
  deletedLineNumbers: number[];
  hasNoNewlineMarker: boolean;
}

export interface GitHubPullRequestChangedFile {
  filename: string;
  previousFilename: string | null;
  status: GitHubPullRequestFileStatus;
  additions: number;
  deletions: number;
  changes: number;
  sha: string | null;
  patch: string | null;
  patchAvailable: boolean;
  patchUnavailableReason: GitHubDiffPatchUnavailableReason | null;
  isBinary: boolean;
  isDeleted: boolean;
  isRenamed: boolean;
  isSupportedPython: boolean;
  languageLabel: string;
  diff: UnifiedDiffParseResult | null;
}

export interface GitHubPullRequestFilesResult {
  owner: string;
  repo: string;
  repoFullName: string;
  pullNumber: number;
  baseBranch: string;
  headBranch: string;
  baseSha: string;
  headSha: string;
  pinnedAt: string;
  files: GitHubPullRequestChangedFile[];
  summary: {
    fileCount: number;
    patchAvailableCount: number;
    patchUnavailableCount: number;
    pythonChangedCount: number;
    totalAdditions: number;
    totalDeletions: number;
    totalChangedLinesInPage: number;
  };
  pagination: GitHubPaginationInfo;
  rateLimit: GitHubRateLimitInfo;
}

export interface CodePreset {
  id: string;
  label: string;
  fileName: string;
  language: CodeLanguage;
  description: string;
  code: string;
}

export interface SeverityCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
}

export interface SavedReviewSummary {
  analysisId: string;
  title: string;
  fileName: string;
  language: CodeLanguage;
  source: AnalysisRun['source'];
  engine: string;
  timestamp: string;
  createdAtIso: string;
  linesAnalyzed: number;
  durationMs: number;
  analysisScore: number;
  status: 'blocked' | 'changes-requested' | 'passed';
  severityCounts: SeverityCounts;
  findingsCount: number;
  aiExplanationCount: number;
  aiModel?: string;
  sourceType?: 'local' | 'github';
  repoFullName?: string;
  repoOwner?: string;
  repoName?: string;
  pullNumber?: number;
  branch?: string;
  baseBranch?: string;
  headBranch?: string;
  commitSha?: string;
  baseSha?: string;
  headSha?: string;
  filePath?: string;
  sourceRevision?: string;
  prComparison?: ReviewComparisonResult;
}

export type PullRequestDifferentialReason =
  | 'compared'
  | 'added-file'
  | 'base-file-missing'
  | 'base-unsupported-language'
  | 'base-binary-file'
  | 'base-file-too-large'
  | 'base-analysis-error'
  | 'disabled';

export interface PullRequestDifferentialResult {
  status: 'compared' | 'not-applicable' | 'unavailable';
  reason: PullRequestDifferentialReason;
  message: string;
  baseFilePath: string | null;
  headFilePath: string;
  baseCommitSha: string;
  headCommitSha: string;
  baseBlobSha: string | null;
  comparison: ReviewComparisonResult | null;
}

export type PullRequestAiExplanationOutcome =
  | { status: 'not-requested' }
  | { status: 'skipped-no-findings' }
  | {
      status: 'success';
      model: string;
      generatedAt: string;
      explanations: AiFindingExplanation[];
      missingFindingIds: string[];
      persisted: boolean;
    }
  | {
      status: 'error';
      code: string;
      message: string;
      model?: string;
    };

export interface PullRequestFileAnalysisResult {
  filename: string;
  previousFilename: string | null;
  fileStatus: GitHubPullRequestFileStatus;
  languageLabel: string;
  isSupportedPython: boolean;
  isBinary: boolean;
  isDeleted: boolean;
  isRenamed: boolean;
  patchAvailable: boolean;
  patchUnavailableReason: GitHubDiffPatchUnavailableReason | null;
  blobSha: string | null;
  changedLineNumbers: number[];
  addedLineNumbers: number[];
  modifiedLineNumbers: number[];
  analysisStatus: 'analyzed' | 'skipped' | 'error';
  skipOrErrorCode?: string;
  skipOrErrorMessage?: string;
  analysisRun: AnalysisRun | null;
  findingCounts: {
    total: number;
    inDiff: number;
    contextPreexisting: number;
    patchUnavailable: number;
  };
  differential: PullRequestDifferentialResult | null;
  aiExplanations: PullRequestAiExplanationOutcome;
}

export interface PullRequestAiSummaryKeyFinding {
  findingId: string;
  filePath: string;
  ruleId: string;
  severity: Severity;
  line: number;
  summary: string;
}

export interface PullRequestAiSummaryRecommendation {
  title: string;
  action: string;
  targetFiles: string[];
}

export interface PullRequestAiReviewSummary {
  model: string;
  generatedAt: string;
  overview: string;
  keyFindings: PullRequestAiSummaryKeyFinding[];
  potentialRisks: string[];
  recommendedFixes: PullRequestAiSummaryRecommendation[];
  evidenceScopeNote: string;
}

export type PullRequestAiSummaryOutcome =
  | { status: 'not-requested' }
  | { status: 'insufficient-evidence'; reason: 'no-analyzed-files'; message: string }
  | { status: 'success'; summary: PullRequestAiReviewSummary }
  | { status: 'error'; code: string; message: string; model?: string };

export type MergeReadinessStatus =
  | 'READY FOR HUMAN REVIEW'
  | 'NEEDS ATTENTION'
  | 'HIGH RISK'
  | 'INSUFFICIENT EVIDENCE';

export type MergeReadinessFactorImpact = 'blocking' | 'warning' | 'informational';

export type MergeReadinessFactorCategory =
  | 'severity'
  | 'differential'
  | 'base-comparison'
  | 'file-coverage'
  | 'pagination';

export interface MergeReadinessFindingRef {
  findingId: string;
  filename: string;
  ruleId: string;
  severity: Severity;
  line: number;
  column: number;
  diffScope?: FindingDiffScope;
  differentialStatus?: 'new' | 'persistent' | 'severity-worse' | 'other';
}

export interface MergeReadinessFactor {
  id: string;
  category: MergeReadinessFactorCategory;
  impact: MergeReadinessFactorImpact;
  points: number;
  title: string;
  detail: string;
  affectedFiles: string[];
  findingRefs?: MergeReadinessFindingRef[];
}

export interface MergeReadinessScoringRule {
  ruleKey: string;
  label: string;
  description: string;
  pointsPerUnit: number;
  units: number;
  totalPoints: number;
}

export interface MergeReadinessMetricsSnapshot {
  criticalCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  totalFindings: number;
  newFindingsCount: number;
  persistentFindingsCount: number;
  resolvedFindingsCount: number;
  severityChangedCount: number;
  changedFilesInspected: number;
  inspectableFilesCount: number;
  analyzedFilesCount: number;
  skippedNonDeletedCount: number;
  deletedFilesCount: number;
  errorFilesCount: number;
  comparedBaseCount: number;
  notApplicableBaseCount: number;
  unavailableBaseCount: number;
  analysisCoveragePct: number;
  hasTruncatedPagination: boolean;
}

export interface PullRequestReadinessAiAction {
  priority: 'p0' | 'p1' | 'p2';
  title: string;
  rationale: string;
  targetFiles: string[];
}

export interface PullRequestReadinessAiRecommendations {
  model: string;
  generatedAt: string;
  reviewerFocus: string;
  recommendedActions: PullRequestReadinessAiAction[];
  caveats: string[];
  note: string;
}

export type PullRequestReadinessAiOutcome =
  | { status: 'not-requested' }
  | { status: 'insufficient-evidence'; reason: 'no-analyzed-files'; message: string }
  | { status: 'success'; recommendations: PullRequestReadinessAiRecommendations }
  | { status: 'error'; code: string; message: string; model?: string };

export interface PullRequestMergeReadinessAssessment {
  assessmentId: string;
  prReviewId: string;
  repoOwner: string;
  repoName: string;
  repoFullName: string;
  pullNumber: number;
  baseBranch: string;
  headBranch: string;
  baseSha: string;
  headSha: string;
  assessedAt: string;
  status: MergeReadinessStatus;
  riskScore: number;
  maxRiskScore: 100;
  rawRiskScore: number;
  summaryExplanation: string;
  humanReviewNotice: string;
  metrics: MergeReadinessMetricsSnapshot;
  scoringRules: MergeReadinessScoringRule[];
  factors: MergeReadinessFactor[];
  aiRecommendations?: PullRequestReadinessAiOutcome;
}

export interface PullRequestAnalyzeResponse {
  prReviewId: string;
  owner: string;
  repo: string;
  repoFullName: string;
  pullNumber: number;
  title: string;
  state: 'open' | 'closed';
  baseBranch: string;
  headBranch: string;
  baseSha: string;
  headSha: string;
  pinnedAt: string;
  analyzedAt: string;
  summary: {
    changedFilesInspected: number;
    analyzedFilesCount: number;
    skippedFilesCount: number;
    errorFilesCount: number;
    totalFindings: number;
    inDiffFindingsCount: number;
    contextPreexistingFindingsCount: number;
    patchUnavailableFindingsCount: number;
    differentialSummary: {
      comparedFilesCount: number;
      newFindingsCount: number;
      resolvedFindingsCount: number;
      persistentFindingsCount: number;
      severityChangedCount: number;
    };
  };
  files: PullRequestFileAnalysisResult[];
  aiReviewSummary?: PullRequestAiSummaryOutcome;
  mergeReadiness?: PullRequestMergeReadinessAssessment;
  pagination: GitHubPaginationInfo;
  rateLimit: GitHubRateLimitInfo;
  persisted: boolean;
}

export interface SavedReviewDetail {
  summary: SavedReviewSummary;
  analysisRun: AnalysisRun;
  aiExplanations: {
    model: string;
    generatedAt: string;
    byFindingId: Record<string, AiFindingExplanation>;
    count: number;
  } | null;
}

export interface ReviewComparisonFindingRef {
  matchKey: string;
  finding: CodeFinding;
}

export interface ReviewComparisonPersistentFinding {
  matchKey: string;
  ruleId: string;
  title: string;
  severity: Severity;
  category: RuleCategory;
  baselineFinding: CodeFinding;
  targetFinding: CodeFinding;
  lineDelta: number;
}

export interface ReviewComparisonSeverityChange {
  matchKey: string;
  ruleId: string;
  title: string;
  category: RuleCategory;
  previousSeverity: Severity;
  currentSeverity: Severity;
  baselineFinding: CodeFinding;
  targetFinding: CodeFinding;
  lineDelta: number;
}

export interface ReviewComparisonResult {
  baseline: SavedReviewSummary;
  target: SavedReviewSummary;
  summary: {
    baselineTotal: number;
    targetTotal: number;
    newCount: number;
    resolvedCount: number;
    persistentCount: number;
    severityChangedCount: number;
    qualityScoreDelta: number;
  };
  newFindings: ReviewComparisonFindingRef[];
  resolvedFindings: ReviewComparisonFindingRef[];
  persistentFindings: ReviewComparisonPersistentFinding[];
  severityChanges: ReviewComparisonSeverityChange[];
}

export interface ReviewHistoryItem {
  id: string;
  prNumber: string;
  repository: string;
  title: string;
  author: string;
  language: CodeLanguage;
  timestamp: string;
  qualityScore: number;
  status: 'blocked' | 'changes-requested' | 'passed';
  criticalCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  analysisRun: AnalysisRun;
  isPersistent?: boolean;
  aiExplanationCount?: number;
  aiModel?: string;
}

export interface RepoActivityMetric {
  repository: string;
  reviewsCount: number;
  bugsDetected: number;
  avgQualityScore: number;
  lastActivityLabel: string;
}

export interface LanguageDistributionItem {
  language: string;
  sharePct: number;
  reviewsCount: number;
  colorHex: string;
}

export interface RuleDefinition {
  id: string;
  name: string;
  category: RuleCategory;
  severity: Severity;
  languages: CodeLanguage[];
  description: string;
  enabled: boolean;
  triggersLast30d: number;
}

export interface DemoRepository {
  id: string;
  fullName: string;
  defaultBranch: string;
  primaryLanguage: CodeLanguage;
  autoReviewEnabled: boolean;
  blockOnCritical: boolean;
  lastSyncedLabel: string;
  openPrCount: number;
}

export interface MergeQueueEntry {
  id: string;
  position: number;
  prNumber: string;
  title: string;
  repository: string;
  author: string;
  ciStatus: 'passing' | 'running' | 'failed';
  prismGate: 'passed' | 'blocked' | 'pending';
  estimatedWait: string;
  blockedReason?: string;
}

export interface DemoApiKey {
  id: string;
  label: string;
  prefix: string;
  createdAt: string;
  lastUsed: string;
  scope: 'read:reviews' | 'write:analyze' | 'admin:org';
}

export interface DemoWebhook {
  id: string;
  url: string;
  events: string[];
  active: boolean;
  lastDeliveryStatus: string;
  lastDeliveryTime: string;
}

export interface OrgSettings {
  orgName: string;
  slug: string;
  defaultLanguage: CodeLanguage;
  failThreshold: Severity | 'none';
  inlineComments: boolean;
  scanPullRequestsOnly: boolean;
  retentionDays: number;
  digestFrequency: 'daily' | 'weekly' | 'off';
}

export interface OrganizationInsightsFilters {
  repoFullName?: string;
  dateFrom?: string;
  dateTo?: string;
}

export interface OrganizationReadinessDistribution {
  readyForHumanReview: number;
  needsAttention: number;
  highRisk: number;
  insufficientEvidence: number;
  missing: number;
}

export interface OrganizationRepositorySummary {
  repoFullName: string;
  reviewedPrCount: number;
  rawReviewRunsCount: number;
  criticalCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  totalFindings: number;
  newFindingsCount: number | null;
  fixedFindingsCount: number | null;
  persistentFindingsCount: number | null;
  comparedFilesCount: number;
  unavailableComparisonsCount: number;
  latestAnalyzedAt: string;
  avgRiskScore: number | null;
  avgAnalysisScore: number | null;
  analysisCoveragePct: number | null;
  readinessDistribution: OrganizationReadinessDistribution;
}

export interface OrganizationTrendPoint {
  date: string;
  prsReviewedCount: number;
  reviewRunsCount: number;
  criticalCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  totalFindings: number;
  newFindingsCount: number | null;
  fixedFindingsCount: number | null;
  persistentFindingsCount: number | null;
  comparedFilesCount: number;
  unavailableComparisonsCount: number;
  avgRiskScore: number | null;
  avgAnalysisScore: number | null;
  analysisCoveragePct: number | null;
  readinessCounts: OrganizationReadinessDistribution;
}

export interface OrganizationFrequentRuleItem {
  ruleId: string;
  title: string;
  category: RuleCategory;
  highestSeverity: Severity;
  severityCounts: SeverityCounts;
  totalOccurrences: number;
  affectedPrCount: number;
  affectedRepoCount: number;
  repositories: string[];
  sampleFiles: string[];
}

export interface OrganizationHotspotFileItem {
  repoFullName: string;
  filePath: string;
  totalFindings: number;
  criticalCount: number;
  highCount: number;
  mediumCount: number;
  lowCount: number;
  prCount: number;
  pullNumbers: number[];
  topRuleIds: string[];
  latestPullNumber: number;
  latestAnalyzedAt: string;
}

export interface OrganizationUnresolvedHighRiskFinding {
  prReviewId: string;
  repoFullName: string;
  pullNumber: number;
  prTitle: string;
  headSha: string;
  analyzedAt: string;
  readinessStatus: MergeReadinessStatus | null;
  riskScore: number | null;
  analysisId: string | null;
  filename: string;
  findingId: string;
  ruleId: string;
  title: string;
  severity: 'critical' | 'high';
  category: RuleCategory;
  line: number;
  column: number;
  diffScope?: FindingDiffScope;
  differentialStatus: 'new' | 'persistent' | 'severity-worse' | 'uncompared';
}

export interface OrganizationInsightsData {
  generatedAt: string;
  appliedFilters: {
    repoFullName: string | null;
    dateFrom: string | null;
    dateTo: string | null;
  };
  availableRepositories: string[];
  dateBounds: {
    earliestDate: string | null;
    latestDate: string | null;
  };
  overview: {
    analyzedRepositoriesCount: number;
    reviewedPullRequestsCount: number;
    rawReviewRunsCount: number;
    duplicateRunsCollapsed: number;
    findingsBySeverity: SeverityCounts & { total: number };
    inDiffFindingsCount: number;
    contextPreexistingFindingsCount: number;
    patchUnavailableFindingsCount: number;
    verifiedCleanPrCount: number;
    unverifiedOrEmptyAnalysisPrCount: number;
    differential: {
      availability: 'available' | 'partial' | 'unavailable';
      comparedFilesCount: number;
      addedNotApplicableFilesCount: number;
      unavailableComparisonsCount: number;
      missingDifferentialPrCount: number;
      newFindingsCount: number | null;
      fixedFindingsCount: number | null;
      persistentFindingsCount: number | null;
      severityChangedCount: number | null;
      netFindingDelta: number | null;
    };
    readinessDistribution: OrganizationReadinessDistribution & {
      totalAssessed: number;
      avgRiskScore: number | null;
    };
    coverage: {
      changedFilesInspected: number;
      inspectableFilesCount: number;
      analyzedFilesCount: number;
      skippedNonDeletedCount: number;
      deletedFilesCount: number;
      errorFilesCount: number;
      analysisCoveragePct: number | null;
      avgAnalysisScore: number | null;
      prsWithFullCoverage: number;
      prsWithPartialOrMissingCoverage: number;
      prsWithTruncatedPagination: number;
    };
    standaloneContext: {
      totalPersistedPrReviewsInDb: number;
      standaloneGitHubScansCount: number;
      standaloneLocalScansCount: number;
      standaloneGitHubRepositories: string[];
    };
  };
  trends: OrganizationTrendPoint[];
  repositories: OrganizationRepositorySummary[];
  frequentRules: OrganizationFrequentRuleItem[];
  hotspotFiles: OrganizationHotspotFileItem[];
  unresolvedHighRiskFindings: OrganizationUnresolvedHighRiskFinding[];
}

// Phase 8: Secure Developer API Keys & Signed Outbound Webhooks
export type ApiKeyScope = 'reviews:read' | 'pull_requests:read' | 'insights:read';

export type DeveloperApiKeyStatus = 'active' | 'revoked' | 'expired';

export interface DeveloperApiKeySummary {
  keyId: string;
  label: string;
  keyPrefix: string;
  scopes: ApiKeyScope[];
  rateLimitPerMin: number;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  status: DeveloperApiKeyStatus;
}

export interface CreatedDeveloperApiKeyResponse {
  key: DeveloperApiKeySummary;
  plaintextKey: string;
  oneTimeWarning: string;
}

export type WebhookEventType =
  | 'review.completed'
  | 'pull_request.review.completed'
  | 'readiness.assessed'
  | 'readiness.changed'
  | 'webhook.test';

export type WebhookDeliveryStatus = 'pending' | 'retrying' | 'delivered' | 'failed';

export interface DeveloperWebhookEndpoint {
  webhookId: string;
  url: string;
  description: string | null;
  events: WebhookEventType[];
  secretPrefix: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
  secretRotatedAt: string | null;
  lastDeliveryStatus: WebhookDeliveryStatus | null;
  lastDeliveryAt: string | null;
  lastHttpStatus: number | null;
}

export interface CreatedDeveloperWebhookResponse {
  webhook: DeveloperWebhookEndpoint;
  signingSecret: string;
  oneTimeWarning: string;
}

export interface RotatedWebhookSecretResponse {
  webhook: DeveloperWebhookEndpoint;
  signingSecret: string;
  rotatedAt: string;
  oneTimeWarning: string;
}

export interface WebhookDeliveryRecord {
  deliveryId: string;
  webhookId: string;
  webhookUrl: string;
  eventType: WebhookEventType;
  eventId: string;
  status: WebhookDeliveryStatus;
  attemptCount: number;
  maxAttempts: number;
  httpStatus: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  nextRetryAt: string | null;
  lastAttemptAt: string | null;
  createdAt: string;
  durationMs: number | null;
  payloadSummary?: string;
}

export interface WebhookTestDispatchResult {
  delivery: WebhookDeliveryRecord;
}

