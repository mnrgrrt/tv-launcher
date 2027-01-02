// Smaak per profiel: welke genres iemand kijkt. Uit wat er in Thuis gekeken is, Mijn lijst en een eenmalig
// geïmporteerde kijkgeschiedenis (Netflix). Alleen titels en genres worden bewaard, het bestand zelf niet.
import { db } from './db.js';
import { pool } from './http.js';
import * as tmdb from './tmdb.js';

db.exec('CREATE TABLE IF NOT EXISTS history (profile INTEGER, title TEXT, type TEXT, tmdb INTEGER, genres TEXT, PRIMARY KEY (profile, title))');

export const count = profile => db.prepare('SELECT COUNT(*) n FROM history WHERE profile = ?').get(+profile).n;
export const forget = profile => { db.prepare('DELETE FROM history WHERE profile = ?').run(+profile); mem.clear(); };

/** Netflix-export ("Title","Date"). Series staan er als "Serie: Seizoen 1: Aflevering"; we houden de naam van de serie. */
export function importCsv(profile, csv) {
  const titles = new Set();
  for (const line of String(csv || '').split(/\r?\n/).slice(1)) {
    const m = /^"((?:[^"]|"")*)"/.exec(line.trim()); if (!m) continue;
    const t = m[1].replace(/""/g, '"').split(/:\s+(Seizoen|Season|Deel|Part|Limited Series|Miniserie|Volume|Chapter|Hoofdstuk)\b/i)[0].split(': ')[0].trim();
    if (t && t.length < 120) titles.add(t);
  }
  const list = [...titles].slice(0, 600);
  const have = new Set(db.prepare('SELECT title FROM history WHERE profile = ?').all(+profile).map(r => r.title));
  const ins = db.prepare('INSERT OR REPLACE INTO history (profile, title, type, tmdb, genres) VALUES (?, ?, ?, ?, ?)');
  // Op de achtergrond opzoeken; de beheerpagina hoeft niet te wachten.
  pool(list.filter(t => !have.has(t)), 3, async t => {
    const h = await tmdb.findAny(t).catch(() => null);
    ins.run(+profile, t, h ? h.type : '', h ? h.id : 0, JSON.stringify(h ? h.genres : []));
  }).then(() => mem.clear());
  return list.length;
}

// ---------- wat past bij dit profiel ----------
// Twee dingen samen. 1: titels die lijken op wat iemand keek (aanbevelingen van TMDB per gekeken titel).
// 2: genres waar dit profiel méér van kijkt dan de rest van het gezin. Alleen "kijkt veel drama" zegt niets: dat doet iedereen.
const DAG = 86400e3, ZAADJES = 40;
/** Wat dit profiel keek of op Mijn lijst zette, met een gewicht: "movie:123" -> { type, id, title, w, genres }. */
function gekeken(profile) {
  const m = new Map(), nu = Date.now();
  const zet = (type, id, title, w, genres) => {
    if (!(id > 0) || (type !== 'movie' && type !== 'tv')) return;
    const k = type + ':' + id, h = m.get(k) || { type, id, title: '', w: 0, genres: [] };
    h.w = Math.max(h.w, w) + Math.min(h.w, w) * 0.3; h.title = h.title || title || ''; if (!h.genres.length) h.genres = genres || []; m.set(k, h);
  };
  // Gekeken in Sjuul TV: recent telt het zwaarst. Even geopend of uit Verder kijken gehaald telt niet.
  for (const r of db.prepare('SELECT kind, tmdb, meta, updated, season FROM progress WHERE profile = ? AND tmdb > 0 AND hidden = 0 AND (watched = 1 OR pos > 600000) AND updated > ?').all(profile, nu - 400 * DAG)) {
    const type = r.season > 0 || r.kind === 'series' ? 'tv' : 'movie';
    zet(type, r.tmdb, type === 'movie' ? JSON.parse(r.meta || '{}').title : '', 1 + 3 * Math.pow(0.5, (nu - r.updated) / (60 * DAG)), lookup(type, r.tmdb));
  }
  for (const r of db.prepare('SELECT meta FROM mylist WHERE profile = ?').all(profile)) {
    const x = JSON.parse(r.meta || '{}'), type = x.type === 'tv' ? 'tv' : 'movie'; zet(type, +x.tmdb, x.title, 3, lookup(type, +x.tmdb));
  }
  // Netflix-export: nieuwste eerst, dus hoe verder naar achteren hoe minder het telt.
  const h = db.prepare('SELECT title, type, tmdb, genres FROM history WHERE profile = ? ORDER BY rowid').all(profile);
  h.forEach((r, n) => zet(r.type, r.tmdb, r.title, 0.5 + 1.5 * (1 - n / h.length), JSON.parse(r.genres || '[]')));
  return m;
}
/** Genres van een titel uit wat we al weten (TMDB-gegevens van de catalogus). */
const lookup = (type, id) => JSON.parse(db.prepare('SELECT genres FROM tmdbinfo WHERE type = ? AND id = ?').get(type, id)?.genres || '[]');
const verdeling = l => { const w = {}; let t = 0; for (const x of l) for (const g of x.genres) { w[g] = (w[g] || 0) + x.w / x.genres.length; t += x.w / x.genres.length; } for (const g in w) w[g] /= t; return w; };

