// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
//
// Ausfallvergleich — die Umkehrung der Stoerungskarte.
//
// Die Stoerungskarte (incident-mode.js) geht VORWAERTS: "Host X ist down, wer
// haengt dahinter?". Dieser Modus geht RUECKWAERTS: gegeben das beobachtete
// Ausfallbild (welche Hosts sind unerreichbar, welche antworten noch) — welcher
// EINE simulierte Ausfall (ein Switch, ein Kabel) erzeugt am besten genau
// dieses Bild? Der Admin bekommt damit neben einem Ursachenverdacht auch den
// Gegenbeleg (wo eine Erklaerung ueber- oder unter-trifft) und den naechsten
// Pruefpunkt (wo sich die beiden besten Erklaerungen unterscheiden).
//
// Baut auf derselben Erreichbarkeits-Mathematik wie whatif.js / root-cause.js /
// incident-mode.js: BFS von den Wurzeln, ein Kandidat blockt einen Knoten oder
// kappt eine Kante, das ERWARTETE Ausfall-Set ist baseline minus Rest-
// Erreichbarkeit. Neu ist allein der VERGLEICH erwartet-gegen-beobachtet.
//
// Der Kern compareFailures() ist rein (Kanten-/Mengen-Argumente, kein cy, kein
// DOM) und wird im Frontend-Gate getestet (tools/check-frontend.mjs).

import { findRoots } from './whatif.js';
import { countsAsCable, lldpLinkPairs } from './edge-class.js';
import { t } from './i18n.js';
import { saveFailureCompare } from './storage.js';
import { edgeEnds, toIdSet } from './utils.js';

var _active = false;

export function isFailureCompareActive() { return _active; }

