// render-tech.js — Technische Cytoscape-Ansicht (Standard-Tab "Technisch").
//
// Größter Brocken im Modul-Set. Verantwortlich für:
//   - Element-Aufbau (Nodes mit SVG-Icons, Edges mit Traffic-Labels)
//   - Layout-Wahl (Preset bei gespeicherten Positionen, Concentric bei sparse,
//     sonst Cose)
//   - Cytoscape-Initialisierung mit Style-Definitionen
//   - Event-Handler (Click → Detail+Highlight, Hover → Tooltip, Rechtsklick →
//     Kontextmenü, Drag → Position speichern, Doppelklick → Group collapse)
//   - Toolbar-Aufbau (delegiert an Callback ins Hauptmodul)
//   - Pin/Note-Wiederherstellung aus localStorage
//   - Auto-Refresh-Loop alle 30s
//
// State (Modul-privat):
//   _posSaveTimer — debounce-Timer für drag-save

import { esc, isDark, clearWrap, refreshIntervallMs, refreshLabel, structSig } from './utils.js';
import { t } from './i18n.js';
import { primaryGroup, SEV_COL, statusColor } from './severity.js';
import { makeNodeImage, clearImgCache } from './icons.js';
import {
    NT_GROUP_VIEW_KEY, NT_LLDP_KEY, NT_PERF_KEY, setGroupViewEffective,
    loadGroupOpen, toggleGroupOpen,
    loadBundleMode, loadBundleOpen, toggleBundleOpen,
    loadPositions, savePositions, loadPinned, loadNotes, loadLinks, addLink,
    savePinned, saveNote, setLinks, defaultLinkScope,
    loadLayout, loadTapholdMs, nodeSizeFactor
} from './storage.js';
import { aggregateByGroup, aggregateEndpoints, aggregateHostingChildren } from './aggregation.js';
import { configureLayoutHistory, syncLayoutHistoryNodes, markBeforeDrag, commitDrag, recordBefore } from './layout-history.js';
import { applyHighlight, resetHighlight, getActiveHighlightId } from './highlight.js';
import { isPathActive, clearPathState } from './path-highlight.js';
import { clearSimulation, isSimActive, recomputeSimulation } from './whatif.js';
import { clearRootCause, isRootCauseActive, runRootCause } from './root-cause.js';
import { clearIncident } from './incident-mode.js';
import { applyPortLabels } from './port-labels.js';
import { notifyTopoChanges } from './topo-notify.js';
import { showTip, hideTip, moveTip, showEdgeTip } from './tooltip.js';
import { showCtx, hideCtx } from './context-menu.js';
import { showDetail, hideDetail, refreshDetail } from './detail-panel.js';
import { showEdgeDetail, setGuessConfirmHandler } from './edge-detail.js';
import { setupLegend, setupBottomLegend } from './legend.js';
import { setupMinimap, showMinimap } from './minimap.js';
import {
    applyManualLinks, edgeLabel,
    isLinkModeActive, getLinkFirst, setLinkFirst, exitLinkMode
} from './manual-links.js';
import { ensureBaseToolbar } from './tabs.js';
import { arrangeUnlinked } from './unlinked-nodes.js';
import { updateKpi, refreshKpi } from './kpi.js';
import { applyTrafficHeatmap, startEdgeAnimation } from './traffic.js';
import { applyBundleView, bindBundleView, trunkData } from './parallel-links.js';
import { collapseLeaves, bindCollapse, leafCandidates, collapsePref,
         COLLAPSE_SCHWELLE } from './collapse-leaves.js';
import { buildLayoutConfig, letzterLayoutGrund } from './layouts.js';
import { buildCytoscapeStyle } from './render-tech-style.js';
import { injectInternetCloud, injectGhostNodes, injectOspfGhosts, injectBgpGhosts, buildNodeElements, buildEdgeElements, tagWlanAp, measuredEdgeStatus, edgeStatusKey } from './build-elements.js';
import { isFocusActive, isServiceFocusActive, filterToFocus, dropFocus, renderFocusBanner } from './focus-mode.js';
import { initClientFocus, revealClientsOf, hideAllClients, isClientNode } from './client-focus.js';
import { toast, toastTruncatedOnce } from './toast.js';
import { fetchJson } from './http.js';
import { setupGroupHulls, destroyGroupHulls } from './group-hulls.js';
import { runGroupClusterLayout } from './group-cluster-layout.js';
import { NT_GROUP_CLUSTER_KEY, loadGhostMode, loadRings, loadExpected, loadGuess, loadConflicts, loadVlanFilter, loadFdb, loadOspf, loadBgp, loadIp, loadVpn, loadSpof, loadResilience, loadFailureCompare, loadProxyView, loadShadows } from './storage.js';
import { applyRings } from './rings.js';
import { applyConflicts } from './conflict-layer.js';
import { applySpof } from './spof.js';
import { applyResilience } from './resilience.js';
import { showFailureCompare } from './failure-compare.js';
import { applyProxyView } from './proxy-view.js';
import { applyExpected } from './expected-links.js';
import { applyGuess } from './guess-links.js';
import { applyShadows } from './transit-shadow.js';
import { applyVlanFilter } from './vlan-filter.js';
import { perfBegin, perfMark } from './perf.js';

// ── Cross-Module-Glue: setupToolbar lebt im Hauptmodul ─────────────────────
// (es ist 228 Zeilen und ist eng mit render() und vielen Buttons verknüpft;
// es als Modul herauszuziehen wäre nochmal eine eigene Session)
let _setupToolbar = function() {};
export function setSetupToolbarCallback(fn) { _setupToolbar = fn; }

// ── B4: Guess-Kante per Ein-Klick bestaetigen ──────────────────────────────
// Das Detail-Panel (edge-detail.js) zeigt an einer Vermutungs-Kante einen
// "Bestaetigen"-Knopf und ruft diesen Handler. Er macht exakt dasselbe wie der
// Link-Modus (addLink optimistisch + Undo-Punkt + KPI), nur ohne den Stern-
// Modus-Umweg: er legt eine manuelle Verbindung zwischen den beiden Endpunkten
// an und entfernt die gepunktete Vermutung. Ein neuer applyGuess zeichnet sie
// nicht erneut (guess-links.js filtert Paare mit manueller Kante bereits weg).
setGuessConfirmHandler(function(ed) {
    const cy = ed.cy();
    if (!cy) return;
    const s  = ed.source().id();
    const tg = ed.target().id();
    const eid  = 'ml_' + s + '_' + tg;
    const eid2 = 'ml_' + tg + '_' + s;
    if (cy.getElementById(eid).length || cy.getElementById(eid2).length) {
        ed.remove();           // schon verbunden -> nur die Vermutung weg
        return;
    }
    recordBefore(cy);          // Undo-Punkt VOR der neuen Kante, wie im Link-Modus
    const lbl = edgeLabel(cy, s, tg);
    const mlScope = addLink(s, tg);
    cy.add({ data: { id: eid, source: s, target: tg, tLabel: lbl,
                     mlScope: mlScope, trafficIn: 0, trafficOut: 0 } });
    ed.remove();
    refreshKpi();
    const sN = cy.getElementById(s).data('label')  || s;
    const tN = cy.getElementById(tg).data('label') || tg;
    toast(t('guess.confirmed', { a: sN, b: tN }), 'success');
});

// ── Modul-State ────────────────────────────────────────────────────────────
let _posSaveTimer = null;

// A — Viewport ueber einen refresh-ausgeloesten Voll-Render retten.
// Normal fittet render() die Kamera (cy.fit auf alle Knoten). Loest aber der
// 30s-Auto-Refresh wegen einer STRUKTURAENDERUNG (Host/Kabel kommt dazu oder
// faellt weg) oder im Gruppenmodus ein volles render() aus, riss das den
// eingezoomten Blick jedes Mal auf "alles sehen" zurueck — Feldmeldung: der
// "big killer" beim Reinzoomen, um Geraetenamen zu lesen. Die Positionen bleiben
// ohnehin erhalten (Preset aus loadPositions); nur die Kamera sprang. Setzt der
// Refresh vor dem render() _ntRestoreViewport {zoom,pan}, stellen alle fit-Stellen
// im Render-Pfad stattdessen genau diese Kamera wieder her. Ein Erst-Render oder
// ein Tabwechsel setzt das Flag NICHT -> dort wird normal gefittet.
function fitOrRestore(cyInst) {
    if (!cyInst || (cyInst.destroyed && cyInst.destroyed())) return;
    const vp = window._ntRestoreViewport;
    if (vp && typeof vp.zoom === 'number' && vp.pan) {
        try { cyInst.viewport({ zoom: vp.zoom, pan: { x: vp.pan.x, y: vp.pan.y } }); return; }
        catch (e) { /* faellt unten auf fit zurueck */ }
    }
    try { cyInst.fit(cyInst.nodes(), 40); } catch (e) {}
}

// Vor einem refresh-ausgeloesten render() die aktuelle Kamera merken, damit
// fitOrRestore sie danach wiederherstellt. Ein Sicherheits-Timeout raeumt das
// Flag weg, falls layoutstop (das es sonst verbraucht) ausbleibt — sonst
// koennte ein spaeterer, unabhaengiger Render die alte Kamera erben.
function stashViewport(cyInst) {
    try {
        if (!cyInst || (cyInst.destroyed && cyInst.destroyed())) return;
        const p = cyInst.pan();
        window._ntRestoreViewport = { zoom: cyInst.zoom(), pan: { x: p.x, y: p.y } };
        clearTimeout(window._ntRestoreVpTimer);
        window._ntRestoreVpTimer = setTimeout(function() { window._ntRestoreViewport = null; }, 2500);
    } catch (e) { window._ntRestoreViewport = null; }
}


