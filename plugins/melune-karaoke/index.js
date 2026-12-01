// melune-karaoke v2.0.1 (melune-ext/v1)
// Dual-engine Vocal Removal: Real-time 2048-pt STFT adaptive spectral suppressor + On-device ONNX AI separation.

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const STATE_KEY = 'karaoke.state.v1';

    const MODE_META = {
      off: { label: '原唱' },
      instrumental: { label: '纯伴奏' },
    };

    const BAND_PRESETS = {
      standard: { label: '标准均衡', lowCutHz: 100, highCutHz: 7500 },
      strong: { label: '强力消音', lowCutHz: 90, highCutHz: 9000 },
      male: { label: '男声主频', lowCutHz: 110, highCutHz: 5500 },
      female: { label: '女声高音', lowCutHz: 220, highCutHz: 8200 },
    };

    const BASS_BOOST_OPTIONS = [
      { id: '0', label: '原味 0dB', db: 0 },
      { id: '1.5', label: '均衡 +1.5dB', db: 1.5 },
      { id: '3', label: '浑厚 +3.0dB', db: 3.0 },
    ];

    let state = {
      mode: 'off',
      strength: 100,
      bandPreset: 'standard',
      bassBoostDb: 1.5,
      selectedModelId: 'kara',
    };

    let aiStatus = {
      activeModelId: 'kara',
      models: [
        { id: 'kara', title: '极速主唱消除版 (28.3 MB · 推荐)', expectedBytes: 29700000, downloaded: false, fileBytes: 0 },
        { id: 'inst_main', title: '全消和声超清版 (50.3 MB)', expectedBytes: 52700000, downloaded: false, fileBytes: 0 },
      ],
      cacheBytes: 0,
      cacheCount: 0,
      maxCacheBytes: 300 * 1024 * 1024,
      downloadingModelId: '',
      downloadPct: 0,
      isSeparating: false,
      separatingPct: 0,
      currentTrackHasAiStem: false,
      playingAiStem: false,
    };

    const saved = await ctx.storage.get(STATE_KEY, null);
    if (saved && typeof saved === 'object') {
      if (saved.mode === 'guide') {
        state.mode = 'instrumental';
      } else if (saved.mode === 'off' || saved.mode === 'instrumental') {
        state.mode = saved.mode;
      }
      if (Number.isFinite(Number(saved.strength))) {
        state.strength = Math.max(20, Math.min(100, Math.round(Number(saved.strength))));
      }
      if (saved.bandPreset && BAND_PRESETS[saved.bandPreset]) {
        state.bandPreset = saved.bandPreset;
      }
      if (Number.isFinite(Number(saved.bassBoostDb))) {
        state.bassBoostDb = Math.max(0, Math.min(6, Number(saved.bassBoostDb)));
      }
      if (saved.selectedModelId === 'kara' || saved.selectedModelId === 'inst_main' || saved.selectedModelId === 'custom') {
        state.selectedModelId = saved.selectedModelId;
      }
    }

    function persist() {
      void ctx.storage.set(STATE_KEY, { ...state });
    }

    async function syncAiStatus() {
      if (ctx.audio && typeof ctx.audio.getAiKaraokeStatus === 'function') {
        try {
          const snap = await ctx.audio.getAiKaraokeStatus();
          if (snap && Array.isArray(snap.models)) {
            aiStatus = {
              ...aiStatus,
              ...snap,
              models: snap.models.length ? snap.models : aiStatus.models,
            };
          }
        } catch {
          // ignore preview errors
        }
      }
    }

    let lastRefreshAt = 0;
    function refreshThrottled(force) {
      const now = Date.now();
      if (force || now - lastRefreshAt >= 260) {
        lastRefreshAt = now;
        ctx.ui.refreshPanel();
      }
    }

    if (ctx.audio && typeof ctx.audio.onAiKaraokeModelProgress === 'function') {
      await ctx.audio.onAiKaraokeModelProgress((ev) => {
        if (!ev) return;
        aiStatus.downloadingModelId = ev.stage === 'ready' ? '' : ev.modelId;
        aiStatus.downloadPct = Number(ev.progressPct || 0);
        if (ev.stage === 'ready') {
          void syncAiStatus().then(() => refreshThrottled(true));
        } else {
          refreshThrottled(false);
        }
      });
    }

    if (ctx.audio && typeof ctx.audio.onAiKaraokeSeparationProgress === 'function') {
      await ctx.audio.onAiKaraokeSeparationProgress((ev) => {
        if (!ev) return;
        aiStatus.isSeparating = ev.stage !== 'done' && ev.stage !== 'cached';
        aiStatus.separatingPct = Number(ev.progressPct || 0);
        if (ev.stage === 'done' || ev.stage === 'cached') {
          void syncAiStatus().then(() => refreshThrottled(true));
        } else {
          refreshThrottled(false);
        }
      });
    }

    function resolveEffectState() {
      const band = BAND_PRESETS[state.bandPreset] || BAND_PRESETS.standard;
      const enabled = state.mode !== 'off';
      const strengthRatio = state.mode === 'off' ? 0 : Math.max(0.2, Math.min(1, state.strength / 100));
      const modeMeta = MODE_META[state.mode] || MODE_META.off;
      return {
        enabled,
        mode: state.mode,
        modeLabel: modeMeta.label,
        strength: enabled ? strengthRatio : 0,
        lowCutHz: band.lowCutHz,
        highCutHz: band.highCutHz,
        bassBoostDb: state.bassBoostDb,
        engine: enabled && aiStatus.playingAiStem ? 'ai' : 'stft',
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
      const normalized = nextMode === 'guide' ? 'instrumental' : nextMode;
      if (normalized !== 'off' && normalized !== 'instrumental') return;
      state.mode = normalized;
      if (normalized === 'instrumental' && state.strength < 50) {
        state.strength = 100;
      }
      persist();
      await applyDsp();
      await syncAiStatus();
      ctx.ui.refreshPanel();
    }

    async function setStrength(nextRatioOrPct) {
      const num = Number(nextRatioOrPct);
      if (!Number.isFinite(num)) return;
      const pct = num <= 1.05 ? Math.round(num * 100) : Math.round(num);
      state.strength = Math.max(20, Math.min(100, pct));
      if (state.mode === 'off') {
        state.mode = 'instrumental';
      }
      persist();
      await applyDsp();
      ctx.ui.refreshPanel();
    }

    async function cycleMode() {
      const next = state.mode === 'off' ? 'instrumental' : 'off';
      await setMode(next);
      ctx.ui.toast(`伴唱消音：${MODE_META[next].label}`);
    }

    await applyDsp();
    await syncAiStatus();

    if (typeof ctx.registerAudioEffect === 'function') {
      ctx.registerAudioEffect({
        id: 'melune-karaoke',
        label: '伴唱消音',
        getState: resolveEffectState,
        setMode,
        setStrength,
        cycleMode,
      });
    }

    function formatMb(bytes) {
      const n = Number(bytes || 0);
      if (n <= 0) return '0 MB';
      return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    }

    ctx.registerPanel({
      getBadge() {
        const eff = resolveEffectState();
        if (!eff.enabled) return { text: '原唱', tone: 'muted' };
        return {
          text: eff.engine === 'ai' ? 'AI 伴奏' : '纯伴奏',
          tone: 'accent',
        };
      },

      async render() {
        await syncAiStatus();
        const eff = resolveEffectState();
        const bassValue =
          BASS_BOOST_OPTIONS.reduce((best, opt) =>
            Math.abs(opt.db - state.bassBoostDb) < Math.abs(best.db - state.bassBoostDb) ? opt : best,
          ).id;

        const models = aiStatus.models || [];
        const hasAnyModel = models.some((m) => m.downloaded);
        const activeModel = models.find((m) => m.id === state.selectedModelId) || models[0];
        const shortcutVisible =
          typeof ctx.ui.getPlayerShortcutVisible === 'function' ? Boolean(ctx.ui.getPlayerShortcutVisible()) : true;

        const aiSectionBlocks = [];

        if (aiStatus.isSeparating) {
          aiSectionBlocks.push({
            type: 'progress',
            label: '端侧 AI 神经网络分离中…',
            current: aiStatus.separatingPct,
            total: 100,
            detail: `${aiStatus.separatingPct}% · 完成后将在当前秒数无缝切入`,
            tone: 'accent',
          });
          aiSectionBlocks.push({
            type: 'button-row',
            buttons: [
              { id: 'ai_cancel_sep', label: '取消当前分离', action: 'cancel_ai_separation', variant: 'danger' },
            ],
          });
        } else if (hasAnyModel) {
          aiSectionBlocks.push({
            type: 'button-row',
            buttons: [
              aiStatus.playingAiStem
                ? { id: 'ai_use_stft', label: '切回实时频域 STFT', action: 'switch_to_stft', variant: 'secondary' }
                : {
                    id: 'ai_separate_now',
                    label: aiStatus.currentTrackHasAiStem ? '立即切换 AI 超清纯伴奏' : '为当前歌曲生成 AI 纯伴奏',
                    action: 'separate_current_ai',
                    variant: 'primary',
                  },
            ],
          });
        } else {
          aiSectionBlocks.push({
            type: 'notice',
            tone: 'info',
            text: '实时 STFT 已可 0 秒开唱；若需近似原版无混响的棚级伴奏，可按需下载下方端侧 AI 模型（通过国内加速镜像下载，离线运行）。',
          });
        }

        for (const m of models) {
          if (m.id === 'custom' && !m.downloaded && aiStatus.downloadingModelId !== 'custom') {
            continue;
          }
          const isDownloadingThis = aiStatus.downloadingModelId === m.id;
          const isSelected = state.selectedModelId === m.id;
          const statusSub = isDownloadingThis
            ? `正在下载 · ${aiStatus.downloadPct}%`
            : m.downloaded
              ? `已安装 (${formatMb(m.fileBytes)})${isSelected ? ' · 当前默认模型' : ''}`
              : `未下载 · 约 ${formatMb(m.expectedBytes)} · 国内多路加速镜像`;

          aiSectionBlocks.push({
            type: 'compact-header',
            title: m.title,
            subtitle: statusSub,
          });

          if (isDownloadingThis) {
            aiSectionBlocks.push({
              type: 'progress',
              label: `正在下载 ${m.title}`,
              current: aiStatus.downloadPct,
              total: 100,
              detail: `${aiStatus.downloadPct}%`,
              tone: 'accent',
            });
            aiSectionBlocks.push({
              type: 'button-row',
              buttons: [
                {
                  id: `cancel_dl_${m.id}`,
                  label: '取消模型下载',
                  action: 'cancel_model_download',
                  variant: 'danger',
                  allowWhileBusy: true,
                },
              ],
            });
          } else if (m.downloaded) {
            aiSectionBlocks.push({
              type: 'button-row',
              buttons: [
                {
                  id: `select_dl_${m.id}`,
                  label: isSelected ? '✓ 当前默认模型' : '设为默认模型',
                  action: 'select_ai_model',
                  payload: { modelId: m.id },
                  variant: isSelected ? 'secondary' : 'primary',
                  disabled: isSelected,
                },
                {
                  id: `del_model_${m.id}`,
                  label: '删除权重',
                  action: 'delete_ai_model',
                  payload: { modelId: m.id },
                  variant: 'danger',
                },
              ],
            });
          } else {
            const dlLabel =
              m.id === 'kara'
                ? '⬇ 下载极速主唱消除版 (28.3 MB · 推荐)'
                : m.id === 'inst_main'
                  ? '⬇ 下载全消和声超清版 (50.3 MB)'
                  : `⬇ 下载 ${m.title}`;
            aiSectionBlocks.push({
              type: 'button-row',
              buttons: [
                {
                  id: `dl_${m.id}`,
                  label: dlLabel,
                  action: 'download_ai_model',
                  payload: { modelId: m.id },
                  variant: m.id === 'kara' ? 'primary' : 'secondary',
                },
              ],
            });
          }
        }

        if (ctx.audio && typeof ctx.audio.importCustomAiKaraokeModel === 'function') {
          aiSectionBlocks.push({
            type: 'button-row',
            buttons: [
              {
                id: 'import_custom_onnx',
                label: '导入自研 / 本地 .onnx 模型',
                action: 'import_custom_model',
                variant: 'secondary',
              },
            ],
          });
        }

        aiSectionBlocks.push({
          type: 'kv-grid',
          columns: 2,
          items: [
            { label: 'AI 伴奏缓存', value: `${formatMb(aiStatus.cacheBytes)} / 300 MB` },
            { label: '已缓存曲目', value: `${aiStatus.cacheCount || 0} 首`, accent: (aiStatus.cacheCount || 0) > 0 },
          ],
        });

        if ((aiStatus.cacheCount || 0) > 0) {
          aiSectionBlocks.push({
            type: 'button-row',
            buttons: [
              { id: 'ai_clear_cache', label: '清理 AI 伴奏缓存', action: 'clear_ai_cache', variant: 'secondary' },
            ],
          });
        }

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
                    { id: 'instrumental', label: '纯伴奏' },
                  ],
                },
              ],
            },
            {
              title: '实时消音状态与强度',
              blocks: [
                {
                  type: 'kv-grid',
                  columns: 3,
                  items: [
                    {
                      label: '当前引擎',
                      value: !eff.enabled ? '原声直通' : eff.engine === 'ai' ? 'AI 超清' : 'STFT 频域',
                      accent: eff.enabled,
                    },
                    {
                      label: '人声消音',
                      value: !eff.enabled ? '关闭' : eff.engine === 'ai' ? '神经网络' : `${state.strength}%`,
                      accent: eff.enabled,
                    },
                    {
                      label: '默认模型',
                      value:
                        activeModel && activeModel.downloaded
                          ? activeModel.id === 'kara'
                            ? '极速版'
                            : activeModel.id === 'custom'
                              ? '自定义'
                              : '全消版'
                          : '未下载',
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
                      disabled: state.strength <= 20 || eff.engine === 'ai',
                    },
                    {
                      id: 'strength_up',
                      label: '增强 +10%',
                      action: 'step_strength',
                      payload: { delta: 10 },
                      variant: state.mode === 'off' ? 'secondary' : 'primary',
                      disabled: state.strength >= 100 || eff.engine === 'ai',
                    },
                  ],
                },
              ],
            },
            {
              title: '端侧 AI 超清伴奏引擎 (ONNX)',
              blocks: aiSectionBlocks,
            },
            {
              title: '实时 STFT 频段与播放页快捷按钮',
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
                  label: '在播放页底栏显示伴唱图标',
                  sub: '开启后底栏展示极简单色麦克风图标，随时呼出 Apple Music Sing 浮条',
                  value: shortcutVisible,
                  action: 'toggle_player_shortcut',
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
          await setStrength(state.strength + delta);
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
            ctx.ui.toast(!cur ? '已在播放页底栏显示伴唱图标' : '已隐藏播放页伴唱图标');
          }
          return;
        }
        if (action === 'download_ai_model') {
          const modelId = String(payload?.modelId || state.selectedModelId || 'kara');
          state.selectedModelId = modelId;
          persist();
          if (ctx.audio && typeof ctx.audio.downloadAiKaraokeModel === 'function') {
            ctx.ui.toast('正在通过国内加速镜像下载 AI 模型…');
            aiStatus.downloadingModelId = modelId;
            aiStatus.downloadPct = 0;
            ctx.ui.refreshPanel();
            const res = await ctx.audio.downloadAiKaraokeModel(modelId);
            await syncAiStatus();
            ctx.ui.refreshPanel();
            if (res && res.ok) {
              ctx.ui.toast('AI 伴奏模型下载完成！点击「AI 超清」即可分离');
            } else {
              ctx.ui.toast((res && res.error) || '模型下载未完成', 3000);
            }
          }
          return;
        }
        if (action === 'cancel_model_download') {
          if (ctx.audio && typeof ctx.audio.cancelAiKaraokeModelDownload === 'function') {
            await ctx.audio.cancelAiKaraokeModelDownload();
            await syncAiStatus();
            ctx.ui.refreshPanel();
            ctx.ui.toast('已取消模型下载');
          }
          return;
        }
        if (action === 'select_ai_model') {
          const modelId = String(payload?.modelId || 'kara');
          state.selectedModelId = modelId;
          persist();
          ctx.ui.refreshPanel();
          const modelLabel =
            modelId === 'kara' ? '极速主唱消除版' : modelId === 'custom' ? '自定义本地 ONNX 模型' : '全消和声超清版';
          ctx.ui.toast(`默认 AI 模型已切换为 ${modelLabel}`);
          return;
        }
        if (action === 'import_custom_model') {
          if (ctx.audio && typeof ctx.audio.importCustomAiKaraokeModel === 'function') {
            const res = await ctx.audio.importCustomAiKaraokeModel();
            if (res && res.ok) {
              state.selectedModelId = 'custom';
              persist();
              await syncAiStatus();
              ctx.ui.refreshPanel();
              ctx.ui.toast(`已导入自定义模型：${res.fileName || 'custom_karaoke.onnx'}`);
            } else if (!res || !res.cancelled) {
              ctx.ui.toast((res && res.error) || '导入自定义模型失败', 3000);
            }
          }
          return;
        }
        if (action === 'delete_ai_model') {
          const modelId = String(payload?.modelId || '');
          if (modelId && ctx.audio && typeof ctx.audio.deleteAiKaraokeModel === 'function') {
            await ctx.audio.deleteAiKaraokeModel(modelId);
            await syncAiStatus();
            ctx.ui.refreshPanel();
            ctx.ui.toast('已删除模型文件');
          }
          return;
        }
        if (action === 'separate_current_ai') {
          if (ctx.audio && typeof ctx.audio.separateCurrentTrackAi === 'function') {
            if (state.mode === 'off') {
              await setMode('instrumental');
            }
            ctx.ui.toast('正在后台 AI 分离超清伴奏…');
            const res = await ctx.audio.separateCurrentTrackAi(state.selectedModelId);
            await syncAiStatus();
            ctx.ui.refreshPanel();
            if (res && res.ok) {
              ctx.ui.toast('AI 超清伴奏已就绪并原地切换');
            } else {
              ctx.ui.toast((res && res.error) || 'AI 分离失败', 3000);
            }
          }
          return;
        }
        if (action === 'cancel_ai_separation') {
          if (ctx.audio && typeof ctx.audio.cancelAiSeparation === 'function') {
            await ctx.audio.cancelAiSeparation();
            await syncAiStatus();
            ctx.ui.refreshPanel();
            ctx.ui.toast('已取消当前分离');
          }
          return;
        }
        if (action === 'switch_to_stft') {
          if (ctx.audio && typeof ctx.audio.setAiStemPlayback === 'function') {
            await ctx.audio.setAiStemPlayback(false);
            await applyDsp();
            await syncAiStatus();
            ctx.ui.refreshPanel();
            ctx.ui.toast('已切回实时 STFT 频域模式');
          }
          return;
        }
        if (action === 'clear_ai_cache') {
          if (ctx.audio && typeof ctx.audio.clearAiStemCache === 'function') {
            await ctx.audio.clearAiStemCache();
            await syncAiStatus();
            ctx.ui.refreshPanel();
            ctx.ui.toast('已清空 300 MB AI 伴奏缓存');
          }
        }
      },
    });
  },

  async teardown() {
    // Host runtime automatically resets native DSP when unloading audioEffectHandler plugins
  },
});