// ── Reiner Analysekern ─────────────────────────────────────────────────────
//
// @param edges  [{source|from, target|to, id?}]
// @param down   beobachtet unerreichbare Host-IDs (Array/Set/Map)
// @param roots  Wurzeln (Gateways) — von hier zaehlt Erreichbarkeit
// @param opts   { maxCandidates?: number }
// @return {
//   found, observed:[ids],
//   best: Candidate|null, ranked:[Candidate],
//   distinguish:[ids]              // Knoten, an denen sich top-1 und top-2 unterscheiden
// }
// Candidate = { kind:'node'|'link', id, a?, b?, score,
//               expected:[ids], matched:[ids], extra:[ids], missing:[ids] }
//   matched  = erwartet & beobachtet down   (richtig erklaert)
//   extra    = erwartet down, aber beobachtet UP (ueber-trifft -> Gegenbeleg)
//   missing  = beobachtet down, aber nicht erwartet (unter-trifft -> offen)
//   score    = Jaccard |matched| / |matched∪extra∪missing|, 1 = perfekt
export function compareFailures(edges, down, roots, opts) {
    opts = opts || {};
    var maxCandidates = opts.maxCandidates || 8;
    var downSet = toIdSet(down);
    var rootSet = toIdSet(roots);

    // Adjazenz mit Kantenidentitaet (fuer Link-Kandidaten). Jede Kante bekommt
    // eine stabile id; mehrere Kanten zwischen demselben Paar bleiben getrennt.
    var adj = {};            // id -> [{nb, eid}]
    var nodeSeen = {};
    var edgeIndex = {};      // eid -> {a, b}
    (edges || []).forEach(function(e, i) {
        var ends = edgeEnds(e), s = ends[0], tg = ends[1];
        if (!s || !tg || s === tg) return;
        var eid = e.id != null ? String(e.id) : ('e' + i);
        (adj[s] = adj[s] || []).push({ nb: tg, eid: eid });
        (adj[tg] = adj[tg] || []).push({ nb: s, eid: eid });
        nodeSeen[s] = true; nodeSeen[tg] = true;
        edgeIndex[eid] = { a: s, b: tg };
    });

    // BFS-Erreichbarkeit von den Wurzeln. blockNode: Knoten, die nicht betreten
    // werden (ein simulierter Geraeteausfall). cutEdge: eine Kante, die nicht
    // benutzt wird (ein simulierter Kabelausfall).
    function reach(blockNode, cutEdge) {
        var seen = {}, q = [];
        Object.keys(rootSet).forEach(function(r) {
            if (blockNode && blockNode[r]) return;
            if (nodeSeen[r]) { seen[r] = true; q.push(r); }
        });
        while (q.length) {
            var cur = q.shift();
            (adj[cur] || []).forEach(function(lnk) {
                if (cutEdge && lnk.eid === cutEdge) return;   // Kabel gekappt
                var nb = lnk.nb;
                if (seen[nb]) return;
                if (blockNode && blockNode[nb]) return;       // Geraet aus
                seen[nb] = true; q.push(nb);
            });
        }
        return seen;
    }

    var baseline = reach(null, null);
    // Beobachtet-down nur unter den Knoten, die wir ueberhaupt sehen.
    var observed = Object.keys(downSet).filter(function(id) { return nodeSeen[id]; });

    // Erwartetes Ausfall-Set eines Kandidaten = baseline minus Rest-Erreichbar.
    function expectedOf(blockNode, cutEdge) {
        var rest = reach(blockNode, cutEdge);
        var out = [];
        Object.keys(nodeSeen).forEach(function(id) {
            if (baseline[id] && !rest[id]) out.push(id);
        });
        return out;
    }

    function scoreCandidate(kind, id, expected, a, b) {
        var expSet = toIdSet(expected);
        var matched = [], extra = [];
        expected.forEach(function(id2) {
            if (downSet[id2]) matched.push(id2); else extra.push(id2);
        });
        var missing = observed.filter(function(id2) { return !expSet[id2]; });
        var union = matched.length + extra.length + missing.length;
        var score = union > 0 ? matched.length / union : 0;
        return { kind: kind, id: id, a: a, b: b, score: score,
                 expected: expected, matched: matched, extra: extra, missing: missing };
    }

    var cands = [];
    // Knoten-Kandidaten: nur WEITERLEITENDE Geraete (Grad >= 2). Ein Blatt
    // erklaert nur sich selbst — das ist die Stoerungskarte, nicht der Vergleich.
    Object.keys(adj).forEach(function(id) {
        var deg = (adj[id] || []).length;
        if (deg < 2) return;
        var block = {}; block[id] = true;
        cands.push(scoreCandidate('node', id, expectedOf(block, null)));
    });
    // Link-Kandidaten: jede gemessene Kante.
    Object.keys(edgeIndex).forEach(function(eid) {
        var e = edgeIndex[eid];
        cands.push(scoreCandidate('link', eid, expectedOf(null, eid), e.a, e.b));
    });

    // Nur Kandidaten, die ueberhaupt etwas Beobachtetes erklaeren.
    cands = cands.filter(function(c) { return c.matched.length > 0; });

    // Rang: hoechster Jaccard zuerst. Gleichstand -> der mit weniger Gegenbeleg
    // (extra), dann weniger Offenem (missing), dann das kleinere Ausfall-Set
    // (die SPEZIFISCHERE Erklaerung — ein VLAN-Pfad schlaegt den Switch-Total,
    // wenn beide dieselben 8 erklaeren, der Switch aber 4 lebende mitnaehme).
    cands.sort(function(x, y) {
        if (y.score !== x.score) return y.score - x.score;
        if (x.extra.length !== y.extra.length) return x.extra.length - y.extra.length;
        if (x.missing.length !== y.missing.length) return x.missing.length - y.missing.length;
        return x.expected.length - y.expected.length;
    });

    var ranked = cands.slice(0, maxCandidates);
    var best = ranked.length ? ranked[0] : null;

    // Naechster Pruefpunkt: die Knoten, an denen sich die beiden besten
    // Erklaerungen UNTERSCHEIDEN (symmetrische Differenz ihrer Ausfall-Sets).
    // Genau dort verraet eine Messung (Portzustand, STP, VLAN), welche Hypothese
    // stimmt. Leer, wenn es nur eine Erklaerung gibt.
    var distinguish = [];
    if (ranked.length >= 2) {
        var e0 = toIdSet(ranked[0].expected), e1 = toIdSet(ranked[1].expected);
        var seen = {};
        ranked[0].expected.concat(ranked[1].expected).forEach(function(id) {
            if (seen[id]) return; seen[id] = true;
            if (!!e0[id] !== !!e1[id]) distinguish.push(id);
        });
    }

    return {
        found: best !== null,
        observed: observed,
        best: best,
        ranked: ranked,
        distinguish: distinguish
    };
}


