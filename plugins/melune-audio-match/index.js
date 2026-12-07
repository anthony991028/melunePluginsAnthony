// melune-audio-match v2.0.1 (melune-ext/v1)
// Official Song Recognition Plugin with KuGou-Concept-style persistent controllable floating orb,
// Android Foreground Service background listening, native capture ticks, progressive fingerprint
// matching, inline Play / Favorite / Retry orb controls, 3-tier foreground return, and local match history.

let activeCleanup = null;

module.exports = defineMelunePlugin({
  async setup(ctx) {
    activeCleanup = null;
    const PREFS_KEY = 'audioMatch.prefs.v1';
    const HISTORY_KEY = 'audioMatch.history.v1';
    const PROBE_THRESHOLDS_MS = [3200, 6400, 10200, 14500];

    let prefs = {
      backgroundMode: true,
      persistentOrb: false,
    };

    let history = [];
    let phase = 'idle'; // 'idle' | 'listening' | 'probing' | 'matched' | 'empty' | 'error'
    let elapsedMs = 0;
    let level = 0;
    let errorText = '';
    let results = [];

    let sessionSeq = 0;
    let pollTimer = null;
    let probingInFlight = false;
    const firedThresholds = new Set();

    const savedPrefs = await ctx.storage.get(PREFS_KEY, null);
    if (savedPrefs && typeof savedPrefs === 'object') {
      prefs.backgroundMode = savedPrefs.backgroundMode !== false;
      prefs.persistentOrb = Boolean(
        savedPrefs.persistentOrb !== undefined ? savedPrefs.persistentOrb : savedPrefs.floatingCapsule,
      );
    }

    const savedHistory = await ctx.storage.get(HISTORY_KEY, []);
    if (Array.isArray(savedHistory)) {
      history = savedHistory.slice(0, 30);
    }

    function persistPrefs() {
      void ctx.storage.set(PREFS_KEY, {
        backgroundMode: prefs.backgroundMode,
        persistentOrb: prefs.persistentOrb,
      });
    }

    function persistHistory() {
      void ctx.storage.set(HISTORY_KEY, history.slice(0, 30));
    }

    function formatScore(dist) {
      const n = Number(dist);
      if (!Number.isFinite(n) || n <= 0) return '95%';
      const pct = Math.max(60, Math.min(99, Math.round(100 - n * 4)));
      return `${pct}%`;
    }

    function formatDuration(ms) {
      const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
      if (!sec) return '';
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return `${m}:${String(s).padStart(2, '0')}`;
    }

    function toSong(item) {
      return {
        id: item.hash,
        hash: item.hash,
        hash320: item.hash320 || undefined,
        mixSongId: item.mixSongId || undefined,
        albumId: item.albumId && item.albumId !== '0' ? item.albumId : undefined,
        title: item.title,
        artist: item.artist,
        album: item.album || '',
        duration: Math.max(0, Math.round((Number(item.durationMs) || 0) / 1000)),
        coverUrl: item.coverUrl || '',
      };
    }

    function findHitByHash(hash) {
      const clean = String(hash || '').trim().toLowerCase();
      if (!clean) return results[0] || history[0] || null;
      return (
        results.find((x) => String(x.hash || '').toLowerCase() === clean) ||
        history.find((x) => String(x.hash || '').toLowerCase() === clean) ||
        results[0] ||
        null
      );
    }

    function recordHistory(hit) {
      if (!hit || !hit.hash) return;
      const entry = {
        ...hit,
        matchedAt: Date.now(),
      };
      history = [entry, ...history.filter((x) => x.hash !== hit.hash)].slice(0, 30);
      persistHistory();
    }

    function syncOrbState(override) {
      if (!ctx.audioMatch || typeof ctx.audioMatch.updateOrbState !== 'function') return;
      const topHit = results[0] || null;
      const payload = {
        phase,
        durationMs: elapsedMs,
        title: topHit ? topHit.title : '',
        artist: topHit ? topHit.artist : '',
        hash: topHit ? topHit.hash : '',
        message: errorText || '',
        ...(override || {}),
      };
      void ctx.audioMatch.updateOrbState(payload);
    }

    function clearPoll() {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    async function stopCapture(keepStatus, skipNativeStop) {
      sessionSeq += 1;
      clearPoll();
      probingInFlight = false;
      if (!skipNativeStop && ctx.audioMatch && typeof ctx.audioMatch.stopCapture === 'function') {
        await ctx.audioMatch.stopCapture().catch(() => {});
      }
      if (!keepStatus) {
        phase = 'idle';
        elapsedMs = 0;
        level = 0;
        syncOrbState({ phase: 'idle', durationMs: 0 });
      }
      ctx.ui.refreshPanel();
    }

    async function runProbe(seq, isFinal) {
      if (probingInFlight || seq !== sessionSeq || !ctx.audioMatch) return;
      probingInFlight = true;
      phase = 'probing';
      syncOrbState({ phase: 'probing', durationMs: elapsedMs });
      ctx.ui.refreshPanel();

      try {
        const fullSnap = await ctx.audioMatch.getSnapshot(true);
        if (seq !== sessionSeq) return;
        if (!fullSnap || !fullSnap.pcmBase64 || fullSnap.bytesCount < 8000) {
          if (isFinal) {
            await stopCapture(true);
            phase = 'empty';
            syncOrbState({ phase: 'empty', message: '未识别到歌曲' });
            ctx.ui.refreshPanel();
          } else {
            phase = 'listening';
            syncOrbState({ phase: 'listening', durationMs: elapsedMs });
            ctx.ui.refreshPanel();
          }
          return;
        }

        const hits = await ctx.audioMatch.matchPcmBase64(fullSnap.pcmBase64);
        if (seq !== sessionSeq) return;

        if (Array.isArray(hits) && hits.length > 0) {
          results = hits.slice(0, 5);
          phase = 'matched';
          recordHistory(hits[0]);
          ctx.ui.haptic('success');
          if (prefs.backgroundMode && typeof ctx.audioMatch.notifyResult === 'function') {
            void ctx.audioMatch.notifyResult(hits[0].title, hits[0].artist);
          }
          await stopCapture(true);
          syncOrbState({
            phase: 'matched',
            title: hits[0].title,
            artist: hits[0].artist,
            hash: hits[0].hash,
          });
          ctx.ui.toast(`识别成功：${hits[0].title}`);
          return;
        }

        if (isFinal) {
          await stopCapture(true);
          phase = 'empty';
          syncOrbState({ phase: 'empty', message: '未识别到歌曲' });
          ctx.ui.refreshPanel();
        } else {
          phase = 'listening';
          syncOrbState({ phase: 'listening', durationMs: elapsedMs });
          ctx.ui.refreshPanel();
        }
      } catch (err) {
        if (seq !== sessionSeq) return;
        if (isFinal) {
          await stopCapture(true);
          phase = 'error';
          errorText = (err && err.message) || '识曲请求失败，请检查网络后重试';
          syncOrbState({ phase: 'error', message: errorText });
          ctx.ui.refreshPanel();
        } else {
          phase = 'listening';
          syncOrbState({ phase: 'listening', durationMs: elapsedMs });
          ctx.ui.refreshPanel();
        }
      } finally {
        probingInFlight = false;
      }
    }

    async function handleProgressSample(seq, durationMs, micLevel, active) {
      if (seq !== sessionSeq) return;
      elapsedMs = Number(durationMs || 0);
      level = Number(micLevel || 0);

      for (const threshold of PROBE_THRESHOLDS_MS) {
        if (elapsedMs >= threshold && !firedThresholds.has(threshold) && !probingInFlight) {
          firedThresholds.add(threshold);
          const isFinal = threshold === PROBE_THRESHOLDS_MS[PROBE_THRESHOLDS_MS.length - 1];
          void runProbe(seq, isFinal);
          return;
        }
      }

      if (!active && !probingInFlight && phase !== 'matched') {
        if (elapsedMs >= 2500) {
          void runProbe(seq, true);
        } else {
          await stopCapture(true, true);
          phase = 'empty';
          syncOrbState({ phase: 'empty', message: '未识别到歌曲' });
          ctx.ui.refreshPanel();
        }
        return;
      }
      ctx.ui.refreshPanel();
    }

    function startPollingLoop(seq) {
      clearPoll();
      pollTimer = setInterval(async () => {
        if (seq !== sessionSeq) {
          clearPoll();
          return;
        }
        const snap = await ctx.audioMatch.getSnapshot(false).catch(() => null);
        if (seq !== sessionSeq || !snap) return;
        await handleProgressSample(seq, snap.durationMs, snap.level, snap.active);
      }, 320);
    }

    async function startRecognition(options) {
      const fromOrb = Boolean(options && options.fromOrb);
      if (!ctx.audioMatch || typeof ctx.audioMatch.startCapture !== 'function') {
        phase = 'error';
        errorText = '当前客户端版本暂不支持听歌识曲，请升级主程序';
        syncOrbState({ phase: 'error', message: errorText });
        ctx.ui.refreshPanel();
        return;
      }

      if (ctx.player && typeof ctx.player.isPlaying === 'function' && ctx.player.isPlaying()) {
        await ctx.player.pause().catch(() => {});
      }

      // If user tapped the persistent floating orb, native ForegroundService already started recording!
      if (fromOrb) {
        const liveSnap = await ctx.audioMatch.getSnapshot(false).catch(() => null);
        if (liveSnap && liveSnap.active) {
          clearPoll();
          probingInFlight = false;
          const seq = ++sessionSeq;
          firedThresholds.clear();
          results = [];
          errorText = '';
          elapsedMs = Number(liveSnap.durationMs || 0);
          level = Number(liveSnap.level || 0);
          phase = 'listening';
          syncOrbState({ phase: 'listening', durationMs: elapsedMs });
          ctx.ui.refreshPanel();
          startPollingLoop(seq);
          return;
        }
      }

      await stopCapture(true);
      const seq = ++sessionSeq;
      firedThresholds.clear();
      results = [];
      errorText = '';
      elapsedMs = 0;
      level = 0;
      phase = 'listening';
      syncOrbState({ phase: 'listening', durationMs: 0 });
      ctx.ui.refreshPanel();

      const startRes = await ctx.audioMatch.startCapture({
        maxDurationMs: 16000,
        background: prefs.backgroundMode || prefs.persistentOrb,
        floatingCapsule: prefs.persistentOrb,
      });
      if (seq !== sessionSeq) return;

      if (!startRes || !startRes.granted || startRes.started === false) {
        phase = 'error';
        errorText = (startRes && startRes.error) || '需要麦克风权限才能进行听歌识曲';
        syncOrbState({ phase: 'error', message: errorText });
        ctx.ui.refreshPanel();
        return;
      }

      if ((prefs.backgroundMode || prefs.persistentOrb) && startRes.backgroundActive && !fromOrb) {
        ctx.ui.toast('已启动后台识曲，可切到其他应用播放音频');
      }

      startPollingLoop(seq);
    }

    async function applyPersistentOrbSetting(enabled, interactive) {
      if (!ctx.audioMatch || typeof ctx.audioMatch.setOrbVisible !== 'function') {
        if (interactive) {
          ctx.ui.toast('请升级至 MELUNE v2.7.2-beta.4+ 以使用常驻识曲悬浮球');
        }
        return false;
      }
      if (enabled) {
        const hasOverlay =
          typeof ctx.audioMatch.checkOverlayPermission === 'function'
            ? await ctx.audioMatch.checkOverlayPermission().catch(() => false)
            : true;
        if (!hasOverlay) {
          if (interactive) {
            ctx.ui.toast('请先允许悬浮窗权限后再开启常驻识曲悬浮球');
            void ctx.audioMatch.openOverlaySettings();
          }
          return false;
        }
      }
      const res = await ctx.audioMatch.setOrbVisible(enabled).catch(() => ({ ok: false, visible: false }));
      if (enabled && (!res || !res.visible)) {
        if (interactive) {
          ctx.ui.toast('悬浮窗权限未授予，无法显示悬浮球');
        }
        return false;
      }
      prefs.persistentOrb = Boolean(enabled);
      persistPrefs();
      if (enabled) {
        syncOrbState();
      }
      ctx.ui.refreshPanel();
      return true;
    }

    // Bind native floating orb interactions & background capture ticks
    if (ctx.audioMatch && typeof ctx.audioMatch.onOrbAction === 'function') {
      await ctx.audioMatch.onOrbAction(async (ev) => {
        if (!ev || !ev.action) return;
        if (ev.action === 'start') {
          await startRecognition({ fromOrb: true });
          return;
        }
        if (ev.action === 'stop') {
          await stopCapture(false, true);
          return;
        }
        if (ev.action === 'dismiss') {
          prefs.persistentOrb = false;
          persistPrefs();
          await stopCapture(false, false);
          ctx.ui.refreshPanel();
          return;
        }
        if (ev.action === 'play') {
          const hit = findHitByHash(ev.hash);
          if (hit && ctx.player && typeof ctx.player.playTracks === 'function') {
            await ctx.player.playTracks([toSong(hit)], 0);
            ctx.ui.toast(`正在播放：${hit.title}`);
          }
          return;
        }
        if (ev.action === 'favorite') {
          const hit = findHitByHash(ev.hash);
          if (hit && ctx.player && typeof ctx.player.favoriteTrack === 'function') {
            await ctx.player.favoriteTrack(toSong(hit));
          } else if (hit) {
            ctx.ui.toast('请先打开主界面收藏歌曲');
          }
          return;
        }
        if (ev.action === 'open_app') {
          ctx.ui.refreshPanel();
        }
      });
    }

    if (ctx.audioMatch && typeof ctx.audioMatch.onCaptureTick === 'function') {
      await ctx.audioMatch.onCaptureTick((ev) => {
        if (!ev) return;
        if (phase !== 'listening' && phase !== 'probing') return;
        void handleProgressSample(sessionSeq, ev.durationMs, ev.level, ev.active);
      });
    }

    // Restore persistent floating orb automatically on app launch if user enabled it
    if (prefs.persistentOrb) {
      void applyPersistentOrbSetting(true, false);
    }

    ctx.registerPanel({
      getBadge() {
        if (phase === 'listening' || phase === 'probing') {
          return { text: '识曲中', tone: 'accent' };
        }
        if (prefs.persistentOrb) {
          return { text: '悬浮球', tone: 'accent' };
        }
        if (history.length > 0) {
          return { text: `${history.length} 首`, tone: 'muted' };
        }
        return { text: '就绪', tone: 'muted' };
      },

      render() {
        const isActive = phase === 'listening' || phase === 'probing';
        const secText = `${Math.max(0, elapsedMs / 1000).toFixed(1)}s`;
        const heroTitle =
          phase === 'listening'
            ? '正在聆听周围声音…'
            : phase === 'probing'
              ? '正在匹配声纹特征…'
              : phase === 'matched'
                ? '已为你找到匹配歌曲'
                : phase === 'empty'
                  ? '暂未匹配到歌曲'
                  : phase === 'error'
                    ? '识曲未启动'
                    : '听歌识曲';

        const heroSub =
          phase === 'listening'
            ? prefs.backgroundMode || prefs.persistentOrb
              ? `后台识曲已就绪（${secText}），切到短视频或其他软件也能持续识别`
              : `请将手机靠近音源（${secText}）`
            : phase === 'probing'
              ? `已采集 ${secText} 音频，正在检索曲库…`
              : phase === 'error'
                ? errorText
                : phase === 'empty'
                  ? '请靠近音源或提高音量后再试一次'
                  : '开启常驻识曲悬浮球后，单击即可开始/停止识曲，双击快速回应用，长按开关悬浮球';

        const sections = [
          {
            blocks: [
              {
                type: 'hero-banner',
                title: heroTitle,
                subtitle: heroSub,
                badge: prefs.persistentOrb ? '常驻悬浮球已开启' : prefs.backgroundMode ? '支持后台识曲' : '前台识曲',
                tone: isActive ? 'accent' : phase === 'matched' ? 'emerald' : 'indigo',
                primaryAction: isActive
                  ? { label: '停止识曲', action: 'stop_match', allowWhileBusy: true }
                  : { label: phase === 'matched' || phase === 'empty' ? '再次识曲' : '开始识曲', action: 'start_match' },
              },
            ],
          },
        ];

        if (isActive) {
          sections[0].blocks.push({
            type: 'progress',
            label: phase === 'probing' ? '声纹匹配进度' : '采音进度',
            current: Math.min(15, Math.round(elapsedMs / 1000)),
            total: 15,
            detail: `${secText} · 音量 ${Math.round(level * 100)}%`,
            tone: 'accent',
          });
        }

        if (results.length > 0) {
          sections.push({
            title: '本次识别结果',
            blocks: [
              {
                type: 'track-list',
                items: results.map((item, idx) => ({
                  id: `${item.hash}_${idx}`,
                  title: item.title,
                  artist: item.artist,
                  album: item.album || '',
                  coverUrl: item.coverUrl || '',
                  badge: `匹配 ${formatScore(item.dist)}`,
                  badgeTone: idx === 0 ? 'success' : 'accent',
                  durationText: formatDuration(item.durationMs),
                  action: 'play_hit',
                  payload: { index: idx, source: 'result' },
                })),
              },
            ],
          });
        }

        sections.push({
          title: '悬浮球与后台识曲',
          blocks: [
            {
              type: 'toggle',
              id: 'persistent_orb',
              label: '常驻识曲悬浮球（推荐）',
              sub: '保留后台时吸附在屏边（待机零占麦）：单击即刻识曲，双击回应用查看识曲页，长按弹出关闭确认，结果卡支持播放与收藏',
              value: prefs.persistentOrb,
              action: 'toggle_orb',
            },
            {
              type: 'toggle',
              id: 'bg_match_mode',
              label: '后台持续识曲（通知栏保活）',
              sub: '识曲期间切到抖音、B 站、小红书等软件也能持续采音并推送结果通知',
              value: prefs.backgroundMode,
              action: 'toggle_background',
            },
          ],
        });

        if (history.length > 0) {
          sections.push({
            title: '识别历史',
            blocks: [
              {
                type: 'track-list',
                items: history.slice(0, 15).map((item, idx) => ({
                  id: `hist_${item.hash}_${idx}`,
                  title: item.title,
                  artist: item.artist,
                  album: item.album || '',
                  coverUrl: item.coverUrl || '',
                  durationText: formatDuration(item.durationMs),
                  action: 'play_hit',
                  payload: { index: idx, source: 'history' },
                })),
              },
              {
                type: 'button-row',
                buttons: [
                  {
                    label: '清空识别历史',
                    variant: 'ghost',
                    action: 'clear_history',
                  },
                ],
              },
            ],
          });
        }

        return {
          displayMode: 'sheet',
          sections,
        };
      },

      async onAction(action, payload) {
        if (action === 'start_match') {
          ctx.ui.haptic('medium');
          await startRecognition({ fromOrb: false });
          return;
        }
        if (action === 'stop_match') {
          ctx.ui.haptic('light');
          await stopCapture(false);
          return;
        }
        if (action === 'toggle_background') {
          prefs.backgroundMode = !prefs.backgroundMode;
          persistPrefs();
          ctx.ui.haptic('selection');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'toggle_orb' || action === 'toggle_capsule') {
          ctx.ui.haptic('selection');
          const next = !prefs.persistentOrb;
          const ok = await applyPersistentOrbSetting(next, true);
          if (ok && next) {
            ctx.ui.toast('识曲悬浮球已开启，切到其他软件点击即可随时识曲');
          }
          return;
        }
        if (action === 'play_hit') {
          const src = payload && payload.source === 'history' ? history : results;
          const idx = Number((payload && payload.index) || 0);
          const hit = src[idx];
          if (!hit) return;
          ctx.ui.haptic('light');
          if (ctx.player && typeof ctx.player.playTracks === 'function') {
            await ctx.player.playTracks([toSong(hit)], 0);
            ctx.ui.toast(`正在播放：${hit.title}`);
          }
          return;
        }
        if (action === 'clear_history') {
          history = [];
          persistHistory();
          ctx.ui.haptic('light');
          ctx.ui.toast('已清空识曲历史');
          ctx.ui.refreshPanel();
        }
      },
    });
    activeCleanup = async () => {
      await stopCapture(false);
      if (ctx.audioMatch && typeof ctx.audioMatch.setOrbVisible === 'function') {
        await ctx.audioMatch.setOrbVisible(false).catch(() => {});
      }
    };
  },

  async teardown() {
    if (typeof activeCleanup === 'function') {
      const fn = activeCleanup;
      activeCleanup = null;
      await fn();
    }
  },
});
