import {
  CodePreset,
  DemoApiKey,
  DemoRepository,
  DemoWebhook,
  LanguageDistributionItem,
  MergeQueueEntry,
  OrgSettings,
  RepoActivityMetric,
  ReviewHistoryItem,
  RuleDefinition,
} from '../types';

export const CODE_PRESETS: CodePreset[] = [
  {
    id: 'py-auth-service',
    label: 'auth_service.py — Auth & DB Query (Demo)',
    fileName: 'services/auth_service.py',
    language: 'python',
    description: 'Demo Python snippet illustrating SQL interpolation, mutable default arguments, bare except, and hardcoded secrets.',
    code: `import os
import sqlite3
import subprocess

API_FALLBACK_SECRET = "sk_demo_99182_hardcoded_secret"

def get_user_sessions(user_id, active_cache={}):
    conn = sqlite3.connect("sessions.db")
    cursor = conn.cursor()

    # Example pattern for static analysis
    query = f"SELECT id, token, expires_at FROM sessions WHERE user_id = '{user_id}'"
    cursor.execute(query)
    rows = cursor.fetchall()

    if len(rows) == 0:
        return []

    for row in rows:
        active_cache[row[0]] = row[1]

    return rows

def run_diagnostic(host):
    try:
        output = subprocess.check_output(f"ping -c 1 {host}", shell=True)
        print("Diagnostic result:", output)
        return eval(output.decode("utf-8"))
    except:
        return None
`,
  },
  {
    id: 'py-worker-pool',
    label: 'worker_pool.py — Batch Processor (Demo)',
    fileName: 'workers/worker_pool.py',
    language: 'python',
    description: 'Demo Python worker illustrating mutable list defaults and unclosed file handles.',
    code: `import json

def enqueue_tasks(new_items, queue=[]):
    for item in new_items:
        queue.append(item)
    return queue

def load_batch_config(path):
    f = open(path, "r")
    config = json.load(f)
    if config.get("debug") == True:
        print("Loaded config for batch:", config)
    return config
`,
  },
  {
    id: 'ts-billing-webhook',
    label: 'billing_webhook.ts — Webhook Handler (Demo)',
    fileName: 'src/api/billing_webhook.ts',
    language: 'typescript',
    description: 'Demo TypeScript webhook handler.',
    code: `export interface WebhookEvent {
  id: string;
  type: string;
  payload: unknown;
}

export function renderReceiptBanner(container: HTMLElement, customerNote: string) {
  container.innerHTML = "<div class='note'>" + customerNote + "</div>";
}
`,
  },
  {
    id: 'go-session-cache',
    label: 'session_cache.go — Cache Lookup (Demo)',
    fileName: 'internal/cache/session_cache.go',
    language: 'go',
    description: 'Demo Go database lookup.',
    code: `package cache

import (
	"database/sql"
	"fmt"
)

func LookupAccount(db *sql.DB, email string) (string, error) {
	query := fmt.Sprintf("SELECT account_id FROM accounts WHERE email = '%s'", email)
	row := db.QueryRow(query)

	var accountID string
	_ = row.Scan(&accountID)
	return accountID, nil
}
`,
  },
  {
    id: 'sql-report-query',
    label: 'report_query.sql — Cleanup Script (Demo)',
    fileName: 'migrations/report_query.sql',
    language: 'sql',
    description: 'Demo SQL script.',
    code: `-- Demo cleanup script
SELECT * FROM audit_events ORDER BY created_at DESC;

DELETE FROM staging_tokens;
`,
  },
];

