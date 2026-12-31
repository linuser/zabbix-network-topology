// history-mode.js — History-Slider zum Zurückspielen vergangener
// Trigger-Status. Aktiviert per Toolbar-Button.
//
// Bedienung:
//   - Toggle-Button "🕐 Historie" in der Toolbar
//   - Bei Aktivierung: Slider-Bar zwischen Toolbar und Canvas
//   - Range-Dropdown: 1h / 24h / 7d
//   - Slider: setzt Cursor-Position im Range
//   - Play/Pause: schrittweises Auto-Forward (Step = Range/100)
//   - ✕ verlässt History-Mode → wieder Live
//
// Effekt auf die Map (alle Tabs):
//   - Hosts ohne aktives Problem zur Cursor-Zeit: opacity 0.3
//   - Hosts mit aktivem Problem: ihre damalige Severity-Farbe
//   - Live-Refresh ist im History-Mode pausiert
//
// Datenfluss:
//   - Beim Range-Wechsel oder Aktivierung: ein Backend-Call
//     (network.topology.history?from=...&to=...&groupids[]=...)
//   - Antwort wird gecached (im Modul)
//   - Slider-Move filtert clientseitig: pro Host wird die zur Zeit T
//     aktive Severity berechnet (höchste sev der zu T offenen Trigger)
//   - Re-Render via _ntRender() — der Render holt sich die berechneten
//     Severities aus _ntHistoryActive

import { t } from './i18n.js';
import { fetchJson } from './http.js';
import { isDark } from './utils.js';

let _active = false;
let _bar = null;
let _slider = null;
let _timeLabel = null;
let _rangeSel = null;
let _playBtn = null;
let _playTimer = null;
let _playSpeed = 1;     // 1x = 1 Step pro Sekunde
let _eventsCache = null;       // { from, to, events, fetchedAt }
let _currentTs = 0;            // aktueller Cursor-Timestamp
let _pendingTargetTs = 0;      // Deeplink-Ziel: Cursor nach dem Laden hierhin setzen
let _liveRefreshPauseFn = null;  // Callback um Live-Refresh zu pausieren
let _liveRefreshResumeFn = null;
let _renderFn = function() {};

// Topologie-Zeitreise (zusaetzlich zur Severity-Ebene): der Diff des gewaehlten
// Zeitpunkts gegen jetzt, aus network.topology.toposnap.
let _topoDiff = null;          // { added:[], removed:[], moved:[] } fuer den Cursor
let _topoAvailable = false;    // gibt es ueberhaupt Snapshot-Historie?
let _topoSnapTs = [];          // alle Snapshot-Zeiten im Fenster (Marker)
let _topoSeq = 0;              // Race-Guard wie _fetchSeq
let _topoTimer = null;         // Debounce fuer den Snapshot-Fetch beim Scrubben
let _topoSummary = null;       // Inline-Zusammenfassung "+N -N" in der Leiste
let _snapList = null;          // <datalist> fuer die Marker auf dem Slider

// Re-Render-Callback — wird vom Hauptmodul gesetzt damit history-mode
// einen Re-Render triggern kann.
export function setHistoryRenderCallback(fn) { _renderFn = fn; }

// Live-Refresh Pause/Resume — gesetzt vom Hauptmodul (Auto-Refresh-Timer)
export function setLiveRefreshHooks(pauseFn, resumeFn) {
    _liveRefreshPauseFn = pauseFn;
    _liveRefreshResumeFn = resumeFn;
}

const RANGE_PRESETS = [
    { lbl: '1h', sec: 3600 },
    { lbl: '24h', sec: 86400 },
    { lbl: '7d', sec: 7 * 86400 },
];

function fmtTs(ts) {
    const d = new Date(ts * 1000);
    const pad = function(n) { return n < 10 ? '0' + n : '' + n; };
    return pad(d.getDate()) + '.' + pad(d.getMonth() + 1) + '.'
        + d.getFullYear() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
}

function buildBaseUrl() {
    const p = window.location.pathname;
    const i = p.indexOf('/zabbix.php');
    return i > 0 ? p.substring(0, i + 1) : '/';
}

