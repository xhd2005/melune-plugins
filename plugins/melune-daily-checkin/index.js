// melune-daily-checkin v1.1.0 (melune-ext/v1)
// Opt-in daily task check-in, full 4-step concept tasks, cloud monthly calendar sync,
// multi-account batch run, and accurate KuGou error-code evaluation (try + catch safe).

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const HISTORY_KEY = 'history.v1';
    const CONFIG_KEY = 'config.v1';

    const VIP_ERROR_HINTS = {
      131001: '今日已领取，明天再来',
      20018: '登录已过期，请重新登录',
      297001: '今日特权已升级',
      297002: '当前已享高阶特权，无需重复升级',
    };

    const ALREADY_CODES = new Set([131001, 297001, 297002]);
    const ALREADY_RE = /已领取|已升级|无需升级|已完成|已是|已经|重复|上限|次数已用完/i;

    const pad = (n) => String(n).padStart(2, '0');
    const formatDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

    function formatSecondsDate(sec) {
      const d = new Date(sec * 1000);
      if (Number.isNaN(d.getTime())) return '';
      return formatDate(d);
    }

    function extractBody(resOrErr) {
      if (!resOrErr || typeof resOrErr !== 'object') return null;
      if (resOrErr.response && resOrErr.response.body && typeof resOrErr.response.body === 'object') {
        return resOrErr.response.body;
      }
      if (resOrErr.response && resOrErr.response.data && typeof resOrErr.response.data === 'object') {
        return resOrErr.response.data;
      }
      if (resOrErr.body && typeof resOrErr.body === 'object') return resOrErr.body;
      return resOrErr;
    }

    function isAlreadySatisfied(resOrErr) {
      const body = extractBody(resOrErr);
      const code = Number(body && (body.error_code ?? body.errcode ?? body.code));
      if (Number.isFinite(code) && ALREADY_CODES.has(code)) return true;
      const msg = String(
        (body && (body.error_msg ?? body.msg ?? body.errmsg)) ||
          (resOrErr && typeof resOrErr.message === 'string' ? resOrErr.message : ''),
      ).trim();
      return Boolean(msg && ALREADY_RE.test(msg));
    }

    function getErrorMsg(err, fallback) {
      const body = extractBody(err);
      const msg = body && (body.error_msg ?? body.msg ?? body.errmsg ?? (body.data && body.data.msg));
      if (typeof msg === 'string' && msg.trim()) return msg.trim();
      const code = Number(body && (body.error_code ?? body.errcode ?? body.code));
      if (Number.isFinite(code) && code !== 0 && code !== 200) {
        return VIP_ERROR_HINTS[code] || `${fallback}（错误码 ${code}）`;
      }
      if (err && typeof err.message === 'string' && err.message.trim()) return err.message.trim();
      return `${fallback}，请稍后重试`;
    }

    function evalResp(resOrErr, fallback, successText = '已完成') {
      if (!resOrErr || typeof resOrErr !== 'object') {
        return { ok: false, already: false, status: 'failed', detail: `${fallback}（无响应）` };
      }
      const body = extractBody(resOrErr) || {};
      const codeRaw = body.error_code ?? body.errcode ?? body.code;
      const codeNum = codeRaw !== undefined && codeRaw !== null && codeRaw !== '' ? Number(codeRaw) : null;
      const statusVal = body.status;
      const msg = String(body.error_msg ?? body.msg ?? body.errmsg ?? '').trim();

      if (isAlreadySatisfied(resOrErr)) {
        return {
          ok: true,
          already: true,
          status: 'already',
          detail: msg || (codeNum !== null ? VIP_ERROR_HINTS[codeNum] : '') || '今日已完成',
        };
      }
      if (statusVal === 0 || (codeNum !== null && Number.isFinite(codeNum) && codeNum !== 0 && codeNum !== 200)) {
        const hint = codeNum !== null ? VIP_ERROR_HINTS[codeNum] : '';
        return {
          ok: false,
          already: false,
          status: 'failed',
          detail: msg || hint || (codeNum !== null ? `${fallback}（错误码 ${codeNum}）` : fallback),
        };
      }
      if (statusVal === 1 || codeNum === 0 || Number(resOrErr.status) === 200) {
        return { ok: true, already: false, status: 'success', detail: msg || successText };
      }
      return { ok: false, already: false, status: 'failed', detail: msg || fallback };
    }

    function evalCaught(err, fallback, alreadyFallback = '今日已完成') {
      if (isAlreadySatisfied(err)) {
        return { ok: true, already: true, status: 'already', detail: getErrorMsg(err, alreadyFallback) };
      }
      return { ok: false, already: false, status: 'failed', detail: getErrorMsg(err, fallback) };
    }

    let config = await ctx.storage.get(CONFIG_KEY, {
      autoRunOnLaunch: false,
      enableConceptTasks: false,
    });
    let history = await ctx.storage.get(HISTORY_KEY, {});
    let running = false;
    let syncingCloud = false;
    let lastSteps = [];
    let lastNotice = '';
    let lastNoticeTone = 'info';
    let lastSyncedMap = {};
    let expiryCache = {};

    function logInfo(msg) {
      if (typeof ctx.log === 'function') ctx.log('info', msg);
    }
    function logWarn(msg) {
      if (typeof ctx.log === 'function') ctx.log('warn', msg);
    }

    function ensureUserRecord(uid) {
      const key = String(uid);
      if (!history[key] || typeof history[key] !== 'object') {
        history[key] = { claimed: [], failed: [] };
      }
      if (!Array.isArray(history[key].claimed)) history[key].claimed = [];
      if (!Array.isArray(history[key].failed)) history[key].failed = [];
      // Heal any dates that were marked both claimed and failed
      const claimedSet = new Set(history[key].claimed);
      history[key].failed = history[key].failed.filter((d) => !claimedSet.has(d));
      return history[key];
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
        title: `${year}年${pad(month + 1)}月 · 本月已打卡 ${claimedInMonth}/${daysInMonth} 天`,
        cells,
      };
    }

    async function fetchCloudMonthDates(userid) {
      try {
        const res = await ctx.kugou.callRoute('/youth/month/vip/record', {}, { userid });
        const body = extractBody(res) || {};
        const data = body.data || body;
        const list = (data && (data.list || data.records || data.record_list)) || [];
        if (!Array.isArray(list)) return [];
        const dates = [];
        for (const item of list) {
          const raw =
            typeof item === 'string' || typeof item === 'number'
              ? item
              : item && (item.day ?? item.receive_day ?? item.date ?? item.time ?? item.addtime);
          if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw)) {
            dates.push(raw.slice(0, 10));
          } else if (typeof raw === 'number' && raw > 1e9) {
            const fmt = formatSecondsDate(raw > 1e12 ? raw / 1000 : raw);
            if (fmt) dates.push(fmt);
          }
        }
        return Array.from(new Set(dates));
      } catch {
        return [];
      }
    }

    async function fetchVipExpiry(userid) {
      try {
        const unionRes = await ctx.kugou.callRoute('/user/batch/union/vipinfo', { userids: userid }, { userid });
        const busiVip = unionRes && unionRes.body && unionRes.body.data && unionRes.body.data.busi_vip;
        if (busiVip && typeof busiVip === 'object') {
          const arr = busiVip[userid] || busiVip[Number(userid)];
          if (Array.isArray(arr)) {
            const tvip = arr.find(
              (v) => v && (v.product_type === 'tvip' || v.busi_type === 'concept') && Number(v.is_vip) === 1,
            );
            if (tvip && tvip.vip_end_time) return String(tvip.vip_end_time);
          }
        }
      } catch {
        // fallback below
      }
      try {
        const vipRes = await ctx.kugou.callRoute('/user/vip/detail', {}, { userid });
        const list = vipRes && vipRes.body && vipRes.body.data && vipRes.body.data.busi_vip;
        if (Array.isArray(list)) {
          const tvip = list.find((v) => v && v.product_type === 'tvip' && v.vip_end_time);
          if (tvip && tvip.vip_end_time) return String(tvip.vip_end_time);
          const anyVip = list.find((v) => v && Number(v.is_vip) === 1 && v.vip_end_time);
          if (anyVip && anyVip.vip_end_time) return String(anyVip.vip_end_time);
        }
      } catch {
        // non-fatal
      }
      return '';
    }

    async function syncCloudState(userid, silent = true) {
      if (!userid || syncingCloud) return;
      syncingCloud = true;
      lastSyncedMap[userid] = Date.now();
      try {
        const [cloudDates, expiry] = await Promise.all([
          fetchCloudMonthDates(userid),
          fetchVipExpiry(userid),
        ]);
        const rec = ensureUserRecord(userid);
        let changed = false;
        for (const d of cloudDates) {
          if (!rec.claimed.includes(d)) {
            rec.claimed.push(d);
            changed = true;
          }
        }
        if (rec.failed.length) {
          const claimedSet = new Set(rec.claimed);
          const nextFailed = rec.failed.filter((d) => !claimedSet.has(d));
          if (nextFailed.length !== rec.failed.length) {
            rec.failed = nextFailed;
            changed = true;
          }
        }
        if (expiry) {
          expiryCache[userid] = expiry;
        }
        if (changed) {
          rec.claimed.sort();
          await ctx.storage.set(HISTORY_KEY, history);
        }
        logInfo(`已同步云端打卡记录（本月云端 ${cloudDates.length} 天）`);
        if (!silent) {
          ctx.ui.toast(`已同步云端记录（本月 ${cloudDates.length} 天）`);
        }
      } finally {
        syncingCloud = false;
        ctx.ui.refreshPanel();
      }
    }

    async function runConceptListenChain(userid) {
      const safeId = 666075191;
      let lastDetail = '听歌上报接口暂不可用';
      let succeededChannel = '';
      let already = false;

      // Channel 1: official start + end listen event
      try {
        await ctx.kugou
          .callRoute('/user/listen/report', { event: 'start', mixsongid: safeId, duration: 0 }, { userid })
          .catch(() => null);
        const endRes = await ctx.kugou.callRoute(
          '/user/listen/report',
          { event: 'end', mixsongid: safeId, duration: 180000 },
          { userid },
        );
        const ev = evalResp(endRes, '听歌事件上报未成功', '已通过听歌事件上报完成');
        if (ev.already) {
          already = true;
          succeededChannel = ev.detail || '今日听歌打卡已完成';
        } else if (ev.ok) {
          succeededChannel = ev.detail;
        } else {
          lastDetail = ev.detail;
        }
      } catch (e) {
        const ev = evalCaught(e, '听歌事件上报失败', '今日听歌打卡已完成');
        if (ev.ok) {
          already = ev.already;
          succeededChannel = ev.detail;
        } else {
          lastDetail = ev.detail;
        }
      }

      // Channel 2: playhistory upload
      if (!succeededChannel) {
        try {
          const histRes = await ctx.kugou.callRoute('/playhistory/upload', { mxid: safeId }, { userid });
          const ev = evalResp(histRes, '播放历史上报未成功', '已通过播放历史上报完成');
          if (ev.already) {
            already = true;
            succeededChannel = ev.detail || '今日听歌打卡已完成';
          } else if (ev.ok) {
            succeededChannel = ev.detail;
          } else {
            lastDetail = ev.detail;
          }
        } catch (e) {
          const ev = evalCaught(e, '播放历史上报失败', '今日听歌打卡已完成');
          if (ev.ok) {
            already = ev.already;
            succeededChannel = ev.detail;
          } else {
            lastDetail = ev.detail;
          }
        }
      }

      // Channel 3: listen grade duration report
      if (!succeededChannel) {
        try {
          const gradeRes = await ctx.kugou.callRoute('/user/grade/info', { d_sec: 0, diff_sec: 180 }, { userid });
          const ev = evalResp(gradeRes, '听歌时长上报未成功', '已通过听歌时长上报完成');
          if (ev.already) {
            already = true;
            succeededChannel = ev.detail || '今日听歌打卡已完成';
          } else if (ev.ok) {
            succeededChannel = ev.detail;
          } else {
            lastDetail = ev.detail;
          }
        } catch (e) {
          const ev = evalCaught(e, '听歌时长上报失败', '今日听歌打卡已完成');
          if (ev.ok) {
            already = ev.already;
            succeededChannel = ev.detail;
          } else {
            lastDetail = ev.detail;
          }
        }
      }

      // Channel 4: legacy youth listen song
      try {
        const legacyRes = await ctx.kugou.callRoute('/youth/listen/song', { mixsongid: safeId }, { userid });
        if (!succeededChannel) {
          const ev = evalResp(legacyRes, '听歌打卡未成功', '听歌打卡已完成');
          if (ev.already) {
            already = true;
            succeededChannel = ev.detail || '今日听歌打卡已完成';
          } else if (ev.ok) {
            succeededChannel = ev.detail;
          }
        }
      } catch {
        // non-blocking legacy fallback
      }

      if (succeededChannel) {
        return { ok: true, already, status: already ? 'already' : 'success', detail: succeededChannel };
      }
      return { ok: false, already: false, status: 'failed', detail: lastDetail };
    }

    async function runForUser(userid, silent = false) {
      const today = formatDate();
      const steps = [
        { label: '基础畅听 VIP', status: 'running', detail: '正在领取…' },
        { label: '特权升级同步', status: 'idle', detail: '' },
      ];
      if (config.enableConceptTasks) {
        steps.push({ label: '概念版广告打卡', status: 'idle', detail: '' });
        steps.push({ label: '概念版听歌打卡', status: 'idle', detail: '' });
      }
      lastSteps = steps;
      ctx.ui.refreshPanel();

      // Step 1: Base VIP
      let s1;
      try {
        const r1 = await ctx.kugou.callRoute('/youth/day/vip', { receive_day: today }, { userid });
        s1 = evalResp(r1, '基础畅听领取失败', '已领取 1 天畅听 VIP');
      } catch (e) {
        s1 = evalCaught(e, '基础畅听领取失败', '今日已领取，明天再来');
      }
      steps[0] = { label: '基础畅听 VIP', status: s1.status, detail: s1.detail };

      // Step 2: Privilege upgrade
      steps[1] = { label: '特权升级同步', status: 'running', detail: '检查升级中…' };
      ctx.ui.refreshPanel();
      let s2;
      try {
        const r2 = await ctx.kugou.callRoute('/youth/day/vip/upgrade', {}, { userid });
        s2 = evalResp(r2, '特权升级未成功', '特权已升级');
      } catch (e) {
        s2 = evalCaught(e, '特权升级失败', '今日特权已升级');
      }
      steps[1] = { label: '特权升级同步', status: s2.status, detail: s2.detail };

      // Step 3 & 4: Optional concept tasks
      let s3 = { ok: false, already: false, status: 'skipped', detail: '已关闭' };
      let s4 = { ok: false, already: false, status: 'skipped', detail: '已关闭' };
      if (config.enableConceptTasks) {
        steps[2] = { label: '概念版广告打卡', status: 'running', detail: '执行中…' };
        ctx.ui.refreshPanel();
        try {
          const r3 = await ctx.kugou.callRoute('/youth/vip', {}, { userid });
          s3 = evalResp(r3, '广告打卡未成功', '广告打卡已完成');
        } catch (e) {
          s3 = evalCaught(e, '广告打卡失败', '今日广告打卡已完成');
        }
        steps[2] = { label: '概念版广告打卡', status: s3.status, detail: s3.detail };

        steps[3] = { label: '概念版听歌打卡', status: 'running', detail: '上报中…' };
        ctx.ui.refreshPanel();
        s4 = await runConceptListenChain(userid);
        steps[3] = { label: '概念版听歌打卡', status: s4.status, detail: s4.detail };
      }

      const ok = s1.ok || s2.ok || (config.enableConceptTasks && (s3.ok || s4.ok));
      const rec = ensureUserRecord(userid);
      if (ok) {
        if (!rec.claimed.includes(today)) rec.claimed.push(today);
        rec.failed = rec.failed.filter((d) => d !== today);
      } else if (!rec.claimed.includes(today) && !rec.failed.includes(today)) {
        rec.failed.push(today);
      }
      await ctx.storage.set(HISTORY_KEY, history);

      await Promise.all([
        ctx.kugou.refreshAccount(userid).catch(() => {}),
        syncCloudState(userid, true).catch(() => {}),
      ]);

      if (ok) {
        lastNoticeTone = 'success';
        lastNotice = s1.already && s2.already
          ? '今日畅听与特权均已完成，无需重复领取'
          : `今日签到同步完成（${s1.detail || s2.detail || '成功'}）`;
        logInfo(lastNotice);
      } else {
        lastNoticeTone = 'error';
        lastNotice = `签到未完成：${s1.detail || s2.detail}`;
        logWarn(lastNotice);
      }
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
                    text: '请先在「档案统计」登录酷狗账号。本扩展全程零明文 Token 接触，由宿主代签执行。',
                  },
                ],
              },
            ],
          };
        }

        // Lazily hydrate cloud monthly history on panel open (throttled per 60s)
        const lastSyncAt = lastSyncedMap[acc.userid] || 0;
        if (!syncingCloud && Date.now() - lastSyncAt > 60_000) {
          void syncCloudState(acc.userid, true);
        }

        const rec = ensureUserRecord(acc.userid);
        const today = formatDate();
        const claimedToday = rec.claimed.includes(today);
        const streak = calcStreak(rec.claimed);
        const cal = buildCalendar(rec.claimed, rec.failed);

        const endTimeStr = expiryCache[acc.userid] || acc.tvipEndTime || acc.vipEndTime || '';
        let remainDays = '--';
        if (endTimeStr) {
          const ts = Date.parse(String(endTimeStr).replace(/-/g, '/'));
          if (!Number.isNaN(ts)) {
            remainDays = String(Math.max(0, Math.ceil((ts - Date.now()) / (24 * 3600 * 1000))));
          }
        }

        const actionButtons = [
          {
            id: 'claim-active',
            label: running ? '同步中…' : claimedToday ? '今日已签 · 重新核验' : '一键今日签到',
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
        } else {
          actionButtons.push({
            id: 'sync-cloud',
            label: syncingCloud ? '拉取中…' : '同步云端日历',
            action: 'sync_cloud',
            variant: 'secondary',
            loading: syncingCloud,
            disabled: running,
          });
        }

        const primaryBlocks = [
          {
            type: 'hero-stat',
            label: `${acc.nickname} · 畅听权益剩余`,
            value: remainDays,
            unit: '天',
            sub: endTimeStr ? `有效期至 ${endTimeStr}` : '点击下方按钮同步最新权益状态',
            badge: `连签 ${streak} 天`,
          },
          { type: 'button-row', buttons: actionButtons },
        ];

        if (lastNotice) {
          primaryBlocks.push({ type: 'notice', tone: lastNoticeTone, text: lastNotice });
        }
        if (lastSteps.length) {
          primaryBlocks.push({ type: 'steps', items: lastSteps });
        }

        return {
          subtitle: '由宿主代签执行并自动同步云端打卡记录，所有数据保存在隔离沙盒。',
          sections: [
            { title: '今日打卡', blocks: primaryBlocks },
            { title: '本月打卡日历', blocks: [{ type: 'calendar', title: cal.title, cells: cal.cells }] },
            {
              title: '偏好设置',
              blocks: [
                {
                  type: 'toggle',
                  id: 'autoRunOnLaunch',
                  label: '启动时自动静默签到',
                  sub: '默认关闭；开启后每日首次打开弥音时自动完成同步',
                  value: Boolean(config.autoRunOnLaunch),
                  action: 'toggle_config',
                },
                {
                  type: 'toggle',
                  id: 'enableConceptTasks',
                  label: '启用概念版 4 步任务链路',
                  sub: '包含广告打卡与 4 通道听歌时长上报',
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
          return;
        }
        if (action === 'claim_all') {
          await handleClaimAll();
          return;
        }
        if (action === 'sync_cloud') {
          const acc = ctx.kugou.getActiveAccount();
          if (acc) await syncCloudState(acc.userid, false);
          return;
        }
        if (action === 'toggle_config' && payload && typeof payload.id === 'string') {
          config = { ...config, [payload.id]: Boolean(payload.value) };
          await ctx.storage.set(CONFIG_KEY, config);
          ctx.ui.refreshPanel();
        }
      },
    });
  },
});
