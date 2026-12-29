/* CCS cloud: each person's Profit Log, behind their own login code.
   - A login code is 16 random characters. Only its SHA-256 is stored, so the database never holds a working code.
   - Every request says who it is with "Authorization: Bearer <code>" and can only reach that person's rows.
   - Friends can also make their own log with the owner's invite link. The link can be replaced or turned off, and only makes empty logs.
   - The owner can add people, give someone a new code, and turn people off. No request here returns another person's log.
   - SETUP_KEY is a secret set in the Cloudflare dashboard (never in this repo). It makes the owner's first code, or a new one if it's lost.
   - Each save names the version it was based on, so two phones can't overwrite each other: the loser gets the newer copy back to merge.
   - Once a day a copy of every changed log goes into "backups": 60 days of dailies, and the 1st of each month for good. */
const SETTINGS = `CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL)`;
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT NOT NULL UNIQUE, owner INTEGER NOT NULL DEFAULT 0, off INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 0, backed INTEGER NOT NULL DEFAULT 0, made TEXT NOT NULL, seen TEXT)`,
  `CREATE TABLE IF NOT EXISTS shows (person TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, gone INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (person, id)) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS shows_rev ON shows (person, rev)`,
  `CREATE TABLE IF NOT EXISTS backups (person TEXT NOT NULL, day TEXT NOT NULL, shows INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (person, day))`,
  `CREATE TABLE IF NOT EXISTS tries (hour TEXT PRIMARY KEY, n INTEGER NOT NULL)`,
  SETTINGS,
];
const ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const MAX_BODY = 1500000, MAX_SHOW = 300000, MAX_BATCH = 15, MAX_SHOWS = 3000, MAX_PEOPLE = 40, MAX_JOINS = 15; // joins per day

class Fail extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const now = () => new Date().toISOString();
const clean = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const hash = async t => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))].map(b => b.toString(16).padStart(2, '0')).join('');
function newCode() {
  let s = ''; while (s.length < 16) for (const b of crypto.getRandomValues(new Uint8Array(24))) if (b < 248 && s.length < 16) s += ABC[b % 31]; // 248 = 8 x 31, so every letter is equally likely
  return s.match(/.{4}/g).join('-');
}
const newId = () => crypto.randomUUID().replace(/-/g, '').slice(0, 16);
const nameOf = n => { const v = String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40); if (!v) throw new Fail(400, 'Enter a name.'); return v; };
async function read(req) {
  const t = await req.text(); if (t.length > MAX_BODY) throw new Fail(413, 'Too much at once.');
  let o; try { o = JSON.parse(t || '{}'); } catch { throw new Fail(400, 'Bad request.'); }
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Fail(400, 'Bad request.'); return o;
}

async function who(req, env) {
  const code = clean((req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')); if (code.length !== 16) throw new Fail(401, 'Sign in first.');
  let p = null; try { p = await env.DB.prepare('SELECT id, name, owner, off, rev, seen FROM people WHERE code = ?').bind(await hash(code)).first(); } catch (e) { if (!/no such table/i.test(e.message)) throw e; }
  if (!p || p.off) throw new Fail(401, 'That login code doesn\'t work.');
  const day = now().slice(0, 10); if (p.seen !== day) await env.DB.prepare('UPDATE people SET seen = ? WHERE id = ?').bind(day, p.id).run();
  return p;
}

// first time, or the owner lost their code: the setup key makes a fresh owner code
async function setup(req, env) {
  const b = await read(req), want = String(env.SETUP_KEY || '');
  if (want.length < 12) throw new Fail(503, 'Add a SETUP_KEY of at least 12 characters in Cloudflare first.');
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  const hour = now().slice(0, 13), t = await env.DB.prepare('SELECT n FROM tries WHERE hour = ?').bind(hour).first();
  if (t && t.n >= 10) throw new Fail(429, 'Too many tries. Wait an hour.');
  if (await hash('k' + String(b.key || '')) !== await hash('k' + want)) {
    await env.DB.batch([env.DB.prepare('DELETE FROM tries WHERE hour <> ?').bind(hour), env.DB.prepare('INSERT INTO tries VALUES (?, 1) ON CONFLICT (hour) DO UPDATE SET n = n + 1').bind(hour)]);
    throw new Fail(403, 'That setup key isn\'t right.');
  }
  const code = newCode(), h = await hash(clean(code)), o = await env.DB.prepare('SELECT id, name FROM people WHERE owner = 1').first();
  if (o) await env.DB.prepare('UPDATE people SET code = ?, off = 0 WHERE id = ?').bind(h, o.id).run();
  else await env.DB.prepare('INSERT INTO people (id, name, code, owner, made) VALUES (?, ?, ?, 1, ?)').bind(newId(), nameOf(b.name || 'Owner'), h, now()).run();
  return { code, again: !!o };
}

async function getLog(url, env, p) {
  const since = Math.max(0, parseInt(url.searchParams.get('since'), 10) || 0); if (since && since >= p.rev) return { rev: p.rev, shows: [] };
  const r = await env.DB.prepare('SELECT id, rev, gone, body FROM shows WHERE person = ? AND rev > ? AND (gone = 0 OR ? > 0) ORDER BY rev').bind(p.id, since, since).all();
  return { rev: r.results.reduce((m, x) => Math.max(m, x.rev), Math.max(p.rev, since)), shows: r.results.map(x => ({ id: x.id, rev: x.rev, show: x.gone ? null : JSON.parse(x.body) })) };
}
// { items: [{ id, base, show | null }] }: base is the version the change was made on (0 = new)
async function putLog(req, env, p) {
  const { items } = await read(req); if (!Array.isArray(items) || !items.length || items.length > MAX_BATCH) throw new Fail(400, 'Bad request.');
  const seen = new Set(), at = now(), q = [];
  for (const it of items) {
    const id = it && it.id, base = it && it.base, show = it && it.show;
    if (typeof id !== 'string' || !/^[\w.:-]{1,60}$/.test(id) || seen.has(id) || !Number.isInteger(base) || base < 0) throw new Fail(400, 'Bad request.'); seen.add(id);
    if (show != null && (typeof show !== 'object' || Array.isArray(show) || show.id !== id || !Array.isArray(show.sales))) throw new Fail(400, 'Bad request.');
    const body = show ? JSON.stringify(show) : ''; if (body.length > MAX_SHOW) throw new Fail(413, 'That card show is too big to save.');
    q.push(env.DB.prepare(`INSERT INTO shows (person, id, rev, gone, body, at) SELECT ?1, ?2, rev, ?4, ?5, ?6 FROM people WHERE id = ?1 AND (?3 = 0 OR EXISTS (SELECT 1 FROM shows WHERE person = ?1 AND id = ?2))
      ON CONFLICT (person, id) DO UPDATE SET rev = excluded.rev, gone = excluded.gone, body = excluded.body, at = excluded.at WHERE shows.rev = ?3`).bind(p.id, id, base, show ? 0 : 1, body, at));
  }
  const c = await env.DB.prepare('SELECT COUNT(*) AS n FROM shows WHERE person = ?').bind(p.id).first(); if (c.n + items.length > MAX_SHOWS) throw new Fail(413, 'This log is full.');
  // one transaction: the version number and every row move together
  const out = await env.DB.batch([env.DB.prepare('UPDATE people SET rev = rev + 1 WHERE id = ? RETURNING rev').bind(p.id), ...q]);
  const rev = out[0].results[0].rev, saved = [], lost = []; items.forEach((it, i) => (out[i + 1].meta.changes ? saved : lost).push(it.id));
  let newer = []; if (lost.length) { const r = await env.DB.prepare(`SELECT id, rev, gone, body FROM shows WHERE person = ? AND id IN (${lost.map(() => '?').join(',')})`).bind(p.id, ...lost).all();
    newer = r.results.map(x => ({ id: x.id, rev: x.rev, show: x.gone ? null : JSON.parse(x.body) })); for (const id of lost) if (!newer.some(x => x.id === id)) newer.push({ id, rev: 0, show: null }); }
  return { rev, saved, newer };
}

const getInvite = async env => { try { return (await env.DB.prepare("SELECT v FROM settings WHERE k = 'invite'").first())?.v || null; } catch (e) { if (/no such table/i.test(e.message)) return null; throw e; } };
async function setInvite(req, env, me) {
  if (!me.owner) throw new Fail(403, 'Only the owner can do that.');
  const b = await read(req), v = b.on ? clean(newCode()) : ''; await env.DB.prepare(SETTINGS).run();
  await env.DB.prepare("INSERT INTO settings VALUES ('invite', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").bind(v).run(); return { invite: v || null };
}
// someone with the invite link makes their own log. Everything is checked in the insert itself, so many at once can't slip past the limits
async function join(req, env) {
  const b = await read(req), inv = clean(b.invite), name = nameOf(b.name), want = await getInvite(env);
  if (!want || await hash(inv) !== await hash(want)) throw new Fail(403, 'This invite link isn\'t on anymore. Ask for a new one.');
  const code = newCode(), at = now();
  const r = await env.DB.prepare(`INSERT INTO people (id, name, code, made) SELECT ?1, ?2, ?3, ?4 WHERE (SELECT COUNT(*) FROM people) < ?5 AND (SELECT COUNT(*) FROM people WHERE substr(made, 1, 10) = ?6 AND owner = 0) < ?7 AND NOT EXISTS (SELECT 1 FROM people WHERE lower(name) = lower(?2))`)
    .bind(newId(), name, await hash(clean(code)), at, MAX_PEOPLE, at.slice(0, 10), MAX_JOINS).run();
  if (!r.meta.changes) { if (await env.DB.prepare('SELECT 1 FROM people WHERE lower(name) = lower(?)').bind(name).first()) throw new Fail(409, 'Someone already uses that name. Add an initial.'); throw new Fail(429, 'No more room right now. Ask the person who invited you.'); }
  return { name, code };
}

async function people(req, env, me, act) {
  if (!me.owner) throw new Fail(403, 'Only the owner can do that.');
  if (!act) { const r = await env.DB.prepare('SELECT id, name, owner, off, made, seen, (SELECT COUNT(*) FROM shows WHERE person = people.id AND gone = 0) AS shows FROM people ORDER BY owner DESC, name COLLATE NOCASE').all(); return { people: r.results, invite: await getInvite(env) }; }
  const b = await read(req), code = newCode(), h = await hash(clean(code));
  if (act === 'add') { const n = nameOf(b.name), c = await env.DB.prepare('SELECT COUNT(*) AS n FROM people').first(); if (c.n >= MAX_PEOPLE) throw new Fail(400, 'That\'s the most people this can hold.');
    await env.DB.prepare('INSERT INTO people (id, name, code, made) VALUES (?, ?, ?, ?)').bind(newId(), n, h, now()).run(); return { name: n, code }; }
  const x = await env.DB.prepare('SELECT id, name, owner, off FROM people WHERE id = ?').bind(String(b.id || '')).first(); if (!x) throw new Fail(404, 'Not found.');
  if (act === 'code') { await env.DB.prepare('UPDATE people SET code = ? WHERE id = ?').bind(h, x.id).run(); return { name: x.name, code }; } // the old code stops working at once
  if (x.owner) throw new Fail(400, 'You can\'t turn yourself off.');
  if (act === 'off' || act === 'on') { await env.DB.prepare('UPDATE people SET off = ? WHERE id = ?').bind(act === 'off' ? 1 : 0, x.id).run(); return { ok: true }; }
  if (act === 'delete') { if (!x.off) throw new Fail(400, 'Turn them off first.'); await env.DB.batch(['shows', 'backups'].map(t => env.DB.prepare(`DELETE FROM ${t} WHERE person = ?`).bind(x.id)).concat(env.DB.prepare('DELETE FROM people WHERE id = ?').bind(x.id))); return { ok: true }; }
  throw new Fail(404, 'Not found.');
}

async function backup(env, day) {
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO backups (person, day, shows, body) SELECT s.person, ?1, COUNT(*), json_group_array(json(s.body)) FROM shows s JOIN people p ON p.id = s.person WHERE s.gone = 0 AND (p.rev > p.backed OR substr(?1, 9) = '01') GROUP BY s.person
      ON CONFLICT (person, day) DO UPDATE SET shows = excluded.shows, body = excluded.body`).bind(day),
    env.DB.prepare('UPDATE people SET backed = rev WHERE rev > backed'),
    env.DB.prepare(`DELETE FROM backups WHERE day < date(?1, '-60 day') AND substr(day, 9) <> '01'`).bind(day),
  ]);
}