// Pro Host die aktive Severity zum Timestamp ts aus der Event-Liste.
//
// Offene Probleme werden ueber ihre PROBLEM-eventid verwaltet, NICHT ueber den
// Trigger-Namen: ein PROBLEM (val=1) oeffnet open[id], ein RECOVERY (val=0)
// schliesst GENAU das Problem mit open[pid] (pid = die vom Backend aufgeloeste
// geschlossene Problem-eventid). Vorher lief das ueber den Namen — zwei
// gleichnamige Trigger, oder mehrere Probleme desselben Triggers, ueberschrieben
// sich dann gegenseitig und eine Recovery loeschte das falsche Problem
// (Review #8). Hoechste offene Severity = Host-Severity.
//
// Pur und exportiert, damit ci:frontend die Aussage ohne Browser pruefen kann.
// Returns: { hostid: severity, ... } — nur Hosts mit aktivem Problem.
export function severitiesFromEvents(eventsByHost, ts) {
    const result = {};
    Object.keys(eventsByHost || {}).forEach(function(hid) {
        const evs = eventsByHost[hid] || [];
        const open = {};   // problem-eventid → severity, offen zum Zeitpunkt ts
        for (let i = 0; i < evs.length; i++) {
            const e = evs[i];
            if (e.ts > ts) break;
            if (e.val === 1) {
                open[e.id] = e.sev;
            } else if (e.pid != null) {
                delete open[e.pid];
            }
        }
        let max = 0;
        Object.keys(open).forEach(function(k) {
            if (open[k] > max) max = open[k];
        });
        if (max > 0) result[hid] = max;
    });
    return result;
}

function computeSeveritiesAt(ts) {
    if (!_eventsCache || !_eventsCache.events) return {};
    return severitiesFromEvents(_eventsCache.events, ts);
}

// Den Topologie-Diff eines Zeitpunkts auf die Live-Kantenliste anwenden:
// Kanten, die seit T NEU sind, als _histNew markieren; Kanten, die es zu T GAB
// und jetzt nicht mehr, als _histGone injizieren (sie stehen nicht in den
// Live-Kanten). Zuordnung ueber das sortierte Host-Paar — der Diff-Schluessel
// traegt die Host-IDs ("idA|idB[#port]").
//
// Idempotent: entfernt zuerst die zuvor injizierten Kanten und loescht die
// Markierungen, damit wiederholtes Anwenden auf DERSELBEN Liste (jeder Render
// ruft das erneut) nichts akkumuliert. Pur und exportiert — ci:frontend prueft
// die Zuordnung ohne Browser.
export function applyTopoDiffToEdges(edges, nodes, diff) {
    if (!Array.isArray(edges)) return edges;

    // 1. Aufraeumen: injizierte raus (rueckwaerts wegen splice), Markierung weg.
    for (let i = edges.length - 1; i >= 0; i--) {
        if (edges[i] && edges[i]._histGone) {
            edges.splice(i, 1);
        } else if (edges[i]) {
            delete edges[i]._histNew;
        }
    }
    if (!diff) return edges;

    const nodeIds = {};
    (nodes || []).forEach(function(n) { nodeIds[String(n.id)] = true; });

    // "idA|idB#sfx" -> "idA|idB"
    const pairOf = function(k) {
        const h = String(k).indexOf('#');
        return h < 0 ? String(k) : String(k).substring(0, h);
    };

    // Neu seit T: Markierung auf die passende Live-Kante (Paar-Ebene — bei einem
    // Buendel faellt das ganze Paar auf, was fuer "neu verkabelt" richtig ist).
    const addedPairs = {};
    (diff.added || []).forEach(function(a) {
        if (a && a.k) addedPairs[pairOf(a.k)] = true;
    });
    edges.forEach(function(e) {
        const s = String(e.source || e.from || '');
        const t2 = String(e.target || e.to || '');
        if (!s || !t2) return;
        // Ungeordnet pruefen: der Backend-Schluessel ist NUMERISCH sortiert
        // (PHP sort(): "9|10"), ein JS .sort() waere LEXIKOGRAFISCH ("10|9") und
        // traefe bei fast jedem Paar daneben. Darum beide Richtungen testen statt
        // neu zu sortieren — die removed-Kanten unten nehmen den Schluessel eh
        // direkt aus dem Diff.
        if (addedPairs[s + '|' + t2] || addedPairs[t2 + '|' + s]) e._histNew = true;
    });

    // Weg seit T: als Geisterkante injizieren — nur zwischen Knoten, die JETZT
    // auf der Karte liegen (sonst eine Kante ins Leere).
    (diff.removed || []).forEach(function(r, idx) {
        if (!r || !r.k) return;
        const parts = pairOf(r.k).split('|');
        const a = parts[0], b = parts[1];
        if (!a || !b || !nodeIds[a] || !nodeIds[b]) return;
        const ports = {};
        if (r.pa) ports[a] = r.pa;
        if (r.pb) ports[b] = r.pb;
        edges.push({
            id: 'histgone_' + String(r.k) + '_' + idx,
            from: a, to: b, _histGone: true, ports: ports,
        });
    });
    return edges;
}

