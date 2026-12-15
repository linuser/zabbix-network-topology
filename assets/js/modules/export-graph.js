// export-graph.js — die gemeinsame Sammel-Vorstufe der Exporter.
//
// WARUM
// -----
// buildGraphml() und buildBetterMap() fangen beide mit DERSELBEN Vorarbeit an:
// die Gruppen-Aggregate weglassen (`[!isGroup]`), merken welche Knoten
// uebrigbleiben, Positionen auf ganze Zahlen runden, und Kanten zu
// weggelassenen Knoten auslassen. Das stand zweimal da — und eine neue
// Ausschlussregel (z.B. ein weiterer kuenstlicher Knotentyp) haette man an
// einer Stelle aendern und an der anderen vergessen koennen. Hier steht sie
// einmal; beide Exporter formatieren nur noch, was zurueckkommt.
//
// Bewusst NICHT hier: die Selbst-Loop-Regel. GraphML behaelt eine Kante eines
// Knotens auf sich selbst (sie ist gueltig und kann in der Doku stehen),
// Better Maps nicht (ein Link auf sich selbst ist auf einer Karte nur Rauschen).
// Diese Entscheidung gehoert also in den jeweiligen Exporter, nicht hierher.

/**
 * Sammelt aus der laufenden Cytoscape-Instanz die exportierbaren Knoten und
 * Kanten. Gibt null zurueck, wenn es nichts zu exportieren gibt — genau wie
 * es beide Exporter vorher einzeln taten.
 *
 * Rueckgabe:
 *   nodes: [{ el, id, data, x, y }]   — Position auf ganze Zahlen gerundet
 *   edges: [{ el, data, source, target }] — nur Kanten zwischen behaltenen Knoten
 */
export function collectExportGraph(cy) {
    if (!cy) return null;

    // '[!isGroup]' laesst die Gruppen-Aggregate weg: sie sind eine
    // Darstellungsform der Karte, kein Geraet. Ghost-Knoten bleiben drin —
    // ein per LLDP gemeldeter Nachbar ohne Zabbix-Host ist trotzdem ein
    // Geraet am Kabel; welcher Exporter wie damit umgeht, entscheidet er selbst.
    const nodeEls = cy.nodes('[!isGroup]');
    if (!nodeEls.length) return null;

    const drin = Object.create(null);
    const nodes = [];
    nodeEls.forEach(function(n) {
        const p = n.position();
        drin[n.id()] = true;
        nodes.push({
            el:   n,
            id:   n.id(),
            data: n.data(),
            x:    Number.isFinite(p.x) ? Math.round(p.x) : 0,
            y:    Number.isFinite(p.y) ? Math.round(p.y) : 0
        });
    });

    const edges = [];
    cy.edges().forEach(function(ed) {
        const source = ed.source().id();
        const target = ed.target().id();
        // Kanten zu weggelassenen Knoten auslassen: GraphML verlangt vorher
        // deklarierte Endpunkte, und Better Maps verwirft sie beim Import ohnehin.
        if (!drin[source] || !drin[target]) return;
        edges.push({ el: ed, data: ed.data(), source: source, target: target });
    });

    return { nodes: nodes, edges: edges };
}
