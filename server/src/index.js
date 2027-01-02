// tv-serverr: één server voor alle tv's in huis.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { db, S, setSettings, publicSettings, uncache, cached } from './db.js';
import * as auth from './auth.js';
import * as xtream from './xtream.js';
import { build as categories } from './categories.js';
import * as epg from './epg.js';
import * as tmdb from './tmdb.js';
import * as plex from './plex.js';
import * as subs from './subs.js';
import { parseSrt, toSrt, fit, shift } from './subsync.js';
import * as profiles from './profiles.js';
import * as catalog from './catalog.js';
import * as taste from './taste.js';
import * as youtube from './youtube.js';
import * as searches from './searches.js';
import * as photos from './photos.js';
import * as saver from './saver.js';
import * as fanart from './fanart.js';
import { pipe, target } from './proxy.js';
import * as hls from './hls.js';
import { status } from './status.js';
import * as vpn from './vpn.js';
import * as screens from './screens.js';
import * as cast from './cast.js';
import * as clips from './clips.js';
import * as arr from './arr.js';
import * as requests from './requests.js';
import { stuur } from './melding.js';
import * as clipkanalen from './clipkanalen.js';

const PORT = +process.env.PORT || 8484;
const WEB = screens.WEB;
const PUBLIC = path.resolve(new URL('../public', import.meta.url).pathname);
const VERSION = process.env.THUIS_VERSION || 'dev';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.woff2': 'font/woff2' };

const send = (res, code, body, type = 'application/json; charset=utf-8') => {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};
const ipOf = req => (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
async function body(req) {
  let n = 0; const parts = [];
  for await (const c of req) { n += c.length; if (n > 5e6) throw Object.assign(new Error('Te groot'), { status: 413 }); parts.push(c); }
  const t = Buffer.concat(parts).toString('utf8'); return t ? JSON.parse(t) : {};
}
function file(res, root, rel) {
  const f = path.resolve(root, '.' + path.posix.normalize('/' + rel));
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return false;
  // HTML altijd bij de server navragen (anders zie je na een update tot 5 minuten de oude pagina); de rest 5 minuten bewaren.
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': f.endsWith('.html') ? 'no-cache' : 'max-age=300' });
  fs.createReadStream(f).pipe(res); return true;
}

// ---------- routes ----------
const routes = [];
const on = (method, pattern, level, fn) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), level, fn });

// Open: alleen wat nodig is om te koppelen.
on('GET', '/api/health', 'open', () => ({ ok: true, name: 'tv-serverr', version: VERSION }));
on('POST', '/api/pair', 'open', async ({ req, b }) => ({ key: auth.pair(b.code, b.name, ipOf(req)) }));
// Webversie (iPad, iPhone, browser): de sleutel gaat in een cookie die de pagina zelf niet kan lezen.
// Secure alleen achter https (Nginx Proxy Manager); thuis via http werkt het dan ook.
const DEVCOOKIE = (req, v, age) => `sjuul=${v}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}` + (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '');
on('POST', '/api/web/pair', 'open', ({ req, res, b }) => {
  const key = auth.pair(b.code, String(b.name || 'Browser').slice(0, 40), ipOf(req));
  res.setHeader('Set-Cookie', DEVCOOKIE(req, key, 400 * 86400)); return { ok: true };
});
on('POST', '/api/web/unpair', 'device', ({ req, res, dev }) => { auth.unpair(dev.id); res.setHeader('Set-Cookie', DEVCOOKIE(req, '', 0)); return { ok: true }; });

// Inloggen beheer
const COOKIE = (v, age) => `tvs=${v}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}`;
on('GET', '/api/session', 'open', ({ req }) => { const u = auth.userFor(req); return { user: u ? u.name : null, setup: !auth.hasUsers() }; });
on('POST', '/api/setup', 'open', ({ req, res, b }) => {
  const s = auth.setup(b.pin, b.name, b.password, ipOf(req)); auth.audit(s.name, 'eerste account aangemaakt');
  res.setHeader('Set-Cookie', COOKIE(s.token, s.maxAge)); return { user: s.name };
});
on('POST', '/api/login', 'open', ({ req, res, b }) => {
  const s = auth.login(b.name, b.password, ipOf(req)); res.setHeader('Set-Cookie', COOKIE(s.token, s.maxAge)); return { user: s.name };
});
on('POST', '/api/logout', 'open', ({ req, res }) => { auth.logout(req); res.setHeader('Set-Cookie', COOKIE('', 0)); return { ok: true }; });

// Beheer (ingelogd)
on('GET', '/api/admin/settings', 'admin', async () => ({ settings: publicSettings(), epg: epg.epgStatus(), devices: auth.devices(), profiles: profiles.list(), screens: screens.testStatus(),
  users: auth.users(), log: auth.auditLog(), status: await status() }));