export const INITIAL_RULES: RuleDefinition[] = [
  {
    id: 'SEC-PY-001',
    name: 'SQL String Interpolation in Query Execution',
    category: 'Security',
    severity: 'critical',
    languages: ['python', 'go'],
    description: 'Flags f-strings, format calls, or string concatenation used to build SQL statements.',
    enabled: true,
    triggersLast30d: 42,
  },
  {
    id: 'SEC-PY-002',
    name: 'Dynamic Code Execution (eval / exec)',
    category: 'Security',
    severity: 'critical',
    languages: ['python', 'typescript'],
    description: 'Detects unsafe eval() or exec() calls that execute arbitrary strings at runtime.',
    enabled: true,
    triggersLast30d: 18,
  },
  {
    id: 'SEC-PY-003',
    name: 'Subprocess Shell Injection Risk',
    category: 'Security',
    severity: 'high',
    languages: ['python'],
    description: 'Flags subprocess calls invoked with shell=True or os.system with interpolated inputs.',
    enabled: true,
    triggersLast30d: 27,
  },
  {
    id: 'SEC-GEN-004',
    name: 'Hardcoded Secret or API Token Literal',
    category: 'Security',
    severity: 'high',
    languages: ['python', 'typescript', 'go'],
    description: 'Identifies high-risk variable assignments containing static secret keys or tokens.',
    enabled: true,
    triggersLast30d: 31,
   },
  {
    id: 'SEC-PY-006',
    name: 'Unsafe Deserialization (Pickle / YAML)',
    category: 'Security',
    severity: 'high',
    languages: ['python'],
    description: 'Detects unsafe pickle deserialization and yaml.load() without SafeLoader.',
    enabled: true,
    triggersLast30d: 0,
  },
  {
    id: 'SEC-TS-005',
    name: 'Unsafe DOM HTML Sink (innerHTML / dangerouslySetInnerHTML)',
    category: 'Security',
    severity: 'high',
    languages: ['typescript'],
    description: 'Prevents stored and reflected XSS by flagging unescaped HTML DOM writes.',
    enabled: true,
    triggersLast30d: 14,
  },
  {
    id: 'REL-PY-010',
    name: 'Mutable Default Function Argument',
    category: 'Reliability',
    severity: 'high',
    languages: ['python'],
    description: 'Detects list or dict literals used as default parameter values, which persist across calls.',
    enabled: true,
    triggersLast30d: 64,
  },
  {
    id: 'REL-PY-011',
    name: 'Bare Except Clause Swallowing Signals',
    category: 'Reliability',
    severity: 'medium',
    languages: ['python'],
    description: 'Bare except: blocks catch SystemExit and KeyboardInterrupt and hide root-cause failures.',
    enabled: true,
    triggersLast30d: 53,
  },
  {
    id: 'REL-PY-012',
    name: 'Unclosed File Handle Without Context Manager',
    category: 'Reliability',
    severity: 'medium',
    languages: ['python'],
    description: 'Flags open() calls outside a with statement that may leak file descriptors on error.',
    enabled: true,
    triggersLast30d: 29,
  },
  {
    id: 'REL-GO-013',
    name: 'Explicitly Discarded Error Return',
    category: 'Reliability',
    severity: 'high',
    languages: ['go'],
    description: 'Detects blank identifier assignment (_ = ...) ignoring error values from I/O or DB calls.',
    enabled: true,
    triggersLast30d: 22,
  },
  {
    id: 'REL-SQL-014',
    name: 'Unguarded DELETE Without WHERE Clause',
    category: 'Reliability',
    severity: 'critical',
    languages: ['sql'],
    description: 'Prevents accidental full-table truncation from DELETE statements missing a WHERE filter.',
    enabled: true,
    triggersLast30d: 7,
  },
  {
    id: 'PERF-SQL-020',
    name: 'Unbounded SELECT * Projection',
    category: 'Performance',
    severity: 'medium',
    languages: ['sql', 'python'],
    description: 'Recommends explicit column lists instead of SELECT * to reduce I/O and schema coupling.',
    enabled: true,
    triggersLast30d: 48,
  },
  {
    id: 'STYLE-GEN-030',
    name: 'Identity Comparison Against None / Explicit Boolean',
    category: 'Maintainability',
    severity: 'low',
    languages: ['python', 'typescript'],
    description: 'Recommends "is None" over "== None" in Python and strict "===" in TypeScript.',
    enabled: true,
    triggersLast30d: 89,
  },
  {
    id: 'STYLE-GEN-031',
    name: 'Unstructured Console / Print Debug Statement',
    category: 'Maintainability',
    severity: 'low',
    languages: ['python', 'typescript', 'go'],
    description: 'Flags leftover print(), console.log(), or fmt.Println() calls in production modules.',
    enabled: true,
    triggersLast30d: 112,
  },
];

