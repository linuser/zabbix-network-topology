// spof.js — Single-Point-of-Failure- / Redundanz-Analyse.
//
// Komplement zu rings.js: rings findet Zyklen (= vorhandene Redundanz), SPOF
// findet DEREN FEHLEN — zwei Fragen auf demselben Kabel-Graphen:
//
//   1. "Welche KNOTEN sind Engstellen?" — Articulation Points (Schnittknoten):
//      ein Knoten, dessen Ausfall den Graphen in mehrere Teile zerlegt. Fällt er
//      aus, verlieren die abgeschnittenen Hosts ihren Pfad zum Rest.
//   2. "Welche LINKS haben keinen Ersatz?" — Brücken (Schnittkanten): eine Kante,
//      die auf KEINEM Zyklus liegt; ihr Ausfall trennt den Graphen. (Dieselbe
//      Tarjan-Brückensuche, die rings.js intern fährt, um Ring-Kanten von
//      Nicht-Ring-Kanten zu trennen — hier ist die Brücke selbst das Ergebnis.)
//
// Rein und ohne Cytoscape-Abhängigkeit, damit es in check-frontend.mjs
// vollständig testbar ist; die Anwendung auf die Karte liegt unten (applySpof).
//
// EHRLICHKEIT ZUM RAUSCHEN. In einem reinen BAUM ist JEDE Kante eine Brücke und
// JEDER innere Knoten ein Articulation Point — wahr, aber als "Hinweis" nutzlos.
// Deshalb:
//   - Eine Brücke zu einem BLATT (Grad 1, Sackgasse) wird NICHT markiert: dass
//     ein einfach angebundenes Endgerät nur einen Pfad hat, ist keine Erkenntnis.
//     Markiert werden nur Brücken, deren Entfernen auf der kleineren Seite
//     >= 2 Knoten abschneidet.
//   - Articulation Points sind per Definition innere Knoten (ein Blatt ist nie
//     einer). Markiert werden die, deren Ausfall >= 2 Hosts vom Hauptteil
//     abschneidet — der Stern-Switch mit zehn Servern ist so eine echte
//     Engstelle, die Kette A—B—Blatt (B schneidet nur ein Blatt ab) nicht.
// Der Wert liegt auf Netzen MIT Redundanz: SPOF zeigt, WO sie fehlt. Auf einem
// komplett unredundanten Netz ist "alles ein Pfad" die ehrliche (wenn auch
// erwartbare) Antwort — darum die >= 2-Schwelle, nicht Stille.
//
// KABEL-DEFINITION wie rings.js: nur gemessene physische Kanten (isLLDP === true,
// deckt LLDP und CDP). FDB-abgeleitete, manuelle, hosts-/ghost-/bündel-/internet-
// Kanten tragen isLLDP !== true und zählen NICHT — eine geschätzte oder logische
// Kante als "Redundanz" zu werten wäre unehrlich. Teilt damit rings' Grenze.

function isCable(e) {
    return e && e.isLLDP === true
        && e.source != null && e.target != null
        && String(e.source) !== String(e.target);
}

function pairKey(a, b) {
    a = String(a); b = String(b);
    return a < b ? a + '\u0000' + b : b + '\u0000' + a;
}

/**
 * SPOF-Analyse über eine Kantenliste (Cytoscape-`data`-Objekte oder schlicht
 * {id, source, target, isLLDP}).
 *
 * Parallele Kanten zwischen DEMSELBEN Paar (LAG) zählen als EIN logisches Paar —
 * ein LAG ist genau KEINE Brücke (es gibt zwei Kabel), und ohne die Verdichtung
 * sähe Tarjan es fälschlich als Zyklus. parallel-links.js ist der eigene Punkt.
 *
 * @returns {{
 *   spofNodes: number,            // Anzahl markierter Articulation Points
 *   spofEdges: number,            // Anzahl markierter Brücken (kleinere Seite >= 2)
 *   nodeStatus: Object,           // nodeId -> isolierte Knotenzahl (nur markierte)
 *   edgeStatus: Object            // edgeId -> isolierte Knotenzahl (nur markierte Brücken)
 * }}
 */
