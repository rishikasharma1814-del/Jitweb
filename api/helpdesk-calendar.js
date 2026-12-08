function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function parseGraphDate(entry) {
  if (!entry || typeof entry.dateTime !== 'string') return NaN;
  const zone = String(entry.timeZone || '').toUpperCase();
  const raw = zone === 'UTC' && !/[Z+-]\d{2}:?\d{2}$/.test(entry.dateTime)
    ? entry.dateTime + 'Z'
    : entry.dateTime;
  return Date.parse(raw);
}

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  const tenant = process.env.HELPDESK_OUTLOOK_TENANT || '';
  const clientId = process.env.HELPDESK_OUTLOOK_CLIENT || '';
  const clientSecret = process.env.HELPDESK_OUTLOOK_SECRET || '';
  const mailbox = process.env.HELPDESK_OUTLOOK_MAILBOX || '';

  if (!tenant || !clientId || !clientSecret || !mailbox) {
    return sendJson(res, 200, { source: 'unconfigured', busy: [] });
  }

  try {
    const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`;
    const tokenParams = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    });

    const tokenRes = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenParams.toString(),
      signal: AbortSignal.timeout(10000),
    });

    const tokenData = await tokenRes.json().catch(() => null);
    if (!tokenRes.ok || !tokenData || typeof tokenData.access_token !== 'string') {
      return sendJson(res, 502, { error: 'Outlook availability could not be loaded.' });
    }

    const now = Date.now();
    const startIso = new Date(now - 24 * 3600 * 1000).toISOString();
    const endIso = new Date(now + 62 * 24 * 3600 * 1000).toISOString();

    const graphUrl =
      `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mailbox)}/calendarView` +
      `?startDateTime=${encodeURIComponent(startIso)}` +
      `&endDateTime=${encodeURIComponent(endIso)}` +
      `&$select=start,end,showAs&$top=200`;

    const eventsRes = await fetch(graphUrl, {
      headers: {
        Authorization: 'Bearer ' + tokenData.access_token,
        Prefer: 'outlook.timezone="UTC"',
      },
      signal: AbortSignal.timeout(10000),
    });

    const eventsData = await eventsRes.json().catch(() => null);
    if (!eventsRes.ok || !eventsData || !Array.isArray(eventsData.value)) {
      return sendJson(res, 502, { error: 'Outlook availability could not be loaded.' });
    }

    const busy = [];
    for (const item of eventsData.value) {
      if (item && item.showAs === 'free') continue;
      const startMs = parseGraphDate(item && item.start);
      const endMs = parseGraphDate(item && item.end);
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && startMs < endMs) {
        busy.push([startMs, endMs]);
      }
    }

    return sendJson(res, 200, { source: 'outlook', busy });
  } catch {
    return sendJson(res, 502, { error: 'Outlook availability could not be loaded.' });
  }
};
