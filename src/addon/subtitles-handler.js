const logger = require('../utils/logger');
const constants = require('../utils/constants');
const TorboxClient = require('../integrations/torbox-client');
const { loadCachedStreams } = require('./stream-handler');

// ISO 639-2 codes Stremio shows as language names.
const LANGUAGE_PATTERNS = [
  ['eng', /\b(eng|english|esub|en)\b/i],
  ['tam', /\b(tam|tamil)\b/i],
  ['tel', /\b(tel|telugu)\b/i],
  ['hin', /\b(hin|hindi)\b/i],
  ['mal', /\b(mal|malayalam)\b/i],
  ['kan', /\b(kan|kannada)\b/i]
];

function guessLanguage(filename) {
  const name = String(filename || '').replace(/[._-]+/g, ' ');
  for (const [code, pattern] of LANGUAGE_PATTERNS) {
    if (pattern.test(name)) return code;
  }
  // Releases tagged ESub ship English subtitles by default.
  return 'eng';
}

/**
 * Subtitles bundled inside the torrents of this title. TorBox only lists a
 * torrent's files once it is in the user's account, so this covers anything
 * the user has played (or started) before; external subtitle addons cover the
 * rest via the IMDb id.
 */
async function handleSubtitles({ type, id, extra }) {
  try {
    if (type !== 'movie' && type !== 'series') return { subtitles: [] };
    const apiKey = extra?.torboxApiKey;
    const { token, encrypted, baseUrl } = extra || {};
    if (!apiKey || !token || !encrypted || !baseUrl) return { subtitles: [] };

    const streams = await loadCachedStreams(type, id);
    const hashes = new Set(streams.map((s) => (s.infoHash || '').toLowerCase()).filter(Boolean));
    if (hashes.size === 0) return { subtitles: [] };

    const torbox = new TorboxClient(apiKey, extra.torboxApiUrl || constants.TORBOX_API_URL);
    const torrents = await torbox.getMyTorrents();
    const subtitles = [];
    for (const torrent of torrents) {
      const hash = (torrent.hash || torrent.info_hash || '').toLowerCase();
      if (!hashes.has(hash)) continue;
      const torrentId = torrent.torrent_id || torrent.id;
      for (const file of TorboxClient.subtitleFiles(torrent)) {
        subtitles.push({
          id: `indiastreamz-${torrentId}-${file.id}`,
          url: `${baseUrl}/stremio/${token}/${encrypted}/subfile/${torrentId}/${file.id}`,
          lang: guessLanguage(file.short_name || file.name)
        });
      }
    }
    return { subtitles, cacheMaxAge: 300 };
  } catch (error) {
    logger.error('[SUBTITLES] Error:', error.message);
    return { subtitles: [] };
  }
}

module.exports = handleSubtitles;
module.exports.guessLanguage = guessLanguage;
