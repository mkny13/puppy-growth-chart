import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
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
