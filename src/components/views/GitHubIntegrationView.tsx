import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Code2,
  Cookie,
  ExternalLink,
  FileCode2,
  FileText,
  Folder,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  KeyRound,
  Lock,
  LogOut,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  User,
  X,
} from 'lucide-react';
import {
  AiReviewExplanationState,
  AnalysisRun,
  CodeFinding,
  GitHubAuthStatus,
  GitHubBranchSummary,
  GitHubCommitSummary,
  GitHubFileSource,
  GitHubPaginationInfo,
  GitHubRateLimitInfo,
  GitHubRepositorySummary,
  GitHubTreeEntry,
  RuleDefinition,
  SavedReviewSummary,
  Severity,
} from '../../types';
import {
  analyzeGitHubFile,
  completeGitHubAuthHandoff,
  fetchGitHubAuthUrl,
  fetchGitHubBranches,
  fetchGitHubCommits,
  fetchGitHubFileSource,
  fetchGitHubRepositories,
  fetchGitHubRepositoryTree,
  probeGitHubCookies,
} from '../../services/prismApi';
import {
  deriveGitHubConnectionUiState,
  GITHUB_AUTHORIZED_APPS_URL,
} from '../../utils/githubConnectionState';
import { PullRequestReviewSection } from '../github/PullRequestReviewSection';

