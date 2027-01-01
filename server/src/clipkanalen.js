// Eigen MTV-kanalen, te beheren op de beheerpagina (tabblad MTV). Een kanaal bestaat uit regels, elk met een bron van YouTube en
// eventueel een woord dat in de titel moet staan:
//   https://www.youtube.com/playlist?list=PL...     een playlist
//   @3voor12 lowlands                               alle video's van een YouTube-kanaal met "lowlands" in de titel
//   https://www.youtube.com/watch?v=...             een losse video
// minuten: alleen video's die minstens zo lang zijn (voor hele concerten). op volgorde: niet door elkaar (Live Aid). Wat er in zit halen we één keer per dag op.
import { db, S } from './db.js';
import { json, enc, plain } from './http.js';

const API = 'https://www.googleapis.com/youtube/v3', DAG = 864e5, MAX_BRONNEN = 30, MAX_PAGINAS = 200;
const fout = (status, tekst) => Object.assign(new Error(tekst), { status });

if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'clip_channels'").get()) {
  db.exec('CREATE TABLE clip_channels (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, grp TEXT, sources TEXT, minutes INTEGER, fixed INTEGER DEFAULT 0, ids TEXT, ids_at INTEGER DEFAULT 0, error TEXT)');
  // Begin met deze (uitgezocht op 1 jan 2027). Daarna is de beheerpagina de baas.
  const AD = 'Alternative en dance', CF = 'Concerten en festivals', AL = 'Artiesten en labels';
  const zet = db.prepare('INSERT INTO clip_channels (name, grp, sources, minutes, fixed) VALUES (?,?,?,?,?)');
  for (const [n, g, m, ...b] of [
    ['Alternative jaren 90', AD, 0, 'PL6Lt9p1lIRZ1MvNorSWTfbyAa-JxHYyag'],
    ['Alternative jaren 00', AD, 0, 'PL6Lt9p1lIRZ311J9ZHuzkR5A3xesae2pk'],
    ['Alternative jaren 10', AD, 0, 'PL6Lt9p1lIRZ3m2X1Ur8ykG1XRGPFsTsbD'],
    ['Alternative jaren 20', AD, 0, 'PLj_nCVf6l88yp6i_1Xs2S75pLgc-jKbyo', 'PLdhUpkY2K5JU', 'PLKkHLBxmfVac'],
    ['Brits en Iers', AD, 0, 'PL6Lt9p1lIRZ3cZoGawkaGJX7OpAWEBCA9'],
    ['Alt-rock 1991-1996', AD, 0, 'PLjPg_IhCw1DqISRRL3QJY9h4nAqgSXEDy'],
    ['Indie 1991-1996', AD, 0, 'PLjPg_IhCw1DrSL0uzLihBf3ovFtg2Ip0U'],
    ['Dancehits jaren 90', AD, 0, 'PLjPg_IhCw1DpZuAzA5LPsLQXR-i_TrsOE'],
    ['Dancehits jaren 00', AD, 0, 'PL37yuKqdtDhOA2NangQ35A5HGgbV4_m0V'],
    ['Dancehits jaren 10', AD, 0, 'PL37yuKqdtDhMOni2330mNQ5Uue2rTuH9k'],
    ['Dancehits van nu', AD, 0, 'PLO7-VO1D0_6MRJ9Js0_HzHymB8jL2JSyd'],
    ['Lowlands', CF, 15, '@3voor12 lowlands', 'v:1BmEGgVI7mE', 'v:CYQY2jpWbzI', 'v:nW4GeKuxtLw', 'v:mOhi4EMoj-o', 'v:K5DQOBOcX0E', 'v:yMDXrxbgla8'],
    ['Pinkpop', CF, 0, '@PinkpopArchive', '@3voor12 pinkpop'],
    ['MTV Awards', CF, 0, 'PLX4mMTtYJjEhDd-_Uefo7FQbjvoFRMyRc', 'PLBfVLLoZh6hDLaIxA2M966cjKvpPX4MwP', 'PLVA5weQBrktYIak-gCFti5cSJhuwCZVyu', 'PLwKGU7uCcX3hbwb_ACChnAMo2GuNDoi2h'],
    ['Hele MTV Awards', CF, 45, 'PLUz_8Okuf8o8'],
    ['Live Aid 1985, alles', CF, 0, 'PLf43ROh3SnRaXaUILmeR4o7SnovPl312L'],
    ['Freddie Mercury tribute', CF, 0, 'PL4M4uHWrnWKR7STPVG6xh2d6HcXWx_mUg'],
    ['U2 live', CF, 40, 'v:94E4xKqVKi4', 'v:P9qwI8fS644', 'v:7Lx48FB9JY4', 'v:pByY7ybCC4E', 'v:sBl2zxN1XvM', 'v:cBhFkITtBeg', 'v:454BM7KRB1k', 'v:l7-sPhFnd2M', 'v:pSEugDYLaPg', 'v:sMaK7CFCZw4', 'v:FvtISKtcmDI', 'v:ZLDGJle9SjM'],
    ['Arctic Monkeys live', CF, 40, 'v:wBDZGtUuwiM', 'v:d0tEqhazItQ', 'v:pDR32LICP1k', 'v:AmCOx5igI3Y', 'v:NFiM1co0acE', 'v:jUf4bV6lDdE', 'v:esAIGJnKg88', 'v:gKxs6zfpMeE', 'v:w9_DFJsNu_0', 'v:bn9qohTa4J4', 'v:DAZiwLmgAgc', 'v:eF_jIVxe2dA', 'v:f1i4TA-0VV0'],
    ['Oasis live', CF, 40, 'v:lWrj1RbJDm8', 'v:cciYfGZWo50', 'v:_Au-_fKsqJM', 'v:7hCykIuvUts', 'v:HuSbu10RVoM', 'v:XLz4B7fYK1c', 'v:vyPQueMm0pw', 'v:YfKcn9B2Gw8', 'v:O9Vi-DqoJjo', 'v:FnG7IEQ9Xc4', 'v:CY8XfJA57PA', 'v:tIpDLDamF78'],
    ['Coldplay live', CF, 60, '@coldplay', 'v:jxa1j7nRQuw', 'v:tPUd5iqq7wA', 'v:BqhGHUomR4U'],
    ['Rolling Stones live', CF, 60, '@TheRollingStones', 'v:AHYUzrMzhD0', 'v:HybtBxZKUY8', 'v:nbYNsqe8lt0', 'v:MqIMhoEISdM', 'v:pt-TXDHQN1E', 'v:boeEcc6hirk', 'v:kfORcR2VSbc', 'v:JgxkCy02OaE', 'v:yafcId3UYcE'],
    ['ARTE Concert', CF, 40, '@arteconcert'],
    ['Alternative concerten', CF, 25, 'PLWX4iyXIzNgHM3rWSOhchhYdkPGHuqRHN', 'PLKnoifHxcT0acanBLR_UhHEkyczFE-V10'],
    ['Rockconcerten Europa', CF, 30, 'PLOPmaYaG_Abw'],
    ['Coldplay', AL, 0, 'PLsvoYlzBrLFAJd4hNQSHw1lYjDKeQB_iU'],
    ['U2', AL, 0, 'PL80sr_OFD9CHqUOxUueqzu2VRFjnJEwu3'],
    ['Arctic Monkeys', AL, 0, 'PLXboAJo1ui6GUpe12EdZVGUKaMpLxmEUn'],
    ['Oasis', AL, 0, 'PLBeeiCx5Kc2uJ7TjYPpQyLaNkHDKegMBB']
  ]) zet.run(n, g, b.join('\n'), m, /^(Live Aid|Freddie)/.test(n) ? 1 : 0);
}

