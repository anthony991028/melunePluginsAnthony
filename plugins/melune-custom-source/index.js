// melune-custom-source v2.0.0 (melune-ext/v1)
// Import LX Music style source scripts (.js) directly, run them in a sandboxed shim,
// and bridge their `musicUrl` capability into melune's audio.resolver fallback.
// Also keeps the v1 JSON-config mode for backward compatibility.
// Scope notice: replaces ONLY the playable URL. Home / search / playlists stay on KuGou.

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const SCRIPTS_KEY = 'lxScripts.v1';
    const SOURCES_KEY = 'sources.v1';
    const PREFS_KEY = 'prefs.v1';
    const PINNED_KEY = 'pinned.v1';
    const PINNED_TTL_MS = 8 * 60 * 1000;
    const MOBILE_UA =
      'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
    const UNWANTED_RE = /(伴奏|卡拉ok|karaoke|instrumental|off\s*vocal|纯音乐版|dj版|dj\s*remix|慢摇|喊麦|翻唱|cover|live版|现场版)/i;

    let lxScripts = [];       // [{ id, name, version, code, sources, enabled, url }]
    let sources = [];         // v1 JSON configs
    let prefs = { autoFallback: true, preferCustom: true, maxCandidates: 8, verifyUrl: true, onlyNetease: true };
    let pinnedMap = {};
    let phase = 'idle';
    let testResult = '';
    let qualityProbeResult = '';
    let lastDiag = '';
    const lxRuntimes = new Map(); // scriptId -> { code, handler, sources }
    const resolveMetaById = new Map(); // candidate.id -> { platform, sourceTag }

    // ---------- persistence ----------
    try {
      const saved = await ctx.storage.get(SCRIPTS_KEY, []);
      lxScripts = Array.isArray(saved) ? saved : [];
    } catch { lxScripts = []; }
    try {
      const saved = await ctx.storage.get(SOURCES_KEY, []);
      sources = Array.isArray(saved) ? saved : [];
    } catch { sources = []; }
    try {
      const savedPrefs = await ctx.storage.get(PREFS_KEY, null);
      if (savedPrefs && typeof savedPrefs === 'object') prefs = { ...prefs, ...savedPrefs };
    } catch { /* ignore */ }
    try {
      const savedPins = await ctx.storage.get(PINNED_KEY, {});
      pinnedMap = savedPins && typeof savedPins === 'object' ? savedPins : {};
    } catch { pinnedMap = {}; }

    // ---------- generic helpers ----------
    function normalizeText(val) {
      return String(val == null ? '' : val)
        .replace(/<[^>]*>/g, '')
        .replace(/[（(][^）)]*[）)]/g, '')
        .replace(/[\s\-_'’"”、，,·.]+/g, '')
        .toLowerCase()
        .trim();
    }
    function decodeHtml(input) {
      return String(input == null ? '' : input)
        .replace(/&amp;/g, '&').replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
    }
    function parseDuration(raw) {
      if (raw == null || raw === '') return 0;
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return n > 10000 ? Math.round(n / 1000) : Math.round(n);
    }
    function parseQuality(raw) {
      const v = String(raw == null ? '' : raw).toLowerCase();
      if (/hires|hi-res|flac24bit|atmos|master|flac|lossless|sq|999/.test(v)) {
        return /hires|hi-res|flac24bit|atmos|master/.test(v) ? 'high' : 'flac';
      }
      if (/high|hq|320|exhigh/.test(v)) return '320';
      if (/128|128k/.test(v)) return '128';
      return '320';
    }
    function getByPath(obj, dotPath) {
      if (!dotPath || typeof dotPath !== 'string') return undefined;
      let cur = obj;
      for (const part of dotPath.split('.')) {
        if (cur == null || typeof cur !== 'object') return undefined;
        cur = cur[part];
      }
      return cur;
    }
    function renderTemplate(tpl, vars) {
      if (tpl == null) return '';
      let out = typeof tpl === 'string' ? tpl : String(tpl);
      out = out.replace(/\{(keyword|title|artist|album|id|quality|duration)\}/g, (_m, key) => {
        const v = vars[key] == null ? '' : String(vars[key]);
        return encodeURIComponent(v);
      });
      return out;
    }
    function renderBody(body, vars) {
      if (body == null) return undefined;
      if (typeof body === 'string') return renderTemplate(body, vars);
      if (Array.isArray(body)) return body.map((x) => renderBody(x, vars));
      if (typeof body === 'object') {
        const out = {};
        for (const k of Object.keys(body)) out[k] = renderBody(body[k], vars);
        return out;
      }
      return body;
    }
    function getTrackKey(song) {
      if (song.hash) return `hash:${String(song.hash).toLowerCase()}`;
      if (song.id) return `id:${song.id}`;
      return `meta:${normalizeText(song.artist)}:${normalizeText(song.title)}`;
    }
    function isSafeUrl(url) {
      return /^https?:\/\//i.test(String(url || '').trim());
    }
    function extractUrls(payload) {
      const urls = [];
      const visit = (val) => {
        if (!val) return;
        if (typeof val === 'string') {
          const t = val.trim();
          if (isSafeUrl(t) && !urls.includes(t)) urls.push(t);
          return;
        }
        if (Array.isArray(val)) { val.forEach(visit); return; }
        if (typeof val === 'object') {
          for (const k of ['url', 'url320', 'url128', 'play_url', 'playUrl', 'backupUrl', 'backup_url', 'musicUrl', 'src', 'link', 'data', 'info']) {
            if (val[k]) visit(val[k]);
          }
        }
      };
      visit(payload);
      return urls;
    }
    function scoreCandidate(target, cand) {
      const a = normalizeText(target.title);
      const b = normalizeText(cand.title);
      if (!a || !b) return 0;
      let titleScore = 0;
      if (!UNWANTED_RE.test(target.title) && UNWANTED_RE.test(cand.title)) titleScore = 0.12;
      else if (a === b) titleScore = 1;
      else if (a.includes(b) || b.includes(a)) {
        const ratio = Math.min(a.length, b.length) / Math.max(a.length, b.length);
        titleScore = ratio >= 0.55 ? 0.9 : 0.74;
      } else {
        const setA = new Set(a); const setB = new Set(b);
        let inter = 0;
        for (const ch of setA) if (setB.has(ch)) inter += 1;
        const union = setA.size + setB.size - inter;
        titleScore = union > 0 ? inter / union : 0;
      }
      if (titleScore < 0.45) return 0;
      let artistScore = 0;
      const artA = normalizeText(target.artist);
      const artB = normalizeText(cand.artist);
      const combined = `${artB} ${b}`;
      if (!artA) artistScore = 0.6;
      else if (!artB) artistScore = combined.includes(artA) ? 0.78 : 0.2;
      else if (artA === artB) artistScore = 1;
      else {
        const partsA = String(target.artist || '').split(/[/、&,，;；\s]+/).map(normalizeText).filter(Boolean);
        const partsB = String(cand.artist || '').split(/[/、&,，;；\s]+/).map(normalizeText).filter(Boolean);
        for (const pa of partsA) {
          if (partsB.some((pb) => pa === pb || pa.includes(pb) || pb.includes(pa)) || combined.includes(pa)) {
            artistScore = 0.92; break;
          }
        }
      }
      let durScore = 0.65;
      if (target.duration > 0 && cand.duration > 0) {
        const diff = Math.abs(target.duration - cand.duration);
        if (diff <= 3) durScore = 1;
        else if (diff <= 8) durScore = 0.84;
        else if (diff <= 15) durScore = 0.58;
        else if (diff <= 30) durScore = 0.25;
        else durScore = 0;
      }
      return Number((titleScore * 0.55 + artistScore * 0.3 + durScore * 0.15).toFixed(3));
    }
    // Soft reachability check: only reject URLs that are clearly an error page or a
    // hard HTTP failure. Network timeouts / CDN quirks are tolerated — the player will
    // report a real failure if the URL is genuinely bad. Over-strict checks here used to
    // kill valid audio URLs (missing Range support, unusual content-type).
    async function verifyReachable(url, headers = {}) {
      if (!prefs.verifyUrl || !isSafeUrl(url)) return true;
      try {
        const res = await ctx.http.request({
          method: 'GET', url,
          headers: { 'User-Agent': MOBILE_UA, Range: 'bytes=0-1023', ...headers },
          responseType: 'base64', connectTimeoutMs: 3000, readTimeoutMs: 3500, followRedirects: true,
        });
        const status = Number(res && res.status || 0);
        // Accept any 2xx (200/206/416-from-Range are all fine); reject only hard failures.
        if (status >= 400) return false;
        const ct = String((res.headers && res.headers['content-type']) || '').toLowerCase();
        const looksLikeErrorPage = /text\/html|application\/json|text\/plain/.test(ct)
          && !/audio|video|octet-stream|mpeg|mp4|flac|wav/.test(ct);
        if (looksLikeErrorPage) {
          const body = String(res.body || '');
          if (/\{|\"code\"|<html|错误|失败|error/i.test(body.slice(0, 200))) return false;
        }
        return true;
      } catch {
        return true; // tolerate network noise; let the player decide
      }
    }

    // ================= LX SCRIPT RUNTIME =================
    // LX scripts assume Node-style Buffer semantics. In particular helloworld builds its
    // X-Token with `from(JSON.stringify(payload), 'utf-8')` then `bufToString(buf, 'base64')`.
    // The old shim returned the raw JSON for that call, so every platform API was rejected.
    const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    function bytesToBase64(bytes) {
      let out = '';
      for (let i = 0; i < bytes.length; i += 3) {
        const b0 = bytes[i];
        const b1 = bytes[i + 1];
        const b2 = bytes[i + 2];
        out += B64_CHARS[b0 >> 2];
        out += B64_CHARS[((b0 & 3) << 4) | ((b1 == null ? 0 : b1) >> 4)];
        out += b1 == null ? '=' : B64_CHARS[((b1 & 15) << 2) | ((b2 == null ? 0 : b2) >> 6)];
        out += b2 == null ? '=' : B64_CHARS[b2 & 63];
      }
      return out;
    }
    function base64ToBytes(str) {
      const clean = String(str == null ? '' : str)
        .replace(/[\r\n\s]/g, '')
        .replace(/-/g, '+')
        .replace(/_/g, '/');
      const out = [];
      for (let i = 0; i < clean.length; i += 4) {
        const c0 = B64_CHARS.indexOf(clean[i]);
        const c1 = B64_CHARS.indexOf(clean[i + 1]);
        if (c0 < 0 || c1 < 0) break;
        out.push((c0 << 2) | (c1 >> 4));
        const c2 = B64_CHARS.indexOf(clean[i + 2]);
        const c3 = B64_CHARS.indexOf(clean[i + 3]);
        if (c2 >= 0) out.push(((c1 & 15) << 4) | (c2 >> 2));
        if (c3 >= 0) out.push(((c2 & 3) << 6) | c3);
      }
      return Uint8Array.from(out);
    }
    function toBytes(value, encoding) {
      if (value instanceof Uint8Array) return new Uint8Array(value);
      if (Array.isArray(value)) return Uint8Array.from(value);
      if (value && typeof value === 'object' && value._bytes instanceof Uint8Array) return new Uint8Array(value._bytes);
      const enc = String(encoding || 'utf8').toLowerCase();
      if (enc === 'base64' || enc === 'base64url') {
        try { return base64ToBytes(value); } catch { /* fall through */ }
      }
      return new TextEncoder().encode(String(value == null ? '' : value));
    }
    function bufferFrom(value, encoding) {
      const bytes = toBytes(value, encoding);
      return {
        _bytes: bytes,
        length: bytes.length,
        toString(enc) {
          const e = String(enc || 'utf8').toLowerCase();
          if (e === 'base64') return bytesToBase64(bytes);
          if (e === 'base64url') return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
          if (e === 'hex') return Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
          try { return new TextDecoder().decode(bytes); } catch { return String(value == null ? '' : value); }
        },
      };
    }
    function bufferToString(buf, encoding) {
      if (buf == null) return '';
      if (buf._bytes instanceof Uint8Array) return bufferFrom(buf._bytes).toString(encoding);
      if (typeof buf.toString === 'function') return buf.toString(encoding);
      return String(buf);
    }

    function runLxScript(code, scriptId) {
      const EVENT_NAMES = {
        inited: 'inited', request: 'request', skill: 'skill',
        musicUrl: 'musicUrl', musicInfo: 'musicInfo', lyric: 'lyric', pic: 'pic',
      };
      const state = { handler: null, sources: null };

      const lxRequest = (url, opts = {}, callback) => {
        const method = String(opts.method || 'GET').toUpperCase();
        const headers = { 'User-Agent': MOBILE_UA, ...(opts.headers || {}) };
        const body = opts.body !== undefined
          ? (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body))
          : undefined;
        ctx.http.request({
          method, url, headers,
          ...(body !== undefined ? { body } : {}),
          connectTimeoutMs: 4200, readTimeoutMs: 10000, followRedirects: true,
        }).then((res) => {
          try {
            callback(null, {
              body: typeof res.body === 'string' ? res.body : JSON.stringify(res.body || ''),
              statusCode: res.status, status: res.status,
              url: res.url || url, headers: res.headers || {},
            });
          } catch (e) { callback(e); }
        }).catch((e) => callback(e instanceof Error ? e : new Error(String(e))));
      };

      const lxShim = {
        EVENT_NAMES,
        request: lxRequest,
        on: (name, handler) => {
          if (name === EVENT_NAMES.request && typeof handler === 'function') state.handler = handler;
        },
        send: (name, payload) => {
          if (name === EVENT_NAMES.inited && payload && payload.sources) state.sources = payload.sources;
        },
        utils: {
          buffer: {
            from: bufferFrom,
            bufToString: bufferToString,
            byteLength: (str, enc) => toBytes(str, enc).length,
          },
        },
        env: { platform: 'android', version: '1.0.0' },
      };

      const prev = typeof globalThis !== 'undefined' ? globalThis.lx : undefined;
      try {
        if (typeof globalThis !== 'undefined') globalThis.lx = lxShim;
        const fn = new Function(
          'globalThis', 'module', 'exports', 'defineMelunePlugin',
          `"use strict";\n${code}\n`,
        );
        fn(globalThis, { exports: {} }, {}, (d) => d);
      } catch (e) {
        ctx.log('error', `LX 脚本 ${scriptId} 执行失败: ${e && e.message ? e.message : String(e)}`);
      } finally {
        if (typeof globalThis !== 'undefined') {
          if (prev === undefined) delete globalThis.lx;
          else globalThis.lx = prev;
        }
      }
      return state;
    }

    function ensureRuntime(script) {
      let rt = lxRuntimes.get(script.id);
      if (!rt || rt.code !== script.code) {
        const state = runLxScript(script.code, script.id);
        rt = { code: script.code, handler: state.handler, sources: state.sources || script.sources || {} };
        lxRuntimes.set(script.id, rt);
      }
      return rt;
    }

    // ---- Netease songid bridge ----
    // helloworld's `wy` platform needs a real Netease Cloud song id; melune songs only
    // carry a KuGou hash. Netease exposes a NO-LOGIN, NO-ENCRYPTION suggest endpoint that
    // returns song ids directly, callable via ctx.http.getJson. We resolve the id by
    // title (+ artist) and cache it, then inject it into the LX musicInfo for `wy`.
    // This is what makes "点网易云" actually play the correct track instead of falling
    // back to the咪咕 keyword search (which returns DJ/cover versions).
    // Fallback: the suggest endpoint fails for punctuation-heavy SHORT titles (e.g.
    // "G.T.R." returns unrelated songs), while the full `api/search/get/web` search
    // finds them. Both are no-login, no-encryption.
    const neteaseIdCache = new Map(); // "title|artist" -> { id, at }
    const NETEASE_ID_TTL = 30 * 60 * 1000;
    const norm = (s) => String(s || '').toLowerCase().replace(/[\s　]+/g, '').replace(/[（(].*?[)）]/g, '').trim();
    // Build a SHORT, clean search query. The suggest endpoint returns 0 results when fed
    // long composite strings like "我能找到你 (Feat. 万妮达Vinida) 谢帝 / 万妮达Vinida".
    const cleanWord = (s) => String(s || '')
      .replace(/[（(][^)）]*[)）]/g, ' ')
      .replace(/\bfeat\.?\b[\s\S]*$/i, ' ')
      .replace(/[/\、&＆|;,，]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const firstArtist = (s) => cleanWord(s).split(' ').filter(Boolean)[0] || '';
    async function resolveNeteaseId(song) {
      const title = norm(song.title || song.name);
      const artist = norm(song.artist || song.singer);
      if (!title) return '';
      const ck = `${title}|${artist}`;
      const hit = neteaseIdCache.get(ck);
      if (hit && Date.now() - hit.at < NETEASE_ID_TTL) return hit.id;
      const cleanTitle = cleanWord(song.title || song.name);
      const primary = firstArtist(song.artist || song.singer);
      const queries = [];
      if (cleanTitle && primary) queries.push(`${cleanTitle} ${primary}`);
      if (cleanTitle) queries.push(cleanTitle);
      const headers = { 'User-Agent': MOBILE_UA, Referer: 'https://music.163.com/' };
      // Two endpoints, in order: fast suggest first, then full search (handles "G.T.R.").
      const endpoints = [
        (q) => `https://music.163.com/api/search/suggest/web?s=${q}&limit=10`,
        (q) => `https://music.163.com/api/search/get/web?s=${q}&type=1&offset=0&limit=30`,
      ];
      let bestOverall = null;
      for (const makeUrl of endpoints) {
        for (const query of queries) {
          try {
            const q = encodeURIComponent(query);
            const data = await ctx.http.getJson(makeUrl(q), headers, 6000);
            const list = (data && data.result && data.result.songs) || [];
            let best = null;
            for (const s of list) {
              const st = norm(s.name);
              // Full-search results put all artists in `artists`; score against every
              // artist, not just the first, so multi-artist tracks (G.T.R.) still match.
              const artistNames = Array.isArray(s.artists)
                ? s.artists.map((a) => norm(a && a.name)).filter(Boolean)
                : [norm((s.artists && s.artists[0] && s.artists[0].name) || s.artist)].filter(Boolean);
              let score = 0;
              if (st === title || st.indexOf(title) === 0) score += 100;
              else if (st.indexOf(title) >= 0 || title.indexOf(st) >= 0) score += 50;
              if (artist && artistNames.length) {
                const joined = artistNames.join('/');
                if (artistNames.some((a) => a === artist) || joined === artist) score += 40;
                else if (artistNames.some((a) => a && (joined.indexOf(a) >= 0 || artist.indexOf(a) >= 0 || a.indexOf(artist) >= 0))) score += 20;
                else if (primary && artistNames.some((a) => a === norm(primary))) score += 20;
              }
              if (score > (best ? best.score : 0)) best = { id: s.id, score };
            }
            if (best && best.score > (bestOverall ? bestOverall.score : 0)) bestOverall = best;
            // Only accept a confident match to avoid playing a wrong song.
            if (bestOverall && bestOverall.score >= 50 && bestOverall.id) {
              const id = String(bestOverall.id);
              neteaseIdCache.set(ck, { id, at: Date.now() });
              return id;
            }
          } catch (e) {
            ctx.log('warn', `网易云 songid 解析失败: ${e && e.message ? e.message : String(e)}`);
          }
        }
      }
      return '';
    }

    // Build an LX musicInfo for a SPECIFIC source platform.
    // - `kg`: the KuGou hash is a real ID there, so fill the whole KuGou id family.
    // - `wy`: inject a real Netease song id resolved via the no-login suggest endpoint.
    // - other platforms: leave ids empty so keyword APIs can still try.
    async function songToLxMusicInfo(song, source) {
      const info = {
        name: song.title || '', songname: song.title || '', title: song.title || '',
        artist: song.artist || '', singer: song.artist || '', album: song.album || '',
        duration: song.duration || 0,
      };
      if (source === 'kg') {
        info.hash = song.hash || '';
        info.mixSongId = song.mixSongId || '';
        info.songmid = song.songmid || info.hash;
        info.rid = song.rid || info.hash;
        info.id = song.id || info.hash;
        info.songId = song.songId || song.id || '';
      } else if (source === 'wy') {
        const nid = await resolveNeteaseId(song);
        if (nid) {
          // helloworld wy idField = ['hash','songmid','id'] (and songId on the 103 api).
          // Fill every variant with the Netease song id so all its wy APIs can use it.
          info.hash = nid;
          info.songmid = nid;
          info.id = nid;
          info.songId = nid;
          info.rid = nid;
          info.musicId = nid;
        }
      }
      return info;
    }

    function qualityToLx(quality) {
      if (quality === 'high') return 'hires';
      if (quality === 'flac') return 'flac';
      if (quality === '128') return '128k';
      return '320k';
    }

    // “仅网易云”开关：多平台 LX 脚本（如 helloworld）里只放行 wy。
    // 候选面板、自动选源、失败兜底都走这里，酷狗/QQ/酷我/咪咕等一律不出现。
    // 关闭开关即可恢复脚本声明的全部平台。
    function allowedLxPlatforms(meta) {
      const keys = Object.keys(meta || {}).filter((k) => {
        if (k === 'local') return false;
        const m = meta[k] || {};
        return (Array.isArray(m.qualitys) && m.qualitys.length) || (m.actions || []).includes('musicUrl');
      });
      return prefs.onlyNetease ? keys.filter((k) => k === 'wy') : keys;
    }

    // Resolve a playable URL via an LX script. If `onlySource` is set, try just that
    // platform (used when the user taps a specific candidate in the source sheet).
    async function lxResolve(script, song, quality, onlySource) {
      const rt = ensureRuntime(script);
      if (!rt.handler) return null;
      const available = rt.sources || {};
      // “仅网易云”模式下拦截一切非 wy 调用（含历史候选、自动选源、灰曲兜底）。
      if (prefs.onlyNetease && onlySource && onlySource !== 'wy') {
        lastDiag = `${onlySource} 已禁用：当前仅启用网易云`;
        return null;
      }
      const candidates = onlySource ? [onlySource] : allowedLxPlatforms(available);
      if (!onlySource) {
        // kg first: KuGou hash is a real ID there, so it has the best hit rate.
        candidates.sort((a, b) => (a === 'kg' ? -1 : b === 'kg' ? 1 : 0));
      }

      const lxQuality = qualityToLx(quality);
      const notes = [];
      for (const source of candidates) {
        const meta = available[source] || {};
        const qList = Array.isArray(meta.qualitys) && meta.qualitys.length ? meta.qualitys : [lxQuality];
        const q = qList.includes(lxQuality) ? lxQuality : (qList.includes('320k') ? '320k' : qList[0]);
        if (!q) continue;
        // Per-source musicInfo: kg gets KuGou hash, wy gets a resolved Netease song id.
        const musicInfo = await songToLxMusicInfo(song, source);
        try {
          const result = await rt.handler({
            source, action: 'musicUrl', info: { type: q, musicInfo },
          });
          let url = typeof result === 'string' ? result.trim() : extractUrls(result)[0];
          if (!isSafeUrl(url)) {
            notes.push(`${source}:无地址`);
            continue;
          }
          // Android 9+ blocks cleartext HTTP. Netease CDN (m7xx.music.126.net) serves
          // the same file over HTTPS, so upgrade http->https for those hosts.
          if (/^http:\/\//i.test(url) && /music\.126\.net/i.test(url)) {
            url = 'https://' + url.slice(7);
          }
          if (!(await verifyReachable(url))) {
            notes.push(`${source}:验活失败`);
            continue;
          }
          lastDiag = `成功：${script.name} / ${meta.name || source} / ${q}`;
          return {
            url, quality: parseQuality(q),
            sourceTag: `音源管理 · ${meta.name || source}`,
            platform: source,
          };
        } catch (e) {
          const msg = e && e.message ? e.message : String(e);
          const detail = String(msg).replace(/\s+/g, ' ').slice(0, 90);
          ctx.log('warn', `LX ${script.name}/${source} 解析失败: ${msg}`);
          notes.push(`${source}:${detail}`);
        }
      }
      if (onlySource) lastDiag = `${onlySource} 失败：${notes.join(' / ') || '无返回'}`;
      else if (notes.length) lastDiag = `全部失败：${notes.slice(0, 4).join(' / ')}`;
      return null;
    }

    // Detect the real audio format of a URL from its path / content-type.
    function detectAudioFormat(url, contentType) {
      const path = String(url || '').split(/[?#]/)[0].toLowerCase();
      if (/\.flac$/.test(path)) return 'FLAC 无损';
      if (/\.(m4a|aac)$/.test(path)) return 'M4A/AAC';
      if (/\.mp3$/.test(path)) return 'MP3';
      if (/\.(wav|ape|alac|dsf)$/.test(path)) return '无损';
      const ct = String(contentType || '').toLowerCase();
      if (/flac|x-flac/.test(ct)) return 'FLAC 无损';
      if (/mpeg|mp3/.test(ct)) return 'MP3';
      if (/mp4|m4a|aac/.test(ct)) return 'M4A/AAC';
      return '音频';
    }

    // Probe every quality tier a script declares and report what each one ACTUALLY
    // returns (format, file size, boolean lossless). helloworld internally falls back
    // (e.g. flac -> 320k) when a tier is unavailable, so we inspect the returned URL
    // rather than trusting the requested tier.
    async function probeQualities(script, song) {
      const rt = ensureRuntime(script);
      const lines = [];
      if (!rt.handler) return [`${script.name}：未注册处理器`];
      const platforms = allowedLxPlatforms(rt.sources);
      if (!platforms.length) return [`${script.name}：无可用平台（仅网易云模式下该脚本不含 wy）`];
      for (const source of platforms) {
        const meta = (rt.sources || {})[source] || {};
        lines.push(`${script.name} · ${meta.name || source}`);
        const declared = Array.isArray(meta.qualitys) && meta.qualitys.length
          ? meta.qualitys
          : ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'master'];
        // Probe all common tiers so the user sees the full range, not just declared ones.
        const tiers = Array.from(new Set([
          ...['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'master'],
          ...declared,
        ]));
        const musicInfo = await songToLxMusicInfo(song, source);
        for (const q of tiers) {
          try {
            const result = await rt.handler({
              source, action: 'musicUrl', info: { type: q, musicInfo },
            });
            let url = typeof result === 'string' ? result.trim() : extractUrls(result)[0];
            if (!isSafeUrl(url)) { lines.push(`  ${q}：✗ 无地址`); continue; }
            if (/^http:\/\//i.test(url) && /music\.126\.net/i.test(url)) url = `https://${url.slice(7)}`;
            // Range request to learn the true format + total size (without downloading).
            let bytes = 0;
            let ct = '';
            try {
              const head = await ctx.http.request({
                method: 'GET', url,
                headers: { 'User-Agent': MOBILE_UA, Range: 'bytes=0-0' },
                connectTimeoutMs: 3500, readTimeoutMs: 4500, followRedirects: true,
              });
              ct = String((head.headers && head.headers['content-type']) || '');
              const cr = String((head.headers && head.headers['content-range']) || '');
              const m = /\/(\d+)\s*$/.exec(cr);
              if (m) bytes = Number(m[1]);
              else if (head.headers && head.headers['content-length']) bytes = Number(head.headers['content-length']);
            } catch { /* format still detectable from URL */ }
            const fmt = detectAudioFormat(url, ct);
            const lossless = /无损|flac/i.test(fmt);
            const sizeMb = bytes > 0 ? `${(bytes / 1048576).toFixed(1)}MB` : '';
            lines.push(`  ${q} → ${fmt}${sizeMb ? ` · ${sizeMb}` : ''}${lossless ? '  ✔可听无损' : ''}`);
          } catch (e) {
            const msg = String((e && e.message) || e).replace(/\s+/g, ' ').slice(0, 60);
            lines.push(`  ${q}：✗ ${msg}`);
          }
        }
      }
      return lines;
    }

    // ================= v1 JSON CONFIG MODE =================
    async function httpFetch(spec, vars) {
      if (!spec || typeof spec !== 'object') return null;
      const url = renderTemplate(spec.url, vars);
      if (!isSafeUrl(url)) return null;
      const headers = { 'User-Agent': MOBILE_UA, Accept: 'application/json, text/plain, */*', ...(spec.headers || {}) };
      const method = String(spec.method || 'GET').toUpperCase();
      try {
        if (method === 'POST') {
          const body = renderBody(spec.body, vars);
          const res = await ctx.http.postJson(url, body, headers, 7000);
          if (res && res.status >= 200 && res.status < 400) return res.json != null ? res.json : res.body;
          return null;
        }
        const res = await ctx.http.request({
          method: 'GET', url, headers, connectTimeoutMs: 4200, readTimeoutMs: 7000, followRedirects: true,
        });
        if (!res || res.status < 200 || res.status >= 400) return null;
        const text = String(res.body || '');
        try { return JSON.parse(text); } catch { return { raw: text }; }
      } catch { return null; }
    }

    async function searchWithSource(source, song, quality) {
      if (!source.enabled) return [];
      const searchCfg = source.search;
      if (!searchCfg) return [];
      if (searchCfg.passthrough) {
        const idFields = Array.isArray(searchCfg.idFields) && searchCfg.idFields.length
          ? searchCfg.idFields : ['hash', 'mixSongId', 'id', 'albumId'];
        let externalId = '';
        for (const f of idFields) {
          const v = song[f];
          if (v != null && String(v).trim()) { externalId = String(v).trim(); break; }
        }
        if (!externalId) return [];
        return [{
          id: `${source.id}:${externalId}`, channel: 'external', channelLabel: source.name || source.id,
          provider: 'custom', ownerPluginId: 'melune-custom-source',
          sourcePlatform: source.id, externalId,
          title: song.title || '', artist: song.artist || '', album: song.album || '',
          duration: song.duration || 0, quality: '320', score: 1,
        }];
      }
      if (!searchCfg.url) return [];
      const fields = searchCfg.fields || {};
      const vars = {
        keyword: `${song.title || ''} ${song.artist || ''}`.trim(),
        title: song.title || '', artist: song.artist || '', album: song.album || '',
      };
      const data = await httpFetch(searchCfg, vars);
      if (data == null) return [];
      let list = getByPath(data, searchCfg.listPath);
      if (!Array.isArray(list)) {
        for (const p of ['data.list', 'data.songs', 'data.result.songs', 'songs', 'list', 'result', 'data']) {
          const alt = getByPath(data, p);
          if (Array.isArray(alt)) { list = alt; break; }
        }
      }
      if (!Array.isArray(list)) return [];
      const out = [];
      for (const item of list.slice(0, 20)) {
        if (!item || typeof item !== 'object') continue;
        const pick = (key, ...fallbacks) => {
          const path = fields[key] || fallbacks[0];
          let v = path ? getByPath(item, path) : undefined;
          if (v == null) for (const f of fallbacks.slice(1)) v = getByPath(item, f);
          return v;
        };
        const id = String(pick('id', 'id', 'songid', 'song_id', 'mid', 'hash', 'rid') ?? '').trim();
        const title = decodeHtml(pick('title', 'title', 'name', 'songname', 'songName') ?? '');
        const artist = decodeHtml(pick('artist', 'artist', 'singer', 'author', 'artists') ?? '');
        const album = decodeHtml(pick('album', 'album', 'albumname', 'albumName') ?? '');
        const duration = parseDuration(pick('duration', 'duration', 'interval', 'length', 'time'));
        const directUrl = String(pick('url', 'url', 'play_url', 'musicUrl') ?? '').trim();
        if ((!id && !directUrl) || !title) continue;
        const cand = {
          id: `${source.id}:${id || normalizeText(title)}`, channel: 'external',
          channelLabel: source.name || source.id, provider: 'custom',
          ownerPluginId: 'melune-custom-source', sourcePlatform: source.id,
          externalId: id, title, artist, album, duration, quality: '320', score: 0,
          url: isSafeUrl(directUrl) ? directUrl : undefined,
        };
        cand.score = scoreCandidate(song, cand);
        if (cand.score > 0) out.push(cand);
      }
      return out;
    }

    async function resolveWithSource(cand, quality, expectedDurationSec) {
      const source = sources.find((s) => s.id === cand.sourcePlatform && s.enabled);
      if (!source || !source.resolve || !source.resolve.url) return null;
      const resolveCfg = source.resolve;
      const qMap = resolveCfg.qualityMap || {};
      const wantedQ = quality === 'high' ? 'high' : quality === 'flac' ? 'flac' : quality === '128' ? '128' : '320';
      const mappedQ = qMap[wantedQ] != null ? qMap[wantedQ] : wantedQ;
      const vars = { id: cand.externalId || '', quality: mappedQ, title: cand.title || '', artist: cand.artist || '' };
      const data = await httpFetch(resolveCfg, vars);
      if (data == null) return null;
      let urls = [];
      if (resolveCfg.urlPath) urls = extractUrls(getByPath(data, resolveCfg.urlPath));
      if (!urls.length) urls = extractUrls(data);
      if (!urls.length) return null;
      const targetDur = expectedDurationSec || cand.duration || 0;
      for (const u of urls.slice(0, 3)) {
        if (!(await verifyReachable(u))) continue;
        const rawDur = getByPath(data, 'timeLength') ?? getByPath(data, 'duration') ?? getByPath(data, 'data.duration');
        const dur = parseDuration(rawDur);
        if (targetDur >= 90 && dur > 0 && dur <= 75 && targetDur - dur >= 30) continue;
        return { url: u, quality: parseQuality(getByPath(data, 'br') ?? getByPath(data, 'bitrate') ?? '320'), sourceTag: `扩展 · ${source.name || source.id}` };
      }
      return null;
    }

    // ================= audio.resolver =================
    ctx.registerAudioResolver({
      id: 'melune-custom-source',
      label: '自定义音源',
      async getPinned(song) {
        const real = pinnedMap[getTrackKey(song)];
        if (real) return real;
        if (prefs.preferCustom && (lxScripts.some((s) => s.enabled) || sources.some((s) => s.enabled))) {
          return {
            trackKey: getTrackKey(song), channel: 'external', provider: 'custom',
            ownerPluginId: 'melune-custom-source',
            title: song.title || '', artist: song.artist || '', quality: '320', url: '', urlCachedAt: 0,
          };
        }
        return null;
      },
      async pin(song, candidate, resolvedUrl, headers) {
        const key = getTrackKey(song);
        const meta = resolveMetaById.get(candidate.id);
        const sp = String(candidate.sourcePlatform || '');
        const realPlatform = meta && meta.platform
          ? `lx:${String(sp).split(':')[1] || ''}:${meta.platform}`
          : candidate.sourcePlatform;
        pinnedMap[key] = {
          trackKey: key, channel: 'external', provider: 'custom',
          ownerPluginId: 'melune-custom-source',
          sourcePlatform: realPlatform, externalId: candidate.externalId,
          title: candidate.title, artist: candidate.artist, quality: candidate.quality || '320',
          url: resolvedUrl, headers: headers || candidate.headers, urlCachedAt: Date.now(),
        };
        await ctx.storage.set(PINNED_KEY, pinnedMap);
        ctx.ui.refreshPanel();
      },
      async unpin(song) {
        const key = getTrackKey(song);
        if (key in pinnedMap) {
          delete pinnedMap[key];
          await ctx.storage.set(PINNED_KEY, pinnedMap);
          ctx.ui.refreshPanel();
        }
      },
      async searchCandidates(song, quality) {
        const merged = [];
        // LX scripts: emit one candidate per platform. The candidate carries the script id
        // and platform in sourcePlatform, so resolveCandidate can call the exact handler.
        // URL is resolved lazily on tap (via resolveCandidate) to avoid stalling the sheet.
        for (const script of lxScripts.filter((s) => s.enabled)) {
          const rt = ensureRuntime(script);
          if (!rt.handler) continue;
          const plats = allowedLxPlatforms(rt.sources);
          // 仅网易云模式下，不含 wy 的脚本整体跳过，候选面板不会再看到它。
          if (!plats.length && prefs.onlyNetease) continue;
          const identity = {
            hash: song.hash || '', mixSongId: song.mixSongId || 0,
            id: song.id || '', songmid: song.songmid || '', rid: song.rid || '',
            songId: song.songId || song.id || '',
          };
          const common = {
            channel: 'external', provider: 'custom', ownerPluginId: 'melune-custom-source',
            // Carry the original KuGou identity so a candidate tap can reconstruct the song.
            externalId: JSON.stringify(identity), hash: identity.hash || undefined,
            title: song.title || '', artist: song.artist || '',
            album: song.album || '', duration: song.duration || 0,
            quality: '320',
          };
          // Explicit auto candidate: the ONLY option allowed to try multiple platforms.
          // 仅网易云模式下不生成，因为它会跨平台尝试已禁用的音源。
          if (!prefs.onlyNetease) {
            merged.push({
              ...common,
              id: `lx:${script.id}:auto`, channelLabel: '音源管理 · 自动选源',
              sourcePlatform: `lx:${script.id}:auto`, score: 0.9,
            });
          }
          for (const plat of plats) {
            const meta = rt.sources[plat] || {};
            merged.push({
              ...common,
              id: `lx:${script.id}:${plat}`,
              channelLabel: `音源管理 · ${meta.name || plat}`,
              sourcePlatform: `lx:${script.id}:${plat}`,
              score: 0.85,
            });
          }
        }
        const activeSources = sources.filter((s) => s.enabled && s.search && (s.search.passthrough || s.search.url));
        if (activeSources.length) {
          const settled = await Promise.allSettled(activeSources.map((s) => searchWithSource(s, song, quality)));
          for (const s of settled) if (s.status === 'fulfilled' && Array.isArray(s.value)) merged.push(...s.value);
        }
        return merged.sort((a, b) => b.score - a.score).slice(0, prefs.maxCandidates || 16);
      },
      async resolveCandidate(cand, quality, expectedDurationSec) {
        if (cand.url && isSafeUrl(cand.url)) {
          return { url: cand.url, quality: cand.quality || '320', headers: cand.headers, sourceTag: `扩展 · ${cand.channelLabel || '自定义'}` };
        }
        // LX candidate: sourcePlatform = "lx:<scriptId>:<platform>"
        const sp = String(cand.sourcePlatform || '');
        if (sp.startsWith('lx:')) {
          const parts = sp.split(':');
          const scriptId = parts[1];
          const plat = parts[2];
          const script = lxScripts.find((s) => s.id === scriptId && s.enabled);
          if (!script) return null;
          // 历史锁定/旧候选里若还带着被禁平台，直接拒绝，避免绕过开关。
          if (prefs.onlyNetease && plat !== 'wy') {
            lastDiag = `${plat} 已禁用：当前仅启用网易云`;
            ctx.ui.toast('当前仅启用网易云，其他平台已禁用');
            ctx.ui.refreshPanel();
            return null;
          }
          let identity = {};
          try { identity = JSON.parse(String(cand.externalId || '{}')) || {}; } catch { identity = {}; }
          const song = {
            title: cand.title || '', artist: cand.artist || '', album: cand.album || '',
            duration: expectedDurationSec || cand.duration || 0,
            hash: identity.hash || cand.hash || '',
            mixSongId: identity.mixSongId || 0,
            id: identity.id || '',
            songmid: identity.songmid || '',
            rid: identity.rid || '',
            songId: identity.songId || identity.id || '',
          };
          // Strict platform selection: choosing 网易云 must only use 网易云.
          // Multi-platform fallback is opt-in via the explicit "自动选源" candidate.
          const isAuto = plat === 'auto';
          const res = await lxResolve(script, song, quality, isAuto ? undefined : plat);
          if (res) {
            resolveMetaById.set(cand.id, {
              platform: res.platform || (isAuto ? 'auto' : plat),
              sourceTag: res.sourceTag,
            });
          } else {
            resolveMetaById.delete(cand.id);
          }
          ctx.ui.refreshPanel();
          return res;
        }
        return resolveWithSource(cand, quality, expectedDurationSec);
      },
      async resolveFallback(song, quality) {
        const key = getTrackKey(song);
        const pinned = pinnedMap[key];
        if (pinned && pinned.url) {
          return { url: pinned.url, quality: pinned.quality, sourceTag: '扩展 · 已锁定', headers: pinned.headers };
        }
        if (!prefs.autoFallback && !prefs.preferCustom) return null;

        for (const script of lxScripts.filter((s) => s.enabled)) {
          const resolved = await lxResolve(script, song, quality);
          if (resolved && resolved.url) return resolved;
        }

        const candidates = await Promise.allSettled(
          sources.filter((s) => s.enabled).map((s) => searchWithSource(s, song, quality)),
        );
        const flat = [];
        for (const r of candidates) if (r.status === 'fulfilled') flat.push(...r.value);
        flat.sort((a, b) => b.score - a.score);
        for (const cand of flat.slice(0, 4)) {
          const resolved = cand.url
            ? { url: cand.url, quality: cand.quality, sourceTag: `扩展 · ${cand.channelLabel || '自定义'}` }
            : await resolveWithSource(cand, quality, song.duration);
          if (resolved && resolved.url && (await verifyReachable(resolved.url, resolved.headers))) return resolved;
        }
        return null;
      },
    });

    // ================= panel =================
    function parseScriptMeta(code, fallbackName) {
      const nameMatch = /@name\s+([^\n]+)/i.exec(code);
      const verMatch = /@version\s+([^\n]+)/i.exec(code);
      const authorMatch = /@author\s+([^\n]+)/i.exec(code);
      const name = nameMatch ? decodeHtml(nameMatch[1].trim()) : fallbackName || '未命名脚本';
      return { name: name.slice(0, 40), version: verMatch ? verMatch[1].trim() : '', author: authorMatch ? authorMatch[1].trim() : '' };
    }

    async function importLxCode(code, url) {
      const meta = parseScriptMeta(code, 'LX 脚本');
      const id = `lx-${Date.now().toString(36)}`;
      const script = { id, name: meta.name, version: meta.version, author: meta.author, code, url, enabled: true };
      const state = runLxScript(code, id);
      if (!state.handler) {
        ctx.ui.toast('脚本已下载但未注册请求处理器，可能不是 LX 音源脚本');
        ctx.log('warn', `脚本 ${meta.name} 未注册 EVENT_NAMES.request handler`);
        return;
      }
      script.sources = state.sources || {};
      lxRuntimes.set(id, { code, handler: state.handler, sources: script.sources });
      lxScripts.push(script);
      await ctx.storage.set(SCRIPTS_KEY, lxScripts);
      const plats = Object.keys(script.sources).filter((k) => k !== 'local');
      ctx.ui.toast(`已导入「${meta.name}」，支持 ${plats.length} 个平台`);
      ctx.log('info', `导入 LX 脚本 ${meta.name} v${meta.version}，平台: ${plats.join(',')}`);
    }

    ctx.registerPanel({
      getBadge() {
        if (phase === 'testing') return { text: '测试中', tone: 'accent' };
        const n = lxScripts.filter((s) => s.enabled).length + sources.filter((s) => s.enabled).length;
        if (!n) return { text: '待导入', tone: 'warning' };
        return { text: `${n} 个音源`, tone: 'success' };
      },
      render() {
        const controlBlocks = [
          {
            type: 'notice', tone: prefs.onlyNetease ? 'success' : 'info', title: '音源管理',
            text: prefs.onlyNetease
              ? '当前为「仅网易云」模式：helloworld 等脚本里的酷狗/QQ/酷我/咪咕平台全部禁用，候选只显示网易云。关闭下方开关可恢复全部平台。本插件只接管播放地址。'
              : '导入 LX Music 风格脚本（.js）直接作为音源使用。候选里点具体平台只走该平台；需要跨平台尝试时点「自动选源」。本插件只接管播放地址。',
          },
          {
            type: 'toggle', id: 'toggle_only_netease', label: '仅启用网易云（禁用其他平台）',
            sub: '开启后只走 helloworld 的 wy 平台，酷狗/QQ/酷我/咪咕全部 ban 掉；关闭恢复全平台',
            value: Boolean(prefs.onlyNetease), action: 'toggle_only_netease',
          },
          {
            type: 'toggle', id: 'toggle_prefer', label: '音源优先（导入源先用）',
            sub: '开启后每首歌优先尝试导入音源，失败自动回退酷狗官方；关闭则只在灰曲/试听时换源',
            value: Boolean(prefs.preferCustom), action: 'toggle_prefer',
          },
          {
            type: 'toggle', id: 'toggle_auto', label: '灰曲自动换源',
            sub: '酷狗官方失败或仅试听时自动换源', value: Boolean(prefs.autoFallback), action: 'toggle_auto',
          },
        ];

        const sourceBlocks = [];
        for (const s of lxScripts) {
          const rt = lxRuntimes.get(s.id);
          const platKeys = rt && rt.sources ? Object.keys(rt.sources).filter((k) => k !== 'local') : [];
          sourceBlocks.push({
            type: 'collapsible', id: `lx_${s.id}`, title: s.name || s.id,
            summary: `${s.version ? 'v' + s.version + ' · ' : ''}${platKeys.length} 个平台${s.enabled ? ' · 已启用' : ' · 已停用'}`,
            defaultOpen: false,
            blocks: [
              { type: 'kv-grid', columns: 2, items: [
                { label: '类型', value: 'LX 脚本' },
                { label: '平台', value: platKeys.join('/') || '—' },
              ] },
              { type: 'button-row', buttons: [
                { id: `toggle_${s.id}`, label: s.enabled ? '停用' : '启用', action: 'toggle_lx', payload: { id: s.id }, variant: s.enabled ? 'secondary' : 'primary' },
                { id: `delete_${s.id}`, label: '删除', action: 'delete_lx', payload: { id: s.id }, variant: 'danger' },
              ] },
            ],
          });
        }
        for (const s of sources) {
          const host = (() => {
            const u = (s.resolve && s.resolve.url) || s.search.url || '';
            try { return new URL(u).host; } catch { return u || '直通模式'; }
          })();
          sourceBlocks.push({
            type: 'collapsible', id: `src_${s.id}`, title: s.name || s.id,
            summary: `${host}${s.enabled ? ' · 已启用' : ' · 已停用'}`, defaultOpen: false,
            blocks: [
              { type: 'button-row', buttons: [
                { id: `toggle_${s.id}`, label: s.enabled ? '停用' : '启用', action: 'toggle_source', payload: { id: s.id }, variant: s.enabled ? 'secondary' : 'primary' },
                { id: `delete_${s.id}`, label: '删除', action: 'delete_source', payload: { id: s.id }, variant: 'danger' },
              ] },
            ],
          });
        }
        if (!sourceBlocks.length) {
          sourceBlocks.push({ type: 'notice', tone: 'warning', text: '尚未导入音源。粘贴 LX 脚本链接即可使用。' });
        }

        const importBlocks = [
          {
            type: 'text-input', id: 'lxUrl', label: 'LX 脚本链接',
            placeholder: '粘贴 .js 直链，例如 https://.../latest.js',
            value: '', submitLabel: '导入脚本', action: 'import_lx',
            hint: '脚本在此设备本地运行，仅用于解析播放地址；请只导入你信任的来源。',
          },
          {
            type: 'text-input', id: 'lxCode', label: '或粘贴脚本源码',
            placeholder: '直接粘贴 LX 脚本 .js 源码', value: '',
            multiline: true, rows: 5, submitLabel: '导入源码', action: 'import_lx_code',
          },
          {
            type: 'text-input', id: 'testQuery', label: '连通性测试（歌名 或 歌手 歌名）',
            placeholder: '例如：银河快递 异心引力', value: '', submitLabel: '测试换源', action: 'test_search',
          },
          {
            type: 'text-input', id: 'probeQuery', label: '音质探测（看此音源各档位实际返回什么）',
            placeholder: '例如：银河快递 异心引力', value: '', submitLabel: '探测音质', action: 'probe_quality',
            hint: '逐个请求 128k/320k/flac/Hi-Res 等档位，显示实际返回的格式与文件大小；helloworld 无 VIP 也能出无损。',
          },
          {
            type: 'collapsible', id: 'legacy_import', title: '高级：JSON 配置导入',
            summary: '兼容模式，一般用户无需使用', defaultOpen: false,
            blocks: [
              { type: 'notice', tone: 'info', text: '兼容 v1 的 JSON 配置：声明 search（url + listPath + fields，或 passthrough 直通）与 resolve（url + urlPath + qualityMap）。' },
              { type: 'text-input', id: 'sourceJson', label: '粘贴 JSON 配置', placeholder: '粘贴单个 JSON 对象或数组', value: '', multiline: true, rows: 5, submitLabel: '导入 JSON', action: 'import_source' },
            ],
          },
        ];
        if (testResult) importBlocks.push({ type: 'notice', tone: 'info', text: testResult });
        if (qualityProbeResult) {
          importBlocks.push({
            type: 'notice', tone: 'success', title: '音质探测结果', text: qualityProbeResult,
          });
        }
        if (lastDiag) {
          importBlocks.push({
            type: 'notice',
            tone: /^成功/.test(lastDiag) ? 'success' : 'warning',
            title: '最近一次换源诊断',
            text: lastDiag,
          });
        }

        const pinCount = Object.keys(pinnedMap).length;
        if (pinCount) {
          importBlocks.push({
            type: 'button-row',
            buttons: [{ id: 'clear_pins', label: `清空 ${pinCount} 个锁定`, action: 'clear_pins', variant: 'danger' }],
          });
        }

        return {
          subtitle: '音源管理 · 导入 LX 脚本（播放地址仍与酷狗互通）',
          sections: [
            { title: '运行设置', blocks: controlBlocks },
            { title: '已导入音源', blocks: sourceBlocks },
            { title: '导入与测试', blocks: importBlocks },
          ],
        };
      },

      async onAction(action, payload) {
        const value = payload && typeof payload.value === 'string' ? payload.value.trim() : '';
        if (action === 'toggle_only_netease') {
          prefs = { ...prefs, onlyNetease: !prefs.onlyNetease };
          if (prefs.onlyNetease) {
            // 清掉历史锁定里非 wy 的 LX 候选，防止旧锁定绕过开关继续走咪咕等平台。
            const before = Object.keys(pinnedMap).length;
            for (const key of Object.keys(pinnedMap)) {
              const sp = String((pinnedMap[key] || {}).sourcePlatform || '');
              if (/^lx:/.test(sp) && !/^lx:[^:]+:wy$/.test(sp)) delete pinnedMap[key];
            }
            resolveMetaById.clear();
            if (Object.keys(pinnedMap).length !== before) await ctx.storage.set(PINNED_KEY, pinnedMap);
          }
          await ctx.storage.set(PREFS_KEY, prefs);
          ctx.ui.toast(prefs.onlyNetease ? '已设为仅网易云，其他平台已禁用' : '已恢复全部平台');
          ctx.ui.refreshPanel();
        } else if (action === 'toggle_prefer') {
          prefs = { ...prefs, preferCustom: !prefs.preferCustom };
          await ctx.storage.set(PREFS_KEY, prefs);
          ctx.ui.toast(prefs.preferCustom ? '已开启音源优先' : '已关闭音源优先（仅灰曲换源）');
        } else if (action === 'toggle_auto') {
          prefs = { ...prefs, autoFallback: !prefs.autoFallback };
          await ctx.storage.set(PREFS_KEY, prefs);
        } else if (action === 'toggle_lx' && payload && payload.id) {
          lxScripts = lxScripts.map((s) => (s.id === payload.id ? { ...s, enabled: !s.enabled } : s));
          await ctx.storage.set(SCRIPTS_KEY, lxScripts);
        } else if (action === 'delete_lx' && payload && payload.id) {
          lxScripts = lxScripts.filter((s) => s.id !== payload.id);
          lxRuntimes.delete(payload.id);
          await ctx.storage.set(SCRIPTS_KEY, lxScripts);
          ctx.ui.toast('已删除脚本');
        } else if (action === 'toggle_source' && payload && payload.id) {
          sources = sources.map((s) => (s.id === payload.id ? { ...s, enabled: !s.enabled } : s));
          await ctx.storage.set(SOURCES_KEY, sources);
        } else if (action === 'delete_source' && payload && payload.id) {
          sources = sources.filter((s) => s.id !== payload.id);
          await ctx.storage.set(SOURCES_KEY, sources);
          ctx.ui.toast('已删除音源');
        } else if (action === 'import_lx' && value) {
          if (!isSafeUrl(value)) {
            ctx.ui.toast('请输入 http/https 开头的脚本直链');
            return;
          }
          phase = 'testing'; ctx.ui.refreshPanel();
          const res = await ctx.http.getText(value, { 'User-Agent': MOBILE_UA }, 10000);
          phase = 'idle';
          if (!res || !res.body || res.body.length < 80) {
            ctx.ui.toast('脚本下载失败或内容过短');
            ctx.log('error', `LX 脚本下载失败: ${value}`);
            return;
          }
          await importLxCode(res.body, value);
        } else if (action === 'import_lx_code' && value) {
          await importLxCode(value, '');
        } else if (action === 'import_source' && value) {
          let parsed = null;
          try { parsed = JSON.parse(value); } catch { ctx.ui.toast('JSON 解析失败'); return; }
          const list = Array.isArray(parsed) ? parsed : [parsed];
          let added = 0, skipped = 0;
          for (const raw of list) {
            const id = String((raw && raw.id) || '').trim();
            if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id)) { skipped += 1; continue; }
            if (!raw.search || (!raw.search.passthrough && !isSafeUrl(raw.search.url))) { skipped += 1; continue; }
            const normalized = {
              id,
              name: String(raw.name || id).slice(0, 24),
              enabled: raw.enabled !== false,
              search: {
                passthrough: Boolean(raw.search.passthrough),
                idFields: Array.isArray(raw.search.idFields) ? raw.search.idFields : undefined,
                url: String(raw.search.url || ''),
                method: String(raw.search.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET',
                headers: raw.search.headers && typeof raw.search.headers === 'object' ? raw.search.headers : {},
                body: raw.search.body,
                listPath: String(raw.search.listPath || ''),
                fields: raw.search.fields && typeof raw.search.fields === 'object' ? raw.search.fields : {},
              },
              resolve: raw.resolve && isSafeUrl(raw.resolve.url)
                ? {
                    url: String(raw.resolve.url),
                    method: String(raw.resolve.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET',
                    headers: raw.resolve.headers && typeof raw.resolve.headers === 'object' ? raw.resolve.headers : {},
                    body: raw.resolve.body,
                    urlPath: String(raw.resolve.urlPath || ''),
                    qualityMap: raw.resolve.qualityMap && typeof raw.resolve.qualityMap === 'object' ? raw.resolve.qualityMap : {},
                  }
                : null,
            };
            const idx = sources.findIndex((s) => s.id === id);
            if (idx >= 0) sources[idx] = normalized; else sources.push(normalized);
            added += 1;
          }
          await ctx.storage.set(SOURCES_KEY, sources);
          ctx.ui.toast(`已导入 ${added} 个 JSON 音源${skipped ? `，跳过 ${skipped} 个无效` : ''}`);
        } else if (action === 'test_search' && value) {
          phase = 'testing'; testResult = '正在测试（可能需要 10–30 秒）…'; ctx.ui.refreshPanel();
          const lines = [];
          // Split keyword into title / artist when written as "歌手 歌名" or "歌名 歌手".
          const parts = value.split(/\s+/).filter(Boolean);
          const probeSong = { title: parts[parts.length - 1] || value, artist: parts.length > 1 ? parts[0] : '', album: '', duration: 0, hash: '', mixSongId: 0, id: '' };
          for (const script of lxScripts.filter((s) => s.enabled)) {
            try {
              const rt = ensureRuntime(script);
              const plats = allowedLxPlatforms(rt.sources);
              if (!rt.handler) { lines.push(`${script.name}：未注册处理器`); continue; }
              if (!plats.length) { lines.push(`${script.name}：无可用平台（仅网易云模式下该脚本不含 wy）`); continue; }
              // Actually try to resolve a URL, testing the keyword fallback path.
              const res = await lxResolve(script, probeSong, '320');
              if (res) lines.push(`${script.name}：✓ ${res.sourceTag}`);
              else lines.push(`${script.name}：✗ ${lastDiag.replace(/^.*?失败[：:]?/, '').slice(0, 60)}`);
            } catch (e) { lines.push(`${script.name}：测试异常 ${String(e && e.message || e).slice(0, 30)}`); }
          }
          for (const s of sources.filter((x) => x.enabled)) {
            try {
              const c = await searchWithSource(s, probeSong, '320');
              lines.push(`${s.name}：命中 ${c.length} 首`);
            } catch { lines.push(`${s.name}：测试失败`); }
          }
          testResult = lines.length ? lines.join('；') : '没有已启用的音源可测试';
          phase = 'idle'; ctx.ui.refreshPanel(); ctx.ui.toast('测试完成');
        } else if (action === 'probe_quality' && value) {
          qualityProbeResult = '正在探测各音质档位（可能需要 10–30 秒）…';
          ctx.ui.refreshPanel();
          const parts = value.split(/\s+/).filter(Boolean);
          const probeSong = {
            title: parts[parts.length - 1] || value,
            artist: parts.length > 1 ? parts[0] : '',
            album: '', duration: 0, hash: '', mixSongId: 0, id: '',
          };
          const out = [];
          for (const script of lxScripts.filter((s) => s.enabled)) {
            try { out.push(...await probeQualities(script, probeSong)); }
            catch (e) { out.push(`${script.name}：探测异常 ${String(e && e.message || e).slice(0, 30)}`); }
          }
          for (const s of sources.filter((x) => x.enabled)) {
            out.push(`${s.name}：JSON 配置源不提供音质探测`);
          }
          qualityProbeResult = out.length
            ? out.join('\n')
            : '没有已启用的 LX 音源可探测（JSON 配置源不支持）';
          ctx.ui.refreshPanel(); ctx.ui.toast('音质探测完成');
        } else if (action === 'clear_pins') {
          pinnedMap = {};
          await ctx.storage.set(PINNED_KEY, pinnedMap);
          ctx.ui.toast('已清空锁定');
        }
      },
    });
  },
});
