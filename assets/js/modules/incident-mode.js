// incident-mode.js — Stoerungskarte: eine Stoerung isolieren und den Pfad zur
// Ursache zeigen.
//
// WARUM ES DIESES MODUL GIBT, NEBEN root-cause.js
// -----------------------------------------------
// root-cause.js faerbt ALLE Stoerungen gleichzeitig ein (jede Ursache rot, jedes
// Opfer amber) und laesst die gesunde Karte stehen. Die Stoerungskarte macht das
// Gegenteil: Klick auf einen betroffenen Host -> genau DIESE eine Stoerung bleibt
// scharf (Ursache + betroffene Hosts + der noch lebende Uplink-Pfad), alles
// Gesunde wird abgedunkelt. Aus dem Rauschen eines grossen Netzes wird eine
// Aussage: "Firewall ausgefallen - 14 Hosts dahinter unerreichbar."
//
// DIESELBE LOGIK WIE root-cause/what-if, NUR AUF EINE STOERUNG VERENGT
// -------------------------------------------------------------------
// baseline = vom Uplink erreichbar, ohne Ausfaelle zu beachten.
// alive    = erreichbar, wenn Offline-Hosts den Weg blockieren.
// tote Zone = baseline minus alive. Die Komponente der toten Zone, die den
// angeklickten Host enthaelt, IST die Stoerung. Ursache = Offline-Host an der
// Frontier (ein Nachbar lebt noch) oder der Uplink selbst. Opfer = die uebrigen
// Offline-Hosts der Komponente. Verfuegbare Hosts werden nie als Opfer gezaehlt
// (Lehre aus dem What-if-Bugfix: nur wer in der Baseline war, kann etwas
// verlieren).
//
// Der ANALYSEKERN incidentView() ist rein (Kanten-/Mengen-Argumente, kein
// Cytoscape) und damit ueber check-frontend testbar — wie analyseSpof. showIncident
// baut die Argumente aus cy und wendet nur noch Klassen an.

import { toast } from './toast.js';
import { t } from './i18n.js';
import { findRoots } from './whatif.js';
import { countsAsCable, lldpLinkPairs } from './edge-class.js';
import { edgeEnds, toIdSet } from './utils.js';

let _active = false;
let _focusHost = null;

export function isIncidentActive() { return _active; }

