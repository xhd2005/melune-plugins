// melune-team-vip v1.1.0 (melune-ext/v1)
// MIT License — Adapted for melune-ext/v1 from oneday5799/EchoMusicPlugins/auto-team-vip (v1.2.5).
// Implements the full v2 snapshot/lease automatic state machine:
//   (1) GUARD -> (2) MYINFO (created + joined) -> auto-create -> (3) SNAPSHOT
//   -> (4) DECIDE -> (5) ASSIGN (/v2/join) -> (6) JOIN_KUGOU (up to 3x retries)
//   -> (7) RESULT (/v2/join/result) -> (8) VERIFY
// Compliance boundary:
//   - Auto-team switch defaults to OFF (zero external pool traffic when OFF).
//   - Pool URL defaults to blank; user may paste a self-hosted Cloudflare Worker URL
//     or tap the optional community v2 preset inside the plugin panel.

let activeHeartbeatTimer = null;

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const CONFIG_KEY = 'config.v2';
    const TOKENS_KEY = 'poolTokens.v2';
    const DISABLED_KEY = 'poolAuthDisabled.v2';
    const LAST_PERIOD_KEY = 'lastPeriodId.v2';

    const COMMUNITY_V2_PRESET = 'https://echo-team-pool.oneday.vip';
    const COMPAT_PLUGIN_VERSION = '1.2.5';
    const TARGET_MEMBERS = 3;
    const RETRY_MAX = 3;
    const RETRY_DELAY_MS = 1800;
    const MIN_RUN_INTERVAL_MS = 8000;
    const HEARTBEAT_TICK_MS = 60_000;
    const FULLFLOW_INTERVAL_MS = 10 * 60_000;
    const JOINED_SNAPSHOT_INTERVAL_MS = 30 * 60_000;
    const INACTIVE_PROBE_INTERVAL_MS = 30 * 60_000;
    const POOL_BACKOFF_STEPS_MS = [5, 15, 30].map((m) => m * 60_000);
    const POOL_EMPTY_BACKOFF_MS = [20, 30, 60].map((m) => m * 60_000);
    const POOL_429_BACKOFF_MS = 60_000;

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const logInfo = (msg) => typeof ctx.log === 'function' && ctx.log('info', msg);
    const logWarn = (msg) => typeof ctx.log === 'function' && ctx.log('warn', msg);

    let config = await ctx.storage.get(CONFIG_KEY, {
      autoEnabled: false,
      poolUrl: '',
    });
    let poolTokens = await ctx.storage.get(TOKENS_KEY, {});
    let poolAuthDisabled = await ctx.storage.get(DISABLED_KEY, {});

    let running = false;
    let runChain = Promise.resolve();
    let heartbeatTimer = null;
    let lastRunAt = 0;
    let lastFullAt = 0;
    let lastSnapshotAt = 0;
    let lastPanelFetchAt = 0;

    const poolBackoff = { step: 0, nextAttemptAt: 0 };
    const poolEmptyBackoff = { step: 0, nextAttemptAt: 0 };
    let pool429Until = 0;

    const state = {
      period: null, // { periodId, periodName, startTime, endTime, active, totalMembers }
      periodState: 'unknown', // unknown | active | inactive | error
      created: null, // { code, memberCount, captain, members, vipDesc }
      joined: null, // { code, memberCount, captain, members, vipDesc }
      joinedChecked: false,
      statusMessage: '',
      statusTone: 'info',
      flowSteps: [],
      lastSyncTime: '',
    };

    function pick(obj, keys, fallback = '') {
      if (!obj || typeof obj !== 'object') return fallback;
      for (const k of keys) {
        if (obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k];
      }
      return fallback;
    }

    function normalizePoolUrl(raw) {
      const s = String(raw || '').trim().replace(/\/+$/, '');
      if (!s) return '';
      return /^https:\/\//i.test(s) ? s : '';
    }

    function extractBody(resOrErr) {
      if (!resOrErr || typeof resOrErr !== 'object') return {};
      if (resOrErr.response && resOrErr.response.body && typeof resOrErr.response.body === 'object') {
        return resOrErr.response.body;
      }
      if (resOrErr.body && typeof resOrErr.body === 'object') return resOrErr.body;
      return resOrErr;
    }

    function normalizePeriod(body) {
      const d = (body && body.data) || body || {};
      const current = (d && (d.current_period_info || d.period_info)) || d;
      const periodId = String(pick(current, ['id', 'period_id', 'periodId', 'activity_id'], '')).trim();
      if (!periodId) return null;
      const total = Number(
        pick(current, ['team_member_count', 'member_count', 'team_num', 'target_member', 'limit', 'need_count'], TARGET_MEMBERS),
      );
      const statusRaw = Number(pick(current, ['status'], -1));
      return {
        periodId,
        periodName: String(pick(current, ['name', 'period_name', 'title'], `第 ${periodId} 期`)).trim(),
        startTime: String(pick(current, ['start_time'], '')).trim(),
        endTime: String(pick(current, ['end_time'], '')).trim(),
        // KuGou period API uses status === 0 for currently active period!
        active: statusRaw === 0,
        totalMembers: total >= TARGET_MEMBERS ? total : TARGET_MEMBERS,
      };
    }

    function normalizeTeamInfo(body) {
      const d = (body && body.data) || body || {};
      const toMembers = (list) => {
        if (!Array.isArray(list)) return [];
        const out = [];
        for (const m of list.slice(0, TARGET_MEMBERS)) {
          const userid = String(pick(m, ['userid', 'user_id'], ''));
          if (!userid) continue;
          out.push({
            userid,
            nick: String(pick(m, ['nick_name', 'nickname', 'nick'], '')).slice(0, 48),
            role: Number(pick(m, ['role'], 2)) === 1 ? 1 : 2,
            reward: String(pick(m, ['vip_desc', 'reward_desc'], '')).slice(0, 48),
          });
        }
        return out;
      };
      const toTeam = (t) => {
        if (!t || typeof t !== 'object') return null;
        const code = String(pick(t, ['team_code', 'code', 'teamCode'], '')).trim();
        if (!code) return null;
        const listLen = Array.isArray(t.member_list) ? t.member_list.length : 0;
        const mc = listLen > 0 ? listLen : Number(pick(t, ['member_count', 'count', 'members_count', 'current_count'], 1));
        return {
          code,
          memberCount: Math.min(TARGET_MEMBERS, Math.max(1, Math.round(Number(mc) || 1))),
          captain: String(pick(t, ['captain'], '')),
          members: toMembers(t.member_list),
          vipDesc: String(pick(t, ['vip_desc', 'reward_desc'], '')),
        };
      };
      const createList = Array.isArray(d.my_create_team_list) ? d.my_create_team_list : [];
      const joinListRaw = d.my_join_team_list;
      const joinList = Array.isArray(joinListRaw) ? joinListRaw : [];
      return {
        created: toTeam(createList[0]),
        joined: toTeam(joinList[0]),
        joinedChecked: Array.isArray(joinListRaw),
      };
    }

    function parseBizResponse(resOrErr) {
      const body = extractBody(resOrErr);
      const isObj = Boolean(body) && typeof body === 'object';
      const statusNum = Number(pick(body, ['status'], NaN));
      const hasErrCode = isObj && (body.error_code !== undefined || body.errcode !== undefined || body.code !== undefined);
      const errorCode = Number(pick(body, ['error_code', 'errcode', 'code'], 0));
      const errorMsg = String(pick(body, ['error_msg', 'msg', 'message'], '')).trim();
      const httpStatus = Number((resOrErr && resOrErr.status) || 0);
      const httpOk = httpStatus >= 200 && httpStatus < 400;
      const bizOk = statusNum === 1 && (!hasErrCode || errorCode === 0);
      return { httpOk, bizOk, errorCode, errorMsg, body };
    }

    function classifyJoinError(body) {
      const errorCode = Number(pick(body, ['error_code', 'errcode', 'code'], 0));
      const errorMsg = String(pick(body, ['error_msg', 'msg', 'message'], '')).trim();
      const msg = errorMsg.toLowerCase();
      let kind = 'transient';
      if (errorCode === 143004 || errorCode === 20006 || msg.includes('满') || msg.includes('full')) {
        kind = 'full';
      } else if (
        errorCode === 143010 ||
        errorCode === 143005 ||
        msg.includes('已加入') ||
        msg.includes('是队伍成员') ||
        msg.includes('已参') ||
        msg.includes('只能加入') ||
        msg.includes('joined')
      ) {
        kind = 'already_joined';
      } else if (
        errorCode === 143001 ||
        msg.includes('不存在') ||
        msg.includes('无效') ||
        msg.includes('已解散') ||
        msg.includes('组队码错误')
      ) {
        kind = 'invalid';
      }
      return { kind, errorCode, errorMsg };
    }

    function poolAvailable() {
      return Date.now() >= poolBackoff.nextAttemptAt && Date.now() >= pool429Until;
    }

    function markPoolUp() {
      poolBackoff.step = 0;
      poolBackoff.nextAttemptAt = 0;
      pool429Until = 0;
    }

    function markPoolDown() {
      const idx = Math.min(poolBackoff.step, POOL_BACKOFF_STEPS_MS.length - 1);
      poolBackoff.nextAttemptAt = Date.now() + POOL_BACKOFF_STEPS_MS[idx];
      poolBackoff.step = Math.min(poolBackoff.step + 1, POOL_BACKOFF_STEPS_MS.length - 1);
    }

    function markPoolEmpty() {
      if (poolEmptyBackoff.nextAttemptAt > Date.now()) return;
      const idx = Math.min(poolEmptyBackoff.step, POOL_EMPTY_BACKOFF_MS.length - 1);
      poolEmptyBackoff.nextAttemptAt = Date.now() + POOL_EMPTY_BACKOFF_MS[idx];
      poolEmptyBackoff.step = Math.min(poolEmptyBackoff.step + 1, POOL_EMPTY_BACKOFF_MS.length - 1);
    }

    function clearPoolEmpty() {
      poolEmptyBackoff.step = 0;
      poolEmptyBackoff.nextAttemptAt = 0;
    }

    function isCfChallenge(status, text) {
      if (status !== 403 && status !== 503) return false;
      return /Attention Required|Just a moment|cf-browser-verification|cf_chl_|challenge-platform/i.test(String(text || ''));
    }

    async function poolPost(path, payload) {
      const base = normalizePoolUrl(config.poolUrl);
      if (!base) return { ok: false, status: 0, data: null, error: '未配置有效的 HTTPS 码池地址' };
      const headers = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'Accept-Language': 'zh-CN,zh;q=0.9',
        'X-Plugin-Version': COMPAT_PLUGIN_VERSION,
      };
      const attemptOnce = async () => {
        try {
          const res = await ctx.http.postJson(`${base}${path}`, payload, headers, 8000);
          const status = Number(res && res.status) || 0;
          const data = (res && res.json) || null;
          const bodyText = String((res && res.body) || '');
          if (isCfChallenge(status, bodyText)) {
            return {
              ok: false,
              status,
              data,
              cfChallenge: true,
              error: '码池被 Cloudflare 质询拦截（若开了代理/VPN 请关闭后重试）',
            };
          }
          if (status === 403 && data && (data.error === 'version_mismatch' || data.error === 'version_missing')) {
            return { ok: false, status: 403, data, error: data.message || '码池要求更新插件版本', needUpdate: true };
          }
          return { ok: status >= 200 && status < 300, status, data, error: (data && data.message) || '' };
        } catch (e) {
          return { ok: false, status: 0, data: null, error: (e && e.message) || '无法连接组队码池' };
        }
      };
      let r = await attemptOnce();
      if (!r.ok && !r.cfChallenge && (r.status === 0 || r.status >= 500)) {
        await sleep(500);
        r = await attemptOnce();
      }
      return r;
    }

    async function callKugouSafe(route, params, userid) {
      try {
        return await ctx.kugou.callRoute(route, params, { userid });
      } catch (e) {
        return { status: Number(e && e.status) || 502, body: extractBody(e) };
      }
    }

    async function sendSnapshot(periodId, uid, teamInfo, confirm = false) {
      const authKey = `${periodId}:${uid}`;
      if (poolAuthDisabled[authKey]) return { status: 'disabled', msg: '本期码池校验停用（下期恢复）' };
      if (!confirm && !poolAvailable()) return { status: 'down', msg: '码池退避等待中，稍后自动重试' };

      const payload = {
        period_id: periodId,
        uid,
        token: poolTokens[uid] || '',
        created: teamInfo.created
          ? {
              code: teamInfo.created.code,
              member_count: teamInfo.created.memberCount,
              captain: teamInfo.created.captain || uid,
              members: teamInfo.created.members,
            }
          : null,
        joined: teamInfo.joined
          ? {
              code: teamInfo.joined.code,
              member_count: teamInfo.joined.memberCount,
              captain: teamInfo.joined.captain || '',
              members: teamInfo.joined.members,
            }
          : null,
        joined_checked: teamInfo.joinedChecked === true,
      };

      const r = await poolPost('/v2/snapshot', payload);
      if (r.ok) {
        markPoolUp();
        if (r.data && r.data.token) {
          poolTokens[uid] = r.data.token;
          await ctx.storage.set(TOKENS_KEY, poolTokens);
        }
        return { status: 'ok', msg: '快照同步成功' };
      }
      if (r.status === 401) {
        poolAuthDisabled[authKey] = true;
        await ctx.storage.set(DISABLED_KEY, poolAuthDisabled);
        return { status: 'disabled', msg: '码池身份校验失败，本期已停用（下期自动恢复）' };
      }
      if (r.status === 429) {
        pool429Until = Date.now() + POOL_429_BACKOFF_MS;
        return { status: 'down', msg: '码池限速中，1 分钟后自动重试' };
      }
      markPoolDown();
      return { status: 'down', msg: r.error || `码池暂不可用（HTTP ${r.status || '网络异常'}）` };
    }

    function formatClock() {
      const d = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }

    async function executeFlow(reason, opts = {}) {
      const snapshotOnly = Boolean(opts.snapshotOnly);
      const force = Boolean(opts.force);
      const silent = Boolean(opts.silent);
      if (!force && Date.now() - lastRunAt < MIN_RUN_INTERVAL_MS) return;

      const acc = ctx.kugou.getActiveAccount();
      if (!acc) {
        state.statusTone = 'warning';
        state.statusMessage = '请先在「档案统计」登录酷狗账号';
        ctx.ui.refreshPanel();
        return;
      }
      const uid = String(acc.userid);
      lastRunAt = Date.now();
      if (!snapshotOnly) lastFullAt = lastRunAt;

      running = true;
      const steps = [
        { label: '① 查询当期活动', status: 'running', detail: '查询中…' },
        { label: '② 核验我的队伍', status: 'idle', detail: '' },
      ];
      if (config.autoEnabled && !snapshotOnly) {
        steps.push({ label: '③ 上报码池快照', status: 'idle', detail: '' });
        steps.push({ label: '④ 自动匹配并入队', status: 'idle', detail: '' });
      }
      state.flowSteps = steps;
      ctx.ui.refreshPanel();

      try {
        // ① GUARD: /team/period/info
        const pRes = await callKugouSafe('/team/period/info', {}, uid);
        const pParsed = parseBizResponse(pRes);
        const period = pParsed.bizOk ? normalizePeriod(pParsed.body) : null;
        if (!period) {
          state.period = null;
          state.periodState = 'error';
          steps[0] = {
            label: '① 查询当期活动',
            status: 'failed',
            detail: pParsed.errorMsg || '暂未获取到活动期次',
          };
          state.statusTone = 'error';
          state.statusMessage = steps[0].detail;
          logWarn(`期次查询失败: ${steps[0].detail}`);
          return;
        }

        const lastPeriodId = await ctx.storage.get(LAST_PERIOD_KEY, '');
        if (lastPeriodId && lastPeriodId !== period.periodId) {
          clearPoolEmpty();
          const pruned = {};
          for (const k of Object.keys(poolAuthDisabled)) {
            if (k.startsWith(`${period.periodId}:`)) pruned[k] = poolAuthDisabled[k];
          }
          poolAuthDisabled = pruned;
          await ctx.storage.set(DISABLED_KEY, poolAuthDisabled);
        }
        await ctx.storage.set(LAST_PERIOD_KEY, period.periodId);

        state.period = period;
        state.periodState = period.active ? 'active' : 'inactive';
        steps[0] = {
          label: '① 查询当期活动',
          status: period.active ? 'success' : 'skipped',
          detail: period.active ? period.periodName : `${period.periodName}（未开启）`,
        };
        if (!period.active) {
          state.statusTone = 'warning';
          state.statusMessage = '当前活动期次未开启，将在下一期自动继续';
          return;
        }

        // ② MYINFO: /team/my/info (two-dimensional: created + joined)
        steps[1] = { label: '② 核验我的队伍', status: 'running', detail: '读取中…' };
        ctx.ui.refreshPanel();
        const infoRes = await callKugouSafe('/team/my/info', { period_id: period.periodId }, uid);
        const infoParsed = parseBizResponse(infoRes);
        if (!infoParsed.bizOk) {
          steps[1] = {
            label: '② 核验我的队伍',
            status: 'failed',
            detail: infoParsed.errorMsg || '获取队伍状态失败',
          };
          state.statusTone = 'error';
          state.statusMessage = steps[1].detail;
          return;
        }
        let myInfo = normalizeTeamInfo(infoParsed.body);
        state.created = myInfo.created;
        state.joined = myInfo.joined;
        state.joinedChecked = myInfo.joinedChecked;
        state.lastSyncTime = formatClock();

        // Manual mode (auto switch OFF): ZERO pool traffic!
        if (!config.autoEnabled) {
          lastSnapshotAt = Date.now();
          steps[1] = {
            label: '② 核验我的队伍',
            status: 'success',
            detail: myInfo.joined
              ? `已入队 ${myInfo.joined.code}（${myInfo.joined.memberCount}/${period.totalMembers}）`
              : myInfo.created
                ? `已建队 ${myInfo.created.code}（待入他队）`
                : '暂未组队（可开启自动组队或手动加入）',
          };
          state.statusTone = 'info';
          state.statusMessage = `已同步「${period.periodName}」（纯端侧模式，零外部码池通信）`;
          logInfo(`手动查队完成 (${reason})`);
          return;
        }

        // Auto mode requires a valid HTTPS v2 pool URL
        const poolBase = normalizePoolUrl(config.poolUrl);
        if (!poolBase) {
          steps[1] = { label: '② 核验我的队伍', status: 'success', detail: '已读取双维度队伍状态' };
          if (steps[2]) steps[2] = { label: '③ 上报码池快照', status: 'failed', detail: '尚未配置 v2 码池地址' };
          state.statusTone = 'warning';
          state.statusMessage = '自动组队已打开，请在下方选择兼容池或填入自建 v2 Worker 地址';
          if (!silent) ctx.ui.toast('请先在下方配置 v2 码池地址');
          return;
        }

        // Auto-create own team if missing
        if (!myInfo.created) {
          steps[1] = { label: '② 核验我的队伍', status: 'running', detail: '自动创建我的队伍…' };
          ctx.ui.refreshPanel();
          const createRes = await callKugouSafe('/team/my', { period_id: period.periodId }, uid);
          const createParsed = parseBizResponse(createRes);
          if (!createParsed.bizOk) {
            logWarn(`自动建队未成功: ${createParsed.errorMsg || '继续尝试加入他队'}`);
          }
          const reInfoRes = await callKugouSafe('/team/my/info', { period_id: period.periodId }, uid);
          const reInfoParsed = parseBizResponse(reInfoRes);
          if (reInfoParsed.bizOk) {
            myInfo = normalizeTeamInfo(reInfoParsed.body);
            state.created = myInfo.created;
            state.joined = myInfo.joined;
            state.joinedChecked = myInfo.joinedChecked;
          }
        }
        steps[1] = {
          label: '② 核验我的队伍',
          status: 'success',
          detail: myInfo.created ? `自有队 ${myInfo.created.code}` : '已核验状态',
        };

        // ③ SNAPSHOT
        if (steps[2]) {
          steps[2] = { label: '③ 上报码池快照', status: 'running', detail: '同步中…' };
          ctx.ui.refreshPanel();
        }
        const snap = await sendSnapshot(period.periodId, uid, myInfo, false);
        lastSnapshotAt = Date.now();
        if (snap.status !== 'ok') {
          if (steps[2]) steps[2] = { label: '③ 上报码池快照', status: 'failed', detail: snap.msg };
          state.statusTone = 'warning';
          state.statusMessage = snap.msg;
          logWarn(`码池快照失败: ${snap.msg}`);
          return;
        }
        if (steps[2]) steps[2] = { label: '③ 上报码池快照', status: 'success', detail: '已同步双向名额' };

        if (snapshotOnly) {
          state.statusTone = 'success';
          state.statusMessage = '保活快照同步完成';
          return;
        }

        // ④ DECIDE: Already joined => terminal state for this period!
        if (myInfo.joined) {
          if (steps[3]) {
            steps[3] = {
              label: '④ 自动匹配并入队',
              status: 'already',
              detail: `已加入 ${myInfo.joined.code}（${myInfo.joined.memberCount}/${period.totalMembers}）`,
            };
          }
          state.statusTone = 'success';
          state.statusMessage = `本期已成功入队（${myInfo.joined.code}），将每 30 分钟自动保活`;
          logInfo(`已在队中 ${myInfo.joined.code}`);
          return;
        }

        // ⑤→⑦ ASSIGN / JOIN_KUGOU / RESULT (up to RETRY_MAX attempts)
        if (steps[3]) {
          steps[3] = { label: '④ 自动匹配并入队', status: 'running', detail: '向码池申领队友码…' };
          ctx.ui.refreshPanel();
        }
        const excludedCodes = new Set();
        let joinedOk = false;
        let lastFailReason = '';

        for (let attempt = 1; attempt <= RETRY_MAX; attempt += 1) {
          if (!poolAvailable()) {
            lastFailReason = '码池退避中，稍后自动重试';
            break;
          }
          const assignRes = await poolPost('/v2/join', {
            period_id: period.periodId,
            uid,
            token: poolTokens[uid] || '',
            exclude_codes: Array.from(excludedCodes).slice(0, 3),
          });
          if (!assignRes.ok) {
            if (assignRes.status === 401) {
              poolAuthDisabled[`${period.periodId}:${uid}`] = true;
              await ctx.storage.set(DISABLED_KEY, poolAuthDisabled);
              lastFailReason = '码池鉴权失败，本期已停用';
            } else if (assignRes.status === 429) {
              pool429Until = Date.now() + POOL_429_BACKOFF_MS;
              lastFailReason = '码池限速中，稍后自动重试';
            } else {
              markPoolDown();
              lastFailReason = assignRes.error || `码池暂不可用（HTTP ${assignRes.status || 0}）`;
            }
            break;
          }

          const d = assignRes.data || {};
          if (d.reason === 'already_joined') {
            joinedOk = true;
            break;
          }
          const targetCode = String(d.code || (d.team && d.team.team_code) || '').trim();
          const leaseId = String(d.lease_id || '').trim();
          if (d.reason === 'pool_empty' || !targetCode) {
            markPoolEmpty();
            lastFailReason = '码池暂无空位队伍，将按退避间隔自动继续等待';
            break;
          }

          clearPoolEmpty();
          if (steps[3]) {
            steps[3] = {
              label: '④ 自动匹配并入队',
              status: 'running',
              detail: `第 ${attempt}/${RETRY_MAX} 次尝试加入 ${targetCode}…`,
            };
            ctx.ui.refreshPanel();
          }

          const joinRes = await callKugouSafe('/team/join', { team_code: targetCode }, uid);
          const joinParsed = parseBizResponse(joinRes);

          if (joinParsed.bizOk) {
            if (leaseId) {
              await poolPost('/v2/join/result', {
                period_id: period.periodId,
                uid,
                token: poolTokens[uid] || '',
                lease_id: leaseId,
                result: 'success',
                error_kind: '',
              }).catch(() => {});
            }
            joinedOk = true;
            logInfo(`自动入队成功: ${targetCode}`);
            break;
          }

          const errInfo = classifyJoinError(joinParsed.body);
          lastFailReason = errInfo.errorMsg || `入队失败（错误码 ${errInfo.errorCode || '-'}）`;
          if (leaseId) {
            await poolPost('/v2/join/result', {
              period_id: period.periodId,
              uid,
              token: poolTokens[uid] || '',
              lease_id: leaseId,
              result: 'failed',
              error_kind: errInfo.kind,
            }).catch(() => {});
          }

          if (errInfo.kind === 'already_joined') {
            // Account or device already joined a team this period
            joinedOk = true;
            logWarn(`酷狗返回终态 (${errInfo.errorCode}): ${lastFailReason}`);
            break;
          }

          if (errInfo.kind === 'full' || errInfo.kind === 'invalid') {
            excludedCodes.add(targetCode);
          }
          if (attempt < RETRY_MAX) {
            await sleep(RETRY_DELAY_MS);
          }
        }

        // ⑧ VERIFY: re-query KuGou and confirm snapshot
        const verifyRes = await callKugouSafe('/team/my/info', { period_id: period.periodId }, uid);
        const verifyParsed = parseBizResponse(verifyRes);
        if (verifyParsed.bizOk) {
          myInfo = normalizeTeamInfo(verifyParsed.body);
          state.created = myInfo.created;
          state.joined = myInfo.joined;
          state.joinedChecked = myInfo.joinedChecked;
          state.lastSyncTime = formatClock();
          await sendSnapshot(period.periodId, uid, myInfo, true).catch(() => {});
        }

        if (myInfo.joined || joinedOk) {
          const codeLabel = (myInfo.joined && myInfo.joined.code) || '已入队';
          if (steps[3]) {
            steps[3] = {
              label: '④ 自动匹配并入队',
              status: 'success',
              detail: myInfo.joined
                ? `已加入 ${codeLabel}（${myInfo.joined.memberCount}/${period.totalMembers}）`
                : lastFailReason || '已确认入队状态',
            };
          }
          state.statusTone = 'success';
          state.statusMessage = myInfo.joined
            ? `自动组队成功！已加入队伍 ${myInfo.joined.code}`
            : lastFailReason || '已核验本期入队状态';
          if (!silent) {
            ctx.ui.haptic('success');
            ctx.ui.toast(state.statusMessage);
          }
        } else {
          if (steps[3]) {
            steps[3] = { label: '④ 自动匹配并入队', status: 'failed', detail: lastFailReason || '本轮未匹配到空位' };
          }
          state.statusTone = 'warning';
          state.statusMessage = lastFailReason || '本轮暂未匹配成功，将按心跳周期自动重试';
          if (!silent) ctx.ui.toast(state.statusMessage);
        }
      } finally {
        running = false;
        ctx.ui.refreshPanel();
      }
    }

    function enqueueFlow(reason, opts = {}) {
      runChain = runChain.then(() => executeFlow(reason, opts)).catch(() => {});
      return runChain;
    }

    async function manualCreateTeam() {
      const acc = ctx.kugou.getActiveAccount();
      if (!acc) {
        ctx.ui.toast('请先登录酷狗账号');
        return;
      }
      if (!state.period) {
        await enqueueFlow('pre_create', { force: true, silent: true });
      }
      if (!state.period || !state.period.active) {
        ctx.ui.toast('当前无进行中的组队期次');
        return;
      }
      running = true;
      ctx.ui.refreshPanel();
      try {
        const res = await callKugouSafe('/team/my', { period_id: state.period.periodId }, acc.userid);
        const parsed = parseBizResponse(res);
        if (!parsed.bizOk) {
          state.statusTone = 'error';
          state.statusMessage = parsed.errorMsg || '创建队伍失败';
          ctx.ui.toast(state.statusMessage);
          return;
        }
        ctx.ui.haptic('success');
        ctx.ui.toast('队伍已创建');
      } finally {
        running = false;
      }
      await enqueueFlow('after_create', { force: true, silent: true });
    }

    async function manualJoinCode(rawCode) {
      const code = String(rawCode || '').trim();
      if (!code) {
        ctx.ui.toast('请输入有效的队伍邀请码');
        return;
      }
      const acc = ctx.kugou.getActiveAccount();
      if (!acc) {
        ctx.ui.toast('请先登录酷狗账号');
        return;
      }
      running = true;
      ctx.ui.refreshPanel();
      try {
        const res = await callKugouSafe('/team/join', { team_code: code }, acc.userid);
        const parsed = parseBizResponse(res);
        if (!parsed.bizOk) {
          state.statusTone = 'error';
          state.statusMessage = parsed.errorMsg || `加入队伍失败（错误码 ${parsed.errorCode || '-'}）`;
          ctx.ui.toast(state.statusMessage);
          return;
        }
        ctx.ui.haptic('success');
        state.statusTone = 'success';
        state.statusMessage = `已手动加入队伍 ${code}`;
        ctx.ui.toast(state.statusMessage);
      } finally {
        running = false;
      }
      await enqueueFlow('after_manual_join', { force: true, silent: true });
    }

    // Periodic heartbeat engine (only runs full/snapshot automatically when autoEnabled === true)
    if (activeHeartbeatTimer) {
      clearInterval(activeHeartbeatTimer);
      activeHeartbeatTimer = null;
    }
    heartbeatTimer = setInterval(() => {
      if (!config.autoEnabled || running) return;
      if (!normalizePoolUrl(config.poolUrl)) return;
      const now = Date.now();
      if (state.periodState === 'inactive') {
        if (now - lastRunAt >= INACTIVE_PROBE_INTERVAL_MS) {
          void enqueueFlow('heartbeat_inactive', { silent: true });
        }
        return;
      }
      if (state.joined) {
        if (now - lastSnapshotAt >= JOINED_SNAPSHOT_INTERVAL_MS) {
          void enqueueFlow('heartbeat_joined', { snapshotOnly: true, silent: true });
        }
        return;
      }
      if (now >= poolEmptyBackoff.nextAttemptAt && now - lastFullAt >= FULLFLOW_INTERVAL_MS) {
        void enqueueFlow('heartbeat_retry', { silent: true });
      }
    }, HEARTBEAT_TICK_MS);
    activeHeartbeatTimer = heartbeatTimer;

    ctx.onAppLaunch(async () => {
      if (!config.autoEnabled || !normalizePoolUrl(config.poolUrl)) return;
      await sleep(1800);
      await enqueueFlow('app_launch', { force: true, silent: true });
    });

    ctx.onAuthLogin(async () => {
      if (!config.autoEnabled || !normalizePoolUrl(config.poolUrl)) return;
      await sleep(1200);
      await enqueueFlow('auth_login', { force: true, silent: true });
    });

    ctx.registerPanel({
      render() {
        const acc = ctx.kugou.getActiveAccount();
        if (!acc) {
          return {
            sections: [
              {
                blocks: [
                  {
                    type: 'notice',
                    tone: 'info',
                    title: '尚未登录账号',
                    text: '请先在「档案统计」登录酷狗账号，本扩展通过宿主安全代签访问 /team/* 接口。',
                  },
                ],
              },
            ],
          };
        }

        // Passively fetch KuGou team status when user opens panel (throttled every 45s)
        if (!running && Date.now() - lastPanelFetchAt > 45_000) {
          lastPanelFetchAt = Date.now();
          void enqueueFlow('panel_open', {
            force: true,
            silent: true,
            snapshotOnly: Boolean(config.autoEnabled && state.joined),
          });
        }

        const total = (state.period && state.period.totalMembers) || TARGET_MEMBERS;
        const poolBase = normalizePoolUrl(config.poolUrl);
        const heroValue = state.joined
          ? `${state.joined.memberCount}/${total}`
          : state.created
            ? `${state.created.memberCount}/${total}`
            : state.period
              ? '待组队'
              : '--';
        const heroBadge = config.autoEnabled
          ? poolBase
            ? state.joined
              ? '自动保活中'
              : '自动匹配中'
            : '待配码池'
          : '手动模式';

        const overviewBlocks = [
          {
            type: 'hero-stat',
            label: state.period ? state.period.periodName : '酷狗概念版 · 组队领 VIP',
            value: heroValue,
            unit: state.joined ? '已入队' : state.created ? '自有队' : '',
            sub: state.period && state.period.endTime
              ? `活动截止 ${state.period.endTime}${state.lastSyncTime ? ` · 更新于 ${state.lastSyncTime}` : ''}`
              : '开启自动组队并配置 v2 码池即可全自动建队、匹配与保活',
            badge: heroBadge,
          },
          {
            type: 'toggle',
            id: 'autoEnabled',
            label: '开启自动组队',
            sub: config.autoEnabled
              ? '已启用 ①→⑧ 自动状态机（启动/登录自动执行 + 定时保活）'
              : '默认关闭；关闭时与任何外部码池零通信，仅纯端侧查队与手动加入',
            value: Boolean(config.autoEnabled),
            action: 'toggle_auto',
          },
          {
            type: 'button-row',
            buttons: [
              {
                id: 'run-now',
                label: running ? '执行中…' : config.autoEnabled ? '立即执行自动组队' : '刷新当期状态',
                action: 'run_now',
                variant: 'primary',
                loading: running,
              },
              {
                id: 'create-team',
                label: state.created ? '已创建自有队' : '一键创建队伍',
                action: 'create_team',
                variant: 'secondary',
                disabled: running || Boolean(state.created),
              },
            ],
          },
        ];

        if (state.statusMessage) {
          overviewBlocks.push({
            type: 'notice',
            tone: state.statusTone,
            text: state.statusMessage,
          });
        }
        if (state.flowSteps.length) {
          overviewBlocks.push({ type: 'steps', items: state.flowSteps });
        }

        // Section 2: Two-dimensional team status (Created + Joined)
        const teamBlocks = [];
        if (state.created) {
          const memberNames = state.created.members.map((m) => m.nick || m.userid).filter(Boolean).join('、');
          teamBlocks.push({
            type: 'copy-code',
            label: `我创建的队伍（${state.created.memberCount}/${total} 人）`,
            code: state.created.code,
            hint: memberNames ? `队员：${memberNames}` : '点击右侧复制邀请码分享给好友',
          });
        }
        teamBlocks.push({
          type: 'kv-grid',
          columns: 2,
          items: [
            {
              label: '我创建的队伍',
              value: state.created ? `${state.created.memberCount}/${total} · ${state.created.code}` : '暂未创建',
              accent: Boolean(state.created),
            },
            {
              label: '我加入的队伍',
              value: state.joined ? `${state.joined.memberCount}/${total} · ${state.joined.code}` : '尚未入队',
              accent: Boolean(state.joined),
            },
          ],
        });

        const sections = [
          { title: '自动组队控制台', blocks: overviewBlocks },
          { title: '我的队伍（双维度）', blocks: teamBlocks },
          {
            title: '手动加入队伍',
            blocks: [
              {
                type: 'text-input',
                id: 'manual_code',
                label: '输入好友邀请码',
                placeholder: '粘贴酷狗队伍邀请码（纯端侧直连）',
                value: '',
                submitLabel: '加入',
                action: 'manual_join',
                hint: '无需外部码池，直接调用酷狗官方 /team/join 接口入队。',
              },
            ],
          },
          {
            title: 'v2 自动码池配置',
            blocks: [
              {
                type: 'text-input',
                id: 'pool_url',
                label: 'v2 组队码池 HTTPS 地址',
                placeholder: '默认留空，可填自建 Worker 或点下方快捷预设',
                value: config.poolUrl || '',
                submitLabel: '保存',
                action: 'save_pool_url',
                hint: '支持标准 /v2/snapshot、/v2/join、/v2/join/result 协议（含仓库自带 team-pool-worker 模板）。',
              },
              {
                type: 'badge-list',
                title: '快捷预设（按需自选）',
                items: [
                  {
                    label: '选用 EchoMusic 社区兼容池',
                    active: poolBase === COMMUNITY_V2_PRESET,
                    action: 'preset_pool',
                    payload: { url: COMMUNITY_V2_PRESET },
                  },
                  {
                    label: '清空地址（纯端侧）',
                    active: !poolBase,
                    action: 'preset_pool',
                    payload: { url: '' },
                  },
                ],
              },
            ],
          },
        ];

        return {
          subtitle: '完整 ①→⑧ 自动组队状态机（MIT 协议改编自 oneday5799/auto-team-vip）。',
          sections,
        };
      },

      async onAction(action, payload) {
        if (action === 'toggle_auto') {
          const next = Boolean(payload && payload.value);
          config = { ...config, autoEnabled: next };
          await ctx.storage.set(CONFIG_KEY, config);
          if (next) {
            if (!normalizePoolUrl(config.poolUrl)) {
              state.statusTone = 'warning';
              state.statusMessage = '已开启自动组队，请在下方选择兼容池或保存自建 Worker 地址后自动启动';
              ctx.ui.toast('请先在下方选择或填写 v2 码池地址');
              ctx.ui.refreshPanel();
            } else {
              await enqueueFlow('toggle_on', { force: true, silent: false });
            }
          } else {
            state.statusTone = 'info';
            state.statusMessage = '已关闭自动组队，停止所有码池通信';
            ctx.ui.refreshPanel();
          }
          return;
        }
        if (action === 'run_now') {
          await enqueueFlow('manual_trigger', { force: true, silent: false });
          return;
        }
        if (action === 'create_team') {
          await manualCreateTeam();
          return;
        }
        if (action === 'manual_join') {
          await manualJoinCode(payload && payload.value);
          return;
        }
        if (action === 'save_pool_url') {
          const raw = String((payload && payload.value) || '').trim();
          if (raw && !normalizePoolUrl(raw)) {
            ctx.ui.toast('码池地址必须以 https:// 开头');
            return;
          }
          config = { ...config, poolUrl: normalizePoolUrl(raw) };
          await ctx.storage.set(CONFIG_KEY, config);
          markPoolUp();
          clearPoolEmpty();
          ctx.ui.toast(config.poolUrl ? '已保存 v2 码池地址' : '已清空码池地址');
          if (config.autoEnabled && config.poolUrl) {
            await enqueueFlow('pool_saved', { force: true, silent: false });
          } else {
            ctx.ui.refreshPanel();
          }
          return;
        }
        if (action === 'preset_pool') {
          const url = normalizePoolUrl(payload && payload.url);
          config = { ...config, poolUrl: url };
          await ctx.storage.set(CONFIG_KEY, config);
          markPoolUp();
          clearPoolEmpty();
          ctx.ui.toast(url ? '已切换为社区兼容 v2 码池' : '已清空码池地址');
          if (config.autoEnabled && url) {
            await enqueueFlow('preset_selected', { force: true, silent: false });
          } else {
            ctx.ui.refreshPanel();
          }
        }
      },
    });
  },

  teardown() {
    if (activeHeartbeatTimer) {
      clearInterval(activeHeartbeatTimer);
      activeHeartbeatTimer = null;
    }
  },
});
