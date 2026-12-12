import { DurableObject } from "cloudflare:workers";

type Rows = Record<string, SqlStorageValue>[];

/** A request held open until its query returns rows, or until its timer runs out. */
interface Waiter {
  sql: string;
  binds: SqlStorageValue[];
  key?: string;
  resolve: (rows: Rows | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Longest a single wait may hold a request open. Callers that want longer ask again. */
export const MAX_WAIT_MS = 60_000;
/** Most requests held at once; past this, waits answer at once and their callers poll. */
export const MAX_WAITERS = 100;

/**
 * The mailbox's database: one SQLite-backed Durable Object per deployment. It stores rows; the
 * Worker does the mail handling and talks to it through `Db`. Single-threaded, so a statement like the
 * send-quota reservation can't interleave with another write.
 *
 * It is also where requests wait for something to happen (`waitFor`): every write goes through this
 * object, so after each one that changed rows it re-runs the waiting queries and answers those that now
 * match. Waiting is cheap: duration is billed per object, not per request, so any number of waits cost
 * what one does.
 */
export class Mailbox extends DurableObject {
  private waiters = new Set<Waiter>();

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    ctx.blockConcurrencyWhile(async () => migrate(ctx.storage));
  }

  /** Run one statement and return its rows (empty for writes without RETURNING). */
  query(sql: string, binds: SqlStorageValue[]): Rows {
    const [rows, written] = this.exec(sql, binds);
    if (written) this.wake();
    return rows;
  }

  /** Run statements in one transaction: all of them apply, or none do and the error is thrown. */
  batch(statements: [string, SqlStorageValue[]][]): Rows[] {
    let written = false;
    const out = this.ctx.storage.transactionSync(() =>
      statements.map(([sql, binds]) => {
        const [rows, w] = this.exec(sql, binds);
        written ||= w;
        return rows;
      }),
    );
    if (written) this.wake();
    return out;
  }

  /**
   * Run a read-only query, and if it returns no rows, hold the call open until a later write makes it
   * return some, or until `timeoutMs` (at most MAX_WAIT_MS) passes, then return []. The first check and
   * the registration happen in one turn, so no write can land between them unseen.
   *
   * With a `key`, the call first ends any wait held under the same key, which returns null
   * ("superseded"), even when `timeoutMs` is 0. Only the newest caller acts on what it waited for.
   */
  waitFor(sql: string, binds: SqlStorageValue[], timeoutMs: number, key?: string): Rows | Promise<Rows | null> {
    if (key !== undefined) {
      for (const w of this.waiters) if (w.key === key) this.finish(w, null);
    }
    const [rows] = this.exec(sql, binds);
    const ms = Math.min(Math.max(Math.floor(timeoutMs) || 0, 0), MAX_WAIT_MS);
    if (rows.length || ms === 0 || this.waiters.size >= MAX_WAITERS) return rows;
    return new Promise((resolve) => {
      const w: Waiter = {
        sql,
        binds,
        key,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(w);
          resolve([]);
        }, ms),
      };
      this.waiters.add(w);
    });
  }

  /** Rows, and whether the statement changed any. */
  private exec(sql: string, binds: SqlStorageValue[]): [Rows, boolean] {
    const cursor = this.ctx.storage.sql.exec(sql, ...binds);
    const rows = cursor.toArray();
    return [rows, cursor.rowsWritten > 0];
  }

  /**
   * Answer every waiter whose query now returns rows. A query that fails (it passed the first check,
   * so this shouldn't happen) is answered with [], as if it had timed out, rather than left hanging.
   */
  private wake(): void {
    for (const w of this.waiters) {
      let rows: Rows | null;
      try {
        rows = this.ctx.storage.sql.exec(w.sql, ...w.binds).toArray();
      } catch (e) {
        console.error("wait query failed", e);
        rows = null;
      }
      if (rows?.length === 0) continue;
      this.finish(w, rows ?? []);
    }
  }

  private finish(w: Waiter, rows: Rows | null): void {
    clearTimeout(w.timer);
    this.waiters.delete(w);
    w.resolve(rows);
  }
}

