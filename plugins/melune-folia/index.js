/**
 * melune-folia (封面视界) — v2.2.0
 *
 * Official melune-ext/v1 visual extension with 2 focused Cover Wall modes:
 * 1) 竖版视界 (歌单 | 专辑 | 歌手 | 在播队列 infinite brick wall)
 * 2) 横版矩阵 (2x2 Hero Mosaic stage)
 */

const STORAGE_KEY = 'folia.prefs.v2';
const LEGACY_KEY = 'folia.prefs.v1';

const DEFAULT_PREFS = {
  activeUiTab: 'portrait',
  portraitDefaultTab: 'albums',
  portraitGap: 8,
  portraitShowCaptions: false,
  tileGap: 2,
  showTileCaptions: false,
  rimGlow: true,
  autoRecenter: true,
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
    tileGap,
    showTileCaptions: Boolean(src.showTileCaptions),
    rimGlow: src.rimGlow !== false,
    autoRecenter: src.autoRecenter !== false,
  };
}

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const legacy = await ctx.storage.get(LEGACY_KEY, null);
    let prefs = sanitizePrefs(await ctx.storage.get(STORAGE_KEY, legacy || DEFAULT_PREFS));

    function registerCapabilities() {
      ctx.registerLandscapeStage({
        id: 'mosaic',
        label: 'Folia 封面矩阵',
        shortLabel: '封面矩阵',
        engine: 'folia-canvas-mosaic',
        opaque: true,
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

    async function savePrefs(nextPatch) {
      prefs = sanitizePrefs({ ...prefs, ...nextPatch });
      await ctx.storage.set(STORAGE_KEY, prefs);
      registerCapabilities();
      ctx.ui.refreshPanel();
    }

    registerCapabilities();
    ctx.log('info', `封面视界 v2.2.0 已就绪 (tab=${prefs.activeUiTab}, gap=${prefs.tileGap}px)`);

    ctx.registerPanel({
      getBadge() {
        const curStage = ctx.ui.getLandscapeStage ? ctx.ui.getLandscapeStage() : 'studio';
        return curStage === 'mosaic'
          ? { text: '矩阵生效', tone: 'accent' }
          : { text: 'v2.2.0 就绪', tone: 'success' };
      },

      render() {
        const activeStage = ctx.ui.getLandscapeStage ? ctx.ui.getLandscapeStage() : 'studio';
        const isMosaicDefault = activeStage === 'mosaic';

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
                  { id: 'landscape', label: '横版矩阵' },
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
                  subtitle: 'Apple Watch 球面蜂窝零重叠歌手簇 + 290ms 弹簧跨页动效，支持四向惯性拖拽',
                  badge: '120Hz 视界',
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
                  title: '横屏 2×2 封面矩阵舞台',
                  subtitle: '居中 2×2 模糊主卡支持直观触控切歌进度、周围满铺精选队列封绘墙',
                  badge: isMosaicDefault ? '默认舞台' : '已挂载',
                  tone: 'emerald',
                  stats: [
                    {
                      label: '默认横屏舞台',
                      value: isMosaicDefault ? '封面矩阵' : activeStage === 'coverflow' ? '封面墙' : '沉浸台',
                    },
                    { label: '瓦片缝隙', value: `${prefs.tileGap}px` },
                  ],
                  primaryAction: {
                    label: '立即横屏体验封面矩阵',
                    action: 'previewLandscapeMosaic',
                  },
                  secondaryAction: {
                    label: isMosaicDefault ? '恢复默认沉浸台' : '设为默认横屏舞台',
                    action: 'toggleDefaultStage',
                  },
                },
              ],
            },
            {
              title: '横屏矩阵视觉微调',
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

        return {
          subtitle: '封面视界 v2.1.0 · 停用或卸载即刻还原纯内核',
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
          await savePrefs({ portraitDefaultTab: String(payload?.tab || 'albums') });
          ctx.ui.toast('已更新竖版视界默认入口栏目');
          return;
        }
        if (action === 'setPortraitGap') {
          await savePrefs({ portraitGap: Number(payload?.gap) });
          ctx.ui.toast(`竖版砖墙间距已设为 ${prefs.portraitGap === 0 ? '2' : prefs.portraitGap}px`);
          return;
        }
        if (action === 'togglePortraitCaptions') {
          await savePrefs({ portraitShowCaptions: !prefs.portraitShowCaptions });
          ctx.ui.toast(prefs.portraitShowCaptions ? '已开启专辑与队列底栏标题' : '已开启纯净专辑墙视图');
          return;
        }
        if (action === 'toggleDefaultStage') {
          const cur = ctx.ui.getLandscapeStage ? ctx.ui.getLandscapeStage() : 'studio';
          const next = cur === 'mosaic' ? 'studio' : 'mosaic';
          ctx.ui.setLandscapeStage?.(next);
          ctx.ui.toast(next === 'mosaic' ? '横屏默认将打开 Folia 封面矩阵' : '横屏默认已恢复沉浸台');
          return;
        }
        if (action === 'previewLandscapeMosaic') {
          if (typeof ctx.ui.previewLandscapeStage === 'function') {
            ctx.ui.previewLandscapeStage('mosaic');
          } else {
            ctx.ui.setLandscapeStage?.('mosaic');
            ctx.ui.toast('已设为默认封面矩阵，旋转至横屏即可体验');
          }
          return;
        }
        if (action === 'setGap') {
          await savePrefs({ tileGap: Number(payload?.gap) });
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
        }
      },
    });
  },
});
