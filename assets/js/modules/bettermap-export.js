// bettermap-export.js — die entdeckte Topologie als Better-Maps-Karte (Maps+) ausgeben.
//
// WARUM
// -----
// Better Maps (julien-penassou/zabbix-bettermap, AGPL) ist ein manueller,
// draw.io-artiger Karten-Editor fuer Zabbix. Unser Modul entdeckt die
// Verkabelung automatisch (LLDP/CDP/SNMP) — das ist genau die Vorarbeit, die
// man in einem Handeditor NICHT noch einmal machen will. Dieser Export ist die
// Bruecke: eine Momentaufnahme der aktuellen Karte (Knoten MIT Positionen und
// LLDP-Kanten) in sein Importformat. Der Benutzer entdeckt einen Standort,
// exportiert ihn und ordnet ihn in Maps+ von Hand nach.
//
// Das ist bewusst der EXPORT (Snapshot), nicht der Sync: er verlangt nichts von
// seinem Code und laeuft rein auf unserer Seite. Der lebende Sync (Merge ueber
// seine MapSave-Action) ist ein spaeterer Schritt — der `source`-Marker unten
// legt dafuer schon die Grundlage.
//
// FORMAT
// ------
// Sein Dokument ist {nodes, links, settings} (sein Export schreibt genau das,
// sein Import liest genau das). Beim Laden merged sein normalizeDoc jeden
// Knoten ueber NODE_DEFAULTS und BEHAELT unbekannte Felder — deshalb ueberlebt
// unser `source`-Marker den Round-Trip. Fehlende Felder (w/h/shape/…) fuellt
// sein Loader selbst, wir lassen sie hier bewusst weg. Der genaue Vertrag
// (Felder, was erhalten bleibt, Icon-Satz) steht in docs/BETTERMAPS-FORMAT.md;
// NT_BM_FORMAT ist seine Versionsnummer und faehrt als `v` im Marker mit.
//
// VORSICHT bei Links: sein `fromPort`/`toPort` sind draw.io-ANKERPUNKTE
// (feste Verbindungspunkte), KEINE Portnamen. Die LLDP-Portnamen gehoeren ins
// `label` der Kante — dort zeigt Maps+ eine Beschriftung am Kabel. fromPort/
// toPort bleiben also auf dem Default (null).

import { collectExportGraph } from './export-graph.js';

// Version unseres Better-Maps-Export-Vertrags. Faehrt als `source.v` je Knoten
// mit (sein Loader behaelt unbekannte Felder), damit ein spaeterer Sync — oder
// eine kuenftige Format-Aenderung auf seiner Seite — erkennbar bleibt, nach
// welchem Vertrag eine Karte erzeugt wurde. Hochzaehlen, wenn sich die Form
// aendert; docs/BETTERMAPS-FORMAT.md fuehrt die Historie.
export const NT_BM_FORMAT = 1;

// NT-Gerätetyp -> Better-Maps-Icon. Sein fester Icon-Satz ist:
// server/switch/router/firewall/cloud/database/vm/storage/pc/camera/ups/
// group/generic/antenna/printer/phone/ap. Wir bilden unsere Typen (icons.js
// TYPE_ICON) darauf ab; `ci:frontend` prueft, dass JEDER TYPE_ICON-Typ hier
// einen Eintrag hat — sonst faellt ein neuer Typ stumm auf 'server' zurueck
// (sichtbarer Default, aber falsch). Darum ist die Map exportiert und das Gate
// vergleicht sie gegen TYPE_ICON. 'ghost' ist ein Extra ohne TYPE_ICON-Partner
// (Ghosts tragen dort bewusst kein Icon, siehe icons.js §9).
export const ICON_MAP = {
    server:     'server',
    firewall:   'firewall',
    router:     'router',
    switch:     'switch',
    wireless:   'ap',
    storage:    'storage',
    camera:     'camera',
    printer:    'printer',
    client:     'pc',
    group:      'group',
    internet:   'cloud',
    hypervisor: 'vm',
    linux:      'server',
    windows:    'server',
    macos:      'pc',
    ups:        'ups',
    homeauto:   'generic',
    mailserver: 'server',
    webserver:  'server',
    container:  'vm',
    monitoring: 'server',
    ghost:      'generic'
};

