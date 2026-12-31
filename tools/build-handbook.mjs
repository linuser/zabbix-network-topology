#!/usr/bin/env node
// Baut aus docs/*.md ein kompaktes Produkt-Handbuch als PDF:
// Markdown -> HTML (marked, einmal beim Bau geholt und INLINE eingebettet, keine
// CDN-Abhaengigkeit zur Renderzeit, keine neue npm-Abhaengigkeit) -> ein
// eigenstaendiges HTML -> Chrome-headless ueber das DevTools-Protokoll
// (Page.printToPDF mit Seitenzahlen + Kopf-/Fusszeile).
//
// Warum nicht pandoc: auf dem Zielrechner ist keine PDF-Engine installiert; Chrome
// ist da und rendert Tabellen/Code sauber. Das deckt sich mit dem OG-Card-Weg.
//
// Aufruf:  node tools/build-handbook.mjs [AUSGABEVERZEICHNIS]
// Default-Ausgabe: build/ im Repo. Das PDF ist ein ERZEUGTES Artefakt (nicht
// einchecken) — die docs/*.md bleiben die gepflegte Quelle.

import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DOCS = join(ROOT, 'docs');
// Absolut aufloesen: Chrome --print-to-pdf braucht eine absolute file://-URL,
// eine relative ("build/handbook.html") ergibt ERR_INVALID_URL.
const OUT_DIR = resolve(process.argv[2] || join(ROOT, 'build'));

// Produkt-Reihenfolge (nicht alphabetisch): erst Installation, dann die Kanten,
// dann die opt-in-Ansichten, zuletzt Betrieb + geteilte Karten. README (= Index)
// und diese Datei bleiben aussen vor.
const ORDER = [
  { file: 'INSTALL.md',               id: 'install',   title: 'Installation' },
  { file: 'LLDP-SETUP.md',            id: 'lldp',      title: 'LLDP & CDP edges' },
  { file: 'LINKGUESS-SETUP.md',       id: 'linkguess', title: 'Link-state correlation' },
  { file: 'VLAN-SETUP.md',            id: 'vlan',      title: 'VLAN view' },
  { file: 'POE-SETUP.md',             id: 'poe',       title: 'Power over Ethernet' },
  { file: 'OPTICAL-SETUP.md',         id: 'optical',   title: 'Optical metrics (SFP DDM)' },
  { file: 'HW-SETUP.md',              id: 'hw',        title: 'Hardware health' },
  { file: 'STACK-SETUP.md',           id: 'stack',     title: 'Switch stacks' },
  { file: 'STP-SETUP.md',             id: 'stp',       title: 'Loops & rings (STP)' },
  { file: 'SPOF-SETUP.md',            id: 'spof',      title: 'Chokepoints & redundancy (SPOF)' },
  { file: 'UNIFI-SETUP.md',           id: 'unifi',     title: 'UniFi gear' },
  { file: 'PLAN-SETUP.md',            id: 'plan',      title: 'Floor plan & aerial' },
  { file: 'FDB-SETUP.md',             id: 'fdb',       title: 'MAC / IP finder' },
  { file: 'SERVICE-FOCUS-SETUP.md',   id: 'service',   title: 'Service focus' },
  { file: 'TOPO-HISTORY-SETUP.md',    id: 'topohist',  title: 'Topology time-travel' },
  { file: 'PRESENCE-SETUP.md',        id: 'presence',  title: 'Presence & IP conflicts' },
  { file: 'BLIND-SPOT-SETUP.md',      id: 'blind',     title: 'Blind-spot alerting' },
  { file: 'SHARED-LAYOUT-HANDOFF.md', id: 'shared',    title: 'Shared layouts & permissions' },
];

const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version || '';
const AUTHOR = 'Alexander Fox \u2014 PlaNet Fox';
const SITE = 'planetfox.biz';
const REPO = 'github.com/linuser/zabbix-network-topology';
const DATE = new Date().toISOString().slice(0, 10);

// Markenlogo inline (reine Pfade, rendert scharf). Weisses Hintergrund-Rechteck
// entfernen -> transparent; feste Groesse raus -> CSS skaliert ueber viewBox.
let LOGO = '';
try {
  LOGO = readFileSync(join(DOCS, 'assets', 'zabfox-logo.svg'), 'utf8')
    .replace(/<\?xml[^>]*\?>/, '')
    .replace(/<rect\s+width="1024"\s+height="768"\s+fill="white"\s*\/>/, '')
    .replace(/<svg\s+width="1024"\s+height="768"/, '<svg');
} catch { /* ohne Logo weiterbauen */ }