on('POST', '/api/admin/settings', 'admin', ({ b, me }) => { setSettings(b); uncache(''); auth.audit(me.name, 'koppelingen aangepast: ' + Object.keys(b).join(', ')); return { ok: true }; });
on('POST', '/api/admin/code', 'admin', ({ me }) => { auth.audit(me.name, 'koppelcode aangevraagd'); return { code: auth.newCode(), minutes: 10 }; });
// Tegels van een tv vanaf de beheerpagina (verbergen en naam). Ook per adres bewaard, net als vanaf de tv.
on('POST', '/api/admin/devices/:id/tiles', 'admin', ({ p, b, me }) => {
  const d = auth.devices().find(x => x.id === +p.id); if (!d) throw Object.assign(new Error('Onbekend apparaat'), { status: 404 });
  const v = auth.setTiles(d.id, b, d.last_ip); auth.audit(me.name, `tegels aangepast voor ${d.name} (#${d.id})`); return v;
});
on('DELETE', '/api/admin/devices/:id', 'admin', async ({ p, me }) => { await vpn.setIp(p.id, '').catch(() => {}); auth.unpair(p.id); auth.audit(me.name, 'tv ontkoppeld #' + p.id); return { ok: true }; });
on('POST', '/api/admin/devices/:id', 'admin', async ({ p, b, me }) => {
  if (b.vpn_ip != null) { await vpn.setIp(p.id, b.vpn_ip); auth.audit(me.name, `vast adres voor land kiezen #${p.id}: ${vpn.goodIp(b.vpn_ip) || 'uit'}`); }
  else {
    auth.setDevice(p.id, b); auth.audit(me.name, 'apparaat aangepast #' + p.id + (b.channel != null ? (b.channel === 'test' ? ': testkanaal' : ': gewone schermen') : '') + (b.place != null ? ': plek ' + (String(b.place).trim() || 'Thuis') : ''));
    if (b.channel === 'test') screens.refreshTest();   // meteen de testschermen ophalen
  }
  return auth.devices();
});
on('GET', '/api/admin/vpn', 'admin', () => vpn.test());
// Klaarzetten: uit welke kwaliteitsprofielen en mappen je kunt kiezen.
on('GET', '/api/admin/arr', 'admin', async () => Object.fromEntries(await Promise.all([['radarr', 'movie'], ['sonarr', 'tv']].map(async ([k, t]) =>
  [k, arr.ingesteld(t) ? await arr.keuzes(t).catch(e => ({ error: e.message })) : { error: 'niet ingesteld' }]))));
// Schermen voor apparaten die ze zelf bewaren (Samsung-versie). have = de versie die het apparaat al heeft.
on('GET', '/api/screens', 'device', ({ q, dev }) => screens.bundle(dev.channel, q.get('have')));
on('POST', '/api/admin/profiles/:id/move', 'admin', ({ p, b }) => { profiles.move(p.id, +b.dir); return profiles.list(); });
// Plex-profielen (Plex Home) om aan een Sjuul TV-profiel te koppelen. 'hoofd' = het hoofdaccount van de server.
on('GET', '/api/admin/plex/users', 'admin', async () => (await plex.homeUsers()).map(u => ({ value: u.admin ? 'hoofd' : u.id, name: u.name, pin: u.pin, admin: u.admin })));
on('POST', '/api/admin/profiles/:id/plex', 'admin', async ({ p, b, me }) => {
  const name = await profiles.linkPlex(p.id, b.user, b.pin);
  auth.audit(me.name, `Plex-profiel van profiel #${p.id}: ${name || 'geen'}`); return profiles.list();
});
on('POST', '/api/admin/profiles/:id/admin', 'admin', ({ p, b, me }) => { profiles.setAdmin(p.id, !!b.admin); auth.audit(me.name, `"mag alles" ${b.admin ? 'aan' : 'uit'} voor profiel #${p.id}`); return profiles.list(); });
on('POST', '/api/admin/profiles/:id/avatar', 'admin', ({ p, b }) => { profiles.setAvatar(p.id, b.avatar); return profiles.list(); });
on('POST', '/api/admin/profiles/:id/photo', 'admin', ({ p, b, me }) => { profiles.savePhoto(p.id, b.data); auth.audit(me.name, 'foto geüpload voor profiel #' + p.id); return profiles.list(); });
// Kijkgeschiedenis (Netflix-export) voor de smaak van een profiel. Alleen titels worden bewaard.
on('POST', '/api/admin/profiles/:id/history', 'admin', ({ p, b, me }) => {
  const n = taste.importCsv(p.id, b.csv); auth.audit(me.name, `kijkgeschiedenis toegevoegd voor profiel #${p.id} (${n} titels)`); return { titles: n };
});
on('GET', '/api/admin/fanart-test', 'admin', () => fanart.test());
on('GET', '/api/admin/photos', 'admin', ({ q }) => photos.list(q.get('album') || 1));
on('POST', '/api/admin/photos', 'admin', ({ b, me }) => { const l = photos.add(b.album || 1, b.data); auth.audit(me.name, `foto toegevoegd aan album ${+b.album || 1}`); return l; });
on('DELETE', '/api/admin/photos/:album/:file', 'admin', ({ p, me }) => { const l = photos.remove(p.album, p.file); auth.audit(me.name, `foto weggehaald uit album ${p.album}: ${p.file}`); return l; });
on('POST', '/api/admin/profiles', 'admin', ({ b, me }) => { profiles.save(b); auth.audit(me.name, 'profiel opgeslagen: ' + b.name); return profiles.list(); });
on('DELETE', '/api/admin/profiles/:id', 'admin', ({ p, me }) => { profiles.remove(p.id); auth.audit(me.name, 'profiel verwijderd #' + p.id); return profiles.list(); });
// Eigen MTV-kanalen (clipkanalen.js).
on('GET', '/api/admin/clips', 'admin', () => ({ key: !!S('youtubeKey'), channels: clipkanalen.alles() }));
on('POST', '/api/admin/clips', 'admin', ({ b, me }) => { const n = clipkanalen.bewaar(b || {}); auth.audit(me.name, 'MTV-kanaal ' + (b.id ? 'aangepast: ' : 'toegevoegd: ') + n); return { ok: true }; });
on('DELETE', '/api/admin/clips/:id', 'admin', ({ p, me }) => { auth.audit(me.name, 'MTV-kanaal verwijderd: ' + clipkanalen.weg(p.id)); return { ok: true }; });
on('POST', '/api/admin/users', 'admin', ({ b, me }) => { auth.addUser(b.name, b.password); auth.audit(me.name, 'beheerder toegevoegd: ' + b.name); return auth.users(); });
on('DELETE', '/api/admin/users/:id', 'admin', ({ p, me }) => { auth.removeUser(p.id, me); auth.audit(me.name, 'beheerder verwijderd #' + p.id); return auth.users(); });
on('POST', '/api/admin/password', 'admin', ({ b, me }) => { auth.changePw(me, b.old, b.password); auth.audit(me.name, 'eigen wachtwoord gewijzigd'); return { ok: true }; });
on('POST', '/api/admin/epg', 'admin', () => { epg.refresh(); return { started: true }; });
on('POST', '/api/admin/channels', 'admin', async ({ me }) => {
  const { channels } = await xtream.channels(true); uncache('vod:'); epg.refresh(); status(true);
  auth.audit(me.name, 'zenders ververst'); return { channels: channels.length };
});
// Bijwerken: de server zet alleen een seintje neer; het updatescript buiten de container doet de rest.
const FLAG = path.join(process.env.THUIS_DATA || '/data', 'update-now');
on('GET', '/api/admin/update', 'admin', () => ({ version: VERSION, requested: fs.existsSync(FLAG) }));
on('POST', '/api/admin/update', 'admin', ({ me }) => { fs.writeFileSync(FLAG, String(Date.now())); auth.audit(me.name, 'bijwerken aangevraagd'); return { ok: true }; });
on('GET', '/api/admin/status', 'admin', () => status(true));