export const WEEKLY_TREND_DEMO = [
  { week: 'W1', criticalHigh: 19, mediumLow: 44, prsReviewed: 38 },
  { week: 'W2', criticalHigh: 24, mediumLow: 51, prsReviewed: 45 },
  { week: 'W3', criticalHigh: 16, mediumLow: 39, prsReviewed: 41 },
  { week: 'W4', criticalHigh: 21, mediumLow: 47, prsReviewed: 52 },
  { week: 'W5', criticalHigh: 14, mediumLow: 35, prsReviewed: 49 },
  { week: 'W6', criticalHigh: 12, mediumLow: 31, prsReviewed: 56 },
  { week: 'W7', criticalHigh: 9, mediumLow: 28, prsReviewed: 61 },
  { week: 'W8', criticalHigh: 7, mediumLow: 24, prsReviewed: 64 },
];

export const REPO_ACTIVITY_DEMO: RepoActivityMetric[] = [
  {
    repository: 'acme-corp/checkout-api',
    reviewsCount: 164,
    bugsDetected: 118,
    avgQualityScore: 81,
    lastActivityLabel: 'Demo snapshot · 2h ago',
  },
  {
    repository: 'acme-corp/ml-pipeline',
    reviewsCount: 112,
    bugsDetected: 89,
    avgQualityScore: 84,
    lastActivityLabel: 'Demo snapshot · 5h ago',
  },
  {
    repository: 'acme-corp/web-console',
    reviewsCount: 84,
    bugsDetected: 52,
    avgQualityScore: 88,
    lastActivityLabel: 'Demo snapshot · 1d ago',
  },
  {
    repository: 'acme-corp/edge-gateway',
    reviewsCount: 46,
    bugsDetected: 33,
    avgQualityScore: 83,
    lastActivityLabel: 'Demo snapshot · 2d ago',
  },
];

export const LANGUAGE_DISTRIBUTION_DEMO: LanguageDistributionItem[] = [
  { language: 'Python', sharePct: 54, reviewsCount: 219, colorHex: '#6366F1' },
  { language: 'TypeScript', sharePct: 24, reviewsCount: 98, colorHex: '#38BDF8' },
  { language: 'Go', sharePct: 14, reviewsCount: 57, colorHex: '#818CF8' },
  { language: 'SQL', sharePct: 8, reviewsCount: 32, colorHex: '#64748B' },
];

