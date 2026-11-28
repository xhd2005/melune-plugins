// melune-daily-checkin (melune-ext/v1)
// Opt-in daily task check-in, multi-account batch run, and monthly check-in calendar.

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const HISTORY_KEY = 'history.v1';
    const CONFIG_KEY = 'config.v1';

    const ALREADY_CODES = new Set([131001, 297001, 297002]);
    const ALREADY_RE = /已领取|已升级|无需升级|已完成|已是|已经|重复|上限|次数已用完/i;

    const pad = (n) => String(n).padStart(2, '0');
    const formatDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

    let config = await ctx.storage.get(CONFIG_KEY, {
      autoRunOnLaunch: false,
      enableConceptTasks: false,
    });
    let history = await ctx.storage.get(HISTORY_KEY, {});
    let running = false;
    let lastSteps = [];
    let lastNotice = '';

    function evalResp(res, fallback) {
      const body = (res && res.body) || {};
      const codeRaw = body.error_code ?? body.errcode ?? body.code;
      const codeNum = codeRaw !== undefined && codeRaw !== null && codeRaw !== '' ? Number(codeRaw) : null;
      const msg = String(body.error_msg ?? body.msg ?? body.errmsg ?? '').trim();
      if ((codeNum !== null && ALREADY_CODES.has(codeNum)) || (msg && ALREADY_RE.test(msg))) {
        return { ok: true, status: 'already', detail: msg || '今日已完成' };
      }
      if (body.status === 0 || (codeNum !== null && Number.isFinite(codeNum) && codeNum !== 0 && codeNum !== 200)) {
        return { ok: false, status: 'failed', detail: msg || `${fallback}（错误码 ${codeNum ?? '-'}）` };
      }
      if (body.status === 1 || codeNum === 0 || Number(res && res.status) === 200) {
        return { ok: true, status: 'success', detail: msg || '已完成' };
      }
      return { ok: false, status: 'failed', detail: msg || fallback };
    }

    function ensureUserRecord(uid) {
      if (!history[uid] || typeof history[uid] !== 'object') {
        history[uid] = { claimed: [], failed: [] };
      }
      return history[uid];
    }

    function calcStreak(claimedArr) {
      const set = new Set(Array.isArray(claimedArr) ? claimedArr : []);
      let streak = 0;
      const cur = new Date();
      if (!set.has(formatDate(cur))) cur.setDate(cur.getDate() - 1);
      while (set.has(formatDate(cur))) {
        streak += 1;
        cur.setDate(cur.getDate() - 1);
      }
      return streak;
    }

    function buildCalendar(claimedArr, failedArr) {
      const claimedSet = new Set(Array.isArray(claimedArr) ? claimedArr : []);
      const failedSet = new Set(Array.isArray(failedArr) ? failedArr : []);
      const now = new Date();
      const year = now.getFullYear();
      const month = now.getMonth();
      const todayDay = now.getDate();
      const todayStr = formatDate(now);
      const firstDay = new Date(year, month, 1);
      const daysInMonth = new Date(year, month + 1, 0).getDate();
      const startOffset = (firstDay.getDay() + 6) % 7;

      const cells = [];
      for (let i = 0; i < startOffset; i += 1) {
        cells.push({ empty: true, key: `pad-${i}` });
      }
      let claimedInMonth = 0;
      for (let day = 1; day <= daysInMonth; day += 1) {
        const key = `${year}-${pad(month + 1)}-${pad(day)}`;
        const isClaimed = claimedSet.has(key);
        if (isClaimed) claimedInMonth += 1;
        cells.push({
          empty: false,
          key,
          day,
          isToday: key === todayStr,
          isClaimed,
          isFailed: !isClaimed && failedSet.has(key),
          isFuture: day > todayDay,
        });
      }
      return {
        title: `${year}年${pad(month + 1)}月 打卡日历 · 本月 ${claimedInMonth}/${daysInMonth} 天`,
        cells,
      };
    }

    async function runForUser(userid, silent = false) {
      const today = formatDate();
      const steps = [
        { label: '基础每日畅听', status: 'running', detail: '请求中…' },
        { label: '特权升级同步', status: 'idle', detail: '' },
        { label: '概念版打卡任务', status: config.enableConceptTasks ? 'idle' : 'skipped', detail: '' },
      ];
      lastSteps = steps;
      ctx.ui.refreshPanel();

      let s1 = { ok: false, status: 'failed', detail: '网络异常' };
      try {
        const r1 = await ctx.kugou.callRoute('/youth/day/vip', { receive_day: today }, { userid });
        s1 = evalResp(r1, '基础领取失败');
      } catch (e) {
        s1 = { ok: false, status: 'failed', detail: (e && e.message) || '基础领取失败' };
      }
      steps[0] = { label: '基础每日畅听', status: s1.status, detail: s1.detail };

      steps[1].status = 'running';
      ctx.ui.refreshPanel();
      let s2 = { ok: false, status: 'failed', detail: '网络异常' };
      try {
        const r2 = await ctx.kugou.callRoute('/youth/day/vip/upgrade', {}, { userid });
        s2 = evalResp(r2, '特权升级跳过');
      } catch (e) {
        s2 = { ok: false, status: 'failed', detail: (e && e.message) || '特权升级失败' };
      }
      steps[1] = { label: '特权升级同步', status: s2.status, detail: s2.detail };

      let s3 = { ok: false, status: 'skipped', detail: '默认关闭' };
      if (config.enableConceptTasks) {
        steps[2].status = 'running';
        ctx.ui.refreshPanel();
        try {
          const r3 = await ctx.kugou.callRoute('/youth/vip', {}, { userid });
          s3 = evalResp(r3, '概念任务未完成');
        } catch (e) {
          s3 = { ok: false, status: 'failed', detail: (e && e.message) || '概念任务失败' };
        }
        steps[2] = { label: '概念版打卡任务', status: s3.status, detail: s3.detail };
      }

      const ok = s1.ok || s2.ok || (config.enableConceptTasks && s3.ok);
      const rec = ensureUserRecord(userid);
      if (ok) {
        if (!rec.claimed.includes(today)) rec.claimed.push(today);
        rec.failed = rec.failed.filter((d) => d !== today);
      } else if (!rec.claimed.includes(today) && !rec.failed.includes(today)) {
        rec.failed.push(today);
      }
      await ctx.storage.set(HISTORY_KEY, history);
      await ctx.kugou.refreshAccount(userid).catch(() => {});

      lastNotice = ok ? `已完成今日签到同步（${s1.detail || '成功'}）` : `签到未完成：${s1.detail}`;
      if (!silent) {
        ctx.ui.toast(lastNotice);
      }
      ctx.ui.refreshPanel();
      return ok;
    }

    async function handleClaimActive(silent = false) {
      const acc = ctx.kugou.getActiveAccount();
      if (!acc) {
        if (!silent) ctx.ui.toast('请先在档案页登录酷狗账号');
        return;
      }
      if (running) return;
      running = true;
      ctx.ui.refreshPanel();
      try {
        await runForUser(acc.userid, silent);
      } finally {
        running = false;
        ctx.ui.refreshPanel();
      }
    }

    async function handleClaimAll() {
      const list = ctx.kugou.listAccounts();
      if (!list.length) {
        ctx.ui.toast('请先登录至少一个账号');
        return;
      }
      if (running) return;
      running = true;
      ctx.ui.refreshPanel();
      let okCount = 0;
      try {
        for (const acc of list) {
          const ok = await runForUser(acc.userid, true);
          if (ok) okCount += 1;
        }
        ctx.ui.toast(`多账号轮签完成：成功 ${okCount}/${list.length}`);
      } finally {
        running = false;
        ctx.ui.refreshPanel();
      }
    }

    ctx.onAppLaunch(async () => {
      if (!config.autoRunOnLaunch) return;
      const acc = ctx.kugou.getActiveAccount();
      if (!acc) return;
      const rec = ensureUserRecord(acc.userid);
      if (rec.claimed.includes(formatDate())) return;
      await handleClaimActive(true);
    });

    ctx.registerPanel({
      render() {
        const acc = ctx.kugou.getActiveAccount();
        const accounts = ctx.kugou.listAccounts();
        if (!acc) {
          return {
            sections: [
              {
                blocks: [
                  {
                    type: 'notice',
                    tone: 'info',
                    title: '尚未登录账号',
                    text: '请先在「档案统计」登录酷狗账号，本扩展不接触明文 Token，全部通过宿主安全代签执行。',
                  },
                ],
              },
            ],
          };
        }

        const rec = ensureUserRecord(acc.userid);
        const today = formatDate();
        const claimedToday = rec.claimed.includes(today);
        const streak = calcStreak(rec.claimed);
        const cal = buildCalendar(rec.claimed, rec.failed);

        let remainDays = '--';
        if (acc.tvipEndTime) {
          const ts = Date.parse(String(acc.tvipEndTime).replace(/-/g, '/'));
          if (!Number.isNaN(ts)) {
            remainDays = String(Math.max(0, Math.ceil((ts - Date.now()) / (24 * 3600 * 1000))));
          }
        }

        const actionButtons = [
          {
            id: 'claim-active',
            label: running ? '签到中…' : claimedToday ? '今日已签 · 补同步' : '执行今日签到',
            action: 'claim_active',
            variant: 'primary',
            loading: running,
          },
        ];
        if (accounts.length > 1) {
          actionButtons.push({
            id: 'claim-all',
            label: `全号轮签 (${accounts.length})`,
            action: 'claim_all',
            variant: 'secondary',
            disabled: running,
          });
        }

        const primaryBlocks = [
          {
            type: 'hero-stat',
            label: `${acc.nickname} · 畅听剩余`,
            value: remainDays,
            unit: '天',
            sub: acc.tvipEndTime ? `有效期至 ${acc.tvipEndTime}` : '点击下方按钮同步最新状态',
            badge: `连签 ${streak} 天`,
          },
          { type: 'button-row', buttons: actionButtons },
        ];

        if (lastNotice) {
          primaryBlocks.push({ type: 'notice', tone: 'info', text: lastNotice });
        }
        if (lastSteps.length) {
          primaryBlocks.push({ type: 'steps', items: lastSteps });
        }

        return {
          subtitle: '仅在手动触发或开启自动选项后执行，数据保存在隔离沙盒中。',
          sections: [
            { title: '今日打卡', blocks: primaryBlocks },
            { title: '月度记录', blocks: [{ type: 'calendar', title: cal.title, cells: cal.cells }] },
            {
              title: '偏好开关',
              blocks: [
                {
                  type: 'toggle',
                  id: 'autoRunOnLaunch',
                  label: '启动时自动静默执行',
                  sub: '默认关闭；开启后每日首次打开应用时自动完成同步',
                  value: Boolean(config.autoRunOnLaunch),
                  action: 'toggle_config',
                },
                {
                  type: 'toggle',
                  id: 'enableConceptTasks',
                  label: '附加概念版任务步骤',
                  sub: '默认关闭；按需开启附加任务同步',
                  value: Boolean(config.enableConceptTasks),
                  action: 'toggle_config',
                },
              ],
            },
          ],
        };
      },

      async onAction(action, payload) {
        if (action === 'claim_active') {
          await handleClaimActive(false);
        } else if (action === 'claim_all') {
          await handleClaimAll();
        } else if (action === 'toggle_config' && payload && payload.id) {
          config = { ...config, [payload.id]: Boolean(payload.value) };
          await ctx.storage.set(CONFIG_KEY, config);
          ctx.ui.toast('扩展设置已保存');
        }
      },
    });
  },
});
