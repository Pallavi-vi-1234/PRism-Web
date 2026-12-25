import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  FileCode2,
  FileDiff,
  GitBranch,
  GitPullRequest,
  History,
  Info,
  Loader2,
  Play,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  User,
} from 'lucide-react';
import {
  AiReviewExplanationState,
  AnalysisRun,
  GitHubPullRequestChangedFile,
  GitHubPullRequestFilesResult,
  GitHubPullRequestFilterState,
  GitHubPullRequestMetadata,
  GitHubRateLimitInfo,
  GitHubRepositorySummary,
  PullRequestAnalyzeResponse,
  PullRequestFileAnalysisResult,
  RuleDefinition,
  SavedReviewSummary,
  Severity,
} from '../../types';
import {
  analyzeGitHubPullRequest,
  fetchGitHubPullRequestFiles,
  fetchGitHubPullRequestMetadata,
  fetchGitHubPullRequests,
  generatePullRequestAiSummary,
  generatePullRequestReadinessRecommendations,
} from '../../services/prismApi';
import { assessPullRequestMergeReadiness } from '../../utils/prMergeReadiness';
import {
  buildAiStateFromPullRequestOutcome,
  buildFindingDifferentialMap,
  collectAnalyzedRunsFromPrResponse,
  createInitialPullRequestListState,
  describePatchUnavailableReason,
  executePullRequestListFetch,
  findSavedPrReviewsForHead,
  getDifferentialToneClasses,
  getFindingDiffScopeMeta,
  getGeminiErrorDisplayMeta,
  getPerFileGeminiStatusBadge,
  getPrFileStatusBadges,
  isEligibleForSingleFilePrAnalysis,
  normalizePullRequestError,
  PrFileStatusBadge,
  pullRequestListReducer,
  sanitizeExternalGitHubUrl,
} from '../../utils/pullRequestWorkflow';
import { SeverityIndicator } from '../SeverityIndicator';
import { PullRequestMergeReadinessPanel } from './PullRequestMergeReadinessPanel';
import { PullRequestReviewSummaryCard } from './PullRequestReviewSummaryCard';

interface PullRequestReviewSectionProps {
  selectedRepo: GitHubRepositorySummary;
  fallbackSessionToken: string | null;
  rules: RuleDefinition[];
  enabledRuleIds: string[];
  savedReviews?: SavedReviewSummary[];
  onRateLimitUpdate?: (rateLimit: GitHubRateLimitInfo) => void;
  onSessionInvalid?: () => void;
  onBatchAnalysisComplete: (runs: AnalysisRun[]) => void;
  onOpenPrFileResults: (run: AnalysisRun, aiState?: AiReviewExplanationState) => void;
  onOpenInEditor?: (run: AnalysisRun, targetLine?: number, findingId?: string) => void;
  onOpenSavedReview?: (
    analysisId: string,
    destination: 'analysis-results' | 'code-review'
  ) => void;
}

function formatGitHubTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'Unknown date';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

function getBadgeToneClasses(tone: PrFileStatusBadge['tone']): string {
  switch (tone) {
    case 'emerald':
      return 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35';
    case 'sky':
      return 'bg-[#38BDF8]/15 text-[#38BDF8] border-[#38BDF8]/35';
    case 'amber':
      return 'bg-amber-500/15 text-amber-300 border-amber-500/35';
    case 'rose':
      return 'bg-rose-500/15 text-rose-300 border-rose-500/35';
    case 'indigo':
      return 'bg-[#6366F1]/20 text-indigo-200 border-[#6366F1]/40';
    case 'neutral':
    default:
      return 'bg-[#0F172A] text-slate-300 border-[#1E293B]';
  }
}

