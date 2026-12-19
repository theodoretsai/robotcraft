/**
 * SQLite DDL for the RobotCraft server (see design doc §8).
 *
 * - saves: one row (id = 1) holding the world snapshot, robots and player.
 * - turns: one row per robot turn, with token/action accounting.
 * - events: append-only log of applied actions (turn_id NULL for player actions).
 */

export const SAVES_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS saves (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  seed INTEGER NOT NULL,
  sx INT NOT NULL,
  sy INT NOT NULL,
  sz INT NOT NULL,
  rev INTEGER NOT NULL,
  blocks BLOB NOT NULL,
  robots TEXT NOT NULL,
  player TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export const TURNS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  robot_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  reply TEXT,
  actions_used INT DEFAULT 0,
  error TEXT,
  input_tokens INT DEFAULT 0,
  output_tokens INT DEFAULT 0,
  cache_read_tokens INT DEFAULT 0,
  started_at TEXT,
  ended_at TEXT
);
`;

export const EVENTS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id TEXT,
  seq INT,
  actor TEXT,
  kind TEXT,
  payload TEXT,
  created_at TEXT
);
`;

export const INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_turns_started_at ON turns (started_at);
CREATE INDEX IF NOT EXISTS idx_events_turn_id ON events (turn_id);
`;

/** All statements needed to create the schema; safe to run on every boot. */
export const SCHEMA_STATEMENTS: string[] = [
  SAVES_TABLE_SQL,
  TURNS_TABLE_SQL,
  EVENTS_TABLE_SQL,
  INDEXES_SQL,
];

export const SCHEMA_SQL = SCHEMA_STATEMENTS.join("\n");