interface GitHubIntegrationViewProps {
  status: GitHubAuthStatus | null;
  loading: boolean;
  statusError: string | null;
  cookieSupported: boolean | null;
  fallbackSessionToken: string | null;
  rules: RuleDefinition[];
  enabledRuleIds: string[];
  savedReviews?: SavedReviewSummary[];
  onRefreshStatus: () => Promise<void>;
  onAuthHandoffComplete: (fallbackSessionToken?: string) => Promise<void>;
  onDisconnect: () => Promise<void>;
  onAnalysisComplete: (run: AnalysisRun) => void;
  onBatchAnalysisComplete?: (runs: AnalysisRun[]) => void;
  onOpenAnalysisResults: () => void;
  onOpenPrFileResults?: (run: AnalysisRun, aiState?: AiReviewExplanationState) => void;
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

function formatVisibilityClass(visibility: GitHubRepositorySummary['visibility']): string {
  if (visibility === 'private') {
    return 'bg-amber-500/10 text-amber-300 border-amber-500/30';
  }
  if (visibility === 'internal') {
    return 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30';
  }
  return 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30';
}

function formatByteSize(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function getSeverityBadgeClasses(severity: Severity): string {
  if (severity === 'critical') return 'bg-rose-500/15 text-rose-300 border-rose-500/35';
  if (severity === 'high') return 'bg-orange-500/15 text-orange-300 border-orange-500/35';
  if (severity === 'medium') return 'bg-amber-500/15 text-amber-300 border-amber-500/35';
  return 'bg-sky-500/15 text-sky-300 border-sky-500/35';
}

const KNOWN_AI_STUDIO_CALLBACK_URLS = [
  'https://ais-dev-antfiqu6rutekbvyw3z2b7-597128614665.asia-east1.run.app/api/v1/github/auth/callback',
  'https://ais-pre-antfiqu6rutekbvyw3z2b7-597128614665.asia-east1.run.app/api/v1/github/auth/callback',
];

export const GitHubIntegrationView: React.FC<GitHubIntegrationViewProps> = ({
  status,
  loading,
  statusError,
  cookieSupported,
  fallbackSessionToken,
  rules,
  enabledRuleIds,
  savedReviews = [],
  onRefreshStatus,
  onAuthHandoffComplete,
  onDisconnect,
  onAnalysisComplete,
  onBatchAnalysisComplete,
  onOpenAnalysisResults,
  onOpenPrFileResults,
  onOpenInEditor,
  onOpenSavedReview,
}) => {
  const [connecting, setConnecting] = useState(false);
  const [recheckingCookies, setRecheckingCookies] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [localCookieSupported, setLocalCookieSupported] = useState<boolean | null>(
    cookieSupported
  );

  // Phase 2: Repository, Branch & Commit Browser state
  const [searchInput, setSearchInput] = useState('');
  const [activeQuery, setActiveQuery] = useState('');
  const [repoPage, setRepoPage] = useState(1);
  const [repos, setRepos] = useState<GitHubRepositorySummary[]>([]);
  const [repoPagination, setRepoPagination] = useState<GitHubPaginationInfo | null>(null);
  const [reposLoading, setReposLoading] = useState(false);
  const [reposError, setReposError] = useState<{
    code: string;
    message: string;
    rateLimitResetAt?: string | null;
  } | null>(null);
  const [rateLimitInfo, setRateLimitInfo] = useState<GitHubRateLimitInfo | null>(null);

  const [selectedRepo, setSelectedRepo] = useState<GitHubRepositorySummary | null>(null);
  const [branches, setBranches] = useState<GitHubBranchSummary[]>([]);
  const [branchPage, setBranchPage] = useState(1);
  const [branchPagination, setBranchPagination] = useState<GitHubPaginationInfo | null>(null);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchesError, setBranchesError] = useState<{
    code: string;
    message: string;
  } | null>(null);

  const [selectedBranch, setSelectedBranch] = useState<string>('');
  const [commits, setCommits] = useState<GitHubCommitSummary[]>([]);
  const [commitPage, setCommitPage] = useState(1);
  const [commitPagination, setCommitPagination] = useState<GitHubPaginationInfo | null>(null);
  const [commitsLoading, setCommitsLoading] = useState(false);
  const [commitsError, setCommitsError] = useState<{
    code: string;
    message: string;
  } | null>(null);

  // Phase 3: Pinned Commit, File Explorer, Read-Only Source Viewer & AST Analysis state
  const [selectedCommit, setSelectedCommit] = useState<GitHubCommitSummary | null>(null);
  const [treeEntries, setTreeEntries] = useState<GitHubTreeEntry[]>([]);
  const [treeTruncated, setTreeTruncated] = useState(false);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<{
    code: string;
    message: string;
    rateLimitResetAt?: string | null;
  } | null>(null);
  const [currentFolderPath, setCurrentFolderPath] = useState<string>('');
  const [treeFilterInput, setTreeFilterInput] = useState<string>('');
  const [pythonOnlyFilter, setPythonOnlyFilter] = useState<boolean>(false);

  const [selectedFileEntry, setSelectedFileEntry] = useState<GitHubTreeEntry | null>(null);
  const [fileSource, setFileSource] = useState<GitHubFileSource | null>(null);
  const [fileSourceLoading, setFileSourceLoading] = useState(false);
  const [fileSourceError, setFileSourceError] = useState<{
    code: string;
    message: string;
    rateLimitResetAt?: string | null;
  } | null>(null);

  const [analyzingFile, setAnalyzingFile] = useState(false);
  const [analyzeError, setAnalyzeError] = useState<{
    code: string;
    message: string;
    line?: number;
    column?: number;
  } | null>(null);
  const [githubAnalysisRun, setGithubAnalysisRun] = useState<AnalysisRun | null>(null);
  const [highlightedLine, setHighlightedLine] = useState<number | null>(null);

  const repoAbortRef = useRef<AbortController | null>(null);
  const branchAbortRef = useRef<AbortController | null>(null);
  const commitAbortRef = useRef<AbortController | null>(null);
  const treeAbortRef = useRef<AbortController | null>(null);
  const fileAbortRef = useRef<AbortController | null>(null);
  const sourceLineRefs = useRef<Record<number, HTMLDivElement | null>>({});

  const popupRef = useRef<Window | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const activeFlowIdRef = useRef<string | null>(null);
  const handshakeStartedRef = useRef<boolean>(false);
  const onAuthHandoffCompleteRef = useRef(onAuthHandoffComplete);
  const onRefreshStatusRef = useRef(onRefreshStatus);
  const onAnalysisCompleteRef = useRef(onAnalysisComplete);
  const onBatchAnalysisCompleteRef = useRef(onBatchAnalysisComplete);
  const onOpenAnalysisResultsRef = useRef(onOpenAnalysisResults);
  const onOpenPrFileResultsRef = useRef(onOpenPrFileResults);
  const onOpenInEditorRef = useRef(onOpenInEditor);

  useEffect(() => {
    onRefreshStatusRef.current = onRefreshStatus;
  }, [onRefreshStatus]);

  useEffect(() => {
    onAuthHandoffCompleteRef.current = onAuthHandoffComplete;
  }, [onAuthHandoffComplete]);

  useEffect(() => {
    onAnalysisCompleteRef.current = onAnalysisComplete;
  }, [onAnalysisComplete]);

  useEffect(() => {
    onBatchAnalysisCompleteRef.current = onBatchAnalysisComplete;
  }, [onBatchAnalysisComplete]);

  useEffect(() => {
    onOpenAnalysisResultsRef.current = onOpenAnalysisResults;
  }, [onOpenAnalysisResults]);

  useEffect(() => {
    onOpenPrFileResultsRef.current = onOpenPrFileResults;
  }, [onOpenPrFileResults]);

  useEffect(() => {
    onOpenInEditorRef.current = onOpenInEditor;
  }, [onOpenInEditor]);

  const handlePrSessionInvalid = useCallback(() => {
    void onRefreshStatusRef.current();
  }, []);

  const handlePrBatchAnalysisComplete = useCallback((runs: AnalysisRun[]) => {
    if (onBatchAnalysisCompleteRef.current) {
      onBatchAnalysisCompleteRef.current(runs);
    } else {
      runs.forEach(onAnalysisCompleteRef.current);
    }
  }, []);

  const handlePrOpenFileResults = useCallback(
    (run: AnalysisRun, aiState?: AiReviewExplanationState) => {
      if (onOpenPrFileResultsRef.current) {
        onOpenPrFileResultsRef.current(run, aiState);
      } else {
        onAnalysisCompleteRef.current(run);
        onOpenAnalysisResultsRef.current();
      }
    },
    []
  );

  const handlePrOpenInEditor = useCallback(
    (run: AnalysisRun, targetLine?: number, findingId?: string) => {
      if (onOpenInEditorRef.current) {
        onOpenInEditorRef.current(run, targetLine, findingId);
      } else {
        handlePrOpenFileResults(run);
      }
    },
    [handlePrOpenFileResults]
  );

  useEffect(() => {
    setLocalCookieSupported(cookieSupported);
  }, [cookieSupported]);

  const clearPopupPoll = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearPopupPoll();
      repoAbortRef.current?.abort();
      branchAbortRef.current?.abort();
      commitAbortRef.current?.abort();
      treeAbortRef.current?.abort();
      fileAbortRef.current?.abort();
    };
  }, [clearPopupPoll]);

  const currentOrigin =
    typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';
  const currentCallbackUrl = `${currentOrigin}/api/v1/github/auth/callback`;

  const callbackUrls = useMemo(() => {
    const urls = new Set<string>([currentCallbackUrl, ...KNOWN_AI_STUDIO_CALLBACK_URLS]);
    if (status?.allowedOrigins) {
      for (const origin of status.allowedOrigins) {
        urls.add(`${origin}/api/v1/github/auth/callback`);
      }
    }
    return [...urls];
  }, [currentCallbackUrl, status?.allowedOrigins]);

  const allowlistedOrigins = useMemo(() => {
    const allowed = new Set<string>();
    if (typeof window !== 'undefined') {
      allowed.add(window.location.origin);
    }
    if (status?.allowedOrigins) {
      for (const origin of status.allowedOrigins) {
        allowed.add(origin);
      }
    }
    return allowed;
  }, [status?.allowedOrigins]);

  const allowlistedOriginsRef = useRef<Set<string>>(allowlistedOrigins);
  useEffect(() => {
    allowlistedOriginsRef.current = allowlistedOrigins;
  }, [allowlistedOrigins]);

  const finalizeSessionWithServer = useCallback(
    async (opts: { handoffCode?: string; flowId?: string }) => {
      if (handshakeStartedRef.current) return;
      handshakeStartedRef.current = true;
      clearPopupPoll();
      activeFlowIdRef.current = null;

      setActionError(null);
      setActionNotice('Verifying iframe cookie transport and finalizing session...');

      const probeResult = await probeGitHubCookies();
      const supportsCookies = probeResult.ok ? probeResult.cookieSupported : false;
      setLocalCookieSupported(supportsCookies);

      const finalized = await completeGitHubAuthHandoff({
        ...opts,
        cookieSupported: supportsCookies,
        origin: window.location.origin,
      });

      setConnecting(false);

      if (!finalized.ok) {
        setActionNotice(null);
        if (finalized.code === 'FLOW_NOT_COMPLETED') {
          setActionNotice(finalized.message);
        } else {
          setActionError(finalized.message);
        }
        return;
      }

      await onAuthHandoffCompleteRef.current(finalized.fallbackSessionToken);
      setActionNotice(
        finalized.sessionTransport === 'http-only-cookie'
          ? 'GitHub App authenticated via HttpOnly Secure Cookie.'
          : 'Third-party cookies are blocked in this iframe; authenticated via opaque in-memory PRism session fallback.'
      );
    },
    [clearPopupPoll]
  );

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      // Strict explicit allowlist origin check — never accept wildcard '*' messages
      if (!allowlistedOriginsRef.current.has(event.origin)) {
        return;
      }

      const data = event.data as
        | {
            type?: string;
            handoffCode?: string;
            code?: string;
            message?: string;
          }
        | undefined;

      if (!data || typeof data !== 'object') return;

      if (
        data.type === 'PRISM_GITHUB_OAUTH_ERROR' ||
        (data.type === 'PRISM_GITHUB_OAUTH_SUCCESS' && typeof data.handoffCode === 'string')
      ) {
        // Acknowledge receipt back to popup with explicit verified origin (never '*')
        try {
          if (event.source && typeof (event.source as Window).postMessage === 'function') {
            (event.source as Window).postMessage(
              { type: 'PRISM_GITHUB_OAUTH_ACK' },
              event.origin
            );
          }
        } catch {
          // Popup may already be closing
        }
      }

      if (data.type === 'PRISM_GITHUB_OAUTH_ERROR') {
        handshakeStartedRef.current = true;
        clearPopupPoll();
        activeFlowIdRef.current = null;
        setConnecting(false);
        setActionNotice(null);
        setActionError(
          data.message || 'GitHub App authorization did not complete.'
        );
        return;
      }

      if (data.type === 'PRISM_GITHUB_OAUTH_SUCCESS' && typeof data.handoffCode === 'string') {
        void finalizeSessionWithServer({ handoffCode: data.handoffCode });
      }
    };

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [clearPopupPoll, finalizeSessionWithServer]);

  const handleConnectGitHub = async () => {
    clearPopupPoll();
    activeFlowIdRef.current = null;
    handshakeStartedRef.current = false;
    setActionError(null);
    setActionNotice(null);
    setConnecting(true);

    const authUrlResult = await fetchGitHubAuthUrl(window.location.origin);
    if (!authUrlResult.ok) {
      setConnecting(false);
      setActionError(authUrlResult.message);
      return;
    }

    activeFlowIdRef.current = authUrlResult.flowId || null;

    const width = 620;
    const height = 740;
    const left = Math.max(0, window.screenX + (window.outerWidth - width) / 2);
    const top = Math.max(0, window.screenY + (window.outerHeight - height) / 2);

    const popup = window.open(
      authUrlResult.authorizeUrl,
      'prism_github_app_oauth',
      `width=${width},height=${height},left=${left},top=${top}`
    );

    if (!popup) {
      activeFlowIdRef.current = null;
      setConnecting(false);
      setActionError(
        'Authorization popup was blocked by your browser. Allow popups for this site and retry.'
      );
      return;
    }

    popupRef.current = popup;
    popup.focus();

    pollTimerRef.current = window.setInterval(() => {
      if (!popupRef.current || !popupRef.current.closed) return;
      clearPopupPoll();

      // If postMessage already started the handoff, do not clobber notice or state
      if (handshakeStartedRef.current) return;

      // Wait briefly in case postMessage is queued immediately after window.close(),
      // then reconcile deterministically via single-use flowId if postMessage did not arrive.
      window.setTimeout(() => {
        if (handshakeStartedRef.current) return;
        const pendingFlowId = activeFlowIdRef.current;
        if (pendingFlowId) {
          void finalizeSessionWithServer({ flowId: pendingFlowId });
        } else {
          setConnecting(false);
          setActionNotice('GitHub authorization window closed before handshake completed.');
        }
      }, 200);
    }, 350);
  };

  const handleRecheckCookies = async () => {
    setRecheckingCookies(true);
    setActionError(null);
    const probe = await probeGitHubCookies();
    if (probe.ok) {
      setLocalCookieSupported(probe.cookieSupported);
    } else {
      setActionError(probe.message);
    }
    await onRefreshStatus();
    setRecheckingCookies(false);
  };

  const handleDisconnect = async () => {
    clearPopupPoll();
    activeFlowIdRef.current = null;
    handshakeStartedRef.current = false;
    setActionError(null);
    setActionNotice(null);
    await onDisconnect();
    setActionNotice('Disconnected GitHub session and cleared server-side token.');
  };

  const effectiveCookieSupported = localCookieSupported ?? cookieSupported;
  const uiState = useMemo(
    () =>
      deriveGitHubConnectionUiState({
        status,
        loading,
        statusError,
        connecting,
      }),
    [status, loading, statusError, connecting]
  );
  const {
    isConfigured,
    isConfigurationBlocked,
    hasSecretReuseError,
    isAuthenticated,
    isSessionExpiredOrInvalid,
    isInstallationMissing,
    isInstallationSuspended,
    isPermissionsRequired,
    isPrPermissionsPending,
    hasBlockingInstallationIssue,
    showReconnectButton,
    connectButtonLabel,
    connectButtonDisabled,
    statusBadgeLabel,
    statusBadgeTone,
    installationsManageUrl,
  } = uiState;
  const authenticatedUserLogin = status?.user?.login ?? null;

  const resetFileAnalysisState = useCallback(() => {
    fileAbortRef.current?.abort();
    setSelectedFileEntry(null);
    setFileSource(null);
    setFileSourceLoading(false);
    setFileSourceError(null);
    setAnalyzingFile(false);
    setAnalyzeError(null);
    setGithubAnalysisRun(null);
    setHighlightedLine(null);
  }, []);

  const resetTreeAndFileState = useCallback(() => {
    treeAbortRef.current?.abort();
    setTreeEntries([]);
    setTreeTruncated(false);
    setTreeLoading(false);
    setTreeError(null);
    setCurrentFolderPath('');
    setTreeFilterInput('');
    resetFileAnalysisState();
  }, [resetFileAnalysisState]);

  const clearBrowseState = useCallback(() => {
    repoAbortRef.current?.abort();
    branchAbortRef.current?.abort();
    commitAbortRef.current?.abort();
    setRepos([]);
    setRepoPagination(null);
    setReposError(null);
    setSelectedRepo(null);
    setBranches([]);
    setBranchPagination(null);
    setBranchesError(null);
    setSelectedBranch('');
    setCommits([]);
    setCommitPagination(null);
    setCommitsError(null);
    setSelectedCommit(null);
    resetTreeAndFileState();
    setRateLimitInfo(null);
  }, [resetTreeAndFileState]);

  const loadTreeForCommit = useCallback(
    async (repoItem: GitHubRepositorySummary, commitSha: string) => {
      if (!commitSha) return;
      treeAbortRef.current?.abort();
      const controller = new AbortController();
      treeAbortRef.current = controller;

      setTreeLoading(true);
      setTreeError(null);
      setCurrentFolderPath('');
      setTreeFilterInput('');
      resetFileAnalysisState();

      const res = await fetchGitHubRepositoryTree({
        owner: repoItem.owner,
        repo: repoItem.name,
        commitSha,
        fallbackSessionToken,
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;
      setTreeLoading(false);

      if (!res.ok) {
        if (res.code === 'REQUEST_ABORTED') return;
        setTreeEntries([]);
        setTreeTruncated(false);
        setTreeError({
          code: res.code,
          message: res.message,
          rateLimitResetAt: res.rateLimitResetAt,
        });
        if (
          res.code === 'GITHUB_TOKEN_EXPIRED' ||
          res.code === 'GITHUB_SESSION_REQUIRED' ||
          res.code === 'GITHUB_TOKEN_UNREADABLE'
        ) {
          void onRefreshStatusRef.current();
        }
        return;
      }

      setTreeEntries(res.tree.entries);
      setTreeTruncated(res.tree.truncated);
      setRateLimitInfo(res.tree.rateLimit);
    },
    [fallbackSessionToken, resetFileAnalysisState]
  );

  const handleLoadLazySubtree = useCallback(
    async (folderEntry: GitHubTreeEntry) => {
      setCurrentFolderPath(folderEntry.path);
      if (!selectedRepo || !selectedCommit || !treeTruncated || !folderEntry.sha) {
        return;
      }
      const alreadyLoaded = treeEntries.some((e) => e.parentPath === folderEntry.path);
      if (alreadyLoaded) {
        return;
      }

      setTreeLoading(true);
      setTreeError(null);
      const res = await fetchGitHubRepositoryTree({
        owner: selectedRepo.owner,
        repo: selectedRepo.name,
        commitSha: selectedCommit.sha,
        treeSha: folderEntry.sha,
        recursive: false,
        fallbackSessionToken,
      });
      setTreeLoading(false);

      if (!res.ok) {
        setTreeError({
          code: res.code,
          message: res.message,
          rateLimitResetAt: res.rateLimitResetAt,
        });
        return;
      }

      const prefixedEntries: GitHubTreeEntry[] = res.tree.entries.map((child) => {
        const cleanChildName = child.name || child.path;
        const fullPath = `${folderEntry.path}/${cleanChildName}`;
        return {
          ...child,
          path: fullPath,
          name: cleanChildName,
          parentPath: folderEntry.path,
        };
      });

      setTreeEntries((prev) => {
        const existingPaths = new Set(prev.map((p) => p.path));
        const merged = [...prev];
        for (const item of prefixedEntries) {
          if (!existingPaths.has(item.path)) {
            merged.push(item);
          }
        }
        return merged.sort((a, b) => {
          if (a.type !== b.type) return a.type === 'tree' ? -1 : 1;
          return a.path.localeCompare(b.path);
        });
      });
      setRateLimitInfo(res.tree.rateLimit);
    },
    [fallbackSessionToken, selectedCommit, selectedRepo, treeEntries, treeTruncated]
  );

  const loadFileSourceForEntry = useCallback(
    async (
      repoItem: GitHubRepositorySummary,
      commitSha: string,
      branchName: string,
      entry: GitHubTreeEntry
    ) => {
      fileAbortRef.current?.abort();
      setSelectedFileEntry(entry);
      setFileSource(null);
      setFileSourceError(null);
      setAnalyzingFile(false);
      setAnalyzeError(null);
      setGithubAnalysisRun(null);
      setHighlightedLine(null);

      // Unsupported or binary files display explicit explanatory state without fetching AST source
      if (!entry.isSupportedPython) {
        setFileSourceLoading(false);
        return;
      }

      const controller = new AbortController();
      fileAbortRef.current = controller;
      setFileSourceLoading(true);

      const res = await fetchGitHubFileSource({
        owner: repoItem.owner,
        repo: repoItem.name,
        commitSha,
        path: entry.path,
        branch: branchName || undefined,
        fallbackSessionToken,
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;
      setFileSourceLoading(false);

      if (!res.ok) {
        if (res.code === 'REQUEST_ABORTED') return;
        setFileSourceError({
          code: res.code,
          message: res.message,
          rateLimitResetAt: res.rateLimitResetAt,
        });
        if (
          res.code === 'GITHUB_TOKEN_EXPIRED' ||
          res.code === 'GITHUB_SESSION_REQUIRED' ||
          res.code === 'GITHUB_TOKEN_UNREADABLE'
        ) {
          void onRefreshStatusRef.current();
        }
        return;
      }

      setFileSource(res.file);
      setRateLimitInfo(res.file.rateLimit);
    },
    [fallbackSessionToken]
  );

  const loadCommitsForBranch = useCallback(
    async (repoItem: GitHubRepositorySummary, branchName: string, pageNum: number) => {
      if (!branchName) return;
      commitAbortRef.current?.abort();
      const controller = new AbortController();
      commitAbortRef.current = controller;

      setCommitsLoading(true);
      setCommitsError(null);

      const res = await fetchGitHubCommits({
        owner: repoItem.owner,
        repo: repoItem.name,
        branch: branchName,
        page: pageNum,
        perPage: 15,
        fallbackSessionToken,
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;
      setCommitsLoading(false);

      if (!res.ok) {
        if (res.code === 'REQUEST_ABORTED') return;
        setCommits([]);
        setCommitPagination(null);
        setSelectedCommit(null);
        resetTreeAndFileState();
        setCommitsError({ code: res.code, message: res.message });
        if (
          res.code === 'GITHUB_TOKEN_EXPIRED' ||
          res.code === 'GITHUB_SESSION_REQUIRED' ||
          res.code === 'GITHUB_TOKEN_UNREADABLE'
        ) {
          void onRefreshStatusRef.current();
        }
        return;
      }

      setCommits(res.commits);
      setCommitPagination(res.pagination);
      setRateLimitInfo(res.rateLimit);

      if (res.commits.length > 0) {
        const pinned = res.commits[0];
        setSelectedCommit(pinned);
        void loadTreeForCommit(repoItem, pinned.sha);
      } else {
        setSelectedCommit(null);
        resetTreeAndFileState();
      }
    },
    [fallbackSessionToken, loadTreeForCommit, resetTreeAndFileState]
  );

  const loadBranchesForRepo = useCallback(
    async (
      repoItem: GitHubRepositorySummary,
      pageNum: number,
      preferredBranch?: string
    ) => {
      branchAbortRef.current?.abort();
      const controller = new AbortController();
      branchAbortRef.current = controller;

      setBranchesLoading(true);
      setBranchesError(null);

      const res = await fetchGitHubBranches({
        owner: repoItem.owner,
        repo: repoItem.name,
        page: pageNum,
        perPage: 30,
        fallbackSessionToken,
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;
      setBranchesLoading(false);

      if (!res.ok) {
        if (res.code === 'REQUEST_ABORTED') return;
        setBranches([]);
        setBranchPagination(null);
        setSelectedCommit(null);
        resetTreeAndFileState();
        setBranchesError({ code: res.code, message: res.message });
        if (
          res.code === 'GITHUB_TOKEN_EXPIRED' ||
          res.code === 'GITHUB_SESSION_REQUIRED' ||
          res.code === 'GITHUB_TOKEN_UNREADABLE'
        ) {
          void onRefreshStatusRef.current();
        }
        return;
      }

      setBranches(res.branches);
      setBranchPagination(res.pagination);
      setRateLimitInfo(res.rateLimit);

      if (res.branches.length === 0) {
        setSelectedBranch('');
        setCommits([]);
        setCommitPagination(null);
        setSelectedCommit(null);
        resetTreeAndFileState();
        return;
      }

      const nextBranch =
        preferredBranch && res.branches.some((b) => b.name === preferredBranch)
          ? preferredBranch
          : res.branches.some((b) => b.name === repoItem.defaultBranch)
          ? repoItem.defaultBranch
          : res.branches[0].name;

      setSelectedBranch(nextBranch);
      setCommitPage(1);
      void loadCommitsForBranch(repoItem, nextBranch, 1);
    },
    [fallbackSessionToken, loadCommitsForBranch, resetTreeAndFileState]
  );

  const loadRepositories = useCallback(
    async (pageNum: number, query: string) => {
      repoAbortRef.current?.abort();
      const controller = new AbortController();
      repoAbortRef.current = controller;

      setReposLoading(true);
      setReposError(null);

      const res = await fetchGitHubRepositories({
        page: pageNum,
        perPage: 10,
        q: query,
        fallbackSessionToken,
        signal: controller.signal,
      });

      if (controller.signal.aborted) return;
      setReposLoading(false);

      if (!res.ok) {
        if (res.code === 'REQUEST_ABORTED') return;
        setRepos([]);
        setRepoPagination(null);
        setReposError({
          code: res.code,
          message: res.message,
          rateLimitResetAt: res.rateLimitResetAt,
        });
        if (
          res.code === 'GITHUB_TOKEN_EXPIRED' ||
          res.code === 'GITHUB_SESSION_REQUIRED' ||
          res.code === 'GITHUB_TOKEN_UNREADABLE' ||
          res.code === 'GITHUB_PERMISSION_DENIED'
        ) {
          void onRefreshStatusRef.current();
        }
        return;
      }

      setRepos(res.repositories);
      setRepoPagination(res.pagination);
      setRateLimitInfo(res.rateLimit);
    },
    [fallbackSessionToken]
  );

  // Automatically fetch live repositories when authenticated (or clear on disconnect)
  useEffect(() => {
    if (!isAuthenticated || !authenticatedUserLogin) {
      clearBrowseState();
      return;
    }
    void loadRepositories(repoPage, activeQuery);
  }, [isAuthenticated, authenticatedUserLogin, repoPage, activeQuery, loadRepositories, clearBrowseState]);

  const handleSelectRepository = (repoItem: GitHubRepositorySummary) => {
    setSelectedRepo(repoItem);
    setBranchPage(1);
    setSelectedBranch(repoItem.defaultBranch);
    setCommits([]);
    setCommitPagination(null);
    setCommitsError(null);
    setSelectedCommit(null);
    resetTreeAndFileState();
    void loadBranchesForRepo(repoItem, 1, repoItem.defaultBranch);
  };

  const handleSelectBranch = (nextBranch: string) => {
    if (!selectedRepo || !nextBranch) return;
    setSelectedBranch(nextBranch);
    setCommitPage(1);
    setSelectedCommit(null);
    resetTreeAndFileState();
    void loadCommitsForBranch(selectedRepo, nextBranch, 1);
  };

  const handleSelectCommit = (commit: GitHubCommitSummary) => {
    if (!selectedRepo) return;
    setSelectedCommit(commit);
    void loadTreeForCommit(selectedRepo, commit.sha);
  };

  const handleAnalyzeSelectedFile = async () => {
    if (!selectedRepo || !selectedCommit || !fileSource) return;
    setAnalyzingFile(true);
    setAnalyzeError(null);

    const ruleSeverities: Record<string, Severity> = {};
    for (const r of rules) {
      ruleSeverities[r.id] = r.severity;
    }

    const res = await analyzeGitHubFile({
      owner: selectedRepo.owner,
      repo: selectedRepo.name,
      commitSha: selectedCommit.sha,
      path: fileSource.path,
      branch: selectedBranch || undefined,
      enabledRuleIds,
      ruleSeverities,
      fallbackSessionToken,
    });

    setAnalyzingFile(false);

    if (!res.ok) {
      setAnalyzeError({
        code: res.code,
        message: res.message,
        line: res.line,
        column: res.column,
      });
      if (
        res.code === 'GITHUB_TOKEN_EXPIRED' ||
        res.code === 'GITHUB_SESSION_REQUIRED' ||
        res.code === 'GITHUB_TOKEN_UNREADABLE'
      ) {
        void onRefreshStatusRef.current();
      }
      return;
    }

    setGithubAnalysisRun(res.data);
    onAnalysisComplete(res.data);
  };

  const handleJumpToSourceLine = (line: number) => {
    setHighlightedLine(line);
    const el = sourceLineRefs.current[line];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

  const pythonFolderPaths = useMemo(() => {
    const folders = new Set<string>();
    for (const entry of treeEntries) {
      if (entry.type === 'blob' && entry.isSupportedPython) {
        const parts = entry.path.split('/');
        for (let i = 1; i < parts.length; i += 1) {
          folders.add(parts.slice(0, i).join('/'));
        }
      }
    }
    return folders;
  }, [treeEntries]);

  const visibleTreeEntries = useMemo(() => {
    const query = treeFilterInput.trim().toLowerCase();
    if (query) {
      return treeEntries.filter((entry) => {
        if (pythonOnlyFilter && (entry.type !== 'blob' || !entry.isSupportedPython)) {
          return false;
        }
        return entry.path.toLowerCase().includes(query);
      });
    }

    return treeEntries.filter((entry) => {
      if (entry.parentPath !== currentFolderPath) return false;
      if (!pythonOnlyFilter) return true;
      if (entry.type === 'blob') return entry.isSupportedPython;
      return treeTruncated || pythonFolderPaths.has(entry.path);
    });
  }, [treeEntries, treeFilterInput, pythonOnlyFilter, currentFolderPath, treeTruncated, pythonFolderPaths]);

  const pythonFilesTotal = useMemo(
    () => treeEntries.filter((entry) => entry.type === 'blob' && entry.isSupportedPython).length,
    [treeEntries]
  );

  const sourceLines = useMemo(() => {
    if (!fileSource) return [];
    return fileSource.content.replace(/\r\n?/g, '\n').split('\n');
  }, [fileSource]);

  const findingsByLine = useMemo(() => {
    const map = new Map<number, CodeFinding[]>();
    if (!githubAnalysisRun) return map;
    for (const f of githubAnalysisRun.findings) {
      const list = map.get(f.line) || [];
      list.push(f);
      map.set(f.line, list);
    }
    return map;
  }, [githubAnalysisRun]);

  const handleRepoSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = searchInput.trim();
    if (trimmed === activeQuery && repoPage === 1) {
      void loadRepositories(1, trimmed);
      return;
    }
    setRepoPage(1);
    setActiveQuery(trimmed);
  };

  const handleClearSearch = () => {
    setSearchInput('');
    setRepoPage(1);
    setActiveQuery('');
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-1">
          <div className="text-xs font-mono text-[#38BDF8]">
            Phase 4 · Commit-Pinned GitHub File Explorer &amp; Pull Request Diff Review
          </div>
          <h2 className="font-display text-2xl font-bold text-slate-50">
            GitHub Integration
          </h2>
          <p className="text-sm text-slate-400">
            Browse accessible repositories, pin immutable commit or PR base/head SHAs, inspect unified diffs read-only, run deterministic Python 3.11 AST analysis, and persist findings with full provenance.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 self-start md:self-auto">
          <button
            type="button"
            onClick={() => void onRefreshStatus()}
            disabled={loading}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg border border-[#1E293B] bg-[#0F172A] hover:bg-[#1E293B] text-slate-200 text-xs font-medium transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 text-[#38BDF8] ${loading ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Refresh Status</span>
          </button>

          {isAuthenticated ? (
            <>
              {showReconnectButton && (
                <button
                  type="button"
                  data-testid="github-reconnect-button"
                  onClick={() => void handleConnectGitHub()}
                  disabled={connecting}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-[#5558E6] text-white text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
                >
                  <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{connecting ? 'Waiting for GitHub...' : 'Reconnect GitHub'}</span>
                </button>
              )}
              <button
                type="button"
                data-testid="github-disconnect-button"
                onClick={() => void handleDisconnect()}
                disabled={loading}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-rose-200 text-xs font-medium transition-colors disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
              >
                <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Disconnect GitHub</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              data-testid="github-connect-button"
              onClick={() => void handleConnectGitHub()}
              disabled={connectButtonDisabled}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-[#5558E6] text-white text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
            >
              <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{connectButtonLabel}</span>
            </button>
          )}
        </div>
      </div>

      {/* Read-only GitHub App Permission Model Card */}
      <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 flex items-start gap-3.5">
        <ShieldCheck className="h-5 w-5 text-[#38BDF8] shrink-0 mt-0.5" aria-hidden="true" />
        <div className="space-y-1.5 text-sm">
          <div className="font-semibold text-slate-100">
            Least-Privilege Model: {status?.permissionModel || 'GitHub App (Contents: Read-only, Metadata: Read-only)'}
          </div>
          <p className="text-xs text-slate-400 leading-relaxed">
            PRism omits classic OAuth App <code className="text-[#38BDF8]">scope=repo</code> from authorization requests because classic OAuth Apps bundle read and write permissions together. Note that user authorization (<strong className="text-slate-200">Authorized GitHub Apps</strong>) and installing the app onto an account/repositories (<strong className="text-slate-200">Installed GitHub Apps</strong>) are separate steps on GitHub—both are required for repository and pull request access.
          </p>
        </div>
      </div>

      {/* Error & Diagnostic Banners */}
      {statusError && (
        <div className="bg-[#0F172A] border border-rose-500/40 rounded-xl p-4 flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <ShieldAlert className="h-5 w-5 text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <div className="text-sm font-medium text-rose-200">
                Unable to verify GitHub session status
              </div>
              <p className="text-xs text-slate-300 font-mono">{statusError}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void onRefreshStatus()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-xs font-medium text-rose-200 shrink-0 self-start sm:self-auto"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Retry</span>
          </button>
        </div>
      )}

      {isSessionExpiredOrInvalid && status?.authErrorMessage && (
        <div
          data-testid="github-session-expired-banner"
          className="bg-[#0F172A] border border-amber-500/45 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="h-5 w-5 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <div className="text-sm font-semibold text-amber-200">
                {statusBadgeLabel} — Reconnection Required
              </div>
              <p className="text-xs text-slate-300 leading-relaxed">
                {status.authErrorMessage}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void handleConnectGitHub()}
            disabled={connectButtonDisabled}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-[#5558E6] text-white text-xs font-medium transition-colors shrink-0 self-start sm:self-auto"
          >
            <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{connectButtonLabel}</span>
          </button>
        </div>
      )}

      {hasBlockingInstallationIssue && (
        <div
          data-testid="github-installation-required-banner"
          className="bg-[#0F172A] border border-amber-500/50 rounded-xl p-5 space-y-3.5"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="h-5 w-5 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1.5 min-w-0">
              <div className="text-sm font-semibold text-amber-200">
                {isInstallationMissing
                  ? 'GitHub App Installation Required (Authorized, Not Installed)'
                  : isInstallationSuspended
                  ? 'GitHub App Installation Suspended'
                  : 'GitHub App Permission Approval Required'}
              </div>
              <p className="text-xs text-slate-300 leading-relaxed">
                {status?.authErrorMessage ||
                  'Your GitHub user authorization succeeded, but the GitHub App must also be installed on your GitHub account or repositories with updated read-only permissions approved.'}
              </p>
              {isInstallationMissing && (
                <p className="text-xs text-slate-400 leading-relaxed">
                  GitHub lists the app under <strong className="text-slate-200">Authorized GitHub Apps</strong> once you sign in, but repository and pull request APIs require installing it under <strong className="text-slate-200">Installed GitHub Apps</strong> on your account or organization and granting repository access.
                </p>
              )}
              {status?.installationSummary?.missingPermissions &&
                status.installationSummary.missingPermissions.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <span className="text-[11px] text-slate-400">Required approvals:</span>
                    {status.installationSummary.missingPermissions.map((perm) => (
                      <span
                        key={perm}
                        className="px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/35 text-[11px] font-mono text-amber-200"
                      >
                        {perm}
                      </span>
                    ))}
                  </div>
                )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 pl-8">
            <a
              href={installationsManageUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#6366F1] hover:bg-[#5558E6] text-white text-xs font-medium transition-colors"
            >
              <span>Open GitHub App Installations</span>
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            </a>
            <a
              href={GITHUB_AUTHORIZED_APPS_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-slate-200 text-xs font-medium transition-colors"
            >
              <span>Authorized GitHub Apps</span>
              <ExternalLink className="h-3 w-3" aria-hidden="true" />
            </a>
            <button
              type="button"
              onClick={() => void handleConnectGitHub()}
              disabled={connecting}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-slate-200 text-xs font-medium transition-colors disabled:opacity-50"
            >
              <GitBranch className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
              <span>{connecting ? 'Waiting for GitHub...' : 'Reconnect GitHub'}</span>
            </button>
            <button
              type="button"
              onClick={() => void onRefreshStatus()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-slate-200 text-xs font-medium transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 text-[#38BDF8] ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
              <span>Re-check Installation</span>
            </button>
          </div>
        </div>
      )}

      {isPrPermissionsPending && (
        <div
          data-testid="github-pr-permission-notice"
          className="bg-[#0F172A] border border-amber-500/35 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <div className="text-xs font-semibold text-amber-200">
                Pull requests: Read-only permission approval pending on GitHub
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                Repository, branch, commit, and file analysis work normally, but your GitHub App installation has not yet approved <code className="text-[#38BDF8]">Pull requests: Read-only</code>. Review &amp; accept the updated permissions on GitHub before starting PR review.
              </p>
            </div>
          </div>
          <a
            href={installationsManageUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 hover:bg-amber-500/20 text-xs font-medium text-amber-200 shrink-0 self-start sm:self-auto"
          >
            <span>Approve on GitHub</span>
            <ExternalLink className="h-3 w-3" aria-hidden="true" />
          </a>
        </div>
      )}

      {actionError && (
        <div className="bg-[#0F172A] border border-rose-500/40 rounded-xl p-4 flex items-start gap-3">
          <AlertTriangle className="h-5 w-5 text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="space-y-1">
            <div className="text-sm font-medium text-rose-200">
              GitHub Authentication Error
            </div>
            <p className="text-xs text-slate-300 font-mono">{actionError}</p>
          </div>
        </div>
      )}

      {actionNotice && (
        <div className="bg-[#0F172A] border border-[#38BDF8]/40 rounded-xl p-4 flex items-start gap-3">
          <CheckCircle2 className="h-5 w-5 text-[#38BDF8] shrink-0 mt-0.5" aria-hidden="true" />
          <p className="text-xs text-slate-200 font-mono">{actionNotice}</p>
        </div>
      )}

      {/* Configuration Status Card when secrets are missing or reused */}
      {isConfigurationBlocked && status && (
        <div className="bg-[#0F172A] border border-amber-500/40 rounded-xl p-5 space-y-4">
          <div className="flex items-start gap-3">
            <KeyRound className="h-5 w-5 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1">
              <h3 className="font-display text-base font-semibold text-slate-100">
                GitHub App Server Configuration Required
              </h3>
              <p className="text-xs text-slate-400 leading-relaxed">
                {hasSecretReuseError
                  ? 'Security violation detected: GITHUB_TOKEN_SECRET must be strictly distinct from SESSION_SECRET.'
                  : 'Server-side GitHub App secrets are not configured yet. Set the required secrets in AI Studio Settings > Secrets and restart the server.'}
              </p>
            </div>
          </div>

          {status.missingConfigKeys.length > 0 && (
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3.5 space-y-2">
              <div className="text-xs font-medium text-slate-300">
                Missing Server Environment Variables:
              </div>
              <div className="flex flex-wrap gap-2">
                {status.missingConfigKeys.map((key) => (
                  <code
                    key={key}
                    className="px-2.5 py-1 rounded bg-[#0F172A] border border-amber-500/30 text-amber-300 text-xs font-mono"
                  >
                    {key}
                  </code>
                ))}
              </div>
            </div>
          )}

          <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3.5 space-y-2">
            <div className="text-xs font-medium text-slate-300">
              GitHub App User Authorization Callback URLs to Register:
            </div>
            <ul className="space-y-1.5">
              {callbackUrls.map((url) => (
                <li
                  key={url}
                  className="text-xs font-mono text-[#38BDF8] break-all flex items-center gap-2"
                >
                  <ExternalLink className="h-3 w-3 shrink-0 text-slate-500" aria-hidden="true" />
                  <span>{url}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {/* Authenticated Session Card OR Unauthenticated Ready State */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <h3 className="font-display text-base font-semibold text-slate-100">
              Session &amp; Identity
            </h3>
            <span
              data-testid="github-session-status-badge"
              className={`px-2.5 py-1 rounded text-xs font-mono ${
                statusBadgeTone === 'connected'
                  ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                  : statusBadgeTone === 'warning'
                  ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                  : statusBadgeTone === 'error'
                  ? 'bg-rose-500/15 text-rose-300 border border-rose-500/30'
                  : 'bg-[#0B0F19] text-slate-400 border border-[#1E293B]'
              }`}
            >
              {statusBadgeLabel}
            </span>
          </div>

          {isAuthenticated && status?.user ? (
            <div className="space-y-4">
              <div className="flex items-center gap-3.5 bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3.5">
                {status.user.avatarUrl ? (
                  <img
                    src={status.user.avatarUrl}
                    alt={`@${status.user.login}`}
                    className="h-10 w-10 rounded-full border border-[#1E293B]"
                  />
                ) : (
                  <div className="h-10 w-10 rounded-full bg-[#6366F1]/20 border border-[#6366F1]/40 flex items-center justify-center text-sm font-mono text-[#38BDF8]">
                    {status.user.login.slice(0, 2).toUpperCase()}
                  </div>
                )}
                <div className="min-w-0">
                  <div className="text-sm font-semibold text-slate-100 truncate">
                    {status.user.name || status.user.login}
                  </div>
                  <div className="text-xs font-mono text-[#38BDF8] truncate">
                    @{status.user.login}
                  </div>
                </div>
              </div>

              <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3">
                  <dt className="text-slate-400 mb-1">Active Session Transport</dt>
                  <dd className="font-mono text-slate-100">
                    {status.sessionTransport === 'http-only-cookie'
                      ? 'HttpOnly Secure Cookie'
                      : 'In-memory Opaque Session Fallback (Iframe 3P Cookies Blocked)'}
                  </dd>
                </div>
                <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3">
                  <dt className="text-slate-400 mb-1">Permission Boundary</dt>
                  <dd
                    className={`font-mono ${
                      hasBlockingInstallationIssue ? 'text-amber-300' : 'text-emerald-300'
                    }`}
                  >
                    {status.permissionModel}
                  </dd>
                </div>
              </dl>

              {status.installationSummary && (
                <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3 text-xs flex flex-wrap items-center justify-between gap-2">
                  <div className="text-slate-300 font-mono">
                    {status.installationSummary.installationCount > 0 ? (
                      <span>
                        Installed on{' '}
                        <span className="text-emerald-300">
                          {status.installationSummary.accounts.length > 0
                            ? status.installationSummary.accounts.join(', ')
                            : `${status.installationSummary.installationCount} account(s)`}
                        </span>
                      </span>
                    ) : (
                      <span className="text-amber-300">
                        Not installed on any accessible GitHub account
                      </span>
                    )}
                  </div>
                  <a
                    href={installationsManageUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[#38BDF8] hover:underline font-mono"
                  >
                    <span>Manage on GitHub</span>
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </a>
                </div>
              )}
            </div>
          ) : (
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-3">
              <div className="flex items-center gap-2 text-xs font-medium text-slate-200">
                <Lock className="h-3.5 w-3.5 text-[#6366F1]" aria-hidden="true" />
                <span>
                  {isSessionExpiredOrInvalid
                    ? 'GitHub session expired or invalid'
                    : 'No active GitHub session'}
                </span>
              </div>
              <p className="text-xs text-slate-400 leading-relaxed">
                {status?.authErrorMessage
                  ? status.authErrorMessage
                 : 'Tokens are never stored in browser localStorage or sessionStorage. Once authorized, PRism encrypts GitHub tokens server-side using AES-256-GCM (GITHUB_TOKEN_SECRET) and stores them in the configured database.'}
              </p>
              <div className="pt-1 flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  data-testid="github-session-connect-button"
                  onClick={() => void handleConnectGitHub()}
                  disabled={connectButtonDisabled}
                  className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-[#6366F1] hover:bg-[#5558E6] text-white text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
                >
                  <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{connectButtonLabel}</span>
                </button>
                {isConfigurationBlocked && (
                  <span className="text-[11px] font-mono text-amber-300">
                    Configure server GitHub App secrets first.
                  </span>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Iframe Cookie Security Diagnostics Card */}
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Cookie className="h-4 w-4 text-[#38BDF8]" aria-hidden="true" />
              <h3 className="font-display text-base font-semibold text-slate-100">
                Iframe Cookie Security Diagnostics
              </h3>
            </div>
            <button
              type="button"
              onClick={() => void handleRecheckCookies()}
              disabled={recheckingCookies}
              className="px-2.5 py-1 rounded border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-xs font-medium text-slate-200 transition-colors disabled:opacity-50"
            >
              {recheckingCookies ? 'Probing...' : 'Re-check Cookie Transport'}
            </button>
          </div>

          <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3.5 space-y-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400">Cookie Roundtrip Probe:</span>
              <span
                className={`font-mono font-medium ${
                  effectiveCookieSupported === null
                    ? 'text-slate-400'
                    : effectiveCookieSupported
                    ? 'text-emerald-300'
                    : 'text-amber-300'
                }`}
              >
                {effectiveCookieSupported === null
                  ? 'Pending...'
                  : effectiveCookieSupported
                  ? 'HttpOnly Cookie Supported'
                  : 'Blocked — Using Opaque In-Memory Fallback'}
              </span>
            </div>
            <p className="text-slate-400 leading-relaxed">
              Attributes enforced: <code className="text-slate-300">HttpOnly; Secure; SameSite=None; Partitioned</code>. When embedded inside an iframe where browsers block cross-site cookies, PRism automatically switches to a short-lived single-use handoff issuing an opaque HMAC-signed PRism session token held strictly in React memory.
            </p>
          </div>

          <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-3.5 space-y-1 text-xs">
            <div className="text-slate-400">Active Callback Endpoint:</div>
            <div className="font-mono text-[#38BDF8] break-all">{currentCallbackUrl}</div>
          </div>
        </div>
      </div>

      {/* Phase 2: Live GitHub Repository, Branch & Commit Browser */}
      <section
        aria-label="Live GitHub Repository Browser"
        className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-5"
      >
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[#1E293B] pb-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <FolderGit2 className="h-5 w-5 text-[#38BDF8]" aria-hidden="true" />
              <h3 className="font-display text-base font-semibold text-slate-100">
                Repositories, Branches &amp; Commits
              </h3>
              <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-[11px] font-mono text-emerald-300">
                LIVE GITHUB API · READ-ONLY
              </span>
            </div>
            <p className="text-xs text-slate-400">
              Fetched server-side from GitHub using your encrypted GitHub App user token. No simulated repositories or placeholder commits are ever shown.
            </p>
          </div>

          {isAuthenticated && (
            <div className="flex items-center gap-3 self-start sm:self-auto">
              {rateLimitInfo && rateLimitInfo.remaining !== null && (
                <span className="text-[11px] font-mono text-slate-400">
                  API quota left:{' '}
                  <span className="text-slate-200">{rateLimitInfo.remaining}</span>
                </span>
              )}
              <button
                type="button"
                onClick={() => void loadRepositories(repoPage, activeQuery)}
                disabled={reposLoading}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-xs font-medium text-slate-200 transition-colors disabled:opacity-50"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 text-[#38BDF8] ${reposLoading ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>Refresh Repos</span>
              </button>
            </div>
          )}
        </div>

        {!isAuthenticated ? (
          <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-6 text-center space-y-3">
            <div className="inline-flex h-10 w-10 items-center justify-center rounded-lg bg-[#6366F1]/15 border border-[#6366F1]/30 mx-auto">
              <Lock className="h-5 w-5 text-[#6366F1]" aria-hidden="true" />
            </div>
            <div className="space-y-1 max-w-md mx-auto">
              <h4 className="font-display text-sm font-semibold text-slate-100">
                {isSessionExpiredOrInvalid
                  ? 'Reconnect your GitHub App session to continue'
                  : 'Connect your GitHub App session to browse live repositories'}
              </h4>
              <p className="text-xs text-slate-400 leading-relaxed">
                {status?.authErrorMessage ||
                  'Your session is currently disconnected. Authenticate to list repositories accessible to your GitHub App installation, inspect branches, and browse commit history.'}
              </p>
            </div>
            <div>
              <button
                type="button"
                data-testid="github-panel-connect-button"
                onClick={() => void handleConnectGitHub()}
                disabled={connectButtonDisabled}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-[#5558E6] text-white text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{connectButtonLabel}</span>
              </button>
            </div>
            {isConfigurationBlocked && !isConfigured && (
              <p className="text-[11px] font-mono text-amber-300">
                Server GitHub App secrets must be configured before connecting.
              </p>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
            {/* Left column: Search + Repositories list + Pagination */}
            <div className="xl:col-span-5 space-y-4">
              <form onSubmit={handleRepoSearchSubmit} className="flex items-center gap-2">
                <div className="relative flex-1 min-w-0">
                  <Search
                    className="h-3.5 w-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder="Search repositories by name or description..."
                    aria-label="Search GitHub repositories"
                    className="w-full pl-8 pr-8 py-2 rounded-lg bg-[#0B0F19] border border-[#1E293B] text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#38BDF8]"
                  />
                  {searchInput && (
                    <button
                      type="button"
                      onClick={handleClearSearch}
                      aria-label="Clear repository search"
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  )}
                </div>
                <button
                  type="submit"
                  disabled={reposLoading}
                  className="px-3 py-2 rounded-lg bg-[#6366F1] hover:bg-[#5558E6] text-white text-xs font-medium transition-colors disabled:opacity-50 shrink-0"
                >
                  Search
                </button>
              </form>

              {activeQuery && (
                <div className="flex items-center justify-between gap-2 text-xs text-slate-400 bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2">
                  <span>
                    Filtering by{' '}
                    <code className="text-[#38BDF8] font-mono">"{activeQuery}"</code>
                    {repoPagination?.totalCount !== undefined &&
                      ` (${repoPagination.totalCount} matched)`}
                  </span>
                  <button
                    type="button"
                    onClick={handleClearSearch}
                    className="text-slate-300 hover:text-white underline"
                  >
                    Clear
                  </button>
                </div>
              )}

              {reposLoading ? (
                <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-6 flex items-center justify-center gap-2.5 text-xs text-slate-300">
                  <RefreshCw className="h-4 w-4 text-[#38BDF8] animate-spin" aria-hidden="true" />
                  <span>Loading accessible GitHub repositories...</span>
                </div>
              ) : reposError ? (
                <div className="bg-[#0B0F19] border border-rose-500/40 rounded-lg p-4 space-y-3">
                  <div className="flex items-start gap-2.5">
                    <AlertTriangle className="h-4 w-4 text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
                    <div className="space-y-1 min-w-0">
                      <div className="text-xs font-semibold text-rose-200">
                        {reposError.code === 'GITHUB_RATE_LIMITED'
                          ? 'GitHub API Rate Limit Reached'
                          : reposError.code === 'GITHUB_TOKEN_EXPIRED'
                          ? 'GitHub Session Expired'
                          : reposError.code === 'GITHUB_PERMISSION_DENIED'
                          ? 'GitHub App Installation or Permission Approval Required'
                          : 'Unable to Load Repositories'}
                      </div>
                      <p className="text-xs text-slate-300 font-mono break-words">
                        {reposError.message}
                      </p>
                      {reposError.rateLimitResetAt && (
                        <p className="text-[11px] text-amber-300 font-mono">
                          Resets at: {formatGitHubTimestamp(reposError.rateLimitResetAt)}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void loadRepositories(repoPage, activeQuery)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-xs font-medium text-rose-200 transition-colors"
                    >
                      <RefreshCw className="h-3 w-3" aria-hidden="true" />
                      <span>Retry</span>
                    </button>
                    {(reposError.code === 'GITHUB_PERMISSION_DENIED' ||
                      reposError.code === 'GITHUB_TOKEN_EXPIRED') && (
                      <>
                        <button
                          type="button"
                          onClick={() => void handleConnectGitHub()}
                          disabled={connecting}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-[#6366F1] hover:bg-[#5558E6] text-white text-xs font-medium transition-colors"
                        >
                          <GitBranch className="h-3 w-3" aria-hidden="true" />
                          <span>Reconnect GitHub</span>
                        </button>
                        {reposError.code === 'GITHUB_PERMISSION_DENIED' && (
                          <a
                            href={installationsManageUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded border border-[#1E293B] bg-[#0F172A] hover:bg-[#1E293B] text-xs text-[#38BDF8]"
                          >
                            <span>Check Installations</span>
                            <ExternalLink className="h-3 w-3" aria-hidden="true" />
                          </a>
                        )}
                      </>
                    )}
                  </div>
                </div>
              ) : repos.length === 0 ? (
                <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-6 text-center space-y-3">
                  <div className="text-xs font-medium text-slate-200">
                    {activeQuery
                      ? `No repositories matched "${activeQuery}".`
                      : isInstallationMissing
                      ? 'GitHub App is authorized, but not installed on any accessible account.'
                      : 'No repositories returned for this GitHub App session.'}
                  </div>
                  <p className="text-[11px] text-slate-400 leading-relaxed">
                    {activeQuery
                      ? 'Try a broader search term or clear the filter.'
                      : 'Install your GitHub App on your GitHub account or organization and grant repository access with Metadata (Read-only) and Contents (Read-only) approved.'}
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {activeQuery ? (
                      <button
                        type="button"
                        onClick={handleClearSearch}
                        className="px-3 py-1.5 rounded border border-[#1E293B] bg-[#0F172A] hover:bg-[#1E293B] text-xs text-slate-200"
                      >
                        Clear Search
                      </button>
                    ) : (
                      <>
                        <a
                          href={installationsManageUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-[#6366F1] hover:bg-[#5558E6] text-xs font-medium text-white"
                        >
                          <span>Install / Configure on GitHub</span>
                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </a>
                        <button
                          type="button"
                          onClick={() => void onRefreshStatus()}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-[#1E293B] bg-[#0F172A] hover:bg-[#1E293B] text-xs text-slate-200"
                        >
                          <RefreshCw className="h-3 w-3 text-[#38BDF8]" aria-hidden="true" />
                          <span>Refresh Status</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {repos.map((repoItem) => {
                    const isSelected = selectedRepo?.id === repoItem.id;
                    return (
                      <button
                        key={repoItem.id}
                        type="button"
                        onClick={() => handleSelectRepository(repoItem)}
                        aria-pressed={isSelected}
                        className={`w-full text-left rounded-lg border p-3.5 transition-colors space-y-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8] ${
                          isSelected
                            ? 'bg-[#6366F1]/12 border-[#6366F1]'
                            : 'bg-[#0B0F19] border-[#1E293B] hover:border-slate-600'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-sm font-semibold text-slate-100 truncate">
                              {repoItem.fullName}
                            </div>
                          </div>
                          <span
                            className={`px-2 py-0.5 rounded border text-[11px] font-mono capitalize shrink-0 ${formatVisibilityClass(
                              repoItem.visibility
                            )}`}
                          >
                            {repoItem.visibility}
                          </span>
                        </div>

                        <p className="text-xs text-slate-400 line-clamp-2">
                          {repoItem.description || 'No description provided'}
                        </p>

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-400 font-mono">
                          <span className="inline-flex items-center gap-1 text-[#38BDF8]">
                            <GitBranch className="h-3 w-3" aria-hidden="true" />
                            <span>{repoItem.defaultBranch}</span>
                          </span>
                          {repoItem.language && (
                            <span className="text-slate-300">{repoItem.language}</span>
                          )}
                          <span className="inline-flex items-center gap-1">
                            <Clock className="h-3 w-3" aria-hidden="true" />
                            <span>{formatGitHubTimestamp(repoItem.updatedAt)}</span>
                          </span>
                        </div>
                      </button>
                    );
                  })}

                  {repoPagination &&
                    (repoPagination.hasPrevPage || repoPagination.hasNextPage) && (
                      <div className="flex items-center justify-between pt-2 border-t border-[#1E293B] text-xs">
                        <button
                          type="button"
                          disabled={!repoPagination.hasPrevPage || reposLoading}
                          onClick={() =>
                            setRepoPage(repoPagination.prevPage ?? Math.max(1, repoPage - 1))
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-slate-200 disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Prev</span>
                        </button>
                        <span className="font-mono text-slate-400">
                          Page {repoPagination.page}
                          {repoPagination.lastPage ? ` of ${repoPagination.lastPage}` : ''}
                        </span>
                        <button
                          type="button"
                          disabled={!repoPagination.hasNextPage || reposLoading}
                          onClick={() =>
                            setRepoPage(repoPagination.nextPage ?? repoPage + 1)
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-slate-200 disabled:opacity-40 disabled:cursor-not-allowed"
                        >
                          <span>Next</span>
                          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    )}
                </div>
              )}
            </div>

            {/* Right column: Selected Repository Branches & Commits */}
            <div className="xl:col-span-7 space-y-4">
              {!selectedRepo ? (
                <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-8 text-center space-y-2">
                  <GitBranch className="h-6 w-6 text-[#6366F1] mx-auto" aria-hidden="true" />
                  <h4 className="font-display text-sm font-semibold text-slate-100">
                    Select a repository to inspect branches and commits
                  </h4>
                  <p className="text-xs text-slate-400 max-w-md mx-auto">
                    Click any repository on the left to load its live Git branches and latest commits on the selected branch.
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {/* Selected Repo & Branch Controls */}
                  <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h4 className="font-display text-base font-semibold text-slate-100 break-all">
                            {selectedRepo.fullName}
                          </h4>
                          <span
                            className={`px-2 py-0.5 rounded border text-[11px] font-mono capitalize ${formatVisibilityClass(
                              selectedRepo.visibility
                            )}`}
                          >
                            {selectedRepo.visibility}
                          </span>
                        </div>
                        <p className="text-xs text-slate-400">
                          {selectedRepo.description || 'No description provided'}
                        </p>
                      </div>
                      <a
                        href={selectedRepo.htmlUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-[#1E293B] bg-[#0F172A] hover:bg-[#1E293B] text-xs text-[#38BDF8] shrink-0"
                      >
                        <span>View on GitHub</span>
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                      </a>
                    </div>

                    {/* Branch selector row */}
                    <div className="pt-3 border-t border-[#1E293B] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-center gap-2 flex-1 min-w-0">
                        <label
                          htmlFor="prism-github-branch-select"
                          className="text-xs font-medium text-slate-300 shrink-0 inline-flex items-center gap-1.5"
                        >
                          <GitBranch className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
                          <span>Branch:</span>
                        </label>
                        {branchesLoading ? (
                          <span className="text-xs text-slate-400 font-mono">
                            Loading branches...
                          </span>
                        ) : branches.length > 0 ? (
                          <select
                            id="prism-github-branch-select"
                            value={selectedBranch}
                            onChange={(e) => handleSelectBranch(e.target.value)}
                            className="flex-1 min-w-0 max-w-xs px-2.5 py-1.5 rounded-lg bg-[#0F172A] border border-[#1E293B] text-xs font-mono text-slate-100 focus:outline-none focus:border-[#38BDF8]"
                          >
                            {branches.map((branchItem) => (
                              <option key={branchItem.name} value={branchItem.name}>
                                {branchItem.name}
                                {branchItem.name === selectedRepo.defaultBranch
                                  ? ' (default)'
                                  : ''}
                                {branchItem.isProtected ? ' [protected]' : ''}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <span className="text-xs text-slate-400 font-mono">
                            No branches loaded
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        {branchPagination &&
                          (branchPagination.hasPrevPage || branchPagination.hasNextPage) && (
                            <div className="flex items-center gap-1 text-[11px] font-mono">
                              <button
                                type="button"
                                disabled={!branchPagination.hasPrevPage || branchesLoading}
                                onClick={() => {
                                  const next =
                                    branchPagination.prevPage ?? Math.max(1, branchPage - 1);
                                  setBranchPage(next);
                                  void loadBranchesForRepo(selectedRepo, next, selectedBranch);
                                }}
                                className="px-2 py-1 rounded border border-[#1E293B] bg-[#0F172A] text-slate-300 disabled:opacity-40"
                              >
                                Prev Branches
                              </button>
                              <button
                                type="button"
                                disabled={!branchPagination.hasNextPage || branchesLoading}
                                onClick={() => {
                                  const next = branchPagination.nextPage ?? branchPage + 1;
                                  setBranchPage(next);
                                  void loadBranchesForRepo(selectedRepo, next, selectedBranch);
                                }}
                                className="px-2 py-1 rounded border border-[#1E293B] bg-[#0F172A] text-slate-300 disabled:opacity-40"
                              >
                                More Branches
                              </button>
                            </div>
                          )}

                        <button
                          type="button"
                          disabled={branchesLoading}
                          onClick={() =>
                            void loadBranchesForRepo(selectedRepo, branchPage, selectedBranch)
                          }
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-[#1E293B] bg-[#0F172A] hover:bg-[#1E293B] text-xs text-slate-200 disabled:opacity-50"
                        >
                          <RefreshCw
                            className={`h-3 w-3 text-[#38BDF8] ${
                              branchesLoading ? 'animate-spin' : ''
                            }`}
                            aria-hidden="true"
                          />
                          <span>Refresh Branches</span>
                        </button>
                      </div>
                    </div>

                    {branchesError && (
                      <div className="border border-rose-500/40 bg-rose-500/10 rounded-lg p-3 flex items-center justify-between gap-3">
                        <span className="text-xs font-mono text-rose-200">
                          {branchesError.message}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            void loadBranchesForRepo(selectedRepo, branchPage, selectedBranch)
                          }
                          className="px-2.5 py-1 rounded border border-rose-500/40 text-xs text-rose-200 hover:bg-rose-500/20 shrink-0"
                        >
                          Retry
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Commits Panel */}
                  <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1E293B] pb-3">
                      <div className="flex items-center gap-2 min-w-0">
                        <GitCommitHorizontal
                          className="h-4 w-4 text-[#6366F1] shrink-0"
                          aria-hidden="true"
                        />
                        <h5 className="font-display text-sm font-semibold text-slate-100 truncate">
                          Latest Commits on{' '}
                          <code className="font-mono text-[#38BDF8]">
                            {selectedBranch || selectedRepo.defaultBranch}
                          </code>
                        </h5>
                      </div>

                      <button
                        type="button"
                        disabled={commitsLoading || !selectedBranch}
                        onClick={() =>
                          void loadCommitsForBranch(selectedRepo, selectedBranch, commitPage)
                        }
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-[#1E293B] bg-[#0F172A] hover:bg-[#1E293B] text-xs text-slate-200 disabled:opacity-50"
                      >
                        <RefreshCw
                          className={`h-3 w-3 text-[#38BDF8] ${
                            commitsLoading ? 'animate-spin' : ''
                          }`}
                          aria-hidden="true"
                        />
                        <span>Refresh Commits</span>
                      </button>
                    </div>

                    {commitsLoading ? (
                      <div className="py-6 flex items-center justify-center gap-2.5 text-xs text-slate-300">
                        <RefreshCw
                          className="h-4 w-4 text-[#38BDF8] animate-spin"
                          aria-hidden="true"
                        />
                        <span>Loading commits for {selectedBranch}...</span>
                      </div>
                    ) : commitsError ? (
                      <div className="border border-rose-500/40 bg-rose-500/10 rounded-lg p-4 space-y-2.5">
                        <div className="text-xs font-semibold text-rose-200">
                          Unable to Load Commits
                        </div>
                        <p className="text-xs font-mono text-slate-200">
                          {commitsError.message}
                        </p>
                        <button
                          type="button"
                          onClick={() =>
                            void loadCommitsForBranch(selectedRepo, selectedBranch, commitPage)
                          }
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-xs font-medium text-rose-200"
                        >
                          <RefreshCw className="h-3 w-3" aria-hidden="true" />
                          <span>Retry</span>
                        </button>
                      </div>
                    ) : commits.length === 0 ? (
                      <div className="py-6 text-center text-xs text-slate-400">
                        No commits found on branch{' '}
                        <code className="font-mono text-slate-200">{selectedBranch}</code>.
                      </div>
                    ) : (
                      <div className="divide-y divide-[#1E293B]">
                        {commits.map((commit) => {
                          const isPinned = selectedCommit?.sha === commit.sha;
                          return (
                            <div
                              key={commit.sha}
                              onClick={() => handleSelectCommit(commit)}
                              role="button"
                              tabIndex={0}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  handleSelectCommit(commit);
                                }
                              }}
                              aria-pressed={isPinned}
                              className={`py-3 px-2.5 first:pt-2 last:pb-2 rounded-lg transition-colors cursor-pointer flex flex-col sm:flex-row sm:items-start justify-between gap-2.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8] ${
                                isPinned
                                  ? 'bg-[#6366F1]/12 border border-[#6366F1]/50 my-1'
                                  : 'hover:bg-[#0F172A]'
                              }`}
                            >
                              <div className="space-y-1 min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-sm font-medium text-slate-100 break-words">
                                    {commit.headline}
                                  </span>
                                  {isPinned && (
                                    <span className="px-1.5 py-0.5 rounded bg-[#6366F1]/25 border border-[#6366F1]/50 text-[10px] font-mono text-[#38BDF8]">
                                      PINNED FOR TREE
                                    </span>
                                  )}
                                </div>
                                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-400">
                                  <span className="inline-flex items-center gap-1 text-slate-300">
                                    <User className="h-3 w-3 text-slate-500" aria-hidden="true" />
                                    <span>{commit.authorName}</span>
                                    {commit.authorLogin && (
                                      <span className="font-mono text-slate-400">
                                        (@{commit.authorLogin})
                                      </span>
                                    )}
                                  </span>
                                  <span className="inline-flex items-center gap-1 font-mono">
                                    <Clock className="h-3 w-3 text-slate-500" aria-hidden="true" />
                                    <span>{formatGitHubTimestamp(commit.date)}</span>
                                  </span>
                                </div>
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                <a
                                  href={commit.htmlUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  onClick={(e) => e.stopPropagation()}
                                  title={commit.sha}
                                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded border border-[#1E293B] bg-[#0F172A] hover:border-[#38BDF8] text-xs font-mono text-[#38BDF8] transition-colors"
                                >
                                  <span>{commit.shortSha}</span>
                                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                                </a>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {commitPagination &&
                      (commitPagination.hasPrevPage || commitPagination.hasNextPage) && (
                        <div className="flex items-center justify-between pt-3 border-t border-[#1E293B] text-xs">
                          <button
                            type="button"
                            disabled={!commitPagination.hasPrevPage || commitsLoading}
                            onClick={() => {
                              const next =
                                commitPagination.prevPage ?? Math.max(1, commitPage - 1);
                              setCommitPage(next);
                              void loadCommitsForBranch(selectedRepo, selectedBranch, next);
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[#1E293B] bg-[#0F172A] hover:bg-[#1E293B] text-slate-200 disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Prev</span>
                          </button>
                          <span className="font-mono text-slate-400">
                            Page {commitPagination.page}
                            {commitPagination.lastPage
                              ? ` of ${commitPagination.lastPage}`
                              : ''}
                          </span>
                          <button
                            type="button"
                            disabled={!commitPagination.hasNextPage || commitsLoading}
                            onClick={() => {
                              const next = commitPagination.nextPage ?? commitPage + 1;
                              setCommitPage(next);
                              void loadCommitsForBranch(selectedRepo, selectedBranch, next);
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-[#1E293B] bg-[#0F172A] hover:bg-[#1E293B] text-slate-200 disabled:opacity-40 disabled:cursor-not-allowed"
                          >
                            <span>Next</span>
                            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      )}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Phase 3: Commit-Pinned Repository File Tree, Read-Only Source Viewer & AST Analysis */}
      {isAuthenticated && selectedRepo && (
        <section
          aria-label="GitHub File Explorer and AST Analysis"
          data-testid="github-file-explorer-section"
          className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-5"
        >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[#1E293B] pb-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2.5">
                <Code2 className="h-5 w-5 text-[#38BDF8]" aria-hidden="true" />
                <h3 className="font-display text-base font-semibold text-slate-100">
                  Repository File Explorer &amp; Python AST Analysis
                </h3>
                {selectedCommit && (
                  <span
                    data-testid="pinned-commit-badge"
                    className="px-2 py-0.5 rounded bg-[#6366F1]/15 border border-[#6366F1]/40 text-[11px] font-mono text-[#38BDF8]"
                  >
                    COMMIT PINNED · {selectedCommit.shortSha}
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400">
                Sources are fetched read-only by immutable commit SHA (<code className="text-slate-300">ref={selectedCommit?.shortSha || '...'}</code>) with a 200 KB file size limit and never executed.
              </p>
            </div>

            {selectedCommit && (
              <button
                type="button"
                disabled={treeLoading}
                onClick={() => void loadTreeForCommit(selectedRepo, selectedCommit.sha)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-xs font-medium text-slate-200 transition-colors disabled:opacity-50 self-start sm:self-auto"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 text-[#38BDF8] ${treeLoading ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>Refresh Tree</span>
              </button>
            )}
          </div>

          {!selectedCommit ? (
            <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-6 text-center text-xs text-slate-400">
              {commitsLoading
                ? 'Waiting for branch commits to pin an immutable commit SHA...'
                : 'Select a commit above to browse files cleanly at that immutable revision.'}
            </div>
          ) : (
            <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
              {/* Left 5 cols: Folder & File Tree Browser */}
              <div className="xl:col-span-5 bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-3">
                {/* Search + Python-only toggle */}
                <div className="flex flex-col sm:flex-row gap-2">
                  <div className="relative flex-1 min-w-0">
                    <Search
                      className="h-3.5 w-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                      aria-hidden="true"
                    />
                    <input
                      type="text"
                      value={treeFilterInput}
                      onChange={(e) => setTreeFilterInput(e.target.value)}
                      placeholder="Filter files in commit..."
                      aria-label="Filter repository files"
                      className="w-full pl-8 pr-7 py-1.5 rounded-lg bg-[#0F172A] border border-[#1E293B] text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-[#38BDF8]"
                    />
                    {treeFilterInput && (
                      <button
                        type="button"
                        onClick={() => setTreeFilterInput('')}
                        aria-label="Clear file filter"
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-200"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => setPythonOnlyFilter((v) => !v)}
                    aria-pressed={pythonOnlyFilter}
                    className={`px-2.5 py-1.5 rounded-lg border text-xs font-mono transition-colors shrink-0 ${
                      pythonOnlyFilter
                        ? 'bg-[#6366F1]/20 border-[#6366F1] text-[#38BDF8]'
                        : 'bg-[#0F172A] border-[#1E293B] text-slate-300 hover:border-slate-600'
                    }`}
                  >
                    Python Only ({pythonFilesTotal})
                  </button>
                </div>

                {/* Folder Breadcrumbs */}
                {!treeFilterInput.trim() && (
                  <div className="flex flex-wrap items-center gap-1 text-xs font-mono bg-[#0F172A] border border-[#1E293B] rounded px-2.5 py-1.5">
                    <button
                      type="button"
                      onClick={() => setCurrentFolderPath('')}
                      className={`hover:text-[#38BDF8] ${
                        currentFolderPath === '' ? 'text-[#38BDF8] font-semibold' : 'text-slate-400'
                      }`}
                    >
                      root
                    </button>
                    {currentFolderPath
                      .split('/')
                      .filter(Boolean)
                      .map((segment, idx, arr) => {
                        const targetPath = arr.slice(0, idx + 1).join('/');
                        const isLast = idx === arr.length - 1;
                        return (
                          <React.Fragment key={targetPath}>
                            <span className="text-slate-600">/</span>
                            <button
                              type="button"
                              onClick={() => setCurrentFolderPath(targetPath)}
                              className={`hover:text-[#38BDF8] truncate max-w-[140px] ${
                                isLast ? 'text-[#38BDF8] font-semibold' : 'text-slate-300'
                              }`}
                            >
                              {segment}
                            </button>
                          </React.Fragment>
                        );
                      })}
                  </div>
                )}

                {treeTruncated && (
                  <div className="rounded border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200 leading-relaxed">
                    GitHub returned a truncated recursive tree for this large commit. Open any folder to lazily inspect deeper entries.
                  </div>
                )}

                {treeLoading ? (
                  <div className="py-8 flex items-center justify-center gap-2 text-xs text-slate-300">
                    <RefreshCw className="h-4 w-4 text-[#38BDF8] animate-spin" aria-hidden="true" />
                    <span>Loading tree at commit {selectedCommit.shortSha}...</span>
                  </div>
                ) : treeError ? (
                  <div className="border border-rose-500/40 bg-rose-500/10 rounded-lg p-4 space-y-2.5">
                    <div className="text-xs font-semibold text-rose-200">
                      Unable to Load File Tree
                    </div>
                    <p className="text-xs font-mono text-slate-200 break-words">
                      {treeError.message}
                    </p>
                    {treeError.rateLimitResetAt && (
                      <p className="text-[11px] font-mono text-amber-300">
                        Resets at: {formatGitHubTimestamp(treeError.rateLimitResetAt)}
                      </p>
                    )}
                    <button
                      type="button"
                      onClick={() => void loadTreeForCommit(selectedRepo, selectedCommit.sha)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-xs font-medium text-rose-200"
                    >
                      <RefreshCw className="h-3 w-3" aria-hidden="true" />
                      <span>Retry</span>
                    </button>
                  </div>
                ) : visibleTreeEntries.length === 0 ? (
                  <div className="py-8 text-center space-y-2 text-xs text-slate-400">
                    <p>
                      {treeFilterInput.trim()
                        ? `No files matched "${treeFilterInput.trim()}".`
                        : pythonOnlyFilter
                        ? 'No Python (.py) files found in this location.'
                        : 'This folder is empty at this commit.'}
                    </p>
                    {(pythonOnlyFilter || treeFilterInput.trim()) && (
                      <button
                        type="button"
                        onClick={() => {
                          setPythonOnlyFilter(false);
                          setTreeFilterInput('');
                        }}
                        className="px-2.5 py-1 rounded border border-[#1E293B] bg-[#0F172A] text-slate-200 hover:bg-[#1E293B]"
                      >
                        Show All Files
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="max-h-[460px] overflow-y-auto divide-y divide-[#1E293B] pr-1">
                    {!treeFilterInput.trim() && currentFolderPath && (
                      <button
                        type="button"
                        onClick={() => {
                          const lastSlash = currentFolderPath.lastIndexOf('/');
                          setCurrentFolderPath(
                            lastSlash >= 0 ? currentFolderPath.slice(0, lastSlash) : ''
                          );
                        }}
                        className="w-full text-left py-2 px-2 flex items-center gap-2 text-xs font-mono text-slate-400 hover:text-slate-100 hover:bg-[#0F172A] rounded"
                      >
                        <FolderOpen className="h-3.5 w-3.5 text-[#38BDF8] shrink-0" aria-hidden="true" />
                        <span>.. (Up one folder)</span>
                      </button>
                    )}

                    {visibleTreeEntries.map((entry) => {
                      const isFolder = entry.type === 'tree';
                      const isSelected = selectedFileEntry?.path === entry.path;
                      const displayLabel = treeFilterInput.trim() ? entry.path : entry.name;

                      return (
                        <button
                          key={entry.path}
                          type="button"
                          onClick={() => {
                            if (isFolder) {
                              setTreeFilterInput('');
                              void handleLoadLazySubtree(entry);
                            } else {
                              void loadFileSourceForEntry(
                                selectedRepo,
                                selectedCommit.sha,
                                selectedBranch,
                                entry
                              );
                            }
                          }}
                          data-testid={`tree-entry-${entry.path}`}
                          className={`w-full text-left py-2 px-2.5 flex items-center justify-between gap-2 rounded transition-colors ${
                            isSelected
                              ? 'bg-[#6366F1]/18 border border-[#6366F1]/60'
                              : 'hover:bg-[#0F172A]'
                          }`}
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            {isFolder ? (
                              <Folder
                                className="h-4 w-4 text-[#38BDF8] shrink-0"
                                aria-hidden="true"
                              />
                            ) : entry.isSupportedPython ? (
                              <FileCode2
                                className="h-4 w-4 text-emerald-400 shrink-0"
                                aria-hidden="true"
                              />
                            ) : (
                              <FileText
                                className="h-4 w-4 text-slate-500 shrink-0"
                                aria-hidden="true"
                              />
                            )}
                            <span
                              className={`text-xs font-mono truncate ${
                                isFolder
                                  ? 'text-slate-100 font-medium'
                                  : entry.isSupportedPython
                                  ? 'text-slate-100'
                                  : 'text-slate-400'
                              }`}
                              title={entry.path}
                            >
                              {displayLabel}
                            </span>
                          </div>

                          <div className="flex items-center gap-1.5 shrink-0">
                            {!isFolder && entry.size !== null && (
                              <span className="text-[10px] font-mono text-slate-500">
                                {formatByteSize(entry.size)}
                              </span>
                            )}
                            {!isFolder && (
                              <span
                                className={`px-1.5 py-0.5 rounded border text-[10px] font-mono ${
                                  entry.isSupportedPython
                                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                                    : 'bg-[#0F172A] text-slate-400 border-[#1E293B]'
                                }`}
                              >
                                {entry.isSupportedPython
                                  ? 'Python · AST Ready'
                                  : `${entry.languageLabel} · Unsupported`}
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Right 7 cols: Read-Only Source Viewer + AST Findings */}
              <div className="xl:col-span-7 space-y-4">
                {!selectedFileEntry ? (
                  <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-8 text-center space-y-2">
                    <FileCode2 className="h-6 w-6 text-[#6366F1] mx-auto" aria-hidden="true" />
                    <h4 className="font-display text-sm font-semibold text-slate-100">
                      Select a Python (.py) file from the file tree
                    </h4>
                    <p className="text-xs text-slate-400 max-w-md mx-auto">
                      PRism will fetch its exact immutable source from commit{' '}
                      <code className="font-mono text-[#38BDF8]">{selectedCommit.shortSha}</code>, display it read-only with line numbers, and let you run the deterministic Python 3.11 AST analyzer.
                    </p>
                  </div>
                ) : !selectedFileEntry.isSupportedPython ? (
                  <div
                    data-testid="unsupported-file-banner"
                    className="bg-[#0B0F19] border border-amber-500/40 rounded-lg p-6 space-y-3"
                  >
                    <div className="flex items-start gap-3">
                      <AlertTriangle
                        className="h-5 w-5 text-amber-400 shrink-0 mt-0.5"
                        aria-hidden="true"
                      />
                      <div className="space-y-1.5 min-w-0">
                        <div className="text-sm font-semibold text-amber-200">
                          {selectedFileEntry.languageLabel} File Not Supported for AST Analysis
                        </div>
                        <div className="text-xs font-mono text-slate-300 break-all">
                          {selectedFileEntry.path}
                        </div>
                        <p className="text-xs text-slate-400 leading-relaxed">
                          PRism&apos;s deterministic AST analyzer supports <strong className="text-slate-200">Python (.py)</strong> source files first. Binary assets and {selectedFileEntry.languageLabel} files cannot be parsed or executed by the Python 3.11 AST engine. Select a <code className="text-[#38BDF8]">.py</code> file in the repository tree to inspect and analyze it.
                        </p>
                      </div>
                    </div>
                  </div>
                ) : fileSourceLoading ? (
                  <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-8 flex items-center justify-center gap-2.5 text-xs text-slate-300">
                    <RefreshCw className="h-4 w-4 text-[#38BDF8] animate-spin" aria-hidden="true" />
                    <span>
                      Fetching read-only source for{' '}
                      <code className="font-mono text-[#38BDF8]">{selectedFileEntry.path}</code> at{' '}
                      <code className="font-mono">{selectedCommit.shortSha}</code>...
                    </span>
                  </div>
                ) : fileSourceError ? (
                  <div
                    data-testid="github-file-error-banner"
                    className="bg-[#0B0F19] border border-rose-500/40 rounded-lg p-5 space-y-3"
                  >
                    <div className="flex items-start gap-2.5">
                      <ShieldAlert className="h-5 w-5 text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
                      <div className="space-y-1 min-w-0">
                        <div className="text-sm font-semibold text-rose-200">
                          {fileSourceError.code === 'FILE_TOO_LARGE'
                            ? 'File Exceeds 200 KB Safety Limit'
                            : fileSourceError.code === 'BINARY_FILE_UNSUPPORTED'
                            ? 'Binary or Non-UTF-8 File Blocked'
                            : fileSourceError.code === 'GITHUB_RATE_LIMITED'
                            ? 'GitHub API Rate Limit Exceeded'
                            : 'Unable to Fetch File Source'}
                        </div>
                        <p className="text-xs font-mono text-slate-200 break-words">
                          {fileSourceError.message}
                        </p>
                        {fileSourceError.rateLimitResetAt && (
                          <p className="text-[11px] font-mono text-amber-300">
                            Resets at: {formatGitHubTimestamp(fileSourceError.rateLimitResetAt)}
                          </p>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        void loadFileSourceForEntry(
                          selectedRepo,
                          selectedCommit.sha,
                          selectedBranch,
                          selectedFileEntry
                        )
                      }
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded border border-rose-500/40 bg-rose-500/10 hover:bg-rose-500/20 text-xs font-medium text-rose-200"
                    >
                      <RefreshCw className="h-3 w-3" aria-hidden="true" />
                      <span>Retry</span>
                    </button>
                  </div>
                ) : fileSource ? (
                  <div className="space-y-4">
                    {/* File Metadata & Analyze Action Bar */}
                    <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-3">
                      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              data-testid="github-loaded-file-path"
                              className="text-sm font-mono font-semibold text-slate-100 break-all"
                            >
                              {fileSource.path}
                            </span>
                            <a
                              href={fileSource.htmlUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-[#38BDF8] hover:text-sky-300"
                              title="View pinned blob on GitHub"
                            >
                              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                            </a>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-mono text-slate-400">
                            <span>commit: {fileSource.commitSha.slice(0, 7)}</span>
                            <span>blob: {fileSource.sha.slice(0, 7)}</span>
                            <span>{formatByteSize(fileSource.size)}</span>
                            <span>{fileSource.linesCount} lines</span>
                            <span className="text-emerald-300">Read-Only</span>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <span className="px-2 py-1 rounded bg-[#0F172A] border border-[#1E293B] text-[11px] font-mono text-slate-300">
                            {enabledRuleIds.length}/{rules.length} rules active
                          </span>
                          <button
                            type="button"
                            data-testid="github-analyze-file-btn"
                            disabled={analyzingFile || !fileSource.content.trim()}
                            onClick={() => void handleAnalyzeSelectedFile()}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#6366F1] hover:bg-[#5558E6] text-white text-xs font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
                          >
                            {analyzingFile ? (
                              <RefreshCw className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                            ) : (
                              <Play className="h-3.5 w-3.5" aria-hidden="true" />
                            )}
                            <span>{analyzingFile ? 'Analyzing AST...' : 'Analyze File'}</span>
                          </button>
                        </div>
                      </div>

                      {!fileSource.content.trim() && (
                        <div className="text-xs font-mono text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded px-3 py-2">
                          This Python file is empty (0 statements) and cannot be analyzed.
                        </div>
                      )}

                      {analyzeError && (
                        <div className="border border-rose-500/40 bg-rose-500/10 rounded-lg p-3 space-y-2">
                          <div className="text-xs font-semibold text-rose-200">
                            {analyzeError.code === 'SYNTAX_ERROR'
                              ? `Python Syntax Error${analyzeError.line ? ` (Line ${analyzeError.line})` : ''}`
                              : 'AST Analysis Failed'}
                          </div>
                          <p className="text-xs font-mono text-slate-200 break-words">
                            {analyzeError.message}
                          </p>
                        </div>
                      )}
                    </div>

                    {/* Line-Numbered Read-Only Source Viewer */}
                    <div
                      data-testid="github-source-viewer"
                      className="bg-[#0B0F19] border border-[#1E293B] rounded-lg overflow-hidden"
                    >
                      <div className="px-3.5 py-2 bg-[#0F172A] border-b border-[#1E293B] flex items-center justify-between text-[11px] font-mono text-slate-400">
                        <span>{fileSource.fileName} · Read-Only Source Preview</span>
                        <span>UTF-8 · Deterministic AST Input</span>
                      </div>
                      <div className="max-h-[380px] overflow-auto font-mono text-xs leading-5">
                        {sourceLines.map((lineText, idx) => {
                          const lineNum = idx + 1;
                          const lineFindings = findingsByLine.get(lineNum) || [];
                          const isHighlighted = highlightedLine === lineNum;
                          const hasCritical = lineFindings.some((f) => f.severity === 'critical');
                          const hasFinding = lineFindings.length > 0;

                          return (
                            <div
                              key={lineNum}
                              ref={(el) => {
                                sourceLineRefs.current[lineNum] = el;
                              }}
                              className={`flex items-stretch px-2 ${
                                isHighlighted
                                  ? 'bg-[#38BDF8]/15 ring-1 ring-inset ring-[#38BDF8]'
                                  : hasCritical
                                  ? 'bg-rose-500/10'
                                  : hasFinding
                                  ? 'bg-amber-500/8'
                                  : ''
                              }`}
                            >
                              <span
                                className={`w-11 pr-3 text-right select-none shrink-0 ${
                                  hasFinding ? 'text-[#38BDF8] font-semibold' : 'text-slate-600'
                                }`}
                              >
                                {lineNum}
                              </span>
                              <pre className="flex-1 whitespace-pre text-slate-200 overflow-x-visible">
                                {lineText || ' '}
                              </pre>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Inline AST Analysis Summary & Persisted Findings */}
                    {githubAnalysisRun && (
                      <div
                        data-testid="github-analysis-summary"
                        className="bg-[#0B0F19] border border-[#6366F1]/50 rounded-lg p-4 space-y-4"
                      >
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[#1E293B] pb-3">
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <CheckCircle2
                                className="h-4 w-4 text-emerald-400 shrink-0"
                                aria-hidden="true"
                              />
                              <span className="text-sm font-semibold text-slate-100">
                                Analysis Complete · Score {githubAnalysisRun.qualityScore}/100
                              </span>
                              <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-[10px] font-mono text-emerald-300">
                               SAVED TO PERSISTENT HISTORY
                              </span>
                            </div>
                            <p className="text-[11px] font-mono text-slate-400">
                              ID: {githubAnalysisRun.id} · {githubAnalysisRun.findings.length}{' '}
                              finding{githubAnalysisRun.findings.length === 1 ? '' : 's'} · Gate:{' '}
                              <span className="text-slate-200 uppercase">
                                {githubAnalysisRun.status}
                              </span>
                            </p>
                          </div>

                          <button
                            type="button"
                            data-testid="github-open-results-btn"
                            onClick={onOpenAnalysisResults}
                            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-[#6366F1] hover:bg-[#5558E6] text-white text-xs font-medium transition-colors shrink-0"
                          >
                            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Open in Analysis Results &amp; AI Explanations</span>
                          </button>
                        </div>

                        {githubAnalysisRun.findings.length === 0 ? (
                          <div className="text-xs text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded px-3 py-2.5">
                            Zero AST findings triggered under your currently enabled Rule Engine configuration.
                          </div>
                        ) : (
                          <div className="space-y-2 max-h-[280px] overflow-y-auto pr-1">
                            {githubAnalysisRun.findings.map((finding) => (
                              <button
                                key={finding.id}
                                type="button"
                                onClick={() => handleJumpToSourceLine(finding.line)}
                                className="w-full text-left bg-[#0F172A] hover:bg-[#1E293B]/70 border border-[#1E293B] rounded-lg p-3 space-y-1 transition-colors"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span
                                      className={`px-1.5 py-0.5 rounded border text-[10px] font-mono uppercase ${getSeverityBadgeClasses(
                                        finding.severity
                                      )}`}
                                    >
                                      {finding.severity}
                                    </span>
                                    <span className="text-xs font-mono text-[#38BDF8]">
                                      {finding.ruleId}
                                    </span>
                                    <span className="text-xs font-semibold text-slate-100 truncate">
                                      {finding.title}
                                    </span>
                                  </div>
                                  <span className="text-[11px] font-mono text-slate-400 shrink-0">
                                    {fileSource.path}:{finding.line}:{finding.column}
                                  </span>
                                </div>
                                <p className="text-xs text-slate-400 leading-relaxed">
                                  {finding.description}
                                </p>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Phase 4.4: Pull Request Selection, Changed Files, Diff Inspector & Commit-Pinned PR AST Analysis */}
      {isAuthenticated && selectedRepo && (
        <PullRequestReviewSection
          selectedRepo={selectedRepo}
          fallbackSessionToken={fallbackSessionToken}
          rules={rules}
          enabledRuleIds={enabledRuleIds}
          savedReviews={savedReviews}
          onRateLimitUpdate={setRateLimitInfo}
          onSessionInvalid={handlePrSessionInvalid}
          onBatchAnalysisComplete={handlePrBatchAnalysisComplete}
          onOpenPrFileResults={handlePrOpenFileResults}
          onOpenInEditor={handlePrOpenInEditor}
          onOpenSavedReview={onOpenSavedReview}
        />
      )}

      {/* Read-Only Scope Notice */}
      <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4 flex items-start gap-3">
        <GitBranch className="h-4 w-4 text-[#6366F1] shrink-0 mt-0.5" aria-hidden="true" />
        <p className="text-xs text-slate-400 leading-relaxed">
          <strong className="text-slate-200">Strict Read-Only Boundary:</strong> PRism supports read-only GitHub App repository browsing, commit-pinned file inspection, pull request diff review, deterministic Python 3.11 AST analysis, base-vs-head differential comparison, Gemini explanations and persistent review history—with zero write permissions, inline PR comments, commits, approvals, or auto-merge actions.
        </p>
      </div>
    </div>
  );
};
