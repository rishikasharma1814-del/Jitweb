const WORKSPACE_SET_KEY = 'helpdesk:workspaces';

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function isValidEmail(email) {
  const value = String(email || '').trim();
  return value.length <= 160 && /^[^\s@,?&#<>]+@[^\s@,?&#<>]+\.[^\s@,?&#<>]+$/.test(value);
}

function normalizeWorkspace(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(value)) return value;
  return 'default';
}

function stateKey(wsId) {
  return 'helpdesk:state:' + wsId;
}

function todayNY() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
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

async function sendReminderEmail({ title, dueDate, type, note, org, deviceName, clientEmail, adminEmail, brandName }) {
  const apiKey = process.env.RESEND_API_KEY || '';
  const fromEmail = process.env.CONTACT_FROM_EMAIL || '';

  if (!apiKey || !fromEmail) {
    const err = Error('Email service is not configured.');
    err.code = 'EMAIL_UNCONFIGURED';
    throw err;
  }

  const senderName = String(brandName || 'IT Helpdesk').replace(/[<>]/g, '').trim() || 'IT Helpdesk';
  const subject = `Reminder: ${title} (Due ${dueDate})`;

  const textLines = [
    `${senderName} — Reminder`,
    '',
    `Title: ${title}`,
    type ? `Type: ${type}` : '',
    `Due date: ${dueDate}`,
    org ? `Client: ${org}` : '',
    deviceName ? `Device: ${deviceName}` : '',
    '',
    note ? note : 'No additional notes.',
  ].filter((line, idx, arr) => line !== '' || (idx > 0 && arr[idx - 1] !== ''));

  const html = `
    <div style="font-family:Segoe UI,Arial,sans-serif;max-width:560px;color:#111827;line-height:1.5;">
      <p style="font-size:12px;color:#6b7280;margin:0 0 6px;">${escapeHtml(senderName)}</p>
      <h2 style="margin:0 0 12px;font-size:20px;">${escapeHtml(title)}</h2>
      <table style="border-collapse:collapse;width:100%;margin:0 0 14px;font-size:14px;">
        ${type ? `<tr><td style="padding:4px 0;color:#6b7280;width:110px;">Type</td><td style="padding:4px 0;"><strong>${escapeHtml(type)}</strong></td></tr>` : ''}
        <tr><td style="padding:4px 0;color:#6b7280;width:110px;">Due date</td><td style="padding:4px 0;"><strong>${escapeHtml(dueDate)}</strong></td></tr>
        ${org ? `<tr><td style="padding:4px 0;color:#6b7280;">Client</td><td style="padding:4px 0;">${escapeHtml(org)}</td></tr>` : ''}
        ${deviceName ? `<tr><td style="padding:4px 0;color:#6b7280;">Device</td><td style="padding:4px 0;">${escapeHtml(deviceName)}</td></tr>` : ''}
      </table>
      <p style="padding:12px 14px;background:#f3f4f6;border-radius:8px;margin:0 0 14px;white-space:pre-line;">${escapeHtml(note || 'No additional notes.')}</p>
      <p style="font-size:12px;color:#6b7280;">This reminder was sent to the client and support admin.</p>
    </div>
  `.trim();

  const payload = {
    from: `${senderName} <${fromEmail}>`,
    to: [clientEmail],
    reply_to: adminEmail,
    subject,
    text: textLines.join('\n'),
    html,
  };

  if (adminEmail.toLowerCase() !== clientEmail.toLowerCase()) {
    payload.cc = [adminEmail];
  }

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000),
  });

  if (!response.ok) {
    const details = await response.text().catch(() => '');
    throw Error('Resend delivery failed' + (details ? ': ' + details.slice(0, 200) : '.'));
  }
}

function accountWorkspace(account) {
  return (account && account.company) || 'personal:' + (account && account.id);
}

function clientEmailForOrg(state, org) {
  const accounts = Array.isArray(state?.auth?.accounts) ? state.auth.accounts : [];
  const match = accounts.find((a) => accountWorkspace(a) === org);
  if (match && isValidEmail(match.email)) return match.email.trim();
  if (state?.profile && state.profile.company === org && isValidEmail(state.profile.email)) {
    return state.profile.email.trim();
  }
  return '';
}

async function markReminderEmailedInRedis(wsId, reminderId, todayStr) {
  if (!process.env.KV_REST_API_URL || !process.env.KV_REST_API_TOKEN || !reminderId) return;
  const key = stateKey(wsId);
  const raw = await redis(['GET', key]);
  if (!raw) return;
  const record = JSON.parse(raw);
  const reminders = record?.state?.reminders;
  if (!Array.isArray(reminders)) return;
  const target = reminders.find((r) => r && r.id === reminderId);
  if (!target) return;
  target.emailedAt = todayStr;
  const nextRecord = {
    rev: (Number(record.rev) || 0) + 1,
    updatedAt: new Date().toISOString(),
    state: record.state,
  };
  await redis(['SET', key, JSON.stringify(nextRecord)]);
}

