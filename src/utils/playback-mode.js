const { extractStreamDetailsFromMagnet } = require('../scraper/extractors');

/**
 * Release features that TorBox's HLS transcode throws away: built-in
 * subtitles and extra audio languages.
 */
function releaseFeatures(magnetLink) {
  const details = typeof magnetLink === 'string' ? extractStreamDetailsFromMagnet(magnetLink) : null;
  return {
    subs: !!(details && details.subs),
    multiAudio: !!(details && Array.isArray(details.audioLangs) && details.audioLangs.length > 1)
  };
}

/**
 * Pick the playback mode for one release.
 *  - 'hls' / 'direct': the user's explicit choice.
 *  - 'auto': the original file when it carries subtitles or several audio
 *    languages (the transcode would lose them), else the HLS transcode, which
 *    plays on every device.
 */
function resolvePlaybackMode(option, magnetLink) {
  if (option === 'hls' || option === 'direct') return option;
  const { subs, multiAudio } = releaseFeatures(magnetLink);
  return subs || multiAudio ? 'direct' : 'hls';
}

module.exports = { resolvePlaybackMode, releaseFeatures };
