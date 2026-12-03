import test from 'node:test';
import assert from 'node:assert/strict';
import { AnalysisRun, CodeFinding } from '../types';
import { CODE_PRESETS, INITIAL_HISTORY } from '../data/demoData';
import {
  computeCursorLineAndColumn,
  computeLineNavigationTarget,
  filterFindings,
  normalizeNewlines,
  resolveCodeReviewNavigation,
  summarizeFindings,
} from './findingsFilter';

const SAMPLE_FINDINGS: CodeFinding[] = [
  {
    id: 'f-1',
    ruleId: 'SEC-PY-001',
    title: 'Dynamic SQL String Construction',
    severity: 'critical',
    category: 'Security',
    line: 12,
    column: 13,
    lineContent: 'query = f"SELECT * FROM sessions WHERE user_id = {user_id}"',
    description: 'Dynamic SQL construction allows SQL injection.',
    recommendation: 'Use parameterized queries.',
  },
  {
    id: 'f-2',
    ruleId: 'REL-PY-010',
    title: 'Mutable Default Function Argument',
    severity: 'high',
    category: 'Reliability',
    line: 7,
    column: 34,
    lineContent: 'def get_user_sessions(user_id, active_cache={}):',
    description: 'Default mutable argument is shared across calls.',
    recommendation: 'Use None default.',
  },
  {
    id: 'f-3',
    ruleId: 'PERF-SQL-020',
    title: 'Unbounded SELECT * Projection',
    severity: 'medium',
    category: 'Performance',
    line: 12,
    column: 13,
    lineContent: 'query = f"SELECT * FROM sessions WHERE user_id = {user_id}"',
    description: 'SELECT * fetches all columns.',
    recommendation: 'Select explicit columns.',
  },
  {
    id: 'f-4',
    ruleId: 'STYLE-GEN-031',
    title: 'Unstructured print() Debug Statement',
    severity: 'low',
    category: 'Maintainability',
    line: 27,
    column: 9,
    lineContent: 'print("Diagnostic result:", output)',
    description: 'Direct print call bypasses structured logging.',
    recommendation: 'Use logger.info().',
  },
];

test('filters findings accurately by severity (All, Critical, High, Medium, Low)', () => {
  assert.equal(
    filterFindings(SAMPLE_FINDINGS, { severity: 'all', category: 'all', query: '' }).length,
    4
  );
  assert.deepEqual(
    filterFindings(SAMPLE_FINDINGS, { severity: 'critical', category: 'all', query: '' }).map(
      (f) => f.ruleId
    ),
    ['SEC-PY-001']
  );
  assert.deepEqual(
    filterFindings(SAMPLE_FINDINGS, { severity: 'high', category: 'all', query: '' }).map(
      (f) => f.ruleId
    ),
    ['REL-PY-010']
  );
  assert.deepEqual(
    filterFindings(SAMPLE_FINDINGS, { severity: 'medium', category: 'all', query: '' }).map(
      (f) => f.ruleId
    ),
    ['PERF-SQL-020']
  );
  assert.deepEqual(
    filterFindings(SAMPLE_FINDINGS, { severity: 'low', category: 'all', query: '' }).map(
      (f) => f.ruleId
    ),
    ['STYLE-GEN-031']
  );
});

test('filters findings accurately by category (Security, Reliability, Performance, Maintainability)', () => {
  assert.deepEqual(
    filterFindings(SAMPLE_FINDINGS, { severity: 'all', category: 'Security', query: '' }).map(
      (f) => f.id
    ),
    ['f-1']
  );
  assert.deepEqual(
    filterFindings(SAMPLE_FINDINGS, { severity: 'all', category: 'Reliability', query: '' }).map(
      (f) => f.id
    ),
    ['f-2']
  );
  assert.deepEqual(
    filterFindings(SAMPLE_FINDINGS, { severity: 'all', category: 'Performance', query: '' }).map(
      (f) => f.id
    ),
    ['f-3']
  );
  assert.deepEqual(
    filterFindings(SAMPLE_FINDINGS, {
      severity: 'all',
      category: 'Maintainability',
      query: '',
    }).map((f) => f.id),
    ['f-4']
  );
});

