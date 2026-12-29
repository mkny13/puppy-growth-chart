#!/usr/bin/env python3
"""
PostToolUse ESLint hook.
Runs `npx --no-install eslint --fix <path>` for .js/.jsx files inside src/.
"""

import json
import subprocess
import sys
from pathlib import Path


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


def main():
    try:
        input_data = read_stdin_json()
        tool_input = input_data.get("tool_input") or {}
        if not isinstance(tool_input, dict):
            sys.exit(0)

        file_path = tool_input.get("file_path", "")
        if not file_path:
            sys.exit(0)

        repo_root = Path(__file__).resolve().parents[2].resolve()
        target = Path(file_path)
        if not target.is_absolute():
            target = repo_root / target
        target = target.resolve()

        try:
            rel = target.relative_to(repo_root)
        except ValueError:
            sys.exit(0)

        if not rel.parts or rel.parts[0] != "src":
            sys.exit(0)
        if target.suffix not in (".js", ".jsx"):
            sys.exit(0)

        subprocess.run(
            ["npx", "--no-install", "eslint", "--fix", str(target)],
            capture_output=True,
            text=True,
            cwd=repo_root,
            timeout=25,
        )
    except Exception:
        pass

    sys.exit(0)


if __name__ == "__main__":
    main()