async function handlePost(req, res) {
  let body;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body || {};
  } catch {
    return sendJson(res, 400, { error: 'Invalid JSON request.' });
  }

  const title = String(body.title || '').trim().slice(0, 140);
  const dueDate = String(body.dueDate || '').trim().slice(0, 20);
  const type = String(body.type || '').trim().slice(0, 40);
  const note = String(body.note || '').trim().slice(0, 2000);
  const org = String(body.org || '').trim().slice(0, 120);
  const deviceName = String(body.deviceName || '').trim().slice(0, 100);
  const brandName = String(body.brandName || 'IT Helpdesk').trim().slice(0, 100);
  const clientEmail = String(body.clientEmail || '').trim();
  const adminEmail = String(body.adminEmail || process.env.CONTACT_TO_EMAIL || '').trim();
  const wsId = normalizeWorkspace(body.ws);
  const reminderId = String(body.reminderId || '').trim();

  if (!title || !dueDate) {
    return sendJson(res, 400, { error: 'Reminder title and due date are required.' });
  }
  if (!isValidEmail(clientEmail) || !isValidEmail(adminEmail)) {
    return sendJson(res, 400, { error: 'Valid client and support admin email addresses are required.' });
  }

  try {
    await sendReminderEmail({
      title,
      dueDate,
      type,
      note,
      org,
      deviceName,
      clientEmail,
      adminEmail,
      brandName,
    });
    const emailedAt = todayNY();
    try {
      await markReminderEmailedInRedis(wsId, reminderId, emailedAt);
    } catch {
      // Non-fatal if storage update fails after email send.
    }
    return sendJson(res, 200, { ok: true, emailedAt, to: clientEmail, cc: adminEmail });
  } catch (error) {
    if (error && error.code === 'EMAIL_UNCONFIGURED') {
      return sendJson(res, 503, { error: error.message, unconfigured: true });
    }
    return sendJson(res, 502, { error: error.message || 'Could not send reminder email.' });
  }
}

async function handleCronGet(req, res) {
  const cronSecret = process.env.CRON_SECRET || '';
  if (cronSecret && req.headers.authorization !== 'Bearer ' + cronSecret) {
    return sendJson(res, 401, { error: 'Unauthorized.' });
  }

  const todayStr = todayNY();
  let workspaces = [];
  try {
    const members = await redis(['SMEMBERS', WORKSPACE_SET_KEY]);
    workspaces = Array.from(new Set(['default', ...(Array.isArray(members) ? members : [])]));
  } catch (error) {
    if (error && error.code === 'UNCONFIGURED') {
      return sendJson(res, 503, { error: error.message, unconfigured: true });
    }
    return sendJson(res, 500, { error: 'Could not read workspaces.' });
  }

  let sent = 0;
  let skipped = 0;
  const errors = [];

  for (const wsId of workspaces) {
    const key = stateKey(normalizeWorkspace(wsId));
    let raw;
    try {
      raw = await redis(['GET', key]);
    } catch (err) {
      errors.push({ wsId, error: err.message });
      continue;
    }
    if (!raw) continue;

    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      continue;
    }
    const state = record && record.state;
    if (!state || !Array.isArray(state.reminders)) continue;

    const adminEmail = isValidEmail(state.brand?.email)
      ? state.brand.email.trim()
      : (isValidEmail(process.env.CONTACT_TO_EMAIL) ? process.env.CONTACT_TO_EMAIL.trim() : '');
    const brandName = state.brand?.name || 'IT Helpdesk';
    const devices = Array.isArray(state.devices) ? state.devices : [];

    let changed = false;
    for (const r of state.reminders) {
      if (!r || r.status !== 'Open' || !r.dueDate || r.dueDate > todayStr || r.emailedAt) {
        continue;
      }
      const clientEmail = clientEmailForOrg(state, r.org);
      if (!isValidEmail(clientEmail) || !isValidEmail(adminEmail)) {
        skipped += 1;
        continue;
      }
      const device = r.device ? devices.find((d) => d && d.id === r.device && d.org === r.org) : null;
      try {
        await sendReminderEmail({
          title: r.title,
          dueDate: r.dueDate,
          type: r.type,
          note: r.note,
          org: r.org,
          deviceName: device ? device.name : '',
          clientEmail,
          adminEmail,
          brandName,
        });
        r.emailedAt = todayStr;
        const activity = Array.isArray(state.activity) ? state.activity : [];
        activity.unshift({
          type: 'reminders',
          text: 'Scheduled reminder emailed: ' + r.title,
          at: new Date().toISOString(),
          notify: state.adminNotificationPrefs?.reminders !== false,
        });
        state.activity = activity.slice(0, 50);
        changed = true;
        sent += 1;
      } catch (err) {
        if (err && err.code === 'EMAIL_UNCONFIGURED') {
          return sendJson(res, 503, { error: err.message, unconfigured: true, sent, skipped });
        }
        errors.push({ wsId, reminderId: r.id, error: err.message });
      }
    }

    if (changed) {
      const nextRecord = {
        rev: (Number(record.rev) || 0) + 1,
        updatedAt: new Date().toISOString(),
        state,
      };
      try {
        await redis(['SET', key, JSON.stringify(nextRecord)]);
      } catch (err) {
        errors.push({ wsId, error: 'Saved email timestamp failed: ' + err.message });
      }
    }
  }

  return sendJson(res, 200, {
    ok: true,
    date: todayStr,
    checkedWorkspaces: workspaces.length,
    sent,
    skipped,
    errors,
  });
}

module.exports = async function handler(req, res) {
  if (req.method === 'POST') return handlePost(req, res);
  if (req.method === 'GET') return handleCronGet(req, res);
  return sendJson(res, 405, { error: 'Method not allowed.' });
};