test('keeps total finding count and severity summary accurate when filters are applied', () => {
  const fullSummary = summarizeFindings(SAMPLE_FINDINGS);
  assert.equal(fullSummary.total, 4);
  assert.equal(fullSummary.critical, 1);
  assert.equal(fullSummary.high, 1);
  assert.equal(fullSummary.medium, 1);
  assert.equal(fullSummary.low, 1);
  assert.deepEqual(fullSummary.byCategory, {
    Security: 1,
    Reliability: 1,
    Performance: 1,
    Maintainability: 1,
  });

  const filteredLine12 = filterFindings(SAMPLE_FINDINGS, {
    severity: 'all',
    category: 'all',
    query: '12',
  });
  const filteredSummary = summarizeFindings(filteredLine12);
  assert.equal(filteredSummary.total, 2);
  assert.equal(filteredSummary.critical, 1);
  assert.equal(filteredSummary.high, 0);
  assert.equal(filteredSummary.medium, 1);
  assert.equal(filteredSummary.low, 0);
});

test('computes exact source-line caret offset and scroll position for Code Review navigation', () => {
  const source = [
    'import os',
    'def foo():',
    '    x = 1',
    '    y = 2',
    '    return eval("x + y")',
  ].join('\n');

  const navLine1 = computeLineNavigationTarget(source, 1);
  assert.equal(navLine1.line, 1);
  assert.equal(navLine1.caretOffset, 0);
  assert.equal(navLine1.scrollTop, 0);

  const navLine5 = computeLineNavigationTarget(source, 5);
  assert.equal(navLine5.line, 5);
  assert.equal(source.slice(navLine5.caretOffset), '    return eval("x + y")');
  assert.equal(navLine5.scrollTop, 24);

  const navClampedHigh = computeLineNavigationTarget(source, 999);
  assert.equal(navClampedHigh.line, 5);

  const navClampedLow = computeLineNavigationTarget(source, 0);
  assert.equal(navClampedLow.line, 1);
  assert.equal(navClampedLow.caretOffset, 0);
  assert.equal(navClampedLow.scrollTop, 0);
});

test('navigates accurately to lines 5, 12, 28, and 29 with visible scroll position and exact caret offset', () => {
  const source = CODE_PRESETS[0].code;
  const lines = source.split('\n');
  const lineHeight = 24;
  const paddingTop = 16;
  const viewportHeight = 470;
  const totalHeight = paddingTop * 2 + lines.length * lineHeight;
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);

  const expectedTargets = [
    {
      line: 5,
      prefix: 'API_FALLBACK_SECRET = "sk_demo_99182_hardcoded_secret"',
      scrollTop: 24,
    },
    {
      line: 12,
      prefix: '    query = f"SELECT id, token, expires_at FROM sessions WHERE user_id = \'{user_id}\'"',
      scrollTop: 192,
    },
    {
      line: 28,
      prefix: '        return eval(output.decode("utf-8"))',
      scrollTop: 576,
    },
    {
      line: 29,
      prefix: '    except:',
      scrollTop: 600,
    },
  ];

  for (const expected of expectedTargets) {
    const nav = computeLineNavigationTarget(source, expected.line, lineHeight);
    assert.equal(nav.line, expected.line);
    assert.equal(nav.scrollTop, expected.scrollTop);
    assert.ok(
      source.slice(nav.caretOffset).startsWith(expected.prefix),
      `Expected caret offset at line ${expected.line} to point to "${expected.prefix}"`
    );

    // Simulate browser clamping scrollTop inside the 470px editor viewport
    const effectiveScrollTop = Math.min(nav.scrollTop, maxScrollTop);
    const lineTop = paddingTop + (expected.line - 1) * lineHeight;
    const lineBottom = lineTop + lineHeight;
    assert.ok(
      lineTop >= effectiveScrollTop && lineBottom <= effectiveScrollTop + viewportHeight,
      `Expected line ${expected.line} (${lineTop}-${lineBottom}px) to be visible in [${effectiveScrollTop}, ${effectiveScrollTop + viewportHeight}]`
    );
  }
});