// ── Reiner Analysekern (testbar) ───────────────────────────────────────────
//
// edges:  [{ id, source|from, target|to }, …]  (Verbindungen der Karte)
// down:   Set|Array der Offline-Host-IDs
// roots:  Set|Array der Uplink-/Wurzel-IDs
// focusId: angeklickter Host
//
// -> { found, cause, causes, victims, uplinkNodes, keep }
//    found=false, wenn der Host zu keiner Stoerung gehoert (gesund/online).
//    uplinkNodes: geordneter Pfad von der Ursache zur naechsten Wurzel, durch
//    noch lebende Hosts (die "relevanten Uplinks").
export function incidentView(edges, down, roots, focusId) {
    var downSet = toIdSet(down);
    var rootSet = toIdSet(roots);
    focusId = String(focusId);

    // Ungerichtete Adjazenz aus den Kanten (Selbstkanten/Unvollstaendiges raus).
    var adj = {};
    function addAdj(a, b) {
        if (!adj[a]) adj[a] = [];
        adj[a].push(b);
    }
    var nodeSeen = {};
    (edges || []).forEach(function(e) {
        var ends = edgeEnds(e), s = ends[0], tg = ends[1];
        if (!s || !tg || s === tg) return;
        addAdj(s, tg); addAdj(tg, s);
        nodeSeen[s] = true; nodeSeen[tg] = true;
    });

    // BFS-Erreichbarkeit von den Wurzeln; block=true blockt Offline-Hosts.
    function reach(block) {
        var seen = {};
        var q = [];
        Object.keys(rootSet).forEach(function(r) {
            if (block && downSet[r]) return;   // eine tote Wurzel traegt nichts
            if (nodeSeen[r] || adj[r]) { seen[r] = true; q.push(r); }
        });
        while (q.length) {
            var cur = q.shift();
            (adj[cur] || []).forEach(function(nb) {
                if (seen[nb]) return;
                if (block && downSet[nb]) return;   // ueber einen Ausfall geht es nicht weiter
                seen[nb] = true; q.push(nb);
            });
        }
        return seen;
    }
    var baseline = reach(false);
    var alive    = reach(true);

    // Tote Zone + die Komponente des angeklickten Hosts.
    var deadZone = {};
    Object.keys(nodeSeen).forEach(function(id) {
        if (baseline[id] && !alive[id]) deadZone[id] = true;
    });
    if (!deadZone[focusId]) {
        return { found: false };
    }
    var comp = {};
    (function() {
        var q = [focusId]; comp[focusId] = true;
        while (q.length) {
            var cur = q.shift();
            (adj[cur] || []).forEach(function(nb) {
                if (deadZone[nb] && !comp[nb]) { comp[nb] = true; q.push(nb); }
            });
        }
    })();

    // Ursache = Offline in der Komponente, der entweder Wurzel ist oder einen
    // noch lebenden Nachbarn hat (seine Frontier). Opfer = restliche Offline.
    var causes = [], victims = [];
    Object.keys(comp).forEach(function(id) {
        if (!downSet[id]) return;   // verfuegbar-aber-abgeschnitten: nicht markieren
        var frontier = !!rootSet[id];
        if (!frontier) {
            (adj[id] || []).forEach(function(nb) { if (alive[nb]) frontier = true; });
        }
        if (frontier) causes.push(id); else victims.push(id);
    });

    // Uplink-Pfad: von der (ersten) Ursache ueber lebende Hosts zur naechsten
    // Wurzel — der noch funktionierende Weg nach oben, den der Operator sehen
    // will ("die Firewall ist weg, ihr Uplink zum ISP lebt noch").
    var cause = causes.length ? causes[0] : null;
    var uplinkNodes = cause ? _uplinkPath(adj, alive, rootSet, cause) : [];

    var keep = {};
    causes.forEach(function(id) { keep[id] = true; });
    victims.forEach(function(id) { keep[id] = true; });
    uplinkNodes.forEach(function(id) { keep[id] = true; });

    return {
        found: true,
        cause: cause,
        causes: causes,
        victims: victims,
        uplinkNodes: uplinkNodes,
        keep: keep
    };
}

// Kuerzester Pfad von der Ursache zu einer Wurzel, der (ausser der Ursache
// selbst) nur ueber noch lebende Hosts laeuft. Leer, wenn keiner existiert.
function _uplinkPath(adj, alive, rootSet, cause) {
    var prev = {}; prev[cause] = null;
    var q = [cause];
    var hit = null;
    while (q.length) {
        var cur = q.shift();
        if (cur !== cause && rootSet[cur]) { hit = cur; break; }
        var nbs = adj[cur] || [];
        for (var i = 0; i < nbs.length; i++) {
            var nb = nbs[i];
            if (prev.hasOwnProperty(nb)) continue;
            // Ausser der Ursache nur lebende Hosts betreten.
            if (cur === cause && !alive[nb]) { /* lebender Nachbar bevorzugt */ }
            if (!alive[nb] && !rootSet[nb]) continue;
            prev[nb] = cur; q.push(nb);
        }
    }
    if (hit === null) return [];
    var path = [];
    for (var n = hit; n !== null; n = prev[n]) path.push(n);
    path.reverse();
    return path;   // [cause, …, root]
}

