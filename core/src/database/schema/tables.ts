/**
 * Core SQLite table DDL — extracted from database-adapter.ts in Phase 2d
 * W2-T4. Exported as an ordered array of CREATE TABLE statements applied
 * by the adapter's initialize() flow.
 *
 * These statements and `schema/migrations.ts` are two descriptions of the same
 * schema, reaching it by different routes: a NEW database gets its shape from
 * the CREATE TABLE below, an EXISTING one from the migrations. Let them
 * disagree and the two kinds of database end up with different schemas.
 *
 * So both directions have to hold when a column is added to a table that has
 * already shipped:
 *
 *  - declare it here, so new databases get it in one statement, AND
 *  - add a migration for it, so existing databases get it too.
 *
 * `records.linked_geography_files` had only the second half for ten months —
 * the geography feature added the ALTER and never updated this DDL — so every
 * new database created the table without the column and immediately altered it
 * back in. Harmless in effect, but it meant this file had stopped describing
 * the real schema. The first half of that invariant is enforced by a test:
 * a fresh database must not have to RUN any column migration, so anything the
 * ledger records as `applied` rather than `adopted` on a new database means
 * these two files have drifted apart again.
 */

export const CORE_TABLE_STATEMENTS: string[] = [
  // Migration ledger. First in the list so it is available to Step 2 of
  // initialize(), which records into it.
  //
  // `outcome` distinguishes a migration this database actually executed
  // ('applied') from one whose shape it already had when the ledger was
  // introduced ('adopted'). Without that split every pre-existing deployment
  // would look, on its first run after the ledger landed, exactly like a fresh
  // database that had just run every migration — which is precisely the kind
  // of "looks like it worked" answer the ledger exists to stop giving.
  `CREATE TABLE IF NOT EXISTS schema_migrations (
    id TEXT PRIMARY KEY,
    outcome TEXT NOT NULL,
    applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,

  // Users table for API keys and sessions
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    role TEXT NOT NULL,
    email TEXT,
    name TEXT,
    avatar_url TEXT,
    password_hash TEXT,
    auth_provider TEXT DEFAULT 'password',
    provider_user_id TEXT,
    email_verified BOOLEAN DEFAULT FALSE,
    pending_email TEXT,
    pending_email_token TEXT,
    pending_email_expires DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,

  // API keys table
  `CREATE TABLE IF NOT EXISTS api_keys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key_hash TEXT UNIQUE NOT NULL,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    expires_at DATETIME,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users (id)
  )`,

  // Sessions table
  `CREATE TABLE IF NOT EXISTS sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_hash TEXT UNIQUE NOT NULL,
    user_id INTEGER NOT NULL,
    expires_at DATETIME NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users (id)
  )`,

  // Search index table
  `CREATE TABLE IF NOT EXISTS search_index (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    record_id TEXT NOT NULL,
    record_type TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT,
    tags TEXT,
    metadata TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    title_normalized TEXT,
    content_preview TEXT,
    word_count INTEGER,
    UNIQUE(record_id, record_type)
  )`,

  // Records table
  `CREATE TABLE IF NOT EXISTS records (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT DEFAULT 'draft',
    workflow_state TEXT DEFAULT 'draft',
    content TEXT,
    metadata TEXT,
    geography TEXT,
    attached_files TEXT,
    linked_records TEXT,
    linked_geography_files TEXT,
    path TEXT,
    author TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,

  // Audit logs table
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    action TEXT NOT NULL,
    resource_type TEXT,
    resource_id TEXT,
    details TEXT,
    ip_address TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    source TEXT,
    outcome TEXT,
    message TEXT,
    metadata TEXT,
    actor_username TEXT,
    actor_role TEXT,
    target_name TEXT,
    FOREIGN KEY (user_id) REFERENCES users (id)
  )`,

  // Storage files table for UUID-based file tracking
  `CREATE TABLE IF NOT EXISTS storage_files (
    id TEXT PRIMARY KEY, -- UUID
    original_name TEXT NOT NULL,
    stored_filename TEXT NOT NULL,
    folder TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    provider_path TEXT NOT NULL,
    size INTEGER NOT NULL,
    mime_type TEXT NOT NULL,
    description TEXT,
    uploaded_by TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,

  // Geography files table (FA-CORE-011). The markdown file on disk stays the
  // source of truth; this mirror lets DB-backed consumers (search, linked-
  // records joins) see geography rows instead of the FS being invisible to
  // them. bounds/metadata are stored as JSON TEXT.
  `CREATE TABLE IF NOT EXISTS geography_files (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT,
    srid INTEGER DEFAULT 4326,
    bounds TEXT,
    metadata TEXT,
    file_path TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,

  // Email verification tokens table
  `CREATE TABLE IF NOT EXISTS email_verifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    email TEXT NOT NULL,
    token TEXT UNIQUE NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('initial', 'change')),
    expires_at DATETIME NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  )`,

  // Record drafts table (temporary until v3 collaboration).
  //
  // `version` + `last_edit_session`: optimistic concurrency for draft saves.
  // Every write increments `version` and records which editor session made it
  // (NULL for writers that send none), so a save based on an outdated copy can
  // be refused instead of silently overwriting a newer one. See
  // DraftStore.saveDraft. Existing databases get both columns from
  // runDraftVersionMigrations in schema/migrations.ts.
  `CREATE TABLE IF NOT EXISTS record_drafts (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    type TEXT NOT NULL,
    status TEXT DEFAULT 'draft',
    workflow_state TEXT DEFAULT 'draft',
    markdown_body TEXT,
    metadata TEXT,
    geography TEXT,
    attached_files TEXT,
    linked_records TEXT,
    linked_geography_files TEXT,
    author TEXT,
    created_by TEXT,
    last_draft_saved_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    version INTEGER NOT NULL DEFAULT 1,
    last_edit_session TEXT
  )`,

  // Record locks table (temporary until v3 collaboration). Deliberately NO
  // FK to records(id): editing locks are taken on DRAFTS, whose id exists
  // only in record_drafts until publish, so an enforced FK made draft
  // locking impossible. The table is ephemeral (locks expire); deleteRecord
  // cleans up explicitly. Existing databases are rebuilt to this shape by
  // ensureRecordLocksWithoutFk in schema/migrations.ts.
  `CREATE TABLE IF NOT EXISTS record_locks (
    record_id TEXT PRIMARY KEY,
    locked_by TEXT NOT NULL,
    locked_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME
  )`,

  // Issued legal document numbers — the uniqueness authority for numbering.
  //
  // The number itself lives in the record's metadata JSON, so there is no
  // column on `records` to constrain and nothing stopped two concurrent
  // creates of the same type/year from being issued the same number: the
  // sequence was read, then written, with no lock between. This table turns
  // the PRIMARY KEY into that lock — a number is RESERVED here before the
  // record row exists, so the loser of a race gets a constraint violation and
  // retries with the next sequence instead of silently duplicating.
  //
  // Deliberately NO FK to records(id), for the same reason record_locks has
  // none: reservation happens before the record is inserted (and, on the
  // draft→publish path, against an id that lives in record_drafts until the
  // saga commits), so an enforced FK would reject every reservation with
  // foreign_keys=ON.
  `CREATE TABLE IF NOT EXISTS document_numbers (
    document_number TEXT PRIMARY KEY,
    record_type TEXT NOT NULL,
    year INTEGER NOT NULL,
    record_id TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`,

  // Saga states table for saga pattern persistence and recovery
  `CREATE TABLE IF NOT EXISTS saga_states (
    id TEXT PRIMARY KEY,
    saga_type TEXT NOT NULL,
    saga_version TEXT,
    context TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'executing', 'completed', 'failed', 'compensating', 'compensated')),
    current_step INTEGER DEFAULT 0,
    step_results TEXT NOT NULL DEFAULT '[]',
    started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at DATETIME,
    error TEXT,
    compensation_status TEXT CHECK (compensation_status IN ('pending', 'executing', 'completed', 'failed', 'partial')),
    compensation_completed_at DATETIME,
    compensation_error TEXT,
    idempotency_key TEXT UNIQUE,
    correlation_id TEXT NOT NULL
  )`,

  // Saga resource locks for concurrency control
  `CREATE TABLE IF NOT EXISTS saga_resource_locks (
    resource_key TEXT PRIMARY KEY,
    saga_id TEXT NOT NULL,
    acquired_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at DATETIME NOT NULL,
    FOREIGN KEY (saga_id) REFERENCES saga_states(id) ON DELETE CASCADE
  )`,

  // Login-attempt throttling / account lockout (FA-API-007). One row per
  // username (case-normalized): running failed-attempt count + a lockout
  // window. Cleared on a successful login.
  `CREATE TABLE IF NOT EXISTS login_attempts (
    username TEXT PRIMARY KEY,
    failed_count INTEGER NOT NULL DEFAULT 0,
    first_failed_at DATETIME,
    last_failed_at DATETIME,
    locked_until DATETIME
  )`,

  // Password reset tokens (forgot-password flow). Distinct from
  // email_verifications: different lifecycle (single-use credential reset,
  // not address confirmation). Only the token HASH is stored — the plaintext
  // exists exactly once, in the reset link handed to the user, and is never
  // persisted or logged. Single-use is enforced by consumed_at; TTL by
  // expires_at. ON DELETE CASCADE so deleting a user drops their tokens.
  `CREATE TABLE IF NOT EXISTS password_reset_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    expires_at DATETIME NOT NULL,
    consumed_at DATETIME,
    created_ip TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
  )`,

  // Operator notification center — the durable, admin-facing "inbox". This is
  // the channel-free sink that works with zero comms config: password-reset
  // requests that can't reach a user (no email channel), plus system signal
  // (backup failed, security alerts, update available). NOT git-backed —
  // these are operational read/unread state, not civic records, and some
  // carry references that must never enter version control.
  //
  // severity: info | warning | critical | action ('action' = a task the
  // operator must act on, e.g. a reset request). status drives the unread
  // badge. dedupe_key lets a recurring signal ("update available") collapse
  // instead of piling up while it stays unresolved (handled in the store).
  `CREATE TABLE IF NOT EXISTS operator_notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'critical', 'action')),
    title TEXT NOT NULL,
    body TEXT,
    data TEXT,
    status TEXT NOT NULL DEFAULT 'unread' CHECK (status IN ('unread', 'read', 'dismissed')),
    audience_role TEXT,
    dedupe_key TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    read_at DATETIME,
    dismissed_at DATETIME
  )`,
];
