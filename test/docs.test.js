import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const agentsMdPath = resolve(repoRoot, 'AGENTS.md');
const claudeMdPath = resolve(repoRoot, 'CLAUDE.md');
const srcDir = resolve(repoRoot, 'src');
const testDir = resolve(repoRoot, 'test');

describe('AGENTS.md layout documentation', () => {
  const agentsMd = readFileSync(agentsMdPath, 'utf8');

  it('mentions every file directly under src/ as a path', () => {
    const srcFiles = readdirSync(srcDir, { withFileTypes: true })
      .filter((d) => d.isFile() && !d.name.startsWith('.'))
      .map((d) => d.name);

    for (const file of srcFiles) {
      const expectedPath = `src/${file}`;
      expect(agentsMd, `AGENTS.md is missing path ${expectedPath}`).toContain(expectedPath);
    }
  });

  it('mentions every test file by base name', () => {
    const layoutSection = agentsMd.split(/^## /m).find((section) => section.startsWith('Layout')) ?? '';
    const testEntryMatch = layoutSection.match(/(?:^|\n)[*-] `test\/`[\s\S]*?(?=\n(?:[*-] |#|\s*$))/);
    const testEntry = testEntryMatch ? testEntryMatch[0].trim() : '';
    expect(testEntry, 'AGENTS.md is missing a test/ entry under ## Layout').toBeTruthy();

    const testFiles = readdirSync(testDir, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith('.test.js'))
      .map((d) => d.name);

    for (const file of testFiles) {
      const baseName = basename(file, '.test.js');
      expect(testEntry, `AGENTS.md test/ layout entry is missing test ${baseName} (${file})`).toContain(baseName);
    }
  });

  it('AGENTS.md is at most 150 lines', () => {
    const lineCount = agentsMd.split('\n').length;
    expect(lineCount, `AGENTS.md has ${lineCount} lines (max 150)`).toBeLessThanOrEqual(150);
  });

  it('CLAUDE.md is a one-line @AGENTS.md pointer', () => {
    const claudeMd = readFileSync(claudeMdPath, 'utf8');
    expect(claudeMd.trim()).toBe('@AGENTS.md');
  });
});

describe('documentation accuracy checks', () => {
  it('relative Markdown links in key docs point to existing files', () => {
    const docPaths = [
      'README.md',
      'AGENTS.md',
      'SECURITY.md',
      'TASKS.md',
      'worker/README.md',
    ];
    const broken = [];

    for (const relDoc of docPaths) {
      const fullDoc = resolve(repoRoot, relDoc);
      const docDir = dirname(fullDoc);
      const content = readFileSync(fullDoc, 'utf8');
      for (const match of content.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
        const target = match[1];
        if (/^(https?:|mailto:|#)/.test(target)) continue;
        const filePart = target.split('#')[0];
        if (!filePart) continue;
        const resolved = resolve(docDir, filePart);
        if (!existsSync(resolved)) {
          broken.push({ doc: relDoc, target });
        }
      }
    }

    expect(broken, `Broken relative Markdown links: ${JSON.stringify(broken)}`).toEqual([]);
  });

  it('every npm run <name> in docs and project.toml exists in package.json', () => {
    const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
    const scripts = pkg.scripts || {};
    const files = ['README.md', 'AGENTS.md', '.mahler/project.toml'];
    const missing = [];

    for (const relFile of files) {
      const content = readFileSync(resolve(repoRoot, relFile), 'utf8');
      for (const match of content.matchAll(/\bnpm run ([a-zA-Z0-9:_-]+)/g)) {
        const scriptName = match[1];
        if (!(scriptName in scripts)) {
          missing.push({ file: relFile, scriptName });
        }
      }
    }

    expect(missing, `Unknown npm scripts referenced: ${JSON.stringify(missing)}`).toEqual([]);
  });

  it('every [vars] name in worker/wrangler.toml appears in worker/README.md', () => {
    const wrangler = readFileSync(resolve(repoRoot, 'worker/wrangler.toml'), 'utf8');
    const workerReadme = readFileSync(resolve(repoRoot, 'worker/README.md'), 'utf8');
    const varsSection = wrangler.split(/^\[vars\]\s*$/m)[1]?.split(/^\[/m)[0] ?? '';
    const varNames = [...varsSection.matchAll(/^([A-Z0-9_]+)\s*=/gm)].map((m) => m[1]);
    expect(varNames.length).toBeGreaterThan(0);

    for (const name of varNames) {
      expect(workerReadme, `worker/README.md is missing [vars] key ${name}`).toContain(name);
    }
  });

  it('every browser storage key in src/ appears in README.md', () => {
    const readme = readFileSync(resolve(repoRoot, 'README.md'), 'utf8');
    const srcFiles = readdirSync(srcDir, { withFileTypes: true })
      .filter((d) => d.isFile() && (d.name.endsWith('.js') || d.name.endsWith('.jsx')))
      .map((d) => d.name);

    const keys = new Set();
    for (const file of srcFiles) {
      const content = readFileSync(resolve(srcDir, file), 'utf8');
      for (const match of content.matchAll(/['"](puppy-(?:weights|color-pref)[^'"]*)['"]/g)) {
        keys.add(match[1]);
      }
    }

    expect(keys.size).toBe(3);
    for (const key of keys) {
      expect(readme, `README.md is missing storage key ${key}`).toContain(key);
    }
  });
});
