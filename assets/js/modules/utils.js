// utils.js — generische Helfer ohne Abhängigkeiten
//
// Was hier steht, wird überall gebraucht (Escaping, Bandbreiten-Format, ein
// DOM-Element bauen) und hat deshalb ein eigenes Modul ohne weitere Imports.
// Die Regel dafür ist einfach: kommt ein Helfer in einer zweiten Datei vor,
// gehört er hierher — sonst driften die Kopien auseinander, und genau das ist
// bei den Auslastungsstufen schon einmal passiert (siehe tooltip.js).

export function esc(s) {
    return String(s == null ? '' : s)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;')
        .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function fmt(b) {
    b = +b;
    // Nicht-endlich oder negativ -> 0. Ein kaputter Zaehler schrieb sonst
    // "Infinity Gb/s" oder "-5 b/s" an eine Kante; die Byterate ist per
    // Definition endlich und >= 0.
    if (!isFinite(b) || b < 0) b = 0;
    if (b >= 1e9) return (b / 1e9).toFixed(1) + ' Gb/s';
    if (b >= 1e6) return (b / 1e6).toFixed(1) + ' Mb/s';
    if (b >= 1e3) return (b / 1e3).toFixed(1) + ' Kb/s';
    return b.toFixed(0) + ' b/s';
}

// isDark — is the module in dark mode? The class on #nt-root is the single
// source of truth (tabs.js sets it). Was copied as a two-liner in seven
// modules; new call sites use this.
export function isDark() {
    const root = document.getElementById('nt-root');
    return !!(root && root.classList.contains('nt-dark'));
}

// linkCapacity — Edge-Kapazitaet aus den Max-Link-Speeds beider Endpunkte:
// Engpass = min der beiden (>0), sonst der einzige bekannte Wert, sonst 0.
// Genutzt von build-elements (Weathermap) und render-stats (Forecast).
export function linkCapacity(spdA, spdB) {
    return (spdA > 0 && spdB > 0) ? Math.min(spdA, spdB) : (spdA || spdB || 0);
}

// buildBaseUrl — Zabbix-Basis-Pfad (alles vor "zabbix.php"). War 4× in
// den Tab-Modulen dupliziert.
export function buildBaseUrl() {
    return window.location.pathname.replace('zabbix.php', '');
}

// mkTabTheme — gemeinsame Farb-Palette der "einfachen" Tabs (Diag / Health /
// Compliance / LLDP-Q / Stats). War 4× dupliziert und driftete bereits
// (hover vs. accent je nach Modul). Superset beider Varianten.
// Die Tabelle (render-table.js) hat bewusst ihr eigenes, umfangreicheres
// Zabbix-Native-Theme — das bleibt getrennt.
// ── Auto-Refresh: der Takt richtet sich nach der Kartengroesse ────────────
//
// Dieselbe Schwelle wie der Perf-Modus, und aus demselben Grund. Nur war der
// Perf-Modus bisher allein damit: er macht das ZEICHNEN billiger, waehrend der
// Refresh stur alle 30 Sekunden weiterlief. Auf dem Lasttest heisst das, dass
// ein Abruf 4,4 Sekunden Serverzeit kostet und 1,2 MB bewegt — alle 30
// Sekunden, fuer EINEN Betrachter. Der Browser kommt dazwischen nicht zur
// Ruhe, und genau so fuehlt es sich an.
//
// Hier und nicht in render-tech, weil auch die Werkzeugleiste die Zahl
// nennen muss. Zwei Stellen, die dieselbe Schwelle getrennt fuehren, laufen
// auseinander — und dann behauptet die Aufschrift etwas anderes, als der
// Takt tut. Genau diesen Fehler hatte der Einklapp-Knopf.

export const REFRESH_GROSS_AB = 400;

export function refreshIntervallMs(knotenzahl) {
    return (knotenzahl || 0) >= REFRESH_GROSS_AB ? 120000 : 30000;
}

// Struktur-Signatur einer Topologie-Payload: sortierte Knoten-IDs +
// richtungsunabhaengige Endpunkt-Paare (Review 5.6.40, P2-a). Der Auto-Refresh
// vergleicht die eingehende Payload dagegen und rendert im Nicht-Gruppenmodus
// nur bei ECHTER Strukturaenderung voll neu, sonst reicht der billige
// In-Place-Update. Bewusst DATEN gegen DATEN, nicht gegen den cy-Graphen: der
// traegt synthetische Overlay-Kanten (Trunk, ml_, FDB), die in data.edges nicht
// vorkommen und sonst jeden Refresh als Aenderung fehldeuten wuerden. Richtungs-
// unabhaengig, weil die Kantenidentitaet das ungeordnete Hostpaar ist. Rein
// (hier in utils.js statt render-tech.js), damit das Frontend-Gate es ohne
// Cytoscape/DOM importieren und testen kann.
export function structSig(nodes, edges) {
    const ns = (nodes || []).map(function(n) { return String(n.id); }).sort().join(',');
    const es = (edges || []).map(function(e) {
        const ends = edgeEnds(e);
        const a = ends[0], b = ends[1];
        return a < b ? a + '|' + b : b + '|' + a;
    }).sort().join(';');
    return ns + '#' + es;
}

// Kanten-Endpunkte: mal {source,target} (Cytoscape), mal {from,to} (Backend).
// EIN Ort fuer diese Normalisierung — die Spielart stand frueher an einem
// halben Dutzend Stellen (structSig, incident-mode, focus-mode, failure-compare)
// jeweils neu hingeschrieben. Gibt immer [sourceId, targetId] als Strings.
export function edgeEnds(e) {
    const s = e.source != null ? e.source : (e.from != null ? e.from : '');
    const t = e.target != null ? e.target : (e.to != null ? e.to : '');
    return [String(s), String(t)];
}

// Array / Set / Objekt-Keys -> { id: true }. Erwartet IDs (Strings), NICHT eine
// rohe Cytoscape-Collection — die liefert aus forEach Node-OBJEKTE, die hier zu
// Muell-Schluesseln wuerden; Aufrufer bilden vorher mit .map(n => n.id()) ab.
// (Genau dieser Fehler machte den Ausfallvergleich einmal wirkungslos.)
export function toIdSet(x) {
    const s = {};
    if (!x) return s;
    if (typeof x.forEach === 'function' && !Array.isArray(x)) {
        x.forEach(function(v) { s[String(v)] = true; });
        return s;
    }
    (Array.isArray(x) ? x : Object.keys(x)).forEach(function(v) { s[String(v)] = true; });
    return s;
}

/** "30s" oder "2m" — was in der Aufschrift steht. */
export function refreshLabel(knotenzahl) {
    const ms = refreshIntervallMs(knotenzahl);
    return ms >= 60000 ? (ms / 60000) + 'm' : (ms / 1000) + 's';
}

// ── Host-Formular: zwei Zabbix-Versionen, zwei verschiedene URLs ─────────
//
// Es gibt KEINE Adresse, die auf beiden funktioniert. Nachgemessen an einer
// 7.0.31 und einer 7.4.12:
//
//                          action=host.edit        action=popup&popup=host.edit
//   Zabbix 7.0             vollstaendige Seite     Fatal error
//   Zabbix 7.4             JSON-Fragment           funktioniert
//
// Auf 7.0 kennt CControllerPopup ueberhaupt nur 'acknowledge.edit', und sein
// Pflichtfeld heisst 'popup_action' — ein Aufruf mit 'popup' endet dort auf
// der roten Seite "Fatal error, please report to the Zabbix team". Auf 7.4
// existiert host.edit zwar, antwortet aber als JSON: in einem neuen Tab
// stuende roher Text.
//
// Gemeldet beim Anlegen eines Hosts aus einem Geisterknoten. Das Modul sagt
// 7.0 LTS und 7.4 zu, und dieser Weg war auf 7.0 nie begehbar.
//
// Die Entscheidung faellt im Backend, wo die Version bekannt ist
// (NT_CONFIG.host_edit_popup); hier steht nur noch, was daraus folgt.

export function hostEditUrl(basis, params) {
    const cfg = (typeof window !== 'undefined' && window.NT_CONFIG) || {};
    // Ohne Angabe die Popup-Form: das ist der Stand, der auf den aktuellen
    // Versionen laeuft, und ein fehlendes Feld soll die neueren nicht
    // schlechter stellen.
    const alsPopup = cfg.host_edit_popup !== false;
    let url = basis + 'zabbix.php?action='
        + (alsPopup ? 'popup&popup=host.edit' : 'host.edit');
    Object.keys(params || {}).forEach(function(k) {
        const v = params[k];
        if (v === undefined || v === null || v === '') return;
        url += '&' + k + '=' + encodeURIComponent(v);
    });
    return url;
}

export function mkTabTheme(dark) {
    // Der Dunkel-Zweig zieht die ECHTEN adaptiven Farbwerte (rgb) aus derselben
    // Messung wie das CSS-Theme — NICHT var(--nt-*): diese Tabs schreiben Farben
    // auch in SVG-Attribute (fill=/stroke= in render-health/render-stats), und
    // dort loest var() nicht auf. Reale Strings wirken in beiden Kontexten.
    // Scheitert die Messung (oder hell), gelten die alten festen Dunkelwerte als
    // Fallback. ok/warn/crit bleiben fest (Status-Farben adaptieren nicht).
    if (dark) {
        const a = ntAdaptiveTokens() || {};
        const pick = function(key, fallback) { return a[key] || fallback; };
        return {
            bg:      pick('--nt-bg', '#0d1117'),
            surface: pick('--nt-surface', '#161b22'),
            head:    pick('--nt-surface-2', '#1c2128'),
            hover:   pick('--nt-surface-3', '#21262d'),
            text:    pick('--nt-text-2', '#e6edf3'),
            sub:     pick('--nt-sub', '#8b949e'),
            subSoft: pick('--nt-muted', '#6e7681'),
            border:  pick('--nt-line', '#30363d'),
            borderSoft: pick('--nt-line-soft', '#21262d'),
            accent:'#0275b8', ok:'#4ade80', warn:'#fbbf24', crit:'#fca5a5'
        };
    }
    return { bg:'#ffffff', surface:'#f8fafc', head:'#f1f5f9', hover:'#f1f5f9',
             text:'#1f2c33', sub:'#64748b', subSoft:'#94a3b8',
             border:'#dfe4e7', borderSoft:'#eef2f5', accent:'#0275b8',
             ok:'#166534', warn:'#92400e', crit:'#9c1a25' };
}

// aggregateValues — Sum/Avg/Min/Max/P50/P95/P99 ueber non-null numerische
// Werte. Strikte number-Filterung damit numeric-Strings ("12.5") im
// Sum-Modus keine String-Konkatenation ausloesen. Perzentile linear
// interpoliert. War 2× dupliziert (items-pivot + CSV-Export).
export function aggregateValues(values, mode) {
    const nums = values.filter(function(v) {
        return typeof v === 'number' && isFinite(v);
    });
    if (nums.length === 0) return null;
    if (mode === 'sum') return nums.reduce(function(a, b) { return a + b; }, 0);
    if (mode === 'max') return Math.max.apply(null, nums);
    if (mode === 'min') return Math.min.apply(null, nums);
    if (mode === 'p50' || mode === 'p95' || mode === 'p99') {
        const sorted = nums.slice().sort(function(a, b) { return a - b; });
        const pct = mode === 'p50' ? 0.5 : mode === 'p95' ? 0.95 : 0.99;
        const idx = pct * (sorted.length - 1);
        const lo = Math.floor(idx), hi = Math.ceil(idx);
        if (lo === hi) return sorted[lo];
        const w = idx - lo;
        return sorted[lo] * (1 - w) + sorted[hi] * w;
    }
    return nums.reduce(function(a, b) { return a + b; }, 0) / nums.length;
}

// fmtItemValue — formatiert einen Item-Wert mit seinen Zabbix-Units.
// Numerische Werte mit großen Zahlen werden abgekürzt (1234567 → 1.23M).
// Für Bytes-Units (B) wird in passende Größenordnungen umgerechnet.
// String-Werte werden 1:1 durchgereicht (max 32 Zeichen).
export function fmtItemValue(value, units) {
    if (value === null || value === undefined || value === '') return '\u2014';
    units = units || '';
    const num = Number(value);
    // Numerischer Wert?
    if (!isNaN(num) && isFinite(num) && /^[-+]?\d/.test(String(value).trim())) {
        // Bytes-spezifische Formatierung
        if (units === 'B' || units === 'Bps') {
            const abs = Math.abs(num);
            if (abs >= 1e12) return (num / 1e12).toFixed(2) + ' T' + units;
            if (abs >= 1e9)  return (num / 1e9).toFixed(2)  + ' G' + units;
            if (abs >= 1e6)  return (num / 1e6).toFixed(2)  + ' M' + units;
            if (abs >= 1e3)  return (num / 1e3).toFixed(1)  + ' K' + units;
            return num.toFixed(0) + ' ' + units;
        }
        // Sehr große oder sehr kleine Zahlen abkürzen
        const abs = Math.abs(num);
        let formatted;
        if (abs >= 1e9)      formatted = (num / 1e9).toFixed(2) + 'G';
        else if (abs >= 1e6) formatted = (num / 1e6).toFixed(2) + 'M';
        else if (abs >= 1e3) formatted = (num / 1e3).toFixed(1) + 'K';
        else if (abs > 0 && abs < 0.01) formatted = num.toExponential(2);
        else if (Number.isInteger(num)) formatted = String(num);
        else formatted = num.toFixed(2);
        return units ? (formatted + ' ' + units) : formatted;
    }
    // String-Wert — kürzen bei Bedarf
    const s = String(value);
    return s.length > 32 ? s.substring(0, 30) + '\u2026' : s;
}

// Ein Element mit Inline-CSS und Text bauen.
//
// Stand dreimal fast gleich im Code (edge-detail, path-list, color-scales-ui).
// Der Text geht IMMER über textContent — dieser Helfer ist einer der Gründe,
// warum die neuen Panels ohne innerHTML auskommen, obwohl dort Portnamen und
// Nachbarnamen von fremden Geräten landen.
export function el(tag, css, text) {
    const e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (text !== undefined && text !== null) e.textContent = String(text);
    return e;
}

/**
 * Ist die Zabbix-Seite dunkel? Gemessen, nicht geraten.
 *
 * WARUM NICHT AM THEME-NAMEN
 * --------------------------
 * Der Aufrufer reicht einen Hinweis herein, der auf dem DATEINAMEN des
 * eingebundenen Stylesheets beruht (detectZabbixDark in tabs.js, dort steht
 * auch, warum der Name allein nicht reicht). Die Seite selbst weiss es besser
 * als jede Namensliste — also fragen wir sie.
 *
 * MEHRERE ELEMENTE, NICHT NUR EINES. Die erste Fassung mass nur <main> und
 * gab bei durchsichtigem Hintergrund sofort den Hinweis zurueck. Genau das
 * ist bei Zabbix aber der Normalfall: die Grundfarbe liegt auf <body> oder
 * einem Wrapper, <main> erbt sie nur optisch und meldet selbst
 * "rgba(0,0,0,0)". Damit lief die Messung praktisch nie, und uebrig blieb die
 * Dateinamen-Heuristik, die sie ersetzen sollte.
 *
 * Jetzt wird die Kette von innen nach aussen abgeklopft und das erste
 * Element genommen, das wirklich eine Farbe traegt.
 *
 * @param {boolean} hinweis Voreinstellung, wenn sich nirgends etwas messen laesst.
 */
// Relative Luminanz (sRGB) einer [r,g,b]-Farbe.
function _lum(c) {
    const kanal = function(x) {
        x = x / 255;
        return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * kanal(c[0]) + 0.7152 * kanal(c[1]) + 0.0722 * kanal(c[2]);
}

// Die Hintergrundfarbe der Zabbix-Seite als [r,g,b], oder null. Reihenfolge der
// Kandidaten wie gehabt; Alpha 0 heisst "nur Durchsicht" -> weitersuchen.
function sampleBg() {
    const kandidaten = [
        document.querySelector('main'),
        document.querySelector('.wrapper'),
        document.body,
        document.documentElement
    ];
    for (let i = 0; i < kandidaten.length; i++) {
        const el = kandidaten[i];
        if (!el) continue;
        const m = (window.getComputedStyle(el).backgroundColor || '').match(/rgba?\(([^)]+)\)/);
        if (!m) continue;
        const t = m[1].split(',').map(function(v) { return parseFloat(v); });
        if (t.length > 3 && t[3] === 0) continue;
        return [t[0], t[1], t[2]];
    }
    return null;
}

// Die Textfarbe der Zabbix-Seite als [r,g,b], oder null.
function sampleText() {
    const kandidaten = [document.querySelector('main'), document.querySelector('.wrapper'), document.body];
    for (let i = 0; i < kandidaten.length; i++) {
        const el = kandidaten[i];
        if (!el) continue;
        const m = (window.getComputedStyle(el).color || '').match(/rgba?\(([^)]+)\)/);
        if (!m) continue;
        const t = m[1].split(',').map(function(v) { return parseFloat(v); });
        return [t[0], t[1], t[2]];
    }
    return null;
}