// Gekoppelde tv's
on('GET', '/api/whoami', 'device', ({ dev }) => ({ device: dev.name, version: VERSION, profile: dev.profile || 0, locked: !!dev.locked, view: dev.view || '', tiles: auth.tilesOf(dev), web: S('webAdres') || '' }));
// Tegels van deze tv: namen en verborgen (mag ook als het apparaat vastgezet is: dat gaat over profielen), en welke tegels hij heeft.
on('POST', '/api/device/tiles', 'device', ({ req, dev, b }) => auth.setTiles(dev.id, b, ipOf(req)));
on('POST', '/api/device/tiles/seen', 'device', ({ dev, b }) => auth.setTilesSeen(dev.id, b.list));
// Op de tv zelf: standaardprofiel en vraag-instelling kiezen, behalve als het apparaat vastgezet is.
on('POST', '/api/device', 'device', ({ dev, b }) => {
  // Weergave mag altijd; profiel en vragen alleen als het apparaat niet vastgezet is.
  if (dev.locked && b.profile != null) throw Object.assign(new Error('Dit apparaat is vastgezet op een profiel'), { status: 403 });
  auth.setDevice(dev.id, { profile: b.profile, view: b.view }); return { ok: true };
});
// Afspelen op een tv vanaf de telefoon (cast.js): de tv wacht op een opdracht, de telefoon ziet tv's op dezelfde plek.
on('GET', '/api/cast/wait', 'device', ({ dev, res }) => cast.wait(dev, res));
on('GET', '/api/cast/tvs', 'device', ({ dev }) => cast.targets(dev));
on('POST', '/api/cast/send', 'device', ({ dev, b }) => cast.send(dev, b));
// Land kiezen (NordVPN via OPNsense): alleen voor dit apparaat, en alleen als de beheerder er een vast adres voor heeft ingesteld.
on('GET', '/api/vpn', 'device', ({ dev }) => vpn.forDevice(dev));
on('POST', '/api/vpn', 'device', async ({ dev, b }) => {
  const r = await vpn.choose(dev, b.land); auth.audit(dev.name, 'land gekozen: ' + r.name); return r;
});
on('GET', '/api/avatars', 'device', () => JSON.parse(fs.readFileSync(path.join(PUBLIC, 'avatars/index.json'), 'utf8')));
// Foto's bovenaan Thuis
on('GET', '/api/photos', 'device', () => photos.list(1));
// Schermbeveiliging: beelden uit de gekozen bronnen, het weer, en hoeveel foto's er in elk album zitten.
on('GET', '/api/saver', 'device', async ({ q }) => ({ images: await saver.images(q.get('src')), weather: await saver.weather().catch(() => null), albums: photos.counts() }));
on('POST', '/api/profiles/:id/avatar', 'device', ({ dev, p, b }) => {
  if (dev.locked && +p.id !== dev.profile) throw Object.assign(new Error('Niet toegestaan op dit apparaat'), { status: 403 });
  profiles.setAvatar(p.id, b.avatar); return profiles.list();
});
on('GET', '/api/watchers', 'device', ({ q }) => profiles.watchers(q.get('key') || '', +q.get('profile') || 0));
on('GET', '/api/profiles', 'device', ({ dev }) => profiles.list().filter(p => !dev.locked || p.id === dev.profile));
on('POST', '/api/profiles/:id/prefs', 'device', ({ p, b }) => { profiles.setPrefs(p.id, b); return { ok: true }; });

