import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Pool, type PoolConfig, type QueryResult, type QueryResultRow } from 'pg';

export type DatabaseDialect = 'sqlite' | 'postgres';

export interface SqlQueryResult {
  changes: number;
}

export interface SqlExecutor {
  readonly dialect: DatabaseDialect;
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<SqlQueryResult>;
  exec(sql: string): Promise<void>;
}

export interface DatabaseAdapter extends SqlExecutor {
  inTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface PgClientLike {
  query<R extends QueryResultRow = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<Pick<QueryResult<R>, 'rows' | 'rowCount'>>;
  release(err?: boolean | Error): void;
}

export interface PgPoolLike {
  query<R extends QueryResultRow = Record<string, unknown>>(
    text: string,
    values?: unknown[]
  ): Promise<Pick<QueryResult<R>, 'rows' | 'rowCount'>>;
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
  on?(event: 'error', listener: (err: Error) => void): unknown;
}

const PRISM_PG_MIGRATION_LOCK_KEY = 842_910_341;

export function redactDatabaseUrlSecrets(text: string, rawUrl?: string): string {
  let out = String(text || '');
  if (rawUrl && rawUrl.trim()) {
    out = out.split(rawUrl.trim()).join('[REDACTED_DATABASE_URL]');
  }
  out = out.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]');
  return out;
}

export function sanitizePgPoolErrorForLog(err: unknown, rawUrl?: string): string {
  const errObj =
    err && typeof err === 'object' ? (err as { code?: unknown; message?: unknown }) : null;
  const rawCode =
    typeof errObj?.code === 'string' && /^[A-Z0-9_]{1,40}$/i.test(errObj.code.trim())
      ? errObj.code.trim()
      : '';
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof errObj?.message === 'string'
      ? errObj.message
      : typeof err === 'string'
      ? err
      : 'Unexpected PostgreSQL idle client error';

  let safe = redactDatabaseUrlSecrets(rawMessage, rawUrl);
  safe = safe.replace(
    /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/gi,
    '[REDACTED_CERTIFICATE]'
  );
  safe = safe.replace(
    /\b(password|passwd|pwd|user|username|host|hostaddr|port|sslcert|sslkey|sslrootcert|ca|cert|key)\s*[:=]\s*([^\s,;'"`]+)/gi,
    '$1=[REDACTED]'
  );
  safe = safe.replace(/\s+/g, ' ').trim();
  if (!safe) {
    safe = 'Unexpected PostgreSQL idle client error';
  }
  if (safe.length > 240) {
    safe = `${safe.slice(0, 237)}...`;
  }
  return rawCode ? `${rawCode}: ${safe}` : safe;
}

export function translateSqliteParamsToPostgres(sql: string): string {
  let out = '';
  let paramIndex = 1;
  let inSingleQuote = false;
  let inDoubleQuote = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && !inDoubleQuote) {
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "''";
        i++;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      out += ch;
      continue;
    }
    if (ch === '"' && !inSingleQuote) {
      if (inDoubleQuote && sql[i + 1] === '"') {
        out += '""';
        i++;
        continue;
      }
      inDoubleQuote = !inDoubleQuote;
      out += ch;
      continue;
    }
    if (ch === '?' && !inSingleQuote && !inDoubleQuote) {
      out += `$${paramIndex++}`;
      continue;
    }
    out += ch;
  }

  return out;
}

export const DEFAULT_RENDER_SUPABASE_CA_PATH = '/etc/secrets/supabase-ca.crt';

export interface ResolvePostgresSslOptions {
  caFilePath?: string;
}

function decodeCaCertificateText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('PostgreSQL CA certificate is empty.');
  }
  const decoded = trimmed.includes('BEGIN CERTIFICATE')
    ? trimmed.replace(/\\n/g, '\n')
    : Buffer.from(trimmed, 'base64').toString('utf8').trim();
  if (!decoded.includes('BEGIN CERTIFICATE')) {
    throw new Error('PostgreSQL CA certificate is not valid PEM content.');
  }
  return decoded;
}

function readCaCertificateFile(filePath: string): string {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : 'READ_ERROR';
    throw new Error(`Unable to read PostgreSQL CA certificate file (${code}).`);
  }
  return decodeCaCertificateText(raw);
}