// Screenshots (Demo-Instanz, erfundene Daten) als Galerie einbetten. Fehlt eine
// Datei, wird sie uebersprungen.
const shotMeta = [
  { file: '01-map.jpg',        cap: 'Technical view — the live topology map: LLDP/CDP edges, the parallel-link trunk, ghosts, and a mini-map for large networks.' },
  { file: '02-table.jpg',      cap: 'Table view — every host with status, type, the neighbour it is wired to, CPU / memory, live traffic and open problems.' },
  { file: '03-management.jpg', cap: 'Management view — plain-language device cards grouped by role, for readers who do not live in the network.' },
  { file: '04-health.jpg',     cap: 'Health view — a topology health score per host group, with the exact scoring formula.' },
];
const SHOTS = shotMeta.map((s) => {
  try { return { ...s, uri: 'data:image/jpeg;base64,' + readFileSync(join(DOCS, 'assets', 'screenshots', s.file)).toString('base64') }; }
  catch { return null; }
}).filter(Boolean);

// Jede Datei: eigene H1 + die „[\u2190 Documentation index]"-Navzeile + die direkt
// folgende „---"-Linie entfernen (die Section-Ueberschrift liefert ORDER).
function stripLeadIn(md) {
  const lines = md.split('\n');
  const out = [];
  let droppedH1 = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!droppedH1 && /^#\s/.test(l)) { droppedH1 = true; continue; }
    if (/Documentation index/.test(l) && /\]\(README\.md\)/.test(l)) continue;
    out.push(l);
  }
  // fuehrende Leerzeilen + eine fuehrende --- weg
  while (out.length && out[0].trim() === '') out.shift();
  if (out.length && /^-{3,}\s*$/.test(out[0])) { out.shift(); while (out.length && out[0].trim() === '') out.shift(); }
  return out.join('\n');
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

const sections = ORDER.map((e) => {
  const p = join(DOCS, e.file);
  if (!existsSync(p)) throw new Error('fehlt: ' + p);
  return { ...e, md64: b64(stripLeadIn(readFileSync(p, 'utf8'))) };
});

// Deutsche Fassung (docs/de/<name>.de.md) — nur anhaengen, wenn ALLE vorhanden
// sind, damit ein halber Satz uebersetzter Guides kein lueckenhaftes Handbuch gibt.
const DE_TITLE = {
  install: 'Installation', lldp: 'LLDP- & CDP-Kanten',
  linkguess: 'Link-Status-Korrelation', vlan: 'VLAN-Ansicht',
  poe: 'Power over Ethernet', optical: 'Optische Messwerte (SFP DDM)',
  hw: 'Hardware-Gesundheit',
  stack: 'Switch-Stacks', stp: 'Schleifen & Ringe (STP)',
  spof: 'Engpässe & Redundanz (SPOF)',
  unifi: 'UniFi-Geräte', plan: 'Grundriss & Luftbild', fdb: 'MAC-/IP-Finder',
  service: 'Service-Fokus', topohist: 'Topologie-Zeitreise',
  presence: 'Präsenz & IP-Konflikte', blind: 'Blind-Fleck-Alarmierung',
  shared: 'Geteilte Layouts & Rechte',
};
const sectionsDe = ORDER.map((e) => {
  const p = join(DOCS, 'de', e.file.replace(/\.md$/, '.de.md'));
  if (!existsSync(p)) return null;
  return { file: e.file, id: 'de-' + e.id, title: DE_TITLE[e.id] || e.title, md64: b64(stripLeadIn(readFileSync(p, 'utf8'))) };
}).filter(Boolean);
const HAS_DE = sectionsDe.length === ORDER.length;

