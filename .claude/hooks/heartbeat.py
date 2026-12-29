#!/usr/bin/env python3
"""
Heartbeat hook for Mahler coordination.
Renews this interactive session's Mahler leases.
"""

import json
import os
import subprocess
import sys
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


def run_cmd(cmd, cwd=None, timeout=10):
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, cwd=cwd, timeout=timeout)
        return result.stdout.strip(), result.stderr.strip(), result.returncode
    except Exception as e:
        return "", str(e), 1


def get_short_session_id(input_data):
    raw_id = os.environ.get("CLAUDE_CODE_SESSION_ID") or input_data.get("session_id") or ""
    return str(raw_id)[:8]


def is_session_lease(holder, short_id):
    if not holder or not short_id:
        return False
    tag = f"interactive:{short_id}"
    return holder == tag or holder.endswith(f"/{tag}")


def main():
    try:
        if os.environ.get("MAHLER_RUN_ID"):
            sys.exit(0)

        input_data = read_stdin_json()
        short_id = get_short_session_id(input_data)
        if not short_id:
            sys.exit(0)

        repo_root = Path(__file__).resolve().parents[2]
        out, _, code = run_cmd(
            ["mahler", "status", "--project", PROJECT, "--json"],
            cwd=repo_root,
            timeout=5,
        )
        if code != 0 or not out:
            sys.exit(0)

        status = json.loads(out)
        for lease in status.get("leases", []):
            number = lease.get("number")
            holder = lease.get("holder", "")
            if number is not None and is_session_lease(holder, short_id):
                run_cmd(
                    ["mahler", "heartbeat", f"{PROJECT}#{number}", "--as", short_id],
                    cwd=repo_root,
                    timeout=10,
                )
    except Exception:
        pass

    sys.exit(0)


if __name__ == "__main__":
    main()
