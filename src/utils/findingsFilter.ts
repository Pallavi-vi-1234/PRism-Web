import { AnalysisRun, CodeFinding, CodeLanguage, RuleCategory, Severity } from '../types';

export type SeverityFilter = Severity | 'all';
export type CategoryFilter = RuleCategory | 'all';

export interface FindingFilterCriteria {
  severity: SeverityFilter;
  category: CategoryFilter;
  query: string;
}

export interface FindingsSummary {
  total: number;
  critical: number;
  high: number;
  medium: number;
  low: number;
  byCategory: Record<RuleCategory, number>;
}

export interface LineNavigationTarget {
  line: number;
  caretOffset: number;
  scrollTop: number;
}

export interface EditorFocusTarget {
  line: number;
  token: number;
  findingId?: string;
}

export interface EditorNavigationResolution {
  code: string;
  language: CodeLanguage;
  fileName: string;
  preservedRun: AnalysisRun;
  focusTarget: EditorFocusTarget | null;
}

export const SEVERITY_OPTIONS: readonly SeverityFilter[] = [
  'all',
  'critical',
  'high',
  'medium',
  'low',
];

export const CATEGORY_OPTIONS: readonly CategoryFilter[] = [
  'all',
  'Security',
  'Reliability',
  'Performance',
  'Maintainability',
];

export function filterFindings(
  findings: readonly CodeFinding[],
  criteria: FindingFilterCriteria
): CodeFinding[] {
  const normalizedQuery = criteria.query.trim().toLowerCase();

  return findings.filter((finding) => {
    if (criteria.severity !== 'all' && finding.severity !== criteria.severity) {
      return false;
    }
    if (criteria.category !== 'all' && finding.category !== criteria.category) {
      return false;
    }
    if (!normalizedQuery) {
      return true;
    }
    return (
      finding.title.toLowerCase().includes(normalizedQuery) ||
      finding.ruleId.toLowerCase().includes(normalizedQuery) ||
      finding.description.toLowerCase().includes(normalizedQuery) ||
      finding.lineContent.toLowerCase().includes(normalizedQuery) ||
      String(finding.line) === normalizedQuery
    );
  });
}

export function summarizeFindings(findings: readonly CodeFinding[]): FindingsSummary {
  const summary: FindingsSummary = {
    total: findings.length,
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    byCategory: {
      Security: 0,
      Reliability: 0,
      Performance: 0,
      Maintainability: 0,
    },
  };

  for (const finding of findings) {
    summary[finding.severity]++;
    summary.byCategory[finding.category]++;
  }

  return summary;
}

export function normalizeNewlines(code: string): string {
  return code.replace(/\r\n?/g, '\n');
}

export function computeLineNavigationTarget(
  code: string,
  requestedLine: number,
  lineHeightPx = 24
): LineNavigationTarget {
  const normalized = normalizeNewlines(code);
  const lines = normalized.split('\n');
  const maxLine = Math.max(1, lines.length);
  const clampedLine = Math.min(Math.max(1, Math.floor(requestedLine)), maxLine);

  let caretOffset = 0;
  for (let i = 0; i < clampedLine - 1; i++) {
    caretOffset += lines[i].length + 1;
  }

  return {
    line: clampedLine,
    caretOffset,
    scrollTop: Math.max(0, (clampedLine - 4) * lineHeightPx),
  };
}

export function computeCursorLineAndColumn(
  code: string,
  selectionStart: number
): { line: number; col: number } {
  const normalized = normalizeNewlines(code);
  const clampedOffset = Math.min(Math.max(0, Math.floor(selectionStart)), normalized.length);
  const before = normalized.slice(0, clampedOffset);
  const split = before.split('\n');
  return {
    line: split.length,
    col: split[split.length - 1].length + 1,
  };
}

export function createEditorFocusTarget(
  line: number,
  previousToken: number,
  findingId?: string
): EditorFocusTarget {
  return {
    line: Math.max(1, Math.floor(line)),
    token: previousToken + 1,
    findingId,
  };
}

export function resolveCodeReviewNavigation(
  run: AnalysisRun,
  previousToken: number,
  targetLine?: number,
  findingId?: string
): EditorNavigationResolution {
  return {
    code: run.code,
    language: run.language,
    fileName: run.fileName,
    preservedRun: run,
    focusTarget:
      typeof targetLine === 'number'
        ? createEditorFocusTarget(targetLine, previousToken, findingId)
        : null,
  };
}
