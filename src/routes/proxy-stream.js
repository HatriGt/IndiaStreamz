const logger = require('../utils/logger');
const constants = require('../utils/constants');
const TorboxClient = require('../integrations/torbox-client');
const tokenManager = require('../utils/token-manager');
const { decodeMagnet } = require('../utils/magnet-encoder');
const crypto = require('crypto');
const { resolvePlaybackMode } = require('../utils/playback-mode');

// Resolved playback URLs, keyed by hashed API key + mode + infoHash. Map keeps
// insertion order, so the first key is the oldest (simple LRU). Expired
// entries are kept (until evicted) as a stale fallback for when TorBox is
// rate limiting or down: an old link often still works, a 5xx never does.
const playbackUrls = new Map();

function playbackKey(apiKey, infoHash, mode = 'hls', episode = null) {
  const keyHash = crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
  const ep = episode ? `:${episode.season}x${episode.episode}` : '';
  return `${keyHash}:${mode}:${infoHash}${ep}`;
}

/**
 * Episode hint from the proxy URL (`?ep=S:E`), added by the stream handler
 * for series so season packs play the right file.
 */
function parseEpisode(value) {
  const match = /^(\d{1,3}):(\d{1,4})$/.exec(String(value || ''));
  return match ? { season: Number(match[1]), episode: Number(match[2]) } : null;
}

function getPlaybackUrl(key, { allowStale = false } = {}) {
  const hit = playbackUrls.get(key);
  if (!hit) return null;
  if (hit.expires <= Date.now() && !allowStale) return null;
  return hit.url;
}

function rememberPlaybackUrl(key, url) {
  playbackUrls.delete(key);
  playbackUrls.set(key, { url, expires: Date.now() + constants.PLAYBACK_URL_TTL_MS });
  while (playbackUrls.size > constants.PLAYBACK_URL_MAX_ENTRIES) {
    playbackUrls.delete(playbackUrls.keys().next().value);
  }
}

/**
 * Is a TorBox playback link actually serving? TorBox sometimes hands out (or
 * later breaks) HLS links that answer 5xx forever; redirecting a player to
 * one just fails playback. A tiny ranged GET costs ~100-300ms.
 * Network trouble on our side counts as "ok" so we never block playback on it.
 */
async function linkWorks(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), module.exports.LINK_CHECK_TIMEOUT_MS);
  try {
    const response = await fetch(url, { headers: { Range: 'bytes=0-0' }, redirect: 'follow', signal: controller.signal });
    response.body?.cancel().catch(() => {});
    return response.status < 400;
  } catch (error) {
    return true;
  } finally {
    clearTimeout(timer);
  }
}

function findTorrent(torrents, infoHash) {
  if (!infoHash || !Array.isArray(torrents)) return null;
  const wanted = infoHash.toLowerCase();
  return torrents.find((t) => (t.hash || t.info_hash || t.infoHash || '').toLowerCase() === wanted) || null;
}

/**
 * Build the URL resolver for the token's playback mode. Direct mode asks for
 * the original file (all audio/subtitle tracks); if that fails it falls back
 * to TorBox's HLS stream so playback still starts.
 */
// TorBox's createstream/requestdl sometimes fail once and succeed a moment
// later (seen live on a freshly requested episode). Retry once before
// surfacing an error to the player.
const RESOLVE_RETRY_DELAY_MS = 1500;

function makeResolver(torbox, mode, episode = null) {
  const single = makeSingleResolver(torbox, mode, episode);
  // A link TorBox hands out can be dead on arrival (5xx): treat that like
  // no link, so the retry asks for a fresh one.
  const once = async (torrentOrId) => {
    const url = await single(torrentOrId);
    if (url && !(await module.exports.linkWorks(url))) {
      logger.warn(`[PROXY] TorBox returned a link that does not serve; asking again`);
      return null;
    }
    return url;
  };
  return async (torrentOrId) => {
    const url = await once(torrentOrId);
    if (url) return url;
    await new Promise((resolve) => setTimeout(resolve, module.exports.RESOLVE_RETRY_DELAY_MS));
    return once(torrentOrId);
  };
}

