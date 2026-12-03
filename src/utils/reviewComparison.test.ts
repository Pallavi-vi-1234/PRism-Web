import assert from 'node:assert/strict';
import test from 'node:test';
import { AnalysisRun, CodeFinding } from '../types';
import {
  buildDeterministicFindingKeys,
  compareSavedReviews,
  computeSeverityCounts,
  normalizeFindingContext,
} from './reviewComparison';

function makeFinding(overrides: Partial<CodeFinding> = {}): CodeFinding {
  return {
    id: 'finding-1',
    ruleId: 'SEC-PY-002',
    title: 'Dynamic Code Execution via eval()/exec()',
    severity: 'critical',
    category: 'Security',
    line: 10,
    column: 5,
    lineContent: 'return eval(user_expr)',
    description: 'Use of eval() executes arbitrary code.',
    recommendation: 'Use ast.literal_eval() instead.',
    ...overrides,
  };
}

function makeRun(id: string, findings: CodeFinding[], score = 70): AnalysisRun {
  return {
    id,
    title: `Review ${id}`,
    fileName: 'auth_service.py',
    language: 'python',
    source: 'Python 3.11 AST Engine',
    engine: 'Python 3.11 AST Engine',
    timestamp: '2026-11-19 10:00 UTC',
    linesAnalyzed: 40,
    durationMs: 12,
    qualityScore: score,
    code: 'def f():\n    pass\n',
    findings,
    status: findings.some((f) => f.severity === 'critical') ? 'blocked' : 'passed',
  };
}

test('normalizeFindingContext and computeSeverityCounts produce deterministic results', () => {
  assert.equal(normalizeFindingContext('   return   eval( x ) \t '), 'return eval( x )');
  const counts = computeSeverityCounts([
    makeFinding({ id: 'a', severity: 'critical' }),
    makeFinding({ id: 'b', severity: 'high' }),
    makeFinding({ id: 'c', severity: 'high' }),
    makeFinding({ id: 'd', severity: 'low' }),
  ]);
  assert.deepEqual(counts, { critical: 1, high: 2, medium: 0, low: 1 });
});

test('buildDeterministicFindingKeys disambiguates duplicate occurrences by index', () => {
  const f1 = makeFinding({ id: 'id-line-5', line: 5, lineContent: 'except:' });
  const f2 = makeFinding({ id: 'id-line-18', line: 18, lineContent: '  except:  ' });
  const keyed = buildDeterministicFindingKeys([f2, f1]);

  assert.equal(keyed[0].finding.id, 'id-line-5');
  assert.equal(keyed[0].matchKey, 'SEC-PY-002::except:::0');
  assert.equal(keyed[1].finding.id, 'id-line-18');
  assert.equal(keyed[1].matchKey, 'SEC-PY-002::except:::1');
});

test('compareSavedReviews identifies new, resolved, persistent (across line shifts), and severity-changed findings', () => {
  const baselineFindings: CodeFinding[] = [
    // Persistent even though line shifts 10 -> 14 and indentation changes
    makeFinding({
      id: 'base-eval-10',
      ruleId: 'SEC-PY-002',
      severity: 'critical',
      line: 10,
      lineContent: 'return eval(payload)',
    }),
    // Resolved in target
    makeFinding({
      id: 'base-except-20',
      ruleId: 'REL-PY-001',
      title: 'Bare except clause',
      severity: 'medium',
      category: 'Reliability',
      line: 20,
      lineContent: 'except:',
    }),
    // Severity changed in target (high -> critical) and shifted line 28 -> 32
    makeFinding({
      id: 'base-shell-28',
      ruleId: 'SEC-PY-003',
      title: 'Subprocess shell=True',
      severity: 'high',
      category: 'Security',
      line: 28,
      lineContent: 'subprocess.run(cmd, shell=True)',
    }),
  ];

  const targetFindings: CodeFinding[] = [
    // Shifted from line 10 -> 14
    makeFinding({
      id: 'target-eval-14',
      ruleId: 'SEC-PY-002',
      severity: 'critical',
      line: 14,
      lineContent: '    return   eval(payload)',
    }),
    // Severity changed from high -> critical and shifted 28 -> 32
    makeFinding({
      id: 'target-shell-32',
      ruleId: 'SEC-PY-003',
      title: 'Subprocess shell=True',
      severity: 'critical',
      category: 'Security',
      line: 32,
      lineContent: 'subprocess.run(cmd, shell=True)',
    }),
    // Newly introduced finding
    makeFinding({
      id: 'target-secret-40',
      ruleId: 'SEC-GEN-004',
      title: 'Hardcoded Secret Literal',
      severity: 'high',
      category: 'Security',
      line: 40,
      lineContent: 'API_KEY = "sk_live_secret"',
    }),
  ];

  const baselineRun = makeRun('run-baseline', baselineFindings, 62);
  const targetRun = makeRun('run-target', targetFindings, 55);

  const comparison = compareSavedReviews(baselineRun, targetRun);

  assert.equal(comparison.summary.baselineTotal, 3);
  assert.equal(comparison.summary.targetTotal, 3);
  assert.equal(comparison.summary.newCount, 1);
  assert.equal(comparison.summary.resolvedCount, 1);
  assert.equal(comparison.summary.persistentCount, 1);
  assert.equal(comparison.summary.severityChangedCount, 1);
  assert.equal(comparison.summary.qualityScoreDelta, -7);

  assert.equal(comparison.newFindings[0].finding.id, 'target-secret-40');
  assert.equal(comparison.resolvedFindings[0].finding.id, 'base-except-20');

  assert.equal(comparison.persistentFindings[0].baselineFinding.id, 'base-eval-10');
  assert.equal(comparison.persistentFindings[0].targetFinding.id, 'target-eval-14');
  assert.equal(comparison.persistentFindings[0].lineDelta, 4);

  assert.equal(comparison.severityChanges[0].previousSeverity, 'high');
  assert.equal(comparison.severityChanges[0].currentSeverity, 'critical');
  assert.equal(comparison.severityChanges[0].baselineFinding.id, 'base-shell-28');
  assert.equal(comparison.severityChanges[0].targetFinding.id, 'target-shell-32');
  assert.equal(comparison.severityChanges[0].lineDelta, 4);
});
