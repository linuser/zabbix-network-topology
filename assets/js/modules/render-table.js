// render-table.js — Tabellen-Ansicht ähnlich Nagios Service-Status-Details:
//
// Jede Zeile = ein Host. Spalten:
//   Status, Host, Type, Hostgroup, IP, CPU, Memory, Ping, # Probleme
//
// Filter-Bar oben:
//   - Status-Pills (OK/Info/Warn/Avg/High) — togglebar, Default alle an
//   - Hostgroup-Dropdown — falls mehrere Gruppen
//   - Freie Textsuche (sucht in Host, IP, Type)
//
// Klick-Verhalten:
//   - Klick auf Zeile (außer Hostname-Link) → Detail-Panel rechts
//   - Klick auf Hostname → Zabbix Latest-Data in neuem Tab
//
// Sortierung: Klick auf Spalten-Header. Default: Status-DESC (kritischste oben).

import { esc, fmt, aggregateValues, isDark, hostEditUrl, paintAdaptive } from './utils.js';
import { SEV_COL, SEV_LBL, grpColor, statusLabel, statusColor } from './severity.js';
import { meta as qualiMeta, QUALITY } from './quality.js';
import { t } from './i18n.js';
import { fetchItemsPivot, buildPivotToolbar, renderPivotTable } from './items-pivot.js';
import { parseQuery, matchQuery, nodeToQueryFields } from './query.js';
import { loadSnapshot, computeDiff, formatSnapshotAge } from './diff-mode.js';
import { loadFilterPresets, saveFilterPresets, loadGhostMode } from './storage.js';
import { injectGhostNodes } from './build-elements.js';
import { ghostRequestItems, createGhostHosts, createResultText,
         confirmText } from './ghost-create.js';
import { toast } from './toast.js';
import { NT_TABLE_MODE_KEY, NT_ITEMS_PATTERN_KEY, NT_ITEMS_HIDE_EMPTY_KEY,
         NT_ITEMS_HEATMAP_KEY } from './storage.js';
import { showDetail } from './detail-panel.js';
import { nticon } from './nt-icons.js';

// Geraetetyp -> Tabler-Icon-Name (nticon rendert daraus inline-SVG). Loest den
// fruehen Emoji-Mix ab, der je OS/Browser anders aussah. Konsistent mit der
// TYPE_INFO-Map in detail-panel.js (dort mit Label + Farbe).
const TYPE_ICON = {
    firewall: 'shield', router: 'router', switch: 'network',
    wireless: 'wifi', server: 'server', storage: 'database',
    hypervisor: 'stack-2', camera: 'camera', printer: 'printer',
    client: 'device-desktop',
    ups: 'battery', homeauto: 'home', mailserver: 'mail',
    webserver: 'world-www', container: 'box', monitoring: 'chart-bar',
    linux: 'terminal-2', windows: 'brand-windows', macos: 'brand-apple',
    internet: 'world',
    ghost: 'ghost',
};
const TYPE_LBL = {
    firewall: 'Firewall', router: 'Router', switch: 'Switch',
    wireless: 'WAP', server: 'Server', storage: 'Storage',
    hypervisor: 'Hypervisor', camera: t('table.type.camera'), printer: t('table.type.printer'),
    client: t('table.type.client'),
    ups: t('table.type.ups'), homeauto: 'Smart Home', mailserver: 'Mail',
    webserver: 'Web', container: 'Container', monitoring: 'Monitoring',
    linux: 'Linux', windows: 'Windows', macos: 'macOS', internet: 'Internet',
    ghost: t('table.type.ghost'),
};

// "Haengt an": an welchem Geraet und an welchem Port steckt diese Zeile.
//
// WARUM DAS HIER STEHT UND NICHT AUF DER KARTE
// --------------------------------------------
// Die Frage, mit der Leute dieses Modul suchen, ist nicht "wie sieht mein
// Netz aus", sondern "an welchem Port haengt das Ding" — der Access Point
// ist tot und soll per PoE neu gestartet werden. Auf der Karte beantwortet
// das seit 5.4.0 der Klick auf das Geraet. Als Spalte wird daraus eine
// Patchliste, die sich sortieren, filtern und ausdrucken laesst.
//
// Infrastruktur nach Typ, nicht nach Faehigkeiten: an einem Switch haengt
// etwas, an einem Server nicht. Meldet ein Server trotzdem einen Nachbarn,
// ist das eine Verbindung, aber kein Uplink — solche Eintraege kommen
// deshalb hinter die Infrastruktur, nicht weg.
//
// Access Points fehlen hier BEWUSST, obwohl sie Netzgeraete sind: sie haengen
// an einem Switch, nicht umgekehrt. Stuenden sie drin, waere die Antwort fuer
// einen Access-Switch "haengt an lab-ap-01" — richtig verkabelt, falsch
// herum gelesen.
const UPLINK_INFRA = { switch: 1, router: 1, firewall: 1 };

// hostid => [{ nb, port, stale }, ...], beste Antwort zuerst.
let _uplinks = {};
// Die Knoten MIT Geistern. _renderNodes haelt bewusst die rohen
// Referenzen (damit ein erneutes Rendern nicht auf bereits injizierten
// Daten aufsetzt) — wer die Geister braucht, braucht diese hier.
let _nodesMitGeistern = [];
// Der Knopf "N Hosts anlegen" — gemerkt, damit er nach jedem Filterwechsel
// nachgefuehrt werden kann.
let _geisterKnopf = null;

/**
 * Welche Geister stehen GERADE in der Tabelle?
 *
 * Immer frisch berechnet, nie gemerkt. Eine Beschriftung, die eine andere
 * Zahl nennt als die Tabelle zeigt, ist schlimmer als keine — und genau das
 * ist in diesem Projekt schon einmal passiert (der Collapse-Knopf sagte
 * "off (921)", waehrend 921 Knoten eingeklappt waren).
 */
function sichtbareGeister() {
    return (_nodesMitGeistern || [])
        .filter(function(n) { return n._isGhost && passesFilter(n); });
}

/** Beschriftung und Sichtbarkeit des Knopfes an den Filter anpassen. */
function geisterKnopfNachfuehren() {
    if (!_geisterKnopf) return;
    const n = sichtbareGeister().length;
    _geisterKnopf.style.display = n ? '' : 'none';
    if (n) _geisterKnopf.textContent = '\u2795 ' + t('ghost.create.btn', { n: n });
}

export function buildUplinks(nodes, edges) {
    const byId = {};
    (nodes || []).forEach(function(n) { byId[String(n.id)] = n; });
    const out = {};
    (edges || []).forEach(function(e) {
        if (e._type === 'hosts' || e.kind === 'hosts' || e._isInternetEdge
                || e._type === 'manual') {
            return;
        }
        const a = String(e.source || e.from || '');
        const b = String(e.target || e.to || '');
        if (!byId[a] || !byId[b] || a === b) return;
        const ports = e.ports || {};
        // NUR EINE RICHTUNG BEI GEISTERN.
        //
        // Ein Geist haengt am Melder, nicht umgekehrt: er ist ein Blatt, das
        // sich selbst nicht meldet. Stuende er im Uplink des Switches, waere
        // die Antwort fuer den Switch "haengt an <unbekanntes Geraet>" —
        // richtig verkabelt und falsch herum gelesen. Dieselbe Begruendung
        // wie bei den Access Points in UPLINK_INFRA oben.
        //
        // Die Richtung wird am KNOTEN entschieden, nicht an source/target:
        // welches Ende die Kante vorne traegt, ist eine Eigenschaft des
        // Kantenbauers und keine Zusicherung an diese Stelle.
        let paare = [[a, b], [b, a]];
        if (e._isGhostEdge) {
            const aGeist = !!(byId[a] && byId[a]._isGhost);
            const bGeist = !!(byId[b] && byId[b]._isGhost);
            // Zwei Geister aneinander gibt es nicht (ein Geist meldet nichts,
            // es braucht immer einen ueberwachten Melder) — und falls doch,
            // ist "haengt an" fuer beide ohne Aussage.
            if (aGeist === bGeist) return;
            paare = aGeist ? [[a, b]] : [[b, a]];
        }
        paare.forEach(function(paar) {
            const ich = paar[0], nb = paar[1];
            (out[ich] = out[ich] || []).push({
                nb: nb,
                name: String(byId[nb].label || byId[nb].host || nb),
                // Der Port am GEGENUEBER — "wo muss ich hin, um das Kabel zu
                // ziehen". Der eigene Port steht im Detail-Panel.
                port: String(ports[nb] || ''),
                stale: !!e.stale,
                infra: UPLINK_INFRA[(byId[nb].type || '')] ? 1 : 0,
            });
        });
    });
    Object.keys(out).forEach(function(hid) {
        out[hid].sort(function(x, y) {
            if (x.infra !== y.infra) return y.infra - x.infra;
            if (!!x.stale !== !!y.stale) return x.stale ? 1 : -1;
            if (!!x.port !== !!y.port) return x.port ? -1 : 1;
            return x.name.localeCompare(y.name, undefined, { numeric: true });
        });
    });
    return out;
}

/**
 * Text der Spalte: "lab-sw-01 \u00b7 Gi1/0/8". Leer, wenn nichts bekannt ist.
 * Exportiert, damit ci:frontend die Aussage ohne Browser lesen kann — sie ist
 * der eigentliche Inhalt dieser Spalte, der Rest ist Auszeichnung.
 */
export function uplinkText(hid) {
    const l = _uplinks[String(hid)];
    if (!l || !l.length) return '';
    return l[0].port ? l[0].name + ' \u00b7 ' + l[0].port : l[0].name;
}

/**
 * Eine CSV-Zelle. Stand als lokale Funktion in _exportPivotCsv und wird jetzt
 * von zwei Exporten gebraucht — eine zweite Kopie waere eine zweite Stelle,
 * an der die Formel-Neutralisierung vergessen werden kann.
 *
 * CSV-Formel-Injection: eine Zelle, die mit = + - @ oder Tab/CR beginnt,
 * fuehren Excel und LibreOffice als Formel aus ("=cmd|..." als sichtbarer
 * Hostname). Ein fuehrendes ' macht sie zu Text. Reine Zahlen (auch negative
 * wie -12.5) bleiben unangetastet.
 */
function csvCell(s) {
    s = String(s == null ? '' : s);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
    // RFC 4180: Anfuehrungszeichen verdoppeln, bei Komma/Quote/Umbruch klammern
    if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
}

// Filter-State (lebt in dieser Modul-Closure, persistiert nicht zwischen Tab-Wechseln)
let _filterStatuses = new Set([0, 1, 2, 3, 4, 5]);  // alle Severities default an
// Mehrfach-Gruppenfilter: alle gesetzten Gruppen werden AND-verknuepft
// (Host muss in ALLEN selektierten Gruppen sein). Leer = keine Einschraenkung.
// Match laeuft ueber n.groups[], nicht n._primaryGroup — ein Host kann in
// mehreren Zabbix-Gruppen sein (z.B. "Kunde X" + "proxy").
let _filterGroups = new Set();
let _filterText = '';
// Vorgeparster Query-AST — wird beim Input-Change aus _filterText gebaut
// (in query.js). passesFilter() ruft matchQuery() statt pro Host neu zu
// parsen. null = kein Filter aktiv.
let _filterQuery = null;

// Built-in Filter-Presets (read-only). User-eigene liegen in localStorage
// via storage.js loadFilterPresets/saveFilterPresets.
// filter-Shape: { sev?: int[], groups?: string[], text?: string,
//                 offline?: bool, sort?: string, sortDir?: 'asc'|'desc' }
// undefined-Felder fallen auf Defaults zurueck wenn das Preset angewendet wird.
const BUILTIN_FILTER_PRESETS = [
    { name: t('table.preset.all'),            builtin: true, filter: {} },
    { name: t('table.preset.only_firewalls'), builtin: true, filter: { text: 'type:firewall' }},
    { name: t('table.preset.only_servers'),   builtin: true, filter: { text: 'type:server'   }},
    { name: t('table.preset.only_switches'),  builtin: true, filter: { text: 'type:switch'   }},
    { name: t('table.preset.only_storage'),   builtin: true, filter: { text: 'type:storage'  }},
    { name: t('table.preset.only_offline'),   builtin: true, filter: { offline: true }},
    { name: 'Disaster',      builtin: true, filter: { sev: [5] }},
    { name: 'Crit + High',   builtin: true, filter: { sev: [4, 5] }},
];

// Wrap/nodes/edges-Refs damit die Preset-Anwendung den vollen renderTable
// triggern kann (Filter-Bar wird neu gebaut). Werden bei jedem renderTable
// gesetzt.
let _renderWrap = null;
// Ein einziger Document-Close-Handler fuers Preset-Popup; vor Neu-Anlegen
// entfernt (buildFilterBar laeuft bei jedem renderTable) — sonst Listener-Leak.
let _tblDocClose = null;
let _renderNodes = null;
let _renderEdges = null;

