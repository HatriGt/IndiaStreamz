const { extractQualities, findMagnetLinks, extractQualityFromMagnetText } = require('./parsers');
const crypto = require('crypto');

/**
 * Generate a unique movie ID from title (language-agnostic for multi-language movies)
 */
function generateMovieId(title, languages = []) {
  // Use first language or 'multi' if multiple languages
  const langPrefix = languages.length === 1 ? languages[0] : (languages.length > 1 ? 'multi' : 'unknown');
  const normalized = `${langPrefix}-${title}`.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  
  // Create hash for uniqueness
  const hash = crypto.createHash('md5').update(normalized).digest('hex').substring(0, 8);
  return `${normalized}-${hash}`;
}

/**
 * Generate a unique series ID from title and season
 */
function generateSeriesId(title, season, languages = []) {
  const langPrefix = languages.length === 1 ? languages[0] : (languages.length > 1 ? 'multi' : 'unknown');
  const normalized = `${langPrefix}-${title}`.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  
  const hash = crypto.createHash('md5').update(`${normalized}-s${season}`).digest('hex').substring(0, 8);
  return `${normalized}-s${season}-${hash}`;
}

/**
 * Generate episode stream ID (Stremio format: series-id:season:episode)
 */
function generateEpisodeStreamId(seriesId, season, episode) {
  return `${seriesId}:${season}:${episode}`;
}

/**
 * Extract infoHash from magnet link
 */
function extractInfoHash(magnetLink) {
  const match = magnetLink.match(/btih:([a-f0-9]{40})/i);
  return match ? match[1] : null;
}

/**
 * Structure movie data for Stremio catalog format
 */
function structureMovieForCatalog(movieData) {
  // Prioritize TMDB title if available, else use scraped title
  // Priority: tmdbTitle > title (scraped) > name (from meta) > id
  const title = movieData.tmdbTitle || movieData.title || movieData.name || '';
  const displayName = title ? (movieData.tmdbTitle ? title : cleanTitleForDisplay(title)) : '';
  
  // Ensure arrays are always arrays, never null
  const genres = Array.isArray(movieData.genres) ? movieData.genres : [];
  const director = Array.isArray(movieData.director) ? movieData.director : [];
  const cast = Array.isArray(movieData.cast) ? movieData.cast : [];
  
  // Ensure description is meaningful
  let description = movieData.description;
  if (!description && displayName) {
    const langStr = movieData.languages && Array.isArray(movieData.languages) && movieData.languages.length > 0
      ? movieData.languages.join(', ')
      : '';
    description = langStr ? `${displayName} - ${langStr}` : displayName;
  }
  
  return {
    id: movieData.id || '',
    type: 'movie',
    name: displayName || movieData.id || '',
    poster: movieData.poster || null,
    description: description || null,
    genres: genres,
    releaseInfo: movieData.releaseInfo || null,
    director: director,
    cast: cast,
    imdbRating: movieData.imdbRating || null,
    background: movieData.background || null,
    logo: movieData.logo || null,
    runtime: movieData.runtime || null,
    imdb_id: movieData.imdbId || null
  };
}

/**
 * Structure movie metadata for Stremio meta format
 */
function structureMovieForMeta(movieData) {
  // Prioritize TMDB title if available, else use scraped title
  // Priority: tmdbTitle > title (scraped) > name (from meta)
  const title = stripInvisibleChars(movieData.tmdbTitle || movieData.title || movieData.name || '');
  const displayName = title ? (movieData.tmdbTitle ? title : cleanTitleForDisplay(title)) : '';
  
  // Ensure arrays are always arrays, never null
  const genres = Array.isArray(movieData.genres) ? movieData.genres : [];
  const director = Array.isArray(movieData.director) ? movieData.director : [];
  const writer = Array.isArray(movieData.writer) ? movieData.writer : [];
  const cast = Array.isArray(movieData.cast) ? movieData.cast : [];
  const productionCompanies = Array.isArray(movieData.productionCompanies) ? movieData.productionCompanies : null;
  const spokenLanguages = Array.isArray(movieData.spokenLanguages) ? movieData.spokenLanguages : null;
  
  // Ensure description is meaningful (sanitize invisible chars)
  let description = stripInvisibleChars(movieData.description || '');
  if (!description && displayName) {
    const langStr = movieData.languages && Array.isArray(movieData.languages) && movieData.languages.length > 0
      ? movieData.languages.join(', ')
      : '';
    description = langStr ? `${displayName} - ${langStr}` : displayName;
  }
  
  return {
    id: movieData.id || '',
    type: 'movie',
    name: stripInvisibleChars(displayName || movieData.id || ''),
    poster: movieData.poster || null,
    posterShape: 'regular',
    background: movieData.background || null,
    logo: movieData.logo || null,
    description: (description && stripInvisibleChars(description)) || null,
    releaseInfo: movieData.releaseInfo || (movieData.year ? String(movieData.year) : null),
    released: movieData.released || null, // ISO 8601 date
    imdbRating: movieData.imdbRating || null,
    genres: genres,
    director: director,
    writer: writer,
    cast: cast,
    runtime: movieData.runtime || null,
    language: movieData.languages && Array.isArray(movieData.languages) && movieData.languages.length > 0
      ? stripInvisibleChars(movieData.languages.join(', '))
      : null,
    originalLanguage: stripInvisibleChars(movieData.originalLanguage || '') || null,
    country: movieData.country || null,
    tagline: movieData.tagline || null,
    trailers: movieData.trailers || null,
    popularity: movieData.popularity || null,
    voteCount: movieData.voteCount || null,
    productionCompanies: productionCompanies,
    spokenLanguages: spokenLanguages,
    website: movieData.url || movieData.website || null,
    imdb_id: movieData.imdbId || null
  };
}