export function analyseSpof(edgeList) {
    const empty = { spofNodes: 0, spofEdges: 0, nodeStatus: {}, edgeStatus: {} };
    if (!Array.isArray(edgeList) || edgeList.length === 0) return empty;

    // 1. Kabel-Kanten zu logischen Paaren verdichten (edgeIds je Paar fürs
    //    spätere Markieren der Cytoscape-Kante).
    const pairs = new Map();   // pairKey -> {a, b, edgeIds:[]}
    for (const e of edgeList) {
        if (!isCable(e)) continue;
        const k = pairKey(e.source, e.target);
        let p = pairs.get(k);
        if (!p) { p = { a: String(e.source), b: String(e.target), edgeIds: [] }; pairs.set(k, p); }
        if (e.id !== undefined && e.id !== null) p.edgeIds.push(String(e.id));
    }
    if (pairs.size === 0) return empty;

    // 2. Adjazenz des einfachen Graphen.
    const adj = new Map();     // node -> [{to, key}]
    const nodeSet = new Set();
    for (const [k, p] of pairs) {
        nodeSet.add(p.a); nodeSet.add(p.b);
        if (!adj.has(p.a)) adj.set(p.a, []);
        if (!adj.has(p.b)) adj.set(p.b, []);
        adj.get(p.a).push({ to: p.b, key: k });
        adj.get(p.b).push({ to: p.a, key: k });
    }

    // 3. Tarjan, ITERATIV (lange Ketten dürfen den Stack nicht sprengen) — in
    //    einem Durchlauf: Articulation Points, Brücken und Subtree-Größen.
    //      disc/low  wie üblich.
    //      size[n]   Knoten im DFS-Teilbaum unter n (inkl. n) — beim Pop gefüllt.
    //      artCut[u] Summe der Teilbaum-Größen der Kinder v mit low[v] >= disc[u]
    //                (für Nicht-Wurzeln: so viele Hosts verlieren den Weg nach oben).
    //      kids[u]   DFS-Kinder (Wurzel ist Schnittknoten gdw. >= 2 Kinder).
    //      bridges   Map pairKey -> childNode (für Seiten-Größe aus size[child]).
    //      compStart je Knoten -> Start seiner Komponente (size[start] = Komp.-Größe).
    const disc = new Map(), low = new Map(), size = new Map();
    const artCut = new Map(), kids = new Map(), maxKid = new Map(), compStart = new Map();
    const bridgeChild = new Map();   // pairKey -> childNodeId
    let timer = 0;

    for (const start of nodeSet) {
        if (disc.has(start)) continue;
        const stack = [{ node: start, parentKey: null, parent: null, i: 0 }];
        disc.set(start, timer); low.set(start, timer); timer++;
        size.set(start, 1); artCut.set(start, 0); kids.set(start, 0); maxKid.set(start, 0);
        compStart.set(start, start);
        while (stack.length) {
            const fr = stack[stack.length - 1];
            const nbrs = adj.get(fr.node);
            if (fr.i < nbrs.length) {
                const { to, key } = nbrs[fr.i++];
                if (key === fr.parentKey) continue;        // Kante zum Elter nicht zurück
                if (!disc.has(to)) {
                    disc.set(to, timer); low.set(to, timer); timer++;
                    size.set(to, 1); artCut.set(to, 0); kids.set(to, 0); maxKid.set(to, 0);
                    compStart.set(to, start);
                    kids.set(fr.node, kids.get(fr.node) + 1);
                    stack.push({ node: to, parentKey: key, parent: fr.node, i: 0 });
                } else {
                    // Rückkante — low aktualisieren.
                    if (disc.get(to) < low.get(fr.node)) low.set(fr.node, disc.get(to));
                }
            } else {
                // Frame fertig — zum Elter hochreichen.
                stack.pop();
                if (fr.parent !== null) {
                    const u = fr.parent, v = fr.node;
                    if (low.get(v) < low.get(u)) low.set(u, low.get(v));
                    size.set(u, size.get(u) + size.get(v));
                    if (size.get(v) > maxKid.get(u)) maxKid.set(u, size.get(v));
                    // Brücke: v hängt nur über (u,v) am Rest.
                    if (low.get(v) > disc.get(u)) bridgeChild.set(fr.parentKey, v);
                    // Articulation (Nicht-Wurzel): v kommt nicht an u vorbei nach oben.
                    if (low.get(v) >= disc.get(u)) artCut.set(u, artCut.get(u) + size.get(v));
                }
            }
        }
    }

    // 4. Ergebnisse klassifizieren — mit der >= 2-Schwelle gegen Baum-Rauschen.
    const nodeStatus = {}, edgeStatus = {};

    // Articulation Points. Ein Blatt ist nie einer. Markiert wird, wessen Ausfall
    // >= 2 Hosts vom Hauptteil abschneidet (isolated).
    //   Nicht-Wurzel: isolated = artCut(u) — die Kinder-Teilbäume, die nicht an u
    //                 vorbei nach oben kommen, verlieren ihren Weg zum Wurzel-Teil.
    //   Wurzel (compStart === u): Schnittknoten nur bei >= 2 DFS-Kindern; ihr
    //                 Ausfall lässt den größten Kinder-Teilbaum stehen und schneidet
    //                 den Rest ab -> isolated = (Komp. - 1) - größterKinderTeilbaum.
    for (const u of nodeSet) {
        const root = compStart.get(u);
        let isolated;
        if (u === root) {
            if (kids.get(u) < 2) continue;
            isolated = (size.get(root) - 1) - maxKid.get(u);
        } else {
            isolated = artCut.get(u);
        }
        if (isolated >= 2) nodeStatus[u] = isolated;
    }

    // Brücken. Seiten-Größen: v-Seite = size[v], andere Seite = Komp. - size[v].
    // Die kleinere Seite ist die gestrandete; >= 2 markiert (Blatt-Sackgasse aus).
    const bridgeKeys = new Set();
    for (const [k, v] of bridgeChild) {
        const compSize = size.get(compStart.get(v));
        const vside = size.get(v);
        const stranded = Math.min(vside, compSize - vside);
        if (stranded >= 2) {
            bridgeKeys.add(k);
            for (const eid of pairs.get(k).edgeIds) edgeStatus[eid] = stranded;
        }
    }

    return {
        spofNodes: Object.keys(nodeStatus).length,
        spofEdges: bridgeKeys.size,     // logische Brücken, nicht Kanten-Elemente
        nodeStatus,
        edgeStatus,
    };
}

