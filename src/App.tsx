import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AiReviewExplanationState,
  AnalysisRun,
  CodeLanguage,
  GitHubAuthStatus,
  MergeQueueEntry,
  NavSectionId,
  OrgSettings,
  RuleDefinition,
  SavedReviewSummary,
  Severity,
} from './types';
import {
  CODE_PRESETS,
  INITIAL_HISTORY,
  INITIAL_MERGE_QUEUE,
  INITIAL_ORG_SETTINGS,
  INITIAL_RULES,
} from './data/demoData';
import {
  AnalyzeCodeResult,
  BackendHealth,
  explainFindingsWithGemini,
  fetchBackendHealth,
  fetchGitHubAuthStatus,
  fetchReviewHistory,
  fetchSavedReview,
  logoutGitHubSession,
  probeGitHubCookies,
} from './services/prismApi';
import {
  EditorFocusTarget,
  resolveCodeReviewNavigation,
} from './utils/findingsFilter';
import { toSavedReviewSummary } from './utils/reviewComparison';
import { Sidebar } from './components/Sidebar';
import { TopBar } from './components/TopBar';
import { DashboardView } from './components/views/DashboardView';
import { OrganizationInsightsView } from './components/views/OrganizationInsightsView';
import { CodeReviewView } from './components/views/CodeReviewView';
import { AnalysisResultsView } from './components/views/AnalysisResultsView';
import { ReviewHistoryView } from './components/views/ReviewHistoryView';
import { RuleEngineView } from './components/views/RuleEngineView';
import { GitHubIntegrationView } from './components/views/GitHubIntegrationView';
import { MergeQueueView } from './components/views/MergeQueueView';
import { ApiWebhooksView } from './components/views/ApiWebhooksView';
import { OrganizationSettingsView } from './components/views/OrganizationSettingsView';

