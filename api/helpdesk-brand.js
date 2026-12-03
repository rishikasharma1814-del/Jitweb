const slugPattern = /^[\p{L}\p{M}\p{N}]+(?:-[\p{L}\p{M}\p{N}]+)*$/u;
const keyFor = slug => 'helpdesk:brand:' + slug;

async function redis(command) {
  const { UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN } = process.env;
  if (!UPSTASH_REDIS_REST_URL || !UPSTASH_REDIS_REST_TOKEN) {
    throw Error('Branding storage is unavailable.');
  }
  const response = await fetch(UPSTASH_REDIS_REST_URL, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + UPSTASH_REDIS_REST_TOKEN,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
  });
  const { result, error } = await response.json();
  if (!response.ok || error) throw Error('Branding storage is unavailable.');
  return result;
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'GET') {
      const { slug } = req.query;
      if (typeof slug !== 'string' || Buffer.byteLength(slug) > 220 || !slugPattern.test(slug)) {
        return res.status(400).json({ error: 'Invalid branding link.' });
      }
      const payload = await redis(['GET', keyFor(slug)]);
      if (payload === null) return res.status(404).json({ error: 'Branding link not found.' });
      return res.status(200).json({ payload });
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return res.status(405).json({ error: 'Method not allowed.' });
    }
    const { name, payload } = req.body || {};
    if (typeof name !== 'string' || Buffer.byteLength(name) > 200
      || typeof payload !== 'string' || payload.length > 1400000 || !/^[A-Za-z0-9_-]+$/.test(payload)) {
      return res.status(400).json({ error: 'Invalid branding details.' });
    }
    const base = name.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'helpdesk';
    for (let suffix = 1; suffix <= 100; suffix++) {
      const slug = suffix === 1 ? base : base + '-' + suffix;
      const key = keyFor(slug);
      if (await redis(['SET', key, payload, 'NX']) === 'OK') return res.status(201).json({ slug });
      if (await redis(['GET', key]) === payload) return res.status(200).json({ slug });
    }
    return res.status(409).json({ error: 'Choose a more specific business name.' });
  } catch {
    return res.status(503).json({ error: 'Branding storage is unavailable.' });
  }
};