function makeSingleResolver(torbox, mode, episode = null) {
  return async (torrentOrId) => {
    const torrentId = typeof torrentOrId === 'object' && torrentOrId
      ? (torrentOrId.torrent_id || torrentOrId.id)
      : torrentOrId;
    if (mode === 'direct') {
      const direct = await torbox.getDirectFileUrl(torrentOrId, episode);
      if (direct) return direct;
      logger.debug(`[PROXY] Direct link unavailable for ${torrentId}, falling back to HLS`);
    } else if (!episode && typeof torrentOrId === 'object' && torrentOrId && (torrentOrId.hls_url || torrentOrId.stream_url)) {
      // A torrent-level HLS link plays the first file: fine for movies, not
      // for an episode inside a season pack.
      return torrentOrId.hls_url || torrentOrId.stream_url;
    }
    return torbox.getHlsUrl(torrentOrId, episode);
  };
}

function isRateLimited(error) {
  return error && error.response && error.response.status === 429;
}

/**
 * Proxy stream route handler
 * Resolves a magnet to a playable TorBox URL on play (adding it to TorBox
 * when needed) and redirects to it.
 * Route: /stremio/:token/:encrypted/proxy/:magnetHash
 */
async function proxyStreamHandler(req, res) {
  const { token, magnetHash } = req.params;
  const startTime = Date.now();
  let cacheKey = null;

  try {
    logger.info(`[PROXY] Request received: token=${token.substring(0, 8)}..., magnetHash=${magnetHash.substring(0, 16)}...`);

    const config = tokenManager.getConfigForToken(token);
    if (!config || !config.torboxApiKey) {
      logger.warn(`[PROXY] Invalid token: ${token.substring(0, 8)}...`);
      return res.status(401).json({ error: 'Invalid token' });
    }

    let magnetLink;
    try {
      magnetLink = decodeMagnet(magnetHash);
      if (!magnetLink || !magnetLink.startsWith('magnet:')) {
        throw new Error('Invalid magnet link format');
      }
    } catch (error) {
      logger.error(`[PROXY] Failed to decode magnet: ${error.message}`);
      return res.status(400).json({ error: 'Invalid magnet hash' });
    }

    const mode = resolvePlaybackMode(tokenManager.normalizeOptions(config.options).playback, magnetLink);
    const torbox = new TorboxClient(config.torboxApiKey, config.torboxApiUrl || constants.TORBOX_API_URL);
    const episode = parseEpisode(req.query && req.query.ep);
    const resolveUrl = makeResolver(torbox, mode, episode);
    const infoHash = torbox.extractInfoHash(magnetLink);

    // Replays and retries reuse the URL resolved earlier: no TorBox API calls.
    cacheKey = infoHash ? playbackKey(config.torboxApiKey, infoHash, mode, episode) : null;
    let reused = cacheKey && getPlaybackUrl(cacheKey);
    if (reused && !(await module.exports.linkWorks(reused))) {
      logger.warn(`[PROXY] Saved link for ${infoHash.substring(0, 8)} stopped working; resolving a new one`);
      playbackUrls.delete(cacheKey);
      reused = null;
    }
    if (reused) {
      logger.debug(`[PROXY] Reusing playback URL for ${infoHash.substring(0, 8)}...`);
      return res.redirect(302, reused);
    }

    const done = (url, how) => {
      if (cacheKey) rememberPlaybackUrl(cacheKey, url);
      logger.info(`[PROXY] Request completed in ${Date.now() - startTime}ms (${how}, ${mode})`);
      return res.redirect(302, url);
    };

    // Already in the user's TorBox list?
    const existing = findTorrent(await torbox.getMyTorrents(), infoHash);
    if (existing) {
      const url = await resolveUrl(existing);
      if (url) return done(url, 'from mylist');
      logger.debug(`[PROXY] Torrent in mylist but no URL yet, re-adding to trigger processing`);
    }

    const addResult = await torbox.addMagnet(magnetLink);
    if (!addResult) {
      return sendStaleOr(res, cacheKey, 500, { error: 'Failed to add torrent to Torbox' });
    }

    const torrentId = addResult.data?.torrent_id || addResult.data?.id || addResult.data?.hash ||
                      addResult.torrent_id || addResult.id || addResult.hash;
    if (!torrentId) {
      logger.error(`[PROXY] No torrent ID in add response:`, addResult);
      return sendStaleOr(res, cacheKey, 500, { error: 'Failed to get torrent ID from Torbox' });
    }

    const isCached = typeof addResult.detail === 'string' && (
      addResult.detail.includes('Found Cached Torrent') ||
      addResult.detail.includes('Cached Torrent') ||
      addResult.detail.includes('Using Cached')
    );

    if (isCached) {
      const url = await resolveUrl(torrentId);
      if (url) return done(url, 'cached');
      return sendStaleOr(res, cacheKey, 500, { error: 'Failed to get streaming URL for cached torrent' });
    }

    // Not cached: wait for TorBox to download it (max TORBOX_PROXY_TIMEOUT).
    const readyUrl = await torbox.waitForReady(torrentId, constants.TORBOX_PROXY_TIMEOUT, resolveUrl);
    if (readyUrl) return done(readyUrl, 'downloaded');

    const finalUrl = await resolveUrl(torrentId);
    if (finalUrl) return done(finalUrl, 'downloaded, late');

    res.setHeader('Retry-After', '60');
    return res.status(503).json({
      error: 'Torrent downloading',
      message: 'Added to TorBox and still downloading. Try playing again in a minute.',
      duration: `${Math.round((Date.now() - startTime) / 1000)}s`
    });
  } catch (error) {
    const duration = `${Math.round((Date.now() - startTime) / 1000)}s`;
    if (isRateLimited(error)) {
      logger.warn(`[PROXY] TorBox rate limit hit`);
      res.setHeader('Retry-After', '30');
      return sendStaleOr(res, cacheKey, 503, {
        error: 'TorBox busy',
        message: 'TorBox is rate limiting requests. Try again in 30 seconds.',
        duration
      });
    }
    logger.error(`[PROXY] Error processing proxy request:`, error);
    if (error.message && error.message.includes('timeout')) {
      return sendStaleOr(res, cacheKey, 408, { error: 'Request timeout', message: error.message, duration });
    }
    return sendStaleOr(res, cacheKey, 500, { error: 'Internal server error', message: error.message, duration });
  }
}