// Setzt alle Filter-Felder gemaess Preset.filter und triggert vollen Re-Render.
// Fehlt ein Feld im Preset → Default-Wert (alle Sev an, keine Gruppen, kein Text,
// nicht offline-only, Sortierung severity desc).
function _applyFilterPreset(preset) {
    const f = (preset && preset.filter) || {};
    _filterStatuses    = new Set(Array.isArray(f.sev) ? f.sev : [0,1,2,3,4,5]);
    _filterGroups      = new Set(Array.isArray(f.groups) ? f.groups : []);
    _filterText        = typeof f.text === 'string' ? f.text : '';
    _reparseTokens();
    _filterOfflineOnly = !!f.offline;
    _sortCol           = typeof f.sort === 'string' ? f.sort : 'severity';
    _sortDir           = (f.sortDir === 'asc' || f.sortDir === 'desc') ? f.sortDir : 'desc';
    if (_renderWrap && _renderNodes) renderTable(_renderWrap, _renderNodes, _renderEdges || []);
}

// Sammelt den aktuellen Filter-State als Preset-filter-Objekt.
function _currentFilterState() {
    const f = {};
    const sev = Array.from(_filterStatuses).sort();
    if (sev.length !== 6) f.sev = sev;                         // nur wenn nicht alle 6
    if (_filterGroups.size > 0) f.groups = Array.from(_filterGroups).sort();
    if (_filterText) f.text = _filterText;
    if (_filterOfflineOnly) f.offline = true;
    if (_sortCol && _sortCol !== 'severity') f.sort = _sortCol;
    if (_sortDir && _sortDir !== 'desc') f.sortDir = _sortDir;
    return f;
}

// Baut den Inhalt des Preset-Dropdowns neu auf — getrennt nach Built-ins
// und User-eigenen, plus "Aktuelle speichern" am Ende.
function _rebuildPresetPop(pop, theme) {
    pop.innerHTML = '';
    function row(label, color, onClick) {
        const r = document.createElement('div');
        r.style.cssText = 'padding:5px 10px;cursor:pointer;font-size:12px;color:'
            + (color || theme.text) + ';border-radius:3px;display:flex;align-items:center;gap:8px';
        // textContent statt innerHTML: der Helfer ist damit selbst sicher, egal
        // was Aufrufer uebergeben — kein esc() an jeder Aufrufstelle noetig.
        r.textContent = label;
        r.addEventListener('mouseenter', function() { r.style.background = theme.head; });
        r.addEventListener('mouseleave', function() { r.style.background = ''; });
        r.addEventListener('click', function(e) { e.stopPropagation(); pop.style.display = 'none'; onClick(); });
        return r;
    }
    function header(text) {
        const h = document.createElement('div');
        h.textContent = text;
        h.style.cssText = 'padding:6px 10px 2px;font-size:10px;color:' + theme.sub
            + ';text-transform:uppercase;letter-spacing:0.05em;font-weight:700';
        return h;
    }
    pop.appendChild(header(t('table.preset.builtin')));
    BUILTIN_FILTER_PRESETS.forEach(function(p) {
        pop.appendChild(row(p.name, theme.text, function() { _applyFilterPreset(p); }));
    });
    const user = loadFilterPresets();
    if (user.length > 0) {
        pop.appendChild(header(t('table.preset.custom')));
        user.forEach(function(p) {
            const r = document.createElement('div');
            r.style.cssText = 'padding:5px 10px;cursor:pointer;font-size:12px;color:' + theme.text
                + ';border-radius:3px;display:flex;align-items:center;gap:8px';
            r.innerHTML = '<span style="flex:1">' + esc(p.name) + '</span>'
                + '<span data-del="1" title="' + esc(t('table.preset.delete')) + '" style="color:' + theme.subSoft
                + ';padding:0 4px;cursor:pointer">×</span>';
            r.addEventListener('mouseenter', function() { r.style.background = theme.head; });
            r.addEventListener('mouseleave', function() { r.style.background = ''; });
            r.addEventListener('click', function(e) {
                e.stopPropagation();
                if (e.target.dataset && e.target.dataset.del) {
                    if (!confirm(t('table.preset.delete_confirm', { name: p.name }))) return;
                    const arr = loadFilterPresets().filter(function(x) { return x.name !== p.name; });
                    saveFilterPresets(arr);
                    _rebuildPresetPop(pop, theme);
                    return;
                }
                pop.style.display = 'none';
                _applyFilterPreset(p);
            });
            pop.appendChild(r);
        });
    }
    const sep = document.createElement('div');
    sep.style.cssText = 'height:1px;background:' + theme.borderSoft + ';margin:4px 0';
    pop.appendChild(sep);
    pop.appendChild(row(t('table.preset.save_current'), theme.accent, function() {
        const name = prompt(t('table.preset.name_prompt'));
        if (!name || !name.trim()) return;
        const arr = loadFilterPresets().filter(function(x) { return x.name !== name.trim(); });
        arr.push({ name: name.trim(), filter: _currentFilterState() });
        saveFilterPresets(arr);
    }));
}

// Vorberechneter Diff-State (siehe diff-mode.js). Wird beim rerenderTable
// aus dem aktuellen Snapshot + den aktuellen realNodes erzeugt. Pro Host-Row
// schlagen wir nach ob er als "neu/up/down" markiert werden muss.
let _diff = null;
let _filterOfflineOnly = false;  // Toggle "nur Offline-Hosts zeigen"
let _sortCol = 'severity';
let _sortDir = 'desc';

// Mode: 'hosts' = Standard-Tabelle, 'items' = Pivot-Tabelle
let _tableMode = 'hosts';
// Letztes verwendetes Pattern für die Items-Pivot (über Mode-Wechsel persistent)
let _itemsPattern = 'vfs.fs.size[*,pused]';
let _itemsData = null;
// Items-Modus-spezifische Filter/Sortierung (analog Hosts-Modus aber für Pivot)
let _itemsSearch = '';     // Hostname-Filter (Query-Syntax wie Hosts-Modus)
let _itemsQuery  = null;   // vorgeparster AST aus _itemsSearch
let _itemsSortCol = '';    // '' = Hostname-Sort (default)
let _itemsSortDir = 'desc';
let _itemsHideEmpty = false;   // Toggle: leere Hosts/Items ausblenden
let _itemsHeatmap = false;     // Toggle: Heatmap-Coloring an/aus

// Persistente State-Restoration aus localStorage
try {
    const m = localStorage.getItem(NT_TABLE_MODE_KEY);
    if (m === 'hosts' || m === 'items') _tableMode = m;
    const p = localStorage.getItem(NT_ITEMS_PATTERN_KEY);
    if (p) _itemsPattern = p;
    const he = localStorage.getItem(NT_ITEMS_HIDE_EMPTY_KEY);
    if (he === '1') _itemsHideEmpty = true;
    const hm = localStorage.getItem(NT_ITEMS_HEATMAP_KEY);
    if (hm === '1') _itemsHeatmap = true;
} catch (e) {}

// URL-Bookmark: Filter/Sort/Mode in der URL persistieren, sodass die aktuelle
// Tabellen-Sicht teilbar ist (z.B. Slack-Link mit vorgefiltertem Kunden).
// Prefix "t_" damit andere Tabs (Tech/Geo) ihre URL-Params spaeter ohne
// Kollision dazupacken koennen. URL-Sync laeuft bei jedem renderTable()/
// rerenderTable() — passive Updates ueber history.replaceState() ohne neuen
// Browser-History-Eintrag.
//
// Format:
//   t_sev=0,1,3       — aktive Severities (omit wenn alle 0..5)
//   t_g=Kunde,proxy   — selektierte Gruppen (omit wenn leer)
//   t_q=router -mt    — Such-Tokens (omit wenn leer)
//   t_off=1           — "nur Offline" (omit wenn aus)
//   t_sort=cpu        — Sort-Spalte (omit wenn default "severity")
//   t_sdir=asc        — Sort-Richtung (omit wenn default "desc")
//   t_mode=items      — Tabellen-Modus (omit wenn default "hosts")
const URL_KEYS = {
    sev: 't_sev', group: 't_g', q: 't_q', off: 't_off',
    sort: 't_sort', sdir: 't_sdir', mode: 't_mode',
};

function _urlSync() {
    if (typeof window === 'undefined' || !window.history) return;
    const p = new URLSearchParams(window.location.search);
    // Severities: nur schreiben wenn nicht vollstaendig (=Default)
    if (_filterStatuses.size > 0 && _filterStatuses.size < 6) {
        p.set(URL_KEYS.sev, Array.from(_filterStatuses).sort().join(','));
    } else {
        p.delete(URL_KEYS.sev);
    }
    if (_filterGroups.size > 0) {
        p.set(URL_KEYS.group, Array.from(_filterGroups).sort().join(','));
    } else {
        p.delete(URL_KEYS.group);
    }
    if (_filterText) p.set(URL_KEYS.q, _filterText); else p.delete(URL_KEYS.q);
    if (_filterOfflineOnly) p.set(URL_KEYS.off, '1'); else p.delete(URL_KEYS.off);
    if (_sortCol && _sortCol !== 'severity') p.set(URL_KEYS.sort, _sortCol); else p.delete(URL_KEYS.sort);
    if (_sortDir && _sortDir !== 'desc') p.set(URL_KEYS.sdir, _sortDir); else p.delete(URL_KEYS.sdir);
    if (_tableMode === 'items') p.set(URL_KEYS.mode, 'items'); else p.delete(URL_KEYS.mode);
    const q = p.toString();
    const newUrl = window.location.pathname + (q ? '?' + q : '') + window.location.hash;
    if (newUrl !== window.location.pathname + window.location.search + window.location.hash) {
        window.history.replaceState(null, '', newUrl);
    }
}

function _urlRestore() {
    if (typeof window === 'undefined' || !window.location) return;
    const p = new URLSearchParams(window.location.search);
    const sev = p.get(URL_KEYS.sev);
    if (sev !== null) {
        _filterStatuses = new Set();
        sev.split(',').forEach(function(s) {
            const n = parseInt(s, 10);
            if (n >= 0 && n <= 5) _filterStatuses.add(n);
        });
        // Edge-Case: leerer/ungueltiger Param → Default wiederherstellen
        if (_filterStatuses.size === 0) _filterStatuses = new Set([0, 1, 2, 3, 4, 5]);
    }
    const grp = p.get(URL_KEYS.group);
    if (grp) grp.split(',').forEach(function(g) { if (g) _filterGroups.add(g); });
    const q = p.get(URL_KEYS.q);
    if (q) { _filterText = q; _reparseTokens(); }
    if (p.get(URL_KEYS.off) === '1') _filterOfflineOnly = true;
    const sc = p.get(URL_KEYS.sort);
    if (sc) _sortCol = sc;
    const sd = p.get(URL_KEYS.sdir);
    if (sd === 'asc' || sd === 'desc') _sortDir = sd;
    const md = p.get(URL_KEYS.mode);
    if (md === 'items') _tableMode = 'items';
}

// URL-Params einmalig beim Modul-Init lesen — laeuft VOR dem ersten
// renderTable(), damit der initiale Render schon den richtigen Filter hat.
_urlRestore();

// Theme — Zabbix-native Farb-Palette. Light-Mode matcht Zabbix' .list-table
// Defaults (helle BG, dunkler Text, Blau-Accent #0275b8). Dark-Mode bleibt
// vorerst eigenstaendig (Zabbix Dark hat nicht komplett standardisierte Tokens
// fuer Module). border-radius wird im Code generell auf 2-3px reduziert
// damit es flach/Zabbix-konform wirkt — siehe RADIUS-Konstante unten.
export function mkTheme(dark) {
    if (dark) {
        return {
            bg:           '#0d1117',
            surface:      '#161b22',
            head:         '#1c2128',
            hover:        '#1f242c',
            stripe:       '#13181f',
            border:       '#30363d',
            borderSoft:   '#21262d',
            text:         '#e6edf3',
            textStrong:   '#f0f6fc',
            sub:          '#8b949e',
            subSoft:      '#6e7681',
            link:         '#4f9bdb',
            accent:       '#0275b8',
            inputBg:      '#0d1117',
            actionBg:     '#21262d',
            actionBorder: '#30363d',
            actionText:   '#c9d1d9',
            detailBg:     '#0d1117',
            detailText:   '#e6edf3',
            counterText:  '#8b949e',
            problemBg:    'rgba(229,55,66,0.18)',
            problemText:  '#e57280',
        };
    }
    return {
        bg:           '#ffffff',
        surface:      '#ffffff',
        head:         '#f6fafd',     // Zabbix list-table thead
        hover:        '#eaf6fb',     // Zabbix row hover
        stripe:       '#fbfdfe',
        border:       '#dfe4e7',     // Zabbix table-border
        borderSoft:   '#ebeef0',
        text:         '#1f2c33',     // Zabbix body text
        textStrong:   '#000000',
        sub:          '#768d99',     // Zabbix muted text
        subSoft:      '#a4afb5',
        link:         '#0275b8',     // Zabbix anchor color
        accent:       '#0275b8',     // Zabbix primary blue
        inputBg:      '#ffffff',
        actionBg:     '#f4f6f7',
        actionBorder: '#dfe4e7',
        actionText:   '#1f2c33',
        detailBg:     '#fafbfc',
        detailText:   '#1f2c33',
        counterText:  '#768d99',
        problemBg:    'rgba(229,55,66,0.13)',
        problemText:  '#e53742',     // Zabbix critical red
    };
}

// Border-Radius-Konstanten — Zabbix nutzt flache Ecken, max 2-3px.
const NT_R = {
    sm: '2px',    // Inputs, Buttons
    md: '3px',    // Containers
    pill: '11px', // Status-/Severity-Pills (bleiben rund)
};

