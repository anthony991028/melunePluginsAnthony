/**
 * melune-folia (封面视界) — v3.0.0
 *
 * Official melune-ext/v1 full visual stage package:
 * 1) 竖版封面视界 (歌单 | 专辑 | 歌手 Apple Watch 球面蜂窝 | 在播队列)
 * 2) 横屏舞台包: 沉浸工作台 (studio) + 2×2 封面矩阵 (mosaic) + 零闪烁 3D 封面墙 (coverflow)
 * Disabling/uninstalling restores EchoMusic to a pure minimalist portrait core.
 */

const STORAGE_KEY = 'folia.prefs.v3';
const LEGACY_KEY_V2 = 'folia.prefs.v2';
const LEGACY_KEY_V1 = 'folia.prefs.v1';

const DEFAULT_PREFS = {
  activeUiTab: 'portrait', // 'portrait' | 'landscape'
  portraitDefaultTab: 'albums',
  portraitGap: 8,
  portraitShowCaptions: false,
  enableStudio: true,
  enableMosaic: true,
  enableCoverFlow: true,
  tileGap: 2,
  showTileCaptions: false,
  rimGlow: true,
  autoRecenter: true,
  coverFlowScale: 'large', // 'large' | 'compact'
  coverFlowSpread: 'wide', // 'wide' | 'balanced'
};

function sanitizePrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const gapNum = Number(src.tileGap);
  const tileGap = gapNum === 0 || gapNum === 2 || gapNum === 6 ? gapNum : 2;
  const pGapNum = Number(src.portraitGap);
  const portraitGap = pGapNum === 0 || pGapNum === 8 || pGapNum === 12 ? pGapNum : 8;
  const activeUiTab = src.activeUiTab === 'landscape' ? 'landscape' : 'portrait';
  const portraitDefaultTab =
    src.portraitDefaultTab === 'playlists' || src.portraitDefaultTab === 'artists' || src.portraitDefaultTab === 'queue'
      ? src.portraitDefaultTab
      : 'albums';

  return {
    activeUiTab,
    portraitDefaultTab,
    portraitGap,
    portraitShowCaptions: Boolean(src.portraitShowCaptions),
    enableStudio: src.enableStudio !== false,
    enableMosaic: src.enableMosaic !== false,
    enableCoverFlow: src.enableCoverFlow !== false,
    tileGap,
    showTileCaptions: Boolean(src.showTileCaptions),
    rimGlow: src.rimGlow !== false,
    autoRecenter: src.autoRecenter !== false,
    coverFlowScale: src.coverFlowScale === 'compact' ? 'compact' : 'large',
    coverFlowSpread: src.coverFlowSpread === 'balanced' ? 'balanced' : 'wide',
  };
}

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const legacyV2 = await ctx.storage.get(LEGACY_KEY_V2, null);
    const legacyV1 = legacyV2 || (await ctx.storage.get(LEGACY_KEY_V1, null));
    let prefs = sanitizePrefs(await ctx.storage.get(STORAGE_KEY, legacyV1 || DEFAULT_PREFS));

    function registerCapabilities() {
      if (typeof ctx.clearLandscapeStages === 'function') {
        ctx.clearLandscapeStages();
      }
      if (prefs.enableStudio) {
        ctx.registerLandscapeStage({
          id: 'studio',
          label: '沉浸工作台',
          shortLabel: '沉浸台',
          engine: 'landscape-studio',
          opaque: false,
          supportsPortraitWall: true,
        });
      }
      if (prefs.enableMosaic) {
        ctx.registerLandscapeStage({
          id: 'mosaic',
          label: 'Folia 封面矩阵',
          shortLabel: '封面矩阵',
          engine: 'folia-canvas-mosaic',
          opaque: true,
          supportsPortraitWall: true,
          options: {
            gap: prefs.tileGap,
            showTileCaptions: prefs.showTileCaptions,
            rimGlow: prefs.rimGlow,
            autoRecenter: prefs.autoRecenter,
            portraitGap: prefs.portraitGap,
            portraitShowCaptions: prefs.portraitShowCaptions,
            portraitDefaultTab: prefs.portraitDefaultTab,
          },
        });
      }
      if (prefs.enableCoverFlow) {
        ctx.registerLandscapeStage({
          id: 'coverflow',
          label: '3D 封面墙',
          shortLabel: '3D 封面',
          engine: 'coverflow-3d',
          opaque: false,
          supportsPortraitWall: true,
          options: {
            coverFlowScale: prefs.coverFlowScale,
            coverFlowSpread: prefs.coverFlowSpread,
          },
        });
      }
    }

    async function savePrefs(nextPatch) {
      prefs = sanitizePrefs({ ...prefs, ...nextPatch });
      await ctx.storage.set(STORAGE_KEY, prefs);
      registerCapabilities();
      ctx.ui.refreshPanel();
    }

    registerCapabilities();
    ctx.log('info', `封面视界 v3.0.0 已就绪 (tab=${prefs.activeUiTab}, studio=${prefs.enableStudio}, mosaic=${prefs.enableMosaic}, coverflow=${prefs.enableCoverFlow})`);

    ctx.registerPanel({
      getBadge() {
        const curStage = ctx.ui.getLandscapeStage ? ctx.ui.getLandscapeStage() : 'studio';
        if (curStage === 'mosaic' && prefs.enableMosaic) {
          return { text: '矩阵生效', tone: 'accent' };
        }
        if (curStage === 'coverflow' && prefs.enableCoverFlow) {
          return { text: '3D 封面', tone: 'accent' };
        }
        return { text: 'v3.0.0 就绪', tone: 'success' };
      },

      render() {
        const activeStage = ctx.ui.getLandscapeStage ? ctx.ui.getLandscapeStage() : 'studio';
        const stageName =
          activeStage === 'mosaic'
            ? '封面矩阵'
            : activeStage === 'coverflow'
              ? '3D 封面'
              : '沉浸台';

        const sections = [
          {
            blocks: [
              {
                type: 'segmented',
                id: 'folia-ui-tab',
                value: prefs.activeUiTab,
                action: 'switchUiTab',
                options: [
                  { id: 'portrait', label: '竖版视界' },
                  { id: 'landscape', label: '横屏舞台' },
                ],
              },
            ],
          },
        ];

        if (prefs.activeUiTab === 'portrait') {
          sections.push(
            {
              blocks: [
                {
                  type: 'hero-banner',
                  title: '全屏竖版「封面视界」',
                  subtitle: 'Apple Watch 球面蜂窝零重叠歌手簇 + 离屏精灵池高帧绘制，支持四向惯性拖拽',
                  badge: '高帧视界',
                  tone: 'rose',
                  stats: [
                    {
                      label: '默认入口栏',
                      value:
                        prefs.portraitDefaultTab === 'playlists'
                          ? '歌单'
                          : prefs.portraitDefaultTab === 'artists'
                            ? '歌手'
                            : prefs.portraitDefaultTab === 'queue'
                              ? '队列'
                              : '专辑',
                    },
                    { label: '砖块间距', value: `${prefs.portraitGap === 0 ? 2 : prefs.portraitGap}px` },
                  ],
                  primaryAction: {
                    label: '立即进入竖版封面视界',
                    action: 'openPortraitCoverWall',
                  },
                },
              ],
            },
            {
              title: '竖版视界个性化偏好',
              blocks: [
                {
                  type: 'filter-chips',
                  title: '默认打开分类栏目',
                  items: [
                    { id: 'pt-alb', label: '专辑详情', active: prefs.portraitDefaultTab === 'albums', action: 'setPortraitTab', payload: { tab: 'albums' } },
                    { id: 'pt-pl', label: '云端歌单', active: prefs.portraitDefaultTab === 'playlists', action: 'setPortraitTab', payload: { tab: 'playlists' } },
                    { id: 'pt-art', label: '歌手头像', active: prefs.portraitDefaultTab === 'artists', action: 'setPortraitTab', payload: { tab: 'artists' } },
                    { id: 'pt-q', label: '在播队列', active: prefs.portraitDefaultTab === 'queue', action: 'setPortraitTab', payload: { tab: 'queue' } },
                  ],
                },
                {
                  type: 'filter-chips',
                  title: '竖版瓦片呼吸间距',
                  items: [
                    { id: 'pg-2', label: '紧凑 2px', active: prefs.portraitGap === 0, action: 'setPortraitGap', payload: { gap: 0 } },
                    { id: 'pg-8', label: '经典 8px', active: prefs.portraitGap === 8, action: 'setPortraitGap', payload: { gap: 8 } },
                    { id: 'pg-12', label: '宽松 12px', active: prefs.portraitGap === 12, action: 'setPortraitGap', payload: { gap: 12 } },
                  ],
                },
                {
                  type: 'toggle',
                  id: 'folia-pt-captions',
                  label: '专辑 / 队列瓦片显示标题底栏',
                  sub: '歌单与歌手默认显示名称，此开关控制专辑/队列封绘是否叠加底栏文字',
                  value: prefs.portraitShowCaptions,
                  action: 'togglePortraitCaptions',
                },
              ],
            },
          );
        } else {
          sections.push(
            {
              blocks: [
                {
                  type: 'hero-banner',
                  title: '横屏三大视觉舞台包',
                  subtitle: '主包已解耦为纯竖屏模式；所有横屏舞台统一由本插件按需挂载，停用即隐身还原',
                  badge: `默认：${stageName}`,
                  tone: 'emerald',
                  stats: [
                    { label: '默认横屏舞台', value: stageName },
                    {
                      label: '已启用舞台',
                      value: `${[prefs.enableStudio, prefs.enableMosaic, prefs.enableCoverFlow].filter(Boolean).length} / 3`,
                    },
                  ],
                  primaryAction: {
                    label: prefs.enableMosaic ? '立即体验 2×2 封面矩阵' : '立即进入横屏舞台',
                    action: prefs.enableMosaic ? 'previewLandscapeMosaic' : 'previewLandscapeCoverFlow',
                    disabled: !prefs.enableStudio && !prefs.enableMosaic && !prefs.enableCoverFlow,
                  },
                  secondaryAction: {
                    label: '立即体验 3D 封面墙',
                    action: 'previewLandscapeCoverFlow',
                    disabled: !prefs.enableCoverFlow,
                  },
                },
              ],
            },
            {
              title: '横屏舞台模块开关',
              blocks: [
                {
                  type: 'toggle',
                  id: 'folia-enable-studio',
                  label: '启用横屏「沉浸工作台」',
                  sub: '左封面黑胶转盘 + 右歌词与播控工作台',
                  value: prefs.enableStudio,
                  action: 'toggleStageModule',
                  payload: { key: 'enableStudio' },
                },
                {
                  type: 'toggle',
                  id: 'folia-enable-mosaic',
                  label: '启用横屏「2×2 封面矩阵」',
                  sub: '居中 2×2 高光主卡 + 四周精选队列封绘墙',
                  value: prefs.enableMosaic,
                  action: 'toggleStageModule',
                  payload: { key: 'enableMosaic' },
                },
                {
                  type: 'toggle',
                  id: 'folia-enable-coverflow',
                  label: '启用横屏「零闪烁 3D 封面墙」',
                  sub: '原生 GPU 3D 卡片栈，丝滑无闪烁无撕裂',
                  value: prefs.enableCoverFlow,
                  action: 'toggleStageModule',
                  payload: { key: 'enableCoverFlow' },
                },
                {
                  type: 'filter-chips',
                  title: '设为默认横屏入口舞台',
                  items: [
                    { id: 'def-studio', label: '沉浸台', active: activeStage === 'studio', action: 'setDefaultStage', payload: { stage: 'studio' } },
                    { id: 'def-mosaic', label: '封面矩阵', active: activeStage === 'mosaic', action: 'setDefaultStage', payload: { stage: 'mosaic' } },
                    { id: 'def-coverflow', label: '3D 封面', active: activeStage === 'coverflow', action: 'setDefaultStage', payload: { stage: 'coverflow' } },
                  ],
                },
              ],
            },
            {
              title: '3D 封面墙参数调校',
              blocks: [
                {
                  type: 'filter-chips',
                  title: '中心主卡尺寸',
                  items: [
                    { id: 'cf-large', label: '饱满大卡 (推荐)', active: prefs.coverFlowScale === 'large', action: 'setCoverFlowScale', payload: { value: 'large' } },
                    { id: 'cf-compact', label: '紧凑经典', active: prefs.coverFlowScale === 'compact', action: 'setCoverFlowScale', payload: { value: 'compact' } },
                  ],
                },
                {
                  type: 'filter-chips',
                  title: '侧翼扇面展开宽度',
                  items: [
                    { id: 'cf-wide', label: '宽幅扇面 (推荐)', active: prefs.coverFlowSpread === 'wide', action: 'setCoverFlowSpread', payload: { value: 'wide' } },
                    { id: 'cf-bal', label: '紧凑堆叠', active: prefs.coverFlowSpread === 'balanced', action: 'setCoverFlowSpread', payload: { value: 'balanced' } },
                  ],
                },
              ],
            },
            {
              title: '2×2 封面矩阵视觉微调',
              blocks: [
                {
                  type: 'filter-chips',
                  title: '封面砖块间距',
                  items: [
                    { id: 'gap-0', label: '无缝 0px', active: prefs.tileGap === 0, action: 'setGap', payload: { gap: 0 } },
                    { id: 'gap-2', label: '微缝 2px', active: prefs.tileGap === 2, action: 'setGap', payload: { gap: 2 } },
                    { id: 'gap-6', label: '宽松 6px', active: prefs.tileGap === 6, action: 'setGap', payload: { gap: 6 } },
                  ],
                },
                {
                  type: 'toggle',
                  id: 'folia-captions',
                  label: '周围封面显示歌名底栏',
                  sub: '开启后在矩阵侧卡底部呈现半透歌名',
                  value: prefs.showTileCaptions,
                  action: 'toggleCaptions',
                },
                {
                  type: 'toggle',
                  id: 'folia-rim',
                  label: '当前主卡霓虹色调光环',
                  sub: '随封面主色实时渲染居中 2×2 高亮边框',
                  value: prefs.rimGlow,
                  action: 'toggleRimGlow',
                },
                {
                  type: 'toggle',
                  id: 'folia-recenter',
                  label: '切歌时自动居中回正',
                  sub: '在矩阵中切换曲目后平滑回焦中央播放卡',
                  value: prefs.autoRecenter,
                  action: 'toggleAutoRecenter',
                },
              ],
            },
          );
        }

        sections.push({
          title: '播放页快捷入口',
          blocks: [
            {
              type: 'toggle',
              id: 'folia-player-shortcut',
              label: '在播放页显示封面视界与横屏按钮',
              sub: '关闭后播放页隐藏顶部左/右封面视界与横屏切换按钮，可在插件页或菜单随时打开',
              value: typeof ctx.ui.getPlayerShortcutVisible === 'function' ? Boolean(ctx.ui.getPlayerShortcutVisible()) : true,
              action: 'togglePlayerShortcut',
            },
          ],
        });

        return {
          subtitle: '封面视界 v3.1.0 · 停用即卸载全部横屏与竖版舞台',
          sections,
        };
      },

      async onAction(action, payload) {
        if (action === 'switchUiTab') {
          const picked =
            (payload && payload.value) ||
            (payload && payload.id && payload.id !== 'folia-ui-tab' ? payload.id : '') ||
            'portrait';
          await savePrefs({ activeUiTab: String(picked) });
          return;
        }
        if (action === 'openPortraitCoverWall') {
          if (typeof ctx.ui.openPortraitCoverWall === 'function') {
            ctx.ui.openPortraitCoverWall(prefs.portraitDefaultTab);
          } else {
            ctx.ui.toast('请升级至最新版弥音客户端以体验竖版封面视界');
          }
          return;
        }
        if (action === 'setPortraitTab') {
          await savePrefs({ portraitDefaultTab: String((payload && payload.tab) || 'albums') });
          ctx.ui.toast('已更新竖版视界默认入口栏目');
          return;
        }
        if (action === 'setPortraitGap') {
          await savePrefs({ portraitGap: Number(payload && payload.gap) });
          ctx.ui.toast(`竖版砖墙间距已设为 ${prefs.portraitGap === 0 ? '2' : prefs.portraitGap}px`);
          return;
        }
        if (action === 'togglePortraitCaptions') {
          await savePrefs({ portraitShowCaptions: !prefs.portraitShowCaptions });
          ctx.ui.toast(prefs.portraitShowCaptions ? '已开启专辑与队列底栏标题' : '已开启纯净专辑墙视图');
          return;
        }
        if (action === 'toggleStageModule') {
          const key = String((payload && payload.key) || '');
          if (key === 'enableStudio' || key === 'enableMosaic' || key === 'enableCoverFlow') {
            await savePrefs({ [key]: !prefs[key] });
            ctx.ui.toast(prefs[key] ? '已启用该横屏舞台模块' : '已停用该横屏舞台模块');
          }
          return;
        }
        if (action === 'setDefaultStage') {
          const stage = String((payload && payload.stage) || 'studio');
          ctx.ui.setLandscapeStage && ctx.ui.setLandscapeStage(stage);
          ctx.ui.refreshPanel();
          ctx.ui.toast(`横屏默认舞台已设为：${stage === 'mosaic' ? '封面矩阵' : stage === 'coverflow' ? '3D 封面墙' : '沉浸工作台'}`);
          return;
        }
        if (action === 'toggleDefaultStage') {
          const cur = ctx.ui.getLandscapeStage ? ctx.ui.getLandscapeStage() : 'studio';
          const next = cur === 'mosaic' ? 'studio' : 'mosaic';
          ctx.ui.setLandscapeStage && ctx.ui.setLandscapeStage(next);
          ctx.ui.refreshPanel();
          ctx.ui.toast(next === 'mosaic' ? '横屏默认将打开 Folia 封面矩阵' : '横屏默认已恢复沉浸台');
          return;
        }
        if (action === 'previewLandscapeMosaic') {
          if (!prefs.enableMosaic) await savePrefs({ enableMosaic: true });
          if (typeof ctx.ui.previewLandscapeStage === 'function') {
            ctx.ui.previewLandscapeStage('mosaic');
          } else {
            ctx.ui.setLandscapeStage && ctx.ui.setLandscapeStage('mosaic');
            ctx.ui.toast('已设为默认封面矩阵，旋转至横屏即可体验');
          }
          return;
        }
        if (action === 'previewLandscapeCoverFlow') {
          if (!prefs.enableCoverFlow) await savePrefs({ enableCoverFlow: true });
          if (typeof ctx.ui.previewLandscapeStage === 'function') {
            ctx.ui.previewLandscapeStage('coverflow');
          } else {
            ctx.ui.setLandscapeStage && ctx.ui.setLandscapeStage('coverflow');
            ctx.ui.toast('已设为默认 3D 封面墙，旋转至横屏即可体验');
          }
          return;
        }
        if (action === 'setCoverFlowScale') {
          const v = payload && payload.value === 'compact' ? 'compact' : 'large';
          await savePrefs({ coverFlowScale: v });
          ctx.ui.toast(v === 'large' ? '3D 封面尺寸已设为饱满大卡' : '3D 封面尺寸已设为紧凑经典');
          return;
        }
        if (action === 'setCoverFlowSpread') {
          const v = payload && payload.value === 'balanced' ? 'balanced' : 'wide';
          await savePrefs({ coverFlowSpread: v });
          ctx.ui.toast(v === 'wide' ? '3D 封面扇面已设为宽幅展开' : '3D 封面扇面已设为紧凑堆叠');
          return;
        }
        if (action === 'setGap') {
          await savePrefs({ tileGap: Number(payload && payload.gap) });
          ctx.ui.toast(`横屏矩阵间距已调整为 ${prefs.tileGap}px`);
          return;
        }
        if (action === 'toggleCaptions') {
          await savePrefs({ showTileCaptions: !prefs.showTileCaptions });
          ctx.ui.toast(prefs.showTileCaptions ? '已开启矩阵封面歌名底栏' : '已隐藏矩阵封面歌名底栏');
          return;
        }
        if (action === 'toggleRimGlow') {
          await savePrefs({ rimGlow: !prefs.rimGlow });
          ctx.ui.toast(prefs.rimGlow ? '已开启当前主卡霓虹光环' : '已关闭当前主卡霓虹光环');
          return;
        }
        if (action === 'toggleAutoRecenter') {
          await savePrefs({ autoRecenter: !prefs.autoRecenter });
          ctx.ui.toast(prefs.autoRecenter ? '已开启切歌自动居中回正' : '已关闭切歌自动居中回正');
          return;
        }
        if (action === 'togglePlayerShortcut') {
          const cur = typeof ctx.ui.getPlayerShortcutVisible === 'function' ? Boolean(ctx.ui.getPlayerShortcutVisible()) : true;
          if (typeof ctx.ui.setPlayerShortcutVisible === 'function') {
            ctx.ui.setPlayerShortcutVisible(!cur);
            ctx.ui.refreshPanel();
            ctx.ui.toast(!cur ? '已在播放页显示封面视界与横屏按钮' : '已隐藏播放页顶部快捷入口');
          }
        }
      },
    });
  },
});