/**
 * Extract detailed stream info from magnet link display name
 * Format: Quality - Codec - Audio - Size (similar to aiostream)
 * Example: "4K - HEVC - DD+5.1 640Kbps - 17.8GB"
 */
function extractStreamDetailsFromMagnet(magnetLink) {
  if (!magnetLink || !magnetLink.includes('dn=')) {
    return null;
  }

  try {
    // Extract display name from magnet link
    const dnMatch = magnetLink.match(/dn=([^&]+)/);
    if (!dnMatch) return null;
    
    const displayName = decodeURIComponent(dnMatch[1]);
    
    // Parse components
    const details = {
      quality: null,
      codec: null,
      audio: null,
      audioBitrate: null,
      size: null,
      source: null,
      languages: [],
      hdr: false,
      dv: false,
      atmos: false,
      provider: null
    };
    
    // "_" is a word character: turn it (and dots) into spaces so \b matches.
    const upper = displayName.toUpperCase().replace(/[._]+/g, " ");
    
    // Whole-word matching: plain substring checks mislabelled "HDRip" as HDR
    // and 720p, "DVD" as Dolby Vision, and any title containing "max"/"prime".
    const has = (re) => re.test(upper);

    // Extract quality (4K, 1080p, 720p, etc.)
    if (has(/\b(4K|2160P|UHD)\b/)) {
      details.quality = '2160p';
    } else if (has(/\b1080P\b|\bFULL ?HD\b/)) {
      details.quality = '1080p';
    } else if (has(/\b720P\b/)) {
      details.quality = '720p';
    } else if (has(/\b480P\b/)) {
      details.quality = '480p';
    } else if (has(/\b(360P|240P)\b/)) {
      details.quality = '360p';
    } else {
      details.quality = null; // inferred from the file size below
    }

    // Extract HDR/DV info
    if (has(/\b(HDR|HDR10\+?|HIGH DYNAMIC RANGE)\b/)) {
      details.hdr = true;
    }
    if (has(/\b(DV|DOVI|DOLBY VISION)\b/)) {
      details.dv = true;
    }

    // Extract Atmos
    if (has(/\bATMOS\b/)) {
      details.atmos = true;
    }

    // Subtitles and audio languages ("ESub", "[Tam + Tel + Hin]")
    if (has(/\b(E-?SUBS?|HC-ESUB)\b/)) {
      details.subs = 'ESub';
    }
    const langs = [];
    for (const [code, re] of [['Tam', /\bTAM(IL)?\b/], ['Tel', /\bTEL(UGU)?\b/], ['Hin', /\bHIN(DI)?\b/],
      ['Mal', /\bMAL(AYALAM)?\b/], ['Kan', /\bKAN(NADA)?\b/], ['Eng', /\bENG(LISH)?\b/]]) {
      if (re.test(upper)) langs.push(code);
    }
    if (langs.length > 1) {
      details.audioLangs = langs;
    }

    // Extract source provider (Netflix, Disney+, etc.)
    if (has(/\b(NF|NETFLIX)\b/)) {
      details.provider = 'Netflix';
    } else if (has(/\b(DSNP|DISNEY\+?|DISNEYPLUS|HOTSTAR|JIOHOTSTAR)\b/)) {
      details.provider = 'Disney+';
    } else if (has(/\b(AMZN|AMAZON|PRIME VIDEO)\b/)) {
      details.provider = 'Amazon Prime';
    } else if (has(/\b(HMAX|HBO ?MAX|HBO)\b/)) {
      details.provider = 'HBO Max';
    } else if (has(/\b(ATVP|APPLE ?TV\+?)\b/)) {
      details.provider = 'Apple TV+';
    } else if (has(/\bHULU\b/)) {
      details.provider = 'Hulu';
    } else if (has(/\b(ZEE5|SUNNXT|AHA|SONYLIV)\b/)) {
      details.provider = upper.match(/\b(ZEE5|SUNNXT|AHA|SONYLIV)\b/)[1];
    }

    // Extract codec (HEVC, AVC, x264, x265, H.264, H.265)
    if (upper.includes('HEVC') || upper.includes('H.265') || upper.includes('X265')) {
      details.codec = 'HEVC';
    } else if (upper.includes('AVC') || upper.includes('H.264') || upper.includes('X264')) {
      details.codec = 'AVC';
    } else if (upper.includes('X265')) {
      details.codec = 'x265';
    } else if (upper.includes('X264')) {
      details.codec = 'x264';
    }
    
    // Extract source (WEB-DL, HDRip, BluRay, etc.)
    if (upper.includes('TRUE WEB-DL') || upper.includes('TRUE WEBDL')) {
      details.source = 'WEB-DL';
    } else if (upper.includes('WEB-DL') || upper.includes('WEBDL')) {
      details.source = 'WEB-DL';
    } else if (upper.includes('HDRIP') || upper.includes('HD RIP')) {
      details.source = 'HDRip';
    } else if (upper.includes('BLURAY') || upper.includes('BLU-RAY')) {
      details.source = 'BluRay';
    } else if (upper.includes('DVDRIP')) {
      details.source = 'DVDRip';
    }
    
    // Extract audio info (DD+5.1, AAC, DTS, etc.)
    const audioMatch = displayName.match(/\(([^)]*audio[^)]*|DD\+?[^)]*|AAC[^)]*|DTS[^)]*)\)/i);
    if (audioMatch) {
      const audioText = audioMatch[1];
      if (audioText.includes('DD+5.1') || audioText.includes('DD 5.1')) {
        details.audio = 'DD+5.1';
      } else if (audioText.includes('DD+') || audioText.includes('Dolby Digital')) {
        details.audio = 'DD+';
      } else if (audioText.includes('AAC')) {
        details.audio = 'AAC';
      } else if (audioText.includes('DTS')) {
        details.audio = 'DTS';
      }
      
      // Extract audio bitrate
      const bitrateMatch = audioText.match(/(\d+)\s*KBPS/i) || audioText.match(/(\d+)\s*KB/i);
      if (bitrateMatch) {
        details.audioBitrate = `${bitrateMatch[1]}Kbps`;
      }
    }
    
    // Extract file size
    const sizeMatch = displayName.match(/(\d+\.?\d*)\s*(GB|MB|TB)/i);
    if (sizeMatch) {
      const size = parseFloat(sizeMatch[1]);
      const unit = sizeMatch[2].toUpperCase();
      if (unit === 'GB') {
        details.size = size >= 1 ? `${size.toFixed(1)}GB` : `${(size * 1024).toFixed(0)}MB`;
      } else if (unit === 'MB') {
        details.size = size >= 1024 ? `${(size / 1024).toFixed(1)}GB` : `${size.toFixed(0)}MB`;
      } else {
        details.size = `${sizeMatch[0]}`;
      }
    }
    
    // No resolution in the name: guess from the size (TamilMV's small
    // encodes are 720p/480p, not 1080p).
    if (!details.quality) {
      const bytes = sizeStringToBytes(details.size);
      if (!Number.isFinite(bytes) || bytes <= 0) details.quality = '1080p';
      else if (bytes >= 2 * 1024 ** 3) details.quality = '1080p';
      else if (bytes >= 500 * 1024 ** 2) details.quality = '720p';
      else if (bytes >= 200 * 1024 ** 2) details.quality = '480p';
      else details.quality = '360p';
    }

    return details;
  } catch (error) {
    return null;
  }
}

