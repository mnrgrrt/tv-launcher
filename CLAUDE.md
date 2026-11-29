# Werkafspraken voor Thuis en tv-serverr

Dit bestand geldt voor elke sessie in dit project. Lees het eerst, houd je eraan, en werk het bij als er iets verandert.

## Wat het is
- **Namen die we gebruiken**: de **Android-versie** is de app op de JBL en de telefoon (één app, smaak `tv` en `telefoon`, met de eigen Android-spelers VodActivity/PlayerActivity). De **webversie** is iPad, iPhone en browser. De **Samsung-versie** is de testapp op The Frame.
- **Android-versie speelt nu met de eigen Android-spelers** (`N.playItem` / `N.playLive` in `kern.js`). De gedeelde speler met ExoPlayer eronder (`Motor.kt`, `motor.js`) staat er nog maar wordt niet gebruikt: die gaf fouten. Grote overstappen pas naar het testkanaal als ze op het toestel zelf getest zijn.
- **Sjuul TV** (eerst "Thuis"): eigen tv-startscherm (Android-app in `app/`, smaak `tv`, schermen in `shared/web/index.html` + `thuis.js`). Op de Samsung The Frame voorlopig een testapp (`tizen/`, release "test", `sjuul-samsung-test.wgt`): schil (`tizen/sjuul-tizen.js`) plus de schermen. De schermen bewaart de tv zelf: na een installatie die uit het pakket (map `app/`), daarna haalt de schil op de achtergrond nieuwe schermen van tv-serverr (`/api/screens`, met versie) en gebruikt ze bij de volgende start. Per apparaat op de beheerpagina: gewone schermen (`main`, uit het image) of testkanaal (tv-serverr haalt `sjuul-web.tar.gz` uit de GitHub-release "test" en zet ze op `/app-test/`, `server/src/screens.js`). Opnieuw installeren is alleen nog nodig als de schil zelf verandert. Let op: de schermen op `main` moeten ook op de Samsung werken voordat een Samsung op "gewoon" staat. Films en afleveringen speelt de Samsung via AVPlay op de HLS van tv-serverr (ffmpeg maakt er H.264/HEVC + AAC van, ondertitels lezen mee). Live met AVPlay rechtstreeks op de bron (sneller zappen). Reden: AVPlay rechtstreeks op een filmbron gaf zwart beeld (Plex en IPTV), en hls.js in deze oude browser speelt niets af (geen bruikbare MediaSource). De server-HLS door AVPlay werkt wel. Samsung laat de Home-knop niet over; een Android-kastje is het alternatief. Installeren doet Gerry zelf. The Frame draait Tizen 6 met een oude browser (Chromium 76): geen `inset`, geen `gap` in flex, geen `aspect-ratio`, geen `?.`/`??`. Schrijf `top/right/bottom/left` i.p.v. `inset`. Flex-`gap` en `aspect-ratio` op `.thumb` rekent de schil (`tizen/sjuul-tizen.js`) na als de browser ze niet kent.
- **Sjuul TV telefoon**: zelfde app, smaak `telefoon` (`shared/web/telefoon.html` + `telefoon.js`). Release `telefoon-test` / `telefoon`, bestand `sjuul-telefoon.apk`. Gedeelde logica in `shared/web/kern.js`.
- **Webversie (iPad, iPhone, browser)**: `telefoon.html` rechtstreeks van tv-serverr (`/app/telefoon.html`), koppelen met een cookie. Daarom: alle opmaak en logica in `shared/web/`, en alleen wat per platform verschilt via `window.Native` (koppelen, server-aanroepen, spelers, updaten, `features()`). Geen Android-only trucs in de webcode.
- **Webversie afspelen**: tv-serverr zet alles om naar HLS (fMP4). Chrome, Edge en Firefox spelen dat af via hls.js (`shared/web/lib/`, Apache-2.0, pas geladen als het nodig is); Safari op iPad/iPhone speelt zelf af. De eigen HLS-speler van Chrome niet gebruiken: die ziet een groeiende lijst als live tv en springt vooruit. Kort adres: `/web`.
- **HLS op de server** (`server/src/hls.js`): geen edit list (`use_editlist=0`, anders loopt geluid voor in browsers), geluid altijd opnieuw naar AAC, HEVC alleen kopiëren uit filmbestanden en als de browser het kan (`hevc` van de speler), anders H.264 8-bit tot 1080p. Bij film halverwege: beginnen bij het sleutelbeeld ervoor. Filmbestanden lezen max 4x kijksnelheid (na 30 s), niet bij tv-streams. Stopt de bron te vroeg (Dispatcharr kapt af), dan gaat een nieuwe ronde verder in dezelfde lijst (r0, r1, ... met DISCONTINUITY). Live: laatste 30 min bewaard, dus pauze in de webversie zonder terugkijken. Bestanden in `/data/hls` (niet /tmp: dat is RAM). Film-sessie 20 min bewaard op pauze, live 1 min. Tekstondertitels leest dezelfde ffmpeg mee (`r{k}sub{i}.srt`, via `/api/media/sub` met `X-Deels: 1` zolang de film nog binnenkomt): Dispatcharr staat per film maar één verbinding toe, een tweede verbinding kapt de film af. Daarom bij Dispatcharr nooit apart het hele bestand doorlezen.
- **Testen in de browser**: `Speler.stand()` (positie, lengte, ondertitel) en `Speler.spoel(sec)`.
- **Eén speler** (`shared/web/speler.js` + `speler.css`): knoppen, zappen, spoelen en kijkstand voor alle apparaten. Per apparaat alleen de motor eronder: browser (HLS via `/api/hls/start`, hls.js) en AVPlay (Samsung: film via de server-HLS, live rechtstreeks), straks ExoPlayer (Android), via `window.SpelerMotor`. Op de Samsung is AVPlay de motor voor film én live; de browsermotor met zijn video-element blijft ongebruikt. Daarna gaan de Kotlin-spelers eruit.
- **tv-serverr**: de server (`server/`, Node 22, SQLite, geen npm-pakketten). Draait als Docker-container in docker-media (LXC 107, Proxmox-node dell), poort 8484, beheer op `/beheer`.
- **Plex-profielen**: elk Sjuul TV-profiel kan een eigen Plex-profiel (Plex Home) hebben, te kiezen op de beheerpagina (pincode typt Gerry zelf). Verder kijken van Plex, kijkstand terug naar Plex, gezien en weghalen gaan met het token van dat Plex-profiel (`profiles.plexToken`). Bladeren door de bibliotheek blijft met het hoofdtoken. Geen Plex-profiel gekozen: niets naar Plex. Samen zonder keuze: hoofdaccount.
- **Land kiezen (NordVPN via OPNsense)**, `server/src/vpn.js`: per tv aan (Nederland of via de VPN). OPNsense heeft één WireGuard-tunnel (peer `NordVPN`) en een alias `SjuulTV_VPN` (External (advanced)); een regel stuurt internetverkeer van die alias door de tunnel. Eén land tegelijk voor alle tv's op VPN: NordVPN geeft elke tunnel 10.5.0.2, dus OPNsense kan er maar één aan. Ander land = tv-serverr zet de peer om naar een aanbevolen NordVPN-server (openbare NordVPN-lijst) en kapt de verbindingen van die tv's af. Vast adres per tv op de beheerpagina (DHCP-reservering). Elke 5 minuten zet tv-serverr de alias terug (OPNsense vergeet hem bij een herstart). OPNsense-certificaat via vingerafdruk.
- **Snel opstarten**: de schermen tekenen eerst met wat de vorige keer van de server kwam (`K.keep` / `K.kept` in `kern.js`, localStorage) en de verse gegevens komen er stil overheen (`K.startInfo`, op de tv `quick()` voor rijen). Bewaarde rijen hooguit 6 uur oud: links naar streams verlopen na 12 uur. Ontkoppelen wist alles. De Android-versie bewaart app-plaatjes in `cache/banners` (opnieuw bij een app-update). De server geeft na een kwartier de oude catalogus en ververst op de achtergrond (`catalog.items` / `rebuild`), en vult hem bij het opstarten. Tijdmetingen staan in het logboek als `Sjuul start: ...` (tag ThuisWeb).
- **Tegels per tv** (apps en HDMI): verbergen en eigen naam per tv op tv-serverr (`devices.tiles`, sleutel = dienst uit `services.json` of `hdmi:<poort>`). Instellen op de beheerpagina (knop Tegels bij een apparaat) en voor HDMI ook op de tv zelf (Profiel, apps). De tv meldt welke tegels hij heeft (`/api/device/tiles/seen`, `devices.tiles_seen`). Per adres bewaard (`tiles_ip`): koppelt een tv na een nieuwe installatie opnieuw vanaf hetzelfde vaste adres, dan krijgt hij alles terug. Profielen regelen zelf hun apps (appHide/appOrder); HDMI doet daar niet aan mee, want HDMI 3 op de ene tv is iets anders dan op de andere.
- **Beheerpagina** (`server/public/beheer.html`) heeft tabbladen: Overzicht, Apparaten, Profielen en foto's, Koppelingen, Beheerders en logboek (tabblad in het adres, `#apparaten`).
- Tv's praten alleen met tv-serverr. Alle sleutels en wachtwoorden (Dispatcharr, Plex, TMDB, OpenSubtitles, Radarr, Sonarr, Home Assistant) staan alleen op de server.

