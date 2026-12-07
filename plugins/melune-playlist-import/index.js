// melune-playlist-import v2.0.0 — Redesigned 3-Step Playlist Migration Studio (melune-ext/v1)
// Features:
// - Visual 3-Step Stepper: 1. 来源解析 -> 2. 核对微调预览 -> 3. 云端写入与直达歌单
// - Platform segmented selector (NetEase / QQ Music / Plain Text) + clean Hero Banners
// - Up to 2,000 tracks paginated fetch, 429 exponential backoff, 25-track checkpoint resume,
//   per-track include/exclude checkbox, single-track candidate swap workbench, and auto-volume split

const STORAGE_HISTORY_KEY = 'history.v2';
const STORAGE_CHECKPOINT_KEY = 'checkpoint.v2';
const STORAGE_PREFS_KEY = 'prefs.v2';
const MAX_IMPORT_TRACKS = 2000;
const PREVIEW_PAGE_SIZE = 50;
const CHECKPOINT_INTERVAL = 25;
const WRITE_BATCH_SIZE = 30;
const QQ_PAGE_SIZE = 300;
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';

const VERSION_PENALTY_RE =
  /\b(dj|remix|live|karaoke|instrumental|cover|mashup)\b|伴奏|纯音乐|翻唱|铃声|串烧|慢摇|电音|现场版|吉他版|钢琴版/i;
const PLAYLIST_CAPACITY_ERROR_RE = /上限|已满|最多|超过|limit|max\s*(?:track|song|size|count)|exceed|full|overflow/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms || 0)));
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

function isPlaylistCapacityError(err) {
  const msg = String((err && (err.message || err.errmsg)) || err || '');
  return PLAYLIST_CAPACITY_ERROR_RE.test(msg);
}

function buildSplitPlaylistName(baseName, volumeIndex) {
  const clean = String(baseName || '导入歌单').trim() || '导入歌单';
  if (volumeIndex <= 1) return clean.slice(0, 40);
  const suffix = ` (${volumeIndex})`;
  return `${clean.slice(0, Math.max(1, 40 - suffix.length))}${suffix}`;
}

function compactSongForCheckpoint(song) {
  if (!song || !song.hash) return null;
  return {
    id: String(song.id || song.hash),
    hash: String(song.hash),
    hash320: song.hash320 || undefined,
    hashFlac: song.hashFlac || undefined,
    hashHigh: song.hashHigh || undefined,
    mixSongId: song.mixSongId || undefined,
    albumId: song.albumId || undefined,
    title: String(song.title || ''),
    artist: String(song.artist || ''),
    album: String(song.album || ''),
    duration: Number(song.duration || 0),
    coverUrl: String(song.coverUrl || ''),
  };
}

function formatDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec || 0)));
  if (!s) return '';
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${rem < 10 ? '0' : ''}${rem}`;
}

function parsePlainTextTracks(rawText) {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  const seen = new Set();

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#') || /^https?:\/\//i.test(line)) continue;
    line = line.replace(/^(?:\[\d+\]|\(?\d{1,4}\)?[.)、\s-]+|[-•·]\s+)/, '').trim();
    if (!line) continue;

    let title = '';
    let artist = '';
    const bookMatch = /^《([^》]+)》\s*(?:[-—/|·]\s*)?(.*)$/.exec(line);
    if (bookMatch) {
      title = bookMatch[1].trim();
      artist = (bookMatch[2] || '').trim();
    } else {
      const sepMatch = /^(.+?)\s+(?:-|—|–|\/|\|)\s+(.+)$/.exec(line);
      if (sepMatch) {
        title = sepMatch[1].trim();
        artist = sepMatch[2].trim();
      } else {
        const tightDash = /^([^-\n]{2,}?)-([^-\n]{1,})$/.exec(line);
        if (tightDash) {
          title = tightDash[1].trim();
          artist = tightDash[2].trim();
        } else {
          title = line;
        }
      }
    }

    title = title.replace(/^["'《「『]+|["'》」』]+$/g, '').trim();
    artist = artist.replace(/^["'《「『]+|["'》」』]+$/g, '').trim();
    if (!title) continue;

    const dedupeKey = `${normalizeText(title)}::${normalizeText(artist)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ title, artist, durationSec: 0 });
    if (out.length >= MAX_IMPORT_TRACKS) break;
  }
  return out;
}

