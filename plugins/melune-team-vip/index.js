// melune-team-vip (melune-ext/v1)
// MIT License — Adapted & redesigned for melune-ext/v1 from oneday5799/EchoMusicPlugins/auto-team-vip.
// Default mode: 100% on-device direct KuGou /team/* APIs (zero external server).
// Optional mode: User-configured HTTPS v2 snapshot/lease pool URL (default OFF & blank).

module.exports = defineMelunePlugin({
  async setup(ctx) {
    const CONFIG_KEY = 'config.v1';

    let config = await ctx.storage.get(CONFIG_KEY, {
      poolEnabled: false,
      poolUrl: '',
    });

    let loading = false;
    let periodInfo = null;
    let myTeam = null;
    let statusMessage = '';
    let statusTone = 'info';

    function normalizeBaseUrl(raw) {
      const s = String(raw || '').trim().replace(/\/+$/, '');
      if (!s) return '';
      if (!/^https:\/\//i.test(s)) return '';
      return s;
    }

    function extractError(body, fallback) {
      if (!body || typeof body !== 'object') return fallback;
      const msg = body.error_msg || body.msg || body.errmsg || (body.data && body.data.msg);
      if (typeof msg === 'string' && msg.trim()) return msg.trim();
      const code = body.error_code ?? body.errcode ?? body.code;
      if (code !== undefined && code !== null && Number(code) !== 0 && Number(code) !== 200) {
        return `${fallback}（错误码 ${code}）`;
      }
      return fallback;
    }

    function isRespOk(res) {
      const body = (res && res.body) || {};
      const code = body.error_code ?? body.errcode ?? body.code;
      if (body.status === 0) return false;
      if (code !== undefined && code !== null && Number(code) !== 0 && Number(code) !== 200) return false;
      return body.status === 1 || Number(code) === 0 || Number(res && res.status) === 200;
    }

    function parsePeriod(body) {
      const data = (body && body.data) || body || {};
      const periodId = String(data.period_id ?? data.id ?? '').trim();
      if (!periodId) return null;
      return {
        periodId,
        title: String(data.period_name ?? data.title ?? `第 ${periodId} 期`).trim(),
        startTime: String(data.start_time ?? '').trim(),
        endTime: String(data.end_time ?? '').trim(),
        status: Number(data.status ?? 1),
      };
    }

    function parseMyTeam(body) {
      const data = (body && body.data) || {};
      const teamCode = String(data.team_code ?? data.code ?? '').trim();
      const members = Array.isArray(data.members)
        ? data.members
        : Array.isArray(data.member_list)
          ? data.member_list
          : [];
      const memberCount = Number(data.member_count ?? data.current_count ?? members.length ?? 0);
      const maxCount = Number(data.max_member_count ?? data.need_count ?? data.total_count ?? 3);
      if (!teamCode && memberCount <= 0) return null;
      return {
        teamCode,
        memberCount,
        maxCount: maxCount > 0 ? maxCount : 3,
        isFull: Boolean(data.is_full) || (maxCount > 0 && memberCount >= maxCount),
        rawStatus: String(data.status_text ?? '').trim(),
      };
    }

    async function refreshStatus(silent = false) {
      const acc = ctx.kugou.getActiveAccount();
      if (!acc) {
        statusTone = 'warning';
        statusMessage = '请先在「档案统计」登录酷狗账号';
        if (!silent) ctx.ui.toast(statusMessage);
        ctx.ui.refreshPanel();
        return;
      }
      loading = true;
      ctx.ui.refreshPanel();
      try {
        const pRes = await ctx.kugou.callRoute('/team/period/info', {}, { userid: acc.userid });
        if (!isRespOk(pRes)) {
          statusTone = 'error';
          statusMessage = extractError(pRes && pRes.body, '暂未查询到进行中的组队期次');
          periodInfo = null;
          myTeam = null;
          if (!silent) ctx.ui.toast(statusMessage);
          return;
        }
        periodInfo = parsePeriod(pRes.body);
        if (!periodInfo) {
          statusTone = 'warning';
          statusMessage = '当前暂无活跃的组队活动期次';
          myTeam = null;
          return;
        }

        const tRes = await ctx.kugou.callRoute(
          '/team/my/info',
          { period_id: periodInfo.periodId },
          { userid: acc.userid },
        );
        myTeam = isRespOk(tRes) ? parseMyTeam(tRes.body) : null;
        statusTone = 'success';
        statusMessage = myTeam
          ? `已同步「${periodInfo.title}」：队伍人数 ${myTeam.memberCount}/${myTeam.maxCount}`
          : `已同步「${periodInfo.title}」：当前未加入队伍，可创建或输入队伍码加入`;
        if (!silent) ctx.ui.toast(statusMessage);
      } catch (e) {
        statusTone = 'error';
        statusMessage = (e && e.message) || '查询组队活动状态失败';
        if (!silent) ctx.ui.toast(statusMessage);
      } finally {
        loading = false;
        ctx.ui.refreshPanel();
      }
    }

    async function createMyTeam() {
      const acc = ctx.kugou.getActiveAccount();
      if (!acc) {
        ctx.ui.toast('请先登录酷狗账号');
        return;
      }
      if (!periodInfo) {
        await refreshStatus(true);
      }
      if (!periodInfo) {
        ctx.ui.toast('未获取到当前活动期次，无法创建队伍');
        return;
      }
      loading = true;
      ctx.ui.refreshPanel();
      try {
        const res = await ctx.kugou.callRoute(
          '/team/my',
          { period_id: periodInfo.periodId },
          { userid: acc.userid },
        );
        if (!isRespOk(res)) {
          statusTone = 'error';
          statusMessage = extractError(res && res.body, '创建队伍失败');
          ctx.ui.toast(statusMessage);
          return;
        }
        const parsed = parseMyTeam(res.body);
        if (parsed) myTeam = parsed;
        statusTone = 'success';
        statusMessage = parsed && parsed.teamCode ? `队伍已创建，邀请码：${parsed.teamCode}` : '队伍已创建';
        ctx.ui.haptic('success');
        ctx.ui.toast(statusMessage);
        await refreshStatus(true);
      } catch (e) {
        statusTone = 'error';
        statusMessage = (e && e.message) || '创建队伍失败';
        ctx.ui.toast(statusMessage);
      } finally {
        loading = false;
        ctx.ui.refreshPanel();
      }
    }

    async function joinByCode(rawCode) {
      const code = String(rawCode || '').trim();
      if (!code) {
        ctx.ui.toast('请输入有效的队伍邀请码');
        return false;
      }
      const acc = ctx.kugou.getActiveAccount();
      if (!acc) {
        ctx.ui.toast('请先登录酷狗账号');
        return false;
      }
      loading = true;
      ctx.ui.refreshPanel();
      try {
        const res = await ctx.kugou.callRoute('/team/join', { team_code: code }, { userid: acc.userid });
        if (!isRespOk(res)) {
          statusTone = 'error';
          statusMessage = extractError(res && res.body, '加入队伍失败');
          ctx.ui.toast(statusMessage);
          return false;
        }
        statusTone = 'success';
        statusMessage = `已成功加入队伍 ${code}`;
        ctx.ui.haptic('success');
        ctx.ui.toast(statusMessage);
        await refreshStatus(true);
        return true;
      } catch (e) {
        statusTone = 'error';
        statusMessage = (e && e.message) || '加入队伍失败';
        ctx.ui.toast(statusMessage);
        return false;
      } finally {
        loading = false;
        ctx.ui.refreshPanel();
      }
    }

    async function publishToPool() {
      const base = normalizeBaseUrl(config.poolUrl);
      if (!config.poolEnabled || !base) {
        ctx.ui.toast('请先开启共享池模式并填写有效的 HTTPS 池地址');
        return;
      }
      const acc = ctx.kugou.getActiveAccount();
      if (!acc || !periodInfo || !myTeam || !myTeam.teamCode) {
        ctx.ui.toast('请先刷新并创建自己的队伍后再共享至组队池');
        return;
      }
      loading = true;
      ctx.ui.refreshPanel();
      try {
        const res = await ctx.http.postJson(`${base}/v2/heartbeat`, {
          period_id: periodInfo.periodId,
          team_code: myTeam.teamCode,
          member_count: myTeam.memberCount,
          max_member_count: myTeam.maxCount,
          userid: acc.userid,
        });
        if (res.status >= 200 && res.status < 300) {
          statusTone = 'success';
          statusMessage = `已将队伍 ${myTeam.teamCode} 同步至自选组队池`;
          ctx.ui.toast(statusMessage);
        } else {
          statusTone = 'error';
          statusMessage = `上报组队池失败（HTTP ${res.status}）`;
          ctx.ui.toast(statusMessage);
        }
      } catch (e) {
        statusTone = 'error';
        statusMessage = (e && e.message) || '连接自选组队池失败';
        ctx.ui.toast(statusMessage);
      } finally {
        loading = false;
        ctx.ui.refreshPanel();
      }
    }

    async function autoMatchFromPool() {
      const base = normalizeBaseUrl(config.poolUrl);
      if (!config.poolEnabled || !base) {
        ctx.ui.toast('请先开启共享池模式并填写有效的 HTTPS 池地址');
        return;
      }
      const acc = ctx.kugou.getActiveAccount();
      if (!acc) {
        ctx.ui.toast('请先登录酷狗账号');
        return;
      }
      if (!periodInfo) await refreshStatus(true);
      if (!periodInfo) {
        ctx.ui.toast('未获取到当前活动期次');
        return;
      }
      loading = true;
      ctx.ui.refreshPanel();
      try {
        const leaseRes = await ctx.http.postJson(`${base}/v2/lease`, {
          period_id: periodInfo.periodId,
          userid: acc.userid,
        });
        const leased = leaseRes.json && (leaseRes.json.team || leaseRes.json.data || leaseRes.json);
        const code = String((leased && leased.team_code) || '').trim();
        if (!code) {
          statusTone = 'warning';
          statusMessage = '组队池中暂无可加入的空位队伍，可先创建队伍并共享';
          ctx.ui.toast(statusMessage);
          return;
        }
        const ok = await joinByCode(code);
        await ctx.http
          .postJson(`${base}/v2/join-result`, {
            period_id: periodInfo.periodId,
            team_code: code,
            userid: acc.userid,
            ok,
          })
          .catch(() => {});
      } catch (e) {
        statusTone = 'error';
        statusMessage = (e && e.message) || '自动匹配组队池失败';
        ctx.ui.toast(statusMessage);
      } finally {
        loading = false;
        ctx.ui.refreshPanel();
      }
    }

    ctx.registerPanel({
      render() {
        const acc = ctx.kugou.getActiveAccount();
        const poolBase = normalizeBaseUrl(config.poolUrl);
        if (!acc) {
          return {
            sections: [
              {
                blocks: [
                  {
                    type: 'notice',
                    tone: 'info',
                    title: '请先登录账号',
                    text: '登录后即可端侧直连查询当期组队活动、创建队伍邀请码或加入好友队伍。',
                  },
                ],
              },
            ],
          };
        }

        const directBlocks = [
          {
            type: 'kv-grid',
            columns: 2,
            items: [
              { label: '当前期次', value: periodInfo ? periodInfo.title : '点击下方同步' },
              {
                label: '队伍人数',
                value: myTeam ? `${myTeam.memberCount} / ${myTeam.maxCount}` : '未加入',
                accent: Boolean(myTeam),
              },
            ],
          },
          {
            type: 'button-row',
            buttons: [
              {
                id: 'refresh-team',
                label: loading ? '同步中…' : '刷新活动状态',
                action: 'refresh',
                variant: 'secondary',
                loading,
              },
              {
                id: 'create-team',
                label: myTeam ? '查看/重建队伍' : '一键创建队伍',
                action: 'create',
                variant: 'primary',
                disabled: loading,
              },
            ],
          },
        ];

        if (myTeam && myTeam.teamCode) {
          directBlocks.push({
            type: 'copy-code',
            label: '我的队伍邀请码（发给好友即可入队）',
            code: myTeam.teamCode,
            hint: myTeam.isFull ? '队伍已满员' : `还差 ${Math.max(0, myTeam.maxCount - myTeam.memberCount)} 人满员`,
          });
        }

        directBlocks.push({
          type: 'text-input',
          id: 'manualCode',
          label: '输入好友队伍码直接加入',
          placeholder: '粘贴 team_code…',
          value: '',
          submitLabel: '加入',
          action: 'join_manual',
          hint: '纯端侧直连酷狗官方 /team/join 接口，无需任何中转服务器。',
        });

        if (statusMessage) {
          directBlocks.push({ type: 'notice', tone: statusTone, text: statusMessage });
        }

        const poolBlocks = [
          {
            type: 'toggle',
            id: 'poolEnabled',
            label: '启用自定义 v2 共享组队池（可选）',
            sub: '默认关闭；可填入自建 Cloudflare Worker 地址开启自动匹配',
            value: Boolean(config.poolEnabled),
            action: 'toggle_pool',
          },
        ];

        if (config.poolEnabled) {
          poolBlocks.push({
            type: 'text-input',
            id: 'poolUrl',
            label: 'v2 组队池 HTTPS 地址',
            placeholder: 'https://your-pool-worker.workers.dev',
            value: config.poolUrl || '',
            submitLabel: '保存',
            action: 'save_pool_url',
            hint: '仅接受 HTTPS 地址；可在 melune-plugins 仓库的 team-pool-worker 目录一键自建。',
          });
          if (poolBase) {
            poolBlocks.push({
              type: 'button-row',
              buttons: [
                {
                  id: 'pool-match',
                  label: '从池中自动入队',
                  action: 'pool_match',
                  variant: 'primary',
                  disabled: loading,
                },
                {
                  id: 'pool-publish',
                  label: '共享我的队伍',
                  action: 'pool_publish',
                  variant: 'secondary',
                  disabled: loading || !myTeam || !myTeam.teamCode,
                },
              ],
            });
          }
        }

        return {
          subtitle: '默认纯端侧直连，零外部服务器依赖；致谢 oneday5799/auto-team-vip (MIT)。',
          sections: [
            { title: '端侧直连组队', blocks: directBlocks },
            { title: '共享组队池（可选扩展）', blocks: poolBlocks },
          ],
        };
      },

      async onAction(action, payload) {
        if (action === 'refresh') {
          await refreshStatus(false);
        } else if (action === 'create') {
          await createMyTeam();
        } else if (action === 'join_manual') {
          await joinByCode(payload && payload.value);
        } else if (action === 'toggle_pool') {
          config = { ...config, poolEnabled: !config.poolEnabled };
          await ctx.storage.set(CONFIG_KEY, config);
        } else if (action === 'save_pool_url') {
          const raw = String((payload && payload.value) || '').trim();
          if (raw && !normalizeBaseUrl(raw)) {
            ctx.ui.toast('组队池地址必须以 https:// 开头');
            return;
          }
          config = { ...config, poolUrl: normalizeBaseUrl(raw) };
          await ctx.storage.set(CONFIG_KEY, config);
          ctx.ui.toast(config.poolUrl ? '已保存 HTTPS 组队池地址' : '已清空组队池地址');
        } else if (action === 'pool_match') {
          await autoMatchFromPool();
        } else if (action === 'pool_publish') {
          await publishToPool();
        }
      },
    });
  },
});