/**
 * Convert a human size string (e.g. "17.8GB", "700MB") to bytes.
 * @param {string|null} sizeStr
 * @returns {number|null}
 */
function sizeStringToBytes(sizeStr) {
  if (!sizeStr || typeof sizeStr !== 'string') return null;
  const match = sizeStr.match(/(\d+\.?\d*)\s*(TB|GB|MB|KB)/i);
  if (!match) return null;
  const value = parseFloat(match[1]);
  const unit = match[2].toUpperCase();
  const multipliers = { KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
  const mult = multipliers[unit];
  if (!mult || !Number.isFinite(value)) return null;
  return Math.round(value * mult);
}

/**
 * Extract a filename from a magnet link's display name (dn=).
 * @param {string} magnetLink
 * @returns {string|null}
 */
function extractFilenameFromMagnet(magnetLink) {
  if (!magnetLink || typeof magnetLink !== 'string' || !magnetLink.includes('dn=')) {
    return null;
  }
  const dnMatch = magnetLink.match(/dn=([^&]+)/);
  if (!dnMatch) return null;
  try {
    const name = decodeURIComponent(dnMatch[1]).trim();
    return name || null;
  } catch (error) {
    return null;
  }
}

/**
 * Format stream description with all details (for description field)
 * Format: 📦 Size | 🎥 Source 💾 Codec | 💎 HDR/DV | 🎧 Audio | 🌐 Debrid | 🔻 Provider
 */
function formatStreamDescription(details) {
  if (!details) return null;
  
  const parts = [];
  
  // File size
  if (details.size) {
    parts.push(`📦 ${details.size}`);
  }
  
  // Source and codec
  const sourceCodec = [];
  if (details.source) {
    sourceCodec.push(`🎥 ${details.source}`);
  }
  if (details.codec) {
    sourceCodec.push(`💾 ${details.codec}`);
  }
  if (sourceCodec.length > 0) {
    parts.push(sourceCodec.join(' '));
  }
  
  // HDR/DV
  const hdrParts = [];
  if (details.hdr) {
    hdrParts.push('HDR');
  }
  if (details.dv) {
    hdrParts.push('DV');
  }
  if (hdrParts.length > 0) {
    parts.push(`💎 ${hdrParts.join(' | ')}`);
  }
  
  // Audio
  const audioParts = [];
  if (details.atmos) {
    audioParts.push('Atmos');
  }
  if (details.audio) {
    audioParts.push(details.audio);
  }
  if (audioParts.length > 0) {
    const audioStr = audioParts.join(' | ');
    parts.push(`🎧 ${audioStr}${details.audioBitrate ? ` 🎧 ${details.audioBitrate}` : ''}`);
  }
  
  // Audio languages and subtitles
  if (Array.isArray(details.audioLangs) && details.audioLangs.length > 1) {
    parts.push(`🗣 ${details.audioLangs.join(' + ')}`);
  }
  if (details.subs) {
    parts.push(`🔤 ${details.subs}`);
  }

  // Debrid indicator (always show if available)
  parts.push('🌐 Debrid');
  
  // Provider
  if (details.provider) {
    parts.push(`🔻 ${details.provider}`);
  }
  
  return parts.length > 0 ? parts.join(' | ') : null;
}

/**
 * Format stream name in aiostream style (legacy - kept for backward compatibility)
 * Format: Quality - Codec - Audio - Size
 * Example: "4K - HEVC - DD+5.1 640Kbps - 17.8GB"
 */
function formatStreamName(details) {
  if (!details) return '1080p';
  
  const parts = [];
  
  // Quality
  if (details.quality) {
    parts.push(details.quality);
  }
  
  // Codec
  if (details.codec) {
    parts.push(details.codec);
  }
  
  // Audio
  if (details.audio) {
    let audioStr = details.audio;
    if (details.audioBitrate) {
      audioStr += ` ${details.audioBitrate}`;
    }
    parts.push(audioStr);
  }
  
  // Size
  if (details.size) {
    parts.push(details.size);
  }
  
  // Source (optional, add at end if present)
  if (details.source && parts.length < 4) {
    parts.push(details.source);
  }
  
  return parts.length > 0 ? parts.join(' - ') : '1080p';
}

/**
 * Structure streams for Stremio stream format
 * Improved to extract detailed quality info from magnet links (aiostream style)
 * Header shows only quality, description shows all details
 */
function structureStreamsForStremio(magnetLinks, magnetDescriptions = [], qualities = []) {
  const streams = [];
  
  // Group magnets by quality
  for (let i = 0; i < magnetLinks.length; i++) {
    const magnet = magnetLinks[i];
    const infoHash = extractInfoHash(magnet);
    
    if (!infoHash) continue;
    
    // Extract detailed info from magnet link
    const details = extractStreamDetailsFromMagnet(magnet);
    let quality = '1080p'; // Default
    
    if (details && details.quality) {
      quality = details.quality;
    } else {
      // Fallback: try to extract quality from magnet description
      if (magnetDescriptions && magnetDescriptions[i]) {
        quality = extractQualityFromMagnetText(magnetDescriptions[i]);
      } else if (qualities && qualities.length > 0) {
        const qualityIndex = i % qualities.length;
        quality = qualities[qualityIndex];
      }
    }
    
    // Format description with all details
    const description = formatStreamDescription(details);

    // behaviorHints: videoSize + filename help Stremio display/select the file.
    // NOTE: do NOT add a stream `title` field — title combined with description
    // makes stremio-core (web) silently reject the whole stream list.
    const behaviorHints = {
      bingeGroup: `tamilmv-${infoHash.substring(0, 8)}`
    };
    const videoSize = details ? sizeStringToBytes(details.size) : null;
    if (Number.isFinite(videoSize) && videoSize > 0) {
      behaviorHints.videoSize = videoSize;
    }
    const filename = extractFilenameFromMagnet(magnet);
    if (filename) {
      behaviorHints.filename = filename;
    }

    // For torrents, Stremio requires infoHash (works in desktop app)
    // Note: Web player doesn't support torrents - users need desktop app
    // We include externalUrl as fallback for web users to download manually
    const streamObj = {
      name: quality, // Just quality - cache tick will be added in stream-handler
      infoHash: infoHash, // Stremio desktop will handle the torrent using this
      externalUrl: magnet, // Fallback: magnet link for manual download (web users)
      behaviorHints
    };

    // Add description if available
    if (description) {
      streamObj.description = description;
    }

    streams.push(streamObj);
  }
  
  // If no magnets, return empty
  if (streams.length === 0) {
    return [];
  }
  
  return streams;
}

/**
 * Structure series data for Stremio catalog format
 */
function structureSeriesForCatalog(seriesData) {
  // Prioritize TMDB name if available (TMDB uses 'name' for TV shows), else use scraped title
  // Priority: tmdbName > name (from meta) > title (scraped) > id
  const title = seriesData.tmdbName || seriesData.name || seriesData.title || '';
  const displayName = title ? (seriesData.tmdbName ? title : cleanTitleForDisplay(title)) : '';
  
  // Ensure arrays are always arrays, never null
  const genres = Array.isArray(seriesData.genres) ? seriesData.genres : [];
  const director = Array.isArray(seriesData.director) ? seriesData.director : [];
  const cast = Array.isArray(seriesData.cast) ? seriesData.cast : [];
  
  // Ensure description is meaningful
  let description = seriesData.description;
  if (!description && displayName) {
    const seasonStr = seriesData.season ? `Season ${seriesData.season}` : '';
    const langStr = seriesData.languages && Array.isArray(seriesData.languages) && seriesData.languages.length > 0
      ? seriesData.languages.join(', ')
      : '';
    if (seasonStr && langStr) {
      description = `${displayName} - ${seasonStr} (${langStr})`;
    } else if (seasonStr) {
      description = `${displayName} - ${seasonStr}`;
    } else if (langStr) {
      description = `${displayName} - ${langStr}`;
    } else {
      description = displayName;
    }
  }
  
  // Normalize detected languages to lowercase keys so the consolidated series
  // catalog can filter by the `language` dropdown value.
  const languages = Array.isArray(seriesData.languages)
    ? seriesData.languages.map((l) => String(l).toLowerCase())
    : [];

  return {
    id: seriesData.id || '',
    type: 'series',
    name: displayName || seriesData.id || '',
    poster: seriesData.poster || null,
    description: description || null,
    genres: genres,
    languages: languages,
    releaseInfo: seriesData.releaseInfo || null,
    director: director,
    cast: cast,
    imdbRating: seriesData.imdbRating || null,
    background: seriesData.background || null,
    logo: seriesData.logo || null,
    runtime: seriesData.runtime || null,
    imdb_id: seriesData.imdbId || null,
    season: seriesData.season ||
      (Array.isArray(seriesData.seasons) && seriesData.seasons[0] ? seriesData.seasons[0].season : null)
  };
}

/**
 * Structure series metadata for Stremio meta format
 */
function structureSeriesForMeta(seriesData) {
  // Build the episode list. Stremio renders series episodes from `meta.videos`
  // (a flat array), NOT from `seasons`; without it the detail page shows no
  // episodes and streams are unreachable. We keep `seasons` too for clients
  // that use it, but `videos` is what the web/desktop client requires.
  const videos = [];
  if (seriesData.season && seriesData.episodes && seriesData.episodes.length > 0) {
    for (const ep of seriesData.episodes) {
      videos.push({
        id: `${seriesData.id}:${seriesData.season}:${ep}`, // Stremio stream id format
        title: `Episode ${ep}`,
        season: seriesData.season,
        episode: ep,
        released: seriesData.released || null
      });
    }
  }

  // Build seasons array in Stremio format (kept for compatibility)
  const seasons = [];
  if (videos.length > 0) {
    seasons.push({
      id: `${seriesData.id}:${seriesData.season}`, // Stremio format
      season: seriesData.season,
      title: `Season ${seriesData.season}`,
      episodes: videos
    });
  }
  
  // Prioritize TMDB name if available (TMDB uses 'name' for TV shows), else use scraped title
  // Priority: tmdbName > name (from meta) > title (scraped) > id
  const title = seriesData.tmdbName || seriesData.name || seriesData.title || '';
  const displayName = title ? (seriesData.tmdbName ? title : cleanTitleForDisplay(title)) : '';
  
  // Ensure arrays are always arrays, never null
  const genres = Array.isArray(seriesData.genres) ? seriesData.genres : [];
  const director = Array.isArray(seriesData.director) ? seriesData.director : [];
  const writer = Array.isArray(seriesData.writer) ? seriesData.writer : [];
  const cast = Array.isArray(seriesData.cast) ? seriesData.cast : [];
  const productionCompanies = Array.isArray(seriesData.productionCompanies) ? seriesData.productionCompanies : null;
  const spokenLanguages = Array.isArray(seriesData.spokenLanguages) ? seriesData.spokenLanguages : null;
  
  // Ensure description is meaningful
  let description = seriesData.description;
  if (!description && displayName) {
    const seasonStr = seriesData.season ? `Season ${seriesData.season}` : '';
    const langStr = seriesData.languages && Array.isArray(seriesData.languages) && seriesData.languages.length > 0
      ? seriesData.languages.join(', ')
      : '';
    if (seasonStr && langStr) {
      description = `${displayName} - ${seasonStr} (${langStr})`;
    } else if (seasonStr) {
      description = `${displayName} - ${seasonStr}`;
    } else if (langStr) {
      description = `${displayName} - ${langStr}`;
    } else {
      description = displayName;
    }
  }
  
  return {
    id: seriesData.id || '',
    type: 'series',
    name: displayName || seriesData.id || '',
    poster: seriesData.poster || null,
    posterShape: 'regular',
    background: seriesData.background || null,
    logo: seriesData.logo || null,
    description: description || null,
    releaseInfo: seriesData.releaseInfo || (seriesData.year ? String(seriesData.year) : null),
    released: seriesData.released || null, // ISO 8601 date
    imdbRating: seriesData.imdbRating || null,
    genres: genres,
    director: director,
    writer: writer,
    cast: cast,
    runtime: seriesData.runtime || null,
    language: seriesData.languages && Array.isArray(seriesData.languages) && seriesData.languages.length > 0
      ? seriesData.languages.join(', ')
      : null,
    // Preserve the raw language array so the consolidated series catalog can
    // filter by language after TMDB enrichment rebuilds the catalog item.
    languages: Array.isArray(seriesData.languages)
      ? seriesData.languages.map((l) => String(l).toLowerCase())
      : [],
    originalLanguage: seriesData.originalLanguage || null,
    country: seriesData.country || null,
    tagline: seriesData.tagline || null,
    trailers: seriesData.trailers || null,
    popularity: seriesData.popularity || null,
    voteCount: seriesData.voteCount || null,
    productionCompanies: productionCompanies,
    spokenLanguages: spokenLanguages,
    website: seriesData.url || seriesData.website || null,
    imdb_id: seriesData.imdbId || null,
    videos: videos,
    seasons: seasons
  };
}

/**
 * Structure episode streams for Stremio
 */
function structureEpisodeStreamsForStremio(magnetLinks, magnetDescriptions = [], qualities = [], season, episode) {
  const streams = structureStreamsForStremio(magnetLinks, magnetDescriptions, qualities);
  
  // Add season/episode info to stream names
  return streams.map(stream => ({
    ...stream,
    name: `S${season}E${episode} - ${stream.name}`
  }));
}

/**
 * Clean title for display - extracts just the movie/series name (no year, no language)
 */
// Strip zero-width and invisible chars that break Stremio
function stripInvisibleChars(str) {
  if (!str || typeof str !== 'string') return str;
  return str.replace(/[\u200B-\u200D\uFEFF\u00AD]/g, '');
}

/**
 * TamilMV titles read "<Name> (<year>) <release info>", e.g.
 * "Salt (2010) Directors Cut BluRay - [1080p ...]". When a "(19xx/20xx"
 * group follows a non-empty name, everything from it on is release noise
 * (edition tags, "New", "Remastered", audio/size lists).
 */
function nameBeforeYear(title) {
  const match = title.match(/^(.*?\S)\s*[([]\s*(?:19|20)\d{2}\b/);
  return match ? match[1].replace(/[\s\-:|]+$/, '') : title;
}

function cleanTitleForDisplay(title) {
  if (!title) return '';
  title = nameBeforeYear(stripInvisibleChars(title));
  
  // Remove common technical suffixes and patterns
  let cleaned = title
    .trim()
    .replace(/\s+/g, ' ')
    // Remove quality indicators
    .replace(/\s*-\s*\[.*?\]/g, '') // Remove [1080p & 720p...]
    .replace(/\s*-\s*\(.*?\)/g, '') // Remove (DD+5.1...)
    // Remove common technical terms
    .replace(/\s*\b(TRUE|WEB-DL|HDRip|PreDVD|HQ Clean Audios|HQ Clean Audio|HQ|UHD|HC-ESub|ESub|Org Auds|Original Audios)\b\s*/gi, ' ')
    .replace(/\s*-\s*-\s*/g, ' ') // Remove multiple dashes
    .replace(/\s+/g, ' ')
    .trim();
  
  // Remove episode info from series titles (before year/language removal)
  let nameOnly = cleaned.replace(/\s*\bS\d+\s*EP?\s*\([^)]*\)/gi, '');
  nameOnly = nameOnly.replace(/\s*\bEP?\s*\([^)]*\)/gi, '');
  nameOnly = nameOnly.replace(/\s*\bS\d+\s*(?:EP?\b)?/gi, '');
  
  // Remove "HD +" and similar patterns
  nameOnly = nameOnly.replace(/\s*\(HD\s*\+\s*\)/gi, '');
  nameOnly = nameOnly.replace(/\s*HD\s*\+/gi, '');
  
  // Remove "Clean Audio" suffix (if not already removed)
  nameOnly = nameOnly.replace(/\s*-\s*Clean\s+Audio\s*$/gi, '');
  
  // Remove file size patterns: "- 800MB & 400MB]", "- 3GB - 1.2GB & 600MB]"
  // Pattern 1: Simple size with optional second size: "- 800MB & 400MB]"
  nameOnly = nameOnly.replace(/\s*-\s*\d+\.?\d*\s*(GB|MB)\s*(&\s*\d+\.?\d*\s*(GB|MB))?\s*\]?/gi, '');
  // Pattern 2: Multiple sizes: "- 3GB - 1.2GB & 600MB]"
  nameOnly = nameOnly.replace(/\s*-\s*\d+\.?\d*\s*(GB|MB)\s*-\s*\d+\.?\d*\s*(GB|MB)\s*(&\s*\d+\.?\d*\s*(GB|MB))?\s*\]?/gi, '');
  // Pattern 3: Episode number with file size: "01 - 800MB & 400MB]"
  nameOnly = nameOnly.replace(/\s*\d+\s*-\s*\d+\.?\d*\s*(GB|MB)\s*(&\s*\d+\.?\d*\s*(GB|MB))?\s*\]?/gi, '');
  // Remove trailing brackets
  nameOnly = nameOnly.replace(/\s*\]\s*$/, '').trim();
  
  // Remove bracket groups emptied by the stripping above: "( - )", "(BluRay + )"
  nameOnly = nameOnly.replace(/\s*\((?:\s*(?:BluRay|HD|Clean|Unrated|[-+&])\s*)*\)/gi, ' ');

  // Remove empty parentheses and day numbers (for "BIGG BOSS ()91 DAY 90")
  nameOnly = nameOnly.replace(/\s*\(\)\s*/g, ' '); // Remove empty parentheses
  nameOnly = nameOnly.replace(/\s*DAY\s+\d+\s*$/gi, ''); // Remove "DAY 90" at end
  nameOnly = nameOnly.replace(/\s*\(\d+\)\s*DAY\s+\d+\s*$/gi, ''); // Remove "(91) DAY 90"
  
  // Remove zero-padded episode numbers at end: "The Pitt 01" -> "The Pitt".
  // Plain numbers are sequels ("Jailer 2", "Toy Story 5") and stay.
  nameOnly = nameOnly.replace(/\s+0\d\s*$/, '').trim();
  
  // Remove year completely (no extraction, no re-addition)
  nameOnly = nameOnly.replace(/\s*\(\d{4}\)\s*/g, ' ').trim();
  nameOnly = nameOnly.replace(/\b(19|20)\d{2}\b/g, '').trim();
  
  // Remove language names (check anywhere in title, not just end)
  const languages = ['Tamil', 'Telugu', 'Hindi', 'Malayalam', 'Kannada', 'English', 'TAM', 'TEL', 'HIN', 'MAL', 'KAN', 'ENG'];
  for (const lang of languages) {
    // Remove from end
    const regexEnd = new RegExp(`\\s+${lang}\\s*$`, 'i');
    nameOnly = nameOnly.replace(regexEnd, '').trim();
    // Remove from beginning
    const regexStart = new RegExp(`^${lang}\\s+`, 'i');
    nameOnly = nameOnly.replace(regexStart, '').trim();
    // Remove standalone (with word boundaries)
    const regexStandalone = new RegExp(`\\b${lang}\\b`, 'gi');
    nameOnly = nameOnly.replace(regexStandalone, '').trim();
  }
  
  // Clean up multiple spaces and dashes
  nameOnly = nameOnly.replace(/\s+/g, ' ').replace(/\s*-\s*-\s*/g, ' ').trim();
  
  // Remove trailing dashes and spaces
  nameOnly = nameOnly.replace(/[-\s]+$/, '').trim();
  
  return nameOnly || cleaned; // Fallback to cleaned if empty
}