export function resolvePostgresSslConfig(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  options: ResolvePostgresSslOptions = {}
): PoolConfig['ssl'] {
  let hostname = '';
  let sslModeParam = '';
  try {
    const parsed = new URL(databaseUrl);
    hostname = parsed.hostname.toLowerCase();
    sslModeParam = (parsed.searchParams.get('sslmode') || '').trim().toLowerCase();
  } catch {
    hostname = '';
  }

  const explicitReject = (env.DATABASE_SSL_REJECT_UNAUTHORIZED || '').trim().toLowerCase();
  const explicitCa = (env.DATABASE_CA_CERT || '').trim();
  const explicitCaPath = (env.DATABASE_CA_CERT_PATH || '').trim();
  const defaultCaPath = (options.caFilePath ?? DEFAULT_RENDER_SUPABASE_CA_PATH).trim();
  const isLocalHost =
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]';

  let caText: string | undefined;
  if (explicitCa) {
    caText = decodeCaCertificateText(explicitCa);
  } else if (explicitCaPath) {
    if (!existsSync(explicitCaPath)) {
      throw new Error('Configured DATABASE_CA_CERT_PATH file does not exist.');
    }
    caText = readCaCertificateFile(explicitCaPath);
  } else if (
    defaultCaPath &&
    (env.NODE_ENV === 'production' || !isLocalHost || Boolean(options.caFilePath)) &&
    existsSync(defaultCaPath)
  ) {
    caText = readCaCertificateFile(defaultCaPath);
  }

  if (
    sslModeParam === 'disable' ||
    (isLocalHost && sslModeParam !== 'require' && sslModeParam !== 'verify-full' && !caText)
  ) {
    return undefined;
  }

  if (caText) {
    return {
      rejectUnauthorized: true,
      ca: caText,
    };
  }

  const rejectUnauthorized =
    explicitReject === 'false' || sslModeParam === 'no-verify'
      ? false
      : true;

  return { rejectUnauthorized };
}

export function stripSslModeParam(databaseUrl: string): string {
  try {
    const parsed = new URL(databaseUrl);
    let changed = false;
    for (const key of ['sslmode', 'ssl', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat']) {
      if (parsed.searchParams.has(key)) {
        parsed.searchParams.delete(key);
        changed = true;
      }
    }
    return changed ? parsed.toString() : databaseUrl;
  } catch {
    return databaseUrl;
  }
}

export class SqliteDatabaseAdapter implements DatabaseAdapter {
  readonly dialect: DatabaseDialect = 'sqlite';
  private readonly db: DatabaseSync;

  constructor(
    dbPath: string,
    env: NodeJS.ProcessEnv = process.env
  ) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    const rawJournal = (env.PRISM_SQLITE_JOURNAL_MODE || '').trim().toUpperCase();
    const journalMode =
      rawJournal === 'DELETE' || rawJournal === 'TRUNCATE' || rawJournal === 'WAL'
        ? rawJournal
        : 'WAL';
    this.db.exec(`PRAGMA journal_mode = ${journalMode};`);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return this.db.prepare(sql).get(...(params as Array<null | number | bigint | string>)) as
      | T
      | undefined;
  }

  async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...(params as Array<null | number | bigint | string>)) as T[];
  }

  async run(sql: string, params: unknown[] = []): Promise<SqlQueryResult> {
    const res = this.db.prepare(sql).run(...(params as Array<null | number | bigint | string>));
    return { changes: Number(res.changes ?? 0) };
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  execSync(sql: string): void {
    this.db.exec(sql);
  }

  allSync<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
    return this.db.prepare(sql).all(...(params as Array<null | number | bigint | string>)) as T[];
  }

  async inTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = await fn(this);
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure when transaction is not active
      }
      throw err;
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }
}

function createPgExecutor(runner: Pick<PgPoolLike, 'query'>): SqlExecutor {
  return {
    dialect: 'postgres',
    async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
      const pgSql = translateSqliteParamsToPostgres(sql);
      const res = await runner.query(pgSql, params);
      return res.rows[0] as T | undefined;
    },
    async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
      const pgSql = translateSqliteParamsToPostgres(sql);
      const res = await runner.query(pgSql, params);
      return res.rows as T[];
    },
    async run(sql: string, params: unknown[] = []): Promise<SqlQueryResult> {
      const pgSql = translateSqliteParamsToPostgres(sql);
      const res = await runner.query(pgSql, params);
      return { changes: Number(res.rowCount ?? 0) };
    },
    async exec(sql: string): Promise<void> {
      await runner.query(sql);
    },
  };
}

