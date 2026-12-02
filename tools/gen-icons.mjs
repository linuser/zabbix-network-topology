#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
//
// gen-icons.mjs — die im Modul genutzten Tabler-Outline-Glyphen (MIT) in ein
// gebuendeltes ES-Modul extrahieren.
//
// WARUM SO
// --------
// Zabbix laeuft oft air-gapped, und das Modul installiert OHNE Node (das
// Bundle ist eingecheckt). Also kein Webfont, kein CDN: nur die wenigen
// genutzten Glyphen werden aus @tabler/icons (devDependency, MIT) tree-shaken
// und als d-Pfade in assets/js/modules/nt-icons.js geschrieben — eingecheckt,
// damit ein Production-Install ohne Node weiter funktioniert. Laeuft in
// `npm run build` vor esbuild.
//
// FORMAT: je Icon ein ARRAY der d-Attribute (NT_ICON_DS). So nutzen es beide
// Render-Stile ohne Doppelquelle: nticon() baut daraus den SVG-String (Toolbar/
// Table), und die DOM-Bauer (icons.js Node-Icons, render-mgmt.js) legen pro d
// ein <path> an bzw. haengen die d-Pfade in ihr eigenes zentriertes 24er-Grid.
//
// Die SVG-Quelle ist die OEFFENTLICHE MIT-Variante aus npm, NICHT ein gekauftes
// Premium-/Personal-Bundle — so ist die Provenienz im AGPL-Repo eindeutig MIT.
// MIT-Hinweis steht in THIRD-PARTY-LICENSES.md.
//
// Neuer Glyph: Namen unten in ICONS eintragen, dann `npm run build`. Fehlt der
// Name im Paket, bricht der Generator ab (faengt Tippfehler).
//
// Aufruf: node tools/gen-icons.mjs

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'node_modules/@tabler/icons/icons/outline');

// Whitelist — NUR was das Modul tatsaechlich nutzt (tree-shake). Sortiert, damit
// die erzeugte Datei deterministisch bleibt (sonst Diff-Rauschen).
const ICONS = [
    // Toolbar/Menü-Chrome: Undo/Redo, Menü-Chevron, Schliessen
    'arrow-back-up', 'arrow-forward-up', 'chevron-down', 'x',
    // Table: Row-Actions + Fallback
    'alert-triangle', 'chart-line', 'help-circle', 'list-details', 'settings',
    // Geraete-Typen (Table-TYPE-Spalte, Karten-Nodes, Mgmt-Tab, Widget):
    'battery', 'box', 'brand-apple', 'brand-windows', 'camera', 'chart-bar',
    'cloud', 'database', 'device-desktop', 'ghost', 'home', 'mail', 'network',
    'printer', 'router', 'server', 'shield', 'stack-2', 'terminal-2', 'wifi',
    'world', 'world-www',
].slice().sort();

// Aus einem Tabler-SVG die d-Attribute der sichtbaren Pfade ziehen. Der erste
// Path ist ein transparenter 24x24-Rahmen (stroke="none" ... fill="none") — nur
// eine Groessenangabe, visuell nichts; der fliegt raus.
function pathDs(svg) {
    const m = /<svg[^>]*>([\s\S]*?)<\/svg>/.exec(svg);
    if (!m) { throw new Error('kein <svg> gefunden'); }
    const inner = m[1].replace(/<path\s+stroke="none"[^>]*\/>/g, '');
    const out = [];
    const re = /<path[^>]*\sd="([^"]*)"[^>]*\/>/g;
    let p;
    while ((p = re.exec(inner)) !== null) { out.push(p[1]); }
    return out;
}

const DS_BY_NAME = {};
ICONS.forEach((name) => {
    let svg;
    try {
        svg = readFileSync(join(SRC, name + '.svg'), 'utf8');
    }
    catch {
        throw new Error('Icon fehlt in @tabler/icons: "' + name
            + '" — ist die devDependency installiert (npm install)?');
    }
    const ds = pathDs(svg);
    if (!ds.length) { throw new Error('Icon "' + name + '" hat keine Pfade'); }
    DS_BY_NAME[name] = ds;
});
const entries = ICONS.map((name) =>
    '    ' + JSON.stringify(name) + ': ' + JSON.stringify(DS_BY_NAME[name]) + ',');

