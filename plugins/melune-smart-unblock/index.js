// melune-smart-unblock (melune-ext/v1)
// 4-channel parallel audio source resolver with candidate scoring, HTTP Range probe, and per-song pinning.

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const CONFIG_KEY = 'config.v1';
    const PINNED_KEY = 'pinned.v1';
    const PINNED_TTL_MS = 8 * 60 * 1000;
    const MOBILE_UA =
      'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36';
    const UNWANTED_RE = /(伴奏|卡拉ok|karaoke|instrumental|off\s*vocal|纯音乐版|dj版|dj\s*remix|慢摇|喊麦|翻唱|cover)/i;

    let config = await ctx.storage.get(CONFIG_KEY, {
      autoFallback: true,
      channels: { kuwo: true, kugouAlt: true, joox: true, bilibili: true },
    });
    let pinnedMap = await ctx.storage.get(PINNED_KEY, {});
    let biliCookie = '';
    let biliCookieAt = 0;

    function normalizeText(val) {
      return String(val || '')
        .toLowerCase()
        .replace(/<[^>]+>/g, '')
        .replace(/[（(【\[].*?[）)】\]]/g, '')
        .replace(/\b(feat\.?|ft\.?|live|ver\.?|version|remaster(?:ed)?|hi-?res|flac|无损|音质|原唱)\b/gi, '')
        .replace(/[^\p{L}\p{N}]/gu, '')
        .trim();
    }

    function decodeHtml(input) {
      return String(input || '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&apos;|&#39;/gi, "'")
        .replace(/&quot;/gi, '"')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/<[^>]+>/g, '')
        .trim();
    }

    function parseDuration(raw) {
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw > 10000 ? Math.round(raw / 1000) : Math.round(raw);
      const str = String(raw || '').trim();
      if (!str) return 0;
      if (/^\d+$/.test(str)) {
        const n = Number(str);
        return n > 10000 ? Math.round(n / 1000) : n;
      }
      const parts = str.split(':').map(Number);
      if (parts.every(Number.isFinite)) {
        if (parts.length === 2) return parts[0] * 60 + parts[1];
        if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
      }
      return 0;
    }

    function getTrackKey(song) {
      if (song.hash) return `hash:${String(song.hash).toLowerCase()}`;
      if (song.id) return `id:${song.id}`;
      return `meta:${normalizeText(song.artist)}:${normalizeText(song.title)}`;
    }

    function scoreCandidate(target, cand) {
      const a = normalizeText(target.title);
      const b = normalizeText(cand.title);
      if (!a || !b) return 0;

      let titleScore = 0;
      if (!UNWANTED_RE.test(target.title) && UNWANTED_RE.test(cand.title)) {
        titleScore = 0.12;
      } else if (a === b) {
        titleScore = 1;
      } else if (a.includes(b) || b.includes(a)) {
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

    function extractUrls(payload) {
      const urls = [];
      const visit = (val) => {
        if (!val) return;
        if (typeof val === 'string') {
          const t = val.trim();
          if (/^https?:\/\//i.test(t) && !urls.includes(t)) urls.push(t);
          return;
        }
        if (Array.isArray(val)) {
          val.forEach(visit);
          return;
        }
        if (typeof val === 'object') {
          ['url', 'play_url', 'playUrl', 'backupUrl', 'backup_url', 'backupUrls', 'data', 'info'].forEach((k) => {
            if (val[k]) visit(val[k]);
          });
        }
      };
      visit(payload);
      return urls;
    }

    function parseKuwoSearch(rawText) {
      if (!rawText) return [];
      let parsed = null;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        try {
          const norm = rawText
            .replace(/\\'/g, '\u0001')
            .replace(/"/g, '\\"')
            .replace(/'/g, '"')
            .replace(/\u0001/g, "'");
          parsed = JSON.parse(norm);
        } catch {
          parsed = null;
        }
      }
      const abslist = Array.isArray(parsed && parsed.abslist) ? parsed.abslist : [];
      return abslist
        .map((item) => ({
          rid: String((item && (item.MUSICRID ?? item.DC_TARGETID)) || '').replace(/^MUSIC_/i, '').trim(),
          title: decodeHtml((item && (item.SONGNAME ?? item.NAME)) || ''),
          artist: decodeHtml((item && item.ARTIST) || ''),
          album: decodeHtml((item && item.ALBUM) || ''),
          duration: parseDuration((item && item.DURATION) || 0),
        }))
        .filter((x) => Boolean(x.rid && x.title));
    }

    async function verifyReachable(url, headers = {}) {
      if (!/^https?:\/\//i.test(url)) return false;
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

    async function findKuwo(song) {
      if (!config.channels.kuwo) return [];
      const kw = `${song.title} ${song.artist}`.trim();
      if (!kw) return [];
      const url = `https://search.kuwo.cn/r.s?all=${encodeURIComponent(kw)}&ft=music&rformat=json&encoding=utf8&rn=6&pn=0&vipver=1`;
      const res = await ctx.http.getText(url, { 'User-Agent': MOBILE_UA }, 5000);
      if (!res || !res.body) return [];
      const out = [];
      for (const item of parseKuwoSearch(res.body)) {
        const score = scoreCandidate(song, item);
        if (score < 0.62) continue;
        out.push({
          id: `external:kuwo-direct:${item.rid}`,
          channel: 'external',
          channelLabel: '酷我 320k',
          provider: 'kuwo-direct',
          sourcePlatform: 'kuwo',
          externalId: item.rid,
          title: item.title,
          artist: item.artist,
          album: item.album,
          duration: item.duration,
          quality: '320',
          score: Math.min(1, Number((score + 0.03).toFixed(3))),
        });
      }
      return out.sort((a, b) => b.score - a.score).slice(0, 4);
    }

    async function findKugouAlt(song, quality) {
      if (!config.channels.kugouAlt) return [];
      const kw = `${song.title} ${song.artist}`.trim();
      if (!kw) return [];
      try {
        const { songs } = await ctx.kugou.searchSongs(kw, 1, 14);
        const curHash = String(song.hash || '').toLowerCase();
        const out = [];
        for (const item of songs) {
          if (item.isGray) continue;
          const primaryHash =
            (quality === 'high' && (item.hashHigh || item.hashFlac)) ||
            (quality === 'flac' && item.hashFlac) ||
            (quality !== '128' && item.hash320) ||
            item.hash;
          if (!primaryHash || primaryHash.toLowerCase() === curHash) continue;
          const score = scoreCandidate(song, item);
          if (score < 0.65) continue;
          out.push({
            id: `kugou-alt:${primaryHash}`,
            channel: 'kugou-alt',
            channelLabel: '酷狗异版',
            hash: primaryHash,
            fallbackHashes: [item.hashHigh, item.hashFlac, item.hash320, item.hash].filter(Boolean),
            title: item.title,
            artist: item.artist,
            album: item.album,
            duration: item.duration,
            quality: primaryHash === item.hashHigh ? 'high' : primaryHash === item.hashFlac ? 'flac' : primaryHash === item.hash320 ? '320' : '128',
            score: Math.min(1, Number((score + 0.02).toFixed(3))),
          });
        }
        return out.sort((a, b) => b.score - a.score).slice(0, 4);
      } catch {
        return [];
      }
    }

    async function findJoox(song) {
      if (!config.channels.joox) return [];
      const kw = `${song.title} ${song.artist}`.trim();
      if (!kw) return [];
      const list = await ctx.http.getJson(
        `https://music-api.gdstudio.xyz/api.php?types=search&source=joox&name=${encodeURIComponent(kw)}&count=5&pages=1`,
        { 'User-Agent': MOBILE_UA },
        6000,
      );
      if (!Array.isArray(list)) return [];
      const out = [];
      for (const item of list) {
        const candTitle = String((item && (item.name ?? item.title)) || '').trim();
        const candArtist = Array.isArray(item && item.artist) ? item.artist.join(' / ') : String((item && item.artist) || '').trim();
        const trackId = String((item && (item.url_id ?? item.id)) || '').trim();
        if (!trackId || !candTitle) continue;
        const candDur = parseDuration(item && item.duration);
        const score = scoreCandidate(song, { title: candTitle, artist: candArtist, duration: candDur });
        if (score < 0.62) continue;
        out.push({
          id: `external:joox:${trackId}`,
          channel: 'external',
          channelLabel: 'JOOX 320k',
          provider: 'gdstudio-joox',
          sourcePlatform: 'joox',
          externalId: trackId,
          title: candTitle,
          artist: candArtist,
          album: String((item && item.album) || ''),
          duration: candDur,
          quality: '320',
          score,
        });
      }
      return out.sort((a, b) => b.score - a.score).slice(0, 3);
    }

    async function getBiliCookie() {
      if (biliCookie && Date.now() - biliCookieAt < 60 * 60 * 1000) return biliCookie;
      const spi = await ctx.http.getJson('https://api.bilibili.com/x/frontend/finger/spi', { 'User-Agent': MOBILE_UA }, 4000);
      if (spi && spi.data && spi.data.b_3) {
        biliCookie = `buvid3=${spi.data.b_3}; buvid4=${spi.data.b_4 || ''}`;
        biliCookieAt = Date.now();
      }
      return biliCookie;
    }

    async function findBili(song) {
      if (!config.channels.bilibili) return [];
      const kw = `${song.title} ${song.artist}`.trim();
      if (!kw) return [];
      const cookie = await getBiliCookie();
      const headers = { Referer: 'https://www.bilibili.com/', 'User-Agent': MOBILE_UA, ...(cookie ? { Cookie: cookie } : {}) };
      const sr = await ctx.http.getJson(
        `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(kw)}&page_size=5`,
        headers,
        5500,
      );
      const list = sr && sr.data && sr.data.result;
      if (!Array.isArray(list)) return [];
      const out = [];
      for (const item of list) {
        const bvid = String((item && item.bvid) || '').trim();
        const rawTitle = decodeHtml((item && item.title) || '');
        const dur = parseDuration(item && item.duration);
        if (!bvid || !rawTitle || (dur > 0 && (dur < 45 || dur > 900))) continue;
        const score = scoreCandidate(song, { title: rawTitle, artist: String((item && item.author) || ''), duration: dur });
        if (score < 0.56) continue;
        out.push({
          id: `external:bilibili:${bvid}`,
          channel: 'external',
          channelLabel: 'B站纯音频',
          provider: 'bilibili-dash',
          sourcePlatform: 'bilibili',
          externalId: bvid,
          title: rawTitle,
          artist: String((item && item.author) || song.artist),
          album: 'Bilibili 音频流',
          duration: dur,
          quality: '320',
          score: Number((score - 0.04).toFixed(3)),
        });
      }
      return out.sort((a, b) => b.score - a.score).slice(0, 3);
    }

    function formatTag(cand) {
      if (cand.channel === 'kugou-alt') return '酷狗异版';
      if (cand.provider === 'kuwo-direct' || cand.sourcePlatform === 'kuwo') return '扩展 · 酷我 320k';
      if (cand.provider === 'gdstudio-joox' || cand.sourcePlatform === 'joox') return '扩展 · JOOX';
      if (cand.provider === 'bilibili-dash' || cand.sourcePlatform === 'bilibili') return '扩展 · B站音频';
      return `扩展 · ${(cand.sourcePlatform || 'EXT').toUpperCase()}`;
    }

    async function resolveCandidate(cand, quality = '320', expectedDurationSec = 0) {
      if (cand.url && /^https?:\/\//i.test(cand.url)) {
        return { url: cand.url, quality: cand.quality || '320', headers: cand.headers, sourceTag: formatTag(cand) };
      }
      if (cand.channel === 'kugou-alt') {
        const hashes = Array.from(new Set([cand.hash, ...(cand.fallbackHashes || [])].filter(Boolean)));
        const qs = quality === 'high' ? ['high', 'flac', '320', '128', ''] : quality === 'flac' ? ['flac', '320', '128', ''] : ['320', '128', ''];
        for (const h of hashes) {
          for (const q of qs) {
            try {
              const res = await ctx.kugou.getSongUrl(h, q);
              const urls = extractUrls(res && res.body);
              const rawLen = Number((res && res.body && (res.body.timeLength ?? (res.body.data && res.body.data.timeLength))) || 0);
              const actualSec = rawLen > 1000 ? rawLen / 1000 : rawLen;
              const targetDur = expectedDurationSec || cand.duration || 0;
              const shortTrial = targetDur >= 90 && actualSec > 0 && actualSec <= 75 && targetDur - actualSec >= 30;
              if (urls.length > 0 && !(res.body && res.body.free_part) && !(res.body && res.body.is_try_listen) && !shortTrial) {
                return { url: urls[0], quality: q || cand.quality || '128', sourceTag: formatTag(cand) };
              }
            } catch {
              // continue
            }
          }
        }
        return null;
      }
      if (cand.provider === 'kuwo-direct' && cand.externalId) {
        const bitrates = quality === '128' ? ['128kmp3'] : ['320kmp3', '128kmp3'];
        for (const br of bitrates) {
          const ep = `https://mobi.kuwo.cn/mobi.s?f=web&user=0&source=kwplayercar_ar_6.0.0.9_B_jiakong_vh.apk&type=convert_url_with_sign&rid=${encodeURIComponent(cand.externalId)}&br=${br}`;
          const data = await ctx.http.getJson(ep, { 'User-Agent': 'okhttp/3.10.0' }, 5000);
          const url = String((data && data.data && data.data.url) || '').trim();
          const dur = Number((data && data.data && data.data.duration) || 0);
          if (!/^https?:\/\//i.test(url)) continue;
          const exp = expectedDurationSec || cand.duration || 0;
          if (exp >= 75 && dur > 0 && dur <= 68 && exp - dur >= 25) continue;
          return { url, quality: br.startsWith('320') ? '320' : '128', sourceTag: formatTag(cand) };
        }
        return null;
      }
      if ((cand.provider === 'gdstudio-joox' || cand.provider === 'gdstudio') && cand.externalId) {
        const br = quality === 'flac' || quality === 'high' ? '999' : '320';
        const data = await ctx.http.getJson(
          `https://music-api.gdstudio.xyz/api.php?types=url&source=${encodeURIComponent(cand.sourcePlatform || 'joox')}&id=${encodeURIComponent(cand.externalId)}&br=${br}`,
          { 'User-Agent': MOBILE_UA },
          6500,
        );
        const resolvedUrl = String((data && data.url) || '').trim();
        if (/^https?:\/\//i.test(resolvedUrl)) {
          return { url: resolvedUrl, quality: Number(data && data.br) >= 700 ? 'flac' : '320', sourceTag: formatTag(cand) };
        }
      }
      if (cand.provider === 'bilibili-dash' && cand.externalId) {
        const cookie = await getBiliCookie();
        const reqHeaders = { Referer: 'https://www.bilibili.com/', 'User-Agent': MOBILE_UA, ...(cookie ? { Cookie: cookie } : {}) };
        const view = await ctx.http.getJson(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(cand.externalId)}`, reqHeaders, 4500);
        const cid = view && view.data && view.data.cid;
        if (!cid) return null;
        const play = await ctx.http.getJson(
          `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(cand.externalId)}&cid=${cid}&fnval=16`,
          reqHeaders,
          5000,
        );
        const audios = (play && play.data && play.data.dash && play.data.dash.audio) || [];
        if (!audios.length) return null;
        const best = [...audios].sort((a, b) => Number((b && b.bandwidth) || 0) - Number((a && a.bandwidth) || 0))[0];
        const url = String((best && (best.baseUrl || best.base_url || (best.backupUrl && best.backupUrl[0]))) || '').trim();
        if (!/^https?:\/\//i.test(url)) return null;
        return {
          url,
          quality: Number((best && best.bandwidth) || 0) >= 180000 ? '320' : '128',
          headers: { Referer: 'https://www.bilibili.com/', 'User-Agent': MOBILE_UA },
          sourceTag: formatTag(cand),
        };
      }
      return null;
    }

    ctx.registerAudioResolver({
      id: 'melune-smart-unblock',
      label: '多通道智能音源',

      async getPinned(song) {
        return pinnedMap[getTrackKey(song)] || null;
      },

      async pin(song, candidate, resolvedUrl, headers) {
        const key = getTrackKey(song);
        pinnedMap[key] = {
          trackKey: key,
          channel: candidate.channel,
          provider: candidate.provider,
          ownerPluginId: 'melune-smart-unblock',
          sourcePlatform: candidate.sourcePlatform,
          externalId: candidate.externalId,
          hash: candidate.hash,
          fallbackHashes: candidate.fallbackHashes,
          title: candidate.title,
          artist: candidate.artist,
          quality: candidate.quality,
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
        const settled = await Promise.allSettled([
          findKuwo(song),
          findKugouAlt(song, quality),
          findJoox(song),
          findBili(song),
        ]);
        const merged = [];
        for (const s of settled) {
          if (s.status === 'fulfilled' && Array.isArray(s.value)) merged.push(...s.value);
        }
        return merged
          .map((c) => ({ ...c, ownerPluginId: 'melune-smart-unblock' }))
          .sort((a, b) => b.score - a.score)
          .slice(0, 12);
      },

      resolveCandidate,

      async resolveFallback(song, quality) {
        const pinned = pinnedMap[getTrackKey(song)];
        if (pinned) {
          if (pinned.url && Date.now() - pinned.urlCachedAt <= PINNED_TTL_MS) {
            return { url: pinned.url, quality: pinned.quality, sourceTag: formatTag(pinned), headers: pinned.headers };
          }
          const refreshed = await resolveCandidate(pinned, quality, song.duration);
          if (refreshed && refreshed.url) {
            pinnedMap[pinned.trackKey] = { ...pinned, url: refreshed.url, headers: refreshed.headers, urlCachedAt: Date.now() };
            void ctx.storage.set(PINNED_KEY, pinnedMap);
            return { url: refreshed.url, quality: refreshed.quality, sourceTag: formatTag(pinned), headers: refreshed.headers };
          }
        }

        if (!config.autoFallback) return null;

        const [kuwoList, kgList] = await Promise.all([findKuwo(song).catch(() => []), findKugouAlt(song, quality).catch(() => [])]);
        for (const cand of [...kuwoList.slice(0, 2), ...kgList.slice(0, 2)]) {
          const r = await resolveCandidate(cand, quality, song.duration);
          if (r && r.url && (await verifyReachable(r.url, r.headers))) {
            return { url: r.url, quality: r.quality, sourceTag: formatTag(cand), headers: r.headers };
          }
        }

        const [jooxList, biliList] = await Promise.all([findJoox(song).catch(() => []), findBili(song).catch(() => [])]);
        for (const cand of [...jooxList.slice(0, 2), ...biliList.slice(0, 2)]) {
          const r = await resolveCandidate(cand, quality, song.duration);
          if (r && r.url && (await verifyReachable(r.url, r.headers))) {
            return { url: r.url, quality: r.quality, sourceTag: formatTag(cand), headers: r.headers };
          }
        }
        return null;
      },
    });

    ctx.registerPanel({
      getBadge() {
        const ch = config.channels || {};
        const enabledCh = [ch.kuwo, ch.kugouAlt, ch.joox, ch.bilibili].filter(Boolean).length;
        const pinnedCount = Object.keys(pinnedMap || {}).length;
        if (!config.autoFallback) return { text: '仅手动换源', tone: 'muted' };
        return {
          text: pinnedCount > 0 ? `${enabledCh}通道 · 锁${pinnedCount}首` : `${enabledCh}通道就绪`,
          tone: 'success',
        };
      },

      render() {
        const pinnedCount = Object.keys(pinnedMap || {}).length;
        return {
          subtitle: '已挂载至播放器的「扩展音源」换源面板与播放自愈兜底链路。',
          sections: [
            {
              title: '通道配置',
              blocks: [
                {
                  type: 'toggle',
                  id: 'autoFallback',
                  label: '无官方完整源时自动匹配',
                  sub: '关闭后仅在手动点击「扩展音源」换源按钮时检索',
                  value: Boolean(config.autoFallback),
                  action: 'toggle_auto',
                },
                {
                  type: 'toggle',
                  id: 'showPlayerShortcut',
                  label: '在播放页显示换源快捷按钮',
                  sub: '关闭后仍可在扩展中心配置通道及单曲锁定，播放页更简洁',
                  value: typeof ctx.ui.getPlayerShortcutVisible === 'function' ? Boolean(ctx.ui.getPlayerShortcutVisible()) : true,
                  action: 'toggle_player_shortcut',
                },
                {
                  type: 'badge-list',
                  title: '启用的检索通道（点击开关）',
                  items: [
                    { label: '酷我 320k', active: Boolean(config.channels.kuwo), action: 'toggle_channel', payload: { key: 'kuwo' } },
                    { label: '酷狗异版', active: Boolean(config.channels.kugouAlt), action: 'toggle_channel', payload: { key: 'kugouAlt' } },
                    { label: 'JOOX 320k', active: Boolean(config.channels.joox), action: 'toggle_channel', payload: { key: 'joox' } },
                    { label: 'B站纯音频', active: Boolean(config.channels.bilibili), action: 'toggle_channel', payload: { key: 'bilibili' } },
                  ],
                },
              ],
            },
            {
              title: '已锁定音源',
              blocks: [
                {
                  type: 'kv-grid',
                  columns: 2,
                  items: [
                    { label: '锁定曲目数', value: `${pinnedCount} 首`, accent: pinnedCount > 0 },
                    { label: '探测机制', value: 'Range 0-1 验活' },
                  ],
                },
                ...(pinnedCount > 0
                  ? [
                      {
                        type: 'button-row',
                        buttons: [{ id: 'clear-pins', label: '清空全部锁定音源', action: 'clear_pins', variant: 'danger' }],
                      },
                    ]
                  : []),
              ],
            },
          ],
        };
      },

      async onAction(action, payload) {
        if (action === 'toggle_auto') {
          config = { ...config, autoFallback: !config.autoFallback };
          await ctx.storage.set(CONFIG_KEY, config);
        } else if (action === 'toggle_player_shortcut') {
          const cur = typeof ctx.ui.getPlayerShortcutVisible === 'function' ? Boolean(ctx.ui.getPlayerShortcutVisible()) : true;
          if (typeof ctx.ui.setPlayerShortcutVisible === 'function') {
            ctx.ui.setPlayerShortcutVisible(!cur);
            ctx.ui.refreshPanel();
            ctx.ui.toast(!cur ? '已在播放页显示解灰换源按钮' : '已隐藏播放页解灰换源按钮');
          }
        } else if (action === 'toggle_channel' && payload && payload.key) {
          const k = payload.key;
          config = { ...config, channels: { ...config.channels, [k]: !config.channels[k] } };
          await ctx.storage.set(CONFIG_KEY, config);
        } else if (action === 'clear_pins') {
          pinnedMap = {};
          await ctx.storage.set(PINNED_KEY, pinnedMap);
          ctx.ui.toast('已清空全部锁定音源');
        }
      },
    });
  },
});