export function App() {
  const [activeSection, setActiveSection] = useState<NavSectionId>('dashboard');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [backendHealth, setBackendHealth] = useState<BackendHealth>({
    status: 'ok',
    engine: 'Python 3.11 AST Engine',
    fastapiRunning: false,
    mode: 'python3-subprocess-bridge',
  });

  useEffect(() => {
    fetchBackendHealth().then(setBackendHealth);
  }, []);

    // Shared Rule Engine state
  const savedRuleSettings = (() => {
    try {
      const saved = localStorage.getItem('prism-rule-settings');
      if (!saved) return null;

      const parsed = JSON.parse(saved);

      if (
        !Array.isArray(parsed.rules) ||
        !Array.isArray(parsed.enabledRuleIds)
      ) {
        return null;
      }

      return parsed;
    } catch {
      return null;
    }
  })();

  const [rules, setRules] = useState<RuleDefinition[]>(
    () => savedRuleSettings?.rules ?? INITIAL_RULES
  );

  const [enabledRuleIds, setEnabledRuleIds] = useState<string[]>(
    () =>
      savedRuleSettings?.enabledRuleIds ??
      INITIAL_RULES.filter((r) => r.enabled).map((r) => r.id)
  );

  useEffect(() => {
    localStorage.setItem(
      'prism-rule-settings',
      JSON.stringify({ rules, enabledRuleIds })
    );
  }, [rules, enabledRuleIds]);

  // Code Review editor & shared latest result state
  const defaultPythonPreset = CODE_PRESETS[0];
  const [editorCode, setEditorCode] = useState<string>(defaultPythonPreset.code);
  const [editorLanguage, setEditorLanguage] = useState<CodeLanguage>('python');
  const [editorFileName, setEditorFileName] = useState<string>(defaultPythonPreset.fileName);
  const [codeReviewResult, setCodeReviewResult] = useState<AnalyzeCodeResult | null>(null);
  const [lastAnalyzedRuleSignature, setLastAnalyzedRuleSignature] = useState<string | null>(null);
  const navTokenRef = useRef(0);
  const [editorFocusTarget, setEditorFocusTarget] = useState<EditorFocusTarget | null>(null);
  const aiRequestTokenRef = useRef<Record<string, number>>({});
  const inFlightExplainRunIdsRef = useRef<Set<string>>(new Set());
  const [aiExplanationsByRunId, setAiExplanationsByRunId] = useState<
    Record<string, AiReviewExplanationState>
  >({});

  const [activeReport, setActiveReport] = useState<AnalysisRun>(INITIAL_HISTORY[0].analysisRun);
  const [savedReviews, setSavedReviews] = useState<SavedReviewSummary[]>([]);
  const [savedReviewsLoading, setSavedReviewsLoading] = useState<boolean>(true);
  const [historyRefreshSignal, setHistoryRefreshSignal] = useState<number>(0);
  const [openingReviewId, setOpeningReviewId] = useState<string | null>(null);
  const [openReviewError, setOpenReviewError] = useState<string | null>(null);

  const loadSavedReviewsSummary = async () => {
    setSavedReviewsLoading(true);
    const res = await fetchReviewHistory({ limit: 50 });
    if (res.ok) {
      setSavedReviews(res.reviews);
    }
    setSavedReviewsLoading(false);
  };

  const [githubAuthStatus, setGithubAuthStatus] = useState<GitHubAuthStatus | null>(null);
  const [githubAuthLoading, setGithubAuthLoading] = useState<boolean>(true);
  const [githubAuthError, setGithubAuthError] = useState<string | null>(null);
  const [githubCookieSupported, setGithubCookieSupported] = useState<boolean | null>(null);
  const [githubFallbackSessionToken, setGithubFallbackSessionToken] = useState<string | null>(null);
  const githubFallbackTokenRef = useRef<string | null>(null);

  const refreshGitHubSessionState = useCallback(async (overrideToken?: string | null) => {
    setGithubAuthLoading(true);
    setGithubAuthError(null);
    const activeToken =
      overrideToken === undefined ? githubFallbackTokenRef.current : overrideToken;
    const [probeRes, statusRes] = await Promise.all([
      probeGitHubCookies(),
      fetchGitHubAuthStatus(activeToken),
    ]);

    if (probeRes.ok) {
      setGithubCookieSupported(probeRes.cookieSupported);
    } else {
      setGithubCookieSupported(false);
    }

    if (statusRes.ok) {
      setGithubAuthStatus(statusRes.status);
      if (!statusRes.status.authenticated) {
        githubFallbackTokenRef.current = null;
        setGithubFallbackSessionToken(null);
      }
    } else {
      githubFallbackTokenRef.current = null;
      setGithubFallbackSessionToken(null);
      setGithubAuthStatus((prev) =>
        prev
          ? {
              ...prev,
              authenticated: false,
              sessionState: 'disconnected',
              sessionTransport: 'none',
              user: null,
            }
          : null
      );
      setGithubAuthError(statusRes.message);
    }
    setGithubAuthLoading(false);
  }, []);

  useEffect(() => {
    void loadSavedReviewsSummary();
    void refreshGitHubSessionState(null);
  }, [refreshGitHubSessionState]);

  const [mergeQueue, setMergeQueue] = useState<MergeQueueEntry[]>(INITIAL_MERGE_QUEUE);
  const [orgSettings, setOrgSettings] = useState<OrgSettings>(INITIAL_ORG_SETTINGS);

  const currentRuleSignature = useMemo(
    () =>
      JSON.stringify({
        enabled: [...enabledRuleIds].sort(),
        severities: rules.map((r) => [r.id, r.severity]),
      }),
    [enabledRuleIds, rules]
  );

  const handleSelectLanguage = (nextLang: CodeLanguage) => {
    setEditorLanguage(nextLang);
    const matchingPreset = CODE_PRESETS.find((p) => p.language === nextLang);
    if (matchingPreset) {
      setEditorCode(matchingPreset.code);
      setEditorFileName(matchingPreset.fileName);
    }
    setCodeReviewResult(null);
    setLastAnalyzedRuleSignature(null);
    setEditorFocusTarget(null);
  };

  const handleLoadDemoPython = () => {
    setEditorLanguage('python');
    setEditorCode(defaultPythonPreset.code);
    setEditorFileName(defaultPythonPreset.fileName);
    setCodeReviewResult(null);
    setLastAnalyzedRuleSignature(null);
    setEditorFocusTarget(null);
  };

  const handleClearEditor = () => {
    setEditorCode('');
    setCodeReviewResult(null);
    setLastAnalyzedRuleSignature(null);
    setEditorFocusTarget(null);
  };

  const handleAnalysisComplete = (run: AnalysisRun) => {
    setActiveReport(run);
    setLastAnalyzedRuleSignature(currentRuleSignature);
    setOpenReviewError(null);

    if (run.source !== 'DEMO DATA') {
      const summary = toSavedReviewSummary(run);
      setSavedReviews((prev) => [
        summary,
        ...prev.filter((r) => r.analysisId !== summary.analysisId),
      ]);
      setHistoryRefreshSignal((s) => s + 1);
      void loadSavedReviewsSummary();
    }
  };

  const handleBatchPrAnalysisComplete = (runs: AnalysisRun[]) => {
    if (runs.length === 0) return;
    setActiveReport(runs[0]);
    setLastAnalyzedRuleSignature(currentRuleSignature);
    setOpenReviewError(null);

    const summaries = runs
      .filter((r) => r.source !== 'DEMO DATA')
      .map((r) => toSavedReviewSummary(r));

    if (summaries.length > 0) {
      const incomingIds = new Set(summaries.map((s) => s.analysisId));
      setSavedReviews((prev) => [
        ...summaries,
        ...prev.filter((r) => !incomingIds.has(r.analysisId)),
      ]);
      setHistoryRefreshSignal((s) => s + 1);
      void loadSavedReviewsSummary();
    }
  };

  const handleOpenPrFileResults = (
    run: AnalysisRun,
    aiState?: AiReviewExplanationState
  ) => {
    setActiveReport(run);
    setOpenReviewError(null);
    if (aiState && aiState.status !== 'idle') {
      setAiExplanationsByRunId((prev) => ({
        ...prev,
        [run.id]: aiState,
      }));
    }
    setActiveSection('analysis-results');
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  };

  const handleOpenSavedReview = async (
    analysisId: string,
    destination: 'analysis-results' | 'code-review'
  ) => {
    setOpeningReviewId(analysisId);
    setOpenReviewError(null);
    const res = await fetchSavedReview(analysisId);
    setOpeningReviewId(null);

    if (!res.ok) {
      setOpenReviewError(res.message);
      return;
    }

    const { analysisRun, aiExplanations } = res.detail;
    setActiveReport(analysisRun);

    if (aiExplanations && aiExplanations.count > 0) {
      const missingFindingIds = analysisRun.findings
        .map((f) => f.id)
        .filter((id) => !aiExplanations.byFindingId[id]);

      setAiExplanationsByRunId((prev) => ({
        ...prev,
        [analysisRun.id]: {
          status: 'success',
          model: aiExplanations.model,
          generatedAt: aiExplanations.generatedAt,
          byFindingId: aiExplanations.byFindingId,
          missingFindingIds,
        },
      }));
    }

    if (destination === 'code-review') {
      handleLoadInEditor(analysisRun);
    } else {
      setActiveSection('analysis-results');
      if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        window.scrollTo({ top: 0, behavior: 'auto' });
      }
    }
  };

  const handleLoadInEditor = (run: AnalysisRun, targetLine?: number, findingId?: string) => {
    const resolved = resolveCodeReviewNavigation(
      run,
      navTokenRef.current,
      targetLine,
      findingId
    );
    if (resolved.focusTarget) {
      navTokenRef.current = resolved.focusTarget.token;
    }

    setEditorLanguage(resolved.language);
    setEditorCode(resolved.code);
    setEditorFileName(resolved.fileName);
    setCodeReviewResult({ ok: true, data: resolved.preservedRun });
    setLastAnalyzedRuleSignature(null);
    setEditorFocusTarget(resolved.focusTarget);
    setActiveSection('code-review');
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  };

  const handleFocusTargetConsumed = (token: number) => {
    setEditorFocusTarget((prev) => (prev && prev.token === token ? null : prev));
  };

  const handleExplainReport = async (run: AnalysisRun) => {
    if (inFlightExplainRunIdsRef.current.has(run.id)) {
      return;
    }
    inFlightExplainRunIdsRef.current.add(run.id);

    const requestToken = (aiRequestTokenRef.current[run.id] || 0) + 1;
    aiRequestTokenRef.current[run.id] = requestToken;

    setAiExplanationsByRunId((prev) => ({
      ...prev,
      [run.id]: { status: 'loading' },
    }));

    try {
      const result = await explainFindingsWithGemini(run);
      if (aiRequestTokenRef.current[run.id] !== requestToken) return;

      if (result.ok) {
        setAiExplanationsByRunId((prev) => ({
          ...prev,
          [run.id]: {
            status: 'success',
            model: result.model,
            generatedAt: result.generatedAt,
            byFindingId: result.byFindingId,
            missingFindingIds: result.missingFindingIds,
          },
        }));
        setHistoryRefreshSignal((s) => s + 1);
        void loadSavedReviewsSummary();
      } else {
        setAiExplanationsByRunId((prev) => ({
          ...prev,
          [run.id]: {
            status: 'error',
            code: result.code,
            message: result.message,
            model: result.model,
          },
        }));
      }
    } finally {
      inFlightExplainRunIdsRef.current.delete(run.id);
    }
  };

  const handleToggleRule = (ruleId: string) => {
    const willEnable = !enabledRuleIds.includes(ruleId);
    setEnabledRuleIds((prev) =>
      willEnable
        ? prev.includes(ruleId)
          ? prev
          : [...prev, ruleId]
        : prev.filter((id) => id !== ruleId)
    );
    setRules((prev) =>
      prev.map((r) => (r.id === ruleId ? { ...r, enabled: willEnable } : r))
    );
  };

  const handleChangeRuleSeverity = (ruleId: string, severity: Severity) => {
    setRules((prev) =>
      prev.map((r) => (r.id === ruleId ? { ...r, severity } : r))
    );
  };

  const handleGitHubHandoffComplete = useCallback(
    async (fallbackToken?: string) => {
      const nextToken = fallbackToken ?? null;
      githubFallbackTokenRef.current = nextToken;
      setGithubFallbackSessionToken(nextToken);
      await refreshGitHubSessionState(nextToken);
    },
    [refreshGitHubSessionState]
  );

  const handleDisconnectGitHub = useCallback(async () => {
    setGithubAuthLoading(true);
    const logoutRes = await logoutGitHubSession(githubFallbackTokenRef.current);
    githubFallbackTokenRef.current = null;
    setGithubFallbackSessionToken(null);
    if (!logoutRes.ok && logoutRes.message) {
      setGithubAuthError(logoutRes.message);
    }
    await refreshGitHubSessionState(null);
  }, [refreshGitHubSessionState]);

  const handleRecheckQueueEntry = (id: string) => {
    setMergeQueue((prev) =>
      prev.map((entry) => {
        if (entry.id !== id) return entry;
        if (entry.prismGate === 'pending') {
          return {
            ...entry,
            ciStatus: 'passing',
            prismGate: 'passed',
            estimatedWait: '~1m',
          };
        }
        if (entry.prismGate === 'blocked') {
          return {
            ...entry,
            prismGate: 'pending',
            estimatedWait: 'Pending (DEMO DATA)',
            blockedReason: undefined,
          };
        }
        return entry;
      })
    );
  };

  const handleRemoveQueueEntry = (id: string) => {
    setMergeQueue((prev) => prev.filter((entry) => entry.id !== id));
  };

  const rulesChangedSinceLastScan =
    lastAnalyzedRuleSignature !== null && lastAnalyzedRuleSignature !== currentRuleSignature;

  return (
    <div className="min-h-screen bg-[#0B0F19] text-slate-100 flex">
      <Sidebar
        activeSection={activeSection}
        backendHealth={backendHealth}
        onSelectSection={setActiveSection}
        mobileOpen={mobileMenuOpen}
        onCloseMobile={() => setMobileMenuOpen(false)}
        openFindingsCount={activeReport.findings.length}
      />

      <div className="flex-1 flex flex-col min-w-0">
        <TopBar
          activeSection={activeSection}
          backendHealth={backendHealth}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
          onNavigateCodeReview={() => setActiveSection('code-review')}
        />

        <main className="flex-1 px-4 sm:px-6 lg:px-8 py-6 max-w-[1440px] w-full mx-auto">
          {activeSection === 'dashboard' && (
            <DashboardView
              savedReviews={savedReviews}
              savedReviewsLoading={savedReviewsLoading}
              onOpenCodeReview={() => setActiveSection('code-review')}
              onOpenReviewHistory={() => setActiveSection('review-history')}
              onOpenSavedReview={handleOpenSavedReview}
            />
          )}

          {activeSection === 'organization-insights' && (
            <OrganizationInsightsView
              refreshSignal={historyRefreshSignal}
              onOpenGitHubIntegration={() => setActiveSection('github-integration')}
              onOpenReviewHistory={() => setActiveSection('review-history')}
              onOpenSavedReview={handleOpenSavedReview}
            />
          )}

          {activeSection === 'code-review' && (
            <CodeReviewView
              code={editorCode}
              language={editorLanguage}
              fileName={editorFileName}
              rules={rules}
              enabledRuleIds={enabledRuleIds}
              backendHealth={backendHealth}
              apiResult={codeReviewResult}
              rulesChangedSinceLastScan={rulesChangedSinceLastScan}
              focusTarget={editorFocusTarget}
              onFocusTargetConsumed={handleFocusTargetConsumed}
              onSetApiResult={setCodeReviewResult}
              onChangeCode={setEditorCode}
              onChangeLanguage={handleSelectLanguage}
              onChangeFileName={setEditorFileName}
              onLoadDemoPython={handleLoadDemoPython}
              onClearEditor={handleClearEditor}
              onAnalysisComplete={handleAnalysisComplete}
              onViewFullReport={() => setActiveSection('analysis-results')}
            />
          )}

          {activeSection === 'analysis-results' && (
            <AnalysisResultsView
              analysis={activeReport}
              aiState={aiExplanationsByRunId[activeReport.id] ?? { status: 'idle' }}
              aiConfigured={Boolean(backendHealth.aiConfigured)}
              aiModel={backendHealth.aiModel || 'gemini-3.1-flash-lite'}
              onGenerateAiExplanations={() => handleExplainReport(activeReport)}
              onOpenInEditor={handleLoadInEditor}
            />
          )}

          {activeSection === 'review-history' && (
            <ReviewHistoryView
              refreshSignal={historyRefreshSignal}
              openingReviewId={openingReviewId}
              openReviewError={openReviewError}
              onOpenSavedReview={handleOpenSavedReview}
              onNavigateCodeReview={() => setActiveSection('code-review')}
            />
          )}

          {activeSection === 'rule-engine' && (
            <RuleEngineView
              rules={rules}
              enabledRuleIds={enabledRuleIds}
              onToggleRule={handleToggleRule}
              onChangeSeverity={handleChangeRuleSeverity}
            />
          )}

          {activeSection === 'github-integration' && (
            <GitHubIntegrationView
              status={githubAuthStatus}
              loading={githubAuthLoading}
              statusError={githubAuthError}
              cookieSupported={githubCookieSupported}
              fallbackSessionToken={githubFallbackSessionToken}
              rules={rules}
              enabledRuleIds={enabledRuleIds}
              savedReviews={savedReviews}
              onRefreshStatus={() => refreshGitHubSessionState()}
              onAuthHandoffComplete={handleGitHubHandoffComplete}
              onDisconnect={handleDisconnectGitHub}
              onAnalysisComplete={handleAnalysisComplete}
              onBatchAnalysisComplete={handleBatchPrAnalysisComplete}
              onOpenAnalysisResults={() => {
                setActiveSection('analysis-results');
                if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
                  window.scrollTo({ top: 0, behavior: 'auto' });
                }
              }}
              onOpenPrFileResults={handleOpenPrFileResults}
              onOpenInEditor={handleLoadInEditor}
              onOpenSavedReview={handleOpenSavedReview}
            />
          )}

          {activeSection === 'merge-queue' && (
            <MergeQueueView
              queue={mergeQueue}
              onRecheckEntry={handleRecheckQueueEntry}
              onRemoveEntry={handleRemoveQueueEntry}
            />
          )}

          {activeSection === 'api-webhooks' && <ApiWebhooksView />}

          {activeSection === 'organization-settings' && (
            <OrganizationSettingsView
              settings={orgSettings}
              onSaveSettings={setOrgSettings}
            />
          )}
        </main>
      </div>
    </div>
  );
}

export default App;
