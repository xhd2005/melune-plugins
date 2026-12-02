// melune-karaoke v3.1.0 (melune-ext/v1)
// Song Track Effects & Karaoke Accompany: Clean 3-column sheet UI + footer bar registration + accurate MKV track selection.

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
      strength: 100,
      lowCutHz: 110,
      highCutHz: 7500,
      bassBoostDb: 1.5,
    };

    let runtime = {
      engine: 'local', // 'cloud' | 'local'
      sourceLabel: '原声',
      switching: false,
      activeMkvUrl: '',
    };

    let applySeq = 0;
    const effectUrlCache = new Map();

    const saved = await ctx.storage.get(STATE_KEY, null);
    if (saved && typeof saved === 'object') {
      if (saved.effectId && EFFECT_MAP[saved.effectId]) {
        state.effectId = saved.effectId;
      }
      if (Number.isFinite(Number(saved.strength))) {
        state.strength = Math.max(10, Math.min(100, Math.round(Number(saved.strength))));
      }
      if (Number.isFinite(Number(saved.bassBoostDb))) {
        state.bassBoostDb = Math.max(0, Math.min(6, Number(saved.bassBoostDb)));
      }
    }

    function persist() {
      void ctx.storage.set(STATE_KEY, {
        effectId: state.effectId === 'accompany' ? 'accompany' : 'off',
        strength: state.strength,
        bassBoostDb: state.bassBoostDb,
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
      const strengthRatio = !enabled ? 0 : Math.max(0.1, Math.min(1, state.strength / 100));
      return {
        enabled,
        mode: enabled ? 'instrumental' : 'off',
        modeLabel: enabled ? runtime.sourceLabel || meta.label : '原声',
        effectId: state.effectId,
        effectLabel: meta.label,
        engine: runtime.engine,
        switching: runtime.switching,
        strength: enabled ? strengthRatio : 0,
        lowCutHz: state.lowCutHz,
        highCutHz: state.highCutHz,
        bassBoostDb: state.bassBoostDb,
      };
    }

    async function setLocalDsp(enabled) {
      if (!ctx.audio || typeof ctx.audio.setVocalRemoval !== 'function') return;
      await ctx.audio.setVocalRemoval({
        enabled: Boolean(enabled),
        strength: Math.max(0.1, Math.min(1, state.strength / 100)),
        lowCutHz: state.lowCutHz,
        highCutHz: state.highCutHz,
        bassBoostDb: state.bassBoostDb,
      });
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
        runtime.engine = 'local';
        runtime.sourceLabel = '原声';
        runtime.switching = false;
        runtime.activeMkvUrl = '';
        persist();
        await setLocalDsp(false);
        if (ctx.audio && typeof ctx.audio.restoreOriginalTrack === 'function') {
          await ctx.audio.restoreOriginalTrack();
        }
        ctx.ui.refreshPanel();
        return;
      }

      const curTrack =
        ctx.player && typeof ctx.player.getCurrentTrack === 'function' ? ctx.player.getCurrentTrack() : null;

      if (!curTrack || !curTrack.hash) {
        if (normalized === 'accompany') {
          state.effectId = 'accompany';
          runtime.engine = 'local';
          runtime.sourceLabel = '本地消音';
          runtime.switching = false;
          persist();
          await setLocalDsp(true);
          if (!silent) ctx.ui.toast('当前为本地曲目，已开启本地消音');
          ctx.ui.refreshPanel();
          return;
        }
        if (!silent) ctx.ui.toast('请先播放在线歌曲后再切换歌曲音效');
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
            await setLocalDsp(false);
            runtime.engine = 'cloud';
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
            await setLocalDsp(false);
            runtime.engine = 'cloud';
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
      if (normalized === 'accompany') {
        if (ctx.audio && typeof ctx.audio.restoreOriginalTrack === 'function') {
          await ctx.audio.restoreOriginalTrack();
        }
        if (seq !== applySeq) return;
        runtime.engine = 'local';
        runtime.sourceLabel = '本地消音';
        persist();
        await setLocalDsp(true);
        if (!silent) ctx.ui.toast('暂无云端伴奏资源，已切换本地消音');
      } else {
        state.effectId = EFFECT_MAP[prevEffect] ? prevEffect : 'off';
        if (!silent) ctx.ui.toast(`当前歌曲暂不支持「${EFFECT_MAP[normalized].label}」`);
      }
      ctx.ui.refreshPanel();
    }

    async function setMode(nextMode) {
      await applyEffect(nextMode === 'instrumental' || nextMode === 'guide' ? 'accompany' : 'off');
    }

    async function setStrength(nextRatioOrPct) {
      const num = Number(nextRatioOrPct);
      if (!Number.isFinite(num)) return;
      const pct = num <= 1.05 ? Math.round(num * 100) : Math.round(num);
      state.strength = Math.max(10, Math.min(100, pct));
      persist();
      if (state.effectId === 'accompany' && runtime.engine === 'local') {
        await setLocalDsp(true);
      }
      ctx.ui.refreshPanel();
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
    } else {
      await setLocalDsp(false);
    }

    if (typeof ctx.registerAudioEffect === 'function') {
      ctx.registerAudioEffect({
        id: 'melune-karaoke',
        label: '伴奏音效',
        getState: resolveEffectState,
        setMode,
        setEffect: (id) => applyEffect(id),
        setStrength,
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
          text: eff.engine === 'cloud' ? eff.modeLabel : '本地消音',
          tone: 'accent',
        };
      },

      render() {
        const eff = resolveEffectState();
        const shortcutVisible =
          typeof ctx.ui.getPlayerShortcutVisible === 'function' ? Boolean(ctx.ui.getPlayerShortcutVisible()) : true;

        const sections = [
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
        ];

        const extraBlocks = [];

        if (eff.enabled && eff.engine === 'local' && state.effectId === 'accompany') {
          extraBlocks.push({
            type: 'notice',
            tone: 'info',
            text: '当前曲目正在使用本地消音处理。',
          });
          extraBlocks.push({
            type: 'filter-chips',
            title: '消音强度',
            items: [40, 60, 80, 100].map((pct) => ({
              id: `str_${pct}`,
              label: `${pct}%`,
              active: Math.abs(state.strength - pct) <= 5,
              action: 'set_strength',
              payload: { pct },
            })),
          });
        }

        extraBlocks.push({
          type: 'toggle',
          id: 'player_footer_shortcut',
          label: '在播放页底部显示麦克风图标',
          sub: '点击底部麦克风图标可直接打开此面板',
          value: shortcutVisible,
          action: 'toggle_player_shortcut',
        });

        sections.push({
          blocks: extraBlocks,
        });

        return {
          displayMode: 'sheet',
          sections,
        };
      },

      async onAction(action, payload) {
        if (action === 'set_effect') {
          const targetId = String((payload && payload.effectId) || 'off');
          ctx.ui.haptic('selection');
          await applyEffect(targetId);
          return;
        }
        if (action === 'set_strength') {
          const pct = Number((payload && payload.pct) || 100);
          ctx.ui.haptic('selection');
          await setStrength(pct);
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
