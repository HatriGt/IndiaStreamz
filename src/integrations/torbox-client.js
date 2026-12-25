const axios = require('axios');
const http = require('http');
const https = require('https');
const FormData = require('form-data');
const logger = require('../utils/logger');
const constants = require('../utils/constants');

// Shared keep-alive agents so repeated TorBox calls reuse TCP/TLS connections
// instead of paying a fresh handshake (~100-300ms) every request.
const keepAliveHttpAgent = new http.Agent({ keepAlive: true });
const keepAliveHttpsAgent = new https.Agent({ keepAlive: true });

/**
 * Torbox API Client
 * Handles interaction with Torbox API to convert magnet links to streaming URLs
 */
class TorboxClient {
  constructor(apiKey, apiUrl) {
    // Clean API key: trim whitespace and remove control characters
    this.apiKey = (apiKey || '').trim().replace(/[\r\n\t]/g, '');
    this.apiUrl = apiUrl || constants.TORBOX_API_URL;
    // Base URL should be just /v1 (not /v1/api) since endpoints already include /api/
    this.baseUrl = `${this.apiUrl}/v1`;
    
    if (!this.apiKey) {
      throw new Error('Torbox API key is required');
    }
    
    // Create axios instance with default config
    this.client = axios.create({
      baseURL: this.baseUrl,
      timeout: 10000, // 10 seconds for individual requests
      httpAgent: keepAliveHttpAgent,
      httpsAgent: keepAliveHttpsAgent,
      headers: {
        'Authorization': `Bearer ${this.apiKey}`
        // Note: Don't set Content-Type for multipart/form-data - axios will set it with boundary
      }
    });

    // TorBox answers bursts with 429. Retry once after the delay it asks for
    // (capped, so a stream request never stalls for long).
    this.client.interceptors.response.use(null, async (error) => {
      const config = error.config;
      if (error.response?.status === 429 && config && !config.__retried429) {
        config.__retried429 = true;
        const delayMs = TorboxClient.retryDelayMs(error.response.headers?.['retry-after']);
        logger.warn(`Torbox: rate limited (429), retrying in ${delayMs}ms`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return this.client.request(config);
      }
      return Promise.reject(error);
    });
  }

  static MAX_429_RETRY_MS = 3000;

  static retryDelayMs(retryAfter) {
    const seconds = parseFloat(retryAfter);
    const ms = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000;
    return Math.min(ms, TorboxClient.MAX_429_RETRY_MS);
  }

  /**
   * Does a file name belong to season `season`, episode `episode`?
   * Matches S01E02, S1.E2, 1x02, "Ep 02", "Episode 2", "E02".
   */
  static matchesEpisode(name, season, episode) {
    const text = String(name || '').toLowerCase();
    const s = Number(season);
    const e = Number(episode);
    const se = new RegExp(`s0*${s}[ ._-]*e(?:p)?0*${e}(?!\\d)`);
    const x = new RegExp(`(?:^|[^\\d])0*${s}x0*${e}(?!\\d)`);
    const epOnly = new RegExp(`(?:^|[^a-z])(?:e|ep|episode)[ ._-]*0*${e}(?!\\d)`);
    if (se.test(text) || x.test(text)) return true;
    // "Episode 2" without a season tag: only trust it when no other season is named
    const otherSeason = /s0*(\d+)[ ._-]*e/.exec(text);
    if (otherSeason && Number(otherSeason[1]) !== s) return false;
    return epOnly.test(text);
  }

  /**
   * Pick the video file to play: for an episode request, the file of that
   * episode (season packs hold many); otherwise the largest video, so playback
   * never lands on a sample, .nfo or subtitle file.
   * @param {object} torrent - TorBox torrent with `files`
   * @param {{season:number, episode:number}|null} episode
   * @returns {number|null} TorBox file id
   */
  static pickVideoFileId(torrent, episode = null) {
    const files = Array.isArray(torrent?.files) ? torrent.files : [];
    const nameOf = (f) => f.short_name || f.name || '';
    const videos = files.filter((f) => /\.(mkv|mp4|avi|m4v|webm|mov|ts)$/i.test(nameOf(f)));
    let pool = videos.length > 0 ? videos : files;
    if (episode && pool.length > 1) {
      const matching = pool.filter((f) => TorboxClient.matchesEpisode(nameOf(f), episode.season, episode.episode));
      if (matching.length > 0) pool = matching;
    }
    if (pool.length === 0) return null;
    const best = pool.reduce((a, b) => ((b.size || 0) > (a.size || 0) ? b : a));
    return best.id ?? null;
  }

  /**
   * Subtitle files shipped inside a torrent (.srt/.ass/.ssa/.vtt/.sub).
   */
  static subtitleFiles(torrent) {
    const files = Array.isArray(torrent?.files) ? torrent.files : [];
    return files.filter((f) => /\.(srt|ass|ssa|vtt|sub)$/i.test(f.short_name || f.name || ''));
  }

  /**
   * Direct download link for one file of a torrent: the original file, with
   * every audio and subtitle track intact (unlike the HLS transcode).
   * @returns {Promise<string|null>}
   */
  async getDownloadUrl(torrentId, fileId) {
    try {
      const params = { token: this.apiKey, torrent_id: torrentId, zip_link: false, redirect: false };
      if (fileId !== null && fileId !== undefined) params.file_id = fileId;
      const response = await this.client.get('/api/torrents/requestdl', { params });
      const data = response.data?.data;
      if (typeof data === 'string' && data.startsWith('http')) return data;
      if (data && typeof data.url === 'string') return data.url;
      return null;
    } catch (error) {
      logger.debug(`Torbox: requestdl failed:`, error.response?.data || error.message);
      return null;
    }
  }

  /**
   * One torrent from the user's list, with its file list.
   */
  async getTorrent(torrentId) {
    try {
      const response = await this.client.get('/api/torrents/mylist', {
        params: { id: torrentId, bypass_cache: true }
      });
      const data = response.data?.data;
      return Array.isArray(data) ? data[0] || null : data || null;
    } catch (error) {
      logger.debug(`Torbox: get torrent ${torrentId} failed:`, error.response?.data || error.message);
      return null;
    }
  }

  /**
   * Direct-file URL for a torrent: picks the main video file and asks
   * requestdl for it.
   */
  async getDirectFileUrl(torrentOrId, episode = null) {
    const { torrentId, fileId } = await this.resolveFile(torrentOrId, episode);
    return this.getDownloadUrl(torrentId, fileId);
  }

  /**
   * Torrent id + the file id to play (see pickVideoFileId). Fetches the file
   * list when the torrent object doesn't carry one.
   */
  async resolveFile(torrentOrId, episode = null) {
    let torrent = typeof torrentOrId === 'object' && torrentOrId ? torrentOrId : null;
    const torrentId = torrent ? (torrent.torrent_id || torrent.id) : torrentOrId;
    if (!torrent || !Array.isArray(torrent.files) || torrent.files.length === 0) {
      torrent = (await this.getTorrent(torrentId)) || torrent;
    }
    return { torrentId, fileId: TorboxClient.pickVideoFileId(torrent, episode) };
  }

  /**
   * HLS stream for the chosen file of a torrent.
   */
  async getHlsUrl(torrentOrId, episode = null) {
    const { torrentId, fileId } = await this.resolveFile(torrentOrId, episode);
    return this.getStreamingUrl(torrentId, fileId ?? 0);
  }

  /**
   * Process-wide TTL cache for infrastructure cache-status lookups, keyed by
   * lowercase infoHash. TorBox itself caches checkcached for ~1h, so mirroring
   * that here means repeated Stremio stream requests avoid the network entirely.
   * Shared across client instances (static) since cache status is per-torrent,
   * not per-user.
   */
  static _infraCache = new Map(); // hash -> { cached: boolean, expires: number }
  static INFRA_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour, matches TorBox server-side cache

  static _getCachedInfra(hash) {
    const entry = TorboxClient._infraCache.get(hash);
    if (entry && entry.expires > Date.now()) {
      return entry.cached;
    }
    if (entry) {
      TorboxClient._infraCache.delete(hash); // expired
    }
    return undefined;
  }

  static _setCachedInfra(hash, cached) {
    TorboxClient._infraCache.set(hash, {
      cached,
      expires: Date.now() + TorboxClient.INFRA_CACHE_TTL_MS
    });
  }

  /**
   * Batch-check infrastructure cache status for many magnets in a SINGLE request.
   * Replaces N individual checkcached calls with one comma-separated GET
   * (TorBox handles ~100 hashes/call in <1s). Results are memoized in the
   * process-wide TTL cache so subsequent requests skip the network.
   *
   * @param {string[]} magnetLinks
   * @returns {Promise<Map<string, boolean>>} lowercase infoHash -> cached bool
   */
  async checkCachedBatch(magnetLinks) {
    const result = new Map();
    const hashesToFetch = [];

    for (const magnet of magnetLinks) {
      const hash = this.extractInfoHash(magnet);
      if (!hash) continue;
      const cached = TorboxClient._getCachedInfra(hash);
      if (cached !== undefined) {
        result.set(hash, cached); // TTL cache hit
      } else if (!hashesToFetch.includes(hash)) {
        hashesToFetch.push(hash);
      }
    }

    if (hashesToFetch.length === 0) {
      return result;
    }

    // Seed every to-fetch hash as false; flip to true for any TorBox reports.
    for (const hash of hashesToFetch) {
      result.set(hash, false);
    }

    try {
      // format=list is the most performant per TorBox docs. Response:
      // { success, data: [ { hash, name, size }, ... ] } — presence => cached.
      const response = await this.client.get('/api/torrents/checkcached', {
        params: { hash: hashesToFetch.join(','), format: 'list' }
      });

      const data = response.data?.data;
      const cachedHashes = new Set();
      if (Array.isArray(data)) {
        for (const item of data) {
          const h = (item?.hash || '').toLowerCase();
          if (h) cachedHashes.add(h);
        }
      } else if (data && typeof data === 'object') {
        // Defensive: handle format=object shape too ({ [hash]: {...} })
        for (const key of Object.keys(data)) {
          if (data[key]) cachedHashes.add(key.toLowerCase());
        }
      }

      for (const hash of hashesToFetch) {
        const isCached = cachedHashes.has(hash);
        result.set(hash, isCached);
        TorboxClient._setCachedInfra(hash, isCached);
      }
    } catch (error) {
      logger.debug(`Torbox: batch checkcached failed, treating as not-cached: ${error.response?.data ? JSON.stringify(error.response.data) : error.message}`);
      // Leave seeded `false` values; do NOT poison the TTL cache on error.
    }

    return result;
  }

  /**
   * Add magnet link to Torbox
   * @param {string} magnetLink - Magnet link to add
   * @returns {Promise<Object|null>} - Returns torrent info or null on failure
   */
  async addMagnet(magnetLink) {
    try {
      // Torbox API expects multipart/form-data, not JSON
      const formData = new FormData();
      formData.append('magnet', magnetLink);
      
      try {
        // Try the correct API path structure with multipart/form-data
        const response = await this.client.post('/api/torrents/createtorrent', formData, {
          headers: formData.getHeaders()
        });
        logger.debug(`Torbox: Added magnet, response:`, response.data);
        // Adding a torrent changes mylist; drop the cached list so the next
        // getMyTorrents() (e.g. proxy route locating the new torrent) is fresh.
        TorboxClient._mylistCache.delete(this.apiKey);
        return response.data;
      } catch (err) {
        logger.debug(`Torbox: createtorrent failed, trying asynccreatetorrent:`, err.response?.data || err.message);
        
        // Try async endpoint
        try {
          const asyncFormData = new FormData();
          asyncFormData.append('magnet', magnetLink);
          const response = await this.client.post('/api/torrents/asynccreatetorrent', asyncFormData, {
            headers: asyncFormData.getHeaders()
          });
          logger.debug(`Torbox: Added magnet (async), response:`, response.data);
          TorboxClient._mylistCache.delete(this.apiKey);
          return response.data;
        } catch (asyncErr) {
          logger.error(`Torbox: Both endpoints failed. createtorrent:`, err.response?.data || err.message);
          logger.error(`Torbox: asynccreatetorrent:`, asyncErr.response?.data || asyncErr.message);
          return null;
        }
      }
    } catch (error) {
      logger.error(`Torbox: Error adding magnet:`, error.response?.data || error.message);
      return null;
    }
  }

  /**
   * Extract infoHash from magnet link
   * @param {string} magnetLink - Magnet link
   * @returns {string|null} - InfoHash or null
   */
  extractInfoHash(magnetLink) {
    if (!magnetLink) return null;
    const match = magnetLink.match(/btih:([a-f0-9]{40})/i);
    return match ? match[1].toLowerCase() : null;
  }

  /**
   * Get all torrents from mylist, with a short per-API-key TTL cache so a
   * stream-list request and the play request that follows it seconds later
   * share a single network fetch. Keyed by API key since each user's list
   * differs. TTL is short (~10s) so newly-added torrents surface quickly.
   * @returns {Promise<Array>} - Returns array of torrents
   */
  static _mylistCache = new Map(); // apiKey -> { torrents, expires }
  static MYLIST_CACHE_TTL_MS = 10 * 1000;

  async getMyTorrents() {
    const cached = TorboxClient._mylistCache.get(this.apiKey);
    if (cached && cached.expires > Date.now()) {
      return cached.torrents;
    }
    try {
      const response = await this.client.get('/api/torrents/mylist');
      const torrents = response.data?.data || response.data?.torrents || response.data || [];
      const list = Array.isArray(torrents) ? torrents : [];
      TorboxClient._mylistCache.set(this.apiKey, {
        torrents: list,
        expires: Date.now() + TorboxClient.MYLIST_CACHE_TTL_MS
      });
      return list;
    } catch (error) {
      logger.error(`Torbox: Error getting my torrents:`, error.response?.data || error.message);
      return [];
    }
  }

  /**
   * Check if torrent is cached in Torbox infrastructure (not just in user's account)
   * Uses the checkcached API endpoint
   * @param {string} magnetLink - Magnet link to check
   * @returns {Promise<{cached: boolean, hash: string}|null>} - Returns cache status or null on failure
   */
  async checkCachedInInfrastructure(magnetLink) {
    try {
      // Extract infoHash from magnet link
      const infoHash = this.extractInfoHash(magnetLink);
      if (!infoHash) {
        logger.debug(`Torbox: Could not extract infoHash from magnet link`);
        return null;
      }

      // Call checkcached endpoint
      const response = await this.client.get('/api/torrents/checkcached', {
        params: {
          hash: infoHash
        }
      });

      // Handle response format: { success: true, data: { [hash]: {...} } }
      // If torrent is cached, data object contains the hash as a key
      // If not cached, data object is empty {}
      let isCached = false;
      const responseData = response.data;
      const infoHashLower = infoHash.toLowerCase();
      
      // Check if response.data.data exists and contains the hash as a key
      if (responseData?.data && typeof responseData.data === 'object') {
        // Check if the hash exists as a key in the data object (case-insensitive)
        const dataKeys = Object.keys(responseData.data);
        isCached = dataKeys.length > 0 && dataKeys.some(key => key.toLowerCase() === infoHashLower);
      }
      
      // Fallback: Check for other possible response formats
      if (!isCached) {
        if (typeof responseData === 'boolean') {
          isCached = responseData === true;
        } else if (responseData?.cached !== undefined) {
          isCached = responseData.cached === true || responseData.cached === 1;
        } else if (responseData?.data?.cached !== undefined) {
          isCached = responseData.data.cached === true || responseData.data.cached === 1;
        }
      }
      
      if (isCached) {
        logger.debug(`Torbox: Torrent is cached in infrastructure (hash: ${infoHash.substring(0, 8)}...)`);
      } else {
        logger.debug(`Torbox: Torrent is NOT cached in infrastructure (hash: ${infoHash.substring(0, 8)}...), response:`, JSON.stringify(responseData));
      }

      return {
        cached: isCached,
        hash: infoHash
      };
    } catch (error) {
      // If endpoint doesn't exist or returns error, log and return null
      logger.debug(`Torbox: Error checking infrastructure cache:`, error.response?.data || error.message);
      return null;
    }
  }

  /**
   * Check if magnet is already cached in Torbox
   * First checks infrastructure cache, then checks mylist
   * According to Torbox API docs: GET /api/torrents/mylist returns is_cached field for each torrent
   * @param {string} magnetLink - Magnet link to check
   * @param {Array} torrentList - Optional: pre-fetched torrent list to avoid multiple API calls
   * @returns {Promise<Object|null>} - Returns cache status with torrent info or null on failure
   */
  async checkCached(magnetLink, torrentList = null) {
    try {
      // Extract infoHash from magnet link
      const infoHash = this.extractInfoHash(magnetLink);
      if (!infoHash) {
        logger.debug(`Torbox: Could not extract infoHash from magnet link`);
        return null;
      }

      // FIRST: Check if cached in infrastructure (without adding to account)
      const infrastructureCache = await this.checkCachedInInfrastructure(magnetLink);
      if (infrastructureCache && infrastructureCache.cached) {
        logger.debug(`Torbox: Torrent is cached in infrastructure (hash: ${infoHash.substring(0, 8)}...)`);
        // Check if it's also in mylist (to get torrent_id for streaming URL)
        let torrents = torrentList;
        if (!torrents) {
          torrents = await this.getMyTorrents();
        }
        
        const torrent = torrents.find(t => {
          const torrentHash = (t.hash || t.info_hash || t.infoHash || '').toLowerCase();
          return torrentHash === infoHash;
        });

        return {
          cached: true, // Cached in infrastructure
          data: torrent ? {
            torrent_id: torrent.torrent_id || torrent.id,
            hash: torrent.hash || torrent.info_hash || torrent.infoHash || infoHash,
            is_cached: torrent.is_cached,
            cached: torrent.cached,
            status: torrent.status || torrent.state,
            hls_url: torrent.hls_url,
            stream_url: torrent.stream_url
          } : {
            hash: infoHash,
            is_cached: true,
            cached: true
          },
          detail: 'Found cached torrent in infrastructure'
        };
      }

      // SECOND: Check if in mylist (even if not cached in infrastructure)
      let torrents = torrentList;
      if (!torrents) {
        torrents = await this.getMyTorrents();
      }
      
      const torrent = torrents.find(t => {
        const torrentHash = (t.hash || t.info_hash || t.infoHash || '').toLowerCase();
        return torrentHash === infoHash;
      });

      if (torrent) {
        // Check is_cached field directly (from API docs)
        const hasStreamUrl = !!(torrent.hls_url || torrent.stream_url);
        const status = (torrent.status || torrent.state || '').toLowerCase();
        const isCompleted = status === 'completed' || status === 'ready' || status === 'cached' || status === 'downloaded';
        
        const isCached = torrent.is_cached === true || 
                        torrent.is_cached === 1 || 
                        torrent.cached === true ||
                        torrent.cached === 1 ||
                        (hasStreamUrl && isCompleted);
        
        if (isCached) {
          logger.debug(`Torbox: Found CACHED torrent in mylist (hash: ${infoHash.substring(0, 8)}...), is_cached: ${torrent.is_cached}, hasStreamUrl: ${hasStreamUrl}, status: ${status}`);
        } else {
          logger.debug(`Torbox: Found torrent in mylist (hash: ${infoHash.substring(0, 8)}...), is_cached: ${torrent.is_cached}, hasStreamUrl: ${hasStreamUrl}, status: ${status}`);
        }
        
        return {
          cached: isCached,
          data: {
            torrent_id: torrent.torrent_id || torrent.id,
            hash: torrent.hash || torrent.info_hash || torrent.infoHash,
            is_cached: torrent.is_cached,
            cached: torrent.cached,
            status: torrent.status || torrent.state,
            hls_url: torrent.hls_url,
            stream_url: torrent.stream_url
          },
          detail: isCached ? 'Found cached torrent in mylist' : 'Torrent found but not cached'
        };
      }
      
      logger.debug(`Torbox: Torrent not found in mylist and not cached in infrastructure (hash: ${infoHash.substring(0, 8)}...)`);
      return {
        cached: false,
        data: {
          hash: infoHash
        },
        detail: 'Torrent not found in mylist and not cached in infrastructure'
      };
    } catch (error) {
      logger.error(`Torbox: Error checking cache:`, error.response?.data || error.message);
      return null;
    }
  }

  /**
   * Get streaming URL for a torrent
   * @param {string} torrentId - Torrent ID from Torbox
   * @param {number} fileIndex - File index (default: 0)
   * @returns {Promise<string|null>} - Returns streaming URL or null on failure
   */
  async getStreamingUrl(torrentId, fileIndex = 0) {
    try {
      // Ensure torrentId is a number
      const numericTorrentId = typeof torrentId === 'string' ? parseInt(torrentId, 10) : torrentId;
      const numericFileIndex = typeof fileIndex === 'string' ? parseInt(fileIndex, 10) : fileIndex;
      
      // PRIMARY METHOD: Use createstream endpoint (this is what works for cached torrents)
      // According to Torbox API docs: /v1/api/stream/createstream
      // Method: GET with query parameters
      try {
        logger.debug(`Torbox: Requesting streaming URL for torrent_id: ${numericTorrentId}, file_index: ${numericFileIndex}`);
        const streamResponse = await this.client.get('/api/stream/createstream', {
          params: {
            id: numericTorrentId,  // Required parameter (not torrent_id!)
            file_id: numericFileIndex,
            type: 'torrent'
          }
        });
        
        logger.debug(`Torbox: createstream response:`, streamResponse.data);
        
        // Response is a JSON object with structure:
        // { success: true, data: { hls_url: 'https://...', ... } }
        if (streamResponse.data && streamResponse.data.data) {
          const hlsUrl = streamResponse.data.data.hls_url;
          if (hlsUrl && typeof hlsUrl === 'string') {
            logger.debug(`Torbox: Got HLS URL from createstream: ${hlsUrl}`);
            return hlsUrl;
          }
          
          // Also check for other URL fields
          const streamUrl = streamResponse.data.data.url || 
                          streamResponse.data.data.stream_url ||
                          streamResponse.data.data.streaming_url;
          if (streamUrl && typeof streamUrl === 'string') {
            logger.debug(`Torbox: Got streaming URL from createstream (alternative field): ${streamUrl}`);
            return streamUrl;
          }
        }
        
        // Fallback: if response is a string (direct URL)
        if (streamResponse.data && typeof streamResponse.data === 'string') {
          logger.debug(`Torbox: Got streaming URL from createstream (direct string): ${streamResponse.data}`);
          return streamResponse.data;
        }
      } catch (error) {
        logger.debug(`Torbox: createstream failed:`, error.response?.data || error.message);
      }

      // FALLBACK: Try requestdl endpoint (only if createstream fails)
      // Note: requestdl POST may not be supported, but we try as fallback
      try {
        const formData = new FormData();
        formData.append('torrent_id', numericTorrentId);
        if (numericFileIndex !== undefined && numericFileIndex !== null) {
          formData.append('file_index', numericFileIndex);
        }
        
        logger.debug(`Torbox: Trying requestdl for torrent_id: ${numericTorrentId}, file_index: ${numericFileIndex}`);
        const response = await this.client.post('/api/torrents/requestdl', formData, {
          headers: formData.getHeaders()
        });
        
        logger.debug(`Torbox: requestdl response:`, JSON.stringify(response.data, null, 2));
        
        if (response.data && response.data.url) {
          logger.debug(`Torbox: Got streaming URL from requestdl: ${response.data.url}`);
          return response.data.url;
        }
        
        // Also try with data.url nested
        if (response.data && response.data.data && response.data.data.url) {
          logger.debug(`Torbox: Got streaming URL from requestdl (nested): ${response.data.data.url}`);
          return response.data.data.url;
        }
        
        // Try data.stream_url
        if (response.data && response.data.stream_url) {
          logger.debug(`Torbox: Got streaming URL from requestdl (stream_url): ${response.data.stream_url}`);
          return response.data.stream_url;
        }
      } catch (error) {
        logger.debug(`Torbox: requestdl POST failed (expected for some endpoints):`, error.response?.data || error.message);
      }

      // FALLBACK 2: Try GET with query params
      try {
        const response = await this.client.get('/api/torrents/requestdl', {
          params: {
            torrent_id: torrentId,
            file_index: fileIndex
          }
        });
        
        if (response.data && response.data.url) {
          logger.debug(`Torbox: Got streaming URL from requestdl (GET): ${response.data.url}`);
          return response.data.url;
        }
      } catch (error) {
        logger.debug(`Torbox: GET requestdl also failed:`, error.response?.data || error.message);
      }

      return null;
    } catch (error) {
      logger.error(`Torbox: Error getting streaming URL:`, error.response?.data || error.message);
      return null;
    }
  }

  /**
   * Wait for torrent to be ready (downloaded/cached)
   * @param {string} torrentId - Torrent ID from Torbox
   * @param {number} maxWaitTime - Maximum time to wait in ms (default: 30s, use TORBOX_PROXY_TIMEOUT for proxy route)
   * @returns {Promise<string|null>} - Returns streaming URL when ready, or null on timeout/failure
   */
  async waitForReady(torrentId, maxWaitTime = constants.TORBOX_TIMEOUT, resolveUrl = null) {
    const startTime = Date.now();
    const pollInterval = constants.TORBOX_POLL_INTERVAL;

    while (Date.now() - startTime < maxWaitTime) {
      try {
        // Check torrent status via mylist (correct path with /api/)
        // Note: mylist returns all torrents, so we filter by torrent_id
        const response = await this.client.get('/api/torrents/mylist');

        const torrents = response.data?.torrents || response.data?.data || response.data || [];
        const torrentList = Array.isArray(torrents) ? torrents : [];
        const torrent = torrentList.find(t => 
          t.id == torrentId || 
          t.torrent_id == torrentId || 
          String(t.id) === String(torrentId) ||
          String(t.torrent_id) === String(torrentId)
        );

        if (torrent) {
          const status = torrent.status || torrent.state;
          
          // Check if completed/ready
          if (status === 'completed' || status === 'ready' || status === 'downloaded') {
            logger.debug(`Torbox: Torrent ${torrentId} is ready, getting streaming URL`);
            return resolveUrl ? await resolveUrl(torrent) : await this.getStreamingUrl(torrentId);
          }
          
          // Check if failed
          if (status === 'failed' || status === 'error') {
            logger.warn(`Torbox: Torrent ${torrentId} failed with status: ${status}`);
            return null;
          }
        }

        // Wait before next poll
        await new Promise(resolve => setTimeout(resolve, pollInterval));
      } catch (error) {
        logger.error(`Torbox: Error checking status:`, error.response?.data || error.message);
        // Continue polling despite errors
        await new Promise(resolve => setTimeout(resolve, pollInterval));
      }
    }

    logger.warn(`Torbox: Timeout waiting for torrent ${torrentId} to be ready`);
    return null;
  }

  /**
   * Convert magnet link to streaming URL (complete flow)
   * @param {string} magnetLink - Magnet link to convert
   * @param {Array} torrentList - Optional: pre-fetched torrent list to check for cached torrents
   * @returns {Promise<{streamingUrl: string|null, isCached: boolean}>} - Returns streaming URL and cache status
   */
  async convertMagnetToStreamingUrl(magnetLink, torrentList = null) {
    try {
      // First, check if torrent is already in mylist and has streaming URLs
      const infoHash = this.extractInfoHash(magnetLink);
      if (infoHash) {
        let torrents = torrentList;
        if (!torrents) {
          torrents = await this.getMyTorrents();
        }
        
        const torrent = torrents.find(t => {
          const torrentHash = (t.hash || t.info_hash || t.infoHash || '').toLowerCase();
          return torrentHash === infoHash;
        });

        if (torrent) {
          // Torrent is in mylist - check if it has streaming URLs
          if (torrent.hls_url || torrent.stream_url) {
            // Has streaming URLs - use them directly!
            const streamingUrl = torrent.hls_url || torrent.stream_url;
            const isCached = torrent.is_cached === true || torrent.is_cached === 1 || torrent.cached === true;
            
            logger.debug(`Torbox: Found torrent in mylist with streaming URL (hash: ${infoHash.substring(0, 8)}...), using: ${streamingUrl.substring(0, 50)}...`);
            return { streamingUrl, isCached: isCached || true }; // Mark as cached if it has streaming URL
          }
          
          // Torrent is in mylist but no streaming URL - try to get it using torrent_id
          const torrentId = torrent.torrent_id || torrent.id;
          if (torrentId) {
            logger.debug(`Torbox: Found torrent in mylist (hash: ${infoHash.substring(0, 8)}...), getting streaming URL for torrent_id: ${torrentId}`);
            const streamingUrl = await this.getStreamingUrl(torrentId);
            if (streamingUrl) {
              const isCached = torrent.is_cached === true || torrent.is_cached === 1 || torrent.cached === true;
              return { streamingUrl, isCached: isCached || true };
            }
          }
        }
      }

      // Not found in mylist or couldn't get URL from mylist - try adding magnet
      const addResult = await this.addMagnet(magnetLink);
      if (!addResult) {
        logger.error(`Torbox: Failed to add magnet`);
        return { streamingUrl: null, isCached: false };
      }

      // Extract torrent_id from data object (Torbox API returns it nested)
      const torrentId = addResult.data?.torrent_id || addResult.data?.id || addResult.data?.hash || 
                        addResult.torrent_id || addResult.id || addResult.hash;
      if (!torrentId) {
        logger.error(`Torbox: No torrent ID in add response:`, addResult);
        return { streamingUrl: null, isCached: false };
      }

      logger.debug(`Torbox: Extracted torrent_id: ${torrentId}`);

      // Check if it's already cached (from addMagnet response detail)
      const isCached = addResult.detail && (
        addResult.detail.includes('Found Cached Torrent') || 
        addResult.detail.includes('Cached Torrent') ||
        addResult.detail.includes('Using Cached')
      );

      if (isCached) {
        // Cached torrents are ready immediately - get URL right away
        logger.debug(`Torbox: Torrent ${torrentId} is cached, getting streaming URL immediately`);
        
        // Try to get URL from addResult first (sometimes it's already there)
        if (addResult.data?.url || addResult.data?.stream_url || addResult.url || addResult.stream_url) {
          const url = addResult.data?.url || addResult.data?.stream_url || addResult.url || addResult.stream_url;
          logger.debug(`Torbox: Got streaming URL from addMagnet response:`, url);
          return { streamingUrl: url, isCached: true };
        }
        
        // Otherwise, call getStreamingUrl
        const streamingUrl = await this.getStreamingUrl(torrentId);
        if (streamingUrl) {
          return { streamingUrl, isCached: true };
        }
        
        return { streamingUrl: null, isCached: true };
      }

      // Not cached - wait for it to be ready
      logger.debug(`Torbox: Torrent ${torrentId} is not cached, waiting for it to be ready`);
      const streamingUrl = await this.waitForReady(torrentId);
      return { streamingUrl, isCached: false };
    } catch (error) {
      logger.error(`Torbox: Error converting magnet to streaming URL:`, error.message);
      return { streamingUrl: null, isCached: false };
    }
  }
}

module.exports = TorboxClient;

