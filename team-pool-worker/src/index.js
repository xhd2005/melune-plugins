// Self-hostable Cloudflare Worker implementing the lightweight v2 snapshot/lease team pool API
// for `melune-team-vip` (MIT License). Supports Cloudflare KV (`TEAM_POOL_KV`) or zero-config memory fallback.

const MEMORY_STORE = new Map();
const ENTRY_TTL_MS = 15 * 60 * 1000;
const LEASE_TTL_MS = 45 * 1000;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json; charset=utf-8',
};

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS_HEADERS });
}

async function readPool(env, periodId) {
  const key = `period:${periodId}`;
  let list = [];
  if (env && env.TEAM_POOL_KV) {
    const raw = await env.TEAM_POOL_KV.get(key);
    list = raw ? JSON.parse(raw) : [];
  } else {
    list = MEMORY_STORE.get(key) || [];
  }
  const now = Date.now();
  return list.filter((t) => t && t.team_code && now - t.updatedAt < ENTRY_TTL_MS && t.member_count < t.max_member_count);
}

async function writePool(env, periodId, list) {
  const key = `period:${periodId}`;
  const trimmed = list.slice(0, 200);
  if (env && env.TEAM_POOL_KV) {
    await env.TEAM_POOL_KV.put(key, JSON.stringify(trimmed), { expirationTtl: 1800 });
  } else {
    MEMORY_STORE.set(key, trimmed);
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, '');

    if (request.method === 'GET' && pathname === '/v2/snapshot') {
      const periodId = String(url.searchParams.get('period_id') || 'default').trim();
      const teams = await readPool(env, periodId);
      return jsonResp({ ok: true, period_id: periodId, count: teams.length, teams });
    }

    if (request.method === 'POST' && pathname === '/v2/heartbeat') {
      const body = await request.json().catch(() => ({}));
      const periodId = String(body.period_id || '').trim();
      const teamCode = String(body.team_code || '').trim();
      if (!periodId || !teamCode) return jsonResp({ ok: false, error: 'Missing period_id or team_code' }, 400);

      const memberCount = Number(body.member_count || 1);
      const maxCount = Number(body.max_member_count || 3);
      const list = await readPool(env, periodId);
      const filtered = list.filter((t) => t.team_code !== teamCode);
      if (memberCount < maxCount) {
        filtered.unshift({
          team_code: teamCode,
          member_count: memberCount,
          max_member_count: maxCount,
          owner: String(body.userid || ''),
          updatedAt: Date.now(),
          leasedUntil: 0,
        });
      }
      await writePool(env, periodId, filtered);
      return jsonResp({ ok: true, activeCount: filtered.length });
    }

    if (request.method === 'POST' && pathname === '/v2/lease') {
      const body = await request.json().catch(() => ({}));
      const periodId = String(body.period_id || '').trim();
      const userid = String(body.userid || '').trim();
      if (!periodId) return jsonResp({ ok: false, error: 'Missing period_id' }, 400);

      const now = Date.now();
      const list = await readPool(env, periodId);
      const candidate = list.find((t) => t.owner !== userid && (!t.leasedUntil || t.leasedUntil < now));
      if (!candidate) {
        return jsonResp({ ok: true, team: null });
      }
      candidate.leasedUntil = now + LEASE_TTL_MS;
      await writePool(env, periodId, list);
      return jsonResp({ ok: true, team: { team_code: candidate.team_code, member_count: candidate.member_count } });
    }

    if (request.method === 'POST' && pathname === '/v2/join-result') {
      const body = await request.json().catch(() => ({}));
      const periodId = String(body.period_id || '').trim();
      const teamCode = String(body.team_code || '').trim();
      const ok = Boolean(body.ok);
      if (!periodId || !teamCode) return jsonResp({ ok: true });

      const list = await readPool(env, periodId);
      const target = list.find((t) => t.team_code === teamCode);
      if (target) {
        target.leasedUntil = 0;
        if (ok) target.member_count += 1;
        else target.member_count = target.max_member_count;
      }
      await writePool(
        env,
        periodId,
        list.filter((t) => t.member_count < t.max_member_count),
      );
      return jsonResp({ ok: true });
    }

    return jsonResp({ ok: true, service: 'melune-team-pool-worker', endpoints: ['/v2/snapshot', '/v2/heartbeat', '/v2/lease', '/v2/join-result'] });
  },
};