// marked einmal holen und inline einbetten (robust, offline zur Renderzeit).
let markedJs = '';
try {
  const r = await fetch('https://cdn.jsdelivr.net/npm/marked@12/marked.min.js');
  if (r.ok) markedJs = await r.text();
} catch { /* faellt unten auf CDN-Script zurueck */ }
const markedTag = markedJs
  ? `<script>${markedJs}</script>`
  : `<script src="https://cdn.jsdelivr.net/npm/marked@12/marked.min.js"></script>`;

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>Network Topology for Zabbix \u2014 Handbook v${esc(VERSION)}</title>
${markedTag}
<style>
  :root{ --navy:#10213C; --navy2:#1D416D; --orange:#FF5E00; --ink:#1c2430; --sub:#5b6676;
         --line:#d7dce4; --code-bg:#f4f6fa; --code-ink:#243049; }
  *{ box-sizing:border-box; }
  html,body{ margin:0; padding:0; }
  body{ font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;
        color:var(--ink); }
  @page{ size:A4; margin:18mm 16mm; }
  .page-break{ break-before:page; }
  /* Cover */
  .cover{ height:261mm; display:flex; flex-direction:column; justify-content:center;
          text-align:center; break-after:page; }
  .cover .logo{ margin:0 auto 1.4em; }
  .cover .logo svg{ width:300px; height:auto; display:block; margin:0 auto; }
  .credits .logo.sm svg{ width:140px; height:auto; display:block; margin:0 auto 1em; }
  .cover .kick{ color:var(--orange); font-weight:700; letter-spacing:.14em; text-transform:uppercase; font-size:12px; }
  .cover h1{ font-size:40px; line-height:1.1; margin:.35em 0 .15em; color:var(--navy); }
  .cover .sub{ font-size:17px; color:var(--sub); margin-bottom:2.2em; }
  .cover .ver{ display:inline-block; border:2px solid var(--navy); border-radius:999px;
               padding:.3em 1.1em; font-weight:700; color:var(--navy); }
  .cover .meta{ margin-top:2.6em; color:var(--sub); font-size:13px; }
  .cover .meta b{ color:var(--ink); }
  .rule{ width:60px; height:4px; background:var(--orange); margin:1.4em auto 0; border-radius:2px; }
  /* Sprach-Trenner (deutsche Fassung) */
  .lang-divider{ height:261mm; display:flex; flex-direction:column; justify-content:center;
                 text-align:center; break-after:page; }
  .lang-divider .logo svg{ width:210px; height:auto; display:block; margin:0 auto 1.4em; }
  .lang-divider .kick{ color:var(--orange); font-weight:700; letter-spacing:.14em; text-transform:uppercase; font-size:12px; }
  .lang-divider h1{ font-size:34px; color:var(--navy); margin:.3em 0 0; }
  /* Intro */
  .intro h2{ color:var(--navy); border-bottom:2px solid var(--line); padding-bottom:.3em; }
  .intro p{ font-size:14px; line-height:1.68; max-width:46em; }
  .intro .how{ color:var(--sub); font-size:12.5px; border-left:3px solid var(--orange); padding-left:1em; margin-top:1.5em; }
  /* Gallery */
  .gallery h2{ color:var(--navy); border-bottom:2px solid var(--line); padding-bottom:.3em; margin-bottom:1em; }
  .gallery figure{ margin:0 0 1.2em; break-inside:avoid; }
  .gallery img{ width:100%; border:1px solid var(--line); border-radius:8px; box-shadow:0 1px 5px rgba(16,33,60,.10); }
  .gallery figcaption{ color:var(--sub); font-size:12px; margin-top:.45em; line-height:1.4; }
  /* TOC */
  .toc h2{ color:var(--navy); border-bottom:2px solid var(--line); padding-bottom:.3em; }
  .toc ol{ list-style:none; padding:0; margin:0; }
  .toc > ol > li{ margin:.5em 0; }
  .toc a{ color:var(--ink); text-decoration:none; }
  .toc .g{ font-weight:600; font-size:15px; }
  .toc .g .n{ color:var(--orange); font-weight:700; margin-right:.5em; }
  .toc ul{ list-style:none; padding:0 0 0 1.6em; margin:.2em 0 0; }
  .toc ul li{ color:var(--sub); font-size:12.5px; margin:.12em 0; }
  /* Content */
  section.guide{ break-before:page; }
  section.guide > h1{ color:var(--navy); font-size:26px; margin:0 0 .1em; }
  section.guide > h1 .n{ color:var(--orange); }
  .guide h2{ color:var(--navy); font-size:19px; margin-top:1.5em; border-bottom:1px solid var(--line); padding-bottom:.2em; }
  .guide h3{ color:var(--navy2); font-size:15px; margin-top:1.2em; }
  .guide a{ color:#0b63c4; text-decoration:none; }
  .guide code{ font:12.5px/1.4 "SF Mono",Menlo,Consolas,monospace; background:var(--code-bg);
               color:var(--code-ink); padding:.08em .35em; border-radius:4px; }
  .guide pre{ background:var(--code-bg); border:1px solid var(--line); border-radius:7px;
              padding:.8em 1em; overflow:auto; }
  .guide pre code{ background:none; padding:0; }
  .guide table{ border-collapse:collapse; width:100%; margin:.8em 0; font-size:12.5px; }
  .guide th,.guide td{ border:1px solid var(--line); padding:.4em .6em; text-align:left; vertical-align:top; }
  .guide th{ background:var(--code-bg); color:var(--navy); }
  .guide blockquote{ margin:.8em 0; padding:.1em 1em; border-left:3px solid var(--orange);
                     background:#fff7ef; color:#4a3b28; border-radius:0 6px 6px 0; }
  .guide img{ max-width:100%; }
  .guide h1,.guide h2,.guide h3{ break-after:avoid; }
  .guide pre,.guide table,.guide blockquote{ break-inside:avoid; }
  /* Credits */
  .credits{ break-before:page; height:261mm; display:flex; flex-direction:column; justify-content:center; text-align:center; }
  .credits h2{ color:var(--navy); font-size:22px; }
  .credits .big{ font-size:18px; font-weight:700; color:var(--ink); margin:.2em 0; }
  .credits p{ color:var(--sub); margin:.35em 0; }
  .credits .rule{ margin:1.4em auto; }
  .credits .fine{ font-size:11.5px; color:#8792a2; margin-top:2em; }
</style></head>
<body>

<div class="cover">
  <div class="logo">${LOGO}</div>
  <div class="kick">Zabbix frontend module</div>
  <h1>Network Topology<br>for Zabbix</h1>
  <div class="sub">Installation &amp; operator handbook</div>
  <div class="ver">Version ${esc(VERSION)}</div>
  <div class="rule"></div>
  <div class="meta"><b>${esc(AUTHOR)}</b> &middot; ${esc(SITE)}<br>${esc(REPO)} &middot; ${esc(DATE)}</div>
</div>

<div class="intro page-break">
  <h2>What this is</h2>
  <p><b>Network Topology for Zabbix</b> is a frontend module for Zabbix &mdash; a dedicated page
     under <i>Monitoring &rarr; Network Topology</i>, not a dashboard widget. It draws your network
     as an interactive map from the switches&rsquo; own LLDP/CDP neighbour tables and SNMP, and
     layers optional views on top: VLANs, PoE, loops and rings, UniFi gear, floor plans, a MAC/IP
     finder, and more.</p>
  <p>It runs on Zabbix 7.0&nbsp;LTS, 7.4 and 8.0, and is built on Cytoscape.js (the graph) and
     Leaflet (the geographic map).</p>
  <p>The module is part of <b>ZabFox</b> &mdash; open-source Zabbix tooling by PlaNet&nbsp;Fox
     (Alexander&nbsp;Fox). Project home, downloads and more: <b>zabfox.de</b>. Licensed under the
     GNU Affero General Public License v3.0.</p>
  <p class="how">This handbook is generated from the module&rsquo;s own documentation. Each chapter
     is one setup guide. The module works out of the box for nodes and LLDP/CDP edges; every other
     view is opt-in &mdash; one template or a handful of items, as its chapter describes.</p>
</div>

${SHOTS.length ? `<div class="gallery page-break">
  <h2>The module at a glance</h2>
  ${SHOTS.map((s) => `<figure><img src="${s.uri}" alt=""><figcaption>${esc(s.cap)}</figcaption></figure>`).join('\n  ')}
</div>` : ''}

<div class="toc page-break">
  <h2>Contents</h2>
  <ol id="toc"></ol>
</div>

<div id="content"></div>

${HAS_DE ? `<div class="lang-divider page-break">
  <div class="logo">${LOGO}</div>
  <div class="kick">Deutsche Fassung</div>
  <h1>Handbuch &mdash; Deutsch</h1>
  <div class="rule"></div>
</div>

<div class="intro page-break">
  <h2>Was das ist</h2>
  <p><b>Network Topology for Zabbix</b> ist ein Frontend-Modul f&uuml;r Zabbix &mdash; eine eigene Seite
     unter <i>Monitoring &rarr; Network Topology</i>, kein Dashboard-Widget. Es zeichnet das Netz als
     interaktive Karte aus den LLDP/CDP-Nachbartabellen der Switches und aus SNMP und legt optionale
     Ansichten dar&uuml;ber: VLANs, PoE, Schleifen und Ringe, UniFi-Ger&auml;te, Grundrisse, einen
     MAC-/IP-Finder und mehr.</p>
  <p>Es l&auml;uft auf Zabbix 7.0&nbsp;LTS, 7.4 und 8.0 und baut auf Cytoscape.js (der Graph) und
     Leaflet (die geografische Karte) auf.</p>
  <p>Das Modul ist Teil von <b>ZabFox</b> &mdash; quelloffenes Zabbix-Werkzeug von PlaNet&nbsp;Fox
     (Alexander&nbsp;Fox). Projektseite, Downloads und mehr: <b>zabfox.de</b>. Lizenziert unter der
     GNU Affero General Public License v3.0.</p>
  <p class="how">Dieses Handbuch wird aus der Dokumentation des Moduls erzeugt. Jedes Kapitel ist eine
     Einrichtungs-Anleitung. Das Modul funktioniert ohne Einrichtung f&uuml;r Knoten und
     LLDP/CDP-Kanten; jede weitere Ansicht ist opt-in &mdash; ein Template oder eine Handvoll Items,
     wie im Kapitel beschrieben.</p>
</div>

<div class="toc page-break">
  <h2>Inhalt</h2>
  <ol id="toc-de"></ol>
</div>

<div id="content-de"></div>
` : ''}

<div class="credits">
  <div class="logo sm">${LOGO}</div>
  <h2>Credits</h2>
  <div class="big">${esc(AUTHOR)}</div>
  <p>${esc(SITE)}</p>
  <div class="rule"></div>
  <p>Network Topology for Zabbix &mdash; version ${esc(VERSION)}</p>
  <p>${esc(REPO)}</p>
  <p>Licensed under the GNU Affero General Public License v3.0 (AGPL-3.0)</p>
  <p class="fine">Generated from the project documentation on ${esc(DATE)}.<br>
     The Markdown sources under <code>docs/</code> are the maintained reference; this PDF is a derived snapshot.</p>
</div>

<script id="data" type="application/json">${JSON.stringify(sections).replace(/</g, '\\u003c')}</script>
<script id="data-de" type="application/json">${JSON.stringify(sectionsDe).replace(/</g, '\\u003c')}</script>
<script>
(function(){
  function fromB64(b64){ return new TextDecoder().decode(Uint8Array.from(atob(b64), function(c){return c.charCodeAt(0);})); }
  function render(data, content, toc){
    if(!content || !toc || !data.length) return;
    var fileToId = {}; data.forEach(function(d){ fileToId[d.file] = d.id; });
    data.forEach(function(d, i){
      var n = (i+1);
      var sec = document.createElement('section');
      sec.className = 'guide'; sec.id = 'guide-' + d.id;
      var h1 = document.createElement('h1');
      h1.innerHTML = '<span class="n">' + n + '.</span> ' + d.title;
      sec.appendChild(h1);
      var body = document.createElement('div');
      body.innerHTML = marked.parse(fromB64(d.md64));
      // Cross-Doc-Links (…SETUP.md[#anchor]) auf die internen Sektions-Anker umbiegen.
      body.querySelectorAll('a[href]').forEach(function(a){
        var href = a.getAttribute('href');
        var m = href.match(/^([A-Za-z0-9-]+\\.md)(#.*)?$/);
        if (m && fileToId[m[1]]) a.setAttribute('href', '#guide-' + fileToId[m[1]]);
      });
      var subs = [];
      body.querySelectorAll('h2').forEach(function(h2, j){
        var aid = 'g' + d.id + '-s' + j; h2.id = aid;
        subs.push({ id: aid, text: h2.textContent });
      });
      sec.appendChild(body);
      content.appendChild(sec);
      var li = document.createElement('li');
      li.innerHTML = '<a class="g" href="#guide-' + d.id + '"><span class="n">' + n + '.</span>' + d.title + '</a>';
      if (subs.length){
        var ul = document.createElement('ul');
        subs.forEach(function(s){ var sl=document.createElement('li');
          sl.innerHTML = '<a href="#'+s.id+'">'+s.text+'</a>'; ul.appendChild(sl); });
        li.appendChild(ul);
      }
      toc.appendChild(li);
    });
  }
  render(JSON.parse(document.getElementById('data').textContent), document.getElementById('content'), document.getElementById('toc'));
  var de = document.getElementById('data-de');
  render(de ? JSON.parse(de.textContent) : [], document.getElementById('content-de'), document.getElementById('toc-de'));
  window.__handbookReady = true;
})();
</script>
</body></html>`;

mkdirSync(OUT_DIR, { recursive: true });
const htmlPath = join(OUT_DIR, 'handbook.html');
const pdfPath = join(OUT_DIR, 'network-topology-handbook.pdf');
writeFileSync(htmlPath, html, 'utf8');

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
// FRISCHES Wegwerf-Profil pro Lauf (im OS-Temp): verhindert, dass eine veraltete
// DevToolsActivePort eines toten Chrome gelesen wird und dass ein haengender
// Chrome das Profil sperrt. Wird am Ende geloescht.
const PROFILE = mkdtempSync(join(tmpdir(), 'nt-handbook-chrome-'));

// Dezente Kopf-/Fusszeile auf jeder Seite. Chrome rendert diese Templates in den
// Seitenrand (CSS @page margin); font-size MUSS inline gesetzt werden, sonst winzig.
const headerTpl = `<div style="box-sizing:border-box;width:100%;padding:0 16mm;font-size:8px;color:#9aa4b2;`
  + `display:flex;justify-content:space-between;-webkit-print-color-adjust:exact;">`
  + `<span>Network Topology for Zabbix</span><span>Handbook &middot; v${VERSION}</span></div>`;
const footerTpl = `<div style="box-sizing:border-box;width:100%;padding:0 16mm;font-size:8px;color:#9aa4b2;`
  + `display:flex;justify-content:space-between;-webkit-print-color-adjust:exact;">`
  + `<span>PlaNet Fox &middot; zabfox.de</span>`
  + `<span><span class="pageNumber"></span>&nbsp;/&nbsp;<span class="totalPages"></span></span></div>`;

// Chrome ueber das DevTools-Protokoll treiben (Node v18+ hat globales fetch +
// WebSocket) -> Page.printToPDF mit displayHeaderFooter. Die Kommandozeilen-
// Variante --print-to-pdf kann keine eigenen Kopf-/Fusszeilen.
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--user-data-dir=' + PROFILE, '--remote-debugging-port=0', 'about:blank',
], { stdio: ['ignore', 'ignore', 'ignore'] });

async function cdpPrint() {
  // Von Chrome gewaehlten Debug-Port aus DevToolsActivePort lesen.
  const portFile = join(PROFILE, 'DevToolsActivePort');
  let port = null;
  for (let i = 0; i < 100 && !port; i++) {
    if (existsSync(portFile)) { const f = readFileSync(portFile, 'utf8').split('\n')[0].trim(); if (f) port = f; }
    if (!port) await sleep(100);
  }
  if (!port) throw new Error('Chrome DevTools-Port nicht gefunden');
  // Die Port-Datei erscheint, bevor der HTTP-Endpunkt Verbindungen annimmt ->
  // anpollen statt einmal zu fragen (sonst ECONNREFUSED).
  let ver = null;
  for (let i = 0; i < 80 && !ver; i++) {
    try { ver = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json(); }
    catch { await sleep(100); }
  }
  if (!ver) throw new Error('Chrome DevTools-Endpoint nicht erreichbar (Port ' + port + ')');
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let mid = 0; const pending = new Map();
  ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } };
  const send = (method, params, sessionId) => new Promise((res) => { const id = ++mid; pending.set(id, res); ws.send(JSON.stringify({ id, method, params: params || {}, sessionId })); });

  const tgt = await send('Target.createTarget', { url: pathToFileURL(htmlPath).href });
  const att = await send('Target.attachToTarget', { targetId: tgt.targetId, flatten: true });
  const sid = att.sessionId;
  await send('Page.enable', {}, sid);
  // Warten, bis der clientseitige Markdown-Render fertig ist.
  let ready = false;
  for (let i = 0; i < 150 && !ready; i++) {
    const r = await send('Runtime.evaluate', { expression: 'window.__handbookReady===true', returnByValue: true }, sid);
    if (r && r.result && r.result.value === true) ready = true;
    else await sleep(100);
  }
  if (!ready) console.warn('WARNUNG: Render-Flag nach 15s nicht gesetzt (marked nicht geladen?) — PDF koennte unvollstaendig sein.');
  await sleep(400);
  const pdf = await send('Page.printToPDF', {
    preferCSSPageSize: true, printBackground: true,
    displayHeaderFooter: true, headerTemplate: headerTpl, footerTemplate: footerTpl,
  }, sid);
  writeFileSync(pdfPath, Buffer.from(pdf.data, 'base64'));
  ws.close();
}

try { await cdpPrint(); }
finally {
  try { chrome.kill('SIGKILL'); } catch { /* egal */ }
  try { rmSync(PROFILE, { recursive: true, force: true }); } catch { /* egal */ }
}

console.log('HTML: ' + htmlPath);
console.log('PDF : ' + pdfPath);
