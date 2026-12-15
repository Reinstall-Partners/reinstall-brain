-- Swarm live state: brain/.local/swarm.db, reached only through `reinstall-brain localdb swarm "<sql>"`.
-- Applied by `swarm_db.py init` (idempotent). Keep this file free of the percent sign: on Windows
-- the CLI is a .cmd shim, and cmd.exe expands %…% inside arguments.
CREATE TABLE IF NOT EXISTS swarm_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  plan_id TEXT NOT NULL,
  plan_path TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('ready','running','done','aborted')),
  swarm_dir TEXT,
  integration_branch TEXT,
  base_commit TEXT,
  started_at TEXT,
  completed_at TEXT,
  notes TEXT,
  orchestrator TEXT,
  record TEXT
);
CREATE TABLE IF NOT EXISTS swarm_units (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES swarm_runs(id),
  unit_key TEXT NOT NULL,
  title TEXT NOT NULL,
  plan_phases TEXT,
  depends_on TEXT,
  resources TEXT,
  territory TEXT,
  model TEXT,
  model_reason TEXT,
  reviewer_model TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','working','review','parked','shipped','merged','failed','skipped')),
  branch TEXT,
  updated_at TEXT,
  result TEXT,
  lane TEXT,
  kind TEXT,
  pr TEXT,
  account TEXT  -- '' or NULL: the lead's own account (Agent tool); else '<brand>/<name>', a headless worker (Model tiers, Other accounts)
);
CREATE TABLE IF NOT EXISTS swarm_holds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES swarm_runs(id),
  tag TEXT NOT NULL,
  holder TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  released_at TEXT
);
-- Every status change, logged by the database itself, so time estimates can learn stage durations.
-- Times are UTC, written as 2026-11-16T14:02:00Z.
CREATE TABLE IF NOT EXISTS swarm_unit_events (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL,
  unit_key TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (replace(datetime('now'), ' ', 'T') || 'Z'),
  source TEXT NOT NULL DEFAULT 'live'
);
CREATE INDEX IF NOT EXISTS swarm_unit_events_unit ON swarm_unit_events(run_id, unit_key, at);
CREATE TRIGGER IF NOT EXISTS swarm_unit_status_event AFTER UPDATE OF status ON swarm_units
  WHEN OLD.status IS NOT NEW.status
  BEGIN INSERT INTO swarm_unit_events(run_id, unit_key, from_status, to_status)
        VALUES (NEW.run_id, NEW.unit_key, OLD.status, NEW.status); END;
CREATE TRIGGER IF NOT EXISTS swarm_unit_insert_event AFTER INSERT ON swarm_units
  BEGIN INSERT INTO swarm_unit_events(run_id, unit_key, from_status, to_status)
        VALUES (NEW.run_id, NEW.unit_key, NULL, NEW.status); END;

-- One event per dispatch, verdict or reopened defect. Shared reviews use their group key once.
CREATE TABLE IF NOT EXISTS swarm_activity (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES swarm_runs(id),
  unit_key TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('builder','fixer','reviewer')),
  event TEXT NOT NULL CHECK (event IN ('dispatch','review','reopen')),
  route TEXT CHECK (route IN ('direct','independent','shared','team')),
  requested TEXT,
  served TEXT,
  reason TEXT,
  outcome TEXT CHECK (outcome IN ('pass','fail','skipped')),
  minutes REAL,
  findings INTEGER,
  at TEXT NOT NULL DEFAULT (replace(datetime('now'), ' ', 'T') || 'Z')
);

-- The current attempt is fenced by a unique token. Closed attempts retain their evidence.
CREATE TABLE IF NOT EXISTS swarm_attempts (
  token TEXT PRIMARY KEY,
  unit_id INTEGER NOT NULL REFERENCES swarm_units(id),
  host TEXT NOT NULL,
  owner TEXT NOT NULL,
  base TEXT NOT NULL,
  worker TEXT,
  checkout TEXT,
  checkpoint TEXT NOT NULL DEFAULT 'reserved',
  evidence TEXT,
  at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  closed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS swarm_one_active_attempt ON swarm_attempts(unit_id) WHERE closed_at IS NULL;
CREATE TRIGGER IF NOT EXISTS swarm_close_attempt AFTER UPDATE OF status ON swarm_units
  WHEN NEW.status NOT IN ('working','review')
  BEGIN UPDATE swarm_attempts SET closed_at = CURRENT_TIMESTAMP
        WHERE unit_id = NEW.id AND closed_at IS NULL; END;
CREATE TRIGGER IF NOT EXISTS swarm_close_run_attempts AFTER UPDATE OF status ON swarm_runs
  WHEN NEW.status IN ('aborted','done')
  BEGIN UPDATE swarm_attempts SET closed_at = CURRENT_TIMESTAMP
        WHERE unit_id IN (SELECT id FROM swarm_units WHERE run_id = NEW.id) AND closed_at IS NULL; END;

-- Compare a compact graph revision within the reservation transaction, even for large runs.
CREATE TABLE IF NOT EXISTS swarm_revisions (
  run_id INTEGER PRIMARY KEY,
  revision INTEGER NOT NULL
);
CREATE TRIGGER IF NOT EXISTS swarm_graph_insert AFTER INSERT ON swarm_units
  BEGIN INSERT INTO swarm_revisions VALUES(NEW.run_id,1)
    ON CONFLICT(run_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER IF NOT EXISTS swarm_graph_change AFTER UPDATE ON swarm_units
  BEGIN INSERT INTO swarm_revisions VALUES(NEW.run_id,1)
    ON CONFLICT(run_id) DO UPDATE SET revision=revision+1; END;
CREATE TRIGGER IF NOT EXISTS swarm_graph_delete AFTER DELETE ON swarm_units
  BEGIN INSERT INTO swarm_revisions VALUES(OLD.run_id,1)
    ON CONFLICT(run_id) DO UPDATE SET revision=revision+1; END;