async function bereken(profile) {
  const ids = db.prepare('SELECT id FROM profiles').all().map(r => r.id), alle = new Map(ids.map(id => [id, gekeken(id)]));
  const bij = new Map(); for (const m of alle.values()) for (const k of m.keys()) bij.set(k, (bij.get(k) || 0) + 1);   // hoeveel profielen keken dit?
  const zelf = alle.get(profile) || new Map(); let mijn = zelf;
  // Nog bijna niets gekeken (zoals Samen): uitgaan van het hele gezin, en dan juist van wat meer mensen keken.
  const gezin = zelf.size < 8;
  if (gezin) { mijn = new Map(); for (const m of alle.values()) for (const [k, x] of m) { const h = mijn.get(k); mijn.set(k, h ? { ...h, w: h.w + x.w } : { ...x }); } for (const [k, x] of mijn) if (bij.get(k) > 1) x.w *= 1.5; }
  // Wat bijna iedereen keek, zegt weinig over één persoon.
  else mijn = new Map([...zelf].map(([k, x]) => [k, { ...x, w: x.w / Math.sqrt(bij.get(k)) }]));
  const top = [...mijn.values()].sort((a, b) => b.w - a.w).slice(0, ZAADJES);
  const lijkt = new Map();
  await pool(top, 6, async z => {
    (await tmdb.similarTo(z.type, z.id)).forEach((t, n) => {
      const k = z.type + ':' + t.tmdb, p = z.w * (1 - n / 40), h = lijkt.get(k) || { item: t, type: z.type, s: 0, best: 0, van: '' };
      h.s += p; if (p > h.best && z.title) { h.best = p; h.van = z.title; } lijkt.set(k, h);
    });
  });
  const max = Math.max(1e-9, ...[...lijkt.values()].map(x => x.s)); for (const x of lijkt.values()) x.s = Math.sqrt(x.s / max);
  // Genres: vergeleken met de andere profielen. 1 = zo gewoon als bij de rest, 2 = twee keer zo veel.
  const ik = verdeling([...mijn.values()]), rest = ids.filter(id => id !== profile && alle.get(id).size >= 8).map(id => verdeling([...alle.get(id).values()]));
  const gem = g => (rest.length ? rest.reduce((a, r) => a + (r[g] || 0), 0) / rest.length : 0), lift = {};
  // Het hele gezin samen, of niemand om mee te vergelijken: dan doen genres niet mee.
  if (!gezin && rest.length) for (const g of new Set([...Object.keys(ik), ...rest.flatMap(Object.keys)])) lift[g] = Math.max(-1, Math.min(1, Math.log2(((ik[g] || 0) + 0.02) / (gem(g) + 0.02))));
  return { lijkt, gezien: new Set(zelf.keys()), genre: l => (l?.length && mijn.size ? l.reduce((a, g) => a + (lift[g] ?? 0), 0) / l.length : 0) };
}
// Per profiel bewaard en na drie uur op de achtergrond opnieuw: Home hoeft er niet op te wachten.
const mem = new Map();
export function voor(profile) {
  profile = +profile; const c = mem.get(profile), nu = Date.now();
  if (c && nu - c.at < 3 * 3600e3) return c.p;
  const p = bereken(profile); mem.set(profile, { at: nu, p });
  p.catch(e => { console.error('kijktips:', e.message); mem.delete(profile); });
  return c ? c.p : p;
}
/** Bij het opstarten alvast voor iedereen. */
export async function warm() { for (const r of db.prepare('SELECT id FROM profiles').all()) await voor(r.id).catch(() => {}); }
