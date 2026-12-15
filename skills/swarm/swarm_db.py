#!/usr/bin/env python3
"""swarm_db.py — set up /swarm's state in a project's brain. Cross-platform; needs reinstall-brain.

  swarm_db.py init       create the live-state tables in brain/.local/swarm.db (idempotent), and on
                         first use import the swarm history `reinstall-brain migrate` exported from
                         an older install's swarm database (brain/.local/legacy-swarm.json)
  swarm_db.py register   nothing to do: `swarm-run` is a built-in record type of reinstall-brain
                         (records under brain/swarm/); kept so older instructions still run

Everything goes through `reinstall-brain localdb swarm "<sql>"`; nothing here opens a database file
itself, and no sqlite3 binary is needed. Run it from the primary checkout or any of its worktrees:
reinstall-brain resolves the primary checkout's brain either way.
"""
import json
import os
import re
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def cli():
    exe = shutil.which("reinstall-brain")
    if not exe:
        sys.exit("swarm_db.py: reinstall-brain is not on PATH (install it, then run `reinstall-brain doctor`)")
    return exe


def brain(*args):
    r = subprocess.run([cli(), *args], capture_output=True, text=True)
    if r.returncode:
        sys.exit(f"swarm_db.py: reinstall-brain {args[0]} failed: {r.stderr.strip() or r.stdout.strip()}")
    return r.stdout


def localdb(sql, as_json=False):
    out = brain("localdb", "swarm", sql, *(["--json"] if as_json else []))
    return json.loads(out) if as_json else out


def lit(v):
    """A SQL literal with no quote or percent sign in it: text goes in as hex (see schema.sql)."""
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return str(int(v))
    if isinstance(v, (int, float)):
        return repr(v)
    return "CAST(X'" + str(v).encode("utf-8").hex() + "' AS TEXT)"


def columns(table):
    return [r["name"] for r in localdb(f"PRAGMA table_info({table})", as_json=True)]


def import_legacy(local):
    src = os.path.join(local, "legacy-swarm.json")
    if not os.path.isfile(src):
        return "no legacy swarm history"
    if localdb("SELECT count(*) AS n FROM swarm_runs", as_json=True)[0]["n"]:
        return "legacy swarm history left alone: swarm.db already has runs"
    data = json.load(open(src, encoding="utf-8"))
    counts = {}
    # Units before events: the insert trigger logs a fresh event per unit, which the legacy events
    # replace, so the timing history is exactly what the old brain recorded.
    for table in ("swarm_runs", "swarm_units", "swarm_holds", "swarm_unit_events"):
        rows = data.get(table) or []
        if table == "swarm_unit_events":
            localdb("DELETE FROM swarm_unit_events")
        if not rows:
            continue
        cols = [c for c in columns(table) if c in rows[0]]
        for i in range(0, len(rows), 50):
            values = ", ".join("(" + ", ".join(lit(r.get(c)) for c in cols) + ")" for r in rows[i:i + 50])
            localdb(f"INSERT INTO {table} ({', '.join(cols)}) VALUES {values}")
        counts[table] = len(rows)
    os.replace(src, os.path.join(local, "legacy-swarm.imported.json"))
    return "imported legacy swarm history: " + ", ".join(f"{t} {n}" for t, n in counts.items())


def init():
    with open(os.path.join(HERE, "schema.sql"), encoding="utf-8") as f:
        sql = "\n".join(l for l in f.read().splitlines() if not l.lstrip().startswith("--"))
    localdb(sql)
    # Columns added after a database was made (CREATE TABLE IF NOT EXISTS leaves an old table as it was).
    if "account" not in columns("swarm_units"):
        localdb("ALTER TABLE swarm_units ADD COLUMN account TEXT")
    where = json.loads(brain("where", "--json"))
    print("swarm.db ready at " + os.path.join(where["dir"], ".local", "swarm.db"))
    print(import_legacy(os.path.join(where["dir"], ".local")))


def register():
    # swarm-run is built into reinstall-brain (records under brain/swarm/). A brain.yaml that still
    # lists it under types: (written before) points at the same folder, so it is left alone.
    print("swarm-run is a built-in record type (brain/swarm/): nothing to register")


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd == "init":
        init()
    elif cmd == "register":
        register()
    else:
        print(__doc__)
        sys.exit(2)
