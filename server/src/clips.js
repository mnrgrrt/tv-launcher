// MTV via TizenTube of de YouTube-app: van een kanaal een losse YouTube-afspeellijst maken.
// De clips per kanaal komen van wantmymtv.org. YouTube maakt zelf een tijdelijke lijst van hooguit 50 nummers
// (/watch_videos), zonder sleutel of account. De tv kan dat niet zelf: die mag het antwoord van YouTube niet lezen.
const LIJST = 'https://wantmymtv.org/public/mtv-playlists.json', DAG = 864e5, MAX = 50;
const ID = /^[\w-]{11}$/;
let bewaard = null, om = 0;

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

/** { slug } of { ids } (eigen lijst), vast = niet door elkaar, kies = deze clip eerst. Geeft { v, list }; list is leeg als YouTube geen lijst wil maken. */
export async function start({ slug, ids, vast, kies }) {
  const eigen = Array.isArray(ids);
  if (!eigen && !/^[\w-]{1,40}$/.test(String(slug || ''))) throw Object.assign(new Error('Onbekend kanaal'), { status: 400 });
  const alle = eigen ? ids.slice(0, 500) : await kanalen(), bron = eigen ? alle : Object.hasOwn(alle, slug) ? alle[slug] : [];
  const goed = (Array.isArray(bron) ? bron : []).filter(x => typeof x === 'string' && ID.test(x));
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