const out = '// ERZEUGT aus @tabler/icons (MIT, Pawel Kuna) von tools/gen-icons.mjs'
    + ' — nicht hier bearbeiten.\n'
    + '// Je Glyph das Array der d-Attribute (Outline, 24x24-Grid). Tree-shaken +\n'
    + '// lokal gebuendelt (kein Webfont, kein CDN).\n'
    + '// Neuer Glyph: Namen in tools/gen-icons.mjs ergaenzen, dann `npm run build`.\n'
    + 'export const NT_ICON_DS = {\n'
    + entries.join('\n') + '\n'
    + '};\n\n'
    + '// Ein Tabler-Glyph als inline-SVG-String. currentColor folgt der Textfarbe\n'
    + '// (Token/Theme), damit das Icon dem Hell/Dunkel-Modus folgt. Der Inhalt\n'
    + '// stammt aus der statischen Map oben — kein Fremdeingabe-Pfad.\n'
    + 'export function nticon(name, size) {\n'
    + '    var ds = NT_ICON_DS[name] || [];\n'
    + '    var inner = \'\';\n'
    + '    for (var i = 0; i < ds.length; i++) { inner += \'<path d="\' + ds[i] + \'"/>\'; }\n'
    + '    var s = (+size) || 16;\n'
    + '    return \'<svg xmlns="http://www.w3.org/2000/svg" width="\' + s + \'" height="\' + s\n'
    + '        + \'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"\'\n'
    + '        + \' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"\'\n'
    + '        + \' focusable="false" style="display:inline-block;vertical-align:-0.15em">\'\n'
    + '        + inner + \'</svg>\';\n'
    + '}\n';

writeFileSync(join(ROOT, 'assets/js/modules/nt-icons.js'), out);
console.log('nt-icons.js: ' + ICONS.length + ' Glyphen geschrieben (Tabler MIT)');

// ── Topology-Widget mit denselben Node-Glyphen versorgen ────────────────────
// Das Widget (widgets/widget/) ist ES5 und kann nt-icons.js nicht importieren
// (jsLoader). Also denselben Pfad-Datensatz als ES5-Block zwischen Markern in
// widget.class.js injizieren — so koennen die Pfade NICHT von NT_ICON_DS driften
// (ci:parity bewacht den Block zusaetzlich). Nur die vom Widget-Policy-MAP
// genutzten Glyphen.
const WIDGET_ICONS = [
    'battery', 'box', 'brand-apple', 'brand-windows', 'camera', 'chart-bar',
    'cloud', 'database', 'device-desktop', 'home', 'mail', 'network', 'printer',
    'router', 'server', 'shield', 'stack-2', 'terminal-2', 'wifi', 'world-www',
].slice().sort();
const missingW = WIDGET_ICONS.filter((n) => !DS_BY_NAME[n]);
if (missingW.length) {
    throw new Error('Widget-Node-Glyph fehlt in der ICONS-Whitelist: ' + missingW.join(', '));
}
const wEntries = WIDGET_ICONS.map((n) =>
    '            ' + JSON.stringify(n) + ': ' + JSON.stringify(DS_BY_NAME[n]) + ',');
const wBlock = '        var DS = {\n' + wEntries.join('\n') + '\n        };';

const WIDGET_FILE = join(ROOT, 'widgets/widget/assets/js/widget.class.js');
let wsrc = readFileSync(WIDGET_FILE, 'utf8');
const wre = /(^[ \t]*\/\/ <<nt-widget-icons>>[^\n]*\n)[\s\S]*?(^[ \t]*\/\/ <<\/nt-widget-icons>>)/m;
if (!wre.test(wsrc)) {
    throw new Error('Marker <<nt-widget-icons>> nicht in widget.class.js gefunden');
}
wsrc = wsrc.replace(wre, (full, start, end) => start + wBlock + '\n' + end);
writeFileSync(WIDGET_FILE, wsrc);
console.log('widget.class.js: ' + WIDGET_ICONS.length + ' Node-Glyphen injiziert');