// Async-Fetch des Snapshot-Diffs fuer einen Zeitpunkt.
async function fetchTopoSnap(at) {
    const cfg = window.NT_CONFIG;
    const groupids = (cfg && cfg.selected_groupids) || [];
    if (!groupids.length || !_eventsCache) return null;

    const params = new URLSearchParams();
    params.append('action', 'network.topology.toposnap');
    params.append('at', String(at));
    params.append('from', String(_eventsCache.from));
    params.append('to', String(_eventsCache.to));
    groupids.forEach(function(g) { params.append('groupids[]', String(g)); });

    const url = buildBaseUrl() + 'zabbix.php?' + params.toString();
    try {
        const data = await fetchJson(url, {
            credentials: 'same-origin',
            headers: { 'X-Requested-With': 'XMLHttpRequest' },
        });
        if (data.error) return null;
        return data;
    } catch (e) {
        return null;
    }
}

// Snapshot-Diff fuer den Cursor holen und anwenden (Race-geschuetzt).
async function refreshTopo(at) {
    const seq = ++_topoSeq;
    const data = await fetchTopoSnap(at);
    if (seq !== _topoSeq) return;   // neuere Anfrage in flight
    if (!data || !data.available) {
        _topoAvailable = false;
        _topoDiff = null;
        _topoSnapTs = [];
    } else {
        _topoAvailable = true;
        _topoDiff = data.diff || { added: [], removed: [], moved: [] };
        _topoSnapTs = Array.isArray(data.snap_ts) ? data.snap_ts : [];
    }
    setSnapMarkers();
    updateTopoSummary();
    _renderFn();
}

// Public — wird vom Render-Code aufgerufen (render-tech, render-mgmt etc.)
// um die History-Severities anzuwenden.
export function isHistoryActive() { return _active; }

// Fuer den teilbaren Diagnose-Link (deeplink.js): aktueller Cursor-Zeitpunkt,
// 0 wenn der History-Modus aus ist.
export function getTs() { return _active ? _currentTs : 0; }

// Deeplink-Wiederherstellung: History aktivieren und auf T springen. Waehlt das
// kleinste Range-Preset, das T abdeckt; den Cursor setzt applyRange nach dem
// Laden ueber _pendingTargetTs. No-op, wenn schon aktiv oder kein T.
export function restoreHistoryTs(ts) {
    ts = ts | 0;
    if (!ts || _active) return;
    activate(ts);
}
export function getHistorySeverities() {
    if (!_active) return null;
    return computeSeveritiesAt(_currentTs);
}
// Der Render-Code (network-topology.js) holt sich darueber den Topologie-Diff
// des Cursors, um neue/verschwundene Kanten auf der Karte hervorzuheben.
export function getHistoryTopoDiff() {
    if (!_active || !_topoAvailable) return null;
    return _topoDiff;
}

// Marker auf dem Slider: ein <datalist> mit den Snapshot-Zeiten. Browser
// zeichnen daraus Ticks auf dem Range-Input — kein eigenes Overlay noetig.
function setSnapMarkers() {
    if (!_snapList) return;
    while (_snapList.firstChild) _snapList.removeChild(_snapList.firstChild);
    _topoSnapTs.forEach(function(ts) {
        const o = document.createElement('option');
        o.value = String(ts);
        _snapList.appendChild(o);
    });
}

