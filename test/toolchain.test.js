import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import eslintConfig from '../eslint.config.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Why this test exists:
// eslint-plugin-react@7.37.5 (npm `latest` as of 2026-10-08) declares a peer
// dependency range of `eslint ^3 || ^4 || ... || ^9.7` — it does NOT support
// ESLint 10. The project runs ESLint 10.12.0, so package.json carries an
// `overrides` entry (`"eslint-plugin-react": { "eslint": "$eslint" }`) that
// forces the plugin to accept the installed ESLint. The override works (the
// plugin's rules run), but it also masks the incompatibility: if the plugin
// ever publishes a release whose peer range covers ESLint 10, the override
// becomes unnecessary and should be removed, otherwise future upgrades can
// silently ship a broken dependency tree.
//
// This test makes that cleanup self-triggering: it reads package.json and the
// installed plugin's metadata (read-only, no network) and fails — with a
// message telling the reader to remove the override — as soon as the plugin's
// peer range covers the project's ESLint. Until then it passes, so the
// override is not removed prematurely.
describe('eslint-plugin-react peer range vs project ESLint', () => {
  it('fails once eslint-plugin-react supports the project ESLint, prompting removal of the overrides entry', async () => {
    const pkg = JSON.parse(await readFile(resolve(repoRoot, 'package.json'), 'utf8'));
    const override = pkg?.overrides?.['eslint-plugin-react']?.eslint;

    if (!override) {
      // No override present — nothing to check. This is the desired end state.
      return;
    }

    const pluginPkg = JSON.parse(
      await readFile(resolve(repoRoot, 'node_modules/eslint-plugin-react/package.json'), 'utf8'),
    );
    const peerRange = pluginPkg?.peerDependencies?.eslint;
    expect(typeof peerRange).toBe('string');

    const eslintPkg = JSON.parse(
      await readFile(resolve(repoRoot, 'node_modules/eslint/package.json'), 'utf8'),
    );
    const eslintVersion = eslintPkg.version;
    expect(typeof eslintVersion).toBe('string');

    const supportsEslint10 = await (async () => {
      // Use semver only if it is already a transitive dependency of the
      // project (it is, via the eslint toolchain); otherwise fall back to a
      // simple range-token check so the test never needs a new direct dep.
      let semver;
      try {
        semver = (await import('semver')).default;
      } catch {
        semver = null;
      }

      if (semver && typeof semver.satisfies === 'function') {
        return semver.satisfies(eslintVersion, peerRange);
      }

      return /\b(?:\^|>=)?10\b/.test(peerRange);
    })();

    expect(supportsEslint10, 'eslint-plugin-react now supports ESLint 10: remove the `overrides` entry from package.json and run npm install').toBe(false);
  });
});

describe('ESLint configuration: no-unused-vars and complexity rules (issue #85)', () => {
  it('enforces no-unused-vars as error for src files and contains no stale dead-code comment', async () => {
    const configContent = await readFile(resolve(repoRoot, 'eslint.config.js'), 'utf8');
    expect(configContent).not.toContain('actualLinePath');

    const srcConfig = eslintConfig.find(
      (c) => c.files && c.files.some((f) => f.includes('src/')),
    );
    expect(srcConfig?.rules?.['no-unused-vars']).toBe('error');
  });

  it('enforces complexity as error for growth, sync, and worker files with an explanatory comment', async () => {
    const configContent = await readFile(resolve(repoRoot, 'eslint.config.js'), 'utf8');
    expect(configContent).toMatch(/snapTooltip/);

    const complexityConfig = eslintConfig.find(
      (c) => c.rules && c.rules.complexity,
    );
    expect(complexityConfig).toBeDefined();
    expect(complexityConfig.files).toEqual(
      expect.arrayContaining(['src/growth.js', 'src/sync.js']),
    );
    const rule = complexityConfig.rules.complexity;
    const severity = Array.isArray(rule) ? rule[0] : rule;
    const threshold = Array.isArray(rule) ? rule[1] : undefined;
    expect(severity).toBe('error');
    expect(threshold).toBeLessThanOrEqual(20);
  });
});