/** Een regel van de beheerpagina naar een vaste vorm: 'PL...', '@naam', 'UC...' of 'v:...', met het woord erachter. */
export function regel(t) {
  const [bron, ...rest] = String(t).trim().split(/\s+/), woord = rest.join(' ').slice(0, 60);
  let b = '', m;
  const lijst = /[?&]list=([\w-]{10,64})/.exec(bron), video = /(?:[?&]v=|youtu\.be\/|\/shorts\/|\/live\/|^v:)([\w-]{11})(?![\w-])/.exec(bron);
  if (lijst && !/^(RD|WL|LL)/.test(lijst[1])) b = lijst[1];   // RD is een mix die YouTube zelf maakt: niet op te vragen
  else if (video) b = 'v:' + video[1];
  else if ((m = /(?:^|youtube\.com\/)(@[\p{L}\p{N}._-]{2,60})/u.exec(bron))) b = m[1];
  else if ((m = /(?:^|\/channel\/)(UC[\w-]{22})/.exec(bron))) b = m[1];
  else if (/^(PL|UU|OL|FL)[\w-]{8,62}$/.test(bron)) b = bron;
  if (!b) throw fout(400, 'Deze regel is geen playlist, kanaal of video van YouTube: ' + bron.slice(0, 80));
  return b + (woord ? ' ' + woord : '');
}

