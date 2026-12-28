/* Sjuul TV in een ander scherm (het Home Assistant-paneel in de serre): knoppen van buiten en doorgeven wat er speelt.
   Alleen als deze pagina in een pagina van hetzelfde domein staat (tv.voorbeeld.nl in ha.voorbeeld.nl). Los geopend, in de
   telefoon-app of in een pagina van een ander doet dit bestand niets.
   Naar binnen:  { sjuul: 'knop', knop: 'op' | 'neer' | 'zenders' | 'gids' | 'pauze' | 'vorige' | 'terug' }  of  { sjuul: 'stand' }
   Naar buiten:  { sjuul: 'stand', open, live, pauze, zender, titel }, bij elke verandering. */
(function () {
  'use strict';
  if (window.parent === window) return;
  var van = '', huis = '';
  // Laatste twee delen van de naam. Een ip-adres of een naam zonder domein telt niet.
  function domein(h) { var d = h.split('.'); return d.length > 2 && /[a-z]/i.test(d[d.length - 1]) ? d.slice(-2).join('.') : ''; }
  try {
    van = (location.ancestorOrigins && location.ancestorOrigins[0]) || new URL(document.referrer).origin;
    huis = domein(location.hostname);
    if (!huis || domein(new URL(van).hostname) !== huis) return;
  } catch (e) { return; }

  var KNOP = { op: 38, neer: 40, gids: 458, pauze: 10252, vorige: 10190 };   // zelfde codes als in speler.js
  var vorig = '';
  function meld(altijd) {
    var s = Speler.stand(), o = { sjuul: 'stand', open: !!s, live: !!(s && s.live), pauze: !!(s && s.paused), zender: (s && s.zender) || '', titel: (s && s.titel) || '' }, t = JSON.stringify(o);
    if (t === vorig && !altijd) return;
    vorig = t; window.parent.postMessage(o, van);
  }
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (e.source !== window.parent || e.origin !== van || !d || typeof d !== 'object') return;
    if (d.sjuul === 'stand') return meld(true);
    if (d.sjuul !== 'knop') return;
    var open = Speler.isOpen();
    if (d.knop === 'zenders') { if (open) Speler.lijst(); else window.__live(); }
    else if (d.knop === 'terug') window.__back();
    else if (Object.prototype.hasOwnProperty.call(KNOP, d.knop) && open) {
      // Zappen gaat altijd over de zender, ook als de lijst of de gids nog openstaat.
      if (d.knop === 'op' || d.knop === 'neer') Speler.kaal();
      Speler.key(KNOP[d.knop]);
    }
    setTimeout(meld, 60);
  });
  setInterval(meld, 1000); meld(true);
})();