// ── An die Karte: eine Stoerung isolieren ──────────────────────────────────
export function showIncident(cy, hostId) {
    if (!cy || (cy.destroyed && cy.destroyed())) return;
    clearIncident(cy);
    hostId = String(hostId);

    // Offline-Hosts + Wurzeln + Kanten aus cy (dieselbe Referenz wie
    // root-cause: findRoots aus whatif.js, alle gezeichneten Verbindungen).
    var down = [];
    cy.nodes('[!isGroup]').forEach(function(n) {
        if (n.data('_isInternet')) return;
        if (n.data('unavailable')) down.push(n.id());
    });
    var roots = findRoots(cy, false).map(function(r) { return r.id(); });
    // Nur echte Kabel: L3-Ebenen nie, FDB nur ohne LLDP-Zwilling — sonst
    // laeuft der Uplink-/Ursachenpfad ueber eine L3-Nachbarschaft statt ueber
    // die Verkabelung (edge-class, 2026-12-16).
    var _imPairs = lldpLinkPairs(cy.edges().map(function(e) { return e.data(); }));
    var edges = cy.edges().filter(function(e) {
        return countsAsCable(e.data(), _imPairs);
    }).map(function(e) {
        return { id: e.id(), source: e.source().id(), target: e.target().id() };
    });

    var view = incidentView(edges, down, roots, hostId);
    if (!view.found) {
        toast(t('incident.none_here'), 'info');
        return;
    }

    // Klassen setzen: Ursache rot, Opfer amber (wie root-cause), Uplink-Pfad
    // hervorgehoben, alles ausserhalb der Stoerung abgedunkelt.
    view.causes.forEach(function(id)  { cy.getElementById(id).addClass('nt-rc-cause'); });
    view.victims.forEach(function(id) { cy.getElementById(id).addClass('nt-rc-victim'); });

    // Uplink-Pfad: Knoten markieren, die Kanten zwischen aufeinanderfolgenden
    // Pfadknoten hervorheben.
    for (var i = 0; i < view.uplinkNodes.length; i++) {
        var nid = view.uplinkNodes[i];
        cy.getElementById(nid).addClass('nt-incident-uplink');
        if (i > 0) {
            var a = cy.getElementById(view.uplinkNodes[i - 1]);
            var b = cy.getElementById(nid);
            a.edgesWith(b).addClass('nt-incident-uplink');
        }
    }

    // Abdunkeln: alles, was nicht zur Stoerung gehoert. Eine Kante bleibt nur
    // scharf, wenn BEIDE Enden behalten werden (sonst fuehrt eine helle Kante
    // ins Graue hinaus).
    cy.nodes('[!isGroup]').forEach(function(n) {
        if (!view.keep[n.id()]) n.addClass('nt-incident-dim');
    });
    cy.edges().forEach(function(e) {
        if (!view.keep[e.source().id()] || !view.keep[e.target().id()]) {
            e.addClass('nt-incident-dim');
        }
    });

    _active = true;
    _focusHost = hostId;
    _showBanner(cy, view);
}

export function clearIncident(cy) {
    _active = false;
    _focusHost = null;
    if (cy && !(cy.destroyed && cy.destroyed())) {
        cy.elements().removeClass('nt-rc-cause nt-rc-victim nt-incident-uplink nt-incident-dim');
    }
    _removeBanner();
}

// ── Headline-Banner ────────────────────────────────────────────────────────
function _removeBanner() {
    var b = document.getElementById('nt-incident-banner');
    if (b) b.remove();
}

function _showBanner(cy, view) {
    _removeBanner();
    var wrap = document.getElementById('nt-canvas-wrap');
    if (!wrap) return;
    // Nicht mit What-if-/Root-Cause-Bannern ueberlappen (alle top-zentriert).
    var top = 12;
    if (document.getElementById('nt-whatif-banner')) top += 40;
    if (document.getElementById('nt-rc-banner'))     top += 40;

    var causeLabel = view.cause
        ? (cy.getElementById(view.cause).data('label') || view.cause)
        : t('incident.cause_unknown');
    var extra = view.causes.length > 1 ? (' +' + (view.causes.length - 1)) : '';

    var banner = document.createElement('div');
    banner.id = 'nt-incident-banner';
    banner.style.cssText = 'position:absolute;top:' + top + 'px;left:50%;transform:translateX(-50%);'
        + 'z-index:60;background:#7f1d1d;color:#fff;padding:7px 14px;border-radius:6px;'
        + 'font-size:12px;font-family:sans-serif;display:flex;align-items:center;gap:12px;'
        + 'box-shadow:0 4px 16px rgba(0,0,0,0.3)';
    var txt = document.createElement('span');
    // "<Ursache> ausgefallen - N dahinter unerreichbar"
    txt.textContent = t('incident.banner', {
        host: causeLabel + extra,
        n: view.victims.length
    });
    banner.appendChild(txt);
    var btn = document.createElement('button');
    btn.textContent = t('incident.end');
    btn.style.cssText = 'background:rgba(255,255,255,0.15);border:1px solid rgba(255,255,255,0.4);'
        + 'color:#fff;border-radius:4px;padding:2px 10px;font-size:11px;cursor:pointer;'
        + 'font-family:inherit';
    btn.addEventListener('click', function() { clearIncident(cy); });
    banner.appendChild(btn);
    wrap.appendChild(banner);
}
