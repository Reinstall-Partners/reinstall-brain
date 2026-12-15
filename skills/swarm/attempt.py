#!/usr/bin/env python3
"""Reserve, checkpoint and reconcile swarm workers through Brain's local localdb."""
import argparse
import json
import os
import uuid
from swarm_db import localdb, lit


def keys(value):
    return {v.strip() for v in (value or "").split(",") if v.strip()}


def inspect(run_id, stacked=False):
    units = localdb(f"""SELECT u.*, run.status AS run_status, coalesce(r.revision,0) AS revision, a.token, a.host, a.owner, a.base, a.worker, a.checkout,
        a.checkpoint, a.evidence, a.at FROM swarm_units u
        JOIN swarm_runs run ON run.id=u.run_id
        LEFT JOIN swarm_revisions r ON r.run_id=u.run_id
        LEFT JOIN swarm_attempts a ON a.unit_id=u.id AND a.closed_at IS NULL
        WHERE u.run_id={run_id} ORDER BY u.id""", True)
    states = {u["unit_key"]: u["status"] for u in units}
    if len(states) != len(units):
        raise SystemExit("duplicate unit key, reconcile the run")
    accepted = {"merged", "shipped"} if stacked else {"merged"}
    occupied = set()
    for u in units:
        if u["status"] in ("working", "review") or u["token"]:
            occupied.update(keys(u["resources"]))
    for u in units:
        u["waiting_on"] = sorted(k for k in keys(u["depends_on"]) if states.get(k) not in accepted)
        u["busy"] = sorted(keys(u["resources"]) & occupied)
        u["ready"] = (
            u["run_status"] == "running" and u["status"] == "pending"
            and not u["token"] and not u["waiting_on"] and not u["busy"]
        )
    return units


def reserve(args):
    units = inspect(args.run, args.stacked)
    unit = next((u for u in units if u["unit_key"] == args.unit), None)
    if not unit or not unit["ready"]:
        raise SystemExit("unit is missing, busy or waiting on dependencies")
    token = uuid.uuid4().hex
    # Compare the snapshot under a write lock so racing leads cannot reserve conflicting resources.
    localdb(f"""BEGIN IMMEDIATE;
        INSERT INTO swarm_attempts(token,unit_id,host,owner,base)
        SELECT {lit(token)},{unit['id']},{lit(args.host)},{lit(args.owner)},{lit(args.base)}
        WHERE EXISTS (SELECT 1 FROM swarm_runs WHERE id={args.run} AND status='running')
        AND coalesce((SELECT revision FROM swarm_revisions WHERE run_id={args.run}),0)={unit["revision"]};
        UPDATE swarm_units SET status='working',updated_at=datetime('now','localtime')
        WHERE id={unit['id']} AND EXISTS (SELECT 1 FROM swarm_attempts WHERE token={lit(token)});
        COMMIT;""")
    if not localdb(f"SELECT token FROM swarm_attempts WHERE token={lit(token)} AND closed_at IS NULL", True):
        raise SystemExit("run changed, inspect again")
    return {"token": token, "unit": args.unit}


def checkpoint(args):
    if args.checkout and not os.path.isabs(args.checkout):
        raise SystemExit("use the absolute checkout path returned by the host")
    fields = ["checkpoint=" + lit(args.step), "at=CURRENT_TIMESTAMP"]
    for field in ("worker", "checkout", "evidence"):
        value = getattr(args, field)
        if value:
            fields.append(field + "=" + lit(value))
    active = f"token={lit(args.token)} AND closed_at IS NULL"
    # localdb returns rows for a WITH statement. A superseded token cannot update a new attempt.
    rows = localdb(f"""WITH current_attempt AS (SELECT token FROM swarm_attempts WHERE {active})
        UPDATE swarm_attempts SET {','.join(fields)} WHERE token IN current_attempt RETURNING unit_id""", True)
    if not rows:
        raise SystemExit("attempt is closed or unknown, discard stale output")
    return rows[0]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    cmds = parser.add_subparsers(dest="action", required=True)
    for op in ("inspect", "reserve"):
        cmd = cmds.add_parser(op)
        cmd.add_argument("run", type=int)
        cmd.add_argument("--stacked", action="store_true")
    for field in ("unit", "host", "owner", "base"):
        cmd.add_argument(field)
    cmd = cmds.add_parser("checkpoint")
    cmd.add_argument("token")
    cmd.add_argument("step")
    for field in ("worker", "checkout", "evidence"):
        cmd.add_argument("--" + field)
    args = parser.parse_args()
    if args.action == "inspect":
        result = inspect(args.run, args.stacked)
    elif args.action == "reserve":
        result = reserve(args)
    else:
        result = checkpoint(args)
    print(json.dumps(result))