const vraag = pad => json(`${API}${pad}&key=${enc(S('youtubeKey'))}`, { what: 'YouTube' });
async function uitBron(r) {
  const n = r.indexOf(' '), bron = n < 0 ? r : r.slice(0, n), woord = n < 0 ? '' : plain(r.slice(n + 1));
  if (bron.startsWith('v:')) return [bron.slice(2)];
  let lijst = bron.startsWith('UC') ? 'UU' + bron.slice(2) : bron;   // alle video's van een kanaal: zelf ook een playlist
  if (bron[0] === '@') {
    lijst = (await vraag('/channels?part=contentDetails&forHandle=' + enc(bron)))?.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
    if (!lijst) throw new Error('kanaal ' + bron + ' niet gevonden');
  }
  const ids = [];
  for (let blad = '', i = 0; i < MAX_PAGINAS; i++) {
    const d = await vraag(`/playlistItems?part=snippet&fields=nextPageToken,items/snippet(title,resourceId/videoId)&maxResults=50&playlistId=${enc(lijst)}${blad ? '&pageToken=' + enc(blad) : ''}`);
    for (const x of d?.items || []) { const id = x.snippet?.resourceId?.videoId; if (id && (!woord || plain(x.snippet.title).includes(woord))) ids.push(id); }
    if (!(blad = d?.nextPageToken || '')) break;
  }
  return ids;
}