async function route(req, env) {
  const url = new URL(req.url), path = url.pathname.replace(/\/+$/, ''), G = req.method === 'GET', P = req.method === 'POST';
  if (path === '' && G) return { ok: true, app: 'CCS cloud', ready: String(env.SETUP_KEY || '').length >= 12 };
  if (path === '/api/setup' && P) return setup(req, env);
  if (path === '/api/join' && P) return join(req, env);
  if (!path.startsWith('/api/')) throw new Fail(404, 'Not found.');
  const me = await who(req, env); let m;
  if (path === '/api/me' && G) return { id: me.id, name: me.name, owner: !!me.owner };
  if (path === '/api/log' && G) return getLog(url, env, me);
  if (path === '/api/log' && P) return putLog(req, env, me);
  if (path === '/api/backups' && G) { const r = await env.DB.prepare('SELECT day, shows FROM backups WHERE person = ? ORDER BY day DESC LIMIT 100').bind(me.id).all(); return { backups: r.results }; }
  if ((m = path.match(/^\/api\/backups\/(\d{4}-\d\d-\d\d)$/)) && G) { const r = await env.DB.prepare('SELECT body FROM backups WHERE person = ? AND day = ?').bind(me.id, m[1]).first(); if (!r) throw new Fail(404, 'Not found.'); return { shows: JSON.parse(r.body) }; }
  if (path === '/api/invite' && P) return setInvite(req, env, me);
  if (path === '/api/people' && G) return people(req, env, me, '');
  if ((m = path.match(/^\/api\/people\/(add|code|off|on|delete)$/)) && P) return people(req, env, me, m[1]);
  throw new Fail(404, 'Not found.');
}

export default {
  async fetch(req, env) {
    const H = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Vary': 'Origin' };
    if (req.headers.get('Origin') === env.SITE) Object.assign(H, { 'Access-Control-Allow-Origin': env.SITE, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Max-Age': '86400' });
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: H });
    try { return new Response(JSON.stringify(await route(req, env)), { headers: H }); }
    catch (e) { if (!(e instanceof Fail)) console.error(e.stack || e); return new Response(JSON.stringify({ error: e instanceof Fail ? e.message : 'Something went wrong on the server.' }), { status: e.status || 500, headers: H }); }
  },
  async scheduled(ev, env) { await backup(env, new Date(ev.scheduledTime).toISOString().slice(0, 10)); },
};