export const INITIAL_HISTORY: ReviewHistoryItem[] = [
  {
    id: 'rev-412',
    prNumber: '#412',
    repository: 'acme-corp/checkout-api',
    title: 'Add session lookup helper & diagnostic ping endpoint',
    author: 'maya.lin',
    language: 'python',
    timestamp: '2026-11-18 09:42 UTC',
    qualityScore: 54,
    status: 'blocked',
    criticalCount: 2,
    highCount: 3,
    mediumCount: 1,
    lowCount: 1,
    analysisRun: {
      id: 'run-412',
      title: 'DEMO REPORT — PR #412 Session Lookup Helper',
      fileName: 'services/auth_service.py',
      language: 'python',
      source: 'DEMO DATA',
      timestamp: '2026-11-18 09:42 UTC',
      linesAnalyzed: 31,
      durationMs: 142,
      qualityScore: 54,
      code: CODE_PRESETS[0].code,
      status: 'blocked',
      findings: [
        {
          id: 'f-412-1',
          ruleId: 'SEC-PY-001',
          title: 'SQL String Interpolation in Query Execution',
          severity: 'critical',
          category: 'Security',
          line: 12,
          column: 13,
          lineContent: `query = f"SELECT id, token, expires_at FROM sessions WHERE user_id = '{user_id}'"`,
          description: 'Sample finding: interpolating user_id directly into SQL enables SQL injection.',
          recommendation: 'Use parameterized query placeholders (?, %s) when calling cursor.execute().',
          suggestedFix: `cursor.execute("SELECT id, token, expires_at FROM sessions WHERE user_id = ?", (user_id,))`,
        },
        {
          id: 'f-412-2',
          ruleId: 'SEC-PY-002',
          title: 'Dynamic Code Execution (eval)',
          severity: 'critical',
          category: 'Security',
          line: 28,
          column: 16,
          lineContent: `return eval(output.decode("utf-8"))`,
          description: 'Sample finding: executing subprocess stdout via eval() allows arbitrary code execution.',
          recommendation: 'Parse structured output with json.loads() or return plain text.',
          suggestedFix: `return json.loads(output.decode("utf-8"))`,
        },
        {
          id: 'f-412-3',
          ruleId: 'SEC-GEN-004',
          title: 'Hardcoded Secret Literal',
          severity: 'high',
          category: 'Security',
          line: 5,
          column: 1,
          lineContent: `API_FALLBACK_SECRET = "sk_demo_99182_hardcoded_secret"`,
          description: 'Sample finding: fallback secret literals in source control expose credentials.',
          recommendation: 'Read required secrets strictly from environment variables and fail fast if unset.',
          suggestedFix: `API_FALLBACK_SECRET = os.environ["API_SECRET"]`,
        },
        {
          id: 'f-412-4',
          ruleId: 'REL-PY-010',
          title: 'Mutable Default Function Argument',
          severity: 'high',
          category: 'Reliability',
          line: 7,
          column: 34,
          lineContent: `def get_user_sessions(user_id, active_cache={}):`,
          description: 'Sample finding: default dict is shared across every invocation of get_user_sessions().',
          recommendation: 'Default to None and initialize a fresh dictionary inside the function body.',
          suggestedFix: `def get_user_sessions(user_id, active_cache=None):`,
        },
        {
          id: 'f-412-5',
          ruleId: 'SEC-PY-003',
          title: 'Subprocess Shell Injection Risk',
          severity: 'high',
          category: 'Security',
          line: 26,
          column: 18,
          lineContent: `output = subprocess.check_output(f"ping -c 1 {host}", shell=True)`,
          description: 'Sample finding: passing shell=True with formatted host string allows command injection.',
          recommendation: 'Pass an argument list with shell=False.',
          suggestedFix: `output = subprocess.check_output(["ping", "-c", "1", host], shell=False)`,
        },
        {
          id: 'f-412-6',
          ruleId: 'REL-PY-011',
          title: 'Bare Except Clause',
          severity: 'medium',
          category: 'Reliability',
          line: 29,
          column: 5,
          lineContent: `except:`,
          description: 'Sample finding: bare except catches BaseException including KeyboardInterrupt and SystemExit.',
          recommendation: 'Catch a specific exception class such as (subprocess.SubprocessError, ValueError).',
          suggestedFix: `except (subprocess.SubprocessError, ValueError):`,
        },
      ],
    },
  },
  {
    id: 'rev-409',
    prNumber: '#409',
    repository: 'acme-corp/web-console',
    title: 'Render customer note banner in billing webhook receipt',
    author: 'devon.k',
    language: 'typescript',
    timestamp: '2026-11-18 07:15 UTC',
    qualityScore: 71,
    status: 'changes-requested',
    criticalCount: 0,
    highCount: 1,
    mediumCount: 1,
    lowCount: 0,
    analysisRun: {
      id: 'run-409',
      title: 'DEMO REPORT — PR #409 Billing Webhook Receipt',
      fileName: 'src/api/billing_webhook.ts',
      language: 'typescript',
      source: 'DEMO DATA',
      timestamp: '2026-11-18 07:15 UTC',
      linesAnalyzed: 10,
      durationMs: 96,
      qualityScore: 71,
      code: CODE_PRESETS[2].code,
      status: 'changes-requested',
      findings: [
        {
          id: 'f-409-2',
          ruleId: 'SEC-TS-005',
          title: 'Unsafe DOM HTML Sink (innerHTML)',
          severity: 'high',
          category: 'Security',
          line: 8,
          column: 3,
          lineContent: `container.innerHTML = "<div class='note'>" + customerNote + "</div>";`,
          description: 'Sample finding: writing unsanitized customerNote to innerHTML exposes an XSS vector.',
          recommendation: 'Use textContent on a created DOM node.',
          suggestedFix: `const el = document.createElement('div'); el.className = 'note'; el.textContent = customerNote; container.replaceChildren(el);`,
        },
      ],
    },
  },
  {
    id: 'rev-405',
    prNumber: '#405',
    repository: 'acme-corp/ml-pipeline',
    title: 'Refactor worker batch enqueue and config loader',
    author: 'priya.nair',
    language: 'python',
    timestamp: '2026-11-17 19:20 UTC',
    qualityScore: 76,
    status: 'changes-requested',
    criticalCount: 0,
    highCount: 1,
    mediumCount: 1,
    lowCount: 1,
    analysisRun: {
      id: 'run-405',
      title: 'DEMO REPORT — PR #405 Worker Batch Enqueue',
      fileName: 'workers/worker_pool.py',
      language: 'python',
      source: 'DEMO DATA',
      timestamp: '2026-11-17 19:20 UTC',
      linesAnalyzed: 13,
      durationMs: 114,
      qualityScore: 76,
      code: CODE_PRESETS[1].code,
      status: 'changes-requested',
      findings: [
        {
          id: 'f-405-1',
          ruleId: 'REL-PY-010',
          title: 'Mutable Default Function Argument',
          severity: 'high',
          category: 'Reliability',
          line: 3,
          column: 30,
          lineContent: `def enqueue_tasks(new_items, queue=[]):`,
          description: 'Sample finding: shared list default leaks task items across separate calls.',
          recommendation: 'Set queue=None and assign queue = [] if queue is None.',
          suggestedFix: `def enqueue_tasks(new_items, queue=None):`,
        },
      ],
    },
  },
  {
    id: 'rev-401',
    prNumber: '#401',
    repository: 'acme-corp/edge-gateway',
    title: 'Add session account lookup in Go cache package',
    author: 'tomas.vega',
    language: 'go',
    timestamp: '2026-11-17 14:08 UTC',
    qualityScore: 62,
    status: 'blocked',
    criticalCount: 1,
    highCount: 1,
    mediumCount: 0,
    lowCount: 0,
    analysisRun: {
      id: 'run-401',
      title: 'DEMO REPORT — PR #401 Go Session Cache',
      fileName: 'internal/cache/session_cache.go',
      language: 'go',
      source: 'DEMO DATA',
      timestamp: '2026-11-17 14:08 UTC',
      linesAnalyzed: 16,
      durationMs: 88,
      qualityScore: 62,
      code: CODE_PRESETS[3].code,
      status: 'blocked',
      findings: [
        {
          id: 'f-401-1',
          ruleId: 'SEC-PY-001',
          title: 'SQL String Formatting in QueryRow',
          severity: 'critical',
          category: 'Security',
          line: 9,
          column: 11,
          lineContent: `query := fmt.Sprintf("SELECT account_id FROM accounts WHERE email = '%s'", email)`,
          description: 'Sample finding: constructing SQL with fmt.Sprintf allows SQL injection.',
          recommendation: 'Pass email as a bound query argument: db.QueryRow("... WHERE email = $1", email).',
          suggestedFix: `row := db.QueryRow("SELECT account_id FROM accounts WHERE email = $1", email)`,
        },
      ],
    },
  },
  {
    id: 'rev-398',
    prNumber: '#398',
    repository: 'acme-corp/checkout-api',
    title: 'Parameterize refund ledger export queries',
    author: 'maya.lin',
    language: 'python',
    timestamp: '2026-11-16 17:55 UTC',
    qualityScore: 98,
    status: 'passed',
    criticalCount: 0,
    highCount: 0,
    mediumCount: 0,
    lowCount: 0,
    analysisRun: {
      id: 'run-398',
      title: 'DEMO REPORT — PR #398 Refund Ledger Export',
      fileName: 'services/refund_export.py',
      language: 'python',
      source: 'DEMO DATA',
      timestamp: '2026-11-16 17:55 UTC',
      linesAnalyzed: 10,
      durationMs: 79,
      qualityScore: 98,
      code: `import sqlite3

def fetch_refunds(conn: sqlite3.Connection, org_id: str) -> list[tuple]:
    with conn:
        cursor = conn.execute(
            "SELECT id, amount_cents, created_at FROM refunds WHERE org_id = ?",
            (org_id,),
        )
        return cursor.fetchall()
`,
      status: 'passed',
      findings: [],
    },
  },
];