on('GET', '/api/live/categories', 'device', async () => (await categories()).map(c => ({ ...c, channels: c.channels.map(ch => ({ ...ch, url: auth.sign(`/stream/live/${ch.id}`) })) })));
on('GET', '/api/live/nownext', 'device', async ({ q }) => {
  const ids = new Set((q.get('ids') || '').split(',').map(Number));
  const { channels } = await xtream.channels();
  return xtream.nowNext(channels.filter(c => ids.has(c.id)).slice(0, 60), epg.nowNextFor);
});
on('GET', '/api/status', 'device', async () => { const st = await status(); return Object.fromEntries(Object.entries(st.sources).map(([k, v]) => [k, v.ok])); });
on('GET', '/api/live/guide', 'device', async ({ q }) => {
  const ids = new Set((q.get('ids') || '').split(',').map(Number));
  const { channels } = await xtream.channels();
  const chs = channels.filter(c => ids.has(c.id)).slice(0, 100);
  const from = +q.get('from') || Date.now() - 3600e3, to = Math.min(+q.get('to') || from + 6 * 3600e3, from + 26 * 3600e3);
  const g = epg.grid([...new Set(chs.map(c => c.epgId).filter(Boolean))], from, to);
  return chs.map(c => ({ id: c.id, archive: c.archive, programmes: g[c.epgId] || [] }));
});
// Terugkijken: begintijd in Nederlandse tijd, zoals de aanbieder hem verwacht.
on('GET', '/api/live/catchup/:id', 'device', ({ p, q }) => {
  const start = +q.get('start'), end = +q.get('end') || start + 3600e3;
  if (!start || start > Date.now()) throw Object.assign(new Error('Dit programma is nog niet geweest'), { status: 400 });
  const f = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(start));
  const stamp = f.replace(' ', ':').replace(/:(\d{2})$/, '-$1');      // 2026-11-22:20-00
  // 10 minuten marge voor uitloop, maar nooit voorbij "nu": dan weigert de aanbieder de hele stream (pauze bij live tv).
  const minutes = Math.max(1, Math.min(Math.ceil((end - start) / 60000) + 10, Math.floor((Date.now() - start) / 60000), 600));
  return { url: auth.sign(`/stream/timeshift/${+p.id}/${stamp}/${minutes}`) };
});
on('GET', '/api/live/url/:id', 'device', ({ p }) => ({ url: auth.sign(`/stream/live/${+p.id}`) }));
// HLS voor spelers die de bron niet zelf aankunnen. src is een ondertekende /stream/-link die het apparaat al kreeg.
// Alleen een ondertekende /stream/-link die het apparaat al kreeg; geeft de echte bron terug.
function srcOf(src) {
  src = String(src || '');
  if (!src.startsWith('/stream/') || !auth.verify(src)) throw Object.assign(new Error('Link ongeldig of verlopen'), { status: 403 });
  const u = new URL(src, 'http://x'), t = target(u.pathname, u.searchParams); if (!t) throw Object.assign(new Error('Onbekend'), { status: 404 });
  return { ...t, live: u.pathname.startsWith('/stream/live/') };
}
on('POST', '/api/hls/start', 'device', async ({ b, dev }) => {
  const t = srcOf(b.src);
  const s = await hls.start({ url: t.url, headers: t.headers, live: t.live, from: +b.from || 0, dev: dev.id, low: !!b.low, audio: +b.audio || 0, hevc: b.hevc === true, ts: b.ts === true });
  return { url: `/hls/${s.id}/index.m3u8`, id: s.id, start: s.start, dur: s.dur, audio: s.audio, audioIndex: s.audioIndex, kf: s.kf, rondes: s.rondes };
});
// Sporen van een film of aflevering, en een tekstondertitel uit het bestand zelf.
on('POST', '/api/media/tracks', 'device', async ({ b }) => { const t = srcOf(b.src); if (t.live) return { audio: [], subs: [] }; return hls.tracks(t.url, t.headers); });
// Loopt er voor dit bestand een film-sessie, dan de meegelezen ondertitel (X-Deels: 1 = nog niet compleet, later opnieuw ophalen).
on('POST', '/api/media/sub', 'device', async ({ res, b }) => {
  const t = srcOf(b.src), i = +b.i || 0;
  // Net gespoeld: de nieuwe sessie start nog. Even wachten in plaats van het hele bestand apart door te lezen.
  let x = hls.sessionSub(t.url, i);
  for (let n = 0; !x && n < 40; n++) { await new Promise(r => setTimeout(r, 250)); x = hls.sessionSub(t.url, i); }
  if (x) { res.setHeader('X-Deels', x.done ? '0' : '1'); return send(res, 200, x.text, 'application/x-subrip; charset=utf-8'); }
  // Dispatcharr: nooit een tweede verbinding (die kapt de film af). Leeg antwoord, de speler probeert het later opnieuw.
  if (S('server') && t.url.startsWith(S('server'))) { res.setHeader('X-Deels', '1'); return send(res, 200, '', 'application/x-subrip; charset=utf-8'); }
  send(res, 200, await hls.subText(t.url, t.headers, i), 'application/x-subrip; charset=utf-8');
});
on('POST', '/api/hls/stop', 'device', ({ b, dev }) => { hls.stop(String(b.id || ''), dev.id); return { ok: true }; });

