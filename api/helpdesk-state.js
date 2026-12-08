const MAX_PAYLOAD_BYTES = 900000;
const WORKSPACE_SET_KEY = 'helpdesk:workspaces';

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function normalizeWorkspace(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(value)) return value;
  return 'default';
}

function stateKey(wsId) {
  return 'helpdesk:state:' + wsId;
}

async function redis(command) {
  const { KV_REST_API_URL, KV_REST_API_TOKEN } = process.env;
  if (!KV_REST_API_URL || !KV_REST_API_TOKEN) {
    const err = Error('Shared workspace storage is unavailable.');
    err.code = 'UNCONFIGURED';
    throw err;
  }
  const response = await fetch(KV_REST_API_URL, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + KV_REST_API_TOKEN,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload || payload.error) {
    throw Error('Shared workspace storage request failed.');
  }
  return payload.result;
}

function readQuery(req) {
  const url = new URL(req.url, 'http://localhost');
  return url.searchParams;
}

function sanitizeStateForStorage(state) {
  const copy = { ...state };
  if (copy.auth && typeof copy.auth === 'object') {
    copy.auth = {
      ...copy.auth,
      sessionId: '',
    };
  }
  return copy;
}

function isValidState(state) {
  return (
    state &&
    typeof state === 'object' &&
    !Array.isArray(state) &&
    state.schema === 1 &&
    Array.isArray(state.tickets) &&
    state.brand &&
    typeof state.brand === 'object' &&
    state.profile &&
    typeof state.profile === 'object'
  );
}

module.exports = async function handler(req, res) {
  const query = readQuery(req);
  const wsId = normalizeWorkspace(query.get('ws'));
  const key = stateKey(wsId);

  if (req.method === 'GET') {
    try {
      const raw = await redis(['GET', key]);
      if (!raw) {
        return sendJson(res, 200, { ok: true, empty: true, ws: wsId, rev: 0, state: null });
      }
      const record = JSON.parse(raw);
      const rev = Number(record && record.rev) || 1;
      const sinceRev = query.get('sinceRev');
      if (sinceRev !== null && sinceRev !== '' && Number(sinceRev) === rev) {
        return sendJson(res, 200, {
          ok: true,
          unchanged: true,
          ws: wsId,
          rev,
          updatedAt: record.updatedAt || null,
        });
      }
      return sendJson(res, 200, {
        ok: true,
        ws: wsId,
        rev,
        updatedAt: record.updatedAt || null,
        state: record.state || null,
      });
    } catch (error) {
      if (error && error.code === 'UNCONFIGURED') {
        return sendJson(res, 503, { error: error.message, unconfigured: true });
      }
      return sendJson(res, 500, { error: 'Could not load shared workspace state.' });
    }
  }

  if (req.method === 'POST') {
    let body;
    try {
      body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
    } catch {
      return sendJson(res, 400, { error: 'Invalid JSON request.' });
    }

    const incomingState = body && typeof body === 'object' ? body.state : null;
    if (!isValidState(incomingState)) {
      return sendJson(res, 400, { error: 'Invalid workspace state payload.' });
    }

    const cleanState = sanitizeStateForStorage(incomingState);
    const updatedAt = new Date().toISOString();

    try {
      const existingRaw = await redis(['GET', key]);
      let prevRev = 0;
      if (existingRaw) {
        try {
          const existing = JSON.parse(existingRaw);
          prevRev = Number(existing && existing.rev) || 0;
        } catch {
          prevRev = 0;
        }
      }

      const rev = prevRev + 1;
      const serialized = JSON.stringify({ rev, updatedAt, state: cleanState });
      if (Buffer.byteLength(serialized, 'utf8') > MAX_PAYLOAD_BYTES) {
        return sendJson(res, 413, {
          error: 'Workspace data exceeds the cloud sync size limit. Try removing large file attachments.',
        });
      }

      await redis(['SET', key, serialized]);
      await redis(['SADD', WORKSPACE_SET_KEY, wsId]);

      return sendJson(res, 200, { ok: true, ws: wsId, rev, updatedAt });
    } catch (error) {
      if (error && error.code === 'UNCONFIGURED') {
        return sendJson(res, 503, { error: error.message, unconfigured: true });
      }
      return sendJson(res, 500, { error: 'Could not save shared workspace state.' });
    }
  }

  return sendJson(res, 405, { error: 'Method not allowed.' });
};