export function seiteIstDunkel(hinweis) {
    try {
        const bg = sampleBg();
        if (!bg) return !!hinweis;
        // 0.18 statt 0.5: die Grenze soll dunkle Themes treffen, nicht bloss
        // graue. Sie liegt bei etwa #777; Zabbix' dark-Themes liegen weit
        // darunter, die blauen/hellen weit darueber.
        return _lum(bg) < 0.18;
    } catch (e) {
        // getComputedStyle kann in exotischen Kontexten werfen. Dann gilt der
        // Hinweis; ein Fehler hier darf die Karte nicht kosten.
        return !!hinweis;
    }
}

// ── Adaptives Theme: Zabbix' echte Dunkel-Farben in die Modul-Token ─────────
//
// Das Modul hatte eine feste GitHub-graue Dunkel-Palette. Zabbix 8 bringt
// mehrere dunkle Themes (dark-blue = Navy, dark, dark-classic, hc-dark). Statt
// je Theme zu pflegen, messen wir Hintergrund + Textfarbe und leiten die
// CHROME-Token farbton-erhaltend ab — grau bleibt grau, navy bleibt navy. Nur
// im Dunkelmodus (hell behaelt die statische Palette); Status-Farben
// (ok/warn/crit) bleiben fix. Scheitert das Messen, greift die CSS-Klasse.
function _mix(a, b, t) {
    return [Math.round(a[0] + (b[0] - a[0]) * t),
            Math.round(a[1] + (b[1] - a[1]) * t),
            Math.round(a[2] + (b[2] - a[2]) * t)];
}
function _rgb(c) { return 'rgb(' + c[0] + ',' + c[1] + ',' + c[2] + ')'; }
// Alle drei Kanaele innerhalb von tol um target? (fuer die HC-Erkennung).
function _near(c, target, tol) {
    return Math.abs(c[0] - target) <= tol && Math.abs(c[1] - target) <= tol
        && Math.abs(c[2] - target) <= tol;
}

