// Schermen voor apparaten die ze zelf bewaren en op de achtergrond bijwerken (de Samsung-versie).
// Gewoon kanaal: de schermen in dit image (tak main). Testkanaal: de schermen van de laatste testversie,
// die de server zelf ophaalt uit de GitHub-release "test" (openbaar, geen sleutel nodig). Per apparaat te kiezen op de beheerpagina.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { db } from './db.js';

export const WEB = path.resolve(new URL('../../shared/web', import.meta.url).pathname);
export const TEST = path.join(process.env.THUIS_DATA || '/data', 'web-test');
const RELEASE = 'https://api.github.com/repos/mnrgrrt/tv-launcher/releases/tags/test', ASSET = 'sjuul-web.tar.gz', MAX = 30e6;
const MARK = '.versie';

const hasTest = () => fs.existsSync(path.join(TEST, 'index.html'));
/**
 * De schermen voor dit apparaat: index.html plus de stijlen en scripts die erin staan, met een versie (vingerafdruk).
 * Heeft het apparaat die versie al (have), dan alleen de versie terug. base = waar plaatjes, lettertypes enz. staan.
 */
export function bundle(channel, have) {
  const test = channel === 'test' && hasTest(), dir = test ? TEST : WEB, base = test ? '/app-test/' : '/app/';
  const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  const names = [...html.matchAll(/(?:href|src)="([\w./-]+\.(?:css|js))"/g)].map(m => m[1]).filter(n => !n.includes('..') && !n.startsWith('/'));
  const files = { 'index.html': html };
  for (const n of names) files[n] = fs.readFileSync(path.join(dir, n), 'utf8');
  const version = crypto.createHash('sha1').update(base + JSON.stringify(files)).digest('hex').slice(0, 12);
  return version === String(have || '') ? { version, base } : { version, base, files };
}

// ---------- testkanaal: schermen van GitHub ophalen ----------
let last = { mark: '', at: 0, error: '' };
try { last.mark = fs.readFileSync(path.join(TEST, MARK), 'utf8'); } catch {}
export const testStatus = () => ({ ...last, used: !!db.prepare("SELECT 1 FROM devices WHERE channel = 'test'").get() });

/** Nieuwe testschermen ophalen als er een apparaat op het testkanaal staat en de release nieuwer is. */
export async function refreshTest() {
  if (!testStatus().used) return;
  try {
    const head = { 'User-Agent': 'tv-serverr', Accept: 'application/vnd.github+json' };
    const r = await fetch(RELEASE, { headers: head, signal: AbortSignal.timeout(20e3) });
    if (!r.ok) throw new Error(r.status === 403 || r.status === 429 ? 'GitHub-limiet bereikt, straks opnieuw' : 'GitHub gaf ' + r.status);
    const a = ((await r.json()).assets || []).find(x => x.name === ASSET);
    if (!a) throw new Error(`${ASSET} staat niet in de testrelease`);
    const mark = `${a.updated_at} ${a.size}`;
    if (mark !== last.mark || !hasTest()) {
      if (a.size > MAX) throw new Error('testschermen te groot');
      const d = await fetch(a.browser_download_url, { headers: { 'User-Agent': 'tv-serverr' }, signal: AbortSignal.timeout(60e3) });
      if (!d.ok) throw new Error('downloaden gaf ' + d.status);
      install(untar(zlib.gunzipSync(Buffer.from(await d.arrayBuffer()), { maxOutputLength: MAX })), mark);
      last.mark = mark;
      console.log('testschermen bijgewerkt:', mark);
    }
    last = { ...last, at: Date.now(), error: '' };
  } catch (e) {
    last = { ...last, at: Date.now(), error: e.message };
    console.error('testschermen:', e.message);
  }
}
// Eerst in een nieuwe map uitpakken, dan in één keer omwisselen: een tv die net laadt krijgt nooit een halve set.
function install(files, mark) {
  const tmp = TEST + '.nieuw', old = TEST + '.oud';
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const f of files) {
    const to = path.join(tmp, f.name);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, f.data);
  }
  if (!fs.existsSync(path.join(tmp, 'index.html'))) throw new Error('geen index.html in de testschermen');
  fs.writeFileSync(path.join(tmp, MARK), mark);
  fs.rmSync(old, { recursive: true, force: true });
  if (fs.existsSync(TEST)) fs.renameSync(TEST, old);
  fs.renameSync(tmp, TEST);
  fs.rmSync(old, { recursive: true, force: true });
}
/** Gewone bestanden uit een tar (ustar). Alleen nette namen binnen de map; mappen, links en de rest slaan we over. */
export function untar(b) {
  const out = [];
  for (let o = 0; o + 512 <= b.length;) {
    const h = b.subarray(o, o + 512);
    if (h[0] === 0) break;
    const str = (s, e) => h.subarray(s, e).toString('utf8').replace(/\0[\s\S]*$/, '');
    const prefix = str(345, 500), size = parseInt(str(124, 136).trim() || '0', 8), type = h[156];
    const name = ((prefix ? prefix + '/' : '') + str(0, 100)).replace(/^(\.\/)+/, '');
    o += 512;
    if ((type === 48 || type === 0) && /^[\w-][\w./-]*$/.test(name) && !name.split('/').includes('..')) out.push({ name, data: b.subarray(o, o + size) });
    o += Math.ceil(size / 512) * 512;
  }
  return out;
}