// services = de diensten van dit profiel (de tv weet welke er op het apparaat staan); leeg = alle diensten.
// Tips voor jou: wat lijkt op wat dit profiel keek, en wat nieuw of populair is als het past.
on('GET', '/api/foryou', 'device', async ({ q }) => {
  const prof = +q.get('profile') || 1;
  const l = await catalog.forYou(catalog.prefsOf(profileOf(prof)), await taste.voor(prof));
  return { now: l.now.map(o => withSources(o.kind)(o)), later: metVraag(l.later) };
});
on('GET', '/api/clips/channels', 'device', () => clipkanalen.voorTv());
on('GET', '/api/clips/names', 'device', ({ q }) => clips.namen({ slug: q.get('slug') }));
on('GET', '/api/services/logos', 'device', () => tmdb.logos().catch(() => ({})));
on('GET', '/api/art/:type/:id', 'device', ({ p }) => tmdb.art(p.type === 'tv' ? 'tv' : 'movie', +p.id).catch(() => ({})));
// Info van een titel. Bij Gerelateerd zetten we erbij of we het zelf hebben (Plex of IPTV), zodat de tegel dat laat zien.
on('GET', '/api/info/:type/:id', 'device', async ({ p }) => {
  const type = p.type === 'tv' ? 'tv' : 'movie', kind = type === 'tv' ? 'series' : 'movie';
  const d = await tmdb.details(type, +p.id), c = await catalog.items(kind).catch(() => null);
  const related = (d.related || []).map(x => { const o = c && c.byTmdb.get(x.tmdb); return o ? { ...x, sources: o.sources, plex: o.plex || null, vod: o.vod ? withVod(kind, o.vod) : null } : x; });
  // Series: fanart per seizoen (fanart.tv), als die er is.
  const seasonArt = type === 'tv' ? await fanart.seasons(d.tvdb).catch(() => ({})) : {};
  return { ...d, related, seasonArt };
});
// Titel zonder TMDB-nummer (sommige Plex- en IPTV-titels): op naam en jaar opzoeken, een week bewaard.
on('GET', '/api/info-find', 'device', ({ q }) => {
  const type = q.get('type') === 'tv' ? 'tv' : 'movie', title = String(q.get('title') || '').slice(0, 120), year = String(q.get('year') || '').replace(/\D/g, '').slice(0, 4);
  if (!title) return { id: 0 };
  return cached(`tmdb:find:${type}:${title.toLowerCase()}:${year}`, 7 * 86400e3, async () => ({ id: await tmdb.findId(type, title, year).catch(() => 0) || (year ? await tmdb.findId(type, title, '').catch(() => 0) : 0) }));
});
on('GET', '/api/person/:id', 'device', ({ p }) => tmdb.person(+p.id));
on('GET', '/api/plex/extras/:key', 'device', ({ p }) => plex.extras(+p.key));

// Films en series: Plex en IPTV samen (richting C: slimme rijen, genres, collecties en een raster met filters).
const withSources = kind => o => ({ ...o, vod: o.vod ? withVod(kind, o.vod) : null });
// services = de diensten van het profiel (de tv weet welke apps er staan); de voorkeuren (minimumcijfer, genres overslaan) komen uit het profiel.
const profileOf = id => profiles.list().find(x => x.id === id);
on('GET', '/api/catalog/:kind/overview', 'device', async ({ p, q }) => {
  const o = await catalog.overview(kindOf(p.kind), catalog.prefsOf(profileOf(+q.get('profile'))), await taste.voor(+q.get('profile') || 1));
  return { ...o, newest: o.newest.map(withSources(p.kind)) };
});
on('GET', '/api/catalog/:kind/browse', 'device', async ({ p, q }) => {
  const f = Object.fromEntries(['genre', 'src', 'cat', 'sort', 'alles', 'offset'].map(k => [k, q.get(k) || '']));
  const o = await catalog.browse(kindOf(p.kind), f, catalog.prefsOf(profileOf(+q.get('profile'))));
  return { ...o, items: o.items.map(withSources(p.kind)) };
});
on('GET', '/api/vod/:kind/url/:id', 'device', ({ p, q }) => ({ url: auth.sign(`/stream/${kindOf(p.kind)}/${+p.id}.${safeExt(q.get('ext'))}`) }));

on('GET', '/api/plex/play/:key', 'device', ({ p, q }) => plex.playItem(+p.key, profiles.plexToken(+q.get('profile') || 1)));