function parseSourceInput(rawInput, platformHint) {
  const text = String(rawInput || '').trim();
  if (!text) return { kind: 'empty' };

  if (platformHint === 'netease' && /^\d{5,15}$/.test(text)) {
    return { kind: 'netease', id: text };
  }
  if (platformHint === 'qq' && /^\d{5,15}$/.test(text)) {
    return { kind: 'qq', id: text };
  }

  const explicitNe = /^(?:netease|wy|wyy|网易云)\s*[:：#]\s*(\d{5,15})$/i.exec(text);
  if (explicitNe) return { kind: 'netease', id: explicitNe[1] };

  const explicitQq = /^(?:qq|qqmusic|qq音乐)\s*[:：#]\s*(\d{5,15})$/i.exec(text);
  if (explicitQq) return { kind: 'qq', id: explicitQq[1] };

  const urlMatch = /https?:\/\/[^\s"'<>）)】》]+/i.exec(text);
  const url = urlMatch ? urlMatch[0].replace(/[.,;!?，。；！？]+$/, '') : '';

  if (url) {
    if (/^https?:\/\/163cn\.tv\/[a-z0-9]+/i.test(url) || /^https?:\/\/163cn\.link\//i.test(url)) {
      return { kind: 'netease-short', url };
    }
    if (/music\.163\.com/i.test(url)) {
      const idMatch =
        /[?&#/]playlist(?:\/|\?[^#]*\bid=)(\d{5,15})/i.exec(url) ||
        /[?&]id=(\d{5,15})/i.exec(url);
      return idMatch ? { kind: 'netease', id: idMatch[1], url } : { kind: 'netease-short', url };
    }
    if (/^https?:\/\/c6\.y\.qq\.com\//i.test(url) || /^https?:\/\/c\.y\.qq\.com\/base\/fcgi-bin\/u/i.test(url)) {
      return { kind: 'qq-short', url };
    }
    if (/y\.qq\.com/i.test(url)) {
      const idMatch =
        /\/(?:playlist|playsquare|details)\/(\d{5,15})/i.exec(url) ||
        /[?&](?:id|disstid|tid)=(\d{5,15})/i.exec(url);
      return idMatch ? { kind: 'qq', id: idMatch[1], url } : { kind: 'qq-short', url };
    }
  }

  const tracks = parsePlainTextTracks(text);
  return tracks.length > 0 ? { kind: 'text', tracks } : { kind: 'unknown' };
}

function scoreCandidate(source, candidate) {
  if (!candidate || !candidate.hash) return -999;
  const srcTitleRaw = String(source.title || '');
  const srcTitle = normalizeText(srcTitleRaw);
  const candTitleRaw = String(candidate.title || '');
  const candTitle = normalizeText(candTitleRaw);
  if (!srcTitle || !candTitle) return 0;

  let score = 0;
  if (candTitle === srcTitle) {
    score += 52;
  } else if (candTitle.includes(srcTitle) || srcTitle.includes(candTitle)) {
    const ratio = Math.min(candTitle.length, srcTitle.length) / Math.max(candTitle.length, srcTitle.length, 1);
    score += Math.round(24 + ratio * 20);
  } else {
    const srcWords = srcTitle.split(' ').filter(Boolean);
    const hits = srcWords.filter((w) => candTitle.includes(w)).length;
    if (srcWords.length > 0 && hits > 0) {
      score += Math.round((hits / srcWords.length) * 26);
    }
  }

  const srcArtists = splitArtistTokens(source.artist);
  const candArtists = splitArtistTokens(candidate.artist);
  if (srcArtists.length > 0 && candArtists.length > 0) {
    let artistMatched = false;
    for (const sa of srcArtists) {
      if (candArtists.some((ca) => ca === sa || ca.includes(sa) || sa.includes(ca))) {
        artistMatched = true;
        break;
      }
    }
    score += artistMatched ? 34 : -10;
  } else if (srcArtists.length === 0) {
    score += 10;
  }

  const srcDur = Number(source.durationSec || 0);
  const candDur = Number(candidate.duration || 0);
  if (srcDur > 20 && candDur > 20) {
    const diff = Math.abs(srcDur - candDur);
    if (diff <= 4) score += 16;
    else if (diff <= 12) score += 8;
    else if (diff > 45) score -= 18;
  }

  if (VERSION_PENALTY_RE.test(candTitleRaw) && !VERSION_PENALTY_RE.test(srcTitleRaw)) {
    score -= 34;
  }
  if (candidate.isGray) {
    score -= 12;
  }
  return score;
}

function pickBestCandidate(source, candidates) {
  if (!Array.isArray(candidates) || !candidates.length) return null;
  let best = null;
  let bestScore = -999;
  for (const cand of candidates) {
    const s = scoreCandidate(source, cand);
    if (s > bestScore) {
      bestScore = s;
      best = cand;
    }
  }
  return bestScore >= 38 ? { song: best, score: bestScore } : null;
}

function extractNetEaseTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.name || '').trim();
  if (!title) return null;
  const artistsArr = Array.isArray(raw.ar) ? raw.ar : Array.isArray(raw.artists) ? raw.artists : [];
  const artist = artistsArr.map((a) => String((a && a.name) || '').trim()).filter(Boolean).join(' / ');
  const durMs = Number(raw.dt || raw.duration || 0);
  const durationSec = durMs > 1000 ? Math.round(durMs / 1000) : Math.round(durMs || 0);
  return { id: String(raw.id || ''), title, artist, durationSec };
}

function extractQqTrack(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.songname || raw.name || raw.title || '').trim();
  if (!title) return null;
  const singers = Array.isArray(raw.singer) ? raw.singer : [];
  const artist = singers.map((s) => String((s && (s.name || s.title)) || '').trim()).filter(Boolean).join(' / ');
  const durationSec = Math.round(Number(raw.interval || raw.duration || 0) || 0);
  return { title, artist, durationSec };
}

function extractQqHtmlInitialTracks(html) {
  const text = String(html || '');
  if (!text) return null;
  let name = '';
  const titleMatch = /"dissname"\s*:\s*"([^"]+)"/.exec(text) || /<title>([^<]+)<\/title>/i.exec(text);
  if (titleMatch) name = titleMatch[1].replace(/\s*[-–|].*QQ音乐.*$/i, '').trim();
  const initMatch =
    /window\.__INITIAL_DATA__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/i.exec(text) ||
    /var\s+firstPageData\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/i.exec(text);
  if (!initMatch) return null;
  try {
    const cleaned = initMatch[1].replace(/\bundefined\b/g, 'null');
    const data = JSON.parse(cleaned);
    const cd = (data && data.cdlist && data.cdlist[0]) || (data && data.taogeData) || (data && data.detail) || data;
    const rawList = (cd && (cd.songlist || cd.songList || cd.list)) || (data && (data.songList || data.songlist)) || [];
    if (!Array.isArray(rawList) || !rawList.length) return null;
    const tracks = rawList.map(extractQqTrack).filter(Boolean).slice(0, MAX_IMPORT_TRACKS);
    return {
      name: String((cd && (cd.dissname || cd.title || cd.name)) || name || 'QQ 音乐歌单').trim(),
      tracks,
    };
  } catch {
    return null;
  }
}

