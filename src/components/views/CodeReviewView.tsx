import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Code2,
  Cpu,
  Eraser,
  FileCode2,
  Loader2,
  Play,
  ServerOff,
} from 'lucide-react';
import { AnalysisRun, CodeFinding, CodeLanguage, RuleDefinition, Severity } from '../../types';
import { CODE_PRESETS } from '../../data/demoData';
import {
  analyzeCodeWithBackend,
  AnalyzeCodeResult,
  BackendHealth,
  getApiEndpoints,
} from '../../services/prismApi';
import {
  computeCursorLineAndColumn,
  computeLineNavigationTarget,
  EditorFocusTarget,
  normalizeNewlines,
} from '../../utils/findingsFilter';
import { SeverityIndicator, StatusLabel } from '../SeverityIndicator';

interface CodeReviewViewProps {
  code: string;
  language: CodeLanguage;
  fileName: string;
  rules: RuleDefinition[];
  enabledRuleIds: string[];
  backendHealth: BackendHealth;
  apiResult: AnalyzeCodeResult | null;
  rulesChangedSinceLastScan: boolean;
  focusTarget?: EditorFocusTarget | null;
  onFocusTargetConsumed?: (token: number) => void;
  onSetApiResult: (result: AnalyzeCodeResult | null) => void;
  onChangeCode: (nextCode: string) => void;
  onChangeLanguage: (nextLang: CodeLanguage) => void;
  onChangeFileName: (nextName: string) => void;
  onLoadDemoPython: () => void;
  onClearEditor: () => void;
  onAnalysisComplete: (run: AnalysisRun) => void;
  onViewFullReport: () => void;
}

const LANGUAGE_LABELS: Record<CodeLanguage, string> = {
  python: 'Python',
  typescript: 'TypeScript',
  go: 'Go',
  sql: 'SQL',
};

