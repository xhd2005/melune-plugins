// melune-karaoke v3.0.0 (melune-ext/v1)
// KuGou Official Accompany + Magic Multi-Track Song Effects + Zero-Heat 3-Band Time-Domain Fallback.

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const STATE_KEY = 'karaoke.v3.state';

    const EFFECTS = [
      { id: 'off', label: '原声', badge: '原唱' },
      { id: 'accompany', label: '伴奏', badge: '纯伴奏' },
      { id: 'vocal', label: '人声', badge: '仅人声' },
      { id: 'piano', label: '钢琴', badge: '钢琴' },
      { id: 'subwoofer', label: '骨笛', badge: '骨笛' },
      { id: 'ancient', label: '尤克里里', badge: '尤克里里' },
      { id: 'surnay', label: '唢呐', badge: '唢呐' },
      { id: 'dj', label: 'DJ', badge: 'DJ' },
    ];

    const EFFECT_MAP = Object.fromEntries(EFFECTS.map((item) => [item.id, item]));

    const BASS_BOOST_OPTIONS = [
      { id: '0', label: '原味 0dB', db: 0 },
      { id: '1.5', label: '均衡 +1.5dB', db: 1.5 },
      { id: '3', label: '浑厚 +3dB', db: 3 },
    ];

    let state = {
      effectId: 'off',
      strength: 100,
      lowCutHz: 110,
      highCutHz: 7500,
      bassBoostDb: 1.5,
    };

    let runtime = {
      engine: 'local', // 'cloud' | 'local'
      sourceLabel: '原唱',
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
        modeLabel: enabled ? runtime.sourceLabel || meta.label : '原唱',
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
        runtime.sourceLabel = '原唱';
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
          if (!silent) ctx.ui.toast('当前为本地曲目，已开启零发热本地消音');
          ctx.ui.refreshPanel();
          return;
        }
        if (!silent) ctx.ui.toast('请先播放酷狗在线歌曲后再切换云端音效');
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
            if (!silent) ctx.ui.toast(`已切换：${runtime.sourceLabel}`);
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
            if (!silent) ctx.ui.toast(`已开启云端${runtime.sourceLabel}`);
            ctx.ui.refreshPanel();
            return;
          }
        }
      }

      // Fallback when cloud stream is unavailable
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
        if (!silent) ctx.ui.toast('未匹配到官方伴奏，已切换零发热本地消音');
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
        label: '歌曲音效与伴唱',
        getState: resolveEffectState,
        setMode,
        setEffect: (id) => applyEffect(id),
        setStrength,
        cycleMode,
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

        const statusText = eff.switching
          ? '正在匹配云端官方伴奏 / 魔法音轨…'
          : !eff.enabled
            ? '点击「伴奏」优先匹配官方原版伴奏，未匹配时自动改用零发热本地消音。'
            : eff.engine === 'cloud'
              ? `当前正播放云端「${eff.modeLabel}」音轨（原汁伴奏、零发热）。`
              : `当前使用零发热本地消音（深度 ${state.strength}% · LR4 三频段保护低音鼓点）。`;

        return {
          sections: [
            {
              title: '歌曲音效',
              blocks: [
                {
                  type: 'filter-chips',
                  items: EFFECTS.map((fx) => ({
                    id: `fx_${fx.id}`,
                    label: fx.label,
                    active: state.effectId === fx.id,
                    action: 'set_effect',
                    payload: { effectId: fx.id },
                    allowWhileBusy: true,
                  })),
                },
                {
                  type: 'notice',
                  tone: eff.enabled ? 'success' : 'info',
                  text: statusText,
                },
              ],
            },
            {
              title: '微调与入口',
              blocks: [
                {
                  type: 'collapsible',
                  id: 'karaoke_advanced',
                  title: '本地消音微调与快捷入口',
                  summary: `深度 ${state.strength}% · 入口${shortcutVisible ? '显示' : '隐藏'}`,
                  defaultOpen: false,
                  blocks: [
                    {
                      type: 'filter-chips',
                      title: '本地消音深度',
                      items: [40, 60, 80, 100].map((pct) => ({
                        id: `str_${pct}`,
                        label: `${pct}%`,
                        active: Math.abs(state.strength - pct) <= 5,
                        action: 'set_strength',
                        payload: { pct },
                      })),
                    },
                    {
                      type: 'segmented',
                      id: 'bassBoost',
                      value: String(state.bassBoostDb),
                      action: 'set_bass',
                      options: BASS_BOOST_OPTIONS.map((b) => ({ id: b.id, label: b.label })),
                    },
                    {
                      type: 'button-row',
                      buttons: [
                        {
                          id: 'toggle_player_shortcut',
                          label: shortcutVisible ? '隐藏播放页伴唱按钮' : '显示播放页伴唱按钮',
                          action: 'toggle_player_shortcut',
                          variant: 'secondary',
                        },
                      ],
                    },
                  ],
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
        if (action === 'set_strength') {
          const pct = Number((payload && payload.pct) || 100);
          ctx.ui.haptic('selection');
          await setStrength(pct);
          return;
        }
        if (action === 'set_bass') {
          const val = String((payload && (payload.value ?? payload.id)) || '1.5');
          const opt = BASS_BOOST_OPTIONS.find((b) => b.id === val) || BASS_BOOST_OPTIONS[1];
          state.bassBoostDb = opt.db;
          persist();
          if (state.effectId === 'accompany' && runtime.engine === 'local') {
            await setLocalDsp(true);
          }
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'toggle_player_shortcut') {
          if (typeof ctx.ui.setPlayerShortcutVisible === 'function' && typeof ctx.ui.getPlayerShortcutVisible === 'function') {
            const next = !ctx.ui.getPlayerShortcutVisible();
            ctx.ui.setPlayerShortcutVisible(next);
            ctx.ui.toast(next ? '已显示播放页伴唱按钮' : '已隐藏播放页伴唱按钮');
            ctx.ui.refreshPanel();
          }
        }
      },
    });
  },
});