// Zoeken: de gids (zenders, nu, straks, terug), je eigen films en series (Plex en IPTV) en YouTube (live, straks en video's).
// Lukt YouTube niet (sleutel, dagquota), dan komt error mee zodat de tv dat kan melden.
on('GET', '/api/search', 'device', async ({ q }) => {
  const s = (q.get('q') || '').trim(); if (s.length < 2) return {};
  const [own, guide, yt] = await Promise.all([catalog.search(s).catch(() => []), epg.searchGuide(s).catch(() => ({})), youtube.search(s).catch(() => ({ live: [], upcoming: [], videos: [], error: true }))]);
  return { guide, titles: own.map(o => withSources(o.kind)(o)), more: metVraag(await catalog.elsewhere(s, own).catch(() => [])), youtube: yt };
});
// Titels die je niet hebt: asked = al klaargezet.
function metVraag(l) { const g = requests.gevraagd(); return l.map(o => (g.has((o.kind === 'series' ? 'tv' : 'movie') + o.tmdb) ? { ...o, asked: true } : o)); }
// Klaarzetten in Radarr en Sonarr. Een vastgezet apparaat vraagt altijd als zijn eigen profiel.
const wie = (dev, id) => (dev.locked && dev.profile ? dev.profile : +id || 1);
on('GET', '/api/requests', 'device', async ({ dev, q }) => ({ boss: requests.magAlles(wie(dev, q.get('profile'))), list: await Promise.all((await requests.lijst()).map(async x => {
  // Staat hij al in Plex of op IPTV, dan opent de tegel meteen de titel die je kunt afspelen.
  const kind = x.type === 'tv' ? 'series' : 'movie', o = (await catalog.items(kind).catch(() => null))?.byTmdb.get(x.tmdb);
  return { ...x, plex: o?.plex || null, vod: o?.vod ? withVod(kind, o.vod) : null };
})) }));
on('GET', '/api/requests/title', 'device', ({ q }) => requests.titel(q.get('type') === 'tv' ? 'tv' : 'movie', Math.trunc(+q.get('tmdb')) || 0));
// Akkoord of Afwijzen vanaf de telefoon, doorgegeven door Home Assistant. Open, maar alleen met een code die deze server zelf ondertekende.
on('POST', '/api/requests/antwoord', 'open', async ({ b }) => { const r = await requests.antwoord(b.code); auth.audit('telefoon', r.tekst); return r; });
on('POST', '/api/admin/melding', 'admin', async () => ({ error: await stuur({ soort: 'klaar', tag: 'sjuul_test', titel: 'Sjuul TV', tekst: 'De meldingen werken', plaatje: '' }) }));
on('POST', '/api/requests', 'device', async ({ dev, b }) => {
  const r = await requests.vraagAan(wie(dev, b.profile), b);
  auth.audit(dev.name, 'klaargezet: ' + r.request.title); return r;
});
on('POST', '/api/requests/:id', 'device', async ({ dev, p, b }) => {
  const t = await requests.besluit(wie(dev, b.profile), p.id, String(b.do || '')); auth.audit(dev.name, `klaarzetten, ${b.do}: ${t}`); return { ok: true };
});
// Laatst gezocht (per profiel)
on('GET', '/api/searches', 'device', ({ q }) => searches.list(+q.get('profile') || 1));
on('POST', '/api/searches', 'device', ({ b }) => { searches.add(+b.profile || 1, b.q); return { ok: true }; });
on('DELETE', '/api/searches', 'device', ({ q }) => { searches.remove(+q.get('profile') || 1, q.get('q') || ''); return searches.list(+q.get('profile') || 1); });

// src (de ondertekende /stream/-link) is optioneel: dan zoeken we ook op de vingerafdruk van het bestand.
on('GET', '/api/subs/search', 'device', async ({ q }) => {
  let hash = '';
  if (q.get('src')) { try { const t = srcOf(q.get('src')); if (!t.live) hash = await subs.movieHash(t.url, t.headers); } catch {} }
  return subs.search({ ...Object.fromEntries(q), hash });
});
// Met src: gelijkzetten met een ondertitel die in het bestand zelf zit (zie subsync.js). Lukt dat niet, dan de ondertitel zoals hij is.
const synced = new Map();
on('GET', '/api/subs/file/:id', 'device', async ({ res, p, q }) => {
  let txt = await subs.download(+p.id), how = 'niet';
  if (q.get('src')) {
    try {
      const t = srcOf(q.get('src')), key = p.id + '|' + t.url;
      if (!t.live) {
        if (!synced.has(key)) {
          let done = null, why = '', partial = false;
          const mi = await hls.mediaInfo(t.url, t.headers), ext = parseSrt(txt);
          for (const sub of mi.subs.filter(x => x.text && !/forced|geforceerd/i.test(x.title)).slice(0, 2)) {
            // Twee stukken van 4 minuten, op 15% en 70%: genoeg zinnen voor verschuiving en snelheid, en snel gelezen
            // (10 minuten uit een groot 4K-bestand kostte een minuut). Korte bestanden: alles.
            // Loopt de film al (Dispatcharr: maar één verbinding), dan de meegelezen ondertitel als maatstaf, niet nog een verbinding.
            const live = S('server') && t.url.startsWith(S('server')) ? hls.sessionSub(t.url, sub.i) : null;   // alleen bij Dispatcharr; Plex mag meerdere verbindingen
            const parts = live ? [live.text] : mi.dur > 1200 ? await Promise.all([0.15, 0.7].map(x => hls.subPart(t.url, t.headers, sub.i, Math.round(mi.dur * x), 240)))
              : [await hls.subPart(t.url, t.headers, sub.i, 0, Math.ceil(mi.dur) || 1200)];
            const ref = parts.flatMap(x => parseSrt(x).map(c => c.s)), f = fit(ref, ext.map(c => c.s));
            if (!f && live && !live.done) { partial = true; continue; }   // nog te weinig binnen: niet onthouden, later opnieuw
            if (f) { done = { f, txt: Math.abs(f.offset) > 0.05 || f.scale !== 1 ? toSrt(shift(ext, f)) : txt }; break; }
            why = `spoor ${sub.i}: ${fit.last}`;
          }
          if (!mi.subs.some(x => x.text)) why = 'geen tekstondertitel in het bestand';
          if (!partial || done) { synced.set(key, done || { why }); if (synced.size > 100) synced.delete(synced.keys().next().value); }
        }
        const d = synced.get(key);
        if (!d) how = 'nog niet: de film komt nog binnen';
        else if (d.why != null) how = 'niet: ' + d.why;
        else { txt = d.txt; how = `${d.f.offset >= 0 ? '+' : ''}${d.f.offset.toFixed(2)} s, snelheid ${d.f.scale.toFixed(4)}, ${d.f.hits} van ${d.f.of} zinnen`; }
      }
    } catch (e) { how = 'niet: ' + e.message; }
  }
  res.setHeader('X-Gelijkgezet', encodeURIComponent(how));
  send(res, 200, txt, 'application/x-subrip; charset=utf-8');
});

