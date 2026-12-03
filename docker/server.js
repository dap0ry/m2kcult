'use strict';
// Servidor de M2KCULT para el servidor de casa (Coolify). En Vercel este archivo no se usa.
//
// Hace lo mismo que Vercel con este repo, sin dependencias (solo node:*):
//   - Sirve los estáticos con cleanUrls + trailingSlash: false (vercel.json): /pagina.html, /pagina/ e /index → 308.
//   - Ejecuta las funciones de api/*.js con la firma (req, res) de Vercel: req.body/query/cookies,
//     res.status/json/send/redirect, mismo ETag débil, 400 vacío con JSON roto y 500 FUNCTION_INVOCATION_FAILED.
//   - Mismas cabeceras (Cache-Control, HSTS, CORS en estáticos, ETag md5) y mismos textos de 404/308.
//   - m2kcult.es → https://www.m2kcult.es (308), como el dominio en Vercel.
//
// Seguridad: solo se sirve una lista blanca construida al arrancar (los *.html de la raíz y css/, js/, assets/,
// sin ficheros ocultos ni enlaces simbólicos). La ruta pedida nunca se convierte en una ruta de disco, así que
// no hay path traversal posible, y package.json, api/*.js, db/, scripts/, docs/, CLAUDE.md o .env* no salen nunca.
// Cuerpo máximo de 100 KiB en api/ (Vercel admite 4,5 MB; los formularios de la web ocupan < 1 KB).

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const querystring = require('node:querystring');

const MAX_BODY_BYTES = 100 * 1024;
const STATIC_DIRS = ['css', 'js', 'assets'];
// Vídeos de assets/: en git son punteros de Git LFS (134 bytes, no son vídeos) y la web usa Cloudinary.
const STATIC_EXCLUDE = new Set(['/assets/videos']);

const TEXT_404 = 'The page could not be found\n\nNOT_FOUND\n';
const TEXT_400 = 'Bad request\n\nBAD_REQUEST\n';
const TEXT_413 = 'Request Entity Too Large\n\nFUNCTION_PAYLOAD_TOO_LARGE\n';
const TEXT_500 = 'A server error has occurred\n\nFUNCTION_INVOCATION_FAILED\n';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

// ── Cabeceras comunes ──
// Las dos primeras las pone Vercel en todas las respuestas. Las otras tres son extra (no cambian lo que se ve).
function setBaseHeaders(res) {
  res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
  res.setHeader('Strict-Transport-Security', 'max-age=63072000');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
}

function sendText(req, res, status, text, extraHeaders = {}) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.setHeader('Content-Length', Buffer.byteLength(text));
  res.end(req.method === 'HEAD' ? undefined : text);
}

function redirect(req, res, location) {
  // Igual que Vercel: 308 (conserva método y cuerpo), Location relativa o absoluta tal cual y cabecera Refresh.
  res.statusCode = 308;
  res.setHeader('Content-Type', 'text/plain');
  res.setHeader('Location', location);
  res.setHeader('Refresh', `0;url=${location}`);
  const body = 'Redirecting...\n';
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(req.method === 'HEAD' ? undefined : body);
}

// ── URLs limpias (cleanUrls: true, trailingSlash: false) ──
// Se trabaja sobre la ruta SIN decodificar, como Vercel: /colecciones%2Ehtml no redirige (y luego da 404).
function normalizePath(rawPath) {
  let p = rawPath;
  for (let i = 0; i < 5; i++) {
    const before = p;
    p = p.replace(/\/{2,}/g, '/');
    if (p.length > 1) p = p.replace(/\/+$/, '');
    if (/\.html$/i.test(p)) p = p.slice(0, -5);
    if (/(^|\/)index$/.test(p)) p = p.slice(0, -5);
    if (p.startsWith('/api/') && p.endsWith('.js')) p = p.slice(0, -3);
    if (p === '') p = '/';
    if (p === before) break;
  }
  return p;
}

// ── Lista blanca de estáticos ──
function weakEtag(buf) {
  // Mismo formato que el paquete «etag» que usa @vercel/node para res.send/res.json.
  if (buf.length === 0) return 'W/"0-2jmj7l5rSw0yVb/vlWAYkK/YBwk"';
  const hash = crypto.createHash('sha1').update(buf).digest('base64').substring(0, 27);
  return `W/"${buf.length.toString(16)}-${hash}"`;
}