// Inline-Zusammenfassung "+N  -N  ⇄N" in der Leiste, Farbvokabular wie der
// Tabellen-Diff (neu=cyan, weg=violett, umgesteckt=amber). Leer, solange keine
// Snapshot-Historie da ist — dann ein dezenter Hinweis.
function updateTopoSummary() {
    if (!_topoSummary) return;
    while (_topoSummary.firstChild) _topoSummary.removeChild(_topoSummary.firstChild);
    // Akzentfarben theme-abhaengig waehlen — kein fester Hex (CLAUDE.md
    // "Farben — nie als fester Wert"). Die Leiste haengt an #nt-root in der
    // Zabbix-Flaeche; im Dunkel-Theme braucht es hellere Toene, sonst steht
    // dunkles Amber auf dunklem Grund. Dieselbe Logik wie die Geisterkante in
    // render-tech-style (dort violett #a78bfa/#8b5cf6 je Theme).
    const dark = isDark();
    if (!_topoAvailable || !_topoDiff) {
        _topoSummary.textContent = t('hist.topo.none');
        _topoSummary.style.color = dark ? '#fcd34d' : '#92400e';
        return;
    }
    _topoSummary.style.color = '';
    const add = (_topoDiff.added || []).length;
    const rem = (_topoDiff.removed || []).length;
    const mov = (_topoDiff.moved || []).length;
    const chip = function(txt, color) {
        const s = document.createElement('span');
        s.textContent = txt;
        s.style.cssText = 'color:' + color + ';font-weight:700;margin-right:8px';
        _topoSummary.appendChild(s);
    };
    // Immer alle drei zeigen (auch 0), damit die Leiste nicht springt.
    chip('+' + add, dark ? '#22d3ee' : '#0891b2');   // neu (cyan)
    chip('−' + rem, dark ? '#a78bfa' : '#7c3aed');   // weg (violett)
    chip('⇄' + mov, dark ? '#fbbf24' : '#d97706');   // umgesteckt (amber)
}

async function fetchHistory(rangeSec) {
    const cfg = window.NT_CONFIG;
    const groupids = (cfg && cfg.selected_groupids) || [];
    if (!groupids.length) return null;

    const now = Math.floor(Date.now() / 1000);
    const from = now - rangeSec;
    const to = now;

    const params = new URLSearchParams();
    params.append('action', 'network.topology.history');
    params.append('from', String(from));
    params.append('to', String(to));
    groupids.forEach(function(g) { params.append('groupids[]', String(g)); });

    const url = buildBaseUrl() + 'zabbix.php?' + params.toString();
    try {
        const data = await fetchJson(url, {
            credentials: 'same-origin',
            headers: { 'X-Requested-With': 'XMLHttpRequest' }
        });
        if (data.error) {
            console.warn('History fetch error:', data.error);
            return null;
        }
        return {
            from: data.from,
            to: data.to,
            events: data.events || {},
            truncated: !!data.truncated,
            fetchedAt: Date.now(),
        };
    } catch (e) {
        console.error('History fetch failed:', e);
        return null;
    }
}

function updateTimeLabel() {
    if (_timeLabel) _timeLabel.textContent = fmtTs(_currentTs);
}

function setSliderRange() {
    if (!_eventsCache || !_slider) return;
    _slider.min = String(_eventsCache.from);
    _slider.max = String(_eventsCache.to);
    _slider.value = String(_currentTs);
}

// Sequence-Counter für race-condition-Schutz: User kann schnell Range
// wechseln (1h → 24h → 7d → 24h). Ohne Sequenz würde der zuletzt
// returned-fetch _eventsCache überschreiben — auch wenn er veraltet ist.
let _fetchSeq = 0;

async function applyRange(rangeSec) {
    if (_bar) _bar.style.opacity = '0.5';
    const seq = ++_fetchSeq;
    const data = await fetchHistory(rangeSec);
    if (seq !== _fetchSeq) return;   // neuere Anfrage in flight → diese verwerfen
    if (_bar) _bar.style.opacity = '1';
    if (!data) {
        if (_timeLabel) _timeLabel.textContent = t('hist.load_error');
        return;
    }
    _eventsCache = data;
    _currentTs = data.to;     // Start am Ende des Range
    // Deeplink-Ziel: Cursor auf T setzen, sofern es ins geladene Fenster faellt
    // (sonst bleibt der Startwert data.to). Einmalig — danach zuruecksetzen.
    if (_pendingTargetTs) {
        if (_pendingTargetTs >= data.from && _pendingTargetTs <= data.to) {
            _currentTs = _pendingTargetTs;
        }
        _pendingTargetTs = 0;
    }
    setSliderRange();
    updateTimeLabel();
    _renderFn();
    // Topologie-Ebene fuer das neue Fenster laden (eigener Call, eigener
    // Race-Guard) — ruft nach Ankunft selbst _renderFn().
    refreshTopo(_currentTs);
}

