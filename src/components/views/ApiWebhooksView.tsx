import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Check,
  Copy,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  RotateCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Webhook,
} from 'lucide-react';
import type {
  ApiKeyScope,
  CreatedDeveloperApiKeyResponse,
  DeveloperApiKeySummary,
  DeveloperWebhookEndpoint,
  WebhookDeliveryRecord,
  WebhookDeliveryStatus,
  WebhookEventType,
} from '../../types';
import {
  createDeveloperApiKey,
  createDeveloperWebhook,
  deleteDeveloperWebhook,
  fetchDeveloperApiKeys,
  fetchDeveloperWebhooks,
  fetchWebhookDeliveries,
  revokeDeveloperApiKey,
  rotateDeveloperWebhookSecret,
  testDeveloperWebhook,
  updateDeveloperWebhook,
} from '../../services/prismApi';

type DeveloperTabId = 'keys' | 'webhooks' | 'docs';

const AVAILABLE_SCOPES: Array<{
  id: ApiKeyScope;
  label: string;
  description: string;
}> = [
  {
    id: 'reviews:read',
    label: 'reviews:read',
    description: 'List saved code reviews, read AST review details, and compare saved runs.',
  },
  {
    id: 'pull_requests:read',
    label: 'pull_requests:read',
    description: 'Read persisted PR differential analyses and merge-readiness assessments.',
  },
  {
    id: 'insights:read',
    label: 'insights:read',
    description: 'Query organization-level security, coverage, and readiness metrics.',
  },
];

const AVAILABLE_WEBHOOK_EVENTS: Array<{
  id: WebhookEventType;
  label: string;
  description: string;
}> = [
  {
    id: 'review.completed',
    label: 'review.completed',
    description: 'Emitted when a standalone code analysis run completes and is saved to persistent storage.',
  },
  {
    id: 'pull_request.review.completed',
    label: 'pull_request.review.completed',
    description: 'Emitted when a commit-pinned PR AST & differential analysis finishes.',
  },
  {
    id: 'readiness.assessed',
    label: 'readiness.assessed',
    description: 'Emitted when a deterministic PR merge-readiness assessment is computed.',
  },
  {
    id: 'readiness.changed',
    label: 'readiness.changed',
    description: 'Emitted when PR readiness status or risk score changes vs the prior run.',
  },
];

const EXPIRATION_OPTIONS: Array<{ value: string; label: string; days: number | null }> = [
  { value: '30', label: '30 days', days: 30 },
  { value: '90', label: '90 days (Recommended)', days: 90 },
  { value: '180', label: '180 days', days: 180 },
  { value: '365', label: '365 days', days: 365 },
  { value: 'never', label: 'No expiration', days: null },
];

function formatUtcTimestamp(iso: string | null): string {
  if (!iso) return '—';
  return iso.replace('T', ' ').slice(0, 16) + ' UTC';
}

