#!/usr/bin/env node
// check-frontend.mjs — prueft, was die Oberflaeche AUSGIBT, nicht nur, dass sie laedt.
//
// WARUM ES DIESEN GATE GIBT
// -------------------------
// Drei der Fehler aus den Meldungen im September 2026 lagen nicht in der Logik,
// sondern in dem, was die Oberflaeche daraus machte — und keiner davon haette
// einen bestehenden Test rot gemacht:
//
//   * Das Detail-Panel zeigte fuer einen Geisterknoten eine gruene Pille
//     "Normal" und leere Felder fuer CPU, Speicher und Ping. Fuer ein Geraet,
//     das gar nicht ueberwacht wird.
//   * Der Tooltip tat dasselbe und schickte sogar die Verlaufsabfrage los, mit
//     einer ID, zu der es keinen Host gibt. An Knoten UND an Kanten.
//   * "Auto" uebernahm eine gespeicherte Anordnung, die 30 von 157 gezeichneten
//     Knoten abdeckte, und die Karte sah aus wie ein Knaeuel.
//
// Alle drei sind Aussagen ueber die AUSGABE. Geprueft wird sie hier ohne
// Browser: die Module bauen ihre Inhalte als HTML-Zeichenkette oder als
// Datenstruktur, und beides laesst sich in Node ansehen.
//
// WAS DAS HIER NICHT IST
// ----------------------
// Kein Browser-Test. Ob die gestrichelte Pille im dunklen Theme gut aussieht
// oder ein Panel umbricht, sagt dieser Gate nicht. Er prueft, WAS dasteht,
// nicht wie es aussieht — und genau daran lagen die Fehler.
//
// Aufruf: node tools/check-frontend.mjs
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const MODULE = (name) => new URL('../assets/js/modules/' + name, import.meta.url).href;

// Minimale DOM-Attrappe. Die Module brauchen davon wenig: ein Element mit
// style/classList, document.createElement fuer Zwischenschritte, und window
// mit NT_CONFIG. Mehr nachzubauen waere eine zweite Browser-Implementierung.
const KOPF = `
    const leer = () => ({ style: {}, classList: { toggle(){}, add(){}, remove(){}, contains: () => false },
        appendChild(){}, addEventListener(){}, removeEventListener(){}, querySelectorAll: () => [],
        querySelector: () => null, setAttribute(){}, remove(){}, innerHTML: '', textContent: '' });
    globalThis.document = { getElementById: () => null, querySelector: () => null,
        querySelectorAll: () => [], createElement: leer, body: leer(), documentElement: leer(),
        addEventListener(){}, removeEventListener(){} };
    globalThis.localStorage = { _d: {}, getItem(k) { return k in this._d ? this._d[k] : null; },
        setItem(k, v) { this._d[k] = String(v); }, removeItem(k) { delete this._d[k]; } };
    try { Object.defineProperty(globalThis, 'navigator', { value: { language: 'en' }, configurable: true }); } catch (e) {}
    globalThis.fetchAufrufe = 0;
    globalThis.fetch = () => { globalThis.fetchAufrufe++; return new Promise(() => {}); };

    // ── Ein DOM, das sich merkt, was gebaut wurde ─────────────────────────
    //
    // Die Attrappe oben verschluckt appendChild und liefert leeren Text — gut
    // genug, damit ein Modul nicht abstuerzt, unbrauchbar, um zu pruefen, WAS
    // es erzeugt hat. Module, die ihre Ausgabe als Zeichenkette bauen, kann
    // man ueber innerHTML pruefen; wer auf Elemente umstellt, verliert genau
    // dieses Pruefmittel.
    //
    // Deshalb hier ein kleines DOM, das Kinder und Text behaelt. Zusammen mit
    // sicht() unten traegt dieselbe Behauptung BEIDE Bauweisen — und damit
    // laesst sich ein Umbau von Zeichenketten auf Elemente ueberhaupt erst
    // absichern, statt ihn auf gut Glueck zu machen.
    globalThis.miniDom = function() {
        const txt = (v) => ({ nodeType: 3, _t: String(v), get textContent() { return this._t; } });
        const el = (tag) => {
            const n = {
                nodeType: 1, tagName: String(tag).toUpperCase(),
                childNodes: [], style: { cssText: '' }, attrs: {}, dataset: {},
                _t: '', innerHTML: '',
                classList: { _s: {}, add(c) { this._s[c] = 1; }, remove(c) { delete this._s[c]; },
                    toggle(c, an) { if (an) this._s[c] = 1; else delete this._s[c]; },
                    contains(c) { return !!this._s[c]; } },
                appendChild(c) { this.childNodes.push(c); this._t = ''; return c; },
                removeChild(c) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); return c; },
                get firstChild() { return this.childNodes[0] || null; },
                // children: nur die ELEMENT-Kinder, wie im echten DOM.
                // clearWrap() in utils.js laeuft darueber, und ohne das Feld
                // bricht jedes Szenario ab, das eine ganze Ansicht rendert
                // statt nur ein Fragment.
                get children() { return this.childNodes.filter((c) => c.nodeType === 1); },
                setAttribute(k, v) {
                    this.attrs[k] = String(v);
                    if (k.indexOf('data-') === 0) this.dataset[k.slice(5)] = String(v);
                },
                getAttribute(k) { return this.attrs[k] === undefined ? null : this.attrs[k]; },
                addEventListener() {}, removeEventListener() {}, remove() {},
                get textContent() {
                    if (this.childNodes.length) {
                        return this.childNodes.map((c) => c.textContent).join('');
                    }
                    return this._t;
                },
                set textContent(v) { this.childNodes = []; this._t = String(v); },
                // Reicht fuer 'tag[attr]' und 'tag' — mehr braucht hier niemand.
                // Von Hand zerlegt statt per Regex: der Ausdruck muesste durch
                // zwei Ebenen Maskierung (Template-Literal, erzeugte Datei),
                // und dabei verliert er zuverlaessig seine Backslashes.
                querySelectorAll(sel) {
                    let t = String(sel).trim(), a = '';
                    const auf = t.indexOf('[');
                    if (auf >= 0) {
                        a = t.slice(auf + 1, t.indexOf(']') >= 0 ? t.indexOf(']') : t.length);
                        t = t.slice(0, auf);
                    }
                    const raus = [];
                    const lauf = (k) => k.childNodes.forEach((c) => {
                        if (c.nodeType !== 1) return;
                        const tagOk  = !t || c.tagName === t.toUpperCase();
                        const attrOk = !a || c.attrs[a] !== undefined;
                        if (tagOk && attrOk) raus.push(c);
                        lauf(c);
                    });
                    lauf(this);
                    return raus;
                },
                querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
            };
            return n;
        };
        return {
            el, txt,
            document: {
                createElement: el,
                createElementNS: (ns, tag) => el(tag),
                createTextNode: txt,
                getElementById: () => null,
                querySelector: () => null, querySelectorAll: () => [],
                body: el('body'), documentElement: el('html'),
                addEventListener() {}, removeEventListener() {},
            },
        };
    };

    // Was ein Modul ausgegeben hat — egal ob als Zeichenkette oder als Knoten.
    globalThis.sicht = (n) => (n && n.innerHTML) ? n.innerHTML : (n ? n.textContent : '');
`;