function bmIcon(type) {
    return ICON_MAP[type] || 'server';
}

// Fremde LLDP/CDP-Portnamen und sysnames koennen Steuerbytes enthalten (so wie
// graphml.js es in xmlText() behandelt). JSON.stringify escapt die zwar gueltig
// als \u00xx — kein Crash —, aber Maps+ zeigt das als Muell im Label. Deshalb
// hier dieselbe C0/C1-Faust: vor der Ausgabe raus. Tab/LF/CR sind in einem
// Kartenlabel ohnehin sinnlos, also fallen die gleich mit.
const STEUER = /[\u0000-\u001F\u007F-\u009F]/g;
function sauber(v) {
    return String(v == null ? '' : v).replace(STEUER, '');
}

// Sein MAP_DEFAULTS — damit die Karte ohne manuelles Nachstellen gleich sinnvoll
// aussieht (Raster an, Kurven-Links, Label unten).
const BM_SETTINGS = {
    grid: true, snap: true, gridSize: 10, background: '',
    refresh: 30, linkStyle: 'curve', labelPos: 'bottom'
};

/**
 * Baut das Better-Maps-Dokument aus der laufenden Cytoscape-Instanz.
 * Gibt null zurueck, wenn es nichts zu exportieren gibt.
 *
 * Knoten und (bereits gegen weggelassene Endpunkte gefilterte) Kanten liefert
 * collectExportGraph — dieselbe Vorstufe wie buildGraphml(): '[!isGroup]' laesst
 * die Gruppen-Aggregate weg, Ghost-Knoten bleiben drin, Positionen fahren mit.
 */
export function buildBetterMap(cy) {
    const g = collectExportGraph(cy);
    if (!g) return null;

    const outNodes = g.nodes.map(function(nd) {
        const d = nd.data;
        const ghost = !!d._isGhost;

        // Nur ein echter Zabbix-Host kann in Maps+ Live-Status fuehren, und
        // Zabbix-hostids sind IMMER rein numerisch. Ghost-Knoten (synthetische
        // Reporter-ID) und der Internet-Knoten (id 'internet_root', siehe
        // build-elements.js) fallen damit zuverlaessig auf hostid '' — sie
        // erscheinen als Icon + Label ohne Status, was korrekt ist: ueber sie
        // ist nichts bekannt.
        const idStr = String(nd.id);
        const istHost = /^\d+$/.test(idStr);

        return {
            id:    nd.id,
            type:  'host',
            x:     nd.x,
            y:     nd.y,
            hostid:   istHost ? idStr : '',
            hostname: sauber(d.host || d.label || ''),
            label:    sauber(d.label || d.host || ''),
            icon:     bmIcon(d.type),
            // Herkunftsmarker: diese Karte stammt aus Network Topology, Vertrag v.
            // Sein Loader behaelt unbekannte Felder bei -> ueberlebt den
            // Round-Trip, und ein spaeterer Sync erkennt daran, was NT "gehoert".
            source: { type: 'nt', v: NT_BM_FORMAT, ghost: ghost }
        };
    });

    const outLinks = [];
    let i = 0;

    g.edges.forEach(function(e) {
        // Selbst-Loop auslassen: GraphML behaelt eine Kante eines Knotens auf
        // sich selbst, auf einer Karte ist sie aber nur Rauschen. (Der Skip
        // gegen weggelassene Knoten steckt schon in collectExportGraph.)
        if (e.source === e.target) return;

        const d = e.data;
        const ps = sauber(d.portSrc || '');
        const pt = sauber(d.portTgt || '');
        // Portnamen ins Kanten-LABEL (nicht in fromPort/toPort, siehe oben).
        const label = (ps || pt) ? (ps + (ps && pt ? ' ↔ ' : '') + pt) : '';

        outLinks.push({ id: 'l' + (i++), from: e.source, to: e.target, label: label });
    });

    return JSON.stringify({
        nodes: outNodes,
        links: outLinks,
        settings: BM_SETTINGS
    });
}
