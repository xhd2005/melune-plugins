// melune-karaoke v1.0.1 (melune-ext/v1)
// Real-time Linkwitz-Riley 4th-order Mid/Side band-split vocal removal & accompaniment DSP plugin.

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const STATE_KEY = 'karaoke.state.v1';

    const MODE_META = {
      off: { label: '原唱', defaultStrength: 0 },
      guide: { label: '导唱留声', defaultStrength: 58 },
      instrumental: { label: '纯伴奏', defaultStrength: 100 },
    };

    const BAND_PRESETS = {
      standard: { label: '标准均衡', lowCutHz: 130, highCutHz: 7500 },
      strong: { label: '强力消音', lowCutHz: 100, highCutHz: 9000 },
      male: { label: '男声主频', lowCutHz: 110, highCutHz: 5500 },
      female: { label: '女声高音', lowCutHz: 220, highCutHz: 8200 },
    };

    const BASS_BOOST_OPTIONS = [
      { id: '0', label: '原味 0dB', db: 0 },
      { id: '2.5', label: '均衡 +2.5dB', db: 2.5 },
      { id: '4.5', label: '浑厚 +4.5dB', db: 4.5 },
    ];

    let state = {
      mode: 'off',
      strength: 100,
      bandPreset: 'standard',
      bassBoostDb: 2.5,
    };

    const saved = await ctx.storage.get(STATE_KEY, null);
    if (saved && typeof saved === 'object') {
      if (saved.mode === 'off' || saved.mode === 'guide' || saved.mode === 'instrumental') {
        state.mode = saved.mode;
      }
      if (Number.isFinite(Number(saved.strength))) {
        state.strength = Math.max(10, Math.min(100, Math.round(Number(saved.strength))));
      }
      if (saved.bandPreset && BAND_PRESETS[saved.bandPreset]) {
        state.bandPreset = saved.bandPreset;
      }
      if (Number.isFinite(Number(saved.bassBoostDb))) {
        state.bassBoostDb = Math.max(0, Math.min(6, Number(saved.bassBoostDb)));
      }
    }

    function persist() {
      void ctx.storage.set(STATE_KEY, { ...state });
    }

    function resolveEffectState() {
      const band = BAND_PRESETS[state.bandPreset] || BAND_PRESETS.standard;
      const enabled = state.mode !== 'off';
      const strengthRatio = state.mode === 'off' ? 0 : Math.max(0, Math.min(1, state.strength / 100));
      const modeMeta = MODE_META[state.mode] || MODE_META.off;
      return {
        enabled,
        mode: state.mode,
        modeLabel: modeMeta.label,
        strength: enabled ? strengthRatio : 0,
        lowCutHz: band.lowCutHz,
        highCutHz: band.highCutHz,
        bassBoostDb: state.bassBoostDb,
      };
    }

    async function applyDsp() {
      const cfg = resolveEffectState();
      if (ctx.audio && typeof ctx.audio.setVocalRemoval === 'function') {
        await ctx.audio.setVocalRemoval({
          enabled: cfg.enabled,
          strength: cfg.strength,
          lowCutHz: cfg.lowCutHz,
          highCutHz: cfg.highCutHz,
          bassBoostDb: cfg.bassBoostDb,
        });
      }
    }

    async function setMode(nextMode) {
      if (nextMode !== 'off' && nextMode !== 'guide' && nextMode !== 'instrumental') return;
      state.mode = nextMode;
      if (nextMode === 'guide') {
        state.strength = MODE_META.guide.defaultStrength;
      } else if (nextMode === 'instrumental' && state.strength < 80) {
        state.strength = MODE_META.instrumental.defaultStrength;
      }
      persist();
      await applyDsp();
      if (typeof ctx.log === 'function') {
        ctx.log('info', `伴唱模式切换为「${MODE_META[nextMode].label}」`);
      }
      ctx.ui.refreshPanel();
    }

    async function cycleMode() {
      const order = ['off', 'guide', 'instrumental'];
      const idx = order.indexOf(state.mode);
      const next = order[(idx + 1) % order.length];
      await setMode(next);
      ctx.ui.toast(`伴唱消音：${MODE_META[next].label}`);
    }

    await applyDsp();

    if (typeof ctx.registerAudioEffect === 'function') {
      ctx.registerAudioEffect({
        id: 'melune-karaoke',
        label: '伴唱消音',
        getState: resolveEffectState,
        setMode,
        cycleMode,
      });
    }

    ctx.registerPanel({
      getBadge() {
        const eff = resolveEffectState();
        return {
          text: eff.enabled ? eff.modeLabel : '原唱',
          tone: eff.enabled ? 'accent' : 'muted',
        };
      },

      render() {
        const eff = resolveEffectState();
        const bassValue =
          BASS_BOOST_OPTIONS.reduce((best, opt) =>
            Math.abs(opt.db - state.bassBoostDb) < Math.abs(best.db - state.bassBoostDb) ? opt : best,
          ).id;

        return {
          displayMode: 'sheet',
          sections: [
            {
              blocks: [
                {
                  type: 'segmented',
                  id: 'mode',
                  value: state.mode,
                  action: 'set_mode',
                  options: [
                    { id: 'off', label: '原唱' },
                    { id: 'guide', label: '导唱留声', badge: '58%' },
                    { id: 'instrumental', label: '纯伴奏', badge: '100%' },
                  ],
                },
              ],
            },
            {
              title: '实时消音参数',
              blocks: [
                {
                  type: 'kv-grid',
                  columns: 3,
                  items: [
                    {
                      label: '人声消音',
                      value: eff.enabled ? `${state.strength}%` : '直通',
                      accent: eff.enabled,
                    },
                    {
                      label: '中置抑制带',
                      value: `${eff.lowCutHz}-${eff.highCutHz}Hz`,
                    },
                    {
                      label: '低频补偿',
                      value: `+${state.bassBoostDb.toFixed(1)}dB`,
                      accent: eff.enabled && state.bassBoostDb > 0,
                    },
                  ],
                },
                {
                  type: 'button-row',
                  buttons: [
                    {
                      id: 'strength_down',
                      label: '削弱 -10%',
                      action: 'step_strength',
                      payload: { delta: -10 },
                      variant: 'secondary',
                      disabled: state.strength <= 10,
                    },
                    {
                      id: 'strength_up',
                      label: '增强 +10%',
                      action: 'step_strength',
                      payload: { delta: 10 },
                      variant: state.mode === 'off' ? 'secondary' : 'primary',
                      disabled: state.strength >= 100,
                    },
                  ],
                },
              ],
            },
            {
              title: '人声频段与低频保护',
              blocks: [
                {
                  type: 'segmented',
                  id: 'bandPreset',
                  value: state.bandPreset,
                  action: 'set_band_preset',
                  size: 'sm',
                  options: Object.keys(BAND_PRESETS).map((key) => ({
                    id: key,
                    label: BAND_PRESETS[key].label,
                  })),
                },
                {
                  type: 'segmented',
                  id: 'bassBoost',
                  value: bassValue,
                  action: 'set_bass_boost',
                  size: 'sm',
                  options: BASS_BOOST_OPTIONS.map((opt) => ({
                    id: opt.id,
                    label: opt.label,
                  })),
                },
                {
                  type: 'toggle',
                  id: 'showPlayerShortcut',
                  label: '在播放页显示伴唱按钮',
                  sub: '关闭后可随时从音效抽屉或扩展页调节伴唱',
                  value: typeof ctx.ui.getPlayerShortcutVisible === 'function' ? Boolean(ctx.ui.getPlayerShortcutVisible()) : true,
                  action: 'toggle_player_shortcut',
                },
              ],
            },
            {
              blocks: [
                {
                  type: 'notice',
                  tone: 'info',
                  text: '基于原生 4 阶 Linkwitz-Riley 分频仅消除中央声道人声频段，立体声乐器与鼓点低频完整保留；开启 Bit-Perfect 独占输出时自动旁路直通。',
                },
              ],
            },
          ],
        };
      },

      async onAction(action, payload) {
        if (action === 'set_mode') {
          await setMode(String(payload?.value || 'off'));
          return;
        }
        if (action === 'step_strength') {
          const delta = Number(payload?.delta || 0);
          const nextStrength = Math.max(10, Math.min(100, Math.round(state.strength + delta)));
          state.strength = nextStrength;
          if (state.mode === 'off') {
            state.mode = nextStrength < 75 ? 'guide' : 'instrumental';
          }
          persist();
          await applyDsp();
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'set_band_preset') {
          const key = String(payload?.value || 'standard');
          if (BAND_PRESETS[key]) {
            state.bandPreset = key;
            persist();
            await applyDsp();
            ctx.ui.refreshPanel();
          }
          return;
        }
        if (action === 'set_bass_boost') {
          const nextDb = Number(payload?.value);
          if (Number.isFinite(nextDb)) {
            state.bassBoostDb = Math.max(0, Math.min(6, nextDb));
            persist();
            await applyDsp();
            ctx.ui.refreshPanel();
          }
          return;
        }
        if (action === 'toggle_player_shortcut') {
          const cur = typeof ctx.ui.getPlayerShortcutVisible === 'function' ? Boolean(ctx.ui.getPlayerShortcutVisible()) : true;
          if (typeof ctx.ui.setPlayerShortcutVisible === 'function') {
            ctx.ui.setPlayerShortcutVisible(!cur);
            ctx.ui.refreshPanel();
            ctx.ui.toast(!cur ? '已在播放页显示伴唱按钮' : '已隐藏播放页伴唱按钮');
          }
        }
      },
    });
  },

  async teardown() {
    // Host runtime automatically resets native DSP when unloading audioEffectHandler plugins
  },
});
