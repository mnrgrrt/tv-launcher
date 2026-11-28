// Land kiezen per tv via NordVPN in OPNsense.
// Hoe het werkt:
// - OPNsense heeft één WireGuard-tunnel naar NordVPN (peer "NordVPN") en één alias "SjuulTV_VPN" (type External (advanced)).
//   Een regel stuurt het internetverkeer van die alias door de tunnel. Thuisverkeer (Plex, tv-serverr) blijft lokaal.
// - Per tv: aan (adres in de alias) of uit (Nederland, gewoon via thuis).
// - Het land is voor alle tv's op VPN hetzelfde: NordVPN geeft elke tunnel hetzelfde binnenadres (10.5.0.2),
//   dus OPNsense kan er maar één tegelijk aan. Ander land = de peer naar een NordVPN-server in dat land omzetten.
// - Na elke wissel kappen we de open verbindingen van de tv's af, zodat alles meteen de nieuwe route neemt.
// - OPNsense vergeet een externe alias bij een herstart; elke 5 minuten zetten we de alias terug zoals het hoort.
import http from 'node:http';
import tls from 'node:tls';
import net from 'node:net';
import crypto from 'node:crypto';
import { db, S, cached } from './db.js';
import { json } from './http.js';

try { db.exec("ALTER TABLE devices ADD COLUMN vpn_ip TEXT DEFAULT ''"); } catch {}   // vast adres van de tv ('' = geen landkeuze op dit apparaat)
try { db.exec("ALTER TABLE devices ADD COLUMN vpn TEXT DEFAULT ''"); } catch {}      // '' = Nederland, '1' = via de VPN
db.exec('CREATE TABLE IF NOT EXISTS vpn_known (ip TEXT PRIMARY KEY)');               // adressen die tv-serverr zelf beheert: alleen die ruimt sync() op

export const ALIAS = 'SjuulTV_VPN', PEER = 'NordVPN';
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** Alleen een gewoon IPv4-adres in het thuisnetwerk. */
export function goodIp(ip) {
  ip = String(ip || '').trim();
  if (!ip) return '';
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m || m.slice(1).some(x => +x > 255)) throw err('Geen geldig IPv4-adres');
  const [a, b] = [+m[1], +m[2]];
  if (!(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) throw err('Alleen een adres in het thuisnetwerk (192.168.x.x, 10.x.x.x of 172.16-31.x.x)');
  return m.slice(1).map(Number).join('.');
}

