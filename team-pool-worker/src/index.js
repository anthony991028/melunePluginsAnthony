// Self-hostable Cloudflare Worker implementing the standard v2 snapshot/lease team pool API
// for `melune-team-vip` v1.1.0+ (MIT License).
// Endpoints:
//   POST /v2/snapshot      — report user's two-dimensional (created + joined) snapshot & issue token
//   POST /v2/join          — lease an available team code (respects exclude_codes & lease TTL)
//   POST /v2/join/result   — report join outcome ('success' | 'failed' + error_kind)
//   GET  /v2/snapshot      — lightweight health / pool count inspection

const MEMORY_STORE = new Map();
const ENTRY_TTL_MS = 35 * 60 * 1000;
const LEASE_TTL_MS = 120 * 1000;
const INVALID_COOLDOWN_MS = 24 * 3600 * 1000;
const TARGET_MEMBERS = 3;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Plugin-Version',
  'Content-Type': 'application/json; charset=utf-8',
};

function jsonResp(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: CORS_HEADERS });
}

function randomToken() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function readState(env, periodId) {
  const key = `v2:period:${periodId}`;
  let data = null;
  if (env && env.TEAM_POOL_KV) {
    const raw = await env.TEAM_POOL_KV.get(key);
    data = raw ? JSON.parse(raw) : null;
  } else {
    data = MEMORY_STORE.get(key) || null;
  }
  const now = Date.now();
  const state = data && typeof data === 'object' ? data : { teams: {}, users: {}, leases: {} };
  // Prune expired teams & leases
  for (const [code, t] of Object.entries(state.teams)) {
    if (!t || now - t.updatedAt > ENTRY_TTL_MS || (t.cooldownUntil && t.cooldownUntil < now && t.invalid)) {
      delete state.teams[code];
    }
  }
  for (const [lid, l] of Object.entries(state.leases)) {
    if (!l || l.expiresAt < now) delete state.leases[lid];
  }
  return state;
}

async function writeState(env, periodId, state) {
  const key = `v2:period:${periodId}`;
  if (env && env.TEAM_POOL_KV) {
    await env.TEAM_POOL_KV.put(key, JSON.stringify(state), { expirationTtl: 3600 });
  } else {
    MEMORY_STORE.set(key, state);
  }
}

function countActiveLeases(state, code, now) {
  let n = 0;
  for (const l of Object.values(state.leases)) {
    if (l && l.code === code && l.expiresAt > now && l.status === 'pending') n += 1;
  }
  return n;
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
      const state = await readState(env, periodId);
      const openTeams = Object.values(state.teams).filter((t) => !t.invalid && t.memberCount < TARGET_MEMBERS);
      return jsonResp({ ok: true, period_id: periodId, open_teams: openTeams.length });
    }

    if (request.method === 'POST' && pathname === '/v2/snapshot') {
      const body = await request.json().catch(() => ({}));
      const periodId = String(body.period_id || '').trim();
      const uid = String(body.uid || '').trim();
      if (!periodId || !uid) return jsonResp({ ok: false, error: 'missing_params' }, 400);

      const now = Date.now();
      const state = await readState(env, periodId);
      let user = state.users[uid];
      if (!user) {
        user = { token: randomToken(), lastJoinedCode: '' };
        state.users[uid] = user;
      } else if (body.token && body.token !== user.token) {
        return jsonResp({ ok: false, error: 'unauthorized' }, 401);
      }

      if (body.created && body.created.code) {
        const code = String(body.created.code).trim();
        const mc = Math.max(1, Math.min(TARGET_MEMBERS, Number(body.created.member_count || 1)));
        state.teams[code] = {
          code,
          owner: uid,
          memberCount: mc,
          updatedAt: now,
          invalid: false,
          cooldownUntil: 0,
        };
      }

      if (body.joined && body.joined.code) {
        const jCode = String(body.joined.code).trim();
        user.lastJoinedCode = jCode;
        if (state.teams[jCode]) {
          state.teams[jCode].memberCount = Math.max(
            state.teams[jCode].memberCount,
            Math.min(TARGET_MEMBERS, Number(body.joined.member_count || 2)),
          );
          state.teams[jCode].updatedAt = now;
        }
      } else if (body.joined_checked === true) {
        user.lastJoinedCode = '';
      }

      await writeState(env, periodId, state);
      return jsonResp({ ok: true, token: user.token });
    }

    if (request.method === 'POST' && pathname === '/v2/join') {
      const body = await request.json().catch(() => ({}));
      const periodId = String(body.period_id || '').trim();
      const uid = String(body.uid || '').trim();
      if (!periodId || !uid) return jsonResp({ ok: false, error: 'missing_params' }, 400);

      const now = Date.now();
      const state = await readState(env, periodId);
      const user = state.users[uid];
      if (user && body.token && body.token !== user.token) {
        return jsonResp({ ok: false, error: 'unauthorized' }, 401);
      }
      if (user && user.lastJoinedCode) {
        return jsonResp({ ok: true, reason: 'already_joined', code: user.lastJoinedCode });
      }

      const exclude = new Set(Array.isArray(body.exclude_codes) ? body.exclude_codes.map(String) : []);
      const candidates = Object.values(state.teams)
        .filter((t) => {
          if (!t || t.invalid || t.owner === uid || exclude.has(t.code)) return false;
          if (t.cooldownUntil && t.cooldownUntil > now) return false;
          const projected = t.memberCount + countActiveLeases(state, t.code, now);
          return projected < TARGET_MEMBERS;
        })
        .sort((a, b) => b.memberCount - a.memberCount || b.updatedAt - a.updatedAt);

      const picked = candidates[0];
      if (!picked) {
        return jsonResp({ ok: true, reason: 'pool_empty', code: '' });
      }

      const leaseId = randomToken();
      state.leases[leaseId] = {
        leaseId,
        uid,
        code: picked.code,
        status: 'pending',
        expiresAt: now + LEASE_TTL_MS,
      };
      await writeState(env, periodId, state);
      return jsonResp({ ok: true, lease_id: leaseId, code: picked.code });
    }

    if (request.method === 'POST' && pathname === '/v2/join/result') {
      const body = await request.json().catch(() => ({}));
      const periodId = String(body.period_id || '').trim();
      const leaseId = String(body.lease_id || '').trim();
      if (!periodId || !leaseId) return jsonResp({ ok: true });

      const now = Date.now();
      const state = await readState(env, periodId);
      const lease = state.leases[leaseId];
      if (!lease) return jsonResp({ ok: false, error: 'lease_not_found' }, 404);

      const team = state.teams[lease.code];
      if (body.result === 'success') {
        if (team) team.memberCount = Math.min(TARGET_MEMBERS, team.memberCount + 1);
        if (state.users[lease.uid]) state.users[lease.uid].lastJoinedCode = lease.code;
      } else if (team) {
        if (body.error_kind === 'full') team.memberCount = TARGET_MEMBERS;
        if (body.error_kind === 'invalid') {
          team.invalid = true;
          team.cooldownUntil = now + INVALID_COOLDOWN_MS;
        }
      }
      delete state.leases[leaseId];
      await writeState(env, periodId, state);
      return jsonResp({ ok: true });
    }

    return jsonResp({
      ok: true,
      service: 'melune-team-pool-worker',
      protocol: 'v2',
      endpoints: ['/v2/snapshot', '/v2/join', '/v2/join/result'],
    });
  },
};
