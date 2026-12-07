// melune-local-music v2.4.0 — Local Audio Library with Embedded Cover Art & Smart Fingerprint Workbench (melune-ext/v1)
// Features:
// - Clean 3-tab MELUNE Liquid Glass UI: 曲库 (Songs / Artists Grid / Albums Grid / Folders) | 识曲 | 设置
// - Single-track quick identify + Manual candidate search workbench with duration accuracy badges
// - Shared album/artist cover propagation + 100% offline disk URI playback (content:// / file://)

const STORAGE_ENRICH_MAP_KEY = 'enrich.map.v1';
const STORAGE_PREFS_KEY = 'prefs.v1';
const STORAGE_LAST_SCAN_KEY = 'lastScan.v1';
const ENRICH_CONCURRENCY = 3;
const TRACK_LIST_PAGE_SIZE = 45;

const AUDIO_EXT_RE = /\.(flac|mp3|m4a|ogg|wav|aac|ape|opus|wma|alac|aiff|dsf|dff)$/i;
const QUALITY_TAG_RE =
  /[\[\(【（]\s*(?:flac|hq|sq|hr|hi-?res|320k|128k|mp3|wav|m4a|lossless|无损|母带|高品)\s*[\]\)】）]/gi;
const LEADING_INDEX_RE = /^\d{1,3}\s*[.\-_、]\s*(?=\S)/;
const VERSION_PENALTY_RE =
  /\b(dj|remix|live|karaoke|instrumental|cover|mashup)\b|伴奏|纯音乐|翻唱|铃声|串烧|慢摇|电音|现场版/i;

const PLACEHOLDER_GRADIENTS = [
  'linear-gradient(135deg, #3456be, #6366f1)',
  'linear-gradient(135deg, #ec4899, #f43f5e)',
  'linear-gradient(135deg, #0ea5e9, #2563eb)',
  'linear-gradient(135deg, #10b981, #059669)',
  'linear-gradient(135deg, #f59e0b, #ea580c)',
  'linear-gradient(135deg, #8b5cf6, #6d28d9)',
];

function hashColor(str) {
  let h = 0;
  const s = String(str || 'melune');
  for (let i = 0; i < s.length; i += 1) {
    h = (h * 31 + s.charCodeAt(i)) | 0;
  }
  return PLACEHOLDER_GRADIENTS[Math.abs(h) % PLACEHOLDER_GRADIENTS.length];
}

