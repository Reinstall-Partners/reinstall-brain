"""Crash a disposable lead after one commit, while a second worker is still live."""
import json
import os
from pathlib import Path
import subprocess
import sys

swarm = Path(__file__).resolve().parents[1] / "skills" / "swarm"


def call(*args):
    return subprocess.check_output(args, text=True, stderr=subprocess.PIPE).strip()


def db(sql):
    return call("reinstall-brain", "localdb", "swarm", sql)


def attempt(*args):
    return json.loads(call(sys.executable, swarm / "attempt.py", *args))


def refused(*args):
    try:
        attempt(*args)
    except subprocess.CalledProcessError as exc:
        assert "busy or waiting" in exc.stderr or "discard stale" in exc.stderr, exc.stderr
    else:
        raise AssertionError("stale or duplicate assignment accepted")


def commit(name):
    if not Path(name).exists():
        Path(name).write_text(name + "\n")
    call("git", "add", "--", name)
    call("git", "-c", "user.name=Test", "-c", "user.email=test@example.org",
         "commit", "-qm", name, "--", name)
    return call("git", "rev-parse", "HEAD")


def reserve(unit, owner):
    return attempt("reserve", "1", unit, "standalone", owner, call("git", "rev-parse", "HEAD"))["token"]


def lead(worker):
    a = reserve("A", "original")
    b = reserve("B", "original")
    attempt("checkpoint", b, "dispatched", "--worker", worker, "--checkout", os.getcwd())
    attempt("checkpoint", a, "integrated", "--evidence", commit("A"))
    # Leave a real crash window between the commit and the status update.
    print("checkpointed", flush=True)
    sys.stdin.readline()


def recover():
    call("git", "init", "-q")
    call("reinstall-brain", "init")
    call(sys.executable, swarm / "swarm_db.py", "init")
    commit("base")
    db("INSERT INTO swarm_runs(plan_id,plan_path,status) VALUES('001','plan.md','running');"
       "INSERT INTO swarm_units(run_id,unit_key,title,depends_on,resources) VALUES"
       "(1,'A','A','','one'),(1,'B','B','','two'),(1,'C','C','A,B','three')")
    with subprocess.Popen([sys.executable, "-u", "-c",
            "import sys; print('live'); sys.stdin.readline(); open('B','x').write('result')"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as worker:
        try:
            assert worker.stdout.readline().strip() == "live"
            with subprocess.Popen([sys.executable, __file__, "lead", str(worker.pid)],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as original:
                try:
                    assert original.stdout.readline().strip() == "checkpointed"
                finally:
                    original.kill()
                    original.wait()
            assert original.returncode < 0
            a, b, c = attempt("inspect", "1")
            assert a["evidence"] == call("git", "rev-parse", "HEAD")
            assert call("git", "show", "HEAD:A") == "A"
            assert b["worker"] == str(worker.pid) and worker.poll() is None
            assert b["checkout"] == os.getcwd() and not c["ready"]
            db("UPDATE swarm_units SET status='merged' WHERE unit_key='A'")
            refused("checkpoint", a["token"], "late")
            for key in ("A", "B", "C"):
                refused("reserve", "1", key, "standalone", "replacement", "base")
            worker.communicate("finish\n", timeout=5)
            assert worker.returncode == 0 and Path("B").read_text() == "result"
            attempt("checkpoint", b["token"], "reviewed", "--evidence", commit("B"))
            db("UPDATE swarm_units SET status='merged' WHERE unit_key='B'")
            assert [u["unit_key"] for u in attempt("inspect", "1") if u["ready"]] == ["C"]
            c_token = reserve("C", "replacement")
            Path("C").write_text(Path("A").read_text() + Path("B").read_text())
            attempt("checkpoint", c_token, "integrated", "--evidence", commit("C"))
            db("UPDATE swarm_units SET status='merged' WHERE unit_key='C';"
               "UPDATE swarm_runs SET status='done'")
            assert call("git", "log", "--format=%s", "--reverse") == "base\nA\nB\nC"
            assert call("git", "show", "HEAD:C") == "A\nresult"
            assert all(u["status"] == "merged" and not u["token"] for u in attempt("inspect", "1"))
        finally:
            if worker.poll() is None:
                worker.kill()


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "lead":
        lead(sys.argv[2])
    else:
        # Never initialize or change a caller's checkout.
        import tempfile
        with tempfile.TemporaryDirectory() as directory:
            os.chdir(directory)
            recover()
