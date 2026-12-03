import { mkdirSync, readFileSync, linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const storage = fileURLToPath(new URL('./.helpdesk-brands/', import.meta.url));
const slugPattern = /^[\p{L}\p{M}\p{N}]+(?:-[\p{L}\p{M}\p{N}]+)*$/u;

function reply(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function registerBranding(server) {
  server.middlewares.use(async (req, res, next) => {
    const url = new URL(req.url, 'http://localhost');
    if (/\/\.helpdesk-brands(?:\/|$)/.test(url.pathname)) {
      return reply(res, 403, { error: 'Forbidden.' });
    }
    if (/^\/product\/helpdesk\/[^/]+\/?$/.test(url.pathname)) {
      req.url = '/helpdesk.html' + url.search;
      return next();
    }
    if (url.pathname === '/helpdesk-calendar.php' && req.method === 'GET') {
      return reply(res, 200, { source: 'unconfigured', busy: [] });
    }
    if (url.pathname !== '/helpdesk-brand.php') return next();

    try {
      if (req.method === 'GET') {
        const slug = url.searchParams.get('slug') || '';
        if (!slugPattern.test(slug) || Buffer.byteLength(slug) > 220) {
          return reply(res, 400, { error: 'Invalid branding link.' });
        }
        const payload = readFileSync(join(storage, slug + '.txt'), 'utf8');
        return reply(res, 200, { payload });
      }
      if (req.method !== 'POST') return reply(res, 405, { error: 'Method not allowed.' });

      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 1402048) return reply(res, 413, { error: 'Branding details are too large.' });
        chunks.push(chunk);
      }
      const { name, payload } = JSON.parse(Buffer.concat(chunks).toString()) || {};
      if (typeof name !== 'string' || Buffer.byteLength(name) > 200 ||
          typeof payload !== 'string' || payload.length > 1400000 || !/^[A-Za-z0-9_-]+$/.test(payload)) {
        return reply(res, 400, { error: 'Invalid branding details.' });
      }
      const base = name.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'helpdesk';
      mkdirSync(storage, { recursive: true });
      const temporary = mkdtempSync(join(storage, 'brand-'));
      try {
        const source = join(temporary, 'payload');
        writeFileSync(source, payload);
        let slug = base;
        for (let suffix = 2; ; suffix++) {
          const target = join(storage, slug + '.txt');
          try {
            linkSync(source, target);
            return reply(res, 201, { slug });
          } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            if (readFileSync(target, 'utf8') === payload) return reply(res, 200, { slug });
            slug = base + '-' + suffix;
          }
        }
      } finally {
        rmSync(temporary, { recursive: true, force: true });
      }
    } catch (error) {
      if (error.code === 'ENOENT' && req.method === 'GET') {
        return reply(res, 404, { error: 'Branding link not found.' });
      }
      if (error instanceof SyntaxError) return reply(res, 400, { error: 'Invalid branding details.' });
      return reply(res, 503, { error: 'Branding storage is unavailable.' });
    }
  });
}

export default {
  server: { fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.helpdesk-brands/**'] } },
  plugins: [{
    name: 'helpdesk-branding',
    configureServer: registerBranding,
    configurePreviewServer: registerBranding
  }]
};
