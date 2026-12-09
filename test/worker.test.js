import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import worker, { validateBody } from '../worker/src/index.js';

// No network, no real secrets: env is fake and global fetch is mocked.
const ORIGIN = 'https://mkny13.github.io';
const env = {
  GITHUB_REPO: 'owner/repo',
  GITHUB_BRANCH: 'main',
  DATA_PATH: 'data/weights.json',
  ALLOWED_ORIGIN: ORIGIN,
  GITHUB_TOKEN: 'dummy-token',
  APP_KEY: 'test-key',
};

const ghFixture = JSON.parse(
  readFileSync(new URL('./fixtures/github-contents-get.json', import.meta.url), 'utf8')
);

const b64 = (str) => btoa(String.fromCharCode(...new TextEncoder().encode(str)));
const ghFile = (obj, sha = 'sha1') => ({
  ...ghFixture,
  content: typeof obj === 'string' ? b64(obj) : b64(JSON.stringify(obj)),
  sha,
});
const res = (status, body) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body ?? {}), { status });

const req = (method, { path = '/api/data', origin = ORIGIN, key = 'test-key', body } = {}) =>
  new Request(`https://worker.test${path}`, {
    method,
    headers: {
      ...(origin ? { Origin: origin } : {}),
      ...(key ? { 'X-App-Key': key } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });

let fetchMock;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

const call = (r, e = env) => worker.fetch(r, e);

describe('handler structure', () => {
  it('delegates GET and PUT to private handlers', () => {
    const source = readFileSync(new URL('../worker/src/index.js', import.meta.url), 'utf8');
    expect(source).toMatch(/const handleGet = async \(env, headers\) =>/);
    expect(source).toMatch(/const handlePut = async \(request, env, headers\) =>/);
    expect(source).toMatch(/await handleGet\(env, headers\)/);
    expect(source).toMatch(/await handlePut\(request, env, headers\)/);
    expect(source).not.toMatch(/export (?:const|function) handle(?:Get|Put)/);
  });
});

describe('routing and CORS', () => {
  it('answers OPTIONS preflight without auth', async () => {
    const r = await call(req('OPTIONS', { key: null }));
    expect(r.status).toBe(204);
    expect(r.headers.get('Access-Control-Allow-Methods')).toContain('PUT');
    expect(r.headers.get('Access-Control-Allow-Headers')).toContain('X-App-Key');
  });
  it('404s unknown paths', async () => {
    const r = await call(req('GET', { path: '/nope' }));
    expect(r.status).toBe(404);
  });
});

describe('CORS allow-list', () => {
  it('403s OPTIONS from a disallowed origin with no CORS headers', async () => {
    const r = await call(req('OPTIONS', { origin: 'https://evil.example', key: null }));
    expect(r.status).toBe(403);
    expect(r.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
  it('echoes allowed origins on OPTIONS', async () => {
    for (const origin of [ORIGIN, 'http://localhost:5173']) {
      const r = await call(req('OPTIONS', { origin, key: null }));
      expect(r.status).toBe(204);
      expect(r.headers.get('Access-Control-Allow-Origin')).toBe(origin);
    }
  });
  it('sends no ACAO on 404 or 403 to a disallowed origin', async () => {
    const r404 = await call(req('GET', { path: '/nope', origin: 'https://evil.example' }));
    expect(r404.status).toBe(404);
    expect(r404.headers.get('Access-Control-Allow-Origin')).toBeNull();
    const r403 = await call(req('GET', { origin: 'https://evil.example' }));
    expect(r403.status).toBe(403);
    expect(r403.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});

describe('auth', () => {
  it('rejects a foreign origin', async () => {
    const r = await call(req('GET', { origin: 'https://evil.example' }));
    expect(r.status).toBe(403);
    expect((await r.json()).reason).toBe('origin');
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('rejects a missing origin', async () => {
    const r = await call(req('GET', { origin: null }));
    expect(r.status).toBe(403);
  });
  it('rejects a wrong or missing key', async () => {
    for (const key of ['wrong', null]) {
      const r = await call(req('GET', { key }));
      expect(r.status).toBe(403);
      expect((await r.json()).reason).toBe('key');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('rejects everything when the server has no APP_KEY configured', async () => {
    const r = await call(req('GET', { key: '' }), { ...env, APP_KEY: undefined });
    expect(r.status).toBe(403);
  });
  it('allows local dev origins', async () => {
    fetchMock.mockImplementation(async () => res(200, ghFile({ version: 1, updated: 'x', entries: [] })));
    for (const origin of ['http://localhost:5173', 'http://127.0.0.1:4173']) {
      const r = await call(req('GET', { origin }));
      expect(r.status).toBe(200);
      expect(r.headers.get('Access-Control-Allow-Origin')).toBe(origin);
    }
  });
  it('does not allow look-alike origins', async () => {
    for (const origin of [
      'http://localhost.evil.com',
      'https://mkny13.github.io.evil.com',
      'http://localhost:80@evil.example',
      'http://127.0.0.1:80@evil.example',
      'http://localhost:evil',
    ]) {
      const r = await call(req('GET', { origin }));
      expect(r.status).toBe(403);
      expect(r.headers.get('Access-Control-Allow-Origin')).toBeNull();
    }
  });
});

describe('GET /api/data', () => {
  it('returns the decoded file from GitHub, using the token', async () => {
    const data = { version: 1, updated: '2026-01-01T00:00:00Z', entries: [{ week: 10, luke: 17.3 }] };
    fetchMock.mockResolvedValueOnce(res(200, ghFile(data)));
    const r = await call(req('GET'));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(data);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.github.com/repos/owner/repo/contents/data/weights.json?ref=main');
    expect(init.headers.Authorization).toBe('Bearer dummy-token');
  });
  it('returns an empty payload when the file does not exist yet', async () => {
    fetchMock.mockResolvedValueOnce(res(404, {}));
    const r = await call(req('GET'));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ version: 1, updated: null, entries: [] });
  });
  it('decodes UTF-8 content (including multi-byte and 4-byte emoji)', async () => {
    fetchMock.mockResolvedValueOnce(res(200, ghFile({ version: 1, updated: 'é☃🐶日本語', entries: [] })));
    expect((await (await call(req('GET'))).json()).updated).toBe('é☃🐶日本語');
  });
  it('maps GitHub errors to 502', async () => {
    fetchMock.mockResolvedValueOnce(res(500, 'boom'));
    const r = await call(req('GET'));
    expect(r.status).toBe(502);
    expect((await r.json()).error).toBe('upstream');
  });
  it('maps corrupt JSON in the repo to 502', async () => {
    fetchMock.mockResolvedValueOnce(res(200, ghFile('{not json', 's')));
    const r = await call(req('GET'));
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ error: 'upstream' });
  });
  it('maps non-JSON GitHub 200 response to 502', async () => {
    fetchMock.mockResolvedValueOnce(res(200, '<html>bad gateway</html>'));
    const r = await call(req('GET'));
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ error: 'upstream' });
  });
  it('maps GitHub 200 with missing or empty content to 502', async () => {
    for (const meta of [{ ...ghFixture, sha: 's', content: undefined }, { ...ghFixture, sha: 's', content: '' }]) {
      fetchMock.mockResolvedValueOnce(res(200, meta));
      const r = await call(req('GET'));
      expect(r.status).toBe(502);
      expect(await r.json()).toEqual({ error: 'upstream' });
    }
  });
  it('normalizes valid non-object or missing-entries JSON from GitHub to empty payload', async () => {
    for (const badShape of [null, [], {}, '"hello"']) {
      fetchMock.mockResolvedValueOnce(res(200, ghFile(badShape, 's')));
      const r = await call(req('GET'));
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ version: 1, updated: null, entries: [] });
    }
  });
  it('rejects unsupported methods with CORS headers', async () => {
    const r = await call(req('DELETE'));
    expect(r.status).toBe(405);
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe(ORIGIN);
    expect(r.headers.get('Access-Control-Allow-Methods')).toContain('PUT');
  });
});

describe('PUT /api/data', () => {
  const entries = [{ week: 10, luke: 17.3, leia: 11.8 }, { week: 11, luke: 19 }];

  it('commits the new file with the current sha and returns the payload', async () => {
    fetchMock
      .mockResolvedValueOnce(res(200, ghFile({ entries: [] }, 'old-sha')))
      .mockResolvedValueOnce(res(200, {}));
    const r = await call(req('PUT', { body: { entries } }));
    expect(r.status).toBe(200);
    const out = await r.json();
    expect(out.version).toBe(1);
    expect(out.entries).toEqual(entries);
    expect(Number.isNaN(Date.parse(out.updated))).toBe(false);

    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://api.github.com/repos/owner/repo/contents/data/weights.json');
    expect(init.method).toBe('PUT');
    const sent = JSON.parse(init.body);
    expect(sent.sha).toBe('old-sha');
    expect(sent.branch).toBe('main');
    expect(sent.message).toBe('Update weights.json (2 entries)');
    const written = JSON.parse(atob(sent.content));
    expect(written.entries).toEqual(entries);
    expect(atob(sent.content).endsWith('\n')).toBe(true);
  });
  it('creates the file (no sha) when it does not exist', async () => {
    fetchMock.mockResolvedValueOnce(res(404, {})).mockResolvedValueOnce(res(200, {}));
    const r = await call(req('PUT', { body: { entries } }));
    expect(r.status).toBe(200);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).not.toHaveProperty('sha');
  });
  it('retries on a sha conflict and then succeeds', async () => {
    fetchMock
      .mockResolvedValueOnce(res(200, ghFile({}, 'a')))
      .mockResolvedValueOnce(res(409, {}))
      .mockResolvedValueOnce(res(200, ghFile({}, 'b')))
      .mockResolvedValueOnce(res(200, {}));
    const r = await call(req('PUT', { body: { entries } }));
    expect(r.status).toBe(200);
    expect(JSON.parse(fetchMock.mock.calls[3][1].body).sha).toBe('b');
  });
  it('gives up with 409 after 3 conflicts', async () => {
    for (let i = 0; i < 3; i++) {
      fetchMock.mockResolvedValueOnce(res(200, ghFile({}, `s${i}`))).mockResolvedValueOnce(res(422, {}));
    }
    const r = await call(req('PUT', { body: { entries } }));
    expect(r.status).toBe(409);
    expect((await r.json()).error).toBe('conflict');
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });
  it('maps a GitHub write failure to 502', async () => {
    fetchMock.mockResolvedValueOnce(res(200, ghFile({}, 'a'))).mockResolvedValueOnce(res(500, 'nope'));
    const r = await call(req('PUT', { body: { entries } }));
    expect(r.status).toBe(502);
  });
  it('maps a GitHub GET failure mid-retry to 502', async () => {
    fetchMock
      .mockResolvedValueOnce(res(200, ghFile({}, 'a')))
      .mockResolvedValueOnce(res(409, {}))
      .mockResolvedValueOnce(res(500, 'get failed'));
    const r = await call(req('PUT', { body: { entries } }));
    expect(r.status).toBe(502);
    expect(await r.json()).toEqual({ error: 'upstream' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('drops unknown entry keys and null dog values from the commit', async () => {
    fetchMock.mockResolvedValueOnce(res(200, ghFile({}, 'a'))).mockResolvedValueOnce(res(200, {}));
    const r = await call(
      req('PUT', { body: { entries: [{ week: 3, luke: 5, leia: null, note: 'x' }, { week: 4, leia: 6, extra: {} }] } }),
    );
    expect(r.status).toBe(200);
    const written = JSON.parse(atob(JSON.parse(fetchMock.mock.calls[1][1].body).content));
    expect(written.entries).toEqual([{ week: 3, luke: 5 }, { week: 4, leia: 6 }]);
    expect(JSON.stringify(await r.json())).not.toContain('note');
  });
  it('does not leak GitHub error text in the 502', async () => {
    fetchMock.mockResolvedValueOnce(res(200, ghFile({}, 'a'))).mockResolvedValueOnce(res(500, 'secret-ish detail'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await call(req('PUT', { body: { entries } }));
    expect(r.status).toBe(502);
    expect(await r.text()).not.toContain('secret-ish detail');
    expect(spy).toHaveBeenCalled();
  });

  describe('validation (never reaches GitHub)', () => {
    const bad = {
      'invalid json': '{oops',
      'non-object body': 'null',
      'array body': [],
      'non-empty array body': [{ week: 1 }],
      'missing entries': {},
      'entries not an array': { entries: 'x' },
      'too many entries': { entries: Array.from({ length: 5001 }, () => ({ week: 1 })) },
      'non-object entry': { entries: [1] },
      'null entry': { entries: [null] },
      'string week': { entries: [{ week: '10' }] },
      'infinite week': { entries: [{ week: Infinity }] },
      'string luke': { entries: [{ week: 1, luke: '5' }] },
      'string leia': { entries: [{ week: 1, leia: '5' }] },
      'negative week': { entries: [{ week: -1 }] },
      'week over 520': { entries: [{ week: 520.0001 }] },
      'huge week': { entries: [{ week: 9999 }] },
      'zero luke': { entries: [{ week: 1, luke: 0 }] },
      'luke over 400': { entries: [{ week: 1, luke: 400.0001 }] },
      'leia over 400': { entries: [{ week: 1, leia: 400.0001 }] },
      'huge leia': { entries: [{ week: 1, leia: 5000 }] },
    };
    for (const [name, body] of Object.entries(bad)) {
      it(`400s on ${name}`, async () => {
        const r = await call(req('PUT', { body }));
        expect(r.status).toBe(400);
        expect(fetchMock).not.toHaveBeenCalled();
      });
    }
    it('accepts boundary values (empty entries, week 0 and 520, weight 400, duplicate weeks)', async () => {
      for (const validEntries of [
        [],
        [{ week: 0, luke: 400, leia: 400 }, { week: 520, luke: 0.01 }],
        [{ week: 10, luke: 5 }, { week: 10, leia: 6 }],
      ]) {
        fetchMock.mockResolvedValueOnce(res(404, {})).mockResolvedValueOnce(res(200, {}));
        const r = await call(req('PUT', { body: { entries: validEntries } }));
        expect(r.status).toBe(200);
      }
    });
    it('rejects NaN and Infinity when validateBody is called directly', () => {
      for (const badVal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(validateBody({ entries: [{ week: badVal }] })).toBe('week must be a number');
        expect(validateBody({ entries: [{ week: 1, luke: badVal }] })).toBe('luke must be a number');
        expect(validateBody({ entries: [{ week: 1, leia: badVal }] })).toBe('leia must be a number');
      }
      expect(validateBody([])).toBe('body must be an object');
    });
    it('accepts a missing dog value (null/undefined)', async () => {
      fetchMock.mockResolvedValueOnce(res(404, {})).mockResolvedValueOnce(res(200, {}));
      const r = await call(req('PUT', { body: { entries: [{ week: 1, luke: null }, { week: 2 }] } }));
      expect(r.status).toBe(200);
    });
    it('requires auth before touching the body or GitHub', async () => {
      const r = await call(req('PUT', { key: 'wrong', body: { entries } }));
      expect(r.status).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

describe('validateBody against data/weights.json', () => {
  it('accepts every committed entry', () => {
    const data = JSON.parse(readFileSync(new URL('../data/weights.json', import.meta.url), 'utf8'));
    expect(validateBody({ entries: data.entries })).toBeNull();
  });
});