function buildStaticMap(root) {
  const map = new Map();
  const add = (urlPath, absPath) => {
    const stat = fs.statSync(absPath);
    const ext = path.extname(absPath).toLowerCase();
    const etag = `"${crypto.createHash('md5').update(fs.readFileSync(absPath)).digest('hex')}"`; // como Vercel
    const name = path.basename(absPath);
    map.set(urlPath, {
      absPath,
      size: stat.size,
      etag,
      mtime: new Date(Math.floor(stat.mtimeMs / 1000) * 1000),
      type: MIME[ext] || 'application/octet-stream',
      disposition: ext === '.html' ? 'inline' : /^[\w .()-]+$/.test(name) ? `inline; filename="${name}"` : 'inline',
    });
  };
  const walk = (absDir, urlPrefix) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue; // nada de ficheros ocultos (.env, .DS_Store, .gitattributes…)
      const urlPath = `${urlPrefix}/${ent.name}`;
      if (STATIC_EXCLUDE.has(urlPath)) continue;
      const absPath = path.join(absDir, ent.name);
      if (ent.isDirectory()) walk(absPath, urlPath);
      else if (ent.isFile()) add(urlPath, absPath); // los enlaces simbólicos no son isFile() → fuera
    }
  };
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (ent.isFile() && !ent.name.startsWith('.') && ent.name.endsWith('.html')) add(`/${ent.name}`, path.join(root, ent.name));
  }
  for (const dir of STATIC_DIRS) walk(path.join(root, dir), `/${dir}`);
  return map;
}

function serveStatic(req, res, file) {
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.setHeader('Allow', 'GET, HEAD, OPTIONS');
    res.end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.statusCode = 405;
    res.setHeader('Allow', 'GET, HEAD, OPTIONS');
    res.setHeader('Content-Length', 0);
    res.end();
    return;
  }
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Disposition', file.disposition);
  res.setHeader('Content-Type', file.type);
  res.setHeader('ETag', file.etag);
  res.setHeader('Last-Modified', file.mtime.toUTCString());

  const inm = req.headers['if-none-match'];
  const ims = req.headers['if-modified-since'];
  const notModified = inm
    ? inm.split(',').some((t) => t.trim().replace(/^W\//, '') === file.etag || t.trim() === '*')
    : ims && !Number.isNaN(Date.parse(ims)) && file.mtime.getTime() <= Date.parse(ims);
  if (notModified) {
    res.statusCode = 304;
    res.removeHeader('Content-Type');
    res.removeHeader('Content-Disposition');
    res.end();
    return;
  }

  res.statusCode = 200;
  res.setHeader('Content-Length', file.size);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(file.absPath);
  stream.on('error', (err) => {
    console.error('Error leyendo', file.absPath, err.message);
    res.destroy(err);
  });
  stream.pipe(res);
}

// ── Funciones de api/ con los «helpers» de @vercel/node ──
class ApiError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}
class PayloadTooLargeError extends Error {}

const MEDIA_TYPE_RE = /^[!#$%&'*+.^_`|~0-9a-z-]+\/[!#$%&'*+.^_`|~0-9a-z-]+$/;
function parseMediaType(header) {
  const i = header.indexOf(';');
  const type = (i === -1 ? header : header.slice(0, i)).trim().toLowerCase();
  // El paquete content-type lanza TypeError con un tipo mal formado; en Vercel eso acaba en 500.
  if (!MEDIA_TYPE_RE.test(type)) throw new TypeError('invalid media type');
  return type;
}

function parseBody(raw, contentType) {
  if (!contentType) return undefined;
  const type = parseMediaType(contentType);
  if (type === 'application/json') {
    const str = raw.toString();
    if (!str) return {};
    try {
      return JSON.parse(str);
    } catch {
      throw new ApiError(400, 'Invalid JSON');
    }
  }
  if (type === 'application/octet-stream') return raw;
  if (type === 'application/x-www-form-urlencoded') return querystring.parse(raw.toString());
  if (type === 'text/plain') return raw.toString();
  return undefined;
}

function parseCookies(header) {
  const out = Object.create(null);
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    let val = part.slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
    if (key && !(key in out)) {
      try {
        out[key] = decodeURIComponent(val);
      } catch {
        out[key] = val;
      }
    }
  }
  return out;
}

