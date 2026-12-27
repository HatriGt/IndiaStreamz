const os = require('node:os');
const path = require('node:path');
process.env.CACHE_DIR = path.join(os.tmpdir(), `indiastreamz-features-${process.pid}`);

const test = require('node:test');
// Never probe real URLs from tests: links count as working unless a test says otherwise.
require('../src/routes/proxy-stream').linkWorks = async () => true;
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
  assert.deepEqual(tokenManager.normalizeOptions(undefined), { playback: 'auto', cachedOnly: false });
  assert.deepEqual(tokenManager.normalizeOptions({ playback: 'direct', cachedOnly: true }), { playback: 'direct', cachedOnly: true });
  assert.deepEqual(tokenManager.normalizeOptions({ playback: 'evil', cachedOnly: 'yes' }), { playback: 'auto', cachedOnly: false });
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

test('auto mode plays the original file only when the transcode would lose tracks', () => {
  const { resolvePlaybackMode } = require('../src/utils/playback-mode');
  const m = (dn) => `magnet:?xt=urn:btih:${HA}&dn=${encodeURIComponent(dn)}`;
  assert.equal(resolvePlaybackMode('auto', m('Film (2026) Telugu HDRip 1080p ESub.mkv')), 'direct');
  assert.equal(resolvePlaybackMode('auto', m('Film (2026) [Tam + Tel + Hin] 720p.mkv')), 'direct');
  assert.equal(resolvePlaybackMode('auto', m('Film (2026) Tamil 720p.mkv')), 'hls');
  assert.equal(resolvePlaybackMode('hls', m('Film ESub.mkv')), 'hls');
  assert.equal(resolvePlaybackMode('direct', m('Film.mkv')), 'direct');
});

test('release parsing uses whole words (HDRip is not HDR, DVD is not DV)', () => {
  const { extractStreamDetailsFromMagnet: parse } = require('../src/scraper/extractors');
  const m = (dn) => `magnet:?xt=urn:btih:${HA}&dn=${encodeURIComponent(dn)}`;
  const rip = parse(m('Film (2026) Telugu HQ HDRip - 1080p - x264 - 3.2GB - ESub.mkv'));
  assert.equal(rip.hdr, false);
  assert.equal(rip.subs, 'ESub');
  const dvd = parse(m('Mad.Max.(2015).DVDRip.Primeval.mkv'));
  assert.equal(dvd.dv, false);
  assert.equal(dvd.provider, null);
  const multi = parse(m('Film (2024) [Tam + Tel + Hin] WEB-DL 4K HDR DV NF.mkv'));
  assert.deepEqual([multi.hdr, multi.dv, multi.provider, multi.audioLangs], [true, true, 'Netflix', ['Tam', 'Tel', 'Hin']]);
});

test('stream descriptions are rebuilt from the release name when served', async () => {
  const restore = stubTorbox({ cached: new Map([[HA, true]]) });
  const streamsDir = path.resolve(constants.CACHE_STREAMS_DIR);
  write(streamsDir, 'tamil-b', [{
    name: '1080p', infoHash: HA, description: 'old 💎 HDR',
    externalUrl: `magnet:?xt=urn:btih:${HA}&dn=${encodeURIComponent('Film (2026) Tamil HDRip 1080p 3.2GB ESub.mkv')}`
  }]);
  try {
    const res = await streamHandler({ type: 'movie', id: 'tamil-b', extra: extra() });
    const d = res.streams[0].description;
    assert.ok(d.includes('🔤 ESub'), d);
    assert.ok(!d.includes('💎'), d);
    assert.equal(res.streams[0].behaviorHints.filename, undefined);
  } finally {
    restore();
  }
});

test('Recently Added shows a film posted in several languages once', async () => {
  const cats = path.resolve(constants.CACHE_CATALOGS_DIR);
  const fileCache = require('../src/cache/file-cache');
  write(cats, 'malayalam', [{ id: 'malayalam-a', type: 'movie', name: 'Telugu A', releaseInfo: '' }]);
  if (fileCache.invalidate) fileCache.invalidate();
  const res = await catalogHandler({ type: 'movie', id: 'recent', extra: { configuredMovieLanguages: ['telugu', 'malayalam'] } });
  assert.deepEqual(res.metas.map((m) => m.id), ['telugu-a']);
});

