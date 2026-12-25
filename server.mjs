import http from 'node:http';
import { randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { readFile, mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scrypt = promisify(scryptCallback);
const root = path.dirname(fileURLToPath(import.meta.url));
const dataFile = path.resolve(process.env.DATA_FILE || path.join(root, 'data', 'community.json'));
const port = Number(process.env.PORT || 3000);
const sessionTtl = 1000 * 60 * 60 * 24 * 14;
const maxBody = 24 * 1024;
let store = { users: [], sessions: [], posts: [], requests: [], messages: [], reports: [], blocks: [] };
let writeQueue = Promise.resolve();
let databasePoolPromise;
let activeDatabaseClient = null;
let databaseRequestQueue = Promise.resolve();
const rateBuckets = new Map();

if (!process.env.DATABASE_URL && !process.env.DATABASE_URL_POOLED) {
  await mkdir(path.dirname(dataFile), { recursive: true });
  try { store = { ...store, ...JSON.parse(await readFile(dataFile, 'utf8')) }; }
  catch (error) { if (error.code !== 'ENOENT') throw error; await persist(); }
}

async function getDatabasePool() {
  if (!process.env.DATABASE_URL && !process.env.DATABASE_URL_POOLED) return null;
  if (!databasePoolPromise) databasePoolPromise = (async () => {
    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL_POOLED || process.env.DATABASE_URL, max: 2, idleTimeoutMillis: 5000, connectionTimeoutMillis: 10000 });
    await pool.query('CREATE TABLE IF NOT EXISTS tomorrow_together_state (id INTEGER PRIMARY KEY CHECK (id = 1), data JSONB NOT NULL)');
    await pool.query('INSERT INTO tomorrow_together_state (id, data) VALUES (1, $1::jsonb) ON CONFLICT (id) DO NOTHING', [JSON.stringify(store)]);
    return pool;
  })();
  return databasePoolPromise;
}

function persist() {
  if (activeDatabaseClient) return activeDatabaseClient.query('UPDATE tomorrow_together_state SET data = $1::jsonb WHERE id = 1', [JSON.stringify(store)]);
  writeQueue = writeQueue.then(async () => {
    const temp = `${dataFile}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify(store), { mode: 0o600 });
    await rename(temp, dataFile);
  });
  return writeQueue;
}

const json = (res, status, value, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(value));
};
const fail = (res, status, message) => json(res, status, { error: message });
const hashToken = value => createHash('sha256').update(value).digest('hex');
const clean = value => String(value ?? '').trim();
const day = value => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T12:00:00Z`));
const futureWithinTwoWeeks = value => day(value) && Date.parse(`${value}T23:59:59Z`) >= Date.now() && Date.parse(`${value}T00:00:00Z`) <= Date.now() + 14 * 86400000;
const safeUser = user => ({ id: user.id, name: user.name, area: user.area });
const blocked = (a, b) => store.blocks.some(x => (x.from === a && x.to === b) || (x.from === b && x.to === a));

function cookie(res, name, value, maxAge) {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}
function rateLimit(req, key, limit = 12, windowMs = 60000) {
  const now = Date.now();
  const ip = req.socket.remoteAddress || 'unknown';
  const id = `${key}:${ip}`;
  const current = rateBuckets.get(id);
  if (!current || current.until < now) { rateBuckets.set(id, { count: 1, until: now + windowMs }); return true; }
  current.count += 1;
  return current.count <= limit;
}
function getCookie(req, name) {
  const part = (req.headers.cookie || '').split(';').map(x => x.trim()).find(x => x.startsWith(`${name}=`));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : '';
}
function authenticate(req) {
  const raw = getCookie(req, 'tt_session');
  if (!raw) return null;
  const session = store.sessions.find(x => x.tokenHash === hashToken(raw) && x.expiresAt > Date.now());
  return session ? store.users.find(x => x.id === session.userId) || null : null;
}
async function body(req) {
  const length = Number(req.headers['content-length'] || 0);
  if (length > maxBody) throw Object.assign(new Error('That request is too large.'), { status: 413 });
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > maxBody) throw Object.assign(new Error('That request is too large.'), { status: 413 });
  }
  try { return text ? JSON.parse(text) : {}; }
  catch { throw Object.assign(new Error('Please send valid form data.'), { status: 400 }); }
}
function requireSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}
function activePost(post) { return post && post.status === 'open' && futureWithinTwoWeeks(post.date); }
function otherPerson(u, id) { return u && u.id !== id && !blocked(u.id, id); }
function shapePost(post, user) {
  return { id: post.id, intent: post.intent, title: post.title, details: post.details, date: post.date, time: post.time, venue: post.venue, createdAt: post.createdAt, person: safeUser(user) };
}
function requestView(item, viewer) {
  const post = store.posts.find(x => x.id === item.postId);
  const otherId = item.from === viewer.id ? item.to : item.from;
  const other = store.users.find(x => x.id === otherId);
  return { id: item.id, status: item.status, message: item.message, createdAt: item.createdAt, updatedAt: item.updatedAt, side: item.from === viewer.id ? 'sent' : 'received', other: other ? safeUser(other) : null, post: post ? { title: post.title, date: post.date, time: post.time, venue: post.venue, intent: post.intent } : null };
}

