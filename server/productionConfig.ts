import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ReviewStore } from './reviewStore';
import { hasConfiguredWebhookEncryptionKey } from './webhookService';

export type SqliteJournalMode = 'WAL' | 'DELETE' | 'TRUNCATE';

const VALID_JOURNAL_MODES = new Set<SqliteJournalMode>(['WAL', 'DELETE', 'TRUNCATE']);

export type StorageMode =
  | 'postgres-database-url'
  | 'custom-path'
  | 'default-local'
  | 'in-memory'
  | 'unavailable';

export interface ProductionStorageInspection {
  storageMode: StorageMode;
  journalMode: SqliteJournalMode;
  ephemeralStorageWarning: boolean;
}

export function resolveSqliteJournalMode(
  env: NodeJS.ProcessEnv = process.env
): SqliteJournalMode {
  const raw = (env.PRISM_SQLITE_JOURNAL_MODE || '').trim().toUpperCase();
  if (VALID_JOURNAL_MODES.has(raw as SqliteJournalMode)) {
    return raw as SqliteJournalMode;
  }
  return 'WAL';
}

export function inspectStorageConfig(
  env: NodeJS.ProcessEnv = process.env,
  persistenceReady = true,
  backendType?: 'sqlite' | 'postgres'
): ProductionStorageInspection {
  const journalMode = resolveSqliteJournalMode(env);
  if (!persistenceReady) {
    return {
      storageMode: 'unavailable',
      journalMode,
      ephemeralStorageWarning: env.NODE_ENV === 'production',
    };
  }

  const hasDatabaseUrl = Boolean((env.DATABASE_URL || '').trim());
  if (backendType === 'postgres' || (hasDatabaseUrl && backendType !== 'sqlite')) {
    return {
      storageMode: 'postgres-database-url',
      journalMode,
      ephemeralStorageWarning: false,
    };
  }

  const rawPath = (env.PRISM_DB_PATH || '').trim();
  const storageMode: StorageMode =
    rawPath === ':memory:'
      ? 'in-memory'
      : rawPath.length > 0
      ? 'custom-path'
      : 'default-local';

  const isProd = env.NODE_ENV === 'production';
  const ephemeralStorageWarning =
    isProd && (storageMode === 'default-local' || storageMode === 'in-memory');

  return {
    storageMode,
    journalMode,
    ephemeralStorageWarning,
  };
}

export function isAnalyzerScriptPresent(rootDir: string): boolean {
  return existsSync(resolve(rootDir, 'backend/analyzer.py'));
}

export interface ProductionHealthPayload {
  status: 'ok' | 'degraded';
  ready: boolean;
  environment: 'production' | 'development';
  engine: string;
  fastapiRunning: boolean;
  mode: 'fastapi-proxy' | 'python3-subprocess-bridge';
  analyzerScriptReady: boolean;
  aiConfigured: boolean;
  aiModel: string;
  aiTimeoutMs: number;
  persistenceReady: boolean;
  databaseReachable: boolean;
  storage: 'PostgreSQL' | 'SQLite' | 'unavailable';
  storageMode: StorageMode;
  sqliteJournalMode: SqliteJournalMode;
  ephemeralStorageWarning: boolean;
  webhookEncryptionConfigured: boolean;
  githubOAuthConfigured: boolean;
  cookieFreeApiReady: true;
  checkedAt: string;
}

export async function buildProductionHealthPayload(params: {
  env?: NodeJS.ProcessEnv;
  reviewStore:
    | (Pick<ReviewStore, 'ping'> & Partial<Pick<ReviewStore, 'backendType'>>)
    | null;
  externalFastApiUrl: string;
  analyzerScriptReady: boolean;
  githubOAuthConfigured: boolean;
  aiModel: string;
  aiTimeoutMs: number;
  nowIso?: string;
}): Promise<ProductionHealthPayload> {
  const env = params.env ?? process.env;
  let dbReachable = false;
  if (params.reviewStore) {
    try {
      dbReachable = await params.reviewStore.ping();
    } catch {
      dbReachable = false;
    }
  }

  const backendType = params.reviewStore?.backendType;
  const storageConfig = inspectStorageConfig(env, dbReachable, backendType);
  const analyzerReady = Boolean(params.externalFastApiUrl) || params.analyzerScriptReady;
  const ready = dbReachable && analyzerReady;
  const storage: ProductionHealthPayload['storage'] = !dbReachable
    ? 'unavailable'
    : storageConfig.storageMode === 'postgres-database-url'
    ? 'PostgreSQL'
    : 'SQLite';

  return {
    status: ready ? 'ok' : 'degraded',
    ready,
    environment: env.NODE_ENV === 'production' ? 'production' : 'development',
    engine: params.externalFastApiUrl ? 'External FastAPI Proxy' : 'Python 3.11 AST Engine',
    fastapiRunning: Boolean(params.externalFastApiUrl),
    mode: params.externalFastApiUrl ? 'fastapi-proxy' : 'python3-subprocess-bridge',
    analyzerScriptReady: params.analyzerScriptReady,
    aiConfigured: Boolean(env.GEMINI_API_KEY?.trim()),
    aiModel: params.aiModel,
    aiTimeoutMs: params.aiTimeoutMs,
    persistenceReady: dbReachable,
    databaseReachable: dbReachable,
    storage,
    storageMode: storageConfig.storageMode,
    sqliteJournalMode: storageConfig.journalMode,
    ephemeralStorageWarning: storageConfig.ephemeralStorageWarning,
    webhookEncryptionConfigured: hasConfiguredWebhookEncryptionKey(env),
    githubOAuthConfigured: params.githubOAuthConfigured,
    cookieFreeApiReady: true,
    checkedAt: params.nowIso ?? new Date().toISOString(),
  };
}

export function collectProductionStartupWarnings(
  health: ProductionHealthPayload,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (env.NODE_ENV !== 'production') {
    return [];
  }

  const warnings: string[] = [];
  if (health.ephemeralStorageWarning) {
    warnings.push(
      'Neither DATABASE_URL (PostgreSQL) nor a persistent PRISM_DB_PATH is set in production; container-local SQLite storage is ephemeral. Set DATABASE_URL to Supabase PostgreSQL or mount a persistent volume.'
    );
  }
  if (!health.webhookEncryptionConfigured) {
    warnings.push(
      'PRISM_WEBHOOK_SECRET_KEY (and fallback GITHUB_TOKEN_SECRET) is unset in production; outbound webhook signing secrets will not decrypt across container restarts.'
    );
  }
  if (!health.analyzerScriptReady && !health.fastapiRunning) {
    warnings.push(
      'backend/analyzer.py was not found and PRISM_FASTAPI_URL is unset; Python AST analysis requests will fail.'
    );
  }
  if (!(env.APP_URL || '').trim()) {
    warnings.push(
      'APP_URL is unset in production; set APP_URL to the deployed HTTPS service URL for GitHub App OAuth callbacks and explicit origin allowlisting.'
    );
  }

  return warnings;
}