let _ntTokenCache = null;   // null = noch nicht gemessen; false = kein Adaptiv

function ntAdaptiveTokens() {
    if (_ntTokenCache !== null) return _ntTokenCache;
    let res = false;
    try {
        const bg = sampleBg();
        const tx = sampleText();
        if (bg && tx && _lum(bg) < 0.18) {
            // High-Contrast (hc-dark): bg nahe reinschwarz UND Text nahe
            // reinweiss. Dort die Text-/Linienfarben naeher am Text halten
            // (kraeftiger) statt Mitteltoene zu mischen — ein Hochkontrast-Theme
            // will ueberall hohen Kontrast. dark-blue/dark/dark-classic erkennen
            // das nicht (bg nicht reinschwarz bzw. Text nicht reinweiss) und
            // bleiben bei den weichen Faktoren. Flaeche = Hintergrund leicht
            // Richtung Text aufgehellt; Muted/Linien dazwischen (Farbton bleibt).
            const hc = _near(bg, 0, 16) && _near(tx, 255, 16);
            const f = hc
                ? { s1:0.08, s2:0.14, s3:0.26, t2:0.05, sub:0.22, muted:0.32, faint:0.44, ln:0.38, lns:0.22 }
                : { s1:0.07, s2:0.12, s3:0.22, t2:0.08, sub:0.42, muted:0.55, faint:0.68, ln:0.20, lns:0.11 };
            res = {
                '--nt-bg':        _rgb(bg),
                '--nt-surface':   _rgb(_mix(bg, tx, f.s1)),
                '--nt-surface-2': _rgb(_mix(bg, tx, f.s2)),
                '--nt-surface-3': _rgb(_mix(bg, tx, f.s3)),
                '--nt-text':      _rgb(tx),
                '--nt-text-2':    _rgb(_mix(tx, bg, f.t2)),
                '--nt-sub':       _rgb(_mix(tx, bg, f.sub)),
                '--nt-muted':     _rgb(_mix(tx, bg, f.muted)),
                '--nt-faint':     _rgb(_mix(tx, bg, f.faint)),
                '--nt-line':      _rgb(_mix(bg, tx, f.ln)),
                '--nt-line-soft': _rgb(_mix(bg, tx, f.lns))
            };
        }
    } catch (e) {
        res = false;
    }
    _ntTokenCache = res;
    return res;
}

