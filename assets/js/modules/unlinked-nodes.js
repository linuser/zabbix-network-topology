// unlinked-nodes.js — kantenlose Hosts (0 LLDP/CDP-Nachbarn) aufraeumen.
//
// Standalone-Geraete (NAS, VM-Hosts, USV, Drucker, Appliances ...) melden keine
// LLDP/CDP-Nachbarn und haengen damit an keiner Kante. Das Kraft-Layout (cose)
// behandelt jeden als eigene Komponente und reiht sie ungeordnet am unteren Rand
// auf — das sah nach Chaos aus, obwohl es echte ueberwachte Hosts sind. Auf
// manchen Gruppen sind es mehr als die Haelfte der Knoten, also NICHT per Default
// wegblenden: standardmaessig werden sie gezeigt, nur ordentlich.
//
// Ein Einstieg, zwei Verhalten je nach Toggle:
//   - sichtbar (Default): die kantenlosen Knoten nach dem Layout in ein kompaktes
//     Raster UNTER das verbundene Gewebe legen. Nicht persistiert (savePositions
//     laeuft davor) — unverbundene Knoten sind ein VERWALTETES Fach, nicht manuell
//     angeordnet; wer einen festhalten will, pinnt ihn (node.locked() bleibt stehen).
//   - ausgeblendet (View-Menue-Toggle): Klasse nt-unlinked-hidden -> display:none,
//     fuer die reine Fabric-Sicht. Die (unsichtbaren) Knoten werden zusaetzlich in
//     die Mitte des Gewebes geparkt, damit fit() keinen leeren Streifen unter der
//     Karte laesst (egal ob Cytoscape display:none in die BoundingBox nimmt).

import { loadHideUnlinked } from './storage.js';

const HIDDEN = 'nt-unlinked-hidden';
const CELL = 120;   // Zellgroesse des Rasters (~Knotengroesse + Abstand)

// Die kantenlosen echten Knoten (keine Gruppen). Ein ausgeblendeter Knoten (z.B.
// UniFi-Client, eingeklapptes Blatt) behaelt in Cytoscape seine Kanten, faellt
// also NICHT faelschlich hierher — connectedEdges zaehlt sie weiter.
function unlinked(cy) {
    return cy.nodes('[!isGroup]').filter(function(n) {
        return n.connectedEdges().length === 0;
    });
}

// Kantenlose Knoten je nach gespeichertem Toggle rastern oder ausblenden. Laeuft
// nach dem Layout (Positionen des Gewebes stehen dann fest).
export function arrangeUnlinked(cy) {
    if (!cy || (cy.destroyed && cy.destroyed())) return;
    const iso = unlinked(cy);
    if (iso.length === 0) return;

    // Bezugsrahmen: das verbundene Gewebe (alles ausser den kantenlosen).
    const rest = cy.nodes('[!isGroup]').difference(iso);
    let bb;
    try { bb = (rest.length ? rest : cy.nodes('[!isGroup]')).boundingBox(); }
    catch (e) { return; }
    if (!bb || !isFinite(bb.x1)) return;

    if (loadHideUnlinked()) {
        iso.addClass(HIDDEN);
        // Unsichtbar in die Mitte des Gewebes parken -> kein leerer Streifen.
        const cx = (bb.x1 + bb.x2) / 2;
        const cyy = (bb.y1 + bb.y2) / 2;
        iso.forEach(function(n) { if (!n.locked()) n.position({ x: cx, y: cyy }); });
        return;
    }

    iso.removeClass(HIDDEN);
    // Sichtbar: nicht gepinnte in ein Raster unter das Gewebe, alphabetisch.
    const movable = iso.filter(function(n) { return !n.locked(); });
    if (movable.length === 0) return;
    const width = Math.max(bb.w, CELL * 4);
    const cols = Math.max(4, Math.min(movable.length, Math.floor(width / CELL)));
    const startX = bb.x1;
    const startY = bb.y2 + CELL;   // eine Zellhoehe Abstand unter dem Gewebe
    const sorted = movable.sort(function(a, b) {
        return String(a.data('label') || '').localeCompare(String(b.data('label') || ''));
    });
    sorted.forEach(function(n, i) {
        n.position({
            x: startX + (i % cols) * CELL,
            y: startY + Math.floor(i / cols) * CELL,
        });
    });
}

// Wie viele kantenlose Knoten die Karte traegt — fuer das Toggle-Label „(N)".
export function unlinkedCount(cy) {
    if (!cy || (cy.destroyed && cy.destroyed())) return 0;
    return unlinked(cy).length;
}
