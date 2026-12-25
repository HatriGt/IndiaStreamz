const os = require('node:os');
const path = require('node:path');
process.env.CACHE_DIR = path.join(os.tmpdir(), `indiastreamz-features-${process.pid}`);

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const constants = require('../src/utils/constants');
const streamHandler = require('../src/addon/stream-handler');
const catalogHandler = require('../src/addon/catalog-handler');
const subtitlesHandler = require('../src/addon/subtitles-handler');
const { withDetailFields } = require('../src/addon/meta-handler');
const tokenManager = require('../src/utils/token-manager');
const TorboxClient = require('../src/integrations/torbox-client');
const proxy = require('../src/routes/proxy-stream');
const { encodeMagnet } = require('../src/utils/magnet-encoder');

const HA = 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1';
const HB = 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2';
const magnet = (h) => `magnet:?xt=urn:btih:${h}&dn=Film`;

function write(dir, name, data) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(data), 'utf8');
}

test.before(() => {
  const cats = path.resolve(constants.CACHE_CATALOGS_DIR);
  const streams = path.resolve(constants.CACHE_STREAMS_DIR);
  write(cats, 'tamil', [
    { id: 'tamil-a', type: 'movie', name: 'Tamil A' },
    { id: 'tamil-b', type: 'movie', name: 'Tamil B' },
    { id: 'tamil-s', type: 'series', name: 'Show' }
  ]);
  write(cats, 'telugu', [{ id: 'telugu-a', type: 'movie', name: 'Telugu A' }]);
  write(streams, 'tamil-a', [
    { name: '1080p', infoHash: HA, externalUrl: magnet(HA), behaviorHints: { filename: 'Film.1080p.mkv' } },
    { name: '720p', infoHash: HB, externalUrl: magnet(HB), behaviorHints: { filename: 'Film.720p.mkv' } }
  ]);
});

test.after(() => fs.rmSync(process.env.CACHE_DIR, { recursive: true, force: true }));

function stubTorbox({ mylist = [], cached = new Map() } = {}) {
  const orig = {
    mylist: TorboxClient.prototype.getMyTorrents,
    batch: TorboxClient.prototype.checkCachedBatch
  };
  TorboxClient.prototype.getMyTorrents = async () => mylist;
  TorboxClient.prototype.checkCachedBatch = async () => cached;
  return () => {
    TorboxClient.prototype.getMyTorrents = orig.mylist;
    TorboxClient.prototype.checkCachedBatch = orig.batch;
  };
}

const extra = (options) => ({ torboxApiKey: 'k', token: 't', encrypted: 'e', baseUrl: 'https://x', options });

test('options are normalised with safe defaults', () => {
  assert.deepEqual(tokenManager.normalizeOptions(undefined), { playback: 'hls', cachedOnly: false });
  assert.deepEqual(tokenManager.normalizeOptions({ playback: 'direct', cachedOnly: true }), { playback: 'direct', cachedOnly: true });
  assert.deepEqual(tokenManager.normalizeOptions({ playback: 'evil', cachedOnly: 'yes' }), { playback: 'hls', cachedOnly: false });
});

test('cachedOnly hides uncached streams', async () => {
  const restore = stubTorbox({ cached: new Map([[HA, true], [HB, false]]) });
  try {
    const all = await streamHandler({ type: 'movie', id: 'tamil-a', extra: extra() });
    assert.equal(all.streams.length, 2);
    const only = await streamHandler({ type: 'movie', id: 'tamil-a', extra: extra({ cachedOnly: true }) });
    assert.equal(only.streams.length, 1);
    assert.ok(only.streams[0].name.startsWith('✅'));
  } finally {
    restore();
  }
});

test('cachedOnly shows everything when the cache check failed', async () => {
  const restore = stubTorbox({ cached: new Map() });
  const origMylist = TorboxClient.prototype.getMyTorrents;
  // Never answers: the stream budget times out and mylist counts as unknown.
  TorboxClient.prototype.getMyTorrents = () => new Promise(() => {});
  const origBudget = constants.STREAM_TORBOX_BUDGET_MS;
  constants.STREAM_TORBOX_BUDGET_MS = 20;
  try {
    const res = await streamHandler({ type: 'movie', id: 'tamil-a', extra: extra({ cachedOnly: true }) });
    assert.equal(res.streams.length, 2);
  } finally {
    constants.STREAM_TORBOX_BUDGET_MS = origBudget;
    TorboxClient.prototype.getMyTorrents = origMylist;
    restore();
  }
});

test('direct mode keeps the filename hint; HLS mode drops it', async () => {
  const restore = stubTorbox({ cached: new Map([[HA, true]]) });
  try {
    const direct = await streamHandler({ type: 'movie', id: 'tamil-a', extra: extra({ playback: 'direct' }) });
    assert.equal(direct.streams[0].behaviorHints.filename, 'Film.1080p.mkv');
    const hls = await streamHandler({ type: 'movie', id: 'tamil-a', extra: extra() });
    assert.equal(hls.streams[0].behaviorHints.filename, undefined);
  } finally {
    restore();
  }
});