async function handleRequest(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'GET' && url.pathname === '/api/health') return json(res, 200, { ok: true });
    if (url.pathname.startsWith('/api/')) {
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !requireSameOrigin(req)) return fail(res, 403, 'This request did not come from this website.');
      const user = authenticate(req);

      if (req.method === 'GET' && url.pathname === '/api/me') return json(res, 200, { user: user ? safeUser(user) : null });

      if (req.method === 'POST' && url.pathname === '/api/signup') {
        if (!rateLimit(req, 'signup', 5, 3600000)) return fail(res, 429, 'Too many signup attempts. Please try again later.');
        const input = await body(req);
        const name = clean(input.name), email = clean(input.email).toLowerCase(), area = clean(input.area), password = String(input.password || '');
        if (name.length < 2 || name.length > 48) return fail(res, 400, 'Use a name between 2 and 48 characters.');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return fail(res, 400, 'Enter a valid email address.');
        if (area.length < 2 || area.length > 80) return fail(res, 400, 'Enter a town or broad neighborhood, not a street address.');
        if (password.length < 10 || password.length > 200) return fail(res, 400, 'Choose a password with at least 10 characters.');
        if (input.adult !== true || input.agree !== true) return fail(res, 400, 'Please confirm you are 18 or older and agree to the community guidelines.');
        if (store.users.some(x => x.email === email)) return fail(res, 409, 'An account with that email already exists. Try signing in.');
        const salt = randomBytes(16).toString('hex');
        const passwordHash = (await scrypt(password, salt, 64)).toString('hex');
        const account = { id: randomUUID(), name, email, area, salt, passwordHash, createdAt: new Date().toISOString() };
        store.users.push(account);
        const raw = randomBytes(32).toString('base64url');
        store.sessions.push({ tokenHash: hashToken(raw), userId: account.id, expiresAt: Date.now() + sessionTtl });
        await persist();
        cookie(res, 'tt_session', raw, Math.floor(sessionTtl / 1000));
        return json(res, 201, { user: safeUser(account) });
      }

      if (req.method === 'POST' && url.pathname === '/api/login') {
        if (!rateLimit(req, 'login', 12)) return fail(res, 429, 'Too many sign-in attempts. Please wait a minute.');
        const input = await body(req), email = clean(input.email).toLowerCase(), password = String(input.password || '');
        const account = store.users.find(x => x.email === email);
        const candidate = account ? (await scrypt(password, account.salt, 64)).toString('hex') : '';
        if (!account || candidate.length !== account.passwordHash.length || !timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(account.passwordHash, 'hex'))) return fail(res, 401, 'Email or password didn’t match.');
        const raw = randomBytes(32).toString('base64url');
        store.sessions = store.sessions.filter(x => x.userId !== account.id && x.expiresAt > Date.now());
        store.sessions.push({ tokenHash: hashToken(raw), userId: account.id, expiresAt: Date.now() + sessionTtl });
        await persist();
        cookie(res, 'tt_session', raw, Math.floor(sessionTtl / 1000));
        return json(res, 200, { user: safeUser(account) });
      }

      if (req.method === 'POST' && url.pathname === '/api/logout') {
        const raw = getCookie(req, 'tt_session');
        store.sessions = store.sessions.filter(x => x.tokenHash !== hashToken(raw));
        await persist(); cookie(res, 'tt_session', '', 0);
        return json(res, 200, { ok: true });
      }

      if (!user) return fail(res, 401, 'Please sign in to continue.');

      if (req.method === 'GET' && url.pathname === '/api/posts') {
        const mine = store.posts.find(p => p.userId === user.id && activePost(p));
        if (!mine) return json(res, 200, { posts: [] });
        const posts = store.posts.filter(p => activePost(p) && p.userId !== user.id && p.areaKey === user.area.toLocaleLowerCase() && p.intent !== mine.intent && !blocked(user.id, p.userId))
          .map(p => shapePost(p, store.users.find(u => u.id === p.userId))).filter(p => p.person);
        return json(res, 200, { posts });
      }

      if (req.method === 'GET' && url.pathname === '/api/my-post') {
        const post = store.posts.find(p => p.userId === user.id && activePost(p));
        return json(res, 200, { post: post ? { ...post, areaKey: undefined } : null });
      }

      if (req.method === 'POST' && url.pathname === '/api/posts') {
        if (!rateLimit(req, `post-${user.id}`, 3, 86400000)) return fail(res, 429, 'You’ve posted the daily limit. Please try again tomorrow.');
        const input = await body(req);
        const intent = clean(input.intent), title = clean(input.title), details = clean(input.details), venue = clean(input.venue), date = clean(input.date), time = clean(input.time);
        if (!['need', 'offer'].includes(intent)) return fail(res, 400, 'Choose whether you are looking for company or offering it.');
        if (title.length < 5 || title.length > 90) return fail(res, 400, 'Give your plan a short title (5 to 90 characters).');
        if (details.length < 15 || details.length > 500) return fail(res, 400, 'Add a little more detail (15 to 500 characters).');
        if (venue.length < 3 || venue.length > 90) return fail(res, 400, 'Name a public meeting place or type of venue.');
        if (!futureWithinTwoWeeks(date)) return fail(res, 400, 'Choose a date from today through the next two weeks.');
        if (!['morning', 'afternoon', 'evening'].includes(time)) return fail(res, 400, 'Choose a time of day.');
        if (store.posts.some(p => p.userId === user.id && activePost(p))) return fail(res, 409, 'You already have an open plan. Close it before posting another.');
        const post = { id: randomUUID(), userId: user.id, area: user.area, areaKey: user.area.toLocaleLowerCase(), intent, title, details, date, time, venue, status: 'open', createdAt: new Date().toISOString() };
        store.posts.push(post); await persist();
        return json(res, 201, { post: { ...post, areaKey: undefined } });
      }

      if (req.method === 'POST' && url.pathname === '/api/posts/close') {
        const post = store.posts.find(p => p.userId === user.id && p.status === 'open');
        if (post) { post.status = 'closed'; await persist(); }
        return json(res, 200, { ok: true });
      }

      if (req.method === 'GET' && url.pathname === '/api/requests') {
        const requests = store.requests.filter(x => (x.from === user.id || x.to === user.id) && !blocked(user.id, x.from === user.id ? x.to : x.from)).map(x => requestView(x, user));
        return json(res, 200, { requests: requests.sort((a, b) => b.createdAt.localeCompare(a.createdAt)) });
      }

      if (req.method === 'POST' && url.pathname === '/api/requests') {
        if (!rateLimit(req, `request-${user.id}`, 10, 3600000)) return fail(res, 429, 'Please slow down and try again in an hour.');
        const input = await body(req), post = store.posts.find(p => p.id === clean(input.postId));
        const message = clean(input.message), target = post && store.users.find(x => x.id === post.userId);
        const mine = store.posts.find(p => p.userId === user.id && activePost(p));
        if (!mine || !post || !activePost(post) || post.intent === mine.intent || !target || target.id === user.id || blocked(user.id, target.id) || post.areaKey !== user.area.toLocaleLowerCase()) return fail(res, 404, 'That plan is no longer available.');
        if (message.length < 12 || message.length > 400) return fail(res, 400, 'Write a short hello (12 to 400 characters).');
        if (store.requests.some(x => x.postId === post.id && x.from === user.id)) return fail(res, 409, 'You’ve already sent a hello for this plan.');
        const request = { id: randomUUID(), postId: post.id, from: user.id, to: target.id, message, status: 'pending', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
        store.requests.push(request); await persist();
        return json(res, 201, { request: requestView(request, user) });
      }

      const respond = url.pathname.match(/^\/api\/requests\/([\w-]+)\/respond$/);
      if (req.method === 'POST' && respond) {
        const item = store.requests.find(x => x.id === respond[1]);
        if (!item || item.to !== user.id || item.status !== 'pending' || blocked(user.id, item.from)) return fail(res, 404, 'That introduction request is not available.');
        const input = await body(req), status = clean(input.status);
        if (!['accepted', 'declined'].includes(status)) return fail(res, 400, 'Choose accept or decline.');
        item.status = status; item.updatedAt = new Date().toISOString(); await persist();
        return json(res, 200, { request: requestView(item, user) });
      }

      if (req.method === 'GET' && url.pathname === '/api/messages') {
        const item = store.requests.find(x => x.id === url.searchParams.get('requestId') && (x.from === user.id || x.to === user.id) && x.status === 'accepted' && !blocked(user.id, x.from === user.id ? x.to : x.from));
        if (!item) return fail(res, 404, 'That conversation is not available.');
        const messages = store.messages.filter(x => x.requestId === item.id).slice(-100).map(x => ({ id: x.id, text: x.text, createdAt: x.createdAt, mine: x.from === user.id }));
        return json(res, 200, { messages });
      }

      if (req.method === 'POST' && url.pathname === '/api/messages') {
        if (!rateLimit(req, `message-${user.id}`, 30, 60000)) return fail(res, 429, 'Please wait a moment before sending another message.');
        const input = await body(req), item = store.requests.find(x => x.id === clean(input.requestId) && (x.from === user.id || x.to === user.id) && x.status === 'accepted');
        const text = clean(input.text);
        if (!item || blocked(user.id, item.from === user.id ? item.to : item.from)) return fail(res, 404, 'That conversation is not available.');
        if (text.length < 1 || text.length > 1000) return fail(res, 400, 'Messages can be up to 1,000 characters.');
        const message = { id: randomUUID(), requestId: item.id, from: user.id, text, createdAt: new Date().toISOString() };
        store.messages.push(message); await persist();
        return json(res, 201, { message: { id: message.id, text: message.text, createdAt: message.createdAt, mine: true } });
      }

      if (req.method === 'POST' && url.pathname === '/api/block') {
        const input = await body(req), other = clean(input.userId);
        if (!other || other === user.id || !store.users.some(x => x.id === other)) return fail(res, 400, 'Choose a community member to block.');
        if (!store.blocks.some(x => x.from === user.id && x.to === other)) store.blocks.push({ id: randomUUID(), from: user.id, to: other, createdAt: new Date().toISOString() });
        await persist(); return json(res, 200, { ok: true });
      }

      if (req.method === 'POST' && url.pathname === '/api/report') {
        if (!rateLimit(req, `report-${user.id}`, 10, 3600000)) return fail(res, 429, 'Please wait before sending another report.');
        const input = await body(req), other = clean(input.userId), reason = clean(input.reason);
        if (!other || other === user.id || !store.users.some(x => x.id === other)) return fail(res, 400, 'Choose a community member to report.');
        if (reason.length < 10 || reason.length > 500) return fail(res, 400, 'Tell us what happened (10 to 500 characters).');
        store.reports.push({ id: randomUUID(), from: user.id, about: other, reason, createdAt: new Date().toISOString(), status: 'open' });
        if (!store.blocks.some(x => x.from === user.id && x.to === other)) store.blocks.push({ id: randomUUID(), from: user.id, to: other, createdAt: new Date().toISOString() });
        await persist(); return json(res, 201, { ok: true });
      }

      if (req.method === 'DELETE' && url.pathname === '/api/account') {
        const input = await body(req), candidate = (await scrypt(String(input.password || ''), user.salt, 64)).toString('hex');
        if (candidate.length !== user.passwordHash.length || !timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(user.passwordHash, 'hex'))) return fail(res, 401, 'Password didn’t match.');
        const removedPostIds = new Set(store.posts.filter(x => x.userId === user.id).map(x => x.id));
        store.users = store.users.filter(x => x.id !== user.id);
        store.sessions = store.sessions.filter(x => x.userId !== user.id);
        store.posts = store.posts.filter(x => x.userId !== user.id);
        store.requests = store.requests.filter(x => x.from !== user.id && x.to !== user.id && !removedPostIds.has(x.postId));
        const requestIds = new Set(store.requests.map(x => x.id));
        store.messages = store.messages.filter(x => requestIds.has(x.requestId));
        store.blocks = store.blocks.filter(x => x.from !== user.id && x.to !== user.id);
        store.reports = store.reports.filter(x => x.from !== user.id && x.about !== user.id);
        await persist(); cookie(res, 'tt_session', '', 0); return json(res, 200, { ok: true });
      }

      return fail(res, 404, 'That page was not found.');
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'Method not allowed.');
    const requested = url.pathname === '/' ? '/index.html' : decodeURIComponent(url.pathname);
    const resolved = path.resolve(root, `.${requested}`);
    if (!resolved.startsWith(`${root}${path.sep}`)) return fail(res, 403, 'Forbidden.');
    const file = await readFile(resolved);
    const type = resolved.endsWith('.html') ? 'text/html; charset=utf-8' : resolved.endsWith('.js') ? 'text/javascript; charset=utf-8' : resolved.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': resolved.endsWith('.html') ? 'no-cache' : 'public, max-age=300' });
    return req.method === 'HEAD' ? res.end() : res.end(file);
  } catch (error) {
    if (error.code === 'ENOENT') return fail(res, 404, 'Page not found.');
    console.error(error);
    return fail(res, error.status || 500, error.status ? error.message : 'Something went wrong. Please try again.');
  }
}