// ── Auto-Refresh-Fehler dezent sichtbar machen ─────────────────────────────
// Der 30s-Refresh zeigte Fehler bisher gar nicht (kein .catch, data.error
// ignoriert) → bei anhaltendem Backend-/Netz-Problem sah man still veraltete
// Daten. Nach >=2 Fehlversuchen in Folge ein kleines amber Badge oben rechts;
// verschwindet beim naechsten erfolgreichen Refresh. Ein einzelner Hiccup
// meldet noch nichts (Rausch-Vermeidung).
let _refreshFails = 0;
function _clearRefreshWarn() {
    _refreshFails = 0;
    const b = document.getElementById('nt-refresh-warn');
    if (b) b.remove();
}
// err: the fetchJson() error, if any — its message goes into the badge's
// tooltip, so a 504 is told apart from an expired session without devtools.
function _markRefresh(ok, err) {
    if (ok) { _clearRefreshWarn(); return; }
    _refreshFails++;
    if (_refreshFails < 2) return;
    const wrap = document.getElementById('nt-canvas-wrap');
    if (!wrap) return;
    let b = document.getElementById('nt-refresh-warn');
    if (!b) {
        b = document.createElement('div');
        b.id = 'nt-refresh-warn';
        b.style.cssText = 'position:absolute;top:10px;right:12px;z-index:9;'
            + 'background:var(--nt-warn-bg,#fef3c7);color:var(--nt-warn-text,#92400e);border:1px solid #f59e0b;border-radius:6px;'
            + 'padding:4px 10px;font:600 11px sans-serif;box-shadow:0 2px 6px rgba(0,0,0,0.12)';
        wrap.appendChild(b);
    }
    b.textContent = t('tech.refresh_stale');
    b.title = t('tech.refresh_stale.tip', { n: _refreshFails })
        + (err && err.message ? '\n' + err.message : '');
}

// ── ntShowExportOverlay: wird vom Export-Menü in setupToolbar aufgerufen ──
// (im Hauptmodul). Daher nicht hier — bleibt im Hauptmodul.

