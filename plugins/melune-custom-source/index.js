// melune-custom-source v1.0.0 (melune-ext/v1)
// Import custom audio-source configs (JSON) and use them as an audio.resolver fallback
// for grey / trial-only KuGou tracks. Configs declare search + resolve HTTP templates.
// Scope notice: this replaces ONLY the playable URL. Home feed / search / playlists stay on KuGou.

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const SOURCES_KEY = 'sources.v1';
    const PREFS_KEY = 'prefs.v1';
    const PINNED_KEY = 'pinned.v1';
    const PINNED_TTL_MS = 8 * 60 * 1000;
    const MOBILE_UA =
      'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36';
    const UNWANTED_RE = /(伴奏|卡拉ok|karaoke|instrumental|off\s*vocal|纯音乐版|dj版|dj\s*remix|慢摇|喊麦|翻唱|cover|live版|现场版)/i;

    // Config schema (JSON, imported from user):
    // {
    //   "id": "my-source",              // unique id, ^[a-z0-9][a-z0-9._-]{1,63}$
    //   "name": "我的音源",              // display name
    //   "search": {
    //     "url": "https://api.x.com/search?q={keyword}",   // {keyword} {title} {artist} {album}
    //     "method": "GET" | "POST",
    //     "headers": { "User-Agent": "..." },
    //     "body": { "kw": "{keyword}" },                    // only for POST
    //     "listPath": "data.songs",                         // dot path to array in JSON
    //     "fields": { "id":"id", "title":"title", "artist":"artist", "album":"album",
    //                 "duration":"duration", "cover":"cover", "url":"url" },
    //     "passthrough": true            // optional: skip search, use KuGou song hash/id directly
    //                                    // (for LX-style sources that only resolve playable URL)
    //   },
    //   "resolve": {
    //     "url": "https://api.x.com/url?id={id}&br={quality}",  // {id} {quality} {title} {artist}
    //     "method": "GET" | "POST",
    //     "headers": {},
    //     "body": {},
    //     "urlPath": "data.url",            // dot path to url string (or array)
    //     "qualityMap": { "320":"320", "128":"128", "flac":"flac", "high":"hires" }
    //   }
    // }

    let sources = [];
    let prefs = { autoFallback: true, preferCustom: false, maxCandidates: 8, verifyUrl: true };
    let pinnedMap = {};
    let phase = 'idle'; // idle | testing
    let testResult = '';

    // ---------- persistence ----------
    try {
      const saved = await ctx.storage.get(SOURCES_KEY, []);
      sources = Array.isArray(saved) ? saved : [];
    } catch {
      sources = [];
    }
    try {
      const savedPrefs = await ctx.storage.get(PREFS_KEY, null);
      if (savedPrefs && typeof savedPrefs === 'object') prefs = { ...prefs, ...savedPrefs };
    } catch {
      // ignore
    }
    try {
      const savedPins = await ctx.storage.get(PINNED_KEY, {});
      pinnedMap = savedPins && typeof savedPins === 'object' ? savedPins : {};
    } catch {
      pinnedMap = {};
    }

    // ---------- helpers ----------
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
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .trim();
    }

    function parseDuration(raw) {
      if (raw == null || raw === '') return 0;
      const n = Number(raw);
      if (!Number.isFinite(n) || n <= 0) return 0;
      // API durations vary: seconds, or ms for large values
      return n > 10000 ? Math.round(n / 1000) : Math.round(n);
    }

    function parseQuality(raw) {
      const v = String(raw == null ? '' : raw).toLowerCase();
      if (/flac|hires|hi-res|lossless|sq|999/.test(v)) return 'flac';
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
        if (Array.isArray(val)) {
          val.forEach(visit);
          return;
        }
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
        const setA = new Set(a);
        const setB = new Set(b);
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
            artistScore = 0.92;
            break;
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
          method: 'GET',
          url,
          headers,
          connectTimeoutMs: 4200,
          readTimeoutMs: 7000,
          followRedirects: true,
        });
        if (!res || res.status < 200 || res.status >= 400) return null;
        const text = String(res.body || '');
        try {
          return JSON.parse(text);
        } catch {
          return { raw: text };
        }
      } catch {
        return null;
      }
    }

    async function verifyReachable(url, headers = {}) {
      if (!prefs.verifyUrl || !isSafeUrl(url)) return true;
      try {
        const res = await ctx.http.request({
          method: 'GET',
          url,
          headers: { 'User-Agent': MOBILE_UA, Range: 'bytes=0-1', ...headers },
          responseType: 'base64',
          connectTimeoutMs: 2500,
          readTimeoutMs: 2800,
          followRedirects: true,
        });
        if (res.status !== 200 && res.status !== 206) return false;
        const ct = String((res.headers && res.headers['content-type']) || '').toLowerCase();
        return !ct.includes('text/html') && !ct.includes('application/json') && !ct.includes('text/plain');
      } catch {
        return false;
      }
    }

    // ---------- source engine ----------
    async function searchWithSource(source, song, quality) {
      if (!source.enabled) return [];
      const searchCfg = source.search;
      if (!searchCfg) return [];

      // Passthrough mode: no search API. Use the incoming KuGou Song identity as candidate id.
      // Useful for LX-style sources whose API only resolves a playable URL from hash/id.
      if (searchCfg.passthrough) {
        const idFields = Array.isArray(searchCfg.idFields) && searchCfg.idFields.length
          ? searchCfg.idFields
          : ['hash', 'mixSongId', 'id', 'albumId'];
        let externalId = '';
        for (const f of idFields) {
          const v = song[f];
          if (v != null && String(v).trim()) {
            externalId = String(v).trim();
            break;
          }
        }
        if (!externalId) return [];
        const cand = {
          id: `${source.id}:${externalId}`,
          channel: 'external',
          channelLabel: source.name || source.id,
          provider: 'custom',
          sourcePlatform: source.id,
          externalId,
          title: song.title || '',
          artist: song.artist || '',
          album: song.album || '',
          duration: song.duration || 0,
          quality: '320',
          score: 1,
        };
        return [cand];
      }

      if (!searchCfg.url) return [];
      const fields = searchCfg.fields || {};
      const vars = {
        keyword: `${song.title || ''} ${song.artist || ''}`.trim(),
        title: song.title || '',
        artist: song.artist || '',
        album: song.album || '',
      };
      const data = await httpFetch(searchCfg, vars);
      if (data == null) return [];

      let list = getByPath(data, searchCfg.listPath);
      if (!Array.isArray(list)) {
        // be tolerant: try common roots if listPath missing or wrong
        for (const p of ['data.list', 'data.songs', 'data.result.songs', 'songs', 'list', 'result', 'data']) {
          const alt = getByPath(data, p);
          if (Array.isArray(alt)) {
            list = alt;
            break;
          }
        }
      }
      if (!Array.isArray(list)) return [];

      const out = [];
      for (const item of list.slice(0, 20)) {
        if (!item || typeof item !== 'object') continue;
        const pick = (key, ...fallbacks) => {
          const path = fields[key] || fallbacks[0];
          let v = path ? getByPath(item, path) : undefined;
          if (v == null) {
            for (const f of fallbacks.slice(1)) v = getByPath(item, f);
          }
          return v;
        };
        const id = String(pick('id', 'id', 'songid', 'song_id', 'mid', 'hash', 'rid') ?? '').trim();
        const title = decodeHtml(pick('title', 'title', 'name', 'songname', 'songName') ?? '');
        const artist = decodeHtml(pick('artist', 'artist', 'singer', 'author', 'artists') ?? '');
        const album = decodeHtml(pick('album', 'album', 'albumname', 'albumName') ?? '');
        const duration = parseDuration(pick('duration', 'duration', 'interval', 'length', 'time'));
        const directUrl = String(pick('url', 'url', 'play_url', 'musicUrl') ?? '').trim();
        if (!id && !directUrl) continue;
        if (!title) continue;
        const cand = {
          id: `${source.id}:${id || normalizeText(title)}`,
          channel: 'external',
          channelLabel: source.name || source.id,
          provider: 'custom',
          sourcePlatform: source.id,
          externalId: id,
          title,
          artist,
          album,
          duration,
          quality: '320',
          score: 0,
          url: isSafeUrl(directUrl) ? directUrl : undefined,
        };
        cand.score = scoreCandidate(song, cand);
        if (cand.score > 0) out.push(cand);
      }
      return out;
    }

    async function resolveWithSource(cand, quality, expectedDurationSec) {
      const source = sources.find((s) => s.id === cand.sourcePlatform && s.enabled);
      if (!source) return null;
      const resolveCfg = source.resolve;
      if (!resolveCfg || !resolveCfg.url) return null;

      const qMap = resolveCfg.qualityMap || {};
      const wantedQ = quality === 'high' ? 'high' : quality === 'flac' ? 'flac' : quality === '128' ? '128' : '320';
      const mappedQ = qMap[wantedQ] != null ? qMap[wantedQ] : wantedQ;
      const vars = {
        id: cand.externalId || '',
        quality: mappedQ,
        title: cand.title || '',
        artist: cand.artist || '',
      };
      const data = await httpFetch(resolveCfg, vars);
      if (data == null) return null;

      let urls = [];
      if (resolveCfg.urlPath) {
        const v = getByPath(data, resolveCfg.urlPath);
        urls = extractUrls(v);
      }
      if (!urls.length) urls = extractUrls(data);
      if (!urls.length) return null;

      const targetDur = expectedDurationSec || cand.duration || 0;
      for (const u of urls.slice(0, 3)) {
        if (!(await verifyReachable(u))) continue;
        // reject obvious trial snippets when API exposes real duration in payload
        const rawDur = getByPath(data, 'timeLength') ?? getByPath(data, 'duration') ?? getByPath(data, 'data.duration');
        const dur = parseDuration(rawDur);
        if (targetDur >= 90 && dur > 0 && dur <= 75 && targetDur - dur >= 30) continue;
        return {
          url: u,
          quality: parseQuality(rawDur > 10000 ? 'flac' : (getByPath(data, 'br') ?? getByPath(data, 'bitrate') ?? '320')),
          sourceTag: `扩展 · ${source.name || source.id}`,
        };
      }
      return null;
    }

    function formatTag(cand) {
      return `扩展 · ${cand.channelLabel || cand.sourcePlatform || '自定义'}`;
    }

    // ---------- audio.resolver ----------
    ctx.registerAudioResolver({
      id: 'melune-custom-source',
      label: '自定义音源',

      async getPinned(song) {
        const real = pinnedMap[getTrackKey(song)];
        if (real) return real;
        // Priority mode: report a virtual pin so the host asks this resolver BEFORE KuGou.
        // If resolveFallback later returns null, the host falls back to official KuGou normally.
        if (prefs.preferCustom && sources.some((s) => s.enabled)) {
          return {
            trackKey: getTrackKey(song),
            channel: 'external',
            provider: 'custom',
            title: song.title || '',
            artist: song.artist || '',
            quality: '320',
            url: '',
            urlCachedAt: 0,
          };
        }
        return null;
      },

      async pin(song, candidate, resolvedUrl, headers) {
        const key = getTrackKey(song);
        pinnedMap[key] = {
          trackKey: key,
          channel: 'external',
          provider: 'custom',
          sourcePlatform: candidate.sourcePlatform,
          externalId: candidate.externalId,
          title: candidate.title,
          artist: candidate.artist,
          quality: candidate.quality || '320',
          url: resolvedUrl,
          headers: headers || candidate.headers,
          urlCachedAt: Date.now(),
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
        const active = sources.filter((s) => s.enabled && s.search && (s.search.passthrough || s.search.url));
        if (!active.length) return [];
        const settled = await Promise.allSettled(active.map((s) => searchWithSource(s, song, quality)));
        const merged = [];
        for (const s of settled) {
          if (s.status === 'fulfilled' && Array.isArray(s.value)) merged.push(...s.value);
        }
        return merged.sort((a, b) => b.score - a.score).slice(0, prefs.maxCandidates || 8);
      },

      async resolveCandidate(cand, quality, expectedDurationSec) {
        if (cand.url && isSafeUrl(cand.url)) {
          return { url: cand.url, quality: cand.quality || '320', headers: cand.headers, sourceTag: formatTag(cand) };
        }
        return resolveWithSource(cand, quality, expectedDurationSec);
      },

      async resolveFallback(song, quality) {
        const key = getTrackKey(song);
        const pinned = pinnedMap[key];
        if (pinned) {
          if (pinned.url && Date.now() - pinned.urlCachedAt <= PINNED_TTL_MS) {
            return { url: pinned.url, quality: pinned.quality, sourceTag: formatTag(pinned), headers: pinned.headers };
          }
          if (pinned.url) {
            return { url: pinned.url, quality: pinned.quality, sourceTag: formatTag(pinned), headers: pinned.headers };
          }
        }
        if (!prefs.autoFallback && !prefs.preferCustom) return null;

        const candidates = await Promise.allSettled(
          sources.filter((s) => s.enabled).map((s) => searchWithSource(s, song, quality)),
        );
        const flat = [];
        for (const r of candidates) if (r.status === 'fulfilled') flat.push(...r.value);
        flat.sort((a, b) => b.score - a.score);

        for (const cand of flat.slice(0, 4)) {
          const resolved = cand.url
            ? { url: cand.url, quality: cand.quality, sourceTag: formatTag(cand) }
            : await resolveWithSource(cand, quality, song.duration);
          if (!resolved || !resolved.url) continue;
          if (!(await verifyReachable(resolved.url, resolved.headers))) continue;
          return resolved;
        }
        return null;
      },
    });

    // ---------- panel ----------
    ctx.registerPanel({
      getBadge() {
        const n = sources.filter((s) => s.enabled).length;
        if (phase === 'testing') return { text: '测试中', tone: 'accent' };
        if (!sources.length) return { text: '待导入', tone: 'warning' };
        return { text: `${n} 个音源`, tone: 'success' };
      },

      render() {
        const blocks = [];

        blocks.push({
          type: 'notice',
          tone: 'info',
          title: '音源管理',
          text: '导入并管理自定义音源。注意：主页推荐、搜索和歌单仍来自酷狗；本插件只接管播放地址（音源解析），不会把 App 变成网易云客户端。',
        });

        blocks.push({
          type: 'toggle',
          id: 'toggle_prefer',
          label: '音源优先（导入源先用）',
          sub: '开启后每首歌优先尝试下方导入音源，失败再回退酷狗官方；关闭则只在灰曲/试听时换源',
          value: Boolean(prefs.preferCustom),
          action: 'toggle_prefer',
        });

        blocks.push({
          type: 'toggle',
          id: 'toggle_auto',
          label: '灰曲自动换源',
          sub: '酷狗官方失败或仅试听时，自动按下方音源顺序寻找可播放地址',
          value: Boolean(prefs.autoFallback),
          action: 'toggle_auto',
        });
        blocks.push({
          type: 'toggle',
          id: 'toggle_verify',
          label: '换源前验活',
          sub: '用 Range 请求确认地址可播放，关闭可提速但可能拿到失效链接',
          value: Boolean(prefs.verifyUrl),
          action: 'toggle_verify',
        });

        if (sources.length) {
          for (const s of sources) {
            const host = (() => {
              const u = (s.resolve && s.resolve.url) || s.search.url || '';
              try {
                return new URL(u).host;
              } catch {
                return u || '直通模式';
              }
            })();
            blocks.push({
              type: 'collapsible',
              id: `src_${s.id}`,
              title: s.name || s.id,
              summary: `${host}${s.enabled ? ' · 已启用' : ' · 已停用'}`,
              defaultOpen: false,
              blocks: [
                { type: 'kv-grid', columns: 2, items: [{ label: 'ID', value: s.id }, { label: '请求域名', value: host }] },
                {
                  type: 'button-row',
                  buttons: [
                    { id: `toggle_${s.id}`, label: s.enabled ? '停用' : '启用', action: 'toggle_source', payload: { id: s.id }, variant: s.enabled ? 'secondary' : 'primary' },
                    { id: `delete_${s.id}`, label: '删除', action: 'delete_source', payload: { id: s.id }, variant: 'danger' },
                  ],
                },
              ],
            });
          }
        } else {
          blocks.push({ type: 'notice', tone: 'warning', text: '尚未导入任何音源。导入后才会参与换源。' });
        }

        blocks.push({
          type: 'collapsible',
          id: 'import_help',
          title: '导入格式说明',
          summary: '粘贴 JSON 配置，字段说明与模板',
          defaultOpen: false,
          blocks: [
            {
              type: 'notice',
              tone: 'info',
              text: '配置需声明 search（搜索接口）与 resolve（解析播放地址）。占位符：{keyword} {title} {artist} {album} {id} {quality}。listPath 用点号定位搜索结果数组，fields 映射各字段；resolve 的 urlPath 点号定位播放地址。',
            },
            {
              type: 'copy-code',
              label: '最小可用模板（请替换域名与字段）',
              code: JSON.stringify(
                {
                  id: 'my-source',
                  name: '我的音源',
                  search: {
                    url: 'https://api.example.com/search?q={keyword}',
                    listPath: 'data.list',
                    fields: { id: 'id', title: 'title', artist: 'artist', duration: 'duration' },
                  },
                  resolve: {
                    url: 'https://api.example.com/url?id={id}&br={quality}',
                    urlPath: 'data.url',
                    qualityMap: { 320: '320', 128: '128', flac: 'flac' },
                  },
                },
                null,
                2,
              ),
              hint: '外部域名必须在配置中真实可见；请只导入你信任的来源。',
            },
          ],
        });

        blocks.push({
          type: 'text-input',
          id: 'sourceJson',
          label: '粘贴音源 JSON 配置',
          placeholder: '粘贴单个 JSON 对象，或 JSON 数组一次导入多个',
          value: '',
          multiline: true,
          rows: 6,
          submitLabel: '导入音源',
          action: 'import_source',
          hint: '导入前请核对域名；插件不会自动上报任何数据。',
        });

        blocks.push({
          type: 'text-input',
          id: 'testQuery',
          label: '连通性测试关键词',
          placeholder: '例如：周杰伦 晴天',
          value: '',
          submitLabel: '测试检索',
          action: 'test_search',
        });

        if (testResult) blocks.push({ type: 'notice', tone: 'info', text: testResult });

        const pinCount = Object.keys(pinnedMap).length;
        if (pinCount) {
          blocks.push({
            type: 'button-row',
            buttons: [{ id: 'clear_pins', label: `清空 ${pinCount} 个锁定`, action: 'clear_pins', variant: 'danger' }],
          });
        }

        return {
          subtitle: '音源管理 · 可设导入源优先（主页与搜索仍走酷狗）',
          sections: [
            { title: '运行设置', blocks: blocks.slice(0, 3) },
            { title: '已导入音源', blocks: blocks.slice(3, 3 + (sources.length ? sources.length : 1)) },
            { title: '导入与测试', blocks: blocks.slice(3 + (sources.length ? sources.length : 1)) },
          ],
        };
      },

      async onAction(action, payload) {
        if (action === 'toggle_prefer') {
          prefs = { ...prefs, preferCustom: !prefs.preferCustom };
          await ctx.storage.set(PREFS_KEY, prefs);
          ctx.ui.toast(prefs.preferCustom ? '已开启音源优先：每首歌先试导入源' : '已关闭音源优先：仅在灰曲时换源');
        } else if (action === 'toggle_auto') {
          prefs = { ...prefs, autoFallback: !prefs.autoFallback };
          await ctx.storage.set(PREFS_KEY, prefs);
        } else if (action === 'toggle_verify') {
          prefs = { ...prefs, verifyUrl: !prefs.verifyUrl };
          await ctx.storage.set(PREFS_KEY, prefs);
        } else if (action === 'toggle_source' && payload && payload.id) {
          sources = sources.map((s) => (s.id === payload.id ? { ...s, enabled: !s.enabled } : s));
          await ctx.storage.set(SOURCES_KEY, sources);
        } else if (action === 'delete_source' && payload && payload.id) {
          sources = sources.filter((s) => s.id !== payload.id);
          await ctx.storage.set(SOURCES_KEY, sources);
          ctx.ui.toast('已删除音源');
        } else if (action === 'import_source' && payload && payload.value) {
          let parsed = null;
          try {
            parsed = JSON.parse(String(payload.value));
          } catch {
            ctx.ui.toast('JSON 解析失败，请检查格式');
            ctx.log('warn', '导入音源 JSON 解析失败');
            return;
          }
          const list = Array.isArray(parsed) ? parsed : [parsed];
          let added = 0;
          let skipped = 0;
          for (const raw of list) {
            const id = String((raw && raw.id) || '').trim();
            if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id)) {
              skipped += 1;
              continue;
            }
            if (!raw.search || (!raw.search.passthrough && !isSafeUrl(raw.search.url))) {
              skipped += 1;
              continue;
            }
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
              resolve:
                raw.resolve && isSafeUrl(raw.resolve.url)
                  ? {
                      url: String(raw.resolve.url),
                      method: String(raw.resolve.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET',
                      headers: raw.resolve.headers && typeof raw.resolve.headers === 'object' ? raw.resolve.headers : {},
                      body: raw.resolve.body,
                      urlPath: String(raw.resolve.urlPath || ''),
                      qualityMap:
                        raw.resolve.qualityMap && typeof raw.resolve.qualityMap === 'object' ? raw.resolve.qualityMap : {},
                    }
                  : null,
            };
            const idx = sources.findIndex((s) => s.id === id);
            if (idx >= 0) sources[idx] = normalized;
            else sources.push(normalized);
            added += 1;
          }
          await ctx.storage.set(SOURCES_KEY, sources);
          ctx.ui.toast(`已导入 ${added} 个音源${skipped ? `，跳过 ${skipped} 个无效配置` : ''}`);
          ctx.log('info', `导入音源 ${added} 个，跳过 ${skipped} 个`);
        } else if (action === 'test_search' && payload && payload.value) {
          const keyword = String(payload.value).trim();
          if (!keyword) {
            ctx.ui.toast('请输入测试关键词');
            return;
          }
          phase = 'testing';
          testResult = '正在测试已启用的音源…';
          ctx.ui.refreshPanel();
          const fakeSong = { title: keyword, artist: '', album: '', duration: 0, hash: '', id: '' };
          const active = sources.filter((s) => s.enabled);
          const settled = await Promise.allSettled(active.map((s) => searchWithSource(s, fakeSong, '320')));
          const lines = [];
          settled.forEach((r, i) => {
            const s = active[i];
            if (r.status === 'fulfilled' && r.value.length) {
              lines.push(`${s.name || s.id}：命中 ${r.value.length} 首，可尝试播放`);
            } else {
              lines.push(`${s.name || s.id}：无结果或接口不可达`);
            }
          });
          testResult = lines.length ? lines.join('；') : '没有已启用的音源可测试';
          phase = 'idle';
          ctx.ui.toast('测试完成');
        } else if (action === 'clear_pins') {
          pinnedMap = {};
          await ctx.storage.set(PINNED_KEY, pinnedMap);
          ctx.ui.toast('已清空全部锁定音源');
        }
      },
    });
  },
});
