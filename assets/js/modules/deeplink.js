// deeplink.js — teilbarer Diagnose-Link: den aktuellen Blick (Fokus + Zeit +
// Layer) in eine URL schreiben und aus einer URL wiederherstellen.
//
// Warum: ein Ticket wie „hier war der Uplink vor dem Umbau, schau dir Port 24
// an" — ein Kollege oeffnet denselben Kartenausschnitt mit denselben aktiven
// Kantenfiltern und (sofern Snapshots vorliegen) demselben Zeitpunkt. Der Link
// traegt nur IDs/Filter; das Backend schneidet auf die Rechte des Empfaengers
// (siehe deeplink-core.js).
//
// Der Zustand wird NICHT aus einer eigenen Registry gelesen, sondern von den
// echten Toggle-Buttons (opacity-Signal, toolbar.js) und ueber deren
// Klick-Handler angewandt. So kann der Deeplink nicht vom tatsaechlichen
// Toggle-Verhalten abdriften — eine einzige Wahrheit, die der Nutzer auch
// selbst bedient. render-tech.js wendet die Overlays bei jedem Build erneut aus
// dem gespeicherten Zustand an, deshalb traegt der abschliessende Fokus-Render
// die Layer korrekt auf die gefilterte Teilmenge.

import { encodeDeeplink, decodeDeeplink, LAYER_BTN } from './deeplink-core.js';
import { getFocusId, getFocusHops, setFocus, getServiceFocusIds, setServiceFocus } from './focus-mode.js';
import { isHistoryActive, getTs, restoreHistoryTs } from './history-mode.js';
import { t } from './i18n.js';

// Ein Toggle-Button gilt als „an", wenn seine opacity auf '1' steht (toolbar.js
// setzt bei jedem Label-Refresh '1' oder '0.5'). Vor dem ersten Refresh ist sie
// '' — dann gilt er als aus.
function _btnOn(id) {
    const b = document.getElementById(id);
    return !!(b && b.style && b.style.opacity === '1');
}

// Aktuell aktive Layer als Schluesselliste.
function currentLayers() {
    return Object.keys(LAYER_BTN).filter(function(k) { return _btnOn(LAYER_BTN[k]); });
}

// Den aktuellen Blick als vollstaendige, teilbare URL bauen. focusFallbackId:
// wenn gerade KEIN Fokus aktiv ist, fokussiert der Link den angeklickten Host
// (das Kontextmenue liegt an einem Host — so landet der Empfaenger auf dessen
// Nachbarschaft, statt auf der ganzen Karte).
export function buildDiagnosticUrl(focusFallbackId) {
    // Beide Fokus-Arten werden kodiert, aber exklusiv: der Einzelhost-Fokus als
    // nt_focus (+hops), der Service-Fokus als nt_svc = die HOST-MENGE (IDs, nie
    // der Service-Name — das Backend schneidet beim Empfaenger ohnehin auf
    // Rechte, und das Banner-Label stellt restoreFromUrl aus der aktuellen
    // Mitgliedschaft wieder her). Ist gar kein Fokus aktiv, fokussiert der Link
    // den angeklickten Host (das Kontextmenue liegt an einem Host), statt den
    // Empfaenger auf die ganze Karte zu schicken.
    const hostFocusId = getFocusId();
    const focusOn = hostFocusId !== null;
    const svcIds = (!focusOn) ? getServiceFocusIds() : null;   // null | string[]
    const svcOn = !!(svcIds && svcIds.length);
    const state = {
        focusId:    focusOn ? hostFocusId : (svcOn ? null : (focusFallbackId || null)),
        hops:       focusOn ? getFocusHops() : (svcOn ? 0 : (focusFallbackId ? 2 : 0)),
        serviceIds: svcOn ? svcIds : null,
        ts:         isHistoryActive() ? getTs() : 0,
        layers:     currentLayers(),
    };
    let q = encodeDeeplink(state, window.location.search);
    // Fokus/Zeit/Layer sind Tech-Tab-Zustand: den Empfaenger dorthin leiten.
    const p = new URLSearchParams(q);
    p.set('nt_tab', 'tech');
    q = p.toString();
    return window.location.origin + window.location.pathname + (q ? '?' + q : '');
}