// ── An die Karte ───────────────────────────────────────────────────────────

var CLS = {
    suspect: 'nt-fc-suspect',   // bester Kandidat (Knoten) / die verdaechtige Kante
    matched: 'nt-fc-matched',   // richtig erklaerte Ausfaelle
    extra:   'nt-fc-extra',     // erwartet down, aber lebt -> Gegenbeleg
    missing: 'nt-fc-missing',   // beobachtet down, aber unerklaert
    check:   'nt-fc-check',     // naechster Pruefpunkt (unterscheidende Knoten)
    dim:     'nt-fc-dim'
};

function _clearClasses(cy) {
    if (!cy) return;
    Object.keys(CLS).forEach(function(k) {
        cy.elements('.' + CLS[k]).removeClass(CLS[k]);
    });
}

export function showFailureCompare(cy) {
    if (!cy) return { found: false };

    // Nur echte Kabel in die Vergleichsrechnung: L3-Ebenen (OSPF/BGP/ARP) nie,
    // FDB nur ohne LLDP-Zwilling — sonst erklaert der Vergleich einen Ausfall
    // ueber eine Leitung, die es physisch nicht gibt (edge-class, 2026-12-16).
    var _fcPairs = lldpLinkPairs(cy.edges().map(function(e) { return e.data(); }));
    var edges = cy.edges().filter(function(e) {
        return countsAsCable(e.data(), _fcPairs);
    }).map(function(e) {
        return { id: e.id(), source: e.source().id(), target: e.target().id() };
    });
    var down = cy.nodes('[!isGroup]').filter(function(n) {
        return n.data('unavailable') && !n.data('_isInternet');
    }).map(function(n) { return n.id(); });
    // findRoots gibt eine Cytoscape-Collection — erst auf IDs abbilden, wie es
    // incident-mode/root-cause tun. Sonst macht _toSet aus den Node-Objekten
    // Muell-Schluessel, die Wurzelmenge ist leer und nichts wird erklaert.
    var roots = findRoots(cy, false).map(function(r) { return r.id(); });

    var r = compareFailures(edges, down, roots, {});
    _clearClasses(cy);
    if (!r.found) {
        _removeBanner();
        _active = true;   // aktiv, aber ohne Treffer -> Banner sagt es
        _banner(t('fc.none'), null, cy);
        return r;
    }

    var best = r.best;
    var keep = {};
    // Verdaechtiger: Knoten rot umrandet, oder die Kante hervorgehoben.
    if (best.kind === 'node') {
        var sn = cy.getElementById(best.id);
        if (sn) { sn.addClass(CLS.suspect); keep[best.id] = true; }
    } else {
        var se = cy.getElementById(best.id);
        if (se && se.isEdge && se.isEdge()) {
            se.addClass(CLS.suspect);
            keep[se.source().id()] = true; keep[se.target().id()] = true;
        }
    }
    best.matched.forEach(function(id) { var n = cy.getElementById(id); if (n) { n.addClass(CLS.matched); keep[id] = true; } });
    best.extra.forEach(function(id)   { var n = cy.getElementById(id); if (n) { n.addClass(CLS.extra);   keep[id] = true; } });
    best.missing.forEach(function(id) { var n = cy.getElementById(id); if (n) { n.addClass(CLS.missing); keep[id] = true; } });
    r.distinguish.forEach(function(id){ var n = cy.getElementById(id); if (n) { n.addClass(CLS.check);   keep[id] = true; } });

    // Alles Uebrige abdunkeln (wie die Stoerungskarte).
    cy.nodes('[!isGroup]').forEach(function(n) { if (!keep[n.id()]) n.addClass(CLS.dim); });
    cy.edges().forEach(function(e) {
        if (!keep[e.source().id()] || !keep[e.target().id()]) {
            if (!e.hasClass(CLS.suspect)) e.addClass(CLS.dim);
        }
    });

    _active = true;
    _banner(_bannerText(best, r, cy), r, cy);
    return r;
}