let fehler = 0;
const pruefe = (was, gegeben, erwartet) => {
    const ok = JSON.stringify(gegeben) === JSON.stringify(erwartet);
    if (!ok) fehler++;
    console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${was.padEnd(52)} ${ok ? '' : `got=${JSON.stringify(gegeben)} want=${JSON.stringify(erwartet)}`}`);
};

// Ein Szenario laeuft im eigenen Prozess: die Module lesen NT_CONFIG beim
// Import, und ESM cacht pro Prozess. Zwei Szenarien mit verschiedener
// Konfiguration im selben Prozess bekaemen den Stand des ersten.
function szenario(name, cfg, rumpf) {
    const dir  = mkdtempSync(join(tmpdir(), 'nt-frontend-'));
    const file = join(dir, 'run.mjs');
    writeFileSync(file, `${KOPF}
        globalThis.window = { NT_CONFIG: ${JSON.stringify(cfg)},
            location: { pathname: '/zabbix.php', search: '', href: 'http://x/zabbix.php' },
            open(){}, innerWidth: 1600, innerHeight: 900 };
        globalThis.NT_CONFIG = window.NT_CONFIG;
        ${rumpf}
    `);
    const p = spawnSync(process.execPath, [file], { encoding: 'utf8' });
    if (p.status !== 0) {
        console.error(`  [FAIL] ${name}: Szenario brach ab\n${(p.stderr || '').split('\n').slice(0, 6).join('\n')}`);
        fehler++;
        return null;
    }
    try {
        return JSON.parse(p.stdout.trim().split('\n').pop());
    } catch (e) {
        console.error(`  [FAIL] ${name}: keine Antwort (${(p.stdout || '').slice(0, 120)})`);
        fehler++;
        return null;
    }
}

const nurText = (html) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

console.log('\n  Detail-Panel: ein Geist ist kein Host\n');
const panel = szenario('panel', { lang: 'en_US' }, `
    const { showDetail } = await import(${JSON.stringify(MODULE('detail-panel.js'))});
    // Echtes Mini-DOM statt einer Attrappe: so traegt dieselbe Behauptung
    // den Zeichenketten-Bau wie den Element-Bau, und der Umbau des Panels
    // hat ein Netz, statt eines zu brauchen.
    const dom = miniDom();
    globalThis.document = dom.document;
    const p1 = dom.el('div');
    showDetail(p1, { id: 'ghost_02_5e_10_00_00_01', label: '02:5E:10:00:00:01',
        host: '02:5E:10:00:00:01', type: 'ghost', severity: 0, _isGhost: true,
        _ghostSrc: ['cdp'], _ghostSeenBy: ['lab-sw-01'], _ghostChassis: '02:5E:10:00:00:01',
        _ghostCaps: ['Bridge'], _ghostDesc: 'Example vendor' }, null);
    const p2 = dom.el('div');
    showDetail(p2, { id: '10084', label: 'lab-sw-01', host: 'lab-sw-01', type: 'switch',
        severity: 0, ip: '10.99.0.5', iftype: 'SNMP', cpu: 12, memory: 40, ping: 0.4 }, null);
    const kante = { data: (k) => ({ source: 'ap1', target: 'sw1', portSrc: 'eth0', portTgt: 'Gi1/0/8' })[k],
        source: () => ({ id: () => 'ap1', data: () => 'ap-1' }),
        target: () => ({ id: () => 'sw1', data: (k) => k === 'label' ? 'lab-sw-01' : false }) };
    const p3 = dom.el('div');
    showDetail(p3, { id: 'ap1', label: 'ap-1', host: 'ap-1', type: 'wireless', severity: 0 },
        { getElementById: () => ({ connectedEdges: () => [kante] }) });
    // Der Punkt der ganzen Umstellung: ein Geraetename, der wie Markup
    // aussieht, darf keines werden. LLDP-Namen kommen von fremden Geraeten,
    // die niemand hier kontrolliert — das ist der Fall, vor dem die
    // Projektregel warnt.
    const boese = '<img src=x onerror=alert(1)>';
    const p4 = dom.el('div');
    showDetail(p4, { id: 'g1', label: boese, host: boese, type: 'ghost',
        severity: 0, _isGhost: true, _ghostSrc: ['lldp'], _ghostSeenBy: ['sw-1'],
        _ghostDesc: '<script>x</script>' }, null);

    const s1 = sicht(p1), s2 = sicht(p2), s3 = sicht(p3), s4 = sicht(p4);
    console.log(JSON.stringify({
        geistStatus:  /NOT MONITORED/.test(s1),
        geistNormal:  /Normal/.test(s1),
        geistRinge:   /CPU/.test(s1),
        geistQuelle:  /CDP/.test(s1) && /lab-sw-01/.test(s1),
        geistMac:     /02:5E:10:00:00:01/.test(s1),
        hostRinge:    /CPU/.test(s2),
        hostStatus:   /Normal/.test(s2),
        hostName:     /lab-sw-01/.test(s2),
        hostIp:       /10[.]99[.]0[.]5/.test(s2),
        // Der Name steht als TEXT da — und es ist kein einziges Element
        // daraus entstanden.
        boeseText:    s4.indexOf(boese) >= 0,
        boeseBilder:  p4.querySelectorAll('img').length,
        boeseSkripte: p4.querySelectorAll('script').length,
        portPaar:     /eth0/.test(s3) && /Gi1\\/0\\/8/.test(s3),
    }));
`);
if (panel) {
    pruefe('Geist: Status "nicht ueberwacht"',      panel.geistStatus, true);
    pruefe('Geist: kein gruenes "Normal"',          panel.geistNormal, false);
    pruefe('Geist: keine Metrik-Ringe',             panel.geistRinge,  false);
    pruefe('Geist: Quelle und Melder stehen da',    panel.geistQuelle, true);
    pruefe('Geist: MAC steht da',                   panel.geistMac,    true);
    pruefe('Host: Ringe bleiben',                   panel.hostRinge,   true);
    pruefe('Host: Status bleibt',                   panel.hostStatus,  true);
    pruefe('Host: Name und IP stehen da',           [panel.hostName, panel.hostIp], [true, true]);
    pruefe('Name mit Markup bleibt lesbarer Text',  panel.boeseText,   true);
    // Das ist die Zusicherung, die vor dem Umbau an esc() hing und seitdem
    // an der Bauweise haengt: aus Text entsteht kein Element.
    pruefe('und erzeugt kein einziges Element',
        [panel.boeseBilder, panel.boeseSkripte], [0, 0]);
    pruefe('Verbindungsliste nennt beide Ports',    panel.portPaar,    true);
}

console.log('\n  Tooltip: auch dort ist ein Geist kein Host\n');
const tip = szenario('tooltip', { lang: 'en_US', data_url: 'zabbix.php?action=network.topology.data' }, `
    const T = await import(${JSON.stringify(MODULE('tooltip.js'))});
    const evt = { originalEvent: { clientX: 10, clientY: 10 } };
    T.showTip(evt, { id: 'ghost_x', label: '02:5E:10:00:00:01', _isGhost: true,
        _ghostSrc: ['lldp'], _ghostSeenBy: ['lab-sw-01'], cpu: null, ping: null });
    const nachKnoten = globalThis.fetchAufrufe;
    T.showEdgeTip(evt, { source: 'ghost_x', target: '10084', trafficIn: 0, trafficOut: 0,
        _isGhostEdge: true }, '02:5E:10:00:00:01', 'lab-sw-01');
    console.log(JSON.stringify({ fetchKnoten: nachKnoten, fetchGesamt: globalThis.fetchAufrufe }));
`);
if (tip) {
    pruefe('Geist-Knoten: keine Verlaufsabfrage',   tip.fetchKnoten,  0);
    pruefe('Geist-Kante: keine Verlaufsabfrage',    tip.fetchGesamt,  0);
}

console.log('\n  Geisterfilter: ohne Endgeraete\n');
const filter = szenario('filter', { lang: 'en_US' }, `
    const { injectGhostNodes } = await import(${JSON.stringify(MODULE('build-elements.js'))});
    const q = [{ id: 'sw1', label: 'lab-sw-01', unmatched: [
        { raw: 'ap-1',   src: 'lldp', caps: ['Bridge', 'WLAN AP'] },
        { raw: 'pc-17',  src: 'lldp', caps: ['Station'] },
        { raw: 'tel-3',  src: 'lldp', caps: ['Telephone'] },
        { raw: 'stumm',  src: 'lldp' } ] }];
    const knoten = [{ id: 'sw1', label: 'lab-sw-01' }];
    const alle  = injectGhostNodes(knoten, [], q, 'all');
    const infra = injectGhostNodes(knoten, [], q, 'infra');
    console.log(JSON.stringify({
        alle:   alle.nodes.length, alleKanten: alle.edges.length,
        infra:  infra.nodes.map((n) => n.label).sort(),
        infraKanten: infra.edges.length, gefiltert: infra.gefiltert,
    }));
`);
if (filter) {
    pruefe('alle: vier Geister',                    filter.alle,        5);
    pruefe('ohne Endgeraete: AP und Unbekannter',   filter.infra,       ['ap-1', 'lab-sw-01', 'stumm']);
    pruefe('deren Kanten verschwinden mit',         filter.infraKanten, 2);
    pruefe('gemeldet wird, wie viele wegfielen',    filter.gefiltert,   2);
}

console.log('\n  OSPF-Fernenden (§71 Inkrement 3): L3-Peer ohne Host als Geist\n');
const ospfg = szenario('ospf-ghosts', { lang: 'en_US' }, `
    const { injectOspfGhosts, buildEdgeElements } = await import(${JSON.stringify(MODULE('build-elements.js'))});
    const knoten = [{ id: '100', label: 'core-rtr-a' }, { id: '200', label: 'core-rtr-b' }];
    const far = [
        { reporter: '100', rtr_id: '10.255.0.9', ip: '203.0.113.9' },  // ferner Peer, von 100 gesehen
        { reporter: '200', rtr_id: '10.255.0.9', ip: '203.0.113.9' },  // DERSELBE, von 200 — ein Geist, zwei Kanten
        { reporter: '999', rtr_id: '10.255.0.7', ip: '' },             // Melder nicht auf der Karte -> raus
        { reporter: '100', rtr_id: '', ip: '' }                        // ohne Identitaet -> raus
    ];
    const r = injectOspfGhosts(knoten, [], far);
    const ghostNode = r.nodes.filter(function(n){ return n._isOspfGhost; });
    // Kanten-Elemente bauen: der Fernende muss teal (kind ospf) UND Geist sein.
    const edgeEls = buildEdgeElements(r.edges, r.nodes);
    const anOspfGhostEdge = edgeEls.filter(function(el){
        return el.data._isGhostEdge && el.data.kind === 'ospf' && el.data._isOspfEdge;
    });
    console.log(JSON.stringify({
        ghostNodes:  ghostNode.length,
        ghostLabel:  (ghostNode[0] || {}).label || '',
        ghostRtrId:  (ghostNode[0] || {})._ghostRtrId || '',
        ghostSrc:    ((ghostNode[0] || {})._ghostSrc || []).join(','),
        severity:    (ghostNode[0] || {}).severity,
        ghostEdges:  r.edges.length,
        ospfGhostEdges: anOspfGhostEdge.length,
        edgeHasTraffic: edgeEls.some(function(el){ return el.data.trafficIn > 0 || el.data.trafficOut > 0; })
    }));
`);
if (ospfg) {
    pruefe('ein Geist (derselbe Peer dedupt)',       ospfg.ghostNodes,   1);
    pruefe('Label = Router-ID',                      ospfg.ghostLabel,   '10.255.0.9');
    pruefe('Router-ID durchgereicht',                ospfg.ghostRtrId,   '10.255.0.9');
    pruefe('Herkunft OSPF',                          ospfg.ghostSrc,     'ospf');
    pruefe('severity 0 (nichts bekannt)',            ospfg.severity,     0);
    pruefe('zwei Kanten (je Melder eine)',           ospfg.ghostEdges,   2);
    pruefe('beide Kanten sind OSPF-Geister-Kanten',  ospfg.ospfGhostEdges, 2);
    pruefe('Geister-Kante traegt keinen Traffic',    ospfg.edgeHasTraffic, false);
}

console.log('\n  OSPF unnumbered (0.0.0.0): addresslose Fernenden fallen NICHT zu EINEM Geist zusammen\n');
const ospfUn = szenario('ospf-unnumbered', { lang: 'en_US' }, `
    const { injectOspfGhosts } = await import(${JSON.stringify(MODULE('build-elements.js'))});
    const knoten = [{ id: '100', label: 'core-rtr-a' }, { id: '200', label: 'core-rtr-b' }];
    const far = [
        { reporter: '100', rtr_id: '', ip: '0.0.0.0' },           // unnumbered, keine ID
        { reporter: '200', rtr_id: '', ip: '0.0.0.0' },           // anderer Router, auch unnumbered
        { reporter: '100', rtr_id: '10.255.0.7', ip: '0.0.0.0' }  // unnumbered MIT Router-ID -> echter Geist
    ];
    const r = injectOspfGhosts(knoten, [], far);
    const ghosts = r.nodes.filter(function(n){ return n._isOspfGhost; });
    console.log(JSON.stringify({
        ghostNodes:  ghosts.length,
        ghostId:     (ghosts[0] || {}).id || '',
        anyZeroGhost: ghosts.some(function(n){
            return String(n.id).indexOf('0.0.0.0') !== -1 || n.label === '0.0.0.0';
        })
    }));
`);
if (ospfUn) {
    // Zwei addresslose Nachbarn OHNE Router-ID verschwinden (keine Identitaet);
    // der eine MIT Router-ID bleibt ein echter, nach ihr benannter Geist. Es
    // entsteht KEIN gemeinsamer ospfghost_0.0.0.0 (der alte False-Merge).
    pruefe('nur der Peer mit Router-ID wird Geist', ospfUn.ghostNodes, 1);
    pruefe('kein 0.0.0.0-Sammelgeist',              ospfUn.anyZeroGhost, false);
    pruefe('Geist traegt die Router-ID',            ospfUn.ghostId, 'ospfghost_10.255.0.7');
}

console.log('\n  BGP-Fernenden (§71): eBGP-Peer ohne Host als Geist, AS-beschriftet\n');
const bgpg = szenario('bgp-ghosts', { lang: 'en_US' }, `
    const { injectBgpGhosts, buildEdgeElements } = await import(${JSON.stringify(MODULE('build-elements.js'))});
    const knoten = [{ id: '100', label: 'core-rtr-a' }, { id: '200', label: 'core-rtr-b' }];
    const far = [
        { reporter: '100', rtr_id: '198.51.100.1', ip: '203.0.113.9', remote_as: '64501' },  // ISP, von 100
        { reporter: '200', rtr_id: '198.51.100.1', ip: '203.0.113.9', remote_as: '64501' },  // DERSELBE, von 200
        { reporter: '999', rtr_id: '', ip: '', remote_as: '64502' },                         // Melder nicht auf Karte -> raus
        { reporter: '100', rtr_id: '', ip: '', remote_as: '' }                               // ohne Identitaet -> raus
    ];
    const r = injectBgpGhosts(knoten, [], far);
    const ghostNode = r.nodes.filter(function(n){ return n._isBgpGhost; });
    const edgeEls = buildEdgeElements(r.edges, r.nodes);
    const bgpGhostEdge = edgeEls.filter(function(el){
        return el.data._isGhostEdge && el.data.kind === 'bgp' && el.data._isBgpEdge;
    });
    // Multihoming: zwei VERSCHIEDENE Router im SELBEN AS (eBGP zu zwei
    // ISP-Border-Routern) muessen ZWEI Geister bleiben, nicht zu einem per-AS
    // verschmelzen. Identitaet ist das Geraet (Router-ID/IP), nicht das AS.
    const multi = injectBgpGhosts([{ id: '100', label: 'rtr' }], [], [
        { reporter: '100', rtr_id: '198.51.100.1', ip: '203.0.113.9', remote_as: '64501' },
        { reporter: '100', rtr_id: '198.51.100.2', ip: '203.0.113.10', remote_as: '64501' }
    ]);
    console.log(JSON.stringify({
        ghostNodes:  ghostNode.length,
        ghostLabel:  (ghostNode[0] || {}).label || '',
        ghostAsn:    (ghostNode[0] || {})._ghostAsn || '',
        ghostSrc:    ((ghostNode[0] || {})._ghostSrc || []).join(','),
        severity:    (ghostNode[0] || {}).severity,
        ghostEdges:  r.edges.length,
        bgpGhostEdges: bgpGhostEdge.length,
        edgeHasTraffic: edgeEls.some(function(el){ return el.data.trafficIn > 0 || el.data.trafficOut > 0; }),
        multihomeGhosts: multi.nodes.filter(function(n){ return n._isBgpGhost; }).length
    }));
`);
if (bgpg) {
    pruefe('ein Geist (derselbe Peer dedupt)',       bgpg.ghostNodes,   1);
    pruefe('Label = AS-Nummer',                      bgpg.ghostLabel,   'AS64501');
    pruefe('AS durchgereicht',                       bgpg.ghostAsn,     '64501');
    pruefe('Herkunft BGP',                           bgpg.ghostSrc,     'bgp');
    pruefe('severity 0 (nichts bekannt)',            bgpg.severity,     0);
    pruefe('zwei Kanten (je Melder eine)',           bgpg.ghostEdges,   2);
    pruefe('beide Kanten sind BGP-Geister-Kanten',   bgpg.bgpGhostEdges, 2);
    pruefe('Geister-Kante traegt keinen Traffic',    bgpg.edgeHasTraffic, false);
    pruefe('Multihoming: selbes AS, 2 Router -> 2 Geister', bgpg.multihomeGhosts, 2);
}

console.log('\n  IP/ARP-Kante (§71-Abschluss): getypt, gated, kein Kabel\n');
const iparp = szenario('ip-edge', { lang: 'en_US' }, `
    const { buildEdgeElements } = await import(${JSON.stringify(MODULE('build-elements.js'))});
    const nodes = [{ id: '100', label: 'fw' }, { id: '200', label: 'nas' }];
    const edges = [{ id: 'ip_100_200', from: '100', to: '200', _type: 'ip',
                    src: ['ip'], confidence: 'ip-mutual', reporter: '100' }];
    // Overlay AUS -> die Kante darf NICHT im Graphen sein.
    window._ntIpOn = false;
    const off = buildEdgeElements(edges, nodes);
    // Overlay AN -> Kante erscheint, kind 'ip', kein Kabel, kein Traffic.
    window._ntIpOn = true;
    const on = buildEdgeElements(edges, nodes);
    const ipEl = on.filter(function(el){ return el.data.kind === 'ip'; });
    console.log(JSON.stringify({
        whenOff: off.length,
        whenOn:  ipEl.length,
        isLLDP:  (ipEl[0] || {data:{}}).data.isLLDP,
        isIpEdge: (ipEl[0] || {data:{}}).data._isIpEdge,
        traffic: on.some(function(el){ return el.data.trafficIn > 0 || el.data.trafficOut > 0; })
    }));
`);
if (iparp) {
    pruefe('Overlay aus -> Kante nicht im Graphen', iparp.whenOff, 0);
    pruefe('Overlay an -> eine IP-Kante',           iparp.whenOn,  1);
    pruefe('IP-Kante ist kein LLDP/Kabel',          iparp.isLLDP,  false);
    pruefe('IP-Kante traegt _isIpEdge',             iparp.isIpEdge, true);
    pruefe('IP-Kante traegt keinen Traffic',        iparp.traffic, false);
}

// VPN-Overlay: tag-deklarierter Tunnel (nt:vpn). Wie IP/OSPF/BGP eine logische
// Kante — aus = nicht im Graphen, an = kind 'vpn', kein Kabel. Zusaetzlich die
// zentrale Regel pruefen: edge-class muss VPN als logisch (nie Kabel) einordnen,
// sonst zaehlten SPOF/Pfad/Root-Cause/What-if einen Tunnel als Weg.
const vpn = szenario('vpn-edge', { lang: 'en_US' }, `
    const { buildEdgeElements } = await import(${JSON.stringify(MODULE('build-elements.js'))});
    const { isAlwaysLogicalEdge, countsAsCable } = await import(${JSON.stringify(MODULE('edge-class.js'))});
    const nodes = [{ id: '100', label: 'site-a-fw' }, { id: '200', label: 'site-b-fw' }];
    // Inkrement 2: Status (down) muss durchreichen, OHNE die Logisch/Kein-Kabel-
    // Natur zu aendern — eine rote Kante ist immer noch kein Weg.
    const edges = [{ id: 'vpn_1', from: '100', to: '200', _type: 'vpn',
                    kind: 'vpn', src: ['vpn'], _isVpnEdge: true, _vpnStatus: 'down' }];
    const edgesNoStatus = [{ id: 'vpn_2', from: '100', to: '200', _type: 'vpn',
                    kind: 'vpn', src: ['vpn'], _isVpnEdge: true }];
    window._ntVpnOn = false;
    const off = buildEdgeElements(edges, nodes);
    window._ntVpnOn = true;
    const on = buildEdgeElements(edges, nodes);
    const bare = buildEdgeElements(edgesNoStatus, nodes).filter(function(el){ return el.data.kind === 'vpn'; });
    const vpnEl = on.filter(function(el){ return el.data.kind === 'vpn'; });
    const d = (vpnEl[0] || {data:{}}).data;
    console.log(JSON.stringify({
        whenOff: off.length,
        whenOn:  vpnEl.length,
        isLLDP:  d.isLLDP,
        isVpnEdge: d._isVpnEdge,
        traffic: on.some(function(el){ return el.data.trafficIn > 0 || el.data.trafficOut > 0; }),
        logical: isAlwaysLogicalEdge(d),
        cable:   countsAsCable(d, {}),
        status:  d.vpnStatus,
        statusDefault: (bare[0] || {data:{}}).data.vpnStatus
    }));
`);
if (vpn) {
    pruefe('Overlay aus -> Tunnel nicht im Graphen', vpn.whenOff, 0);
    pruefe('Overlay an -> eine VPN-Kante',           vpn.whenOn,  1);
    pruefe('VPN-Kante ist kein LLDP/Kabel',          vpn.isLLDP,  false);
    pruefe('VPN-Kante traegt _isVpnEdge',            vpn.isVpnEdge, true);
    pruefe('VPN-Kante traegt keinen Traffic',        vpn.traffic, false);
    pruefe('edge-class: VPN ist logisch',            vpn.logical, true);
    pruefe('edge-class: VPN zaehlt NIE als Kabel',   vpn.cable,   false);
    pruefe('Status down reicht als vpnStatus durch', vpn.status,  'down');
    pruefe('ohne Status -> vpnStatus unknown',       vpn.statusDefault, 'unknown');
}

// VPN-Kante im Detail-Panel (Inkrement 2, Abschluss): ein Klick auf die
// Tunnel-Kante zeigt KEINE irrefuehrende Kabel-Ansicht (Belege/Ports/Traffic),
// sondern Zugehoerigkeit, up/down-Status und — ehrlich wie die LLDP-Belege —
// welches Item die Faerbung treibt, mit letztem Wert. Der eigene fruehe Zweig
// muss greifen (kein "Ports: none"/"Traffic: none" im Panel).
console.log('\n  VPN-Kante: Detail-Panel zeigt Status + Herkunft\n');
const vpnPanel = szenario('vpn-panel', { lang: 'en_US' }, `
    const dom = miniDom();
    globalThis.document = dom.document;
    globalThis.window = { NT_CONFIG: {} };
    globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    const E = await import(${JSON.stringify(MODULE('edge-detail.js'))});
    const node = (id, label) => ({ length: 1, id: () => id,
        data: (k) => ({ label: label, last_seen: 0 })[k] });
    const N = { '100': node('100', 'fw-a'), '200': node('200', 'fw-b') };
    const cy = { getElementById: (id) => N[String(id)] || { length: 0, data: () => undefined } };
    const clock = Math.floor(Date.now() / 1000) - 120;
    const mkEdge = (data) => ({ data: () => data, hasClass: () => false,
        source: () => N['100'], target: () => N['200'], cy: () => cy });
    // (a) mit Status-Item
    const up = dom.el('div');
    E.showEdgeDetail(up, mkEdge({ id: 'vpn0', kind: 'vpn', _isVpnEdge: true,
        src: ['vpn'], vpnStatus: 'up', reporters: ['100','200'], confirmed: true,
        vpnReadings: [{ host: '100', key: 'net.if.status[13]', state: 'up', value: '1', clock: clock }] }));
    const upTxt = up.textContent;
    // (b) ohne Status-Item
    const bare = dom.el('div');
    E.showEdgeDetail(bare, mkEdge({ id: 'vpn1', kind: 'vpn', _isVpnEdge: true,
        src: ['vpn'], vpnStatus: 'unknown', reporters: ['100','200'], confirmed: true,
        vpnReadings: [] }));
    const bareTxt = bare.textContent;
    console.log(JSON.stringify({
        vpnPille:   upTxt.indexOf('VPN') >= 0,
        statusUp:   upTxt.indexOf('Up') >= 0,
        itemKey:    upTxt.indexOf('net.if.status[13]') >= 0,
        wert:       upTxt.indexOf('= 1') >= 0,
        hostLabel:  upTxt.indexOf('fw-a') >= 0,
        // KEINE Kabel-Abschnitte (der fruehe Zweig kehrt davor zurueck).
        keinePorts: upTxt.indexOf('Ports') < 0 && upTxt.indexOf('Traffic') < 0,
        // Ohne Key: ehrlicher Hinweis statt erfundenem up/down.
        nokeyHint:  bareTxt.indexOf('No status item') >= 0,
    }));
`);
if (vpnPanel) {
    pruefe('Panel traegt die VPN-Pille',             vpnPanel.vpnPille, true);
    pruefe('... und den up-Status',                  vpnPanel.statusUp, true);
    pruefe('... nennt das treibende Item',           vpnPanel.itemKey, true);
    pruefe('... mit letztem Wert',                   vpnPanel.wert, true);
    pruefe('... und dem Host-Label',                 vpnPanel.hostLabel, true);
    pruefe('keine irrefuehrende Kabel-Ansicht',      vpnPanel.keinePorts, true);
    pruefe('ohne Status-Item: ehrlicher Hinweis',    vpnPanel.nokeyHint, true);
}

console.log('\n  Layout "auto": wann die eigene Anordnung noch gilt\n');
const positionen = {};
for (let i = 1; i <= 30; i++) positionen['h' + i] = { x: i * 50, y: i * 30 };
const layout = szenario('layout',
    { lang: 'en_US', user_id: 'u1', selected_groupids: ['4'],
      positions: { shared: { 4: positionen }, personal: {} } }, `
    const L = await import(${JSON.stringify(MODULE('layouts.js'))});
    const hosts = Array.from({ length: 30 }, (_, i) => ({ id: 'h' + (i + 1) }));
    const geister = (n) => Array.from({ length: n }, (_, i) => ({ id: 'ghost_g' + i }));
    const kanten = hosts.slice(1).map((h) => ({ source: 'h1', target: h.id }));
    const lauf = (n) => {
        const cfg = L.buildLayoutConfig('auto', hosts.concat(geister(n)), kanten, false);
        return cfg.name + '/' + (L.letzterLayoutGrund() || '-');
    };
    console.log(JSON.stringify({ ohne: lauf(0), wenige: lauf(20), viele: lauf(127) }));
`);
if (layout) {
    pruefe('ohne Geister: gespeicherte Anordnung',  layout.ohne,   'preset/-');
    pruefe('wenige Geister: bleibt dabei',          layout.wenige, 'preset/-');
    pruefe('Geister ueberwiegen: frisch, mit Grund', layout.viele, 'cose/geister');
}

// Schichten nach Hop-Abstand. Der Fall, wegen dem es das gibt: in einem
// Campusnetz sind Kern, Verteilung und Zugang ALLE 'switch', das vorhandene
// Hierarchie-Layout sortiert nach Geraetetyp und legt sie damit in eine Zeile.
console.log('\n  Hop-Layout: Kern oben, Zugang unten\n');
const hopLayout = szenario('hops', { lang: 'en_US' }, `
    const L = await import(${JSON.stringify(MODULE('layouts.js'))});
    const nodes = [{ id: 'core', type: 'switch' }];
    const edges = [];
    for (let d = 1; d <= 3; d++) {
        nodes.push({ id: 'dist' + d, type: 'switch' });
        edges.push({ source: 'core', target: 'dist' + d });
        // Zwei Kabel zum Kern: ein Buendel darf den Abstand nicht veraendern.
        edges.push({ source: 'core', target: 'dist' + d });
        for (let a = 1; a <= 4; a++) {
            nodes.push({ id: 'acc' + d + '_' + a, type: 'switch' });
            edges.push({ source: 'dist' + d, target: 'acc' + d + '_' + a });
        }
    }
    // Eine Insel ohne Weg zur Wurzel.
    nodes.push({ id: 'insel', type: 'switch' });

    const cfg = L.buildLayoutConfig('hops', nodes, edges, true);
    const pos = (id) => cfg.positions({ id: () => id });
    const gross = Array.from({ length: 160 }, (_, i) => ({ id: 'n' + i, type: 'switch' }));
    const grossK = gross.slice(1).map((n) => ({ source: 'n0', target: n.id }));

    // Breiter Tier: ein Kern, 800 Blaetter direkt daran. Ohne Umbruch waere der
    // Tier 800 Knoten breit und 2 hoch -> fit() schrumpft auf Sub-Pixel, die
    // Karte schien leer (2000-Host-Lasttest, 2026-10-28). Mit Umbruch bleibt das
    // Bild grob quadratisch. Hier das Seitenverhaeltnis und die groesste Zeile
    // messen.
    const wideN = [{ id: 'c', type: 'switch' }];
    const wideE = [];
    for (let i = 0; i < 800; i++) { wideN.push({ id: 'leaf' + i, type: 'server' }); wideE.push({ source: 'c', target: 'leaf' + i }); }
    const wideCfg = L.buildLayoutConfig('hops', wideN, wideE, true);
    const wp = wideN.map((n) => wideCfg.positions({ id: () => n.id })).filter(Boolean);
    let x1 = Infinity, x2 = -Infinity, y1 = Infinity, y2 = -Infinity;
    const perRow = {};
    wp.forEach((p) => { x1 = Math.min(x1, p.x); x2 = Math.max(x2, p.x); y1 = Math.min(y1, p.y); y2 = Math.max(y2, p.y); perRow[p.y] = (perRow[p.y] || 0) + 1; });
    const w = x2 - x1, h = y2 - y1;

    console.log(JSON.stringify({
        name: cfg.name,
        core: pos('core').y,
        dist: pos('dist1').y,
        acc:  pos('acc1_1').y,
        accGleich: pos('acc1_1').y === pos('acc3_4').y,
        distGleich: pos('dist1').y === pos('dist3').y,
        insel: pos('insel').y,
        autoGross: L.buildLayoutConfig('auto', gross, grossK, true).name,
        wideAll: wp.length,
        wideAspect: Math.round((w / Math.max(h, 1)) * 100) / 100,
        wideMaxRow: Math.max.apply(null, Object.keys(perRow).map((k) => perRow[k])),
    }));
`);
if (hopLayout) {
    pruefe('Preset-Positionen',               hopLayout.name, 'preset');
    pruefe('Kern ueber Verteilung',           hopLayout.core < hopLayout.dist, true);
    pruefe('Verteilung ueber Zugang',         hopLayout.dist < hopLayout.acc,  true);
    pruefe('eine Schicht, eine Hoehe',        [hopLayout.accGleich, hopLayout.distGleich], [true, true]);
    pruefe('Buendel aendert den Abstand nicht', hopLayout.dist, 190);
    pruefe('Insel ganz unten, nicht auf 0',   hopLayout.insel > hopLayout.acc, true);
    pruefe('auto waehlt es bei 160 Knoten',   hopLayout.autoGross, 'preset');
    // Breiter Tier: alle Knoten platziert, Zeile umgebrochen (~sqrt(N)), und das
    // Seitenverhaeltnis bleibt beschraenkt — sonst klemmt fit() und die Karte
    // ist leer (2000-Host-Lasttest, 2026-10-28).
    pruefe('breiter Tier: alle 801 Knoten platziert', hopLayout.wideAll, 801);
    pruefe('breiter Tier: Zeile umgebrochen (<= 40)',  hopLayout.wideMaxRow <= 40, true);
    pruefe('breiter Tier: Seitenverhaeltnis <= 4',     hopLayout.wideAspect <= 4, true);
}

// Ein LAG-Member kann auf zwei Arten tot sein: nicht mehr gemeldet (stale)
// oder gemeldet, aber der Port ist unten. Das Buendel muss BEIDES zaehlen —
// die zweite Art haelt die Gegenseite fuer die Dauer der Stale-TTL am Leben,
// und eingeklappt wuerde die Karte sonst "x4, alles gut" behaupten.
console.log('\n  Parallele Links: ein totes Kabel faellt auf\n');
const bund = szenario('bundle', { lang: 'en_US' }, `
    const P = await import(${JSON.stringify(MODULE('parallel-links.js'))});
    const member = (id, extra) => ({ data: Object.assign(
        { id, source: 'core', target: 'acc', isLLDP: true, portSrc: 'Gi1/0/' + id,
          trafficIn: 10, trafficOut: 5, perLink: true, capBps: 1e9 }, extra) });
    const lauf = (extras) => {
        const els = extras.map((e, i) => member(String(i + 1), e));
        P.annotateBundles(els);
        const lead = els[0].data;
        const kante = { data: (k) => k === undefined ? lead : lead, hasClass: () => true };
        const td = P.trunkData(kante);
        return { label: lead.tLabel.split('\\n')[0], down: lead.bundleDown,
                 portDown: td.portDown, err: td.ifaceErr };
    };
    console.log(JSON.stringify({
        alleOk:   lauf([{}, {}, {}]),
        einerAus: lauf([{}, { portDown: true }, {}]),
        einerAlt: lauf([{}, { _isStaleEdge: true }, {}]),
        alleAus:  lauf([{ portDown: true }, { portDown: true }]),
        fehler:   lauf([{}, { ifaceErr: 42 }]),
    }));
`);
if (bund) {
    pruefe('alle Member laufen: nur die Anzahl',   bund.alleOk.label,   '\u00d73');
    pruefe('Port unten: zaehlt als ausgefallen',   bund.einerAus.label, '\u00d73 (1 down)');
    pruefe('Port unten: Trunk nicht komplett rot', bund.einerAus.portDown, false);
    pruefe('nicht mehr gemeldet: zaehlt auch',     bund.einerAlt.label, '\u00d73 (1 down)');
    pruefe('alle unten: Trunk ist rot',            bund.alleAus.portDown, true);
    pruefe('Fehler eines Members erreicht den Trunk', bund.fehler.err,  42);
}

// "Haengt an" im Tabellen-Tab: die Spalte ist die Antwort auf die Frage, mit
// der Leute das Modul suchen. Geprueft wird der TEXT, nicht die Auszeichnung.
console.log('\n  Tabelle: an welchem Port haengt das Ding\n');
const uplink = szenario('uplink', { lang: 'en_US' }, `
    const T = await import(${JSON.stringify(MODULE('render-table.js'))});
    const nodes = [
        { id: 'ap1',  label: 'lab-ap-01', type: 'wireless' },
        { id: 'sw1',  label: 'lab-sw-01', type: 'switch' },
        { id: 'sw2',  label: 'lab-sw-02', type: 'switch' },
        { id: 'srv1', label: 'lab-srv-1', type: 'server' },
        { id: 'nix',  label: 'lab-nix-1', type: 'server' },
    ];
    const edges = [
        // AP am Switch, Port auf der Switch-Seite
        { id: 'e1', from: 'ap1', to: 'sw1', ports: { ap1: 'eth0', sw1: 'Gi1/0/8' } },
        // Hosting-Kante zaehlt nicht als Kabel
        { id: 'e2', from: 'sw1', to: 'srv1', _type: 'hosts', ports: {} },
        // Zwei Kabel zwischen den Switches (LAG) plus ein Server ohne Port
        { id: 'e3', from: 'sw1', to: 'sw2', ports: { sw1: 'Gi1/0/1', sw2: 'Te1/1/1' } },
        { id: 'e4', from: 'sw1', to: 'sw2', ports: { sw1: 'Gi1/0/2', sw2: 'Te1/1/2' } },
        { id: 'e5', from: 'srv1', to: 'sw2', ports: { sw2: 'Gi1/0/9' }, stale: true },
    ];
    Object.assign(globalThis, {});
    const map = T.buildUplinks(nodes, edges);
    // uplinkText liest den Modulzustand, den renderTable setzt — hier direkt.
    T.buildUplinks(nodes, edges);
    const txt = (id) => {
        const l = map[id] || [];
        return l.length ? (l[0].port ? l[0].name + ' | ' + l[0].port : l[0].name) : '';
    };
    console.log(JSON.stringify({
        ap:      txt('ap1'),
        srv:     txt('srv1'),
        srvAlt:  (map.srv1 || [{}])[0].stale === true,
        swZahl:  (map.sw1 || []).length,
        swErst:  txt('sw1'),
        ohne:    txt('nix'),
        hosting: (map.srv1 || []).some((u) => u.nb === 'sw1'),
    }));
`);
if (uplink) {
    pruefe('AP: Switch und Port der Gegenseite', uplink.ap,  'lab-sw-01 | Gi1/0/8');
    pruefe('Server: Port am Switch',             uplink.srv, 'lab-sw-02 | Gi1/0/9');
    pruefe('Server: als alternd gekennzeichnet', uplink.srvAlt, true);
    pruefe('LAG: beide Kabel gezaehlt',          uplink.swZahl, 3);
    pruefe('Switch: Infrastruktur zuerst',       uplink.swErst, 'lab-sw-02 | Te1/1/1');
    pruefe('ohne Nachbarn: leer',                uplink.ohne, '');
    pruefe('hosts-Kante ist kein Kabel',         uplink.hosting, false);
}

console.log('\n  Endgeraete buendeln\n');
const epb = szenario('endpoints', { lang: 'en_US' }, `
    const A = await import(${JSON.stringify(MODULE('aggregation.js'))});
    const geist = (id, caps) => ({ id, _isGhost: true, _ghostCaps: caps || [] });
    const sw = (id) => ({ id, type: 'switch' });
    const nodes = [
        sw('s1'), sw('s2'),
        geist('e1'), geist('e2'), geist('e3'), geist('e4'),
        geist('ap', ['WLAN AP']),
        { id: 'h1', type: 'server' },
    ];
    const edges = [
        { source: 's1', target: 'e1', _isGhostEdge: true },
        { source: 's1', target: 'e2', _isGhostEdge: true },
        { source: 's1', target: 'e3', _isGhostEdge: true },
        { source: 's1', target: 'e4', _isGhostEdge: true },
        { source: 's1', target: 'ap', _isGhostEdge: true },
        { source: 's1', target: 's2' },
        { source: 's2', target: 'h1' },
    ];
    const zu = A.aggregateEndpoints(nodes, edges, {});
    const ids = zu.nodes.map((n) => n.id).sort();
    const b = zu.nodes.find((n) => n._isEndpointBundle);
    // DER BUENDEL-KNOTEN WURDE NIE LIVE GERENDERT (auf der Rig entstand kein
    // Buendel, alles Infrastruktur). Also hier pruefen, dass build-elements
    // Knoten UND die minimale Buendel-Kante ohne Absturz zeichnet.
    const B = await import(${JSON.stringify(MODULE('build-elements.js'))});
    let renderOk = false, bundleEl = null, bundleEdgeEl = null;
    try {
        const ne = B.buildNodeElements(zu.nodes, false);
        const ee = B.buildEdgeElements(zu.edges, zu.nodes);
        bundleEl = ne.find((x) => x.data && x.data._isEndpointBundle);
        bundleEdgeEl = ee.find((x) => x.data && x.data._isBundleEdge);
        renderOk = true;
    } catch (e) { renderOk = 'THROW: ' + e.message; }
    const auf = A.aggregateEndpoints(nodes, edges, { s1: true });
    const duenn = A.aggregateEndpoints(
        [sw('s2'), geist('x1'), geist('x2')],
        [{ source: 's2', target: 'x1', _isGhostEdge: true },
         { source: 's2', target: 'x2', _isGhostEdge: true }], {});
    console.log(JSON.stringify({
        schwelle:   A.BUENDEL_AB,
        hatBuendel: !!b,
        kinder:     b ? b._childCount : 0,
        buendelAnS1: b ? b._bundleSwitch : null,
        bleibt:     ['ap', 'h1', 's1', 's2'].every((x) => ids.indexOf(x) >= 0),
        endpointsWeg: ['e1','e2','e3','e4'].every((x) => ids.indexOf(x) < 0),
        buendelKante: zu.edges.filter((e) => e._isBundleEdge).length,
        echteKanteBleibt: zu.edges.some((e) => (e.source === 's1' && e.target === 's2')),
        aufKeinBuendel: auf.nodes.some((n) => n._isEndpointBundle) === false,
        aufEinzeln: ['e1','e2','e3','e4'].every((x) => auf.nodes.map((n)=>n.id).indexOf(x) >= 0),
        duennKeinBuendel: duenn.nodes.some((n) => n._isEndpointBundle) === false,
        renderOk: renderOk,
        bundleEl: !!bundleEl,
        bundleEdgeEl: !!bundleEdgeEl,
    }));
`);
if (epb) {
    pruefe('Schwelle ist 3',                      epb.schwelle, 3);
    pruefe('vier Endgeraete werden gebuendelt',   epb.hatBuendel, true);
    pruefe('... und das Buendel zaehlt vier',     epb.kinder, 4);
    pruefe('... haengt am richtigen Switch',      epb.buendelAnS1, 's1');
    pruefe('Infra-Geist (AP) und Host bleiben',   epb.bleibt, true);
    pruefe('die Endgeraete verschwinden einzeln', epb.endpointsWeg, true);
    pruefe('genau eine Buendel-Kante',            epb.buendelKante, 1);
    pruefe('echte Switch-Kante bleibt',           epb.echteKanteBleibt, true);
    pruefe('aufgeklappt: kein Buendel',           epb.aufKeinBuendel, true);
    pruefe('aufgeklappt: Endgeraete wieder da',   epb.aufEinzeln, true);
    pruefe('zu duenn (2): kein Buendel',          epb.duennKeinBuendel, true);
    pruefe('build-elements zeichnet ohne Absturz',   epb.renderOk, true);
    pruefe('... der Buendel-Knoten wird zum Element', epb.bundleEl, true);
    pruefe('... und die Buendel-Kante auch',          epb.bundleEdgeEl, true);
}

console.log('\n  UniFi: Client haengt per WLAN am AP\n');
const wlan = szenario('unifi-wlan', { lang: 'en_US' }, `
    const B = await import(${JSON.stringify(MODULE('build-elements.js'))});
    const nodes = [
        { id: 'c1',  type: 'client',   is_client: true, label: 'iPhone' },
        { id: 'ap1', type: 'wireless', label: 'AP 5' },
        { id: 'sw1', type: 'switch',   label: 'SW01' },
    ];
    const edges = [
        { id: 'e1', source: 'c1',  target: 'ap1', src: ['unifi'] },  // Client -> AP: WLAN
        { id: 'e2', source: 'ap1', target: 'sw1', src: ['unifi'] },  // AP -> Switch: Kabel
        { id: 'e3', source: 'sw1', target: 'c1',  src: ['lldp']  },  // kein UniFi -> nie WLAN
    ];
    B.tagWlanAp(nodes, edges);
    const ne = B.buildNodeElements(nodes, false);
    const ee = B.buildEdgeElements(edges, nodes);
    const node = (id) => (ne.find((x) => x.data && x.data.id === id) || { data: {} }).data;
    // buildEdgeElements vergibt data.id = 'e'+Index, nicht die Roh-e.id -> die
    // Kante ueber ihre Endpunkte suchen.
    const edgeBy = (s, t) => (ee.find((x) => x.data
        && ((x.data.source === s && x.data.target === t)
         || (x.data.source === t && x.data.target === s))) || { data: {} }).data;
    console.log(JSON.stringify({
        clientWlanAp:    node('c1').wlan_ap,
        apHatKeinWlanAp: node('ap1').wlan_ap === null,
        e1Wireless: !!edgeBy('c1', 'ap1')._unifiWireless,
        e2Wireless: !!edgeBy('ap1', 'sw1')._unifiWireless,
        e3Wireless: !!edgeBy('sw1', 'c1')._unifiWireless,
    }));
`);
if (wlan) {
    pruefe('Client kennt seinen AP (wlan_ap)',  wlan.clientWlanAp, 'AP 5');
    pruefe('AP selbst bekommt kein wlan_ap',    wlan.apHatKeinWlanAp, true);
    pruefe('Client<->AP-Kante ist WLAN',        wlan.e1Wireless, true);
    pruefe('AP->Switch-Uplink bleibt Kabel',    wlan.e2Wireless, false);
    pruefe('Nicht-UniFi-Kante ist nie WLAN',    wlan.e3Wireless, false);
}

// #32: Auto-Refresh frischte den Portzustand auf der BESTEHENDEN Kante nicht
// auf — ein zwischenzeitlich ausgefallener Port blieb gruen bis zum Voll-
// Render, weil die Heatmap portDown von der Kante liest und niemand ihn nachzog.
// measuredEdgeStatus baut den frischen Stand mit DERSELBEN Logik wie der
// Erstaufbau und liefert ihn je richtungsunabhaengigem edgeStatusKey, sodass
// der Refresh ihn auf genau die schon gezeichnete Kante uebertragen kann.
console.log('\n  #32: Refresh zieht Portzustand auf bestehende Kante nach\n');
const rep = szenario('refresh-repaint', { lang: 'en_US' }, `
    const B = await import(${JSON.stringify(MODULE('build-elements.js'))});
    const nodes = [{ id: 'a', label: 'sw-a' }, { id: 'b', label: 'sw-b' }];
    // Gemessene LLDP-Kante mit Portindizes je Seite (Arista 3001 <-> Mellanox 110).
    // stp: dot1dStpPortState an Seite a (2=blocking) -> abgeleitetes _isStpBlocked.
    const mk = (down, stp) => [{ source: 'a', target: 'b', src: ['lldp'],
        ports: { a: 'Ethernet3/1', b: 'Eth1/2' }, port_idx: { a: '3001', b: '110' },
        port_metrics: { a: { in: 10, out: 20, down: down, stp: stp }, b: { in: 20, out: 10, stp: 5 } } }];
    // Bestehende Kante (alter Stand: Port up, STP forwarding), wie sie schon im Graphen steht.
    const alt = B.buildEdgeElements(mk(false, 5), nodes)[0].data;
    const key = B.edgeStatusKey(alt);
    const frischDown = B.measuredEdgeStatus(mk(true,  5), nodes);  // neuer Stand: Port down
    const frischUp   = B.measuredEdgeStatus(mk(false, 5), nodes);  // Erholung
    const frischBlk  = B.measuredEdgeStatus(mk(false, 2), nodes);  // Redundanzlink blockt jetzt
    console.log(JSON.stringify({
        altPortDown:    alt.portDown,                             // false: Ausgangslage up
        altBlocked:     alt._isStpBlocked,                        // false: forwarding
        count:          Object.keys(frischDown).length,           // nur die eine LLDP-Kante
        keyMatcht:      Object.prototype.hasOwnProperty.call(frischDown, key),
        frischDown:     frischDown[key] ? frischDown[key].portDown : 'NOKEY',  // true
        frischUp:       frischUp[key]   ? frischUp[key].portDown   : 'NOKEY',  // false
        // _isStpBlocked ist ABGELEITET (nicht stpSrc/stpTgt) und muss mit
        // uebertragen werden, sonst bleibt ein frisch geblockter Link aktiv gezeichnet.
        frischBlkFlag:  frischBlk[key] ? frischBlk[key]._isStpBlocked : 'NOKEY',  // true
        frischUpFlag:   frischUp[key]  ? frischUp[key]._isStpBlocked  : 'NOKEY',  // false
        traegtTraffic:  !!(frischDown[key] && frischDown[key].trafficIn !== undefined),
        richtungsEgal:  B.edgeStatusKey({ source: 'a', target: 'b', portSrcIdx: '3001', portTgtIdx: '110' })
                     === B.edgeStatusKey({ source: 'b', target: 'a', portSrcIdx: '110', portTgtIdx: '3001' }),
    }));
`);
if (rep) {
    pruefe('Ausgangslage: Port ist up (portDown false)', rep.altPortDown, false);
    pruefe('Ausgangslage: Link forwardet (nicht geblockt)', rep.altBlocked, false);
    pruefe('genau eine LLDP-Kante im frischen Stand',    rep.count, 1);
    pruefe('frischer Stand traegt denselben Kantenschluessel', rep.keyMatcht, true);
    pruefe('Port down -> frischer portDown ist true',    rep.frischDown, true);
    pruefe('Erholung -> frischer portDown ist false',    rep.frischUp, false);
    pruefe('STP-Block -> frisches _isStpBlocked ist true', rep.frischBlkFlag, true);
    pruefe('STP forwarding -> frisches _isStpBlocked ist false', rep.frischUpFlag, false);
    pruefe('frischer Stand traegt auch den Traffic mit',  rep.traegtTraffic, true);
    pruefe('Schluessel ist richtungsunabhaengig',         rep.richtungsEgal, true);
}

console.log('\n  VLAN-Filter: nur das gewaehlte VLAN hell\n');
const vf = szenario('vlan-filter', { lang: 'en_US' }, `
    const V = await import(${JSON.stringify(MODULE('vlan-filter.js'))});
    const el = (data) => ({ _cls: {}, data: (k) => data[k],
        addClass(c) { this._cls[c] = 1; }, removeClass(c) { delete this._cls[c]; } });
    const nA = el({ vlans: [{ id: 10, name: 'office' }, { id: 20, name: '' }] });
    const nB = el({ vlans: [{ id: 20, name: 'voice' }] });  // VLAN 20 hier benannt, in nA leer
    const nC = el({ vlans: null });
    const eAB = el({ vlans: [10] });
    const eBC = el({ vlans: [20] });
    const eX  = el({ vlans: null });
    const nodes = [nA, nB, nC], edges = [eAB, eBC, eX];
    const cy = {
        nodes: () => ({ forEach: (f) => nodes.forEach(f) }),
        edges: () => ({ forEach: (f) => edges.forEach(f) }),
        elements: () => ({ removeClass: (c) => nodes.concat(edges).forEach((x) => delete x._cls[c]) }),
        batch: (f) => f(),
    };
    const vlans = V.collectVlans(cy);
    V.applyVlanFilter(cy, 10);
    const off = (x) => !!x._cls['nt-vlan-off'];
    const after10 = { nA: off(nA), nB: off(nB), nC: off(nC), eAB: off(eAB), eBC: off(eBC), eX: off(eX) };
    V.clearVlanFilter(cy);
    const cleared = nodes.concat(edges).some((x) => off(x));
    console.log(JSON.stringify({ collected: vlans.map((v) => v.id), names: vlans.map((v) => v.name), after10, cleared }));
`);
if (vf) {
    pruefe('VLANs eingesammelt + sortiert',   vf.collected, [10, 20]);
    pruefe('... nicht-leerer Name gewinnt',   vf.names, ['office', 'voice']);
    pruefe('VLAN-10-Knoten bleibt hell',      vf.after10.nA, false);
    pruefe('Nur-VLAN-20-Knoten gedimmt',      vf.after10.nB, true);
    pruefe('Knoten ohne VLAN-Daten gedimmt',  vf.after10.nC, true);
    pruefe('VLAN-10-Kante bleibt hell',       vf.after10.eAB, false);
    pruefe('VLAN-20-Kante gedimmt',           vf.after10.eBC, true);
    pruefe('Kante ohne VLAN-Daten gedimmt',   vf.after10.eX, true);
    pruefe('clear hebt den Filter auf',       vf.cleared, false);
}

console.log('\n  VLAN im gruppierten View: Aggregat erbt Mitglieder-VLANs\n');
const avg = szenario('vlan-aggregate', { lang: 'en_US' }, `
    const A = await import(${JSON.stringify(MODULE('aggregation.js'))});
    const nodes = [
        { id: 's1', _primaryGroup: 'Fox', vlans: [{ id: 10, name: '' }, { id: 55, name: 'uplink' }] },
        { id: 's2', _primaryGroup: 'Fox', vlans: [{ id: 10, name: 'office' }] },
    ];
    const zu = A.aggregateByGroup(nodes, [], {});
    const agg = zu.nodes.find((n) => n._isAggregate);
    console.log(JSON.stringify({
        hatAgg: !!agg,
        vlanIds: agg && agg.vlans ? agg.vlans.map((v) => v.id) : null,
        v10name: agg && agg.vlans ? (agg.vlans.find((v) => v.id === 10) || {}).name : null,
    }));
`);
if (avg) {
    pruefe('Gruppe wird aggregiert',           avg.hatAgg, true);
    pruefe('Aggregat erbt alle VLAN-IDs',      avg.vlanIds, [10, 55]);
    pruefe('nicht-leerer VLAN-Name gewinnt',   avg.v10name, 'office');
}

console.log('\n  Gaeste (VMs/Pods) je Traeger buendeln\n');
const ghb = szenario('guests', { lang: 'en_US' }, `
    const A = await import(${JSON.stringify(MODULE('aggregation.js'))});
    const host = (id, extra) => Object.assign({ id, type: 'server', severity: 0, problems: 0 }, extra || {});
    // pve01 traegt 4 Blatt-VMs (vm4 kritisch) + vm5 mit Zusatzkante (kein Blatt).
    // knode haengt selbst an pve01 (Kette) und traegt 3 Pods.
    const nodes = [
        host('pve01', { type: 'hypervisor' }),
        host('vm1'), host('vm2'), host('vm3'), host('vm4', { severity: 5, problems: 2 }),
        host('vm5'), host('sw1', { type: 'switch' }),
        host('knode'), host('pod1'), host('pod2'), host('pod3'),
    ];
    const edges = [
        { source: 'pve01', target: 'vm1', kind: 'hosts' },
        { source: 'pve01', target: 'vm2', kind: 'hosts' },
        { source: 'pve01', target: 'vm3', kind: 'hosts' },
        { source: 'pve01', target: 'vm4', kind: 'hosts' },
        { source: 'pve01', target: 'vm5', kind: 'hosts' },
        { source: 'vm5',   target: 'sw1' },
        { source: 'pve01', target: 'knode', kind: 'hosts' },
        { source: 'knode', target: 'pod1', kind: 'hosts' },
        { source: 'knode', target: 'pod2', kind: 'hosts' },
        { source: 'knode', target: 'pod3', kind: 'hosts' },
    ];
    const zu = A.aggregateHostingChildren(nodes, edges, {});
    const ids = zu.nodes.map((n) => n.id).sort();
    const bpve = zu.nodes.find((n) => n.id === 'guests_pve01');
    const bknode = zu.nodes.find((n) => n.id === 'guests_knode');
    const auf = A.aggregateHostingChildren(nodes, edges, { pve01: true });
    console.log(JSON.stringify({
        pveBuendel: !!bpve,
        pveKinder: bpve ? bpve._childCount : 0,
        pveSev: bpve ? bpve.severity : -1,
        pveProbs: bpve ? bpve.problems : -1,
        vm5Bleibt: ids.indexOf('vm5') >= 0,
        knodeBleibt: ids.indexOf('knode') >= 0,
        podBuendel: !!bknode,
        podKinder: bknode ? bknode._childCount : 0,
        vmsWeg: ['vm1','vm2','vm3','vm4'].every((x) => ids.indexOf(x) < 0),
        aufKeinPveBuendel: auf.nodes.some((n) => n.id === 'guests_pve01') === false,
        aufVmsEinzeln: ['vm1','vm2','vm3','vm4'].every((x) => auf.nodes.map((n)=>n.id).indexOf(x) >= 0),
        buendelEdge: zu.edges.filter((e) => e._isBundleEdge).length,
    }));
`);
if (ghb) {
    pruefe('pve01 buendelt seine VMs',            ghb.pveBuendel, true);
    pruefe('... vier Blatt-VMs (vm5 nicht)',      ghb.pveKinder, 4);
    pruefe('... Buendel traegt worst severity 5', ghb.pveSev, 5);
    pruefe('... und die Problemsumme (2)',        ghb.pveProbs, 2);
    pruefe('VM mit Zusatzkante bleibt sichtbar',  ghb.vm5Bleibt, true);
    pruefe('k8s-node (Traeger) bleibt — Kette',   ghb.knodeBleibt, true);
    pruefe('node buendelt seine Pods',            ghb.podBuendel, true);
    pruefe('... drei Pods',                       ghb.podKinder, 3);
    pruefe('die VMs verschwinden einzeln',        ghb.vmsWeg, true);
    pruefe('aufgeklappt: kein pve-Buendel',       ghb.aufKeinPveBuendel, true);
    pruefe('aufgeklappt: VMs wieder da',          ghb.aufVmsEinzeln, true);
    pruefe('zwei Buendel-Kanten (pve + node)',    ghb.buendelEdge, 2);
}

console.log('\n  Port-Sparkline: SVG aus Zahlen\n');
const spk = szenario('spark-el', { lang: 'en_US' }, `
    const dom = miniDom();
    globalThis.document = dom.document;
    const E = await import(${JSON.stringify(MODULE('edge-detail.js'))});
    const svg = E.sparklineEl([1, 5, 2, 8, 3], '#22c55e');
    const line = (svg.childNodes || []).find((c) => c.tagName === 'POLYLINE');
    const pts = line ? (line.attrs.points || '') : '';
    const leerSvg = E.sparklineEl([], '#22c55e');
    console.log(JSON.stringify({
        istSvg:   svg.tagName,
        hatLinie: !!line,
        punkte:   pts ? pts.split(' ').length : 0,
        farbe:    line ? line.attrs.stroke : '',
        // Erster Punkt bei x=0, letzter bei x=72 (Breite).
        beginntBei0: pts.indexOf('0.0,') === 0 || pts.indexOf('0,') === 0,
        leerKeineLinie: !(leerSvg.childNodes || []).some((c) => c.tagName === 'POLYLINE'),
    }));
`);
if (spk) {
    pruefe('ein SVG kommt heraus',          spk.istSvg, 'SVG');
    pruefe('mit einer Polyline',            spk.hatLinie, true);
    pruefe('fuenf Werte -> fuenf Punkte',   spk.punkte, 5);
    pruefe('die Farbe wird gesetzt',        spk.farbe, '#22c55e');
    pruefe('beginnt links bei x=0',         spk.beginntBei0, true);
    pruefe('leere Werte: keine Linie',      spk.leerKeineLinie, true);
}

// Hersteller aus der Chassis-ID. Der wertvollste Teil braucht KEINE Tabelle:
// zwei Bits im ersten Byte sagen, ob die Adresse ueberhaupt einen Hersteller
// haben kann. Eine lokal vergebene MAC (VM, Zufallsadresse, Generator) hat
// per Definition keinen — dort nachzuschlagen waere nicht nur sinnlos, ein
// Treffer waere falsch.
console.log('\n  OUI: welcher Hersteller, und wann keiner\n');
const oui = szenario('oui', { lang: 'en_US' }, `
    const O = await import(${JSON.stringify(MODULE('oui.js'))});
    // Erfundene Zuweisungen, damit der Test nicht an der echten Liste haengt.
    // Die ersten Bytes sind mit Bedacht gewaehlt: Bit 0 und Bit 1 muessen frei
    // sein, sonst ist die Adresse Multicast oder lokal vergeben — beim ersten
    // Anlauf standen hier AB: und AA:, und der Test fiel zu Recht.
    O._setzeTabelle({ v: { 'Beispiel Netzwerk': '0011220033AA', 'Zweiter': '3CECEF' } });
    const lese = async (c) => { const r = await O.herstellerVon(c); return [r.zustand, r.hersteller]; };
    console.log(JSON.stringify({
        // Schreibweisen, wie sie aus dem Feld kommen
        hexForm:   O.ouiVon('00 11 22 33 44 55'),
        doppel:    O.ouiVon('00:11:22:33:44:55'),
        nackt:     O.ouiVon('001122334455'),
        // Kein vollstaendiger Bezeichner -> lieber nichts sagen
        zuKurz:    O.ouiVon('00:11:22'),
        zuLang:    O.ouiVon('00112233445566'),
        name:      O.ouiVon('sw-edge-03'),
        leer:      O.ouiVon(''),
        // Die zwei Bits
        lokal:     O.istLokal('02:00:00:00:23:36'),
        nichtLokal: O.istLokal('00:11:22:33:44:55'),
        multicast: O.istMulticast('01:00:5E:00:00:01'),
        // Und was daraus folgt
        treffer:   await lese('00:11:22:33:44:55'),
        zweiter:   await lese('3C:EC:EF:01:02:03'),
        unbekannt: await lese('1C:1B:0D:DD:EE:FF'),
        lokalFund: await lese('02:00:00:00:23:36'),
        mcFund:    await lese('01:00:5E:00:00:01'),
        muell:     await lese('nicht-eine-mac'),
    }));
`);
if (oui) {
    pruefe('Hex-Form mit Leerzeichen',        oui.hexForm, '001122');
    pruefe('Doppelpunkt-Form',                oui.doppel,  '001122');
    pruefe('nackte Form',                     oui.nackt,   '001122');
    pruefe('zu kurz: keine Auskunft',         oui.zuKurz,  '');
    pruefe('zu lang: keine Auskunft',         oui.zuLang,  '');
    pruefe('ein Name ist keine MAC',          oui.name,    '');
    pruefe('leer bleibt leer',                oui.leer,    '');
    pruefe('lokal vergeben wird erkannt',     oui.lokal,   true);
    pruefe('... und global nicht verwechselt', oui.nichtLokal, false);
    pruefe('Multicast wird erkannt',          oui.multicast, true);
    pruefe('Treffer nennt den Hersteller',    oui.treffer, ['treffer', 'Beispiel Netzwerk']);
    pruefe('zweiter Hersteller ebenso',       oui.zweiter, ['treffer', 'Zweiter']);
    // NICHT dasselbe wie "lokal": eine unvollstaendige Auswahl darf nicht
    // klingen wie eine Aussage ueber das Geraet.
    pruefe('nicht in der Auswahl: unbekannt', oui.unbekannt, ['unbekannt', '']);
    pruefe('lokal wird nicht nachgeschlagen', oui.lokalFund, ['lokal', '']);
    pruefe('Multicast ebenso',                oui.mcFund,    ['multicast', '']);
    pruefe('Unsinn ist unbrauchbar',          oui.muell,     ['unbrauchbar', '']);
}

// Aus einem Geist einen Host machen. Geprueft wird, WAS die Action bekommt —
// die Nutzlast ist die Stelle, an der ein Name von einem fremden Geraet und
// eine Melder-ID zusammenkommen.
console.log('\n  Geist zu Host: was die Action bekommt\n');
const gcreate = szenario('ghost-create', { lang: 'en_US' }, `
    const G = await import(${JSON.stringify(MODULE('ghost-create.js'))});
    const geist = (name, src) => ({ _isGhost: true, host: name, label: name,
        _ghostSrc: src ? [src] : [] });
    const einzeln = G.ghostRequestItem(geist('sw-edge-03', 'lldp'),
        { nb: '10839', port: 'Gi1/0/8' });
    // Mit Management-IP (lldpRemManAddr): die IP muss an die Action durchlaufen.
    const mitIpNode = geist('fw-edge', 'lldp'); mitIpNode._ghostMgmtIp = '192.0.2.9';
    const mitIp = G.ghostRequestItem(mitIpNode, { nb: '10839', port: 'Gi1/0/8' });
    console.log(JSON.stringify({
        item: einzeln,
        mitIp: mitIp && mitIp.ip,
        // Ein echter Host ist kein Geist und darf hier nicht durchrutschen.
        keinGeist: G.ghostRequestItem({ host: 'lab-sw-01' }, { nb: '1', port: 'p' }),
        ohneName:  G.ghostRequestItem(geist(''), { nb: '1', port: 'p' }),
        // Ohne Uplink trotzdem anlegbar — nur ohne Tag.
        ohneUplink: G.ghostRequestItem(geist('drucker-og'), null),
        // Dubletten: derselbe Geist aus Karte UND Tabelle ausgewaehlt.
        dubletten: G.ghostRequestItems([
            { node: geist('a'), uplink: { nb: '1', port: 'p1' } },
            { node: geist('A'), uplink: { nb: '2', port: 'p2' } },
            { node: geist('b'), uplink: { nb: '3', port: 'p3' } },
        ]).map((i) => i.name),
        // Teilerfolg wird benannt, nicht gerundet.
        ok:      G.createResultText({ created: [1, 2], failed: [] }),
        teils:   G.createResultText({ created: [1], failed: [{ error: 'already exists' }] }),
        keiner:  G.createResultText({ created: [], failed: [{ error: 'bad name' }] }),
        nichts:  G.createResultText({ created: [], failed: [] }),
        // Der Bestaetigungssatz nennt Zahl und Namen.
        fragt1:  G.confirmText([{ name: 'sw-edge-03' }], 'Lasttest').indexOf('sw-edge-03') >= 0,
        fragtN:  G.confirmText([{ name: 'a' }, { name: 'b' }], 'Lasttest').indexOf('2') >= 0,
    }));
`);
if (gcreate) {
    pruefe('Name, Melder-ID, Port, Quelle',  gcreate.item,
        { name: 'sw-edge-03', reporter_hostid: '10839', port: 'Gi1/0/8', via: 'lldp', ip: '' });
    pruefe('Mgmt-IP laeuft an die Action durch', gcreate.mitIp, '192.0.2.9');
    pruefe('ein echter Host faellt durch',   gcreate.keinGeist, null);
    pruefe('ohne Namen kein Host',           gcreate.ohneName,  null);
    pruefe('ohne Uplink: Name ja, Port leer',
        gcreate.ohneUplink && gcreate.ohneUplink.port, '');
    pruefe('... und der Melder leer',
        gcreate.ohneUplink && gcreate.ohneUplink.reporter_hostid, '');
    pruefe('Dubletten fallen raus (auch Gross/Klein)', gcreate.dubletten, ['a', 'b']);
    pruefe('alles angelegt wird gezaehlt',   /2 host/.test(gcreate.ok), true);
    pruefe('Teilerfolg nennt beide Zahlen',
        /1/.test(gcreate.teils) && /already exists/.test(gcreate.teils), true);
    pruefe('nichts angelegt nennt den Grund', /bad name/.test(gcreate.keiner), true);
    pruefe('gar nichts versucht ist eigener Fall', gcreate.nichts, 'Nothing was created.');
    pruefe('Rueckfrage nennt den Namen',     gcreate.fragt1, true);
    pruefe('... und bei mehreren die Zahl',  gcreate.fragtN, true);
}

// Die Kompressionserkennung im Diag-Tab. Der wichtigere Teil der Pruefung
// sind die Faelle, in denen NICHTS gesagt werden darf: ein Hinweis, der auf
// einer korrekt eingerichteten Anlage erscheint, kostet Vertrauen in alle
// anderen Hinweise dieses Tabs.
console.log('\n  Diag: kam die Antwort unkomprimiert an\n');
const gzip = szenario('gzip', { lang: 'en_US' }, `
    const D = await import(${JSON.stringify(MODULE('render-diag.js'))});
    const e = (dec, cod, tr, name) => ({ name: name || 'x',
        decodedBodySize: dec, encodedBodySize: cod, transferSize: tr });
    const MB = 1024 * 1024;
    const b = (liste, schwelle) => D.kompressionsBefund(liste, schwelle);
    console.log(JSON.stringify({
        schwelle: D.KOMPRESSION_AB,
        // Der Fall, um den es geht: gross, uebertragen, codiert == decodiert.
        treffer:  (b([e(MB, MB, MB, 'data')]) || {}).anzahl,
        bytes:    (b([e(MB, MB, MB, 'data')]) || {}).roh,
        groesste: ((b([e(MB, MB, MB, 'gross'), e(600000, 600000, 600000, 'klein')])
                    || {}).groesste || {}).name,
        // Komprimiert -> nichts zu melden.
        komprimiert: b([e(MB, 70000, 70000, 'data')]),
        // Aus dem Cache (transferSize 0) -> keine Aussage moeglich.
        ausCache:    b([e(MB, MB, 0, 'data')]),
        // Groesse nicht einsehbar (fremde Herkunft) -> keine Aussage.
        unsichtbar:  b([e(MB, 0, MB, 'data')]),
        // Unter der Schwelle -> Laerm, also still.
        klein:       b([e(1000, 1000, 1000, 'data')]),
        // Leere und kaputte Eingaben duerfen nicht sprengen.
        leer:        b([]),
        nichts:      b(null),
        muell:       b([null, undefined, {}]),
        // Mehrere Treffer werden summiert, nicht nur gezaehlt.
        summe:       (b([e(MB, MB, MB, 'a'), e(MB, MB, MB, 'b')]) || {}).roh,
        // Eigene Schwelle wird beachtet.
        eigene:      (b([e(1000, 1000, 1000, 'data')], 500) || {}).anzahl,
    }));
`);
if (gzip) {
    pruefe('Schwelle ist 256 KB',                 gzip.schwelle, 262144);
    pruefe('unkomprimiert wird erkannt',          gzip.treffer,  1);
    pruefe('... mit der rohen Groesse',           gzip.bytes,    1048576);
    pruefe('die groesste Antwort wird benannt',   gzip.groesste, 'gross');
    pruefe('komprimiert: kein Hinweis',           gzip.komprimiert, null);
    pruefe('aus dem Cache: keine Aussage',        gzip.ausCache,    null);
    pruefe('Groesse nicht einsehbar: keine Aussage', gzip.unsichtbar, null);
    pruefe('unter der Schwelle: still',           gzip.klein,       null);
    pruefe('leere Liste: still',                  gzip.leer,        null);
    pruefe('null statt Liste sprengt nichts',     gzip.nichts,      null);
    pruefe('kaputte Eintraege sprengen nichts',   gzip.muell,       null);
    pruefe('mehrere werden summiert',             gzip.summe,       2097152);
    pruefe('eigene Schwelle wird beachtet',       gzip.eigene,      1);
}

// Der Management-Tab (Laiensicht) sortiert Hosts in 5 verstaendliche Kategorien:
// Netzwerk (Firewall/Router/Switch/Wireless ZUSAMMEN), Server, Speicher, Smart
// Home & Sensoren, Geraete. Welche Kategorie ein Host bekommt, entscheidet sein
// Typ — und ein UNBEKANNTER Typ landet absichtlich bei "Server", nicht in einer
// eigenen Resteklasse.
console.log('\n  Management-Tab: welche Kategorie ein Host bekommt\n');
const mgmt = szenario('mgmt', { lang: 'en_US' }, `
    const dom = miniDom();
    globalThis.document = dom.document;
    globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    const M = await import(${JSON.stringify(MODULE('render-mgmt.js'))});
    const wrap = dom.el('div');
    M.renderManagement(wrap, [
        { id: '1', label: 'fw-01',   type: 'firewall',  severity: 0 },
        { id: '2', label: 'rt-01',   type: 'router',    severity: 2 },
        { id: '3', label: 'sw-01',   type: 'switch',    severity: 5 },
        { id: '4', label: 'srv-01',  type: 'linux',     severity: 0 },
        { id: '5', label: 'ding-01', type: 'nichtsdergleichen', severity: 0 },
        { id: '6', label: 'ups-01',  type: 'ups',       severity: 0 },
    ], []);
    const txt = sicht(wrap);
    console.log(JSON.stringify({
        laenge:    txt.length > 50,
        // Firewall, Router, Switch fallen gemeinsam unter "Network".
        network:   txt.indexOf('Network') >= 0,
        server:    txt.indexOf('Servers') >= 0,
        devices:   txt.indexOf('Devices') >= 0,
        ups:       txt.indexOf('ups-01') >= 0,
        // Klartext-Status statt Zabbix-Jargon.
        running:   txt.indexOf('Running') >= 0,
        critical:  txt.indexOf('Critical') >= 0,
        keinJargon: txt.indexOf('Avg') < 0 && txt.indexOf('Disaster') < 0,
        // Unbekannter Typ: KEINE eigene Kategorie, sondern zu den Servern.
        unbekannt: txt.indexOf('ding-01') >= 0,
        keineRestklasse: txt.indexOf('nichtsdergleichen') < 0,
        alleHosts: ['fw-01','rt-01','sw-01','srv-01','ding-01','ups-01']
                     .every((h) => txt.indexOf(h) >= 0),
    }));
`);
if (mgmt) {
    pruefe('der Tab gibt ueberhaupt etwas aus',   mgmt.laenge,    true);
    pruefe('Netzwerk-Geraete unter einer Kategorie "Network"', mgmt.network, true);
    pruefe('Server-Kategorie existiert',          mgmt.server,    true);
    pruefe('UPS landet bei den Geraeten (Devices)', mgmt.devices && mgmt.ups, true);
    pruefe('Klartext-Status "Running" statt "OK"', mgmt.running,  true);
    pruefe('"Critical" fuer High/Disaster',       mgmt.critical,  true);
    pruefe('kein Zabbix-Jargon (Avg/Disaster) mehr', mgmt.keinJargon, true);
    pruefe('unbekannter Typ faellt nicht weg',    mgmt.unbekannt, true);
    pruefe('... und erzeugt keine Resteklasse',   mgmt.keineRestklasse, true);
    pruefe('kein Host geht unterwegs verloren',   mgmt.alleHosts, true);
}

// Die KARTENFORMATIERUNG als Datenstruktur — Cytoscape braucht man dafuer
// nicht, buildCytoscapeStyle() gibt ein Array zurueck. Zwei Zusicherungen
// darin haben echte Folgen anderswo:
//
// 1. node[?_isGhost] setzt background-image:none. Darauf stuetzt sich die
//    Aussage, dass die Severity-Farbe eines Geistes auf der Karte nicht zu
//    sehen ist — ohne diese Regel waere ein unueberwachtes Geraet gruen
//    umrandet. Bis hierher bewachte das nichts.
// 2. Das Blatt-Abzeichen wird in der FORMATIERUNG zusammengesetzt. Vorher
//    stand es in data('label') und wanderte damit in Tooltip, Nachbarliste
//    und GraphML — ein Darstellungsmerkmal im Bestand.
console.log('\n  Kartenformatierung: Geist grau, Abzeichen nur fuers Auge\n');
const stil = szenario('style', { lang: 'en_US' }, `
    const S = await import(${JSON.stringify(MODULE('render-tech-style.js'))});
    const regeln = S.buildCytoscapeStyle(false, 50);
    const dunkel = S.buildCytoscapeStyle(true, 50);
    const finde = (liste, sel) => (liste.find((r) => r.selector === sel) || {}).style || {};
    const geist = finde(regeln, 'node[?_isGhost]');
    const blatt = finde(regeln, 'node[_blaetter]');
    // Das Label ist eine Funktion: so sieht man, was sie aus den Daten macht.
    const ele = { data: (k) => ({ label: 'lab-sw-01', _blaetter: 12 })[k] };
    const ohne = { data: (k) => ({ label: 'lab-sw-01' })[k] };
    console.log(JSON.stringify({
        geistOhneBild:   geist['background-image'],
        geistGestrichelt: geist['border-style'],
        geistFarbe:      String(geist['background-color'] || '').toLowerCase(),
        blattIstFunktion: typeof blatt.label,
        blattLabel:      typeof blatt.label === 'function' ? blatt.label(ele) : null,
        // Die Daten selbst bleiben unberuehrt — das ist der Punkt.
        datenLabel:      ele.data('label'),
        ohneBadge:       typeof blatt.label === 'function' ? blatt.label(ohne) : null,
        hellDunkelUnterschiedlich:
            JSON.stringify(finde(regeln, 'node[?_isGhost]'))
            !== JSON.stringify(finde(dunkel, 'node[?_isGhost]')),
        anzahlRegeln:    regeln.length > 10,
    }));
`);
if (stil) {
    pruefe('Geist bekommt kein Knotenbild',     stil.geistOhneBild, 'none');
    pruefe('... und einen gestrichelten Rand',  stil.geistGestrichelt, 'dashed');
    pruefe('... in Grau, nicht in Severity-Gruen',
        ['#64748b', '#94a3b8'].indexOf(stil.geistFarbe) >= 0, true);
    pruefe('Abzeichen ist eine Stil-Funktion',  stil.blattIstFunktion, 'function');
    pruefe('... und haengt N an die Beschriftung', stil.blattLabel, 'lab-sw-01  \u25b812');
    pruefe('die DATEN bleiben ohne Abzeichen',  stil.datenLabel, 'lab-sw-01');
    pruefe('hell und dunkel sind verschieden',  stil.hellDunkelUnterschiedlich, true);
    pruefe('die Formatierung ist vollstaendig', stil.anzahlRegeln, true);
}

// Die Health-Formel ist ein ABSICHTLICHES Duplikat (render-health.js gegen
// widget_health/), das ci:parity bewacht — aber Parity prueft nur, dass beide
// Seiten gleich sind, nicht dass die Zahl stimmt. Zwei identisch falsche
// Kopien gingen damit durch. Hier steht, WAS herauskommen soll.
console.log('\n  Health-Score: die Zahl, nicht nur die Gleichheit\n');
const health = szenario('health', { lang: 'en_US' }, `
    const H = await import(${JSON.stringify(MODULE('render-health.js'))});
    const jetzt = Math.floor(Date.now() / 1000);
    const g = (nodes) => H.statsByGroup(nodes)[0] || {};
    // Vier Hosts, je ein Mangel: offline 40%, stale 15%, kritisch 25%,
    // unbestaetigt 20% — anteilig an der Gruppengroesse.
    const vier = g([
        { groups: ['A'], unavailable: true },
        { groups: ['A'], severity: 4 },
        { groups: ['A'], problems: 1, acknowledged: false },
        { groups: ['A'] },
    ]);
    console.log(JSON.stringify({
        // 100 - 40/4 - 25/4 - 20/4 = 78.75 -> 79
        score:    vier.score,
        offline:  vier.offline,
        kritisch: vier.critical,
        unacked:  vier.unacked,
        worst:    vier.worstSev,
        total:    vier.total,
        sauber:   g([{ groups: ['A'] }, { groups: ['A'] }]).score,
        // Offline und stale schliessen sich aus: ein offline-Host wird nicht
        // zusaetzlich als veraltet gezaehlt. Der schlechteste erreichbare
        // Wert ist deshalb 100-40-25-20 = 15, nicht 0.
        schlimmst: g([{ groups: ['A'], unavailable: true, severity: 5,
                        problems: 2, acknowledged: false, last_seen: jetzt - 99999 }]).score,
        // Ein Geist traegt keine Gruppen und darf keine Statistik faelschen.
        mitGeist: H.statsByGroup([
            { groups: ['A'] },
            { groups: [], _isGhost: true, severity: 0 },
        ])[0].total,
        gruppen:  H.statsByGroup([{ groups: ['A', 'B'] }]).length,
        farben:   [H.scoreColor(85), H.scoreColor(84), H.scoreColor(65),
                   H.scoreColor(64), H.scoreColor(40), H.scoreColor(39)]
                  .map((c) => String(c).toLowerCase()),
        marken:   [H.scoreLabel(100), H.scoreLabel(70), H.scoreLabel(50), H.scoreLabel(10)],
    }));
`);
if (health) {
    pruefe('vier Hosts, drei Maengel -> 79',     health.score,    79);
    pruefe('offline gezaehlt',                   health.offline,  1);
    pruefe('kritisch ab Severity 4',             health.kritisch, 1);
    pruefe('unbestaetigtes Problem gezaehlt',    health.unacked,  1);
    pruefe('schlechteste Severity gemerkt',      health.worst,    4);
    pruefe('alle vier in der Gruppe',            health.total,    4);
    pruefe('ohne Mangel volle 100',              health.sauber,   100);
    pruefe('offline schliesst stale aus -> 15',  health.schlimmst, 15);
    pruefe('ein Geist faelscht keine Gruppe',    health.mitGeist, 1);
    pruefe('ein Host zaehlt in jede seiner Gruppen', health.gruppen, 2);
    pruefe('Farbschwellen 85/65/40 halten',
        health.farben.length === 6 && health.farben[0] !== health.farben[1]
            && health.farben[2] !== health.farben[3]
            && health.farben[4] !== health.farben[5], true);
    pruefe('vier verschiedene Marken',
        new Set(health.marken).size, 4);
}

// Der gemeinsame Ort fuer "was steht als Status da". Geprueft wird nicht nur
// der Geist, sondern auch das Klemmen: das Math.min stand vorher an drei
// Stellen einzeln und fehlte an zweien — ein Wert ueber 5 waere ins Leere
// getroffen und ueber `|| SEV_COL[0]` ausgerechnet als GRUEN gelandet.
console.log('\n  severity.js: ein Ort fuer den Status\n');
const stat = szenario('status', { lang: 'en_US' }, `
    const S = await import(${JSON.stringify(MODULE('severity.js'))});
    const paar = (d) => [S.statusLabel(d), S.statusColor(d)];
    console.log(JSON.stringify({
        normal:   paar({ severity: 0 }),
        disaster: paar({ severity: 5 }),
        drueber:  paar({ severity: 9 }),
        negativ:  paar({ severity: -1 }),
        text:     paar({ severity: '3' }),
        leer:     paar({}),
        geist:    paar({ _isGhost: true, severity: 0 }),
        geistSev: paar({ _isGhost: true, severity: 4 }),
        geistTxt: S.statusLabel({ _isGhost: true }, 'NICHT UEBERWACHT'),
        istGeist: [S.istGeist({ _isGhost: true }), S.istGeist({}), S.istGeist(null)],
    }));
`);
if (stat) {
    pruefe('severity 0 -> Normal',            stat.normal,   ['Normal', '#22c55e']);
    pruefe('severity 5 -> Disaster',          stat.disaster, ['Disaster', '#991b1b']);
    pruefe('ueber 5 bleibt Disaster',         stat.drueber,  ['Disaster', '#991b1b']);
    pruefe('negativ wird nicht gruen geraten', stat.negativ, ['Normal', '#22c55e']);
    pruefe('Zeichenkette zaehlt als Zahl',    stat.text,     ['Average', '#f97316']);
    pruefe('ohne Severity: Normal',           stat.leer,     ['Normal', '#22c55e']);
    pruefe('Geist ist nicht Normal',          stat.geist,    ['NOT MONITORED', '#94a3b8']);
    pruefe('Geist schlaegt eine Severity',    stat.geistSev, ['NOT MONITORED', '#94a3b8']);
    pruefe('Text ist uebersetzbar',           stat.geistTxt, 'NICHT UEBERWACHT');
    pruefe('istGeist trennt sauber',          stat.istGeist, [true, false, false]);
}

// quality.js: der fehlende Wert ist NICHT die 0. Genau das war die Luecke —
// ein nacktes "—" (fehlend) und ein gemessenes "0 b/s" sahen gleich harmlos
// aus. classify() trennt das, und stale schlaegt estimated (Frische zuerst).
console.log('\n  quality.js: vier Zustaende, fehlender Wert ist nicht 0\n');
const qual = szenario('quality', { lang: 'en_US' }, `
    const Q = await import(${JSON.stringify(MODULE('quality.js'))});
    const c = (v, o) => Q.classify(v, o);
    console.log(JSON.stringify({
        null_:    c(null),
        leer:     c(''),
        nan:      c(NaN),
        null0:    c(0),
        wert:     c(42),
        stale:    c(42, { stale: true }),
        est:      c(42, { estimated: true }),
        staleEst: c(42, { stale: true, estimated: true }),
        metaUnk:  Q.meta('unknown').key,
        metaMeas: Q.meta(Q.QUALITY.MEASURED).key,
    }));
`);
if (qual) {
    pruefe('null -> unknown',          qual.null_,    'unknown');
    pruefe('leerer String -> unknown', qual.leer,     'unknown');
    pruefe('NaN -> unknown',           qual.nan,      'unknown');
    pruefe('echte 0 ist gemessen',     qual.null0,    'measured');
    pruefe('Wert ist gemessen',        qual.wert,     'measured');
    pruefe('stale schlaegt measured',  qual.stale,    'veraltet');
    pruefe('estimated erkannt',        qual.est,      'estimated');
    pruefe('stale schlaegt estimated', qual.staleEst, 'veraltet');
    pruefe('meta-Schluessel unknown',  qual.metaUnk,  'quality.unknown');
    pruefe('meta-Schluessel measured', qual.metaMeas, 'quality.measured');
}

// Eine Geisterzeile darf KEINEN Link nach Zabbix tragen: ihre id ist
// 'ghost_<name>' und keine hostid, jeder solche Link fuehrt auf eine nach
// einem nicht existierenden Host gefilterte Seite. Geprueft wird das erzeugte
// HTML, denn genau dort sass der Fehler — die Aktionsknoepfe waren beim ersten
// Durchgang entfernt, der Link am Hostnamen nicht.
console.log('\n  Tabellenzeile: ein Geist verlinkt nirgendwohin\n');
const zeile = szenario('row-ghost', { lang: 'en_US', can_edit: true }, `
    const T = await import(${JSON.stringify(MODULE('render-table.js'))});
    const theme = T.mkTheme(false);
    const geist = { id: 'ghost_sw-edge-03', label: 'sw-edge-03', type: 'ghost',
                    severity: 0, _isGhost: true };
    const host  = { id: '10839', label: 'lab-sw-01', type: 'switch', severity: 0 };
    const hG = T.rowHtml(geist, '/', theme);
    const hH = T.rowHtml(host,  '/', theme);
    console.log(JSON.stringify({
        geistLinks:   (hG.match(/<a /g) || []).length,
        hostLinks:    (hH.match(/<a /g) || []).length > 0,
        geistHostid:  /hostids(%5B%5D|\\[\\])=ghost_/.test(hG),
        geistName:    /sw-edge-03/.test(hG),
        geistPille:   /NOT MONITORED/.test(hG),
        geistNormal:  />Normal</.test(hG),
        hostNormal:   />Normal</.test(hH),
    }));
`);
if (zeile) {
    pruefe('Geisterzeile traegt keinen einzigen Link', zeile.geistLinks, 0);
    pruefe('... und keine hostid aus einer Geist-id',  zeile.geistHostid, false);
    pruefe('der Name steht trotzdem da',               zeile.geistName, true);
    pruefe('Status ist NOT MONITORED',                 zeile.geistPille, true);
    pruefe('... und ausdruecklich nicht "Normal"',     zeile.geistNormal, false);
    pruefe('ein Host behaelt seine Links',             zeile.hostLinks, true);
    pruefe('... und sein "Normal"',                    zeile.hostNormal, true);
}

// Der Filter muss "nichts bekannt" von "keine Probleme" trennen. Ein Geist
// traegt severity 0 und hing deshalb an der OK-Pille: wer auf Probleme
// filterte, verlor ihn, und wer ihn SUCHTE, hatte keinen Schalter.
console.log('\n  Filter: nicht ueberwacht ist keine Severity\n');
const sevg = szenario('sev-ghost', { lang: 'en_US' }, `
    const S = await import(${JSON.stringify(MODULE('sev-filter.js'))});
    const kn = (d) => ({ data: (k) => d[k] });
    console.log(JSON.stringify({
        geist:    S.filterSchluessel(kn({ _isGhost: true, severity: 0 })),
        ok:       S.filterSchluessel(kn({ severity: 0 })),
        warn:     S.filterSchluessel(kn({ severity: 3 })),
        ohneSev:  S.filterSchluessel(kn({})),
        // Ein Geist, dem jemand eine Severity anhaengt, bleibt ein Geist.
        geistSev: S.filterSchluessel(kn({ _isGhost: true, severity: 4 })),
        konst:    S.SEV_GHOST,
        // Der Schluessel darf mit keiner echten Severity kollidieren.
        kollision: [0,1,2,3,4,5].indexOf(S.SEV_GHOST),
        // Recovery aus leerer Technical-Ansicht: ein gespeicherter Filter, der
        // auf KEINEN sichtbaren Knoten passt, wird beim Start verworfen.
        verstecktKeiner:     S.filterVerstecktAlles(new Set([3]), [0, 0, 1]),
        verstecktEiner:      S.filterVerstecktAlles(new Set([3]), [0, 3, 1]),
        verstecktLeererF:    S.filterVerstecktAlles(new Set(),    [0, 0]),
        verstecktKeineKnoten:S.filterVerstecktAlles(new Set([3]), []),
        verstecktGeist:      S.filterVerstecktAlles(new Set([S.SEV_GHOST]), [0, 0]),
    }));
`);
if (sevg) {
    pruefe('Geist hat einen eigenen Schluessel', sevg.geist, sevg.konst);
    pruefe('... der keine Severity ist',         sevg.kollision, -1);
    pruefe('Host mit severity 0 bleibt 0',       sevg.ok, 0);
    pruefe('Host mit severity 3 bleibt 3',       sevg.warn, 3);
    pruefe('fehlende Severity zaehlt als 0',     sevg.ohneSev, 0);
    pruefe('Geist schlaegt eine gesetzte Severity', sevg.geistSev, sevg.konst);
    pruefe('Filter passt auf keinen Knoten -> verwerfen', sevg.verstecktKeiner, true);
    pruefe('ein passender Knoten -> Filter behalten',     sevg.verstecktEiner, false);
    pruefe('leerer Filter -> nichts verwerfen',           sevg.verstecktLeererF, false);
    pruefe('keine Knoten -> Filter behalten',             sevg.verstecktKeineKnoten, false);
    pruefe('Geist-Filter ohne Geister -> verwerfen',      sevg.verstecktGeist, true);
}

// GEISTER IN DER TABELLE. Der eigentliche Fall hinter "an welchem Port haengt
// das Ding": gerade die interessanten Geraete sind keine Zabbix-Hosts. Geprueft
// wird die ganze Kette — injectGhostNodes baut Knoten und Kante aus den
// unmatched-Eintraegen des Backends, buildUplinks macht daraus die Antwort.
console.log('\n  Tabelle: der Geist und sein Port\n');
const geist = szenario('ghost-uplink', { lang: 'en_US' }, `
    const B = await import(${JSON.stringify(MODULE('build-elements.js'))});
    const T = await import(${JSON.stringify(MODULE('render-table.js'))});
    const nodes = [
        { id: '10', label: 'lab-sw-01', type: 'switch' },
        { id: '11', label: 'lab-sw-02', type: 'switch' },
    ];
    const edges = [
        { id: 'e1', from: '10', to: '11', ports: { 10: 'Gi1/0/1', 11: 'Te1/1/1' } },
    ];
    // So liefert das Backend es: lldp_quality[].unmatched mit port (am Melder)
    // und remote_port (vom Nachbarn selbst gemeldet, oft leer).
    const lq = [{
        id: '10', label: 'lab-sw-01', matched: 1, unmatched: [
            { raw: 'sw-edge-03', src: 'lldp', port: 'Gi1/0/8', remote_port: 'uplink1',
              caps: ['Bridge'] },
            { raw: 'drucker-og', src: 'lldp', port: 'Gi1/0/22' },
            { raw: 'ohne-port',  src: 'cdp' },
        ],
    }];
    const mit = B.injectGhostNodes(nodes, edges, lq, 'all');
    const map = T.buildUplinks(mit.nodes, mit.edges);
    const txt = (id) => {
        const l = map[id] || [];
        return l.length ? (l[0].port ? l[0].name + ' | ' + l[0].port : l[0].name) : '';
    };
    const gid = (raw) => 'ghost_' + raw;
    const gk = mit.edges.filter((e) => e._isGhostEdge);
    console.log(JSON.stringify({
        // Die Antwort, um die es geht
        edge:     txt(gid('sw-edge-03')),
        drucker:  txt(gid('drucker-og')),
        // Ohne Port bleibt der Melder uebrig — besser als nichts
        ohnePort: txt(gid('ohne-port')),
        // Der Switch darf NICHT an seinen Geistern haengen
        swGeist:  (map['10'] || []).some((u) => String(u.nb).indexOf('ghost_') === 0),
        swEcht:   txt('10'),
        // Die Kante traegt beide Ports in der ueblichen Form
        portMelder:  (gk.find((e) => e.target === gid('sw-edge-03')) || {}).ports?.['10'],
        portGeist:   (gk.find((e) => e.target === gid('sw-edge-03')) || {}).ports?.[gid('sw-edge-03')],
        // Severity: ueber einen Geist ist nichts bekannt, das ist nicht "normal"
        sev:      (mit.nodes.find((n) => n.id === gid('sw-edge-03')) || {}).severity,
        istGeist: (mit.nodes.find((n) => n.id === gid('sw-edge-03')) || {})._isGhost,
    }));
`);
if (geist) {
    pruefe('Geist: Melder und Port am Melder',    geist.edge,     'lab-sw-01 | Gi1/0/8');
    pruefe('zweiter Geist am eigenen Port',       geist.drucker,  'lab-sw-01 | Gi1/0/22');
    pruefe('ohne Port: nur der Melder',           geist.ohnePort, 'lab-sw-01');
    pruefe('Switch haengt NICHT an seinem Geist', geist.swGeist,  false);
    pruefe('Switch behaelt seinen echten Uplink', geist.swEcht,   'lab-sw-02 | Te1/1/1');
    pruefe('Kante traegt den Port am Melder',     geist.portMelder, 'Gi1/0/8');
    pruefe('Kante traegt den Port des Geistes',   geist.portGeist,  'uplink1');
    pruefe('Geist traegt severity 0 ...',         geist.sev,      0);
    pruefe('... ist aber als Geist erkennbar',    geist.istGeist, true);
}

// Die Aenderungsmeldung ist der eigentliche Zweck der parallelen Links: ein
// ausgefallenes Buendelmitglied soll eine gemeldete Aenderung sein. Dann muss
// der Satz aber auch stimmen — "link A <-> B disappeared" ist falsch, solange
// drei von vier Kabeln tragen.
console.log('\n  Meldung: ein Kabel ist nicht die Verbindung\n');
const meldung = szenario('notify', { lang: 'en_US' }, `
    // toast() baut ein div und setzt textContent. Wir merken uns jedes
    // erzeugte Element und lesen hinterher, was dringestanden haette.
    const erzeugt = [];
    const create = globalThis.document.createElement;
    globalThis.document.createElement = function(tag) {
        const e = create(tag); erzeugt.push(e); return e;
    };
    globalThis.document.body.contains = () => true;
    globalThis.requestAnimationFrame = (fn) => fn();
    const N = await import(${JSON.stringify(MODULE('topo-notify.js'))});
    N.notifyTopoChanges({
        added: [{ a: 'core', b: 'acc', k: 'a|b#i2', pa: 'Gi1/0/2', pb: 'Te1/1/2', n: 2 }],
        removed: [
            { a: 'core', b: 'acc', k: 'a|b#i1', pa: 'Gi1/0/1', pb: 'Te1/1/1', left: 3, was: 4 },
            { a: 'core', b: 'sw3', k: 'a|c#i9', pa: 'Gi1/0/9', pb: 'Gi0/1', left: 0, was: 1 },
            { a: 'core', b: 'srv', k: 'a|d' },
        ],
    });
    console.log(JSON.stringify(erzeugt.map((e) => e.textContent).filter(Boolean)));
`);
if (meldung) {
    const txt = meldung.join(' | ');
    pruefe('neues Kabel: Ports und neue Anzahl',
        /another cable core Gi1\/0\/2 . acc Te1\/1\/2 . 2 parallel now/.test(txt), true);
    pruefe('ein Kabel weg: was noch traegt',
        /cable core Gi1\/0\/1 . acc Te1\/1\/1 gone . 3 of 4 still up/.test(txt), true);
    pruefe('letztes Kabel weg: Verbindung unten',
        /last cable core Gi1\/0\/9 .* the link is down/.test(txt), true);
    pruefe('einzelne Leitung: kurzer Satz wie bisher',
        /link core . srv disappeared/.test(txt), true);
    pruefe('einzelne Leitung: ohne Kabelzaehlung',
        /core . srv.*(of|parallel)/.test(txt), false);
}

// Die Legende muss zeigen, was die Karte zeichnet. Genau das ging hier schon
// zweimal auseinander (Issue #9 bei den Kanten, das gedimmte Zeichen bei den
// Knoten), und seit 5.4.0 zeichnet die Karte zwei Dinge mehr: das Buendel und
// seine Glut.
console.log('\n  Legende: zeigt sie, was gezeichnet wird?\n');
const legende = szenario('legend', { lang: 'en_US' }, `
    const erzeugt = [];
    const create = globalThis.document.createElement;
    globalThis.document.createElement = function(tag) {
        const e = create(tag); erzeugt.push(e); return e;
    };
    const L = await import(${JSON.stringify(MODULE('legend.js'))});
    L.setupBottomLegend(create('div'), false);
    const html = erzeugt.map(function(e) { return e.innerHTML || ''; }).join(' ');
    console.log(JSON.stringify({
        buendel: /parallel cables/.test(html),
        zeichen: /\u00d7N/.test(html),
        glut:    /dead cable/.test(html),
        alternd: /no longer reported/.test(html),
    }));
`);
if (legende) {
    pruefe('Legende nennt die parallelen Kabel', legende.buendel, true);
    pruefe('Legende zeigt das Zeichen selbst',   legende.zeichen, true);
    pruefe('Legende nennt das tote Kabel',       legende.glut,    true);
    pruefe('alternde Kante weiterhin drin',      legende.alternd, true);
}

// Was in einer exportierten Datei steht, ist Ausgabe der Oberflaeche — nur
// sieht sie niemand beim Hinsehen. Deshalb hier: die Patchliste als CSV.
console.log('\n  CSV: die Patchliste verlaesst den Browser\n');
const csv = szenario('csv', { lang: 'en_US' }, `
    const T = await import(${JSON.stringify(MODULE('render-table.js'))});
    const nodes = [
        { id: 'ap1', label: 'lab-ap-01', type: 'wireless', severity: 0, ip: '192.0.2.10' },
        { id: 'sw1', label: 'lab-sw-01', type: 'switch',   severity: 0 },
        // Ein Hostname, der in Excel eine Formel waere. Zabbix laesst so etwas
        // als sichtbaren Namen zu, und LLDP-Nachbarn erst recht.
        { id: 'boe', label: '=cmd|\\'/C calc\\'!A0', type: 'server', severity: 2 },
        // Ein Geist traegt severity 0, weil ueber ihn nichts BEKANNT ist.
        // In dieser Spalte darf daraus nicht "Normal" werden.
        { id: 'ghost_sw-edge-03', label: 'sw-edge-03', type: 'ghost', severity: 0,
          _isGhost: true },
    ];
    const edges = [
        { id: 'e1', from: 'ap1', to: 'sw1', ports: { ap1: 'eth0', sw1: 'Gi1/0/8' } },
        { id: 'e2', from: 'boe', to: 'sw1', ports: { sw1: 'Gi1/0/9' }, stale: true },
        { id: 'e3', from: 'sw1', to: 'ghost_sw-edge-03', _isGhostEdge: true,
          ports: { sw1: 'Gi1/0/22' } },
    ];
    const text = T.hostsCsv(nodes, T.buildUplinks(nodes, edges));
    console.log(JSON.stringify({
        kopf:    text.split('\\n')[0],
        ap:      text.split('\\n').find((z) => z.indexOf('lab-ap-01') === 0 || z.indexOf(',lab-ap-01,') > -1) || '',
        boese:   (text.match(/^[^\\n]*calc[^\\n]*$/m) || [''])[0],
        geist:   text.split('\\n').find((z) => z.indexOf('sw-edge-03') > -1) || '',
    }));
`);
if (csv) {
    pruefe('Kopfzeile trennt Geraet und Port',
        /Connected to,Port,Last seen here/.test(csv.kopf), true);
    pruefe('AP-Zeile nennt Switch und Port',
        /lab-sw-01,Gi1\/0\/8/.test(csv.ap), true);
    pruefe('Geist: Melder und Port stehen drin',
        /lab-sw-01,Gi1\/0\/22/.test(csv.geist), true);
    pruefe('Geist: NICHT als "Normal" ausgewiesen',
        /^Normal,/.test(csv.geist), false);
    pruefe('Geist: als unueberwacht ausgewiesen',
        /NOT MONITORED/.test(csv.geist), true);
    pruefe('alternder Eintrag ist filterbar',
        /Gi1\/0\/9,yes/.test(csv.boese), true);
    pruefe('Formel wird entschaerft',
        /^Warning,'=cmd/.test(csv.boese), true);
}

// Was der Nutzer liest, wenn der Server NICHT mit Daten antwortet. Genau hier
// lag #22: nginx schickte bei Zeitueberschreitung seine HTML-Seite, das
// Frontend parste sie als JSON, und im Kasten stand "Unexpected token '<'" —
// waehrend das Problem eine zu grosse Auswahl war. Der Fix kam als PR #23 mit
// einer Pruefung im Browser; hier steht er als Gate, damit die Saetze auch
// dann noch stimmen, wenn niemand mehr von Hand nachsieht.
console.log('\n  Fehlerfall: der Server antwortet nicht mit Daten\n');
const fehlerfall = szenario('http', { lang: 'en_US' }, `
    const J = await import(${JSON.stringify(MODULE('http.js'))});
    const antwort = (status, body) => () => Promise.resolve({
        ok: status >= 200 && status < 300,
        status: status,
        statusText: '',
        text: () => Promise.resolve(body),
    });
    const hole = async (status, body) => {
        globalThis.fetch = status === 0
            ? () => Promise.reject(new TypeError('Failed to fetch'))
            : antwort(status, body);
        try { await J.fetchJson('x'); return { ok: true }; }
        catch (e) { return { status: e.status, msg: e.message }; }
    };
    // Und einmal ohne eigene Optionen: die Vorgabe muss den Kopf setzen, den
    // requireAjax() auf jeder lesenden Action verlangt.
    let gesehen = null;
    globalThis.fetch = (u, o) => { gesehen = o; return antwort(200, '{}')(); };
    await J.fetchJson('x');
    console.log(JSON.stringify({
        timeout: await hole(504, '<html> <head><title>504 Gateway Time-out</title>'),
        denied:  await hole(403, '<html>login</html>'),
        http:    await hole(500, 'boom'),
        parse:   await hole(200, '<html> <h1>PHP Fatal error: memory</h1>'),
        netz:    await hole(0, ''),
        gut:     await hole(200, '{"nodes":[]}'),
        kopf:    (gesehen && gesehen.headers) ? gesehen.headers['X-Requested-With'] : null,
    }));
`);
if (fehlerfall) {
    pruefe('Zeitueberschreitung heisst Zeitueberschreitung',
        /did not answer in time|too large|fewer hops/.test(fehlerfall.timeout.msg || ''), true);
    pruefe('kein Wort von "Unexpected token"',
        /Unexpected token|not valid JSON/.test(fehlerfall.timeout.msg || ''), false);
    pruefe('403: Sitzung abgelaufen, neu anmelden',
        [fehlerfall.denied.status, /sign in again/.test(fehlerfall.denied.msg || '')], [403, true]);
    pruefe('anderer HTTP-Fehler nennt den Code',
        [fehlerfall.http.status, /500/.test(fehlerfall.http.msg || '')], [500, true]);
    pruefe('200 ohne JSON: sagt, womit es anfing',
        /began with: html .*PHP Fatal error/.test(fehlerfall.parse.msg || ''), true);
    pruefe('und ohne spitze Klammern darin',
        /[<>]/.test(fehlerfall.parse.msg || ''), false);
    pruefe('Server nicht erreichbar ist ein eigener Fall',
        /could not be reached/.test(fehlerfall.netz.msg || ''), true);
    pruefe('echtes JSON kommt durch',        fehlerfall.gut.ok, true);
    pruefe('X-Requested-With auch ohne Optionen', fehlerfall.kopf, 'XMLHttpRequest');
}

// Die Aufschrift des Einklapp-Knopfs ist das EINZIGE, woran sich der Zustand
// ablesen laesst — die Karte selbst sieht eingeklappt genauso aus wie eine
// kleine Karte. Bei tausend Geraeten stand dort "off (921)", waehrend genau
// diese 921 versteckt waren: die Karte klappt ab COLLAPSE_SCHWELLE von allein
// ein, und der Knopf wird VORHER gebaut. Der Klick tat das Richtige, die
// Aufschrift log. Geprueft wird deshalb der Text nach jeder Bewegung, nicht
// der interne Zustand.
console.log('\n  Blaetter einklappen: die Aufschrift sagt, was gilt\n');
const blaetter = szenario('collapse', { lang: 'en_US' }, `
    const C = await import(${JSON.stringify(MODULE('collapse-leaves.js'))});

    // Mini-Cytoscape. Nur was die drei Funktionen anfassen; ein echtes
    // Cytoscape braucht einen Browser und traegt fuer diese Frage nichts bei.
    const mkCy = (knoten, kanten) => {
        const el = (d, istKnoten) => ({
            _d: Object.assign({}, d), _c: {}, _n: istKnoten,
            id() { return this._d.id; },
            length: 1,
            data(k, v) {
                if (k === undefined) return this._d;
                if (v === undefined) return this._d[k];
                this._d[k] = v; return this;
            },
            removeData(k) { delete this._d[k]; return this; },
            addClass(c) { this._c[c] = 1; return this; },
            removeClass(c) { delete this._c[c]; return this; },
            source() { return N[this._d.source]; },
            target() { return N[this._d.target]; },
            connectedEdges(sel) {
                const mich = this.id();
                const raus = E.filter((e) => e._d.source === mich || e._d.target === mich)
                    .filter((e) => !sel || e._c[sel.replace('.', '')]);
                return samm(raus);
            },
        });
        const samm = (liste) => ({
            length: liste.length,
            forEach(f) { liste.forEach(f); return this; },
            filter(f) { return samm(liste.filter(f)); },
            addClass(c) { liste.forEach((x) => x.addClass(c)); return this; },
            removeClass(c) { liste.forEach((x) => x.removeClass(c)); return this; },
        });
        const N = {};
        knoten.forEach((d) => { N[d.id] = el(d, true); });
        const E = kanten.map((d) => el(d, false));
        const alle = () => Object.keys(N).map((k) => N[k]).concat(E);
        return {
            startBatch() {}, endBatch() {},
            destroyed() { return false; },
            getElementById(id) { return N[id] || { length: 0 }; },
            nodes(sel) {
                const liste = Object.keys(N).map((k) => N[k]);
                if (sel === '[!isGroup]') return samm(liste.filter((n) => !n._d.isGroup));
                if (sel === '[_blaetter]') return samm(liste.filter((n) => n._d._blaetter));
                if (sel && sel[0] === '.') return samm(liste.filter((n) => n._c[sel.slice(1)]));
                return samm(liste);
            },
            elements(sel) {
                if (sel && sel[0] === '.') return samm(alle().filter((x) => x._c[sel.slice(1)]));
                return samm(alle());
            },
        };
    };

    // Ein Verteiler mit vier Blaettern. Dazu drei Faelle, die KEINE sind:
    // ein Geist, ein Blatt am Paar (Nachbar hat nur Grad 2) und ein
    // Buendel-Blatt, dessen zwei Kabel zum selben Verteiler laufen — das
    // letzte ist der Fall, an dem im Lasttest jeder dritte Zugangsswitch hing.
    // Der Kern haengt an ZWEI Verteilern. Mit nur einem waere er selbst ein
    // Blatt — nach der Regel voellig richtig, aber als Testaufbau irrefuehrend.
    const knoten = [{ id: 'core' }, { id: 'dist', label: 'sw-dist-01' }, { id: 'dist2' }];
    const kanten = [{ id: 'e0', source: 'core', target: 'dist' },
                    { id: 'e0b', source: 'core', target: 'dist2' }];
    for (let i = 1; i <= 4; i++) {
        knoten.push({ id: 'acc' + i });
        kanten.push({ id: 'ea' + i, source: 'dist', target: 'acc' + i });
    }
    knoten.push({ id: 'lag' });
    kanten.push({ id: 'l1', source: 'dist', target: 'lag' });
    kanten.push({ id: 'l2', source: 'dist', target: 'lag' });
    knoten.push({ id: 'geist', _isGhost: true });
    kanten.push({ id: 'eg', source: 'dist', target: 'geist' });
    knoten.push({ id: 'paarA' }, { id: 'paarB' });
    kanten.push({ id: 'ep', source: 'paarA', target: 'paarB' });
    // Ein ENDGERAETE-Buendel am Verteiler. Es ist selbst schon eine
    // eingeklappte Darstellung und darf von Collapse-Leaves NICHT noch einmal
    // eingeklappt werden — sonst verschwaende der "N Endgeraete"-Knoten.
    knoten.push({ id: 'ebnd', _isEndpointBundle: true });
    kanten.push({ id: 'ebe', source: 'dist', target: 'ebnd' });

    const cy = mkCy(knoten, kanten);
    const gesehen = [];
    C.onCollapseChanged(() => gesehen.push(C.collapseLabel(cy)));

    const kandidaten = C.leafCandidates(cy).length;
    const anfang = gesehen[gesehen.length - 1];
    C.collapseLeaves(cy);
    const nachEin = gesehen[gesehen.length - 1];
    const versteckt = cy.nodes('.nt-leaf-hidden').length;
    // Die Zahl gehoert in ein eigenes Feld, das Label bleibt, wie es war:
    // das Abzeichen setzt der Stil zusammen. Angehaengt truege es jeder
    // Leser von 'label' mit — Tooltip, Detail-Panel, CSV, HTML, GraphML.
    const badge = cy.getElementById('dist').data('_blaetter');
    const label = cy.getElementById('dist').data('label');
    C.expandOne(cy, cy.getElementById('dist'));
    const nachEins = gesehen[gesehen.length - 1];
    C.expandLeaves(cy);
    const nachAus = gesehen[gesehen.length - 1];

    console.log(JSON.stringify({
        kandidaten, anfang, nachEin, nachEins, nachAus, versteckt, badge, label,
        labelDanach: cy.getElementById('dist').data('label'),
        blaetterDanach: cy.getElementById('dist').data('_blaetter'),
        rufe: gesehen.length,
    }));
`);
if (blaetter) {
    // Vier Zugaenge plus das Buendel-Blatt; Geist und Paar zaehlen nicht.
    pruefe('LAG-Blatt zaehlt, Geist/Paar/Endgeraete-Buendel nicht', blaetter.kandidaten, 5);
    pruefe('vor dem Einklappen: off mit der Vorschau', blaetter.anfang, 'Collapse leaves: off (5)');
    pruefe('nach dem Einklappen sagt sie on',          blaetter.nachEin, 'Collapse leaves: on (5)');
    pruefe('und zaehlt die wirklich versteckten',      blaetter.versteckt, 5);
    pruefe('der Elternknoten traegt die Zahl',         blaetter.badge, 5);
    pruefe('das Label bleibt unberuehrt',             blaetter.label, 'sw-dist-01');
    // Ohne das Aufraeumen faerbte der Stil den Knoten weiter als eingeklappt.
    pruefe('nach dem Ausklappen ist die Zahl weg',
        [blaetter.labelDanach, blaetter.blaetterDanach], ['sw-dist-01', null]);
    pruefe('ein einzelnes Aufklappen aendert sie mit', blaetter.nachEins, 'Collapse leaves: on (0)');
    pruefe('nach dem Ausklappen wieder off',           blaetter.nachAus, 'Collapse leaves: off (5)');
    // Anmeldung + drei Bewegungen. Waere der Melder nicht da, bliebe es bei 1
    // — und genau das war der Befund auf der Karte mit tausend Geraeten.
    pruefe('jede Bewegung meldet sich',                blaetter.rufe, 4);
}

// Die Update-Pruefung sagt ihr Ergebnis in einem Satz, aber gelesen wird die
// FARBE. Deshalb gehoert die Zuordnung geprueft und nicht nur angesehen: vier
// Zustaende, und die beiden unsicheren duerfen weder gruen noch rot leuchten.
// "GitHub nicht erreichbar" in Gruen hiesse "du bist aktuell" — eine Aussage
// ueber die Version, die in diesem Fall niemand hat.
console.log('\n  Update-Pruefung: die Farbe sagt dasselbe wie der Satz\n');
const upd = szenario('update', { lang: 'en_US' }, `
    const D = await import(${JSON.stringify(MODULE('render-diag.js'))});
    const U = await import(${JSON.stringify(MODULE('utils.js'))});
    const fall = (d) => {
        const z = D.updateZustand(d);
        return [z, D.updateFarbe(z, U.mkTabTheme(false)), D.updateFarbe(z, U.mkTabTheme(true))];
    };
    const hell = U.mkTabTheme(false), dunkel = U.mkTabTheme(true);
    console.log(JSON.stringify({
        aktuell:  fall({ current: '5.4.1', newer: false }),
        veraltet: fall({ current: '5.4.1', latest: '5.5.0', newer: true }),
        offline:  fall({ error: 'unreachable' }),
        kaputt:   fall({ error: 'rate limited' }),
        nichts:   fall(null),
        // Beide Themen muessen eigene Werte haben, sonst ist einer unlesbar.
        verschieden: [hell.ok !== dunkel.ok, hell.crit !== dunkel.crit],
    }));
`);
if (upd) {
    pruefe('aktuell ist gruen',            [upd.aktuell[0], upd.aktuell[1]],  ['current', '#166534']);
    pruefe('neuere Fassung ist rot',       [upd.veraltet[0], upd.veraltet[1]], ['outdated', '#9c1a25']);
    pruefe('nicht erreichbar ist neutral', upd.offline[0],  'unknown');
    pruefe('und faerbt weder gruen noch rot',
        [upd.offline[1] === upd.aktuell[1], upd.offline[1] === upd.veraltet[1]], [false, false]);
    pruefe('ein anderer Fehler warnt',     [upd.kaputt[0], upd.kaputt[1]],    ['error', '#92400e']);
    pruefe('gar keine Antwort ist auch unbekannt', upd.nichts[0], 'unknown');
    pruefe('hell und dunkel sind nicht dieselbe Farbe', upd.verschieden, [true, true]);
}

// Die Phasenzeile beantwortet genau eine Frage: wo fangen wir an. Sie muss
// deshalb nach Groesse sortieren und Anteile rechnen, und beides ist Rechnen
// — das gehoert geprueft. Der Anlass: 4,4 s bei 1000 Geraeten, und der
// Diag-Tab konnte nur sagen DASS, nicht WO.
console.log('\n  Diag: die Phasenzeile zeigt den teuersten Abschnitt zuerst\n');
const phasen = szenario('phasen', { lang: 'en_US' }, `
    const D = await import(${JSON.stringify(MODULE('render-diag.js'))});
    console.log(JSON.stringify({
        normal:  D.phasenZeile({ phases: { hosts: 120, items: 3100, edges: 900, nodes: 280 } }),
        leer:    D.phasenZeile({ phases: null }),
        fehlt:   D.phasenZeile({}),
        kaputt:  D.phasenZeile({ phases: { a: 'viel', b: NaN } }),
        nullen:  D.phasenZeile({ phases: { a: 0, b: 0 } }),
    }));
`);
if (phasen) {
    pruefe('teuerster Abschnitt zuerst',
        phasen.normal.split(' · ')[0], 'items 3100ms (70%)');
    pruefe('alle Abschnitte stehen da',  phasen.normal.split(' · ').length, 4);
    // Vier gerundete Anteile ergeben nicht zwingend genau 100 — hier 99.
    // Geprueft wird deshalb, dass sie zusammen ein Ganzes beschreiben, nicht
    // dass die Rundung sich aufhebt.
    pruefe('die Anteile beschreiben das Ganze',
        Math.abs(100 - phasen.normal.match(/\d+(?=%)/g)
            .reduce(function(a, x) { return a + Number(x); }, 0)) <= 2, true);
    pruefe('Cache-Treffer zeigt nichts', [phasen.leer, phasen.fehlt], ['', '']);
    pruefe('unbrauchbare Werte fallen raus', phasen.kaputt, '');
    // Sonst waere der Anteil eine Division durch null.
    pruefe('lauter Nullen ergeben keinen NaN', /NaN/.test(phasen.nullen), false);
}

// Der Diag-Ring fasst 50 Eintraege, und 'spark' faellt bei jedem Ueberfahren
// eines Knotens an. Auf der Lasttest-Karte standen 35 davon gegen 6 teure
// data-Aufrufe — die Zeilen, fuer die man den Tab oeffnet, waren unter dem
// Rauschen begraben und waeren als naechstes ganz verdraengt worden.
// Zurueckgehalten heisst aber nicht verschwiegen: die Zahl muss darunter
// stehen, und die Zusammenfassung zaehlt weiter alles.
console.log('\n  Diag: haeufige Aufrufe verdecken die teuren nicht\n');
const leise = szenario('leise', { lang: 'en_US' }, `
    const D = await import(${JSON.stringify(MODULE('render-diag.js'))});
    const mk = (a, n) => Array.from({ length: n }, function() { return { action: a }; });
    const gemischt = mk('spark', 35).concat(mk('data', 6)).concat(mk('compliance', 1));
    const g = D.sichtbareAufrufe(gemischt);
    console.log(JSON.stringify({
        gezeigt:  g.zeilen.length,
        aktionen: Array.from(new Set(g.zeilen.map(function(e) { return e.action; }))).sort(),
        text:     D.verdecktText(g.verdeckt),
        nurTeure: D.verdecktText(D.sichtbareAufrufe(mk('data', 3)).verdeckt),
        leerText: D.verdecktText(D.sichtbareAufrufe([]).verdeckt),
        ohneName: D.sichtbareAufrufe([{}, null]).zeilen.length,
    }));
`);
if (leise) {
    pruefe('die teuren Aufrufe bleiben stehen',  leise.gezeigt, 7);
    pruefe('und nur die haeufigen gehen weg',    leise.aktionen, ['compliance', 'data']);
    pruefe('die Zahl steht darunter',            leise.text, '35 spark');
    pruefe('ohne Rauschen kein Hinweis',         [leise.nurTeure, leise.leerText], ['', '']);
    // Ein Eintrag ohne action darf nicht stillschweigend verschwinden.
    pruefe('namenlose Eintraege bleiben sichtbar', leise.ohneName, 2);
}

// Takt und Aufschrift muessen aus derselben Rechnung kommen. Der
// Einklapp-Knopf hat vorgefuehrt, was sonst passiert: er stand auf "off",
// waehrend 921 Knoten eingeklappt waren, weil zwei Stellen denselben Zustand
// getrennt fuehrten. Hier waere es eine Leiste, die "Auto: 30s" behauptet,
// waehrend der Timer auf zwei Minuten laeuft.
console.log('\n  Auto-Refresh: der Takt richtet sich nach der Groesse\n');
const takt = szenario('refresh', { lang: 'en_US' }, `
    const U = await import(${JSON.stringify(MODULE('utils.js'))});
    console.log(JSON.stringify({
        klein:    [U.refreshIntervallMs(150),  U.refreshLabel(150)],
        knapp:    [U.refreshIntervallMs(399),  U.refreshLabel(399)],
        schwelle: [U.refreshIntervallMs(400),  U.refreshLabel(400)],
        gross:    [U.refreshIntervallMs(1000), U.refreshLabel(1000)],
        nichts:   [U.refreshIntervallMs(0),    U.refreshLabel(undefined)],
    }));
`);
if (takt) {
    pruefe('kleine Karte bleibt bei 30s',      takt.klein,    [30000, '30s']);
    pruefe('knapp darunter auch',              takt.knapp,    [30000, '30s']);
    // Die Schwelle ist dieselbe, ab der der Perf-Modus greift (400).
    pruefe('ab der Schwelle zwei Minuten',     takt.schwelle, [120000, '2m']);
    pruefe('und darueber ebenso',              takt.gross,    [120000, '2m']);
    pruefe('ohne Knotenzahl der kleine Takt',  takt.nichts,   [30000, '30s']);
}

// Struktur-Signatur (P2-a): entscheidet, ob der Auto-Refresh in-place
// aktualisiert oder voll neu rendert. Muss gegen REIHENFOLGE und RICHTUNG
// stabil sein (sonst renderte jeder Refresh unnoetig neu) und auf JEDE echte
// Struktur-Aenderung reagieren (sonst blieben neue/entfernte Elemente stehen).
console.log('\n  Struktur-Signatur: nur echte Aenderungen loesen einen Voll-Render aus\n');
const sig = szenario('structsig', { lang: 'en_US' }, `
    const U = await import(${JSON.stringify(MODULE('utils.js'))});
    const base = U.structSig(
        [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
        [{ source: 'a', target: 'b' }, { source: 'b', target: 'c' }]);
    console.log(JSON.stringify({
        base,
        // Reihenfolge der Knoten + Kanten gedreht -> gleiche Signatur.
        reordered: U.structSig(
            [{ id: 'c' }, { id: 'a' }, { id: 'b' }],
            [{ source: 'b', target: 'c' }, { source: 'a', target: 'b' }]),
        // Kante richtungsverkehrt -> gleiche Signatur (Hostpaar ungeordnet).
        reversed: U.structSig(
            [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
            [{ source: 'b', target: 'a' }, { source: 'c', target: 'b' }]),
        // from/to statt source/target -> gleiche Signatur.
        fromto: U.structSig(
            [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
            [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }]),
        // Host dazu -> andere Signatur.
        nodeAdded: U.structSig(
            [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }],
            [{ source: 'a', target: 'b' }, { source: 'b', target: 'c' }]),
        // Host weg -> andere Signatur.
        nodeGone: U.structSig(
            [{ id: 'a' }, { id: 'b' }],
            [{ source: 'a', target: 'b' }]),
        // Kabel dazu -> andere Signatur.
        edgeAdded: U.structSig(
            [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
            [{ source: 'a', target: 'b' }, { source: 'b', target: 'c' }, { source: 'a', target: 'c' }]),
        // Kabel weg -> andere Signatur.
        edgeGone: U.structSig(
            [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
            [{ source: 'a', target: 'b' }]),
        empty: U.structSig([], []),
        emptyStable: U.structSig(undefined, undefined),
    }));
`);
if (sig) {
    pruefe('Reihenfolge egal -> gleich',        sig.reordered, sig.base);
    pruefe('Richtung egal -> gleich',           sig.reversed,  sig.base);
    pruefe('from/to wie source/target',         sig.fromto,    sig.base);
    pruefe('Host dazu -> verschieden',          sig.nodeAdded === sig.base, false);
    pruefe('Host weg -> verschieden',           sig.nodeGone  === sig.base, false);
    pruefe('Kabel dazu -> verschieden',         sig.edgeAdded === sig.base, false);
    pruefe('Kabel weg -> verschieden',          sig.edgeGone  === sig.base, false);
    pruefe('leer ist stabil (undefined=[])',    sig.emptyStable, sig.empty);
}

// Verschachtelte Gruppen: Zabbix' Hierarchie ist eine Namenskonvention
// ("Berlin/Campus/Access"), und bis 5.4.2 nahm die Gruppenansicht den Namen
// als Ganzes — bei einem Netz ueber mehrere Standorte also fast so viele
// Knoten wie ohne Zusammenfassen. Geprueft wird hier die BEWEGUNG: oberste
// Ebene, eine Ebene tiefer, ganz unten die Hosts selbst.
console.log('\n  Gruppenebenen: aufklappen wie ein Ordnerbaum\n');
const ebenen = szenario('gruppen', { lang: 'en_US' }, `
    const A = await import(${JSON.stringify(MODULE('aggregation.js'))});

    const mk = (id, gruppe) => ({ id, label: id, _primaryGroup: gruppe,
        severity: 0, problems: 0, traffic: { in: 0, out: 0 } });
    const nodes = [
        mk('a1', 'Berlin/Campus/Access'), mk('a2', 'Berlin/Campus/Access'),
        mk('d1', 'Berlin/Campus/Dist'),
        mk('r1', 'Berlin/RZ'),
        mk('m1', 'Muenchen/Campus/Access'),
    ];
    // Ein Kabel innerhalb einer Blattgruppe, eines zwischen Standorten.
    // Die Kanten tragen Nutzlast — genau die muss ueberleben, wenn beide
    // Enden aufgeklappt sind.
    const edges = [
        { id: 'e1', source: 'a1', target: 'a2', isLLDP: true, ports: { a1: 'Gi1/0/1' } },
        { id: 'e2', source: 'd1', target: 'm1', isLLDP: true },
    ];
    const lauf = (offen) => {
        const r = A.aggregateByGroup(nodes, edges, offen);
        return {
            ids:    r.nodes.map((n) => n.id).sort(),
            labels: r.nodes.map((n) => n.label).sort(),
            kanten: r.edges.map((e) => [e.source, e.target].sort().join('|')).sort(),
            echt: (function() {
                const k = r.edges.filter((e) => e.source === 'a1' || e.target === 'a1')[0];
                return k ? { id: k.id, isLLDP: k.isLLDP, port: k.ports && k.ports.a1 } : null;
            })(),
        };
    };
    console.log(JSON.stringify({
        zu:     lauf({}),
        eins:   lauf({ 'Berlin': true }),
        zwei:   lauf({ 'Berlin': true, 'Berlin/Campus': true }),
        hosts:  lauf({ 'Berlin': true, 'Berlin/Campus': true, 'Berlin/Campus/Access': true }),
        ebene:  [A.gruppenEbene('A/B/C', {}), A.gruppenEbene('A/B/C', { A: true }),
                 A.gruppenEbene('A/B/C', { A: true, 'A/B': true }),
                 A.gruppenEbene('A/B/C', { A: true, 'A/B': true, 'A/B/C': true })],
        flach:  [A.gruppenEbene('DMZ', {}), A.gruppenEbene('DMZ', { DMZ: true })],
        label:  A.ebenenLabel('Berlin/Campus/Access'),
        proto: (function() {
            const r = A.aggregateByGroup(
                [{ id: 'x', _primaryGroup: 'constructor', severity: 0, traffic: { in: 0, out: 0 } }],
                [], {});
            return r.nodes[0] && r.nodes[0].label;
        })(),
        protoOffen: A.gruppenEbene('toString', {}),
        labelFlach: A.ebenenLabel('DMZ'),
        labelLeer:  A.ebenenLabel(''),
        kurzGleich: (function() {
            const k = A.kurzeLabels(['Lasttest/Berlin/Core', 'Lasttest/Muenchen/Core']);
            return [k['Lasttest/Berlin/Core'], k['Lasttest/Muenchen/Core']];
        })(),
        kurzVerschieden: (function() {
            const k = A.kurzeLabels(['Lasttest/Berlin/Core', 'Lasttest/Berlin/Dist']);
            return [k['Lasttest/Berlin/Core'], k['Lasttest/Berlin/Dist']];
        })(),
        kurzEiner: (function() {
            const k = A.kurzeLabels(['Lasttest/Berlin/Core']);
            return [k['Lasttest/Berlin/Core']];
        })(),
    }));
`);
if (ebenen) {
    // Nichts offen: ein Knoten je Standort.
    pruefe('zu: nur die oberste Ebene',
        ebenen.zu.ids, ['grp_Berlin', 'grp_Muenchen']);
    pruefe('zu: das Label nennt die Anzahl',
        ebenen.zu.labels, ['Berlin (4)', 'Muenchen (1)']);
    // Berlin offen: Berlin zerfaellt, Muenchen bleibt zusammen.
    pruefe('eine Ebene: Berlin zerfaellt, Muenchen nicht',
        ebenen.eins.ids, ['grp_Berlin/Campus', 'grp_Berlin/RZ', 'grp_Muenchen']);
    pruefe('das Label zeigt nur den letzten Abschnitt',
        ebenen.eins.labels, ['Campus (3)', 'Muenchen (1)', 'RZ (1)']);
    pruefe('zwei Ebenen: bis zur Blattgruppe',
        ebenen.zwei.ids,
        ['grp_Berlin/Campus/Access', 'grp_Berlin/Campus/Dist', 'grp_Berlin/RZ', 'grp_Muenchen']);
    // Auch die Blattgruppe laesst sich oeffnen — dann stehen die Hosts da,
    // und zwar NEBEN den weiterhin zusammengefassten. Genau das ist
    // "aufklappen auf Zuruf".
    pruefe('Blattgruppe offen: die Hosts selbst, neben den Aggregaten',
        ebenen.hosts.ids,
        ['a1', 'a2', 'grp_Berlin/Campus/Dist', 'grp_Berlin/RZ', 'grp_Muenchen']);
    // Die Kante a1-a2 lag INNERHALB der Blattgruppe und war zusammengefasst
    // unsichtbar. Aufgeklappt muss sie wieder da sein.
    pruefe('aufgeklappt kommt das interne Kabel zurueck',
        ebenen.hosts.kanten.indexOf('a1|a2') >= 0, true);
    // Und zwar UNVERSEHRT. Als Aggregat nachgebaut verliert es id, Ports und
    // LLDP-Kennzeichen — daran ist die Karte haengengeblieben, bevor der
    // Durchlass fuer Kabel zwischen zwei aufgeklappten Hosts da war.
    pruefe('und zwar mit id, Ports und LLDP-Kennzeichen',
        ebenen.hosts.echt, { id: 'e1', isLLDP: true, port: 'Gi1/0/1' });
    // Und ein aufgeklappter Host haengt weiter am Rest der Karte.
    pruefe('zu: nur die Kante zwischen den Standorten',
        ebenen.zu.kanten, ['grp_Berlin|grp_Muenchen']);
    pruefe('gruppenEbene geht Stufe fuer Stufe',
        ebenen.ebene, ['A', 'A/B', 'A/B/C', null]);
    // Eine flache Gruppe aufzuklappen ist derselbe Mechanismus, keine
    // Sonderbehandlung.
    pruefe('flache Gruppe: zu, dann offen',  ebenen.flach, ['DMZ', null]);
    pruefe('ebenenLabel nimmt den letzten Abschnitt', ebenen.label, 'Access');
    // Eine Hostgruppe heisst, wie der Betreiber sie nennt. Bei "constructor"
    // traf groups[name] eine geerbte Funktion, .push() warf, und die Karte
    // blieb weiss.
    pruefe('Gruppe namens constructor stuerzt nicht ab', ebenen.proto, 'constructor (1)');
    pruefe('und toString gilt nicht als aufgeklappt',    ebenen.protoOffen, 'toString');
    // Flache Namen und Leerwerte muessen durchgehen: ebenenLabel beschriftet
    // seit 5.4.2 auch die Gruppen-Huellen, und dort kommen Namen an, die nie
    // durch die Aggregation liefen.
    pruefe('flacher Name bleibt er selbst',  ebenen.labelFlach, 'DMZ');
    pruefe('leerer Name wirft nicht',        ebenen.labelLeer,  '');
    // Der letzte Abschnitt allein genuegt nicht: zwei Kerne an verschiedenen
    // Standorten standen beide als "Core" an ihrer Huelle. Gezeigt wird
    // deshalb das kuerzeste Ende, das diesen Pfad von den anderen trennt.
    pruefe('gleicher Blattname: Standort kommt dazu',
        ebenen.kurzGleich, ['Berlin/Core', 'Muenchen/Core']);
    pruefe('verschiedene Blattnamen bleiben kurz',
        ebenen.kurzVerschieden, ['Core', 'Dist']);
    pruefe('ein einzelner Pfad braucht nichts davor',
        ebenen.kurzEiner, ['Core']);
}

// Das Host-Formular hat je nach Zabbix-Version eine andere Adresse, und es
// gibt keine, die auf beiden traegt. Gemeldet beim Anlegen eines Hosts aus
// einem Geisterknoten: auf 7.0 kam die rote Seite "Fatal error, please report
// to the Zabbix team", weil CControllerPopup dort nur acknowledge.edit kennt
// und sein Pflichtfeld popup_action heisst.
console.log('\n  Host-Formular: zwei Versionen, zwei Adressen\n');
const hostform = szenario('hostedit', { lang: 'en_US' }, `
    const U = await import(${JSON.stringify(MODULE('utils.js'))});
    const mit = (flag) => {
        window.NT_CONFIG = { host_edit_popup: flag };
        return {
            leer:  U.hostEditUrl('/', {}),
            id:    U.hostEditUrl('/', { hostid: '10084' }),
            geist: U.hostEditUrl('/', { host: 'ap 1', description: 'via LLDP', 'groupids[]': '7' }),
        };
    };
    const neu = mit(true), alt = mit(false);
    window.NT_CONFIG = {};
    const ohne = U.hostEditUrl('/', { hostid: '1' });
    // Leere Werte duerfen nicht als "&groupids[]=" im Ergebnis landen.
    window.NT_CONFIG = { host_edit_popup: true };
    const luecken = U.hostEditUrl('/', { hostid: '1', 'groupids[]': '', weg: null, auch: undefined });
    console.log(JSON.stringify({ neu, alt, ohne, luecken }));
`);
if (hostform) {
    pruefe('7.2 aufwaerts: der Popup-Weg',
        hostform.neu.id, '/zabbix.php?action=popup&popup=host.edit&hostid=10084');
    // Auf 7.0 ist genau das ein Fatal, dort ist host.edit eine ganze Seite.
    pruefe('7.0: die Aktion direkt',
        hostform.alt.id, '/zabbix.php?action=host.edit&hostid=10084');
    pruefe('ohne Angabe der Popup-Weg (neuere Versionen nicht bestrafen)',
        hostform.ohne, '/zabbix.php?action=popup&popup=host.edit&hostid=1');
    // Der Fall aus der Meldung: Host aus einem Geist anlegen.
    pruefe('Geist-Anlage traegt Name, Notiz und Gruppe',
        hostform.alt.geist,
        // Der Schluesselname bleibt unkodiert, so wie der Code es vorher
        // auch schrieb — Zabbix liest 'groupids[]' und Browser schicken es so.
        '/zabbix.php?action=host.edit&host=ap%201&description=via%20LLDP&groupids[]=7');
    pruefe('ohne Parameter nur die Aktion',
        hostform.neu.leer, '/zabbix.php?action=popup&popup=host.edit');
    pruefe('leere und fehlende Werte fallen weg',
        hostform.luecken, '/zabbix.php?action=popup&popup=host.edit&hostid=1');
}

// NetBox-Kabelliste. Die Spalten sind aus CableImportForm abgeschrieben, nicht
// erinnert — aber dass sie stimmen, prueft erst NetBox beim Import. Was dieser
// Gate prueft, sind die vier Regeln, ohne die der Export mehr schadet als
// nuetzt: ein Kabel in einer Dokumentation ist eine Tatsachenbehauptung.
console.log('\n  NetBox-Export: lieber eine Zeile weniger als eine falsche\n');
const netbox = szenario('netbox', { lang: 'en_US' }, `
    const N = await import(${JSON.stringify(MODULE('netbox.js'))});
    const nodes = [
        { id: '1', host: 'sw-core-01' },
        { id: '2', host: 'sw-acc-01' },
        { id: '3', host: 'sw-acc-02' },
        { id: '9', host: 'ap-unknown', _isGhost: true },
    ];
    const edges = [
        // Beidseitig bestaetigt, Ports an beiden Enden — das Kabel.
        { from: '1', to: '2', ports: { 1: 'Gi1/0/1', 2: 'Gi0/1' },
          src: ['lldp'], confirmed: true, confidence: 100 },
        // Nur eine Seite meldet, aber sicher genug.
        { from: '1', to: '3', ports: { 1: 'Gi1/0/2', 3: 'Gi0/1' },
          src: ['cdp'], confirmed: false, confidence: 90 },
        // Zu unsicher.
        { from: '2', to: '3', ports: { 2: 'Gi0/2', 3: 'Gi0/2' },
          src: ['lldp'], confirmed: false, confidence: 40 },
        // Kein Port auf der Gegenseite (UniFi-Uplink, nt:parent, manuell).
        { from: '1', to: '2', ports: { 1: 'Gi1/0/9' }, confirmed: true },
        // Gegenstelle ist ein Geist — kein Geraet in NetBox.
        { from: '1', to: '9', ports: { 1: 'Gi1/0/5', 9: 'eth0' }, confirmed: true },
    ];
    const r = N.buildNetboxCsv(nodes, edges);
    const zeilen = r.csv ? r.csv.trim().split('\\n') : [];
    // Und einmal mit einem Komma im Namen — CSV muss es ueberleben.
    const q = N.buildNetboxCsv(
        [{ id: '1', host: 'sw,01' }, { id: '2', host: 'sw"02' }],
        [{ from: '1', to: '2', ports: { 1: 'a', 2: 'b' }, confirmed: true }]);
    console.log(JSON.stringify({
        kopf:    zeilen[0],
        anzahl:  r.geschrieben,
        ohnePorts: r.ohnePorts, unsicher: r.unsicher, ohneHost: r.ohneHost,
        erste:   zeilen[1],
        zweite:  zeilen[2],
        leer:    N.buildNetboxCsv(nodes, []).csv,
        quoting: q.csv ? q.csv.trim().split('\\n')[1] : null,
        formelAnzahl: (function() {
            const f = N.buildNetboxCsv(
                [{ id: '1', host: '=cmd|X!A0' }, { id: '2', host: 'sw-02' }],
                [{ from: '1', to: '2', ports: { 1: 'a', 2: 'b' }, confirmed: true }]);
            return f.geschrieben;
        })(),
        formelGezaehlt: (function() {
            const f = N.buildNetboxCsv(
                [{ id: '1', host: '@SUM(1)' }, { id: '2', host: 'sw-02' }],
                [{ from: '1', to: '2', ports: { 1: 'a', 2: 'b' }, confirmed: true }]);
            return f.gefaehrlich;
        })(),
        formelPort: (function() {
            const f = N.buildNetboxCsv(
                [{ id: '1', host: 'sw-01' }, { id: '2', host: 'sw-02' }],
                [{ from: '1', to: '2', ports: { 1: '+Gi1', 2: 'b' }, confirmed: true }]);
            return f.geschrieben;
        })(),
    }));
`);
if (netbox) {
    pruefe('die Spalten stehen in der Reihenfolge des Importformulars',
        netbox.kopf,
        'side_a_device,side_a_type,side_a_name,side_b_device,side_b_type,side_b_name,status,type,label,description');
    pruefe('zwei Kabel von fuenf Kanten',          netbox.anzahl, 2);
    // Jede Auslassung wird GEZAEHLT. Still weglassen hiesse, dass jemand die
    // Datei fuer vollstaendig haelt.
    pruefe('und jede Auslassung ist gezaehlt',
        [netbox.ohnePorts, netbox.unsicher, netbox.ohneHost], [1, 1, 1]);
    pruefe('beidseitig bestaetigt, mit Herkunft',
        netbox.erste,
        'sw-core-01,dcim.interface,Gi1/0/1,sw-acc-01,dcim.interface,Gi0/1,connected,,,"LLDP, both ends, confidence 100 (Network Topology)"');
    pruefe('einseitig, aber sicher genug — und als solches benannt',
        netbox.zweite.indexOf('one end, confidence 90') > 0, true);
    // 'type' bleibt leer: welches Kabel physisch steckt, steht in keiner
    // SNMP-Tabelle, und Raten gehoert nicht in eine Dokumentation.
    pruefe('der Kabeltyp wird nicht erfunden',
        netbox.erste.indexOf('connected,,,') > 0, true);
    pruefe('ohne Kabel keine Datei',               netbox.leer, null);
    // Eine CSV landet selten nur im Zielsystem — jemand sieht vorher in Excel
    // hinein. Ein Feld, das mit = beginnt, wird dort ausgewertet, und der
    // Name kann ueber "Host aus Geist anlegen" von einem fremden Geraet
    // stammen.
    pruefe('Formelzeichen am Namensanfang: Zeile faellt weg',
        [netbox.formelAnzahl, netbox.formelGezaehlt], [0, 1]);
    pruefe('auch am Portnamen',  netbox.formelPort, 0);
    pruefe('Komma und Anfuehrungszeichen im Namen ueberleben',
        netbox.quoting.indexOf('"sw,01",dcim.interface,a,"sw""02"') === 0, true);
}

// ── KPI: synthetische Kanten zaehlen nicht als gemessene Links ────────────
//
// Der Ghost-Edge war immer ausgeschlossen, die Internet-Wolke und die
// Buendel-Kante nicht — beide sind ebenso synthetisch (kein gemessener Link,
// kein Host am anderen Ende). Sie blaehten "Edges" und "LLDP links" auf. Der
// Review-Fix haengte isLLDP:false an die Buendel-Kante, aber der KPI leitet
// lldp aus (edges - manual) ab und liest isLLDP nie — der Fix griff hier nicht.
console.log('\n  KPI: synthetische Kanten zaehlen nicht\n');
const kpiZ = szenario('kpi-count', { lang: 'en_US' }, `
    const { collect } = await import(${JSON.stringify(MODULE('kpi.js'))});
    globalThis.window._ntLastData = {};   // keine lldp_quality -> 0 Ghosts
    // data(): ohne Schluessel das ganze Objekt (wie cytoscape) — edge-class
    // liest e.data() ganz, um die LLDP-Paare zu bilden; data(k) einen Wert.
    const mkEdge = (id, flags) => ({ id: () => id,
        data: (k) => (k === undefined ? (flags || {}) : (flags || {})[k]) });
    const cy = { edges: () => [
        mkEdge('e0', {}),                          // echter Link
        mkEdge('e1', {}),                          // echter Link
        mkEdge('ml_1', {}),                        // manueller Link
        mkEdge('eg', { _isGhostEdge: true }),      // Ghost
        mkEdge('ei', { _isInternetEdge: true }),   // Internet-Wolke
        mkEdge('eb', { _isBundleEdge: true }),     // Endgeraete-Buendel
    ] };
    const g = collect([], cy);
    console.log(JSON.stringify({ edges: g.edges, manual: g.manual, lldp: g.lldp }));
`);
if (kpiZ) {
    // 2 echte + 1 manuelle = 3 gezaehlte Kanten; die drei synthetischen nicht.
    pruefe('KPI: nur echte + manuelle Kanten',   kpiZ.edges,  3);
    pruefe('KPI: manuelle Kante erkannt',        kpiZ.manual, 1);
    // lldp = edges - manual = 2. Zaehlten Internet/Buendel mit, stuende hier 4.
    pruefe('KPI: LLDP-Links ohne synthetische',  kpiZ.lldp,   2);
}

// ── LLDP-Quality: fremde Nachbarnamen sind das Untrusteste ────────────────
//
// render-lldp-quality zeigt LLDP/CDP-Nachbarnamen fremder Geraete — die Daten,
// vor denen die Projektregel am deutlichsten warnt — und trug bisher KEINE
// Ausgabe-Pruefung (nur eslint-Suppressions). Ein Reporter-Label und ein
// unmatched Nachbarname, beide wie Markup, duerfen Text bleiben und kein
// Element erzeugen. Der Renderer baut synchron aus window._ntLastData.
console.log('\n  LLDP-Quality: ein Nachbarname wird kein Markup\n');
const lq = szenario('lldp-quality', { lang: 'en_US' }, `
    const { renderLldpQuality } = await import(${JSON.stringify(MODULE('render-lldp-quality.js'))});
    const dom = miniDom();
    globalThis.document = dom.document;
    const boeseLabel = '<img src=x onerror=alert(1)>';
    const boeseNachbar = '<svg onload=alert(2)>';
    globalThis.window._ntLastData = { lldp_quality: [
        { id: '1', label: boeseLabel, matched: 3, self: 0,
          unmatched: [{ raw: boeseNachbar, src: 'lldp' }], ambiguous: [] }
    ] };
    const wrap = dom.el('div');
    renderLldpQuality(wrap);
    // Dieser Renderer baut per innerHTML-Zeichenkette (_makeDiv). miniDom parst
    // die NICHT zu Elementen, also saehe querySelectorAll('img') hier nie etwas
    // — eine Leerpruefung. Stattdessen alle innerHTML-Strings einsammeln und
    // TEXTUELL pruefen: die escapte Form muss da sein, die rohe NICHT.
    const allHtml = (n) => (n.innerHTML || '') + (n.childNodes || []).map(allHtml).join('');
    const s = allHtml(wrap);
    console.log(JSON.stringify({
        labelRoh:    s.indexOf(boeseLabel) >= 0,
        nachbarRoh:  s.indexOf(boeseNachbar) >= 0,
        labelEsc:    s.indexOf('&lt;img src=x') >= 0,
        nachbarEsc:  s.indexOf('&lt;svg onload') >= 0,
        matched:     /<[^>]*>3</.test(s) || s.indexOf('>3<') >= 0,
    }));
`);
if (lq) {
    // Die rohe Markup-Form darf NIRGENDS im HTML stehen (sonst injizierbar) …
    pruefe('LLDP-Q: Reporter-Label nicht roh',    lq.labelRoh,   false);
    pruefe('LLDP-Q: Nachbarname nicht roh',       lq.nachbarRoh, false);
    // … und der Wert muss trotzdem — escaped — angekommen sein.
    pruefe('LLDP-Q: Reporter-Label escaped da',   lq.labelEsc,   true);
    pruefe('LLDP-Q: Nachbarname escaped da',      lq.nachbarEsc, true);
    pruefe('LLDP-Q: Matched-Zahl steht da',       lq.matched,    true);
}

// ── History: offene Probleme ueber eventid, nicht ueber Trigger-Namen ─────────
// Review #8: das Frontend schloss Probleme ueber open[name]. Zwei gleichnamige
// Trigger (oder mehrere Probleme desselben Triggers) ueberschrieben sich, eine
// Recovery loeschte das falsche Problem. Jetzt laeuft es ueber die eventid
// (PROBLEM: id, RECOVERY: pid = geschlossene Problem-eventid).
console.log('\n  History: Problem-Identitaet statt Trigger-Name\n');
const hist = szenario('history', { selected_groupids: [] }, `
    const { severitiesFromEvents } = await import(${JSON.stringify(MODULE('history-mode.js'))});
    // h1: zwei Trigger GLEICHEN Namens; der zweite (sev 3) wird behoben, der
    // erste (sev 5) bleibt offen. Ueber den Namen loeschte die Recovery beide.
    const a = { h1: [
        { ts: 100, val: 1, id: 'eA', sev: 5, name: 'Disk full' },
        { ts: 110, val: 1, id: 'eB', sev: 3, name: 'Disk full' },
        { ts: 120, val: 0, pid: 'eB' }
    ]};
    // h2: ein zum Range-Start offenes Problem (pre), das im Fenster recovert.
    const b = { h2: [
        { ts: 0,  val: 1, id: 'eP', sev: 4, name: 'X', pre: true },
        { ts: 50, val: 0, pid: 'eP' }
    ]};
    console.log(JSON.stringify({
        kollision: severitiesFromEvents(a, 130),
        preVor:    severitiesFromEvents(b, 20),
        preNach:   severitiesFromEvents(b, 80)
    }));
`);
if (hist) {
    pruefe('History: gleichnamiger Trigger ueberlebt fremde Recovery', hist.kollision, { h1: 5 });
    pruefe('History: Open-at-start aktiv vor Recovery',                hist.preVor,    { h2: 4 });
    pruefe('History: Open-at-start zu nach Recovery',                  hist.preNach,   {});
}

console.log('\n  Ring-/Loop-Erkennung\n');
const rings = szenario('rings', { lang: 'en_US' }, `
    const { analyseRings } = await import(${JSON.stringify(MODULE('rings.js'))});
    // Kabel = isLLDP:true. stp: 'fwd' (forwarding, STP-Daten da, nicht geblockt),
    // 'blk' (geblockt), oder weglassen (keine STP-Daten).
    const E = (id, s, t, stp) => ({ id, source: s, target: t, isLLDP: true,
        stpSrc: stp === 'blk' ? 2 : (stp === 'fwd' ? 5 : null), stpTgt: null,
        _isStpBlocked: stp === 'blk' });
    const tri  = analyseRings([E('a','A','B'), E('b','B','C'), E('c','C','A')]);
    const safe = analyseRings([E('a','A','B','blk'), E('b','B','C','fwd'), E('c','C','A','fwd')]);
    const loop = analyseRings([E('a','A','B','fwd'), E('b','B','C','fwd'), E('c','C','A','fwd')]);
    const tree = analyseRings([E('a','A','B'), E('b','B','C'), E('c','C','D')]);
    const two  = analyseRings([E('a','A','B'), E('b','B','C'), E('c','C','A'),
        E('d','D','E'), E('e','E','F'), E('f','F','D')]);
    const lag  = analyseRings([E('a','A','B'), E('b','A','B')]);   // LAG, kein Ring
    const eight = analyseRings([                                    // Achter, geteilter Knoten X
        E('a','X','B','blk'), E('b','B','C'), E('c','C','X'),
        E('d','X','E','fwd'), E('e','E','F','fwd'), E('f','F','X','fwd')]);
    const noncable = analyseRings([
        { id:'h', source:'A', target:'B', isLLDP:false },
        { id:'g', source:'B', target:'A', _isGhostEdge:true } ]);
    // Ring aus lauter forwarding-KANTEN, aber ein HOST blockt woanders (Port
    // ohne LLDP-Nachbar) -> sicher, kein Loop (MikroTik-Fall an echter HW).
    const hostBlk = analyseRings(
        [E('a','A','B','fwd'), E('b','B','C','fwd'), E('c','C','A','fwd')],
        [{id:'A',_stpBlock:true},{id:'B'},{id:'C'}]);
    // Dasselbe, aber NIEMAND blockt irgendwo -> echte Loop-Gefahr bleibt.
    const loopNodes = analyseRings(
        [E('a','A','B','fwd'), E('b','B','C','fwd'), E('c','C','A','fwd')],
        [{id:'A'},{id:'B'},{id:'C'}]);
    // Stufe 3a: ein Ring-Host hat instabiles STP (_stpChurn) -> "churn" (amber),
    // auch wenn er blockt (sicher). Keine Loop-Gefahr-Zaehlung.
    const churnRing = analyseRings(
        [E('a','A','B','fwd'), E('b','B','C','fwd'), E('c','C','A','fwd')],
        [{id:'A',_stpBlock:true,_stpChurn:true},{id:'B'},{id:'C'}]);
    // Churn in einem OFFENEN Ring (niemand blockt): open bleibt (Loop ist schlimmer).
    const churnOpen = analyseRings(
        [E('a','A','B','fwd'), E('b','B','C','fwd'), E('c','C','A','fwd')],
        [{id:'A',_stpChurn:true},{id:'B'},{id:'C'}]);
    // Stufe 3b: Broadcast-Storm an einem Ring-Host -> 'storm' (rot), ueberschreibt
    // ALLES (hier sogar einen sicher blockenden Ring -- der Loop laeuft trotzdem).
    const stormRing = analyseRings(
        [E('a','A','B','blk'), E('b','B','C','fwd'), E('c','C','A','fwd')],
        [{id:'A',_stpBlock:true,_bcastStorm:true},{id:'B'},{id:'C'}]);
    // Stufe 3c: MAC-Flap an einem Ring-Host -> 'flap' (rot), ueber open/churn/safe.
    const flapRing = analyseRings(
        [E('a','A','B','fwd'), E('b','B','C','fwd'), E('c','C','A','fwd')],
        [{id:'A',_macFlap:true},{id:'B'},{id:'C'}]);
    // Storm schlaegt Flap (aktive Flut ist akuter).
    const stormBeatsFlap = analyseRings(
        [E('a','A','B','fwd'), E('b','B','C','fwd'), E('c','C','A','fwd')],
        [{id:'A',_macFlap:true,_bcastStorm:true},{id:'B'},{id:'C'}]);
    console.log(JSON.stringify({
        triRings: tri.totalRings, triRisk: tri.loopRisk, triStatus: tri.edgeStatus.a,
        safeStatus: safe.edgeStatus.a, safeRisk: safe.loopRisk,
        loopRisk: loop.loopRisk, loopStatus: loop.edgeStatus.a,
        treeRings: tree.totalRings,
        twoRings: two.totalRings, twoComps: two.components.length,
        lagRings: lag.totalRings,
        eightRings: eight.totalRings, eightComps: eight.components.length, eightRisk: eight.loopRisk,
        noncable: noncable.totalRings,
        hostBlkStatus: hostBlk.edgeStatus.a, hostBlkRisk: hostBlk.loopRisk,
        loopNodesRisk: loopNodes.loopRisk,
        churnStatus: churnRing.edgeStatus.a, churnRisk: churnRing.loopRisk,
        churnOpenStatus: churnOpen.edgeStatus.a,
        stormStatus: stormRing.edgeStatus.a,
        flapStatus: flapRing.edgeStatus.a,
        stormBeatsFlap: stormBeatsFlap.edgeStatus.a
    }));
`);
if (rings) {
    pruefe('Ring: Dreieck = 1 redundanter Ring',          rings.triRings, 1);
    pruefe('Ring: ohne STP-Daten kein Alarm',             rings.triRisk, 0);
    pruefe('Ring: ohne STP-Daten Status unknown',         rings.triStatus, 'unknown');
    pruefe('Ring: ein geblockter Zweig = sicher',         rings.safeStatus, 'safe');
    pruefe('Ring: sicher ist keine Loop-Gefahr',          rings.safeRisk, 0);
    pruefe('Ring: alles forwarding = Loop-Gefahr',        rings.loopRisk, 1);
    pruefe('Ring: Loop-Status open',                      rings.loopStatus, 'open');
    pruefe('Ring: Baum hat 0 Ringe',                      rings.treeRings, 0);
    pruefe('Ring: zwei getrennte Dreiecke = 2 Ringe',     rings.twoRings, 2);
    pruefe('Ring: zwei getrennte Cluster',                rings.twoComps, 2);
    pruefe('Ring: LAG (parallel) ist KEIN Ring',          rings.lagRings, 0);
    pruefe('Ring: Achter = 2 Ringe',                      rings.eightRings, 2);
    pruefe('Ring: Achter = 1 Cluster',                    rings.eightComps, 1);
    pruefe('Ring: Achter mit Block = sicher (unterwarnt)', rings.eightRisk, 0);
    pruefe('Ring: Nicht-Kabel ignoriert',                 rings.noncable, 0);
    pruefe('Ring: Host blockt woanders -> sicher',        rings.hostBlkStatus, 'safe');
    pruefe('Ring: Host blockt woanders -> keine Loop-Gefahr', rings.hostBlkRisk, 0);
    pruefe('Ring: niemand blockt -> echte Loop-Gefahr',   rings.loopNodesRisk, 1);
    pruefe('Ring: Host-STP flappt -> churn',              rings.churnStatus, 'churn');
    pruefe('Ring: churn ist keine Loop-Gefahr',           rings.churnRisk, 0);
    pruefe('Ring: churn im offenen Ring bleibt open',     rings.churnOpenStatus, 'open');
    pruefe('Ring: Broadcast-Storm ueberschreibt alles',   rings.stormStatus, 'storm');
    pruefe('Ring: MAC-Flap -> flap (ueber open)',         rings.flapStatus, 'flap');
    pruefe('Ring: Storm schlaegt Flap',                   rings.stormBeatsFlap, 'storm');
}

// ── SPOF-/Redundanz-Analyse (articulation points + bridges) ────────────────
const spof = szenario('spof', { lang: 'en_US' }, `
    const { analyseSpof } = await import(${JSON.stringify(MODULE('spof.js'))});
    const E = (id, s, t) => ({ id, source: s, target: t, isLLDP: true });
    // Dreieck: voll 2-fach verbunden -> keine Engstelle.
    const tri  = analyseSpof([E('a','A','B'), E('b','B','C'), E('c','C','A')]);
    // Pfad A-B-C-D: B schneidet 2 ab (Articulation), Bruecke B-C (kleinere Seite 2).
    const path = analyseSpof([E('a','A','B'), E('b','B','C'), E('c','C','D')]);
    // Stern U-S + 3 Blaetter: S ist Engstelle (3 abgeschnitten), KEINE Bruecke>=2.
    const star = analyseSpof([E('u','U','S'), E('1','S','L1'), E('2','S','L2'), E('3','S','L3')]);
    // Zwei Dreiecke ueber eine Bruecke C-D: C und D Engstellen, Bruecke C-D (3|3).
    const twoR = analyseSpof([E('a','A','B'), E('b','B','C'), E('c','C','A'),
        E('x','D','E'), E('y','E','F'), E('z','F','D'), E('br','C','D')]);
    // LAG (parallele Kabel) ist KEINE Bruecke.
    const lag  = analyseSpof([E('a','A','B'), E('b','A','B')]);
    // Blatt-Sackgasse A-B + B-Blatt: strandet nur 1 -> nichts markiert (Rauschen aus).
    const leaf = analyseSpof([E('a','A','B'), E('l','B','L')]);
    // Nicht-Kabel (isLLDP:false / Ghost) wird ignoriert.
    const nonc = analyseSpof([{ id:'h', source:'A', target:'B', isLLDP:false }]);
    console.log(JSON.stringify({
        triN: tri.spofNodes, triE: tri.spofEdges,
        pathN: path.spofNodes, pathE: path.spofEdges, pathB: path.nodeStatus.B, pathBridge: path.edgeStatus.b,
        starN: star.spofNodes, starE: star.spofEdges, starS: star.nodeStatus.S,
        twoN: twoR.spofNodes, twoE: twoR.spofEdges, twoBr: twoR.edgeStatus.br,
        lagN: lag.spofNodes, lagE: lag.spofEdges,
        leafN: leaf.spofNodes, leafE: leaf.spofEdges,
        noncN: nonc.spofNodes
    }));
`);
if (spof) {
    pruefe('SPOF: Dreieck hat keine Engstelle (Knoten)',   spof.triN, 0);
    pruefe('SPOF: Dreieck hat keine Bruecke',              spof.triE, 0);
    pruefe('SPOF: Pfad hat 1 Articulation Point (B)',      spof.pathN, 1);
    pruefe('SPOF: Pfad B schneidet 2 Hosts ab',            spof.pathB, 2);
    pruefe('SPOF: Pfad hat 1 Bruecke (B-C)',               spof.pathE, 1);
    pruefe('SPOF: Pfad-Bruecke strandet 2',                spof.pathBridge, 2);
    pruefe('SPOF: Stern-Zentrum ist Engstelle',            spof.starN, 1);
    pruefe('SPOF: Stern-Zentrum schneidet 3 ab',           spof.starS, 3);
    pruefe('SPOF: Stern hat keine Bruecke>=2',             spof.starE, 0);
    pruefe('SPOF: zwei Ringe = 2 Engstellen',              spof.twoN, 2);
    pruefe('SPOF: zwei Ringe = 1 Bruecke',                 spof.twoE, 1);
    pruefe('SPOF: Ring-Bruecke strandet 3',                spof.twoBr, 3);
    pruefe('SPOF: LAG ist keine Bruecke',                  spof.lagE, 0);
    pruefe('SPOF: LAG hat keine Engstelle',                spof.lagN, 0);
    pruefe('SPOF: Blatt-Sackgasse nicht markiert (Knoten)', spof.leafN, 0);
    pruefe('SPOF: Blatt-Sackgasse nicht markiert (Kante)',  spof.leafE, 0);
    pruefe('SPOF: Nicht-Kabel ignoriert',                 spof.noncN, 0);
}

// ── Stoerungskarte: eine Stoerung isolieren (Ursache + Opfer + Uplink-Pfad) ─
const incident = szenario('incident', { lang: 'en_US' }, `
    const { incidentView } = await import(${JSON.stringify(MODULE('incident-mode.js'))});
    const E = (id, s, t) => ({ id, source: s, target: t });
    // R(root) - A(FW,down) - B,C(down); zusaetzlich R - D(gesund).
    const edges = [E('ra','R','A'), E('ab','A','B'), E('ac','A','C'), E('rd','R','D')];
    const down  = ['A','B','C'];
    const roots = ['R'];
    // Klick auf ein OPFER (B): Ursache A, Opfer B+C, Uplink A->R.
    const vB = incidentView(edges, down, roots, 'B');
    // Klick auf die URSACHE (A) selbst: dieselbe Stoerung.
    const vA = incidentView(edges, down, roots, 'A');
    // Klick auf einen GESUNDEN Host (D): keine Stoerung.
    const vD = incidentView(edges, down, roots, 'D');
    // Uplink-Pfad DURCH einen lebenden Switch: R - U(gesund) - A(down) - B(down).
    const chain = incidentView(
        [E('ru','R','U'), E('ua','U','A'), E('ab','A','B')], ['A','B'], ['R'], 'B');
    console.log(JSON.stringify({
        vB_found: vB.found, vB_cause: vB.cause, vB_victims: vB.victims.slice().sort(),
        vB_uplink: vB.uplinkNodes, vB_keepD: !!vB.keep['D'], vB_keepR: !!vB.keep['R'],
        vA_cause: vA.cause, vA_victimsN: vA.victims.length,
        vD_found: vD.found,
        chain_cause: chain.cause, chain_victimsN: chain.victims.length, chain_uplink: chain.uplinkNodes
    }));
`);
if (incident) {
    pruefe('Incident: Klick auf Opfer findet eine Stoerung', incident.vB_found, true);
    pruefe('Incident: Ursache ist der Frontier-Host A',      incident.vB_cause, 'A');
    pruefe('Incident: Opfer sind B und C',                   incident.vB_victims, ['B', 'C']);
    pruefe('Incident: Uplink-Pfad Ursache->Wurzel',          incident.vB_uplink, ['A', 'R']);
    pruefe('Incident: gesunder Zweig NICHT im Keep (D)',     incident.vB_keepD, false);
    pruefe('Incident: Wurzel bleibt im Keep (R)',            incident.vB_keepR, true);
    pruefe('Incident: Klick auf Ursache == selbe Stoerung',  incident.vA_cause, 'A');
    pruefe('Incident: Ursache-Klick zaehlt 2 Opfer',         incident.vA_victimsN, 2);
    pruefe('Incident: gesunder Host hat keine Stoerung',     incident.vD_found, false);
    pruefe('Incident: Uplink laeuft durch lebenden Switch U', incident.chain_uplink, ['A', 'U', 'R']);
    pruefe('Incident: Kette zaehlt 1 Opfer',                 incident.chain_victimsN, 1);
}

// ── Ausfallvergleich: rueckwaerts die beste Einzel-Ausfall-Erklaerung ──────
const fc = szenario('failure-compare', { lang: 'en_US' }, `
    const { compareFailures } = await import(${JSON.stringify(MODULE('failure-compare.js'))});
    const E = (id, s, t) => ({ id, source: s, target: t });

    // A) Topologie kodiert die Aufspaltung: der VLAN-/Uplink-Zweig GA traegt
    // genau die 8 down-Hosts, GB die 4 lebenden. Ein Kabelschnitt S–GA (oder
    // der Knoten GA) erklaert exakt die 8 — der Switch-Total (S) traefe auch
    // die 4 lebenden mit (Gegenbeleg).
    const eA = [E('rs','R','S'), E('ea','S','GA'), E('eb','S','GB')];
    for (var i=1;i<=8;i++) eA.push(E('ha'+i,'GA','h'+i));
    for (var j=1;j<=4;j++) eA.push(E('ub'+j,'GB','u'+j));
    const downA = ['GA','h1','h2','h3','h4','h5','h6','h7','h8'];
    const rA = compareFailures(eA, downA, ['R'], {});
    const sCand = rA.ranked.filter(function(c){ return c.kind==='node' && c.id==='S'; })[0] || null;

    // B) Topologie kodiert die Aufspaltung NICHT: alle 12 haengen direkt an S,
    // S einfach angebunden. Kein Kabelschnitt erklaert die 8 — der beste
    // Kandidat ist der Switch-Total, der aber die 4 lebenden (und S selbst)
    // ueber-trifft. Diese Ueber-Treffer sind die ehrliche Luecke.
    const eB = [E('rs','R','S')];
    for (var k=1;k<=8;k++) eB.push(E('dh'+k,'S','h'+k));
    for (var m=1;m<=4;m++) eB.push(E('du'+m,'S','u'+m));
    const downB = ['h1','h2','h3','h4','h5','h6','h7','h8'];
    const rB = compareFailures(eB, downB, ['R'], {});

    // C) Zwei konkurrierende Erklaerungen, die sich UNTERSCHEIDEN: h1 nur ueber
    // A, h3 nur ueber B, h2 zweifach angebunden. down={h1,h3}. Kein Einzel-
    // ausfall erklaert beide -> top-2 zeigen verschiedene Mengen, distinguish
    // weist auf die trennende Messung.
    const eC = [E('ra','R','A'), E('rb','R','B'), E('ah1','A','h1'),
                E('ah2','A','h2'), E('bh2','B','h2'), E('bh3','B','h3')];
    const rC = compareFailures(eC, ['h1','h3'], ['R'], {});

    // D) Kein beobachteter Ausfall -> nichts zu erklaeren.
    const rD = compareFailures(eA, [], ['R'], {});

    console.log(JSON.stringify({
        A_found: rA.found, A_bestScore: rA.best.score,
        A_bestMatched: rA.best.matched.length, A_bestExtra: rA.best.extra.length,
        A_bestMissing: rA.best.missing.length,
        A_sExtra: sCand ? sCand.extra.length : -1,
        A_distinguish: rA.distinguish.length,
        B_bestMatched: rB.best.matched.length, B_bestExtra: rB.best.extra.length,
        B_bestMissing: rB.best.missing.length, B_bestKind: rB.best.kind,
        C_found: rC.found, C_bestMatched: rC.best.matched.length,
        C_bestMissing: rC.best.missing.length, C_rankedN: rC.ranked.length,
        C_distHasH1: rC.distinguish.indexOf('h1') >= 0,
        C_distHasH3: rC.distinguish.indexOf('h3') >= 0,
        D_found: rD.found
    }));
`);
if (fc) {
    pruefe('FC: A findet eine Erklaerung',              fc.A_found, true);
    pruefe('FC: A beste Erklaerung ist perfekt',        fc.A_bestScore, 1);
    pruefe('FC: A erklaert genau die 9 (GA+8 Hosts)',   fc.A_bestMatched, 9);
    pruefe('FC: A bester Kandidat ohne Ueber-Treffer',  fc.A_bestExtra, 0);
    pruefe('FC: A bester Kandidat ohne Luecke',         fc.A_bestMissing, 0);
    pruefe('FC: A Switch-Total ueber-trifft (Gegenbeleg)', fc.A_sExtra, 6);
    pruefe('FC: A zwei deckungsgleiche Erklaerungen -> kein Pruefpunkt', fc.A_distinguish, 0);
    pruefe('FC: B erklaert die 8 beobachteten',         fc.B_bestMatched, 8);
    pruefe('FC: B ueber-trifft um 5 (S + 4 lebende)',   fc.B_bestExtra, 5);
    pruefe('FC: B ohne unerklaerte Luecke',             fc.B_bestMissing, 0);
    pruefe('FC: B bester Kandidat ist ein Knoten',      fc.B_bestKind, 'node');
    pruefe('FC: C findet (teilweise) Erklaerungen',     fc.C_found, true);
    pruefe('FC: C beste erklaert nur 1 von 2',          fc.C_bestMatched, 1);
    pruefe('FC: C beste laesst 1 offen',                fc.C_bestMissing, 1);
    pruefe('FC: C hat mindestens zwei Kandidaten',      fc.C_rankedN >= 2, true);
    pruefe('FC: C Pruefpunkt umfasst h1',               fc.C_distHasH1, true);
    pruefe('FC: C Pruefpunkt umfasst h3',               fc.C_distHasH3, true);
    pruefe('FC: D ohne Ausfall -> nichts zu erklaeren', fc.D_found, false);
}

// ── Proxy-Perspektive: Mess-Richtung + blinde Flecken ─────────────────────
const pv = szenario('proxy-view', { lang: 'en_US' }, `
    const { analyseVantage } = await import(${JSON.stringify(MODULE('proxy-view.js'))});
    var nodes = [
        { id:'h1', proxy_name:'pA', proxy_online:true },
        { id:'h2', proxy_name:'pB', proxy_online:false },
        { id:'h3', proxy_name:'pB', proxy_online:false },
        { id:'h4', proxy_group_name:'gX', proxy_group_online:false },
        { id:'h5' }                                   // direkt am Server
    ];
    var r = analyseVantage(nodes);
    // Mischfall: eine Richtung mit einem online- UND einem offline-Host -> blind.
    var mix = analyseVantage([
        { id:'a', proxy_name:'pM', proxy_online:true },
        { id:'b', proxy_name:'pM', proxy_online:false }
    ]);
    console.log(JSON.stringify({
        pAonline: r.vantages['proxy:pA'].online,
        pBonline: r.vantages['proxy:pB'].online,
        pBhosts: r.vantages['proxy:pB'].hosts.slice().sort(),
        serverKind: r.vantages['server'].kind,
        serverBlind: r.vantages['server'].online === false,
        blindHostsN: r.blindHosts.length,
        blindHasH2: r.blindHosts.indexOf('h2') >= 0,
        blindHasH4: r.blindHosts.indexOf('h4') >= 0,
        blindHasH1: r.blindHosts.indexOf('h1') >= 0,
        blindVantagesN: r.blindVantages.length,
        orderFirst: r.order[0],
        orderLast: r.order[r.order.length - 1],
        mixOnline: mix.vantages['proxy:pM'].online
    }));
`);
if (pv) {
    pruefe('PV: Online-Proxy ist online',            pv.pAonline, true);
    pruefe('PV: Offline-Proxy ist offline',          pv.pBonline, false);
    pruefe('PV: Offline-Proxy traegt beide Hosts',   pv.pBhosts, ['h2', 'h3']);
    pruefe('PV: Host ohne Proxy ist Server-Sicht',   pv.serverKind, 'server');
    pruefe('PV: Server-Sicht ist kein blinder Fleck', pv.serverBlind, false);
    pruefe('PV: drei Hosts im blinden Fleck',        pv.blindHostsN, 3);
    pruefe('PV: blind enthaelt h2 (Offline-Proxy)',  pv.blindHasH2, true);
    pruefe('PV: blind enthaelt h4 (Offline-Gruppe)', pv.blindHasH4, true);
    pruefe('PV: blind enthaelt NICHT h1 (online)',   pv.blindHasH1, false);
    pruefe('PV: zwei Richtungen offline',            pv.blindVantagesN, 2);
    pruefe('PV: groesste Richtung zuerst (pB, 2)',   pv.orderFirst, 'proxy:pB');
    pruefe('PV: Server-Sicht zuletzt',               pv.orderLast, 'server');
    pruefe('PV: eine offline-Meldung macht Richtung blind', pv.mixOnline, false);
}

// ── Proxy-Erholung: Frische-Split je Online-Richtung ──────────────────────
const pvr = szenario('proxy-recovery', { lang: 'en_US' }, `
    const { analyseVantage } = await import(${JSON.stringify(MODULE('proxy-view.js'))});
    var NOW = 1000000, STALE = 300;
    // Proxy pR online: 2 Hosts frisch (junges last_seen), 1 wartet (stale).
    // Proxy pOff ist offline (blind) -> darf NICHT als "recovering" zaehlen.
    var nodes = [
        { id:'f1', proxy_name:'pR',   proxy_online:true,  last_seen: NOW - 60  },
        { id:'f2', proxy_name:'pR',   proxy_online:true,  last_seen: NOW - 120 },
        { id:'w1', proxy_name:'pR',   proxy_online:true,  last_seen: NOW - 900 },
        { id:'o1', proxy_name:'pOff', proxy_online:false, last_seen: NOW - 900 }
    ];
    var r = analyseVantage(nodes, NOW, STALE);
    var v = r.vantages['proxy:pR'];
    // Rueckwaerts: der bestehende Aufruf ohne last_seen/nowSec bleibt bei 0.
    var legacy = analyseVantage([{ id:'a', proxy_name:'pA', proxy_online:true }]);
    console.log(JSON.stringify({
        fresh: v.fresh, waiting: v.waiting,
        recovering: r.recovering,
        offlineNotRecovering: r.recovering.indexOf('proxy:pOff') < 0,
        legacyZero: legacy.vantages['proxy:pA'].fresh === 0
                 && legacy.vantages['proxy:pA'].waiting === 0
                 && legacy.recovering.length === 0
    }));
`);
if (pvr) {
    pruefe('PVR: zwei Hosts frisch hinter Online-Proxy',      pvr.fresh, 2);
    pruefe('PVR: ein Host wartet (stale)',                    pvr.waiting, 1);
    pruefe('PVR: Online-Proxy mit Wartendem ist recovering',  pvr.recovering, ['proxy:pR']);
    pruefe('PVR: Offline-Proxy zaehlt nicht als recovering',  pvr.offlineNotRecovering, true);
    pruefe('PVR: ohne last_seen bleibt alles 0 (kompatibel)', pvr.legacyZero, true);
}

// ── Fokus-Filter: N Hops um einen Host (deckt die edgeEnds-Umstellung ab) ──
const foc = szenario('focus-filter', { lang: 'en_US' }, `
    const F = await import(${JSON.stringify(MODULE('focus-mode.js'))});
    F.setFocusRenderCallback(function(){});
    var nodes = ['A','B','C','D','E'].map(function(id){ return { id: id }; });
    // Pfad A-B-C-D-E, Kanten in {from,to}-Form (Backend).
    var edges = [
        { from:'A', to:'B' }, { from:'B', to:'C' }, { from:'C', to:'D' }, { from:'D', to:'E' }
    ];
    F.setFocus('C', 1);
    var r1 = F.filterToFocus(nodes, edges);        // 1 Hop um C -> B,C,D
    F.setFocus('C', 2);
    var r2 = F.filterToFocus(nodes, edges);        // 2 Hops -> alle 5
    // Dieselbe Topologie in {source,target}-Form (Cytoscape) -> edgeEnds muss
    // beide Schreibweisen gleich behandeln.
    F.setFocus('C', 1);
    var r3 = F.filterToFocus(
        [{id:'B'},{id:'C'},{id:'D'}],
        [{ source:'B', target:'C' }, { source:'C', target:'D' }]);
    console.log(JSON.stringify({
        r1found: r1.found, r1shown: r1.shown,
        r1ids: r1.nodes.map(function(n){ return n.id; }).sort(),
        r2shown: r2.shown,
        r3shown: r3.shown
    }));
`);
if (foc) {
    pruefe('Focus: 1 Hop um C zeigt 3 Knoten',        foc.r1shown, 3);
    pruefe('Focus: 1 Hop um C = B,C,D',               foc.r1ids, ['B', 'C', 'D']);
    pruefe('Focus: 2 Hops zeigen alle 5',             foc.r2shown, 5);
    pruefe('Focus: {source,target}-Form gleich (3)',  foc.r3shown, 3);
}

// ── Node-Resilience-Ampel (SPOF + Ring + Uplink + Stack je Knoten) ─────────
const resil = szenario('resilience', { lang: 'en_US' }, `
    const { analyseResilience } = await import(${JSON.stringify(MODULE('resilience.js'))});
    const E = (id, s, t) => ({ id, source: s, target: t, isLLDP: true });
    const N = (id, m) => m ? ({ id, stack: { members: m, failed: null } }) : ({ id });
    // Dreieck: alle auf Ring -> good.
    const tri  = analyseResilience([E('a','A','B'), E('b','B','C'), E('c','C','A')], []);
    // Pfad A-B-C-D: B choke (SPOF), C Durchgangsknoten ohne Ring -> single, A/D single.
    const path = analyseResilience([E('a','A','B'), E('b','B','C'), E('c','C','D')], []);
    // Stern: Zentrum choke, Blaetter single.
    const star = analyseResilience([E('u','U','S'), E('1','S','L1'), E('2','S','L2'), E('3','S','L3')], []);
    // Diamant: alle auf einem Zyklus -> good.
    const dia  = analyseResilience([E('a','A','B'), E('b','A','C'), E('c','B','D'), E('d','C','D')], []);
    // Stack single-homed: B ist Stack x2, aber nur 1 Uplink -> bleibt single, why.stack=2.
    const stk  = analyseResilience([E('a','A','B')], [N('B', 2), N('A')]);
    console.log(JSON.stringify({
        triGood: tri.counts.good, triFragile: tri.counts.fragile,
        pathB: path.tiers.B, pathC: path.tiers.C, pathChoke: path.counts.choke, pathSingle: path.counts.single,
        starS: star.tiers.S, starSingle: star.counts.single, starGood: star.counts.good,
        diaGood: dia.counts.good,
        stkB: stk.tiers.B, stkStack: stk.why.B.stack
    }));
`);
if (resil) {
    pruefe('Resilience: Dreieck alle good',               resil.triGood, 3);
    pruefe('Resilience: Dreieck nichts fragil',           resil.triFragile, 0);
    pruefe('Resilience: Pfad B ist Engpass',              resil.pathB, 'choke');
    pruefe('Resilience: Pfad C (Durchgang, kein Ring) single', resil.pathC, 'single');
    pruefe('Resilience: Pfad 1 Engpass',                  resil.pathChoke, 1);
    pruefe('Resilience: Pfad 3 single',                   resil.pathSingle, 3);
    pruefe('Resilience: Stern-Zentrum Engpass',           resil.starS, 'choke');
    pruefe('Resilience: Stern 4 single',                  resil.starSingle, 4);
    pruefe('Resilience: Stern 0 good',                    resil.starGood, 0);
    pruefe('Resilience: Diamant alle good',               resil.diaGood, 4);
    pruefe('Resilience: Stack-single bleibt single',      resil.stkB, 'single');
    pruefe('Resilience: Stack als Zusatz vermerkt',       resil.stkStack, 2);
}

// ── Hardware-Gesundheits-Glyph (ENTITY-SENSOR-MIB) ─────────────────────────
// Die Glyph-ENTSCHEIDUNG ist der Punkt: nur warn(1)/crit(2) zeichnen ein
// Warn-Dreieck (amber bzw. rot), ok(0) und unknown(-1) zeichnen NICHTS — ein
// als unbekannt gemeldeter Sensor ist keine Aussage ueber Gesundheit. Geprueft
// an der erzeugten SVG (die Fuellfarben sind ASCII, der Base64-Decode reicht).
const hwg = szenario('hw-glyph', { lang: 'en_US' }, `
    const { makeNodeImage } = await import(${JSON.stringify(MODULE('icons.js'))});
    const mk = (state) => ({ id: 'n' + state, type: 'switch', severity: 0,
        hw: { state: state, sensors: [{ name: 's', type: 8, value: 50, unit: 'C', oper: 1, state: state }] } });
    const dec = (d) => atob(makeNodeImage(d).split(',')[1]);
    const ok = dec(mk(0)), warn = dec(mk(1)), crit = dec(mk(2)), unk = dec(mk(-1));
    // r="1.3" ist der weisse Punkt des HW-"!" — einziger Marker, der NUR das
    // HW-Dreieck zeichnet (amber #f59e0b ist auch eine Quadrantenfarbe und taugt
    // nicht als Anwesenheits-Test; rot #ef4444 kommt sonst nicht vor).
    console.log(JSON.stringify({
        warnDraws:  /r="1\\.3"/.test(warn),
        warnNotRed: !/#ef4444/.test(warn),
        critRed:    /#ef4444/.test(crit),
        okNone:     !/r="1\\.3"/.test(ok),
        unkNone:    !/r="1\\.3"/.test(unk)
    }));
`);
if (hwg) {
    pruefe('HW-Glyph: warn zeichnet ein Dreieck',     hwg.warnDraws, true);
    pruefe('HW-Glyph: warn ist amber, nicht rot',     hwg.warnNotRed, true);
    pruefe('HW-Glyph: crit zeichnet rotes Dreieck',   hwg.critRed, true);
    pruefe('HW-Glyph: ok zeichnet kein Dreieck',      hwg.okNone, true);
    pruefe('HW-Glyph: unknown zeichnet kein Dreieck', hwg.unkNone, true);
}

// ── Layout-Import: ueberlagern statt ersetzen ──────────────────────────────
// Die reinen Merge-Helfer und die Datei-Pruefung — der Teil, an dem der alte
// Import scheiterte (Teildatei loeschte Bestand). Hier ohne Browser pruefbar.
console.log('\n  Layout-Import: Merge loescht nie Bestand\n');
const li = szenario('layout-import', { lang: 'en_US', is_super_admin: false }, `
    const { overlayPositions, unionLinks } = await import(${JSON.stringify(MODULE('storage.js'))});
    const { sanitizeLayout } = await import(${JSON.stringify(MODULE('layout-file.js'))});

    // Overlay: importierte Knoten gewinnen, uebrige bleiben.
    const ov = overlayPositions({ a: {x:1,y:1}, b: {x:2,y:2} }, { b: {x:9,y:9}, c: {x:3,y:3} });

    // Union: Paar ungerichtet dedupliziert (existing gewinnt), neues kommt dazu.
    const un = unionLinks([{s:'1',t:'2'}], [{s:'2',t:'1'}, {s:'3',t:'4'}], 10);
    // Cap greift.
    const cap = unionLinks([{s:'1',t:'2'},{s:'3',t:'4'}], [{s:'5',t:'6'},{s:'7',t:'8'}], 3);

    // Teildatei: nur Positionen -> data traegt NUR positions, nicht links/pinned/notes.
    const teil = sanitizeLayout({ format:'network-topology-layout', version:1,
        data:{ positions:{ '10':{x:5,y:6} } } }).data;
    // Minimaldatei ohne data -> nur posGrp, kein Abschnitt (nichts zu loeschen).
    const minimal = sanitizeLayout({ format:'network-topology-layout', version:1 }).data;

    // Falsches Format -> wirft.
    let wirftFormat = false;
    try { sanitizeLayout({ format:'fremd', version:1 }); } catch (e) { wirftFormat = true; }

    console.log(JSON.stringify({
        ovKeep:   ov.a && ov.a.x === 1 && ov.c && ov.c.x === 3,
        ovWin:    ov.b.x === 9,
        unLen:    un.length,
        unDedup:  un.filter(l => (l.s==='1'&&l.t==='2')||(l.s==='2'&&l.t==='1')).length,
        capLen:   cap.length,
        teilHasPos:   Object.prototype.hasOwnProperty.call(teil, 'positions'),
        teilNoLinks:  Object.prototype.hasOwnProperty.call(teil, 'links'),
        teilNoPinned: Object.prototype.hasOwnProperty.call(teil, 'pinned'),
        minimalNoPos: Object.prototype.hasOwnProperty.call(minimal, 'positions'),
        wirftFormat
    }));
`);
// ── Plan-Modus: Pixel<->LatLng-Geometrie + Positions-Speicher ──────────────
console.log('\n  Plan-Modus: Geometrie und Positions-Speicher\n');
const plan = szenario('plan', { lang: 'en_US', is_super_admin: false }, `
    const G = await import(${JSON.stringify(MODULE('render-plan.js'))});
    const S = await import(${JSON.stringify(MODULE('storage.js'))});

    // CRS.Simple: lat waechst nach OBEN, Bild in Bounds [[0,0],[h,w]]. Ein
    // Pixel (x,y) von oben links liegt bei lat=h-y, lng=x — und zurueck.
    const ll   = G.planLatLngFromPixel({ x: 123, y: 456 }, 800);
    const back = G.planPixelFromLatLng(ll, 800);
    const geomOk = (ll.lat === 344 && ll.lng === 123 && back.x === 123 && back.y === 456);

    // Plan-Positionen landen unter EIGENEM viewKey ("_plan"), nie bei den
    // Technik-Positionen — sonst wuerden sich beide Anordnungen ueberschreiben.
    S.savePlanPositions({ '10084': { x: 100, y: 50 }, '10085': { x: 200, y: 75 } });
    const planPos = S.loadPlanPositions();
    const techPos = S.loadPositions();
    const planHasBoth = !!(planPos['10084'] && planPos['10085']
        && planPos['10084'].x === 100 && planPos['10085'].y === 75);
    const techEmpty = Object.keys(techPos).length === 0;

    console.log(JSON.stringify({ geomOk, planHasBoth, techEmpty }));
`);

// ── Link Quality Score ─────────────────────────────────────────────────────
console.log('\n  Link Quality Score\n');
const lqs = szenario('link-quality', { lang: 'en_US' }, `
    const { linkQualityScore } = await import(${JSON.stringify(MODULE('link-quality.js'))});
    const base = { capBps: 1e9, trafficIn: 1e6, trafficOut: 1e6, perLink: true, portErr: 0, portDrop: 0,
                   portDown: false, portSrcUptime: 100000, portTgtUptime: 100000 };
    function mk(ov) { return Object.assign({}, base, ov); }
    const healthy = linkQualityScore(mk({}));
    const errored = linkQualityScore(mk({ portErr: 2 }));            // 2/s -> voller Error-Abzug 25
    const down    = linkQualityScore(mk({ portDown: true }));        // 65 -> 35 Crit
    const flap    = linkQualityScore(mk({ portSrcUptime: 300 }));    // 5min -> Flap-Abzug
    const util    = linkQualityScore(mk({ trafficIn: 1e9, trafficOut: 1e9 })); // 100% -> Util-Abzug
    const ghost   = linkQualityScore({ _isGhostEdge: true });
    const nodata  = linkQualityScore(null);
    console.log(JSON.stringify({
        healthyScore: healthy.score, healthyGreen: healthy.color === '#16a34a',
        erroredScore: errored.score, erroredTop: errored.parts[0].key,
        downScore: down.score, downCrit: down.color === '#dc2626', downTop: down.parts[0].key,
        flapHasFlap: flap.parts.some(function(p){return p.key==='flap';}), flapBelow100: flap.score < 100,
        utilHasUtil: util.parts.some(function(p){return p.key==='util';}),
        ghostNull: ghost === null, nodataNull: nodata === null
    }));
`);

// ── Faceplate: PoE-Klasse (Tooltip) + Switch-Budget (Fusszeile) ────────────
console.log('\n  Faceplate: PoE-Klasse und Switch-Budget\n');
const fp = szenario('faceplate-poe', { lang: 'en_US' }, `
    const dom = miniDom();
    globalThis.document = dom.document;
    const { buildFaceplateSvg } = await import(${JSON.stringify(MODULE('faceplate-svg.js'))});
    // Port 1: Klasse-Rohwert 5 (class4), liefert Strom. Port 2: Rohwert 3
    // (class2), liefert NICHT. Port 3: Rohwert 2 (class1), Liefer-Zustand
    // UNBEKANNT (poe:null, kein Detection-Item) — darf weder "delivering" noch
    // "not delivering" behaupten. Budget 37/195 W.
    const wrap = buildFaceplateSvg({
        host: 'sw', layout: '3+0', copper: 3, sfp: 0, extra: 0,
        poe_budget: { used: 37, nominal: 195 },
        ports: [
            { n: 1, kind: 'rj45', oper: 1, admin: 1, problem: -1, poe: true,  poe_class: 5, speed: 1e9 },
            { n: 2, kind: 'rj45', oper: 1, admin: 1, problem: -1, poe: false, poe_class: 3, speed: 1e9 },
            { n: 3, kind: 'rj45', oper: 1, admin: 1, problem: -1, poe: null,  poe_class: 2, speed: 1e9 }
        ]
    }, false, '');
    const txt = sicht(wrap);
    // Gegenprobe: ohne poe_budget keine Watt-Zeile.
    const wrap2 = buildFaceplateSvg({
        host: 'sw', layout: '1+0', copper: 1, sfp: 0, extra: 0,
        ports: [{ n: 1, kind: 'rj45', oper: 1, admin: 1, problem: -1, poe: null, poe_class: null, speed: 1e9 }]
    }, false, '');
    // Nahe am Limit: 90/95 W = 95 % -> Prozent + Warnglyph (ab 80 %).
    const wrap3 = buildFaceplateSvg({
        host: 'sw', layout: '24+2', copper: 24, sfp: 2, extra: 0,
        poe_budget: { used: 90, nominal: 95 },
        ports: [{ n: 1, kind: 'rj45', oper: 1, admin: 1, problem: -1, poe: true, poe_class: 4, speed: 1e9 }]
    }, false, '');
    const txt3 = sicht(wrap3);
    // Verlauf: mit poe_history eine Sparkline (polyline), ohne keine.
    const wrap4 = buildFaceplateSvg({
        host: 'sw', layout: '24+2', copper: 24, sfp: 2, extra: 0,
        poe_budget: { used: 60, nominal: 95 },
        poe_history: [40, 45, 50, 55, 60, 58, 62, 60],
        ports: [{ n: 1, kind: 'rj45', oper: 1, admin: 1, problem: -1, poe: true, poe_class: 4, speed: 1e9 }]
    }, false, '');
    console.log(JSON.stringify({
        class4Deliver:  /Class 4, delivering power/.test(txt),
        class2NotDeliver: /Class 2, not delivering/.test(txt),
        class1Unknown:  /Class 1/.test(txt),
        class1NoClaim:  !/Class 1, /.test(txt),
        budget:         /37 \\/ 195 W/.test(txt),
        noBudgetNoWatt: !/ W/.test(sicht(wrap2)),
        // Alert: Prozent immer, Warnglyph erst ab 80 %.
        loPct:          /\\(19%\\)/.test(txt),
        loNoWarn:       txt.indexOf('\\u26a0') === -1,
        hiPct:          /\\(95%\\)/.test(txt3),
        hiWarn:         txt3.indexOf('\\u26a0') >= 0,
        // Verlauf: Sparkline nur bei vorhandener History.
        sparkWithHist:  wrap4.querySelectorAll('polyline').length,
        noSparkNoHist:  wrap3.querySelectorAll('polyline').length
    }));
`);
if (fp) {
    pruefe('Tooltip: Class 4 + delivering',       fp.class4Deliver, true);
    pruefe('Tooltip: Class 2 + not delivering',   fp.class2NotDeliver, true);
    pruefe('Tooltip: Class 1 bei unbekanntem Strom gezeigt', fp.class1Unknown, true);
    pruefe('Tooltip: unbekannter Strom OHNE deliver-Behauptung', fp.class1NoClaim, true);
    pruefe('Fusszeile: Budget 37 / 195 W',        fp.budget, true);
    pruefe('Ohne Budget keine Watt-Zeile',        fp.noBudgetNoWatt, true);
    pruefe('Alert: Prozent bei 19%',              fp.loPct, true);
    pruefe('Alert: kein Warnglyph unter 80%',     fp.loNoWarn, true);
    pruefe('Alert: Prozent bei 95%',              fp.hiPct, true);
    pruefe('Alert: Warnglyph ab 80%',             fp.hiWarn, true);
    pruefe('Verlauf: Sparkline bei History',      fp.sparkWithHist, 1);
    pruefe('Verlauf: keine Sparkline ohne History', fp.noSparkNoHist, 0);
}

// ── Faceplate: SFP-Optik (DDM) im Port-Tooltip ─────────────────────────────
console.log('\n  Faceplate: SFP-Optik (Tooltip-Readout)\n');
const fpo = szenario('faceplate-optical', { lang: 'en_US' }, `
    const dom = miniDom();
    globalThis.document = dom.document;
    const { buildFaceplateSvg } = await import(${JSON.stringify(MODULE('faceplate-svg.js'))});
    // SFP 1: Modul mit RX/TX/Temp. SFP 2: leerer Schacht (optical null) — kein
    // Optik-Eintrag im Tooltip. Werte erfunden; RX/TX in dBm, Temp °C.
    const wrap = buildFaceplateSvg({
        host: 'sw', layout: '0+2', copper: 0, sfp: 2, extra: 0,
        ports: [
            { n: 1, kind: 'sfp', oper: 1, admin: 1, problem: -1, poe: null, poe_class: null, speed: 1e10,
              optical: { rx: -3.70, tx: -2.50, temp: 41 } },
            { n: 2, kind: 'sfp', oper: 2, admin: 1, problem: -1, poe: null, poe_class: null, speed: 0,
              optical: null }
        ]
    }, false, '');
    const txt = sicht(wrap);
    // Nur-Temperatur (Modul steckt, Link down): Temp-Zeile, keine Optical-Zeile.
    const wrap2 = buildFaceplateSvg({
        host: 'sw', layout: '0+2', copper: 0, sfp: 2, extra: 0,
        ports: [{ n: 1, kind: 'sfp', oper: 2, admin: 1, problem: -1, poe: null, poe_class: null, speed: 0,
                  optical: { rx: null, tx: null, temp: 45 } }]
    }, false, '');
    const txt2 = sicht(wrap2);
    console.log(JSON.stringify({
        optLine:    /Optical: Rx -3\\.70 dBm, Tx -2\\.50 dBm/.test(txt),
        tempLine:   /SFP temp: 41 C/.test(txt),
        emptyNoOpt: (txt.match(/Optical:/g) || []).length,
        tempOnlyNoLevel: !/Optical:/.test(txt2),
        tempOnlyTemp:    /SFP temp: 45 C/.test(txt2)
    }));
`);
if (fpo) {
    pruefe('Tooltip: Optical Rx/Tx dBm-Zeile',        fpo.optLine, true);
    pruefe('Tooltip: SFP-Temperatur-Zeile',           fpo.tempLine, true);
    pruefe('Leerer Schacht: nur EIN Optical (SFP 1)', fpo.emptyNoOpt, 1);
    pruefe('Nur Temp: keine Optical-Zeile',           fpo.tempOnlyNoLevel, true);
    pruefe('Nur Temp: Temperatur gezeigt',            fpo.tempOnlyTemp, true);
}

// ── Faceplate: SFP-Optik Einfaerben (Increment 2) ──────────────────────────
console.log('\n  Faceplate: SFP-Optik Einfaerben\n');
const fpc = szenario('faceplate-optical-colour', { lang: 'en_US' }, `
    const dom = miniDom();
    globalThis.document = dom.document;
    const { buildFaceplateSvg } = await import(${JSON.stringify(MODULE('faceplate-svg.js'))});
    // Keine Loop-/STP-Marker in diesen Ports -> die einzigen <circle> sind die
    // Optik-Status-Punkte. state/trips kommen vom Backend (opticalState).
    const dots = (w, col) => w.querySelectorAll('circle').filter(function(c){ return c.getAttribute('fill') === col; }).length;
    // crit: rx unter critLow.
    const wCrit = buildFaceplateSvg({ host: 'sw', layout: '0+1', copper: 0, sfp: 1, extra: 0,
        ports: [{ n: 1, kind: 'sfp', oper: 1, admin: 1, problem: -1, poe: null, poe_class: null, speed: 1e10,
                  optical: { rx: -25, tx: null, temp: 41, state: 2, trips: ['rx:critLow'] } }] }, false, '');
    // warn: Temperatur ueber warn.
    const wWarn = buildFaceplateSvg({ host: 'sw', layout: '0+1', copper: 0, sfp: 1, extra: 0,
        ports: [{ n: 1, kind: 'sfp', oper: 1, admin: 1, problem: -1, poe: null, poe_class: null, speed: 1e10,
                  optical: { rx: null, tx: null, temp: 75, state: 1, trips: ['temp:warn'] } }] }, false, '');
    // ok / keine Schwellen: state 0, trips [] -> kein Punkt, keine Trip-Zeile.
    const wOk = buildFaceplateSvg({ host: 'sw', layout: '0+1', copper: 0, sfp: 1, extra: 0,
        ports: [{ n: 1, kind: 'sfp', oper: 1, admin: 1, problem: -1, poe: null, poe_class: null, speed: 1e10,
                  optical: { rx: -6, tx: -3, temp: 40, state: 0, trips: [] } }] }, false, '');
    console.log(JSON.stringify({
        critTip:  /Rx below critical threshold/.test(sicht(wCrit)),
        critDot:  dots(wCrit, '#ef4444'),
        warnTip:  /SFP temp above warning threshold/.test(sicht(wWarn)),
        warnDot:  dots(wWarn, '#f59e0b'),
        okNoTip:  !/threshold/.test(sicht(wOk)),
        okNoDot:  dots(wOk, '#ef4444') + dots(wOk, '#f59e0b')
    }));
`);
if (fpc) {
    pruefe('crit: Tooltip nennt die Grenze',    fpc.critTip, true);
    pruefe('crit: roter Punkt am Kaefig',       fpc.critDot, 1);
    pruefe('warn: Tooltip nennt die Grenze',    fpc.warnTip, true);
    pruefe('warn: amberner Punkt am Kaefig',    fpc.warnDot, 1);
    pruefe('ok/keine Schwelle: keine Trip-Zeile', fpc.okNoTip, true);
    pruefe('ok/keine Schwelle: kein Punkt',     fpc.okNoDot, 0);
}

// ── Undo/Redo der Anordnung (layout-history) ───────────────────────────────
console.log('\n  Undo/Redo der Anordnung\n');
const lh = szenario('layout-history', {}, `
    const H = await import(${JSON.stringify(MODULE('layout-history.js'))});
    function fakeCy(pos) {
        const ns = Object.keys(pos).map(function(id){
            return { _id:id, _p:{x:pos[id].x,y:pos[id].y},
                id:function(){return this._id;},
                position:function(p){ if(p){this._p={x:p.x,y:p.y};} return this._p; } };
        });
        return { nodes:function(){ return {
            forEach:function(f){ns.forEach(f);}, map:function(f){return ns.map(f);} }; },
            batch:function(f){f();} };
    }
    function posOf(cy, id){ let r=null; cy.nodes().forEach(function(n){ if(n.id()===id) r=n.position(); }); return r; }
    let saved = 0;
    H.configureLayoutHistory({ persist: function(){ saved++; } });
    const cy = fakeCy({ a:{x:0,y:0}, b:{x:10,y:10} });
    H.syncLayoutHistoryNodes(cy);
    const canUndo0 = H.canUndo();
    // Drag b von (10,10) nach (50,50)
    H.markBeforeDrag(cy);
    cy.nodes().forEach(function(n){ if(n.id()==='b') n.position({x:50,y:50}); });
    H.commitDrag(cy);
    const canUndo1 = H.canUndo();
    H.undoLayout(cy);
    const bUndo = posOf(cy,'b');
    const canRedo1 = H.canRedo();
    H.redoLayout(cy);
    const bRedo = posOf(cy,'b');
    // frische Historie: grab ohne Bewegung -> kein Schritt
    const cy2 = fakeCy({ a:{x:0,y:0} });
    H.syncLayoutHistoryNodes(cy2);           // andere Knotenmenge -> Reset
    const afterViewChange = H.canUndo();
    H.markBeforeDrag(cy2); H.commitDrag(cy2);
    const noMoveNoStep = H.canUndo();
    // Speichern ist entprellt (PERSIST_MS): auf den Timer warten, dann zaehlt es.
    await new Promise(function(r){ setTimeout(r, 500); });
    console.log(JSON.stringify({
        canUndo0, canUndo1, canRedo1,
        bUndoX: bUndo && bUndo.x, bUndoY: bUndo && bUndo.y,
        bRedoX: bRedo && bRedo.x, bRedoY: bRedo && bRedo.y,
        savedAtLeast1: saved >= 1,
        afterViewChange, noMoveNoStep
    }));
`);
if (lh) {
    pruefe('leer: kein Undo',                 lh.canUndo0, false);
    pruefe('nach Drag: Undo moeglich',        lh.canUndo1, true);
    pruefe('Undo stellt Vor-Drag-Position her', [lh.bUndoX, lh.bUndoY], [10, 10]);
    pruefe('nach Undo: Redo moeglich',        lh.canRedo1, true);
    pruefe('Redo stellt gezogene Position her', [lh.bRedoX, lh.bRedoY], [50, 50]);
    pruefe('Undo/Redo speichern (entprellt)', lh.savedAtLeast1, true);
    pruefe('Ansichtswechsel setzt Historie zurueck', lh.afterViewChange, false);
    pruefe('Drag ohne Bewegung = kein Schritt', lh.noMoveNoStep, false);
}

if (lqs) {
    pruefe('LQS: gesunder Link = 100',            lqs.healthyScore, 100);
    pruefe('LQS: gesunder Link gruen',            lqs.healthyGreen, true);
    pruefe('LQS: 2 Errors/s -> Score 75',         lqs.erroredScore, 75);
    pruefe('LQS: Errors ist groesster Abzug',     lqs.erroredTop, 'errors');
    pruefe('LQS: Port down -> Score 35',          lqs.downScore, 35);
    pruefe('LQS: Port down = Crit (rot)',         lqs.downCrit, true);
    pruefe('LQS: down ist groesster Abzug',       lqs.downTop, 'down');
    pruefe('LQS: frische Uptime -> Flap-Abzug',   lqs.flapHasFlap, true);
    pruefe('LQS: Flap senkt den Score',           lqs.flapBelow100, true);
    pruefe('LQS: 100% Auslastung -> Util-Abzug',  lqs.utilHasUtil, true);
    pruefe('LQS: Ghost-Kante -> null',            lqs.ghostNull, true);
    pruefe('LQS: keine Daten -> null',            lqs.nodataNull, true);
}

if (plan) {
    pruefe('Plan-Geometrie: Pixel<->LatLng Identitaet',    plan.geomOk, true);
    pruefe('Plan-Positionen gespeichert und geladen',      plan.planHasBoth, true);
    pruefe('Plan kollidiert nicht mit Technik-Positionen', plan.techEmpty, true);
}

if (li) {
    pruefe('Overlay: uebrige Knoten bleiben',           li.ovKeep, true);
    pruefe('Overlay: importierter Knoten gewinnt',      li.ovWin, true);
    pruefe('Union: dedupliziert + ergaenzt (2)',        li.unLen, 2);
    pruefe('Union: Paar nur einmal',                    li.unDedup, 1);
    pruefe('Union: Cap greift (3)',                     li.capLen, 3);
    pruefe('Teildatei: traegt positions',               li.teilHasPos, true);
    pruefe('Teildatei: KEIN links-Abschnitt',           li.teilNoLinks, false);
    pruefe('Teildatei: KEIN pinned-Abschnitt',          li.teilNoPinned, false);
    pruefe('Minimaldatei: KEIN positions-Abschnitt',    li.minimalNoPos, false);
    pruefe('Falsches Format wirft',                     li.wirftFormat, true);
}

// ── Undo/Redo: Extras (Pins/Notizen/Links), nicht nur Positionen ───────────
//
// Die Historie war lange positions-only. Seit dem Ausbau traegt jeder Schritt
// auch die „Extras", die der Orchestrator ueber configureLayoutHistory({extras})
// hereinreicht. Hier wird die GENERISCHE Mechanik der Stapel geprueft — mit
// einer eingespeisten Attrappe fuer read/apply/equal und einem Mini-cy, ganz
// ohne Cytoscape/DOM. Zwei Zusagen stehen im Zentrum:
//   1. ein reiner Extras-Zug (Pin gesetzt, Position gleich) ist ein Schritt,
//   2. ein reines Positions-Undo fasst die Extras NICHT an (kein Link-/Pin-POST)
//      — modelliert ueber eine differenzbasierte apply-Attrappe, die nur zaehlt,
//      was sich wirklich aendert.
console.log('\n  Undo/Redo: Pins/Notizen/Links, nicht nur Positionen\n');
const ur = szenario('undo-redo-extras', { lang: 'en_US' }, `
    const H = await import(${JSON.stringify(MODULE('layout-history.js'))});

    // Mini-cy: Positionen in einer Tabelle, der Rest ist Beiwerk.
    const P = { n1: { x: 0, y: 0 }, n2: { x: 10, y: 10 } };
    const mkNode = (id) => ({ id: () => id, position: (p) => {
        if (p) { P[id].x = p.x; P[id].y = p.y; return; }
        return { x: P[id].x, y: P[id].y };
    } });
    const coll = () => { const a = Object.keys(P).map(mkNode);
        return { forEach: (f) => a.forEach(f), map: (f) => a.map(f) }; };
    const cy = { nodes: coll, batch: (f) => f() };

    // Extras-Attrappe: Pins/Notizen/Links in einem Speicher ausserhalb von cy
    // (wie in echt: sie kommen aus storage.js, nicht aus Knotenpositionen).
    // apply ist DIFFERENZBASIERT und zaehlt jeden echten Schreibvorgang.
    const state = { pins: [], notes: {}, links: [] };
    let writes = 0;
    const copy = (x) => JSON.parse(JSON.stringify(x));
    const norm = (s) => ({ pins: s.pins.slice().sort(), notes: copy(s.notes),
        links: s.links.map(copy).sort((a, b) =>
            JSON.stringify(a) < JSON.stringify(b) ? -1 : 1) });
    const extras = {
        read: () => norm(state),
        equal: (a, b) => JSON.stringify(a) === JSON.stringify(b),
        apply: (cyi, ex) => { const cur = norm(state);
            if (JSON.stringify(cur.pins)  !== JSON.stringify(ex.pins))  { state.pins  = copy(ex.pins);  writes++; }
            if (JSON.stringify(cur.notes) !== JSON.stringify(ex.notes)) { state.notes = copy(ex.notes); writes++; }
            if (JSON.stringify(cur.links) !== JSON.stringify(ex.links)) { state.links = copy(ex.links); writes++; }
        }
    };
    H.configureLayoutHistory({ extras });

    // 1) reiner Pin-Zug (Position unveraendert) ist ein Schritt
    H.markBeforeDrag(cy);
    state.pins = ['n1'];
    H.commitDrag(cy);
    const afterPin = { canUndo: H.canUndo(), canRedo: H.canRedo() };

    // 2) Undo nimmt den Pin zurueck
    H.undoLayout(cy);
    const afterUndo = { pins: state.pins.slice(), canRedo: H.canRedo() };

    // 3) Redo setzt ihn wieder
    H.redoLayout(cy);
    const afterRedo = { pins: state.pins.slice() };

    // 4) No-op (nichts geaendert) legt keinen Schritt an — bewiesen durch
    //    Leeren des Undo-Stapels: genau EIN Schritt (der Pin) ist drin.
    H.markBeforeDrag(cy);
    H.commitDrag(cy);
    let drains = 0;
    while (H.canUndo() && drains < 9) { H.undoLayout(cy); drains++; }

    // 5) Positions-only-Zug: Undo stellt die Position her, ruehrt aber keine
    //    Extras an (writes bleibt stehen).
    while (H.canRedo()) H.redoLayout(cy);   // Stapel neutralisieren
    const before = state.pins.slice();
    H.markBeforeDrag(cy);
    P.n1.x = 999;
    H.commitDrag(cy);
    const wBefore = writes;
    H.undoLayout(cy);
    const posOnly = { noWrite: writes === wBefore, x: P.n1.x, pinsUntouched: state.pins.slice() };

    console.log(JSON.stringify({ afterPin, afterUndo, afterRedo, drains, posOnly, before }));
`);
if (ur) {
    pruefe('reiner Pin-Zug ist ein Schritt',          ur.afterPin, { canUndo: true, canRedo: false });
    pruefe('Undo nimmt den Pin zurueck',              ur.afterUndo, { pins: [], canRedo: true });
    pruefe('Redo setzt den Pin wieder',               ur.afterRedo, { pins: ['n1'] });
    pruefe('No-op legt keinen Schritt an',            ur.drains, 1);
    pruefe('Positions-Undo schreibt keine Extras',    ur.posOnly.noWrite, true);
    pruefe('Positions-Undo stellt die Position her',  ur.posOnly.x, 0);
    pruefe('Positions-Undo laesst Pins unberuehrt',   ur.posOnly.pinsUntouched, ur.before);
}

// ── Standortansicht: Baum aus verschachtelten Hostgruppen ──────────────────
//
// buildSiteTree ist reine Logik (kein DOM) und baut aus node.groups den
// Standortbaum. Zwei Zusagen stehen im Zentrum: ein Host unter MEHREREN Pfaden
// zaehlt im gemeinsamen Vorfahren nur EINMAL (hostIds ist ein Set), und die
// Gerätetyp-Blattebene kommt nur bei byType:true dazu.
console.log('\n  Standortansicht: Baum aus Hostgruppen\n');
const sites = szenario('sites-tree', { lang: 'en_US' }, `
    const { buildSiteTree, NO_LOCATION } = await import(${JSON.stringify(MODULE('render-sites.js'))});
    const nodes = [
        { id: '1', label: 'core',  type: 'switch', severity: 4, groups: ['Kunden/München/Access', 'Kunden/München/Core'] },
        { id: '2', label: 'edge',  type: 'switch', severity: 1, groups: ['Kunden/München/Access'] },
        { id: '3', label: 'rtr',   type: 'router', severity: 0, groups: ['Kunden/Berlin/Core'] },
        { id: '4', label: 'loner', type: 'server', severity: 2, groups: ['Flache Gruppe'] },
        { id: '5', label: 'nogrp', type: 'server', severity: 0, groups: [] }
    ];
    const tree = buildSiteTree(nodes, { byType: true });
    const kunden = tree.children['g:Kunden'];
    const muc = kunden.children['g:München'];
    const access = muc.children['g:Access'];
    const noloc = tree.children['g:' + NO_LOCATION];
    const out = {
        hasKunden:     !!kunden,
        kundenCount:   kunden.hostIds.size,                  // 1,2,3 -> 3 (Host 1 unter zwei Pfaden, einmal gezaehlt)
        mucCount:      muc.hostIds.size,                     // 1,2 -> 2
        accessHosts:   access.hostIds.size,                  // 1,2 -> 2
        accessType:    !!access.children['t:switch'],        // byType -> Typ-Ebene da
        accessNoDirect: access.hosts.length,                 // byType -> Hosts haengen am Typknoten, nicht hier -> 0
        typeHosts:     access.children['t:switch'].hosts.length, // 1,2 -> 2
        mucMaxSev:     muc.maxSev,                            // max(4,1) -> 4
        nolocCount:    noloc ? noloc.hostIds.size : -1,       // 4,5 -> 2
        berlinCore:    kunden.children['g:Berlin'].children['g:Core'].hostIds.size  // 3 -> 1
    };
    const flat = buildSiteTree(nodes, { byType: false });
    const access2 = flat.children['g:Kunden'].children['g:München'].children['g:Access'];
    out.noTypeLevel      = !access2.children['t:switch'];     // keine Typ-Ebene
    out.access2Direct    = access2.hosts.length;              // Hosts direkt am Gruppenknoten -> 2
    console.log(JSON.stringify(out));
`);
if (sites) {
    pruefe('Kunden-Knoten existiert',                  sites.hasKunden, true);
    pruefe('Host unter zwei Pfaden zaehlt einmal',     sites.kundenCount, 3);
    pruefe('München-Zaehler dedupliziert',             sites.mucCount, 2);
    pruefe('Access-Hostzahl dedupliziert',             sites.accessHosts, 2);
    pruefe('Typ-Ebene vorhanden (byType)',             sites.accessType, true);
    pruefe('byType: Hosts nicht am Gruppenknoten',     sites.accessNoDirect, 0);
    pruefe('byType: Hosts am Typknoten',               sites.typeHosts, 2);
    pruefe('Severity propagiert als Maximum',          sites.mucMaxSev, 4);
    pruefe('Hosts ohne Gruppe unter Ohne-Standort',    sites.nolocCount, 2);
    pruefe('Berlin/Core',                              sites.berlinCore, 1);
    pruefe('byType:false ohne Typ-Ebene',              sites.noTypeLevel, true);
    pruefe('byType:false haengt Hosts direkt an',      sites.access2Direct, 2);
}

console.log('\n  Zeitreise: Topologie-Diff auf die Live-Kanten\n');
const topo = szenario('toposnap', { lang: 'en_US' }, `
    const { applyTopoDiffToEdges } = await import(${JSON.stringify(MODULE('history-mode.js'))});
    const nodes = [{ id: '9' }, { id: '10' }, { id: '20' }, { id: '30' }];
    const edges = [
        { id: 'e1', from: '10', to: '20' },   // nur 10-20 liegt jetzt
        // e2 steht bewusst in UMGEKEHRTER + numerisch-vs-lexikografisch
        // abweichender Reihenfolge zum Backend-Schluessel '9|10' (PHP sort():
        // numerisch "9|10", ein JS .sort() gaebe "10|9"). Faengt den Regress,
        // dass die neu-Markierung ueber eine Reihenfolge-Annahme liefe.
        { id: 'e2', from: '10', to: '9' },
    ];
    const diff = {
        added:   [{ a: 'A', b: 'B', k: '10|20' },
                  { a: 'E', b: 'F', k: '9|10' }],           // 9-10 neu seit T
        removed: [{ a: 'C', b: 'D', k: '20|30', pa: 'Gi1', pb: 'eth2' }],  // 20-30 weg
        moved:   [{ a: 'x', b: 'y' }],                       // nur fuer die Textzeile
    };
    applyTopoDiffToEdges(edges, nodes, diff);
    const out = {};
    out.newMarked   = edges.find((e) => e.id === 'e1')._histNew === true;
    out.reverseMarked = edges.find((e) => e.id === 'e2')._histNew === true;
    const gone = edges.filter((e) => e._histGone);
    out.goneCount   = gone.length;                           // 1
    out.goneEnds    = gone.length ? [gone[0].from, gone[0].to].sort() : [];
    out.gonePort    = gone.length ? (gone[0].ports['20'] || '') : '';  // seitenrichtig

    // Eine verschwundene Kante zu einem Knoten, der JETZT nicht auf der Karte
    // liegt, wird NICHT injiziert (keine Kante ins Leere).
    applyTopoDiffToEdges(edges, nodes, { added: [], removed: [{ k: '20|99' }], moved: [] });
    out.invisibleDropped = edges.filter((e) => e._histGone).length;    // 0
    out.newCleared       = edges.find((e) => e.id === 'e1')._histNew === undefined;

    // Idempotenz: zweimal denselben Diff anwenden haeuft nicht an.
    applyTopoDiffToEdges(edges, nodes, diff);
    applyTopoDiffToEdges(edges, nodes, diff);
    out.idempotentGone = edges.filter((e) => e._histGone).length;      // 1
    out.liveKept       = edges.filter((e) => e.id === 'e1').length;    // 1

    // Aufraeumen (Diff = null, z.B. History verlassen): injizierte raus, Flags weg.
    applyTopoDiffToEdges(edges, nodes, null);
    out.clearedGone = edges.filter((e) => e._histGone).length;         // 0
    out.clearedNew  = edges.find((e) => e.id === 'e1')._histNew === undefined;
    console.log(JSON.stringify(out));
`);
if (topo) {
    pruefe('neue Kante seit T markiert',               topo.newMarked, true);
    pruefe('neu-Markierung ordnungsunabhaengig (9|10 vs Kante 10->9)', topo.reverseMarked, true);
    pruefe('verschwundene Kante injiziert',            topo.goneCount, 1);
    pruefe('injiziert zwischen den richtigen Knoten',  topo.goneEnds, ['20', '30']);
    pruefe('Port seitenrichtig an der Geisterkante',   topo.gonePort, 'Gi1');
    pruefe('Kante zu unsichtbarem Knoten verworfen',   topo.invisibleDropped, 0);
    pruefe('Markierung beim Neu-Anwenden geloescht',   topo.newCleared, true);
    pruefe('zweimal anwenden haeuft nicht an',         topo.idempotentGone, 1);
    pruefe('Live-Kante bleibt erhalten',               topo.liveKept, 1);
    pruefe('Aufraeumen entfernt Geisterkanten',        topo.clearedGone, 0);
    pruefe('Aufraeumen loescht die Markierung',        topo.clearedNew, true);
}

// Better-Maps-Export: die Ausgabe muss sein Importformat TREFFEN, sonst faellt
// beim Import stumm ein Knoten auf "ohne Status" oder eine Kante raus. Geprueft
// wird die Datenstruktur (nicht der Browser) und — als Gate — dass ICON_MAP
// jeden TYPE_ICON-Typ abdeckt; ein neuer Typ ohne Eintrag fiele sonst lautlos
// auf 'server'.
console.log('\n  Better Maps: Export trifft sein Importformat\n');
const bm = szenario('bettermap', { lang: 'en_US' }, `
    const BM = await import(${JSON.stringify(MODULE('bettermap-export.js'))});
    const { TYPE_ICON } = await import(${JSON.stringify(MODULE('icons.js'))});
    const mkNode = (id, data, x, y) => ({ id: () => id, data: () => Object.assign({ id }, data), position: () => ({ x, y }) });
    const mkEdge = (s, t, data) => ({ source: () => ({ id: () => s }), target: () => ({ id: () => t }), data: () => Object.assign({ source: s, target: t }, data) });
    const nodes = [
        mkNode('101', { type: 'switch', host: 'sw1', label: 'sw1' }, 100, 200),
        mkNode('102', { type: 'server', host: 'srv', label: 'srv' }, 300, 210),
        mkNode('grp1', { type: 'switch', isGroup: true, label: 'Grp' }, 0, 0),
        mkNode('ghost_sw9', { type: 'ghost', _isGhost: true, label: 'Nbr9' }, 60, 60),
        mkNode('internet_root', { type: 'internet', label: 'Internet' }, 400, 20),
    ];
    const edges = [
        mkEdge('101', '102', { portSrc: 'Gi1/0/1', portTgt: 'eth2', src: ['lldp'] }),
        mkEdge('101', 'grp1', {}),
        mkEdge('ghost_sw9', 'ghost_sw9', {}),
        mkEdge('102', 'ghost_sw9', { portTgt: 'swp1' }),
    ];
    const cy = { nodes: (sel) => sel === '[!isGroup]' ? nodes.filter((n) => !n.data().isGroup) : nodes, edges: () => edges };
    const doc = JSON.parse(BM.buildBetterMap(cy));
    const byId = {}; doc.nodes.forEach((n) => { byId[n.id] = n; });
    const missing = Object.keys(TYPE_ICON).filter((t) => !(t in BM.ICON_MAP));
    console.log(JSON.stringify({
        nodeCount: doc.nodes.length,
        iconSwitch: byId['101'].icon, iconServer: byId['102'].icon,
        iconGhost: byId['ghost_sw9'].icon, iconInternet: byId['internet_root'].icon,
        hostidSwitch: byId['101'].hostid, hostidGhost: byId['ghost_sw9'].hostid,
        hostidInternet: byId['internet_root'].hostid,
        linkCount: doc.links.length,
        linkLabels: doc.links.map((l) => l.label).sort(),
        sourceV: byId['101'].source.v,
        settingsOk: doc.settings.grid === true && doc.settings.linkStyle === 'curve',
        iconMissing: missing,
    }));
`);
if (bm) {
    pruefe('Knoten: Gruppe raus, Ghost + Internet drin', bm.nodeCount, 4);
    pruefe('Switch -> switch-Icon',                      bm.iconSwitch, 'switch');
    pruefe('Server -> server-Icon',                      bm.iconServer, 'server');
    pruefe('Ghost -> generic-Icon',                      bm.iconGhost, 'generic');
    pruefe('Internet -> cloud-Icon',                     bm.iconInternet, 'cloud');
    pruefe('echter Host: numerische hostid',             bm.hostidSwitch, '101');
    pruefe('Ghost: keine hostid',                        bm.hostidGhost, '');
    pruefe('Internet: keine hostid',                     bm.hostidInternet, '');
    pruefe('Links: Gruppenkante + Selbst-Loop raus',     bm.linkCount, 2);
    pruefe('Portnamen im Link-Label',                    bm.linkLabels, ['Gi1/0/1 ↔ eth2', 'swp1']);
    pruefe('source traegt Vertragsversion',              bm.sourceV, 1);
    pruefe('settings aus MAP_DEFAULTS',                  bm.settingsOk, true);
    pruefe('ICON_MAP deckt jeden TYPE_ICON-Typ ab',      bm.iconMissing, []);
}

// ── Teilbarer Diagnose-Link: Encode/Decode (deeplink-core.js) ───────────────
//
// Der Link traegt Fokus + Zeit + Layer. Geprueft wird die reine Logik: Rundlauf,
// unbekannte Layer-Schluessel fallen weg (ein Link gegen eine andere Version
// bricht nicht), die Layer-Liste ist deterministisch sortiert, und der
// vorhandene Gruppen-/Tab-Kontext bleibt erhalten. Kein Browser noetig.
console.log('\n  Deeplink: Fokus + Zeit + Layer in eine URL und zurueck\n');
const dl = szenario('deeplink', { lang: 'en_US' }, `
    const { encodeDeeplink, decodeDeeplink } = await import(${JSON.stringify(MODULE('deeplink-core.js'))});
    const base = 'action=network.topology.view&groupids[]=22&groupids[]=23&nt_tab=tech';
    // Encode mit einem unbekannten Layer ('zzz') und unsortierter Reihenfolge.
    const q = encodeDeeplink({ focusId: '10234', hops: 3, ts: 1700000000, layers: ['spof', 'rings', 'zzz'] }, base);
    const dec = decodeDeeplink(q);
    // Ein Link aus dem Link heraus bleibt sauber (keine doppelten nt_focus).
    const q2 = encodeDeeplink({ focusId: '77', hops: 1, ts: 0, layers: [] }, q);
    const dec2 = decodeDeeplink(q2);
    // Service-Fokus: die HOST-MENGE (IDs) rundlauf; nicht-numerische/leere raus.
    const qs = encodeDeeplink({ serviceIds: ['100', '200', 'abc', ''], layers: ['vpn'] }, base);
    const decS = decodeDeeplink(qs);
    // Exklusiv: liegt ein Einzelhost-Fokus an, wird KEIN nt_svc geschrieben.
    const qx = encodeDeeplink({ focusId: '9', hops: 2, serviceIds: ['100', '200'] }, base);
    console.log(JSON.stringify({
        focus: dec.focusId, hops: dec.hops, ts: dec.ts,
        layers: dec.layers,                                  // sortiert, zzz weg
        groupsKept: (q.match(/groupids/g) || []).length,     // beide groupids bleiben
        tabKept: q.indexOf('nt_tab=tech') >= 0,
        focusCount: (q.match(/nt_focus=/g) || []).length,    // genau einmal
        emptyFocus: decodeDeeplink('action=x').focusId,      // null
        emptyTs: decodeDeeplink('action=x').ts,              // 0
        reFocus: dec2.focusId, reFocusCount: (q2.match(/nt_focus=/g) || []).length,
        reLayers: dec2.layers,                               // [] (leer bleibt leer)
        badTs: decodeDeeplink('nt_t=-5').ts,                 // negativ -> 0
        svcIds: decS.serviceIds,                             // ['100','200'] — Muell raus
        svcLayerKept: decS.layers,                           // ['vpn'] bleibt neben svc
        svcEmpty: decodeDeeplink('action=x').serviceIds,     // []
        svcWithFocus: (qx.match(/nt_svc=/g) || []).length,   // 0 — Fokus gewinnt
        focusWithSvc: (qx.match(/nt_focus=9/g) || []).length,// 1 — Host-Fokus steht
    }));
`);
if (dl) {
    pruefe('Fokus-Host rundlauf',                    dl.focus, '10234');
    pruefe('Hops rundlauf',                          dl.hops, 3);
    pruefe('Zeitpunkt rundlauf',                     dl.ts, 1700000000);
    pruefe('Layer sortiert, unbekannter faellt weg', dl.layers, ['rings', 'spof']);
    pruefe('beide Gruppen bleiben erhalten',         dl.groupsKept, 2);
    pruefe('nt_tab=tech bleibt erhalten',            dl.tabKept, true);
    pruefe('nt_focus steht genau einmal',            dl.focusCount, 1);
    pruefe('ohne Fokus-Param: null',                 dl.emptyFocus, null);
    pruefe('ohne Zeit-Param: 0',                     dl.emptyTs, 0);
    pruefe('Link-aus-Link: Fokus ersetzt',           dl.reFocus, '77');
    pruefe('Link-aus-Link: kein doppelter nt_focus', dl.reFocusCount, 1);
    pruefe('Link-aus-Link: leere Layer bleiben leer', dl.reLayers, []);
    pruefe('negativer Zeitstempel -> 0',             dl.badTs, 0);
    pruefe('Service-Fokus: Host-IDs rundlauf (Muell raus)', dl.svcIds, ['100', '200']);
    pruefe('Service-Fokus: Layer bleibt daneben',    dl.svcLayerKept, ['vpn']);
    pruefe('ohne Service-Param: leere Liste',        dl.svcEmpty, []);
    pruefe('exklusiv: Host-Fokus unterdrueckt nt_svc', dl.svcWithFocus, 0);
    pruefe('exklusiv: Host-Fokus steht im Link',     dl.focusWithSvc, 1);
}

console.log('\n  Kanten-Klasse: L3-/FDB-Ebenen zaehlen nicht als Kabel\n');
const ec = szenario('edge-class', { lang: 'en_US' }, `
    const { cableEdgeData, countsAsCable, lldpLinkPairs } =
        await import(${JSON.stringify(MODULE('edge-class.js'))});
    // Gemischter Bestand: ein LLDP-Kabel sw1-sw2, L3-Ebenen (OSPF/BGP/ARP),
    // ein Geist, eine FDB-Kante die vom LLDP-Kabel GEDECKT ist (umgekehrte
    // Knoten-Reihenfolge -> pairKey muss richtungsunabhaengig sein), eine
    // FDB-Kante OHNE LLDP-Zwilling, eine manuelle und eine hosts-Kante.
    const edges = [
        { id: 'e_lldp',    source: 'sw1', target: 'sw2', isLLDP: true },
        { id: 'e_ospf',    source: 'r1',  target: 'r2',  kind: 'ospf' },
        { id: 'e_bgp',     source: 'r3',  target: 'r4',  kind: 'bgp'  },
        { id: 'e_ip',      source: 'h1',  target: 'h2',  kind: 'ip'   },
        { id: 'e_ghost',   source: 'sw1', target: 'g1',  _isGhostEdge: true },
        { id: 'e_fdb_cov', source: 'sw2', target: 'sw1', kind: 'fdb'  },
        { id: 'e_fdb_gap', source: 'sw3', target: 'sw4', kind: 'fdb'  },
        { id: 'ml_1',      source: 'sw1', target: 'sw5', _type: 'manual' },
        { id: 'e_hosts',   source: 'pve', target: 'vm1', kind: 'hosts' },
    ];
    const pairs = lldpLinkPairs(edges);
    const kept = cableEdgeData(edges).map(function(d){ return d.id; }).sort();
    console.log(JSON.stringify({
        kept: kept,
        ospf:    countsAsCable({ kind: 'ospf', source: 'r1', target: 'r2' }, pairs),
        bgp:     countsAsCable({ kind: 'bgp',  source: 'r3', target: 'r4' }, pairs),
        ip:      countsAsCable({ kind: 'ip',   source: 'h1', target: 'h2' }, pairs),
        ghost:   countsAsCable({ _isGhostEdge: true, source: 'sw1', target: 'g1' }, pairs),
        fdbCov:  countsAsCable({ kind: 'fdb',  source: 'sw2', target: 'sw1' }, pairs),
        fdbGap:  countsAsCable({ kind: 'fdb',  source: 'sw3', target: 'sw4' }, pairs),
        lldp:    countsAsCable({ isLLDP: true, source: 'sw1', target: 'sw2' }, pairs),
        manual:  countsAsCable({ _type: 'manual', source: 'sw1', target: 'sw5' }, pairs),
        hosts:   countsAsCable({ kind: 'hosts', source: 'pve', target: 'vm1' }, pairs),
    }));
`);
if (ec) {
    pruefe('Kabel bleiben: LLDP, FDB-ohne-LLDP, manuell, hosts',
        ec.kept, ['e_fdb_gap', 'e_hosts', 'e_lldp', 'ml_1']);
    pruefe('OSPF ist kein Kabel',                   ec.ospf,   false);
    pruefe('BGP ist kein Kabel',                    ec.bgp,    false);
    pruefe('ARP/IP ist kein Kabel',                 ec.ip,     false);
    pruefe('Geist ist kein Kabel',                  ec.ghost,  false);
    pruefe('FDB mit LLDP-Zwilling faellt weg',      ec.fdbCov, false);
    pruefe('FDB ohne LLDP-Zwilling bleibt',         ec.fdbGap, true);
    pruefe('LLDP-Kabel bleibt',                     ec.lldp,   true);
    pruefe('manuelle Kante bleibt',                 ec.manual, true);
    pruefe('hosts-Traegerkante bleibt (unveraendert)', ec.hosts, true);
}

// ── Guess-Links: Data-Join + Sichtbarkeits-Filter ───────────────────────────
// Eine bestaetigte Guess-Kante wird NUR gezeichnet, wenn beide Endpunkte in der
// Ansicht liegen; die Beschriftung nennt Konfidenz (Prozent) und Persistenz
// (seen/runs). Reiner Data-Join, ohne cy/DOM pruefbar.
console.log('\n  Guess-Links: Data-Join + Sichtbarkeits-Filter\n');
const guess = szenario('guess', { lang: 'en_US' }, `
    const { guessEdgeElements } = await import(${JSON.stringify(MODULE('guess-links.js'))});
    const present = { '10': 1, '20': 1, '30': 1 };   // Host 40 liegt NICHT in der Ansicht
    const has = (id) => !!present[id];
    const edges = [
        { a: '10', ai: '3', b: '20', bi: '5', seen: 10, runs: 12, score: 0.94 },
        { a: '10', ai: '4', b: '40', bi: '7', seen: 9,  runs: 12, score: 0.9 },  // 40 unsichtbar -> raus
        { a: '',   ai: '1', b: '30', bi: '2', seen: 8,  runs: 12, score: 0.8 },  // leerer Endpunkt -> raus
    ];
    const els = guessEdgeElements(edges, has);
    const d0 = (els[0] || {}).data || {};
    // B4-Dedup: liegt zwischen 10 und 20 schon eine manuelle Kante, faellt die
    // Vermutung weg (sonst Doppelkante nach dem Bestaetigen). Richtungsegal.
    const linked = (a, b) => (a === '10' && b === '20') || (a === '20' && b === '10');
    const elsDedup = guessEdgeElements(edges, has, linked);
    console.log(JSON.stringify({
        anzahl:    els.length,
        klasse:    (els[0] || {}).classes,
        quelle:    d0.source,
        ziel:      d0.target,
        guessFlag: !!d0._guessEdge,
        seen:      d0._guessSeen,
        runs:      d0._guessRuns,
        portA:     d0._guessPortA,
        labelPct:  /94/.test(String(d0.tLabel || '')),
        labelSeen: /10\\/12/.test(String(d0.tLabel || '')),
        alleSichtbar: els.every(e => present[e.data.source] && present[e.data.target]),
        dedupAnzahl: elsDedup.length,
    }));
`);
if (guess) {
    pruefe('Guess: nur sichtbare Paare (1 von 3)',     guess.anzahl, 1);
    pruefe('Guess: Klasse nt-guess',                   guess.klasse, 'nt-guess');
    pruefe('Guess: Quelle/Ziel 10->20',                [guess.quelle, guess.ziel], ['10', '20']);
    pruefe('Guess: _guessEdge-Flag',                   guess.guessFlag, true);
    pruefe('Guess: seen/runs durchgereicht',           [guess.seen, guess.runs], [10, 12]);
    pruefe('Guess: Portnummer in den Edge-Daten',      guess.portA, '3');
    pruefe('Guess: Label nennt die Konfidenz',         guess.labelPct, true);
    pruefe('Guess: Label nennt seen/runs',             guess.labelSeen, true);
    pruefe('Guess: keine Kante mit unsichtbarem Knoten', guess.alleSichtbar, true);
    pruefe('Guess: manuell bestaetigtes Paar faellt weg (B4)', guess.dedupAnzahl, 0);
}

// ── IP-Konflikt-Ebene: nur sichtbare Opfer, Aggregation je Host ───────────
console.log('\n  Conflict-Layer: Impersonation -> markierte Opfer\n');
const conflict = szenario('conflict', { lang: 'en_US' }, `
    const { conflictVictims } = await import(${JSON.stringify(MODULE('conflict-layer.js'))});
    const present = { '100': 1, '200': 1 };   // 300 ist NICHT in der Ansicht
    const has = (id) => !!present[id];
    const imps = [
        { victim: '100', ip: '192.0.2.17', by: ['aa:bb:cc:00:00:09'], expected: 'de:ad:be:00:00:01' },
        { victim: '100', ip: '192.0.2.18', by: ['aa:bb:cc:00:00:0a'], expected: 'de:ad:be:00:00:02' }, // 2. IP am selben Host
        { victim: '300', ip: '192.0.2.50', by: ['aa:bb:cc:00:00:0b'], expected: 'de:ad:be:00:00:03' }, // Opfer unsichtbar -> raus
        { victim: '',    ip: '192.0.2.60', by: ['x'], expected: 'y' },                                  // kein victim -> raus
        { victim: '200', ip: '', by: ['z'], expected: 'q' },                                            // keine ip -> raus
    ];
    const v = conflictVictims(imps, has);
    console.log(JSON.stringify({
        opfer:        Object.keys(v).sort(),
        host100Count: (v['100'] || []).length,
        host100Ips:   (v['100'] || []).map(c => c.ip),
        host100By:    (v['100'] || [])[0] && v['100'][0].by[0],
        unsichtbarRaus: !v['300'],
        leerRaus:       !v[''] && !(v['200'] && v['200'].length),
    }));
`);
if (conflict) {
    pruefe('Conflict: nur sichtbare Opfer (nur 100)',  conflict.opfer, ['100']);
    pruefe('Conflict: zwei IPs am selben Host aggregiert', conflict.host100Count, 2);
    pruefe('Conflict: beide IPs erhalten',             conflict.host100Ips, ['192.0.2.17', '192.0.2.18']);
    pruefe('Conflict: fremde MAC durchgereicht',       conflict.host100By, 'aa:bb:cc:00:00:09');
    pruefe('Conflict: unsichtbares Opfer raus',        conflict.unsichtbarRaus, true);
    pruefe('Conflict: Zeilen ohne victim/ip raus',     conflict.leerRaus, true);
}

console.log('\n  Transit-Shadow: durch eine transparente Bridge gemeldete LLDP-Kante\n');
const shadow = szenario('transit-shadow', { lang: 'en_US' }, `
    const { dimClass, planShadows } = await import(${JSON.stringify(MODULE('transit-shadow.js'))});
    const { buildEdgeElements } = await import(${JSON.stringify(MODULE('build-elements.js'))});
    // Reiner Dim-Klassen-Entscheid je Kante.
    const strong = dimClass({ isLLDP: true, _transitShadow: 'strong' });
    const weak   = dimClass({ isLLDP: true, _transitShadow: 'weak' });
    const none   = dimClass({ isLLDP: true, _transitShadow: '' });
    const fdb    = dimClass({ isLLDP: false, _transitShadow: 'strong' });
    // Kollaps-Plan (Inkrement 2): Wave-Lage. Switch 100 meldet AP 200 (echt,
    // confirmed) und sub1 301 + sub2 302 (strong, durch den AP hindurch). Der AP
    // meldet die Subs auf seinem Funk-Interface -> AP->sub-Kanten halten sie.
    const SW='100', AP='200', S1='301', S2='302';
    const waveEdges = [
        { id:'e_ap', source:SW, target:AP, isLLDP:true, _transitShadow:'' },
        { id:'e_s1', source:SW, target:S1, isLLDP:true, _transitShadow:'strong', shadowReporter:SW },
        { id:'e_s2', source:SW, target:S2, isLLDP:true, _transitShadow:'strong', shadowReporter:SW },
        { id:'a_s1', source:AP, target:S1, isLLDP:true, _transitShadow:'' },
        { id:'a_s2', source:AP, target:S2, isLLDP:true, _transitShadow:'' },
    ];
    const plan = planShadows(waveEdges);
    // Gegenprobe: ein strong-sub OHNE anderen Anker darf NICHT kollabieren
    // (wuerde verwaisen) -> nur dimmen.
    const orphanEdges = [
        { id:'o1', source:SW, target:'900', isLLDP:true, _transitShadow:'strong', shadowReporter:SW },
    ];
    const orphan = planShadows(orphanEdges);
    // Und: trägt buildEdgeElements das Backend-Feld durch?
    const nodes = [ {id:SW,label:'sw',type:'switch'}, {id:S1,label:'sub',type:'switch'}, {id:AP,label:'ap',type:'ap'} ];
    const bEdges = [ { id:'e0', from:SW, to:S1, src:['lldp'], reporters:[SW],
        ports:{[SW]:'Gi1/0/5'}, confirmed:false, transit_shadow:'strong', shadow_via:AP, shadow_reporter:SW } ];
    const els = buildEdgeElements(bEdges, nodes).filter(e => e.data && e.data.isLLDP);
    const d = els[0] ? els[0].data : {};
    console.log(JSON.stringify({
        strong, weak, none, fdb,
        collapse: [...plan.collapse].sort(),
        dim:      [...plan.dim].sort(),
        orphanCollapse: [...orphan.collapse],
        orphanDim:      [...orphan.dim],
        carriedTier: d._transitShadow || '',
        carriedVia:  d.shadowVia || '',
        carriedReporter: d.shadowReporter || '',
    }));
`);
if (shadow) {
    pruefe('stark: beide Dim-Klassen',        shadow.strong, 'nt-transit-shadow nt-transit-shadow-strong');
    pruefe('schwach: nur Basis-Klasse',       shadow.weak,   'nt-transit-shadow');
    pruefe('nicht markiert: keine Klasse',    shadow.none,   '');
    pruefe('Nicht-LLDP (FDB): nie gedaempft', shadow.fdb,    '');
    pruefe('Wave: beide Subs kollabieren',    shadow.collapse, ['e_s1', 'e_s2']);
    pruefe('Wave: nichts nur-gedimmt (AP-Kanten halten)', shadow.dim, []);
    pruefe('Verwaisung: NICHT kollabieren',   shadow.orphanCollapse, []);
    pruefe('Verwaisung: stattdessen dimmen',  shadow.orphanDim, ['o1']);
    pruefe('Backend-Stufe durchgereicht',     shadow.carriedTier, 'strong');
    pruefe('echte Anbindung durchgereicht',   shadow.carriedVia,  '200');
    pruefe('Melder durchgereicht',            shadow.carriedReporter, '100');
}

// ── Service-Fokus: die "verbindender Switch"-Regel ────────────────────────
// computeServiceVisible ist die REINE Regel, die die Karte beim Service-Fokus
// filtert (focus-mode.js). Geprueft wird genau das, was die Roadmap als Risiko
// nennt: der gemeinsame Switch kommt dazu, ein Switch mit nur EINEM Service-Host
// nicht, und ein Host ohne gemeinsamen Nachbarn zieht keinen fremden Knoten rein.
console.log('\n  Service-Fokus: Hosts + der verbindende Switch\n');
const svc = szenario('service-focus', { lang: 'en_US' }, `
    const { computeServiceVisible } = await import(${JSON.stringify(MODULE('focus-mode.js'))});
    // sw1 verbindet a+b (beide im Service); sw2 haengt nur an a; c steht allein,
    // x ist voellig unbeteiligt.
    const nodes = [ {id:'a'}, {id:'b'}, {id:'c'}, {id:'sw1'}, {id:'sw2'}, {id:'x'} ];
    const edges = [
        { from:'a', to:'sw1' }, { from:'b', to:'sw1' },   // sw1 = gemeinsamer Switch
        { from:'a', to:'sw2' },                            // sw2 nur an a
        { from:'x', to:'sw1' },                            // x haengt auch an sw1, ist aber kein Mitglied
    ];
    const r1 = computeServiceVisible(nodes, edges, [], ['a','b']);
    const ids1 = Object.keys(r1.ids).sort();

    // Zwei Hosts ohne gemeinsamen Nachbarn: nur die Hosts, kein Switch.
    const r2 = computeServiceVisible(nodes, edges, [], ['a','c']);
    const ids2 = Object.keys(r2.ids).sort();

    // Service-Host nicht in den Daten -> members zaehlt nur die gefundenen.
    const r3 = computeServiceVisible(nodes, edges, [], ['a','nicht-da']);

    console.log(JSON.stringify({
        set1: ids1,
        members1: r1.members,
        sw1Drin: ids1.indexOf('sw1') >= 0,
        sw2Draussen: ids1.indexOf('sw2') < 0,
        xDraussen: ids1.indexOf('x') < 0,
        set2: ids2,
        members3: r3.members,
    }));
`);
if (svc) {
    pruefe('a,b + gemeinsamer sw1 sichtbar',       svc.set1, ['a', 'b', 'sw1']);
    pruefe('zwei Mitglieder gezaehlt',             svc.members1, 2);
    pruefe('verbindender Switch kommt dazu',       svc.sw1Drin, true);
    pruefe('Switch mit nur einem Host bleibt weg', svc.sw2Draussen, true);
    pruefe('unbeteiligter Knoten bleibt weg',      svc.xDraussen, true);
    pruefe('kein gemeinsamer Nachbar: nur Hosts',  svc.set2, ['a', 'c']);
    pruefe('fehlender Host zaehlt nicht mit',      svc.members3, 1);
}

// serviceStatusText bildet den echten IT-Service-Status (service.get) auf Text ab.
// Geprueft wird die false-green-Grenze: status 0 ist NICHT "Normal" (SEV_LBL[0]),
// sondern "Not classified"; -1 ist OK; kein Treffer ist "No linked service", nie
// ein gruenes OK. Genau die Verwechslung, vor der CLAUDE.md ("ci:ghost") warnt.
console.log('\n  Service-Status: Abbildung status -> Text\n');
const svst = szenario('service-status', { lang: 'en_US' }, `
    const { serviceStatusText } = await import(${JSON.stringify(MODULE('service-status.js'))});
    console.log(JSON.stringify({
        ok:       serviceStatusText({ matched: true,  status: -1 }).label,
        unclass:  serviceStatusText({ matched: true,  status: 0  }).label,
        average:  serviceStatusText({ matched: true,  status: 3  }).label,
        disaster: serviceStatusText({ matched: true,  status: 5  }).label,
        none:     serviceStatusText({ matched: false, status: -1 }).label,
        noneNull: serviceStatusText(null).label,
        okMatched:   serviceStatusText({ matched: true, status: -1 }).matched,
        noneMatched: serviceStatusText({ matched: false, status: -1 }).matched,
    }));
`);
if (svst) {
    pruefe('status -1 -> OK',                    svst.ok, 'OK');
    pruefe('status 0 -> Not classified',         svst.unclass, 'Not classified');
    pruefe('status 0 NICHT "Normal"',            svst.unclass !== 'Normal', true);
    pruefe('status 3 -> Average',                svst.average, 'Average');
    pruefe('status 5 -> Disaster',               svst.disaster, 'Disaster');
    pruefe('kein Treffer -> No linked service',  svst.none, 'No linked service');
    pruefe('null -> No linked service',          svst.noneNull, 'No linked service');
    pruefe('Treffer matched=true',               svst.okMatched, true);
    pruefe('kein Treffer matched=false',         svst.noneMatched, false);
}

console.log('');
if (fehler > 0) {
    console.error(`✖ ${fehler} Befund(e).`);
    process.exit(1);
}
console.log('✓ Oberflaeche gibt aus, was sie soll.');