test('main video file and subtitle files are picked from a torrent', () => {
  const torrent = {
    files: [
      { id: 0, short_name: 'sample.mkv', size: 10 },
      { id: 1, short_name: 'Film.1080p.mkv', size: 3000 },
      { id: 2, short_name: 'Film.eng.srt', size: 1 },
      { id: 3, short_name: 'info.nfo', size: 1 }
    ]
  };
  assert.equal(TorboxClient.pickVideoFileId(torrent), 1);
  assert.deepEqual(TorboxClient.subtitleFiles(torrent).map((f) => f.id), [2]);
  assert.equal(TorboxClient.pickVideoFileId({}), null);
});

test('429 retry delay follows Retry-After, capped', () => {
  assert.equal(TorboxClient.retryDelayMs('2'), 2000);
  assert.equal(TorboxClient.retryDelayMs('60'), TorboxClient.MAX_429_RETRY_MS);
  assert.equal(TorboxClient.retryDelayMs(undefined), 1000);
});

function play(magnetHash) {
  return new Promise((resolve) => {
    proxy({ params: { token: 'tok', magnetHash } }, {
      setHeader() {},
      redirect: (status, url) => resolve({ status, url }),
      status: (code) => ({ json: (body) => resolve({ status: code, body }) })
    });
  });
}

test('proxy direct mode redirects to the original file', async () => {
  const origCfg = tokenManager.getConfigForToken;
  const origDirect = TorboxClient.prototype.getDirectFileUrl;
  const restore = stubTorbox({ mylist: [{ id: 7, hash: HA, hls_url: 'https://tb/x.m3u8', files: [] }] });
  tokenManager.getConfigForToken = () => ({ torboxApiKey: 'k-direct', options: { playback: 'direct' } });
  TorboxClient.prototype.getDirectFileUrl = async (t) => `https://tb/dl/${t.id}/Film.mkv`;
  try {
    proxy.playbackUrls.clear();
    assert.deepEqual(await play(encodeMagnet(magnet(HA))), { status: 302, url: 'https://tb/dl/7/Film.mkv' });
  } finally {
    tokenManager.getConfigForToken = origCfg;
    TorboxClient.prototype.getDirectFileUrl = origDirect;
    restore();
  }
});

test('proxy replays the last known link when TorBox fails', async () => {
  const origCfg = tokenManager.getConfigForToken;
  const origAdd = TorboxClient.prototype.addMagnet;
  const restore = stubTorbox({ mylist: [] });
  tokenManager.getConfigForToken = () => ({ torboxApiKey: 'k-stale' });
  TorboxClient.prototype.addMagnet = async () => null;
  try {
    proxy.playbackUrls.clear();
    const key = proxy.playbackKey('k-stale', HB, 'hls');
    proxy.playbackUrls.set(key, { url: 'https://tb/old.m3u8', expires: Date.now() - 1000 });
    assert.deepEqual(await play(encodeMagnet(magnet(HB))), { status: 302, url: 'https://tb/old.m3u8' });
    proxy.playbackUrls.clear();
    const failed = await play(encodeMagnet(magnet(HB)));
    assert.equal(failed.status, 500);
  } finally {
    tokenManager.getConfigForToken = origCfg;
    TorboxClient.prototype.addMagnet = origAdd;
    restore();
  }
});

test('subtitles come from torrents already in the TorBox account', async () => {
  const restore = stubTorbox({
    mylist: [{ id: 9, hash: HA, files: [{ id: 4, short_name: 'Film.Tamil.srt' }, { id: 5, short_name: 'Film.mkv' }] }]
  });
  try {
    const res = await subtitlesHandler({ type: 'movie', id: 'tamil-a', extra: extra() });
    assert.deepEqual(res.subtitles, [
      { id: 'indiastreamz-9-4', url: 'https://x/stremio/t/e/subfile/9/4', lang: 'tam' }
    ]);
    const none = await subtitlesHandler({ type: 'movie', id: 'tamil-a', extra: {} });
    assert.deepEqual(none.subtitles, []);
  } finally {
    restore();
  }
  assert.equal(subtitlesHandler.guessLanguage('Movie.ESub.srt'), 'eng');
});

test('meta gets trailer streams, links and a readable runtime', () => {
  const meta = withDetailFields({
    name: 'Film', type: 'movie', imdb_id: 'tt1', imdbRating: '7.4', runtime: 142,
    genres: ['Drama'], cast: ['A'], director: ['D'], trailers: [{ source: 'yt1', type: 'Trailer' }]
  });
  assert.deepEqual(meta.trailerStreams, [{ title: 'Film - Trailer', ytId: 'yt1' }]);
  assert.equal(meta.runtime, '142 min');
  assert.deepEqual(meta.links.map((l) => l.category), ['imdb', 'Genres', 'Cast', 'Directors']);
  assert.equal(withDetailFields({ name: 'X', imdbRating: '5' }).links, undefined);
});

test('Recently Added interleaves languages and follows the selection', async () => {
  const all = await catalogHandler({ type: 'movie', id: 'recent', extra: {} });
  assert.deepEqual(all.metas.map((m) => m.id), ['tamil-a', 'telugu-a', 'tamil-b']);
  const tamil = await catalogHandler({ type: 'movie', id: 'recent', extra: { configuredMovieLanguages: ['tamil'] } });
  assert.deepEqual(tamil.metas.map((m) => m.id), ['tamil-a', 'tamil-b']);
});