describe('deploy.yml: data-only commits do not redeploy Pages (issue #110)', () => {
  // Parses the workflow as plain text so no YAML dependency is needed.
  const parseOnPush = (text) => {
    const lines = text.split('\n');

    // section: null | 'on' | 'push'
    let section = null;
    let inPathsIgnore = false;
    const push = { branches: null, pathsIgnore: [] };
    let workflowDispatch = false;

    for (const line of lines) {
      const indent = line.search(/\S|$/);
      const key = line.trim();
      if (indent === 0) {
        section = key === 'on:' ? 'on' : null;
        inPathsIgnore = false;
        if (key === 'workflow_dispatch:') workflowDispatch = true;
        continue;
      }
      if (section === 'push' && indent < 4) section = 'on';
      if (section === 'on' && indent === 2) {
        if (key === 'workflow_dispatch:') workflowDispatch = true;
        section = key === 'push:' ? 'push' : 'on';
        continue;
      }
      if (section === 'push' && indent === 4) {
        inPathsIgnore = false;
        if (key.startsWith('branches:')) {
          push.branches = key.slice('branches:'.length).trim();
        } else if (key.startsWith('paths-ignore:')) {
          inPathsIgnore = true;
        }
        continue;
      }
      if (inPathsIgnore && indent >= 6 && key.startsWith('- ')) {
        push.pathsIgnore.push(key.slice(2).trim().replace(/^['"]|['"]$/g, ''));
      }
    }

    return { workflowDispatch, push };
  };

  it('keeps branches: [main] and workflow_dispatch, and paths-ignore lists data/weights.json', async () => {
    const text = await readFile(resolve(repoRoot, '.github/workflows/deploy.yml'), 'utf8');
    const { workflowDispatch, push } = parseOnPush(text);

    expect(workflowDispatch).toBe(true);
    expect(push.branches).toBe('[main]');
    expect(push.pathsIgnore).toContain('data/weights.json');
  });
});

describe('Claude Code hooks (.claude/hooks and .claude/settings.json)', () => {
  const hooksDir = resolve(repoRoot, '.claude/hooks');
  const python3Path = execFileSync('which', ['python3'], { encoding: 'utf8' }).trim();
  let tempDir;
  let stubBinDir;
  let logFile;

  const createStubExecutable = async (name, scriptBody) => {
    const filePath = resolve(stubBinDir, name);
    await writeFile(filePath, `#!/usr/bin/env python3\n${scriptBody}`, 'utf8');
    await chmod(filePath, 0o755);
    return filePath;
  };

  const runHook = (scriptName, { stdin = {}, env = {}, includeStubBin = true } = {}) => {
    const scriptPath = resolve(hooksDir, scriptName);
    const basePath = process.env.PATH || '/usr/bin:/bin';
    const pathEnv = includeStubBin ? `${stubBinDir}:${basePath}` : tempDir;
    const cleanEnv = {
      ...process.env,
      PATH: pathEnv,
      MAHLER_RUN_ID: '',
      CLAUDE_CODE_SESSION_ID: '',
      MAHLER_STUB_LOG: logFile,
      ...env,
    };
    return spawnSync(python3Path, [scriptPath], {
      input: typeof stdin === 'string' ? stdin : JSON.stringify(stdin),
      encoding: 'utf8',
      env: cleanEnv,
    });
  };

  const readStubCalls = async () => {
    if (!existsSync(logFile)) return [];
    const content = await readFile(logFile, 'utf8');
    return content
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  };

  beforeEach(async () => {
    tempDir = await mkdtemp(resolve(tmpdir(), 'pgc-hooks-test-'));
    stubBinDir = resolve(tempDir, 'bin');
    logFile = resolve(tempDir, 'mahler-calls.jsonl');
    await mkdir(stubBinDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  const writeStubMahler = async ({ statusJson = { runs: [], leases: [] }, leaseCheckCode = 0 } = {}) => {
    const statusPayload = JSON.stringify(statusJson);
    await createStubExecutable(
      'mahler',
      `import json, os, sys
log_path = os.environ.get("MAHLER_STUB_LOG")
if log_path:
    with open(log_path, "a", encoding="utf-8") as f:
        f.write(json.dumps(sys.argv[1:]) + "\\n")
args = sys.argv[1:]
if args[:1] == ["status"]:
    print(${JSON.stringify(statusPayload)})
    sys.exit(0)
if args[:1] == ["lease-check"]:
    sys.exit(${leaseCheckCode})
if args[:1] == ["heartbeat"]:
    sys.exit(0)
sys.exit(1)
`,
    );
  };

  it('settings.json contains no ${FILE} and every hook script it names exists', async () => {
    const settingsText = await readFile(resolve(repoRoot, '.claude/settings.json'), 'utf8');
    expect(settingsText).not.toContain('${FILE}');

    const settings = JSON.parse(settingsText);
    const scriptMatches = [...settingsText.matchAll(/\.claude\/hooks\/([a-zA-Z0-9_.-]+\.py)/g)];
    expect(scriptMatches.length).toBeGreaterThan(0);

    for (const match of scriptMatches) {
      const scriptPath = resolve(hooksDir, match[1]);
      expect(existsSync(scriptPath), `Missing hook script: ${scriptPath}`).toBe(true);
    }

    expect(settings.hooks.SessionStart).toBeDefined();
    expect(settings.hooks.PreToolUse).toBeDefined();
    expect(settings.hooks.PostToolUse).toBeDefined();
    expect(settings.hooks.UserPromptSubmit).toBeDefined();
  });

  it('.claude/hooks/ contains no call to mahler list or mahler sessions', async () => {
    for (const file of ['heartbeat.py', 'session_start.py', 'pre_tool_use.py', 'eslint_fix.py']) {
      const content = await readFile(resolve(hooksDir, file), 'utf8');
      expect(content).not.toMatch(/mahler["'\s,]+list\b/);
      expect(content).not.toMatch(/mahler["'\s,]+sessions\b/);
    }
  });

  describe('heartbeat.py', () => {
    it('calls mahler heartbeat for this session lease only', async () => {
      await writeStubMahler({
        statusJson: {
          runs: [],
          leases: [
            { number: 119, holder: 'interactive:abcd1234' },
            { number: 120, holder: 'mike/interactive:abcd1234' },
            { number: 121, holder: 'interactive:other999' },
          ],
        },
      });

      const res = runHook('heartbeat.py', {
        env: { CLAUDE_CODE_SESSION_ID: 'abcd1234567890' },
      });
      expect(res.status).toBe(0);

      const calls = await readStubCalls();
      expect(calls).toEqual([
        ['status', '--project', 'puppy-growth-chart', '--json'],
        ['heartbeat', 'puppy-growth-chart#119', '--as', 'abcd1234'],
        ['heartbeat', 'puppy-growth-chart#120', '--as', 'abcd1234'],
      ]);
    });

    it('falls back to stdin session_id when CLAUDE_CODE_SESSION_ID is unset', async () => {
      await writeStubMahler({
        statusJson: {
          runs: [],
          leases: [{ number: 42, holder: 'interactive:sess9876' }],
        },
      });

      const res = runHook('heartbeat.py', {
        stdin: { session_id: 'sess987654321' },
      });
      expect(res.status).toBe(0);

      const calls = await readStubCalls();
      expect(calls).toEqual([
        ['status', '--project', 'puppy-growth-chart', '--json'],
        ['heartbeat', 'puppy-growth-chart#42', '--as', 'sess9876'],
      ]);
    });

    it('makes no mahler call when MAHLER_RUN_ID is set', async () => {
      await writeStubMahler({
        statusJson: {
          runs: [{ number: 119, role: 'build', platform: 'agy-gemini' }],
          leases: [{ number: 119, holder: 'interactive:abcd1234' }],
        },
      });

      const res = runHook('heartbeat.py', {
        env: { MAHLER_RUN_ID: 'run-21223', CLAUDE_CODE_SESSION_ID: 'abcd1234' },
      });
      expect(res.status).toBe(0);
      expect(await readStubCalls()).toEqual([]);
    });

    it('makes no mahler heartbeat call when no lease is held by this session', async () => {
      await writeStubMahler({
        statusJson: {
          runs: [],
          leases: [{ number: 119, holder: 'interactive:someone1' }],
        },
      });

      const res = runHook('heartbeat.py', {
        env: { CLAUDE_CODE_SESSION_ID: 'abcd1234' },
      });
      expect(res.status).toBe(0);
      expect(await readStubCalls()).toEqual([
        ['status', '--project', 'puppy-growth-chart', '--json'],
      ]);
    });
  });

  describe('session_start.py', () => {
    it('prints running items and other interactive holders from stub JSON', async () => {
      await writeStubMahler({
        statusJson: {
          runs: [{ number: 119, role: 'build', platform: 'agy-gemini' }],
          leases: [
            { number: 119, holder: 'interactive:abcd1234' },
            { number: 125, holder: 'interactive:peer5678' },
          ],
        },
      });

      const res = runHook('session_start.py', {
        env: { CLAUDE_CODE_SESSION_ID: 'abcd1234' },
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toContain('#119');
      expect(res.stdout).toContain('build');
      expect(res.stdout).toContain('#125');
      expect(res.stdout).toContain('interactive:peer5678');
      expect(res.stdout).not.toContain('interactive:abcd1234');
      expect(res.stdout).toContain('mahler claim puppy-growth-chart#N');
    });
  });

  describe('pre_tool_use.py', () => {
    it('exits 2 with stderr message for gh pr create without a lease', async () => {
      await writeStubMahler({
        statusJson: { runs: [], leases: [] },
      });

      const res = runHook('pre_tool_use.py', {
        stdin: {
          tool_name: 'Bash',
          tool_input: { command: 'gh pr create --title test' },
          session_id: 'abcd123456',
        },
      });
      expect(res.status).toBe(2);
      expect(res.stderr).toMatch(/lease/i);
    });

    it('exits 2 with stderr message for gh pr merge without a lease', async () => {
      await writeStubMahler({
        statusJson: { runs: [], leases: [{ number: 10, holder: 'interactive:other000' }] },
      });

      const res = runHook('pre_tool_use.py', {
        stdin: {
          tool_name: 'Bash',
          tool_input: { command: 'gh pr merge 10' },
        },
        env: { CLAUDE_CODE_SESSION_ID: 'abcd1234' },
      });
      expect(res.status).toBe(2);
      expect(res.stderr).toMatch(/lease/i);
    });

    it('exits 0 for gh pr create with an active session lease', async () => {
      await writeStubMahler({
        statusJson: {
          runs: [],
          leases: [{ number: 119, holder: 'interactive:abcd1234' }],
        },
      });

      const res = runHook('pre_tool_use.py', {
        stdin: {
          tool_name: 'Bash',
          tool_input: { command: 'gh pr create --title test' },
        },
        env: { CLAUDE_CODE_SESSION_ID: 'abcd1234' },
      });
      expect(res.status).toBe(0);
    });

    it('exits 0 for an unrelated Bash command', async () => {
      await writeStubMahler({ statusJson: { runs: [], leases: [] } });

      const res = runHook('pre_tool_use.py', {
        stdin: {
          tool_name: 'Bash',
          tool_input: { command: 'npm test' },
        },
        env: { CLAUDE_CODE_SESSION_ID: 'abcd1234' },
      });
      expect(res.status).toBe(0);
      expect(await readStubCalls()).toEqual([]);
    });

    it('exits 0 when mahler is unavailable', async () => {
      const res = runHook('pre_tool_use.py', {
        stdin: {
          tool_name: 'Bash',
          tool_input: { command: 'gh pr create --title test' },
        },
        env: { CLAUDE_CODE_SESSION_ID: 'abcd1234' },
        includeStubBin: false,
      });
      expect(res.status).toBe(0);
    });

    it('uses mahler lease-check exit code when MAHLER_RUN_ID is set', async () => {
      await writeStubMahler({ leaseCheckCode: 1 });
      const blocked = runHook('pre_tool_use.py', {
        stdin: {
          tool_name: 'Bash',
          tool_input: { command: 'gh pr create --title test' },
        },
        env: { MAHLER_RUN_ID: 'run-999', MAHLER_RUNS_DIR: tempDir },
      });
      expect(blocked.status).toBe(2);
      expect(blocked.stderr).toMatch(/lease/i);

      await writeStubMahler({ leaseCheckCode: 0 });
      const allowed = runHook('pre_tool_use.py', {
        stdin: {
          tool_name: 'Bash',
          tool_input: { command: 'gh pr create --title test' },
        },
        env: { MAHLER_RUN_ID: 'run-999', MAHLER_RUNS_DIR: tempDir },
      });
      expect(allowed.status).toBe(0);
    });

    it('prints yield notice when $MAHLER_RUNS_DIR/<MAHLER_RUN_ID>/yield exists', async () => {
      await writeStubMahler();
      const runDir = resolve(tempDir, 'run-yield-1');
      await mkdir(runDir, { recursive: true });
      await writeFile(resolve(runDir, 'yield'), 'yield', 'utf8');

      const res = runHook('pre_tool_use.py', {
        stdin: {
          tool_name: 'Edit',
          tool_input: { file_path: 'src/growth.js' },
        },
        env: { MAHLER_RUN_ID: 'run-yield-1', MAHLER_RUNS_DIR: tempDir },
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toMatch(/yield/i);
    });

    it('nudges to claim at most once per interactive session on tracked source edits', async () => {
      await writeStubMahler({ statusJson: { runs: [], leases: [] } });
      const sessionId = `test-${Date.now()}`;
      const env = { CLAUDE_CODE_SESSION_ID: sessionId, TMPDIR: tempDir };

      const first = runHook('pre_tool_use.py', {
        stdin: { tool_name: 'Edit', tool_input: { file_path: 'src/growth.js' } },
        env,
      });
      expect(first.status).toBe(0);
      expect(first.stdout).toContain('mahler claim');

      const second = runHook('pre_tool_use.py', {
        stdin: { tool_name: 'Edit', tool_input: { file_path: 'src/growth.js' } },
        env,
      });
      expect(second.status).toBe(0);
      expect(second.stdout).not.toContain('mahler claim');
    });
  });

  describe('eslint_fix.py', () => {
    it('exits 0 without running ESLint for a path outside src/', async () => {
      await createStubExecutable(
        'npx',
        `import json, os, sys
with open(os.environ["MAHLER_STUB_LOG"], "a", encoding="utf-8") as f:
    f.write(json.dumps(sys.argv[1:]) + "\\n")
sys.exit(0)
`,
      );

      const res = runHook('eslint_fix.py', {
        stdin: { tool_input: { file_path: resolve(repoRoot, 'test/toolchain.test.js') } },
      });
      expect(res.status).toBe(0);
      expect(await readStubCalls()).toEqual([]);
    });

    it('runs npx --no-install eslint --fix for a .js file inside src/', async () => {
      await createStubExecutable(
        'npx',
        `import json, os, sys
with open(os.environ["MAHLER_STUB_LOG"], "a", encoding="utf-8") as f:
    f.write(json.dumps(sys.argv[1:]) + "\\n")
sys.exit(0)
`,
      );

      const target = resolve(repoRoot, 'src/growth.js');
      const res = runHook('eslint_fix.py', {
        stdin: { tool_input: { file_path: target } },
      });
      expect(res.status).toBe(0);
      expect(await readStubCalls()).toEqual([
        ['--no-install', 'eslint', '--fix', target],
      ]);
    });
  });
});