module.exports = defineMelunePlugin({
  async setup(ctx) {
    let prefs = await ctx.storage.get(STORAGE_PREFS_KEY, {
      dedupeTracks: true,
      createPrivate: false,
      gentleMode: false,
    });
    prefs = {
      dedupeTracks: prefs && typeof prefs.dedupeTracks === 'boolean' ? prefs.dedupeTracks : true,
      createPrivate: Boolean(prefs && prefs.createPrivate),
      gentleMode: Boolean(prefs && prefs.gentleMode),
    };

    let history = await ctx.storage.get(STORAGE_HISTORY_KEY, []);
    if (!Array.isArray(history)) history = [];
    let savedCheckpoint = await ctx.storage.get(STORAGE_CHECKPOINT_KEY, null);
    if (!savedCheckpoint || !Array.isArray(savedCheckpoint.results) || !savedCheckpoint.results.length) {
      savedCheckpoint = null;
    }

    let platform = 'netease'; // 'netease' | 'qq' | 'text'
    let rawInput = (savedCheckpoint && savedCheckpoint.rawInput) || '';
    let phase = 'idle'; // 'idle' | 'parsing' | 'matching' | 'ready' | 'importing' | 'done' | 'error'
    let errorMessage = '';
    let sourceLabel = '';
    let playlistName = '';
    let sourceTracks = [];
    let previewItems = []; // { index, source, match, score, included }
    let matchedChecked = 0;
    let fetchDone = 0;
    let fetchTotal = 0;
    let writeDone = 0;
    let writeTotal = 0;
    let writeTargetLabel = '';
    let stopRequested = false;
    let userPlaylists = [];
    let loadingPlaylists = false;
    let targetPlaylistMode = 'new'; // 'new' | 'existing'
    let selectedPlaylistId = '';
    let createdPlaylistId = '';
    let lastImportedSummary = '';
    let lastImportedSongs = [];
    let truncatedFromTotal = 0;
    let runSeq = 0;

    // Preview UX filters & single-track replacement workbench
    let previewFilter = 'all'; // 'all' | 'selected' | 'review' | 'unmatched'
    let previewKeyword = '';
    let previewLimit = PREVIEW_PAGE_SIZE;
    let swapTargetIdx = -1;
    let swapQuery = '';
    let swapCandidates = [];
    let swapSearching = false;

    async function savePrefs(patch) {
      prefs = { ...prefs, ...patch };
      await ctx.storage.set(STORAGE_PREFS_KEY, prefs);
      ctx.ui.refreshPanel();
    }

    async function saveCheckpointSnapshot(checkedCount, items) {
      if (!sourceTracks.length) return;
      const snap = {
        version: 2,
        platform,
        rawInput,
        sourceLabel,
        playlistName,
        sourceTracks: sourceTracks.map((t) => ({
          title: t.title,
          artist: t.artist || '',
          durationSec: Number(t.durationSec || 0),
        })),
        cursor: Math.min(checkedCount, sourceTracks.length),
        results: items.map((it) => ({
          match: compactSongForCheckpoint(it.match),
          score: Number(it.score || 0),
          included: Boolean(it.included),
        })),
        updatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
      };
      savedCheckpoint = snap;
      await ctx.storage.set(STORAGE_CHECKPOINT_KEY, snap);
    }

    async function clearCheckpointSnapshot() {
      savedCheckpoint = null;
      await ctx.storage.remove(STORAGE_CHECKPOINT_KEY);
    }

    async function resolveShortlinkId(url, plat) {
      const res = await ctx.http.request({
        method: 'GET',
        url,
        headers: { 'User-Agent': MOBILE_UA, Accept: 'text/html,application/xhtml+xml,*/*' },
        connectTimeoutMs: 5000,
        readTimeoutMs: 8000,
        followRedirects: true,
      });
      const finalUrl = String((res && res.url) || '');
      const locHeader = String((res && res.headers && (res.headers.location || res.headers.Location)) || '');
      const body = String((res && res.body) || '');
      const combined = `${finalUrl}\n${locHeader}\n${body.slice(0, 6000)}`;
      if (plat === 'netease') {
        const m = /playlist(?:\/|\?[^"'\s<>#]*\bid=)(\d{5,15})/i.exec(combined) || /[?&]id=(\d{5,15})/i.exec(finalUrl || locHeader);
        return m ? m[1] : '';
      }
      const m =
        /\/(?:playlist|playsquare|details)\/(\d{5,15})/i.exec(combined) ||
        /[?&](?:id|disstid|tid)=(\d{5,15})/i.exec(combined) ||
        /"disstid"\s*:\s*"?(\d{5,15})"?/i.exec(combined);
      return m ? m[1] : '';
    }

    async function fetchNetEasePlaylist(id, mySeq) {
      const headers = {
        'User-Agent': DESKTOP_UA,
        Referer: 'https://music.163.com/',
        Accept: 'application/json, text/plain, */*',
      };
      let json = await ctx.http.getJson(
        `https://music.163.com/api/v6/playlist/detail?id=${encodeURIComponent(id)}&n=1000&s=0`,
        headers,
        10000,
      );
      let pl = (json && json.playlist) || null;
      if (!pl) {
        json = await ctx.http.getJson(
          `https://music.163.com/api/playlist/detail?id=${encodeURIComponent(id)}`,
          headers,
          10000,
        );
        pl = (json && (json.playlist || json.result)) || null;
      }
      if (!pl) throw new Error('未能读取该网易云歌单，请确认歌单已设为公开');

      const name = String(pl.name || `网易云歌单 ${id}`).trim();
      const hydratedById = new Map();
      const initialList = Array.isArray(pl.tracks) ? pl.tracks : [];
      for (const raw of initialList) {
        const parsed = extractNetEaseTrack(raw);
        if (parsed && parsed.id) hydratedById.set(parsed.id, parsed);
      }

      const allTrackIds = Array.isArray(pl.trackIds)
        ? pl.trackIds.map((t) => String((t && t.id) || '').trim()).filter(Boolean)
        : [];
      const totalRaw = Math.max(allTrackIds.length, initialList.length);
      truncatedFromTotal = totalRaw > MAX_IMPORT_TRACKS ? totalRaw : 0;
      const trackIds = allTrackIds.slice(0, MAX_IMPORT_TRACKS);

      const missingIds = trackIds.filter((tid) => !hydratedById.has(tid));
      fetchTotal = trackIds.length || initialList.length;
      fetchDone = Math.min(fetchTotal, hydratedById.size);
      sourceLabel = `网易云音乐 · #${id}`;
      if (missingIds.length > 0) ctx.ui.refreshPanel();

      for (let i = 0; i < missingIds.length; i += 100) {
        if (stopRequested || mySeq !== runSeq) break;
        const chunk = missingIds.slice(i, i + 100);
        const cParam = JSON.stringify(chunk.map((tid) => ({ id: Number(tid) })));
        let batch = await ctx.http.getJson(
          `https://music.163.com/api/v3/song/detail?c=${encodeURIComponent(cParam)}`,
          headers,
          10000,
        );
        let songs = (batch && Array.isArray(batch.songs) ? batch.songs : null) || null;
        if (!songs || !songs.length) {
          batch = await ctx.http.getJson(
            `https://music.163.com/api/song/detail?ids=${encodeURIComponent(`[${chunk.join(',')}]`)}`,
            headers,
            10000,
          );
          songs = (batch && Array.isArray(batch.songs) ? batch.songs : null) || [];
        }
        for (const raw of songs) {
          const parsed = extractNetEaseTrack(raw);
          if (parsed && parsed.id) hydratedById.set(parsed.id, parsed);
        }
        fetchDone = Math.min(fetchTotal, hydratedById.size);
        ctx.ui.refreshPanel();
      }

      const tracks = [];
      if (trackIds.length > 0) {
        for (const tid of trackIds) {
          const item = hydratedById.get(tid);
          if (item) tracks.push(item);
        }
      } else {
        for (const raw of initialList.slice(0, MAX_IMPORT_TRACKS)) {
          const parsed = extractNetEaseTrack(raw);
          if (parsed) tracks.push(parsed);
        }
      }
      if (!tracks.length) throw new Error('该歌单暂无可读取曲目，请检查歌单隐私设置');
      return { name, tracks, label: `网易云音乐 · #${id}` };
    }

    async function fetchQqPlaylist(id, mySeq) {
      const headers = {
        'User-Agent': DESKTOP_UA,
        Referer: 'https://y.qq.com/',
        Origin: 'https://y.qq.com',
        Accept: 'application/json, text/plain, */*',
      };

      let classicFallback = null;
      const json1 = await ctx.http.getJson(
        `https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?type=1&json=1&utf8=1&onlysong=0&new_format=1&disstid=${encodeURIComponent(id)}&format=json&inCharset=utf8&outCharset=utf-8`,
        headers,
        10000,
      );
      const cd1 = json1 && Array.isArray(json1.cdlist) ? json1.cdlist[0] : null;
      if (cd1 && Array.isArray(cd1.songlist) && cd1.songlist.length > 0) {
        const declaredTotal = Number(cd1.songnum || cd1.total_song_num || cd1.songlist.length) || cd1.songlist.length;
        const tracks = cd1.songlist.map(extractQqTrack).filter(Boolean).slice(0, MAX_IMPORT_TRACKS);
        const resultObj = { name: String(cd1.dissname || `QQ 音乐歌单 ${id}`).trim(), tracks, label: `QQ 音乐 · #${id}` };
        if (tracks.length >= Math.min(declaredTotal, MAX_IMPORT_TRACKS)) {
          truncatedFromTotal = declaredTotal > MAX_IMPORT_TRACKS ? declaredTotal : 0;
          return resultObj;
        }
        classicFallback = resultObj;
      }

      const pagedTracks = [];
      const seenKeys = new Set();
      let dissName = (classicFallback && classicFallback.name) || `QQ 音乐歌单 ${id}`;
      let totalSongNum = 0;

      for (let begin = 0; begin < MAX_IMPORT_TRACKS; begin += QQ_PAGE_SIZE) {
        if (stopRequested || mySeq !== runSeq) break;
        const rpcRes = await ctx.http.postJson(
          'https://u.y.qq.com/cgi-bin/musicu.fcg',
          {
            comm: { ct: 24, cv: 0 },
            req_0: {
              module: 'srf_diss_info.DissInfoServer',
              method: 'CgiGetDiss',
              param: {
                disstid: Number(id) || 0,
                dirid: 0,
                onlysonglist: begin === 0 ? 0 : 1,
                song_begin: begin,
                song_num: QQ_PAGE_SIZE,
              },
            },
          },
          headers,
          10000,
        );
        const rpcData = rpcRes && rpcRes.json && rpcRes.json.req_0 && rpcRes.json.req_0.data;
        if (!rpcData) break;
        if (begin === 0) {
          dissName = String((rpcData.dirinfo && rpcData.dirinfo.title) || rpcData.dissname || dissName).trim();
          totalSongNum = Number((rpcData.dirinfo && rpcData.dirinfo.songnum) || rpcData.total_song_num || rpcData.songnum || 0);
          if (totalSongNum > MAX_IMPORT_TRACKS) truncatedFromTotal = totalSongNum;
        }
        const rpcSongs = (rpcData && (rpcData.songlist || rpcData.list)) || [];
        if (!Array.isArray(rpcSongs) || !rpcSongs.length) break;

        let addedOnPage = 0;
        for (const raw of rpcSongs) {
          const parsed = extractQqTrack(raw);
          if (!parsed) continue;
          const k = `${normalizeText(parsed.title)}::${normalizeText(parsed.artist)}::${parsed.durationSec}`;
          if (seenKeys.has(k)) continue;
          seenKeys.add(k);
          pagedTracks.push(parsed);
          addedOnPage += 1;
          if (pagedTracks.length >= MAX_IMPORT_TRACKS) break;
        }
        fetchTotal = Math.min(MAX_IMPORT_TRACKS, Math.max(totalSongNum || 0, pagedTracks.length));
        fetchDone = pagedTracks.length;
        sourceLabel = `QQ 音乐 · #${id}`;
        ctx.ui.refreshPanel();
        if (addedOnPage === 0 || rpcSongs.length < QQ_PAGE_SIZE) break;
        if (totalSongNum > 0 && pagedTracks.length >= Math.min(totalSongNum, MAX_IMPORT_TRACKS)) break;
      }

      if (pagedTracks.length > 0 && (!classicFallback || pagedTracks.length >= classicFallback.tracks.length)) {
        return { name: dissName, tracks: pagedTracks, label: `QQ 音乐 · #${id}` };
      }
      if (classicFallback && classicFallback.tracks.length > 0) return classicFallback;

      const page = await ctx.http.getText(
        `https://i.y.qq.com/n2/m/share/details/taoge.html?id=${encodeURIComponent(id)}`,
        { 'User-Agent': MOBILE_UA, Referer: 'https://y.qq.com/' },
        9000,
      );
      if (page && page.body) {
        const htmlParsed = extractQqHtmlInitialTracks(page.body);
        if (htmlParsed && htmlParsed.tracks.length > 0) {
          return { name: htmlParsed.name, tracks: htmlParsed.tracks, label: `QQ 音乐 · #${id}` };
        }
      }
      throw new Error('未能读取该 QQ 音乐歌单，请确认已设为公开或改用纯文本导入');
    }

    function computePreviewStats() {
      let matchedCount = 0;
      let selectedCount = 0;
      let reviewCount = 0;
      let unmatchedCount = 0;
      for (const it of previewItems) {
        if (it.match && it.match.hash) {
          matchedCount += 1;
          if (it.included) selectedCount += 1;
          if (it.score < 62) reviewCount += 1;
        } else {
          unmatchedCount += 1;
        }
      }
      return { matchedCount, selectedCount, reviewCount, unmatchedCount };
    }

    function getFilteredPreviewItems() {
      const kw = normalizeText(previewKeyword);
      return previewItems.filter((it) => {
        const hasMatch = Boolean(it.match && it.match.hash);
        if (previewFilter === 'selected' && (!hasMatch || !it.included)) return false;
        if (previewFilter === 'review' && (!hasMatch || it.score >= 62)) return false;
        if (previewFilter === 'unmatched' && hasMatch) return false;
        if (kw) {
          const hay = normalizeText(
            `${it.source.title} ${it.source.artist} ${(it.match && it.match.title) || ''} ${(it.match && it.match.artist) || ''}`,
          );
          if (!hay.includes(kw)) return false;
        }
        return true;
      });
    }

    function collectSelectedSongs() {
      const out = [];
      const seenHash = new Set();
      for (const it of previewItems) {
        if (!it.included || !it.match || !it.match.hash) continue;
        const h = String(it.match.hash).toLowerCase();
        if (prefs.dedupeTracks && seenHash.has(h)) continue;
        seenHash.add(h);
        out.push(it.match);
      }
      return out;
    }

    async function runMatchLoop(mySeq, startCursor, prefilledResults) {
      phase = 'matching';
      const total = sourceTracks.length;
      previewItems = sourceTracks.map((src, i) => {
        const prev = prefilledResults && prefilledResults[i];
        return {
          index: i,
          source: src,
          match: (prev && prev.match) || null,
          score: Number((prev && prev.score) || 0),
          included: prev ? Boolean(prev.included) : false,
        };
      });
      matchedChecked = startCursor;
      previewFilter = 'all';
      previewKeyword = '';
      previewLimit = PREVIEW_PAGE_SIZE;
      swapTargetIdx = -1;
      ctx.ui.refreshPanel();

      const seenHashes = new Set();
      for (let i = 0; i < startCursor; i += 1) {
        const h = previewItems[i] && previewItems[i].match && previewItems[i].match.hash;
        if (h) seenHashes.add(String(h).toLowerCase());
      }

      let cursor = startCursor;
      let consecutiveErrors = 0;
      let lastCheckpointAt = startCursor;
      let lastUiFlushAt = Date.now();
      let savingCheckpoint = false;

      const matchWithBackoff = async (track) => {
        const primaryQuery = track.artist ? `${track.title} ${track.artist}` : track.title;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const first = await ctx.kugou.searchSongs(primaryQuery, 1, 8);
            consecutiveErrors = 0;
            let picked = pickBestCandidate(track, (first && first.songs) || []);
            if (!picked && track.artist) {
              const retry = await ctx.kugou.searchSongs(track.title, 1, 8);
              picked = pickBestCandidate(track, (retry && retry.songs) || []);
            }
            return picked;
          } catch {
            consecutiveErrors += 1;
            const waitMs = consecutiveErrors >= 3 ? 2000 : prefs.gentleMode ? 1200 : 800;
            if (attempt === 0 && !stopRequested && mySeq === runSeq) {
              await sleep(waitMs);
            }
          }
        }
        return null;
      };

      const worker = async () => {
        while (!stopRequested && mySeq === runSeq) {
          const idx = cursor++;
          if (idx >= total) break;
          if (prefs.gentleMode) await sleep(120);
          const picked = await matchWithBackoff(sourceTracks[idx]);
          if (mySeq !== runSeq) return;
          if (picked && picked.song && picked.song.hash) {
            const h = String(picked.song.hash).toLowerCase();
            const isDup = prefs.dedupeTracks && seenHashes.has(h);
            seenHashes.add(h);
            previewItems[idx] = {
              index: idx,
              source: sourceTracks[idx],
              match: picked.song,
              score: picked.score,
              included: !isDup,
            };
          }
          matchedChecked += 1;

          if (!savingCheckpoint && (matchedChecked - lastCheckpointAt >= CHECKPOINT_INTERVAL || matchedChecked === total)) {
            savingCheckpoint = true;
            lastCheckpointAt = matchedChecked;
            try {
              await saveCheckpointSnapshot(matchedChecked, previewItems);
            } finally {
              savingCheckpoint = false;
            }
          }
          const now = Date.now();
          if (now - lastUiFlushAt >= 280 || matchedChecked === total) {
            lastUiFlushAt = now;
            ctx.ui.refreshPanel();
          }
        }
      };

      const concurrency = prefs.gentleMode ? 2 : 4;
      const workerCount = Math.min(concurrency, Math.max(1, total - startCursor));
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (mySeq !== runSeq) return;

      await saveCheckpointSnapshot(matchedChecked, previewItems);
      phase = 'ready';
      await loadUserPlaylistsSilent();
      ctx.ui.haptic('success');
      ctx.ui.refreshPanel();
    }

    async function loadUserPlaylistsSilent() {
      if (loadingPlaylists) return;
      loadingPlaylists = true;
      try {
        const list = await ctx.kugou.listUserPlaylists();
        userPlaylists = Array.isArray(list) ? list.filter((p) => p.isOwner && !p.isFavorite) : [];
      } catch {
        userPlaylists = [];
      } finally {
        loadingPlaylists = false;
      }
    }

    async function runParseAndMatch(inputText) {
      const mySeq = ++runSeq;
      rawInput = String(inputText || '').trim();
      stopRequested = false;
      errorMessage = '';
      lastImportedSummary = '';
      truncatedFromTotal = 0;

      if (!rawInput) {
        phase = 'error';
        errorMessage = '请粘贴歌单链接 / ID，或逐行输入「歌名 - 歌手」';
        ctx.ui.toast(errorMessage);
        ctx.ui.refreshPanel();
        return;
      }

      const parsed = parseSourceInput(rawInput, platform);
      if (parsed.kind === 'empty' || parsed.kind === 'unknown') {
        phase = 'error';
        errorMessage = '未识别到有效歌单链接或曲目文本，请检查输入格式';
        ctx.ui.toast(errorMessage);
        ctx.ui.refreshPanel();
        return;
      }

      phase = 'parsing';
      fetchDone = 0;
      fetchTotal = 0;
      sourceTracks = [];
      previewItems = [];
      matchedChecked = 0;
      ctx.ui.refreshPanel();

      try {
        let fetched = null;
        if (parsed.kind === 'netease-short') {
          const rid = await resolveShortlinkId(parsed.url, 'netease');
          if (!rid) throw new Error('网易云短链解析失败，请直接复制网页链接');
          fetched = await fetchNetEasePlaylist(rid, mySeq);
        } else if (parsed.kind === 'netease') {
          fetched = await fetchNetEasePlaylist(parsed.id, mySeq);
        } else if (parsed.kind === 'qq-short') {
          const rid = await resolveShortlinkId(parsed.url, 'qq');
          if (!rid) throw new Error('QQ 短链解析失败，请直接复制完整歌单链接');
          fetched = await fetchQqPlaylist(rid, mySeq);
        } else if (parsed.kind === 'qq') {
          fetched = await fetchQqPlaylist(parsed.id, mySeq);
        } else {
          const today = new Date().toISOString().slice(0, 10);
          fetched = {
            name: `导入歌单 ${today}`,
            tracks: parsed.tracks,
            label: `纯文本清单 · ${parsed.tracks.length} 首`,
          };
        }
        if (mySeq !== runSeq) return;
        sourceTracks = fetched.tracks;
        playlistName = fetched.name || '导入歌单';
        sourceLabel = fetched.label || '外部歌单';
        targetPlaylistMode = 'new';
        selectedPlaylistId = '';
        await runMatchLoop(mySeq, 0, null);
      } catch (err) {
        if (mySeq !== runSeq) return;
        phase = 'error';
        errorMessage = (err && err.message) || '歌单读取失败，请确认歌单已设为公开';
        ctx.ui.toast(errorMessage, 3200);
        ctx.ui.refreshPanel();
      }
    }

    async function writeTracksInBatches(initialListId, baseName, tracksToAdd, allowAutoSplit) {
      let activeListId = initialListId;
      let volumeIndex = 1;
      const volumeNames = [baseName];
      let totalAdded = 0;
      let failedBatches = 0;
      writeDone = 0;
      writeTotal = tracksToAdd.length;
      writeTargetLabel = baseName;
      ctx.ui.refreshPanel();

      for (let offset = 0; offset < tracksToAdd.length; offset += WRITE_BATCH_SIZE) {
        const batch = tracksToAdd.slice(offset, offset + WRITE_BATCH_SIZE);
        let batchOk = false;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            const added = await ctx.kugou.addTracksToPlaylist(activeListId, batch);
            totalAdded += Number(added || batch.length);
            batchOk = true;
            break;
          } catch (err) {
            if (allowAutoSplit && isPlaylistCapacityError(err) && volumeIndex < 8) {
              volumeIndex += 1;
              const nextVolName = buildSplitPlaylistName(baseName, volumeIndex);
              const nextCreated = await ctx.kugou.createPlaylist(nextVolName, prefs.createPrivate);
              const nextId = nextCreated && (nextCreated.listId || nextCreated.id);
              if (!nextId) throw err;
              activeListId = nextId;
              writeTargetLabel = nextVolName;
              volumeNames.push(nextVolName);
              attempt = -1;
              continue;
            }
            if (attempt < 2) await sleep(attempt === 0 ? 600 : 1400);
          }
        }
        if (!batchOk) failedBatches += 1;
        writeDone = Math.min(tracksToAdd.length, offset + batch.length);
        ctx.ui.refreshPanel();
      }
      return { totalAdded, failedBatches, volumeNames, finalListId: activeListId };
    }

    async function executeImportConfirm() {
      const selectedSongs = collectSelectedSongs();
      if (!selectedSongs.length) {
        ctx.ui.toast('请先勾选至少 1 首已匹配曲目');
        return;
      }

      phase = 'importing';
      createdPlaylistId = '';
      lastImportedSongs = selectedSongs;
      ctx.ui.refreshPanel();

      try {
        let targetId = '';
        let targetName = '';
        const allowSplit = targetPlaylistMode === 'new';

        if (targetPlaylistMode === 'existing' && selectedPlaylistId) {
          const found = userPlaylists.find((p) => (p.listId || p.id) === selectedPlaylistId);
          targetId = selectedPlaylistId;
          targetName = (found && found.name) || '现有歌单';
        } else {
          targetName = String(playlistName || '').trim() || `导入歌单 ${new Date().toISOString().slice(0, 10)}`;
          const created = await ctx.kugou.createPlaylist(targetName, prefs.createPrivate);
          targetId = (created && (created.listId || created.id)) || '';
          if (!targetId) throw new Error('创建云端歌单失败，请确认已登录酷狗账号');
        }

        const res = await writeTracksInBatches(targetId, targetName, selectedSongs, allowSplit);
        await ctx.kugou.refreshPlaylists().catch(() => {});
        createdPlaylistId = targetId;
        phase = 'done';
        const volText =
          res.volumeNames.length > 1
            ? `（超容量已分卷：${res.volumeNames.map((n) => `「${n}」`).join('、')}）`
            : `至「${targetName}」`;
        lastImportedSummary = `成功导入 ${res.totalAdded} 首${volText}${res.failedBatches ? ` · ${res.failedBatches} 批跳过` : ''}`;
        await clearCheckpointSnapshot();
        history = [
          {
            name: targetName,
            source: sourceLabel,
            matched: res.totalAdded,
            total: sourceTracks.length,
            at: new Date().toISOString().slice(0, 16).replace('T', ' '),
          },
          ...history,
        ].slice(0, 8);
        await ctx.storage.set(STORAGE_HISTORY_KEY, history);
        ctx.ui.haptic('success');
        ctx.ui.toast(`导入成功：${res.totalAdded} 首已迁入弥音`);
      } catch (err) {
        phase = 'ready';
        ctx.ui.toast((err && err.message) || '写入云端歌单失败，请检查账号登录状态', 3200);
      } finally {
        ctx.ui.refreshPanel();
      }
    }

    async function searchSwapCandidates(query) {
      const q = String(query || '').trim();
      swapQuery = q;
      if (!q) {
        swapCandidates = [];
        ctx.ui.refreshPanel();
        return;
      }
      swapSearching = true;
      ctx.ui.refreshPanel();
      try {
        const res = await ctx.kugou.searchSongs(q, 1, 6);
        swapCandidates = Array.isArray(res && res.songs) ? res.songs.slice(0, 6) : [];
      } catch {
        swapCandidates = [];
        ctx.ui.toast('搜索替换候选失败');
      } finally {
        swapSearching = false;
        ctx.ui.refreshPanel();
      }
    }

    ctx.registerPanel({
      getBadge() {
        if (phase === 'matching') return { text: `匹配 ${matchedChecked}/${sourceTracks.length}`, tone: 'accent' };
        if (phase === 'importing') return { text: `写入 ${writeDone}/${writeTotal}`, tone: 'accent' };
        if (savedCheckpoint) return { text: '可断点续传', tone: 'warning' };
        return { text: '支持 2,000 首', tone: 'muted' };
      },

      render() {
        const stepIdx = phase === 'matching' || phase === 'ready' ? 1 : phase === 'importing' || phase === 'done' ? 2 : 0;
        const sections = [
          {
            blocks: [
              {
                type: 'stepper',
                activeIndex: stepIdx,
                steps: [
                  { label: '选择来源', status: stepIdx > 0 ? 'done' : phase === 'error' ? 'error' : 'active' },
                  { label: '核对曲目', status: stepIdx === 1 ? 'active' : stepIdx > 1 ? 'done' : 'idle' },
                  { label: '导入歌单', status: phase === 'done' ? 'done' : stepIdx === 2 ? 'active' : 'idle' },
                ],
              },
            ],
          },
        ];

        // ---- STEP 1: INPUT SOURCE & PARSE ----
        if (phase === 'idle' || phase === 'parsing' || phase === 'error') {
          const platMeta =
            platform === 'qq'
              ? {
                  title: 'QQ 音乐歌单迁入',
                  sub: '粘贴歌单分享链接或纯数字 ID，自动分页抓取全部曲目',
                  badge: '分页支持 2K',
                  placeholder: '例如：https://y.qq.com/n/ryqq/playlist/8864925782 或直接输入歌单 ID',
                }
              : platform === 'text'
                ? {
                    title: '纯文本歌单导入',
                    sub: '每行一首「歌名 - 歌手」或《歌名》，支持批量去重识别',
                    badge: '批量识曲',
                    placeholder: '晴天 - 周杰伦\n七里香 - 周杰伦\n反方向的钟 - 周杰伦',
                  }
                : {
                    title: '网易云音乐歌单迁入',
                    sub: '支持长链接、163cn.tv 短链及歌单 ID，请确保歌单已设为公开',
                    badge: '高命中率',
                    placeholder: '例如：https://music.163.com/#/playlist?id=24381616 或 163cn.tv 短链',
                  };

          sections.push({
            blocks: [
              {
                type: 'segmented',
                id: 'platform',
                value: platform,
                action: 'switchPlatform',
                options: [
                  { id: 'netease', label: '网易云音乐' },
                  { id: 'qq', label: 'QQ 音乐' },
                  { id: 'text', label: '纯文本清单' },
                ],
              },
              {
                type: 'hero-banner',
                title: platMeta.title,
                subtitle: platMeta.sub,
                badge: platMeta.badge,
                tone: platform === 'qq' ? 'emerald' : platform === 'text' ? 'indigo' : 'rose',
                primaryAction: phase === 'parsing'
                  ? { label: '正在解析全量曲目…', action: 'stopTask', allowWhileBusy: true, loading: true }
                  : undefined,
              },
            ],
          });

          if (phase === 'error' && errorMessage) {
            sections.push({
              blocks: [{ type: 'notice', tone: 'error', text: errorMessage }],
            });
          }

          if (phase === 'parsing' && fetchTotal > 0) {
            sections.push({
              blocks: [
                {
                  type: 'progress',
                  label: `正在获取「${sourceLabel}」全部曲目`,
                  current: fetchDone,
                  total: fetchTotal,
                },
              ],
            });
          }

          sections.push({
            blocks: [
              {
                type: 'text-input',
                id: 'sourceInput',
                label: platform === 'text' ? '输入文本曲目列表' : '粘贴歌单链接或 ID',
                placeholder: platMeta.placeholder,
                value: rawInput,
                multiline: true,
                rows: platform === 'text' ? 5 : 3,
                clearable: true,
                submitLabel: phase === 'parsing' ? '解析中…' : '解析并匹配曲库',
                action: 'startImportParse',
              },
              {
                type: 'collapsible',
                id: 'importPrefs',
                title: '导入偏好与防限流设置',
                summary: prefs.createPrivate ? '私密歌单 · 自动去重' : '公开歌单 · 自动去重',
                blocks: [
                  {
                    type: 'toggle',
                    id: 'dedupeTracks',
                    label: '自动过滤歌单内重复曲目',
                    value: prefs.dedupeTracks,
                    action: 'toggleDedupe',
                  },
                  {
                    type: 'toggle',
                    id: 'createPrivate',
                    label: '默认创建为隐私歌单',
                    value: prefs.createPrivate,
                    action: 'togglePrivate',
                  },
                  {
                    type: 'toggle',
                    id: 'gentleMode',
                    label: '超大歌单 429 稳健慢速并发',
                    sub: '网络频繁触发限流时开启（每首间隔平滑退避）',
                    value: prefs.gentleMode,
                    action: 'toggleGentleMode',
                  },
                ],
              },
            ],
          });

          if (savedCheckpoint) {
            sections.push({
              title: '未完成的导入任务',
              blocks: [
                {
                  type: 'hero-banner',
                  title: savedCheckpoint.playlistName || '恢复断点歌单',
                  subtitle: `进度 ${savedCheckpoint.cursor} / ${savedCheckpoint.sourceTracks.length} 首（更新于 ${savedCheckpoint.updatedAt}）`,
                  badge: '断点快照',
                  tone: 'accent',
                  primaryAction: { label: '继续断点匹配', action: 'resumeCheckpoint' },
                  secondaryAction: { label: '直接进预览', action: 'openCheckpointPreview' },
                },
              ],
            });
          }
        }

        // ---- STEP 2: MATCHING PROGRESS & INTERACTIVE CURATION PREVIEW ----
        else if (phase === 'matching' || phase === 'ready') {
          if (phase === 'matching') {
            const matchedNow = previewItems.filter((it) => it.match && it.match.hash).length;
            sections.push({
              blocks: [
                {
                  type: 'hero-banner',
                  title: playlistName || '正在匹配曲库',
                  subtitle: `${sourceLabel} · 已扫描 ${matchedChecked}/${sourceTracks.length} 首`,
                  badge: `命中 ${matchedNow} 首`,
                  tone: 'indigo',
                  primaryAction: { label: '暂停并保存断点', action: 'stopTask', allowWhileBusy: true },
                },
                {
                  type: 'progress',
                  label: '正在 4 路并发智能匹配曲库与时长',
                  current: matchedChecked,
                  total: Math.max(1, sourceTracks.length),
                  detail: '每完成 25 首自动保存一次防丢快照',
                },
              ],
            });
          } else if (swapTargetIdx >= 0 && previewItems[swapTargetIdx]) {
            const targetItem = previewItems[swapTargetIdx];
            sections.push({
              title: '单曲替换纠错',
              blocks: [
                {
                  type: 'hero-banner',
                  title: `${targetItem.source.title}`,
                  subtitle: `原歌单歌手：${targetItem.source.artist || '未知'}${targetItem.source.durationSec ? ` · ${formatDuration(targetItem.source.durationSec)}` : ''}`,
                  badge: targetItem.match ? '已匹配可替换' : '手动补全',
                  tone: 'rose',
                  primaryAction: { label: '返回预览清单', action: 'closeSwapWorkbench' },
                },
                {
                  type: 'search-bar',
                  id: 'swapQueryInput',
                  placeholder: '调整关键词搜酷狗候选版本…',
                  value: swapQuery,
                  submitLabel: swapSearching ? '搜索中' : '搜索候选',
                  action: 'runSwapSearch',
                  clearAction: 'runSwapSearch',
                },
                {
                  type: 'track-list',
                  emptyText: swapSearching ? '正在拉取候选结果…' : '暂无候选，请尝试删减括号副标题再搜',
                  items: swapCandidates.map((cand, ci) => ({
                    id: `${cand.hash || ci}`,
                    title: cand.title || '未知歌曲',
                    artist: cand.artist || '未知歌手',
                    album: cand.album || '',
                    coverUrl: cand.coverUrl || '',
                    badge: '点击选用',
                    badgeTone: 'accent',
                    durationText: formatDuration(cand.duration),
                    action: 'applySwapCandidate',
                    payload: { index: ci },
                  })),
                },
              ],
            });
          } else {
            const stats = computePreviewStats();
            sections.push({
              blocks: [
                {
                  type: 'hero-banner',
                  title: playlistName || '核对导入清单',
                  subtitle: truncatedFromTotal
                    ? `原歌单共 ${truncatedFromTotal} 首，已载入前 ${MAX_IMPORT_TRACKS} 首`
                    : `${sourceLabel} · 点击任意歌曲可勾选剔除或替换版本`,
                  badge: `共 ${sourceTracks.length} 首`,
                  tone: 'indigo',
                  stats: [
                    { label: '精准匹配', value: `${stats.matchedCount}` },
                    { label: '待确认/未找到', value: `${stats.reviewCount + stats.unmatchedCount}` },
                    { label: '将写入歌单', value: `${stats.selectedCount}` },
                  ],
                  primaryAction: {
                    label: `确认导入 ${stats.selectedCount} 首`,
                    action: 'confirmImport',
                    disabled: !stats.selectedCount,
                  },
                  secondaryAction: {
                    label: '队列试听',
                    action: 'playPreviewSongs',
                    disabled: !stats.selectedCount,
                  },
                },
              ],
            });

            // Target playlist choice card
            const targetChips = [
              { id: 'target-new', label: '+ 新建云端歌单', active: targetPlaylistMode === 'new', action: 'setTargetMode', payload: { mode: 'new' } },
              ...userPlaylists.slice(0, 12).map((p) => {
                const pid = p.listId || p.id;
                return {
                  id: `pl-${pid}`,
                  label: p.name,
                  count: p.trackCount,
                  active: targetPlaylistMode === 'existing' && selectedPlaylistId === pid,
                  action: 'selectExistingTarget',
                  payload: { listId: pid },
                };
              }),
            ];

            sections.push({
              title: '目标歌单归宿',
              blocks: [
                { type: 'filter-chips', items: targetChips },
                ...(targetPlaylistMode === 'new'
                  ? [
                      {
                        type: 'text-input',
                        id: 'playlistName',
                        label: '新歌单名称',
                        placeholder: '输入云端歌单标题',
                        value: playlistName,
                        submitLabel: '确认',
                        action: 'renamePlaylist',
                      },
                    ]
                  : []),
              ],
            });

            // Preview filter & list
            const filtered = getFilteredPreviewItems();
            const shown = filtered.slice(0, previewLimit);
            sections.push({
              title: '曲目核对列表',
              blocks: [
                {
                  type: 'filter-chips',
                  items: [
                    { id: 'pf-all', label: '全部', count: previewItems.length, active: previewFilter === 'all', action: 'setPreviewFilter', payload: { filter: 'all' } },
                    { id: 'pf-sel', label: '将导入', count: stats.selectedCount, active: previewFilter === 'selected', action: 'setPreviewFilter', payload: { filter: 'selected' } },
                    { id: 'pf-rev', label: '低置信待确认', count: stats.reviewCount, active: previewFilter === 'review', action: 'setPreviewFilter', payload: { filter: 'review' } },
                    { id: 'pf-unm', label: '未找到', count: stats.unmatchedCount, active: previewFilter === 'unmatched', action: 'setPreviewFilter', payload: { filter: 'unmatched' } },
                  ],
                },
                {
                  type: 'search-bar',
                  id: 'previewSearch',
                  placeholder: '筛选歌名或歌手…',
                  value: previewKeyword,
                  submitLabel: '过滤',
                  action: 'setPreviewKeyword',
                  clearAction: 'setPreviewKeyword',
                },
                {
                  type: 'track-list',
                  emptyText: '当前筛选条件下无曲目',
                  items: shown.map((it) => {
                    const hasMatch = Boolean(it.match && it.match.hash);
                    const isLow = hasMatch && it.score < 62;
                    return {
                      id: `pv-${it.index}`,
                      title: hasMatch ? it.match.title : it.source.title,
                      artist: hasMatch ? `${it.match.artist}` : `${it.source.artist || '未知歌手'} · 原单未命中`,
                      coverUrl: (it.match && it.match.coverUrl) || '',
                      checked: hasMatch ? it.included : false,
                      badge: !hasMatch ? '未命中' : isLow ? '待核对' : '已匹配',
                      badgeTone: !hasMatch ? 'warning' : isLow ? 'accent' : 'success',
                      durationText: formatDuration((it.match && it.match.duration) || it.source.durationSec),
                      action: hasMatch ? 'toggleIncludeItem' : 'openSwapWorkbench',
                      payload: { index: it.index },
                      secondaryAction: {
                        label: hasMatch ? '替换' : '补搜',
                        icon: 'search',
                        action: 'openSwapWorkbench',
                        payload: { index: it.index },
                      },
                    };
                  }),
                },
                ...(filtered.length > shown.length
                  ? [
                      {
                        type: 'button-row',
                        buttons: [
                          {
                            id: 'morePreview',
                            label: `展开更多（还有 ${filtered.length - shown.length} 首）`,
                            action: 'expandPreview',
                            variant: 'secondary',
                          },
                        ],
                      },
                    ]
                  : []),
                {
                  type: 'button-row',
                  buttons: [
                    { id: 'resetInput', label: '重新输入其他歌单', action: 'resetToInput', variant: 'secondary' },
                    { id: 'toggleAllSel', label: '全选所有已匹配', action: 'selectAllMatched', variant: 'secondary' },
                  ],
                },
              ],
            });
          }
        }

        // ---- STEP 3: CLOUD WRITE PROGRESS & COMPLETION ----
        else if (phase === 'importing') {
          sections.push({
            blocks: [
              {
                type: 'hero-banner',
                title: `正在写入「${writeTargetLabel || playlistName}」`,
                subtitle: '30 首/批云端分片同步，支持 500 首超限自动新建分卷',
                badge: '云端写入中',
                tone: 'indigo',
              },
              {
                type: 'progress',
                label: '同步进度',
                current: writeDone,
                total: Math.max(1, writeTotal),
              },
            ],
          });
        } else if (phase === 'done') {
          const missedCount = previewItems.filter((it) => !it.match || !it.match.hash).length;
          sections.push({
            blocks: [
              {
                type: 'hero-banner',
                title: '迁入完成',
                subtitle: lastImportedSummary,
                badge: '已完成',
                tone: 'emerald',
                primaryAction: createdPlaylistId
                  ? { label: '立即打开新歌单', action: 'openCreatedPlaylist' }
                  : { label: '继续导入新歌单', action: 'resetToInput' },
                secondaryAction: { label: '播放导入歌曲', action: 'playLastImported' },
              },
              {
                type: 'button-row',
                buttons: [
                  ...(missedCount > 0
                    ? [{ id: 'copyMiss', label: `复制未匹配清单 (${missedCount})`, action: 'copyUnmatched', variant: 'secondary' }]
                    : []),
                  { id: 'nextImport', label: '再导一张歌单', action: 'resetToInput', variant: 'primary' },
                ],
              },
            ],
          });
        }

        if (history.length > 0 && (phase === 'idle' || phase === 'done')) {
          sections.push({
            blocks: [
              {
                type: 'collapsible',
                id: 'importHistory',
                title: '最近导入记录',
                summary: `${history.length} 条`,
                blocks: [
                  {
                    type: 'steps',
                    items: history.slice(0, 6).map((h) => ({
                      label: h.name || '导入歌单',
                      status: 'success',
                      detail: `${h.matched}/${h.total} · ${h.at}`,
                    })),
                  },
                ],
              },
            ],
          });
        }

        return { sections };
      },

      async onAction(action, payload) {
        if (action === 'switchPlatform') {
          platform = String((payload && payload.value) || 'netease');
          errorMessage = '';
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'startImportParse') {
          await runParseAndMatch((payload && payload.value) || rawInput);
          return;
        }
        if (action === 'stopTask') {
          stopRequested = true;
          ctx.ui.toast('已请求停止并保留当前进度');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'resumeCheckpoint' && savedCheckpoint) {
          const mySeq = ++runSeq;
          stopRequested = false;
          platform = savedCheckpoint.platform || 'netease';
          rawInput = savedCheckpoint.rawInput || '';
          sourceLabel = savedCheckpoint.sourceLabel || '断点恢复';
          playlistName = savedCheckpoint.playlistName || '导入歌单';
          sourceTracks = savedCheckpoint.sourceTracks || [];
          await runMatchLoop(mySeq, Number(savedCheckpoint.cursor || 0), savedCheckpoint.results || []);
          return;
        }
        if (action === 'openCheckpointPreview' && savedCheckpoint) {
          platform = savedCheckpoint.platform || 'netease';
          rawInput = savedCheckpoint.rawInput || '';
          sourceLabel = savedCheckpoint.sourceLabel || '断点恢复';
          playlistName = savedCheckpoint.playlistName || '导入歌单';
          sourceTracks = savedCheckpoint.sourceTracks || [];
          previewItems = sourceTracks.map((src, idx) => {
            const prev = savedCheckpoint.results[idx];
            return {
              index: idx,
              source: src,
              match: (prev && prev.match) || null,
              score: Number((prev && prev.score) || 0),
              included: prev ? Boolean(prev.included) : false,
            };
          });
          matchedChecked = Number(savedCheckpoint.cursor || sourceTracks.length);
          phase = 'ready';
          await loadUserPlaylistsSilent();
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'toggleDedupe') {
          await savePrefs({ dedupeTracks: !prefs.dedupeTracks });
          return;
        }
        if (action === 'togglePrivate') {
          await savePrefs({ createPrivate: !prefs.createPrivate });
          return;
        }
        if (action === 'toggleGentleMode') {
          await savePrefs({ gentleMode: !prefs.gentleMode });
          return;
        }
        if (action === 'setTargetMode') {
          targetPlaylistMode = 'new';
          selectedPlaylistId = '';
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'selectExistingTarget') {
          targetPlaylistMode = 'existing';
          selectedPlaylistId = String((payload && payload.listId) || '');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'renamePlaylist') {
          playlistName = String((payload && payload.value) || '').trim() || playlistName;
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'setPreviewFilter') {
          previewFilter = String((payload && payload.filter) || 'all');
          previewLimit = PREVIEW_PAGE_SIZE;
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'setPreviewKeyword') {
          previewKeyword = String((payload && payload.value) || '').trim();
          previewLimit = PREVIEW_PAGE_SIZE;
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'expandPreview') {
          previewLimit += PREVIEW_PAGE_SIZE;
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'toggleIncludeItem') {
          const idx = Number((payload && payload.index) ?? -1);
          if (previewItems[idx] && previewItems[idx].match) {
            previewItems[idx] = { ...previewItems[idx], included: !previewItems[idx].included };
            ctx.ui.refreshPanel();
          }
          return;
        }
        if (action === 'selectAllMatched') {
          previewItems = previewItems.map((it) => (it.match && it.match.hash ? { ...it, included: true } : it));
          ctx.ui.toast('已勾选全部匹配歌曲');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'openSwapWorkbench') {
          const idx = Number((payload && payload.index) ?? -1);
          if (previewItems[idx]) {
            swapTargetIdx = idx;
            const s = previewItems[idx].source;
            swapQuery = s.artist ? `${s.title} ${s.artist}` : s.title;
            swapCandidates = [];
            ctx.ui.refreshPanel();
            void searchSwapCandidates(swapQuery);
          }
          return;
        }
        if (action === 'closeSwapWorkbench') {
          swapTargetIdx = -1;
          swapCandidates = [];
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'runSwapSearch') {
          await searchSwapCandidates((payload && payload.value) || '');
          return;
        }
        if (action === 'applySwapCandidate') {
          const ci = Number((payload && payload.index) ?? -1);
          const cand = swapCandidates[ci];
          if (swapTargetIdx >= 0 && previewItems[swapTargetIdx] && cand && cand.hash) {
            previewItems[swapTargetIdx] = {
              ...previewItems[swapTargetIdx],
              match: cand,
              score: 100,
              included: true,
            };
            ctx.ui.haptic('success');
            ctx.ui.toast(`已替换为「${cand.title}」`);
            swapTargetIdx = -1;
            swapCandidates = [];
            ctx.ui.refreshPanel();
          }
          return;
        }
        if (action === 'confirmImport') {
          await executeImportConfirm();
          return;
        }
        if (action === 'playPreviewSongs') {
          const list = collectSelectedSongs();
          if (list.length) await ctx.player.playTracks(list, 0);
          return;
        }
        if (action === 'playLastImported') {
          if (lastImportedSongs.length) await ctx.player.playTracks(lastImportedSongs, 0);
          return;
        }
        if (action === 'openCreatedPlaylist') {
          if (createdPlaylistId) ctx.ui.openPlaylist?.(createdPlaylistId);
          return;
        }
        if (action === 'copyUnmatched') {
          const missed = previewItems
            .filter((it) => !it.match || !it.match.hash)
            .map((it) => (it.source.artist ? `${it.source.title} - ${it.source.artist}` : it.source.title));
          if (missed.length) {
            await ctx.ui.copy(missed.join('\n'));
            ctx.ui.toast(`已复制 ${missed.length} 首未匹配曲目清单`);
          }
          return;
        }
        if (action === 'resetToInput') {
          phase = 'idle';
          errorMessage = '';
          swapTargetIdx = -1;
          ctx.ui.refreshPanel();
        }
      },
    });
  },
});