export const PullRequestDiffInspector: React.FC<{
  file: GitHubPullRequestChangedFile;
}> = ({ file }) => {
  const badges = useMemo(() => getPrFileStatusBadges(file), [file]);

  return (
    <div
      data-testid="pr-diff-inspector"
      className="bg-[#0B0F19] border border-[#1E293B] rounded-lg overflow-hidden"
    >
      <div className="px-4 py-3 bg-[#0F172A] border-b border-[#1E293B] space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <FileDiff className="h-4 w-4 text-[#38BDF8] shrink-0" aria-hidden="true" />
              <span
                data-testid="pr-diff-filename"
                className="text-xs sm:text-sm font-mono font-semibold text-slate-100 break-all"
              >
                {file.filename}
              </span>
            </div>
            {file.isRenamed && file.previousFilename && (
              <div
                data-testid="pr-diff-renamed-from"
                className="text-[11px] font-mono text-indigo-300 pl-6 break-all"
              >
                Renamed from: {file.previousFilename}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono tabular-nums shrink-0">
            <span className="text-emerald-300">+{file.additions}</span>
            <span className="text-slate-600">/</span>
            <span className="text-rose-300">-{file.deletions}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {badges.map((badge) => (
            <span
              key={badge.key}
              className={`px-2 py-0.5 rounded border text-[10px] font-mono ${getBadgeToneClasses(
                badge.tone
              )}`}
            >
              {badge.label}
            </span>
          ))}
          {file.diff && (
            <span className="text-[11px] font-mono text-slate-400 ml-1 tabular-nums">
              {file.diff.addedLineNumbers.length} added · {file.diff.modifiedLineNumbers.length} modified line(s)
            </span>
          )}
        </div>
      </div>

      {!file.patchAvailable || !file.diff || file.diff.hunks.length === 0 ? (
        <div
          data-testid="pr-diff-patch-unavailable"
          className="p-4 flex items-start gap-2.5 text-xs text-amber-200 bg-amber-500/5"
        >
          <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="space-y-1">
            <div className="font-semibold">
              Unified Diff Patch Unavailable ({file.patchUnavailableReason || 'patch-omitted'})
            </div>
            <p className="text-slate-300 leading-relaxed">
              {describePatchUnavailableReason(file.patchUnavailableReason)}
            </p>
          </div>
        </div>
      ) : (
        <div className="max-h-[420px] overflow-auto font-mono text-xs leading-5">
          {file.diff.hunks.map((hunk, hunkIdx) => (
            <div key={`${hunk.header}-${hunkIdx}`} className="border-b border-[#1E293B] last:border-b-0">
              <div className="px-3 py-1.5 bg-[#0F172A]/90 border-y border-[#1E293B] first:border-t-0 text-[11px] text-[#38BDF8] whitespace-pre overflow-x-auto">
                {hunk.header}
              </div>
              <div>
                {hunk.lines.map((line, lineIdx) => {
                  const rowTone =
                    line.type === 'add'
                      ? 'bg-emerald-500/10 text-emerald-100'
                      : line.type === 'delete'
                      ? 'bg-rose-500/10 text-rose-200'
                      : 'text-slate-300';
                  const sign =
                    line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' ';
                  const signColor =
                    line.type === 'add'
                      ? 'text-emerald-400'
                      : line.type === 'delete'
                      ? 'text-rose-400'
                      : 'text-slate-600';

                  return (
                    <React.Fragment key={`${hunkIdx}-${lineIdx}`}>
                      <div className={`flex items-stretch min-w-max sm:min-w-0 ${rowTone}`}>
                        <span className="w-11 px-2 text-right select-none shrink-0 text-slate-500 border-r border-[#1E293B]/60 tabular-nums">
                          {line.oldLineNumber ?? ''}
                        </span>
                        <span
                          className={`w-11 px-2 text-right select-none shrink-0 border-r border-[#1E293B]/60 tabular-nums ${
                            line.type === 'add'
                              ? line.isModified
                                ? 'text-amber-300 font-semibold'
                                : 'text-emerald-300 font-semibold'
                              : 'text-slate-500'
                          }`}
                        >
                          {line.newLineNumber ?? ''}
                        </span>
                        <span
                          className={`w-6 text-center select-none shrink-0 font-semibold ${signColor}`}
                        >
                          {sign}
                        </span>
                        <pre className="flex-1 pr-4 whitespace-pre">
                          {line.content || ' '}
                        </pre>
                      </div>
                      {line.noNewlineAtEndOfFile && (
                        <div className="px-4 py-0.5 bg-[#0F172A] text-[11px] text-amber-300 border-y border-[#1E293B]/60">
                          \ No newline at end of file
                        </div>
                      )}
                    </React.Fragment>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export const PullRequestAnalysisResultsPanel: React.FC<{
  analysisResult: PullRequestAnalyzeResponse;
  aiSummaryLoading?: boolean;
  readinessAiLoading?: boolean;
  onGenerateAiSummary?: () => void;
  onGenerateReadinessRecommendations?: () => void;
  onOpenFileResults: (run: AnalysisRun, aiState?: AiReviewExplanationState) => void;
  onOpenInEditor?: (run: AnalysisRun, targetLine?: number, findingId?: string) => void;
}> = ({
  analysisResult,
  aiSummaryLoading = false,
  readinessAiLoading = false,
  onGenerateAiSummary,
  onGenerateReadinessRecommendations,
  onOpenFileResults,
  onOpenInEditor,
}) => {
  return (
    <div data-testid="pr-analysis-results" className="space-y-5">
      <PullRequestMergeReadinessPanel
        analysisResult={analysisResult}
        readinessAiLoading={readinessAiLoading}
        onGenerateReadinessRecommendations={onGenerateReadinessRecommendations}
        onOpenFileResults={onOpenFileResults}
        onOpenInEditor={onOpenInEditor}
      />

      <PullRequestReviewSummaryCard
        analysisResult={analysisResult}
        aiSummaryLoading={aiSummaryLoading}
        onGenerateAiSummary={onGenerateAiSummary}
        onOpenFileResults={onOpenFileResults}
        onOpenInEditor={onOpenInEditor}
      />

      {/* Per-File Breakdown */}
      <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 sm:p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono text-slate-400">
          <span>
            Per-File AST Breakdown · Inspected ({analysisResult.summary.changedFilesInspected}) ·
            Analyzed: {analysisResult.summary.analyzedFilesCount} · Skipped:{' '}
            {analysisResult.summary.skippedFilesCount} · Errors:{' '}
            {analysisResult.summary.errorFilesCount}
          </span>
          <span>Total Findings: {analysisResult.summary.totalFindings}</span>
        </div>

        {analysisResult.files.map((fileResult) => (
          <PullRequestFileResultCard
            key={fileResult.filename}
            fileResult={fileResult}
            onOpenFileResults={onOpenFileResults}
            onOpenInEditor={onOpenInEditor}
          />
        ))}
      </div>
    </div>
  );
};

const PullRequestFileResultCard: React.FC<{
  fileResult: PullRequestFileAnalysisResult;
  onOpenFileResults: (run: AnalysisRun, aiState?: AiReviewExplanationState) => void;
  onOpenInEditor?: (run: AnalysisRun, targetLine?: number, findingId?: string) => void;
}> = ({ fileResult, onOpenFileResults, onOpenInEditor }) => {
  const analysisRun = fileResult.analysisRun;
  const differentialMap = useMemo(
    () => buildFindingDifferentialMap(fileResult.differential?.comparison),
    [fileResult.differential]
  );

  const aiState = useMemo(() => {
    if (!analysisRun) return { status: 'idle' as const };
    return buildAiStateFromPullRequestOutcome(
      fileResult.aiExplanations,
      analysisRun.findings
    );
  }, [analysisRun, fileResult.aiExplanations]);

  const aiStatusBadge = useMemo(
    () => getPerFileGeminiStatusBadge(fileResult.aiExplanations),
    [fileResult.aiExplanations]
  );

  const aiErrorMeta = useMemo(
    () =>
      fileResult.aiExplanations.status === 'error'
        ? getGeminiErrorDisplayMeta(
            fileResult.aiExplanations.code,
            fileResult.aiExplanations.message,
            fileResult.aiExplanations.model
          )
        : null,
    [fileResult.aiExplanations]
  );

  const resolvedFindings = fileResult.differential?.comparison?.resolvedFindings ?? [];

  return (
    <div
      data-testid={`pr-file-result-${fileResult.filename}`}
      className="bg-[#0F172A] border border-[#1E293B] rounded-lg p-4 space-y-3"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 border-b border-[#1E293B] pb-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <FileCode2 className="h-4 w-4 text-[#38BDF8] shrink-0" aria-hidden="true" />
            <span className="font-mono text-xs sm:text-sm font-semibold text-slate-100 break-all">
              {fileResult.filename}
            </span>
            <span className="px-1.5 py-0.5 rounded border border-[#1E293B] bg-[#0B0F19] text-[10px] font-mono uppercase text-slate-300">
              {fileResult.fileStatus}
            </span>
            {fileResult.aiExplanations.status !== 'not-requested' && (
              <span
                data-testid={`pr-file-ai-status-${fileResult.filename}`}
                className={`px-2 py-0.5 rounded border text-[10px] font-mono ${getBadgeToneClasses(
                  aiStatusBadge.tone
                )}`}
              >
                {aiStatusBadge.label}
              </span>
            )}
            {fileResult.isRenamed && fileResult.previousFilename && (
              <span className="text-[11px] font-mono text-indigo-300">
                ← {fileResult.previousFilename}
              </span>
            )}
          </div>
          {fileResult.differential && (
            <div className="text-[11px] font-mono text-slate-400">
              Differential ({fileResult.differential.reason}): {fileResult.differential.message}
            </div>
          )}
        </div>

        {fileResult.analysisStatus === 'analyzed' && analysisRun ? (
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <span className="px-2 py-1 rounded bg-[#0B0F19] border border-[#1E293B] font-mono text-[11px] text-slate-200 tabular-nums">
              Score {analysisRun.qualityScore}/100 · {analysisRun.findings.length} finding
              {analysisRun.findings.length === 1 ? '' : 's'}
            </span>
            <button
              type="button"
              data-testid={`pr-open-file-results-${fileResult.filename}`}
              onClick={() => onOpenFileResults(analysisRun, aiState)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#6366F1] hover:bg-[#5558E6] text-white text-xs font-medium transition-colors"
            >
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Open in Analysis Results</span>
            </button>
          </div>
        ) : (
          <span
            className={`px-2 py-0.5 rounded border text-[10px] font-mono uppercase shrink-0 ${
              fileResult.analysisStatus === 'error'
                ? 'bg-rose-500/15 text-rose-200 border-rose-500/35'
                : 'bg-[#0B0F19] text-slate-400 border-[#1E293B]'
            }`}
          >
            {fileResult.analysisStatus}
          </span>
        )}
      </div>

      {aiErrorMeta && (
        <div
          role="alert"
          data-testid={`pr-file-ai-error-${fileResult.filename}`}
          className={`rounded-lg border px-3 py-2 text-xs flex items-start gap-2 ${
            aiErrorMeta.tone === 'amber'
              ? 'border-amber-500/35 bg-amber-500/10 text-amber-200'
              : 'border-rose-500/35 bg-rose-500/10 text-rose-200'
          }`}
        >
          <AlertTriangle
            className={`h-3.5 w-3.5 shrink-0 mt-0.5 ${
              aiErrorMeta.tone === 'amber' ? 'text-amber-400' : 'text-rose-400'
            }`}
            aria-hidden="true"
          />
          <div className="space-y-0.5 min-w-0">
            <div className="font-semibold">
              {aiErrorMeta.title}{' '}
              <span className="font-mono text-[11px] opacity-90">({aiErrorMeta.code})</span>
            </div>
            <div className="font-mono text-[11px] break-words opacity-95">{aiErrorMeta.detail}</div>
            <div className="text-[11px] text-slate-300">{aiErrorMeta.hint}</div>
          </div>
        </div>
      )}

      {fileResult.analysisStatus !== 'analyzed' ? (
        <div className="text-xs font-mono text-slate-400">
          {fileResult.skipOrErrorCode && (
            <span className="text-amber-300 mr-1.5">[{fileResult.skipOrErrorCode}]</span>
          )}
          <span>{fileResult.skipOrErrorMessage || 'File was not analyzed.'}</span>
        </div>
      ) : analysisRun && analysisRun.findings.length === 0 ? (
        <div className="text-xs text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded px-3 py-2">
          Zero AST findings detected in {fileResult.filename} at pinned head commit.
        </div>
      ) : (
        analysisRun && (
          <div className="space-y-2.5">
            {analysisRun.findings.map((finding) => {
              const scopeMeta = getFindingDiffScopeMeta(
                finding.diffScope,
                finding.diffLineKind
              );
              const diffBadge = differentialMap.get(finding.id);
              const aiExplanation =
                aiState.status === 'success' ? aiState.byFindingId[finding.id] : undefined;

              return (
                <div
                  key={finding.id}
                  data-testid={`pr-finding-${finding.id}`}
                  className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3.5 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <SeverityIndicator severity={finding.severity} />
                      <span className="font-mono text-[#38BDF8]">{finding.ruleId}</span>
                      <span className="font-semibold text-slate-100">{finding.title}</span>
                      {scopeMeta && (
                        <span
                          className={`px-1.5 py-0.5 rounded border text-[10px] font-mono ${
                            scopeMeta.tone === 'rose'
                              ? 'bg-rose-500/15 text-rose-200 border-rose-500/35'
                              : scopeMeta.tone === 'amber'
                              ? 'bg-amber-500/15 text-amber-200 border-amber-500/35'
                              : 'bg-[#0F172A] text-slate-300 border-[#1E293B]'
                          }`}
                        >
                          {scopeMeta.label}
                        </span>
                      )}
                      {diffBadge && (
                        <span
                          className={`px-1.5 py-0.5 rounded border text-[10px] font-mono uppercase ${getDifferentialToneClasses(
                            diffBadge.status
                          )}`}
                        >
                          {diffBadge.label}
                        </span>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() =>
                        onOpenInEditor
                          ? onOpenInEditor(analysisRun, finding.line, finding.id)
                          : onOpenFileResults(analysisRun, aiState)
                      }
                      className="inline-flex items-center gap-1 text-[11px] font-mono text-[#38BDF8] hover:underline shrink-0 tabular-nums"
                    >
                      <span>
                        {fileResult.filename}:{finding.line}:{finding.column}
                      </span>
                      <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </div>

                  <p className="text-xs text-slate-300 leading-relaxed">{finding.description}</p>

                  {finding.lineContent && (
                    <pre className="p-2 rounded bg-[#0F172A] border border-[#1E293B] font-mono text-[11px] text-slate-200 overflow-x-auto">
                      {finding.lineContent}
                    </pre>
                  )}

                  {aiExplanation && (
                    <div className="rounded border border-[#6366F1]/35 bg-[#0F172A] p-2.5 space-y-1 text-xs">
                      <div className="flex items-center gap-1.5 text-[11px] font-mono text-[#38BDF8]">
                        <Sparkles className="h-3 w-3 text-[#6366F1]" aria-hidden="true" />
                        <span>
                          Gemini Explanation (
                          {fileResult.aiExplanations.status === 'success'
                            ? fileResult.aiExplanations.model
                            : 'gemini'}
                          )
                        </span>
                      </div>
                      <p className="text-slate-300 leading-relaxed">
                        {aiExplanation.simpleExplanation}
                      </p>
                      <p className="text-slate-400 leading-relaxed">
                        <strong className="text-slate-200">Fix: </strong>
                        {aiExplanation.remediationApproach}
                      </p>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )
      )}

      {resolvedFindings.length > 0 && (
        <div className="rounded border border-emerald-500/30 bg-emerald-500/5 p-3 space-y-1.5 text-xs">
          <div className="font-semibold text-emerald-300 flex items-center gap-1.5">
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
            <span>
              Resolved vs Base SHA ({resolvedFindings.length} finding
              {resolvedFindings.length === 1 ? '' : 's'} fixed)
            </span>
          </div>
          {resolvedFindings.map((item) => (
            <div key={item.matchKey} className="font-mono text-[11px] text-slate-300">
              <span className="text-emerald-300 mr-1.5">[RESOLVED]</span>
              {item.finding.ruleId} · {item.finding.title} (was line {item.finding.line})
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export const PullRequestReviewSection: React.FC<PullRequestReviewSectionProps> = ({
  selectedRepo,
  fallbackSessionToken,
  rules,
  enabledRuleIds,
  savedReviews = [],
  onRateLimitUpdate,
  onSessionInvalid,
  onBatchAnalysisComplete,
  onOpenPrFileResults,
  onOpenInEditor,
  onOpenSavedReview,
}) => {
  const [prListState, dispatchPrList] = useReducer(
    pullRequestListReducer,
    undefined,
    createInitialPullRequestListState
  );
  const {
    filterState: prFilterState,
    page: prPage,
    loading: prsLoading,
    error: prsError,
    pullRequests,
    pagination: prPagination,
  } = prListState;

  const [selectedPr, setSelectedPr] = useState<GitHubPullRequestMetadata | null>(null);
  const [selectedPrDetailLoading, setSelectedPrDetailLoading] = useState(false);
  const [selectedPrDetailError, setSelectedPrDetailError] = useState<ReturnType<
    typeof normalizePullRequestError
  > | null>(null);

  // Phase 4.2: Changed Files & Unified Diff state
  const [prFilesPage, setPrFilesPage] = useState(1);
  const [prFilesResult, setPrFilesResult] = useState<GitHubPullRequestFilesResult | null>(null);
  const [prFilesLoading, setPrFilesLoading] = useState(false);
  const [prFilesError, setPrFilesError] = useState<ReturnType<
    typeof normalizePullRequestError
  > | null>(null);
  const [selectedChangedFile, setSelectedChangedFile] =
    useState<GitHubPullRequestChangedFile | null>(null);

  // Phase 4.3 / 4.4 / Phase 5: PR Analysis, PR Review Summary & Gemini options
  const [analyzeSelectedOnly, setAnalyzeSelectedOnly] = useState(false);
  const [includeAiExplanations, setIncludeAiExplanations] = useState(false);
  const [prAnalyzing, setPrAnalyzing] = useState(false);
  const [prAnalyzeError, setPrAnalyzeError] = useState<ReturnType<
    typeof normalizePullRequestError
  > | null>(null);
  const [prAnalyzeResult, setPrAnalyzeResult] = useState<PullRequestAnalyzeResponse | null>(null);
  const [prSummaryLoading, setPrSummaryLoading] = useState(false);
  const [prReadinessAiLoading, setPrReadinessAiLoading] = useState(false);

  // Mutable refs for callback/token stability & monotonic request sequence tracking
  const selectedRepoRef = useRef(selectedRepo);
  selectedRepoRef.current = selectedRepo;
  const fallbackSessionTokenRef = useRef(fallbackSessionToken);
  fallbackSessionTokenRef.current = fallbackSessionToken;
  const prListStateRef = useRef(prListState);
  prListStateRef.current = prListState;

  const onRateLimitUpdateRef = useRef(onRateLimitUpdate);
  onRateLimitUpdateRef.current = onRateLimitUpdate;
  const onSessionInvalidRef = useRef(onSessionInvalid);
  onSessionInvalidRef.current = onSessionInvalid;
  const onBatchAnalysisCompleteRef = useRef(onBatchAnalysisComplete);
  onBatchAnalysisCompleteRef.current = onBatchAnalysisComplete;

  const prListAbortRef = useRef<AbortController | null>(null);
  const prDetailAbortRef = useRef<AbortController | null>(null);
  const prFilesAbortRef = useRef<AbortController | null>(null);
  const prAnalyzeAbortRef = useRef<AbortController | null>(null);
  const prSummaryAbortRef = useRef<AbortController | null>(null);
  const prReadinessAbortRef = useRef<AbortController | null>(null);
  const prAnalyzeInFlightRef = useRef(false);
  const prSummaryInFlightRef = useRef(false);
  const prReadinessInFlightRef = useRef(false);

  const prListRequestSeqRef = useRef(0);
  const prDetailRequestSeqRef = useRef(0);
  const prFilesRequestSeqRef = useRef(0);
  const prevRepoKeyRef = useRef<string | null>(null);

  const repoKey = `${selectedRepo.id}:${selectedRepo.fullName}`;

  const abortAllPrRequests = useCallback(() => {
    prListRequestSeqRef.current += 1;
    prDetailRequestSeqRef.current += 1;
    prFilesRequestSeqRef.current += 1;
    prListAbortRef.current?.abort();
    prDetailAbortRef.current?.abort();
    prFilesAbortRef.current?.abort();
    prAnalyzeAbortRef.current?.abort();
    prSummaryAbortRef.current?.abort();
    prReadinessAbortRef.current?.abort();
    prAnalyzeInFlightRef.current = false;
    prSummaryInFlightRef.current = false;
    prReadinessInFlightRef.current = false;
  }, []);

  const loadPullRequestFiles = useCallback(
    async (repoItem: GitHubRepositorySummary, pullNumber: number, pageNum: number) => {
      prFilesAbortRef.current?.abort();
      const seq = prFilesRequestSeqRef.current + 1;
      prFilesRequestSeqRef.current = seq;
      const controller = new AbortController();
      prFilesAbortRef.current = controller;

      setPrFilesLoading(true);
      setPrFilesError(null);
      setSelectedChangedFile(null);

      try {
        const res = await fetchGitHubPullRequestFiles({
          owner: repoItem.owner,
          repo: repoItem.name,
          pullNumber,
          page: pageNum,
          perPage: 30,
          fallbackSessionToken: fallbackSessionTokenRef.current,
          signal: controller.signal,
        });

        if (seq !== prFilesRequestSeqRef.current) return;
        setPrFilesLoading(false);

        if (controller.signal.aborted || (!res.ok && res.code === 'REQUEST_ABORTED')) {
          setPrFilesResult(null);
          setPrFilesError(
            normalizePullRequestError({
              code: 'REQUEST_ABORTED',
              message: 'Changed files request was canceled before completing. Please retry.',
              context: 'files',
            })
          );
          return;
        }

        if (!res.ok) {
          const normalized = normalizePullRequestError({
            code: res.code,
            message: res.message,
            rateLimitResetAt: res.rateLimitResetAt,
            context: 'files',
          });
          setPrFilesResult(null);
          setPrFilesError(normalized);
          if (normalized.requiresReconnect) {
            onSessionInvalidRef.current?.();
          }
          return;
        }

        setPrFilesResult(res.result);
        onRateLimitUpdateRef.current?.(res.result.rateLimit);

        if (res.result.files.length > 0) {
          const firstPython = res.result.files.find((f) =>
            isEligibleForSingleFilePrAnalysis(f)
          );
          setSelectedChangedFile(firstPython ?? res.result.files[0]);
        }
      } catch (err) {
        if (seq !== prFilesRequestSeqRef.current) return;
        setPrFilesLoading(false);
        setPrFilesResult(null);
        setPrFilesError(
          normalizePullRequestError({
            code: 'GITHUB_PULL_REQUEST_FILES_FETCH_FAILED',
            message:
              err instanceof Error && err.message
                ? err.message
                : 'Unexpected error while loading changed files.',
            context: 'files',
          })
        );
      }
    },
    []
  );

  const startPullRequestListRequest = useCallback(
    (
      repoItem: GitHubRepositorySummary,
      trigger:
        | { type: 'reset-repo' }
        | { type: 'change-filter'; filterState: GitHubPullRequestFilterState }
        | { type: 'change-page'; page: number }
        | { type: 'refresh' }
    ) => {
      prListAbortRef.current?.abort();
      prDetailAbortRef.current?.abort();
      prFilesAbortRef.current?.abort();
      prAnalyzeAbortRef.current?.abort();
      prSummaryAbortRef.current?.abort();
      prReadinessAbortRef.current?.abort();
      prAnalyzeInFlightRef.current = false;
      prSummaryInFlightRef.current = false;
      prReadinessInFlightRef.current = false;

      prDetailRequestSeqRef.current += 1;
      prFilesRequestSeqRef.current += 1;

      const nextSeq = prListRequestSeqRef.current + 1;
      prListRequestSeqRef.current = nextSeq;

      const controller = new AbortController();
      prListAbortRef.current = controller;

      const repoIdKey = `${repoItem.id}:${repoItem.fullName}`;
      const currentState = prListStateRef.current;

      let targetFilter: GitHubPullRequestFilterState = currentState.filterState;
      let targetPage = currentState.page;

      if (trigger.type === 'reset-repo') {
        targetFilter = 'open';
        targetPage = 1;
        dispatchPrList({
          type: 'RESET_FOR_REPO',
          repoKey: repoIdKey,
          nextRequestSeq: nextSeq,
        });
      } else if (trigger.type === 'change-filter') {
        targetFilter = trigger.filterState;
        targetPage = 1;
        dispatchPrList({
          type: 'CHANGE_FILTER',
          filterState: trigger.filterState,
          nextRequestSeq: nextSeq,
        });
      } else if (trigger.type === 'change-page') {
        targetPage = trigger.page;
        dispatchPrList({
          type: 'CHANGE_PAGE',
          page: trigger.page,
          nextRequestSeq: nextSeq,
        });
      } else {
        dispatchPrList({
          type: 'REFRESH',
          nextRequestSeq: nextSeq,
        });
      }

      setSelectedPr(null);
      setSelectedPrDetailLoading(false);
      setSelectedPrDetailError(null);
      setPrFilesPage(1);
      setPrFilesResult(null);
      setPrFilesError(null);
      setSelectedChangedFile(null);
      setAnalyzeSelectedOnly(false);
      setPrAnalyzing(false);
      setPrAnalyzeError(null);
      setPrAnalyzeResult(null);
      setPrSummaryLoading(false);
      setPrReadinessAiLoading(false);

      void executePullRequestListFetch({
        owner: repoItem.owner,
        repo: repoItem.name,
        filterState: targetFilter,
        page: targetPage,
        perPage: 10,
        requestSeq: nextSeq,
        getActiveRequestSeq: () => prListRequestSeqRef.current,
        fallbackSessionToken: fallbackSessionTokenRef.current,
        signal: controller.signal,
        fetcher: fetchGitHubPullRequests,
        dispatch: dispatchPrList,
        onRateLimitUpdate: (rateLimit) => onRateLimitUpdateRef.current?.(rateLimit),
        onSessionInvalid: () => onSessionInvalidRef.current?.(),
      });
    },
    []
  );

  // Reset to 'open' and reload PRs ONLY when the selected repository identity changes
  // (or on mount / StrictMode remount). Parent re-renders and callback changes never reset filters.
  useEffect(() => {
    if (prevRepoKeyRef.current !== repoKey) {
      prevRepoKeyRef.current = repoKey;
      startPullRequestListRequest(selectedRepoRef.current, { type: 'reset-repo' });
    }
    return () => {
      prevRepoKeyRef.current = null;
      abortAllPrRequests();
    };
  }, [repoKey, startPullRequestListRequest, abortAllPrRequests]);

  const handleSelectPullRequest = useCallback(
    async (prSummary: GitHubPullRequestMetadata) => {
      const repoItem = selectedRepoRef.current;
      prDetailAbortRef.current?.abort();
      prFilesAbortRef.current?.abort();
      prAnalyzeAbortRef.current?.abort();
      prSummaryAbortRef.current?.abort();
      prReadinessAbortRef.current?.abort();
      prAnalyzeInFlightRef.current = false;
      prSummaryInFlightRef.current = false;
      prReadinessInFlightRef.current = false;

      const seq = prDetailRequestSeqRef.current + 1;
      prDetailRequestSeqRef.current = seq;
      const detailController = new AbortController();
      prDetailAbortRef.current = detailController;

      setSelectedPr(prSummary);
      setSelectedPrDetailLoading(true);
      setSelectedPrDetailError(null);
      setPrFilesPage(1);
      setPrFilesResult(null);
      setPrFilesError(null);
      setSelectedChangedFile(null);
      setAnalyzeSelectedOnly(false);
      setPrAnalyzing(false);
      setPrAnalyzeError(null);
      setPrAnalyzeResult(null);
      setPrSummaryLoading(false);
      setPrReadinessAiLoading(false);

      // Load changed files & pinned PR metadata in parallel
      void loadPullRequestFiles(repoItem, prSummary.number, 1);

      try {
        const res = await fetchGitHubPullRequestMetadata({
          owner: repoItem.owner,
          repo: repoItem.name,
          pullNumber: prSummary.number,
          fallbackSessionToken: fallbackSessionTokenRef.current,
          signal: detailController.signal,
        });

        if (seq !== prDetailRequestSeqRef.current) return;
        setSelectedPrDetailLoading(false);

        if (detailController.signal.aborted || (!res.ok && res.code === 'REQUEST_ABORTED')) {
          return;
        }

        if (!res.ok) {
          const normalized = normalizePullRequestError({
            code: res.code,
            message: res.message,
            rateLimitResetAt: res.rateLimitResetAt,
            context: 'detail',
          });
          setSelectedPrDetailError(normalized);
          if (normalized.requiresReconnect) {
            onSessionInvalidRef.current?.();
          }
          return;
        }

        setSelectedPr(res.pullRequest);
        onRateLimitUpdateRef.current?.(res.rateLimit);
      } catch (err) {
        if (seq !== prDetailRequestSeqRef.current) return;
        setSelectedPrDetailLoading(false);
        setSelectedPrDetailError(
          normalizePullRequestError({
            code: 'GITHUB_PULL_REQUEST_DETAIL_FAILED',
            message:
              err instanceof Error && err.message
                ? err.message
                : 'Unexpected error while loading pull request metadata.',
            context: 'detail',
          })
        );
      }
    },
    [loadPullRequestFiles]
  );

  const handleAnalyzePullRequest = async () => {
    if (!selectedPr || prAnalyzeInFlightRef.current || prAnalyzing) {
      return;
    }

    const canAnalyzeSingle =
      analyzeSelectedOnly && isEligibleForSingleFilePrAnalysis(selectedChangedFile);
    const targetPaths =
      canAnalyzeSingle && selectedChangedFile ? [selectedChangedFile.filename] : undefined;

    prAnalyzeInFlightRef.current = true;
    prSummaryAbortRef.current?.abort();
    prReadinessAbortRef.current?.abort();
    prSummaryInFlightRef.current = false;
    prReadinessInFlightRef.current = false;
    setPrSummaryLoading(false);
    setPrReadinessAiLoading(false);
    setPrAnalyzing(true);
    setPrAnalyzeError(null);

    const controller = new AbortController();
    prAnalyzeAbortRef.current = controller;

    const ruleSeverities: Record<string, Severity> = {};
    for (const r of rules) {
      ruleSeverities[r.id] = r.severity;
    }

    const res = await analyzeGitHubPullRequest({
      owner: selectedRepo.owner,
      repo: selectedRepo.name,
      pullNumber: selectedPr.number,
      paths: targetPaths,
      enabledRuleIds,
      ruleSeverities,
      page: targetPaths ? undefined : prFilesPage,
      perPage: targetPaths ? undefined : 30,
      includeBaseComparison: true,
      includeAiExplanations,
      includeAiSummary: includeAiExplanations,
      fallbackSessionToken: fallbackSessionTokenRef.current,
      signal: controller.signal,
    });

    prAnalyzeInFlightRef.current = false;
    setPrAnalyzing(false);

    if (controller.signal.aborted) return;

    if (!res.ok) {
      if (res.code === 'REQUEST_ABORTED') return;
      const normalized = normalizePullRequestError({
        code: res.code,
        message: res.message,
        rateLimitResetAt: res.rateLimitResetAt,
        context: 'analyze',
      });
      setPrAnalyzeError(normalized);
      if (normalized.requiresReconnect) {
        onSessionInvalidRef.current?.();
      }
      return;
    }

    setPrAnalyzeResult(res.result);
    onRateLimitUpdateRef.current?.(res.result.rateLimit);

    // Keep pinned base/head SHAs synchronized with server-pinned PR response
    setSelectedPr((prev) =>
      prev && prev.number === res.result.pullNumber
        ? {
            ...prev,
            baseBranch: res.result.baseBranch,
            headBranch: res.result.headBranch,
            baseSha: res.result.baseSha,
            headSha: res.result.headSha,
            pinnedAt: res.result.pinnedAt,
          }
        : prev
    );

    const analyzedRuns = collectAnalyzedRunsFromPrResponse(res.result);
    if (analyzedRuns.length > 0) {
      onBatchAnalysisCompleteRef.current(analyzedRuns);
    }
  };

  const handleGeneratePrAiSummary = async () => {
    if (!prAnalyzeResult || prSummaryInFlightRef.current || prSummaryLoading) {
      return;
    }

    prSummaryInFlightRef.current = true;
    setPrSummaryLoading(true);
    prSummaryAbortRef.current?.abort();
    const controller = new AbortController();
    prSummaryAbortRef.current = controller;

    const targetReviewId = prAnalyzeResult.prReviewId;
    const res = await generatePullRequestAiSummary({
      owner: prAnalyzeResult.owner,
      repo: prAnalyzeResult.repo,
      pullNumber: prAnalyzeResult.pullNumber,
      prReviewId: targetReviewId,
      fallbackSessionToken: fallbackSessionTokenRef.current,
      signal: controller.signal,
    });

    prSummaryInFlightRef.current = false;
    setPrSummaryLoading(false);

    if (controller.signal.aborted) return;

    if (!res.ok) {
      if (res.code === 'REQUEST_ABORTED') return;
      if (
        res.code === 'GITHUB_TOKEN_EXPIRED' ||
        res.code === 'GITHUB_SESSION_REQUIRED' ||
        res.code === 'GITHUB_TOKEN_UNREADABLE'
      ) {
        onSessionInvalidRef.current?.();
      }
      setPrAnalyzeResult((prev) =>
        prev && prev.prReviewId === targetReviewId
          ? {
              ...prev,
              aiReviewSummary: {
                status: 'error',
                code: res.code,
                message: res.message,
                model: res.model,
              },
            }
          : prev
      );
      return;
    }

    setPrAnalyzeResult((prev) =>
      prev && prev.prReviewId === targetReviewId
        ? {
            ...prev,
            aiReviewSummary: res.aiReviewSummary,
          }
        : prev
    );
  };

  const handleGenerateReadinessRecommendations = async () => {
    if (!prAnalyzeResult || prReadinessInFlightRef.current || prReadinessAiLoading) {
      return;
    }

    prReadinessInFlightRef.current = true;
    setPrReadinessAiLoading(true);
    prReadinessAbortRef.current?.abort();
    const controller = new AbortController();
    prReadinessAbortRef.current = controller;

    const targetReviewId = prAnalyzeResult.prReviewId;
    const res = await generatePullRequestReadinessRecommendations({
      owner: prAnalyzeResult.owner,
      repo: prAnalyzeResult.repo,
      pullNumber: prAnalyzeResult.pullNumber,
      prReviewId: targetReviewId,
      fallbackSessionToken: fallbackSessionTokenRef.current,
      signal: controller.signal,
    });

    prReadinessInFlightRef.current = false;
    setPrReadinessAiLoading(false);

    if (controller.signal.aborted) return;

    if (!res.ok) {
      if (res.code === 'REQUEST_ABORTED') return;
      if (
        res.code === 'GITHUB_TOKEN_EXPIRED' ||
        res.code === 'GITHUB_SESSION_REQUIRED' ||
        res.code === 'GITHUB_TOKEN_UNREADABLE'
      ) {
        onSessionInvalidRef.current?.();
      }
      setPrAnalyzeResult((prev) => {
        if (!prev || prev.prReviewId !== targetReviewId) return prev;
        const baseReadiness = prev.mergeReadiness ?? assessPullRequestMergeReadiness(prev);
        return {
          ...prev,
          mergeReadiness: {
            ...baseReadiness,
            aiRecommendations: {
              status: 'error',
              code: res.code,
              message: res.message,
              model: res.model,
            },
          },
        };
      });
      return;
    }

    setPrAnalyzeResult((prev) => {
      if (!prev || prev.prReviewId !== targetReviewId) return prev;
      const baseReadiness =
        res.mergeReadiness ?? prev.mergeReadiness ?? assessPullRequestMergeReadiness(prev);
      return {
        ...prev,
        mergeReadiness: {
          ...baseReadiness,
          aiRecommendations: res.aiRecommendations,
        },
      };
    });
  };

  const matchingSavedReviews = useMemo(
    () =>
      findSavedPrReviewsForHead(
        savedReviews,
        selectedRepo.fullName,
        selectedPr?.number,
        selectedPr?.headSha
      ),
    [savedReviews, selectedRepo.fullName, selectedPr?.number, selectedPr?.headSha]
  );

  const safePrUrl = sanitizeExternalGitHubUrl(selectedPr?.htmlUrl);
  const selectedFileEligible = isEligibleForSingleFilePrAnalysis(selectedChangedFile);
  const hasLargePrPagination = Boolean(
    prFilesResult?.pagination.hasNextPage || (selectedPr?.changedFiles ?? 0) > 20
  );

  return (
    <section
      aria-label="GitHub Pull Request Review"
      data-testid="github-pull-requests-section"
      className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-5"
    >
      {/* Header & State Filter Bar */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[#1E293B] pb-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2.5">
            <GitPullRequest className="h-5 w-5 text-[#38BDF8]" aria-hidden="true" />
            <h3 className="font-display text-base font-semibold text-slate-100">
              Pull Request Review &amp; Diff-Based AST Analysis
            </h3>
            <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-[11px] font-mono text-emerald-300">
              READ-ONLY · PINNED SHAs
            </span>
          </div>
          <p className="text-xs text-slate-400">
            Select a pull request in{' '}
            <code className="text-slate-200 font-mono">{selectedRepo.fullName}</code> to inspect
            changed files, unified diffs, commit-pinned Python AST findings, base-vs-head differential status, and optional Gemini explanations.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
          <div
            role="group"
            aria-label="Filter pull requests by state"
            className="inline-flex rounded-lg border border-[#1E293B] bg-[#0B0F19] p-0.5 text-xs font-mono"
          >
            {(['open', 'closed', 'all'] as const).map((stateOpt) => (
              <button
                key={stateOpt}
                type="button"
                data-testid={`pr-filter-${stateOpt}`}
                aria-pressed={prFilterState === stateOpt}
                onClick={() =>
                  startPullRequestListRequest(selectedRepoRef.current, {
                    type: 'change-filter',
                    filterState: stateOpt,
                  })
                }
                className={`px-2.5 py-1 rounded capitalize transition-colors ${
                  prFilterState === stateOpt
                    ? 'bg-[#6366F1] text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {stateOpt}
              </button>
            ))}
          </div>

          <button
            type="button"
            disabled={prsLoading}
            onClick={() =>
              startPullRequestListRequest(selectedRepoRef.current, { type: 'refresh' })
            }
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-xs font-medium text-slate-200 transition-colors disabled:opacity-50"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 text-[#38BDF8] ${prsLoading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Refresh PRs</span>
          </button>
        </div>
      </div>

      {/* PR List + Metadata Split */}
      {prsLoading ? (
        <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-6 flex items-center justify-center gap-2.5 text-xs text-slate-300">
          <RefreshCw className="h-4 w-4 text-[#38BDF8] animate-spin" aria-hidden="true" />
          <span>
            Loading {prFilterState} pull requests for {selectedRepo.fullName}...
          </span>
        </div>
      ) : prsError ? (
        <div
          data-testid="github-prs-error-banner"
          className="bg-[#0B0F19] border border-rose-500/40 rounded-lg p-4 space-y-2.5"
        >
          <div className="text-xs font-semibold text-rose-200">{prsError.title}</div>
          <p className="text-xs font-mono text-slate-200 break-words">{prsError.message}</p>
          {prsError.rateLimitResetAt && (
            <p className="text-[11px] font-mono text-amber-300">
              Resets at: {formatGitHubTimestamp(prsError.rateLimitResetAt)}
            </p>
          )}
          <button
            type="button"
            onClick={() =>
              startPullRequestListRequest(selectedRepoRef.current, { type: 'refresh' })
            }
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-xs font-medium text-rose-200"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            <span>Retry</span>
          </button>
        </div>
      ) : pullRequests.length === 0 ? (
        <div
          data-testid="github-prs-empty-state"
          className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-6 text-center text-xs text-slate-400"
        >
          No {prFilterState === 'all' ? '' : `${prFilterState} `}pull requests found in{' '}
          <code className="font-mono text-slate-200">{selectedRepo.fullName}</code>.
        </div>
      ) : (
        <div className="space-y-5">
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
            {/* Left 5 cols: Paginated Pull Request List */}
            <div className="xl:col-span-5 space-y-2.5">
              {pullRequests.map((pr) => {
                const isSelected = selectedPr?.number === pr.number;
                return (
                  <button
                    key={pr.number}
                    type="button"
                    data-testid={`github-pr-item-${pr.number}`}
                    onClick={() => void handleSelectPullRequest(pr)}
                    aria-pressed={isSelected}
                    className={`w-full text-left rounded-lg border p-3.5 transition-colors space-y-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8] ${
                      isSelected
                        ? 'bg-[#6366F1]/12 border-[#6366F1]'
                        : 'bg-[#0B0F19] border-[#1E293B] hover:border-slate-600'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 space-y-1">
                        <div className="text-sm font-semibold text-slate-100 break-words">
                          <span className="font-mono text-[#38BDF8] mr-1.5">#{pr.number}</span>
                          {pr.title}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {pr.draft && (
                          <span className="px-1.5 py-0.5 rounded border border-slate-600 bg-slate-800 text-[10px] font-mono text-slate-300">
                            DRAFT
                          </span>
                        )}
                        <span
                          className={`px-2 py-0.5 rounded border text-[10px] font-mono uppercase ${
                            pr.isMerged
                              ? 'bg-indigo-500/15 text-indigo-300 border-indigo-500/35'
                              : pr.state === 'open'
                              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                              : 'bg-rose-500/15 text-rose-300 border-rose-500/35'
                          }`}
                        >
                          {pr.isMerged ? 'merged' : pr.state}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-mono text-slate-400">
                      <span className="inline-flex items-center gap-1 text-slate-300">
                        <User className="h-3 w-3 text-slate-500" aria-hidden="true" />
                        <span>@{pr.author.login}</span>
                      </span>
                      <span className="text-[#38BDF8]">
                        {pr.headBranch} → {pr.baseBranch}
                      </span>
                      <span>{formatGitHubTimestamp(pr.updatedAt)}</span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono text-slate-400">
                      <span className="px-1.5 py-0.5 rounded bg-[#0F172A] border border-[#1E293B]">
                        base: {pr.baseSha.slice(0, 7)}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-[#0F172A] border border-[#1E293B]">
                        head: {pr.headSha.slice(0, 7)}
                      </span>
                    </div>
                  </button>
                );
              })}

              {prPagination && (prPagination.hasPrevPage || prPagination.hasNextPage) && (
                <div className="flex items-center justify-between pt-2 border-t border-[#1E293B] text-xs">
                  <button
                    type="button"
                    disabled={!prPagination.hasPrevPage || prsLoading}
                    onClick={() => {
                      const next = prPagination.prevPage ?? Math.max(1, prPage - 1);
                      startPullRequestListRequest(selectedRepoRef.current, {
                        type: 'change-page',
                        page: next,
                      });
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-slate-200 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Prev</span>
                  </button>
                  <span className="font-mono text-slate-400 tabular-nums">
                    Page {prPagination.page}
                    {prPagination.lastPage ? ` of ${prPagination.lastPage}` : ''}
                  </span>
                  <button
                    type="button"
                    disabled={!prPagination.hasNextPage || prsLoading}
                    onClick={() => {
                      const next = prPagination.nextPage ?? prPage + 1;
                      startPullRequestListRequest(selectedRepoRef.current, {
                        type: 'change-page',
                        page: next,
                      });
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-slate-200 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <span>Next</span>
                    <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>

            {/* Right 7 cols: Selected PR Metadata & Run Review Controls */}
            <div className="xl:col-span-7 space-y-4">
              {!selectedPr ? (
                <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-8 text-center space-y-2">
                  <GitPullRequest className="h-6 w-6 text-[#6366F1] mx-auto" aria-hidden="true" />
                  <h4 className="font-display text-sm font-semibold text-slate-100">
                    Select a pull request to inspect changed files &amp; run AST review
                  </h4>
                  <p className="text-xs text-slate-400 max-w-md mx-auto">
                    PRism pins immutable base and head commit SHAs, loads unified diffs read-only, and runs deterministic Python 3.11 AST analysis across changed Python files.
                  </p>
                </div>
              ) : (
                <div
                  data-testid="github-pr-metadata-card"
                  className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[#1E293B] pb-3">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs text-[#38BDF8]">
                          #{selectedPr.number}
                        </span>
                        <h4 className="font-display text-sm font-semibold text-slate-100 break-words">
                          {selectedPr.title}
                        </h4>
                        {selectedPrDetailLoading && (
                          <RefreshCw
                            className="h-3.5 w-3.5 text-[#38BDF8] animate-spin"
                            aria-hidden="true"
                          />
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-mono text-slate-400">
                        <span>@{selectedPr.author.login}</span>
                        <span>Created: {formatGitHubTimestamp(selectedPr.createdAt)}</span>
                        <span>Updated: {formatGitHubTimestamp(selectedPr.updatedAt)}</span>
                      </div>
                    </div>

                    {safePrUrl && (
                      <a
                        href={safePrUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[#1E293B] bg-[#0F172A] hover:border-[#38BDF8] text-xs text-[#38BDF8] shrink-0"
                      >
                        <span>View on GitHub</span>
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                      </a>
                    )}
                  </div>

                  {selectedPrDetailError && (
                    <div className="border border-rose-500/40 bg-rose-500/10 rounded px-3 py-2 text-xs font-mono text-rose-200">
                      {selectedPrDetailError.message}
                    </div>
                  )}

                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div className="bg-[#0F172A] border border-[#1E293B] rounded p-3 space-y-1">
                      <dt className="text-slate-400">Base Branch (Pinned SHA)</dt>
                      <dd className="font-mono text-slate-100 break-all">
                        {selectedPr.baseBranch}
                      </dd>
                      <dd
                        data-testid="pr-pinned-base-sha"
                        className="font-mono text-[11px] text-[#38BDF8] break-all"
                      >
                        {selectedPr.baseSha}
                      </dd>
                    </div>
                    <div className="bg-[#0F172A] border border-[#1E293B] rounded p-3 space-y-1">
                      <dt className="text-slate-400">Head Branch (Pinned SHA)</dt>
                      <dd className="font-mono text-slate-100 break-all">
                        {selectedPr.headBranch}
                      </dd>
                      <dd
                        data-testid="pr-pinned-head-sha"
                        className="font-mono text-[11px] text-[#38BDF8] break-all"
                      >
                        {selectedPr.headSha}
                      </dd>
                    </div>
                  </dl>

                  <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-slate-400">
                    <span className="px-2 py-0.5 rounded bg-[#0F172A] border border-[#1E293B]">
                      State: {selectedPr.isMerged ? 'merged' : selectedPr.state}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-[#0F172A] border border-[#1E293B]">
                      Draft: {selectedPr.draft ? 'yes' : 'no'}
                    </span>
                    {typeof selectedPr.changedFiles === 'number' && (
                      <span className="px-2 py-0.5 rounded bg-[#0F172A] border border-[#1E293B]">
                        {selectedPr.changedFiles} files (+{selectedPr.additions ?? 0} / -
                        {selectedPr.deletions ?? 0})
                      </span>
                    )}
                    <span className="px-2 py-0.5 rounded bg-[#0F172A] border border-[#1E293B]">
                      Pinned: {formatGitHubTimestamp(selectedPr.pinnedAt)}
                    </span>
                  </div>

                  {/* Previously Saved Results Recall Banner */}
                  {matchingSavedReviews.length > 0 && (
                    <div
                      data-testid="pr-saved-review-recall-banner"
                      className="rounded-lg border border-[#38BDF8]/35 bg-[#38BDF8]/10 px-3.5 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                    >
                      <div className="flex items-start gap-2 text-cyan-100">
                        <History className="h-4 w-4 text-[#38BDF8] shrink-0 mt-0.5" aria-hidden="true" />
                        <div>
                          <span className="font-semibold">
                            {matchingSavedReviews.length} previously saved file review
                            {matchingSavedReviews.length === 1 ? '' : 's'} found in saved history
                          </span>{' '}
                          for PR #{selectedPr.number} at head{' '}
                          <code className="font-mono text-[#38BDF8]">
                            {selectedPr.headSha.slice(0, 7)}
                          </code>
                          .
                        </div>
                      </div>
                      {onOpenSavedReview && (
                        <button
                          type="button"
                          onClick={() =>
                            onOpenSavedReview(
                              matchingSavedReviews[0].analysisId,
                              'analysis-results'
                            )
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded bg-[#0F172A] border border-[#38BDF8]/40 text-[#38BDF8] hover:bg-[#1E293B] font-medium shrink-0 self-start sm:self-auto"
                        >
                          <span>Reopen Latest ({matchingSavedReviews[0].fileName})</span>
                          <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )}

                  {/* PR Description (Strictly escaped plain text) */}
                  <div className="bg-[#0F172A] border border-[#1E293B] rounded p-3 space-y-1.5">
                    <div className="text-[11px] font-mono text-slate-400">
                      Pull Request Description
                    </div>
                    <p className="text-xs text-slate-300 whitespace-pre-wrap break-words leading-relaxed max-h-36 overflow-y-auto">
                      {selectedPr.body && selectedPr.body.trim()
                        ? selectedPr.body
                        : 'No description provided.'}
                    </p>
                  </div>

                  {/* Run PR AST Analysis Action Bar */}
                  <div className="bg-[#0F172A] border border-[#1E293B] rounded-lg p-3.5 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="space-y-1">
                        <div className="text-xs font-semibold text-slate-100">
                          Commit-Pinned PR Code Review
                        </div>
                        <div className="text-[11px] font-mono text-slate-400">
                          {enabledRuleIds.length}/{rules.length} AST rules enabled · base{' '}
                          {selectedPr.baseSha.slice(0, 7)} → head {selectedPr.headSha.slice(0, 7)}
                        </div>
                      </div>

                      <button
                        type="button"
                        data-testid="pr-analyze-button"
                        disabled={
                          prAnalyzing ||
                          prFilesLoading ||
                          (prFilesResult !== null && prFilesResult.files.length === 0) ||
                          (analyzeSelectedOnly && !selectedFileEligible)
                        }
                        onClick={() => void handleAnalyzePullRequest()}
                        className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-[#5558E6] text-white text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
                      >
                        {prAnalyzing ? (
                          <>
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                            <span>Analyzing PR AST...</span>
                          </>
                        ) : (
                          <>
                            <Play className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>
                              {analyzeSelectedOnly && selectedFileEligible
                                ? 'Analyze Selected PR File'
                                : 'Analyze Pull Request'}
                            </span>
                          </>
                        )}
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-2 border-t border-[#1E293B] text-xs text-slate-300">
                      <label className="inline-flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={includeAiExplanations}
                          onChange={(e) => setIncludeAiExplanations(e.target.checked)}
                          disabled={prAnalyzing}
                          className="rounded border-[#1E293B] bg-[#0B0F19] text-[#6366F1] focus:ring-[#38BDF8]"
                        />
                        <span>Include Gemini AI explanations (server-side)</span>
                      </label>

                      {selectedChangedFile && (
                        <label
                          className={`inline-flex items-center gap-2 ${
                            selectedFileEligible
                              ? 'cursor-pointer text-slate-300'
                              : 'cursor-not-allowed text-slate-500'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={analyzeSelectedOnly && selectedFileEligible}
                            disabled={!selectedFileEligible || prAnalyzing}
                            onChange={(e) => setAnalyzeSelectedOnly(e.target.checked)}
                            className="rounded border-[#1E293B] bg-[#0B0F19] text-[#6366F1] focus:ring-[#38BDF8]"
                          />
                          <span className="font-mono text-[11px]">
                            Analyze selected file only ({selectedChangedFile.filename})
                          </span>
                        </label>
                      )}
                    </div>

                    {prAnalyzing && (
                      <div
                        data-testid="pr-analyzing-banner"
                        className="flex items-center gap-2 text-xs font-mono text-[#38BDF8] bg-[#0B0F19] border border-[#38BDF8]/30 rounded px-3 py-2"
                      >
                        <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" aria-hidden="true" />
                        <span>
                          Running server-side Python 3.11 AST analysis at pinned SHAs{' '}
                          {selectedPr.baseSha.slice(0, 7)} → {selectedPr.headSha.slice(0, 7)}...
                        </span>
                      </div>
                    )}

                    {prAnalyzeError && (
                      <div
                        role="alert"
                        data-testid="pr-analyze-error-banner"
                        className="border border-rose-500/40 bg-rose-500/10 rounded-lg p-3 space-y-1.5"
                      >
                        <div className="flex items-center gap-1.5 text-xs font-semibold text-rose-200">
                          <ShieldAlert className="h-4 w-4 text-rose-400 shrink-0" aria-hidden="true" />
                          <span>{prAnalyzeError.title}</span>
                        </div>
                        <p className="text-xs font-mono text-slate-200 break-words">
                          {prAnalyzeError.message}
                        </p>
                        {prAnalyzeError.rateLimitResetAt && (
                          <p className="text-[11px] font-mono text-amber-300">
                            Resets at: {formatGitHubTimestamp(prAnalyzeError.rateLimitResetAt)}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Changed Files List & Unified Diff Inspector */}
          {selectedPr && (
            <div className="space-y-4 border-t border-[#1E293B] pt-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <FileDiff className="h-4 w-4 text-[#38BDF8]" aria-hidden="true" />
                    <h4 className="font-display text-sm font-semibold text-slate-100">
                      Changed Files &amp; Unified Diffs for PR #{selectedPr.number}
                    </h4>
                    {prFilesResult && (
                      <span className="text-[11px] font-mono text-slate-400 tabular-nums">
                        ({prFilesResult.summary.fileCount} files on page ·{' '}
                        {prFilesResult.summary.pythonChangedCount} Python · +
                        {prFilesResult.summary.totalAdditions} / -
                        {prFilesResult.summary.totalDeletions})
                      </span>
                    )}
                  </div>
                  {hasLargePrPagination && (
                    <div className="inline-flex items-center gap-1.5 text-[11px] text-amber-300 font-mono">
                      <Info className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        Large PR notice: file list uses bounded 30-file pagination, and Analyze Pull Request scans up to 20 changed Python files per request.
                      </span>
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  disabled={prFilesLoading}
                  onClick={() =>
                    void loadPullRequestFiles(selectedRepo, selectedPr.number, prFilesPage)
                  }
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-xs font-medium text-slate-200 disabled:opacity-50 self-start sm:self-auto"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 text-[#38BDF8] ${prFilesLoading ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>Refresh Changed Files</span>
                </button>
              </div>

              {prFilesLoading ? (
                <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-6 flex items-center justify-center gap-2 text-xs text-slate-300">
                  <RefreshCw className="h-4 w-4 text-[#38BDF8] animate-spin" aria-hidden="true" />
                  <span>Fetching changed files and unified diffs for PR #{selectedPr.number}...</span>
                </div>
              ) : prFilesError ? (
                <div
                  data-testid="pr-files-error-banner"
                  className="bg-[#0B0F19] border border-rose-500/40 rounded-lg p-4 space-y-2.5"
                >
                  <div className="text-xs font-semibold text-rose-200">{prFilesError.title}</div>
                  <p className="text-xs font-mono text-slate-200 break-words">
                    {prFilesError.message}
                  </p>
                  {prFilesError.rateLimitResetAt && (
                    <p className="text-[11px] font-mono text-amber-300">
                      Resets at: {formatGitHubTimestamp(prFilesError.rateLimitResetAt)}
                    </p>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      void loadPullRequestFiles(selectedRepo, selectedPr.number, prFilesPage)
                    }
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-xs font-medium text-rose-200"
                  >
                    <RefreshCw className="h-3 w-3" aria-hidden="true" />
                    <span>Retry</span>
                  </button>
                </div>
              ) : !prFilesResult || prFilesResult.files.length === 0 ? (
                <div
                  data-testid="pr-files-empty-state"
                  className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-6 text-center text-xs text-slate-400"
                >
                  No changed files reported on page {prFilesPage} for PR #{selectedPr.number}.
                </div>
              ) : (
                <div className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-start">
                  {/* Left 5 cols: Changed Files List */}
                  <div className="xl:col-span-5 bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3 space-y-2">
                    <div className="max-h-[420px] overflow-y-auto divide-y divide-[#1E293B] pr-1">
                      {prFilesResult.files.map((file) => {
                        const isSelected = selectedChangedFile?.filename === file.filename;
                        const badges = getPrFileStatusBadges(file);

                        return (
                          <button
                            key={file.filename}
                            type="button"
                            data-testid={`pr-changed-file-${file.filename}`}
                            onClick={() => setSelectedChangedFile(file)}
                            aria-pressed={isSelected}
                            className={`w-full text-left py-2.5 px-2.5 rounded transition-colors space-y-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8] ${
                              isSelected
                                ? 'bg-[#6366F1]/15 border border-[#6366F1]/60'
                                : 'hover:bg-[#0F172A]'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <span className="font-mono text-xs font-medium text-slate-100 break-all">
                                {file.filename}
                              </span>
                              <span className="font-mono text-[11px] tabular-nums shrink-0">
                                <span className="text-emerald-300">+{file.additions}</span>{' '}
                                <span className="text-rose-300">-{file.deletions}</span>
                              </span>
                            </div>

                            {file.isRenamed && file.previousFilename && (
                              <div className="text-[11px] font-mono text-indigo-300 break-all">
                                ← {file.previousFilename}
                              </div>
                            )}

                            <div className="flex flex-wrap items-center gap-1">
                              {badges.map((badge) => (
                                <span
                                  key={badge.key}
                                  className={`px-1.5 py-0.5 rounded border text-[10px] font-mono ${getBadgeToneClasses(
                                    badge.tone
                                  )}`}
                                >
                                  {badge.label}
                                </span>
                              ))}
                            </div>
                          </button>
                        );
                      })}
                    </div>

                    {(prFilesResult.pagination.hasPrevPage ||
                      prFilesResult.pagination.hasNextPage) && (
                      <div className="flex items-center justify-between pt-2 border-t border-[#1E293B] text-xs">
                        <button
                          type="button"
                          disabled={!prFilesResult.pagination.hasPrevPage || prFilesLoading}
                          onClick={() => {
                            const next =
                              prFilesResult.pagination.prevPage ?? Math.max(1, prFilesPage - 1);
                            setPrFilesPage(next);
                            void loadPullRequestFiles(selectedRepo, selectedPr.number, next);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[#1E293B] bg-[#0F172A] text-slate-200 disabled:opacity-40"
                        >
                          <ChevronLeft className="h-3 w-3" aria-hidden="true" />
                          <span>Prev Files</span>
                        </button>
                        <span className="font-mono text-slate-400 tabular-nums">
                          Page {prFilesResult.pagination.page}
                          {prFilesResult.pagination.lastPage
                            ? ` of ${prFilesResult.pagination.lastPage}`
                            : ''}
                        </span>
                        <button
                          type="button"
                          disabled={!prFilesResult.pagination.hasNextPage || prFilesLoading}
                          onClick={() => {
                            const next = prFilesResult.pagination.nextPage ?? prFilesPage + 1;
                            setPrFilesPage(next);
                            void loadPullRequestFiles(selectedRepo, selectedPr.number, next);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[#1E293B] bg-[#0F172A] text-slate-200 disabled:opacity-40"
                        >
                          <span>Next Files</span>
                          <ChevronRight className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Right 7 cols: Changed-File Diff Inspector */}
                  <div className="xl:col-span-7">
                    {selectedChangedFile ? (
                      <PullRequestDiffInspector file={selectedChangedFile} />
                    ) : (
                      <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-6 text-center text-xs text-slate-400">
                        Select a changed file on the left to inspect its unified diff.
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* PR AST Analysis & Professional Review Summary */}
          {prAnalyzing && !prAnalyzeResult && (
            <div
              data-testid="pr-summary-loading-card"
              className="bg-[#0B0F19] border border-[#38BDF8]/40 rounded-lg p-6 flex items-center justify-center gap-3 text-xs font-mono text-[#38BDF8]"
            >
              <Loader2 className="h-4 w-4 animate-spin shrink-0" aria-hidden="true" />
              <span>
                Building commit-pinned PR review summary &amp; running Python 3.11 AST analysis...
              </span>
            </div>
          )}

          {prAnalyzeResult && (
            <PullRequestAnalysisResultsPanel
              analysisResult={prAnalyzeResult}
              aiSummaryLoading={prSummaryLoading}
              readinessAiLoading={prReadinessAiLoading}
              onGenerateAiSummary={() => void handleGeneratePrAiSummary()}
              onGenerateReadinessRecommendations={() =>
                void handleGenerateReadinessRecommendations()
              }
              onOpenFileResults={onOpenPrFileResults}
              onOpenInEditor={onOpenInEditor}
            />
          )}
        </div>
      )}
    </section>
  );
};
