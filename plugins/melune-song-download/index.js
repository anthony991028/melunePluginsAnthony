/**
 * melune-song-download (歌曲下载) — v1.1.0
 *
 * Ported from echo-music-download v2.4.5 into melune-ext/v1 with Android native streaming I/O:
 * - Full-screen 3-tab UI ('正在下载' | '已下载' | '下载设置')
 * - 1-4 concurrent FIFO queue with single/global pause, resume, retry & cancel
 * - Host SongActionSheet & PlaylistDetailView explicit multi-select download triggers (no accidental 1-click full-playlist bulk queue)
 * - Native streaming MP3 (ID3v2.3) / FLAC (Vorbis Comment + Picture) cover & lyrics embedding + bilingual .lrc export
 */

const STORAGE_PREFS_KEY = 'songdl.prefs.v1';
const STORAGE_TASKS_KEY = 'songdl.tasks.v1';
const MAX_TASK_HISTORY = 400;

const QUALITY_LABELS = {
  '128': '128k',
  '320': '320k',
  flac: 'FLAC',
};

const STATE_TEXT = {
  queued: '排队中',
  launching: '解析音源…',
  downloading: '下载中',
  tagging: '写标签…',
  paused: '已暂停',
  done: '已完成',
  canceled: '已取消',
  failed: '失败',
};

function normalizeQuality(q) {
  if (q === '128' || q === '320' || q === 'flac') return q;
  return 'flac';
}

function normalizeNameFormat(fmt) {
  if (fmt === 'title-artist' || fmt === 'title') return fmt;
  return 'artist-title';
}

function formatBaseName(artist, title, nameFormat) {
  const a = String(artist || '').trim();
  const t = String(title || '未知歌曲').trim();
  if (nameFormat === 'title-artist') return a ? `${t} - ${a}` : t;
  if (nameFormat === 'title') return t;
  return a ? `${a} - ${t}` : t;
}