// Append only: each entry runs once, in order, inside a transaction. Never edit one that has shipped.
const MIGRATIONS = [
  `CREATE TABLE messages (
    id              TEXT PRIMARY KEY,            -- our id (short, url-safe)
    direction       TEXT NOT NULL CHECK (direction IN ('in', 'out')),
    message_id      TEXT,                        -- RFC 5322 Message-ID, no angle brackets
    in_reply_to     TEXT,                        -- no angle brackets
    refs            TEXT,                        -- space separated, no angle brackets
    thread_id       TEXT NOT NULL,
    from_addr       TEXT NOT NULL,
    from_name       TEXT,
    to_addrs        TEXT NOT NULL DEFAULT '[]',  -- JSON array of addresses
    cc_addrs        TEXT NOT NULL DEFAULT '[]',
    reply_to        TEXT,                        -- Reply-To address, if any
    subject         TEXT NOT NULL DEFAULT '',
    text_body       TEXT NOT NULL DEFAULT '',
    has_html        INTEGER NOT NULL DEFAULT 0,
    snippet         TEXT NOT NULL DEFAULT '',
    date            TEXT NOT NULL,               -- ISO 8601, header Date or receive time
    created_at      TEXT NOT NULL,               -- ISO 8601, when we stored it
    is_read         INTEGER NOT NULL DEFAULT 0,
    archived        INTEGER NOT NULL DEFAULT 0,
    trusted         INTEGER NOT NULL DEFAULT 0,  -- 1 = allowlisted sender AND DMARC pass
    auth            TEXT,                        -- JSON {spf, dkim, dmarc}
    envelope_to     TEXT,                        -- RCPT TO for inbound
    attachments     TEXT NOT NULL DEFAULT '[]',  -- JSON [{filename, mime, size}]
    size            INTEGER NOT NULL DEFAULT 0,
    recipient_count INTEGER NOT NULL DEFAULT 0,  -- outbound: to + cc, counted against DAILY_SEND_LIMIT
    deleted_at      TEXT,                        -- NULL = not in trash
    forwarded_from  TEXT                         -- our id of the forwarded message
  );
  CREATE INDEX idx_messages_thread ON messages (thread_id, date);
  CREATE INDEX idx_messages_msgid ON messages (message_id);
  CREATE INDEX idx_messages_created ON messages (created_at DESC, id DESC);
  CREATE INDEX idx_messages_from ON messages (from_addr, created_at DESC);
  CREATE INDEX idx_messages_deleted ON messages (deleted_at) WHERE deleted_at IS NOT NULL;
  -- Email Routing may redeliver: dedupe inbound by Message-ID + envelope recipient.
  CREATE UNIQUE INDEX idx_messages_dedupe ON messages (message_id, envelope_to)
    WHERE direction = 'in' AND message_id IS NOT NULL;

  -- One row per paired machine (clanker-mail login). Only the SHA-256 of its token is stored; revoking deletes the row.
  CREATE TABLE devices (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    token_hash      TEXT NOT NULL UNIQUE,        -- hex SHA-256 of the bearer token
    created_at      TEXT NOT NULL,
    last_used_at    TEXT,                        -- updated at most hourly
    approved_by     TEXT NOT NULL                -- the trusted address that emailed the code, or 'admin-token'
  );

  -- A clanker-mail login waiting for its code to arrive by email from a trusted sender.
  CREATE TABLE pairings (
    id              TEXT PRIMARY KEY,
    code            TEXT NOT NULL UNIQUE,        -- 8 chars, no dash, uppercase
    poll_hash       TEXT NOT NULL UNIQUE,        -- hex SHA-256 of the secret the CLI polls with
    device_name     TEXT NOT NULL,
    ip              TEXT,
    created_at      TEXT NOT NULL,
    expires_at      TEXT NOT NULL,
    approved_at     TEXT,
    approved_by     TEXT
  );
  CREATE INDEX idx_pairings_expires ON pairings (expires_at);`,

  // clanker-mail setup-check: a test mail to one of your trusted addresses, and whether your reply came back.
  `CREATE TABLE setup_checks (
    id              TEXT PRIMARY KEY,
    code            TEXT NOT NULL UNIQUE,        -- 8 chars in the test mail's subject; the reply carries it back
    to_addr         TEXT NOT NULL,               -- the trusted address the test went to (any ACCESS_EMAILS reply with the code counts)
    requested_by    TEXT NOT NULL,               -- device id, or 'admin-token'
    created_at      TEXT NOT NULL,
    expires_at      TEXT NOT NULL,
    sent_id         TEXT,                        -- our messages.id of the test mail (it counts against the send quota)
    message_id      TEXT,                        -- its Message-ID, matched against the reply's In-Reply-To
    replied_at      TEXT,
    reply_dmarc     TEXT,                        -- DMARC result of the reply, as Email Routing stamped it
    reply_trusted   INTEGER                      -- 1 if the reply passed the same check that marks mail trusted
  );
  CREATE INDEX idx_setup_checks_created ON setup_checks (created_at);`,

  // Drafts: editable unsent messages shared between agents (clanker-mail draft) and the web UI.
  `CREATE TABLE drafts (
    id              TEXT PRIMARY KEY,
    to_addrs        TEXT NOT NULL DEFAULT '[]',
    cc_addrs        TEXT NOT NULL DEFAULT '[]',
    from_addr       TEXT,
    subject         TEXT NOT NULL DEFAULT '',
    text_body       TEXT NOT NULL DEFAULT '',
    html_body       TEXT,
    reply_to_id     TEXT,
    reply_all       INTEGER NOT NULL DEFAULT 0,
    forward_id      TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
  );
  CREATE INDEX idx_drafts_updated ON drafts (updated_at DESC, id DESC);`,

  // Scoped device pairing ("read" | "full") and device-owned webhooks (/api/webhooks).
  `ALTER TABLE pairings ADD COLUMN scope TEXT NOT NULL DEFAULT 'full' CHECK (scope IN ('read', 'full'));
   ALTER TABLE devices ADD COLUMN scope TEXT NOT NULL DEFAULT 'full' CHECK (scope IN ('read', 'full'));
   CREATE TABLE webhooks (
     id              TEXT PRIMARY KEY,
     device_id       TEXT,                        -- owning device id, or NULL for admin API_TOKEN
     url             TEXT NOT NULL,
     secret          TEXT NOT NULL,               -- whsec_<base64> Standard Webhooks secret
     events          TEXT NOT NULL DEFAULT '[]',  -- JSON array of subscribed event names
     created_at      TEXT NOT NULL
   );
   CREATE INDEX idx_webhooks_device ON webhooks (device_id);
   CREATE UNIQUE INDEX idx_webhooks_owner_url ON webhooks (COALESCE(device_id, ''), url);`,

  // setup-check: a reply with the code counts from any ACCESS_EMAILS address, so record which one it came from.
  `ALTER TABLE setup_checks ADD COLUMN reply_from TEXT;`,

  // A null result means dispatch has started or its outcome is unknown.
  `CREATE TABLE send_keys (
     owner TEXT NOT NULL, key TEXT NOT NULL, fingerprint TEXT NOT NULL,
     created_at TEXT NOT NULL, result TEXT,
     PRIMARY KEY (owner, key)
   );
   CREATE INDEX idx_send_keys_created ON send_keys(created_at);`,
];