test('preserves exact source code and analysis result across navigation to lines 5, 12, 28, 29 and repeated clicks', () => {
  const customSource = Array.from({ length: 32 }, (_, idx) => {
    const lineNum = idx + 1;
    if (lineNum === 5) return 'SECRET = "inline_secret_token"';
    if (lineNum === 12) return 'sql = f"SELECT * FROM accounts WHERE id={uid}"';
    if (lineNum === 28) return 'return eval(raw_payload)';
    if (lineNum === 29) return 'except: pass';
    return `line_${lineNum} = ${lineNum}`;
  }).join('\n');

  const liveRun: AnalysisRun = {
    ...INITIAL_HISTORY[0].analysisRun,
    id: 'run-live-custom',
    title: 'AST Analysis — custom_scanner.py',
    fileName: 'custom_scanner.py',
    source: 'Python 3.11 AST Engine',
    engine: 'Python 3.11 AST Engine',
    code: customSource,
  };

  let token = 0;
  for (const target of [
    { line: 5, findingId: 'f-5' },
    { line: 12, findingId: 'f-12' },
    { line: 28, findingId: 'f-28' },
    { line: 28, findingId: 'f-28' }, // repeated click on same line
    { line: 29, findingId: 'f-29' },
  ]) {
    const resolved = resolveCodeReviewNavigation(liveRun, token, target.line, target.findingId);
    assert.equal(resolved.code, customSource);
    assert.notEqual(resolved.code, CODE_PRESETS[0].code);
    assert.equal(resolved.preservedRun, liveRun);
    assert.equal(resolved.fileName, 'custom_scanner.py');
    assert.ok(resolved.focusTarget);
    assert.equal(resolved.focusTarget.line, target.line);
    assert.equal(resolved.focusTarget.findingId, target.findingId);
    assert.equal(resolved.focusTarget.token, token + 1);
    token = resolved.focusTarget.token;
  }
});

test('combines severity and category filters and keeps category summary accurate', () => {
  const securityCritical = filterFindings(SAMPLE_FINDINGS, {
    severity: 'critical',
    category: 'Security',
    query: '',
  });
  assert.deepEqual(
    securityCritical.map((f) => f.id),
    ['f-1']
  );

  const mismatchedCombo = filterFindings(SAMPLE_FINDINGS, {
    severity: 'high',
    category: 'Security',
    query: '',
  });
  assert.equal(mismatchedCombo.length, 0);

  const mismatchSummary = summarizeFindings(mismatchedCombo);
  assert.equal(mismatchSummary.total, 0);
  assert.equal(mismatchSummary.critical, 0);
  assert.equal(mismatchSummary.high, 0);
  assert.equal(mismatchSummary.medium, 0);
  assert.equal(mismatchSummary.low, 0);
});

test('handles CRLF and CR line endings identically to DOM textarea value and computes exact cursor line/col', () => {
  const lfSource = CODE_PRESETS[0].code;
  const crlfSource = lfSource.replace(/\n/g, '\r\n');
  const crSource = lfSource.replace(/\n/g, '\r');

  assert.equal(normalizeNewlines(crlfSource), lfSource);
  assert.equal(normalizeNewlines(crSource), lfSource);

  for (const targetLine of [5, 12, 28, 29]) {
    const navLf = computeLineNavigationTarget(lfSource, targetLine, 24);
    const navCrlf = computeLineNavigationTarget(crlfSource, targetLine, 24);
    const navCr = computeLineNavigationTarget(crSource, targetLine, 24);

    assert.deepEqual(navCrlf, navLf);
    assert.deepEqual(navCr, navLf);
    assert.deepEqual(computeCursorLineAndColumn(crlfSource, navCrlf.caretOffset), {
      line: targetLine,
      col: 1,
    });
  }
});