function buildBaseUrl() {
    const p = window.location.pathname;
    const i = p.indexOf('/zabbix.php');
    return i > 0 ? p.substring(0, i + 1) : '/';
}

// Fehlender Wert in einer Zelle: ein gedaempftes "\u2014" mit Hover-Titel
// "nicht erfasst" (quality.js), NICHT die gemessene 0. In einer Tabelle mit
// tausenden Zeilen waere ein voller Chip Clutter \u2014 der Strich bleibt das
// Tabellen-Idiom, aber in der Unknown-Farbe und mit erklaerendem Titel, damit
// "nicht erfasst" nicht wie ein gesunder Nullwert aussieht.
function fehltZelle() {
    return '<span style="color:' + qualiMeta(QUALITY.UNKNOWN).cssVar
        + '" title="' + esc(t('quality.unknown')) + '">\u2014</span>';
}

function fmtPct(v) {
    if (v === null || v === undefined || isNaN(v)) return fehltZelle();
    return Math.round(v) + '%';
}

function fmtMs(v) {
    if (v === null || v === undefined || isNaN(v) || v < 0) return fehltZelle();
    return v.toFixed(1) + ' ms';
}

// Proxy-Info als Tooltip-Text. Drei Fälle:
//   - Host hängt direkt am Server: "Server (kein Proxy)"
//   - Host hängt an Proxy-Group: "Proxy-Group: <name>"
//   - Host hängt an einzelnem Proxy: "Proxy: <name>"
//   - Host an Proxy + Group beides bekannt: "Proxy: <name> [grp:<group>]"
function proxyTooltip(n) {
    const pn = n.proxy_name || '';
    const pg = n.proxy_group_name || '';
    if (!pn && !pg) return t('table.proxy.none');
    if (pn && pg)   return t('table.proxy.with_group', { name: pn, group: pg });
    if (pn)         return t('table.proxy.name', { name: pn });
    return t('table.proxy.group', { name: pg });
}

// Bits/s in lesbare Einheit. Backend liefert die Werte in bps (bits/s),
// wir zeigen Kbps/Mbps/Gbps an.
function fmtBps(bps) {
    if (bps === null || bps === undefined || isNaN(bps) || bps < 0) return '\u2014';
    if (bps < 1000) return Math.round(bps) + ' bps';
    if (bps < 1e6)  return (bps / 1000).toFixed(1) + ' Kbps';
    if (bps < 1e9)  return (bps / 1e6).toFixed(1) + ' Mbps';
    return (bps / 1e9).toFixed(2) + ' Gbps';
}

// Alter eines Problems als kompakte Einheit ("5m", "3h", "2d").
// clock = Unix-Sekunden vom Backend.
function fmtAge(clock) {
    if (!clock || clock <= 0) return '';
    const sec = Math.max(0, Math.floor(Date.now() / 1000) - clock);
    if (sec < 60)    return sec + 's';
    if (sec < 3600)  return Math.floor(sec / 60) + 'm';
    if (sec < 86400) return Math.floor(sec / 3600) + 'h';
    return Math.floor(sec / 86400) + 'd';
}

// Detail-Row mit den einzelnen Problemen eines Hosts.
// colspan deckt alle Spalten ab. Aufklapp-Toggle in der Probleme-Zelle der
// Haupt-Row schiebt diese Zeile direkt darunter ein/aus.
function buildProblemDetailRow(n, colspan, theme) {
    const list = n.problem_list || [];
    if (list.length === 0) {
        return '<tr class="nt-prob-detail" data-host-id="' + esc(String(n.id)) + '">'
            + '<td colspan="' + colspan + '" '
            + 'style="padding:14px 18px 14px 22px;background:' + theme.detailBg
            + ';border-bottom:1px solid ' + theme.borderSoft
            + ';color:' + theme.subSoft + ';font-size:12px">'
            + esc(t('table.no_detail_data')) + '</td></tr>';
    }
    let body = '';
    list.forEach(function(p) {
        const sev = p.severity || 0;
        const col = SEV_COL[sev] || theme.subSoft;
        const lbl = SEV_LBL[sev] || '';
        const age = fmtAge(p.clock);
        body += '<div style="display:flex;align-items:center;gap:10px;padding:5px 0;'
            + 'font-size:12.5px;line-height:1.4">'
            + '<span style="display:inline-block;width:9px;height:9px;border-radius:50%;'
            +     'background:' + col + ';flex-shrink:0;box-shadow:0 0 0 2px ' + col + '22"></span>'
            + '<span style="color:' + col + ';font-weight:600;font-size:11px;'
            +     'text-transform:uppercase;letter-spacing:0.04em;min-width:64px">'
            +     esc(lbl) + '</span>'
            + '<span style="flex:1;color:' + theme.detailText
            +     ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap">'
            +     esc(p.name || '') + '</span>'
            + (p.acknowledged
                ? '<span title="' + esc(t('table.prob.acked')) + '" style="color:#16a34a;font-size:11px;'
                    + 'font-weight:700;flex-shrink:0">\u2714</span>'
                : '')
            + (age
                ? '<span style="color:' + theme.subSoft + ';font-size:11px;font-family:'
                    + 'ui-monospace,SFMono-Regular,Menlo,monospace;flex-shrink:0;min-width:42px;'
                    + 'text-align:right">' + esc(age) + '</span>'
                : '')
            + '</div>';
    });
    return '<tr class="nt-prob-detail" data-host-id="' + esc(String(n.id)) + '">'
        + '<td colspan="' + colspan + '" '
        + 'style="padding:10px 18px 14px 38px;background:' + theme.detailBg
        + ';border-bottom:1px solid ' + theme.borderSoft + '">' + body + '</td></tr>';
}

function passesFilter(n) {
    // "Nur Offline" laeuft VOR den anderen Filtern: wenn aktiv und Host
    // online ist -> rausfiltern. Severity-Pills werden ignoriert in dem Modus
    // (sonst widerspricht sich's wenn der User bei Offline-Filter alle
    // Severities deaktiviert haette).
    if (_filterOfflineOnly) {
        if (!n.unavailable) return false;
    } else {
        if (!_filterStatuses.has(n.severity || 0)) return false;
    }
    // Mehrfach-Gruppenfilter: Host muss in ALLEN selektierten Gruppen sein
    // (Schnittmenge). Match ueber n.groups[] statt _primaryGroup — Hosts
    // koennen in mehreren Gruppen sein (z.B. Kunde + proxy).
    if (_filterGroups.size > 0) {
        const hostGroups = n.groups || [];
        let allFound = true;
        for (const g of _filterGroups) {
            if (hostGroups.indexOf(g) < 0) { allFound = false; break; }
        }
        if (!allFound) return false;
    }
    // Query-Suche (parser in query.js): AND/OR/NOT mit Field-Prefixen.
    //   "router"                  → match irgendwo
    //   "host:router"             → match nur in host/label
    //   "host:a OR host:b"        → OR
    //   "(host:a OR host:b) type:switch"
    //   "-group:wartung"          → negativ
    if (_filterQuery) {
        if (!matchQuery(_filterQuery, nodeToQueryFields(n))) return false;
    }
    return true;
}

// Re-parst _filterText in einen Query-AST (oder null bei leerer Eingabe).
// Wird vom Suchfeld-Input gerufen damit passesFilter() pro Host nur
// noch matchQuery() laufen muss.
function _reparseTokens() {
    _filterQuery = parseQuery(_filterText);
}

function compare(a, b) {
    const dir = _sortDir === 'desc' ? -1 : 1;
    let av, bv;
    switch (_sortCol) {
        case 'host':     av = (a.label || '').toLowerCase(); bv = (b.label || '').toLowerCase(); break;
        case 'type':     av = (a.type  || '').toLowerCase(); bv = (b.type  || '').toLowerCase(); break;
        case 'group':    av = (a._primaryGroup || '').toLowerCase(); bv = (b._primaryGroup || '').toLowerCase(); break;
        case 'ip':       av = a.ip || ''; bv = b.ip || ''; break;
        // Ohne Uplink ganz nach hinten, egal in welcher Richtung sortiert
        // wird: eine Patchliste beantwortet "wo steckt es", und Zeilen ohne
        // Antwort sind dort nie das Gesuchte.
        case 'uplink':   av = (a._uplinkText || '\uffff').toLowerCase();
                         bv = (b._uplinkText || '\uffff').toLowerCase(); break;
        case 'cpu':      av = (a.cpu == null ? -1 : a.cpu); bv = (b.cpu == null ? -1 : b.cpu); break;
        case 'memory':   av = (a.memory == null ? -1 : a.memory); bv = (b.memory == null ? -1 : b.memory); break;
        case 'ping':     av = (a.ping == null ? 1e9 : a.ping); bv = (b.ping == null ? 1e9 : b.ping); break;
        // Traffic-Sortierung: Summe in+out (gibt einen sinnvollen "Lasttreiber"-Sort)
        case 'traffic':  av = ((a.traffic && a.traffic.in)  || 0) + ((a.traffic && a.traffic.out)  || 0);
                         bv = ((b.traffic && b.traffic.in)  || 0) + ((b.traffic && b.traffic.out)  || 0); break;
        case 'problems': av = a.problems || 0; bv = b.problems || 0; break;
        case 'severity':
        default:         av = a.severity || 0; bv = b.severity || 0; break;
    }
    if (av < bv) return -1 * dir;
    if (av > bv) return  1 * dir;
    return 0;
}

/**
 * Die sichtbare Hosts-Tabelle als CSV — gefiltert und sortiert wie auf dem
 * Schirm, nicht der Rohbestand.
 *
 * WOFUER
 * ------
 * Mit der Spalte "Connected to" ist diese Tabelle eine Patchliste: welches
 * Geraet haengt an welchem Switch, an welchem Port. Genau die will man
 * ausdrucken und gegen die Dokumentation halten — und dafuer muss sie aus
 * dem Browser heraus. Den CSV-Knopf gab es bisher nur im Items-Modus.
 *
 * Geraet und Port stehen in ZWEI Spalten, anders als in der Tabelle: dort
 * ist "lab-sw-01 · Gi1/0/8" eine Zeile zum Lesen, in einer Tabellenkalkulation
 * will man nach Switch gruppieren und nach Port sortieren.
 */