export function render(wrap, nodes, edges, dataUrl) {
    perfBegin('render tech (' + nodes.length + ' nodes, ' + edges.length + ' edges)');
    const pnl = document.getElementById('nt-detail');
    if (!nodes.length) {
        wrap.innerHTML = '<div style="display:flex;align-items:center;justify-content:center;'
                       + 'height:100%;color:#999">' + esc(t('tech.no_hosts')) + '</div>';
        return;
    }

    // Per-host focus (focus-mode.js): filter FIRST, before aggregation,
    // internet cloud and ghosts — Cytoscape then only lays out the hop
    // neighbourhood. rawNodes (below, for the KPI row) is thereby the focus
    // subset as well; the banner states the ratio.
    if (isFocusActive()) {
        const _f = filterToFocus(nodes, edges);
        if (_f.found) {
            nodes = _f.nodes;
            edges = _f.edges;
        } else {
            // Focus-Ziel ist aus den Daten verschwunden (Gruppe gewechselt, Host
            // geloescht) → Fokus still fallenlassen, ganze Karte zeigen. Beim
            // Service-Fokus gibt es keinen einzelnen "Fokus-Host", daher eine
            // eigene Meldung VOR dropFocus() (das raeumt den Service-Status weg).
            const wasService = isServiceFocusActive();
            dropFocus();
            toast(t(wasService ? 'focus.service.gone' : 'focus.gone'), 'warn');
        }
    }

    // Die unveraenderte Hostliste festhalten. Unten wird "nodes" dreimal
    // ersetzt — Gruppen-Aggregate, Internet-Wolke, Ghosts — und keines davon
    // ist ein ueberwachter Host. Die Kennzahlenzeile bekommt deshalb DIESE
    // Liste, dieselbe, die auch der 30-Sekunden-Refresh und refreshKpi()
    // benutzen. Vorher war der Render-Pfad der einzige, der die angereicherte
    // Fassung uebergab: wer im Gruppen-View eine Kante zog, sah die Zahl von
    // "3 Hosts" auf "47 Hosts" springen, ohne dass sich ein Host geaendert
    // haette.
    const rawNodes = nodes;

    const cfg = window.NT_CONFIG;
    const sel = (cfg && cfg.selected_group_names) || [];
    nodes.forEach(function(n) { n.id = String(n.id); n._primaryGroup = primaryGroup(n, sel); });

    // groupNames in der USER-AUSWAHL-Reihenfolge bauen (nicht in Node-Iter-
    // Reihenfolge, sonst wechselt die Spalten-Position bei jedem Render je
    // nach dem welcher Host zuerst kommt). Erst die Auswahl, dann eventuell
    // weitere Gruppen die nicht in der Auswahl sind aber durch Hosts auftauchen.
    const _present = {};
    nodes.forEach(function(n) { if (n._primaryGroup) _present[n._primaryGroup] = true; });
    const groupNames = [];
    sel.forEach(function(g) {
        if (_present[g]) { groupNames.push(g); _present[g] = false; }
    });
    // Noch nicht aufgenommene Gruppen (theoretisch Edge-Case) anhängen
    Object.keys(_present).forEach(function(g) {
        if (_present[g]) groupNames.push(g);
    });

    // Group-View aktiv? → Hosts werden zu Aggregat-Nodes verschmolzen.
    //
    // AB EINER SCHWELLE VON SELBST, nach demselben Muster wie der
    // Performance-Modus weiter unten: eine ausdrueckliche Wahl gewinnt, sonst
    // entscheidet die Groesse.
    //
    // Der Grund ist nicht Geschmack. Seit die Items stueckweise geholt werden,
    // schafft das Backend auch 5.000 Hosts — der Browser wird damit zur
    // naechsten Wand. Der Performance-Modus greift ab 400 Knoten und
    // VEREINFACHT sie; jenseits von etwa tausend hilft das nicht mehr, weil
    // ein Kraft-Layout ueber so viele Knoten Sekunden braucht und das Bild
    // danach ohnehin niemand lesen kann. Dann ist die Gruppenansicht die
    // ehrlichere Antwort: sie zeigt weniger, aber sie zeigt etwas.
    //
    // 1200 ist eine ABWAEGUNG, keine Messung — anders als die Zahlen im
    // Backend, die aus Speichermessungen stammen. Sie liegt bewusst deutlich
    // ueber der Perf-Schwelle, damit dazwischen der mildere Eingriff greift.
    //
    // '0' im localStorage heisst ausdruecklich AUS und schlaegt die Schwelle:
    // wer im Kontextmenue "Gruppenansicht verlassen" waehlt, bekommt seine
    // Einzelhosts, auch wenn es viele sind. Das ist die Notbremse, ohne die
    // eine automatische Umschaltung eine Bevormundung waere.
    const GROUP_VIEW_THRESHOLD = 1200;
    let _groupViewPref = null;
    try {
        const _gv = localStorage.getItem(NT_GROUP_VIEW_KEY);
        if (_gv !== null) _groupViewPref = (_gv === '1');
    } catch (e) {}

    const _autoGroup = _groupViewPref === null
        && groupNames.length > 1
        && nodes.length >= GROUP_VIEW_THRESHOLD;

    let _groupViewActive = _groupViewPref !== null ? _groupViewPref : _autoGroup;
    // Damit Toolbar und Kontextmenue denselben Zustand sehen wie die Karte.
    setGroupViewEffective(_groupViewActive && groupNames.length > 0);

    if (_autoGroup) {
        // Einmal sagen, WARUM die Karte anders aussieht als erwartet, und wie
        // man da wieder rauskommt. Ohne den Hinweis sieht es nach einem Fehler
        // aus — die Hosts sind ja "weg".
        // Stabile Kennung, NICHT die Knotenzahl: die schwankt bei jedem
        // 30-Sekunden-Refresh um ein paar Hosts, und der Hinweis kaeme dann
        // immer wieder. Einmal pro Sitzung genuegt.
        toastTruncatedOnce('autogroup',
            t('group.auto', { n: nodes.length }));
    }

    if (_groupViewActive && groupNames.length > 0) {
        const agg = aggregateByGroup(nodes, edges, loadGroupOpen());
        nodes = agg.nodes;
        edges = agg.edges;
    }

    // Hierarchie-Layout: Internet-Wolke + synthetische Edges injizieren
    const _currentLayout = loadLayout();
    const withInet = injectInternetCloud(nodes, edges, _currentLayout);
    nodes = withInet.nodes;
    edges = withInet.edges;

    // §9 Ghost-Knoten: LLDP/CDP-Nachbarn ohne eigenen Zabbix-Host als
    // Geisterknoten einblenden. Datenquelle ist lldp_quality aus dem letzten
    // Fetch (das Backend liefert pro Reporter die unaufgeloesten Namen).
    // Default AUS — in Netzen mit vielen Fremdgeraeten wuerde die Karte sonst
    // zuwuchern; der Toolbar-Toggle schaltet sie zu.
    // Drei Stufen statt an/aus: 'infra' zeigt nur, was ein Netz aufspannt —
    // Switches, Router, Access Points und Geraete, die nichts ueber sich sagen.
    // An einem Access-Switch mit 48 Ports sind die restlichen Geister
    // Arbeitsplatzrechner, und die verdecken genau das, wofuer man die
    // Anzeige einschaltet.
    const _ghostMode = loadGhostMode();
    if (_ghostMode !== 'off') {
        const _lq = (window._ntLastData && window._ntLastData.lldp_quality) || [];
        const withGhosts = injectGhostNodes(nodes, edges, _lq, _ghostMode);
        const _vorher = nodes.length;
        nodes = withGhosts.nodes;
        edges = withGhosts.edges;
        // "Nur Netzgeraete" und "alle" zeigen dasselbe, wenn kein Nachbar
        // seine Faehigkeiten meldet — dann gibt es nichts zu filtern. Das
        // sieht aus wie ein kaputter Schalter und wurde auch so gemeldet.
        // Einmal pro Sitzung sagen, woran es liegt.
        if (_ghostMode === 'infra' && !withGhosts.gefiltert && nodes.length > _vorher) {
            toastTruncatedOnce('ghostfilter', t('warn.ghost_filter_idle'));
        }

        // ── Endgeraete buendeln ───────────────────────────────────────────
        // Erst JETZT, nach der Geister-Injektion: gebuendelt werden nur
        // Geister, und die entstehen hier. An einem Access-Switch mit 48 Ports
        // fasst das die namenlosen Blatt-Endgeraete zu einem Knoten zusammen,
        // der sich per Klick aufklappt — die Umkehrung des 'infra'-Filters,
        // der sie wegwirft. Voreingestellt an, abschaltbar in der Toolbar.
        if (loadBundleMode()) {
            const geb = aggregateEndpoints(nodes, edges, loadBundleOpen());
            nodes = geb.nodes;
            edges = geb.edges;
            // Gleiche Taste, zweite Ebene: viele Blatt-Gaeste (VMs/Pods) je
            // Traeger einklappen. Derselbe Aufklappzustand (loadBundleOpen) und
            // dieselbe _isEndpointBundle-Maschinerie wie bei den Endgeraeten.
            const gst = aggregateHostingChildren(nodes, edges, loadBundleOpen());
            nodes = gst.nodes;
            edges = gst.edges;
        }
    }

    // Cytoscape-Elements (Nodes + Edges) bauen
    // ── Performance-Modus: vereinfachte Knoten (Severity-Punkt statt SVG-Pie)
    // + kein Layout-Animate. Manuell per Toggle (localStorage), sonst
    // automatisch ab PERF_THRESHOLD Knoten. Kleine Graphen bleiben 1:1.
    const PERF_THRESHOLD = 400;
    let _perfPref = null;
    try {
        const _pv = localStorage.getItem(NT_PERF_KEY);
        if (_pv === '1') _perfPref = true; else if (_pv === '0') _perfPref = false;
    } catch (e) {}
    const perfMode = _perfPref !== null ? _perfPref : (nodes.length >= PERF_THRESHOLD);
    window._ntPerfMode = perfMode;
    // FDB-abgeleitete Kanten vor dem Kantenbau synchronisieren: build-elements
    // baut sie nur, wenn der Toggle an ist (sonst gar nicht im Graphen). Hier
    // gesetzt, damit JEDER Renderpfad — erster Aufbau wie Re-Render nach dem
    // Toggle — den gespeicherten Stand ehrt.
    window._ntFdbOn = loadFdb();
    window._ntOspfOn = loadOspf();

    // §71 OSPF-Fernenden (Inkrement 3): ferne L3-Peers ohne eigenen Host als
    // Geisterknoten einblenden — aber NUR, wenn das OSPF-Overlay an ist. Sonst
    // zeigte die Karte den Rand des Backbones, obwohl der Nutzer die L3-Sicht
    // ausgeschaltet hat. Nach der LLDP-Geister-/Buendel-Stufe, damit die
    // Fernenden nicht mit eingebuendelt werden (sie sind Backbone, kein Blatt).
    if (window._ntOspfOn) {
        const _far = (window._ntLastData && window._ntLastData.ospf_far_peers) || [];
        const withOspfGhosts = injectOspfGhosts(nodes, edges, _far);
        nodes = withOspfGhosts.nodes;
        edges = withOspfGhosts.edges;
    }

    // §71 BGP-Fernenden: der Zwilling — ferne BGP-Peers (fremdes AS/ISP) als
    // Geister, nur wenn das BGP-Overlay an ist.
    window._ntBgpOn = loadBgp();
    if (window._ntBgpOn) {
        const _bfar = (window._ntLastData && window._ntLastData.bgp_far_peers) || [];
        const withBgpGhosts = injectBgpGhosts(nodes, edges, _bfar);
        nodes = withBgpGhosts.nodes;
        edges = withBgpGhosts.edges;
    }
    // IP/ARP-Overlay: nur ein Toggle. Die Kanten liegen schon in edges
    // (_type 'ip'); die Kanten-Verzweigung gated sie an window._ntIpOn. KEINE
    // Geister-Injektion — ARP-Fernende sind Endgeraete, keine Peers.
    window._ntIpOn = loadIp();

    // VPN-Overlay: nur ein Toggle. Die Tunnel-Kanten liegen schon in edges
    // (_type 'vpn', tag-deklariert); die Kanten-Verzweigung in build-elements
    // gated sie an window._ntVpnOn. KEINE Geister — ein Tunnel-Peer ist immer
    // ein bekannter, ueberwachter Host.
    window._ntVpnOn = loadVpn();

    // UniFi-Client -> AP-Namen auf die Rohknoten schreiben, bevor die Knoten-
    // Elemente gebaut werden (Tooltip/Detail lesen n.wlan_ap).
    tagWlanAp(nodes, edges);
    const elements = buildNodeElements(nodes, perfMode).concat(buildEdgeElements(edges, nodes));
    perfMark('elements built (' + elements.length + ')');

    // ── Cleanup vorheriger Tab-State ───────────────────────────────────────
    if (window._ntEdgeAnim)     { clearInterval(window._ntEdgeAnim);     window._ntEdgeAnim     = null; }
    if (window._ntCy)           { try { clearPathState(window._ntCy); } catch (e) {}
                                  try { clearSimulation(window._ntCy); } catch (e) {}
                                  try { clearRootCause(window._ntCy); } catch (e) {}
                                  try { clearIncident(window._ntCy); } catch (e) {}
                                  try { window._ntCy.destroy(); } catch (e) {} window._ntCy = null; }
    window._ntToolbarDone = false;
    const oldSev    = document.getElementById('nt-sev-filter');   if (oldSev)    oldSev.remove();
    const oldSearch = document.getElementById('nt-search-input'); if (oldSearch) oldSearch.remove();
    clearWrap(wrap);

    const cyDiv = document.createElement('div');
    cyDiv.style.cssText = 'width:100%;height:100%;position:absolute;top:0;left:0';
    wrap.style.position = 'relative';
    wrap.appendChild(cyDiv);

    const useLayout = 'cose';
    const dark = isDark();

    // Nur explizite Pixelmasse setzen, wenn der Flex-Wrapper schon eine Groesse
    // hat. Sonst friert ein zu frueh gemessenes 0px den Container auf Hoehe 0
    // ein (Cytoscape rendert ins Nichts) — das cssText-height:100% bleibt dann
    // aktiv, und der ResizeObserver weiter unten fuehrt nach, sobald Flex die
    // Hoehe gibt.
    if (wrap.clientWidth > 0 && wrap.clientHeight > 0) {
        cyDiv.style.width  = wrap.clientWidth  + 'px';
        cyDiv.style.height = wrap.clientHeight + 'px';
    }

    // Group-Cluster-Mode aus Storage: 'auto' | 'columns' | 'rows' | 'off'
    // Default 'auto' = adaptive (2-3 Gruppen Spalten, 4+ Gruppen Reihen).
    // User kann das per Toolbar-Toggle überschreiben.
    let _clusterMode = 'auto';
    try {
        const s = localStorage.getItem(NT_GROUP_CLUSTER_KEY);
        if (s === 'auto' || s === 'columns' || s === 'rows' || s === 'off') {
            _clusterMode = s;
        }
    } catch (e) {}

    // Cluster-Trigger: aktiv wenn ≥2 Gruppen, kein Group-View, Mode != 'off'.
    // ANDERS als bisher: gespeicherte Positionen (Preset) blockieren den
    // Cluster-Layout NICHT mehr — sonst sieht der User nie wieder Spalten
    // sobald er einmal "Speichern" geklickt hat. Im Clustered-Modus hat das
    // adaptive Layout Vorrang, der User kann mit 'off' zur Preset-Sicht
    // zurückwechseln.
    const _useCluster = (!_groupViewActive)
        && groupNames.length >= 2
        && _clusterMode !== 'off';

    // EINMAL SAGEN, DASS DIE EIGENE ANORDNUNG GERADE NICHT GILT.
    //
    // Die Entscheidung darueber ist alt und bleibt (siehe Absatz oben), aber
    // sie war stumm. Gemeldet aus r/zabbix: "jedes Neuladen wirft meine Karte
    // zurueck in ein unlesbares Knaeuel." Der Cluster-Modus schaltet sich ab
    // zwei Hostgruppen SELBST ein, legt sein eigenes Raster und verwirft die
    // gespeicherten Positionen kommentarlos. Wer seine Karte von Hand ordnet,
    // sieht sie beim naechsten Render wieder zerfallen — und haelt das fuer
    // seinen eigenen Fehler. Der Melder hat wochenlang nicht gefragt.
    //
    // Nur wenn es wirklich etwas zu verlieren gibt: ohne gespeicherte
    // Positionen ist der Hinweis sinnlos und wuerde zum Rauschen.
    if (_useCluster) {
        let _hatPositionen = false;
        try { _hatPositionen = Object.keys(loadPositions() || {}).length > 0; } catch (e) {}
        if (_hatPositionen) {
            // Stabile Kennung: der Hinweis gehoert einmal pro Sitzung gesagt,
            // nicht bei jedem Auto-Refresh.
            toastTruncatedOnce('clusterpos', t('cluster.overrides_positions'));
        }
    }

    // Layout-Config: bei Cluster ein preset, der eigentliche Layout-
    // Lauf passiert nach Cytoscape-Init pro Cluster-BoundingBox.
    // The preset seeds a deterministic grid scatter instead of leaving nodes
    // unpositioned: the deferred cluster layout can bail (canvas not sized
    // yet at +50ms) or an inner layout can fail — nodes without coordinates
    // then never appear at all (blank map, KPI row still counting them).
    // With seeds, the worst case is an unclustered scatter that fit() frames.
    const _initialLayout = _useCluster
        ? (function() {
            const _seed = {};
            nodes.forEach(function(n, i) {
                _seed[String(n.id)] = { x: (i % 8) * 140, y: Math.floor(i / 8) * 140 };
            });
            return { name: 'preset',
                     positions: function(n) { return _seed[n.id()]; },
                     fit: false };
        })()
        : (function() {
            const cfg = buildLayoutConfig(loadLayout(), nodes, edges, false);
            // Einmal sagen, wenn die eigene Anordnung gerade nicht gilt, weil
            // die Geister sie weit ueberwiegen. Sonst sieht es aus wie eine
            // Karte, die ihre Positionen vergessen hat.
            if (letzterLayoutGrund() === 'geister') {
                toastTruncatedOnce('geisterlayout', t('warn.ghosts_fresh_layout'));
            }
            return cfg;
        })();
    // Im Performance-Modus kein Layout-Animate (bei 1000+ Knoten = Freeze).
    if (perfMode && _initialLayout) _initialLayout.animate = false;

    const cy = cytoscape({
        container: cyDiv,
        elements: elements,
        style: buildCytoscapeStyle(dark, nodes.length, nodeSizeFactor()),
        layout: _initialLayout,
        userZoomingEnabled: true, userPanningEnabled: true, boxSelectionEnabled: false,
        // minZoom klemmt fit(): bei 1000+ Knoten ist das gesamte Layout breiter
        // als 10x Viewport, und mit 0.1 kann fit() nicht weit genug herauszoomen
        // — die Karte zeigt dann einen leeren Ausschnitt (gemessen 2026-10-28,
        // 2000-Host-Lasttest). Fuer grosse Graphen tiefer herauszoomen lassen;
        // kleine behalten die 0.1-Grenze gegen versehentliches Wegzoomen.
        minZoom: nodes.length > 800 ? 0.02 : 0.1, maxZoom: 4,
        // Performance bei grossen Graphen (~150-200+ Hosts): Kanten waehrend
        // Pan/Zoom ausblenden und den Viewport als Textur cachen -> deutlich
        // fluessigeres Pannen/Zoomen. motionBlur aus (Default) gegen Ghosting.
        hideEdgesOnViewport: true,
        textureOnViewport: true,
        motionBlur: false,
        // Mobile: Long-Press auf einen Knoten öffnet das Kontextmenü.
        // Default 1000ms ist zu langsam, User-konfigurierbar 300/500/800ms.
        tapholdDuration: loadTapholdMs(),
    });

    perfMark('cytoscape init + style');

    // Performance-Modus: einfache Severity-Punkte statt SVG-Pie-Knoten.
    if (perfMode) cy.nodes('[!isGroup]').addClass('nt-perf');

    // UniFi-Client-Endgeraete ab Frame 1 ausblenden (client-focus.js). Sie
    // bleiben im Graphen (das Layout positioniert sie neben ihrem AP), sind aber
    // unsichtbar, bis ein Klick auf den AP sie einblendet. Ihre Kanten blendet
    // Cytoscape mit aus. Hier VOR dem Layout gesetzt — display:none aendert nicht
    // die Graphzugehoerigkeit, die Positionen entstehen trotzdem.
    initClientFocus(cy);

    // Bei Cluster nach dem Cytoscape-Init das eigentliche Layout fahren.
    // setTimeout damit das Canvas seine Größe bekommt.
    // Inner-Layout = die User-Wahl (grid/breadthfirst/concentric/...) damit
    // die Cluster nicht stur cose nutzen wenn der User explizit "Raster" o.ae.
    // gewaehlt hat. 'auto' und 'hierarchy' fallen in group-cluster-layout
    // automatisch auf cose zurueck.
    if (_useCluster) {
        const _innerLayout = loadLayout();
        setTimeout(function() {
            if (cy && !cy.destroyed()) {
                perfMark('cluster layout start (after +50ms defer)');
                runGroupClusterLayout(cy, groupNames, _clusterMode,
                    function() { perfMark('cluster layout done'); }, _innerLayout);
            }
        }, 50);
    }

    window._ntCy = cy;
    window._ntNodes = nodes;
    // Die ECHTEN Hosts, vor Aggregation, Internet-Wolke und Geisterknoten.
    //
    // _ntNodes wird hier absichtlich NACH allen Umformungen gesetzt — der
    // Renderer und der Export des Kartenbildes brauchen genau das. Die
    // Berichte brauchen das Gegenteil: in der Gruppenansicht meldete "Hosts
    // total" die Zahl der HOSTGRUPPEN, die Tabelle listete Zeilen wie
    // "Fox (12)" mit gemittelter CPU als waeren es Geraete, und bei
    // eingeschalteten Geistern standen dort Namen von Geraeten, die Zabbix
    // gar nicht ueberwacht. Da alle Pseudo-Knoten severity 0 tragen, meldete
    // eine vollstaendig kaputte Gruppe "sauber".
    //
    // Die KPI-Zeile benutzte rawNodes von jeher richtig (updateKpi weiter
    // unten) — nur die Berichte lasen das Falsche.
    window._ntRawNodes = rawNodes;
    // (_ntGroupNames und _ntDataUrl waren tote Globals — niemand las sie.
    //  groupNames wird im Toolbar-Setup als Param weitergereicht; dataUrl
    //  wird von switchTab durchgereicht und im Auto-Refresh als Closure
    //  gehalten.)

    // Force resize after DOM settles (Cytoscape misst manchmal zu früh)
    setTimeout(function() { if (cy && !cy.destroyed()) { cy.resize(); fitOrRestore(cy); } }, 200);
    setTimeout(function() { if (cy && !cy.destroyed()) { cy.resize(); fitOrRestore(cy); } }, 600);

    // Boot-Pfad-Absicherung gegen "Container-Hoehe 0": der Flex-Wrapper
    // #nt-canvas-wrap bekommt seine Hoehe u.U. erst NACH dem Cytoscape-Init
    // (Layout-Reflow, Sidebar-Toggle, Fullscreen, Direkt-Navigation via URL).
    // Die setTimeout-resize()-Aufrufe oben helfen nicht, wenn cyDiv da immer
    // noch 0px hoch ist. Ein ResizeObserver fuehrt cyDiv + Canvas nach und
    // fittet einmalig, sobald der Wrapper echte Hoehe hat — sonst bleibt der
    // Graph unsichtbar (Daten vorhanden, aber 0px Rendering).
    if (window.ResizeObserver) {
        try { if (window._ntRO) window._ntRO.disconnect(); } catch (e) {}
        let _fitOnce = false;
        const _ro = new ResizeObserver(function() {
            if (!cy || cy.destroyed()) { try { _ro.disconnect(); } catch (e) {} return; }
            if (wrap.clientWidth > 0 && wrap.clientHeight > 0) {
                cyDiv.style.width  = wrap.clientWidth  + 'px';
                cyDiv.style.height = wrap.clientHeight + 'px';
                cy.resize();
                if (!_fitOnce) { _fitOnce = true; fitOrRestore(cy); }
            }
        });
        window._ntRO = _ro;
        _ro.observe(wrap);
    }
    cy.one('layoutready', function() {
        const usedPreset = (loadPositions && Object.keys(loadPositions()).length > 0);
        if (usedPreset) {
            setTimeout(function() {
                if (window._ntCy) { window._ntCy.resize(); fitOrRestore(window._ntCy); }
            }, 300);
        }
    });

    // ── Click-Handler: Link-Modus, Highlight, Detail ───────────────────────
    cy.on('tap', 'node[!isGroup]', function(e) {
        // Internet-Wolke ist virtuell — keine Highlights, keine Detail-Panel
        if (e.target.data('_isInternet')) return;
        if (isLinkModeActive()) {
            const node = e.target;
            const first = getLinkFirst();
            if (!first) {
                setLinkFirst(node);
                node.style('underlay-color', '#3b82f6');
                node.style('underlay-opacity', 0.35);
                node.style('underlay-padding', 8);
                const bLinkBtn = document.getElementById('nt-btn-link');
                if (bLinkBtn) bLinkBtn.textContent = t('tech.link.targets');
                cy.nodes('[!isGroup]').forEach(function(n) {
                    if (n.id() !== node.id()) n.style('opacity', 0.25);
                });
            } else {
                if (first.id() === node.id()) { exitLinkMode(); return; }
                const s = first.id(), t = node.id();
                const eid  = 'ml_' + s + '_' + t;
                const eid2 = 'ml_' + t + '_' + s;
                if (!cy.getElementById(eid).length && !cy.getElementById(eid2).length) {
                    const ml = edgeLabel(cy, s, t);
                    // Vorzustand fuer Undo sichern, BEVOR der Link entsteht —
                    // ein Undo entfernt ihn dann wieder (Kante + Speicher).
                    recordBefore(cy);
                    // addLink schreibt optimistisch auf den Server und liefert
                    // die Ebene zurueck, in der die Kante gelandet ist —
                    // geteilt (Super-Admin) oder persoenlich. Die Farbe haengt
                    // daran, deshalb wandert sie als mlScope in die Edge-Daten.
                    const mlScope = addLink(s, t);
                    cy.add({ data: { id: eid, source: s, target: t, tLabel: ml,
                                     mlScope: mlScope, trafficIn: 0, trafficOut: 0 }});
                    node.style('opacity', 1);
                    node.style('underlay-color', '#22c55e');
                    node.style('underlay-opacity', 0.3);
                    node.style('underlay-padding', 6);
                    setTimeout(function() { node.style('underlay-opacity', 0); }, 600);
                    // Zaehler mitziehen: die Kante ist im Graphen, die Zeile
                    // haette sie sonst erst beim naechsten Refresh gesehen.
                    refreshKpi();
                }
            }
            return;
        }
        // Connected-Component-Highlight: Toggle bei erneutem Klick. Wenn aber
        // gerade ein BFS-Pfad gerendert ist (path-highlight.js), nicht dimmen
        // — die Klassen wuerden vom Inline-Style ueberschrieben und das
        // Pfad-Highlight kaputt machen.
        const clickedId = e.target.id();
        if (!isPathActive()) {
            if (getActiveHighlightId() === clickedId) {
                resetHighlight(cy);
            } else {
                applyHighlight(cy, clickedId);
            }
        }
        showDetail(pnl, e.target.data(), cy);

        // UniFi-Clients: Klick auf einen Nicht-Client blendet GENAU dessen
        // Client-Endgeraete ein (und alle anderen wieder aus). Ein Klick auf
        // einen Client selbst laesst die aktuelle Auswahl stehen. Ein Knoten
        // ohne Clients blendet so die zuletzt gezeigten sauber wieder aus.
        if (!isClientNode(e.target)) revealClientsOf(clickedId);
    });

    cy.on('mouseover', 'node[!isGroup]', function(e) {
        if (e.target.data('_isInternet')) return;
        showTip(e, e.target.data());
    });
    cy.on('mousemove', 'node[!isGroup]', function(e) { moveTip(e); });
    cy.on('mouseout',  'node[!isGroup]', function()  { hideTip(); });
    // Edge-Tooltip: Traffic-Sparkline beider Endpunkte. Internet-Edges
    // (Wolken-Uplinks) haben einen virtuellen Internet-Knoten — kein
    // Tooltip dafuer, ist nicht aussagekraeftig.
    cy.on('mouseover', 'edge', function(e) {
        // A collapsed bundle shows its totals, not those of the lead member.
        const ed = trunkData(e.target);
        // Internet-Wolke UND Buendel-Kante sind synthetisch: kein gemessener
        // Traffic, der Nachbar (internet_root / bundle_<sw>) ist kein Host.
        // Ein Tooltip zeigte sonst "0 b/s · lade Verlauf" und feuerte eine
        // Spark-Abfrage mit einer ID, zu der es keinen Host gibt — dieselbe
        // Klasse, die fuer Ghost-Kanten schon gemeldet war.
        if (ed._isInternetEdge || ed._isBundleEdge) return;
        const src = e.target.source();
        const tgt = e.target.target();
        if (!src || !tgt) return;
        showEdgeTip(e, ed, src.data('label') || src.id(), tgt.data('label') || tgt.id());
    });
    cy.on('mousemove', 'edge', function(e) { moveTip(e); });
    cy.on('mouseout',  'edge', function()  { hideTip(); });
    // Klick auf eine KANTE. Den gab es bis 5.3 gar nicht — Kanten trugen ihre
    // Ports, ihren Traffic und ihre Interface-Health seit jeher mit, sichtbar
    // war das aber nur im Hover-Tooltip, der beim ersten Mausschubser weg ist.
    //
    // Im Stern-Modus NICHT: dort belegt jeder Klick das Ziehen einer manuellen
    // Verbindung, und ein Panel mittendrin waere im Weg.
    cy.on('tap', 'edge', function(e) {
        if (isLinkModeActive()) return;
        // Buendel-Kante hat kein Detail: der Klick oeffnete sonst ein leeres
        // Panel (synthetische Kante, kein gemessener Link). Wie die Internet-
        // Wolke, die der mouseover-Zweig oben schon auslaesst.
        const ed = trunkData(e.target);
        if (ed._isBundleEdge || ed._isInternetEdge) return;
        hideTip();
        hideCtx();
        if (pnl) showEdgeDetail(pnl, e.target);
    });

    cy.on('tap', function(e) {
        hideTip();
        if (e.target === cy) {
            hideDetail(pnl);
            hideCtx();
            resetHighlight(cy);
            clearPathState(cy);
            hideAllClients();   // Klick ins Leere: Client-Endgeraete wieder aus
        }
    });

    cy.on('cxttap', 'node[!isGroup]', function(e) {
        const oe = e.originalEvent;
        if (oe) oe.preventDefault();
        hideTip();
        // Internet-Wolke ist virtuell — kein Kontextmenü, keine Zabbix-Links
        if (e.target.data('_isInternet')) return;
        const pos = oe ? { x: oe.clientX, y: oe.clientY } : e.renderedPosition;
        showCtx(pos.x, pos.y, e.target.data());
    });

    // Das native Browser-Kontextmenü auf der Karte unterdrücken. Das
    // oe.preventDefault() oben reicht NICHT: Cytoscapes cxttap-originalEvent
    // ist der mouseup/pointerup, nicht das contextmenu-DOM-Event — der Browser
    // öffnet sein Menü trotzdem und legt es ÜBER unseres (ein Melder sah beide
    // gleichzeitig, seit 5.3.x). Das contextmenu-Event am Canvas-Container
    // abfangen; der Guard verhindert ein zweites Binding bei Re-Renders.
    const cyBox = cy.container();
    if (cyBox && !cyBox._ntNoNativeMenu) {
        cyBox._ntNoNativeMenu = true;
        cyBox.addEventListener('contextmenu', function(ev) { ev.preventDefault(); });
    }

    // Mobile: Long-Press = selbe Aktion wie Rechtsklick. Cytoscape's taphold-
    // Event feuert auf Touch-Geräten wenn der Finger länger als
    // tapholdDuration auf einem Knoten liegt. Auf Desktop feuert es auch bei
    // gedrückter linker Maustaste — kein Problem, weil dort schon cxttap
    // (Rechtsklick) existiert und beide dasselbe Menü öffnen.
    cy.on('taphold', 'node[!isGroup]', function(e) {
        hideTip();
        if (e.target.data('_isInternet')) return;
        // Position aus touch oder original-event holen
        const oe = e.originalEvent;
        let cx, cy2;
        if (oe && oe.touches && oe.touches[0]) {
            cx = oe.touches[0].clientX; cy2 = oe.touches[0].clientY;
        } else if (oe && (oe.clientX !== undefined)) {
            cx = oe.clientX; cy2 = oe.clientY;
        } else {
            const r = e.renderedPosition; cx = r.x; cy2 = r.y;
        }
        showCtx(cx, cy2, e.target.data());
    });

    // ── Toolbar + Legende + Badge + Animation + Heatmap ────────────────────
    _setupToolbar(cy, wrap, nodes, groupNames, dark, useLayout);
    ensureBaseToolbar(wrap);
    setupLegend(groupNames, nodes);
    // Farbcode-Erklaerung unten im Canvas (einklappbar, was bedeuten die Farben)
    setupBottomLegend(wrap, dark);

    // Group-Hulls: nur wenn Cluster-Layout aktiv ist (sonst überlappen sich
    // die Hüllen bei verstreuten Knoten und sehen kaputt aus). Im Group-View
    // sowieso aus — dort ist jede Gruppe schon ein eigener Aggregat-Knoten.
    destroyGroupHulls(wrap);
    if (_useCluster) {
        setupGroupHulls(cy, wrap);
    }

    // History-Mode-Dimming: Hosts ohne Problem zur Cursor-Zeit ausgrauen.
    // _historyDimmed wird in network-topology.js applyHistoryOverrides gesetzt.
    nodes.forEach(function(n) {
        if (n._historyDimmed) {
            const cyNode = cy.getElementById(String(n.id));
            if (cyNode && cyNode.length) {
                cyNode.style('opacity', 0.25);
            }
        }
    });

    // nodes wird nicht mehr uebergeben: die Funktion liest die Severity live
    // aus node.data(), damit der Auto-Refresh nicht an ihr vorbeilaeuft.
    startEdgeAnimation(cy);
    // Parallel links: fan or trunk, before the heatmap reads the trunk class.
    applyBundleView(cy);
    bindBundleView(cy, applyTrafficHeatmap);

    // Transit-Shadow ZUERST unter den Overlays, wenn der Toggle an ist: starke
    // Durchreicher werden aus dem Graphen GENOMMEN (Inkrement 2), und das muss
    // VOR Ringen/SPOF/Resilience passieren. Sonst bildet eine Shadow-Kante
    // (Switch->sub) mit dem echten Switch-AP und AP-sub ein Dreieck und wuerde
    // als falscher Ring/als falsche Bruecke gewertet, ehe sie entfernt ist.
    // NACH applyBundleView (Shadow-Kanten sind keine Buendel-Member, aber die
    // Reihenfolge bleibt so konsistent mit den uebrigen Overlays).
    if (loadShadows()) applyShadows(cy);

    // Ring-/Loop-Hervorhebung, wenn der Toggle an ist. NACH applyBundleView,
    // damit der Zyklen-Graph die zusammengeklappten Trunk-Kanten sieht (ein
    // Paar statt N parallelen). Nur Styling, keine Layout-Abhaengigkeit.
    if (loadRings()) applyRings(cy);

    // SPOF-/Redundanz-Hervorhebung, wenn der Toggle an ist. Wie die Ringe NACH
    // applyBundleView (ein Trunk-Paar statt N parallelen Kanten -> ein LAG zaehlt
    // nicht faelschlich als Bruecke).
    if (loadSpof()) applySpof(cy);

    // Node-Resilience-Ampel, wenn der Toggle an ist. NACH applyBundleView wie
    // SPOF/Ringe (ein LAG = ein Pfad, nicht zwei).
    if (loadResilience()) applyResilience(cy);

    // Soll/Ist-Overlay (nt:expect): abweichende erwartete Kanten einzeichnen,
    // wenn der Toggle an ist. NACH applyBundleView wie die Ringe.
    if (loadExpected()) applyExpected(cy);
    if (loadGuess()) applyGuess(cy);

    // IP-Konflikt-/Impersonation-Ebene: betroffene Knoten markieren (holt die
    // presence-Action async nach). Kein Layout-Bezug — reines Knoten-Styling.
    // refreshDetail durchreichen: der Fetch kommt async, also muss ein offenes
    // Panel neu rendern, wenn die Daten da sind — sonst zeigt es (bei Auto-
    // Refresh mit offenem Panel) den Halo, aber nicht den Konflikt-Banner.
    if (loadConflicts()) applyConflicts(cy, refreshDetail);

    // VLAN-Filter wieder anwenden, wenn eins gewaehlt ist (NT VLAN by SNMP).
    // NACH applyBundleView, damit die zusammengeklappten Trunk-Kanten die
    // VLAN-Daten tragen. Ohne VLAN-Daten ist der gespeicherte Wert leer.
    const _vlanSel = loadVlanFilter();
    if (_vlanSel) applyVlanFilter(cy, _vlanSel);

    // Proxy-Perspektive: Tint nach Mess-Richtung + blinde Flecken.
    if (loadProxyView()) applyProxyView(cy);

    // Ausfallvergleich GANZ zuletzt unter den Overlays: er dunkelt die uebrige
    // Karte ab und setzt ein eigenes Banner, soll also auf SPOF/Resilience/
    // Expected/VLAN liegen, nicht unter ihnen.
    if (loadFailureCompare()) showFailureCompare(cy);

    // Blaetter einklappen. NACH applyBundleView, weil das Buendeln
    // entscheidet, wie viele Kanten ein Knoten sichtbar hat — und damit, ob
    // er als Blatt zaehlt.
    // Klick auf eine zusammengefasste Gruppe loest sie eine Ebene weiter auf
    // — und auf der untersten Ebene stehen die Hosts selbst da. Dieselbe
    // Bewegung wie beim Einklappen der Blaetter, nur eine Schicht hoeher.
    //
    // Nicht an bindCollapse angehaengt: dort geht es um Knoten, die im Graphen
    // BLEIBEN und nur versteckt sind. Hier wird neu gezeichnet, weil die
    // Knoten selbst andere werden.
    if (!cy.scratch('_ntGruppeGebunden')) {
        cy.scratch('_ntGruppeGebunden', true);
        cy.on('tap', 'node[_isAggregate]', function(ev) {
            const pfad = ev.target.data('_gruppenPfad');
            if (!pfad) return;
            toggleGroupOpen(pfad);
            const _d = window._ntLastData || {};
            if (_d.nodes && _d.nodes.length) {
                render(wrap, _d.nodes.slice(), (_d.edges || []).slice(), _d.url || '');
            }
        });
    }

    // Klick auf ein Endgeraete-Buendel klappt genau diesen Switch auf (oder
    // wieder zu). Eigener Handler, weil ein Buendel kein Gruppen-Aggregat ist.
    cy.on('tap', 'node[?_isEndpointBundle]', function(ev) {
        const sw = ev.target.data('_bundleSwitch');
        if (!sw) return;
        toggleBundleOpen(sw);
        const _d = window._ntLastData || {};
        if (_d.nodes && _d.nodes.length) {
            render(wrap, _d.nodes.slice(), (_d.edges || []).slice(), _d.url || '');
        }
    });

    bindCollapse(cy);
    const _leafPref = collapsePref();
    const _leafAuto = _leafPref === null && leafCandidates(cy).length >= COLLAPSE_SCHWELLE;
    if (_leafPref === true || _leafAuto) {
        const _eingeklappt = collapseLeaves(cy);
        if (_eingeklappt) {
            // Neu anordnen, sonst steht die geschrumpfte Karte in den Luecken
            // der alten: das erste Layout lief ueber alle 200 Knoten. Der
            // zweite Lauf geht nur ueber die sichtbaren, das sind hier
            // achtzehn statt zweihundert und entsprechend schnell.
            cy.elements(':visible').layout(_initialLayout).run();
            cy.fit(cy.elements(':visible'), 40);
        }
        if (_leafAuto && _eingeklappt) {
            // Einmal sagen, warum weniger zu sehen ist als die Kopfzeile
            // meldet, und wie man da wieder herauskommt.
            toastTruncatedOnce('autocollapse', t('collapse.auto', { n: _eingeklappt }));
        }
    }
    setTimeout(function() { applyTrafficHeatmap(cy); applyPortLabels(cy); }, 1800);

    setupMinimap(cy, wrap);
    applyManualLinks(cy);
    perfMark('overlays done (bundle/rings/expected/collapse/manual-links)');
    showMinimap();

    // Build the focus banner AFTER the wrap cleanup above (which also swept
    // away a stale banner) — shows host, hop count and "N of M hosts".
    if (isFocusActive()) renderFocusBanner(wrap);

    // NACH applyManualLinks, nicht davor: die Kennzahlen zaehlen ueber
    // cy.edges(), und vorher stecken die gespeicherten Kanten noch nicht im
    // Graphen — beim ersten Laden stand deshalb "0 Edges", obwohl welche
    // gezeichnet waren.
    updateKpi(rawNodes, cy);

    // ── Pin/Note aus localStorage wiederherstellen ─────────────────────────
    (function() {
        const pinned = loadPinned();
        const notes  = loadNotes();
        if (!perfMode) clearImgCache();
        cy.nodes('[!isGroup]').forEach(function(n) {
            const isPinned = pinned.indexOf(n.id()) >= 0;
            const note     = notes[n.id()] || '';
            n.data('pinned', isPinned);
            n.data('note',   note);
            if (!perfMode) n.data('bgImage', makeNodeImage(n.data()));
            if (isPinned) n.lock();
        });
    })();

    // ── Undo/Redo der Karten-Bearbeitung ───────────────────────────────────
    // Persistenz wie der Auto-Save unten: in focus mode NICHT speichern (dort
    // ist die Anordnung bewusst fluechtig). Reset der Historie nur bei echtem
    // Ansichtswechsel (andere Knotenmenge) — ein In-Place-Refresh laesst sie
    // stehen. grab merkt sich den Vor-Drag-Zustand, dragfree sichert ihn.
    //
    // EXTRAS — Pins, Notizen, manuelle Links — kommen ueber configureLayoutHistory
    // dazu. read() liest den aktuellen Zustand als reinen, vergleichbaren Wert;
    // apply() gleicht die Karte DIFFERENZBASIERT darauf ab (nur Geaendertes wird
    // angefasst UND gespeichert, sonst loeste ein reines Positions-Undo einen
    // Pin-/Notiz-/Link-Schreibvorgang aus); equal() sagt, ob zwei Zustaende
    // gleich sind. Links nur in der SCHREIBBAREN Ebene des Nutzers
    // (defaultLinkScope) — ein Undo fasst nie die geteilte Karte eines anderen an.
    function histReadExtras(cyInst) {
        const pin = [];
        const note = {};
        cyInst.nodes('[!isGroup]').forEach(function(n) {
            const id = String(n.id());
            if (n.data('pinned')) pin.push(id);
            const nt = n.data('note');
            if (nt) note[id] = String(nt);
        });
        pin.sort();
        const scope = defaultLinkScope();
        const links = loadLinks()
            .filter(function(l) { return (l.scope || 'personal') === scope; })
            .map(function(l) { return { s: String(l.s), t: String(l.t) }; });
        return { pin: pin, note: note, links: links, scope: scope };
    }
    function histEqualExtras(a, b) {
        if (!a || !b) return a === b;
        if (a.pin.length !== b.pin.length) return false;
        for (let i = 0; i < a.pin.length; i++) { if (a.pin[i] !== b.pin[i]) return false; }
        const ak = Object.keys(a.note), bk = Object.keys(b.note);
        if (ak.length !== bk.length) return false;
        for (let i = 0; i < ak.length; i++) { const k = ak[i]; if (a.note[k] !== b.note[k]) return false; }
        if (a.links.length !== b.links.length) return false;
        const setA = {};
        a.links.forEach(function(l) { setA[l.s + '|' + l.t] = 1; });
        for (let i = 0; i < b.links.length; i++) { if (!setA[b.links[i].s + '|' + b.links[i].t]) return false; }
        return true;
    }
    function histApplyExtras(cyInst, ex) {
        if (!ex) return;
        const wantPin = {};
        ex.pin.forEach(function(id) { wantPin[id] = 1; });
        let pinChanged = false;
        const dirty = [];
        cyInst.nodes('[!isGroup]').forEach(function(n) {
            const id = String(n.id());
            const wantP = !!wantPin[id];
            if (!!n.data('pinned') !== wantP) {
                n.data('pinned', wantP);
                if (wantP) n.lock(); else n.unlock();
                pinChanged = true;
                dirty.push(n);
            }
            const curNote = n.data('note') ? String(n.data('note')) : '';
            const wantN = ex.note[id] ? String(ex.note[id]) : '';
            if (curNote !== wantN) {
                n.data('note', wantN);
                if (!isFocusActive()) saveNote(id, wantN);
                dirty.push(n);
            }
        });
        // Pins werden gesammelt gespeichert (savePinned liest den ganzen Graphen);
        // in focus mode nicht, wie der Pin-Toggle im Kontextmenue.
        if (pinChanged && !isFocusActive()) savePinned(cyInst);
        if (dirty.length) {
            // Pin-/Notiz-Badge neu zeichnen — dasselbe Muster wie das Kontextmenue.
            clearImgCache();
            dirty.forEach(function(n) { n.data('bgImage', makeNodeImage(n.data())); });
        }
        // Manuelle Links differenzbasiert — nur die schreibbare Ebene, und in
        // focus mode gar nicht (dort ist alles fluechtig und loadLinks/setLinks
        // bezoege sich nicht auf den Ausschnitt).
        if (!isFocusActive()) {
            const scope = ex.scope || defaultLinkScope();
            const cur = loadLinks()
                .filter(function(l) { return (l.scope || 'personal') === scope; })
                .map(function(l) { return { s: String(l.s), t: String(l.t) }; });
            const wantSet = {};
            ex.links.forEach(function(l) { wantSet[l.s + '|' + l.t] = 1; });
            let differ = cur.length !== ex.links.length;
            if (!differ) { for (let i = 0; i < cur.length; i++) { if (!wantSet[cur[i].s + '|' + cur[i].t]) { differ = true; break; } } }
            if (differ) {
                setLinks(ex.links.map(function(l) { return { s: l.s, t: l.t, scope: scope }; }), scope);
                cyInst.edges('[id^="ml_"]').remove();
                applyManualLinks(cyInst);
                refreshKpi();
            }
        }
    }
    configureLayoutHistory({
        persist: function(cyInst) { if (!isFocusActive()) savePositions(cyInst); },
        extras: { read: histReadExtras, apply: histApplyExtras, equal: histEqualExtras }
    });
    syncLayoutHistoryNodes(cy);
    cy.on('grab', 'node[!isGroup]', function() { markBeforeDrag(cy); });
    cy.on('dragfree', 'node[!isGroup]', function() { commitDrag(cy); });

    // ── Drag → Position speichern (debounced) ──────────────────────────────
    // NOT in focus mode: savePositions stores the COMPLETE state of the view,
    // and in focus only the subset is in the graph — a save would throw away
    // the stored positions of every other host of the view. The focus
    // arrangement is deliberately ephemeral.
    cy.on('dragfree', 'node[!isGroup]', function() {
        if (isFocusActive()) return;
        clearTimeout(_posSaveTimer);
        _posSaveTimer = setTimeout(function() { savePositions(cy); }, 400);
    });

    // ── Auto-Refresh-Pause waehrend User-Aktion ────────────────────────────
    // Wenn der User gerade einen Knoten draggt, soll der 30s-Refresh-Timer
    // den Drag nicht zerstoeren. Window-Flag _ntDragActive blockiert den
    // Refresh waehrend Drag aktiv ist; Reset 1s nach dragfree damit die
    // Position-Speicherung sicher durch ist.
    cy.on('grab', 'node[!isGroup]', function() {
        window._ntDragActive = true;
    });
    cy.on('dragfree', 'node[!isGroup]', function() {
        clearTimeout(window._ntDragReleaseTimer);
        window._ntDragReleaseTimer = setTimeout(function() {
            window._ntDragActive = false;
        }, 1000);
    });

    // Nach automatischem Layout Position einmalig speichern — likewise
    // skipped in focus mode (same reasoning as the dragfree save above).
    cy.one('layoutstop', function() {
        perfMark('layoutstop fired');
        // layoutstop feuert, wenn das Layout (inkl. Animation) fertig ist — die
        // Buchhaltung danach (Positionen sichern, Fit, Traffic/Labels/Ringe) kann
        // kurz danach laufen. Frueher 800ms; gemessen (NT-PERF) war das fast die
        // Haelfte der 1,4s bis "Karte nutzbar", ohne Grund. 250ms reicht und
        // bleibt hinter dem letzten Fit (+600ms ab Render-Start), sodass der nicht
        // ueber diese Positionen draufrendert.
        setTimeout(function() {
            if (window._ntCy) {
                // Nach einem Datei-Import (layout-file.js importLayout) einmal
                // NICHT zurueckspeichern: der Import hat die Positionen schon
                // gemergt und persistiert; im Cluster-Modus wuerde dieser Save
                // die Cluster-Ausgabe darueberlegen und den Import verwerfen.
                const skipSave = window._ntSkipNextLayoutSave === true;
                window._ntSkipNextLayoutSave = false;
                if (!isFocusActive() && !skipSave) savePositions(window._ntCy);
                // Kantenlose Hosts in ein Raster unter das Gewebe (oder ausblenden,
                // je Toggle) — NACH savePositions, damit das Raster nicht als
                // "User-Position" persistiert, und VOR fitOrRestore, damit es
                // mitgerahmt wird.
                arrangeUnlinked(window._ntCy);
                // Letzte fit-Stelle im Render-Pfad: Kamera setzen (oder bei einem
                // refresh-ausgeloesten Render die gemerkte wiederherstellen), dann
                // das Flag verbrauchen, damit ein spaeterer Render normal fittet.
                fitOrRestore(window._ntCy);
                window._ntRestoreViewport = null;
                applyTrafficHeatmap(window._ntCy);
                applyPortLabels(window._ntCy);
                // Shadow VOR Ringen/SPOF: starke Durchreicher werden entfernt,
                // sonst werteten die Zyklen-/Bruecken-Analysen das Dreieck
                // Switch-AP-sub als falschen Ring (siehe Voll-Render oben).
                if (loadShadows()) applyShadows(window._ntCy);
                if (loadRings()) applyRings(window._ntCy);
                if (loadSpof()) applySpof(window._ntCy);
                if (loadResilience()) applyResilience(window._ntCy);
                if (loadExpected()) applyExpected(window._ntCy);
                if (loadGuess()) applyGuess(window._ntCy);
                if (loadProxyView()) applyProxyView(window._ntCy);
                if (loadFailureCompare()) showFailureCompare(window._ntCy);
                perfMark('post-layout overlays done (traffic/labels/rings) — map usable');
            }
        }, 250);
    });

    // ── Auto-Refresh ──────────────────────────────────────────────────────
    // Der Takt haengt an der Groesse, siehe refreshIntervallMs in utils.js.
    const _refreshMs = refreshIntervallMs(nodes.length);
    if (_refreshMs > 30000) {
        toastTruncatedOnce('refreshslow',
            t('refresh.slowed', { int: refreshLabel(nodes.length), n: nodes.length }));
    }
    if (window._ntRefreshTimer) clearInterval(window._ntRefreshTimer);
    _clearRefreshWarn();   // frischer Render → Refresh-Fehler-Status zuruecksetzen
    // Rendergeneration: jeder render()-Lauf bekommt eine fortlaufende Nummer
    // (Review 5.6.40, P2-b). Eine verspaetete Antwort aus einem FRUEHEREN Lauf
    // (Tabwechsel raus und zurueck -> neuer render(), neues _ntCy) wird an der
    // Generation erkannt und verworfen, statt im neuen Graphen zu landen. Die
    // alte Instanzpruefung (_ntCy) allein reicht nicht: nach "raus+zurueck" ist
    // _ntCy wieder da, nur eben ein anderer.
    const _renderGen = (window._ntRenderGen = (window._ntRenderGen || 0) + 1);
    // Struktur-Signatur dieses Stands merken (P2-a). Der Refresh vergleicht die
    // eingehende Payload dagegen; nur bei Aenderung wird neu gerendert.
    window._ntLastData = window._ntLastData || {};
    window._ntLastData.structSig = structSig(nodes, edges);
    // Hoechstens EIN Abruf pro Lauf gleichzeitig (P2-b). Closure-lokal, also je
    // render() eigen — kein Cross-Generation-Leck ueber ein globales Flag.
    let _inFlight = false;
    const _timerId = window._ntRefreshTimer = setInterval(function() {
        // Stale-Interval (ein neuerer render() lief): sich selbst beenden. NICHT
        // window._ntRefreshTimer clearen — das ist dann schon der neue Timer.
        if (_renderGen !== window._ntRenderGen) { clearInterval(_timerId); return; }
        if (window._ntRefreshOn === false || !window._ntCy) return;
        // Pause waehrend Drag — sonst zerlegt der Refresh den User-Workflow
        // (Position springt zurueck weil neue Daten alte Positionen ueberschreiben).
        if (window._ntDragActive) return;
        if (_inFlight) return;   // vorheriger Abruf dieses Laufs noch unterwegs
        _inFlight = true;
        fetchJson(dataUrl, {
            credentials: 'same-origin',
            headers: { 'X-Requested-With': 'XMLHttpRequest' }
        })
            .then(function(data) {
                // Backend-Fehler (data.error) oder leere Antwort → Badge zeigen,
                // letzten guten Stand behalten statt still zu ueberschreiben.
                if (!data || !data.nodes) { _markRefresh(false); return; }

                // NOCH EINMAL PRUEFEN, ob die Karte ueberhaupt noch dasteht.
                //
                // Die Wache oben laeuft VOR dem fetch. Eine teure Antwort
                // braucht Sekunden, und in der Zeit kann der Benutzer den
                // Tab wechseln: renderTable() zerstoert dann _ntCy und fuellt
                // dieselbe Flaeche mit der Tabelle. Die verspaetete Antwort
                // zeichnete anschliessend die Karte ueber die Tabelle,
                // waehrend der Tabellen-Reiter markiert blieb — oder rief in
                // der Nicht-Gruppenansicht cy.nodes() auf einer zerstoerten
                // Instanz auf.
                if (window._ntRefreshOn === false || !window._ntCy
                        || (window._ntCy.destroyed && window._ntCy.destroyed())) {
                    return;
                }
                // Verspaetete Antwort aus einem aelteren Renderlauf verwerfen
                // (P2-b). Nach der Instanzpruefung oben, weil _ntCy inzwischen
                // ein ANDERER Graph sein kann (Tabwechsel raus und zurueck).
                if (_renderGen !== window._ntRenderGen) return;

                _markRefresh(true);
                window._ntLastData = window._ntLastData || {};
                window._ntLastData.nodes = data.nodes;
                window._ntLastData.edges = data.edges || [];
                window._ntLastData.lldp_quality = data.lldp_quality || [];
                // Ferne OSPF-Peers MIT uebernehmen, damit die Geister-Fernenden
                // nach einem Auto-Refresh nicht am Erstaufruf haengenbleiben.
                window._ntLastData.ospf_far_peers = data.ospf_far_peers || [];
                window._ntLastData.bgp_far_peers = data.bgp_far_peers || [];
                // expected_links MIT uebernehmen (P2-a): die Soll/Ist-Pille liest
                // _ntLastData.expected_links (kpi.js). Fehlte das hier, hing sie
                // trotz erfolgreicher Refreshes am Wert des Erstaufrufs — ein
                // zwischenzeitlich umgestecktes Kabel blieb unsichtbar.
                window._ntLastData.expected_links = data.expected_links || null;
                notifyTopoChanges(data.topo_changes);
                // In Group-View komplett re-rendern (Aggregate können sich
                // strukturell ändern, In-Place-Update wäre fragil)
                let inGroupView = false;
                try { inGroupView = localStorage.getItem(NT_GROUP_VIEW_KEY) === '1'; } catch (e) {}
                if (inGroupView) {
                    stashViewport(window._ntCy);   // Kamera über den Voll-Render retten (A)
                    render(wrap, data.nodes.slice(), (data.edges || []).slice(), dataUrl);
                    return;
                }
                // Strukturaenderung im Nicht-Gruppenmodus (P2-a): kam ein Host
                // oder Kabel dazu/weg, reicht der In-Place-Update unten NICHT —
                // er fasst nur bestehende Knoten an, neue/entfernte Elemente
                // warteten sonst auf einen manuellen Voll-Render, und die Karte
                // wich von der Aenderungsmeldung ab. Signatur gegen den letzten
                // Stand pruefen; nur bei Aenderung kontrolliert neu rendern
                // (render() liest gespeicherte Positionen/Pins -> die bleiben;
                // Zoom/Pan wird vor dem Render gemerkt und danach wiederhergestellt
                // (stashViewport/fitOrRestore, A) — kein Kamera-Sprung mehr). Bei
                // gleicher Signatur bleibt es beim billigen In-Place-Update.
                const _newSig = structSig(data.nodes, data.edges);
                if (_newSig !== (window._ntLastData.structSig || '')) {
                    stashViewport(window._ntCy);   // Kamera über den Struktur-Re-Render retten (A)
                    render(wrap, data.nodes.slice(), (data.edges || []).slice(), dataUrl);
                    return;
                }
                const map = {};
                (data.nodes || []).forEach(function(n) { map[String(n.id)] = n; });
                if (!perfMode) clearImgCache();
                cy.nodes('[!isGroup]').forEach(function(node) {
                    const u = map[node.id()]; if (!u) return;
                    node.data('severity', u.severity || 0);
                    node.data('cpu', u.cpu);
                    node.data('memory', u.memory);
                    node.data('ping', u.ping);
                    node.data('traffic', u.traffic);
                    if (u.problems !== undefined) node.data('problems', u.problems);
                    // Defensive: nur überschreiben wenn der Refresh die Felder
                    // tatsächlich liefert. Sonst würde z.B. ein Backend-Hiccup
                    // den acked-Ring still verschwinden lassen.
                    if ('acknowledged' in u) node.data('acknowledged', !!u.acknowledged);
                    if ('maintenance'  in u) node.data('maintenance',  !!u.maintenance);
                    if ('extra_items'  in u) node.data('extra_items',  u.extra_items || []);
                    // Offline-Status mitziehen — das rote X (bgImage) und die
                    // Root-Cause-Analyse brauchen frische unavailable-Flags,
                    // sonst stimmen beide erst nach dem naechsten Voll-Render.
                    if ('unavailable'  in u) node.data('unavailable',  !!u.unavailable);
                    if ('down_since'   in u) node.data('down_since',   u.down_since || 0);
                    if ('last_seen'    in u) node.data('last_seen',    u.last_seen  || 0);
                    // Perf-Modus: nur die Severity-Farbe aktualisieren (kein SVG
                    // neu bauen); sonst das volle Node-Image.
                    if (perfMode) {
                        node.data('sevColor', node.data('unavailable') ? '#9ca3af'
                            : statusColor(node.data()));
                    } else {
                        node.data('bgImage', makeNodeImage(node.data()));
                    }
                });
                // With an active focus, compute the KPIs on the focus subset
                // — otherwise the row would jump to the numbers of the full
                // group selection every 30s while the map is filtered.
                let _kpiNodes = data.nodes || [];
                if (isFocusActive()) {
                    const _fk = filterToFocus(_kpiNodes, data.edges || []);
                    if (_fk.found) _kpiNodes = _fk.nodes;
                }
                updateKpi(_kpiNodes, window._ntCy);
                window._ntCy && window._ntCy.edges('[id^="ml_"]').forEach(function(e) {
                    e.data('tLabel', edgeLabel(window._ntCy, e.source().id(), e.target().id()));
                });
                // #32: gemessenen Portzustand auf die BESTEHENDEN LLDP-Kanten
                // nachziehen, BEVOR die Heatmap neu rechnet. Der In-Place-Update
                // oben fasst nur Knoten an; die Heatmap liest portDown/Traffic
                // aber von der Kante, und die stand sonst auf dem Stand des
                // Erstaufbaus — ein zwischenzeitlich ausgefallener Port blieb
                // gruen bis zum naechsten Voll-Render. measuredEdgeStatus baut
                // die frischen Werte mit DERSELBEN Logik wie der Erstaufbau, je
                // richtungsunabhaengigem edgeStatusKey; strukturell Neues/
                // Entferntes kommt wie bisher erst mit dem Voll-Render.
                const _freshStatus = measuredEdgeStatus(data.edges || [], data.nodes || []);
                window._ntCy.edges('[?isLLDP]').forEach(function(edge) {
                    const _f = _freshStatus[edgeStatusKey(edge.data())];
                    if (!_f) return;
                    Object.keys(_f).forEach(function(k) { edge.data(k, _f[k]); });
                });
                applyTrafficHeatmap(window._ntCy);
                // Laufende Ausfall-Simulation neu rechnen — der In-Place-
                // Update aendert zwar keine Edges, aber der Banner-Count
                // und die Klassen sollen den frischen Stand reflektieren.
                if (isSimActive()) recomputeSimulation(window._ntCy);
                // Aktive Root-Cause-Analyse mit frischen Offline-Flags neu
                // rechnen (nicht-verbose: keine Toast-Flut alle 30s).
                if (isRootCauseActive()) runRootCause(window._ntCy, false);
                // Soll/Ist-Overlay mit den frischen expected_links nachziehen
                // (P2-a) — die KPI-Zahl kommt ueber updateKpi schon aus dem
                // aktualisierten _ntLastData, die eingezeichneten Soll-Kanten
                // brauchen den Re-Apply.
                if (loadExpected()) applyExpected(window._ntCy);
                if (loadGuess()) applyGuess(window._ntCy);
                if (loadShadows()) applyShadows(window._ntCy);
            })
            .catch(function(err) { _markRefresh(false, err); })   // Netz-/HTTP-/Parse-Fehler → Badge
            .finally(function() { _inFlight = false; });   // Abruf dieses Laufs beendet (P2-b)
    }, _refreshMs);

    perfMark('render() synchronous end (layout/overlays follow async)');
}
