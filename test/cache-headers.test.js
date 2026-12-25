const test = require('node:test');
const assert = require('node:assert/strict');

const { buildCacheControl, applyCacheHeaders, applyStreamCacheHeaders } = require('../src/utils/cache-headers');
const constants = require('../src/utils/constants');

function mockRes() {
  return {
    headers: {},
    setHeader(k, v) { this.headers[k] = v; }
  };
}

test('buildCacheControl assembles directives', () => {
  const value = buildCacheControl({ cacheMaxAge: 3600, staleRevalidate: 14400, staleError: 86400 });
  assert.equal(value, 'max-age=3600, stale-while-revalidate=14400, stale-if-error=86400');
});

test('buildCacheControl returns null for empty input', () => {
  assert.equal(buildCacheControl({}), null);
});

test('applyCacheHeaders sets Cache-Control from result', () => {
  const res = mockRes();
  applyCacheHeaders(res, { metas: [], cacheMaxAge: 3600 });
  assert.equal(res.headers['Cache-Control'], 'max-age=3600');
});

test('applyStreamCacheHeaders: no-store for per-user URLs', () => {
  const res = mockRes();
  applyStreamCacheHeaders(res, { streams: [{ url: 'https://torbox/stream' }] });
  assert.equal(res.headers['Cache-Control'], 'no-store');
});

test('applyStreamCacheHeaders: short cache for generic infoHash streams', () => {
  const res = mockRes();
  applyStreamCacheHeaders(res, { streams: [{ infoHash: 'abc' }] });
  assert.equal(res.headers['Cache-Control'], `max-age=${constants.STREAM_CACHE_MAX_AGE}`);
});

test('per-user streams: proxy-only lists get a short private cache, direct links none', () => {
  const { applyStreamCacheHeaders } = require('../src/utils/cache-headers');
  const fakeRes = () => ({ headers: {}, setHeader(k, v) { this.headers[k] = v; } });
  const proxy = fakeRes();
  applyStreamCacheHeaders(proxy, { streams: [{ url: 'https://x/stremio/t/e/proxy/abc' }] });
  assert.match(proxy.headers['Cache-Control'], /^private, max-age=\d+/);
  const direct = fakeRes();
  applyStreamCacheHeaders(direct, { streams: [{ url: 'https://x/stremio/t/e/proxy/abc' }, { url: 'https://cdn.torbox/x.m3u8' }] });
  assert.equal(direct.headers['Cache-Control'], 'no-store');
});

test('TMDB images are served at Stremio-friendly sizes', () => {
  const { withSizedImages } = require('../src/utils/image-size');
  const m = withSizedImages({
    poster: 'https://image.tmdb.org/t/p/w500/a.jpg',
    background: 'https://image.tmdb.org/t/p/original/b.jpg'
  });
  assert.equal(m.poster, 'https://image.tmdb.org/t/p/w342/a.jpg');
  assert.equal(m.background, 'https://image.tmdb.org/t/p/w1280/b.jpg');
  assert.equal(withSizedImages({ poster: 'https://other/p.jpg' }).poster, 'https://other/p.jpg');
});
