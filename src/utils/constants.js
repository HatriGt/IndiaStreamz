module.exports = {
  // Source mirror rotates domains frequently. Allow overriding via env so a dead
  // domain can be swapped without a code change/redeploy; default to the current live one.
  BASE_URL: process.env.SOURCE_BASE_URL || 'https://www.1tamilmv.pizza/',
  
  RECENT_CATALOG_ID: 'recent',
  LANGUAGES: {
    TAMIL: 'tamil',
    TELUGU: 'telugu',
    HINDI: 'hindi',
    MALAYALAM: 'malayalam',
    KANNADA: 'kannada',
    ENGLISH: 'english'
  },
  
  // Genre options offered in catalog filters (TMDB standard genres)
  CATALOG_GENRES: [
    'Action', 'Adventure', 'Animation', 'Comedy', 'Crime', 'Documentary',
    'Drama', 'Family', 'Fantasy', 'History', 'Horror', 'Music', 'Mystery',
    'Romance', 'Science Fiction', 'Thriller', 'War', 'Western'
  ],

  LANGUAGE_NAMES: {
    tamil: 'Tamil',
    telugu: 'Telugu',
    hindi: 'Hindi',
    malayalam: 'Malayalam',
    kannada: 'Kannada',
    english: 'English'
  },

  // Dropdown options for the consolidated series catalog's `language` filter.
  // 'All' (first, the default) shows every series across languages.
  CATALOG_LANGUAGE_OPTIONS: [
    'All', 'Tamil', 'Telugu', 'Hindi', 'Malayalam', 'Kannada', 'English'
  ],
  
  QUALITIES: {
    '4K': '4K',
    '2160p': '4K',
    '1080p': '1080p',
    '720p': '720p',
    '480p': '480p'
  },
  
  SCRAPE_INTERVAL: '0 */4 * * *', // Every 4 hours
  SCRAPE_STALE_AFTER_MS: 12 * 60 * 60 * 1000, // /health flags the catalog stale after 3 missed runs
  
  CACHE_DIR: process.env.CACHE_DIR || 'cache',
  CACHE_CATALOGS_DIR: `${process.env.CACHE_DIR || 'cache'}/catalogs`,
  CACHE_MOVIES_DIR: `${process.env.CACHE_DIR || 'cache'}/movies`,
  CACHE_STREAMS_DIR: `${process.env.CACHE_DIR || 'cache'}/streams`,

  // Max entries kept in each in-memory cache Map (LRU eviction beyond this)
  MEMORY_CACHE_MAX_ENTRIES: 500,

  // Stremio response cache directives (seconds)
  CATALOG_CACHE_MAX_AGE: 3600, // 1 hour
  CATALOG_STALE_REVALIDATE: 14400, // 4 hours
  CATALOG_STALE_ERROR: 86400, // 1 day
  META_CACHE_MAX_AGE: 86400, // 1 day (enriched data is stable)
  STREAM_CACHE_MAX_AGE: 300, // 5 minutes (only when no per-user TorBox URLs)
  STREAM_TORBOX_BUDGET_MS: 3500, // max wait on TorBox before answering a stream request
  MANIFEST_CACHE_MAX_AGE: 300, // 5 minutes: config changes still show up quickly
  // Stremio asks for posters under 50kb and backgrounds under 500kb. TMDB
  // w342 posters are ~35kb (w500 ~65kb); w1280 backdrops ~170kb (original
  // is often 1.5MB+).
  TMDB_POSTER_SIZE: 'w342',
  TMDB_BACKDROP_SIZE: 'w1280',
  // Per-user stream lists whose URLs are all our own proxy links don't expire
  // (they resolve on play), so clients may reuse them. Only the ✅/⏳ labels
  // and newly scraped qualities go stale meanwhile.
  STREAM_PROXY_CACHE_MAX_AGE: 1800, // 30 minutes
  STREAM_PROXY_STALE_REVALIDATE: 86400, // 1 day
  // How long the proxy reuses a resolved TorBox playback URL per user+torrent,
  // so replays and retries skip the TorBox API (and its rate limit).
  PLAYBACK_URL_TTL_MS: 60 * 60 * 1000,
  PLAYBACK_URL_MAX_ENTRIES: 1000,
  PAGE_SIZE: 100, // Stremio standard catalog page size
  
  PORT: process.env.PORT || 3005,
  
  ADDON_ID: 'com.indiastreamz.tamilmv',
  ADDON_NAME: 'IndiaStreamz',
  ADDON_DESCRIPTION: 'TamilMV movies by language and quality',
  ADDON_VERSION: '1.3.1',
  
  TORBOX_API_URL: 'https://api.torbox.app',
  TORBOX_TIMEOUT: 30000, // 30 seconds
  TORBOX_POLL_INTERVAL: 2000, // 2 seconds
  // How long the proxy waits for a non-cached torrent before giving up. Players
  // (Nuvio, Stremio) abandon the request well before minutes pass, so keep it short;
  // the torrent keeps downloading on TorBox and plays instantly on retry.
  TORBOX_PROXY_TIMEOUT: 45000,
  
  // Proxy route rate limiting
  PROXY_RATE_LIMIT_WINDOW: 60000, // 1 minute
  PROXY_RATE_LIMIT_MAX: 10, // 10 requests per window
  
  // TMDB API Configuration
  // Bun automatically loads .env files, so process.env should have it
  TMDB_API_KEY: process.env.TMDB_API_KEY || null,
  TMDB_API_URL: 'https://api.themoviedb.org/3',
  TMDB_POSTER_BASE_URL: 'https://image.tmdb.org/t/p',
  TMDB_RATE_LIMIT_DELAY: 250 // ms between requests (40 requests per 10 seconds)
};

