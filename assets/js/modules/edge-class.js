// edge-class.js — Eine Kante als "Kabel" einordnen, für die PHYSISCHEN Analysen.
//
// ANLASS (2026-12-16). Seit 5.6.50 trägt der Graph abschaltbare NICHT-physische
// Ebenen: OSPF/BGP/ARP (L3-Nachbarschaften) und FDB (aus MAC-Tabellen
// abgeleitete L2-Nachbarschaft). SPOF/Ringe/Resilience gaten zwar seit jeher auf
// `isLLDP === true` und lassen diese Ebenen damit schon draußen — aber die
// GRAPH-DURCHLÄUFE taten das nicht: `whatif.reachable`, `root-cause`,
// `path-highlight` liefen über ALLE `connectedEdges()`, und `failure-compare`/
// `incident-mode` bauten ihre Kantenliste aus ALLEN `cy.edges()`. Schaltete ein
// Betreiber eine L3-Ebene an, galt eine OSPF-Nachbarschaft plötzlich als Weg:
// ein ausgefallener Switch wirkte weiter erreichbar, die Pfadsuche lief über
// eine Leitung, die es physisch nicht gibt, und Root-Cause zählte falsche Opfer.
//
// Die Regel (mit dem Betreiber entschieden):
//   - OSPF/BGP/ARP (und Geister) sind IMMER logisch → nie ein Kabel.
//   - FDB zählt NUR dort als Kabel, wo zwischen denselben zwei Knoten KEIN
//     gemessenes LLDP/CDP-Kabel (`isLLDP === true`) liegt (dedupe): ohne LLDP
//     ist die FDB-Ableitung die einzige Karte und soll gelten; liegt LLDP
//     daneben, meldet es dieselbe Leitung — die FDB-Kopie zählte sie doppelt.
//   - Alles andere (LLDP/CDP/manuell/Uplink/Stack, aber auch hosts/Internet/
//     Bündel/stale/Zeitreise) bleibt, wie der jeweilige Durchlauf es schon
//     behandelte. Diese Datei entfernt NUR die L3-Ebenen und die von LLDP
//     gedeckten FDB-Kanten — bewusst eng, damit nichts Bestehendes kippt.
//
// `isLLDP === true` ist dabei absichtlich dasselbe Signal, das `spof.js`/
// `rings.js` als „Kabel" verwenden — eine Quelle für die Kabel-Definition.
//
// Reine Funktionen auf dem Kanten-DATENobjekt (e.data()), ohne DOM/cytoscape,
// damit `ci:frontend` sie direkt testen kann.

// Immer logisch — eine L3-Nachbarschaft, ein VPN-Tunnel oder ein Geist, nie ein
// Kabel. VPN gehoert hierher wie OSPF/BGP/ARP: ein Tunnel faellt aus, WEIL die
// Leitung darunter ausfaellt, nicht unabhaengig — als Weg/Redundanz zaehlen
// wuerde ihn doppelt. So sehen SPOF/Pfad/Root-Cause/What-if ihn nie.
export function isAlwaysLogicalEdge(d) {
    if (!d) return true;
    var k = d.kind;
    return k === 'ospf' || k === 'bgp' || k === 'ip' || k === 'vpn'
        || d._isOspfEdge === true || d._isBgpEdge === true || d._isIpEdge === true
        || d._isVpnEdge === true
        || d._isGhostEdge === true;
}

// FDB-abgeleitete L2-Nachbarschaft.
export function isFdbEdge(d) {
    return !!d && (d.kind === 'fdb' || d._isFdbEdge === true);
}

function pairKey(a, b) {
    a = String(a === undefined || a === null ? '' : a);
    b = String(b === undefined || b === null ? '' : b);
    return a < b ? a + '\u0001' + b : b + '\u0001' + a;
}

// Knotenpaare, zwischen denen ein gemessenes LLDP/CDP-Kabel liegt — aus einer
// Liste von Kanten-DATENobjekten. Gegen diese Menge wird FDB entdedupt.
export function lldpLinkPairs(dataArray) {
    var pairs = {};
    (dataArray || []).forEach(function (d) {
        if (d && d.isLLDP === true) pairs[pairKey(d.source, d.target)] = true;
    });
    return pairs;
}

// Darf diese Kante in den physischen Durchläufen als Kabel zählen? `pairs` ist
// das Ergebnis von lldpLinkPairs() über denselben Kantenbestand.
export function countsAsCable(d, pairs) {
    if (isAlwaysLogicalEdge(d)) return false;              // OSPF/BGP/ARP/Geist: nie
    if (isFdbEdge(d)) {                                    // FDB: nur ohne LLDP-Zwilling
        return !(pairs && pairs[pairKey(d.source, d.target)]);
    }
    return true;                                           // alles andere wie bisher
}

// Bequemer Filter für die „map"-Aufrufer: Liste von Kanten-DATENobjekten rein,
// nur die Kabel-tauglichen raus (FDB-dedupe inklusive).
export function cableEdgeData(dataArray) {
    var pairs = lldpLinkPairs(dataArray);
    return (dataArray || []).filter(function (d) { return countsAsCable(d, pairs); });
}
