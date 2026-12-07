// melune-lyric-cleaner (melune-ext/v1)
// Inspired by EchoMusic lyric cleanup: strips non-vocal credit/metadata lines cleanly.

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const CONFIG_KEY = 'config.v1';

    const STANDARD_META_RE =
      /^(?:作词|填词|词|作曲|谱曲|曲|编曲|制作人?|监制|出品人?|联合出品|发行|策划|统筹|录音师?|混音师?|母带(?:后期|工程|处理)?|和声(?:编写)?|吉他|贝斯|鼓|弦乐|钢琴|键盘|笛子|古筝|版权|OP|SP|Lyrics?\s*by|Composed?\s*by|Arranged?\s*by|Produced?\s*by|Mixed?\s*by|Mastered?\s*by)\s*[:：\-]/i;

    const PLATFORM_WATERMARK_RE =
      /(?:酷狗音乐|QQ音乐|网易云音乐|汽水音乐|腾讯音乐人|未经著作权人许可|不得翻唱|翻录或使用|商业用途)/i;

    const AGGRESSIVE_EXTRA_RE = /^(?:演唱|歌手|原唱|翻唱|专辑|LRC|KRC|鸣谢|特别鸣谢)\s*[:：]/i;

    let config = await ctx.storage.get(CONFIG_KEY, {
      enabled: true,
      aggressive: false,
      totalCleaned: 0,
    });

    function isMetadataLine(text, lineIndex, totalLines) {
      const clean = String(text || '').trim();
      if (!clean) return false;
      if (PLATFORM_WATERMARK_RE.test(clean)) return true;
      // Only strip credit lines near start/end of the track so real lyrics mid-song are never touched
      const nearBoundary = lineIndex < 14 || lineIndex >= Math.max(0, totalLines - 6);
      if (!nearBoundary) return false;
      if (STANDARD_META_RE.test(clean)) return true;
      if (config.aggressive && AGGRESSIVE_EXTRA_RE.test(clean)) return true;
      return false;
    }

    ctx.registerLyricFilter((parsed) => {
      if (!config.enabled || !parsed || !Array.isArray(parsed.lines) || parsed.lines.length < 4) {
        return parsed;
      }
      const total = parsed.lines.length;
      const filtered = parsed.lines.filter((line, idx) => !isMetadataLine(line && line.text, idx, total));
      const removed = total - filtered.length;
      if (removed <= 0 || filtered.length === 0) return parsed;

      config.totalCleaned = (Number(config.totalCleaned) || 0) + removed;
      void ctx.storage.set(CONFIG_KEY, config);
      ctx.ui.refreshPanel();

      return {
        ...parsed,
        lines: filtered,
        hasWordTiming: filtered.some((l) => Boolean(l.words && l.words.length > 0)),
        hasTranslation: filtered.some((l) => Boolean(l.translation)),
      };
    });

    ctx.registerPanel({
      getBadge() {
        if (!config.enabled) return { text: '已关闭', tone: 'muted' };
        const n = Number(config.totalCleaned || 0);
        return { text: n > 0 ? `已净化 ${n} 句` : '自动净化中', tone: 'success' };
      },

      render() {
        return {
          subtitle: '实时作用于酷狗 KRC、网易云 LRC 与 LRCLIB 歌词渲染前。',
          sections: [
            {
              title: '净化统计与规则',
              blocks: [
                {
                  type: 'kv-grid',
                  columns: 2,
                  items: [
                    { label: '累计净化冗余行', value: `${config.totalCleaned || 0} 行`, accent: true },
                    { label: '当前强度', value: config.aggressive ? '深度过滤' : '标准过滤' },
                  ],
                },
                {
                  type: 'toggle',
                  id: 'enabled',
                  label: '启用歌词头部/尾部净化',
                  sub: '自动剔除作词、作曲、编曲、混音、录音及平台版权声明行',
                  value: Boolean(config.enabled),
                  action: 'toggle',
                },
                {
                  type: 'toggle',
                  id: 'aggressive',
                  label: '深度过滤模式',
                  sub: '额外清理首尾的“演唱/专辑/原唱/鸣谢”等前缀标签行',
                  value: Boolean(config.aggressive),
                  action: 'toggle',
                },
              ],
            },
          ],
        };
      },

      async onAction(action, payload) {
        if (action === 'toggle' && payload && payload.id) {
          config = { ...config, [payload.id]: Boolean(payload.value) };
          await ctx.storage.set(CONFIG_KEY, config);
          ctx.ui.toast('切歌或重进歌词页后立即生效');
        }
      },
    });
  },
});