test('warm-up resolves at most once per token per interval', () => {
  const origCfg = tokenManager.getConfigForToken;
  tokenManager.getConfigForToken = () => null; // handler exits immediately
  try {
    assert.equal(proxy.warmPlayback('warm-tok', 'x'), true);
    assert.equal(proxy.warmPlayback('warm-tok', 'x'), false);
  } finally {
    tokenManager.getConfigForToken = origCfg;
  }
});

test('alternate titles are read from the post text', () => {
  const { alternateTitles } = require('../src/scraper/extractors');
  assert.deepEqual(alternateTitles('Mahasakthi (2026) ( - 192Kbps & 2.0) : - Mookuthi Amman 2 (2026) ( - 192Kbps)', 'Mahasakthi'), ['Mookuthi Amman 2']);
  assert.deepEqual(alternateTitles('Fall (2022) ( - 640Kbps) : - Fall (2022) ( - 640Kbps)', 'Fall'), []);
});

test('episode names are matched in their usual forms', () => {
  const m = TorboxClient.matchesEpisode;
  assert.ok(m('Show.S01E02.1080p.mkv', 1, 2));
  assert.ok(m('Show S1 E2 720p.mkv', 1, 2));
  assert.ok(m('Show 1x02.mkv', 1, 2));
  assert.ok(m('Show - EP 02 - Tamil.mkv', 1, 2));
  assert.ok(m('Show Episode 2.mkv', 1, 2));
  assert.ok(!m('Show.S01E12.mkv', 1, 2));
  assert.ok(!m('Show.S02E02.mkv', 1, 2));
  assert.ok(!m('Show EP 20.mkv', 1, 2));
});

test('season packs play the requested episode, not the largest file', () => {
  const pack = {
    files: [
      { id: 10, short_name: 'Show.S01E01.mkv', size: 900 },
      { id: 11, short_name: 'Show.S01E02.mkv', size: 500 },
      { id: 12, short_name: 'Show.S01E03.mkv', size: 700 }
    ]
  };
  assert.equal(TorboxClient.pickVideoFileId(pack, { season: 1, episode: 2 }), 11);
  assert.equal(TorboxClient.pickVideoFileId(pack, { season: 1, episode: 9 }), 10); // no match: largest
  assert.equal(TorboxClient.pickVideoFileId(pack), 10);
});

test('series streams carry the episode to the proxy, which plays that file', async () => {
  assert.deepEqual(proxy.parseEpisode('1:2'), { season: 1, episode: 2 });
  assert.equal(proxy.parseEpisode('x'), null);

  const streamsDir = path.resolve(constants.CACHE_STREAMS_DIR);
  write(streamsDir, 'tamil-s:1:2', [{ name: '720p', infoHash: HB, externalUrl: magnet(HB) }]);
  const restore = stubTorbox({ cached: new Map([[HB, true]]), mylist: [] });
  try {
    const res = await streamHandler({ type: 'series', id: 'tamil-s:1:2', extra: extra() });
    assert.ok(res.streams[0].url.endsWith('?ep=1:2'), res.streams[0].url);
  } finally {
    restore();
  }

  const origCfg = tokenManager.getConfigForToken;
  const origStream = TorboxClient.prototype.getStreamingUrl;
  const restore2 = stubTorbox({
    mylist: [{ id: 5, hash: HB, hls_url: 'https://tb/whole-pack.m3u8', files: [
      { id: 1, short_name: 'Show.S01E01.mkv', size: 9 },
      { id: 2, short_name: 'Show.S01E02.mkv', size: 5 }
    ] }]
  });
  tokenManager.getConfigForToken = () => ({ torboxApiKey: 'k-ep', options: { playback: 'hls' } });
  TorboxClient.prototype.getStreamingUrl = async (id, fileId) => `https://tb/${id}/${fileId}.m3u8`;
  try {
    proxy.playbackUrls.clear();
    const out = await new Promise((resolve) => {
      proxy({ params: { token: 'tok', magnetHash: encodeMagnet(magnet(HB)) }, query: { ep: '1:2' } }, {
        setHeader() {},
        redirect: (status, url) => resolve({ status, url }),
        status: (code) => ({ json: (body) => resolve({ status: code, body }) })
      });
    });
    assert.deepEqual(out, { status: 302, url: 'https://tb/5/2.m3u8' });
  } finally {
    tokenManager.getConfigForToken = origCfg;
    TorboxClient.prototype.getStreamingUrl = origStream;
    restore2();
  }
});