/** Landen uit de instelling "Naam=CODE; Naam=CODE" (landcode met twee letters, zoals US of GB). */
export function lands() {
  const out = [];
  for (const part of String(S('vpnLands') || '').split(/[;\n]/)) {
    const i = part.indexOf('='); if (i < 1) continue;
    const name = part.slice(0, i).trim().slice(0, 30), code = part.slice(i + 1).trim().toUpperCase();
    if (name && /^[A-Z]{2}$/.test(code) && code !== 'NL' && !out.some(l => l.code === code)) out.push({ code, name });
  }
  return out;
}
const configured = () => !!(S('opnUrl') && S('opnKey') && S('opnSecret') && lands().length);
const tunnelLand = () => db.prepare("SELECT value FROM settings WHERE key = '_vpnland'").get()?.value || '';
const setTunnelLand = c => db.prepare("INSERT INTO settings (key, value) VALUES ('_vpnland', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(c);
const nameOf = code => lands().find(l => l.code === code)?.name || code;

// ---------- OPNsense-API ----------
// OPNsense heeft meestal een eigen (zelf ondertekend) certificaat. Dan vergelijken we de vingerafdruk met de instelling.
// Eerst de TLS-verbinding opbouwen en het certificaat controleren; pas daarna gaat de sleutel over de lijn.
// Staat de vingerafdruk nog leeg en vertrouwt Node het certificaat niet, dan weigeren we en tonen we de vingerafdruk.
const fp = cert => (cert?.raw ? crypto.createHash('sha256').update(cert.raw).digest('hex').toUpperCase().match(/../g).join(':') : '');
const clean = s => String(s || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
function connect(base) {
  const want = clean(S('opnFinger'));
  return new Promise((resolve, reject) => {
    const so = tls.connect({ host: base.hostname, port: +base.port || 443, servername: net.isIP(base.hostname) ? undefined : base.hostname, rejectUnauthorized: false });
    so.setTimeout(8000, () => so.destroy(err('OPNsense reageert niet (time-out)', 502)));
    so.once('error', e => reject(e.status ? e : err('OPNsense niet bereikbaar (' + (e.code || e.message) + ')', 502)));
    so.once('secureConnect', () => {
      const f = fp(so.getPeerCertificate());
      if (want ? clean(f) === want : so.authorized) return resolve(so);
      so.destroy();
      reject(err(want ? 'Certificaat van OPNsense klopt niet met de vingerafdruk. Nu: ' + f : 'OPNsense heeft een eigen certificaat. Controleer en vul deze vingerafdruk in: ' + f, 502));
    });
  });
}
async function opn(method, path, body) {
  const base = new URL(S('opnUrl'));
  if (base.protocol !== 'https:') throw err('OPNsense-adres moet met https:// beginnen', 500);
  const so = await connect(base), data = body ? JSON.stringify(body) : '';
  return new Promise((resolve, reject) => {
    const req = http.request({
      createConnection: () => so, host: base.host, path: base.pathname.replace(/\/+$/, '') + path, method,
      headers: { Host: base.host, Accept: 'application/json', Authorization: 'Basic ' + Buffer.from(`${S('opnKey')}:${S('opnSecret')}`).toString('base64'),
        Connection: 'close', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) }
    }, res => {
      let t = ''; res.setEncoding('utf8'); res.on('data', c => { if (t.length < 2e6) t += c; });
      res.on('end', () => {
        if (res.statusCode === 401 || res.statusCode === 403) return reject(err('OPNsense weigert de API-sleutel (fout ' + res.statusCode + ')', 502));
        if (res.statusCode >= 400) return reject(err('Fout ' + res.statusCode + ' bij OPNsense', 502));
        try { resolve(t ? JSON.parse(t) : {}); } catch { reject(err('Onverwacht antwoord van OPNsense', 502)); }
      });
    });
    req.on('error', e => reject(e.status ? e : err('OPNsense: ' + (e.code || e.message), 502)));
    req.end(data);
  });
}
async function members() {
  const r = await opn('GET', `/api/firewall/alias_util/list/${ALIAS}`);
  return new Set((r.rows || []).map(x => String(x.ip || x.address || '').replace(/\/32$/, '')));
}
async function add(ip) { const r = await opn('POST', `/api/firewall/alias_util/add/${ALIAS}`, { address: ip }); if (r.status && !/done|ok/i.test(r.status)) throw err('OPNsense: ' + r.status, 502); }
const del = ip => opn('POST', `/api/firewall/alias_util/delete/${ALIAS}`, { address: ip });
const killStates = ip => opn('POST', '/api/diagnostics/firewall/kill_states', { filter: ip }).catch(() => ({}));

// De peer "NordVPN" in OPNsense. get_client geeft keuzelijsten als { sleutel: { selected } }; voor set_client weer platslaan.
async function peer() {
  const r = await opn('POST', '/api/wireguard/client/search_client', { current: 1, rowCount: 50, searchPhrase: PEER });
  const row = (r.rows || []).find(x => x.name === PEER);
  if (!row) throw err(`Peer "${PEER}" niet gevonden in OPNsense (VPN, WireGuard, Peers)`, 502);
  const g = await opn('GET', `/api/wireguard/client/get_client/${row.uuid}`);
  const flat = {};
  for (const [k, v] of Object.entries(g.client || {})) flat[k] = v && typeof v === 'object' ? Object.entries(v).filter(([, o]) => o && o.selected).map(([key]) => key).join(',') : v;
  return { uuid: row.uuid, client: flat };
}

// ---------- NordVPN: een aanbevolen WireGuard-server in een land (openbare lijst, geen sleutel nodig) ----------
async function nordServer(code) {
  const countries = await cached('nord:countries', 7 * 86400e3, () => json('https://api.nordvpn.com/v1/servers/countries', { timeout: 10000, what: 'NordVPN' }));
  const c = (countries || []).find(x => x.code === code);
  if (!c) throw err('NordVPN kent het land ' + code + ' niet', 502);
  const list = await json(`https://api.nordvpn.com/v1/servers/recommendations?filters[country_id]=${c.id}&filters[servers_technologies][identifier]=wireguard_udp&limit=3`, { timeout: 10000, what: 'NordVPN' });
  for (const s of list || []) {
    const wg = (s.technologies || []).find(t => t.identifier === 'wireguard_udp');
    const key = wg && (wg.metadata || []).find(m => m.name === 'public_key')?.value;
    if (s.station && net.isIPv4(s.station) && key) return { ip: s.station, key, host: s.hostname };
  }
  throw err('Geen NordVPN-server met WireGuard gevonden in ' + nameOf(code), 502);
}
/** De tunnel naar een server in dit land omzetten (alleen als hij daar nog niet staat). */
async function moveTunnel(code) {
  if (tunnelLand() === code) return false;
  const [s, p] = await Promise.all([nordServer(code), peer()]);
  const r = await opn('POST', `/api/wireguard/client/set_client/${p.uuid}`, { client: { ...p.client, serveraddress: s.ip, serverport: '51820', pubkey: s.key } });
  if (r.result && r.result !== 'saved') throw err('OPNsense bewaart de peer niet: ' + JSON.stringify(r.validations || r.result).slice(0, 150), 502);
  await opn('POST', '/api/wireguard/service/reconfigure', {});
  setTunnelLand(code);
  console.log('vpn: tunnel naar', s.host);
  return true;
}

// ---------- voor tv's en beheer ----------
const devRow = id => db.prepare('SELECT id, name, vpn_ip, vpn FROM devices WHERE id = ?').get(+id);
const onVpn = () => db.prepare("SELECT id, name, vpn_ip FROM devices WHERE vpn_ip != '' AND vpn = '1'").all();

/** Wat de tv moet weten: mag hij een land kiezen, welke landen, wat staat aan, en welke andere tv's meewisselen. */
export function forDevice(dev) {
  const d = devRow(dev.id), on = configured() && !!d?.vpn_ip;
  if (!on) return { enabled: false, current: '', name: '', lands: [], others: [] };
  const cur = d.vpn === '1' ? tunnelLand() : '';
  return { enabled: true, current: cur, name: cur ? nameOf(cur) : 'Nederland', lands: [{ code: '', name: 'Nederland' }, ...lands()],
    others: onVpn().filter(x => x.id !== d.id).map(x => x.name) };
}

let busy = Promise.resolve();   // één wissel tegelijk, zodat twee tv's elkaar niet in de weg zitten
export function choose(dev, code) {
  code = String(code || '').toUpperCase();
  const d = devRow(dev.id);
  if (!configured()) throw err('Land kiezen is niet ingesteld op tv-serverr', 409);
  if (!d?.vpn_ip) throw err('Land kiezen staat niet aan voor dit apparaat', 403);
  if (code && !lands().some(l => l.code === code)) throw err('Onbekend land');
  const run = busy.then(async () => {
    if (!code) {
      if ((await members()).has(d.vpn_ip)) await del(d.vpn_ip);
      db.prepare("UPDATE devices SET vpn = '' WHERE id = ?").run(d.id);
      await killStates(d.vpn_ip);
    } else {
      // Ander land: de tunnel wisselt, dus ook de andere tv's op VPN krijgen een nieuwe route.
      const moved = await moveTunnel(code);
      if (!(await members()).has(d.vpn_ip)) await add(d.vpn_ip);
      db.prepare("UPDATE devices SET vpn = '1' WHERE id = ?").run(d.id);
      for (const x of moved ? onVpn() : [d]) await killStates(x.vpn_ip);
    }
    return forDevice(dev);
  });
  busy = run.catch(() => {});
  return run;
}

/** Beheer: vast adres van een apparaat. Leeg = geen landkeuze; het adres gaat dan uit de alias. */
export async function setIp(id, ip) {
  const d = devRow(id); if (!d) throw err('Onbekend apparaat', 404);
  ip = goodIp(ip);
  const dup = ip && db.prepare('SELECT name FROM devices WHERE vpn_ip = ? AND id != ?').get(ip, d.id);
  if (dup) throw err('Dat adres hoort al bij ' + dup.name);
  if (d.vpn_ip && d.vpn_ip !== ip && configured()) { await del(d.vpn_ip).catch(() => {}); await killStates(d.vpn_ip); }
  db.prepare("UPDATE devices SET vpn_ip = ?, vpn = '' WHERE id = ?").run(ip, d.id);
}

/** Proef voor de beheerpagina: alias en peer bestaan, en wat erin staat. */
export async function test() {
  if (!S('opnUrl') || !S('opnKey') || !S('opnSecret')) return { ok: false, error: 'OPNsense-adres, sleutel en geheim invullen' };
  if (!lands().length) return { ok: false, error: 'Nog geen landen ingesteld (bijvoorbeeld: Verenigde Staten=US)' };
  try {
    const m = await members().catch(e => { throw err(`Alias ${ALIAS}: ${e.message}`, e.status); });
    const p = await peer();
    return { ok: true, members: [...m], peer: p.client.serveraddress || '', land: tunnelLand() ? nameOf(tunnelLand()) : '' };
  } catch (e) { return { ok: false, error: e.message }; }
}

/** De alias weer zoals in de database (na een herstart van OPNsense is een externe alias leeg). */
export async function sync() {
  if (!configured()) return;
  const want = new Set(onVpn().map(x => x.vpn_ip)), mine = new Set(db.prepare("SELECT vpn_ip FROM devices WHERE vpn_ip != ''").all().map(x => x.vpn_ip));
  const has = await members();
  for (const ip of want) if (!has.has(ip)) await add(ip);
  // Wat tv-serverr ooit zelf beheerde en nu niet meer op VPN hoort: eruit. Wat Gerry zelf in de alias zet, blijft staan.
  const known = new Set(db.prepare('SELECT ip FROM vpn_known').all().map(x => x.ip));
  for (const ip of has) if (!want.has(ip) && (mine.has(ip) || known.has(ip))) { await del(ip); await killStates(ip); }
  db.prepare('DELETE FROM vpn_known').run();
  for (const ip of mine) db.prepare('INSERT OR IGNORE INTO vpn_known (ip) VALUES (?)').run(ip);
}