export default async function requestHandler(req, res) {
  if (!String(req.url || '').startsWith('/api/')) return handleRequest(req, res);
  let pool;
  try { pool = await getDatabasePool(); }
  catch (error) { console.error('Database setup failed:', error); return fail(res, 503, 'The community database is unavailable. Please try again later.'); }
  if (!pool) return handleRequest(req, res);
  const task = databaseRequestQueue.then(async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query('SELECT data FROM tomorrow_together_state WHERE id = 1 FOR UPDATE');
      if (!result.rows.length) throw new Error('Community data store is not initialized.');
      store = { users: [], sessions: [], posts: [], requests: [], messages: [], reports: [], blocks: [], ...result.rows[0].data };
      activeDatabaseClient = client;
      await handleRequest(req, res);
      if (res.statusCode >= 500) await client.query('ROLLBACK'); else await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch {}
      console.error('Database request failed:', error);
      if (!res.headersSent) fail(res, 503, 'The community database is unavailable. Please try again later.');
    } finally {
      activeDatabaseClient = null;
      client.release();
    }
  });
  databaseRequestQueue = task.catch(() => {});
  return task;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = http.createServer(requestHandler);
  server.listen(port, '0.0.0.0', () => console.log(`Tomorrow Together listening on port ${port}`));
}
