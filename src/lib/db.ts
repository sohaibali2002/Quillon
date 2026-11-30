// Persistence for memory, compaction state and MCP server config.
// Node's built-in sqlite (node:sqlite) keeps this dependency-free; the file
// lives in .data/quillon.db under the project root.
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";

const DATA_DIR = path.join(process.env.DATABASE_PATH
  ? path.dirname(process.env.DATABASE_PATH)
  : path.join(process.cwd(), ".data"));
const DB_FILE = process.env.DATABASE_PATH?.trim() || path.join(DATA_DIR, "quillon.db");

let db: DatabaseSync | null = null;

/**
 * The already-open handle, or null when nothing has needed the database yet.
 * Lets a caller share state *if* the database is in use without forcing a file
 * to be created (the pure security checks import rate-limit.ts with no DB).
 */
export function openDb(): DatabaseSync | null {
  return db;
}

export function getDb(): DatabaseSync {
  if (db) return db;

  mkdirSync(DATA_DIR, { recursive: true });
  db = new DatabaseSync(DB_FILE);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
  `);

  const applied = new Set<number>(
    db.prepare("SELECT id FROM schema_migrations").all().map((r) => Number(r.id)),
  );

  for (const m of MIGRATIONS) {
    if (applied.has(m.id)) continue;
    // A CHECK constraint can only be widened by rebuilding the table, and a
    // rebuild of a referenced table needs foreign-key enforcement off while it
    // runs. The pragma is a no-op inside a transaction, so it is toggled here.
    if (m.deferForeignKeys) db.exec("PRAGMA foreign_keys = OFF;");
    db.exec("BEGIN");
    try {
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations (id, name) VALUES (?, ?)").run(m.id, m.name);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    } finally {
      if (m.deferForeignKeys) db.exec("PRAGMA foreign_keys = ON;");
    }
  }
  const violations = db.prepare("PRAGMA foreign_key_check").all();
  if (violations.length > 0) {
    throw new Error(`schema is inconsistent: ${violations.length} foreign-key violation(s) after migration`);
  }

  return db;
}

const MIGRATIONS = [
  {
    id: 1,
    name: "agent-memory",
    sql: `
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'conversation'
          CHECK (scope IN ('conversation', 'agent')),
        content TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX idx_memories_conversation ON memories (conversation_id);
      CREATE INDEX idx_memories_scope ON memories (scope);
    `,
  },
  {
    id: 2,
    name: "context-compaction",
    sql: `
      CREATE TABLE compactions (
        conversation_id TEXT PRIMARY KEY,
        summary TEXT NOT NULL,
        compacted_count INTEGER NOT NULL DEFAULT 0,
        token_estimate INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
    `,
  },
  {
    id: 3,
    name: "mcp-servers",
    sql: `
      CREATE TABLE mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        transport TEXT NOT NULL CHECK (transport IN ('http', 'sse', 'stdio')),
        url TEXT,
        command TEXT,
        args TEXT NOT NULL DEFAULT '[]',
        env TEXT NOT NULL DEFAULT '{}',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
    `,
  },
  {
    id: 4,
    name: "brand-kits-and-assets",
    sql: `
      CREATE TABLE brand_kits (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        colors TEXT NOT NULL DEFAULT '{}',
        fonts TEXT NOT NULL DEFAULT '{}',
        guidelines TEXT NOT NULL DEFAULT '',
        voice TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE TABLE brand_assets (
        id TEXT PRIMARY KEY,
        kit_id TEXT NOT NULL REFERENCES brand_kits(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'logo',
        mime TEXT NOT NULL DEFAULT 'image/png',
        data TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX idx_brand_assets_kit ON brand_assets (kit_id);
    `,
  },
  {
    id: 5,
    name: "document-templates",
    sql: `
      CREATE TABLE doc_templates (
        id TEXT PRIMARY KEY,
        kit_id TEXT REFERENCES brand_kits(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('pptx', 'docx', 'xlsx')),
        source TEXT NOT NULL DEFAULT 'builtin' CHECK (source IN ('builtin', 'cloned', 'custom')),
        definition TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
    `,
  },
  {
    id: 6,
    name: "unattended-jobs",
    sql: `
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        model TEXT,
        schedule TEXT NOT NULL DEFAULT 'manual'
          CHECK (schedule IN ('manual', 'hourly', 'daily', 'weekly')),
        package_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at TEXT,
        next_run_at TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE TABLE job_runs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'error')),
        output TEXT NOT NULL DEFAULT '',
        error TEXT,
        duration_ms INTEGER,
        started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX idx_job_runs_job ON job_runs (job_id);
    `,
  },
  {
    id: 7,
    name: "cloud-computers",
    sql: `
      CREATE TABLE cloud_computers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        provider TEXT NOT NULL DEFAULT 'ssh',
        host TEXT NOT NULL,
        user TEXT NOT NULL DEFAULT 'ubuntu',
        workdir TEXT NOT NULL DEFAULT '/home/ubuntu/quillon',
        status TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('unknown', 'online', 'offline')),
        last_checked_at TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
    `,
  },
  {
    id: 8,
    name: "durable-execution",
    sql: `
      CREATE TABLE durable_runs (
        id TEXT PRIMARY KEY,
        org TEXT NOT NULL DEFAULT 'default',
        kind TEXT NOT NULL,
        input TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending','running','paused','done','error','dead')),
        priority INTEGER NOT NULL DEFAULT 5,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        checkpoint TEXT,
        result TEXT,
        error TEXT,
        worker_id TEXT,
        lease_until TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX idx_durable_runs_lease ON durable_runs (status, priority, lease_until);
      CREATE TABLE durable_steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES durable_runs(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','running','done','error','skipped')),
        input TEXT,
        output TEXT,
        error TEXT,
        started_at TEXT,
        finished_at TEXT,
        UNIQUE (run_id, seq)
      );
    `,
  },
  {
    id: 9,
    name: "transaction-engine",
    sql: `
      CREATE TABLE transactions (
        id TEXT PRIMARY KEY,
        org TEXT NOT NULL DEFAULT 'default',
        title TEXT NOT NULL,
        intent TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'planned'
          CHECK (status IN ('planned','simulated','awaiting_approval','executing','verifying','done','failed','compensated','rejected')),
        plan TEXT NOT NULL,
        simulation TEXT,
        verification TEXT,
        created_by TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE TABLE transaction_actions (
        id TEXT PRIMARY KEY,
        transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        payload TEXT NOT NULL,
        expected TEXT,
        undo TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending','executed','failed','compensated','skipped')),
        executed_result TEXT,
        executed_at TEXT,
        UNIQUE (transaction_id, seq)
      );
      CREATE TABLE agent_replay (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        kind TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX idx_agent_replay_run ON agent_replay (run_id, seq);
    `,
  },
  {
    id: 10,
    name: "capability-security",
    sql: `
      CREATE TABLE capabilities (
        id TEXT PRIMARY KEY,
        org TEXT NOT NULL DEFAULT 'default',
        subject TEXT NOT NULL,
        connector TEXT NOT NULL,
        action TEXT NOT NULL,
        resource TEXT,
        scope TEXT NOT NULL,
        issued_by TEXT,
        issued_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        expires_at TEXT NOT NULL,
        used_count INTEGER NOT NULL DEFAULT 0,
        max_uses INTEGER,
        revoked_at TEXT
      );
      CREATE INDEX idx_capabilities_subject ON capabilities (subject, expires_at);
    `,
  },
  {
    id: 11,
    name: "knowledge-graph",
    sql: `
      CREATE TABLE kg_entities (
        id TEXT PRIMARY KEY,
        org TEXT NOT NULL DEFAULT 'default',
        type TEXT NOT NULL,
        name TEXT NOT NULL,
        attrs TEXT NOT NULL DEFAULT '{}',
        confidence REAL NOT NULL DEFAULT 1.0,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE (org, type, name)
      );
      CREATE TABLE kg_edges (
        id TEXT PRIMARY KEY,
        org TEXT NOT NULL DEFAULT 'default',
        source_id TEXT NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
        relation TEXT NOT NULL,
        target_id TEXT NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
        source_system TEXT NOT NULL,
        source_ref TEXT,
        observed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE (org, source_id, relation, target_id, source_system, source_ref)
      );
    `,
  },
  {
    id: 12,
    name: "audit-log",
    sql: `
      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        org TEXT NOT NULL DEFAULT 'default',
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        resource TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '{}',
        ip TEXT,
        at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
    `,
  },
  {
    id: 14,
    name: "transaction-approver",
    sql: `
      ALTER TABLE transactions ADD COLUMN approved_by TEXT;
    `,
  },
  {
    id: 13,
    name: "verification-reports",
    sql: `
      CREATE TABLE verification_reports (
        id TEXT PRIMARY KEY,
        org TEXT NOT NULL DEFAULT 'default',
        target_kind TEXT NOT NULL,
        target_name TEXT NOT NULL,
        verdict TEXT NOT NULL CHECK (verdict IN ('pass','warn','fail')),
        checks TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
    `,
  },
  {
    id: 15,
    name: "security-hardening",
    sql: `
      ALTER TABLE mcp_servers ADD COLUMN tool_pin TEXT;
      CREATE TABLE session_revocations (
        subject TEXT PRIMARY KEY,
        revoked_before INTEGER NOT NULL DEFAULT 0,
        reason TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      ALTER TABLE audit_log ADD COLUMN prev_hash TEXT;
      ALTER TABLE audit_log ADD COLUMN hash TEXT;
      CREATE INDEX IF NOT EXISTS audit_log_org ON audit_log (org, id);
    `,
  },
  {
    id: 16,
    name: "audit-checkpoints",
    sql: `
      CREATE TABLE audit_checkpoints (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        org TEXT NOT NULL DEFAULT 'default',
        audit_count INTEGER NOT NULL,
        head_hash TEXT,
        prev_signature TEXT,
        signature TEXT NOT NULL,
        exported INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS audit_checkpoints_org ON audit_checkpoints (org, seq);
    `,
  },
  {
    id: 17,
    name: "tenancy-hardening",
    // Every row that can hold user data gets a tenant and (where it is personal)
    // an owner. Existing rows default to the sentinel tenant "legacy", which no
    // authenticated identity can ever resolve to, so pre-migration data is
    // invisible rather than shared.
    sql: `
      ALTER TABLE memories ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'legacy';
      ALTER TABLE memories ADD COLUMN owner_id TEXT NOT NULL DEFAULT 'legacy';
      CREATE INDEX IF NOT EXISTS memories_owner ON memories (tenant_id, owner_id, scope);
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS conversations_owner ON conversations (tenant_id, owner_id);
      ALTER TABLE transactions ADD COLUMN plan_hash TEXT;
      ALTER TABLE transactions ADD COLUMN approved_hash TEXT;
      ALTER TABLE transactions ADD COLUMN second_approved_by TEXT;
      ALTER TABLE transactions ADD COLUMN second_approved_hash TEXT;
      ALTER TABLE transactions ADD COLUMN execution_lease TEXT;
      CREATE INDEX IF NOT EXISTS transactions_org ON transactions (org, created_at DESC);
      CREATE INDEX IF NOT EXISTS durable_runs_org ON durable_runs (org, created_at DESC);
      CREATE INDEX IF NOT EXISTS verification_reports_org ON verification_reports (org, created_at DESC);
      CREATE INDEX IF NOT EXISTS capabilities_org ON capabilities (org, expires_at);
    `,
  },
  {
    id: 18,
    name: "tenant-scope-resources",
    // Connector credentials, MCP server configs and uploaded files move under
    // tenant (and where personal, owner) scope. Legacy rows land in the
    // "legacy" sentinel tenant so nothing pre-migration is shared by accident.
    sql: `
      ALTER TABLE mcp_servers ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'legacy';
      CREATE INDEX IF NOT EXISTS mcp_servers_tenant ON mcp_servers (tenant_id, created_at);
      CREATE TABLE IF NOT EXISTS uploads (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        media_type TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS uploads_tenant ON uploads (tenant_id, owner_id);
    `,
  },
  {
    id: 19,
    name: "evaluation-forensics",
    sql: `
      CREATE TABLE IF NOT EXISTS forensics_documents (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        pursuit_id TEXT,
        kind TEXT NOT NULL,
        filename TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        origin TEXT NOT NULL,
        attestation_json TEXT NOT NULL,
        protective_order INTEGER NOT NULL DEFAULT 0,
        text TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS forensics_documents_tenant ON forensics_documents (tenant_id, created_at);

      CREATE TABLE IF NOT EXISTS protest_decisions (
        id TEXT PRIMARY KEY,
        tribunal TEXT NOT NULL,
        docket TEXT NOT NULL,
        decision_date TEXT NOT NULL,
        agency TEXT NOT NULL,
        citation TEXT NOT NULL,
        url TEXT NOT NULL,
        outcome TEXT NOT NULL,
        text TEXT NOT NULL,
        extracted_json TEXT NOT NULL,
        extraction_version TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS protest_decisions_docket ON protest_decisions (tribunal, docket) WHERE docket <> '';

      CREATE TABLE IF NOT EXISTS decision_grounds (
        decision_id TEXT NOT NULL,
        ground TEXT NOT NULL,
        holding TEXT NOT NULL,
        standard TEXT NOT NULL,
        passage TEXT NOT NULL,
        PRIMARY KEY (decision_id, ground)
      );

      CREATE TABLE IF NOT EXISTS twin_runs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        pursuit_id TEXT,
        proposal_version TEXT,
        mode TEXT NOT NULL,
        model_versions TEXT NOT NULL,
        panel_outputs TEXT NOT NULL,
        report TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS twin_runs_tenant ON twin_runs (tenant_id, created_at);

      CREATE TABLE IF NOT EXISTS twin_findings (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        factor TEXT NOT NULL,
        class TEXT NOT NULL,
        criterion_ref TEXT,
        proposal_quote TEXT NOT NULL,
        quote_verified INTEGER NOT NULL,
        reasoning TEXT NOT NULL,
        suggested_fix TEXT NOT NULL,
        precedent_refs TEXT NOT NULL,
        user_disposition TEXT
      );
      CREATE INDEX IF NOT EXISTS twin_findings_run ON twin_findings (run_id);

      CREATE TABLE IF NOT EXISTS debrief_runs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        pursuit_id TEXT,
        debrief_document_id TEXT NOT NULL,
        report TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS debrief_runs_tenant ON debrief_runs (tenant_id, created_at);

      CREATE TABLE IF NOT EXISTS debrief_findings (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        text TEXT NOT NULL,
        linked_criterion TEXT,
        verification TEXT NOT NULL,
        proposal_quote TEXT,
        quote_verified INTEGER NOT NULL,
        indicators TEXT NOT NULL,
        ground_refs TEXT NOT NULL,
        materiality TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS debrief_findings_run ON debrief_findings (run_id);

      CREATE TABLE IF NOT EXISTS protest_clocks (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        pursuit_id TEXT NOT NULL,
        notice_date TEXT NOT NULL,
        computed_deadlines_json TEXT NOT NULL,
        rule_sources_json TEXT NOT NULL,
        acknowledged_by TEXT,
        acknowledged_at TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS protest_clocks_tenant ON protest_clocks (tenant_id, pursuit_id);

      CREATE TABLE IF NOT EXISTS forensics_calibration (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        run_id TEXT,
        factor TEXT NOT NULL,
        predicted TEXT NOT NULL,
        actual TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE INDEX IF NOT EXISTS forensics_calibration_tenant ON forensics_calibration (tenant_id, factor);
    `,
  },
  {
    id: 20,
    name: "twin-findings-per-run",
    sql: `
      CREATE TABLE twin_findings_v2 (
        id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        factor TEXT NOT NULL,
        class TEXT NOT NULL,
        criterion_ref TEXT,
        proposal_quote TEXT NOT NULL,
        quote_verified INTEGER NOT NULL,
        reasoning TEXT NOT NULL,
        suggested_fix TEXT NOT NULL,
        precedent_refs TEXT NOT NULL,
        user_disposition TEXT,
        PRIMARY KEY (run_id, id)
      );
      INSERT OR IGNORE INTO twin_findings_v2 (id, run_id, tenant_id, factor, class, criterion_ref, proposal_quote, quote_verified, reasoning, suggested_fix, precedent_refs, user_disposition)
        SELECT id, run_id, tenant_id, factor, class, criterion_ref, proposal_quote, quote_verified, reasoning, suggested_fix, precedent_refs, user_disposition FROM twin_findings;
      DROP TABLE twin_findings;
      ALTER TABLE twin_findings_v2 RENAME TO twin_findings;
      CREATE INDEX IF NOT EXISTS twin_findings_run ON twin_findings (run_id);
      CREATE INDEX IF NOT EXISTS twin_findings_tenant_finding ON twin_findings (tenant_id, id);
    `,
  },
  {
    id: 21,
    name: "cloud-computers-tenant",
    sql: `
      CREATE TABLE cloud_computers_v2 (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL DEFAULT 'default',
        name TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'ssh',
        host TEXT NOT NULL,
        user TEXT NOT NULL DEFAULT 'ubuntu',
        workdir TEXT NOT NULL DEFAULT '/home/ubuntu/quillon',
        status TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('unknown', 'online', 'offline')),
        last_checked_at TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      INSERT OR IGNORE INTO cloud_computers_v2 (id, name, provider, host, user, workdir, status, last_checked_at, created_at)
        SELECT id, name, provider, host, user, workdir, status, last_checked_at, created_at FROM cloud_computers;
      DROP TABLE cloud_computers;
      ALTER TABLE cloud_computers_v2 RENAME TO cloud_computers;
      CREATE UNIQUE INDEX IF NOT EXISTS cloud_computers_tenant_name ON cloud_computers (tenant_id, name);
      CREATE INDEX IF NOT EXISTS cloud_computers_tenant ON cloud_computers (tenant_id, created_at);
    `,
  },
  {
    id: 22,
    name: "tenant-partition-brand-jobs",
    sql: `
      ALTER TABLE brand_kits ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE doc_templates ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE jobs ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'default';
      CREATE INDEX IF NOT EXISTS brand_kits_tenant ON brand_kits (tenant_id, updated_at);
      CREATE INDEX IF NOT EXISTS doc_templates_tenant ON doc_templates (tenant_id, created_at);
      CREATE INDEX IF NOT EXISTS jobs_tenant ON jobs (tenant_id, created_at);
    `,
  },
  {
    id: 23,
    name: "forensics-document-confidentiality",
    sql: `
      -- Sealed text replaces the plaintext column; 'text' is kept (empty) so
      -- legacy rows can be migrated in place on first read.
      ALTER TABLE forensics_documents ADD COLUMN text_sealed TEXT NOT NULL DEFAULT '';
      ALTER TABLE forensics_documents ADD COLUMN key_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE forensics_documents ADD COLUMN access_scope TEXT NOT NULL DEFAULT 'tenant';
      ALTER TABLE forensics_documents ADD COLUMN attested_by TEXT NOT NULL DEFAULT '';
      ALTER TABLE forensics_documents ADD COLUMN attestation_claim_json TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE forensics_documents ADD COLUMN text_purged_at TEXT;
      CREATE TABLE IF NOT EXISTS forensics_document_acl (
        tenant_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        granted_by TEXT NOT NULL,
        granted_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, document_id, subject)
      );
      CREATE TABLE IF NOT EXISTS forensics_document_access (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        document_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS forensics_document_access_doc ON forensics_document_access (tenant_id, document_id, at);
    `,
  },
  {
    id: 24,
    name: "mcp-stdio-network-approval",
    sql: `
      -- 0 denies the child any outbound network; 1 is an explicit operator grant.
      ALTER TABLE mcp_servers ADD COLUMN allow_network INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    id: 25,
    name: "shared-rate-limits",
    sql: `
      -- Rate limits live here, not in one process's memory, so every instance
      -- behind the load balancer counts the same caller in the same window.
      CREATE TABLE IF NOT EXISTS rate_limits (
        key TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        reset_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS rate_limits_reset ON rate_limits (reset_at);
    `,
  },
  {
    id: 26,
    name: "nexus-core",
    sql: `
      -- Versioned four-layer ontology (all layers; tenant overlays carry the
      -- tenant id, system layers use 'system').
      CREATE TABLE IF NOT EXISTS nexus_ontology (
        id TEXT NOT NULL,
        tenant_id TEXT NOT NULL DEFAULT 'system',
        layer INTEGER NOT NULL,
        version INTEGER NOT NULL,
        label TEXT NOT NULL,
        extends TEXT,
        fields TEXT NOT NULL,
        identity_fields TEXT NOT NULL,
        authoritative_fields TEXT NOT NULL DEFAULT '{}',
        created_by TEXT NOT NULL,
        effective_at TEXT NOT NULL,
        retired_at TEXT
      );
      CREATE INDEX IF NOT EXISTS nexus_ontology_id ON nexus_ontology (id, effective_at);

      -- Registered connector packages (published does not imply trusted).
      CREATE TABLE IF NOT EXISTS nexus_connectors (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        version TEXT NOT NULL,
        label TEXT NOT NULL,
        protocol TEXT NOT NULL,
        certification TEXT NOT NULL,
        generated INTEGER NOT NULL DEFAULT 0,
        owns TEXT NOT NULL DEFAULT '[]',
        registered_at TEXT NOT NULL
      );

      -- Semantic compiler: raw vendor field -> ontology field mappings with
      -- confidence and review state. Accepted only; a rejected mapping is
      -- never stored so the suggestion can be re-derived later.
      CREATE TABLE IF NOT EXISTS nexus_mappings (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_field TEXT NOT NULL,
        ontology_type TEXT NOT NULL,
        ontology_field TEXT NOT NULL,
        confidence REAL NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('automatic','requires_review','approved','rejected')),
        reason TEXT,
        created_at TEXT NOT NULL,
        reviewed_by TEXT,
        reviewed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS nexus_mappings_lookup
        ON nexus_mappings (tenant_id, connector_id, ontology_type, status);

      -- Entity resolution clusters and their member source records.
      CREATE TABLE IF NOT EXISTS nexus_clusters (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        ontology_type TEXT NOT NULL,
        resolution TEXT NOT NULL DEFAULT 'probabilistic',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS nexus_clusters_type ON nexus_clusters (tenant_id, ontology_type);
      CREATE TABLE IF NOT EXISTS nexus_cluster_members (
        cluster_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        identity_key TEXT,
        matched_on TEXT NOT NULL,
        confidence REAL NOT NULL,
        merged_by TEXT,
        merged_at TEXT,
        PRIMARY KEY (cluster_id, connector_id, source_type, source_id)
      );
      CREATE INDEX IF NOT EXISTS nexus_members_identity ON nexus_cluster_members (tenant_id, identity_key);
      CREATE INDEX IF NOT EXISTS nexus_members_lookup ON nexus_cluster_members (tenant_id, connector_id, source_type, source_id);

      -- Temporal knowledge graph: every fact version, bitemporal.
      CREATE TABLE IF NOT EXISTS nexus_facts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cluster_id TEXT NOT NULL,
        ontology_type TEXT NOT NULL,
        field TEXT NOT NULL,
        value TEXT NOT NULL,
        ownership TEXT NOT NULL CHECK (ownership IN ('authoritative','replicated','derived','unverified_claim','conflicting')),
        authority_system TEXT NOT NULL,
        classification TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        valid_to TEXT,
        transaction_at TEXT NOT NULL,
        source_connector TEXT NOT NULL,
        source_ref TEXT,
        confidence REAL NOT NULL DEFAULT 1,
        superseded_by TEXT
      );
      CREATE INDEX IF NOT EXISTS nexus_facts_cluster ON nexus_facts (tenant_id, cluster_id, field, transaction_at);
      CREATE INDEX IF NOT EXISTS nexus_facts_valid ON nexus_facts (tenant_id, cluster_id, valid_from);

      -- Normalized event log (state fabric ingestion, exactly-once by key).
      CREATE TABLE IF NOT EXISTS nexus_events (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        source_event_id TEXT NOT NULL,
        normalized_event TEXT NOT NULL,
        cluster_id TEXT,
        occurred_at TEXT NOT NULL,
        ingested_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        duplicate_of TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS nexus_events_source
        ON nexus_events (tenant_id, connector_id, source_event_id);

      -- Reconciliation: drift detection and repair tracking.
      CREATE TABLE IF NOT EXISTS nexus_reconciliation (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cluster_id TEXT NOT NULL,
        field TEXT NOT NULL,
        authoritative_value TEXT NOT NULL,
        drifted_value TEXT NOT NULL,
        drift_system TEXT NOT NULL,
        detected_at TEXT NOT NULL,
        repaired_at TEXT,
        repair_tx_id TEXT
      );
      CREATE INDEX IF NOT EXISTS nexus_recon_open ON nexus_reconciliation (tenant_id, repaired_at);

      -- Authority: attenuated capability grants.
      CREATE TABLE IF NOT EXISTS nexus_grants (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        subject TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        permission TEXT NOT NULL,
        scope TEXT NOT NULL,
        classification_ceiling TEXT NOT NULL,
        executions_used INTEGER NOT NULL DEFAULT 0,
        plan_hash TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS nexus_grants_subject ON nexus_grants (tenant_id, subject, revoked_at);

      -- Transaction engine: governed multi-system executions.
      CREATE TABLE IF NOT EXISTS nexus_transactions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        template_id TEXT,
        capability TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('preparing','checking','executing','verifying','committed','compensating','compensated','failed','needs_review')),
        input TEXT NOT NULL,
        output TEXT,
        grant_id TEXT NOT NULL,
        verification_level INTEGER NOT NULL DEFAULT 0,
        evidence TEXT,
        trace_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS nexus_tx_status ON nexus_transactions (tenant_id, status, created_at);

      -- Per-transaction step ledger (saga log for compensation decisions).
      CREATE TABLE IF NOT EXISTS nexus_transaction_steps (
        tx_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        capability TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending','succeeded','failed','compensated','compensation_failed','skipped')),
        input TEXT NOT NULL,
        output TEXT,
        compensation_output TEXT,
        verification_level INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        at TEXT NOT NULL,
        PRIMARY KEY (tx_id, seq)
      );

      -- Evidence packages: what was claimed, verified, witnessed.
      CREATE TABLE IF NOT EXISTS nexus_evidence (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        tx_id TEXT NOT NULL,
        claim TEXT NOT NULL,
        verification_level INTEGER NOT NULL,
        readback TEXT,
        witnessed_at TEXT NOT NULL,
        source_connector TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS nexus_evidence_tx ON nexus_evidence (tenant_id, tx_id);

      -- Credential broker registry: named credential references, never values.
      CREATE TABLE IF NOT EXISTS nexus_credentials (
        connector_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        credential_ref TEXT NOT NULL,
        scopes TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        rotated_at TEXT,
        PRIMARY KEY (connector_id, tenant_id)
      );

      -- Process templates: declarative cross-system business processes.
      CREATE TABLE IF NOT EXISTS nexus_templates (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        steps TEXT NOT NULL,
        invariants TEXT NOT NULL DEFAULT '[]',
        requires_human_approval TEXT NOT NULL DEFAULT '[]',
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      -- Audit trail for every governed Nexus decision and execution.
      CREATE TABLE IF NOT EXISTS nexus_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        action TEXT NOT NULL,
        subject TEXT,
        detail TEXT NOT NULL DEFAULT '{}',
        trace_id TEXT,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS nexus_audit_at ON nexus_audit (tenant_id, at);
    `,
  },
  {
    id: 27,
    name: "transaction-compensation-hardening",
    deferForeignKeys: true,
    sql: `
      -- Rebuild: the status set now carries a truthful compensation outcome
      -- (partially_compensated / compensation_failed) and needs_review for a
      -- transaction whose worker died mid-flight. The old schema claimed
      -- 'compensated' even when a reversal had failed.
      CREATE TABLE transactions_hardened (
        id TEXT PRIMARY KEY,
        org TEXT NOT NULL DEFAULT 'default',
        title TEXT NOT NULL,
        intent TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'planned'
          CHECK (status IN ('planned','simulated','awaiting_approval','executing','verifying','done','failed','compensated','partially_compensated','compensation_failed','needs_review','rejected')),
        plan TEXT NOT NULL,
        simulation TEXT,
        verification TEXT,
        created_by TEXT,
        approved_by TEXT,
        plan_hash TEXT,
        approved_hash TEXT,
        second_approved_by TEXT,
        second_approved_hash TEXT,
        -- The holder of the execution lease, when that lease expires (an ISO
        -- timestamp, never compared against the holder) and a fencing token
        -- that a late worker must present to write anything.
        execution_lease TEXT,
        execution_lease_until TEXT,
        execution_lease_token TEXT,
        compensation TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      INSERT INTO transactions_hardened
        (id, org, title, intent, status, plan, simulation, verification, created_by, approved_by,
         plan_hash, approved_hash, second_approved_by, second_approved_hash, execution_lease, created_at, updated_at)
        SELECT id, org, title, intent, status, plan, simulation, verification, created_by, approved_by,
         plan_hash, approved_hash, second_approved_by, second_approved_hash, execution_lease, created_at, updated_at
        FROM transactions;
      DROP TABLE transactions;
      ALTER TABLE transactions_hardened RENAME TO transactions;
      CREATE INDEX IF NOT EXISTS idx_transactions_lease ON transactions (org, status, execution_lease_until);

      CREATE TABLE transaction_actions_hardened (
        id TEXT PRIMARY KEY,
        transaction_id TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        payload TEXT NOT NULL,
        expected TEXT,
        undo TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending','executed','failed','compensated','compensation_failed','skipped')),
        executed_result TEXT,
        executed_at TEXT,
        compensation_error TEXT,
        compensated_at TEXT,
        UNIQUE (transaction_id, seq)
      );
      INSERT INTO transaction_actions_hardened
        (id, transaction_id, seq, kind, target, payload, expected, undo, status, executed_result, executed_at)
        SELECT id, transaction_id, seq, kind, target, payload, expected, undo, status, executed_result, executed_at
        FROM transaction_actions;
      DROP TABLE transaction_actions;
      ALTER TABLE transaction_actions_hardened RENAME TO transaction_actions;
      CREATE INDEX IF NOT EXISTS idx_transaction_actions_tx ON transaction_actions (transaction_id, seq);

      -- Single-use, signed authorizations for reversing completed work. The
      -- signature binds the authorization to tenant, transaction and plan hash;
      -- the row makes it single-use; expiry bounds its life.
      CREATE TABLE compensation_authorizations (
        id TEXT PRIMARY KEY,
        org TEXT NOT NULL,
        transaction_id TEXT NOT NULL,
        plan_hash TEXT NOT NULL,
        issued_by TEXT NOT NULL,
        issued_for TEXT,
        reason TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        consumed_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_compensation_auth_tx
        ON compensation_authorizations (org, transaction_id, consumed_at);
    `,
  },
  {
    id: 28,
    name: "knowledge-graph-record-acl",
    sql: `
      -- Record-level access control for graph facts, copied from the source
      -- system's restriction at ingestion time so a fact keeps the access rule
      -- it was read under even after the source changes.
      ALTER TABLE nexus_facts ADD COLUMN acl TEXT NOT NULL DEFAULT '{"visibility":"tenant"}';
      ALTER TABLE nexus_facts ADD COLUMN acl_version INTEGER NOT NULL DEFAULT 0;
      -- Who wrote the fact and under which authority (trusted ingestion or an
      -- elevated human), so provenance is auditable per version.
      ALTER TABLE nexus_facts ADD COLUMN write_authority TEXT NOT NULL DEFAULT 'legacy';
      ALTER TABLE nexus_facts ADD COLUMN written_by TEXT NOT NULL DEFAULT '';
      CREATE INDEX IF NOT EXISTS nexus_facts_acl ON nexus_facts (tenant_id, cluster_id, field, valid_to);

      -- Every refused or conflicting graph write, with both sides preserved.
      CREATE TABLE nexus_fact_conflicts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        cluster_id TEXT NOT NULL,
        field TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('denied_write','conflicting_write','stale_write')),
        incoming_value TEXT NOT NULL,
        incumbent_value TEXT,
        incoming_authority TEXT NOT NULL,
        incumbent_authority TEXT,
        actor_id TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '{}',
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS nexus_fact_conflicts_cluster
        ON nexus_fact_conflicts (tenant_id, cluster_id, at);

      -- Consumption ledger for ingestion tokens (single use, replay-proof).
      CREATE TABLE nexus_ingestion_nonces (
        nonce TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT NOT NULL
      );
    `,
  },
  {
    id: 29,
    name: "verification-file-binding",
    sql: `
      -- A verification report is reproducible only when it is bound to the exact
      -- bytes it was computed from: the hash, the parser version and the file
      -- identity travel with the report.
      ALTER TABLE verification_reports ADD COLUMN file_sha256 TEXT NOT NULL DEFAULT '';
      ALTER TABLE verification_reports ADD COLUMN file_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE verification_reports ADD COLUMN file_bytes INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE verification_reports ADD COLUMN parser_version TEXT NOT NULL DEFAULT '';
      ALTER TABLE verification_reports ADD COLUMN source TEXT NOT NULL DEFAULT 'summary';
      CREATE INDEX IF NOT EXISTS verification_reports_hash
        ON verification_reports (org, file_sha256);
    `,
  },
  {
    id: 30,
    name: "nexus-approvals-and-idempotency",
    sql: `
      -- Human approvals: a signed, expiring, single-use token bound to the
      -- tenant, capability, grant, exact input hash and (when planned) plan
      -- hash. Presence of a token is never the test; verification is.
      CREATE TABLE IF NOT EXISTS nexus_approvals (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        capability TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        plan_hash TEXT,
        approver_id TEXT NOT NULL,
        token TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        consumed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS nexus_approvals_lookup
        ON nexus_approvals (tenant_id, capability, consumed_at);

      -- Idempotent-write reservations: the row is inserted *before* the call
      -- (one atomic claim per tenant/connector/capability/input), not read
      -- then written, so two concurrent identical requests cannot both run.
      CREATE TABLE IF NOT EXISTS nexus_idempotency (
        tenant_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        capability TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        tx_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, connector_id, capability, input_hash)
      );
      CREATE INDEX IF NOT EXISTS nexus_idempotency_tx ON nexus_idempotency (tx_id);

      -- Reversal bookkeeping for sagas: which transaction was reversed, by
      -- which reversal transaction, and how completely.
      CREATE TABLE IF NOT EXISTS nexus_reversals (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        transaction_id TEXT NOT NULL,
        reversal_tx_id TEXT,
        status TEXT NOT NULL CHECK (status IN ('reversed','partially_reversed','not_reversible','failed')),
        detail TEXT NOT NULL DEFAULT '{}',
        actor_id TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS nexus_reversals_tx ON nexus_reversals (tenant_id, transaction_id, at);
    `,
  },
  {
    id: 31,
    name: "nexus-transaction-actors",
    sql: `
      -- Who a committed effect belongs to. Without this the reversal guard
      -- could not tell the accountable human (who may reverse their agent's
      -- work) from someone else (who needs a verified approval): the column
      -- was missing and every reversal looked like "another actor's".
      ALTER TABLE nexus_transactions ADD COLUMN actor_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE nexus_transactions ADD COLUMN agent_id TEXT;
      CREATE INDEX IF NOT EXISTS nexus_tx_actor ON nexus_transactions (tenant_id, actor_id);
    `,
  },
];