## Kwaliteit: geen ding op ding
- Een proef om te zien of iets werkt mag één keer. Daarna wordt het goed gebouwd en gaat de proef eruit.
- Vervangt iets nieuws iets ouds, dan gaat het oude in dezelfde ronde weg. Nooit twee manieren naast elkaar laten bestaan zonder reden en zonder einddatum.
- Bij elke grotere stap terugkijken: wat is overbodig geworden, wat kan simpeler, wat is niet veilig? Opruimen hoort bij de stap, niet bij "later".
- Liever één heldere manier dan drie halve. Liever minder code dan meer.
- Na het opruimen nagaan dat niets meer naar de verwijderde code verwijst, en bouwen.

## Veiligheid
- Geheimen nooit in de code, nooit op GitHub, nooit op de tv. Alleen in de server (database of `.env` in docker-media).
- Tv's krijgen alleen ondertekende links die verlopen (streams, plaatjes, foto's). Geen tokens in links naar de tv.
- Elke nieuwe server-functie: wie mag dit (gekoppeld apparaat, beheerder, profiel), en wat als iemand rare invoer stuurt?
- Beheer alleen met naam en wachtwoord; wijzigingen in het logboek.
- Camera's en Home Assistant-knoppen (later): alleen voor profielen die het mogen, en alleen op apparaten die thuis zijn.