function setLazyProp(obj, prop, getter) {
  const define = (value) => Object.defineProperty(obj, prop, { configurable: true, enumerable: true, writable: true, value });
  Object.defineProperty(obj, prop, {
    configurable: true,
    enumerable: true,
    get() {
      const value = getter();
      define(value);
      return value;
    },
    set(value) {
      define(value);
    },
  });
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (declared > limit) {
      reject(new PayloadTooLargeError());
      return;
    }
    const chunks = [];
    let size = 0;
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        req.off('data', onData);
        req.pause();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(req, res, body) {
  let chunk = body;
  if (typeof chunk === 'string') {
    if (!res.getHeader('content-type')) res.setHeader('content-type', 'text/html');
  } else if (chunk === null || chunk === undefined) {
    chunk = '';
  } else if (Buffer.isBuffer(chunk)) {
    if (!res.getHeader('content-type')) res.setHeader('content-type', 'application/octet-stream');
  } else if (typeof chunk === 'object' || typeof chunk === 'number' || typeof chunk === 'boolean') {
    return json(req, res, chunk);
  }
  if (typeof chunk === 'string') {
    const type = res.getHeader('content-type');
    if (typeof type === 'string' && !/;\s*charset=/i.test(type)) res.setHeader('content-type', `${type}; charset=utf-8`);
    chunk = Buffer.from(chunk, 'utf8');
  }
  res.setHeader('content-length', chunk.length);
  res.setHeader('etag', weakEtag(chunk));
  if (res.statusCode === 204 || res.statusCode === 304) {
    res.removeHeader('content-type');
    res.removeHeader('content-length');
    res.removeHeader('transfer-encoding');
    chunk = Buffer.alloc(0);
  }
  if (req.method === 'HEAD') res.end();
  else res.end(chunk);
  return res;
}

function json(req, res, value) {
  const body = JSON.stringify(value);
  if (!res.getHeader('content-type')) res.setHeader('content-type', 'application/json; charset=utf-8');
  return send(req, res, body);
}

function addVercelHelpers(req, res, rawBody, search) {
  setLazyProp(req, 'cookies', () => parseCookies(req.headers.cookie));
  setLazyProp(req, 'query', () => ({ ...querystring.parse(search.replace(/^\?/, '')) }));
  setLazyProp(req, 'body', () => parseBody(rawBody, req.headers['content-type']));
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.send = (body) => send(req, res, body);
  res.json = (value) => json(req, res, value);
  res.redirect = (statusOrUrl, url) => {
    const status = typeof statusOrUrl === 'number' ? statusOrUrl : 307;
    const location = typeof statusOrUrl === 'number' ? url : statusOrUrl;
    res.writeHead(status, { Location: location }).end();
    return res;
  };
}

function loadFunctions(root) {
  const apiDir = path.join(root, 'api');
  const functions = new Map();
  let entries;
  try {
    entries = fs.readdirSync(apiDir, { withFileTypes: true });
  } catch {
    return functions;
  }
  // _db.js: el Pool de pg emite «error» si Neon corta una conexión inactiva. Sin oyente, Node se cae entero
  // (en Vercel solo moría esa instancia). Se envuelve getPool ANTES de cargar las funciones, que lo desestructuran.
  const dbPath = path.join(apiDir, '_db.js');
  if (fs.existsSync(dbPath)) {
    const dbModule = require(dbPath);
    const originalGetPool = dbModule.getPool;
    const watched = new WeakSet();
    dbModule.getPool = function getPool() {
      const pool = originalGetPool();
      if (pool && !watched.has(pool)) {
        pool.on('error', (err) => console.error('Postgres (conexión inactiva):', err.message));
        watched.add(pool);
      }
      return pool;
    };
  }
  for (const ent of entries) {
    // Igual que Vercel: los ficheros que empiezan por _ o . no son funciones.
    if (!ent.isFile() || !ent.name.endsWith('.js') || /^[_.]/.test(ent.name)) continue;
    const mod = require(path.join(apiDir, ent.name));
    const handler = typeof mod === 'function' ? mod : mod && mod.default;
    if (typeof handler !== 'function') throw new Error(`api/${ent.name} no exporta una función`);
    functions.set(ent.name.slice(0, -3), handler);
  }
  return functions;
}

async function runFunction(req, res, handler, search, options) {
  let rawBody;
  try {
    rawBody = await readBody(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendText(req, res, 413, TEXT_413, { Connection: 'close' });
      return;
    }
    throw err;
  }
  // Vercel siempre llama a la función con Host = dominio de la web y X-Forwarded-Proto = https. Aquí se fija igual
  // (forgot-password construye el enlace del correo con ellos): así el enlace no depende de lo que mande Traefik
  // (que pone http) ni de un Host inventado por quien llama.
  if (options.canonicalHost) {
    req.headers.host = options.canonicalHost;
    req.headers['x-forwarded-proto'] = 'https';
  }
  addVercelHelpers(req, res, rawBody, search);
  try {
    await handler(req, res);
  } catch (err) {
    if (err instanceof ApiError) {
      if (!res.headersSent) {
        res.statusCode = err.statusCode;
        res.statusMessage = err.message;
        res.removeHeader('content-type');
        res.end();
      }
      return;
    }
    console.error(`Error en ${req.method} ${req.url}:`, err && err.stack ? err.stack : err);
    if (!res.headersSent) sendText(req, res, 500, TEXT_500);
    else res.destroy();
  }
}

// ── Servidor ──
function createServer(options = {}) {
  const root = path.resolve(options.root || process.env.SITE_ROOT || process.cwd());
  const canonicalHost = (options.canonicalHost ?? process.env.CANONICAL_HOST ?? 'www.m2kcult.es').toLowerCase();
  const apexHost = canonicalHost.startsWith('www.') ? canonicalHost.slice(4) : '';
  const staticFiles = buildStaticMap(root);
  const functions = loadFunctions(root);

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    try {
      const rawUrl = req.url || '/';
      const q = rawUrl.indexOf('?');
      const rawPath = q === -1 ? rawUrl : rawUrl.slice(0, q);
      const search = q === -1 ? '' : rawUrl.slice(q);

      setBaseHeaders(res);

      // Salud del contenedor (Docker HEALTHCHECK / Coolify). No toca la base de datos.
      if (rawPath === '/healthz') {
        res.setHeader('Cache-Control', 'no-store');
        sendText(req, res, 200, 'ok\n');
        return;
      }

      if (!rawPath.startsWith('/')) {
        sendText(req, res, 400, TEXT_400);
        return;
      }

      // m2kcult.es → https://www.m2kcult.es (Vercel: 308 con la misma ruta y query).
      const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
      if (apexHost && host === apexHost) {
        redirect(req, res, `https://${canonicalHost}${rawUrl}`);
        return;
      }
      // http → https. Cloudflare dice por dónde entró la visita en CF-Visitor; Traefik no lo toca.
      if (/"scheme"\s*:\s*"http"/.test(String(req.headers['cf-visitor'] || ''))) {
        redirect(req, res, `https://${canonicalHost || host}${rawUrl}`);
        return;
      }

      let pathname;
      try {
        pathname = decodeURIComponent(rawPath);
      } catch {
        sendText(req, res, 400, TEXT_400);
        return;
      }
      // Bytes nulos, barras invertidas o segmentos «.»/«..» (también codificados): fuera (Vercel da 400).
      if (/[\0\\]/.test(pathname) || /(^|\/)\.\.?(\/|$)/.test(pathname)) {
        sendText(req, res, 400, TEXT_400);
        return;
      }

      const normalized = normalizePath(rawPath);
      if (normalized !== rawPath) {
        redirect(req, res, normalized + search);
        return;
      }

      if (pathname.startsWith('/api/')) {
        const handler = functions.get(pathname.slice(5));
        if (!handler) {
          sendText(req, res, 404, TEXT_404);
          return;
        }
        await runFunction(req, res, handler, search, { canonicalHost });
        console.log(`${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`);
        return;
      }

      // Con cleanUrls los .html solo existen por su URL limpia (/colecciones%2Ehtml → 404, como en Vercel).
      if (/\.html$/i.test(pathname)) {
        sendText(req, res, 404, TEXT_404);
        return;
      }
      const file = staticFiles.get(pathname === '/' ? '/index.html' : pathname) || staticFiles.get(`${pathname}.html`);
      if (!file) {
        sendText(req, res, 404, TEXT_404);
        return;
      }
      serveStatic(req, res, file);
    } catch (err) {
      console.error('Error inesperado:', err && err.stack ? err.stack : err);
      if (!res.headersSent) sendText(req, res, 500, TEXT_500);
      else res.destroy();
    }
  });

  // Traefik reutiliza conexiones hasta 90 s: Node debe aguantarlas más para no cortar una que Traefik va a usar (502).
  server.keepAliveTimeout = 95_000;
  server.headersTimeout = 96_000;
  server.requestTimeout = 120_000;
  server.staticCount = staticFiles.size;
  server.functionNames = [...functions.keys()];
  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const server = createServer();
  if (!process.env.POSTGRES_URL) console.warn('Aviso: falta POSTGRES_URL; las funciones de cuenta darán 500.');
  if (!process.env.BREVO_API_KEY || !process.env.BREVO_SENDER_EMAIL) console.warn('Aviso: faltan BREVO_API_KEY / BREVO_SENDER_EMAIL; no saldrán correos.');
  server.listen(port, '0.0.0.0', () => {
    console.log(`M2KCULT escuchando en :${port} · ${server.staticCount} estáticos · api: ${server.functionNames.join(', ')}`);
  });
  const stop = (signal) => {
    console.log(`${signal}: cerrando…`);
    server.close(() => process.exit(0));
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('unhandledRejection', (err) => console.error('Promesa rechazada sin capturar:', err));
}

module.exports = { createServer, normalizePath, weakEtag };