test('a failed TorBox link request is retried once before erroring', async () => {
  const origCfg = tokenManager.getConfigForToken;
  const origHls = TorboxClient.prototype.getHlsUrl;
  const restore = stubTorbox({ mylist: [{ id: 3, hash: HA, files: [] }] });
  let calls = 0;
  tokenManager.getConfigForToken = () => ({ torboxApiKey: 'k-retry', options: { playback: 'hls' } });
  TorboxClient.prototype.getHlsUrl = async () => (++calls === 1 ? null : 'https://tb/ok.m3u8');
  const origDelay = proxy.RESOLVE_RETRY_DELAY_MS;
  proxy.RESOLVE_RETRY_DELAY_MS = 1;
  try {
    proxy.playbackUrls.clear();
    const out = await new Promise((resolve) => {
      proxy({ params: { token: 'tok', magnetHash: encodeMagnet(magnet(HA)) }, query: { ep: '1:1' } }, {
        setHeader() {},
        redirect: (status, url) => resolve({ status, url }),
        status: (code) => ({ json: (body) => resolve({ status: code, body }) })
      });
    });
    assert.deepEqual(out, { status: 302, url: 'https://tb/ok.m3u8' });
    assert.equal(calls, 2);
  } finally {
    proxy.RESOLVE_RETRY_DELAY_MS = origDelay;
    tokenManager.getConfigForToken = origCfg;
    TorboxClient.prototype.getHlsUrl = origHls;
    restore();
  }
});

test('a saved link that stopped working is replaced, and dead new links are re-requested', async () => {
  const origCfg = tokenManager.getConfigForToken;
  const origHls = TorboxClient.prototype.getHlsUrl;
  const origCheck = proxy.linkWorks;
  const origDelay = proxy.RESOLVE_RETRY_DELAY_MS;
  const restore = stubTorbox({ mylist: [{ id: 8, hash: HB, files: [] }] });
  let n = 0;
  tokenManager.getConfigForToken = () => ({ torboxApiKey: 'k-check', options: { playback: 'hls' } });
  TorboxClient.prototype.getHlsUrl = async () => `https://tb/new-${++n}.m3u8`;
  proxy.linkWorks = async (url) => !url.includes('dead') && url !== 'https://tb/new-1.m3u8';
  proxy.RESOLVE_RETRY_DELAY_MS = 1;
  try {
    proxy.playbackUrls.clear();
    proxy.playbackUrls.set(proxy.playbackKey('k-check', HB, 'hls'), { url: 'https://tb/dead.m3u8', expires: Date.now() + 60000 });
    const out = await new Promise((resolve) => {
      proxy({ params: { token: 'tok', magnetHash: encodeMagnet(magnet(HB)) }, query: {} }, {
        setHeader() {},
        redirect: (status, url) => resolve({ status, url }),
        status: (code) => ({ json: (body) => resolve({ status: code, body }) })
      });
    });
    // dead saved link skipped; first fresh link dead on arrival; second used
    assert.deepEqual(out, { status: 302, url: 'https://tb/new-2.m3u8' });
  } finally {
    tokenManager.getConfigForToken = origCfg;
    TorboxClient.prototype.getHlsUrl = origHls;
    proxy.linkWorks = origCheck;
    proxy.RESOLVE_RETRY_DELAY_MS = origDelay;
    restore();
  }
});

test('files without a resolution get one from their size', () => {
  const { extractStreamDetailsFromMagnet: parse } = require('../src/scraper/extractors');
  const m = (dn) => `magnet:?xt=urn:btih:${HA}&dn=${encodeURIComponent(dn)}`;
  assert.equal(parse(m('Film (2026) HDRip - x264 - 700MB - ESub.mkv')).quality, '720p');
  assert.equal(parse(m('Film (2026) HDRip - 250MB.mkv')).quality, '480p');
  assert.equal(parse(m('Film (2026) HDRip - 3.2GB.mkv')).quality, '1080p');
});

test('stream descriptions say which version will play', async () => {
  const restore = stubTorbox({ cached: new Map([[HA, true], [HB, true]]) });
  try {
    const hls = await streamHandler({ type: 'movie', id: 'tamil-a', extra: extra({ playback: 'hls' }) });
    assert.ok(hls.streams[0].description.endsWith('▶ Converted: 1 audio track, no subtitles'));
    const direct = await streamHandler({ type: 'movie', id: 'tamil-a', extra: extra({ playback: 'direct' }) });
    assert.ok(direct.streams[0].description.endsWith('▶ Original file: all audio tracks and subtitles'));
  } finally {
    restore();
  }
});
