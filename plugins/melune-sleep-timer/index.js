// melune-sleep-timer v1.0.0 (melune-ext/v1)
// Gentle sleep timer: 15 / 30 / 45 / 60 min countdown or stop after current track finishes.

let activeTickTimer = null;

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const STATE_KEY = 'timer.v1';

    let mode = 'off'; // 'off' | 'countdown' | 'end_of_track'
    let endsAt = 0;
    let totalMinutes = 0;
    let armedTrackId = '';

    const saved = await ctx.storage.get(STATE_KEY, null);
    if (saved && typeof saved === 'object') {
      if (saved.mode === 'countdown' && Number(saved.endsAt) > Date.now()) {
        mode = 'countdown';
        endsAt = Number(saved.endsAt);
        totalMinutes = Number(saved.totalMinutes || 0);
      } else if (saved.mode === 'end_of_track') {
        mode = 'end_of_track';
        armedTrackId = String(saved.armedTrackId || '');
      }
    }

    function persist() {
      void ctx.storage.set(STATE_KEY, { mode, endsAt, totalMinutes, armedTrackId });
    }

    function remainingMs() {
      if (mode !== 'countdown' || !endsAt) return 0;
      return Math.max(0, endsAt - Date.now());
    }

    function formatRemaining(ms) {
      const totalSec = Math.max(0, Math.ceil(ms / 1000));
      const min = Math.floor(totalSec / 60);
      const sec = totalSec % 60;
      return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
    }

    async function triggerSleepPause(reasonText) {
      mode = 'off';
      endsAt = 0;
      totalMinutes = 0;
      armedTrackId = '';
      persist();
      try {
        if (ctx.player && typeof ctx.player.pause === 'function') {
          await ctx.player.pause();
        }
      } catch {
        // non-fatal
      }
      ctx.ui.haptic('light');
      ctx.ui.toast(reasonText || '余音渐息，已自动暂停播放');
      if (typeof ctx.log === 'function') ctx.log('info', reasonText || '助眠定时已触发暂停');
      ctx.ui.refreshPanel();
    }

    if (activeTickTimer) {
      clearInterval(activeTickTimer);
      activeTickTimer = null;
    }
    activeTickTimer = setInterval(() => {
      if (mode !== 'countdown') return;
      if (Date.now() >= endsAt) {
        void triggerSleepPause('助眠时间到，已自动暂停播放');
      } else {
        ctx.ui.refreshPanel();
      }
    }, 10_000);

    if (ctx.player && typeof ctx.player.onTrackChange === 'function') {
      ctx.player.onTrackChange((song) => {
        if (mode !== 'end_of_track') return;
        const nextId = song ? String(song.id || song.hash || '') : '';
        if (!armedTrackId) {
          armedTrackId = nextId;
          persist();
          return;
        }
        if (nextId !== armedTrackId) {
          void triggerSleepPause('本曲已播完，已自动暂停播放');
        }
      });
    }

    ctx.registerPanel({
      getBadge() {
        if (mode === 'countdown') {
          const min = Math.max(1, Math.ceil(remainingMs() / 60_000));
          return { text: `助眠 ${min}m`, tone: 'accent' };
        }
        if (mode === 'end_of_track') {
          return { text: '本曲播完停', tone: 'accent' };
        }
        return { text: '未开启', tone: 'muted' };
      },

      render() {
        const currentTrack =
          ctx.player && typeof ctx.player.getCurrentTrack === 'function' ? ctx.player.getCurrentTrack() : null;
        const rem = remainingMs();

        const heroValue =
          mode === 'countdown' ? formatRemaining(rem) : mode === 'end_of_track' ? '本曲后' : '未开启';
        const heroUnit = mode === 'countdown' ? '剩余' : mode === 'end_of_track' ? '自动停' : '';
        const heroSub =
          mode === 'countdown'
            ? `定时 ${totalMinutes} 分钟，到点自动暂停播放`
            : mode === 'end_of_track'
              ? currentTrack
                ? `将在「${currentTrack.title}」播完后自动暂停`
                : '将在当前播放曲目结束后自动暂停'
              : '选择下方预设时长，安心听歌入睡';

        const blocks = [
          {
            type: 'hero-stat',
            label: '余音助眠定时',
            value: heroValue,
            unit: heroUnit,
            sub: heroSub,
            badge: mode === 'off' ? '待机' : '计时中',
          },
          {
            type: 'badge-list',
            title: '快捷定时',
            items: [
              { label: '播完本曲', active: mode === 'end_of_track', action: 'set_end_of_track' },
              { label: '15 分钟', active: mode === 'countdown' && totalMinutes === 15, action: 'set_minutes', payload: { minutes: 15 } },
              { label: '30 分钟', active: mode === 'countdown' && totalMinutes === 30, action: 'set_minutes', payload: { minutes: 30 } },
              { label: '45 分钟', active: mode === 'countdown' && totalMinutes === 45, action: 'set_minutes', payload: { minutes: 45 } },
              { label: '60 分钟', active: mode === 'countdown' && totalMinutes === 60, action: 'set_minutes', payload: { minutes: 60 } },
            ],
          },
        ];

        if (mode !== 'off') {
          blocks.push({
            type: 'button-row',
            buttons: [
              ...(mode === 'countdown'
                ? [{ id: 'add-10', label: '延长 10 分钟', action: 'add_minutes', payload: { minutes: 10 }, variant: 'secondary' }]
                : []),
              { id: 'cancel-timer', label: '取消定时', action: 'cancel', variant: 'danger' },
            ],
          });
        }

        return {
          sections: [{ title: '定时控制', blocks }],
        };
      },

      async onAction(action, payload) {
        if (action === 'set_minutes') {
          const mins = Math.max(1, Math.min(240, Number(payload && payload.minutes) || 30));
          mode = 'countdown';
          totalMinutes = mins;
          endsAt = Date.now() + mins * 60_000;
          armedTrackId = '';
          persist();
          ctx.ui.haptic('success');
          ctx.ui.toast(`已设定 ${mins} 分钟后自动暂停`);
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'add_minutes' && mode === 'countdown') {
          const mins = Math.max(1, Number(payload && payload.minutes) || 10);
          endsAt = Math.max(Date.now(), endsAt) + mins * 60_000;
          totalMinutes += mins;
          persist();
          ctx.ui.toast(`已延长 ${mins} 分钟`);
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'set_end_of_track') {
          const cur =
            ctx.player && typeof ctx.player.getCurrentTrack === 'function' ? ctx.player.getCurrentTrack() : null;
          mode = 'end_of_track';
          endsAt = 0;
          totalMinutes = 0;
          armedTrackId = cur ? String(cur.id || cur.hash || '') : '';
          persist();
          ctx.ui.haptic('success');
          ctx.ui.toast('已设定播完当前曲目后自动暂停');
          ctx.ui.refreshPanel();
          return;
        }
        if (action === 'cancel') {
          mode = 'off';
          endsAt = 0;
          totalMinutes = 0;
          armedTrackId = '';
          persist();
          ctx.ui.toast('已取消助眠定时');
          ctx.ui.refreshPanel();
        }
      },
    });
  },

  teardown() {
    if (activeTickTimer) {
      clearInterval(activeTickTimer);
      activeTickTimer = null;
    }
  },
});