function formatBytesShort(bytes) {
  const n = Number(bytes || 0);
  if (n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function inferExt(url, quality) {
  const cleanUrl = String(url || '').split('?')[0].toLowerCase();
  if (cleanUrl.endsWith('.flac')) return 'flac';
  if (cleanUrl.endsWith('.ogg')) return 'ogg';
  if (cleanUrl.endsWith('.m4a')) return 'm4a';
  if (cleanUrl.endsWith('.wav')) return 'wav';
  if (cleanUrl.endsWith('.aac')) return 'aac';
  if (cleanUrl.endsWith('.mp3')) return 'mp3';
  return quality === 'flac' ? 'flac' : 'mp3';
}

function buildSongKey(song) {
  const hash = String((song && song.hash) || '').trim().toLowerCase();
  if (hash) return hash;
  return `${String((song && song.artist) || '').trim().toLowerCase()}::${String((song && song.title) || '').trim().toLowerCase()}`;
}

module.exports = defineMelunePlugin({
  async setup(ctx) {
    let prefs = await ctx.storage.get(STORAGE_PREFS_KEY, {});
    if (!prefs || typeof prefs !== 'object') prefs = {};
    prefs = {
      quality: normalizeQuality(prefs.quality),
      nameFormat: normalizeNameFormat(prefs.nameFormat),
      maxConcurrent: Math.max(1, Math.min(4, Math.floor(Number(prefs.maxConcurrent) || 2))),
      safTreeUri: String(prefs.safTreeUri || ''),
      saveDirLabel: String(prefs.saveDirLabel || 'Music/MELUNE'),
      embedTags: prefs.embedTags !== false,
      embedCover: prefs.embedCover !== false,
      embedLyrics: prefs.embedLyrics !== false,
      writeLrc: prefs.writeLrc !== false,
      preferBilingualLrc: prefs.preferBilingualLrc !== false,
      playlistSubfolder: Boolean(prefs.playlistSubfolder),
      skipExisting: prefs.skipExisting !== false,
      useUnblockFallback: prefs.useUnblockFallback !== false,
    };

    const storedTasks = await ctx.storage.get(STORAGE_TASKS_KEY, []);
    let tasks = Array.isArray(storedTasks)
      ? storedTasks.map((t) => {
          // Recover any interrupted in-flight tasks from previous app session as paused
          if (t && (t.state === 'downloading' || t.state === 'launching' || t.state === 'tagging')) {
            return { ...t, state: 'paused', speedBytesPerSec: 0 };
          }
          return t;
        })
      : [];

    let mainTab = 'downloading'; // 'downloading' | 'completed' | 'settings'
    let searchKeyword = '';
    let taskSeq = 0;
    let pumping = false;
    let lastProgressRefreshAt = 0;

    async function persistTasks() {
      if (tasks.length > MAX_TASK_HISTORY) {
        const active = tasks.filter((t) => t.state !== 'done' && t.state !== 'canceled');
        const finished = tasks.filter((t) => t.state === 'done' || t.state === 'canceled').slice(0, MAX_TASK_HISTORY - active.length);
        tasks = [...active, ...finished];
      }
      await ctx.storage.set(STORAGE_TASKS_KEY, tasks);
    }

    async function savePrefs(patch) {
      prefs = { ...prefs, ...patch };
      await ctx.storage.set(STORAGE_PREFS_KEY, prefs);
      ctx.ui.refreshPanel();
    }

    if (typeof ctx.media.onDownloadProgress === 'function') {
      await ctx.media.onDownloadProgress((ev) => {
        if (!ev || !ev.taskId) return;
        const target = tasks.find((t) => t.id === ev.taskId);
        if (!target) return;
        target.receivedBytes = Number(ev.receivedBytes || 0);
        target.totalBytes = Number(ev.totalBytes || target.totalBytes || 0);
        target.speedBytesPerSec = Number(ev.speedBytesPerSec || 0);
        if (ev.stage === 'tagging') target.state = 'tagging';
        else if (target.state === 'launching') target.state = 'downloading';
        const now = Date.now();
        if (now - lastProgressRefreshAt >= 320) {
          lastProgressRefreshAt = now;
          ctx.ui.refreshPanel();
        }
      });
    }

    async function executeTask(task) {
      try {
        task.state = 'launching';
        task.error = '';
        task.speedBytesPerSec = 0;
        ctx.ui.refreshPanel();

        if (typeof ctx.kugou.resolveTrackDownload !== 'function' || typeof ctx.media.downloadAudioFile !== 'function') {
          throw new Error('当前客户端版本不支持原生流式下载引擎');
        }

        const resolved = await ctx.kugou.resolveTrackDownload(
          task.song,
          prefs.quality,
          Boolean(prefs.useUnblockFallback),
        );
        if (task.state === 'paused' || task.state === 'canceled') return;

        let lrcContent = '';
        if ((prefs.embedLyrics || prefs.writeLrc) && typeof ctx.kugou.fetchFormattedLyrics === 'function') {
          lrcContent = await ctx.kugou.fetchFormattedLyrics(task.song, Boolean(prefs.preferBilingualLrc)).catch(() => '');
        }
        if (task.state === 'paused' || task.state === 'canceled') return;

        task.state = 'downloading';
        task.qualityTag = resolved.sourceTag || QUALITY_LABELS[resolved.quality] || prefs.quality;
        ctx.ui.refreshPanel();

        const ext = inferExt(resolved.url, resolved.quality || prefs.quality);
        const baseFileName = formatBaseName(task.song.artist, task.song.title, prefs.nameFormat);
        const subfolder = prefs.playlistSubfolder && task.playlistName ? task.playlistName : '';

        const res = await ctx.media.downloadAudioFile({
          taskId: task.id,
          url: resolved.url,
          headers: resolved.headers,
          baseFileName,
          ext,
          subfolder,
          safTreeUri: prefs.safTreeUri || undefined,
          skipExisting: Boolean(prefs.skipExisting),
          embedTags: Boolean(prefs.embedTags),
          title: task.song.title || '',
          artist: task.song.artist || '',
          album: task.song.album || '',
          coverUrl: prefs.embedCover ? (task.song.coverUrl || '') : '',
          lyricsText: prefs.embedLyrics ? lrcContent : '',
          writeLrc: Boolean(prefs.writeLrc && lrcContent),
          lrcContent,
        });

        if (task.state === 'paused' || task.state === 'canceled') return;
        task.state = 'done';
        task.ext = ext.toUpperCase();
        task.savedPath = res.savedPath || '';
        task.contentUri = res.contentUri || '';
        task.bytesWritten = Number(res.bytesWritten || task.receivedBytes || 0);
        task.tagged = Boolean(res.tagged);
        task.lrcWritten = Boolean(res.lrcWritten);
        task.skipped = Boolean(res.skipped);
        task.speedBytesPerSec = 0;
        task.completedAt = Date.now();
        await persistTasks();
      } catch (err) {
        if (task.state === 'paused' || task.state === 'canceled') {
          await persistTasks();
          return;
        }
        task.state = 'failed';
        task.speedBytesPerSec = 0;
        task.error = (err && err.message) || '下载失败';
        await persistTasks();
      } finally {
        ctx.ui.refreshPanel();
        void pumpQueue();
      }
    }

    async function pumpQueue() {
      if (pumping) return;
      pumping = true;
      try {
        while (true) {
          const runningCount = tasks.filter(
            (t) => t.state === 'launching' || t.state === 'downloading' || t.state === 'tagging',
          ).length;
          if (runningCount >= prefs.maxConcurrent) break;
          const next = tasks.find((t) => t.state === 'queued');
          if (!next) break;
          next.state = 'launching';
          void executeTask(next);
        }
      } finally {
        pumping = false;
      }
    }

    async function enqueueSongs(songs, playlistName) {
      if (!Array.isArray(songs) || !songs.length) {
        ctx.ui.toast('没有可加入下载队列的歌曲');
        return 0;
      }
      const existingActiveKeys = new Set(
        tasks
          .filter((t) => t.state !== 'canceled' && t.state !== 'failed')
          .map((t) => buildSongKey(t.song)),
      );
      let added = 0;
      for (const s of songs) {
        if (!s || !s.title) continue;
        const k = buildSongKey(s);
        if (existingActiveKeys.has(k)) continue;
        existingActiveKeys.add(k);
        tasks.unshift({
          id: `dl_${Date.now()}_${++taskSeq}`,
          song: {
            id: s.id || k,
            hash: s.hash || '',
            title: s.title || '未知歌曲',
            artist: s.artist || '未知歌手',
            album: s.album || '',
            coverUrl: s.coverUrl || '',
            duration: Number(s.duration || 0),
            albumId: s.albumId,
            mixSongId: s.mixSongId,
          },
          playlistName: playlistName ? String(playlistName).trim() : '',
          state: 'queued',
          qualityTag: QUALITY_LABELS[prefs.quality] || prefs.quality,
          receivedBytes: 0,
          totalBytes: 0,
          speedBytesPerSec: 0,
          error: '',
          savedPath: '',
          contentUri: '',
          bytesWritten: 0,
          ext: prefs.quality === 'flac' ? 'FLAC' : 'MP3',
          createdAt: Date.now(),
        });
        added += 1;
      }
      await persistTasks();
      if (added > 0) {
        ctx.ui.haptic('success');
        ctx.ui.toast(playlistName ? `已将「${playlistName}」中的 ${added} 首加入下载队列` : `已加入 ${added} 首下载任务`);
        void pumpQueue();
      } else {
        ctx.ui.toast('所选曲目已在下载或已完成列表中');
      }
      ctx.ui.refreshPanel();
      return added;
    }

    if (typeof ctx.registerMediaDownloader === 'function') {
      ctx.registerMediaDownloader({
        async enqueueTracks(songs, meta) {
          await enqueueSongs(songs, meta && meta.playlistName);
        },
      });
    }

    if (tasks.some((t) => t.state === 'queued')) {
      void pumpQueue();
    }

    ctx.log('info', `歌曲下载 v1.0.0 已就绪 (并发=${prefs.maxConcurrent}, 音质=${prefs.quality}, 目录=${prefs.saveDirLabel})`);

    ctx.registerPanel({
      getBadge() {
        const running = tasks.filter((t) => t.state === 'queued' || t.state === 'launching' || t.state === 'downloading' || t.state === 'tagging');
        const done = tasks.filter((t) => t.state === 'done');
        if (running.length > 0) {
          return { text: `下载 ${running.length}`, tone: 'accent' };
        }
        if (done.length > 0) {
          return { text: `已下 ${done.length}`, tone: 'success' };
        }
        return { text: '就绪', tone: 'muted' };
      },

      render() {
        const activeTasks = tasks.filter((t) => t.state !== 'done' && t.state !== 'canceled');
        const doneTasks = tasks.filter((t) => t.state === 'done');
        const safeTab = mainTab === 'completed' || mainTab === 'settings' ? mainTab : 'downloading';

        const sections = [
          {
            blocks: [
              {
                type: 'segmented',
                id: 'dlMainTab',
                value: safeTab,
                action: 'switchMainTab',
                options: [
                  { id: 'downloading', label: '正在下载', badge: activeTasks.length ? String(activeTasks.length) : undefined },
                  { id: 'completed', label: '已下载', badge: doneTasks.length ? String(doneTasks.length) : undefined },
                  { id: 'settings', label: '下载设置' },
                ],
              },
            ],
          },
        ];

        if (safeTab === 'downloading') {
          const hasQueuedOrRunning = activeTasks.some((t) => t.state === 'queued' || t.state === 'launching' || t.state === 'downloading' || t.state === 'tagging');
          const hasPaused = activeTasks.some((t) => t.state === 'paused');

          sections.push({
            blocks: [
              {
                type: 'compact-header',
                title: '歌曲下载',
                subtitle: activeTasks.length
                  ? `${activeTasks.length} 项进行/排队 · 音质 ${QUALITY_LABELS[prefs.quality]} · ${prefs.saveDirLabel}`
                  : `输出 ${QUALITY_LABELS[prefs.quality]} · 保存至 ${prefs.saveDirLabel}`,
                primaryAction: activeTasks.length
                  ? hasQueuedOrRunning
                    ? { label: '全部暂停', action: 'pauseAll' }
                    : { label: '全部继续', action: 'resumeAll', disabled: !hasPaused && !activeTasks.some((t) => t.state === 'failed') }
                  : { label: '下载当前播放', action: 'enqueueCurrent' },
                secondaryAction: activeTasks.length
                  ? { label: '下载当前歌', action: 'enqueueCurrent' }
                  : { label: '下载设置', action: 'gotoSettingsTab' },
              },
            ],
          });

          if (activeTasks.length > 0) {
            sections.push({
              blocks: [
                {
                  type: 'track-list',
                  title: `任务队列 (${activeTasks.length})`,
                  emptyText: '暂无下载任务',
                  items: activeTasks.slice(0, 80).map((t) => {
                    const pct = t.totalBytes > 0 ? Math.min(100, Math.round((t.receivedBytes * 100) / t.totalBytes)) : 0;
                    const speedText = t.speedBytesPerSec > 0 ? ` · ${formatBytesShort(t.speedBytesPerSec)}/s` : '';
                    const stateStr = t.state === 'failed'
                      ? (t.error || '下载失败')
                      : t.state === 'downloading' && t.totalBytes > 0
                        ? `${pct}%${speedText}`
                        : (STATE_TEXT[t.state] || t.state);
                    const isActiveState = t.state === 'downloading' || t.state === 'tagging' || t.state === 'launching' || t.state === 'queued';
                    return {
                      id: t.id,
                      title: t.song.title,
                      artist: `${t.song.artist} · ${stateStr}`,
                      coverUrl: t.song.coverUrl || '',
                      badge: t.qualityTag || t.ext,
                      badgeTone: t.state === 'failed' ? 'warning' : t.state === 'downloading' ? 'accent' : 'muted',
                      action: 'toggleTaskState',
                      payload: { taskId: t.id },
                      secondaryAction: {
                        label: isActiveState ? '暂停' : t.state === 'failed' ? '重试' : '移除',
                        icon: isActiveState ? 'edit' : 'refresh',
                        action: isActiveState ? 'pauseTask' : t.state === 'failed' ? 'retryTask' : 'removeTask',
                        payload: { taskId: t.id },
                      },
                    };
                  }),
                },
                {
                  type: 'button-row',
                  buttons: [
                    {
                      id: 'dlPauseResumeAll',
                      label: hasQueuedOrRunning ? '全部暂停' : '全部恢复下载',
                      action: hasQueuedOrRunning ? 'pauseAll' : 'resumeAll',
                      variant: 'secondary',
                    },
                    {
                      id: 'dlClearFailed',
                      label: '清理失败/暂停项',
                      action: 'clearInactiveTasks',
                      variant: 'danger',
                    },
                  ],
                },
              ],
            });
          } else {
            sections.push({
              blocks: [
                {
                  type: 'notice',
                  tone: 'info',
                  text: '在任意歌曲更多菜单（···）或歌单详情页点「下载」，即可直接加入高速流式下载队列；也可在「歌单与设置」整单批量加入。',
                },
              ],
            });
          }
        } else if (safeTab === 'completed') {
          const kw = searchKeyword.trim().toLowerCase();
          const filteredDone = kw
            ? doneTasks.filter((t) =>
                `${t.song.title} ${t.song.artist} ${t.savedPath}`.toLowerCase().includes(kw),
              )
            : doneTasks;

          sections.push({
            blocks: [
              {
                type: 'compact-header',
                title: '已下载音频',
                subtitle: `共 ${doneTasks.length} 首 · 保存于 ${prefs.saveDirLabel}`,
                primaryAction: {
                  label: '全部本地播放',
                  action: 'playAllCompleted',
                  disabled: filteredDone.length === 0,
                },
                secondaryAction: {
                  label: '清空记录',
                  action: 'clearDoneHistory',
                  disabled: doneTasks.length === 0,
                },
              },
              {
                type: 'search-bar',
                id: 'dlDoneSearch',
                placeholder: '搜索已下载歌名、歌手或目录…',
                value: searchKeyword,
                submitLabel: '筛选',
                action: 'setSearchKeyword',
                clearAction: 'setSearchKeyword',
              },
              {
                type: 'track-list',
                emptyText: doneTasks.length ? '没有匹配的已下载歌曲' : '暂无已下载曲目，下载完成后点击即可直接本地播放',
                items: filteredDone.slice(0, 100).map((t, idx) => ({
                  id: t.id,
                  title: t.song.title,
                  artist: `${t.song.artist}${t.tagged ? ' · 已嵌词图' : ''}${t.lrcWritten ? ' · .lrc' : ''}`,
                  album: t.savedPath || '',
                  coverUrl: t.song.coverUrl || '',
                  badge: t.ext || 'AUDIO',
                  badgeTone: t.ext === 'FLAC' ? 'accent' : 'muted',
                  durationText: formatBytesShort(t.bytesWritten),
                  action: 'playCompletedAt',
                  payload: { index: idx },
                })),
              },
            ],
          });
        } else {
          sections.push(
            {
              blocks: [
                {
                  type: 'notice',
                  tone: 'info',
                  text: '为防止误触批量下载整张歌单，已移除一键整单队列；请前往歌单详情长按多选或点按右上多选图标勾选曲目后下载，或在单曲菜单点击下载。',
                },
              ],
            },
            {
              title: '下载音质与保存位置',
              blocks: [
                {
                  type: 'filter-chips',
                  title: '首选下载音质',
                  items: [
                    { id: 'q-128', label: '标准 128k', active: prefs.quality === '128', action: 'setQuality', payload: { quality: '128' } },
                    { id: 'q-320', label: '高品 320k', active: prefs.quality === '320', action: 'setQuality', payload: { quality: '320' } },
                    { id: 'q-flac', label: '无损 FLAC 优先', active: prefs.quality === 'flac', action: 'setQuality', payload: { quality: 'flac' } },
                  ],
                },
                {
                  type: 'filter-chips',
                  title: '文件名格式',
                  items: [
                    { id: 'nf-at', label: '歌手 - 歌名', active: prefs.nameFormat === 'artist-title', action: 'setNameFormat', payload: { value: 'artist-title' } },
                    { id: 'nf-ta', label: '歌名 - 歌手', active: prefs.nameFormat === 'title-artist', action: 'setNameFormat', payload: { value: 'title-artist' } },
                    { id: 'nf-t', label: '仅歌名', active: prefs.nameFormat === 'title', action: 'setNameFormat', payload: { value: 'title' } },
                  ],
                },
                {
                  type: 'kv-grid',
                  items: [
                    { label: '当前保存目录', value: prefs.saveDirLabel || 'Music/MELUNE' },
                    { label: '存储授权', value: prefs.safTreeUri ? 'SAF 自选读写目录' : '系统公开 Music/MELUNE' },
                  ],
                },
                {
                  type: 'button-row',
                  buttons: [
                    {
                      id: 'pickDownloadDir',
                      label: '文件管理器选目录',
                      action: 'pickDownloadDir',
                      variant: 'primary',
                    },
                    ...(prefs.safTreeUri
                      ? [
                          {
                            id: 'resetDefaultDir',
                            label: '恢复默认目录',
                            action: 'resetDefaultDir',
                            variant: 'secondary',
                          },
                        ]
                      : []),
                  ],
                },
                {
                  type: 'stepper',
                  id: 'dlMaxConcurrent',
                  label: '最大同时下载任务数',
                  sub: '推荐 2 并发，Wi-Fi 环境下可调至 4',
                  value: prefs.maxConcurrent,
                  min: 1,
                  max: 4,
                  step: 1,
                  unit: '个',
                  action: 'setMaxConcurrent',
                },
              ],
            },
            {
              blocks: [
                {
                  type: 'collapsible',
                  id: 'dlAdvancedTags',
                  title: '标签内嵌、双语歌词与解灰规则',
                  summary: 'ID3v2 / FLAC 封面内嵌 · 双语 .lrc · 解灰',
                  defaultOpen: false,
                  blocks: [
                    {
                      type: 'toggle',
                      id: 'optEmbedTags',
                      label: '原生流式写入 MP3 / FLAC 标签',
                      sub: '写入歌名、歌手与专辑元数据（零内存膨胀）',
                      value: prefs.embedTags,
                      action: 'togglePref',
                      payload: { key: 'embedTags' },
                    },
                    {
                      type: 'toggle',
                      id: 'optEmbedCover',
                      label: '内嵌高清专辑封面（APIC / PICTURE）',
                      value: prefs.embedCover,
                      action: 'togglePref',
                      payload: { key: 'embedCover' },
                    },
                    {
                      type: 'toggle',
                      id: 'optEmbedLyrics',
                      label: '内嵌歌词至音频文件',
                      value: prefs.embedLyrics,
                      action: 'togglePref',
                      payload: { key: 'embedLyrics' },
                    },
                    {
                      type: 'toggle',
                      id: 'optWriteLrc',
                      label: '同时保存同名 .lrc 歌词文件',
                      value: prefs.writeLrc,
                      action: 'togglePref',
                      payload: { key: 'writeLrc' },
                    },
                    {
                      type: 'toggle',
                      id: 'optBilingual',
                      label: '优先合并双语翻译歌词',
                      value: prefs.preferBilingualLrc,
                      action: 'togglePref',
                      payload: { key: 'preferBilingualLrc' },
                    },
                    {
                      type: 'toggle',
                      id: 'optSubfolder',
                      label: '批量下载按歌单名建子文件夹',
                      value: prefs.playlistSubfolder,
                      action: 'togglePref',
                      payload: { key: 'playlistSubfolder' },
                    },
                    {
                      type: 'toggle',
                      id: 'optSkipExisting',
                      label: '跳过目录中已存在的同名音频',
                      value: prefs.skipExisting,
                      action: 'togglePref',
                      payload: { key: 'skipExisting' },
                    },
                    {
                      type: 'toggle',
                      id: 'optUnblock',
                      label: '灰歌 / 试听受限自动联动解灰插件',
                      value: prefs.useUnblockFallback,
                      action: 'togglePref',
                      payload: { key: 'useUnblockFallback' },
                    },
                  ],
                },
              ],
            },
          );
        }

        return {
          displayMode: 'page',
          sections,
        };
      },

      async onAction(action, payload) {
        if (action === 'switchMainTab') {
          mainTab = String((payload && payload.value) || 'downloading');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'gotoSettingsTab' || action === 'gotoPlaylistsTab') {
          mainTab = 'settings';
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'setSearchKeyword') {
          searchKeyword = String((payload && payload.value) || '').trim();
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'enqueueCurrent') {
          const cur = ctx.player.getCurrentTrack();
          if (!cur || !cur.title) {
            ctx.ui.toast('当前没有正在播放的歌曲');
            return;
          }
          await enqueueSongs([cur]);
          return;
        }
        if (action === 'pauseTask') {
          const id = String((payload && payload.taskId) || '');
          const t = tasks.find((item) => item.id === id);
          if (t) {
            t.state = 'paused';
            t.speedBytesPerSec = 0;
            if (typeof ctx.media.cancelAudioDownload === 'function') {
              await ctx.media.cancelAudioDownload(id);
            }
            await persistTasks();
            ctx.ui.refreshPanel();
          }
          return;
        }
        if (action === 'retryTask') {
          const id = String((payload && payload.taskId) || '');
          const t = tasks.find((item) => item.id === id);
          if (t) {
            t.state = 'queued';
            t.error = '';
            await persistTasks();
            void pumpQueue();
            ctx.ui.refreshPanel();
          }
          return;
        }
        if (action === 'removeTask') {
          const id = String((payload && payload.taskId) || '');
          tasks = tasks.filter((item) => item.id !== id);
          await persistTasks();
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'toggleTaskState') {
          const id = String((payload && payload.taskId) || '');
          const t = tasks.find((item) => item.id === id);
          if (!t) return;
          if (t.state === 'downloading' || t.state === 'launching' || t.state === 'tagging' || t.state === 'queued') {
            t.state = 'paused';
            t.speedBytesPerSec = 0;
            if (typeof ctx.media.cancelAudioDownload === 'function') {
              await ctx.media.cancelAudioDownload(id);
            }
          } else if (t.state === 'paused' || t.state === 'failed') {
            t.state = 'queued';
            t.error = '';
            void pumpQueue();
          }
          await persistTasks();
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'pauseAll') {
          for (const t of tasks) {
            if (t.state === 'queued' || t.state === 'launching' || t.state === 'downloading' || t.state === 'tagging') {
              t.state = 'paused';
              t.speedBytesPerSec = 0;
              if (typeof ctx.media.cancelAudioDownload === 'function') {
                void ctx.media.cancelAudioDownload(t.id);
              }
            }
          }
          await persistTasks();
          ctx.ui.toast('已暂停全部下载任务');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'resumeAll') {
          for (const t of tasks) {
            if (t.state === 'paused' || t.state === 'failed') {
              t.state = 'queued';
              t.error = '';
            }
          }
          await persistTasks();
          void pumpQueue();
          ctx.ui.toast('已恢复下载队列');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'clearInactiveTasks') {
          tasks = tasks.filter((t) => t.state === 'queued' || t.state === 'launching' || t.state === 'downloading' || t.state === 'tagging' || t.state === 'done');
          await persistTasks();
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'clearDoneHistory') {
          tasks = tasks.filter((t) => t.state !== 'done');
          await persistTasks();
          ctx.ui.toast('已清空已下载列表记录（本机音频文件保留）');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'playAllCompleted' || action === 'playCompletedAt') {
          const kw = searchKeyword.trim().toLowerCase();
          const doneList = tasks.filter((t) => t.state === 'done');
          const scoped = kw
            ? doneList.filter((t) => `${t.song.title} ${t.song.artist} ${t.savedPath}`.toLowerCase().includes(kw))
            : doneList;
          const playable = scoped
            .filter((t) => Boolean(t.contentUri))
            .map((t) => ({
              ...t.song,
              id: `dl_local_${t.id}`,
              url: t.contentUri,
              localUri: t.contentUri,
              extName: t.ext || 'MP3',
            }));
          if (!playable.length) {
            ctx.ui.toast('暂无可直接播放的本地文件 URI');
            return;
          }
          const idx = action === 'playCompletedAt' ? Number((payload && payload.index) || 0) : 0;
          await ctx.player.playTracks(playable, Math.max(0, Math.min(playable.length - 1, idx)));
          ctx.ui.toast('已开始本地直放已下载曲目');
          return;
        }
        if (action === 'setQuality') {
          await savePrefs({ quality: normalizeQuality(payload && payload.quality) });
          return;
        }
        if (action === 'setNameFormat') {
          await savePrefs({ nameFormat: normalizeNameFormat(payload && payload.value) });
          return;
        }
        if (action === 'setMaxConcurrent') {
          const v = Math.max(1, Math.min(4, Math.floor(Number((payload && payload.value) || 2))));
          await savePrefs({ maxConcurrent: v });
          void pumpQueue();
          return;
        }
        if (action === 'pickDownloadDir') {
          if (typeof ctx.media.pickFolder !== 'function') {
            ctx.ui.toast('当前版本暂不支持文件管理器选目录');
            return;
          }
          const picked = await ctx.media.pickFolder();
          if (!picked || picked.cancelled || !picked.treeUri) return;
          const label = String(picked.path || picked.label || '自选 SAF 目录').trim();
          await savePrefs({ safTreeUri: picked.treeUri, saveDirLabel: label });
          ctx.ui.haptic('success');
          ctx.ui.toast(`下载目录已切换为：${label}`);
          return;
        }
        if (action === 'resetDefaultDir') {
          await savePrefs({ safTreeUri: '', saveDirLabel: 'Music/MELUNE' });
          ctx.ui.toast('已恢复默认目录 Music/MELUNE');
          return;
        }
        if (action === 'togglePref') {
          const key = String((payload && payload.key) || '');
          if (
            key === 'embedTags' ||
            key === 'embedCover' ||
            key === 'embedLyrics' ||
            key === 'writeLrc' ||
            key === 'preferBilingualLrc' ||
            key === 'playlistSubfolder' ||
            key === 'skipExisting' ||
            key === 'useUnblockFallback'
          ) {
            await savePrefs({ [key]: !prefs[key] });
          }
        }
      },
    });
  },
});