// In die Zwischenablage kopieren — gleiches Muster wie device-report.js:
// execCommand('copy') statt navigator.clipboard, das auf einer Zabbix-
// Installation ueber http lautlos scheitert. Gibt die URL bei Erfolg zurueck,
// sonst null, damit der Aufrufer eine Rueckmeldung geben kann.
export function copyDiagnosticLink(focusFallbackId) {
    const url = buildDiagnosticUrl(focusFallbackId);
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.style.cssText = 'position:fixed;top:-1000px;left:-1000px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok ? url : null;
}

// Ob die URL ueberhaupt etwas Wiederherzustellendes traegt.
export function urlHasDeeplink() {
    const st = decodeDeeplink(window.location.search);
    return !!(st.focusId || (st.serviceIds && st.serviceIds.length)
        || st.ts || (st.layers && st.layers.length));
}

// Das Service-Label aus der AKTUELLEN Mitgliedschaft wiederherstellen — der
// Link traegt nur Host-IDs, nie den Namen. Den Service finden, dessen Host-Menge
// GENAU der kodierten entspricht (richtungsunabhaengig ueber sortierten
// Vergleich). Kein Treffer (Service seit dem Teilen umbenannt/entfernt) ->
// generisches Label; der Fokus greift trotzdem, denn die IDs filtern die Karte.
function serviceLabelForIds(ids) {
    const want = ids.slice().map(String).sort().join(',');
    const nodes = (window._ntLastData && window._ntLastData.nodes) || [];
    const byLabel = {};
    nodes.forEach(function(n) {
        (n.services || []).forEach(function(lbl) {
            (byLabel[lbl] = byLabel[lbl] || []).push(String(n.id));
        });
    });
    for (const lbl in byLabel) {
        if (byLabel[lbl].slice().sort().join(',') === want) return lbl;
    }
    return t('focus.service.restored');
}

// Nach dem ersten Graph-Aufbau aus der URL wiederherstellen. Einmalig:
// _done verhindert, dass ein spaeterer Re-Render (Toggle, 30s-Refresh) den
// Blick erneut aus der inzwischen veralteten URL ueberschreibt.
let _done = false;
export function restoreFromUrl() {
    if (_done) return;
    _done = true;
    const st = decodeDeeplink(window.location.search);

    // 1) Layer: Buttons, deren Ist-Zustand vom Soll abweicht, klicken. Der
    //    echte Handler erledigt save + apply/clear + Label. fdb/ospf/bgp/ip
    //    loesen dabei je einen Re-Render aus — fuer eine einmalige Herstellung
    //    vertretbar; render-tech wendet die Styling-Overlays danach aus dem
    //    gespeicherten Zustand erneut an.
    Object.keys(LAYER_BTN).forEach(function(k) {
        const want = st.layers.indexOf(k) >= 0;
        if (_btnOn(LAYER_BTN[k]) !== want) {
            const b = document.getElementById(LAYER_BTN[k]);
            if (b) b.click();
        }
    });

    // 2) Fokus zuletzt unter den Render-Aktionen: setFocus/setServiceFocus
    //    rendert gefiltert neu und traegt dabei die oben gesetzten Overlays auf
    //    die Teilmenge. Die zwei Fokus-Arten sind exklusiv — Einzelhost gewinnt,
    //    falls (unerwartet) beide Parameter vorlaegen.
    if (st.focusId) {
        setFocus(st.focusId, st.hops || 1);
    } else if (st.serviceIds && st.serviceIds.length) {
        setServiceFocus(st.serviceIds, serviceLabelForIds(st.serviceIds));
    }

    // 3) Zeit: History aktivieren und auf T springen (async in history-mode
    //    gekapselt). Ohne vorliegende Snapshots bleibt der Regler leer — kein
    //    Fehler, nur kein Topologie-Diff.
    if (st.ts) { try { restoreHistoryTs(st.ts); } catch (e) {} }
}
