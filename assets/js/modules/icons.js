// icons.js — Node-Icon-Rendering und Image-Cache.
//
// Erzeugt für jeden Host das vollständige SVG (Severity-Ring + Type-Icon +
// optional Pin/Note/Problem-Badge) als data:image-URL. Cytoscape lädt das
// dann via background-image style.
//
// _imgCache ist nicht exportiert, aber clearImgCache() setzt ihn zurück —
// nötig nach Zustandswechseln (Dark-Mode, Pin-Toggle, Note-Edit), damit das
// nächste makeNodeImage() den Cache nicht aus Versehen wiederverwendet.

import { SEV_COL, grpColor, statusColor } from './severity.js';
import { isDark } from './utils.js';
import { NT_ICON_DS } from './nt-icons.js';

// Geraetetyp -> Tabler-Glyph-Name. Die d-Pfade liegen in nt-icons.js
// (NT_ICON_DS, 24x24-Grid, MIT); glyphGroup() unten zeichnet sie zentriert in
// das 96er-Node-Canvas. Loest die frueheren hand-gezeichneten Pfade ab —
// gleiche Icon-Sprache wie Toolbar/Table/Detail-Panel. Dieselbe Typ->Glyph-
// Zuordnung wie render-table.js/detail-panel.js, damit ein Host auf der KARTE
// und in der TABELLE dasselbe Icon traegt (vorher fielen hypervisor/linux/
// windows/… hier auf 'server' zurueck, waehrend die Tabelle sie korrekt zeigte).
export const TYPE_ICON = {
    server:     'server',
    firewall:   'shield',
    router:     'router',
    switch:     'network',
    wireless:   'wifi',
    storage:    'database',
    camera:     'camera',
    printer:    'printer',
    client:     'device-desktop',
    group:      'stack-2',
    internet:   'cloud',
    hypervisor: 'stack-2',
    linux:      'terminal-2',
    windows:    'brand-windows',
    macos:      'brand-apple',
    ups:        'battery',
    homeauto:   'home',
    mailserver: 'mail',
    webserver:  'world-www',
    container:  'box',
    monitoring: 'chart-bar',
    // Ghost-Knoten (§9) haben BEWUSST kein Icon hier: makeNodeImage wuerde einen
    // Severity-Ring drumherum zeichnen (severity 0 = gruen = "OK"), was bei einem
    // NICHT ueberwachten Geraet die falsche Aussage waere. Sie werden stattdessen
    // per Style gezeichnet (gestrichelter grauer Kreis, render-tech-style.js).
};

// Einen Tabler-Glyph (NT_ICON_DS) als <g> rendern: zentriert auf (cx,cy),
// skaliert. translate(-12,-12) rueckt den Icon-Mittelpunkt (12,12) des
// 24er-Grids auf den Gruppenursprung. Farbe/Opacity/Strichbreite kommen vom
// Aufrufer (SVG erreicht keine CSS-Variable, CLAUDE.md) — so bleibt der
// Theme-im-Cache-Key-Mechanismus intakt. Statische Pfade aus der Map, kein
// Fremdeingabe-Pfad.
function glyphGroup(name, cx, cy, scale, stroke, opacity, strokeWidth) {
    const ds = NT_ICON_DS[name] || NT_ICON_DS.server;
    let paths = '';
    for (let i = 0; i < ds.length; i++) { paths += '<path d="' + ds[i] + '"/>'; }
    return '<g transform="translate(' + cx + ',' + cy + ') scale(' + scale
        + ') translate(-12,-12)" fill="none" stroke="' + stroke
        + '" stroke-width="' + (strokeWidth || 2)
        + '" stroke-linecap="round" stroke-linejoin="round"'
        + (opacity != null ? ' opacity="' + opacity + '"' : '')
        + '>' + paths + '</g>';
}

// Ring-Geometrie
const C = 48, RO = 42, RI = 26;

