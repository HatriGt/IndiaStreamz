// Reverse proxy for an addon that is blocked in some regions (e.g. India).
// Runs on a VPS outside the block; Stremio/Nuvio talk to this server and it
// forwards every request upstream, rewriting upstream URLs in responses so
// follow-up requests (catalog, meta, stream, configure) also come through here.
// No dependencies: Node 18+ only.
const http = require('http');
const { URL } = require('url');

const UPSTREAM = new URL(process.env.UPSTREAM || 'https://einthusan.asaddon.com');
const PORT = parseInt(process.env.PORT || '8080', 10);
const TIMEOUT_MS = parseInt(process.env.TIMEOUT_MS || '30000', 10);
const REWRITABLE = /json|javascript|html|text/i;

function publicOrigin(req) {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, '');
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return `${proto}://${host}`;
}

const server = http.createServer(async (req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }
  const target = new URL(req.url, UPSTREAM);
  const headers = { ...req.headers, host: UPSTREAM.host };
  delete headers['accept-encoding']; // plain bodies, so URLs can be rewritten
  delete headers.connection;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const hasBody = !['GET', 'HEAD'].includes(req.method);
    const upstream = await fetch(target, {
      method: req.method,
      headers,
      body: hasBody ? req : undefined,
      duplex: hasBody ? 'half' : undefined,
      redirect: 'manual',
      signal: controller.signal
    });

    const origin = publicOrigin(req);
    const outHeaders = {};
    upstream.headers.forEach((value, key) => {
      if (['content-length', 'content-encoding', 'transfer-encoding', 'connection'].includes(key)) return;
      outHeaders[key] = key === 'location' ? value.split(UPSTREAM.origin).join(origin) : value;
    });
    outHeaders['access-control-allow-origin'] = '*';

    const type = upstream.headers.get('content-type') || '';
    if (REWRITABLE.test(type)) {
      const body = (await upstream.text()).split(UPSTREAM.origin).join(origin);
      res.writeHead(upstream.status, outHeaders);
      return res.end(body);
    }
    res.writeHead(upstream.status, outHeaders);
    if (!upstream.body) return res.end();
    for await (const chunk of upstream.body) res.write(chunk);
    res.end();
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    }
    res.end(JSON.stringify({ error: 'Upstream unreachable', message: error.message }));
  } finally {
    clearTimeout(timer);
  }
});

server.listen(PORT, () => {
  console.log(`Proxying ${UPSTREAM.origin} on :${PORT}`);
});
