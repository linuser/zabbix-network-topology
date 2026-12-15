// resilience.js — Node-Resilience-Tier: beantwortet pro Geraet „wie uebersteht
// es den Ausfall eines Nachbarn oder einer Leitung?". KEIN neuer Messwert,
// sondern eine Zusammenfassung von Signalen, die das Modul schon kennt, an
// EINER Stelle statt ueber fuenf Tabs verteilt. Eigenstaendiger Toggle: rechnet
// SPOF und Ringe bei Bedarf selbst (import), haengt nicht am SPOF-/Rings-Toggle.
//
// Drei Stufen (Tier), bewusst statt eines 0–100-Scores: ueber so heterogene
// Signale (Position im Graphen, Uplink-Zahl, Stack) taeuschte eine Prozentzahl
// Genauigkeit vor, die sie nicht hat.
//   choke  (rot)   = Articulation Point: sein Ausfall schneidet >=2 Hosts ab.
//   good   (gruen) = kein choke UND auf einem Ring (Zyklus) — es GIBT einen
//                    zweiten Weg, faellt ein Nachbar/eine Leitung weg.
//   single (amber) = kein choke, KEIN Zyklus — ein Blatt oder ein Durchgangs-
//                    knoten ohne Alternativpfad; keine Redundanz.
//
// WARUM nicht „Grad >= 2 = redundant": in einer REIHEN-Kette hat jeder mittlere
// Knoten Grad 2, aber die zwei Uplinks liegen IN SERIE (zu verschiedenen Zielen),
// nicht PARALLEL — faellt einer, ist der dahinter liegende Teil ab. Nur ein
// ZYKLUS beweist einen echten Alternativpfad. Die Uplink-Zahl steht darum nur in
// der Begruendung (Durchgangsknoten: „2 Uplinks, aber kein Ring"), nicht im Tier.
//
// EHRLICH zur Stack-Redundanz: ein Stack aus >=2 Chassis uebersteht den Ausfall
// EINES Members — aber NICHT den Ausfall seines einzigen Uplinks. Darum hebt ein
// Stack ein single-homed Geraet NICHT auf 'good' (der gekappte Uplink isoliert
// es trotzdem); der Stack steht als Zusatz in der Begruendung, nicht im Tier.
// So liest 'good' sich ehrlich als „hat eine Alternative fuer SEINE Anbindung".
//
// Teilt die Kabel-Definition mit rings.js/spof.js (isLLDP === true): gemessene
// physische Kabel (LLDP+CDP). FDB-/CDP-only-/Manual-Kanten zaehlen nicht —
// dieselbe Einschraenkung wie dort, bewusst, damit „Redundanz" nur auf
// gemessener Verkabelung beruht und nicht auf geschaetzter.

import { analyseSpof } from './spof.js';
import { analyseRings } from './rings.js';

const RESIL_CLASSES = 'nt-resil-good nt-resil-single nt-resil-choke';

// Gleiche Kabel-Definition wie spof.js/rings.js. Selbst-Loops (source===target)
// zaehlen nicht als Nachbar.
function isCable(e) {
    return e && e.isLLDP === true && e.source != null && e.target != null
        && String(e.source) !== String(e.target);
}

/**
 * @returns {{
 *   tiers: Object,          // nodeId -> 'good'|'single'|'choke' (nur Knoten mit >=1 Kabel)
 *   why:   Object,          // nodeId -> {uplinks, ring:bool, stack:number|0, isolate:number|0}
 *   counts: {good, single, choke, fragile}   // fragile = single + choke
 * }}
 */
export function analyseResilience(edgeList, nodeList) {
    const empty = { tiers: {}, why: {}, counts: { good: 0, single: 0, choke: 0, fragile: 0 } };
    if (!Array.isArray(edgeList)) return empty;

    // 1) SPOF: Articulation Points (nodeStatus: nodeId -> abgeschnittene Hosts).
    const spof = analyseSpof(edgeList);
    const spofIso = spof.nodeStatus || {};

    // 2) Ringe: Mitglied-Knoten direkt aus den Komponenten (nicht aus edgeStatus
    //    rekonstruiert). analyseRings braucht die Knotenliste fuer STP-Status;
    //    fuer die Mitgliedschaft reichen die Komponenten.
    const ringNodes = new Set();
    const rings = analyseRings(edgeList, Array.isArray(nodeList) ? nodeList : []);
    (rings.components || []).forEach(function (c) {
        (c.nodes || []).forEach(function (nid) { ringNodes.add(String(nid)); });
    });

    // 3) Kabelgrad: Zahl der UNTERSCHIEDLICHEN Kabel-Nachbarn je Knoten (parallele
    //    Kabel zum selben Nachbarn = ein LAG = EIN Pfad, nicht zwei).
    const neighbours = new Map();   // nodeId -> Set(neighbourId)
    function link(a, b) {
        a = String(a); b = String(b);
        if (!neighbours.has(a)) neighbours.set(a, new Set());
        neighbours.get(a).add(b);
    }
    for (const e of edgeList) {
        if (!isCable(e)) continue;
        link(e.source, e.target);
        link(e.target, e.source);
    }

    // 4) Stack je Knoten (nur als Begruendungs-Zusatz, s. Kopfkommentar).
    const stackOf = new Map();
    (Array.isArray(nodeList) ? nodeList : []).forEach(function (n) {
        if (n && n.id != null && n.stack && n.stack.members >= 2) {
            stackOf.set(String(n.id), n.stack.members);
        }
    });

    const tiers = {}, why = {};
    let good = 0, single = 0, choke = 0;
    neighbours.forEach(function (nbrs, nid) {
        const deg = nbrs.size;
        const onRing = ringNodes.has(nid);
        const stackN = stackOf.get(nid) || 0;
        const iso = spofIso[nid] || 0;
        let tier;
        if (iso >= 2) { tier = 'choke'; choke++; }
        else if (onRing) { tier = 'good'; good++; }
        else { tier = 'single'; single++; }
        tiers[nid] = tier;
        why[nid] = { uplinks: deg, ring: onRing, stack: stackN, isolate: iso };
    });

    return { tiers: tiers, why: why,
        counts: { good: good, single: single, choke: choke, fragile: single + choke } };
}

// Markiert die Knoten mit nt-resil-<tier> + Daten (_resilTier, _resilWhy fuers
// Detail-Panel, das daraus die Begruendung in der UI-Sprache baut).
export function applyResilience(cy) {
    if (!cy) return { good: 0, single: 0, choke: 0, fragile: 0 };
    const r = analyseResilience(
        cy.edges().map(function (e) { return e.data(); }),
        cy.nodes().map(function (n) { return n.data(); }));
    cy.batch(function () {
        cy.nodes().removeClass(RESIL_CLASSES).removeData('_resilTier').removeData('_resilWhy');
        Object.keys(r.tiers).forEach(function (nid) {
            const n = cy.getElementById(nid);
            if (n && n.length) {
                n.addClass('nt-resil-' + r.tiers[nid]);
                n.data('_resilTier', r.tiers[nid]);
                n.data('_resilWhy', r.why[nid]);
            }
        });
    });
    return r.counts;
}

export function clearResilience(cy) {
    if (!cy) return;
    cy.batch(function () {
        cy.nodes().removeClass(RESIL_CLASSES).removeData('_resilTier').removeData('_resilWhy');
    });
}