function exportHostsCsv() {
    const text = hostsCsv((_renderNodes || []).filter(passesFilter).sort(compare));
    const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href = url;
    a.download = 'nt-hosts-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.csv';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

/**
 * Der Inhalt der Datei — ohne DOM, damit ci:frontend ihn lesen kann. Was in
 * einer exportierten Datei steht, ist genauso Ausgabe der Oberflaeche wie
 * das, was auf dem Schirm steht, und niemand sieht es beim Hinsehen.
 */
export function hostsCsv(nodes, uplinks) {
    const ups = uplinks || _uplinks;
    const kopf = ['Status', 'Host', 'Type', 'Group', 'IP',
                  'Connected to', 'Port', 'Last seen here',
                  'CPU %', 'Memory %', 'Ping ms', 'Traffic in bps', 'Traffic out bps',
                  'Problems'];
    const zeilen = [kopf.map(csvCell).join(',')];
    nodes.forEach(function(n) {
        const up = (ups[String(n.id)] || [])[0] || {};
        const tr = n.traffic || {};
        zeilen.push([
            // Ueber statusLabel: ein Geist traegt severity 0, weil ueber ihn
            // nichts BEKANNT ist — nicht, weil alles in Ordnung waere. Eine
            // CSV wird weitergegeben und gegen die Dokumentation gehalten,
            // dort wirkt "Normal" noch mehr wie eine Messung.
            statusLabel(n, t('detail.ghost.status')),
            n.label || n.host || '',
            TYPE_LBL[n.type] || n.type || '',
            n._primaryGroup || '',
            n.ip || '',
            up.name || '',
            up.port || '',
            // Ein alternder Eintrag ist die Antwort auf "wo hing es zuletzt".
            // In der Tabelle sagt das eine kleine Uhr; in einer Datei muss es
            // ein Wert sein, nach dem sich filtern laesst.
            up.stale ? 'yes' : '',
            n.cpu == null ? '' : n.cpu,
            n.memory == null ? '' : n.memory,
            n.ping == null ? '' : n.ping,
            tr.in  == null ? '' : Math.round(tr.in),
            tr.out == null ? '' : Math.round(tr.out),
            n.problems || 0,
        ].map(csvCell).join(','));
    });
    return zeilen.join('\n') + '\n';
}

function buildFilterBar(nodes, groupNames, theme) {
    const bar = document.createElement('div');
    bar.id = 'nt-table-filterbar';
    bar.style.cssText = 'display:flex;align-items:center;gap:8px;padding:6px 10px;'
        + 'background:' + theme.head + ';border-bottom:1px solid ' + theme.border
        + ';flex-wrap:wrap';

    // Mode-Toggle: "Hosts" / "Items" — Zabbix-flach, sharp corners.
    const modeWrap = document.createElement('div');
    modeWrap.style.cssText = 'display:inline-flex;border:1px solid ' + theme.border
        + ';border-radius:' + NT_R.sm + ';overflow:hidden;background:' + theme.surface;
    const mkModeBtn = function(id, lbl) {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.mode = id;
        b.textContent = lbl;
        const active = _tableMode === id;
        b.style.cssText = 'padding:3px 12px;border:none;cursor:pointer;font-size:12px;'
            + 'font-weight:600;font-family:inherit;'
            + 'transition:background 0.12s,color 0.12s;'
            + 'background:' + (active ? theme.accent : 'transparent')
            + ';color:' + (active ? '#ffffff' : theme.sub);
        modeWrap.appendChild(b);
        return b;
    };
    mkModeBtn('hosts', 'Hosts');
    mkModeBtn('items', 'Items');
    bar.appendChild(modeWrap);

    // Im Items-Modus: nur Mode-Toggle anzeigen, keine Status/Group/Suche-Filter.
    // Die Pivot-Toolbar (Preset + Pattern + Apply) wird separat ins
    // tableArea gerendert.
    if (_tableMode === 'items') {
        return bar;
    }

    // Status-Pills
    const sevWrap = document.createElement('div');
    sevWrap.style.cssText = 'display:flex;gap:4px;align-items:center';
    const sevLabel = document.createElement('span');
    sevLabel.textContent = 'Status:';
    sevLabel.style.cssText = 'font-size:12px;color:' + theme.sub
        + ';font-weight:600;margin-right:2px';
    sevWrap.appendChild(sevLabel);

    [0, 1, 2, 3, 4, 5].forEach(function(sev) {
        const pill = document.createElement('button');
        pill.type = 'button';
        const active = _filterStatuses.has(sev);
        pill.dataset.sev = String(sev);
        pill.textContent = '\u25CF ' + SEV_LBL[sev];
        // Bei aktivem "Nur Offline"-Filter sind die Severity-Pills disabled,
        // damit klar ist dass sie gerade keinen Effekt haben.
        const dimmed = _filterOfflineOnly;
        pill.style.cssText = 'padding:2px 8px;border:1px solid '
            + (active ? SEV_COL[sev] : theme.border)
            + ';background:' + (active ? SEV_COL[sev] + '22' : theme.surface)
            + ';color:' + (active ? SEV_COL[sev] : theme.subSoft)
            + ';border-radius:' + NT_R.pill + ';font-size:11px;font-weight:600;cursor:pointer;'
            + 'transition:all 0.12s;font-family:inherit'
            + (dimmed ? ';opacity:0.4;pointer-events:none' : '');
        sevWrap.appendChild(pill);
    });
    bar.appendChild(sevWrap);

    // "Nur Offline"-Toggle neben den Severity-Pills
    const offBtn = document.createElement('button');
    offBtn.type = 'button';
    offBtn.id = 'nt-table-offline-only';
    offBtn.textContent = '\u25CF Offline';
    offBtn.title = t('table.offline_only_tip');
    const _setOffStyle = function() {
        const active = _filterOfflineOnly;
        offBtn.style.cssText = 'padding:2px 8px;border:1px solid '
            + (active ? '#e53742' : theme.border)
            + ';background:' + (active ? 'rgba(229,55,66,0.13)' : theme.surface)
            + ';color:' + (active ? '#e53742' : theme.subSoft)
            + ';border-radius:' + NT_R.pill + ';font-size:11px;font-weight:600;'
            + 'cursor:pointer;transition:all 0.12s;font-family:inherit;'
            + 'margin-left:6px';
    };
    _setOffStyle();
    bar.appendChild(offBtn);

    // Hostgroup-Filter — Multi-Select via Chip-Row + Add-Dropdown.
    // AND-Semantik: Host muss in ALLEN selektierten Gruppen sein. Dropdown
    // listet nur Gruppen die noch nicht selektiert sind. Chips haben (×)
    // zum Entfernen.
    if (groupNames.length >= 2) {
        const grpWrap = document.createElement('div');
        grpWrap.style.cssText = 'display:flex;gap:6px;align-items:center;flex-wrap:wrap';

        const grpLabel = document.createElement('span');
        grpLabel.textContent = t('table.filter.group');
        grpLabel.style.cssText = 'font-size:12px;color:' + theme.sub + ';font-weight:600';
        grpWrap.appendChild(grpLabel);

        // Aktive Gruppen als Chips (jeweils mit × zum Entfernen)
        const activeGroups = Array.from(_filterGroups).sort();
        activeGroups.forEach(function(g) {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.dataset.removeGroup = g;
            chip.style.cssText = 'display:inline-flex;align-items:center;gap:4px;'
                + 'padding:2px 4px 2px 8px;border:1px solid ' + theme.accent
                + ';border-radius:' + NT_R.pill + ';background:' + theme.accent + '22;'
                + 'color:' + theme.accent + ';font-size:11px;font-weight:600;'
                + 'cursor:pointer;font-family:inherit';
            chip.innerHTML = esc(g) + '<span style="font-size:13px;line-height:1;opacity:0.7">×</span>';
            grpWrap.appendChild(chip);
        });

        const grpSel = document.createElement('select');
        grpSel.id = 'nt-table-group';
        grpSel.style.cssText = 'padding:3px 6px;border:1px solid ' + theme.border
            + ';border-radius:' + NT_R.sm + ';font-size:12px;background:' + theme.surface
            + ';color:' + theme.text + ';font-family:inherit;cursor:pointer';
        const optAll = document.createElement('option');
        optAll.value = '';
        const remaining = groupNames.length - _filterGroups.size;
        optAll.textContent = _filterGroups.size > 0
            ? t('table.group.add', { n: remaining })
            : t('table.group.all', { n: groupNames.length });
        grpSel.appendChild(optAll);
        groupNames.forEach(function(g) {
            if (_filterGroups.has(g)) return;   // schon als Chip aktiv
            const opt = document.createElement('option');
            opt.value = g;
            opt.textContent = g;
            grpSel.appendChild(opt);
        });
        grpWrap.appendChild(grpSel);
        bar.appendChild(grpWrap);
    }

    // Filter-Preset-Dropdown — Built-ins + User-eigene. Klick auf Preset
    // wendet Severities/Gruppen/Text/Offline/Sort an. "Aktuelle speichern"
    // legt ein User-Preset mit dem aktuellen Filter-State an.
    const presetWrap = document.createElement('div');
    presetWrap.id = 'nt-table-preset-wrap';
    presetWrap.style.cssText = 'position:relative;display:inline-block';
    const presetBtn = document.createElement('button');
    presetBtn.type = 'button';
    presetBtn.style.cssText = 'padding:3px 8px;border:1px solid ' + theme.border
        + ';border-radius:' + NT_R.sm + ';font-size:12px;background:' + theme.surface
        + ';color:' + theme.text + ';font-family:inherit;cursor:pointer';
    presetBtn.textContent = 'Preset ▾';
    presetWrap.appendChild(presetBtn);
    const presetPop = document.createElement('div');
    presetPop.id = 'nt-table-preset-pop';
    presetPop.style.cssText = 'display:none;position:absolute;top:100%;left:0;z-index:9000;'
        + 'background:' + theme.surface + ';border:1px solid ' + theme.border
        + ';border-radius:' + NT_R.sm + ';box-shadow:0 6px 20px rgba(0,0,0,0.14);'
        + 'min-width:200px;max-height:340px;overflow:auto;padding:4px;margin-top:4px';
    presetWrap.appendChild(presetPop);
    bar.appendChild(presetWrap);

    presetBtn.addEventListener('click', function(e) {
        e.stopPropagation();
        const open = presetPop.style.display === 'block';
        presetPop.style.display = open ? 'none' : 'block';
        if (!open) _rebuildPresetPop(presetPop, theme);
    });
    if (_tblDocClose) document.removeEventListener('click', _tblDocClose);
    _tblDocClose = function(e) {
        if (!presetWrap.contains(e.target)) presetPop.style.display = 'none';
    };
    document.addEventListener('click', _tblDocClose);

    // Suche — flach, kein Lupen-Glyph (Zabbix nutzt das nicht), schmaler Focus.
    const search = document.createElement('input');
    search.id = 'nt-table-search';
    search.type = 'text';
    search.placeholder = t('table.search.placeholder');
    search.title = t('table.search.help');
    search.value = _filterText;
    search.style.cssText = 'padding:3px 8px;border:1px solid ' + theme.border
        + ';border-radius:' + NT_R.sm + ';font-size:12px;width:240px;background:' + theme.inputBg
        + ';color:' + theme.text + ';font-family:inherit;outline:none;'
        + 'transition:border-color 0.12s';
    search.addEventListener('focus', function() {
        this.style.borderColor = theme.accent;
    });
    search.addEventListener('blur', function() {
        this.style.borderColor = theme.border;
    });
    bar.appendChild(search);

    // CSV der sichtbaren Zeilen. Im Items-Modus gibt es das laengst; hier
    // fehlte es, seit es diese Tabelle gibt.
    const csvBtn = document.createElement('button');
    csvBtn.type = 'button';
    csvBtn.id = 'nt-table-csv';
    csvBtn.textContent = '\u2b07 CSV';
    csvBtn.title = t('table.csv_tip');
    csvBtn.style.cssText = 'padding:3px 8px;border:1px solid ' + theme.border
        + ';border-radius:' + NT_R.sm + ';font-size:12px;background:' + theme.surface
        + ';color:' + theme.text + ';font-family:inherit;cursor:pointer';
    csvBtn.addEventListener('click', exportHostsCsv);
    bar.appendChild(csvBtn);

    // ── Aus den sichtbaren Geistern Hosts machen ───────────────────────────
    //
    // KEINE AUSWAHL MIT KAESTCHEN, sondern der Filter, den diese Tabelle
    // ohnehin hat. "port:lab-sw-01" eingeben, nachsehen, was dasteht, dann
    // druecken — dieselbe Bedienung wie beim CSV-Export daneben, und es gibt
    // keinen zweiten Zustand, der von dem abweichen koennte, was man sieht.
    //
    // Der Knopf wird IMMER gebaut und per display ein- und ausgeblendet: er
    // muss sich beim Filtern nachfuehren lassen, und die Werkzeugleiste wird
    // dabei nicht neu gebaut.
    if (window.NT_CONFIG && window.NT_CONFIG.can_edit) {
        const mkBtn = document.createElement('button');
        mkBtn.type = 'button';
        mkBtn.id = 'nt-table-mkhosts';
        mkBtn.title = t('ghost.create.btn_tip');
        mkBtn.style.cssText = 'padding:3px 8px;border:1px solid ' + theme.border
            + ';border-radius:' + NT_R.sm + ';font-size:12px;background:' + theme.surface
            + ';color:' + theme.text + ';font-family:inherit;cursor:pointer';
        mkBtn.addEventListener('click', function() {
            const cfg = window.NT_CONFIG || {};
            const grp = (cfg.selected_groupids || [])[0];
            if (!grp) { toast(t('ghost.create.nogroup'), 'warn'); return; }
            // BEIM KLICK NEU BERECHNET, nicht aus einer Closure: angelegt
            // wird, was in diesem Moment in der Tabelle steht.
            const items = ghostRequestItems(sichtbareGeister().map(function(n) {
                return { node: n, uplink: (_uplinks[String(n.id)] || [])[0] };
            }));
            if (!items.length) { toast(t('ghost.create.none'), 'warn'); return; }
            const grpName = (cfg.selected_group_names || [])[0] || String(grp);
            if (!window.confirm(confirmText(items, grpName))) return;
            mkBtn.disabled = true;
            createGhostHosts(items, grp).then(function(res) {
                mkBtn.disabled = false;
                if (res && res.error) {
                    toast(t('ghost.create.failed', { why: String(res.error) }), 'warn');
                    return;
                }
                const schief = res && res.failed && res.failed.length;
                toast(createResultText(res), schief ? 'warn' : 'ok');
            }).catch(function(e) {
                mkBtn.disabled = false;
                toast(t('ghost.create.failed', {
                    why: (e && e.message) ? e.message : '?'
                }), 'warn');
            });
        });
        bar.appendChild(mkBtn);
        _geisterKnopf = mkBtn;
        geisterKnopfNachfuehren();
    }

    // Counter rechts
    const counter = document.createElement('div');
    counter.id = 'nt-table-count';
    counter.style.cssText = 'margin-left:auto;font-size:12px;color:' + theme.counterText
        + ';font-weight:600;letter-spacing:0.02em';
    bar.appendChild(counter);

    return bar;
}

// Kleines Badge das vor der Severity-Pille einer Diff-relevanten Zeile
// erscheint. + (cyan) fuer neue Hosts, ↑ (rot) fuer schlimmere Severity,
// ↓ (gruen) fuer bessere. Leerstring wenn kein Diff aktiv ist.
function _diffBadgeHtml(id) {
    if (!_diff) return '';
    const sid = String(id);
    const base = 'display:inline-block;width:14px;height:14px;line-height:14px;'
        + 'border-radius:50%;color:#fff;font-size:10px;font-weight:700;'
        + 'text-align:center;margin-right:5px;vertical-align:middle';
    if (_diff.new.has(sid)) {
        return '<span title="' + esc(t('table.diff.new')) + '" style="' + base + ';background:#06b6d4">+</span>';
    }
    if (_diff.up.has(sid)) {
        const ch = _diff.sevByHost.get(sid);
        const tt = ch ? ('Severity: ' + ch.old + ' → ' + ch.now) : t('table.diff.worse');
        return '<span title="' + esc(tt) + '" style="' + base + ';background:#dc2626">↑</span>';
    }
    if (_diff.down.has(sid)) {
        const ch = _diff.sevByHost.get(sid);
        const tt = ch ? ('Severity: ' + ch.old + ' → ' + ch.now) : t('table.diff.better');
        return '<span title="' + esc(tt) + '" style="' + base + ';background:#16a34a">↓</span>';
    }
    return '';
}

/**
 * Zelleninhalt der Uplink-Spalte. Gibt '' zurueck, wenn nichts bekannt ist —
 * der Aufrufer setzt dann den Gedankenstrich.
 */
function uplinkCell(n, theme) {
    const l = _uplinks[String(n.id)];
    if (!l || !l.length) return '';
    const erste = l[0];
    const rest  = l.length - 1;
    const alle  = l.map(function(u) {
        return (u.name || u.nb) + (u.port ? ' \u00b7 ' + u.port : '')
             + (u.stale ? ' (' + t('table.uplink.stale') + ')' : '');
    }).join('\n');
    let html = '<span title="' + esc(alle) + '">'
        + esc(erste.name || String(erste.nb))
        + (erste.port
            ? ' <span style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;'
                + 'color:' + theme.textStrong + '">' + esc(erste.port) + '</span>'
            : '')
        + '</span>';
    // Eine alternde Kante heisst: zuletzt hier gesehen. Genau der Fall, fuer
    // den diese Spalte gebaut ist — das Geraet ist tot, der Port ist die
    // Frage. Er darf deshalb nicht so aussehen wie eine lebende Angabe.
    if (erste.stale) {
        html += ' <span title="' + esc(t('table.uplink.stale')) + '" style="color:'
             + theme.subSoft + ';font-size:11px">\u23f1</span>';
    }
    if (rest > 0) {
        html += ' <span style="color:' + theme.subSoft + ';font-size:11px">'
             + esc(t('table.uplink.more', { n: rest })) + '</span>';
    }
    return html;
}

// Exportiert, damit ci:frontend die AUSGABE lesen kann statt eines
// Hilfsbegriffs darueber: ob eine Zeile Links nach Zabbix traegt, steht
// nur im erzeugten HTML, und genau dort sass der Fehler.
export function rowHtml(n, baseUrl, theme) {
    // Ein Geist ist kein Host: keine Severity, keine Metriken, keine Links
    // nach Zabbix. Dieselbe Behandlung wie im Detail-Panel (istGeist dort) —
    // wer eines von beiden aendert, soll das andere mitbedenken.
    const istGeist = !!n._isGhost;
    const sev = n.severity || 0;
    // Farbe und Text ueber den gemeinsamen Ort — siehe severity.js. Der
    // Geisterzweig unten ersetzt die Pille zwar ohnehin, aber die Entscheidung
    // soll hier gar nicht erst zweimal getroffen werden koennen.
    const sevCol = statusColor(n);
    const sevLbl = statusLabel(n, t('detail.ghost.status'));
    const ti = nticon(TYPE_ICON[n.type] || 'help-circle', 15);
    const tl = TYPE_LBL[n.type] || (n.type || t('table.type.unknown'));
    const grp = n._primaryGroup || '';
    const grpCol = grp ? grpColor(grp) : theme.subSoft;
    // Zabbix-tighter Density (war 11x14, Zabbix list-table nutzt ca. 5x8).
    // Mono-Font fuer numerische Spalten + tabular-nums fuer perfekte Alignment.
    const cellPad   = 'padding:5px 8px';
    const cellPadR  = cellPad + ';text-align:right';
    const monoFam   = 'ui-monospace,SFMono-Regular,Menlo,Consolas,monospace';
    const monoNum   = 'font-family:' + monoFam + ';font-variant-numeric:tabular-nums';
    const hostId = encodeURIComponent(n.id);
    const latestUrl = window.location.origin + baseUrl
        + 'zabbix.php?action=latest.view&filter_set=1&hostids%5B%5D=' + hostId;
    const probUrl   = window.location.origin + baseUrl
        + 'zabbix.php?action=problem.view&filter_set=1&hostids%5B%5D=' + hostId;
    const chartsUrl = window.location.origin + baseUrl
        + 'zabbix.php?action=charts.view&filter_set=1&filter_hostids%5B%5D=' + hostId;
    const editUrl   = hostEditUrl(window.location.origin + baseUrl, { hostid: n.id });

    // Traffic: aus net.if-Items vom Backend, sind in n.traffic.{in,out} (bits/s).
    // fmtBps formatiert kompakt (Kbps/Mbps/Gbps).
    const tIn  = (n.traffic && n.traffic.in  != null) ? n.traffic.in  : null;
    const tOut = (n.traffic && n.traffic.out != null) ? n.traffic.out : null;
    // null = kein Traffic-Item (nicht erfasst) -> Unknown-Strich; eine gemessene
    // 0 bleibt eine gemessene 0 (fmtBps), nicht "\u2014" (sonst sieht ein stiller
    // Link wie ein ungemessener aus \u2014 dieselbe Luecke wie im Detail-Panel).
    const trafIn  = (tIn  != null) ? fmtBps(tIn)  : fehltZelle();
    const trafOut = (tOut != null) ? fmtBps(tOut) : fehltZelle();

    // Action-Buttons im Stil des Detail-Panels — klein und farbneutral.
    // data-no-detail verhindert dass der Row-Click das Detail-Panel öffnet.
    const actBtn = function(url, lbl, title) {
        return '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer" '
            + 'data-no-detail="1" title="' + esc(title) + '" '
            + 'style="display:inline-flex;align-items:center;justify-content:center;'
            + 'width:20px;height:20px;margin:0 1px;background:' + theme.actionBg
            + ';border:1px solid ' + theme.actionBorder + ';border-radius:' + NT_R.sm + ';'
            + 'text-decoration:none;color:' + theme.actionText + ';font-size:11px;'
            + 'line-height:1;transition:filter 0.12s">' + lbl + '</a>';
    };

    // Offline/Stale-Detection: Host laut Zabbix unavailable -> OFFLINE-Pille.
    // Sonst: pruefen ob Items > 5min nicht aktualisiert -> STALE-Pille
    // (orange) statt Severity. Beide Faelle dimmen die ganze Zeile.
    const isOff = !!n.unavailable;
    const STALE_S = 300;
    const _nowSec = Math.floor(Date.now() / 1000);
    const _ageSec = (n.last_seen && n.last_seen > 0) ? (_nowSec - n.last_seen) : 0;
    const isStale = !isOff && n.last_seen > 0 && _ageSec > STALE_S;
    const offColor = '#9ca3af';
    const rowOpacity = (isOff || isStale) ? 'opacity:0.55;' : '';
    // GEIST ZUERST, vor Offline und Stale. Eine gruene Pille "Normal" an
    // einem unueberwachten Geraet war eine gemeldete Stoerung: der Knoten
    // hatte severity 0, weil ueber ihn nichts BEKANNT ist, und das sah aus
    // wie "alles in Ordnung". Gestrichelt und gedaempft wie im Detail-Panel,
    // damit die Aussage dieselbe bleibt, wo immer sie auftaucht.
    const sevCellHtml = istGeist
        ? '<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;'
            + 'border-radius:' + NT_R.pill + ';border:1px dashed currentColor;'
            + 'color:' + theme.subSoft + ';font-size:11px;font-weight:700">'
            + esc(t('detail.ghost.status')) + '</span>'
        : isOff
        ? '<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;'
            + 'border-radius:' + NT_R.pill + ';background:rgba(229,55,66,0.13);'
            + 'color:#e53742;font-size:11px;font-weight:700">'
            + '<span style="display:inline-block;width:6px;height:6px;border-radius:50%;'
            + 'background:#e53742"></span>OFFLINE</span>'
        : isStale
        ? '<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;'
            + 'border-radius:' + NT_R.pill + ';background:rgba(245,158,11,0.13);'
            + 'color:var(--nt-warn-text,#92400e);font-size:11px;font-weight:700"'
            + ' title="' + esc(t('table.stale_tip', { m: Math.floor(_ageSec / 60) })) + '">'
            + '<span style="display:inline-block;width:6px;height:6px;border-radius:50%;'
            + 'background:#f59e0b"></span>STALE</span>'
        : '<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;'
            + 'border-radius:' + NT_R.pill + ';background:' + sevCol + '22;'
            + 'color:' + sevCol + ';font-size:11px;font-weight:700">'
            + '<span style="display:inline-block;width:6px;height:6px;border-radius:50%;'
            + 'background:' + sevCol + '"></span>' + esc(sevLbl) + '</span>';
    const metricColor = (isOff || isStale) ? offColor : theme.text;

    return '<tr data-host-id="' + esc(String(n.id)) + '" '
        + 'style="border-bottom:1px solid ' + theme.borderSoft + ';cursor:pointer;'
        + 'border-left:3px solid ' + (isOff ? '#9ca3af' : sevCol)
        + ';transition:background 0.12s;' + rowOpacity + '">'
        // Status (Pille mit Punkt + Label oder Offline-Anzeige) + Diff-Badge
        + '<td style="' + cellPad + '">' + _diffBadgeHtml(n.id) + sevCellHtml + '</td>'
        // Host (Link zu Latest-Data) — fuer einen Geist KEIN Link.
        //
        // Dieselbe Falle wie bei den Aktionsknoepfen, und hier beim ersten
        // Durchgang uebersehen: latestUrl wird aus n.id gebaut, und die ist
        // 'ghost_<name>' statt einer hostid. Der Name fuehrte damit auf eine
        // nach einem nicht existierenden Host gefilterte Seite — ein Link,
        // der aussieht wie einer und keiner ist.
        //
        // Als Span OHNE data-no-detail: der Klick auf die Zeile oeffnet dann
        // das Detail-Panel, und das kann einen Geist (Melder, Faehigkeiten,
        // Hersteller). Das ist die Antwort, die hier zu holen ist.
        + '<td style="' + cellPad + '">'
            + (istGeist
                ? '<span style="color:' + theme.text + ';font-weight:600;'
                    + 'font-size:12px">' + esc(n.label || n.host || '') + '</span>'
                : '<a href="' + esc(latestUrl) + '" '
                    + 'target="_blank" rel="noopener noreferrer" '
                    + 'data-no-detail="1" '
                    + 'style="color:' + theme.link + ';text-decoration:none;font-weight:600;'
                    + 'font-size:12px">'
                    + esc(n.label || n.host || '') + '</a>')
            + '</td>'
        // Type (Icon + Label)
        + '<td style="' + cellPad + ';font-size:12px;color:' + metricColor + '">'
            + '<span style="margin-right:5px">' + ti + '</span>' + esc(tl) + '</td>'
        // Group (gefaerbte Pille pro Hostgroup)
        + '<td style="' + cellPad + '"><span style="display:inline-block;'
            + 'padding:1px 7px;border-radius:' + NT_R.pill + ';background:' + grpCol + '22;'
            + 'color:' + grpCol + ';font-size:11px;font-weight:600">'
            + esc(grp || '\u2014') + '</span></td>'
        // IP + Interface-Typ ("192.0.2.10 (SNMP)") — Iftype kommt vom Backend.
        // Tooltip am Iftype-Span zeigt zusätzlich Proxy/Proxy-Group-Info
        // (oder "Server (kein Proxy)" wenn der Host direkt am Zabbix-Server hängt).
        + '<td style="' + cellPad + ';font-size:12px;color:' + metricColor
        + ';' + monoNum + '">'
            + esc(n.ip || '\u2014')
            + (n.iftype
                ? ' <span title="' + esc(proxyTooltip(n)) + '" '
                    + 'style="color:' + theme.subSoft + ';font-size:11px;cursor:help;'
                    + 'border-bottom:1px dotted ' + theme.border + '">(' + esc(n.iftype) + ')</span>'
                : '')
            + '</td>'
        // "Haengt an": Geraet und Port der Gegenseite. Mehrere Kabel (LAG,
        // oder ein Switch mit vielen Nachbarn) stehen im Titel, damit die
        // Zeile eine Zeile bleibt.
        + '<td style="' + cellPad + ';font-size:12px;color:' + metricColor + '">'
            + (uplinkCell(n, theme) || '<span style="color:' + theme.subSoft + '">\u2014</span>')
            + '</td>'
        // CPU / Memory / Ping - bei Offline werden die Werte gedimmt dargestellt
        + '<td style="' + cellPadR + ';font-size:12px;color:' + metricColor
            + ';' + monoNum + '">' + fmtPct(n.cpu) + '</td>'
        + '<td style="' + cellPadR + ';font-size:12px;color:' + metricColor
            + ';' + monoNum + '">' + fmtPct(n.memory) + '</td>'
        + '<td style="' + cellPadR + ';font-size:12px;color:' + metricColor
            + ';' + monoNum + '">' + fmtMs(n.ping) + '</td>'
        // Traffic In/Out
        + '<td style="' + cellPadR + ';font-size:11px;color:' + metricColor
            + ';' + monoNum + ';line-height:1.4;white-space:nowrap">'
            + '\u2193 ' + trafIn + '<br>\u2191 ' + trafOut
            + '</td>'
        // Probleme — clickable Toggle wenn Count>0
        + '<td style="' + cellPadR + '">'
            + (n.problems > 0
                ? '<button type="button" data-toggle-problems="' + esc(String(n.id)) + '" '
                    + 'data-no-detail="1" '
                    + 'title="' + esc(t('table.expand_problems')) + '" '
                    + 'style="display:inline-flex;align-items:center;gap:3px;padding:1px 8px;'
                    + 'border:none;border-radius:' + NT_R.pill + ';background:' + theme.problemBg
                    + ';color:' + theme.problemText + ';font-size:11px;font-weight:700;'
                    + 'cursor:pointer;font-family:inherit;transition:filter 0.12s">'
                    + '<span class="nt-prob-arrow" style="font-size:9px;display:inline-block;'
                    +     'transition:transform 0.15s;line-height:1">▶</span>'
                    + n.problems + '</button>'
                : '<span style="color:' + theme.subSoft + ';font-size:12px">0</span>')
            + '</td>'
        // Actions \u2014 Edit nur fuer Admins (NT_CONFIG.can_edit). Zabbix
        // prueft serverseitig nochmal, aber die UI soll keinen Button
        // anzeigen der auf "Forbidden" landet.
        + '<td style="padding:5px;text-align:right;white-space:nowrap">'
            // Fuer einen Geist FUEHRT KEINER DIESER LINKS IRGENDWOHIN: seine id
            // ist 'ghost_<name>' und keine hostid, also waeren Latest Data,
            // Problems, Graphs und Edit vier Knoepfe auf eine leere Seite.
            // Den Host anlegen kann man weiter ueber das Kontextmenue der
            // Karte ("create host from ghost") — dort steht der Melder daneben,
            // den das Anlegen braucht.
            + (istGeist ? ''
                : actBtn(latestUrl, nticon('list-details', 14), 'Latest Data')
                + actBtn(probUrl, nticon('alert-triangle', 14), t('table.problems'))
                + actBtn(chartsUrl, nticon('chart-line', 14), 'Graphs')
                + (window.NT_CONFIG && window.NT_CONFIG.can_edit
                    ? actBtn(editUrl, nticon('settings', 14), t('table.act.edit'))
                    : ''))
            + '</td>'
        + '</tr>';
}

function buildTable(nodes, baseUrl, theme) {
    const cols = [
        { id: 'severity', lbl: 'Status',    align: 'left'  },
        { id: 'host',     lbl: 'Host',      align: 'left'  },
        { id: 'type',     lbl: 'Type',      align: 'left'  },
        { id: 'group',    lbl: t('table.col.group'), align: 'left'  },
        { id: 'ip',       lbl: 'IP',        align: 'left'  },
        { id: 'uplink',   lbl: t('table.col.uplink'), align: 'left' },
        { id: 'cpu',      lbl: 'CPU',       align: 'right' },
        { id: 'memory',   lbl: 'Memory',    align: 'right' },
        { id: 'ping',     lbl: 'Ping',      align: 'right' },
        { id: 'traffic',  lbl: 'Traffic',   align: 'right' },
        { id: 'problems', lbl: t('table.problems'), align: 'right' },
        // Actions-Spalte: nicht sortierbar, deshalb data-sort weggelassen
        { id: '_actions', lbl: '',          align: 'right', noSort: true },
    ];

    let thead = '<thead style="position:sticky;top:0;background:' + theme.head
        + ';z-index:1;backdrop-filter:saturate(1.4)">'
        + '<tr style="border-bottom:1px solid ' + theme.border + '">';
    cols.forEach(function(c) {
        const isActive = c.id === _sortCol;
        const arrow = (isActive && !c.noSort) ? (_sortDir === 'desc' ? ' \u25BC' : ' \u25B2') : '';
        const sortAttr = c.noSort ? '' : ' data-sort="' + c.id + '"';
        const cursor = c.noSort ? 'default' : 'pointer';
        thead += '<th' + sortAttr + ' '
            + 'style="padding:6px 8px;text-align:' + c.align + ';font-size:11px;'
            + 'font-weight:700;color:' + (isActive ? theme.textStrong : theme.sub) + ';'
            + 'text-transform:uppercase;letter-spacing:0.04em;cursor:' + cursor
            + ';user-select:none;white-space:nowrap">'
            + esc(c.lbl) + arrow + '</th>';
    });
    thead += '</tr></thead>';

    let tbody = '<tbody>';
    const sorted = nodes.slice().sort(compare);
    // Hosts und Geister werden GETRENNT gezaehlt, sichtbar wie gesamt. Sonst
    // zaehlen Zaehler und Nenner verschiedene Mengen: eine Suche, die genau
    // einen Geist trifft, meldete sonst "1 / 1000 hosts" — der Treffer ist
    // keiner der tausend.
    let visible = 0, visibleGhosts = 0, totalGhosts = 0;
    sorted.forEach(function(n) {
        if (n._isGhost) totalGhosts++;
        if (passesFilter(n)) {
            tbody += rowHtml(n, baseUrl, theme);
            visible++;
            if (n._isGhost) visibleGhosts++;
        }
    });
    tbody += '</tbody>';

    if (visible === 0) {
        tbody = '<tbody><tr><td colspan="' + cols.length + '" '
            + 'style="padding:48px;text-align:center;color:' + theme.subSoft
            + ';font-size:13px;font-weight:500">'
            + '<div style="font-size:32px;margin-bottom:10px;opacity:0.4">\u{1F50D}</div>'
            + esc(t('table.no_match')) + '</td></tr></tbody>';
    }

    return {
        html: '<table style="width:100%;border-collapse:collapse;font-size:13px">'
            + thead + tbody + '</table>',
        visible: visible,
        total: nodes.length,
        visibleGhosts: visibleGhosts,
        totalGhosts: totalGhosts,
    };
}

export function renderTable(wrap, nodes, edges) {
    if (window._ntEdgeAnim) { clearInterval(window._ntEdgeAnim); window._ntEdgeAnim = null; }
    if (window._ntCy) { try { window._ntCy.destroy(); } catch (e) {} window._ntCy = null; }
    // Refs fuer _applyFilterPreset() merken — der ruft renderTable() neu mit
    // gleichen Args nach Preset-Anwendung.
    _renderWrap = wrap; _renderNodes = nodes; _renderEdges = edges;

    // ── GEISTER MITNEHMEN ──────────────────────────────────────────────────
    //
    // switchTab() uebergibt hier die ROHDATEN vom Backend. Geister entstehen
    // erst beim Zeichnen (injectGhostNodes aus build-elements.js), und die
    // Tabelle hatte sie deshalb nie — obwohl gerade die unueberwachten Geraete
    // die interessanten sind: "an welchem Port haengt das Ding?" ist fuer
    // einen Zabbix-Host leicht zu beantworten und fuer alles andere gar nicht.
    //
    // Der Modus kommt aus DERSELBEN Einstellung wie auf der Karte
    // (off / infra / all). Zwei Schalter mit derselben Bedeutung waeren eine
    // Einladung, sie auseinanderlaufen zu lassen. Voreingestellt ist 'off',
    // hier aendert sich also zunaechst nichts.
    //
    // Die ROHEN Referenzen bleiben oben gemerkt: _applyFilterPreset() ruft
    // renderTable() mit ihnen erneut, und dieser Block laeuft dann wieder.
    // injectGhostNodes ist dabei unschaedlich, weil es vorhandene Geister an
    // ihrer id erkennt und auslaesst — aber Rohdaten zu merken ist die
    // Zusicherung, auf die man sich dabei nicht verlassen muss.
    const _ghostMode = loadGhostMode();
    if (_ghostMode !== 'off') {
        const _lq = (window._ntLastData && window._ntLastData.lldp_quality) || [];
        const _mitGeistern = injectGhostNodes(nodes, edges, _lq, _ghostMode);
        nodes = _mitGeistern.nodes;
        edges = _mitGeistern.edges;
    }
    _nodesMitGeistern = nodes;

    // Uplinks EINMAL je Render, nicht je Zeile: buildUplinks laeuft ueber alle
    // Kanten, und rowHtml wird pro Host gerufen. Der Text haengt zusaetzlich am
    // Knoten, damit Sortierung und Suche ihn ohne Neuberechnung sehen.
    _uplinks = buildUplinks(nodes, edges);
    (nodes || []).forEach(function(n) { n._uplinkText = uplinkText(n.id); });
    _urlSync();

    // Theme aus Dark-Mode-State des Root-Containers ableiten - alle weiteren
    // Build-Funktionen kriegen das Theme als Parameter rein.
    const dark = isDark();
    const theme = mkTheme(dark);

    if (!nodes.length) {
        wrap.innerHTML = '<div style="display:flex;align-items:center;justify-content:center;'
                       + 'height:100%;color:' + theme.subSoft + ';background:' + theme.bg
                       + '">' + esc(t('table.no_hosts')) + '</div>';
        return;
    }

    // Internet-Knoten ausblenden (kein echter Host)
    const realNodes = nodes.filter(function(n) {
        return !(n._isInternet || (n.id && String(n.id).indexOf('internet_') === 0));
    });
    // _primaryGroup setzen (analog render-tech) — wird fuer Filter und Spalte
    // genutzt. WICHTIG: pro Render neu berechnen statt nur wenn !_primaryGroup,
    // sonst bleibt der Wert stale wenn der User die Hostgroup-Auswahl
    // wechselt (gleiche Node-Objekte werden mit unveraenderten _primaryGroup
    // zurueckgegeben → Filter passt nicht zur neuen Auswahl).
    const cfg = window.NT_CONFIG;
    const sel = (cfg && cfg.selected_group_names) || [];
    realNodes.forEach(function(n) {
        const gs = n.groups || [];
        let primary = '';
        for (let i = 0; i < sel.length; i++) {
            if (gs.indexOf(sel[i]) >= 0) { primary = sel[i]; break; }
        }
        n._primaryGroup = primary || gs[0] || '';
    });

    // Alle Gruppen einsammeln in denen mind. 1 Host Mitglied ist (nicht nur
    // _primaryGroup). Damit listet der Filter-Dropdown alle Gruppen die
    // ueberhaupt vergeben sind — sonst findet man "proxy" nicht, wenn fuer
    // alle Hosts dort die Kunden-Gruppe primary ist.
    const groupNames = [];
    const _groupSeen = {};
    realNodes.forEach(function(n) {
        (n.groups || []).forEach(function(g) {
            if (g && !_groupSeen[g]) { _groupSeen[g] = true; groupNames.push(g); }
        });
    });
    groupNames.sort();

    const baseUrl = buildBaseUrl();

    wrap.innerHTML = '';

    // Layout: Filter-Bar + Tabellen-Container (scrollbar) + Detail-Panel
    const root = document.createElement('div');
    root.style.cssText = 'display:flex;flex-direction:column;width:100%;height:100%;'
        + 'background:' + theme.bg + ';overflow:hidden';
    wrap.appendChild(root);

    const filterBar = buildFilterBar(realNodes, groupNames, theme);
    root.appendChild(filterBar);

    const tableArea = document.createElement('div');
    tableArea.id = 'nt-table-area';
    tableArea.style.cssText = 'flex:1;overflow:auto;background:' + theme.bg;
    root.appendChild(tableArea);

    // Detail-Panel-Container (gleicher Style wie in render-tech) - wird bei
    // Klick auf Zeile gefuellt.
    // Idempotent: bei Mode-Toggle (Hosts<>Items) oder Tab-Wechsel wuerden sonst
    // mehrere <div id="nt-detail-panel"> ans body angehaengt. Vorhandenen
    // entfernen, dann frischen anlegen.
    const oldPanel = document.getElementById('nt-detail-panel');
    if (oldPanel) oldPanel.remove();
    const detailPanel = document.createElement('div');
    detailPanel.id = 'nt-detail-panel';
    // AN <body>, ALSO AUSSERHALB VON #nt-root — und damit ausserhalb der
    // Reichweite der Farb-Token. Das faellt nicht auf, solange dieser Kasten
    // seine Farben selbst setzt (theme.*, gleich unten). Er tut es aber nicht
    // allein: showDetail() aus detail-panel.js schreibt seinen Inhalt hier
    // hinein und benutzt dafuer var(--nt-surface) und Verwandte OHNE
    // Rueckfallwert. Ohne .nt-float loest davon nichts auf — Trenner
    // verschwinden, Knopfflaechen werden durchsichtig, Text erbt die Farbe
    // des Zabbix-Body. Im Tabellen-Tab war das der Grund, warum das Panel
    // dunkel auf dunkel stand, waehrend die Tabelle daneben stimmte.
    detailPanel.className = 'nt-float';
    detailPanel.classList.toggle('nt-dark', isDark());
    paintAdaptive(detailPanel);
    detailPanel.style.cssText = 'position:fixed;top:170px;right:20px;width:300px;'
        + 'background:' + theme.surface + ';border:1px solid ' + theme.border
        + ';border-radius:10px;padding:14px;color:' + theme.text + ';'
        + 'box-shadow:0 8px 24px rgba(0,0,0,0.12);z-index:200;display:none;'
        + 'max-height:calc(100vh - 200px);overflow-y:auto';
    document.body.appendChild(detailPanel);

    function rerenderTable() {
        _urlSync();
        // Diff-State einmal pro Render berechnen (statt pro Row)
        const snap = loadSnapshot();
        _diff = snap ? computeDiff(realNodes, snap) : null;

        const r = buildTable(realNodes, baseUrl, theme);
        tableArea.innerHTML = r.html;
        // Der Knopf nennt eine Zahl aus dem Filter — er muss mit.
        geisterKnopfNachfuehren();
        const counter = document.getElementById('nt-table-count');
        if (counter) {
            // Geister sind KEINE Hosts und duerfen den Zaehler nicht
            // auffuellen: "1042 hosts" bei 1000 ueberwachten waere eine
            // falsche Zahl an der Stelle, an der man die richtige nachliest.
            // Sie bekommen ihren eigenen Vermerk, und zwar in derselben Form
            // wie die Hosts — gefiltert also auch dort "sichtbar / gesamt".
            const _hSicht = r.visible - r.visibleGhosts;
            const _hGes   = r.total   - r.totalGhosts;
            const _alle   = r.visible === r.total;
            let txt = _alle
                ? t('table.count.all', { n: _hGes })
                : t('table.count.filtered', { shown: _hSicht, total: _hGes });
            if (r.totalGhosts > 0) {
                txt += ' \u00b7 ' + esc(_alle
                    ? t('table.count.ghosts', { n: r.totalGhosts })
                    : t('table.count.ghosts.filtered',
                        { shown: r.visibleGhosts, total: r.totalGhosts }));
            }
            if (_diff) {
                const parts = [];
                if (_diff.new.size)  parts.push('<span style="color:#06b6d4;font-weight:700">+' + _diff.new.size + '</span>');
                if (_diff.gone.size) parts.push('<span style="color:var(--nt-muted,#94a3b8);font-weight:700">−' + _diff.gone.size + '</span>');
                if (_diff.up.size)   parts.push('<span style="color:#dc2626;font-weight:700">↑' + _diff.up.size + '</span>');
                if (_diff.down.size) parts.push('<span style="color:#16a34a;font-weight:700">↓' + _diff.down.size + '</span>');
                const diffTxt = parts.length
                    ? ' · ' + esc(t('table.diff.since', { age: formatSnapshotAge(snap) })) + ': ' + parts.join(' ')
                    : ' · ' + esc(t('table.diff.since', { age: formatSnapshotAge(snap) })) + ': ' + esc(t('table.diff.none'));
                counter.innerHTML = esc(txt) + '<span style="color:var(--nt-muted,#94a3b8)">' + diffTxt + '</span>';
            } else {
                counter.textContent = txt;
            }
        }
        wireTable();
    }

    // Items-Modus: Pivot-Toolbar + Pivot-Tabelle in tableArea rendern.
    // Detail-Panel wird hier ausgeblendet (kein sinnvoller Klick-Handler im Pivot).
    async function renderItemsMode() {
        tableArea.innerHTML = '';
        detailPanel.style.display = 'none';

        // Toolbar-Wrapper (Preset+Pattern + Suchfeld) - selbe Optik wie Filter-Bar
        const wrapInner = document.createElement('div');
        wrapInner.style.cssText = 'padding:12px 18px;background:' + theme.head
            + ';border-bottom:1px solid ' + theme.border;
        tableArea.appendChild(wrapInner);

        const toolbar = buildPivotToolbar(function(pattern) {
            _itemsPattern = pattern;
            try { localStorage.setItem(NT_ITEMS_PATTERN_KEY, pattern); } catch (e) {}
            loadAndRenderItems();
        }, theme);
        wrapInner.appendChild(toolbar);
        const patIn = toolbar.querySelector('#nt-items-pattern');
        if (patIn) {
            patIn.value = _itemsPattern;
            // Preset-Select syncen falls das geladene Pattern einem Preset entspricht
            // (sonst blieb es auf dem ersten Preset stehen, auch bei Custom-Pattern).
            patIn.dispatchEvent(new Event('input'));
        }

        // Suchfeld + Counter (zweite Zeile)
        const row2 = document.createElement('div');
        row2.style.cssText = 'display:flex;align-items:center;gap:10px;margin-top:8px';
        const searchLbl = document.createElement('span');
        searchLbl.textContent = t('table.items.search_label');
        searchLbl.style.cssText = 'font-size:11px;color:' + theme.sub
            + ';font-weight:700;text-transform:uppercase;letter-spacing:0.06em';
        row2.appendChild(searchLbl);

        const searchIn = document.createElement('input');
        searchIn.type = 'text';
        searchIn.id = 'nt-items-hostsearch';
        searchIn.placeholder = t('table.items.search_placeholder');
        searchIn.title = t('table.items.search_help');
        searchIn.value = _itemsSearch;
        // Native Autocomplete via <datalist> — Browser-Default-Dropdown
        // mit Vorschlaegen aus den verfuegbaren Hostnamen. Keine Custom-Lib
        // noetig. Liste wird gefuellt sobald _itemsData da ist (s. unten).
        searchIn.setAttribute('list', 'nt-items-hostlist');
        searchIn.setAttribute('autocomplete', 'off');   // off = browser-history aus,
                                                         // datalist bleibt aktiv
        searchIn.style.cssText = 'flex:1;max-width:280px;padding:6px 10px;border:1px solid '
            + theme.border + ';border-radius:6px;font-size:12px;background:' + theme.inputBg
            + ';color:' + theme.text + ';font-family:inherit;outline:none;'
            + 'transition:border-color 0.15s,box-shadow 0.15s';
        searchIn.addEventListener('focus', function() {
            this.style.borderColor = theme.accent;
            this.style.boxShadow = '0 0 0 3px ' + theme.accent + '22';
        });
        searchIn.addEventListener('blur', function() {
            this.style.borderColor = theme.border;
            this.style.boxShadow = 'none';
        });
        row2.appendChild(searchIn);

        // Datalist als Sibling — id matched das list-Attribut oben.
        // Wird in renderPivotInto() befuellt sobald _itemsData da ist.
        const hostList = document.createElement('datalist');
        hostList.id = 'nt-items-hostlist';
        row2.appendChild(hostList);

        // Toggle: leere Hosts/Items ausblenden
        const hideEmptyBtn = document.createElement('button');
        hideEmptyBtn.type = 'button';
        hideEmptyBtn.id = 'nt-items-hide-empty';
        const _setHideEmptyStyle = function() {
            const active = _itemsHideEmpty;
            hideEmptyBtn.style.cssText = 'padding:5px 10px;border:1px solid '
                + (active ? theme.accent : theme.border) + ';border-radius:6px;'
                + 'background:' + (active ? theme.accent + '22' : theme.surface)
                + ';color:' + (active ? theme.accent : theme.sub)
                + ';font-size:11px;font-weight:600;cursor:pointer;font-family:inherit;'
                + 'letter-spacing:0.02em;transition:all 0.15s';
        };
        hideEmptyBtn.textContent = t('table.items.hide_empty');
        hideEmptyBtn.title = t('table.items.hide_empty_tip');
        _setHideEmptyStyle();
        hideEmptyBtn.addEventListener('click', function() {
            _itemsHideEmpty = !_itemsHideEmpty;
            try { localStorage.setItem(NT_ITEMS_HIDE_EMPTY_KEY, _itemsHideEmpty ? '1' : '0'); } catch (e) {}
            _setHideEmptyStyle();
            renderPivotInto(pivotArea, counter);
        });
        row2.appendChild(hideEmptyBtn);

        // Toggle: Heatmap-Coloring (Gradient gruen->rot pro Spalte)
        const heatmapBtn = document.createElement('button');
        heatmapBtn.type = 'button';
        heatmapBtn.id = 'nt-items-heatmap';
        const _setHeatmapStyle = function() {
            const active = _itemsHeatmap;
            heatmapBtn.style.cssText = 'padding:5px 10px;border:1px solid '
                + (active ? theme.accent : theme.border) + ';border-radius:6px;'
                + 'background:' + (active ? theme.accent + '22' : theme.surface)
                + ';color:' + (active ? theme.accent : theme.sub)
                + ';font-size:11px;font-weight:600;cursor:pointer;font-family:inherit;'
                + 'letter-spacing:0.02em;transition:all 0.15s';
        };
        heatmapBtn.textContent = 'Heatmap';
        heatmapBtn.title = t('table.items.heatmap_tip');
        _setHeatmapStyle();
        heatmapBtn.addEventListener('click', function() {
            _itemsHeatmap = !_itemsHeatmap;
            try { localStorage.setItem(NT_ITEMS_HEATMAP_KEY, _itemsHeatmap ? '1' : '0'); } catch (e) {}
            _setHeatmapStyle();
            renderPivotInto(pivotArea, counter);
        });
        row2.appendChild(heatmapBtn);

        // CSV-Export der aktuellen Pivot-Sicht (Hosts + Item-Spalten + Aggregate).
        // Nutzt _itemsData + die aktuelle Filter/Sort-Kombination — genau das
        // was der User gerade sieht landet in der Datei.
        const csvBtn = document.createElement('button');
        csvBtn.type = 'button';
        csvBtn.id = 'nt-items-csv';
        csvBtn.textContent = '⬇ CSV';
        csvBtn.title = t('table.items.csv_tip');
        csvBtn.style.cssText = 'padding:5px 10px;border:1px solid ' + theme.border
            + ';border-radius:6px;background:' + theme.surface + ';color:' + theme.sub
            + ';font-size:11px;font-weight:600;cursor:pointer;font-family:inherit;'
            + 'letter-spacing:0.02em;transition:all 0.15s';
        csvBtn.addEventListener('click', function() {
            _exportPivotCsv();
        });
        row2.appendChild(csvBtn);

        const counter = document.createElement('span');
        counter.id = 'nt-items-count';
        counter.style.cssText = 'font-size:11px;color:' + theme.subSoft
            + ';margin-left:auto;font-weight:600';
        row2.appendChild(counter);
        wrapInner.appendChild(row2);

        // Pivot-Bereich
        const pivotArea = document.createElement('div');
        pivotArea.id = 'nt-items-pivot-area';
        pivotArea.style.cssText = 'padding:12px';
        tableArea.appendChild(pivotArea);

        let _searchTimer = null;
        searchIn.addEventListener('input', function() {
            const v = this.value;
            if (_searchTimer) clearTimeout(_searchTimer);
            _searchTimer = setTimeout(function() {
                _itemsSearch = v;
                _itemsQuery  = parseQuery(_itemsSearch);
                renderPivotInto(pivotArea, counter);
            }, 150);
        });

        // Race-condition-Schutz analog History-Mode: bei schnellem Pattern-
        // Wechsel (z.B. mehrere "Anwenden"-Klicks in Folge) würde sonst
        // ein älterer Fetch _itemsData mit veralteten Daten überschreiben.
        let _itemsFetchSeq = 0;

        async function loadAndRenderItems() {
            pivotArea.innerHTML = '<div style="text-align:center;padding:30px;color:' + theme.subSoft + '">'
                + '<span style="display:inline-block;animation:nt-spin 1.2s linear infinite">\u23F3</span> '
                + esc(t('table.items.loading')) + '</div>';
            const seq = ++_itemsFetchSeq;
            const data = await fetchItemsPivot(_itemsPattern);
            if (seq !== _itemsFetchSeq) return;   // neuere Anfrage in flight
            _itemsData = data;
            renderPivotInto(pivotArea, counter);
        }

        // Sortierung + Suche werden client-seitig auf _itemsData angewandt.
        // Wir KLONEN das Datenobjekt NICHT (war bei großen Setups merklich
        // teuer — JSON.parse(JSON.stringify) auf 100+ Hosts × 30 Items kostet).
        // Stattdessen: gefilterte HostIds berechnen und an renderPivotTable
        // mit dem Original-Datenobjekt übergeben — die Render-Funktion
        // iteriert nur über die übergebenen IDs.
        function renderPivotInto(area, counter) {
            // NICHT stumm aussteigen — der Aufrufer hat gerade den
            // Lade-Hinweis in dieselbe Flaeche geschrieben.
            //
            // fetchItemsPivot() liefert null, wenn keine Hostgruppen gewaehlt
            // sind — genau der Fall in der Hop-Ansicht, wo selected_groupids
            // leer bleibt. Der Hinweis blieb dann fuer immer stehen: kein
            // Fehler, kein Ausweg ausser zurueck auf "Hosts".
            if (!_itemsData) {
                while (area.firstChild) area.removeChild(area.firstChild);
                const hinweis = document.createElement('div');
                hinweis.style.cssText = 'padding:14px;font-size:12px;'
                    + 'color:var(--nt-sub,#64748b)';
                hinweis.textContent = t('items.needs_groups');
                area.appendChild(hinweis);
                if (counter) counter.textContent = '';
                return;
            }

            // Datalist mit allen Hostnamen befuellen (idempotent: nur einmal
            // pro neuem Datensatz — wir markieren den Stand mit dataset.filled).
            const dlExpect = String(Object.keys(_itemsData.hosts || {}).length);
            if (hostList && hostList.dataset.filled !== dlExpect) {
                while (hostList.firstChild) hostList.removeChild(hostList.firstChild);
                Object.values(_itemsData.hosts || {}).forEach(function(hn) {
                    if (!hn) return;
                    const o = document.createElement('option');
                    o.value = hn;
                    hostList.appendChild(o);
                });
                hostList.dataset.filled = dlExpect;
            }

            // Hostids nach Query filtern. realNodes-Lookup pro hostid um die
            // gleichen Felder wie im Hosts-Modus zu unterstuetzen (group, proxy,
            // type, ip, ...). Fallback fuer Hosts die nicht in realNodes
            // auftauchen: nur Hostname matchen.
            const allIds = Object.keys(_itemsData.hosts || {});
            let visibleIds = allIds;
            if (_itemsQuery) {
                const byId = {};
                realNodes.forEach(function(n) { byId[String(n.id)] = n; });
                visibleIds = allIds.filter(function(hid) {
                    const n = byId[String(hid)];
                    if (n) return matchQuery(_itemsQuery, nodeToQueryFields(n));
                    const hn = (_itemsData.hosts[hid] || '').toLowerCase();
                    return matchQuery(_itemsQuery, { _any: hn, host: hn, label: hn });
                });
            }

            // Sortierung der gefilterten IDs
            const sortHostIds = sortPivotHostIds(_itemsData, visibleIds);
            renderPivotTable(area, _itemsData, realNodes, sortHostIds, _itemsSortCol, _itemsSortDir, theme,
                { hideEmpty: _itemsHideEmpty, heatmap: _itemsHeatmap });

            const total = allIds.length;
            const visible = visibleIds.length;
            counter.textContent = visible === total
                ? t('table.items.count.all', { hosts: total, items: (_itemsData.columns || []).length })
                : t('table.items.count.filtered', { shown: visible, total: total, items: (_itemsData.columns || []).length });

            area.querySelectorAll('th[data-sort]').forEach(function(th) {
                th.style.cursor = 'pointer';
                th.style.userSelect = 'none';
                th.addEventListener('click', function() {
                    const col = this.dataset.sort;
                    if (col === _itemsSortCol) {
                        _itemsSortDir = _itemsSortDir === 'desc' ? 'asc' : 'desc';
                    } else {
                        _itemsSortCol = col;
                        _itemsSortDir = 'desc';
                    }
                    renderPivotInto(area, counter);
                });
            });
        }

        // CSV-Export: baut aus _itemsData eine CSV-Datei mit denselben
        // Zeilen/Spalten die der User gerade sieht (Hostname-Filter, Sort,
        // Hide-Empty werden respektiert). Includes Header + Footer (P50/P95/
        // P99 etc.) — audit-friendly.
        function _exportPivotCsv() {
            if (!_itemsData || !_itemsData.columns) return;
            let cols = _itemsData.columns;
            const allIds = Object.keys(_itemsData.hosts || {});
            let visibleIds = allIds;
            if (_itemsQuery) {
                const byId = {};
                realNodes.forEach(function(n) { byId[String(n.id)] = n; });
                visibleIds = allIds.filter(function(hid) {
                    const n = byId[String(hid)];
                    if (n) return matchQuery(_itemsQuery, nodeToQueryFields(n));
                    const hn = (_itemsData.hosts[hid] || '').toLowerCase();
                    return matchQuery(_itemsQuery, { _any: hn, host: hn, label: hn });
                });
            }
            let sortedIds = sortPivotHostIds(_itemsData, visibleIds);

            // Hide-Empty analog zur sichtbaren Tabelle: Spalten ohne einen
            // einzigen Wert raus, danach Zeilen die komplett leer sind.
            // (Der Doc-Kommentar oben versprach das schon — jetzt stimmt's.)
            if (_itemsHideEmpty) {
                cols = cols.filter(function(c) {
                    return sortedIds.some(function(hid) {
                        const v = _itemsData.rows[hid] && _itemsData.rows[hid][c.key];
                        return v != null;
                    });
                });
                sortedIds = sortedIds.filter(function(hid) {
                    return cols.some(function(c) {
                        const v = _itemsData.rows[hid] && _itemsData.rows[hid][c.key];
                        return v != null;
                    });
                });
            }

            function fmt(v, unit) {
                if (v == null || !isFinite(v)) return '';
                // Numerisch mit Punkt als Dezimaltrenner (CSV-Standard, macht
                // Excel keine Sorge auch wenn Locale-Import es evtl. anders will).
                let n = Number(v);
                if (Number.isInteger(n)) return String(n);
                if (Math.abs(n) >= 100) return n.toFixed(1);
                return n.toFixed(3);
            }

            // Header-Zeile
            const header = ['Host'].concat(cols.map(function(c) {
                return (c.label || c.key) + (c.unit ? ' (' + c.unit + ')' : '');
            })).concat(['Avg']);
            const lines = [header.map(csvCell).join(',')];

            // Body: pro Host eine Zeile. Aggregat-Logik kommt aus utils.js
            // (aggregateValues) — war hier als Kopie dupliziert.
            const aggregateLocal = aggregateValues;

            sortedIds.forEach(function(hid) {
                const row = _itemsData.rows[hid] || {};
                const rowVals = [];
                const cells = cols.map(function(c) {
                    const v = row[c.key];
                    if (v != null) rowVals.push(v);
                    return fmt(v);
                });
                const avg = aggregateLocal(rowVals, 'avg');
                const csvRow = [_itemsData.hosts[hid] || hid].concat(cells).concat([fmt(avg)]);
                lines.push(csvRow.map(csvCell).join(','));
            });

            // Footer: Sum / Avg / P50 / P95 / P99 / Max
            ['Sum', 'Avg', 'P50', 'P95', 'P99', 'Max'].forEach(function(lbl) {
                const mode = lbl.toLowerCase();
                const cells = cols.map(function(c) {
                    const colVals = sortedIds.map(function(hid) {
                        return _itemsData.rows[hid] && _itemsData.rows[hid][c.key];
                    });
                    return fmt(aggregateLocal(colVals, mode));
                });
                const flat = [];
                sortedIds.forEach(function(hid) {
                    cols.forEach(function(c) {
                        const v = _itemsData.rows[hid] && _itemsData.rows[hid][c.key];
                        if (v != null) flat.push(v);
                    });
                });
                lines.push([lbl].concat(cells).concat([fmt(aggregateLocal(flat, mode))]).map(csvCell).join(','));
            });

            const csv = lines.join('\n') + '\n';
            const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
            const url  = URL.createObjectURL(blob);
            const a    = document.createElement('a');
            a.href = url;
            a.download = 'nt-pivot-' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.csv';
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            setTimeout(function() { URL.revokeObjectURL(url); }, 1000);
        }

        // Sortierung der Host-IDs nach Spalte oder Hostname.
        // ids ist die bereits Filter-gerechte Subset-Liste (nicht alle).
        function sortPivotHostIds(data, ids) {
            ids = ids.slice();   // Copy damit wir nicht den Caller mutieren
            const dir = _itemsSortDir === 'desc' ? -1 : 1;
            if (!_itemsSortCol || _itemsSortCol === '__host__') {
                ids.sort(function(a, b) {
                    const ha = (data.hosts[a] || '').toLowerCase();
                    const hb = (data.hosts[b] || '').toLowerCase();
                    return ha < hb ? -1 * dir : ha > hb ? 1 * dir : 0;
                });
            } else {
                ids.sort(function(a, b) {
                    const va = (data.rows[a] && data.rows[a][_itemsSortCol]);
                    const vb = (data.rows[b] && data.rows[b][_itemsSortCol]);
                    // null/undefined immer ans Ende egal welche Richtung
                    if (va == null && vb == null) return 0;
                    if (va == null) return 1;
                    if (vb == null) return -1;
                    return va < vb ? -1 * dir : va > vb ? 1 * dir : 0;
                });
            }
            return ids;
        }

        await loadAndRenderItems();
    }

    // Top-Level: je nach _tableMode entweder Hosts- oder Items-Render.
    function renderCurrentMode() {
        if (_tableMode === 'items') {
            renderItemsMode();
        } else {
            rerenderTable();
        }
    }

    function wireTable() {
        // Sort-Handler auf Header
        tableArea.querySelectorAll('th[data-sort]').forEach(function(th) {
            th.addEventListener('click', function() {
                const col = this.dataset.sort;
                if (col === _sortCol) {
                    _sortDir = _sortDir === 'desc' ? 'asc' : 'desc';
                } else {
                    _sortCol = col;
                    _sortDir = 'desc';
                }
                rerenderTable();
            });
        });
        // Row-Click: Detail-Panel zeigen (nur Haupt-Rows, nicht Detail-Rows)
        tableArea.querySelectorAll('tr[data-host-id]:not(.nt-prob-detail)').forEach(function(tr) {
            tr.addEventListener('mouseenter', function() { this.style.background = theme.hover; });
            tr.addEventListener('mouseleave', function() { this.style.background = ''; });
            tr.addEventListener('click', function(e) {
                // Wenn der Klick auf einem Hostname-Link war (data-no-detail),
                // nicht das Detail-Panel öffnen — Browser folgt dem Link.
                if (e.target && e.target.closest && e.target.closest('[data-no-detail]')) return;
                const id = this.dataset.hostId;
                const n = realNodes.find(function(x) { return String(x.id) === String(id); });
                if (!n) return;
                detailPanel.style.display = 'block';
                showDetail(detailPanel, n, null);
            });
        });
        // Probleme-Toggle: schiebt Detail-Row mit Einzel-Problemen unter den Host.
        // colspan = Anzahl Spalten in buildTable (siehe cols-Array).
        tableArea.querySelectorAll('button[data-toggle-problems]').forEach(function(btn) {
            btn.addEventListener('click', function(e) {
                e.stopPropagation();
                const id = this.dataset.toggleProblems;
                const tr = this.closest('tr');
                if (!tr) return;
                const next = tr.nextElementSibling;
                const arrow = this.querySelector('.nt-prob-arrow');
                if (next && next.classList.contains('nt-prob-detail')
                        && next.dataset.hostId === id) {
                    // Schon offen → schließen
                    next.remove();
                    if (arrow) arrow.style.transform = '';
                    return;
                }
                const n = realNodes.find(function(x) { return String(x.id) === String(id); });
                if (!n) return;
                const tbl = tr.closest('table');
                const colspan = tbl ? tbl.querySelectorAll('thead th').length : 11;
                tr.insertAdjacentHTML('afterend', buildProblemDetailRow(n, colspan, theme));
                if (arrow) arrow.style.transform = 'rotate(90deg)';
            });
        });
    }

    // Filter-Wire-Up
    filterBar.querySelectorAll('button[data-sev]').forEach(function(btn) {
        btn.addEventListener('click', function() {
            const sev = parseInt(this.dataset.sev, 10);
            if (_filterStatuses.has(sev)) _filterStatuses.delete(sev);
            else _filterStatuses.add(sev);
            // Pill-Style updaten
            const active = _filterStatuses.has(sev);
            this.style.borderColor = active ? SEV_COL[sev] : theme.border;
            this.style.background = active ? SEV_COL[sev] + '22' : theme.surface;
            this.style.color = active ? SEV_COL[sev] : theme.subSoft;
            rerenderTable();
        });
    });
    // "Nur Offline"-Toggle: schaltet den Offline-Filter und triggert Re-Render
    // der ganzen Filter-Bar (damit die Severity-Pills disabled werden).
    const offBtnRef = document.getElementById('nt-table-offline-only');
    if (offBtnRef) {
        offBtnRef.addEventListener('click', function() {
            _filterOfflineOnly = !_filterOfflineOnly;
            // Komplettes Filter-Bar-Rebuild damit die Pill-Disabled-Optik
            // sich aktualisiert. Tabelle wird im rerenderTable() automatisch
            // neu gefilter.
            renderTable(wrap, nodes, edges);
        });
    }
    // Multi-Group: Add-Dropdown fuegt ausgewaehlte Gruppe zu _filterGroups,
    // dann komplettes Filter-Bar-Rebuild (Chip einblenden + Dropdown ohne
    // diese Gruppe). Chips reagieren ueber Delegation auf data-remove-group.
    const grpSel = document.getElementById('nt-table-group');
    if (grpSel) {
        grpSel.addEventListener('change', function() {
            if (!this.value) return;
            _filterGroups.add(this.value);
            renderTable(wrap, nodes, edges);
        });
    }
    filterBar.querySelectorAll('button[data-remove-group]').forEach(function(chip) {
        chip.addEventListener('click', function() {
            _filterGroups.delete(this.dataset.removeGroup);
            renderTable(wrap, nodes, edges);
        });
    });
    const search = document.getElementById('nt-table-search');
    if (search) {
        let _searchTimer = null;
        search.addEventListener('input', function() {
            const v = this.value;
            if (_searchTimer) clearTimeout(_searchTimer);
            _searchTimer = setTimeout(function() {
                _filterText = v;
                _reparseTokens();
                rerenderTable();
            }, 150);
        });
    }
    // Mode-Toggle: Hosts / Items
    filterBar.querySelectorAll('button[data-mode]').forEach(function(btn) {
        btn.addEventListener('click', function() {
            const newMode = this.dataset.mode;
            if (newMode === _tableMode) return;
            _tableMode = newMode;
            try { localStorage.setItem(NT_TABLE_MODE_KEY, newMode); } catch (e) {}
            // Komplettes Re-Render damit Filter-Bar/Closures stimmen
            renderTable(wrap, nodes, edges);
        });
    });

    renderCurrentMode();
}

// Cleanup für Tab-Wechsel
export function cleanupTable() {
    const dp = document.getElementById('nt-detail-panel');
    if (dp && dp.parentNode === document.body) dp.parentNode.removeChild(dp);
}