/**
 * On failure, replay the last link we resolved for this torrent (even if past
 * its TTL) before giving up with an error.
 */
function sendStaleOr(res, cacheKey, status, body) {
  const stale = cacheKey && getPlaybackUrl(cacheKey, { allowStale: true });
  if (stale) {
    logger.warn(`[PROXY] TorBox failed (${status}); replaying last known link`);
    return res.redirect(302, stale);
  }
  return res.status(status).json(body);
}

module.exports = proxyStreamHandler;
module.exports.playbackUrls = playbackUrls;
module.exports.playbackKey = playbackKey;
module.exports.parseEpisode = parseEpisode;
module.exports.RESOLVE_RETRY_DELAY_MS = RESOLVE_RETRY_DELAY_MS;
module.exports.linkWorks = linkWorks;
module.exports.LINK_CHECK_TIMEOUT_MS = 3000;

// Background warm-up: resolve the top stream's TorBox link while the user is
// still looking at the stream list, so pressing play redirects instantly.
// At most one warm-up per token every WARM_INTERVAL_MS, to spare TorBox's
// rate limit.
const WARM_INTERVAL_MS = 20 * 1000;
const lastWarm = new Map();

function warmPlayback(token, magnetHash) {
  const now = Date.now();
  if ((lastWarm.get(token) || 0) + WARM_INTERVAL_MS > now) return false;
  lastWarm.set(token, now);
  if (lastWarm.size > 5000) lastWarm.delete(lastWarm.keys().next().value);
  const noop = () => {};
  const res = {
    setHeader: noop,
    redirect: noop,
    status: () => ({ json: noop })
  };
  const [hash, query] = String(magnetHash).split('?');
  const ep = query ? new URLSearchParams(query).get('ep') : null;
  proxyStreamHandler({ params: { token, magnetHash: hash }, query: ep ? { ep } : {} }, res).catch(noop);
  return true;
}

module.exports.warmPlayback = warmPlayback;
