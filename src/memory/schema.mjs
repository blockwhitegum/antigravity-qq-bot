import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const SCHEMA_VERSION = 1;

export function openMemoryDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- Tier 2A: Complete raw QQ message archive (0 LLM tokens on ingest)
    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_key TEXT NOT NULL,
      msg_id TEXT,
      user_id TEXT NOT NULL,
      sender_name TEXT NOT NULL DEFAULT '',
      is_self INTEGER NOT NULL DEFAULT 0,
      reply_to_msg_id TEXT,
      content TEXT NOT NULL DEFAULT '',
      media_json TEXT,
      ts_ms INTEGER NOT NULL,
      consolidated INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_messages_chat_seq
      ON messages(chat_key, seq DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_chat_ts
      ON messages(chat_key, ts_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_messages_chat_msgid
      ON messages(chat_key, msg_id);
    CREATE INDEX IF NOT EXISTS idx_messages_unconsolidated
      ON messages(chat_key, consolidated, seq);
    CREATE INDEX IF NOT EXISTS idx_messages_pending
      ON messages(chat_key, ts_ms) WHERE consolidated = 0;
    CREATE INDEX IF NOT EXISTS idx_messages_participant
      ON messages(chat_key, user_id, ts_ms DESC) WHERE is_self = 0;
    CREATE INDEX IF NOT EXISTS idx_messages_with_files
      ON messages(chat_key, seq DESC) WHERE instr(lower(media_json), '"file"') > 0;

    -- CJK-tokenized FTS5 index over raw messages
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      seq UNINDEXED,
      chat_key UNINDEXED,
      user_id UNINDEXED,
      sender_name,
      fts_tokens,
      tokenize = 'unicode61 remove_diacritics 2'
    );

    -- Tier 2B: Bi-temporal atomic semantic & episodic memories (Mem0 + Graphiti)
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      entity_id TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'fact',
      content TEXT NOT NULL,
      salience REAL NOT NULL DEFAULT 0.5,
      confidence REAL NOT NULL DEFAULT 0.8,
      access_count INTEGER NOT NULL DEFAULT 0,
      last_accessed_ms INTEGER NOT NULL,
      created_ms INTEGER NOT NULL,
      updated_ms INTEGER NOT NULL,
      valid_from_ms INTEGER NOT NULL,
      valid_until_ms INTEGER,
      superseded_by TEXT,
      evidence_seqs_json TEXT NOT NULL DEFAULT '[]',
      fingerprint TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_memories_scope_valid
      ON memories(scope, valid_until_ms, updated_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_memories_entity_valid
      ON memories(scope, entity_id, valid_until_ms);
    CREATE INDEX IF NOT EXISTS idx_memories_fingerprint
      ON memories(scope, fingerprint);

    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      memory_id UNINDEXED,
      scope UNINDEXED,
      entity_id,
      kind,
      fts_tokens,
      tokenize = 'unicode61 remove_diacritics 2'
    );

    -- Tier 1A: Hermes/Letta hard-capped hot core memory blocks per chat
    CREATE TABLE IF NOT EXISTS core_blocks (
      chat_key TEXT NOT NULL,
      block_name TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      max_chars INTEGER NOT NULL DEFAULT 1200,
      updated_ms INTEGER NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (chat_key, block_name)
    );

    -- Tier 1B: Per-speaker compact profile cards (only active speakers injected!)
    CREATE TABLE IF NOT EXISTS member_cards (
      chat_key TEXT NOT NULL,
      user_id TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      aliases_json TEXT NOT NULL DEFAULT '[]',
      card_text TEXT NOT NULL DEFAULT '',
      max_chars INTEGER NOT NULL DEFAULT 240,
      msg_count INTEGER NOT NULL DEFAULT 0,
      last_seen_ms INTEGER NOT NULL DEFAULT 0,
      updated_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (chat_key, user_id)
    );

    CREATE INDEX IF NOT EXISTS idx_member_cards_recent
      ON member_cards(chat_key, last_seen_ms DESC);

    -- Bounded Antigravity conversation episodes (rotates before context bloats)
    CREATE TABLE IF NOT EXISTS episodes (
      id TEXT PRIMARY KEY,
      chat_key TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      turn_count INTEGER NOT NULL DEFAULT 0,
      frozen_core_hash TEXT NOT NULL DEFAULT '',
      prompt_tokens_est INTEGER NOT NULL DEFAULT 0,
      created_ms INTEGER NOT NULL,
      last_active_ms INTEGER NOT NULL,
      retired_ms INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_episodes_chat_status
      ON episodes(chat_key, status, last_active_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_episodes_conv
      ON episodes(conversation_id);

    -- Sleep-time consolidation watermarks
    CREATE TABLE IF NOT EXISTS consolidation_state (
      chat_key TEXT PRIMARY KEY,
      last_consolidated_seq INTEGER NOT NULL DEFAULT 0,
      last_consolidated_ms INTEGER NOT NULL DEFAULT 0,
      total_runs INTEGER NOT NULL DEFAULT 0
    );

    -- Group slang / procedural shorthand memory
    CREATE TABLE IF NOT EXISTS slang (
      id TEXT PRIMARY KEY,
      chat_key TEXT NOT NULL,
      term TEXT NOT NULL,
      meaning TEXT NOT NULL,
      usage_hint TEXT NOT NULL DEFAULT '',
      confidence REAL NOT NULL DEFAULT 0.6,
      updated_ms INTEGER NOT NULL,
      UNIQUE(chat_key, term)
    );

    -- Quantitative token efficiency & latency telemetry
    CREATE TABLE IF NOT EXISTS token_telemetry (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      episode_id TEXT,
      turn_index INTEGER NOT NULL DEFAULT 0,
      model TEXT NOT NULL DEFAULT '',
      prompt_tokens_est INTEGER NOT NULL DEFAULT 0,
      delta_tokens_est INTEGER NOT NULL DEFAULT 0,
      cached_prefix_tokens_est INTEGER NOT NULL DEFAULT 0,
      tool_schema_tokens_est INTEGER NOT NULL DEFAULT 0,
      reply_chars INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      ts_ms INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_telemetry_ts
      ON token_telemetry(ts_ms DESC);

    -- Full turn observability: exact prompt context, thinking process, tool calls & real tokens
    CREATE TABLE IF NOT EXISTS turn_traces (
      id TEXT PRIMARY KEY,
      chat_key TEXT NOT NULL,
      episode_id TEXT,
      conversation_id TEXT,
      kind TEXT NOT NULL DEFAULT 'reply',
      turn_index INTEGER NOT NULL DEFAULT 1,
      reused_episode INTEGER NOT NULL DEFAULT 0,
      model TEXT NOT NULL DEFAULT '',
      trigger_summary TEXT NOT NULL DEFAULT '',
      prompt_sent TEXT NOT NULL DEFAULT '',
      prompt_sections_json TEXT NOT NULL DEFAULT '[]',
      thinking_json TEXT NOT NULL DEFAULT '[]',
      tool_calls_json TEXT NOT NULL DEFAULT '[]',
      sent_messages_json TEXT NOT NULL DEFAULT '[]',
      actual_input_tokens INTEGER,
      actual_cache_read_tokens INTEGER,
      actual_output_tokens INTEGER,
      est_prompt_tokens INTEGER NOT NULL DEFAULT 0,
      est_cached_tokens INTEGER NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      ts_ms INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_turn_traces_chat_ts
      ON turn_traces(chat_key, ts_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_turn_traces_ts
      ON turn_traces(ts_ms DESC);

    -- Extensible global per-user affinity / relationship state (shared across group & DM)
    CREATE TABLE IF NOT EXISTS user_affinities (
      user_id TEXT PRIMARY KEY,
      display_name TEXT NOT NULL DEFAULT '',
      score REAL NOT NULL DEFAULT 50,
      stage TEXT NOT NULL DEFAULT '亲近',
      mood TEXT NOT NULL DEFAULT '平静',
      relation_label TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '{}',
      last_reason TEXT NOT NULL DEFAULT '',
      interaction_count INTEGER NOT NULL DEFAULT 0,
      updated_ms INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS affinity_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      delta REAL NOT NULL,
      score_after REAL NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'llm',
      ts_ms INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_affinity_events_user_ts
      ON affinity_events(user_id, ts_ms DESC);
  `);

  db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)`).run(String(SCHEMA_VERSION));
  return db;
}

/**
 * Opens an existing memory SQLite database in zero-DDL, read-only mode.
 * Used by latency-sensitive PreToolUse hooks so they never acquire write locks or run schema DDL.
 */
export function openMemoryDatabaseReadOnly(dbPath) {
  if (!dbPath || dbPath === ':memory:' || !fs.existsSync(dbPath)) return null;
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000;');
    return db;
  } catch {
    return null;
  }
}