function _bannerText(best, r, cy) {
    var lab = function(id) { var n = cy.getElementById(id); return n && n.length ? (n.data('label') || n.data('name') || id) : id; };
    var what = best.kind === 'node'
        ? lab(best.id)
        : (lab(best.a) + ' – ' + lab(best.b));
    // "Bester Treffer: <X> erklaert 8/8 — 0 ueber, 0 offen"
    return t('fc.banner', {
        what: what,
        matched: best.matched.length,
        observed: r.observed.length,
        extra: best.extra.length,
        missing: best.missing.length
    });
}

export function clearFailureCompare(cy) {
    _clearClasses(cy);
    _removeBanner();
    _active = false;
    // Persistent aus — egal ob der Toggle-Button oder der "Beenden"-Knopf im
    // Banner die Sicht schliesst, der naechste Render soll sie nicht wiederholen.
    saveFailureCompare(false);
}

// Banner wie bei der Stoerungskarte: Inline-Styles an #nt-canvas-wrap, feste
// Farben (dark-mode-sicher), gestapelt unter vorhandenen Bannern.
function _removeBanner() {
    var b = document.getElementById('nt-fc-banner');
    if (b) b.remove();
}
function _banner(text, r, cy) {
    _removeBanner();
    var wrap = document.getElementById('nt-canvas-wrap');
    if (!wrap) return;
    var top = 12;
    if (document.getElementById('nt-whatif-banner'))   top += 40;
    if (document.getElementById('nt-rc-banner'))       top += 40;
    if (document.getElementById('nt-incident-banner')) top += 40;

    var b = document.createElement('div');
    b.id = 'nt-fc-banner';
    b.style.cssText = 'position:absolute;top:' + top + 'px;left:50%;transform:translateX(-50%);'
        + 'z-index:60;background:#3730a3;color:#fff;padding:7px 14px;border-radius:6px;'
        + 'font-size:12px;font-family:sans-serif;display:flex;align-items:center;gap:12px;'
        + 'max-width:90%;box-shadow:0 4px 16px rgba(0,0,0,0.3)';
    var span = document.createElement('span');
    span.textContent = text;
    b.appendChild(span);
    // "Naechster Pruefpunkt"-Zeile, wenn es eine zweite Erklaerung gibt.
    if (r && r.distinguish && r.distinguish.length) {
        var hint = document.createElement('span');
        hint.style.cssText = 'opacity:0.85;border-left:1px solid rgba(255,255,255,0.35);padding-left:12px';
        hint.textContent = t('fc.next', { n: r.distinguish.length });
        b.appendChild(hint);
    }
    var btn = document.createElement('button');
    btn.textContent = t('fc.end');
    btn.style.cssText = 'background:rgba(255,255,255,0.15);border:1px solid rgba(255,255,255,0.4);'
        + 'color:#fff;border-radius:4px;padding:2px 10px;font-size:11px;cursor:pointer;font-family:inherit';
    btn.addEventListener('click', function() { clearFailureCompare(cy); });
    b.appendChild(btn);
    wrap.appendChild(b);
}
