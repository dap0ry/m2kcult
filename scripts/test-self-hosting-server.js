// Pruebas de docker/server.js (el servidor del contenedor para Coolify). Sin base de datos ni red:
// solo rutas, redirecciones, lista blanca de estáticos y peticiones a api/ que fallan antes de tocar Postgres.
//   node scripts/test-self-hosting-server.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

delete process.env.POSTGRES_URL; // por si acaso: nada de lo que se prueba aquí debe llegar a la BD
const { createServer, normalizePath } = require('../docker/server.js');

const ROOT = path.join(__dirname, '..');

function request(port, { method = 'GET', path: p, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host: 'localhost', ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

(async () => {
  // normalizePath
  assert.strictEqual(normalizePath('/'), '/');
  assert.strictEqual(normalizePath('/index'), '/');
  assert.strictEqual(normalizePath('/index.html'), '/');
  assert.strictEqual(normalizePath('/index/'), '/');
  assert.strictEqual(normalizePath('/index.HTML'), '/');
  assert.strictEqual(normalizePath('/colecciones.html/'), '/colecciones');
  assert.strictEqual(normalizePath('//colecciones'), '/colecciones');
  assert.strictEqual(normalizePath('/a//b/'), '/a/b');
  assert.strictEqual(normalizePath('/api/login.js'), '/api/login');
  assert.strictEqual(normalizePath('/js/nav.js'), '/js/nav.js');
  assert.strictEqual(normalizePath('/colecciones%2Ehtml'), '/colecciones%2Ehtml');

  const server = createServer({ root: ROOT, canonicalHost: 'www.m2kcult.es' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const get = (p, opts = {}) => request(port, { path: p, ...opts });

  try {
    // Páginas: 200 y mismo contenido que el fichero (ETag = md5, como Vercel)
    for (const [url, file] of [
      ['/', 'index.html'],
      ['/colecciones', 'colecciones.html'],
      ['/contacto', 'contacto.html'],
      ['/cuenta', 'cuenta.html'],
      ['/login', 'login.html'],
      ['/register', 'register.html'],
      ['/restablecer-contrasena', 'restablecer-contrasena.html'],
      ['/product', 'product.html'],
      ['/product-black-snapback', 'product-black-snapback.html'],
      ['/product-godmusicera-black-hoodie', 'product-godmusicera-black-hoodie.html'],
      ['/css/style.css', 'css/style.css'],
      ['/js/nav.js', 'js/nav.js'],
      ['/assets/logos/logoNegro.png', 'assets/logos/logoNegro.png'],
    ]) {
      const r = await get(url);
      const expected = fs.readFileSync(path.join(ROOT, file));
      assert.strictEqual(r.status, 200, url);
      assert.ok(r.body.equals(expected), `contenido de ${url}`);
      assert.strictEqual(r.headers.etag, `"${crypto.createHash('md5').update(expected).digest('hex')}"`, url);
      assert.strictEqual(r.headers['cache-control'], 'public, max-age=0, must-revalidate', url);
      assert.strictEqual(r.headers['strict-transport-security'], 'max-age=63072000', url);
    }
    assert.strictEqual((await get('/')).headers['content-type'], 'text/html; charset=utf-8');
    assert.strictEqual((await get('/css/style.css')).headers['content-type'], 'text/css; charset=utf-8');
    assert.strictEqual((await get('/assets/images/WhatsApp%20Image%202026-06-24%20at%2018.43.48.jpeg')).status, 200);
    assert.strictEqual((await get('/c%6Flecciones')).status, 200);

    // 304 con If-None-Match
    const first = await get('/');
    assert.strictEqual((await get('/', { headers: { 'if-none-match': first.headers.etag } })).status, 304);

    // Redirecciones 308 (Location relativa + query), también con POST
    for (const [from, to] of [
      ['/index', '/'],
      ['/index.html', '/'],
      ['/index?x=1', '/?x=1'],
      ['/colecciones.html', '/colecciones'],
      ['/colecciones/', '/colecciones'],
      ['/colecciones.html/', '/colecciones'],
      ['/login.html?form=forgot', '/login?form=forgot'],
      ['//colecciones', '/colecciones'],
      ['/css/style.css/', '/css/style.css'],
      ['/api/login.js', '/api/login'],
      ['/api/account/', '/api/account'],
      ['/nope.html', '/nope'],
    ]) {
      const r = await get(from);
      assert.strictEqual(r.status, 308, from);
      assert.strictEqual(r.headers.location, to, from);
      assert.strictEqual(r.headers.refresh, `0;url=${to}`, from);
      assert.strictEqual(r.body.toString(), 'Redirecting...\n', from);
    }
    assert.strictEqual((await get('/colecciones.html', { method: 'POST' })).status, 308);

    // m2kcult.es → www (y http → https si Cloudflare dice que entró por http)
    let r = await get('/colecciones?x=1', { headers: { host: 'm2kcult.es' } });
    assert.strictEqual(r.status, 308);
    assert.strictEqual(r.headers.location, 'https://www.m2kcult.es/colecciones?x=1');
    r = await get('/cuenta', { headers: { host: 'www.m2kcult.es', 'cf-visitor': '{"scheme":"http"}' } });
    assert.strictEqual(r.headers.location, 'https://www.m2kcult.es/cuenta');
    assert.strictEqual((await get('/cuenta', { headers: { host: 'www.m2kcult.es', 'cf-visitor': '{"scheme":"https"}' } })).status, 200);

    // Nada fuera de la lista blanca
    for (const p of [
      '/package.json', '/package-lock.json', '/CLAUDE.md', '/vercel.json', '/Dockerfile', '/.dockerignore',
      '/db/schema.sql', '/scripts/create-code.js', '/docs/superpowers/plans/2026-07-15-account-backend.md',
      '/.gitattributes', '/.gitignore', '/.env', '/.env.local', '/.git/config', '/docker/server.js', '/server.js',
      '/node_modules/pg/package.json', '/api/_db', '/api/_session', '/api/nope', '/api', '/css', '/assets',
      '/assets/videos/C1198.MP4', '/colecciones%2Ehtml', '/Login', '/css/style', '/favicon.ico',
      '/_vercel/insights/script.js',
    ]) {
      const res = await get(p);
      assert.strictEqual(res.status, 404, p);
      assert.strictEqual(res.body.toString(), 'The page could not be found\n\nNOT_FOUND\n', p);
    }
    // Traversal y bytes raros → 400
    for (const p of [
      '/css/../CLAUDE.md', '/%2e%2e/package.json', '/css/%2e%2e/CLAUDE.md', '/css/..%2fCLAUDE.md',
      '/css/style.css%00', '/css%5c..%5cCLAUDE.md', '/%E0%A4%A', '/./index.html',
    ]) {
      assert.strictEqual((await get(p)).status, 400, p);
    }
    assert.strictEqual((await request(port, { path: 'http://evil/../../etc/passwd' })).status, 400);

    // Métodos en estáticos
    assert.strictEqual((await get('/colecciones', { method: 'POST' })).status, 405);
    assert.strictEqual((await get('/colecciones', { method: 'OPTIONS' })).status, 204);
    r = await get('/colecciones', { method: 'HEAD' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.length, 0);

    // api/: mismas respuestas que Vercel (ETag débil incluido) sin tocar la BD
    r = await get('/api/login');
    assert.strictEqual(r.status, 405);
    assert.strictEqual(r.body.toString(), '{"error":"Method not allowed"}');
    assert.strictEqual(r.headers['content-type'], 'application/json; charset=utf-8');
    assert.strictEqual(r.headers.etag, 'W/"1e-iziTnYcqoJggpt2KVA8fS/so0II"');
    const json = { 'content-type': 'application/json' };
    r = await get('/api/login', { method: 'POST', headers: json, body: '{}' });
    assert.strictEqual(r.status, 401);
    assert.strictEqual(r.headers.etag, 'W/"2c-Y8Qc0ERQ39tdyzymhiMvdPyxt9k"');
    r = await get('/api/login', { method: 'POST', headers: json, body: '{bad' });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.length, 0);
    r = await get('/api/login', { method: 'POST', headers: { 'content-type': 'garbage///' }, body: '{}' });
    assert.strictEqual(r.status, 500);
    assert.strictEqual(r.body.toString(), 'A server error has occurred\n\nFUNCTION_INVOCATION_FAILED\n');
    r = await get('/api/login', { method: 'POST', body: 'email=&password=', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.strictEqual(r.status, 401);
    r = await get('/api/register', { method: 'POST', headers: json, body: '{"name":"x","email":"no-es-email","password":"12345678"}' });
    assert.strictEqual(r.status, 400);
    assert.strictEqual(r.body.toString(), '{"error":"Datos inválidos."}');
    r = await get('/api/reset-password', { method: 'POST', headers: json, body: '{}' });
    assert.strictEqual(r.status, 400);
    r = await get('/api/forgot-password', { method: 'POST', headers: json, body: '{}' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.etag, 'W/"78-QeGQOMz2JSHsZylPh4OY3wdR1s0"');
    for (const p of ['/api/account', '/api/redeem-code', '/api/claim-discount']) {
      r = await get(p, { method: p === '/api/account' ? 'GET' : 'POST' });
      assert.strictEqual(r.status, 401, p);
      assert.strictEqual(r.body.toString(), '{"error":"No has iniciado sesión."}', p);
    }
    r = await get('/api/logout', { method: 'POST' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers['set-cookie'][0], 'm2k_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0');

    // Cuerpo máximo
    r = await get('/api/login', { method: 'POST', headers: json, body: `{"email":"${'a'.repeat(200 * 1024)}"}` });
    assert.strictEqual(r.status, 413);

    // Salud
    r = await get('/healthz');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.toString(), 'ok\n');

  } finally {
    server.close();
  }

  // Las funciones ven siempre Host = www.m2kcult.es y X-Forwarded-Proto = https (como en Vercel), aunque quien
  // llama mande otro Host: el enlace del correo de «olvidé mi contraseña» no se puede desviar a otro dominio.
  const os = require('os');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm2k-server-'));
  fs.mkdirSync(path.join(tmp, 'api'));
  fs.writeFileSync(path.join(tmp, 'index.html'), '<p>hola</p>');
  fs.writeFileSync(
    path.join(tmp, 'api', 'eco.js'),
    "module.exports = (req, res) => res.json({ host: req.headers.host, proto: req.headers['x-forwarded-proto'], query: req.query, cookies: req.cookies, body: req.body });"
  );
  const fake = createServer({ root: tmp, canonicalHost: 'www.m2kcult.es' });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  try {
    const r = await request(fake.address().port, {
      method: 'POST',
      path: '/api/eco?a=1&b=2',
      headers: { host: 'evil.example', 'x-forwarded-proto': 'http', cookie: 'm2k_session=abc; otra=x%20y', 'content-type': 'application/json' },
      body: '{"k":"v"}',
    });
    assert.deepStrictEqual(JSON.parse(r.body), {
      host: 'www.m2kcult.es',
      proto: 'https',
      query: { a: '1', b: '2' },
      cookies: { m2k_session: 'abc', otra: 'x y' },
      body: { k: 'v' },
    });
  } finally {
    fake.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log('OK: test-self-hosting-server');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