function buildBar() {
    const bar = document.createElement('div');
    bar.id = 'nt-history-bar';
    bar.style.cssText = 'display:flex;align-items:center;gap:10px;padding:8px 12px;'
        + 'background:#fef3c7;border-bottom:1px solid #fcd34d;flex-wrap:wrap;'
        + 'transition:opacity 0.2s';

    // Icon + Label
    const lbl = document.createElement('span');
    // Uhr-Zeichen und fetter Titel als zwei Knoten statt als Markup —
    // t() liefert uebersetzten Text, und der gehoert in textContent.
    lbl.appendChild(document.createTextNode('\u{1F551} '));
    const lblStark = document.createElement('strong');
    lblStark.textContent = t('hist.title');
    lbl.appendChild(lblStark);
    lbl.style.cssText = 'font-size:13px;color:#78350f';
    bar.appendChild(lbl);

    // Range-Dropdown
    const rangeSel = document.createElement('select');
    rangeSel.id = 'nt-history-range';
    rangeSel.style.cssText = 'padding:3px 6px;border:1px solid var(--nt-faint,#cbd5e1);border-radius:4px;'
        + 'font-size:12px;background:var(--nt-surface,#fff)';
    RANGE_PRESETS.forEach(function(r, i) {
        const opt = document.createElement('option');
        opt.value = String(r.sec);
        opt.textContent = r.lbl;
        if (i === 1) opt.selected = true;   // Default 24h
        rangeSel.appendChild(opt);
    });
    bar.appendChild(rangeSel);
    _rangeSel = rangeSel;

    // Slider
    const slider = document.createElement('input');
    slider.type = 'range';
    slider.id = 'nt-history-slider';
    slider.style.cssText = 'flex:1;min-width:200px;cursor:pointer';
    slider.setAttribute('list', 'nt-history-snaps');
    bar.appendChild(slider);
    _slider = slider;

    // Marker-Liste: Snapshot-Zeiten als Ticks unter dem Slider.
    const dl = document.createElement('datalist');
    dl.id = 'nt-history-snaps';
    bar.appendChild(dl);
    _snapList = dl;

    // Zeit-Anzeige
    const tl = document.createElement('span');
    tl.id = 'nt-history-time';
    tl.style.cssText = 'font-family:monospace;font-size:12px;color:var(--nt-text,#0f172a);'
        + 'font-weight:700;min-width:130px;text-align:center;'
        + 'background:var(--nt-surface,#fff);padding:3px 8px;border-radius:4px;border:1px solid #fcd34d';
    tl.textContent = '\u2014';
    bar.appendChild(tl);
    _timeLabel = tl;

    // Topologie-Diff-Zusammenfassung (neu / weg / umgesteckt seit T vs. jetzt).
    const ts = document.createElement('span');
    ts.id = 'nt-history-topo';
    ts.style.cssText = 'font-size:12px;min-width:90px;white-space:nowrap';
    ts.title = t('hist.topo.tip');
    bar.appendChild(ts);
    _topoSummary = ts;

    // Play/Pause-Button
    const play = document.createElement('button');
    play.id = 'nt-history-play';
    play.textContent = '\u25B6';   // ▶
    play.style.cssText = 'padding:3px 10px;border:1px solid var(--nt-faint,#cbd5e1);border-radius:4px;'
        + 'background:var(--nt-surface,#fff);cursor:pointer;font-size:13px;color:var(--nt-text-2,#475569)';
    play.title = t('hist.play_pause');
    bar.appendChild(play);
    _playBtn = play;

    // Verlassen
    const close = document.createElement('button');
    close.textContent = t('hist.close');
    close.style.cssText = 'padding:3px 10px;border:1px solid var(--nt-faint,#cbd5e1);border-radius:4px;'
        + 'background:var(--nt-surface,#fff);cursor:pointer;font-size:12px;color:var(--nt-text-2,#475569);margin-left:auto';
    bar.appendChild(close);

    // Wiring
    rangeSel.addEventListener('change', function() {
        applyRange(parseInt(this.value, 10));
    });

    let _sliderTimer = null;
    slider.addEventListener('input', function() {
        _currentTs = parseInt(this.value, 10);
        updateTimeLabel();
        // Debounce Re-Render damit Slider flüssig bleibt
        if (_sliderTimer) clearTimeout(_sliderTimer);
        _sliderTimer = setTimeout(function() { _renderFn(); }, 50);
        // Snapshot-Diff separat und traeger nachziehen: der Backend-Call ist
        // teurer als die clientseitige Severity-Berechnung, und beim Durchziehen
        // des Sliders soll er nicht pro Pixel feuern.
        if (_topoTimer) clearTimeout(_topoTimer);
        _topoTimer = setTimeout(function() { refreshTopo(_currentTs); }, 220);
    });

    play.addEventListener('click', function() {
        if (_playTimer) {
            clearInterval(_playTimer);
            _playTimer = null;
            play.textContent = '\u25B6';
        } else {
            play.textContent = '\u23F8';   // ⏸
            _playTimer = setInterval(function() {
                if (!_eventsCache) return;
                const range = _eventsCache.to - _eventsCache.from;
                const step = Math.max(1, Math.floor(range / 100));
                _currentTs += step * _playSpeed;
                if (_currentTs >= _eventsCache.to) {
                    _currentTs = _eventsCache.to;
                    clearInterval(_playTimer);
                    _playTimer = null;
                    play.textContent = '\u25B6';
                }
                slider.value = String(_currentTs);
                updateTimeLabel();
                _renderFn();
                refreshTopo(_currentTs);
            }, 1000);
        }
    });

    close.addEventListener('click', deactivate);

    return bar;
}