function pieSlice(r, sDeg, eDeg) {
    if (eDeg <= sDeg + 0.5) return '';
    const S = (sDeg - 90) * Math.PI / 180, E = (eDeg - 90) * Math.PI / 180;
    const large = (eDeg - sDeg) > 180 ? 1 : 0;
    return 'M ' + C + ' ' + C
        + ' L ' + (C + r * Math.cos(S)).toFixed(2) + ' ' + (C + r * Math.sin(S)).toFixed(2)
        + ' A ' + r + ' ' + r + ' 0 ' + large + ' 1 '
        + (C + r * Math.cos(E)).toFixed(2) + ' ' + (C + r * Math.sin(E)).toFixed(2) + ' Z';
}

function trafficPct(d) {
    return !d.traffic ? 0 : Math.min((d.traffic.in + d.traffic.out) / 2e7 * 100, 100);
}
function pingPct(d) {
    return (!d.ping || d.ping <= 0) ? 0 : Math.min(d.ping / 200 * 100, 100);
}

const _imgCache = {};
const _IMG_CACHE_MAX = 500;

function _imgCachePrune() {
    const keys = Object.keys(_imgCache);
    if (keys.length > _IMG_CACHE_MAX) {
        keys.slice(0, 100).forEach(function(k) { delete _imgCache[k]; });
    }
}

// „businessplan"-Glyph (Tabler, outline) als SVG-DOM-Knoten — das Zeichen der
// SLA-Relevanz. Eine Quelle, von KPI-Pille UND Detail-Panel-Badge genutzt,
// damit beide denselben Strich tragen. Bewusst createElementNS statt innerHTML
// (no-unsanitized) und stroke=currentColor-faehig: die Farbe kommt vom Aufrufer,
// damit hell/dunkel am Nutzungsort entschieden wird (CLAUDE.md: SVG erreicht
// keine CSS-Variable). Pfade exakt aus @tabler/icons businessplan.svg (24er Grid).
export function businessplanGlyph(color, size) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size || 15));
    svg.setAttribute('height', String(size || 15));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', color || 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.style.flexShrink = '0';
    ['M16 6m-5 0a5 3 0 1 0 10 0a5 3 0 1 0 -10 0',
     'M11 6v4c0 1.657 2.239 3 5 3s5 -1.343 5 -3v-4',
     'M11 10v4c0 1.657 2.239 3 5 3s5 -1.343 5 -3v-4',
     'M11 14v4c0 1.657 2.239 3 5 3s5 -1.343 5 -3v-4',
     'M7 9h-2.5a1.5 1.5 0 0 0 0 3h1a1.5 1.5 0 0 1 0 3h-2.5',
     'M5 15v1m0 -8v1'].forEach(function(d) {
        const p = document.createElementNS(NS, 'path');
        p.setAttribute('d', d);
        svg.appendChild(p);
    });
    return svg;
}

// Cache komplett leeren — z.B. nach Dark-Mode-Wechsel oder Pin/Note-Änderung,
// wo die Cache-Keys den neuen Zustand noch nicht kennen.
export function clearImgCache() {
    Object.keys(_imgCache).forEach(function(k) { delete _imgCache[k]; });
}