function normalizeText(input) {
  return String(input || '')
    .toLowerCase()
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[（(\[【][^）)\]】]{0,40}[）)\]】]/g, ' ')
    .replace(/[^\p{L}\p{N}\u4e00-\u9fff]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitArtistTokens(artist) {
  return String(artist || '')
    .split(/\s*(?:\/|、|&|,|，|\||;|\bfeat\.?\b|\bft\.?\b|\bx\b)\s*/i)
    .map((s) => normalizeText(s))
    .filter((s) => s.length >= 1);
}

function cleanLocalFileName(fileName) {
  const raw = String(fileName || '').trim();
  if (!raw) return { title: '', artist: '' };
  const noExt = raw.replace(AUDIO_EXT_RE, '').trim();
  const noTag = noExt.replace(QUALITY_TAG_RE, '').trim();
  const cleaned = noTag.replace(LEADING_INDEX_RE, '').trim();
  if (!cleaned) return { title: noExt, artist: '' };

  const spaced = /^(.+?)\s+[-–—―]\s+(.+)$/.exec(cleaned);
  if (spaced) {
    return { artist: spaced[1].trim(), title: spaced[2].trim() };
  }
  const tight = /^([^-]{2,}?)-([^-]+)$/.exec(cleaned);
  if (tight) {
    return { artist: tight[1].trim(), title: tight[2].trim() };
  }
  return { title: cleaned, artist: '' };
}

function formatDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec || 0)));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem < 10 ? '0' : ''}${rem}`;
}

function resolveDisplayMeta(track, enrichment, cleanFilenameEnabled) {
  const cleaned = cleanFilenameEnabled !== false ? cleanLocalFileName(track.fileName) : { title: '', artist: '' };
  const rawArtist = track.artist && track.artist !== '未知歌手' && !/^<unknown>$/i.test(track.artist)
    ? track.artist
    : cleaned.artist || '未知歌手';
  const rawTitle = track.title || cleaned.title || '本地音频';
  const rawAlbum = track.album && !/^<unknown>$/i.test(track.album) ? track.album : track.folder || '本机音频';

  const title = (enrichment && enrichment.title) || rawTitle;
  const artist = (enrichment && enrichment.artist) || rawArtist;
  const album = (enrichment && enrichment.album) || rawAlbum;
  const coverUrl = (track && track.coverUrl) || (enrichment && enrichment.coverUrl) || '';
  const hasMatch = Boolean(enrichment && enrichment.hash);
  return { title, artist, album, coverUrl, hasMatch };
}

function scoreCatalogMatch(localTrack, candidate, cleanFilenameEnabled) {
  if (!candidate || !candidate.hash) return -999;
  const meta = resolveDisplayMeta(localTrack, null, cleanFilenameEnabled);
  const srcTitleRaw = meta.title;
  const srcTitle = normalizeText(srcTitleRaw);
  const candTitleRaw = String(candidate.title || '');
  const candTitle = normalizeText(candTitleRaw);
  if (!srcTitle || !candTitle) return 0;

  let score = 0;
  if (candTitle === srcTitle) {
    score += 54;
  } else if (candTitle.includes(srcTitle) || srcTitle.includes(candTitle)) {
    const ratio = Math.min(candTitle.length, srcTitle.length) / Math.max(candTitle.length, srcTitle.length, 1);
    score += Math.round(24 + ratio * 22);
  } else {
    const words = srcTitle.split(' ').filter(Boolean);
    const hits = words.filter((w) => candTitle.includes(w)).length;
    if (words.length > 0 && hits > 0) {
      score += Math.round((hits / words.length) * 26);
    }
  }

  const srcArtists = splitArtistTokens(meta.artist === '未知歌手' ? '' : meta.artist);
  const candArtists = splitArtistTokens(candidate.artist);
  if (srcArtists.length > 0 && candArtists.length > 0) {
    let hit = false;
    for (const sa of srcArtists) {
      if (candArtists.some((ca) => ca === sa || ca.includes(sa) || sa.includes(ca))) {
        hit = true;
        break;
      }
    }
    score += hit ? 34 : -12;
  } else if (srcArtists.length === 0) {
    score += 10;
  }

  const srcDur = Number(localTrack.duration || 0);
  const candDur = Number(candidate.duration || 0);
  if (srcDur > 20 && candDur > 20) {
    const diff = Math.abs(srcDur - candDur);
    if (diff <= 4) score += 20;
    else if (diff <= 12) score += 8;
    else if (diff > 45) score -= 22;
  }

  if (VERSION_PENALTY_RE.test(candTitleRaw) && !VERSION_PENALTY_RE.test(srcTitleRaw)) {
    score -= 32;
  }
  if (candidate.coverUrl) {
    score += 4;
  }
  return score;
}

function pickBestCatalogMatch(localTrack, candidates, cleanFilenameEnabled) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  let best = null;
  let bestScore = -999;
  for (const cand of candidates) {
    const sc = scoreCatalogMatch(localTrack, cand, cleanFilenameEnabled);
    if (sc > bestScore) {
      bestScore = sc;
      best = cand;
    }
  }
  return bestScore >= 40 ? { song: best, score: bestScore } : null;
}

function buildLocalPlayableSong(track, enrichment, cleanFilenameEnabled, sharedCover) {
  const fmt = String(track.format || 'AUDIO').toUpperCase();
  const isLossless = /^(FLAC|WAV|APE|ALAC|DSD)$/.test(fmt);
  const meta = resolveDisplayMeta(track, enrichment, cleanFilenameEnabled);
  return {
    id: String(track.id || `local_${track.contentUri}`),
    hash: (enrichment && enrichment.hash) || '',
    mixSongId: (enrichment && enrichment.mixSongId) || undefined,
    albumId: (enrichment && enrichment.albumId) || undefined,
    title: meta.title,
    artist: meta.artist,
    album: meta.album,
    duration: Number(track.duration || (enrichment && enrichment.duration) || 0),
    coverUrl: meta.coverUrl || sharedCover || '',
    resolvedUrl: String(track.contentUri || ''),
    resolvedQuality: isLossless ? 'flac' : '320',
    sourceTag: isLossless ? `本地无损 ${fmt}` : `本地 ${fmt}`,
  };
}

function normalizeFolderRule(raw) {
  return String(raw || '')
    .replace(/\\/g, '/')
    .trim()
    .replace(/^\/+|\/+$/g, '');
}

function normalizeFolderArray(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const clean = normalizeFolderRule(item);
    const key = clean.toLowerCase();
    if (clean && !seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

const JS_RECORDING_EXACT_SEGMENTS = new Set([
  'record', 'recordings', 'soundrecorder', 'sound_recorder', 'soundrecord', 'recorder',
  'audiorecord', 'audio_record', 'callrecord', 'call_record', 'callrec', 'call_rec',
  'call_recordings', 'call recordings', 'standard recordings',
  'voicerecorder', 'voice_recorder', 'voice_record', 'voicenotes', 'voice_notes',
  'voicememo', 'voice_memo', 'myrecords', 'voice', 'memo',
  'sounds', 'ringtones', 'notifications', 'alarms',
  'micromsg', 'wechat', 'wxwork', 'dingtalk', 'tim', 'feishu',
]);

const JS_RECORDING_PATH_SUBSTRINGS = [
  'recordings', 'soundrecorder', 'sound_recorder', 'soundrecord',
  'audiorecord', 'audio_record', 'callrecord', 'call_record', 'callrec', 'call_rec',
  'call_recordings', 'call recordings', 'standard recordings',
  'voicerecorder', 'voice_recorder', 'voice_record',
  'voicenotes', 'voice_notes', 'voicememo', 'voice_memo', 'myrecords',
  'tencent/mobileqq', 'tencent/micromsg', 'miui/sound_recorder', 'coloros/record',
  '录音', '通话', '语音备忘', '系统铃声', '提示音',
];

const JS_RECORDING_NAME_SUBSTRINGS = [
  '录音', '通话录音', '语音备忘', 'call@', 'callrec', 'call_rec', 'callrecord', 'call_record',
  'soundrecord', 'audiorecord', 'voice_note', 'voice_memo', 'voicenote', 'voicememo',
];

const JS_RECORDING_NAME_PREFIXES = [
  'rec_', 'rec-', 'record_', 'record-', 'recording_', 'recording-', 'recording ',
  'voice_', 'voice-', 'voice ', 'msg_', 'ptt_', 'aud-', 'call_', 'call-',
];

const JS_TIMESTAMP_RECORDING_RE = /^(\+?\d{5,15}[_\-\s]+)?(19|20)\d{2}[_\-\s]?\d{2}[_\-\s]?\d{2}[_\-\sT]?\d{4,6}(\s*\(\d+\))?$/;

function isRecordingLikePathOrName(relPath, fileName, rawArtist) {
  const pathLower = String(relPath || '').replace(/\\/g, '/').trim().toLowerCase();
  const nameLower = String(fileName || '').trim().toLowerCase();
  const baseName = nameLower.includes('.') ? nameLower.slice(0, nameLower.lastIndexOf('.')).trim() : nameLower;

  if (nameLower) {
    if (JS_RECORDING_NAME_SUBSTRINGS.some((kw) => nameLower.includes(kw))) return true;
    if (JS_RECORDING_NAME_PREFIXES.some((pref) => nameLower.startsWith(pref))) return true;
    const artistStr = String(rawArtist || '').trim().toLowerCase();
    const artistUnknown = !artistStr || artistStr === '<unknown>' || artistStr === 'unknown' || artistStr === '未知歌手';
    if (JS_TIMESTAMP_RECORDING_RE.test(baseName) && artistUnknown) return true;
  }

  if (pathLower && pathLower !== '根目录') {
    const segs = pathLower.split('/').filter(Boolean);
    if (segs.some((seg) => JS_RECORDING_EXACT_SEGMENTS.has(seg))) return true;
    if (JS_RECORDING_PATH_SUBSTRINGS.some((kw) => pathLower.includes(kw))) return true;
  }
  return false;
}

function isRecordingLikeTrack(track) {
  if (!track || typeof track !== 'object') return false;
  const rel = track.relativePath || track.folder || '';
  const name = track.fileName || track.title || '';
  return isRecordingLikePathOrName(rel, name, track.artist);
}

module.exports = defineMelunePlugin({
  async setup(ctx) {
    let prefs = await ctx.storage.get(STORAGE_PREFS_KEY, {
      filterShort: true,
      cleanFilename: true,
      autoEnrichOnScan: false,
      folderFilterMode: 'smart',
      excludeRecordings: true,
      selectedFolders: [],
      customFolders: [],
      excludedFolders: [],
      safFolders: [],
    });
    if (!prefs || typeof prefs !== 'object') prefs = {};
    const normalizeSafFolders = (input) => {
      if (!Array.isArray(input)) return [];
      const seen = new Set();
      const out = [];
      for (const item of input) {
        const treeUri = String((item && item.treeUri) || '').trim();
        if (!treeUri || seen.has(treeUri)) continue;
        seen.add(treeUri);
        const path = normalizeFolderRule((item && item.path) || '') || treeUri;
        const label = String((item && item.label) || path || '本机目录').trim();
        out.push({ treeUri, path, label });
      }
      return out;
    };
    prefs = {
      filterShort: typeof prefs.filterShort === 'boolean' ? prefs.filterShort : true,
      cleanFilename: typeof prefs.cleanFilename === 'boolean' ? prefs.cleanFilename : true,
      autoEnrichOnScan: Boolean(prefs.autoEnrichOnScan),
      folderFilterMode: prefs.folderFilterMode === 'custom' ? 'custom' : 'smart',
      excludeRecordings: typeof prefs.excludeRecordings === 'boolean' ? prefs.excludeRecordings : true,
      selectedFolders: normalizeFolderArray(prefs.selectedFolders),
      customFolders: normalizeFolderArray(prefs.customFolders),
      excludedFolders: normalizeFolderArray(prefs.excludedFolders),
      safFolders: normalizeSafFolders(prefs.safFolders),
    };

    let enrichMap = await ctx.storage.get(STORAGE_ENRICH_MAP_KEY, {});
    if (!enrichMap || typeof enrichMap !== 'object' || Array.isArray(enrichMap)) enrichMap = {};

    const cachedScan = await ctx.storage.get(STORAGE_LAST_SCAN_KEY, null);
    let tracks = cachedScan && Array.isArray(cachedScan.tracks) ? cachedScan.tracks : [];
    let folders = cachedScan && Array.isArray(cachedScan.folders) ? cachedScan.folders : [];
    let lastScannedAt = (cachedScan && cachedScan.scannedAt) || '';

    let hasPermission = await ctx.media.checkPermission().catch(() => false);
    let mainTab = 'library'; // 'library' | 'identify' | 'settings'
    let libraryCategory = 'songs'; // 'songs' | 'artists' | 'albums' | 'folders'
    let libraryStatusFilter = 'all'; // 'all' | 'matched' | 'pending'
    let activeGroup = null; // { kind: 'artist' | 'album' | 'folder', key: string, title: string } | null
    let searchKeyword = '';
    let visibleLimit = TRACK_LIST_PAGE_SIZE;

    let identifyFilter = 'pending'; // 'pending' | 'matched' | 'low' | 'all'
    let editingTrackId = '';
    let manualQuery = '';
    let manualCandidates = [];
    let manualSearching = false;
    let singleBusyId = '';

    let scanning = false;
    let enriching = false;
    let stopEnrichRequested = false;
    let enrichDone = 0;
    let enrichTotal = 0;
    let enrichMatched = 0;
    let enrichSeq = 0;

    function matchesFolderRule(relPath, folderName, rules, exactOnly) {
      const normPath = normalizeFolderRule(relPath || '').toLowerCase();
      const normDisp = normalizeFolderRule(folderName || '').toLowerCase();
      for (const rawRule of rules || []) {
        const rule = normalizeFolderRule(rawRule).toLowerCase();
        if (!rule) continue;
        if (normPath === rule || normDisp === rule) return true;
        if (!exactOnly && (normPath.startsWith(`${rule}/`) || normDisp.startsWith(`${rule}/`))) return true;
      }
      return false;
    }

    function getEffectiveTracks() {
      const excluded = normalizeFolderArray(prefs.excludedFolders);
      const explicitCustom = prefs.folderFilterMode === 'custom'
        ? normalizeFolderArray([
            ...prefs.selectedFolders,
            ...prefs.customFolders,
            ...(prefs.safFolders || []).map((s) => s.path).filter(Boolean),
          ])
        : [];
      return tracks.filter((t) => {
        if (!t) return false;
        const rel = t.relativePath || t.folder || '';
        const disp = t.folder || rel;
        if (excluded.length && matchesFolderRule(rel, disp, excluded, false)) return false;
        if (prefs.excludeRecordings && isRecordingLikeTrack(t)) {
          const explicitlyPicked = explicitCustom.length && matchesFolderRule(rel, disp, explicitCustom, true);
          if (!explicitlyPicked) return false;
        }
        return true;
      });
    }

    function computeGroupCaches() {
      const visibleTracks = getEffectiveTracks();
      const albumCovers = new Map();
      const artistCovers = new Map();
      const artistMap = new Map();
      const albumMap = new Map();
      const folderMap = new Map();

      for (const t of visibleTracks) {
        const en = enrichMap[t.id];
        const meta = resolveDisplayMeta(t, en, prefs.cleanFilename);
        if (meta.coverUrl) {
          if (meta.album && !albumCovers.has(meta.album)) albumCovers.set(meta.album, meta.coverUrl);
          if (meta.artist && !artistCovers.has(meta.artist)) artistCovers.set(meta.artist, meta.coverUrl);
        }

        const artistKey = meta.artist || '未知歌手';
        if (!artistMap.has(artistKey)) {
          artistMap.set(artistKey, { key: artistKey, title: artistKey, count: 0, coverUrl: '' });
        }
        const aGrp = artistMap.get(artistKey);
        aGrp.count += 1;
        if (!aGrp.coverUrl && meta.coverUrl) aGrp.coverUrl = meta.coverUrl;

        const albumKey = meta.album || '未知专辑';
        const albumArtist = artistKey;
        const compositeAlbumKey = `${albumKey}::${albumArtist}`;
        if (!albumMap.has(compositeAlbumKey)) {
          albumMap.set(compositeAlbumKey, {
            key: albumKey,
            compositeKey: compositeAlbumKey,
            title: albumKey,
            artist: albumArtist,
            count: 0,
            coverUrl: '',
          });
        }
        const alGrp = albumMap.get(compositeAlbumKey);
        alGrp.count += 1;
        if (!alGrp.coverUrl && meta.coverUrl) alGrp.coverUrl = meta.coverUrl;

        const folderKey = String(t.folder || t.relativePath || '根目录').trim() || '根目录';
        if (!folderMap.has(folderKey)) {
          folderMap.set(folderKey, {
            name: folderKey,
            path: normalizeFolderRule(t.relativePath || folderKey),
            count: 0,
            coverUrl: '',
          });
        }
        const fGrp = folderMap.get(folderKey);
        fGrp.count += 1;
        if (!fGrp.coverUrl && meta.coverUrl) fGrp.coverUrl = meta.coverUrl;
      }

      const artists = Array.from(artistMap.values()).sort((a, b) => b.count - a.count);
      const albums = Array.from(albumMap.values()).sort((a, b) => b.count - a.count);
      const visibleFolders = Array.from(folderMap.values()).sort((a, b) => b.count - a.count);
      return { visibleTracks, albumCovers, artistCovers, artists, albums, visibleFolders };
    }

    function getSharedCoverForTrack(track, caches) {
      const en = enrichMap[track.id];
      const meta = resolveDisplayMeta(track, en, prefs.cleanFilename);
      return meta.coverUrl || caches.albumCovers.get(meta.album) || caches.artistCovers.get(meta.artist) || '';
    }

    function getScopedLibraryTracks() {
      const kw = normalizeText(searchKeyword);
      return getEffectiveTracks().filter((t) => {
        const en = enrichMap[t.id];
        const meta = resolveDisplayMeta(t, en, prefs.cleanFilename);
        if (activeGroup) {
          if (activeGroup.kind === 'artist' && meta.artist !== activeGroup.key) return false;
          if (activeGroup.kind === 'album' && `${meta.album}::${meta.artist}` !== activeGroup.key) return false;
          if (activeGroup.kind === 'folder' && t.folder !== activeGroup.key) return false;
        }
        if (libraryStatusFilter === 'matched' && !meta.hasMatch) return false;
        if (libraryStatusFilter === 'pending' && meta.hasMatch) return false;
        if (kw) {
          const hay = normalizeText(`${meta.title} ${meta.artist} ${meta.album} ${t.fileName} ${t.folder}`);
          if (!hay.includes(kw)) return false;
        }
        return true;
      });
    }

    function getIdentifyTracks() {
      return getEffectiveTracks().filter((t) => {
        const en = enrichMap[t.id];
        const hasMatch = Boolean(en && en.hash);
        if (identifyFilter === 'pending') return !hasMatch;
        if (identifyFilter === 'matched') return hasMatch;
        if (identifyFilter === 'low') return hasMatch && Number(en.score || 100) < 62;
        return true;
      });
    }

    async function savePrefs(patch) {
      prefs = { ...prefs, ...patch };
      await ctx.storage.set(STORAGE_PREFS_KEY, prefs);
      ctx.ui.refreshPanel();
    }

    async function recognizeOne(track) {
      const meta = resolveDisplayMeta(track, null, prefs.cleanFilename);
      const queryTitle = meta.title;
      const queryArtist = meta.artist === '未知歌手' ? '' : meta.artist;
      if (!queryTitle) return null;

      const q = queryArtist ? `${queryTitle} ${queryArtist}` : queryTitle;
      try {
        const res = await ctx.kugou.searchSongs(q, 1, 8);
        let picked = pickBestCatalogMatch(track, (res && res.songs) || [], prefs.cleanFilename);
        if (!picked && queryArtist) {
          const retry = await ctx.kugou.searchSongs(queryTitle, 1, 8);
          picked = pickBestCatalogMatch(track, (retry && retry.songs) || [], prefs.cleanFilename);
        }
        if (!picked) return null;
        const best = picked.song;
        return {
          hash: String(best.hash || ''),
          mixSongId: best.mixSongId || undefined,
          albumId: best.albumId || undefined,
          title: String(best.title || queryTitle),
          artist: String(best.artist || queryArtist || '未知歌手'),
          album: String(best.album || track.album || ''),
          coverUrl: String(best.coverUrl || ''),
          duration: Number(best.duration || track.duration || 0),
          score: picked.score,
        };
      } catch {
        return null;
      }
    }

    async function identifySingleTrack(trackId) {
      const track = tracks.find((t) => t.id === trackId);
      if (!track || singleBusyId) return;
      singleBusyId = trackId;
      ctx.ui.refreshPanel();
      try {
        const hit = await recognizeOne(track);
        if (hit && hit.hash) {
          enrichMap = { ...enrichMap, [track.id]: hit };
          await ctx.storage.set(STORAGE_ENRICH_MAP_KEY, enrichMap);
          ctx.ui.haptic('success');
          ctx.ui.toast(`已识曲：${hit.title} - ${hit.artist}`);
        } else {
          ctx.ui.toast('自动匹配未命中，已为你打开手动纠错搜歌');
          openManualFix(trackId);
          return;
        }
      } finally {
        singleBusyId = '';
        ctx.ui.refreshPanel();
      }
    }

    function openManualFix(trackId) {
      const track = tracks.find((t) => t.id === trackId);
      if (!track) return;
      const meta = resolveDisplayMeta(track, enrichMap[track.id], prefs.cleanFilename);
      editingTrackId = trackId;
      mainTab = 'identify';
      manualQuery = meta.artist && meta.artist !== '未知歌手' ? `${meta.title} ${meta.artist}` : meta.title;
      manualCandidates = [];
      ctx.ui.refreshPanel();
      void runManualSearch(manualQuery);
    }

    async function runManualSearch(query) {
      const q = String(query || '').trim();
      manualQuery = q;
      if (!q) {
        manualCandidates = [];
        ctx.ui.refreshPanel();
        return;
      }
      manualSearching = true;
      ctx.ui.refreshPanel();
      try {
        const res = await ctx.kugou.searchSongs(q, 1, 8);
        manualCandidates = Array.isArray(res && res.songs) ? res.songs.slice(0, 8) : [];
      } catch {
        manualCandidates = [];
        ctx.ui.toast('搜索候选失败，请检查网络');
      } finally {
        manualSearching = false;
        ctx.ui.refreshPanel();
      }
    }

    async function bindManualCandidate(candIdx) {
      const track = tracks.find((t) => t.id === editingTrackId);
      const cand = manualCandidates[candIdx];
      if (!track || !cand || !cand.hash) return;
      enrichMap = {
        ...enrichMap,
        [track.id]: {
          hash: String(cand.hash),
          mixSongId: cand.mixSongId || undefined,
          albumId: cand.albumId || undefined,
          title: String(cand.title || ''),
          artist: String(cand.artist || '未知歌手'),
          album: String(cand.album || track.album || ''),
          coverUrl: String(cand.coverUrl || ''),
          duration: Number(cand.duration || track.duration || 0),
          score: 100,
          manual: true,
        },
      };
      await ctx.storage.set(STORAGE_ENRICH_MAP_KEY, enrichMap);
      editingTrackId = '';
      manualCandidates = [];
      ctx.ui.haptic('success');
      ctx.ui.toast(`已绑定「${cand.title}」封面与歌词`);
      ctx.ui.refreshPanel();
    }

    async function performScan(autoRequestPermission) {
      if (scanning) return;
      scanning = true;
      ctx.ui.refreshPanel();
      try {
        hasPermission = await ctx.media.checkPermission();
        if (!hasPermission && autoRequestPermission) {
          hasPermission = await ctx.media.requestPermission();
        }
        if (!hasPermission) {
          ctx.ui.toast('需要授予只读音频权限才能扫描本机音乐', 3000);
          return;
        }
        const minDurationSec = prefs.filterShort ? 15 : 0;
        const selectedLower = new Set(
          [...prefs.selectedFolders, ...prefs.customFolders].map((x) => x.toLowerCase()),
        );
        const safTreeUris = (prefs.safFolders || [])
          .filter((entry) => {
            if (!entry || !entry.treeUri) return false;
            if (prefs.folderFilterMode !== 'custom') return true;
            if (selectedLower.size === 0) return true;
            const p = normalizeFolderRule(entry.path || '').toLowerCase();
            return !p || selectedLower.has(p);
          })
          .map((entry) => entry.treeUri);
        const includeFolders = prefs.folderFilterMode === 'custom'
          ? normalizeFolderArray([
              ...prefs.selectedFolders,
              ...prefs.customFolders,
              ...(prefs.safFolders || []).map((s) => s.path).filter(Boolean),
            ])
          : [];
        const excludeFolders = prefs.folderFilterMode === 'smart'
          ? normalizeFolderArray(prefs.excludedFolders)
          : [];
        const res = await ctx.media.scanLocalAudio({
          minDurationSec,
          limit: 2000,
          excludeRecordings: Boolean(prefs.excludeRecordings),
          includeFolders,
          excludeFolders,
          safTreeUris,
        });
        hasPermission = Boolean(res && res.granted);
        const rawTracks = Array.isArray(res && res.tracks) ? res.tracks : [];
        tracks = rawTracks;
        folders = Array.isArray(res && res.folders) ? res.folders : [];
        const effectiveCount = getEffectiveTracks().length;
        visibleLimit = TRACK_LIST_PAGE_SIZE;
        lastScannedAt = new Date().toISOString().slice(0, 16).replace('T', ' ');
        await ctx.storage.set(STORAGE_LAST_SCAN_KEY, {
          tracks: tracks.slice(0, 2000),
          folders,
          scannedAt: lastScannedAt,
        });
        ctx.ui.haptic(effectiveCount > 0 ? 'success' : 'light');
        ctx.ui.toast(effectiveCount ? `已发现 ${effectiveCount} 首本机音乐` : '未发现符合条件的本地音频');
        if (prefs.autoEnrichOnScan && getEffectiveTracks().some((t) => !enrichMap[t.id])) {
          void enrichBatch(false);
        }
      } catch (err) {
        ctx.ui.toast((err && err.message) || '扫描本机音频失败', 3000);
      } finally {
        scanning = false;
        ctx.ui.refreshPanel();
      }
    }

    async function enrichBatch(forceAll) {
      const targetList = getEffectiveTracks().filter((t) => forceAll || !enrichMap[t.id]);
      if (!targetList.length) {
        ctx.ui.toast('全部曲目已完成词图匹配');
        return;
      }
      const mySeq = ++enrichSeq;
      enriching = true;
      stopEnrichRequested = false;
      enrichDone = 0;
      enrichTotal = targetList.length;
      enrichMatched = 0;
      ctx.ui.refreshPanel();

      let cursor = 0;
      let lastPersistAt = 0;
      let lastUiAt = Date.now();

      const worker = async () => {
        while (!stopEnrichRequested && mySeq === enrichSeq) {
          const idx = cursor++;
          if (idx >= targetList.length) break;
          const track = targetList[idx];
          const hit = await recognizeOne(track);
          if (mySeq !== enrichSeq) return;
          if (hit && hit.hash) {
            enrichMap[track.id] = hit;
            enrichMatched += 1;
          }
          enrichDone += 1;
          if (enrichDone - lastPersistAt >= 12 || enrichDone === enrichTotal) {
            lastPersistAt = enrichDone;
            await ctx.storage.set(STORAGE_ENRICH_MAP_KEY, enrichMap);
          }
          const now = Date.now();
          if (now - lastUiAt >= 280 || enrichDone === enrichTotal) {
            lastUiAt = now;
            ctx.ui.refreshPanel();
          }
        }
      };

      const workers = Math.min(ENRICH_CONCURRENCY, Math.max(1, targetList.length));
      await Promise.all(Array.from({ length: workers }, () => worker()));
      if (mySeq !== enrichSeq) return;

      enrichMap = { ...enrichMap };
      await ctx.storage.set(STORAGE_ENRICH_MAP_KEY, enrichMap);
      enriching = false;
      ctx.ui.haptic(enrichMatched > 0 ? 'success' : 'light');
      ctx.ui.toast(
        stopEnrichRequested
          ? `已暂停识曲：新补全 ${enrichMatched} 首`
          : `识曲完成：成功补全 ${enrichMatched} / ${enrichTotal} 首`,
        2600,
      );
      ctx.ui.refreshPanel();
    }

    async function playListFrom(list, index = 0) {
      if (!list.length) {
        ctx.ui.toast('当前分类暂无可播放曲目');
        return;
      }
      const caches = computeGroupCaches();
      const queue = list.map((t) => buildLocalPlayableSong(t, enrichMap[t.id], prefs.cleanFilename, getSharedCoverForTrack(t, caches)));
      await ctx.player.playTracks(queue, Math.max(0, Math.min(queue.length - 1, index)));
    }

    ctx.registerPanel({
      getBadge() {
        if (enriching) return { text: `识曲 ${enrichDone}/${enrichTotal}`, tone: 'accent' };
        if (tracks.length > 0) return { text: `${tracks.length} 首本地`, tone: 'success' };
        return hasPermission ? { text: '点击扫描', tone: 'muted' } : { text: '待授权', tone: 'warning' };
      },

      render() {
        const curTrack = ctx.player.getCurrentTrack();
        const curId = curTrack ? String(curTrack.id || '') : '';
        const caches = computeGroupCaches();
        const effectiveTracks = caches.visibleTracks;
        let identifiedCount = 0;
        for (const t of effectiveTracks) {
          const en = enrichMap[t.id];
          if (en && en.hash) {
            identifiedCount += 1;
          }
        }
        const pendingCount = Math.max(0, effectiveTracks.length - identifiedCount);

        if (!hasPermission && !effectiveTracks.length) {
          return {
            displayMode: 'page',
            subtitle: '本地离线无损直放 · 文件管理器选目录',
            sections: [
              {
                blocks: [
                  {
                    type: 'compact-header',
                    title: '本地音乐',
                    subtitle: '支持系统只读音频扫描或直接从文件管理器挑选目录。',
                    primaryAction: {
                      label: scanning ? '扫描中…' : '授权读取音频',
                      action: 'scanNow',
                      loading: scanning,
                    },
                    secondaryAction: {
                      label: '选目录',
                      action: 'pickSafFolder',
                    },
                  },
                ],
              },
            ],
          };
        }

        const safeTab = mainTab === 'settings' ? 'settings' : 'library';
        const sections = [
          {
            blocks: [
              {
                type: 'segmented',
                id: 'mainTab',
                value: safeTab,
                action: 'switchMainTab',
                options: [
                  { id: 'library', label: '本地音乐', badge: effectiveTracks.length ? String(effectiveTracks.length) : undefined },
                  { id: 'settings', label: '目录与设置' },
                ],
              },
            ],
          },
        ];

        if (safeTab === 'library') {
          const editingTrack = editingTrackId ? tracks.find((t) => t.id === editingTrackId) : null;
          if (editingTrack) {
            const localDur = Number(editingTrack.duration || 0);
            sections.push({
              title: '为当前本地歌曲配对封面与歌词',
              blocks: [
                {
                  type: 'hero-banner',
                  title: editingTrack.title || editingTrack.fileName,
                  subtitle: `${editingTrack.artist || '未知歌手'} · ${formatDuration(localDur)} · ${editingTrack.folder || '本机目录'}`,
                  badge: enrichMap[editingTrack.id] ? '已配词图' : '本机原标',
                  tone: 'indigo',
                  primaryAction: { label: '返回本地音乐', action: 'closeManualFix' },
                  secondaryAction: enrichMap[editingTrack.id]
                    ? { label: '还原原始信息', action: 'clearSingleEnrich', payload: { trackId: editingTrack.id } }
                    : undefined,
                },
                {
                  type: 'search-bar',
                  id: 'manualQuery',
                  placeholder: '输入更准确的 歌名 - 歌手 搜封面歌词…',
                  value: manualQuery,
                  submitLabel: manualSearching ? '搜索中' : '搜候选',
                  action: 'runManualSearch',
                  clearAction: 'runManualSearch',
                },
                {
                  type: 'track-list',
                  title: manualCandidates.length ? '点选一首绑定高清封面与歌词（音频仍直放本机原文件）' : undefined,
                  emptyText: manualSearching ? '正在搜索匹配结果…' : '暂无候选结果，可尝试更换关键词',
                  items: manualCandidates.map((cand, cidx) => {
                    const cDur = Number(cand.duration || 0);
                    const durDiff = localDur > 0 && cDur > 0 ? Math.abs(localDur - cDur) : 99;
                    return {
                      id: `${cand.hash || cidx}`,
                      title: cand.title || '未知歌曲',
                      artist: cand.artist || '未知歌手',
                      album: cand.album || '',
                      coverUrl: cand.coverUrl || '',
                      badge: durDiff <= 4 ? '时长吻合' : `${formatDuration(cDur)}`,
                      badgeTone: durDiff <= 4 ? 'success' : 'muted',
                      durationText: formatDuration(cDur),
                      action: 'bindManualCandidate',
                      payload: { index: cidx },
                    };
                  }),
                },
              ],
            });
          } else if (activeGroup) {
            const scoped = getScopedLibraryTracks();
            const groupCover = scoped.length ? getSharedCoverForTrack(scoped[0], caches) : '';
            const activeFolderPath = activeGroup.kind === 'folder'
              ? normalizeFolderRule((scoped[0] && scoped[0].relativePath) || activeGroup.key)
              : '';
            sections.push({
              blocks: [
                {
                  type: 'hero-banner',
                  title: activeGroup.title,
                  subtitle: `${activeGroup.kind === 'artist' ? '歌手' : activeGroup.kind === 'album' ? '专辑' : '目录'} · ${scoped.length} 首本地曲目`,
                  badge: activeGroup.kind === 'folder' ? '目录' : '合集',
                  tone: 'accent',
                  primaryAction: { label: '播放全部', action: 'playFiltered', disabled: !scoped.length },
                  secondaryAction: { label: '返回全部类别', action: 'clearActiveGroup' },
                },
                ...(activeGroup.kind === 'folder' && activeFolderPath
                  ? [
                      {
                        type: 'button-row',
                        buttons: [
                          {
                            id: 'excludeCurrentFolder',
                            label: `屏蔽目录「${activeGroup.title}」`,
                            action: 'excludeFolderNow',
                            payload: { path: activeFolderPath },
                            variant: 'danger',
                          },
                        ],
                      },
                    ]
                  : []),
              ],
            });
            sections.push({
              blocks: [
                {
                  type: 'track-list',
                  emptyText: groupCover ? '暂无匹配曲目' : '该分类下暂无歌曲',
                  items: scoped.slice(0, visibleLimit).map((t, idx) => {
                    const en = enrichMap[t.id];
                    const meta = resolveDisplayMeta(t, en, prefs.cleanFilename);
                    const isLossless = /^(FLAC|WAV|APE|ALAC|DSD)$/i.test(t.format || '');
                    return {
                      id: t.id,
                      title: meta.title,
                      artist: meta.artist,
                      album: t.album || t.folder || '',
                      coverUrl: getSharedCoverForTrack(t, caches),
                      badge: t.format || undefined,
                      badgeTone: isLossless ? 'accent' : 'muted',
                      durationText: formatDuration(t.duration),
                      active: curId === t.id,
                      action: 'playFilteredAt',
                      payload: { index: idx },
                    };
                  }),
                },
              ],
            });
          } else {
            sections.push({
              blocks: [
                {
                  type: 'compact-header',
                  title: '本地音乐',
                  subtitle: caches.visibleTracks.length
                    ? `${caches.visibleTracks.length} 首 · ${caches.visibleFolders.length} 个目录${lastScannedAt ? ` · ${lastScannedAt}` : ''}`
                    : '100% 离线直放设备本地音频',
                  primaryAction: { label: '播放全部', action: 'playFiltered', disabled: !caches.visibleTracks.length },
                  secondaryAction: { label: scanning ? '扫描中…' : '扫描', action: 'scanNow', loading: scanning },
                },
              ],
            });

            if (enriching) {
              sections.push({
                blocks: [
                  {
                    type: 'progress',
                    label: '正在悄悄补全封面与歌词',
                    current: enrichDone,
                    total: enrichTotal,
                    detail: `已匹配 ${enrichMatched} 首`,
                  },
                  {
                    type: 'button-row',
                    buttons: [
                      {
                        id: 'stopEnrichBtn',
                        label: '停止补全',
                        action: 'stopEnrich',
                        variant: 'secondary',
                        allowWhileBusy: true,
                      },
                    ],
                  },
                ],
              });
            }

            sections.push({
              blocks: [
                {
                  type: 'filter-chips',
                  items: [
                    { id: 'cat-songs', label: '全部歌曲', count: caches.visibleTracks.length, active: libraryCategory === 'songs', action: 'setCategory', payload: { category: 'songs' } },
                    { id: 'cat-artists', label: '按歌手', count: caches.artists.length, active: libraryCategory === 'artists', action: 'setCategory', payload: { category: 'artists' } },
                    { id: 'cat-albums', label: '按专辑', count: caches.albums.length, active: libraryCategory === 'albums', action: 'setCategory', payload: { category: 'albums' } },
                    { id: 'cat-folders', label: '按文件夹', count: caches.visibleFolders.length, active: libraryCategory === 'folders', action: 'setCategory', payload: { category: 'folders' } },
                  ],
                },
                {
                  type: 'search-bar',
                  id: 'libSearch',
                  placeholder: libraryCategory === 'artists' ? '筛选歌手…' : libraryCategory === 'albums' ? '筛选专辑…' : '搜本地歌名、歌手或目录…',
                  value: searchKeyword,
                  submitLabel: '筛选',
                  action: 'setSearchKeyword',
                  clearAction: 'setSearchKeyword',
                },
              ],
            });

            if (libraryCategory === 'songs') {
              libraryStatusFilter = 'all';
              const filtered = getScopedLibraryTracks();
              const shown = filtered.slice(0, visibleLimit);
              sections.push({
                blocks: [
                  {
                    type: 'track-list',
                    emptyText: tracks.length ? '未找到匹配的本地歌曲' : '点击上方「扫描」或切到「目录与设置」挑选文件夹',
                    items: shown.map((t, idx) => {
                      const en = enrichMap[t.id];
                      const meta = resolveDisplayMeta(t, en, prefs.cleanFilename);
                      const isLossless = /^(FLAC|WAV|APE|ALAC|DSD)$/i.test(t.format || '');
                      return {
                        id: t.id,
                        title: meta.title,
                        artist: meta.artist,
                        album: meta.album || t.folder || '',
                        coverUrl: getSharedCoverForTrack(t, caches),
                        badge: t.format || undefined,
                        badgeTone: isLossless ? 'accent' : 'muted',
                        durationText: formatDuration(t.duration),
                        active: curId === t.id,
                        action: 'playFilteredAt',
                        payload: { index: idx },
                      };
                    }),
                  },
                  ...(filtered.length > shown.length
                    ? [
                        {
                          type: 'button-row',
                          buttons: [
                            {
                              id: 'more',
                              label: `加载更多曲目（剩余 ${filtered.length - shown.length} 首）`,
                              action: 'showMoreTracks',
                              variant: 'secondary',
                            },
                          ],
                        },
                      ]
                    : []),
                  ...(!enriching && pendingCount > 0
                    ? [
                        {
                          type: 'button-row',
                          buttons: [
                            {
                              id: 'quietEnrich',
                              label: `可选：为 ${pendingCount} 首无封面曲目补全词图`,
                              action: 'enrichPending',
                              variant: 'secondary',
                            },
                          ],
                        },
                      ]
                    : []),
                ],
              });
            } else if (libraryCategory === 'artists') {
              const kw = normalizeText(searchKeyword);
              const artistItems = caches.artists.filter((a) => !kw || normalizeText(a.title).includes(kw)).slice(0, 60);
              sections.push({
                blocks: [
                  {
                    type: 'media-grid',
                    columns: 3,
                    circle: true,
                    emptyText: '暂无本机歌手分组',
                    items: artistItems.map((a) => ({
                      id: a.key,
                      title: a.title,
                      subtitle: `${a.count} 首`,
                      coverUrl: a.coverUrl,
                      placeholderColor: hashColor(a.title),
                      action: 'openGroup',
                      payload: { kind: 'artist', key: a.key, title: a.title },
                    })),
                  },
                ],
              });
            } else if (libraryCategory === 'albums') {
              const kw = normalizeText(searchKeyword);
              const albumItems = caches.albums
                .filter((al) => !kw || normalizeText(`${al.title} ${al.artist}`).includes(kw))
                .slice(0, 60);
              sections.push({
                blocks: [
                  {
                    type: 'media-grid',
                    columns: 2,
                    circle: false,
                    emptyText: '暂无本机专辑分组',
                    items: albumItems.map((al) => ({
                      id: al.compositeKey,
                      title: al.title,
                      subtitle: al.artist,
                      badge: `${al.count} 首`,
                      coverUrl: al.coverUrl,
                      placeholderColor: hashColor(al.title),
                      action: 'openGroup',
                      payload: { kind: 'album', key: al.compositeKey, title: al.title },
                    })),
                  },
                ],
              });
            } else {
              const kw = normalizeText(searchKeyword);
              const folderItems = caches.visibleFolders.filter((f) => !kw || normalizeText(`${f.name} ${f.path}`).includes(kw));
              sections.push({
                blocks: [
                  {
                    type: 'media-grid',
                    columns: 2,
                    circle: false,
                    emptyText: '暂无音乐文件夹',
                    items: folderItems.map((f) => {
                      const firstInFolder = caches.visibleTracks.find((t) => t.folder === f.name);
                      return {
                        id: f.name,
                        title: f.name,
                        subtitle: `${f.count} 首本地音频`,
                        badge: `${f.count} 首`,
                        coverUrl: f.coverUrl || (firstInFolder ? getSharedCoverForTrack(firstInFolder, caches) : ''),
                        placeholderColor: hashColor(f.name),
                        action: 'openGroup',
                        payload: { kind: 'folder', key: f.name, title: f.name },
                      };
                    }),
                  },
                ],
              });
            }
          }
        } else {
          const allFolderEntries = [];
          const seenPaths = new Set();
          for (const f of folders) {
            const p = normalizeFolderRule((f && (f.path || f.name)) || '');
            if (!p || seenPaths.has(p.toLowerCase())) continue;
            seenPaths.add(p.toLowerCase());
            allFolderEntries.push({
              path: p,
              name: String((f && f.name) || p),
              count: Number((f && f.count) || 0),
              isRecordingLike: Boolean(f && f.isRecordingLike),
              isRecommendedMusic: Boolean(f && f.isRecommendedMusic),
            });
          }
          for (const sf of prefs.safFolders || []) {
            const p = normalizeFolderRule((sf && sf.path) || '');
            if (p && !seenPaths.has(p.toLowerCase())) {
              seenPaths.add(p.toLowerCase());
              allFolderEntries.push({
                path: p,
                name: String((sf && sf.label) || p),
                count: 0,
                isRecordingLike: false,
                isRecommendedMusic: true,
              });
            }
          }
          for (const cp of prefs.customFolders) {
            if (!seenPaths.has(cp.toLowerCase())) {
              seenPaths.add(cp.toLowerCase());
              allFolderEntries.push({
                path: cp,
                name: cp,
                count: 0,
                isRecordingLike: false,
                isRecommendedMusic: true,
              });
            }
          }

          const excludedSet = new Set(prefs.excludedFolders.map((x) => x.toLowerCase()));
          const selectedSet = new Set([
            ...prefs.selectedFolders,
            ...prefs.customFolders,
            ...(prefs.safFolders || []).map((s) => s.path).filter(Boolean),
          ].map((x) => x.toLowerCase()));
          const folderToggleBlocks = allFolderEntries.map((f) => {
            const lower = f.path.toLowerCase();
            const isChecked = prefs.folderFilterMode === 'custom'
              ? selectedSet.has(lower)
              : !excludedSet.has(lower) && !(prefs.excludeRecordings && f.isRecordingLike);
            const tag = f.isRecordingLike
              ? '疑似录音/提示音'
              : f.isRecommendedMusic
                ? '推荐音乐目录'
                : '本机目录';
            return {
              type: 'toggle',
              id: `folder:${f.path}`,
              label: f.path === f.name ? f.name : `${f.name} · ${f.path}`,
              sub: `${f.count} 首 · ${tag}`,
              value: isChecked,
              action: 'toggleFolderRule',
              payload: { path: f.path, isRecordingLike: f.isRecordingLike },
            };
          });

          const selectedBadgeItems = [];
          const seenBadgeKeys = new Set();
          for (const sf of prefs.safFolders || []) {
            const key = String(sf.path || sf.treeUri || '').toLowerCase();
            if (!key || seenBadgeKeys.has(key)) continue;
            seenBadgeKeys.add(key);
            selectedBadgeItems.push({
              label: `${sf.label || sf.path} ×`,
              active: true,
              action: 'removeSelectedFolder',
              payload: { path: sf.path, treeUri: sf.treeUri },
            });
          }
          for (const p of [...prefs.selectedFolders, ...prefs.customFolders]) {
            const key = String(p || '').toLowerCase();
            if (!key || seenBadgeKeys.has(key)) continue;
            seenBadgeKeys.add(key);
            selectedBadgeItems.push({
              label: `${p} ×`,
              active: true,
              action: 'removeSelectedFolder',
              payload: { path: p },
            });
          }

          sections.push({
            title: '扫描目录与防录音过滤',
            blocks: [
              {
                type: 'segmented',
                id: 'folderFilterMode',
                value: prefs.folderFilterMode,
                action: 'setFolderFilterMode',
                options: [
                  { id: 'smart', label: '智能音乐过滤（推荐）' },
                  { id: 'custom', label: '仅扫指定目录' },
                ],
              },
              {
                type: 'button-row',
                buttons: [
                  {
                    id: 'pickSafFolder',
                    label: '从文件管理器添加目录',
                    action: 'pickSafFolder',
                    variant: 'primary',
                  },
                  {
                    id: 'rescanFiltered',
                    label: scanning ? '扫描中…' : '按规则重扫',
                    action: 'scanNow',
                    variant: 'secondary',
                    disabled: scanning,
                  },
                ],
              },
              ...(selectedBadgeItems.length > 0
                ? [
                    {
                      type: 'badge-list',
                      title: '已选扫描目录（点击可移除）',
                      items: selectedBadgeItems,
                    },
                  ]
                : []),
              {
                type: 'toggle',
                id: 'excludeRecordings',
                label: '自动排除手机录音与通讯语音',
                sub: '智能与自定义目录均生效：屏蔽 Record/Recordings、标准录音/新录音/通话录音、微信QQ语音及闹钟铃声',
                value: prefs.excludeRecordings,
                action: 'toggleExcludeRecordings',
              },
              ...(prefs.folderFilterMode === 'custom'
                ? [
                    {
                      type: 'notice',
                      tone: selectedSet.size > 0 ? 'info' : 'warning',
                      text:
                        selectedSet.size > 0
                          ? `当前仅扫描已选中的 ${selectedSet.size} 个目录（已开启录音过滤时将自动跳过其下的 Recordings/录音 子目录）。`
                          : '点击上方「从文件管理器添加目录」或在下方「已发现本机目录」勾选目录。',
                    },
                  ]
                : []),
            ],
          });

          sections.push({
            blocks: [
              {
                type: 'collapsible',
                id: 'discoveredFolders',
                title: `已发现本机目录 (${allFolderEntries.length})`,
                summary: prefs.folderFilterMode === 'custom'
                  ? `已选 ${selectedSet.size} 个`
                  : '点开按目录微调',
                defaultOpen: false,
                blocks: folderToggleBlocks.length
                  ? folderToggleBlocks
                  : [
                      {
                        type: 'notice',
                        tone: 'info',
                        text: '暂未发现更多本机目录，可点击上方从文件管理器添加或先执行扫描。',
                      },
                    ],
              },
            ],
          });

          sections.push({
            blocks: [
              {
                type: 'collapsible',
                id: 'advancedScanRules',
                title: '高级过滤与手动路径',
                summary: '手动路径 · 清洗规则 · 重置缓存',
                defaultOpen: false,
                blocks: [
                  {
                    type: 'text-input',
                    id: 'customFolderInput',
                    label: '手动添加相对目录路径',
                    value: '',
                    placeholder: '例如 Music/HiRes 或 Netease/CloudMusic',
                    submitLabel: '添加目录',
                    action: 'addCustomFolder',
                  },
                  {
                    type: 'toggle',
                    id: 'filterShort',
                    label: '跳过 15 秒以下短音频',
                    sub: '自动隐藏系统通知音、铃声及语音切片',
                    value: prefs.filterShort,
                    action: 'toggleFilterShort',
                  },
                  {
                    type: 'toggle',
                    id: 'cleanFilename',
                    label: '智能清洗文件名音质/序号标识',
                    sub: '自动去除“01.”与“[FLAC] [Hi-Res]”后缀，提升识曲命中率',
                    value: prefs.cleanFilename,
                    action: 'toggleCleanFilename',
                  },
                  {
                    type: 'toggle',
                    id: 'autoEnrich',
                    label: '扫出新歌后自动排队识曲',
                    sub: '每次重新扫描本机目录后自动为未匹配曲目补全词图',
                    value: prefs.autoEnrichOnScan,
                    action: 'toggleAutoEnrich',
                  },
                  {
                    type: 'notice',
                    tone: 'info',
                    text: '只读安全承诺：所有音频播放 100% 直连设备本地文件播放（零流量、零上传），仅使用公开歌名检索封面与歌词索引。',
                  },
                  {
                    type: 'button-row',
                    buttons: [
                      {
                        id: 'resetFolderRules',
                        label: '恢复默认智能过滤',
                        action: 'resetFolderRules',
                        variant: 'secondary',
                      },
                      {
                        id: 'clearEnrich',
                        label: `重置词图索引 (${identifiedCount})`,
                        action: 'clearEnrichCache',
                        variant: 'danger',
                        disabled: identifiedCount === 0,
                      },
                    ],
                  },
                ],
              },
            ],
          });
        }

        return { displayMode: 'page', sections };
      },

      async onAction(action, payload) {
        if (action === 'switchMainTab') {
          mainTab = String((payload && payload.value) || 'library');
          editingTrackId = '';
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'scanNow') {
          await performScan(true);
          return;
        }
        if (action === 'setCategory') {
          libraryCategory = String((payload && payload.category) || 'songs');
          activeGroup = null;
          searchKeyword = '';
          visibleLimit = TRACK_LIST_PAGE_SIZE;
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'setLibStatus') {
          libraryStatusFilter = String((payload && payload.status) || 'all');
          visibleLimit = TRACK_LIST_PAGE_SIZE;
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'setSearchKeyword') {
          searchKeyword = String((payload && payload.value) || '').trim();
          visibleLimit = TRACK_LIST_PAGE_SIZE;
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'openGroup') {
          activeGroup = {
            kind: String((payload && payload.kind) || 'artist'),
            key: String((payload && payload.key) || ''),
            title: String((payload && payload.title) || ''),
          };
          searchKeyword = '';
          visibleLimit = TRACK_LIST_PAGE_SIZE;
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'clearActiveGroup') {
          activeGroup = null;
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'playFiltered') {
          await playListFrom(getScopedLibraryTracks(), 0);
          return;
        }
        if (action === 'playFilteredAt') {
          await playListFrom(getScopedLibraryTracks(), Number((payload && payload.index) || 0));
          return;
        }
        if (action === 'showMoreTracks') {
          visibleLimit += TRACK_LIST_PAGE_SIZE;
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'setIdentifyFilter') {
          identifyFilter = String((payload && payload.filter) || 'pending');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'identifySingle') {
          await identifySingleTrack(String((payload && payload.trackId) || ''));
          return;
        }
        if (action === 'openManualFix') {
          openManualFix(String((payload && payload.trackId) || ''));
          return;
        }
        if (action === 'closeManualFix') {
          editingTrackId = '';
          manualCandidates = [];
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'runManualSearch') {
          await runManualSearch((payload && payload.value) || '');
          return;
        }
        if (action === 'bindManualCandidate') {
          await bindManualCandidate(Number((payload && payload.index) ?? -1));
          return;
        }
        if (action === 'clearSingleEnrich') {
          const tid = String((payload && payload.trackId) || editingTrackId);
          if (tid && enrichMap[tid]) {
            const next = { ...enrichMap };
            delete next[tid];
            enrichMap = next;
            await ctx.storage.set(STORAGE_ENRICH_MAP_KEY, enrichMap);
            ctx.ui.toast('已还原为本机原始标签');
          }
          editingTrackId = '';
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'enrichPending') {
          await enrichBatch(false);
          return;
        }
        if (action === 'enrichForce') {
          await enrichBatch(true);
          return;
        }
        if (action === 'stopEnrich') {
          stopEnrichRequested = true;
          enriching = false;
          ctx.ui.toast('已请求暂停批量识曲');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'toggleFilterShort') {
          await savePrefs({ filterShort: !prefs.filterShort });
          ctx.ui.toast(prefs.filterShort ? '已过滤 15 秒内短音频' : '已关闭短音频过滤');
          if (hasPermission) await performScan(false);
          return;
        }
        if (action === 'excludeFolderNow') {
          const targetPath = normalizeFolderRule((payload && payload.path) || '');
          if (!targetPath) return;
          const lower = targetPath.toLowerCase();
          const nextExcluded = normalizeFolderArray([...prefs.excludedFolders, targetPath]);
          const nextSelected = prefs.selectedFolders.filter((p) => p.toLowerCase() !== lower);
          const nextCustom = prefs.customFolders.filter((p) => p.toLowerCase() !== lower);
          activeGroup = null;
          await savePrefs({
            excludedFolders: nextExcluded,
            selectedFolders: nextSelected,
            customFolders: nextCustom,
          });
          ctx.ui.toast(`已永久屏蔽目录：${targetPath}`);
          if (hasPermission) await performScan(false);
          return;
        }
        if (action === 'toggleCleanFilename') {
          await savePrefs({ cleanFilename: !prefs.cleanFilename });
          return;
        }
        if (action === 'toggleAutoEnrich') {
          await savePrefs({ autoEnrichOnScan: !prefs.autoEnrichOnScan });
          return;
        }
        if (action === 'setFolderFilterMode') {
          const picked = String((payload && (payload.value || payload.id)) || '');
          const nextMode = picked === 'custom' ? 'custom' : 'smart';
          let nextSelected = prefs.selectedFolders;
          if (nextMode === 'custom' && nextSelected.length === 0 && folders.length > 0) {
            nextSelected = folders
              .filter((f) => f && !f.isRecordingLike && (f.isRecommendedMusic || Number(f.count || 0) >= 3))
              .map((f) => normalizeFolderRule(f.path || f.name))
              .filter(Boolean);
          }
          await savePrefs({ folderFilterMode: nextMode, selectedFolders: normalizeFolderArray(nextSelected) });
          if (hasPermission) await performScan(false);
          return;
        }
        if (action === 'toggleExcludeRecordings') {
          await savePrefs({ excludeRecordings: !prefs.excludeRecordings });
          ctx.ui.toast(prefs.excludeRecordings ? '已开启录音与提示音排除' : '已关闭自动排除录音');
          if (hasPermission) await performScan(false);
          return;
        }
        if (action === 'toggleFolderRule') {
          const rawId = String((payload && payload.id) || '');
          const targetPath = normalizeFolderRule(
            (payload && payload.path) || (rawId.startsWith('folder:') ? rawId.slice('folder:'.length) : rawId),
          );
          if (!targetPath) return;
          const lower = targetPath.toLowerCase();
          if (prefs.folderFilterMode === 'custom') {
            const exists = prefs.selectedFolders.some((p) => p.toLowerCase() === lower) ||
              prefs.customFolders.some((p) => p.toLowerCase() === lower);
            const nextSelected = exists
              ? prefs.selectedFolders.filter((p) => p.toLowerCase() !== lower)
              : normalizeFolderArray([...prefs.selectedFolders, targetPath]);
            const nextCustom = exists
              ? prefs.customFolders.filter((p) => p.toLowerCase() !== lower)
              : prefs.customFolders;
            await savePrefs({ selectedFolders: nextSelected, customFolders: nextCustom });
          } else {
            const isExcluded = prefs.excludedFolders.some((p) => p.toLowerCase() === lower);
            const nextExcluded = isExcluded
              ? prefs.excludedFolders.filter((p) => p.toLowerCase() !== lower)
              : normalizeFolderArray([...prefs.excludedFolders, targetPath]);
            await savePrefs({ excludedFolders: nextExcluded });
          }
          if (hasPermission) await performScan(false);
          return;
        }
        if (action === 'pickSafFolder') {
          if (typeof ctx.media.pickFolder !== 'function') {
            ctx.ui.toast('当前客户端版本暂不支持文件管理器选目录', 3000);
            return;
          }
          try {
            const picked = await ctx.media.pickFolder();
            if (!picked || picked.cancelled || !picked.treeUri) return;
            const path = normalizeFolderRule(picked.path || picked.relativePath || picked.label || picked.displayName || '') || picked.treeUri;
            const label = String(picked.label || picked.displayName || path || '已选目录').trim();
            const nextSaf = [
              ...(prefs.safFolders || []).filter((s) => s.treeUri !== picked.treeUri),
              { treeUri: picked.treeUri, path, label },
            ];
            const nextSelected = normalizeFolderArray([...prefs.selectedFolders, path]);
            const nextCustom = normalizeFolderArray([...prefs.customFolders, path]);
            await savePrefs({
              folderFilterMode: 'custom',
              safFolders: nextSaf,
              selectedFolders: nextSelected,
              customFolders: nextCustom,
            });
            ctx.ui.haptic('success');
            ctx.ui.toast(`已添加目录：${label}`);
            await performScan(false);
          } catch (err) {
            ctx.ui.toast((err && err.message) || '调起文件管理器失败', 3000);
          }
          return;
        }
        if (action === 'removeSelectedFolder') {
          const targetPath = normalizeFolderRule((payload && payload.path) || '');
          const targetLower = targetPath.toLowerCase();
          const targetUri = String((payload && payload.treeUri) || '').trim();
          const nextSaf = (prefs.safFolders || []).filter((s) => {
            if (targetUri && s.treeUri === targetUri) return false;
            if (targetLower && String(s.path || '').toLowerCase() === targetLower) return false;
            return true;
          });
          const nextSelected = prefs.selectedFolders.filter((p) => p.toLowerCase() !== targetLower);
          const nextCustom = prefs.customFolders.filter((p) => p.toLowerCase() !== targetLower);
          await savePrefs({
            safFolders: nextSaf,
            selectedFolders: nextSelected,
            customFolders: nextCustom,
          });
          ctx.ui.toast(`已移除目录：${targetPath || targetUri}`);
          if (hasPermission) await performScan(false);
          return;
        }
        if (action === 'addCustomFolder') {
          const rawVal = normalizeFolderRule(payload && payload.value);
          if (!rawVal) {
            ctx.ui.toast('请输入有效的相对目录名（如 Music/HiRes）');
            return;
          }
          const nextCustom = normalizeFolderArray([...prefs.customFolders, rawVal]);
          const nextSelected = normalizeFolderArray([...prefs.selectedFolders, rawVal]);
          await savePrefs({
            folderFilterMode: 'custom',
            customFolders: nextCustom,
            selectedFolders: nextSelected,
          });
          ctx.ui.toast(`已加入指定扫描目录：${rawVal}`);
          if (hasPermission) await performScan(false);
          return;
        }
        if (action === 'resetFolderRules') {
          await savePrefs({
            folderFilterMode: 'smart',
            excludeRecordings: true,
            selectedFolders: [],
            customFolders: [],
            excludedFolders: [],
            safFolders: [],
          });
          ctx.ui.toast('已恢复默认智能目录过滤');
          if (hasPermission) await performScan(false);
          return;
        }
        if (action === 'clearEnrichCache') {
          enrichMap = {};
          await ctx.storage.remove(STORAGE_ENRICH_MAP_KEY);
          ctx.ui.toast('已清空本机识曲索引');
          ctx.ui.refreshPanel();
        }
      },
    });
  },
});