function activate(targetTs) {
    if (_active) return;
    _active = true;

    // Live-Refresh pausieren
    if (_liveRefreshPauseFn) try { _liveRefreshPauseFn(); } catch (e) {}

    // Bar ins DOM einfügen — direkt nach der Toolbar
    const topbar = document.querySelector('.nt-topbar');
    if (!topbar || !topbar.parentNode) return;
    if (!_bar) _bar = buildBar();
    topbar.parentNode.insertBefore(_bar, topbar.nextSibling);

    // Deeplink-Ziel (restoreHistoryTs): das kleinste Range-Preset waehlen, das
    // T abdeckt, und den Cursor nach dem Laden dorthin setzen (applyRange zieht
    // _pendingTargetTs). Liegt T vor dem groessten Preset, den groessten nehmen
    // und spaeter clampen.
    targetTs = targetTs | 0;
    if (targetTs && _rangeSel) {
        _pendingTargetTs = targetTs;
        const needed = Math.floor(Date.now() / 1000) - targetTs;
        let pick = null;
        RANGE_PRESETS.forEach(function(r) {
            if (r.sec >= needed && (pick === null || r.sec < pick)) pick = r.sec;
        });
        if (pick === null) pick = RANGE_PRESETS[RANGE_PRESETS.length - 1].sec;
        _rangeSel.value = String(pick);
    }

    // Default-Range (oder das oben gewaehlte) laden
    applyRange(parseInt(_rangeSel.value, 10));

    // Toggle-Button visuell aktiv markieren
    const btn = document.getElementById('nt-btn-history');
    if (btn) {
        btn.style.background = '#fbbf24';
        btn.style.color = '#78350f';
    }
}

function deactivate() {
    if (!_active) return;
    _active = false;

    if (_playTimer) { clearInterval(_playTimer); _playTimer = null; }
    if (_topoTimer) { clearTimeout(_topoTimer); _topoTimer = null; }
    if (_bar && _bar.parentNode) _bar.parentNode.removeChild(_bar);
    _bar = null; _slider = null; _timeLabel = null; _rangeSel = null; _playBtn = null;
    _eventsCache = null;
    _currentTs = 0;
    _pendingTargetTs = 0;
    // Topologie-Zeitreise zuruecksetzen; der Render unten (mit isHistoryActive()
    // == false) raeumt die injizierten Geisterkanten wieder aus der Kantenliste.
    _topoDiff = null; _topoAvailable = false; _topoSnapTs = [];
    _topoSummary = null; _snapList = null;
    _topoSeq++;   // eine noch fliegende Snapshot-Antwort verwerfen

    // Toggle-Button zurück
    const btn = document.getElementById('nt-btn-history');
    if (btn) {
        btn.style.background = '';
        btn.style.color = '';
    }

    // Live-Refresh wieder an
    if (_liveRefreshResumeFn) try { _liveRefreshResumeFn(); } catch (e) {}

    // Re-Render damit die Live-Severities wieder erscheinen
    _renderFn();
}

function toggleHistoryMode() {
    if (_active) deactivate();
    else activate();
}

// Toggle-Button in der Toolbar anlegen — wird vom Toolbar-Setup aufgerufen.
export function addHistoryButton(bar, isFirstRun) {
    if (!bar || !isFirstRun) return;
    if (document.getElementById('nt-btn-history')) return;
    const b = document.createElement('button');
    b.id = 'nt-btn-history';
    b.className = 'btn-alt btn-small';
    b.style.marginLeft = '4px';
    b.textContent = t('hist.button');
    b.title = t('hist.button.tip');
    b.addEventListener('click', toggleHistoryMode);
    bar.appendChild(b);
}
