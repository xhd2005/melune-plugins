// melune-audio-match v1.0.0 (melune-ext/v1)
// Official Song Recognition Plugin with Android Foreground Service background listening,
// optional floating capsule overlay, progressive fingerprint matching, and local match history.

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const PREFS_KEY = 'audioMatch.prefs.v1';
    const HISTORY_KEY = 'audioMatch.history.v1';
    const PROBE_THRESHOLDS_MS = [3200, 6400, 10200, 14500];

    let prefs = {
      backgroundMode: true,
      floatingCapsule: false,
    };

    let history = [];
    let phase = 'idle'; // 'idle' | 'listening' | 'probing' | 'matched' | 'empty' | 'error'
    let elapsedMs = 0;
    let level = 0;
    let errorText = '';
    let results = [];

    let sessionSeq = 0;
    let pollTimer = null;
    let probingInFlight = false;
    const firedThresholds = new Set();

    const savedPrefs = await ctx.storage.get(PREFS_KEY, null);
    if (savedPrefs && typeof savedPrefs === 'object') {
      prefs.backgroundMode = savedPrefs.backgroundMode !== false;
      prefs.floatingCapsule = Boolean(savedPrefs.floatingCapsule);
    }

    const savedHistory = await ctx.storage.get(HISTORY_KEY, []);
    if (Array.isArray(savedHistory)) {
      history = savedHistory.slice(0, 30);
    }

    function persistPrefs() {
      void ctx.storage.set(PREFS_KEY, { ...prefs });
    }

    function persistHistory() {
      void ctx.storage.set(HISTORY_KEY, history.slice(0, 30));
    }

    function formatScore(dist) {
      const n = Number(dist);
      if (!Number.isFinite(n) || n <= 0) return '95%';
      const pct = Math.max(60, Math.min(99, Math.round(100 - n * 4)));
      return `${pct}%`;
    }

    function formatDuration(ms) {
      const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
      if (!sec) return '';
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      return `${m}:${String(s).padStart(2, '0')}`;
    }

    function toSong(item) {
      return {
        id: item.hash,
        hash: item.hash,
        hash320: item.hash320 || undefined,
        mixSongId: item.mixSongId || undefined,
        albumId: item.albumId && item.albumId !== '0' ? item.albumId : undefined,
        title: item.title,
        artist: item.artist,
        album: item.album || '',
        duration: Math.max(0, Math.round((Number(item.durationMs) || 0) / 1000)),
        coverUrl: item.coverUrl || '',
      };
    }

    function recordHistory(hit) {
      if (!hit || !hit.hash) return;
      const entry = {
        ...hit,
        matchedAt: Date.now(),
      };
      history = [entry, ...history.filter((x) => x.hash !== hit.hash)].slice(0, 30);
      persistHistory();
    }

    function clearPoll() {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    }

    async function stopCapture(keepStatus) {
      sessionSeq += 1;
      clearPoll();
      probingInFlight = false;
      if (ctx.audioMatch && typeof ctx.audioMatch.stopCapture === 'function') {
        await ctx.audioMatch.stopCapture().catch(() => {});
      }
      if (!keepStatus) {
        phase = 'idle';
        elapsedMs = 0;
        level = 0;
      }
      ctx.ui.refreshPanel();
    }

    async function runProbe(seq, isFinal) {
      if (probingInFlight || seq !== sessionSeq || !ctx.audioMatch) return;
      probingInFlight = true;
      phase = 'probing';
      ctx.ui.refreshPanel();

      try {
        const fullSnap = await ctx.audioMatch.getSnapshot(true);
        if (seq !== sessionSeq) return;
        if (!fullSnap || !fullSnap.pcmBase64 || fullSnap.bytesCount < 8000) {
          if (isFinal) {
            await stopCapture(true);
            phase = 'empty';
            ctx.ui.refreshPanel();
          } else {
            phase = 'listening';
            ctx.ui.refreshPanel();
          }
          return;
        }

        const hits = await ctx.audioMatch.matchPcmBase64(fullSnap.pcmBase64);
        if (seq !== sessionSeq) return;

        if (Array.isArray(hits) && hits.length > 0) {
          results = hits.slice(0, 5);
          phase = 'matched';
          recordHistory(hits[0]);
          ctx.ui.haptic('success');
          if (prefs.backgroundMode && typeof ctx.audioMatch.notifyResult === 'function') {
            void ctx.audioMatch.notifyResult(hits[0].title, hits[0].artist);
          }
          await stopCapture(true);
          ctx.ui.toast(`识别成功：${hits[0].title}`);
          return;
        }

        if (isFinal) {
          await stopCapture(true);
          phase = 'empty';
          ctx.ui.refreshPanel();
        } else {
          phase = 'listening';
          ctx.ui.refreshPanel();
        }
      } catch (err) {
        if (seq !== sessionSeq) return;
        if (isFinal) {
          await stopCapture(true);
          phase = 'error';
          errorText = (err && err.message) || '识曲请求失败，请检查网络后重试';
          ctx.ui.refreshPanel();
        } else {
          phase = 'listening';
          ctx.ui.refreshPanel();
        }
      } finally {
        probingInFlight = false;
      }
    }

    async function startRecognition() {
      if (!ctx.audioMatch || typeof ctx.audioMatch.startCapture !== 'function') {
        phase = 'error';
        errorText = '当前客户端版本暂不支持听歌识曲，请升级主程序';
        ctx.ui.refreshPanel();
        return;
      }

      await stopCapture(true);
      const seq = ++sessionSeq;
      firedThresholds.clear();
      results = [];
      errorText = '';
      elapsedMs = 0;
      level = 0;
      phase = 'listening';
      ctx.ui.refreshPanel();

      if (ctx.player && typeof ctx.player.isPlaying === 'function' && ctx.player.isPlaying()) {
        await ctx.player.pause().catch(() => {});
      }

      let useCapsule = prefs.backgroundMode && prefs.floatingCapsule;
      if (useCapsule && typeof ctx.audioMatch.checkOverlayPermission === 'function') {
        const hasOverlay = await ctx.audioMatch.checkOverlayPermission().catch(() => false);
        if (!hasOverlay) {
          useCapsule = false;
        }
      }

      const startRes = await ctx.audioMatch.startCapture({
        maxDurationMs: 16000,
        background: prefs.backgroundMode,
        floatingCapsule: useCapsule,
      });
      if (seq !== sessionSeq) return;

      if (!startRes || !startRes.granted || startRes.started === false) {
        phase = 'error';
        errorText = (startRes && startRes.error) || '需要麦克风权限才能进行听歌识曲';
        ctx.ui.refreshPanel();
        return;
      }

      if (prefs.backgroundMode && startRes.backgroundActive) {
        ctx.ui.toast('已启动后台识曲，可切到其他应用播放音频');
      }

      pollTimer = setInterval(async () => {
        if (seq !== sessionSeq) {
          clearPoll();
          return;
        }
        const snap = await ctx.audioMatch.getSnapshot(false).catch(() => null);
        if (seq !== sessionSeq || !snap) return;

        elapsedMs = Number(snap.durationMs || 0);
        level = Number(snap.level || 0);

        for (const threshold of PROBE_THRESHOLDS_MS) {
          if (elapsedMs >= threshold && !firedThresholds.has(threshold) && !probingInFlight) {
            firedThresholds.add(threshold);
            const isFinal = threshold === PROBE_THRESHOLDS_MS[PROBE_THRESHOLDS_MS.length - 1];
            void runProbe(seq, isFinal);
            return;
          }
        }

        if (!snap.active && !probingInFlight && phase !== 'matched') {
          if (elapsedMs >= 2500) {
            void runProbe(seq, true);
          } else {
            await stopCapture(true);
            phase = 'empty';
            ctx.ui.refreshPanel();
          }
          return;
        }
        ctx.ui.refreshPanel();
      }, 280);
    }

    ctx.registerPanel({
      getBadge() {
        if (phase === 'listening' || phase === 'probing') {
          return { text: '识曲中', tone: 'accent' };
        }
        if (history.length > 0) {
          return { text: `${history.length} 首`, tone: 'muted' };
        }
        return { text: '就绪', tone: 'muted' };
      },

      render() {
        const isActive = phase === 'listening' || phase === 'probing';
        const secText = `${Math.max(0, elapsedMs / 1000).toFixed(1)}s`;
        const heroTitle =
          phase === 'listening'
            ? '正在聆听周围声音…'
            : phase === 'probing'
              ? '正在匹配声纹特征…'
              : phase === 'matched'
                ? '已为你找到匹配歌曲'
                : phase === 'empty'
                  ? '暂未匹配到歌曲'
                  : phase === 'error'
                    ? '识曲未启动'
                    : '听歌识曲';

        const heroSub =
          phase === 'listening'
            ? prefs.backgroundMode
              ? `后台识曲已就绪（${secText}），切到短视频或其他软件也能持续识别`
              : `请将手机靠近音源（${secText}）`
            : phase === 'probing'
              ? `已采集 ${secText} 音频，正在检索曲库…`
              : phase === 'error'
                ? errorText
                : phase === 'empty'
                  ? '请靠近音源或提高音量后再试一次'
                  : '支持前台一键识曲与后台通知栏/悬浮胶囊持续识曲';

        const sections = [
          {
            blocks: [
              {
                type: 'hero-banner',
                title: heroTitle,
                subtitle: heroSub,
                badge: prefs.backgroundMode ? '支持后台识曲' : '前台识曲',
                tone: isActive ? 'accent' : phase === 'matched' ? 'emerald' : 'indigo',
                primaryAction: isActive
                  ? { label: '停止识曲', action: 'stop_match', allowWhileBusy: true }
                  : { label: phase === 'matched' || phase === 'empty' ? '再次识曲' : '开始识曲', action: 'start_match' },
              },
            ],
          },
        ];

        if (isActive) {
          sections[0].blocks.push({
            type: 'progress',
            label: phase === 'probing' ? '声纹匹配进度' : '采音进度',
            current: Math.min(15, Math.round(elapsedMs / 1000)),
            total: 15,
            detail: `${secText} · 音量 ${Math.round(level * 100)}%`,
            tone: 'accent',
          });
        }

        if (results.length > 0) {
          sections.push({
            title: '本次识别结果',
            blocks: [
              {
                type: 'track-list',
                items: results.map((item, idx) => ({
                  id: `${item.hash}_${idx}`,
                  title: item.title,
                  artist: item.artist,
                  album: item.album || '',
                  coverUrl: item.coverUrl || '',
                  badge: `匹配 ${formatScore(item.dist)}`,
                  badgeTone: idx === 0 ? 'success' : 'accent',
                  durationText: formatDuration(item.durationMs),
                  action: 'play_hit',
                  payload: { index: idx, source: 'result' },
                })),
              },
            ],
          });
        }

        sections.push({
          title: '后台识曲设置',
          blocks: [
            {
              type: 'toggle',
              id: 'bg_match_mode',
              label: '后台持续识曲（通知栏常驻）',
              sub: '开始识曲后可切到抖音、B 站等应用，识别成功将推送结果通知',
              value: prefs.backgroundMode,
              action: 'toggle_background',
            },
            {
              type: 'toggle',
              id: 'floating_capsule',
              label: '后台显示悬浮识曲胶囊',
              sub: '开启需授予悬浮窗权限，随时可点击胶囊返回或停止识曲',
              value: prefs.floatingCapsule,
              action: 'toggle_capsule',
            },
          ],
        });

        if (history.length > 0) {
          sections.push({
            title: '识别历史',
            blocks: [
              {
                type: 'track-list',
                items: history.slice(0, 15).map((item, idx) => ({
                  id: `hist_${item.hash}_${idx}`,
                  title: item.title,
                  artist: item.artist,
                  album: item.album || '',
                  coverUrl: item.coverUrl || '',
                  durationText: formatDuration(item.durationMs),
                  action: 'play_hit',
                  payload: { index: idx, source: 'history' },
                })),
              },
              {
                type: 'button-row',
                buttons: [
                  {
                    label: '清空识别历史',
                    variant: 'ghost',
                    action: 'clear_history',
                  },
                ],
              },
            ],
          });
        }

        return {
          displayMode: 'sheet',
          sections,
        };
      },

      async onAction(action, payload) {
        if (action === 'start_match') {
          ctx.ui.haptic('medium');
          await startRecognition();
          return;
        }
        if (action === 'stop_match') {
          ctx.ui.haptic('light');
          await stopCapture(false);
          return;
        }
        if (action === 'toggle_background') {
          prefs.backgroundMode = !prefs.backgroundMode;
          persistPrefs();
          ctx.ui.haptic('selection');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'toggle_capsule') {
          const next = !prefs.floatingCapsule;
          if (next && ctx.audioMatch && typeof ctx.audioMatch.checkOverlayPermission === 'function') {
            const granted = await ctx.audioMatch.checkOverlayPermission().catch(() => false);
            if (!granted) {
              ctx.ui.toast('请在系统设置中允许悬浮窗权限后再开启');
              void ctx.audioMatch.openOverlaySettings();
              return;
            }
          }
          prefs.floatingCapsule = next;
          persistPrefs();
          ctx.ui.haptic('selection');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'play_hit') {
          const src = payload && payload.source === 'history' ? history : results;
          const idx = Number((payload && payload.index) || 0);
          const hit = src[idx];
          if (!hit) return;
          ctx.ui.haptic('light');
          if (ctx.player && typeof ctx.player.playTracks === 'function') {
            await ctx.player.playTracks([toSong(hit)], 0);
            ctx.ui.toast(`正在播放：${hit.title}`);
          }
          return;
        }
        if (action === 'clear_history') {
          history = [];
          persistHistory();
          ctx.ui.haptic('light');
          ctx.ui.toast('已清空识曲历史');
          ctx.ui.refreshPanel();
        }
      },
    });
  },

  async teardown() {
    // Cleanup handled on stopCapture
  },
});