export function makeNodeImage(d) {
    // Dark mode draws differently (light glyph, dark separators, empty
    // quadrants tinted stronger) — so it belongs in the cache key, otherwise
    // the cache still serves the other theme's image after switching.
    const dark = isDark();
    const key = [
        d.id, d.severity, d.cpu, d.memory, d.ping,
        d.traffic ? d.traffic.in : 0, d.traffic ? d.traffic.out : 0,
        d._primaryGroup, d.problems || 0,
        d.pinned ? 1 : 0, d.note ? 1 : 0,
        d.acknowledged ? 1 : 0, d.maintenance ? 1 : 0,
        d.unavailable ? 1 : 0, dark ? 'd' : 'l',
        // WLAN-Client-Zahl (AP-Badge) gehoert in den Schluessel, sonst zeigt der
        // Bild-Cache die alte Zahl nach einer Aenderung.
        (typeof d.wlan_clients === 'number') ? d.wlan_clients : '',
        // Root-Bridge-Marker — sonst behaelt der Bild-Cache die Krone (oder ihr
        // Fehlen) nach einem Wechsel der Wurzel bei.
        d._stpRoot ? 1 : 0,
        // Stack-Badge (×N / Ausfall) — sonst zeigt der Cache die alte Member-Zahl
        // oder verpasst, dass ein Member ausgefallen ist.
        d.stack ? (d.stack.members + ':' + (d.stack.failed == null ? 'x' : d.stack.failed)) : '',
        // Hardware-Gesundheit (Warn-/Crit-Glyph) — sonst behaelt der Cache den
        // alten Zustand nach einem Wechsel bei (gruen->warn->crit).
        d.hw ? d.hw.state : ''
    ].join('|');
    if (_imgCache[key]) return _imgCache[key];

    // Colors that depend on the background. Light: dark icon stroke, white
    // quadrant separators (like the canvas). Dark: light icon stroke,
    // separators in canvas dark — white lines were the loudest thing on the
    // whole node there, while the icon (#475569 on #0f1923) was practically
    // invisible.
    const glyphStroke = dark ? '#e2e8f0' : '#475569';
    const sepStroke   = dark ? '#0d1117' : '#ffffff';
    const haloStroke  = dark ? '#0d1117' : '#ffffff';

    // Offline = Host laut Zabbix unavailable. Severity-basiertes "dead" trifft
    // nur bei worst-case Severity 5 (Disaster) zu — das ist nicht dasselbe wie
    // unreachable. Wir behandeln beide jetzt visuell aehnlich (gedimmt, Severity-
    // Ring grau), aber Offline hat Vorrang im Symbol (Steckersymbol statt
    // Skull-Server damit man "tot" von "Disaster-Trigger" unterscheiden kann).
    const offline = !!d.unavailable;
    const dead = !offline && (d.severity || 0) >= 5;
    const sevCol = offline ? '#9ca3af' : statusColor(d);
    const gc = grpColor(d._primaryGroup);
    const segs = [
        { col: '#3b82f6', val: Math.min(d.cpu    || 0, 100) },
        { col: '#8b5cf6', val: Math.min(d.memory || 0, 100) },
        { col: '#22c55e', val: trafficPct(d) },
        { col: '#f59e0b', val: pingPct(d) },
    ];

    let p = '';
    // Bei Offline werden Pie-Segmente massiv gedimmt — die Werte sind stale
    // (letzter Stand vor Disconnect), sollen optisch aber nicht aktiv wirken.
    // The "empty" quadrants are a faint tint (0.12) in light mode. On the dark
    // canvas that disappears — 0.22 keeps the four fields recognizable without
    // competing with the filled share (0.85).
    const segFillOp  = offline ? (dark ? '0.14' : '0.08') : (dark ? '0.22' : '0.12');
    const segValOp   = offline ? '0.30' : '0.85';
    segs.forEach(function(seg, i) {
        const base = i * 90;
        p += '<path d="' + pieSlice(RO, base, base + 90) + '" fill="' + seg.col + '" fill-opacity="' + segFillOp + '"/>';
        if (seg.val > 1) {
            p += '<path d="' + pieSlice(RO, base, base + seg.val * 0.9) + '" fill="' + seg.col + '" fill-opacity="' + segValOp + '"/>';
        }
        const a = (base - 90) * Math.PI / 180;
        p += '<line x1="' + (C + RI * Math.cos(a)).toFixed(1)
           + '" y1="' + (C + RI * Math.sin(a)).toFixed(1)
           + '" x2="' + (C + RO * Math.cos(a)).toFixed(1)
           + '" y2="' + (C + RO * Math.sin(a)).toFixed(1)
           + '" stroke="' + sepStroke + '" stroke-width="1.5"/>';
    });

    // Severity-Ring bei Offline grau + dashed um klar zu signalisieren dass
    // die Severity stale ist (eingefrorene Trigger vor Disconnect).
    const ringStroke = offline ? '#9ca3af' : (dead ? '#94a3b8' : sevCol);
    const ringOp     = (offline || dead) ? '0.6' : '1';

    // ZWEI KANAELE FUER DIE SEVERITY, NICHT NUR FARBE.
    //
    // Bis 5.3 trug der Ring die Severity ausschliesslich im Farbton. Rechnet
    // man die sechs Stufen in Graustufen um, liegen vier davon fast gleich
    // hell: Normal 0,41 — Info 0,38 — Warning 0,44 — Average 0,33. Wer Rot und
    // Gruen nicht unterscheidet, sieht bei vier von sechs Stufen dasselbe Bild.
    // Erst High (0,23) und Disaster (0,08) heben sich ab — also ausgerechnet
    // die beiden, bei denen ohnehin alles blinkt.
    //
    // Dagegen zwei Kanaele, die ohne Farbe funktionieren:
    //
    //   STAERKE, ueber alle sechs Stufen monoton. Sie ist nebenbei das, was
    //   man ohnehin will — ein schlimmerer Zustand traegt mehr Gewicht.
    //
    //   KERBEN, gezaehlt statt gedeutet: ab Warning bekommt der Ring
    //   severity-1 Luecken, also eine bei Warning bis vier bei Disaster.
    //   Zaehlen ist eindeutig, auch fuer den, der gar keine Farben sieht.
    //   Normal und Info bleiben ununterbrochen, damit eine ruhige Karte ruhig
    //   aussieht und die Luecke wirklich "hier ist etwas" bedeutet.
    //
    // Offline STICHT das: dort bleibt der lange Strich, weil er eine andere
    // Aussage macht (die Severity ist eingefroren, nicht aktuell). Zwei
    // Strichmuster uebereinander waeren nicht mehr lesbar.
    const sev       = Math.min(d.severity || 0, 5);
    const ringWidth = [2, 2.5, 3, 3.5, 4.5, 5.5][sev];

    let ringDash = '';
    if (offline) {
        ringDash = ' stroke-dasharray="6,4"';
    }
    else if (sev >= 2) {
        // Umfang durch Kerbenzahl: gleich verteilte Luecken von 5 px.
        const luecken = sev - 1;
        const umfang  = 2 * Math.PI * RI;
        const strich  = (umfang / luecken) - 5;
        ringDash = ' stroke-dasharray="' + strich.toFixed(1) + ',5"';
    }

    p += '<circle cx="' + C + '" cy="' + C + '" r="' + RI
       + '" fill="' + gc + '" fill-opacity="' + (offline || dead ? '0.08' : (dark ? '0.28' : '0.15'))
       + '" stroke="' + ringStroke + '" stroke-width="' + ringWidth
       + '" opacity="' + ringOp + '"' + ringDash + '/>';

    // Acknowledged-Indikator: dicker grüner Doppel-Außenring um den Severity-Ring.
    // Zeigt: alle aktiven Probleme dieses Hosts wurden bestätigt.
    if (d.acknowledged) {
        p += '<circle cx="' + C + '" cy="' + C + '" r="' + (RI + 4)
           + '" fill="none" stroke="#22c55e" stroke-width="2.5" opacity="0.95"/>';
        p += '<circle cx="' + C + '" cy="' + C + '" r="' + (RI + 7)
           + '" fill="none" stroke="#22c55e" stroke-width="1" stroke-dasharray="3,2" opacity="0.7"/>';
    }

    // Maintenance-Layer: orange-gestrichelter Aussenring, weit genug ausserhalb
    // des Severity-Rings damit er nicht mit dem Acknowledged-Doppelring kollidiert.
    // Der Schraubenschluessel-Badge oben rechts bleibt zusaetzlich erhalten —
    // der Ring signalisiert "Host in Maintenance" sofort auch von weitem.
    if (d.maintenance) {
        p += '<circle cx="' + C + '" cy="' + C + '" r="' + (RI + 10)
           + '" fill="none" stroke="#f59e0b" stroke-width="2"'
           + ' stroke-dasharray="5,3" opacity="0.85"/>';
    }

    if (offline) {
        // Offline-Icon — Type-Icon stark gedimmt + grosses rotes "X" mit weissem
        // Halo druebergelegt damit man den Host-Typ noch erkennt aber sofort
        // sieht "der ist tot". Halo ist noetig weil das X sonst optisch in den
        // Icon-Strichen verschwimmt.
        const name = TYPE_ICON[d.type] || TYPE_ICON.server;
        p += glyphGroup(name, C, C, 0.72, '#9ca3af', '0.32', 1.6);
        // Weisser Halo unter dem roten X — sorgt fuer klare Kanten gegen das
        // darunterliegende Type-Icon.
        p += '<g transform="translate(' + C + ',' + C + ')"'
           + ' stroke="' + haloStroke + '" stroke-width="7" stroke-linecap="round" opacity="0.95">'
           + '<line x1="-15" y1="-15" x2="15" y2="15"/>'
           + '<line x1="15"  y1="-15" x2="-15" y2="15"/>'
           + '</g>';
        // Rotes X als klarer Offline-Indikator
        p += '<g transform="translate(' + C + ',' + C + ')"'
           + ' stroke="#dc2626" stroke-width="4.5" stroke-linecap="round">'
           + '<line x1="-15" y1="-15" x2="15" y2="15"/>'
           + '<line x1="15"  y1="-15" x2="-15" y2="15"/>'
           + '</g>';
    } else if (dead) {
        // "Dead Server"-Icon — gestrichelter Server mit X über CPUs
        p += '<g transform="translate(' + C + ',' + (C - 3) + ') scale(0.62)">'
            + '<path d="M0,-14 a13,10 0 0,1 13,10 L13,4 Q13,9 8,10 L-8,10 Q-13,9 -13,4 L-13,-4 a13,10 0 0,1 13,-10z" fill="#cbd5e1" stroke="#94a3b8" stroke-width="1.5"/>'
            + '<rect x="-9" y="10" width="5" height="5" rx="1" fill="#cbd5e1" stroke="#94a3b8" stroke-width="1.2"/>'
            + '<rect x="-2" y="10" width="5" height="5" rx="1" fill="#cbd5e1" stroke="#94a3b8" stroke-width="1.2"/>'
            + '<rect x="5" y="10" width="5" height="5" rx="1" fill="#cbd5e1" stroke="#94a3b8" stroke-width="1.2"/>'
            + '<path d="M-7,-3 L-4,0 M-4,-3 L-7,0 M4,-3 L7,0 M7,-3 L4,0" stroke="#94a3b8" stroke-width="2" stroke-linecap="round" fill="none"/>'
            + '</g>';
    } else {
        const name = TYPE_ICON[d.type] || TYPE_ICON.server;
        p += glyphGroup(name, C, C, 0.72, glyphStroke, null, 2);
    }

    // Pin-Icon top-left
    if (d.pinned) {
        p += '<circle cx="14" cy="14" r="11" fill="#3b82f6" opacity="0.92" stroke="white" stroke-width="1.2"/>';
        p += '<path d="M14,7 L14,14 M10,10 L18,10 M12,14 L16,14 M14,14 L14,19" stroke="white" stroke-width="1.8" stroke-linecap="round" fill="none"/>';
    }

    // Note-Icon bottom-left
    if (d.note) {
        p += '<rect x="2" y="' + (C * 2 - 24) + '" width="20" height="20" rx="3" fill="#fbbf24" stroke="#d97706" stroke-width="1"/>';
        p += '<line x1="6" y1="' + (C * 2 - 18) + '" x2="18" y2="' + (C * 2 - 18) + '" stroke="#92400e" stroke-width="1.5" stroke-linecap="round"/>';
        p += '<line x1="6" y1="' + (C * 2 - 13) + '" x2="18" y2="' + (C * 2 - 13) + '" stroke="#92400e" stroke-width="1.5" stroke-linecap="round"/>';
        p += '<line x1="6" y1="' + (C * 2 - 8)  + '" x2="14" y2="' + (C * 2 - 8)  + '" stroke="#92400e" stroke-width="1.5" stroke-linecap="round"/>';
    }

    // Problem-Counter Badge top-right
    const prob = d.problems || 0;
    if (prob > 0) {
        const bLabel = prob > 99 ? '99+' : String(prob);
        const bR = bLabel.length > 2 ? 13 : 10;
        const bX = C * 2 - bR - 2;
        const bY = bR + 2;
        p += '<circle cx="' + bX + '" cy="' + bY + '" r="' + bR + '" fill="#ef4444" stroke="white" stroke-width="1.5"/>';
        p += '<text x="' + bX + '" y="' + bY + '" text-anchor="middle" dominant-baseline="central"'
           + ' font-family="sans-serif" font-size="' + (bLabel.length > 2 ? 8 : 10) + '"'
           + ' font-weight="700" fill="white">' + bLabel + '</text>';
    }

    // WLAN-Client-Badge (UniFi-AP): Zahl der verbundenen Clients, UNTEN rechts —
    // nicht oben, wo Problem- und Maintenance-Badge sitzen. Blau (WLAN), damit es
    // sich von der roten Problemzahl abhebt. Nur am wireless-Knoten mit Zahl.
    if (d.type === 'wireless' && typeof d.wlan_clients === 'number') {
        const cLabel = d.wlan_clients > 999 ? '999+' : String(d.wlan_clients);
        const cR = cLabel.length > 2 ? 13 : 10;
        const cX = C * 2 - cR - 2;
        const cY = C * 2 - cR - 2;
        p += '<circle cx="' + cX + '" cy="' + cY + '" r="' + cR + '" fill="#3b82f6" stroke="white" stroke-width="1.5"/>';
        p += '<text x="' + cX + '" y="' + cY + '" text-anchor="middle" dominant-baseline="central"'
           + ' font-family="sans-serif" font-size="' + (cLabel.length > 2 ? 8 : 10) + '"'
           + ' font-weight="700" fill="white">' + cLabel + '</text>';
    }

    // Switch-Stack-Badge "×N" UNTEN rechts: der Knoten ist EIN gezeichneter Host,
    // aber physisch mehrere Einheiten (StackWise/Virtual Chassis/VSF). Neutral-
    // slate, wenn alle Member laufen; amber, wenn ein Member ausgefallen ist
    // (failed>0). failed==null heisst "Zustand nicht gemeldet" -> neutral, kein
    // falscher Alarm. Stacks sind Switches; die WLAN-Badge-Ecke (wireless) ist
    // damit frei. Eine Pille statt Kreis, weil "×12" breiter ist als ein Kreis.
    if (d.stack && d.stack.members >= 2) {
        const sLabel = '×' + (d.stack.members > 99 ? '99+' : d.stack.members);
        const sFail  = (typeof d.stack.failed === 'number') && d.stack.failed > 0;
        const sFill  = sFail ? '#f59e0b' : '#475569';
        const sW = sLabel.length * 6 + 10;
        const sH = 16;
        const sX = C * 2 - sW - 2;
        const sY = C * 2 - sH - 2;
        p += '<rect x="' + sX + '" y="' + sY + '" width="' + sW + '" height="' + sH + '"'
           + ' rx="' + (sH / 2) + '" fill="' + sFill + '" stroke="white" stroke-width="1.5"/>';
        p += '<text x="' + (sX + sW / 2) + '" y="' + (sY + sH / 2) + '" text-anchor="middle"'
           + ' dominant-baseline="central" font-family="sans-serif" font-size="10"'
           + ' font-weight="700" fill="white">' + sLabel + '</text>';
    }

    // Root-Bridge-Marker (STP): kleine Krone oben LINKS. Oben rechts sitzen
    // Problem/Maintenance, unten rechts das WLAN-Badge — die linke obere Ecke
    // ist frei. Lila, damit es sich von Rot (Problem), Orange (Maintenance) und
    // Blau (WLAN) abhebt. Die Wurzel ist der "Koenig" des Spanning-Tree, daher
    // die Krone. Nur am Host, der die Wurzel IST (CIST/VLAN 1).
    if (d._stpRoot) {
        const rR = 10;
        const rX = rR + 2;
        const rY = rR + 2;
        p += '<circle cx="' + rX + '" cy="' + rY + '" r="' + rR + '" fill="#a855f7" stroke="white" stroke-width="1.5"/>';
        // Krone als gefuelltes Polygon: Grundlinie + drei Zacken mit Taelern.
        p += '<g transform="translate(' + rX + ',' + rY + ') scale(0.5)" fill="white" stroke="none">';
        p += '<path d="M -9 5 L -9 -4 L -4 0 L 0 -6 L 4 0 L 9 -4 L 9 5 Z"/>';
        p += '</g>';
    }

    // Maintenance-Badge: oranger Schraubenschlüssel oben rechts. Wenn auch ein
    // Problem-Badge existiert, wird das Maintenance-Badge daneben (weiter links)
    // platziert; sonst an der gleichen Stelle wie das Problem-Badge.
    if (d.maintenance) {
        const mR = 10;
        const mX = prob > 0 ? (C * 2 - 22 - mR - 2) : (C * 2 - mR - 2);
        const mY = mR + 2;
        p += '<circle cx="' + mX + '" cy="' + mY + '" r="' + mR + '" fill="#f59e0b" stroke="white" stroke-width="1.5"/>';
        // Schraubenschluessel: EINE Diagonale als Griff, dazu der offene Kopf.
        //
        // Hier standen zwei gekreuzte Diagonalen — also ein ✕. Der Kommentar
        // sagte "Schraubenschluessel (vereinfacht)", aber die Vereinfachung
        // hatte nichts davon uebrig gelassen. Und ✕ ist auf dieser Karte schon
        // vergeben: es ist der Offline-Indikator. Zwei verschiedene Zustaende
        // trugen damit dasselbe Zeichen, unterschieden allein durch orange
        // gegen rot — ausgerechnet die Paarung, die bei Rot-Gruen-Schwaeche am
        // ehesten zusammenfaellt.
        //
        // Der offene Kopf (Kreisbogen mit Luecke, nicht gefuellt) ist das, was
        // einen Schluessel bei dieser Groesse erkennbar macht; ein gefuellter
        // Punkt sah aus wie ein Nagel.
        p += '<g transform="translate(' + mX + ',' + mY + ') scale(0.62)" stroke="white" stroke-width="2"'
           + ' stroke-linecap="round" stroke-linejoin="round" fill="none">'
           + '<path d="M-1.5,1.5 L5,-5"/>'
           + '<path d="M-2.5,-5.5 A3.6,3.6 0 1 0 -5.5,-2.5"/>'
           + '</g>';
    }

    // Hardware-Gesundheits-Glyph: Warn-Dreieck UNTEN LINKS (die letzte freie
    // Ecke — Krone oben links, Problem/Maintenance oben rechts, Stack/WLAN unten
    // rechts). Nur bei warn(1)/crit(2); ok braucht kein Zeichen, und unknown(-1)
    // zeichnet NICHTS — ein als unbekannt gemeldeter Sensor ist keine Aussage
    // ueber Gesundheit (Geist-Linie: nicht gruen faerben, aber auch nicht
    // alarmieren). Ein Dreieck, nicht der Badge-Kreis der anderen Ecken: das
    // universelle Warnzeichen trennt den HW-Zustand sichtbar von Problem (roter
    // Kreis) und Maintenance (amber Schraubenschluessel). Amber warn, rot crit.
    if (d.hw && (d.hw.state === 1 || d.hw.state === 2)) {
        const hFill = d.hw.state === 2 ? '#ef4444' : '#f59e0b';
        const hH = 11;                 // halbe Hoehe/Breite
        const hX = hH + 3;             // Mitte X (unten links)
        const hY = C * 2 - hH - 3;     // Mitte Y
        // Gefuelltes Dreieck (Spitze oben) mit weisser Kontur, dazu ein weisses
        // Ausrufezeichen (Strich + Punkt).
        p += '<path d="M ' + hX + ' ' + (hY - hH)
           + ' L ' + (hX + hH) + ' ' + (hY + hH * 0.85)
           + ' L ' + (hX - hH) + ' ' + (hY + hH * 0.85) + ' Z"'
           + ' fill="' + hFill + '" stroke="white" stroke-width="1.5" stroke-linejoin="round"/>';
        p += '<line x1="' + hX + '" y1="' + (hY - hH * 0.35) + '" x2="' + hX + '" y2="' + (hY + hH * 0.25) + '"'
           + ' stroke="white" stroke-width="2" stroke-linecap="round"/>';
        p += '<circle cx="' + hX + '" cy="' + (hY + hH * 0.6) + '" r="1.3" fill="white"/>';
    }

    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + (C * 2) + '" height="' + (C * 2) + '">' + p + '</svg>';
    const url = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg)));
    // Echte LRU: bei Re-Insert mit gleichem Key vorher loeschen, sonst bleibt
    // der alte Eintrag wegen JS-Object-Insertion-Order weiter "ganz vorne"
    // und der Prune-Algorithmus schmeisst falsche Eintraege raus.
    if (_imgCache[key]) delete _imgCache[key];
    _imgCache[key] = url;
    _imgCachePrune();
    return url;
}
