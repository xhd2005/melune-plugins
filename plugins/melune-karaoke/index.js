// melune-karaoke v3.2.0 (melune-ext/v1)
// Cloud Song Track Effects & Official Accompany (local vocal removal retired).

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const STATE_KEY = 'karaoke.v3.state';

    const EFFECTS = [
      { id: 'off', label: '原声' },
      { id: 'piano', label: '钢琴' },
      { id: 'vocal', label: '人声' },
      { id: 'accompany', label: '伴奏' },
      { id: 'subwoofer', label: '骨笛' },
      { id: 'ancient', label: '尤克里里' },
      { id: 'surnay', label: '唢呐' },
      { id: 'dj', label: 'DJ' },
    ];

    const EFFECT_MAP = Object.fromEntries(EFFECTS.map((item) => [item.id, item]));

    let state = {
      effectId: 'off',
    };

    let runtime = {
      sourceLabel: '原声',
      switching: false,
      activeMkvUrl: '',
    };

    let applySeq = 0;
    const effectUrlCache = new Map();

    const saved = await ctx.storage.get(STATE_KEY, null);
    if (saved && typeof saved === 'object' && saved.effectId && EFFECT_MAP[saved.effectId]) {
      state.effectId = saved.effectId === 'accompany' ? 'accompany' : 'off';
    }

    function persist() {
      void ctx.storage.set(STATE_KEY, {
        effectId: state.effectId === 'accompany' ? 'accompany' : 'off',
      });
    }

    function cacheKeyFor(track, effectId) {
      const idPart = String((track && (track.hash || track.id)) || '').toLowerCase();
      return idPart ? `${idPart}:${effectId}` : '';
    }

    function saveEffectCache(key, val) {
      if (!key) return;
      effectUrlCache.set(key, val);
      if (effectUrlCache.size > 32) {
        const oldest = effectUrlCache.keys().next().value;
        if (oldest) effectUrlCache.delete(oldest);
      }
    }

    function resolveEffectState() {
      const enabled = state.effectId !== 'off';
      const meta = EFFECT_MAP[state.effectId] || EFFECT_MAP.off;
      return {
        enabled,
        mode: enabled ? 'instrumental' : 'off',
        modeLabel: enabled ? runtime.sourceLabel || meta.label : '原声',
        effectId: state.effectId,
        effectLabel: meta.label,
        engine: 'cloud',
        switching: runtime.switching,
        strength: 0,
      };
    }

    async function resolveCloudEffect(track, effectId) {
      if (!track || !track.hash || !ctx.kugou || typeof ctx.kugou.resolveSongEffectUrl !== 'function') {
        return null;
      }
      const key = cacheKeyFor(track, effectId);
      if (key && effectUrlCache.has(key)) {
        return effectUrlCache.get(key);
      }
      const resolved = await ctx.kugou.resolveSongEffectUrl(
        {
          hash: track.hash,
          title: track.title,
          artist: track.artist,
          albumId: track.albumId,
          mixSongId: track.mixSongId,
        },
        effectId,
      );
      if (resolved && resolved.url) {
        saveEffectCache(key, resolved);
        return resolved;
      }
      return null;
    }

    async function applyEffect(nextEffectId, opts) {
      const silent = Boolean(opts && opts.silent);
      const seq = ++applySeq;
      const normalized = EFFECT_MAP[nextEffectId] ? nextEffectId : 'off';

      if (normalized === 'off') {
        state.effectId = 'off';
        runtime.sourceLabel = '原声';
        runtime.switching = false;
        runtime.activeMkvUrl = '';
        persist();
        if (ctx.audio && typeof ctx.audio.restoreOriginalTrack === 'function') {
          await ctx.audio.restoreOriginalTrack();
        }
        ctx.ui.refreshPanel();
        return;
      }

      const curTrack =
        ctx.player && typeof ctx.player.getCurrentTrack === 'function' ? ctx.player.getCurrentTrack() : null;

      if (!curTrack || !curTrack.hash) {
        if (!silent) ctx.ui.toast('仅在线歌曲支持云端伴奏与歌曲音效');
        state.effectId = 'off';
        runtime.sourceLabel = '原声';
        runtime.switching = false;
        ctx.ui.refreshPanel();
        return;
      }

      const prevEffect = state.effectId;
      state.effectId = normalized;
      runtime.switching = true;
      ctx.ui.refreshPanel();

      const resolved = await resolveCloudEffect(curTrack, normalized);
      if (seq !== applySeq) return;

      if (resolved && resolved.url) {
        if (
          resolved.kind === 'magic_mkv' &&
          runtime.activeMkvUrl === resolved.url &&
          ctx.audio &&
          typeof ctx.audio.selectVariantAudioTrack === 'function'
        ) {
          const flipped = await ctx.audio.selectVariantAudioTrack(resolved.audioTrackIndex, normalized);
          if (seq !== applySeq) return;
          if (flipped) {
            runtime.sourceLabel = resolved.label || EFFECT_MAP[normalized].label;
            runtime.switching = false;
            persist();
            if (!silent) ctx.ui.toast(`已切换至「${runtime.sourceLabel}」`);
            ctx.ui.refreshPanel();
            return;
          }
        }

        if (ctx.audio && typeof ctx.audio.swapTrackVariant === 'function') {
          const swapped = await ctx.audio.swapTrackVariant({
            url: resolved.url,
            variantId: normalized,
            audioTrackIndex: typeof resolved.audioTrackIndex === 'number' ? resolved.audioTrackIndex : -1,
          });
          if (seq !== applySeq) return;
          if (swapped && swapped.ok) {
            runtime.sourceLabel = resolved.label || EFFECT_MAP[normalized].label;
            runtime.activeMkvUrl = resolved.kind === 'magic_mkv' ? resolved.url : '';
            runtime.switching = false;
            persist();
            if (!silent) ctx.ui.toast(`已开启「${runtime.sourceLabel}」`);
            ctx.ui.refreshPanel();
            return;
          }
        }
      }

      runtime.switching = false;
      runtime.activeMkvUrl = '';
      state.effectId = EFFECT_MAP[prevEffect] ? prevEffect : 'off';
      if (state.effectId === 'off') {
        runtime.sourceLabel = '原声';
      }
      if (!silent) {
        ctx.ui.toast(`当前歌曲暂不支持「${EFFECT_MAP[normalized].label}」`);
      }
      ctx.ui.refreshPanel();
    }

    async function setMode(nextMode) {
      await applyEffect(nextMode === 'instrumental' || nextMode === 'guide' ? 'accompany' : 'off');
    }

    async function cycleMode() {
      const next = state.effectId === 'off' ? 'accompany' : 'off';
      await applyEffect(next);
    }

    if (ctx.player && typeof ctx.player.onTrackChange === 'function') {
      ctx.player.onTrackChange(() => {
        runtime.activeMkvUrl = '';
        if (state.effectId === 'accompany') {
          void applyEffect('accompany', { silent: true });
        } else if (state.effectId !== 'off') {
          void applyEffect('off', { silent: true });
        }
      });
    }

    if (state.effectId === 'accompany') {
      void applyEffect('accompany', { silent: true });
    }

    if (typeof ctx.registerAudioEffect === 'function') {
      ctx.registerAudioEffect({
        id: 'melune-karaoke',
        label: '伴奏音效',
        getState: resolveEffectState,
        setMode,
        setEffect: (id) => applyEffect(id),
        cycleMode,
      });
    }

    if (typeof ctx.registerPlayerAction === 'function') {
      ctx.registerPlayerAction({
        id: 'karaoke-panel',
        icon: 'microphone',
        label: '伴奏音效',
        isActive: () => state.effectId !== 'off',
        onTap: () => {
          if (typeof ctx.ui.openSelfPanel === 'function') {
            ctx.ui.openSelfPanel();
          }
        },
      });
    }

    ctx.registerPanel({
      getBadge() {
        const eff = resolveEffectState();
        if (!eff.enabled) return { text: '原声', tone: 'muted' };
        return {
          text: eff.modeLabel,
          tone: 'accent',
        };
      },

      render() {
        const eff = resolveEffectState();
        const shortcutVisible =
          typeof ctx.ui.getPlayerShortcutVisible === 'function' ? Boolean(ctx.ui.getPlayerShortcutVisible()) : true;

        return {
          displayMode: 'sheet',
          sections: [
            {
              title: '歌曲音效',
              blocks: [
                {
                  type: 'tile-grid',
                  id: 'song_effect_grid',
                  columns: 3,
                  items: EFFECTS.map((fx) => ({
                    id: fx.id,
                    label: fx.label,
                    active: state.effectId === fx.id,
                    loading: eff.switching && state.effectId === fx.id,
                    action: 'set_effect',
                    payload: { effectId: fx.id },
                  })),
                },
              ],
            },
            {
              blocks: [
                {
                  type: 'toggle',
                  id: 'player_footer_shortcut',
                  label: '在播放页底部显示麦克风图标',
                  sub: '点击底部麦克风图标可直接打开此面板',
                  value: shortcutVisible,
                  action: 'toggle_player_shortcut',
                },
              ],
            },
          ],
        };
      },

      async onAction(action, payload) {
        if (action === 'set_effect') {
          const targetId = String((payload && payload.effectId) || 'off');
          ctx.ui.haptic('selection');
          await applyEffect(targetId);
          return;
        }
        if (action === 'toggle_player_shortcut') {
          if (typeof ctx.ui.setPlayerShortcutVisible === 'function' && typeof ctx.ui.getPlayerShortcutVisible === 'function') {
            const next = !ctx.ui.getPlayerShortcutVisible();
            ctx.ui.setPlayerShortcutVisible(next);
            ctx.ui.toast(next ? '已在播放页底部显示图标' : '已隐藏播放页底部图标');
            ctx.ui.refreshPanel();
          }
        }
      },
    });
  },
});