const rij = id => db.prepare('SELECT * FROM clip_channels WHERE id = ?').get(+id || 0);
const bezig = new Map();
/** Opnieuw ophalen wat er in een kanaal zit. Lukt een bron niet, dan blijft de rest staan en zie je de fout op de beheerpagina. */
export function ververs(id) {
  if (bezig.has(id)) return bezig.get(id);
  const p = (async () => {
    const k = rij(id); if (!k) return;
    const ids = new Set(), mis = [];
    for (const r of k.sources.split('\n')) await uitBron(r).then(l => l.forEach(x => ids.add(x)), e => mis.push(r + ': ' + e.message));
    const nu = rij(id); if (!nu || nu.sources !== k.sources) return;   // ondertussen aangepast of weggehaald
    // Alles mislukt: houd wat we hadden, en probeer het over een uur weer.
    if (!ids.size && mis.length) db.prepare('UPDATE clip_channels SET ids_at = ?, error = ? WHERE id = ?').run(Date.now() - DAG + 36e5, mis.join('\n'), id);
    else db.prepare('UPDATE clip_channels SET ids = ?, ids_at = ?, error = ? WHERE id = ?').run([...ids].join(','), Date.now(), mis.join('\n'), id);
    if (mis.length) console.error('MTV-kanaal', k.name + ':', mis.join('; '));
  })().finally(() => { if (bezig.get(id) === p) bezig.delete(id); });
  bezig.set(id, p); return p;
}
/** Voor clips.js: { ids, secs } van 'eigen-<nummer>'. Oud is goed genoeg: verversen gebeurt erachter. */
export async function inhoud(slug) {
  const id = +/^eigen-(\d{1,9})$/.exec(slug)?.[1]; let k = rij(id);
  if (!k) throw fout(404, 'Dit kanaal bestaat niet meer');
  if (k.ids == null) {
    if (!S('youtubeKey')) throw fout(409, 'Hiervoor is een YouTube-sleutel nodig (beheerpagina, Koppelingen)');
    await ververs(id); k = rij(id);
    if (!k?.ids) throw fout(502, 'Dit kanaal is nu niet op te halen bij YouTube');
  } else if (Date.now() - k.ids_at > DAG && S('youtubeKey')) ververs(id).catch(() => {});
  return { ids: k.ids.split(',').filter(Boolean), secs: k.minutes * 60 };
}
/** Voor de tv: alleen naam, groep en slug. */
export const voorTv = () => db.prepare('SELECT id, name, grp, fixed FROM clip_channels ORDER BY id').all().map(k => ({ name: k.name, group: k.grp, fixed: !!k.fixed, slug: 'eigen-' + k.id }));
/** Voor de beheerpagina. */
export const alles = () => db.prepare('SELECT * FROM clip_channels ORDER BY id').all().map(k => ({ id: k.id, name: k.name, group: k.grp, sources: k.sources, minutes: k.minutes, fixed: !!k.fixed,
  count: k.ids ? k.ids.split(',').length : 0, at: k.ids_at, error: k.error || '', busy: bezig.has(k.id) }));
export function bewaar(b) {
  const name = String(b.name || '').trim().slice(0, 40), grp = String(b.group || '').trim().slice(0, 40), minutes = Math.min(600, Math.max(0, Math.floor(+b.minutes) || 0)), fixed = b.fixed ? 1 : 0;
  const regels = String(b.sources || '').split('\n').filter(x => x.trim());
  if (!name || !grp) throw fout(400, 'Geef een naam en een kolom op');
  if (!regels.length) throw fout(400, 'Zet er minstens één playlist, kanaal of video in');
  if (regels.length > MAX_BRONNEN) throw fout(400, 'Hooguit ' + MAX_BRONNEN + ' regels per kanaal');
  const sources = regels.map(regel).join('\n');
  if (b.id) {
    const k = rij(b.id); if (!k) throw fout(404, 'Dit kanaal bestaat niet meer');
    db.prepare('UPDATE clip_channels SET name = ?, grp = ?, sources = ?, minutes = ?, fixed = ? WHERE id = ?').run(name, grp, sources, minutes, fixed, k.id);
    if (sources !== k.sources) { db.prepare('UPDATE clip_channels SET ids = NULL, ids_at = 0, error = NULL WHERE id = ?').run(k.id); bezig.delete(k.id); haal(k.id); }
    return name;
  }
  if (db.prepare('SELECT count(*) n FROM clip_channels').get().n >= 100) throw fout(400, 'Er zijn al 100 eigen kanalen');
  haal(Number(db.prepare('INSERT INTO clip_channels (name, grp, sources, minutes, fixed) VALUES (?,?,?,?,?)').run(name, grp, sources, minutes, fixed).lastInsertRowid));
  return name;
}
const haal = id => { if (S('youtubeKey')) ververs(id).catch(e => console.error('MTV-kanaal:', e.message)); };
export function weg(id) { const k = rij(id); if (!k) throw fout(404, 'Dit kanaal bestaat niet meer'); db.prepare('DELETE FROM clip_channels WHERE id = ?').run(k.id); return k.name; }
/** Bij het opstarten: kanalen die nog leeg zijn alvast vullen, één voor één. Anders wacht de eerste kijker op honderden pagina's. */
export async function vulLege(daarna) {
  if (!S('youtubeKey')) return;
  for (const { id } of db.prepare('SELECT id FROM clip_channels WHERE ids IS NULL').all()) { await ververs(id); await daarna('eigen-' + id).catch(() => {}); }
}
