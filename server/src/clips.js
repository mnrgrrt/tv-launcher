// MTV via TizenTube of de YouTube-app: van een kanaal een losse YouTube-afspeellijst maken.
// De clips per kanaal komen van wantmymtv.org. YouTube maakt zelf een tijdelijke lijst van hooguit 50 nummers
// (/watch_videos), zonder sleutel of account. De tv kan dat niet zelf: die mag het antwoord van YouTube niet lezen.
import { db, S } from './db.js';
import { json, enc } from './http.js';

const LIJST = 'https://wantmymtv.org/public/mtv-playlists.json', DAG = 864e5, MAX = 50;
const ID = /^[\w-]{11}$/;
let bewaard = null, om = 0;

// Titels van clips, 30 dagen bewaard. Lege titel = clip bestaat niet meer of mag in Nederland niet.
db.exec('CREATE TABLE IF NOT EXISTS clip_titles (id TEXT PRIMARY KEY, title TEXT, channel TEXT, secs INTEGER, at INTEGER)');
const TITEL_OUD = 30 * DAG, MAX_NAMEN = 6000;

async function kanalen() {
  if (bewaard && Date.now() - om < DAG) return bewaard;
  try {
    const r = await fetch(LIJST, { headers: { 'User-Agent': 'tv-serverr' }, signal: AbortSignal.timeout(20e3) });
    if (!r.ok) throw new Error('gaf ' + r.status);
    bewaard = await r.json(); om = Date.now();
  } catch (e) {
    if (!bewaard) throw Object.assign(new Error('De lijst met clips is nu niet op te halen'), { status: 502 });
    console.error('clips:', e.message);   // de lijst van gisteren is ook goed
  }
  return bewaard;
}
const husselen = l => { const a = l.slice(); for (let n = a.length - 1; n > 0; n--) { const j = Math.floor(Math.random() * (n + 1)); [a[n], a[j]] = [a[j], a[n]]; } return a; };

async function vanKanaal(slug) {
  if (!/^[\w-]{1,40}$/.test(String(slug || ''))) throw Object.assign(new Error('Onbekend kanaal'), { status: 400 });
  const alle = await kanalen(), l = Object.hasOwn(alle, slug) && Array.isArray(alle[slug]) ? alle[slug] : [];
  return [...new Set(l.filter(x => typeof x === 'string' && ID.test(x)))];
}
const bekend = () => new Map(db.prepare('SELECT id, title, channel, secs FROM clip_titles WHERE at > ?').all(Date.now() - TITEL_OUD).map(r => [r.id, r]));
const duur = d => { const m = /P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(d || '') || []; return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0); };
const dicht = r => !!r && ((r.blocked || []).includes('NL') || (Array.isArray(r.allowed) && !r.allowed.includes('NL')));

// Titels ophalen bij YouTube: 50 per aanvraag, en zo'n aanvraag kost 1 punt van de 10.000 per dag. Vijf tegelijk.
const bezig = new Map();
async function haalTitels(ids) {
  const stuk = []; for (let i = 0; i < ids.length; i += 50) stuk.push(ids.slice(i, i + 50));
  const zet = db.prepare('INSERT INTO clip_titles (id, title, channel, secs, at) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, channel=excluded.channel, secs=excluded.secs, at=excluded.at');
  const werk = async () => {
    for (let l; (l = stuk.shift());) {
      const r = await json(`https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails&maxResults=50&id=${l.join(',')}&key=${enc(S('youtubeKey'))}`, { what: 'YouTube' });
      const m = new Map((r.items || []).map(x => [x.id, x]));
      for (const id of l) {
        const x = m.get(id), ok = x && !dicht(x.contentDetails?.regionRestriction);
        zet.run(id, ok ? x.snippet?.title || '' : '', ok ? x.snippet?.channelTitle || '' : '', ok ? duur(x.contentDetails?.duration) : 0, Date.now());
      }
    }
  };
  await Promise.all(Array.from({ length: 5 }, werk));
}
/** Alle clips van een kanaal met naam: { clips: [[id, titel, YouTube-kanaal, seconden], ...] }. */
export async function namen({ slug }) {
  const ids = (await vanKanaal(slug)).slice(0, MAX_NAMEN);
  if (!ids.length) throw Object.assign(new Error('Dit kanaal heeft nu geen clips'), { status: 404 });
  let b = bekend(); const mis = ids.filter(id => !b.has(id));
  if (mis.length) {
    if (!S('youtubeKey')) throw Object.assign(new Error('Voor de namen is een YouTube-sleutel nodig (beheerpagina, Koppelingen)'), { status: 409 });
    // Twee tv's tegelijk: niet dubbel ophalen.
    if (!bezig.has(slug)) bezig.set(slug, haalTitels(mis).finally(() => bezig.delete(slug)));
    await bezig.get(slug); b = bekend();
  }
  return { clips: ids.map(id => b.get(id)).filter(r => r && r.title).map(r => [r.id, r.title, r.channel, r.secs]) };
}

/** { slug } of { ids } (eigen lijst), vast = niet door elkaar, kies = deze clip eerst. Geeft { v, list }; list is leeg als YouTube geen lijst wil maken. */
export async function start({ slug, ids, vast, kies }) {
  const eigen = Array.isArray(ids);
  let goed = eigen ? ids.slice(0, 500).filter(x => typeof x === 'string' && ID.test(x)) : await vanKanaal(slug);
  // Clips waarvan we weten dat ze weg zijn overslaan.
  const b = bekend(), levend = goed.filter(id => !b.has(id) || b.get(id).title);
  if (levend.length) goed = levend;
  if (!goed.length) throw Object.assign(new Error('Dit kanaal heeft nu geen clips'), { status: 404 });
  let rij = vast ? goed : husselen(goed);
  if (goed.includes(kies)) rij = [kies, ...rij.filter(x => x !== kies)];
  rij = rij.slice(0, MAX);
  return { v: rij[0], list: rij.length > 1 ? await afspeellijst(rij) : '' };
}
async function afspeellijst(rij) {
  try {
    // SOCS=CAI: "alles weigeren" bij de cookievraag, anders stuurt YouTube ons daar eerst heen. Niet doorklikken: de lijst staat al in het adres.
    const r = await fetch('https://www.youtube.com/watch_videos?video_ids=' + rij.join(','), { redirect: 'manual', headers: { Cookie: 'SOCS=CAI', 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10e3) });
    const m = /[?&]list=([\w-]{10,60})/.exec(r.headers.get('location') || '');
    if (!m) console.error('clips: YouTube gaf geen lijst (' + r.status + ')');
    return m ? m[1] : '';
  } catch (e) { console.error('clips:', e.message); return ''; }
}
