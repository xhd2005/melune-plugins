/**
 * melune-folia (Folia 视界) — v1.2.0
 *
 * Official melune-ext/v1 visual extension that decouples the 2D Folia Mosaic
 * (portrait + landscape) and Folia Editorial lyrics preset from core.
 */

const STORAGE_KEY = 'folia.prefs.v1';

const DEFAULT_PREFS = {
  tileGap: 2,
  showTileCaptions: false,
  rimGlow: true,
  autoRecenter: true,
  highlightGlow: true,
  contrast: 'soft',
};

function sanitizePrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const gapNum = Number(src.tileGap);
  const tileGap = gapNum === 0 || gapNum === 2 || gapNum === 6 ? gapNum : 2;
  return {
    tileGap,
    showTileCaptions: Boolean(src.showTileCaptions),
    rimGlow: src.rimGlow !== false,
    autoRecenter: src.autoRecenter !== false,
    highlightGlow: src.highlightGlow !== false,
    contrast: src.contrast === 'high' ? 'high' : 'soft',
  };
}

module.exports = defineMelunePlugin({
  async setup(ctx) {
    let prefs = sanitizePrefs(await ctx.storage.get(STORAGE_KEY, DEFAULT_PREFS));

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
          contrast: prefs.contrast,
          highlightGlow: prefs.highlightGlow,
        },
      });

      ctx.registerLyricStyle({
        id: 'folia',
        label: 'Folia 排版',
        shortLabel: 'Folia',
        engine: 'folia-editorial',
        options: {
          fontScale: 1.0,
          highlightGlow: prefs.highlightGlow,
          contrast: prefs.contrast,
          showBackgroundPill: prefs.contrast === 'high',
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
    ctx.log('info', `Folia 视界已挂载 (gap=${prefs.tileGap}px, contrast=${prefs.contrast})`);

    ctx.registerPanel({
      getBadge() {
        const curLyric = ctx.ui.getLyricStyle ? ctx.ui.getLyricStyle() : 'karaoke';
        return curLyric === 'folia'
          ? { text: 'Folia 歌词生效中', tone: 'accent' }
          : { text: '单画布 120Hz', tone: 'success' };
      },

      render() {
        const activeLyric = ctx.ui.getLyricStyle ? ctx.ui.getLyricStyle() : 'karaoke';
        const activeStage = ctx.ui.getLandscapeStage ? ctx.ui.getLandscapeStage() : 'studio';
        const isFoliaLyric = activeLyric === 'folia';
        const isMosaicDefault = activeStage === 'mosaic';

        return {
          subtitle: '已作为独立扩展接入弥音 · 停用或卸载即刻还原纯核心',
          sections: [
            {
              blocks: [
                {
                  type: 'hero-banner',
                  title: 'Folia 视界引擎',
                  subtitle: '横屏单 Canvas 无闪烁封面矩阵 + 全局编辑感高对比歌词排版',
                  badge: isFoliaLyric ? '歌词已开启' : '插件就绪',
                  tone: 'indigo',
                  stats: [
                    { label: '当前歌词样式', value: isFoliaLyric ? 'Folia' : '扫光' },
                    {
                      label: '默认横屏舞台',
                      value: isMosaicDefault ? '封面矩阵' : activeStage === 'coverflow' ? '封面墙' : '沉浸台',
                    },
                    { label: '瓦片缝隙', value: `${prefs.tileGap}px` },
                  ],
                  primaryAction: {
                    label: isFoliaLyric ? '还原默认逐字扫光' : '立即启用 Folia 歌词样式',
                    action: 'toggleFoliaLyric',
                  },
                  secondaryAction: {
                    label: isMosaicDefault ? '恢复默认沉浸台' : '设为默认横屏矩阵',
                    action: 'toggleDefaultStage',
                  },
                },
                {
                  type: 'button-row',
                  buttons: [
                    {
                      id: 'preview-mosaic',
                      label: '立即横屏体验封面矩阵',
                      action: 'previewLandscapeMosaic',
                      variant: 'primary',
                    },
                    {
                      id: 'open-portrait-wall',
                      label: '进入竖版封面视界',
                      action: 'openPortraitCoverWall',
                      variant: 'secondary',
                    },
                  ],
                },
              ],
            },
            {
              title: '横屏封面矩阵外观',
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
                  sub: '关闭时呈现纯净整墙专辑封绘，开启则附加底部半透歌名',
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
            {
              title: 'Folia 歌词排版预设',
              blocks: [
                {
                  type: 'filter-chips',
                  title: '背景衬托与层级反差',
                  items: [
                    { id: 'c-soft', label: '柔和渐变退隐', active: prefs.contrast === 'soft', action: 'setContrast', payload: { contrast: 'soft' } },
                    { id: 'c-high', label: '高对比聚焦气泡', active: prefs.contrast === 'high', action: 'setContrast', payload: { contrast: 'high' } },
                  ],
                },
                {
                  type: 'toggle',
                  id: 'folia-glow',
                  label: '焦点句柔和光晕',
                  sub: '为正在演唱的一行增加轻柔字体发光（Canvas 原生绘制，零闪烁）',
                  value: prefs.highlightGlow,
                  action: 'toggleHighlightGlow',
                },
              ],
            },
          ],
        };
      },

      async onAction(action, payload) {
        if (action === 'toggleFoliaLyric') {
          const cur = ctx.ui.getLyricStyle ? ctx.ui.getLyricStyle() : 'karaoke';
          const next = cur === 'folia' ? 'karaoke' : 'folia';
          ctx.ui.setLyricStyle?.(next);
          ctx.ui.toast(next === 'folia' ? '已全局切换为 Folia 歌词样式' : '已还原为逐字扫光样式');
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
        if (action === 'openPortraitCoverWall') {
          if (typeof ctx.ui.openPortraitCoverWall === 'function') {
            ctx.ui.openPortraitCoverWall('queue');
          } else {
            ctx.ui.toast('请将弥音客户端升级至 v2.6.4-beta.1+ 以体验竖版封面视界');
          }
          return;
        }
        if (action === 'setGap') {
          const gap = Number(payload?.gap);
          await savePrefs({ tileGap: gap });
          ctx.ui.toast(
            prefs.tileGap === 0
              ? '封面矩阵已切换为无缝贴合 (0px)'
              : prefs.tileGap === 6
                ? '封面矩阵已切换为宽松画册 (6px)'
                : '封面矩阵已切换为微缝层次 (2px)',
          );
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
        if (action === 'setContrast') {
          await savePrefs({ contrast: payload?.contrast === 'high' ? 'high' : 'soft' });
          ctx.ui.toast(prefs.contrast === 'high' ? '已开启高对比聚焦气泡与景深' : '已切换柔和渐变退隐');
          return;
        }
        if (action === 'toggleHighlightGlow') {
          await savePrefs({ highlightGlow: !prefs.highlightGlow });
          ctx.ui.toast(prefs.highlightGlow ? '已开启焦点歌词柔和光晕' : '已关闭焦点歌词光晕');
        }
      },
    });
  },
});
