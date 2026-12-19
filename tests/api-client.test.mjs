import test from 'node:test';
import assert from 'node:assert/strict';
import { api, ApiError } from '../lib/api.js';

function mockFetch(impl) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  return () => {
    globalThis.fetch = original;
  };
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

test('startMatch returns validated match payload on 200', async () => {
  const restore = mockFetch(async () =>
    jsonResponse({ match_id: 'match-123', status: 'started', starting_health: 100 })
  );
  try {
    const res = await api.startMatch('f1', 'f2');
    assert.equal(res.match_id, 'match-123');
  } finally {
    restore();
  }
});

test('startMatch throws ApiError when match_id missing', async () => {
  const restore = mockFetch(async () => jsonResponse({ status: 'started' }));
  try {
    await assert.rejects(() => api.startMatch('f1', 'f2'), (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.code, 'INVALID_CONTRACT');
      return true;
    });
  } finally {
    restore();
  }
});

test('generateTurn throws ApiError on HTTP 503 with backend error message', async () => {
  const restore = mockFetch(async () =>
    jsonResponse(
      { error: { code: 'MISSING_CONFIG', message: 'OPENROUTER_API_KEY missing' }, detail: 'OPENROUTER_API_KEY missing' },
      503
    )
  );
  try {
    await assert.rejects(() => api.generateTurn({ match_id: 'm1' }), (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 503);
      assert.equal(err.code, 'MISSING_CONFIG');
      assert.match(err.message, /OPENROUTER_API_KEY/);
      return true;
    });
  } finally {
    restore();
  }
});

test('generateTurn handles HTML 502 non-JSON error responses cleanly', async () => {
  const restore = mockFetch(async () =>
    new Response('<html><body>502 Bad Gateway</body></html>', {
      status: 502,
      headers: { 'content-type': 'text/html' },
    })
  );
  try {
    await assert.rejects(() => api.generateTurn({ match_id: 'm1' }), (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 502);
      assert.match(err.message, /502 Bad Gateway/);
      return true;
    });
  } finally {
    restore();
  }
});

test('generateTurn rejects malformed JSON with 200 status', async () => {
  const restore = mockFetch(async () =>
    new Response('{not-valid-json', {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  );
  try {
    await assert.rejects(() => api.generateTurn({ match_id: 'm1' }), (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.code, 'INVALID_JSON');
      return true;
    });
  } finally {
    restore();
  }
});

test('judgeTurn clamps scores and rejects invalid damage', async () => {
  const restore = mockFetch(async () =>
    jsonResponse({ damage: 120, is_critical: true, specificity: -5, creativity: 80, accuracy: 90, reasoning: 'ok' })
  );
  try {
    const res = await api.judgeTurn({ match_id: 'm1' });
    assert.equal(res.damage, 100);
    assert.equal(res.specificity, 0);
  } finally {
    restore();
  }

  const restoreBad = mockFetch(async () =>
    jsonResponse({ damage: 'not-a-number', is_critical: false })
  );
  try {
    await assert.rejects(() => api.judgeTurn({ match_id: 'm1' }), (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.code, 'INVALID_CONTRACT');
      return true;
    });
  } finally {
    restoreBad();
  }
});

test('request cancellation via AbortController surfaces ABORTED ApiError', async () => {
  const restore = mockFetch(async (_url, opts) => {
    return new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      });
    });
  });
  try {
    const controller = new AbortController();
    const promise = api.startMatch('f1', 'f2', { signal: controller.signal });
    controller.abort();
    await assert.rejects(() => promise, (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.code, 'ABORTED');
      return true;
    });
  } finally {
    restore();
  }
});

test('network failure throws NETWORK_ERROR ApiError', async () => {
  const restore = mockFetch(async () => {
    throw new TypeError('Failed to fetch');
  });
  try {
    await assert.rejects(() => api.healthCheck(), (err) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.code, 'NETWORK_ERROR');
      return true;
    });
  } finally {
    restore();
  }
});