// Die adaptiven Dunkel-Token inline auf ein Element schreiben (inline schlaegt
// die CSS-Klasse, auch bei body-Floats). Ohne Treffer: nichts tun -> die
// statische .nt-dark-Palette gilt weiter.
export function paintAdaptive(el) {
    if (!el) return;
    const t = ntAdaptiveTokens();
    if (!t) return;
    for (const k in t) {
        if (Object.prototype.hasOwnProperty.call(t, k)) {
            el.style.setProperty(k, t[k]);
        }
    }
}

// Messung vergessen — einmal je Voll-Render aufgerufen, damit ein Theme-Wechsel
// (mit Neu-Render) frisch gemessen wird; Floats nutzen danach den Cache.
export function resetAdaptiveTheme() { _ntTokenCache = null; }

/**
 * Die Zeichenflaeche leeren, aber den Lade-Hinweis stehen lassen.
 *
 * Stand achtmal wortgleich in den Render-Modulen. Die Ausnahme fuer
 * #nt-loading ist der Grund, warum es kein schlichtes innerHTML = '' ist:
 * das Element gehoert der Seite, nicht dem Tab, und wer es mitloescht, hat
 * beim naechsten Laden keinen Hinweis mehr — sichtbar wird das erst auf einer
 * langsamen Instanz.
 */
export function clearWrap(wrap) {
    if (!wrap) return;
    Array.from(wrap.children).forEach(function(ch) {
        if (ch.id !== 'nt-loading') wrap.removeChild(ch);
    });
}