export const INITIAL_DEMO_REPOS: DemoRepository[] = [
  {
    id: 'repo-1',
    fullName: 'acme-corp/checkout-api',
    defaultBranch: 'main',
    primaryLanguage: 'python',
    autoReviewEnabled: true,
    blockOnCritical: true,
    lastSyncedLabel: 'DEMO DATA (not live)',
    openPrCount: 7,
  },
  {
    id: 'repo-2',
    fullName: 'acme-corp/ml-pipeline',
    defaultBranch: 'main',
    primaryLanguage: 'python',
    autoReviewEnabled: true,
    blockOnCritical: true,
    lastSyncedLabel: 'DEMO DATA (not live)',
    openPrCount: 4,
  },
  {
    id: 'repo-3',
    fullName: 'acme-corp/web-console',
    defaultBranch: 'main',
    primaryLanguage: 'typescript',
    autoReviewEnabled: true,
    blockOnCritical: false,
    lastSyncedLabel: 'DEMO DATA (not live)',
    openPrCount: 5,
  },
  {
    id: 'repo-4',
    fullName: 'acme-corp/edge-gateway',
    defaultBranch: 'main',
    primaryLanguage: 'go',
    autoReviewEnabled: false,
    blockOnCritical: true,
    lastSyncedLabel: 'DEMO DATA (not live)',
    openPrCount: 2,
  },
];