## Werkwijze
- Thuis: eerst bouwen op het testkanaal (tak `thuis-1` of een andere testtak, release "test"). Pas als het werkt naar `main` (release "laatste", gaat naar alle tv's).
- Versies: zichtbaar 1.00, 1.01, ... (`app/versie.txt`); het interne nummer loopt altijd door.
- tv-serverr: push naar `main` bouwt het image; docker-media haalt het binnen een kwartier zelf op (of knop "Nu bijwerken"). De server maakt bij een nieuwe versie zelf een kopie van zijn database.
- Testen waar het kan: de server hier lokaal draaien en de API en beheerpagina echt aanroepen voordat iets naar `main` gaat.
- Bediening op de tv: alles moet kunnen met pijltjes, OK en terug. Lang indrukken alleen als snelkoppeling.

## Systemen van Gerry
- Altijd eerst een backup voordat er iets verandert in Proxmox, Home Assistant of OPNsense.
- Commando's in een LXC voert Gerry zelf uit in de shell van dell: geef één gecombineerd blok, met `( ... )` eromheen zodat vragen (`read`) niet de volgende geplakte regel opeten.
- docker-media backuppen in stop-modus (`vzdump 107 --mode stop`); de snapshot-modus bleef eerder hangen. Na een herstart van docker-media kan Dispatcharr (netwerk van gluetun) blijven hangen; de waakhond lost dat op.
- Firewall (OPNsense): Gerry past regels zelf aan, met stap-voor-stap uitleg.
- Wachtwoorden typt Gerry zelf; Claude vult geen wachtwoorden in.

## Taal
- Alles voor Gerry in gewoon, begrijpelijk Nederlands. Korte zinnen. Geen lange gedachtestreepjes.
- Code-commentaar en teksten in de app ook in het Nederlands.
