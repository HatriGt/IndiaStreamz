const constants = require('./constants');

const TMDB_IMAGE = /^(https:\/\/image\.tmdb\.org\/t\/p\/)(?:w\d+|original)(\/.+)$/;

/**
 * Re-point a TMDB image URL at the given size, so metas cached before the
 * size change don't send clients 1.5MB "original" backdrops.
 */
function resizeTmdb(url, size) {
  if (typeof url !== 'string') return url;
  const match = url.match(TMDB_IMAGE);
  return match ? `${match[1]}${size}${match[2]}` : url;
}

function withSizedImages(meta) {
  if (!meta) return meta;
  return {
    ...meta,
    poster: resizeTmdb(meta.poster, constants.TMDB_POSTER_SIZE),
    background: resizeTmdb(meta.background, constants.TMDB_BACKDROP_SIZE)
  };
}

module.exports = { resizeTmdb, withSizedImages };