export class PostgresDatabaseAdapter implements DatabaseAdapter {
  readonly dialect: DatabaseDialect = 'postgres';
  private readonly pool: PgPoolLike;
  private readonly rootExecutor: SqlExecutor;
  private readonly rawUrlToRedact?: string;

  constructor(
    poolOrConfig:
      | PgPoolLike
      | { databaseUrl: string; env?: NodeJS.ProcessEnv; caFilePath?: string },
    rawUrlToRedact?: string
  ) {
    if ('query' in poolOrConfig && 'connect' in poolOrConfig && 'end' in poolOrConfig) {
      this.pool = poolOrConfig;
      this.rawUrlToRedact = rawUrlToRedact;
    } else {
      const env = poolOrConfig.env ?? process.env;
      this.rawUrlToRedact = rawUrlToRedact ?? poolOrConfig.databaseUrl;
      const ssl = resolvePostgresSslConfig(poolOrConfig.databaseUrl, env, {
        caFilePath: poolOrConfig.caFilePath,
      });
      const sanitizedConnectionString = stripSslModeParam(poolOrConfig.databaseUrl);
      const maxClients = Math.min(20, Math.max(2, Number(env.PG_POOL_MAX || 10) || 10));
      this.pool = new Pool({
        connectionString: sanitizedConnectionString,
        ssl,
        max: maxClients,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
      });
    }

    if (typeof this.pool.on === 'function') {
      this.pool.on('error', (err) => {
        try {
          console.error(
            `[PRism PostgreSQL pool] ${sanitizePgPoolErrorForLog(err, this.rawUrlToRedact)}`
          );
        } catch {
          // Never allow logging failures in an idle pool error handler to crash the process
        }
      });
    }

    this.rootExecutor = createPgExecutor(this.pool);
  }

  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined> {
    return this.rootExecutor.get<T>(sql, params);
  }

  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
    return this.rootExecutor.all<T>(sql, params);
  }

  run(sql: string, params?: unknown[]): Promise<SqlQueryResult> {
    return this.rootExecutor.run(sql, params);
  }

  exec(sql: string): Promise<void> {
    return this.rootExecutor.exec(sql);
  }

  async inTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    const txExecutor = createPgExecutor(client);
    try {
      await client.query('BEGIN');
      const result = await fn(txExecutor);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export interface PostgresMigration {
  version: string;
  description: string;
  statements: string[];
}

export const POSTGRES_MIGRATIONS: readonly PostgresMigration[] = [
  {
    version: '001_initial_schema',
    description: 'Create core PRism tables and indexes in PostgreSQL',
    statements: [
      `CREATE TABLE IF NOT EXISTS reviews (
        seq BIGINT GENERATED BY DEFAULT AS IDENTITY,
        analysis_id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        file_name TEXT NOT NULL,
        language TEXT NOT NULL,
        source TEXT NOT NULL,
        engine TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        created_at_iso TEXT NOT NULL,
        lines_analyzed INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        analysis_score INTEGER NOT NULL,
        status TEXT NOT NULL,
        critical_count INTEGER NOT NULL DEFAULT 0,
        high_count INTEGER NOT NULL DEFAULT 0,
        medium_count INTEGER NOT NULL DEFAULT 0,
        low_count INTEGER NOT NULL DEFAULT 0,
        source_code TEXT NOT NULL,
        findings_json TEXT NOT NULL,
        source_type TEXT NOT NULL DEFAULT 'local',
        repo_full_name TEXT,
        repo_owner TEXT,
        repo_name TEXT,
        pull_number INTEGER,
        branch TEXT,
        base_branch TEXT,
        head_branch TEXT,
        commit_sha TEXT,
        base_sha TEXT,
        head_sha TEXT,
        file_path TEXT,
        source_revision TEXT,
        comparison_json TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_reviews_created_at
        ON reviews(created_at_iso DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_reviews_file_name
        ON reviews(file_name)`,
      `CREATE INDEX IF NOT EXISTS idx_reviews_repo_path
        ON reviews(repo_full_name, file_path)`,
      `CREATE INDEX IF NOT EXISTS idx_reviews_pr
        ON reviews(repo_full_name, pull_number, head_sha)`,
      `CREATE TABLE IF NOT EXISTS ai_explanations (
        id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        analysis_id TEXT NOT NULL REFERENCES reviews(analysis_id) ON DELETE CASCADE,
        finding_id TEXT NOT NULL,
        model TEXT NOT NULL,
        generated_at TEXT NOT NULL,
        simple_explanation TEXT NOT NULL,
        why_it_matters TEXT NOT NULL,
        remediation_approach TEXT NOT NULL,
        corrected_code_example TEXT,
        UNIQUE (analysis_id, finding_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_ai_explanations_analysis_id
        ON ai_explanations(analysis_id)`,
      `CREATE TABLE IF NOT EXISTS github_oauth_states (
        state TEXT PRIMARY KEY,
        redirect_uri TEXT NOT NULL,
        opener_origin TEXT NOT NULL,
        flow_id TEXT,
        created_at_ms BIGINT NOT NULL,
        expires_at_ms BIGINT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS github_sessions (
        session_id TEXT PRIMARY KEY,
        github_user_id BIGINT NOT NULL,
        login TEXT NOT NULL,
        display_name TEXT,
        avatar_url TEXT,
        scopes TEXT NOT NULL,
        token_type TEXT NOT NULL,
        access_token_enc TEXT NOT NULL,
        refresh_token_enc TEXT,
        token_expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS github_auth_handoffs (
        handoff_code TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES github_sessions(session_id) ON DELETE CASCADE,
        opener_origin TEXT NOT NULL,
        expires_at_ms BIGINT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS github_oauth_flow_results (
        flow_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        session_id TEXT REFERENCES github_sessions(session_id) ON DELETE CASCADE,
        error_code TEXT,
        error_message TEXT,
        opener_origin TEXT NOT NULL,
        expires_at_ms BIGINT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS pull_request_reviews (
        seq BIGINT GENERATED BY DEFAULT AS IDENTITY,
        pr_review_id TEXT PRIMARY KEY,
        repo_owner TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        repo_full_name TEXT NOT NULL,
        pull_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        state TEXT NOT NULL,
        base_branch TEXT NOT NULL,
        head_branch TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        pinned_at TEXT NOT NULL,
        analyzed_at_iso TEXT NOT NULL,
        summary_json TEXT NOT NULL,
        files_json TEXT NOT NULL,
        ai_summary_json TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_pr_reviews_lookup
        ON pull_request_reviews(repo_full_name, pull_number, analyzed_at_iso DESC)`,
      `CREATE TABLE IF NOT EXISTS pr_merge_readiness (
        seq BIGINT GENERATED BY DEFAULT AS IDENTITY,
        assessment_id TEXT PRIMARY KEY,
        pr_review_id TEXT NOT NULL UNIQUE REFERENCES pull_request_reviews(pr_review_id) ON DELETE CASCADE,
        repo_owner TEXT NOT NULL,
        repo_name TEXT NOT NULL,
        repo_full_name TEXT NOT NULL,
        pull_number INTEGER NOT NULL,
        base_sha TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        readiness_status TEXT NOT NULL,
        risk_score INTEGER NOT NULL,
        assessment_json TEXT NOT NULL,
        ai_recommendations_json TEXT,
        assessed_at_iso TEXT NOT NULL,
        updated_at_iso TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_pr_merge_readiness_lookup
        ON pr_merge_readiness(repo_full_name, pull_number, head_sha, assessed_at_iso DESC)`,
      `CREATE TABLE IF NOT EXISTS developer_api_keys (
        seq BIGINT GENERATED BY DEFAULT AS IDENTITY,
        key_id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        key_prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        scopes_json TEXT NOT NULL,
        rate_limit_per_min INTEGER NOT NULL DEFAULT 60,
        created_at_iso TEXT NOT NULL,
        expires_at_iso TEXT,
        revoked_at_iso TEXT,
        last_used_at_iso TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_developer_api_keys_prefix
        ON developer_api_keys(key_prefix)`,
      `CREATE INDEX IF NOT EXISTS idx_developer_api_keys_created
        ON developer_api_keys(created_at_iso DESC)`,
      `CREATE TABLE IF NOT EXISTS developer_webhooks (
        seq BIGINT GENERATED BY DEFAULT AS IDENTITY,
        webhook_id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        description TEXT,
        events_json TEXT NOT NULL,
        secret_enc TEXT NOT NULL,
        secret_prefix TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at_iso TEXT NOT NULL,
        updated_at_iso TEXT NOT NULL,
        secret_rotated_at_iso TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_developer_webhooks_created
        ON developer_webhooks(created_at_iso DESC)`,
      `CREATE TABLE IF NOT EXISTS webhook_deliveries (
        seq BIGINT GENERATED BY DEFAULT AS IDENTITY,
        delivery_id TEXT PRIMARY KEY,
        webhook_id TEXT NOT NULL REFERENCES developer_webhooks(webhook_id) ON DELETE CASCADE,
        webhook_url TEXT NOT NULL,
        event_type TEXT NOT NULL,
        event_id TEXT NOT NULL,
        payload_summary TEXT,
        status TEXT NOT NULL,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        http_status INTEGER,
        error_code TEXT,
        error_message TEXT,
        next_retry_at_iso TEXT,
        last_attempt_at_iso TEXT,
        created_at_iso TEXT NOT NULL,
        duration_ms INTEGER
      )`,
      `CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook
        ON webhook_deliveries(webhook_id, created_at_iso DESC)`,
      `CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_created
        ON webhook_deliveries(created_at_iso DESC)`,
    ],
  },
  {
    version: '002_ensure_columns_and_sequences',
    description: 'Idempotently ensure provenance, flow_id, and tie-breaker seq columns on pre-existing tables',
    statements: [
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS seq BIGINT GENERATED BY DEFAULT AS IDENTITY`,
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS source_type TEXT NOT NULL DEFAULT 'local'`,
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS repo_full_name TEXT`,
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS repo_owner TEXT`,
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS repo_name TEXT`,
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS pull_number INTEGER`,
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS branch TEXT`,
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS base_branch TEXT`,
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS head_branch TEXT`,
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS commit_sha TEXT`,
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS base_sha TEXT`,
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS head_sha TEXT`,
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS file_path TEXT`,
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS source_revision TEXT`,
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS comparison_json TEXT`,
      `ALTER TABLE github_oauth_states ADD COLUMN IF NOT EXISTS flow_id TEXT`,
      `ALTER TABLE pull_request_reviews ADD COLUMN IF NOT EXISTS seq BIGINT GENERATED BY DEFAULT AS IDENTITY`,
      `ALTER TABLE pull_request_reviews ADD COLUMN IF NOT EXISTS ai_summary_json TEXT`,
      `ALTER TABLE pr_merge_readiness ADD COLUMN IF NOT EXISTS seq BIGINT GENERATED BY DEFAULT AS IDENTITY`,
      `ALTER TABLE developer_api_keys ADD COLUMN IF NOT EXISTS seq BIGINT GENERATED BY DEFAULT AS IDENTITY`,
      `ALTER TABLE developer_webhooks ADD COLUMN IF NOT EXISTS seq BIGINT GENERATED BY DEFAULT AS IDENTITY`,
      `ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS seq BIGINT GENERATED BY DEFAULT AS IDENTITY`,
    ],
  },
];

export async function runPostgresMigrations(adapter: DatabaseAdapter): Promise<string[]> {
  return adapter.inTransaction(async (tx) => {
    await tx.get(`SELECT pg_advisory_xact_lock(?)`, [PRISM_PG_MIGRATION_LOCK_KEY]);
    await tx.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        description TEXT NOT NULL,
        applied_at_iso TEXT NOT NULL
      )
    `);

    const appliedRows = await tx.all<{ version: string }>(
      `SELECT version FROM schema_migrations`
    );
    const applied = new Set(appliedRows.map((r) => r.version));
    const newlyApplied: string[] = [];

    for (const migration of POSTGRES_MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      for (const stmt of migration.statements) {
        await tx.exec(stmt);
      }
      await tx.run(
        `INSERT INTO schema_migrations (version, description, applied_at_iso) VALUES (?, ?, ?)`,
        [migration.version, migration.description, new Date().toISOString()]
      );
      newlyApplied.push(migration.version);
    }

    return newlyApplied;
  });
}