const SPOF_NODE_CLASS = 'nt-spof-node';
const SPOF_EDGE_CLASS = 'nt-spof-edge';

/**
 * SPOF-Status auf die Karte anwenden: Articulation-Knoten und Brücken-Kanten
 * bekommen eine Klasse (Styling: Halo/Underlay, überschreibt keine Linien- oder
 * Severity-Farbe) und `_spofIsolates` in den Daten fürs Panel. Gibt die
 * Zusammenfassung für die KPI-Zeile zurück.
 */
export function applySpof(cy) {
    if (!cy) return { spofNodes: 0, spofEdges: 0 };
    const r = analyseSpof(cy.edges().map(function (e) { return e.data(); }));
    cy.batch(function () {
        cy.nodes().removeClass(SPOF_NODE_CLASS).removeData('_spofIsolates');
        cy.edges().removeClass(SPOF_EDGE_CLASS).removeData('_spofIsolates');
        Object.keys(r.nodeStatus).forEach(function (nid) {
            const n = cy.getElementById(nid);
            if (n && n.length) { n.addClass(SPOF_NODE_CLASS); n.data('_spofIsolates', r.nodeStatus[nid]); }
        });
        Object.keys(r.edgeStatus).forEach(function (eid) {
            const e = cy.getElementById(eid);
            if (e && e.length) { e.addClass(SPOF_EDGE_CLASS); e.data('_spofIsolates', r.edgeStatus[eid]); }
        });
    });
    return { spofNodes: r.spofNodes, spofEdges: r.spofEdges };
}

/** SPOF-Hervorhebung wieder entfernen. */
export function clearSpof(cy) {
    if (!cy) return;
    cy.batch(function () {
        cy.nodes().removeClass(SPOF_NODE_CLASS).removeData('_spofIsolates');
        cy.edges().removeClass(SPOF_EDGE_CLASS).removeData('_spofIsolates');
    });
}
