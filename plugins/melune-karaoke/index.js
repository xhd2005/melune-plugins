// melune-karaoke v2.1.0 (melune-ext/v1)
// Dual-engine Vocal Removal: Hard-Null 2048-pt STFT + Streaming Disk-Chunked ONNX AI Separation.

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
        state.strength = Math.max(10, Math.min(100, Math.round(Number(saved.strength))));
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
      const strengthRatio = state.mode === 'off' ? 0 : Math.max(0.1, Math.min(1, state.strength / 100));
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
      if (normalized === 'instrumental' && state.strength < 40) {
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
      state.strength = Math.max(10, Math.min(100, pct));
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
        const models = aiStatus.models || [];
        const hasAnyModel = models.some((m) => m.downloaded);
        const shortcutVisible =
          typeof ctx.ui.getPlayerShortcutVisible === 'function' ? Boolean(ctx.ui.getPlayerShortcutVisible()) : true;

        const engineMode = !eff.enabled ? 'off' : eff.engine === 'ai' ? 'ai' : 'stft';
        const modeBlocks = [
          {
            type: 'segmented',
            id: 'engineMode',
            value: engineMode,
            action: 'set_engine_mode',
            options: [
              { id: 'off', label: '原唱' },
              { id: 'stft', label: '实时伴奏' },
              { id: 'ai', label: 'AI 超清' },
            ],
          },
        ];

        if (aiStatus.isSeparating) {
          modeBlocks.push({
            type: 'progress',
            label: '端侧流式 AI 分离中…',
            current: aiStatus.separatingPct,
            total: 100,
            detail: `${aiStatus.separatingPct}% · 实时伴奏已先开启，完成后原地无缝切入`,
            tone: 'accent',
          });
          modeBlocks.push({
            type: 'button-row',
            buttons: [
              { id: 'ai_cancel_sep', label: '取消当前分离', action: 'cancel_ai_separation', variant: 'danger', allowWhileBusy: true },
            ],
          });
        } else if (engineMode === 'stft') {
          modeBlocks.push({
            type: 'filter-chips',
            title: `消音深度（当前 ${state.strength}% · 硬切人声频段）`,
            items: [40, 60, 80, 100].map((pct) => ({
              id: `str_${pct}`,
              label: `${pct}%`,
              active: Math.abs(state.strength - pct) <= 5,
              action: 'set_strength_preset',
              payload: { pct },
            })),
          });
        } else if (engineMode === 'ai') {
          modeBlocks.push({
            type: 'notice',
            tone: 'success',
            text: '当前曲目正由端侧 ONNX 模型驱动，点击上方分段器即可 0 延迟与「实时伴奏 / 原唱」A/B 盲测对比。',
          });
        } else {
          modeBlocks.push({
            type: 'notice',
            tone: 'info',
            text: '点击「实时伴奏」可 0 秒消人声；若需棚级纯净分离，请在下方按需下载轻量 AI 模型。',
          });
        }

        if (Number(aiStatus.lastInferenceMs || 0) > 0) {
          const infSec = (Number(aiStatus.lastInferenceMs) / 1000).toFixed(1);
          const rtfText = Number(aiStatus.lastRtf || 0) > 0 ? `${Number(aiStatus.lastRtf).toFixed(2)}x` : '-';
          const modelSizeText = Number(aiStatus.lastModelBytes || 0) > 0 ? formatMb(aiStatus.lastModelBytes) : '-';
          modeBlocks.push({
            type: 'kv-grid',
            columns: 3,
            items: [
              { label: '最近 AI 耗时', value: `${infSec} s`, accent: true },
              { label: '实时率 RTF', value: rtfText },
              { label: '模型体积', value: modelSizeText },
            ],
          });
        }

        const aiModelBlocks = [];
        for (const m of models) {
          if (m.id === 'custom' && !m.downloaded && aiStatus.downloadingModelId !== 'custom') {
            continue;
          }
          const isDownloadingThis = aiStatus.downloadingModelId === m.id;
          const isSelected = state.selectedModelId === m.id;
          const statusSub = isDownloadingThis
            ? `正在通过加速镜像下载 · ${aiStatus.downloadPct}%`
            : m.downloaded
              ? `已就绪 (${formatMb(m.fileBytes)})${isSelected ? ' · 当前默认模型' : ''}`
              : `未下载 · 约 ${formatMb(m.expectedBytes)}${m.id === 'kara' ? ' · 低内存快算推荐' : ' · 旗舰消和声版'}`;

          aiModelBlocks.push({
            type: 'compact-header',
            title: m.title,
            subtitle: statusSub,
          });

          if (isDownloadingThis) {
            aiModelBlocks.push({
              type: 'progress',
              label: `下载 ${m.title}`,
              current: aiStatus.downloadPct,
              total: 100,
              detail: `${aiStatus.downloadPct}%`,
              tone: 'accent',
            });
            aiModelBlocks.push({
              type: 'button-row',
              buttons: [
                {
                  id: `cancel_dl_${m.id}`,
                  label: '取消下载',
                  action: 'cancel_model_download',
                  variant: 'danger',
                  allowWhileBusy: true,
                },
              ],
            });
          } else if (m.downloaded) {
            aiModelBlocks.push({
              type: 'button-row',
              buttons: [
                {
                  id: `select_dl_${m.id}`,
                  label: isSelected ? '✓ 默认使用中' : '设为默认模型',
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
                ? '⬇ 下载极速版 (28.3 MB · 推荐)'
                : m.id === 'inst_main'
                  ? '⬇ 下载全消旗舰版 (50.3 MB)'
                  : `⬇ 下载 ${m.title}`;
            aiModelBlocks.push({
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
          aiModelBlocks.push({
            type: 'button-row',
            buttons: [
              {
                id: 'import_custom_onnx',
                label: '📂 导入自研 / 本地 .onnx 模型',
                action: 'import_custom_model',
                variant: 'secondary',
              },
            ],
          });
        }

        const bassLabel = BASS_BOOST_OPTIONS.find((opt) => Math.abs(opt.db - state.bassBoostDb) < 0.4)?.label || '均衡 +1.5dB';
        const bandLabel = (BAND_PRESETS[state.bandPreset] || BAND_PRESETS.standard).label;

        const advancedBlocks = [
          {
            type: 'notice',
            tone: 'info',
            text: `人声频段：${bandLabel} · 低频保护：${bassLabel} · AI 缓存：${formatMb(aiStatus.cacheBytes)} / 300 MB (${aiStatus.cacheCount || 0} 首)`,
          },
          {
            type: 'button-row',
            buttons: [
              { id: 'band_standard', label: '标准均衡', action: 'set_band_preset', payload: { value: 'standard' }, variant: state.bandPreset === 'standard' ? 'primary' : 'secondary' },
              { id: 'band_strong', label: '强力消音', action: 'set_band_preset', payload: { value: 'strong' }, variant: state.bandPreset === 'strong' ? 'primary' : 'secondary' },
            ],
          },
          {
            type: 'button-row',
            buttons: [
              { id: 'band_male', label: '男声主频', action: 'set_band_preset', payload: { value: 'male' }, variant: state.bandPreset === 'male' ? 'primary' : 'secondary' },
              { id: 'band_female', label: '女声高音', action: 'set_band_preset', payload: { value: 'female' }, variant: state.bandPreset === 'female' ? 'primary' : 'secondary' },
            ],
          },
          {
            type: 'button-row',
            buttons: BASS_BOOST_OPTIONS.map((opt) => ({
              id: `bass_${opt.id}`,
              label: opt.label,
              action: 'set_bass_boost',
              payload: { value: opt.id },
              variant: Math.abs(opt.db - state.bassBoostDb) < 0.4 ? 'primary' : 'secondary',
            })),
          },
          {
            type: 'toggle',
            id: 'showPlayerShortcut',
            label: '在播放页「无损」旁显示伴唱微标',
            sub: '轻点即在底栏原地展开控制条，完全不遮挡歌名与封面',
            value: shortcutVisible,
            action: 'toggle_player_shortcut',
          },
          {
            type: 'button-row',
            buttons: [
              {
                id: 'ai_clear_cache',
                label: (aiStatus.cacheCount || 0) > 0 ? `清理 AI 伴奏缓存 (${formatMb(aiStatus.cacheBytes)})` : '暂无 AI 缓存可清理',
                action: 'clear_ai_cache',
                variant: 'secondary',
                disabled: (aiStatus.cacheCount || 0) <= 0,
              },
            ],
          },
        ];

        return {
          displayMode: 'sheet',
          sections: [
            {
              blocks: modeBlocks,
            },
            {
              title: hasAnyModel ? '端侧 AI 模型管理' : '端侧 AI 模型（按需下载）',
              blocks: aiModelBlocks,
            },
            {
              blocks: [
                {
                  type: 'collapsible',
                  id: 'karaokeAdvanced',
                  title: '高级音效与播放页显示',
                  summary: `${bandLabel} · ${bassLabel}`,
                  defaultOpen: false,
                  blocks: advancedBlocks,
                },
              ],
            },
          ],
        };
      },

      async onAction(action, payload) {
        if (action === 'set_engine_mode') {
          const val = String(payload?.value || 'off');
          if (val === 'off') {
            if (aiStatus.playingAiStem && ctx.audio && typeof ctx.audio.setAiStemPlayback === 'function') {
              await ctx.audio.setAiStemPlayback(false);
            }
            await setMode('off');
            return;
          }
          if (val === 'stft') {
            if (aiStatus.playingAiStem && ctx.audio && typeof ctx.audio.setAiStemPlayback === 'function') {
              await ctx.audio.setAiStemPlayback(false);
            }
            await setMode('instrumental');
            return;
          }
          if (val === 'ai') {
            const hasAny = (aiStatus.models || []).some((m) => m.downloaded);
            if (!hasAny) {
              ctx.ui.toast('请先在下方下载或导入一个端侧 AI 模型', 2600);
              return;
            }
            if (state.mode === 'off') {
              state.mode = 'instrumental';
              persist();
              await applyDsp();
            }
            if (ctx.audio && typeof ctx.audio.separateCurrentTrackAi === 'function') {
              ctx.ui.toast(aiStatus.currentTrackHasAiStem ? '正在切换 AI 超清伴奏…' : '正在后台 AI 流式分离（实时伴奏保底）…');
              const res = await ctx.audio.separateCurrentTrackAi(state.selectedModelId);
              await syncAiStatus();
              ctx.ui.refreshPanel();
              if (res && res.ok) {
                ctx.ui.toast('AI 超清伴奏已就绪并无缝切入');
              } else {
                ctx.ui.toast((res && res.error) || 'AI 分离未完成', 3000);
              }
            }
            return;
          }
        }
        if (action === 'set_mode') {
          await setMode(String(payload?.value || 'off'));
          return;
        }
        if (action === 'set_strength_preset') {
          await setStrength(Number(payload?.pct || 100));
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