on('POST', '/api/progress', 'device', ({ b }) => { profiles.progress(+b.profile || 1, b); return { ok: true }; });
on('GET', '/api/position', 'device', async ({ q }) => {
  const prof = +q.get('profile') || 1;
  await profiles.fillPlexIdent(prof).catch(() => {});
  return profiles.position(prof, q.get('key') || '', +q.get('tmdb') || 0, +q.get('s') || 0, +q.get('e') || 0);
});
on('GET', '/api/continue', 'device', async ({ q }) => (await profiles.continueWatching(+q.get('profile') || 1)).map(withUrl));
on('POST', '/api/continue/hide', 'device', ({ b }) => { profiles.hide(+b.profile || 1, String(b.key || '')); return { ok: true }; });
on('POST', '/api/watched', 'device', ({ b }) => { profiles.setWatched(+b.profile || 1, Array.isArray(b.items) ? b.items : [], !!b.on); return { ok: true }; });
on('GET', '/api/watched', 'device', ({ q }) => q.get('key') ? { on: profiles.isWatched(+q.get('profile') || 1, q.get('key')) } : profiles.watchedList(+q.get('profile') || 1));
on('GET', '/api/show', 'device', ({ q }) => {
  const plexKey = +q.get('plex') || 0, vodId = +q.get('vod') || 0;
  if (!plexKey && !vodId) throw Object.assign(new Error('Geen serie opgegeven'), { status: 400 });
  return profiles.showState(+q.get('profile') || 1, plexKey ? { plex: plexKey } : { vod: vodId });
});
// Al gezien op Netflix, SkyShowtime, in de bioscoop: telt mee voor de kijktips. En apps over één genre (WithLove).
const soort = t => (t === 'tv' ? 'tv' : 'movie'), nr = x => { const n = Math.trunc(+x) || 0; if (n <= 0) throw Object.assign(new Error('Deze titel heeft geen TMDB-nummer'), { status: 400 }); return n; };
on('GET', '/api/seen', 'device', ({ dev, q }) => ({ on: taste.alGezien(wie(dev, q.get('profile')), soort(q.get('type')), nr(q.get('tmdb'))) }));
on('POST', '/api/seen', 'device', async ({ dev, b }) => { await taste.zetGezien(wie(dev, b.profile), soort(b.type), nr(b.tmdb), !!b.on); return { on: !!b.on }; });
on('POST', '/api/app-open', 'device', ({ dev, b }) => { taste.appOpen(wie(dev, b.profile), String(b.app || '')); return { ok: true }; });
on('GET', '/api/mylist', 'device', ({ q }) => profiles.mylist(+q.get('profile') || 1));
on('POST', '/api/mylist', 'device', ({ b }) => ({ inList: profiles.toggleList(+b.profile || 1, b.key, b.meta) }));
on('GET', '/api/favorites', 'device', ({ q }) => profiles.favorites(+q.get('profile') || 1));
on('PUT', '/api/favorites', 'device', ({ b }) => { profiles.setFavorites(+b.profile || 1, b.channels); return { ok: true }; });

const kindOf = k => (k === 'series' ? 'series' : 'movie');
const safeExt = e => (/^\w{2,5}$/.test(e || '') ? e : 'mp4');
const withVod = (kind, i) => ({ ...i, url: kindOf(kind) === 'movie' ? auth.sign(`/stream/movie/${+i.id}.${safeExt(i.ext)}`) : '' });
const withUrl = i => (i.kind === 'series' && i.id && !String(i.key).startsWith('plex:') ? { ...i, url: auth.sign(`/stream/series/${+i.id}.${safeExt(i.ext)}`) } : i);