export const ApiWebhooksView: React.FC = () => {
  const [activeTab, setActiveTab] = useState<DeveloperTabId>('keys');

  // API Keys State
  const [keys, setKeys] = useState<DeveloperApiKeySummary[]>([]);
  const [keysLoading, setKeysLoading] = useState(true);
  const [keysError, setKeysError] = useState<string | null>(null);
  const [newKeyLabel, setNewKeyLabel] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<ApiKeyScope[]>([
    'reviews:read',
    'pull_requests:read',
  ]);
  const [expirationOption, setExpirationOption] = useState<string>('90');
  const [rateLimitPerMin, setRateLimitPerMin] = useState<number>(60);
  const [creatingKey, setCreatingKey] = useState(false);
  const [revokingKeyId, setRevokingKeyId] = useState<string | null>(null);
  const [newlyCreatedKey, setNewlyCreatedKey] =
    useState<CreatedDeveloperApiKeyResponse | null>(null);

  // Webhooks & Deliveries State
  const [webhooks, setWebhooks] = useState<DeveloperWebhookEndpoint[]>([]);
  const [deliveries, setDeliveries] = useState<WebhookDeliveryRecord[]>([]);
  const [webhooksLoading, setWebhooksLoading] = useState(true);
  const [webhooksError, setWebhooksError] = useState<string | null>(null);
  const [newWebhookUrl, setNewWebhookUrl] = useState('');
  const [newWebhookDesc, setNewWebhookDesc] = useState('');
  const [selectedEvents, setSelectedEvents] = useState<WebhookEventType[]>([
    'pull_request.review.completed',
    'readiness.changed',
  ]);
  const [creatingWebhook, setCreatingWebhook] = useState(false);
  const [revealedSecretBanner, setRevealedSecretBanner] = useState<{
    title: string;
    signingSecret: string;
    warning: string;
    webhookUrl: string;
  } | null>(null);
  const [busyWebhookId, setBusyWebhookId] = useState<string | null>(null);
  const [confirmRotateId, setConfirmRotateId] = useState<string | null>(null);
  const [deliveryFilterWebhookId, setDeliveryFilterWebhookId] = useState<string>('');
  const [deliveryFilterStatus, setDeliveryFilterStatus] = useState<string>('');
  const [copiedMarker, setCopiedMarker] = useState<string | null>(null);

  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://your-prism-instance.example';

  const loadKeys = useCallback(async () => {
    setKeysLoading(true);
    setKeysError(null);
    const res = await fetchDeveloperApiKeys();
    if (res.ok) {
      setKeys(res.keys);
    } else {
      setKeysError(res.message);
    }
    setKeysLoading(false);
  }, []);

  const loadWebhooksAndDeliveries = useCallback(async () => {
    setWebhooksLoading(true);
    setWebhooksError(null);
    const [whRes, dlvRes] = await Promise.all([
      fetchDeveloperWebhooks(),
      fetchWebhookDeliveries({
        webhookId: deliveryFilterWebhookId || undefined,
        status: (deliveryFilterStatus as WebhookDeliveryStatus) || undefined,
        limit: 40,
      }),
    ]);

    if (whRes.ok) {
      setWebhooks(whRes.webhooks);
    } else {
      setWebhooksError(whRes.message);
    }
    if (dlvRes.ok) {
      setDeliveries(dlvRes.deliveries);
    } else if (whRes.ok) {
      setWebhooksError(dlvRes.message);
    }
    setWebhooksLoading(false);
  }, [deliveryFilterStatus, deliveryFilterWebhookId]);

  useEffect(() => {
    void loadKeys();
  }, [loadKeys]);

  useEffect(() => {
    void loadWebhooksAndDeliveries();
  }, [loadWebhooksAndDeliveries]);

  const copyValue = async (marker: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMarker(marker);
      setTimeout(() => setCopiedMarker(null), 1800);
    } catch {
      // Clipboard may be restricted in non-focused iframes
    }
  };

  const toggleScope = (scope: ApiKeyScope) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope]
    );
  };

  const toggleWebhookEvent = (eventType: WebhookEventType) => {
    setSelectedEvents((prev) =>
      prev.includes(eventType) ? prev.filter((e) => e !== eventType) : [...prev, eventType]
    );
  };

  const handleCreateApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const label = newKeyLabel.trim();
    if (!label) {
      setKeysError('Enter a descriptive label for the API key.');
      return;
    }
    if (selectedScopes.length === 0) {
      setKeysError('Select at least one permission scope.');
      return;
    }

    const expOption = EXPIRATION_OPTIONS.find((o) => o.value === expirationOption);
    setCreatingKey(true);
    setKeysError(null);
    const res = await createDeveloperApiKey({
      label,
      scopes: selectedScopes,
      expiresInDays: expOption ? expOption.days : 90,
      rateLimitPerMin,
    });
    setCreatingKey(false);

    if (!res.ok) {
      setKeysError(res.message);
      return;
    }

    setNewlyCreatedKey(res.created);
    setNewKeyLabel('');
    setKeys((prev) => [res.created.key, ...prev]);
  };

  const handleRevokeKey = async (keyId: string) => {
    setRevokingKeyId(keyId);
    setKeysError(null);
    const res = await revokeDeveloperApiKey(keyId);
    setRevokingKeyId(null);
    if (!res.ok) {
      setKeysError(res.message);
      return;
    }
    setKeys((prev) => prev.map((k) => (k.keyId === keyId ? res.key : k)));
  };

  const handleCreateWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    const url = newWebhookUrl.trim();
    if (!url) {
      setWebhooksError('Enter an HTTPS webhook target URL.');
      return;
    }
    if (selectedEvents.length === 0) {
      setWebhooksError('Select at least one webhook event subscription.');
      return;
    }

    setCreatingWebhook(true);
    setWebhooksError(null);
    const res = await createDeveloperWebhook({
      url,
      description: newWebhookDesc.trim() || undefined,
      events: selectedEvents,
    });
    setCreatingWebhook(false);

    if (!res.ok) {
      setWebhooksError(res.message);
      return;
    }

    setRevealedSecretBanner({
      title: 'Webhook Signing Secret Issued (Shown Once)',
      signingSecret: res.created.signingSecret,
      warning: res.created.oneTimeWarning,
      webhookUrl: res.created.webhook.url,
    });
    setNewWebhookUrl('');
    setNewWebhookDesc('');
    setWebhooks((prev) => [res.created.webhook, ...prev]);
  };

  const handleToggleWebhook = async (wh: DeveloperWebhookEndpoint) => {
    setBusyWebhookId(wh.webhookId);
    setWebhooksError(null);
    const res = await updateDeveloperWebhook(wh.webhookId, { active: !wh.active });
    setBusyWebhookId(null);
    if (!res.ok) {
      setWebhooksError(res.message);
      return;
    }
    setWebhooks((prev) => prev.map((item) => (item.webhookId === wh.webhookId ? res.webhook : item)));
  };

  const handleRotateSecret = async (wh: DeveloperWebhookEndpoint) => {
    setBusyWebhookId(wh.webhookId);
    setConfirmRotateId(null);
    setWebhooksError(null);
    const res = await rotateDeveloperWebhookSecret(wh.webhookId);
    setBusyWebhookId(null);
    if (!res.ok) {
      setWebhooksError(res.message);
      return;
    }
    setRevealedSecretBanner({
      title: 'Webhook Signing Secret Rotated (Shown Once)',
      signingSecret: res.rotated.signingSecret,
      warning: res.rotated.oneTimeWarning,
      webhookUrl: res.rotated.webhook.url,
    });
    setWebhooks((prev) =>
      prev.map((item) => (item.webhookId === wh.webhookId ? res.rotated.webhook : item))
    );
  };

  const handleTestWebhook = async (wh: DeveloperWebhookEndpoint) => {
    setBusyWebhookId(wh.webhookId);
    setWebhooksError(null);
    const res = await testDeveloperWebhook(wh.webhookId);
    setBusyWebhookId(null);
    if (!res.ok) {
      setWebhooksError(res.message);
      return;
    }
    await loadWebhooksAndDeliveries();
  };

  const handleDeleteWebhook = async (wh: DeveloperWebhookEndpoint) => {
    setBusyWebhookId(wh.webhookId);
    setWebhooksError(null);
    const res = await deleteDeveloperWebhook(wh.webhookId);
    setBusyWebhookId(null);
    if (!res.ok) {
      setWebhooksError(res.message);
      return;
    }
    setWebhooks((prev) => prev.filter((item) => item.webhookId !== wh.webhookId));
    setDeliveries((prev) => prev.filter((d) => d.webhookId !== wh.webhookId));
  };

  const activeKeysCount = keys.filter((k) => k.status === 'active').length;
  const revokedOrExpiredCount = keys.length - activeKeysCount;
  const activeWebhooksCount = webhooks.filter((w) => w.active).length;
  const failedDeliveriesCount = deliveries.filter((d) => d.status === 'failed').length;

  return (
    <div className="space-y-6">
      {/* Header & Tabs */}
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs font-mono text-[#38BDF8]">
            <Lock className="h-3.5 w-3.5" aria-hidden="true" />
            <span>REST API v1 · SHA-256 Key Hashing · HMAC-SHA256 Signed Webhooks</span>
          </div>
          <h2 className="font-display text-2xl font-bold text-slate-50">
            Developer API &amp; Webhooks
          </h2>
          <p className="text-sm text-slate-400">
            Provision scoped read-only API keys, subscribe to signed review &amp; merge-readiness events, and inspect delivery logs.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Developer API sections"
          className="inline-flex bg-[#0F172A] border border-[#1E293B] rounded-lg p-1 self-start"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'keys'}
            onClick={() => setActiveTab('keys')}
            className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-md text-xs font-medium transition-colors ${
              activeTab === 'keys'
                ? 'bg-[#6366F1] text-white'
                : 'text-slate-300 hover:text-white hover:bg-[#1E293B]/60'
            }`}
          >
            <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
            <span>API Keys</span>
            <span className="font-mono text-[11px] opacity-80">{activeKeysCount}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'webhooks'}
            onClick={() => setActiveTab('webhooks')}
            className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-md text-xs font-medium transition-colors ${
              activeTab === 'webhooks'
                ? 'bg-[#6366F1] text-white'
                : 'text-slate-300 hover:text-white hover:bg-[#1E293B]/60'
            }`}
          >
            <Webhook className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Webhooks &amp; Deliveries</span>
            <span className="font-mono text-[11px] opacity-80">{activeWebhooksCount}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'docs'}
            onClick={() => setActiveTab('docs')}
            className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-md text-xs font-medium transition-colors ${
              activeTab === 'docs'
                ? 'bg-[#6366F1] text-white'
                : 'text-slate-300 hover:text-white hover:bg-[#1E293B]/60'
            }`}
          >
            <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
            <span>API Documentation</span>
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4">
          <div className="text-xs text-slate-400">Active API Keys</div>
          <div className="mt-1 font-display text-2xl font-bold text-slate-50 tabular-nums">
            {activeKeysCount}
          </div>
          <div className="mt-1 text-[11px] font-mono text-slate-500">
            {revokedOrExpiredCount} revoked or expired
          </div>
        </div>

        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4">
          <div className="text-xs text-slate-400">Active Webhooks</div>
          <div className="mt-1 font-display text-2xl font-bold text-slate-50 tabular-nums">
            {activeWebhooksCount}
          </div>
          <div className="mt-1 text-[11px] font-mono text-slate-500">
            {webhooks.length} registered HTTPS targets
          </div>
        </div>

        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4">
          <div className="text-xs text-slate-400">Recent Deliveries</div>
          <div className="mt-1 font-display text-2xl font-bold text-slate-50 tabular-nums">
            {deliveries.length}
          </div>
          <div className="mt-1 text-[11px] font-mono text-slate-500">
            {failedDeliveriesCount} failed after bounded retries
          </div>
        </div>

        <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-4">
          <div className="text-xs text-slate-400">GitHub Access Posture</div>
          <div className="mt-1 font-display text-lg font-semibold text-emerald-400">
            Strictly Read-Only
          </div>
          <div className="mt-1 text-[11px] font-mono text-slate-500">
            GET-only · Zero repo writes
          </div>
        </div>
      </div>

      {/* TAB 1: API KEYS */}
      {activeTab === 'keys' && (
        <div className="space-y-6">
          {keysError && (
            <div
              role="alert"
              className="bg-rose-950/40 border border-rose-500/40 rounded-xl p-4 flex items-start gap-3 text-sm text-rose-200"
            >
              <ShieldAlert className="h-5 w-5 text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{keysError}</span>
            </div>
          )}

          {newlyCreatedKey && (
            <div className="bg-emerald-950/30 border border-emerald-500/40 rounded-xl p-5 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-emerald-300 font-semibold text-sm">
                  <ShieldCheck className="h-5 w-5 shrink-0" aria-hidden="true" />
                  <span>API Key Generated — Copy Now (Shown Once)</span>
                </div>
                <button
                  type="button"
                  onClick={() => setNewlyCreatedKey(null)}
                  className="text-xs text-slate-400 hover:text-slate-200 self-start sm:self-auto"
                >
                  Dismiss
                </button>
              </div>
              <p className="text-xs text-emerald-100/80">{newlyCreatedKey.oneTimeWarning}</p>
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                <code className="flex-1 bg-[#0B0F19] border border-emerald-500/30 rounded-lg px-3.5 py-2.5 font-mono text-xs text-cyan-300 break-all select-all">
                  {newlyCreatedKey.plaintextKey}
                </code>
                <button
                  type="button"
                  onClick={() => copyValue('new-api-key', newlyCreatedKey.plaintextKey)}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-lg bg-[#6366F1] hover:bg-indigo-500 text-white text-xs font-medium shrink-0"
                >
                  {copiedMarker === 'new-api-key' ? (
                    <>
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Copy Secret Key</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          )}

          {/* Create Key Card */}
          <form
            onSubmit={handleCreateApiKey}
            className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-5"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="font-display text-base font-semibold text-slate-100">
                  Issue Scoped API Key
                </h3>
                <p className="text-xs text-slate-400">
                  Keys are generated server-side using CSPRNG and stored exclusively as SHA-256 digests.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="space-y-1.5">
                <label htmlFor="api-key-label" className="block text-xs font-medium text-slate-300">
                  Key Label
                </label>
                <input
                  id="api-key-label"
                  type="text"
                  value={newKeyLabel}
                  onChange={(e) => setNewKeyLabel(e.target.value)}
                  placeholder="e.g. GitHub Actions CI Reporter"
                  maxLength={120}
                  className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="api-key-expiry" className="block text-xs font-medium text-slate-300">
                  Expiration
                </label>
                <select
                  id="api-key-expiry"
                  value={expirationOption}
                  onChange={(e) => setExpirationOption(e.target.value)}
                  className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
                >
                  {EXPIRATION_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="api-key-ratelimit" className="block text-xs font-medium text-slate-300">
                  Rate Limit (requests / min)
                </label>
                <select
                  id="api-key-ratelimit"
                  value={rateLimitPerMin}
                  onChange={(e) => setRateLimitPerMin(Number(e.target.value))}
                  className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
                >
                  <option value={30}>30 req / min</option>
                  <option value={60}>60 req / min (Default)</option>
                  <option value={120}>120 req / min</option>
                  <option value={300}>300 req / min</option>
                </select>
              </div>
            </div>

            <div className="space-y-2">
              <div className="text-xs font-medium text-slate-300">Permission Scopes</div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {AVAILABLE_SCOPES.map((scope) => {
                  const checked = selectedScopes.includes(scope.id);
                  return (
                    <label
                      key={scope.id}
                      className={`flex items-start gap-2.5 p-3 rounded-lg border cursor-pointer transition-colors ${
                        checked
                          ? 'bg-[#6366F1]/10 border-[#6366F1]/50'
                          : 'bg-[#0B0F19] border-[#1E293B] hover:border-slate-700'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleScope(scope.id)}
                        className="mt-0.5 rounded border-slate-600 bg-[#0B0F19] text-[#6366F1] focus:ring-[#38BDF8]"
                      />
                      <div className="space-y-0.5">
                        <div className="font-mono text-xs text-[#38BDF8]">{scope.label}</div>
                        <div className="text-[11px] text-slate-400 leading-snug">
                          {scope.description}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={creatingKey}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-medium"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{creatingKey ? 'Generating Key...' : 'Generate API Key'}</span>
              </button>
            </div>
          </form>

          {/* Issued API Keys List */}
          <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#1E293B] flex items-center justify-between gap-4">
              <div>
                <h3 className="font-display text-base font-semibold text-slate-100">
                  Issued API Keys
                </h3>
                <p className="text-xs text-slate-400">
                  Only public key prefixes and scopes are persisted for inspection.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void loadKeys()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-xs text-slate-300"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${keysLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
                <span>Refresh</span>
              </button>
            </div>

            {keysLoading ? (
              <div className="px-5 py-8 text-center text-xs text-slate-400">
               Loading issued API keys from persistent storage...
              </div>
            ) : keys.length === 0 ? (
              <div className="px-5 py-8 text-center space-y-1">
                <div className="text-sm font-medium text-slate-200">No API keys issued yet</div>
                <p className="text-xs text-slate-400">
                  Create a scoped API key above to query reviews, PR differentials, readiness, or organization insights.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-[#1E293B]">
                {keys.map((key) => (
                  <div
                    key={key.keyId}
                    className="px-5 py-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
                  >
                    <div className="space-y-1.5 min-w-0">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span className="text-sm font-medium text-slate-100">{key.label}</span>
                        <span
                          className={`px-2 py-0.5 rounded text-[11px] font-mono uppercase ${
                            key.status === 'active'
                              ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                              : key.status === 'revoked'
                              ? 'bg-rose-500/15 text-rose-300 border border-rose-500/30'
                              : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                          }`}
                        >
                          {key.status}
                        </span>
                        <span className="font-mono text-xs text-[#38BDF8]">
                          {key.scopes.join(' · ')}
                        </span>
                      </div>
                      <div className="font-mono text-xs text-slate-400 flex flex-wrap gap-x-3 gap-y-1">
                        <span>{key.keyPrefix}_••••</span>
                        <span>Limit: {key.rateLimitPerMin}/min</span>
                        <span>Created: {formatUtcTimestamp(key.createdAt)}</span>
                        <span>
                          Expires: {key.expiresAt ? formatUtcTimestamp(key.expiresAt) : 'Never'}
                        </span>
                        <span>
                          Last used: {key.lastUsedAt ? formatUtcTimestamp(key.lastUsedAt) : 'Never'}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        disabled={key.status !== 'active' || revokingKeyId === key.keyId}
                        onClick={() => void handleRevokeKey(key.keyId)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:border-rose-500/40 hover:text-rose-300 disabled:opacity-40 disabled:pointer-events-none text-xs text-slate-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>
                          {key.status === 'revoked'
                            ? 'Revoked'
                            : revokingKeyId === key.keyId
                            ? 'Revoking...'
                            : 'Revoke Key'}
                        </span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: WEBHOOKS & DELIVERIES */}
      {activeTab === 'webhooks' && (
        <div className="space-y-6">
          {webhooksError && (
            <div
              role="alert"
              className="bg-rose-950/40 border border-rose-500/40 rounded-xl p-4 flex items-start gap-3 text-sm text-rose-200"
            >
              <AlertTriangle className="h-5 w-5 text-rose-400 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{webhooksError}</span>
            </div>
          )}

          {revealedSecretBanner && (
            <div className="bg-emerald-950/30 border border-emerald-500/40 rounded-xl p-5 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-emerald-300 font-semibold text-sm">
                  <ShieldCheck className="h-5 w-5 shrink-0" aria-hidden="true" />
                  <span>{revealedSecretBanner.title}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setRevealedSecretBanner(null)}
                  className="text-xs text-slate-400 hover:text-slate-200"
                >
                  Dismiss
                </button>
              </div>
              <div className="text-xs text-slate-300 font-mono truncate">
                Target: {revealedSecretBanner.webhookUrl}
              </div>
              <p className="text-xs text-emerald-100/80">{revealedSecretBanner.warning}</p>
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                <code className="flex-1 bg-[#0B0F19] border border-emerald-500/30 rounded-lg px-3.5 py-2.5 font-mono text-xs text-cyan-300 break-all select-all">
                  {revealedSecretBanner.signingSecret}
                </code>
                <button
                  type="button"
                  onClick={() =>
                    copyValue('webhook-secret', revealedSecretBanner.signingSecret)
                  }
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-lg bg-[#6366F1] hover:bg-indigo-500 text-white text-xs font-medium shrink-0"
                >
                  {copiedMarker === 'webhook-secret' ? (
                    <>
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Copy Signing Secret</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          )}

          {/* Register Webhook Form */}
          <form
            onSubmit={handleCreateWebhook}
            className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-5"
          >
            <div>
              <h3 className="font-display text-base font-semibold text-slate-100">
                Register Signed Webhook Endpoint
              </h3>
              <p className="text-xs text-slate-400">
                HTTPS endpoints only (private, loopback, and metadata IP ranges are blocked). Requests include <code className="font-mono text-slate-300">X-PRism-Signature</code> HMAC-SHA256 headers and retry with bounded exponential backoff.
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label htmlFor="webhook-url" className="block text-xs font-medium text-slate-300">
                  Target HTTPS URL
                </label>
                <input
                  id="webhook-url"
                  type="url"
                  value={newWebhookUrl}
                  onChange={(e) => setNewWebhookUrl(e.target.value)}
                  placeholder="https://ci.your-company.com/webhooks/prism"
                  className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 font-mono text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="webhook-desc" className="block text-xs font-medium text-slate-300">
                  Description (Optional)
                </label>
                <input
                  id="webhook-desc"
                  type="text"
                  value={newWebhookDesc}
                  onChange={(e) => setNewWebhookDesc(e.target.value)}
                  placeholder="e.g. Security Slack & PagerDuty bridge"
                  maxLength={200}
                  className="w-full bg-[#0B0F19] border border-[#1E293B] rounded-lg px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
                />
              </div>
            </div>

            <div className="space-y-2">
              <div className="text-xs font-medium text-slate-300">Subscribed Events</div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {AVAILABLE_WEBHOOK_EVENTS.map((ev) => {
                  const checked = selectedEvents.includes(ev.id);
                  return (
                    <label
                      key={ev.id}
                      className={`flex items-start gap-2.5 p-3 rounded-lg border cursor-pointer transition-colors ${
                        checked
                          ? 'bg-[#6366F1]/10 border-[#6366F1]/50'
                          : 'bg-[#0B0F19] border-[#1E293B] hover:border-slate-700'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleWebhookEvent(ev.id)}
                        className="mt-0.5 rounded border-slate-600 bg-[#0B0F19] text-[#6366F1] focus:ring-[#38BDF8]"
                      />
                      <div className="space-y-0.5">
                        <div className="font-mono text-xs text-[#38BDF8]">{ev.label}</div>
                        <div className="text-[11px] text-slate-400 leading-snug">
                          {ev.description}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={creatingWebhook}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#6366F1] hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-medium"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{creatingWebhook ? 'Registering...' : 'Register Webhook'}</span>
              </button>
            </div>
          </form>

          {/* Webhook Endpoints List */}
          <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#1E293B] flex items-center justify-between gap-4">
              <div>
                <h3 className="font-display text-base font-semibold text-slate-100">
                  Registered Webhook Endpoints
                </h3>
                <p className="text-xs text-slate-400">
                  Manage active subscriptions, dispatch signed test events, or rotate HMAC signing secrets.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void loadWebhooksAndDeliveries()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] text-xs text-slate-300"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${webhooksLoading ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>Refresh</span>
              </button>
            </div>

            {webhooksLoading ? (
              <div className="px-5 py-8 text-center text-xs text-slate-400">
                Loading webhook endpoints...
              </div>
            ) : webhooks.length === 0 ? (
              <div className="px-5 py-8 text-center space-y-1">
                <div className="text-sm font-medium text-slate-200">
                  No webhook endpoints registered
                </div>
                <p className="text-xs text-slate-400">
                  Register an HTTPS receiver above to receive signed notifications when reviews or readiness checks complete.
                </p>
              </div>
            ) : (
              <div className="divide-y divide-[#1E293B]">
                {webhooks.map((wh) => {
                  const isBusy = busyWebhookId === wh.webhookId;
                  return (
                    <div key={wh.webhookId} className="px-5 py-4 space-y-3">
                      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-xs text-slate-100 break-all">
                              {wh.url}
                            </span>
                            <span
                              className={`px-2 py-0.5 rounded text-[11px] font-mono uppercase ${
                                wh.active
                                  ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                                  : 'bg-slate-700/40 text-slate-300 border border-slate-600/50'
                              }`}
                            >
                              {wh.active ? 'active' : 'paused'}
                            </span>
                          </div>
                          {wh.description && (
                            <div className="text-xs text-slate-400">{wh.description}</div>
                          )}
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono text-slate-400">
                            <span className="text-[#38BDF8]">{wh.events.join(', ')}</span>
                            <span>Secret: {wh.secretPrefix}••••</span>
                            {wh.secretRotatedAt && (
                              <span>Rotated: {formatUtcTimestamp(wh.secretRotatedAt)}</span>
                            )}
                            <span>
                              Last delivery:{' '}
                              {wh.lastDeliveryStatus
                                ? `${wh.lastDeliveryStatus}${wh.lastHttpStatus ? ` (${wh.lastHttpStatus})` : ''}`
                                : 'none'}
                            </span>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleTestWebhook(wh)}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] disabled:opacity-50 text-xs font-medium text-slate-200"
                          >
                            <Send className="h-3.5 w-3.5 text-[#38BDF8]" aria-hidden="true" />
                            <span>{isBusy ? 'Sending...' : 'Send Signed Test'}</span>
                          </button>

                          {confirmRotateId === wh.webhookId ? (
                            <div className="inline-flex items-center gap-1.5 bg-amber-950/40 border border-amber-500/40 rounded-lg px-2.5 py-1">
                              <span className="text-[11px] text-amber-200">Rotate now?</span>
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => void handleRotateSecret(wh)}
                                className="text-[11px] font-medium text-amber-300 hover:underline"
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmRotateId(null)}
                                className="text-[11px] text-slate-400 hover:text-slate-200"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => setConfirmRotateId(wh.webhookId)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#1E293B] bg-[#0B0F19] hover:bg-[#1E293B] disabled:opacity-50 text-xs text-slate-200"
                            >
                              <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Rotate Secret</span>
                            </button>
                          )}

                          <button
                            type="button"
                            role="switch"
                            aria-checked={wh.active}
                            aria-label={`Toggle webhook ${wh.url}`}
                            disabled={isBusy}
                            onClick={() => void handleToggleWebhook(wh)}
                            className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#38BDF8] ${
                              wh.active ? 'bg-[#6366F1]' : 'bg-[#1E293B]'
                            }`}
                          >
                            <span
                              className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                                wh.active ? 'translate-x-6' : 'translate-x-1'
                              }`}
                            />
                          </button>

                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleDeleteWebhook(wh)}
                            aria-label={`Delete webhook ${wh.url}`}
                            className="p-2 rounded-lg border border-[#1E293B] hover:border-rose-500/40 text-slate-400 hover:text-rose-400 transition-colors"
                          >
                            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Delivery History & Failure Visibility */}
          <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl overflow-hidden">
            <div className="px-5 py-4 border-b border-[#1E293B] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="font-display text-base font-semibold text-slate-100">
                  Delivery History &amp; Retry Diagnostics
                </h3>
                <p className="text-xs text-slate-400">
                  Persisted outbound delivery attempts with bounded exponential backoff status and HTTP failure details.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="Filter deliveries by webhook"
                  value={deliveryFilterWebhookId}
                  onChange={(e) => setDeliveryFilterWebhookId(e.target.value)}
                  className="bg-[#0B0F19] border border-[#1E293B] rounded-lg px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
                >
                  <option value="">All webhooks</option>
                  {webhooks.map((w) => (
                    <option key={w.webhookId} value={w.webhookId}>
                      {w.url}
                    </option>
                  ))}
                </select>

                <select
                  aria-label="Filter deliveries by status"
                  value={deliveryFilterStatus}
                  onChange={(e) => setDeliveryFilterStatus(e.target.value)}
                  className="bg-[#0B0F19] border border-[#1E293B] rounded-lg px-2.5 py-1.5 text-xs text-slate-200 focus:outline-none focus:ring-2 focus:ring-[#38BDF8]"
                >
                  <option value="">All statuses</option>
                  <option value="delivered">Delivered</option>
                  <option value="retrying">Retrying</option>
                  <option value="failed">Failed</option>
                  <option value="pending">Pending</option>
                </select>
              </div>
            </div>

            {deliveries.length === 0 ? (
              <div className="px-5 py-8 text-center text-xs text-slate-400">
                No webhook deliveries recorded yet. Send a signed test event or complete a review run to inspect delivery telemetry.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[#1E293B] bg-[#0B0F19]/60 text-[11px] font-mono uppercase text-slate-400">
                      <th className="px-4 py-2.5">Event</th>
                      <th className="px-4 py-2.5">Target</th>
                      <th className="px-4 py-2.5">Status</th>
                      <th className="px-4 py-2.5">Attempts</th>
                      <th className="px-4 py-2.5">Result / Error</th>
                      <th className="px-4 py-2.5">Latency</th>
                      <th className="px-4 py-2.5">Timestamp</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1E293B] text-xs">
                    {deliveries.map((dlv) => (
                      <tr key={dlv.deliveryId} className="hover:bg-[#1E293B]/30">
                        <td className="px-4 py-3 font-mono text-[#38BDF8] whitespace-nowrap">
                          {dlv.eventType}
                        </td>
                        <td className="px-4 py-3 font-mono text-slate-300 max-w-[240px] truncate">
                          {dlv.webhookUrl}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <span
                            className={`px-2 py-0.5 rounded font-mono text-[11px] uppercase ${
                              dlv.status === 'delivered'
                                ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                                : dlv.status === 'failed'
                                ? 'bg-rose-500/15 text-rose-300 border border-rose-500/30'
                                : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                            }`}
                          >
                            {dlv.status}
                          </span>
                        </td>
                        <td className="px-4 py-3 font-mono text-slate-300 tabular-nums whitespace-nowrap">
                          {dlv.attemptCount}/{dlv.maxAttempts}
                        </td>
                        <td className="px-4 py-3 text-slate-300 max-w-[300px]">
                          {dlv.status === 'delivered' ? (
                            <span className="font-mono text-emerald-300">
                              HTTP {dlv.httpStatus}
                            </span>
                          ) : (
                            <span className="text-rose-300">
                              {dlv.errorCode ? `${dlv.errorCode}: ` : ''}
                              {dlv.errorMessage || 'Delivery failed'}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 font-mono text-slate-400 tabular-nums whitespace-nowrap">
                          {dlv.durationMs !== null ? `${dlv.durationMs}ms` : '—'}
                        </td>
                        <td className="px-4 py-3 font-mono text-slate-400 whitespace-nowrap">
                          {formatUtcTimestamp(dlv.lastAttemptAt ?? dlv.createdAt)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 3: API DOCUMENTATION */}
      {activeTab === 'docs' && (
        <div className="space-y-6">
          {/* Host & Server-to-Server Access Notice */}
          <div className="bg-amber-950/30 border border-amber-500/40 rounded-xl p-4 flex items-start gap-3">
            <AlertTriangle className="h-5 w-5 text-amber-400 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="space-y-1 text-xs">
              <div className="font-semibold text-amber-200">
                Server-to-Server Clients (PowerShell, curl, CI/CD) &amp; Preview Proxy Behavior
              </div>
              <p className="text-amber-100/80 leading-relaxed">
                Google AI Studio interactive preview URLs (<code className="font-mono text-amber-200">ais-dev-*.run.app</code>) sit behind an external browser cookie proxy that redirects non-browser clients (such as PowerShell <code className="font-mono text-amber-200">Invoke-RestMethod</code> or CI runners) to <code className="font-mono text-amber-200">Cookie check</code> HTML before reaching PRism&apos;s API handler. For headless CLI or CI integration, call your published Cloud Run backend URL (with public/unauthenticated ingress, where PRism&apos;s <code className="font-mono text-amber-200">Authorization: Bearer</code> API key middleware handles authentication directly) or <code className="font-mono text-amber-200">http://localhost:3000</code> in local development.
              </p>
            </div>
          </div>

          {/* Authentication & Scopes */}
          <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-4">
            <div className="space-y-1">
              <h3 className="font-display text-base font-semibold text-slate-100">
                1. Authentication, Scopes &amp; Rate Limiting
              </h3>
              <p className="text-xs text-slate-400">
                All external REST endpoints under <code className="font-mono text-slate-200">/api/v1</code> validate Bearer API keys on every request, enforce least-privilege scopes, and emit sliding-window rate-limit headers.
              </p>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-2">
                <div className="text-xs font-medium text-slate-200">Request Headers</div>
                <pre className="font-mono text-xs text-cyan-300 overflow-x-auto">
{`Authorization: Bearer prism_live_xxxxxxxx_yyyyyyyyyyyyyyyy
# Optional alternative header:
X-PRism-Api-Key: prism_live_xxxxxxxx_yyyyyyyyyyyyyyyy`}
                </pre>
              </div>

              <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-2">
                <div className="text-xs font-medium text-slate-200">Rate-Limit Response Headers</div>
                <pre className="font-mono text-xs text-slate-300 overflow-x-auto">
{`X-RateLimit-Limit: 60
X-RateLimit-Remaining: 59
X-RateLimit-Reset: 1796289600
Retry-After: 42   # Included on HTTP 429`}
                </pre>
              </div>
            </div>

            <div className="overflow-x-auto border border-[#1E293B] rounded-lg">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-[#1E293B] bg-[#0B0F19] font-mono text-[11px] uppercase text-slate-400">
                    <th className="px-4 py-2.5">Scope</th>
                    <th className="px-4 py-2.5">Method &amp; Endpoint</th>
                    <th className="px-4 py-2.5">Description</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1E293B]">
                  <tr>
                    <td className="px-4 py-2.5 font-mono text-[#38BDF8]">reviews:read</td>
                    <td className="px-4 py-2.5 font-mono text-slate-200">
                      GET /api/v1/external/reviews
                    </td>
                    <td className="px-4 py-2.5 text-slate-400">
                      List saved reviews with filters (q, severity, language, status, dateFrom, dateTo, limit).
                    </td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2.5 font-mono text-[#38BDF8]">reviews:read</td>
                    <td className="px-4 py-2.5 font-mono text-slate-200">
                      GET /api/v1/external/reviews/:analysisId
                    </td>
                    <td className="px-4 py-2.5 text-slate-400">
                      Retrieve full review details, deterministic AST findings, and stored explanations.
                    </td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2.5 font-mono text-[#38BDF8]">pull_requests:read</td>
                    <td className="px-4 py-2.5 font-mono text-slate-200">
                      GET /api/v1/pull-requests/:prReviewId/differential
                    </td>
                    <td className="px-4 py-2.5 text-slate-400">
                      Retrieve commit-pinned PR differential analysis (NEW, RESOLVED, PERSISTENT, severity changes).
                    </td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2.5 font-mono text-[#38BDF8]">pull_requests:read</td>
                    <td className="px-4 py-2.5 font-mono text-slate-200">
                      GET /api/v1/repositories/:owner/:repo/pulls/:pullNumber/readiness
                    </td>
                    <td className="px-4 py-2.5 text-slate-400">
                      Retrieve persisted deterministic merge-readiness status, risk score, and blocking factors.
                    </td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2.5 font-mono text-[#38BDF8]">insights:read</td>
                    <td className="px-4 py-2.5 font-mono text-slate-200">
                      GET /api/v1/external/insights/organization
                    </td>
                    <td className="px-4 py-2.5 text-slate-400">
                      Retrieve organization-wide findings, coverage, trends, rule hotspots, and readiness distribution.
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* Example Requests & Response Schemas */}
          <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-4">
            <h3 className="font-display text-base font-semibold text-slate-100">
              2. Example REST Requests &amp; Responses
            </h3>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs text-slate-200">
                    Query PR Differential Analysis (curl)
                  </span>
                  <span className="font-mono text-[11px] text-[#38BDF8]">pull_requests:read</span>
                </div>
                <pre className="font-mono text-xs text-cyan-300 overflow-x-auto">
{`curl -sS \\
  -H "Authorization: Bearer $PRISM_API_KEY" \\
  "${origin}/api/v1/repositories/acme/service/pulls/42/differential"`}
                </pre>
                <pre className="font-mono text-[11px] text-slate-400 overflow-x-auto pt-2 border-t border-[#1E293B]">
{`{
  "apiVersion": "v1",
  "prReviewId": "pr-rev-...",
  "baseSha": "4f72930...",
  "headSha": "e815720...",
  "differentialSummary": {
    "comparedFilesCount": 2,
    "newFindingsCount": 1,
    "resolvedFindingsCount": 1,
    "persistentFindingsCount": 0,
    "severityChangedCount": 0
  }
}`}
                </pre>
              </div>

              <div className="bg-[#0B0F19] border border-[#1E293B] rounded-lg p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-mono text-xs text-slate-200">
                    Query Saved Reviews (Windows PowerShell)
                  </span>
                  <span className="font-mono text-[11px] text-[#38BDF8]">
                    reviews:read
                  </span>
                </div>
                <pre className="font-mono text-xs text-cyan-300 overflow-x-auto">
{`$headers = @{
  Authorization = "Bearer $env:PRISM_API_KEY"
  Accept        = "application/json"
}
Invoke-RestMethod -Method Get \`
  -Uri "${origin}/api/v1/external/reviews" \`
  -Headers $headers`}
                </pre>
                <pre className="font-mono text-[11px] text-slate-400 overflow-x-auto pt-2 border-t border-[#1E293B]">
{`# Alternative custom header:
# $headers = @{ "X-PRism-Api-Key" = $env:PRISM_API_KEY }
{
  "apiVersion": "v1",
  "reviews": [ ... ]
}`}
                </pre>
              </div>
            </div>
          </div>

          {/* Webhook Verification & Error Codes */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-3">
              <h3 className="font-display text-base font-semibold text-slate-100">
                3. Verifying Outbound Webhook Signatures
              </h3>
              <p className="text-xs text-slate-400">
                Every webhook POST signs <code className="font-mono text-slate-200">{`<timestamp>.<rawBody>`}</code> with your endpoint&apos;s <code className="font-mono text-slate-200">whsec_</code> secret using HMAC-SHA256. Reject timestamps older than 300 seconds to prevent replay attacks.
              </p>
              <pre className="p-3.5 rounded-lg bg-[#0B0F19] border border-[#1E293B] font-mono text-xs text-cyan-300 overflow-x-auto">
{`import crypto from 'node:crypto';

function verifyPrismWebhook(rawBody, sigHeader, secret) {
  const parts = Object.fromEntries(
    sigHeader.split(',').map((p) => p.trim().split('='))
  );
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > 300) {
    throw new Error('Stale webhook timestamp');
  }
  const expected = crypto
    .createHmac('sha256', secret)
    .update(\`\${t}.\${rawBody}\`)
    .digest('hex');
  return crypto.timingSafeEqual(
    Buffer.from(parts.v1, 'hex'),
    Buffer.from(expected, 'hex')
  );
}`}
              </pre>
            </div>

            <div className="bg-[#0F172A] border border-[#1E293B] rounded-xl p-5 space-y-3">
              <h3 className="font-display text-base font-semibold text-slate-100">
                4. Error Status Codes
              </h3>
              <div className="divide-y divide-[#1E293B] text-xs border border-[#1E293B] rounded-lg overflow-hidden bg-[#0B0F19]">
                {[
                  ['400', 'INVALID_PARAMETER / SSRF_TARGET_BLOCKED', 'Malformed filter, invalid ID, non-HTTPS or private webhook target URL.'],
                  ['401', 'MISSING_API_KEY / API_KEY_REVOKED / API_KEY_EXPIRED', 'Missing, malformed, revoked, or expired Bearer API key.'],
                  ['403', 'INSUFFICIENT_SCOPE / ORIGIN_NOT_ALLOWED', 'API key lacks the scope required for the requested resource.'],
                  ['404', 'REVIEW_NOT_FOUND / PR_REVIEW_NOT_FOUND', 'Requested review, differential run, or readiness assessment does not exist.'],
                  ['429', 'RATE_LIMIT_EXCEEDED', 'Per-key request budget exhausted; honor Retry-After header.'],
                  ['503', 'DATABASE_UNAVAILABLE', 'Persistent database storage could not be reached.'],
                ].map(([status, code, desc]) => (
                  <div key={status} className="px-3.5 py-2.5 flex items-start gap-3">
                    <span className="font-mono font-semibold text-amber-300 shrink-0">{status}</span>
                    <div className="space-y-0.5">
                      <div className="font-mono text-slate-200">{code}</div>
                      <div className="text-slate-400">{desc}</div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
