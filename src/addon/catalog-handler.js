const fileCache = require('../cache/file-cache');
const logger = require('../utils/logger');
const constants = require('../utils/constants');
const { withSizedImages } = require('../utils/image-size');

/**
 * Build the consolidated series list across all languages, deduped by id.
 *
 * Filtering precedence:
 *   1. An explicit `language` dropdown value (not 'All') always wins — the user
 *      is deliberately overriding, so show exactly that language.
 *   2. Otherwise, if the token was configured with a subset of series languages
 *      (`extra.configuredSeriesLanguages`), the single Series row defaults to an
 *      any-match over those languages.
 *   3. Otherwise ('All'/absent + no config) show every series.
 *
 * @param {object} extra - request extra props. May include `language` (dropdown)
 *   and `configuredSeriesLanguages` (lowercase ids from the token config).
 * @returns {Promise<Array>} series catalog items
 */
// Merged series list, rebuilt only when a language catalog array changes
// (getCatalog returns the same instance until its file is rewritten).
let seriesMemo = { catalogs: [], series: [] };

async function getAllSeries() {
  const catalogs = await Promise.all(
    Object.values(constants.LANGUAGES).map((language) => fileCache.getCatalog(language))
  );
  const unchanged = catalogs.length === seriesMemo.catalogs.length &&
    catalogs.every((c, i) => c === seriesMemo.catalogs[i]);
  if (unchanged) return seriesMemo.series;

  const byId = new Map();
  for (const catalog of catalogs) {
    if (!Array.isArray(catalog)) continue;
    for (const item of catalog) {
      if (item.type === 'series' && !byId.has(item.id)) {
        byId.set(item.id, item);
      }
    }
  }
  seriesMemo = { catalogs, series: Array.from(byId.values()) };
  return seriesMemo.series;
}

/**
 * Shape cached catalog items for clients: expose the IMDb id as the item id
 * when we have one (so Nuvio/Stremio use their own metadata, Trakt and
 * subtitles), drop internal-only fields, and dedupe items that collapse onto
 * the same IMDb id (e.g. several seasons or language releases of one title).
 */
function toClientMetas(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const { season, ...meta } = item;
    if (meta.imdb_id) meta.id = meta.imdb_id;
    if (seen.has(meta.id)) continue;
    seen.add(meta.id);
    out.push(withSizedImages(meta));
  }
  return out;
}

/**
 * "Recently Added": the newest movies of every language, interleaved
 * (each language catalog is stored newest-first, as posted on the forum).
 * Limited to the user's visible languages when the token has a selection.
 */
async function getRecentMovies(extra) {
  const configured = extra && Array.isArray(extra.configuredMovieLanguages) && extra.configuredMovieLanguages.length > 0
    ? new Set(extra.configuredMovieLanguages)
    : null;
  const languages = Object.values(constants.LANGUAGES).filter((l) => !configured || configured.has(l));
  const lists = (await Promise.all(languages.map((l) => fileCache.getCatalog(l))))
    .map((c) => (Array.isArray(c) ? c.filter((item) => item.type === 'movie') : []));
  // The same film is often posted in several language sections (dubs);
  // show it once: by IMDb id, else by normalised name + year.
  const seen = new Set();
  const keyOf = (item) => item.imdb_id ||
    `${String(item.name || '').toLowerCase().replace(/[^a-z0-9]/g, '')}:${item.releaseInfo || ''}`;
  const out = [];
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < longest; i++) {
    for (const list of lists) {
      if (i >= list.length) continue;
      const key = keyOf(list[i]);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(list[i]);
    }
  }
  return out;
}

async function getConsolidatedSeries(extra) {
  let series = await getAllSeries();

  const selected = extra && extra.language;
  const configured = extra && Array.isArray(extra.configuredSeriesLanguages)
    ? extra.configuredSeriesLanguages.map(l => String(l).toLowerCase())
    : [];

  if (selected && selected !== 'All') {
    // Explicit dropdown pick overrides the configured default.
    const wanted = String(selected).toLowerCase();
    series = series.filter(item =>
      Array.isArray(item.languages) && item.languages.includes(wanted)
    );
    logger.debug(`Filtered series catalog by language "${selected}": ${series.length} results`);
  } else if (configured.length > 0) {
    // Default view limited to the configured languages (any-match).
    const wanted = new Set(configured);
    series = series.filter(item =>
      Array.isArray(item.languages) && item.languages.some(l => wanted.has(l))
    );
    logger.debug(`Filtered series catalog by configured languages [${configured.join(', ')}]: ${series.length} results`);
  }

  return series;
}

/**
 * Handle catalog requests by language
 * READ-ONLY from cache - no on-demand scraping
 */
async function handleCatalog({ type, id, extra }) {
  try {
    // Validate type - support both movie and series
    if (type !== 'movie' && type !== 'series') {
      logger.warn(`Invalid catalog type requested: ${type}`);
      return { metas: [] };
    }

    // Consolidated series catalog: one catalog (id 'series') holding every
    // series across languages, filtered by the `language` dropdown.
    let metas;
    if (type === 'series' && id === 'series') {
      metas = await getConsolidatedSeries(extra);
    } else if (type === 'movie' && id === constants.RECENT_CATALOG_ID) {
      metas = await getRecentMovies(extra);
    } else {
      // Movie catalogs (and legacy '<lang>-series'): id maps directly to language.
      let language = id;
      if (type === 'series' && id.endsWith('-series')) {
        language = id.replace('-series', '');
      }

      // Validate language
      if (!Object.values(constants.LANGUAGES).includes(language)) {
        logger.warn(`Invalid language requested: ${language}`);
        return { metas: [] };
      }

      // Load catalog from cache
      const catalog = await fileCache.getCatalog(language);

      if (!catalog || !Array.isArray(catalog)) {
        logger.debug(`No catalog found in cache for language: ${language}`);
        return { metas: [] };
      }

      // Filter by type (movie or series)
      metas = catalog.filter(item => item.type === type);
    }

    // Handle search if provided
    if (extra && extra.search) {
      const searchTerm = extra.search.toLowerCase();
      metas = metas.filter(meta =>
        meta.name && meta.name.toLowerCase().includes(searchTerm)
      );
      logger.debug(`Filtered catalog by search "${extra.search}": ${metas.length} results`);
    }

    // Handle genre filter if provided (case-insensitive match against meta.genres)
    if (extra && extra.genre) {
      const genre = extra.genre.toLowerCase();
      metas = metas.filter(meta =>
        Array.isArray(meta.genres) &&
        meta.genres.some(g => typeof g === 'string' && g.toLowerCase() === genre)
      );
      logger.debug(`Filtered catalog by genre "${extra.genre}": ${metas.length} results`);
    }

    // Handle pagination: Stremio requests pages of PAGE_SIZE (default 100) via skip.
    // Returning fewer than a full page signals the end of the catalog.
    const skip = extra && extra.skip ? parseInt(extra.skip, 10) || 0 : 0;
    metas = toClientMetas(metas).slice(skip, skip + constants.PAGE_SIZE);

    logger.debug(`Returning catalog for ${id} (${type}): ${metas.length} items (skip=${skip})`);
    return {
      metas,
      cacheMaxAge: constants.CATALOG_CACHE_MAX_AGE,
      staleRevalidate: constants.CATALOG_STALE_REVALIDATE,
      staleError: constants.CATALOG_STALE_ERROR
    };
  } catch (error) {
    logger.error(`Error in catalog handler:`, error);
    return { metas: [] };
  }
}

module.exports = handleCatalog;
module.exports.toClientMetas = toClientMetas;