/**
 * Clean title for TMDB search - removes technical terms but keeps year for better matching
 * @param {string} title - Original title
 * @returns {Object} - { cleanTitle: string, year: number | null }
 */
function cleanTitleForTMDB(title) {
  if (!title) return { cleanTitle: '', year: null };

  // Extract year first (before cleaning)
  const yearMatch = title.match(/\b(19|20)\d{2}\b/);
  const year = yearMatch ? parseInt(yearMatch[0]) : null;

  // The display cleaner already strips release noise, episode markers,
  // years and language tags; TMDB wants exactly that bare name.
  return {
    cleanTitle: cleanTitleForDisplay(title),
    year: year
  };
}

/**
 * Normalize movie title (for ID generation, keeps technical details)
 */
function normalizeTitle(title) {
  if (!title) return '';
  
  return title
    .trim()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extract year from title
 */
function extractYear(title) {
  const match = title.match(/\b(19|20)\d{2}\b/);
  return match ? parseInt(match[0]) : null;
}

/**
 * Parse quality from text and return standardized quality
 */
function parseQuality(text) {
  const textLower = text.toLowerCase();
  
  if (textLower.includes('4k') || textLower.includes('2160p') || textLower.includes('uhd')) {
    return '4K';
  }
  if (textLower.includes('1080p') || textLower.includes('full hd')) {
    return '1080p';
  }
  if (textLower.includes('720p') || textLower.includes('hd')) {
    return '720p';
  }
  if (textLower.includes('480p')) {
    return '480p';
  }
  
  return '1080p'; // Default
}

/**
 * Other names a forum post gives the film: release names inside the post text
 * often use the original title ("Mahasakthi (2026) ... : - Mookuthi Amman 2
 * (2026) ..."). Returns distinct cleaned names, excluding `mainTitle`.
 */
function alternateTitles(text, mainTitle) {
  const out = [];
  const seen = new Set([String(mainTitle || '').toLowerCase()]);
  const re = /(?:^|[:\-–]\s+|\.mkv\s*|\s{2,})([A-Za-z][A-Za-z0-9'&.,! -]{1,60}?)\s*\((?:19|20)\d{2}\)/g;
  let match;
  while ((match = re.exec(String(text || ''))) !== null) {
    const name = cleanTitleForDisplay(match[1].replace(/^www\.\S+\s*-?\s*/i, '').trim());
    const key = name.toLowerCase();
    if (name.length >= 2 && !seen.has(key)) {
      seen.add(key);
      out.push(name);
    }
  }
  return out.slice(0, 3);
}

module.exports = {
  alternateTitles,
  generateMovieId,
  generateSeriesId,
  generateEpisodeStreamId,
  extractInfoHash,
  structureMovieForCatalog,
  structureMovieForMeta,
  structureSeriesForCatalog,
  structureSeriesForMeta,
  structureStreamsForStremio,
  structureEpisodeStreamsForStremio,
  cleanTitleForDisplay,
  cleanTitleForTMDB,
  nameBeforeYear,
  normalizeTitle,
  extractYear,
  parseQuality,
  extractStreamDetailsFromMagnet,
  formatStreamName,
  formatStreamDescription,
  sizeStringToBytes,
  extractFilenameFromMagnet,
  stripInvisibleChars
};