function migrate(storage: DurableObjectStorage): void {
  const sql = storage.sql;
  sql.exec(`CREATE TABLE IF NOT EXISTS _schema (version INTEGER NOT NULL)`);
  const version = (sql.exec(`SELECT MAX(version) AS v FROM _schema`).one().v as number | null) ?? 0;
  for (let v = version; v < MIGRATIONS.length; v++) {
    storage.transactionSync(() => {
      sql.exec(MIGRATIONS[v]);
      sql.exec(`INSERT INTO _schema (version) VALUES (?)`, v + 1);
    });
  }
}

type Row = Record<string, any>;

/** The Worker's handle on the mailbox database. Each call is one round trip to the Durable Object. */
export class Db {
  constructor(private stub: DurableObjectStub<Mailbox>) {}

  static of(ns: DurableObjectNamespace<Mailbox>): Db {
    return new Db(ns.get(ns.idFromName("mailbox")));
  }

  async all<T = Row>(sql: string, ...binds: unknown[]): Promise<T[]> {
    return (await this.stub.query(sql, binds as SqlStorageValue[])) as T[];
  }

  /** The first row. Every row is sent back, so add LIMIT 1 unless the WHERE clause matches at most one. */
  async first<T = Row>(sql: string, ...binds: unknown[]): Promise<T | null> {
    return (await this.all<T>(sql, ...binds))[0] ?? null;
  }

  async run(sql: string, ...binds: unknown[]): Promise<void> {
    await this.all(sql, ...binds);
  }

  /**
   * Run a read-only query; if it returns no rows, wait up to `ms` (capped at MAX_WAIT_MS) for a write
   * that makes it return some. [] means the time ran out (or too many requests were waiting).
   */
  async waitFor<T = Row>(ms: number, sql: string, ...binds: unknown[]): Promise<T[]> {
    return ((await this.stub.waitFor(sql, binds as SqlStorageValue[], ms)) ?? []) as T[];
  }

  /** waitFor, ending any earlier wait under `key` first. null: a later call under `key` took over. */
  async waitForKey<T = Row>(key: string, ms: number, sql: string, ...binds: unknown[]): Promise<T[] | null> {
    return (await this.stub.waitFor(sql, binds as SqlStorageValue[], ms, key)) as T[] | null;
  }

  /** Statements as [sql, ...binds], run in one transaction. Returns each statement's rows. */
  async batch(...statements: [string, ...unknown[]][]): Promise<Row[][]> {
    return this.stub.batch(statements.map(([sql, ...binds]) => [sql, binds as SqlStorageValue[]]));
  }
}