export const INITIAL_MERGE_QUEUE: MergeQueueEntry[] = [
  {
    id: 'mq-1',
    position: 1,
    prNumber: '#414',
    title: 'Enforce strict CSRF token TTL validation',
    repository: 'acme-corp/checkout-api',
    author: 'priya.nair',
    ciStatus: 'passing',
    prismGate: 'passed',
    estimatedWait: '~2m',
  },
  {
    id: 'mq-2',
    position: 2,
    prNumber: '#412',
    title: 'Add session lookup helper & diagnostic ping endpoint',
    repository: 'acme-corp/checkout-api',
    author: 'maya.lin',
    ciStatus: 'passing',
    prismGate: 'blocked',
    estimatedWait: 'Paused',
    blockedReason: 'DEMO DATA: 2 Critical sample findings',
  },
  {
    id: 'mq-3',
    position: 3,
    prNumber: '#409',
    title: 'Render customer note banner in billing webhook receipt',
    repository: 'acme-corp/web-console',
    author: 'devon.k',
    ciStatus: 'running',
    prismGate: 'blocked',
    estimatedWait: 'Paused',
    blockedReason: 'DEMO DATA: 1 High XSS sink sample finding',
  },
  {
    id: 'mq-4',
    position: 4,
    prNumber: '#415',
    title: 'Add batch index migration for invoice ledger',
    repository: 'acme-corp/checkout-api',
    author: 'tomas.vega',
    ciStatus: 'running',
    prismGate: 'pending',
    estimatedWait: '~5m',
  },
];

export const INITIAL_API_KEYS: DemoApiKey[] = [
  {
    id: 'key-1',
    label: 'CI Runner — DEMO DATA Placeholder',
    prefix: 'prism_demo_ci_8f91',
    createdAt: '2026-10-04',
    lastUsed: 'DEMO DATA (unused)',
    scope: 'write:analyze',
  },
  {
    id: 'key-2',
    label: 'Metrics Export — DEMO DATA Read-Only',
    prefix: 'prism_demo_ro_3a14',
    createdAt: '2026-10-19',
    lastUsed: 'DEMO DATA (unused)',
    scope: 'read:reviews',
  },
];

export const INITIAL_WEBHOOKS: DemoWebhook[] = [
  {
    id: 'wh-1',
    url: 'https://hooks.example.internal/prism/pr-events',
    events: ['review.completed', 'gate.blocked'],
    active: true,
    lastDeliveryStatus: 'DEMO DATA (not live)',
    lastDeliveryTime: '2026-11-18 09:42 UTC',
  },
  {
    id: 'wh-2',
    url: 'https://alerts.example.internal/security-triage',
    events: ['finding.critical'],
    active: false,
    lastDeliveryStatus: 'Paused (DEMO DATA)',
    lastDeliveryTime: '2026-11-14 16:10 UTC',
  },
];

export const INITIAL_ORG_SETTINGS: OrgSettings = {
  orgName: 'Acme Engineering (DEMO DATA)',
  slug: 'acme-eng-demo',
  defaultLanguage: 'python',
  failThreshold: 'high',
  inlineComments: true,
  scanPullRequestsOnly: false,
  retentionDays: 90,
  digestFrequency: 'daily',
};