export const CodeReviewView: React.FC<CodeReviewViewProps> = ({
  code,
  language,
  fileName,
  rules,
  enabledRuleIds,
  backendHealth,
  apiResult,
  rulesChangedSinceLastScan,
  focusTarget,
  onFocusTargetConsumed,
  onSetApiResult,
  onChangeCode,
  onChangeLanguage,
  onChangeFileName,
  onLoadDemoPython,
  onClearEditor,
  onAnalysisComplete,
  onViewFullReport,
}) => {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const highlightRef = useRef<HTMLDivElement | null>(null);
  const findingsContainerRef = useRef<HTMLDivElement | null>(null);
  const findingRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const codeRef = useRef(code);
  codeRef.current = code;
  const onFocusTargetConsumedRef = useRef(onFocusTargetConsumed);
  onFocusTargetConsumedRef.current = onFocusTargetConsumed;

  const [cursorPos, setCursorPos] = useState<{ line: number; col: number }>({ line: 1, col: 1 });
  const [selectedLine, setSelectedLine] = useState<number | null>(null);
  const [selectedFindingId, setSelectedFindingId] = useState<string | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [severityFilter, setSeverityFilter] = useState<Severity | 'all'>('all');

  const { analyzeEndpoint } = getApiEndpoints();
  const normalizedCode = useMemo(() => normalizeNewlines(code), [code]);
  const lines = useMemo(
    () => (normalizedCode === '' ? [''] : normalizedCode.split('\n')),
    [normalizedCode]
  );
  const isBufferEmpty = code.trim().length === 0;

  const enabledSet = useMemo(() => new Set(enabledRuleIds), [enabledRuleIds]);

  const activeLanguageRuleIds = useMemo(
    () =>
      rules
        .filter((r) => r.languages.includes(language) && enabledSet.has(r.id))
        .map((r) => r.id),
    [rules, language, enabledSet]
  );

  const ruleSeverities = useMemo(() => {
    const map: Record<string, Severity> = {};
    for (const r of rules) {
      map[r.id] = r.severity;
    }
    return map;
  }, [rules]);

  const liveAnalysis = apiResult && apiResult.ok ? apiResult.data : null;
  const isDemoReport = liveAnalysis?.source === 'DEMO DATA';

  const findingsByLine = useMemo(() => {
    const map = new Map<number, CodeFinding>();
    if (!liveAnalysis) return map;
    const rank: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1 };
    for (const f of liveAnalysis.findings) {
      const existing = map.get(f.line);
      if (!existing || rank[f.severity] > rank[existing.severity]) {
        map.set(f.line, f);
      }
    }
    return map;
  }, [liveAnalysis]);

  const filteredFindings = useMemo(() => {
    if (!liveAnalysis) return [];
    if (severityFilter === 'all') return liveAnalysis.findings;
    return liveAnalysis.findings.filter((f) => f.severity === severityFilter);
  }, [liveAnalysis, severityFilter]);

  const handleScroll = () => {
    const el = textareaRef.current;
    if (!el) return;
    if (gutterRef.current) gutterRef.current.scrollTop = el.scrollTop;
    if (highlightRef.current) highlightRef.current.scrollTop = el.scrollTop;
  };

  const updateCursorPosition = () => {
    const el = textareaRef.current;
    if (!el) return;
    setCursorPos(computeCursorLineAndColumn(el.value, el.selectionStart));
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const el = e.currentTarget;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const updated = el.value.substring(0, start) + '    ' + el.value.substring(end);
      onChangeCode(updated);
      requestAnimationFrame(() => {
        el.selectionStart = el.selectionEnd = start + 4;
        updateCursorPosition();
      });
    }
  };

  const jumpToLine = useCallback((lineNumber: number, findingId?: string) => {
    const el = textareaRef.current;
    let lineHeight = 24;
    if (el && typeof window !== 'undefined') {
      const parsedLineHeight = Number.parseFloat(window.getComputedStyle(el).lineHeight);
      if (Number.isFinite(parsedLineHeight) && parsedLineHeight > 0) {
        lineHeight = parsedLineHeight;
      }
    }

    const sourceText = el ? el.value : codeRef.current;
    const target = computeLineNavigationTarget(sourceText, lineNumber, lineHeight);
    setSelectedLine(target.line);
    setSelectedFindingId(findingId ?? null);

    if (!el) {
      setCursorPos({ line: target.line, col: 1 });
      return;
    }

    el.focus({ preventScroll: true });
    el.setSelectionRange(target.caretOffset, target.caretOffset);
    el.selectionStart = target.caretOffset;
    el.selectionEnd = target.caretOffset;
    el.scrollLeft = 0;

    const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTop = Math.min(maxScrollTop, target.scrollTop);

    const syncedScrollTop = el.scrollTop;
    if (gutterRef.current) gutterRef.current.scrollTop = syncedScrollTop;
    if (highlightRef.current) highlightRef.current.scrollTop = syncedScrollTop;

    setCursorPos(computeCursorLineAndColumn(el.value, el.selectionStart));
  }, []);

  useEffect(() => {
    if (!focusTarget) return;
    setSeverityFilter('all');
    jumpToLine(focusTarget.line, focusTarget.findingId);

    let raf1 = 0;
    let raf2 = 0;
    let macroTimer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;

    const finalizeNavigation = () => {
      if (cancelled) return;
      jumpToLine(focusTarget.line, focusTarget.findingId);
      const targetCard = focusTarget.findingId
        ? findingRefs.current[focusTarget.findingId]
        : Object.values(findingRefs.current).find(
            (node) => node?.dataset.line === String(focusTarget.line)
          );
      const container = findingsContainerRef.current;
      if (container && targetCard) {
        const containerRect = container.getBoundingClientRect();
        const cardRect = targetCard.getBoundingClientRect();
        if (cardRect.top < containerRect.top) {
          container.scrollTop -= containerRect.top - cardRect.top + 12;
        } else if (cardRect.bottom > containerRect.bottom) {
          container.scrollTop += cardRect.bottom - containerRect.bottom + 12;
        }
      }
      onFocusTargetConsumedRef.current?.(focusTarget.token);
    };

    macroTimer = setTimeout(() => {
      if (!cancelled) {
        jumpToLine(focusTarget.line, focusTarget.findingId);
      }
    }, 0);

    raf1 = requestAnimationFrame(() => {
      if (cancelled) return;
      jumpToLine(focusTarget.line, focusTarget.findingId);
      raf2 = requestAnimationFrame(finalizeNavigation);
    });

    return () => {
      cancelled = true;
      if (macroTimer !== null) clearTimeout(macroTimer);
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [focusTarget, jumpToLine]);

  const handleAnalyzeCode = async () => {
    setIsAnalyzing(true);
    setSelectedLine(null);
    setSelectedFindingId(null);

    const result = await analyzeCodeWithBackend({
      code,
      language,
      fileName,
      enabledRuleIds: activeLanguageRuleIds,
      ruleSeverities,
    });

    setIsAnalyzing(false);
    onSetApiResult(result);
    setSeverityFilter('all');

    if (result.ok) {
      onAnalysisComplete(result.data);
      if (result.data.findings.length > 0) {
        setSelectedLine(result.data.findings[0].line);
        setSelectedFindingId(result.data.findings[0].id);
      }
    } else if (result.line) {
      setSelectedLine(result.line);
    }
  };

  const handleClear = () => {
    onClearEditor();
    setSelectedLine(null);
    setSelectedFindingId(null);
    setCursorPos({ line: 1, col: 1 });
  };

  const handleLoadDemo = () => {
    onLoadDemoPython();
    setSelectedLine(null);
    setSelectedFindingId(null);
    setCursorPos({ line: 1, col: 1 });
  };

  return (
    <div className="space-y-6">
      {/* Header + Honest Active Engine Identifier */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="font-display text-2xl font-bold text-slate-50">
            Code Review Workbench
          </h2>
          <p className="text-sm text-slate-400">
            Deterministic static bug and security analysis via{' '}
            <span className="text-slate-200 font-medium">{backendHealth.engine}</span>.
          </p>
        </div>

        <div className="flex items-center gap-2.5 px-3.5 py-2 rounded-lg bg-[#0F172A] border border-[#1E293B] text-xs">
          {backendHealth.status === 'ok' ? (
            <Cpu className="h-4 w-4 shrink-0 text-[#38BDF8]" aria-hidden="true" />
          ) : (
            <ServerOff className="h-4 w-4 shrink-0 text-amber-400" aria-hidden="true" />
          )}
          <span className="font-medium text-slate-100 whitespace-nowrap">
            {backendHealth.engine}
          </span>
          <span className="text-slate-600" aria-hidden="true">
            ·
          </span>
          <span className="font-mono text-slate-400 whitespace-nowrap">
            {backendHealth.fastapiRunning ? 'FastAPI + Uvicorn' : 'Node bridge (FastAPI offline)'}
          </span>
        </div>
      </div>

      {/* Toolbar: Language Selector, File Path, Load Demo Python, Clear, Analyze Code */}
      <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-3 sm:p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs font-medium text-slate-400">
            <span className="whitespace-nowrap">Language</span>
            <select
              aria-label="Programming language selector"
              value={language}
              onChange={(e) => {
                onChangeLanguage(e.target.value as CodeLanguage);
                setSelectedLine(null);
              }}
              className="bg-[#0B0F19] border border-[#1E293B] text-slate-100 text-sm font-medium rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            >
              <option value="python">Python</option>
              <option value="typescript">TypeScript</option>
              <option value="go">Go</option>
              <option value="sql">SQL</option>
            </select>
          </label>

          <label className="flex items-center gap-2 text-xs font-medium text-slate-400">
            <span className="sr-only">File name</span>
            <input
              type="text"
              value={fileName}
              onChange={(e) => onChangeFileName(e.target.value)}
              placeholder="services/auth_service.py"
              aria-label="Target file name"
              className="bg-[#0B0F19] border border-[#1E293B] text-slate-200 font-mono text-xs rounded-lg px-3 py-2 w-48 sm:w-56 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
            />
          </label>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={handleLoadDemo}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#1E293B] bg-[#1E293B]/60 hover:bg-[#1E293B] text-slate-100 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
          >
            <FileCode2 className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
            <span>Load Demo Python</span>
          </button>

          <button
            type="button"
            onClick={handleClear}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-slate-300 text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
          >
            <Eraser className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Clear</span>
          </button>

          <button
            type="button"
            onClick={handleAnalyzeCode}
            disabled={isAnalyzing}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-indigo-500 disabled:opacity-60 text-white text-sm font-semibold transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8]"
          >
            {isAnalyzing ? (
              <Loader2 className="h-4 w-4 animate-spin shrink-0" aria-hidden="true" />
            ) : (
              <Play className="h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <span>{isAnalyzing ? 'Analyzing...' : 'Analyze Code'}</span>
          </button>
        </div>
      </div>

      {/* Two-Column Workbench */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left: Code Editor with Synchronized Line Numbers & Highlighting */}
        <div className="xl:col-span-7 flex flex-col bg-[#0F172A] border border-[#1E293B] rounded-xl overflow-hidden">
          <div className="flex items-center justify-between px-4 py-2.5 bg-[#0F172A] border-b border-[#1E293B] text-xs">
            <div className="flex items-center gap-2 min-w-0">
              <Code2 className="h-3.5 w-3.5 text-[#38BDF8] shrink-0" aria-hidden="true" />
              <span className="font-mono text-slate-200 truncate">
                {fileName || 'untitled.py'}
              </span>
              <span className="text-slate-600" aria-hidden="true">
                ·
              </span>
              <span className="font-mono text-[#38BDF8]">
                {LANGUAGE_LABELS[language]}
              </span>
              {code === CODE_PRESETS[0].code && (
                <>
                  <span className="text-slate-600" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono text-slate-400">DEMO DATA snippet</span>
                </>
              )}
            </div>
            <span className="font-mono text-slate-400 tabular-nums whitespace-nowrap">
              {isBufferEmpty ? 0 : lines.length} lines
            </span>
          </div>

          <div className="relative flex h-[470px] shrink-0 bg-[#0B0F19] overflow-hidden">
            {/* Line Numbers Gutter */}
            <div
              ref={gutterRef}
              aria-hidden="true"
              className="w-14 shrink-0 h-full bg-[#0B0F19] border-r border-[#1E293B] pt-4 pb-6 text-right select-none overflow-hidden font-mono text-[13px] leading-6 tabular-nums"
            >
              {lines.map((_, i) => {
                const lineNum = i + 1;
                const finding = findingsByLine.get(lineNum);
                const isSelected = selectedLine === lineNum;
                let lineClass = 'text-slate-500';
                if (isSelected) {
                  lineClass = 'text-[#38BDF8] font-semibold bg-[#38BDF8]/20';
                } else if (finding?.severity === 'critical') {
                  lineClass = 'text-rose-400 font-medium bg-rose-500/10';
                } else if (finding?.severity === 'high') {
                  lineClass = 'text-amber-400 font-medium bg-amber-500/10';
                } else if (finding) {
                  lineClass = 'text-[#38BDF8] bg-[#38BDF8]/5';
                }
                return (
                  <div
                    key={lineNum}
                    data-line={lineNum}
                    data-active={isSelected ? 'true' : 'false'}
                    className={`pr-3 pl-2 ${lineClass}`}
                  >
                    {lineNum}
                  </div>
                );
              })}
            </div>

            {/* Editor Surface + Line Highlight Underlay */}
            <div className="relative flex-1 h-full overflow-hidden">
              <div
                ref={highlightRef}
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 pt-4 pb-6 overflow-hidden font-mono text-[13px] leading-6"
              >
                {lines.map((_, i) => {
                  const lineNum = i + 1;
                  const finding = findingsByLine.get(lineNum);
                  const isSelected = selectedLine === lineNum;
                  let bg = 'bg-transparent';
                  if (isSelected) {
                    bg = 'bg-[#38BDF8]/15 ring-1 ring-inset ring-[#38BDF8]/35';
                  } else if (finding?.severity === 'critical') {
                    bg = 'bg-rose-500/8';
                  } else if (finding?.severity === 'high') {
                    bg = 'bg-amber-500/7';
                  } else if (finding) {
                    bg = 'bg-[#6366F1]/8';
                  }
                  return (
                    <div
                      key={lineNum}
                      data-line={lineNum}
                      data-active={isSelected ? 'true' : 'false'}
                      className={`h-6 w-full ${bg}`}
                    />
                  );
                })}
              </div>

              <textarea
                ref={textareaRef}
                value={code}
                onChange={(e) => {
                  onChangeCode(e.target.value);
                  if (apiResult && !apiResult.ok && apiResult.code === 'EMPTY_INPUT') {
                    onSetApiResult(null);
                  }
                }}
                onScroll={handleScroll}
                onKeyDown={handleKeyDown}
                onClick={updateCursorPosition}
                onKeyUp={updateCursorPosition}
                placeholder="Paste Python source code here — or click Load Demo Python..."
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                autoCorrect="off"
                aria-label="Code editor"
                className="code-editor relative z-10 w-full h-full resize-none bg-transparent px-4 py-4 font-mono text-[13px] leading-6 text-slate-100 placeholder:text-slate-600 caret-[#38BDF8] focus:outline-none whitespace-pre overflow-auto"
              />
            </div>
          </div>

          <div className="flex items-center justify-between px-4 py-2 bg-[#0F172A] border-t border-[#1E293B] text-xs text-slate-400 font-mono tabular-nums">
            <span>
              Ln {cursorPos.line}, Col {cursorPos.col}
            </span>
            <span>
              {activeLanguageRuleIds.length} active {LANGUAGE_LABELS[language]} rules ({enabledRuleIds.length} total enabled)
            </span>
          </div>
        </div>

        {/* Right: Real Analysis Output, Loading, Empty, Error States */}
        <div className="xl:col-span-5 flex flex-col bg-[#0F172A] border border-[#1E293B] rounded-xl overflow-hidden min-h-[560px]">
          <div className="px-5 py-4 border-b border-[#1E293B] space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h3 className="font-display text-base font-semibold text-slate-100">
                  {isDemoReport ? 'Preserved Report Findings (DEMO DATA)' : 'AST Analysis Output'}
                </h3>
                <p className="text-xs text-slate-400 font-mono">
                  {isDemoReport
                    ? `${liveAnalysis.source} · ${liveAnalysis.fileName}`
                    : `POST ${analyzeEndpoint}`}
                </p>
              </div>
              {liveAnalysis && <StatusLabel status={liveAnalysis.status} />}
            </div>

            {liveAnalysis && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400 font-mono tabular-nums">
                  <span>
                    {liveAnalysis.findings.length} findings · Score {liveAnalysis.qualityScore}/100 ·{' '}
                    {liveAnalysis.durationMs}ms
                  </span>
                  <button
                    type="button"
                    onClick={onViewFullReport}
                    className="inline-flex items-center gap-1 font-sans font-medium text-[#38BDF8] hover:text-sky-300 whitespace-nowrap"
                  >
                    <span>Full Report</span>
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>

                {isDemoReport && (
                  <div className="text-xs text-slate-300 bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2">
                    Showing preserved <span className="font-mono text-[#38BDF8]">DEMO DATA</span> findings. Click <strong className="text-slate-100">Analyze Code</strong> to run live {backendHealth.engine}.
                  </div>
                )}

                {rulesChangedSinceLastScan && (
                  <div className="text-xs text-[#38BDF8] font-medium">
                    Rule Engine configuration changed — click Analyze Code to re-scan with{' '}
                    {activeLanguageRuleIds.length} active rules.
                  </div>
                )}

                {code !== liveAnalysis.code && (
                  <div className="text-xs text-amber-300 font-medium">
                   {`Editor modified — click Analyze Code to re-run ${language === 'sql' ? 'SQL' : 'Python AST'} checks.`}
                  </div>
                )}

                <div className="flex items-center gap-1 p-1 bg-[#0B0F19] rounded-lg border border-[#1E293B]">
                  {(['all', 'critical', 'high', 'medium', 'low'] as const).map((level) => {
                    const count =
                      level === 'all'
                        ? liveAnalysis.findings.length
                        : liveAnalysis.findings.filter((f) => f.severity === level).length;
                    const active = severityFilter === level;
                    return (
                      <button
                        key={level}
                        type="button"
                        onClick={() => setSeverityFilter(level)}
                        className={`flex-1 px-2 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap capitalize ${
                          active
                            ? 'bg-[#6366F1]/20 text-slate-100 border border-[#6366F1]/45'
                            : 'text-slate-400 hover:text-slate-200 border border-transparent'
                        }`}
                      >
                        {level}{' '}
                        <span className="font-mono tabular-nums text-[11px] opacity-80">
                          ({count})
                        </span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>

          <div
            ref={findingsContainerRef}
            className="flex-1 p-5 overflow-y-auto max-h-[480px] flex flex-col justify-between gap-4"
          >
            {/* 1. LOADING STATE */}
            {isAnalyzing && (
              <div className="space-y-4" role="status" aria-live="polite">
                <div className="flex items-center gap-2.5 text-sm font-medium text-[#38BDF8]">
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  <span>Running {backendHealth.engine}...</span>
                </div>
                <div className="space-y-3">
                  {[1, 2, 3].map((row) => (
                    <div
                      key={row}
                      className="p-4 rounded-lg bg-[#0B0F19] border border-[#1E293B] space-y-2.5 animate-pulse"
                    >
                      <div className="h-3 w-1/3 bg-[#1E293B] rounded" />
                      <div className="h-4 w-3/4 bg-[#1E293B] rounded" />
                      <div className="h-3 w-full bg-[#1E293B] rounded" />
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* 2. ERROR STATE */}
            {!isAnalyzing && apiResult && !apiResult.ok && (
              <div className="space-y-4">
                <div className="p-5 rounded-xl bg-[#0B0F19] border border-rose-500/40 space-y-3">
                  <div className="flex items-center gap-2 text-rose-400 font-display font-semibold text-base">
                    <AlertTriangle className="h-5 w-5 shrink-0" aria-hidden="true" />
                    <span>
                      {apiResult.code === 'SYNTAX_ERROR'
                        ? 'Python Syntax Error'
                        : apiResult.code === 'UNSUPPORTED_LANGUAGE'
                          ? 'Language Not Supported by Python AST Engine'
                          : apiResult.code === 'EMPTY_INPUT'
                            ? 'Empty Code Buffer'
                            : 'Analysis Request Failed'}
                    </span>
                  </div>

                  <p className="text-sm text-slate-300 leading-relaxed">{apiResult.message}</p>

                  <div className="flex flex-wrap items-center gap-2.5 pt-1">
                    {apiResult.line && (
                      <button
                        type="button"
                        onClick={() => jumpToLine(apiResult.line!)}
                        className="px-3.5 py-2 rounded-lg bg-[#1E293B] hover:bg-slate-700 text-[#38BDF8] font-mono text-xs font-medium"
                      >
                        Jump to Line {apiResult.line}
                      </button>
                    )}
                    {apiResult.code === 'EMPTY_INPUT' && (
                      <button
                        type="button"
                        onClick={handleLoadDemo}
                        className="px-3.5 py-2 rounded-lg bg-[#6366F1] hover:bg-indigo-500 text-white text-xs font-medium"
                      >
                        Load Demo Python
                      </button>
                    )}
                    {apiResult.code === 'UNSUPPORTED_LANGUAGE' && (
                      <button
                        type="button"
                        onClick={handleLoadDemo}
                        className="px-3.5 py-2 rounded-lg bg-[#6366F1] hover:bg-indigo-500 text-white text-xs font-medium"
                      >
                        Switch to Demo Python
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* 3. EMPTY EDITOR STATE */}
            {!isAnalyzing && !apiResult && isBufferEmpty && (
              <div className="my-auto py-10 px-4 text-center space-y-4">
                <div className="mx-auto h-11 w-11 rounded-xl bg-[#0B0F19] border border-[#1E293B] flex items-center justify-center">
                  <Code2 className="h-5 w-5 text-slate-400" aria-hidden="true" />
                </div>
                <div className="space-y-1">
                  <h4 className="font-display text-base font-semibold text-slate-100">
                    Code Editor is Empty
                  </h4>
                  <p className="text-xs text-slate-400 max-w-xs mx-auto leading-relaxed">
                    Paste Python code into the editor or click Load Demo Python, then click Analyze Code.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleLoadDemo}
                  className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-indigo-500 text-white text-xs font-medium"
                >
                  <FileCode2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Load Demo Python</span>
                </button>
              </div>
            )}

            {/* 4. INITIAL READY STATE */}
            {!isAnalyzing && !apiResult && !isBufferEmpty && (
              <div className="space-y-4">
                <div className="p-5 rounded-xl bg-[#0B0F19] border border-[#1E293B] space-y-3">
                  <div className="flex items-center gap-2 text-[#38BDF8] font-display font-semibold text-sm">
                    <Cpu className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{backendHealth.engine} Ready</span>
                  </div>
                  <p className="text-xs text-slate-300 leading-relaxed">
                    Click <strong className="text-slate-100">Analyze Code</strong> to execute real Python <code className="font-mono text-[#38BDF8]">ast</code> static analysis via <code className="font-mono text-slate-200">POST /api/v1/reviews/analyze</code> with{' '}
                    <span className="font-mono text-[#38BDF8]">{activeLanguageRuleIds.length}</span> enabled rules.
                  </p>
                  {!backendHealth.fastapiRunning && (
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      Note: Preview runs <code className="font-mono">python3 backend/analyzer.py</code> through the Node.js bridge. FastAPI/Uvicorn is not running inside this container.
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* 5. POPULATED LIVE AST FINDINGS */}
            {!isAnalyzing && liveAnalysis && (
              <div className="space-y-3">
                {filteredFindings.length === 0 ? (
                  <div className="p-8 rounded-xl bg-[#0B0F19] border border-[#1E293B] text-center space-y-2">
                    <CheckCircle2 className="h-8 w-8 text-emerald-400 mx-auto" aria-hidden="true" />
                    <p className="text-sm font-medium text-slate-100">
                      {severityFilter === 'all'
                      ? `No issues detected by ${language === 'sql' ? 'SQLGlot Engine' : 'Python 3.11 AST Engine'}`
                        : `No ${severityFilter} issues in this scan`}
                    </p>
                    <p className="text-xs text-slate-400">
                      {severityFilter === 'all'
                        ? `All ${activeLanguageRuleIds.length} enabled rules passed with Quality Score ${liveAnalysis.qualityScore}/100.`
                        : 'Select All above to inspect findings of other severities.'}
                    </p>
                  </div>
                ) : (
                  filteredFindings.map((finding) => {
                    const isSelected = selectedFindingId
                      ? selectedFindingId === finding.id
                      : selectedLine === finding.line;
                    return (
                      <div
                        key={finding.id}
                        ref={(el) => {
                          findingRefs.current[finding.id] = el;
                        }}
                        data-line={finding.line}
                        data-selected={isSelected ? 'true' : 'false'}
                        className={`p-4 rounded-xl bg-[#0B0F19] border space-y-2.5 transition-colors ${
                          isSelected
                            ? 'border-[#38BDF8] ring-1 ring-[#38BDF8]/30'
                            : 'border-[#1E293B]'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="space-y-1 min-w-0">
                            <div className="flex flex-wrap items-center gap-2 text-xs">
                              <SeverityIndicator severity={finding.severity} compact />
                              <span className="text-slate-600" aria-hidden="true">
                                ·
                              </span>
                              <span className="font-mono text-slate-400">{finding.ruleId}</span>
                            </div>
                            <h4 className="text-sm font-semibold text-slate-100">
                              {finding.title}
                            </h4>
                          </div>

                          <button
                            type="button"
                            onClick={() => jumpToLine(finding.line, finding.id)}
                            className="px-2.5 py-1 rounded-md bg-[#0F172A] border border-[#1E293B] hover:border-[#38BDF8] text-xs font-mono tabular-nums text-[#38BDF8] whitespace-nowrap shrink-0"
                          >
                            Line {finding.line}
                          </button>
                        </div>

                        <p className="text-xs text-slate-300 leading-relaxed">
                          {finding.description}
                        </p>

                        <p className="text-xs text-slate-400 leading-relaxed">
                          <span className="font-medium text-slate-200">Fix: </span>
                          {finding.recommendation}
                        </p>

                        {finding.suggestedFix && (
                          <pre className="p-2.5 rounded-lg bg-[#0F172A] border border-[#1E293B] font-mono text-[11px] text-cyan-300 overflow-x-auto">
                            {finding.suggestedFix}
                          </pre>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}

            <div className="pt-3 border-t border-[#1E293B] flex items-center justify-between text-xs text-slate-500 font-mono">
              <span>{liveAnalysis ? liveAnalysis.engine : backendHealth.engine}</span>
              <span>Deterministic AST</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