// Het webadres van tv-serverr (met een naam en https), onthouden zodra een gekoppeld apparaat of beheerder er langs komt.
// De Samsung heeft het nodig voor MTV: YouTube weigert veel clips als de speler op een kaal IP-adres staat (fout 150).
function onthoudAdres(req) {
  const h = String(req.headers.host || '').toLowerCase();
  if (req.headers['x-forwarded-proto'] !== 'https' || !/^(?=.{4,100}$)([a-z0-9-]+\.)+[a-z]{2,}$/.test(h)) return;
  if (S('webAdres') !== 'https://' + h) setSettings({ webAdres: 'https://' + h });
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), ip = ipOf(req);
  try {
    // Streams en plaatjes: alleen met een geldige handtekening.
    if (u.pathname.startsWith('/stream/') || u.pathname.startsWith('/img/')) {
      if (!['GET', 'HEAD'].includes(req.method) || !auth.verify(req.url)) return send(res, 403, { error: 'Link ongeldig of verlopen' });
      const t = target(u.pathname, u.searchParams); if (!t) return send(res, 404, { error: 'Onbekend' });
      return pipe(req, res, t.url, t.headers);
    }
    if (u.pathname.startsWith('/api/')) {
      const r = routes.find(r => r.method === req.method && r.re.test(u.pathname));
      if (!r) return send(res, 404, { error: 'Onbekend' });
      let dev = null;
      if (r.level === 'device') {
        // App: sleutel in een header. Webversie: sleutel in de cookie, plus een eigen header die een andere website niet kan meesturen.
        const viaCookie = !req.headers['x-thuis-key'], key = viaCookie ? auth.cookie(req, 'sjuul') : req.headers['x-thuis-key'];
        if (viaCookie && key && req.headers['x-thuis'] !== '1') return send(res, 403, { error: 'Geweigerd' });
        dev = auth.deviceFor(key, ip); if (!dev) return send(res, 401, { error: 'Dit apparaat is niet gekoppeld' });
      }
      let me = null;
      if (r.level === 'admin') {
        me = auth.userFor(req); if (!me) return send(res, 401, { error: 'Niet ingelogd' });
        // Extra header: een andere website kan die niet meesturen zonder dat de browser eerst toestemming vraagt.
        if (req.method !== 'GET' && req.headers['x-thuis'] !== '1') return send(res, 403, { error: 'Geweigerd' });
      }
      if (dev || me) onthoudAdres(req);
      const b = ['POST', 'PUT'].includes(req.method) ? await body(req) : {};
      const out = await r.fn({ req, res, dev, me, b, q: u.searchParams, p: r.re.exec(u.pathname).groups || {} });
      if (!res.headersSent && !res.destroyed) send(res, 200, out ?? {});   // destroyed: de tv is weggegaan tijdens het wachten (cast.js)
      return;
    }
    if (u.pathname.startsWith('/hls/')) {
      const [, , id, name] = u.pathname.split('/'), x = hls.file(id, name);
      if (!x) return send(res, 404, { error: 'Onbekend' });
      if (!name.endsWith('.m3u8')) { res.writeHead(200, { 'Content-Type': name.endsWith('.ts') ? 'video/mp2t' : 'video/mp4', 'Cache-Control': 'max-age=3600' }); return fs.createReadStream(x.f).pipe(res); }
      // Film of aflevering: de lijst groeit nog tijdens het omzetten; zeg de speler dat hij vooraan moet beginnen, niet bij het nieuwste stuk.
      // Bij TS (Samsung) die tag weglaten: oude AVPlay-parser; een EVENT-lijst begint daar vanzelf vooraan.
      const list = x.list ?? fs.readFileSync(x.f, 'utf8');
      return send(res, 200, (x.live || x.ts) ? list : list.replace('#EXTM3U\n', '#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES\n'), 'application/vnd.apple.mpegurl');
    }
    if (u.pathname.startsWith('/photo/')) {
      const f = profiles.photoPath(u.pathname.slice(7));
      if (!f || !auth.verify(req.url) || !fs.existsSync(f)) return send(res, 404, { error: 'Onbekend' });
      return file(res, path.dirname(f), path.basename(f));
    }
    if (u.pathname.startsWith('/avatars/') && file(res, PUBLIC, u.pathname)) return;
    if (u.pathname.startsWith('/foto/')) {
      const [, , n, name] = u.pathname.split('/'), f = photos.file(n, name);
      if (!f || !auth.verify(req.url)) return send(res, 404, { error: 'Onbekend' });
      return file(res, path.dirname(f), path.basename(f));
    }
    if (u.pathname === '/beheer' || u.pathname === '/') { res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'"); if (file(res, PUBLIC, 'beheer.html')) return; }
    // Kort adres voor de webversie (iPhone, iPad, browser).
    if (u.pathname === '/web' || u.pathname === '/web/') { res.writeHead(302, { Location: '/app/telefoon.html' }); return res.end(); }
    if (u.pathname.startsWith('/app/') && file(res, WEB, u.pathname.slice(5) || 'index.html')) return;
    if (u.pathname.startsWith('/app-test/') && file(res, screens.TEST, u.pathname.slice(10) || 'index.html')) return;
    send(res, 404, 'Niet gevonden', 'text/plain; charset=utf-8');
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: e.message || 'Fout' });
    if (!e.status) console.error(new Date().toISOString(), req.method, u.pathname, e.message);
  }
});
server.listen(PORT, () => console.log(`tv-serverr ${VERSION} luistert op poort ${PORT}`));

// Catalogus (Plex en IPTV) meteen vullen, dan is de eerste tv die aangaat niet traag.
setTimeout(() => catalog.warm(), 3000);
// Testschermen (Samsung op het testkanaal): bij start en elke 10 minuten kijken of er een nieuwe testversie is.
setTimeout(() => screens.refreshTest(), 20e3);
setInterval(() => screens.refreshTest(), 10 * 60e3);
// Eigen MTV-kanalen die nog leeg zijn alvast vullen.
setTimeout(() => clipkanalen.vulLege(slug => clips.namen({ slug })).catch(e => console.error('MTV-kanalen:', e.message)), 30e3);
// Gids bij start en elke 6 uur verversen.
setTimeout(() => epg.refresh(), 5000);
setInterval(() => epg.refresh(), 6 * 3600e3);
// TMDB-gegevens (genres, cijfers) voor alle titels: rustig op de achtergrond.
// Daarna elk uur, tot alles binnen is; ook de IMDb-cijfers (binnen de daglimiet van OMDb).
setTimeout(() => catalog.enrich().catch(() => {}), 120e3);
setInterval(() => catalog.enrich().catch(() => {}), 3600e3);
// Land kiezen: OPNsense vergeet zijn externe aliassen bij een herstart. Elke 5 minuten alles terugzetten zoals het hoort.
setTimeout(() => vpn.sync().catch(e => console.error('vpn sync:', e.message)), 15e3);
setInterval(() => vpn.sync().catch(e => console.error('vpn sync:', e.message)), 5 * 60e3);
// Kijktips: per profiel alvast uitrekenen (daarna ververst het zichzelf als iemand kijkt).
setTimeout(() => taste.warm(), 45e3);
// Klaarzetten: wachtende verzoeken, wat er binnen is en het volgende seizoen.
setTimeout(() => requests.ronde(), 60e3);
setInterval(() => requests.ronde(), 10 * 60e3);
process.on('SIGTERM', () => { hls.stopAll(); server.close(); db.close(); process.exit(0); });
