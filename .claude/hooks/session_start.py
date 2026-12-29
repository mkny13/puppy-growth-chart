#!/usr/bin/env python3
"""
SessionStart hook for Mahler coordination.
Shows Mahler status, active runs, other interactive sessions, and claim/ship reminders.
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


def run_cmd(cmd, cwd=None, timeout=5):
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


def is_interactive_holder(holder):
    return holder.startswith("interactive:") or "/interactive:" in holder


def main():
    try:
        repo_root = Path(__file__).resolve().parents[2]
        input_data = read_stdin_json()
        short_id = get_short_session_id(input_data)

        print(f"🐕 Mahler: {PROJECT}")

        out, _, code = run_cmd(
            ["mahler", "status", "--project", PROJECT, "--json"],
            cwd=repo_root,
            timeout=5,
        )
        if code == 0 and out:
            status = json.loads(out)
            runs = status.get("runs", [])
            if runs:
                print("Active runs:")
                for run in runs:
                    number = run.get("number")
                    role = run.get("role", "")
                    platform = run.get("platform", "")
                    details = ", ".join(part for part in (role, platform) if part)
                    suffix = f" ({details})" if details else ""
                    print(f"  #{number}{suffix}")

            other_sessions = [
                lease
                for lease in status.get("leases", [])
                if is_interactive_holder(lease.get("holder", ""))
                and not is_session_lease(lease.get("holder", ""), short_id)
            ]
            if other_sessions:
                print("Other sessions:")
                for lease in other_sessions:
                    print(f"  #{lease.get('number')} ({lease.get('holder')})")

        print(
            f"Reminder: 'mahler claim {PROJECT}#N' before work, "
            f"'mahler ship {PROJECT}#N' when done"
        )
    except Exception:
        pass

    sys.exit(0)


if __name__ == "__main__":
    main()
