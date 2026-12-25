const logger = require('../utils/logger');
const constants = require('../utils/constants');
const TorboxClient = require('../integrations/torbox-client');
const tokenManager = require('../utils/token-manager');
const { decodeMagnet } = require('../utils/magnet-encoder');
const crypto = require('crypto');

// Resolved playback URLs, keyed by hashed API key + infoHash. Map keeps
// insertion order, so the first key is the oldest (simple LRU).
const playbackUrls = new Map();

function playbackKey(apiKey, infoHash) {
  const keyHash = crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 16);
  return `${keyHash}:${infoHash}`;
}

function getPlaybackUrl(key) {
  const hit = playbackUrls.get(key);
  if (!hit) return null;
  if (hit.expires <= Date.now()) {
    playbackUrls.delete(key);
    return null;
  }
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
 * Proxy stream route handler
 * Handles requests to add non-cached torrents to Torbox and redirect to streaming URL
 * Route: /stremio/:token/:encrypted/proxy/:magnetHash
 */
async function proxyStreamHandler(req, res) {
  const { token, magnetHash } = req.params;
  const startTime = Date.now();
  
  try {
    logger.info(`[PROXY] Request received: token=${token.substring(0, 8)}..., magnetHash=${magnetHash.substring(0, 16)}...`);
    
    // Validate token
    const config = tokenManager.getConfigForToken(token);
    if (!config || !config.torboxApiKey) {
      logger.warn(`[PROXY] Invalid token: ${token.substring(0, 8)}...`);
      return res.status(401).json({ error: 'Invalid token' });
    }
    
    // Decode magnet link
    let magnetLink;
    try {
      magnetLink = decodeMagnet(magnetHash);
      if (!magnetLink || !magnetLink.startsWith('magnet:')) {
        throw new Error('Invalid magnet link format');
      }
      logger.debug(`[PROXY] Decoded magnet link: ${magnetLink.substring(0, 50)}...`);
    } catch (error) {
      logger.error(`[PROXY] Failed to decode magnet: ${error.message}`);
      return res.status(400).json({ error: 'Invalid magnet hash' });
    }
    
    // Initialize Torbox client
    const torbox = new TorboxClient(config.torboxApiKey, config.torboxApiUrl || constants.TORBOX_API_URL);
    const infoHash = torbox.extractInfoHash(magnetLink);

    // Replays and retries reuse the URL resolved earlier: no TorBox API calls.
    const cacheKey = infoHash ? playbackKey(config.torboxApiKey, infoHash) : null;
    const reused = cacheKey && getPlaybackUrl(cacheKey);
    if (reused) {
      logger.debug(`[PROXY] Reusing playback URL for ${infoHash.substring(0, 8)}...`);
      return res.redirect(302, reused);
    }
    if (cacheKey) {
      // Every successful path below ends in a redirect: remember its target.
      const redirect = res.redirect.bind(res);
      res.redirect = (status, url) => {
        if (typeof url === 'string') rememberPlaybackUrl(cacheKey, url);
        return redirect(status, url);
      };
    }
    
    // Check if torrent is already in mylist (avoid duplicate adds)
    let myTorrents = null;
    let existingTorrent = null;
    
    try {
      myTorrents = await torbox.getMyTorrents();
      if (infoHash) {
        existingTorrent = myTorrents.find(t => {
          const torrentHash = (t.hash || t.info_hash || t.infoHash || '').toLowerCase();
          return torrentHash === infoHash.toLowerCase();
        });
        
        if (existingTorrent) {
          logger.debug(`[PROXY] Torrent already in mylist (hash: ${infoHash.substring(0, 8)}...)`);
          
          // Check if it has streaming URL directly in mylist response
          if (existingTorrent.hls_url || existingTorrent.stream_url) {
            const streamingUrl = existingTorrent.hls_url || existingTorrent.stream_url;
            logger.info(`[PROXY] Found existing torrent with streaming URL, redirecting: ${streamingUrl.substring(0, 50)}...`);
            const duration = Date.now() - startTime;
            logger.info(`[PROXY] Request completed in ${duration}ms (cached, from mylist)`);
            return res.redirect(302, streamingUrl);
          }
          
          // Get streaming URL using torrent_id (for cached torrents, this should work immediately)
          const torrentId = existingTorrent.torrent_id || existingTorrent.id;
          if (torrentId) {
            logger.debug(`[PROXY] Getting streaming URL for existing torrent_id: ${torrentId}`);
            const streamingUrl = await torbox.getStreamingUrl(torrentId);
            if (streamingUrl) {
              logger.info(`[PROXY] Got streaming URL for existing torrent, redirecting: ${streamingUrl.substring(0, 50)}...`);
              const duration = Date.now() - startTime;
              logger.info(`[PROXY] Request completed in ${duration}ms (cached, from getStreamingUrl)`);
              return res.redirect(302, streamingUrl);
            }
          }
          
          // If torrent exists but no URL, it might still be processing
          logger.debug(`[PROXY] Torrent in mylist but no streaming URL yet, will add to trigger processing`);
        }
      }
    } catch (error) {
      logger.debug(`[PROXY] Failed to check mylist, will add torrent: ${error.message}`);
    }
    
    // Torrent not in mylist or couldn't get URL - add it
    logger.debug(`[PROXY] Adding magnet to Torbox: ${magnetLink.substring(0, 50)}...`);
    const addResult = await torbox.addMagnet(magnetLink);
    
    if (!addResult) {
      logger.error(`[PROXY] Failed to add magnet to Torbox`);
      return res.status(500).json({ error: 'Failed to add torrent to Torbox' });
    }
    
    // Extract torrent_id from response
    const torrentId = addResult.data?.torrent_id || addResult.data?.id || addResult.data?.hash || 
                      addResult.torrent_id || addResult.id || addResult.hash;
    
    if (!torrentId) {
      logger.error(`[PROXY] No torrent ID in add response:`, addResult);
      return res.status(500).json({ error: 'Failed to get torrent ID from Torbox' });
    }
    
    logger.debug(`[PROXY] Extracted torrent_id: ${torrentId}`);
    
    // Check if it's already cached (from addMagnet response detail)
    const isCached = addResult.detail && (
      addResult.detail.includes('Found Cached Torrent') || 
      addResult.detail.includes('Cached Torrent') ||
      addResult.detail.includes('Using Cached')
    );
    
    if (isCached) {
      // Cached torrents are ready immediately - get URL right away
      logger.debug(`[PROXY] Torrent ${torrentId} is cached, getting streaming URL immediately`);
      
      // Try to get URL from addResult first (sometimes it's already there)
      if (addResult.data?.url || addResult.data?.stream_url || addResult.data?.hls_url || 
          addResult.url || addResult.stream_url || addResult.hls_url) {
        const url = addResult.data?.url || addResult.data?.stream_url || addResult.data?.hls_url || 
                   addResult.url || addResult.stream_url || addResult.hls_url;
        logger.info(`[PROXY] Got streaming URL from addMagnet response, redirecting: ${url.substring(0, 50)}...`);
        const duration = Date.now() - startTime;
        logger.info(`[PROXY] Request completed in ${duration}ms (cached)`);
        return res.redirect(302, url);
      }
      
      // For cached torrents, getStreamingUrl uses createstream (which works
      // immediately for cached torrents) with its own requestdl fallbacks, so
      // no extra mylist re-fetch or direct createstream call is needed here.
      const streamingUrl = await torbox.getStreamingUrl(torrentId);
      if (streamingUrl) {
        logger.info(`[PROXY] Got streaming URL for cached torrent, redirecting: ${streamingUrl.substring(0, 50)}...`);
        const duration = Date.now() - startTime;
        logger.info(`[PROXY] Request completed in ${duration}ms (cached)`);
        return res.redirect(302, streamingUrl);
      }

      logger.warn(`[PROXY] Cached torrent but couldn't get streaming URL`);
      return res.status(500).json({ error: 'Failed to get streaming URL for cached torrent' });
    }
    
    // Not cached - wait for it to be ready (max TORBOX_PROXY_TIMEOUT)
    logger.debug(`[PROXY] Torrent ${torrentId} is not cached, waiting for it to be ready (max ${constants.TORBOX_PROXY_TIMEOUT / 1000}s)`);
    const streamingUrl = await torbox.waitForReady(torrentId, constants.TORBOX_PROXY_TIMEOUT);
    
    if (streamingUrl) {
      logger.info(`[PROXY] Torrent ${torrentId} is ready, redirecting: ${streamingUrl.substring(0, 50)}...`);
      const duration = Date.now() - startTime;
      logger.info(`[PROXY] Request completed in ${duration}ms (non-cached)`);
      return res.redirect(302, streamingUrl);
    } else {
      // Timeout or torrent failed - check status one more time
      logger.warn(`[PROXY] Timeout waiting for torrent ${torrentId}, checking status one more time...`);
      
      // Try to get streaming URL one more time (might be ready now)
      const finalUrl = await torbox.getStreamingUrl(torrentId);
      if (finalUrl) {
        logger.info(`[PROXY] Torrent ${torrentId} became ready after timeout check, redirecting: ${finalUrl.substring(0, 50)}...`);
        const duration = Date.now() - startTime;
        logger.info(`[PROXY] Request completed in ${duration}ms (non-cached, retry)`);
        return res.redirect(302, finalUrl);
      }
      
      logger.warn(`[PROXY] Timeout waiting for torrent ${torrentId} to be ready`);
      const duration = Date.now() - startTime;
      res.setHeader('Retry-After', '60');
      return res.status(503).json({
        error: 'Torrent downloading',
        message: 'Added to TorBox and still downloading. Try playing again in a minute.',
        duration: `${Math.round(duration / 1000)}s`
      });
    }
  } catch (error) {
    logger.error(`[PROXY] Error processing proxy request:`, error);
    const duration = Date.now() - startTime;
    
    // Handle specific error types
    if (error.message && error.message.includes('timeout')) {
      return res.status(408).json({ 
        error: 'Request timeout',
        message: error.message,
        duration: `${Math.round(duration / 1000)}s`
      });
    }
    
    return res.status(500).json({ 
      error: 'Internal server error',
      message: error.message,
      duration: `${Math.round(duration / 1000)}s`
    });
  }
}

module.exports = proxyStreamHandler;
module.exports.playbackUrls = playbackUrls;
