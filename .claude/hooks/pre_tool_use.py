#!/usr/bin/env python3
"""
PreToolUse hook for Mahler coordination.
Checks for yield file, blocks `gh pr create|merge` without lease, nudges to claim.
"""

import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

PROJECT = "puppy-growth-chart"


def read_stdin_json():
    try:
        if sys.stdin.isatty():
            return {}
        raw = sys.stdin.read().strip()
        if not raw:
            return {}
        data = json.loads(raw)
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def run_cmd(cmd, cwd=None, timeout=5):
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, cwd=cwd, timeout=timeout)
        return result.stdout.strip(), result.stderr.strip(), result.returncode
    except FileNotFoundError:
        return "", "not found", None
    except subprocess.TimeoutExpired:
        return "", "timeout", None
    except Exception as e:
        return "", str(e), None


def get_short_session_id(input_data):
    raw_id = os.environ.get("CLAUDE_CODE_SESSION_ID") or input_data.get("session_id") or ""
    return str(raw_id)[:8]


def is_session_lease(holder, short_id):
    if not holder or not short_id:
        return False
    tag = f"interactive:{short_id}"
    return holder == tag or holder.endswith(f"/{tag}")


def has_interactive_lease(repo_root, short_id):
    out, _, code = run_cmd(
        ["mahler", "status", "--project", PROJECT, "--json"],
        cwd=repo_root,
        timeout=5,
    )
    if code is None or code != 0 or not out:
        return None
    try:
        status = json.loads(out)
    except Exception:
        return None
    if not short_id:
        return False
    return any(
        is_session_lease(lease.get("holder", ""), short_id)
        for lease in status.get("leases", [])
    )


def is_tracked_source_path(file_path, repo_root):
    if not file_path:
        return False
    path = Path(file_path)
    try:
        rel = path.resolve().relative_to(repo_root.resolve()) if path.is_absolute() else path
    except ValueError:
        return False
    return bool(rel.parts) and rel.parts[0] in ("src", "worker", "test")


def main():
    try:
        input_data = read_stdin_json()
        tool_name = input_data.get("tool_name", "")
        tool_input = input_data.get("tool_input") or {}
        if not isinstance(tool_input, dict):
            tool_input = {}

        repo_root = Path(__file__).resolve().parents[2]
        run_id = os.environ.get("MAHLER_RUN_ID", "")
        short_id = get_short_session_id(input_data)

        if run_id:
            runs_dir = Path(os.environ.get("MAHLER_RUNS_DIR") or (Path.home() / ".mahler" / "runs"))
            yield_file = runs_dir / run_id / "yield"
            if yield_file.exists():
                print(f"⚠️  Yield file present at {yield_file} — session should yield")

        if tool_name == "Bash":
            cmd = tool_input.get("command", "")
            if re.search(r"\bgh\s+pr\s+(create|merge)\b", cmd):
                if run_id:
                    _, _, code = run_cmd(["mahler", "lease-check"], cwd=repo_root, timeout=5)
                    if code is not None and code != 0:
                        print(
                            "❌ Blocked: gh pr create/merge requires an active Mahler lease",
                            file=sys.stderr,
                        )
                        sys.exit(2)
                else:
                    has_lease = has_interactive_lease(repo_root, short_id)
                    if has_lease is False:
                        print(
                            "❌ Blocked: gh pr create/merge requires an active Mahler lease\n"
                            f"   Run: mahler claim {PROJECT}#N",
                            file=sys.stderr,
                        )
                        sys.exit(2)

        if not run_id and tool_name in ("Edit", "Write", "MultiEdit"):
            file_path = tool_input.get("file_path", "")
            if is_tracked_source_path(file_path, repo_root):
                marker = Path(tempfile.gettempdir()) / f"mahler-claim-nudge-{short_id or 'default'}.flag"
                if not marker.exists():
                    has_lease = has_interactive_lease(repo_root, short_id)
                    if has_lease is False:
                        print(f"💡 No active Mahler run. Consider: mahler claim {PROJECT}#N")
                        marker.touch()
    except Exception:
        pass

    sys.exit(0)


if __name__ == "__main__":
    main()
