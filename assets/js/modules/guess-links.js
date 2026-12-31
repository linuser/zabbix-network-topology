// guess-links.js — Link-state-"Guess"-Overlay: gepunktete Kanten fuer Switch-zu-
// Switch-Kabel, die LLDP/CDP NICHT melden (dummer Switch, Medienkonverter,
// stiller Hersteller), aber aus der Traffic-Korrelation zweier Ports erschlossen
// und ueber viele Sender-Laeufe BESTAETIGT wurden (network.topology.linkguessedges
// + LinkStateCorrelation::confirm auf dem Server).
//
// Anders als expected-links/rings liegt die Liste NICHT in der Hauptantwort —
// sie wird async geholt (eine eigene Action, die die Persistenz-History liest).
// Gezeichnet wird eine gepunktete Overlay-Kante Host<->Host (wie expected): die
// Ports stehen in den Edge-Daten fuers Detail. Reine Darstellung, keine
// Layout-Abhaengigkeit; AUS werden die Kanten entfernt, nie neu gerechnet.
//
// DIE KANTE IST EIN VORSCHLAG, keine Messung — die Beschriftung sagt das (seen/
// runs + Score), und bestaetigen heisst: der Betreiber legt eine manuelle
// Verbindung an (vorhandene Funktion). Deshalb bewusst gepunktet und blass.

import { t } from './i18n.js';
import { fetchJson } from './http.js';

const GUESS_CLASS  = 'nt-guess';
const GUESS_PREFIX = 'guess_';

let _seq = 0;   // Race-Guard: ein spaeter Fetch darf einen neueren nicht ueberschreiben

export function clearGuess(cy) {
    if (!cy) return;
    try { cy.edges('.' + GUESS_CLASS).remove(); } catch (e) {}
}

/**
 * Reiner Data-Join (ohne cy/DOM, fuer ci:frontend testbar): bestaetigte Kanten
 * + ein hasNode(id)-Praedikat -> cytoscape-Edge-Deskriptoren. Eine Kante wird
 * nur erzeugt, wenn BEIDE Endpunkte in der Ansicht liegen; die id ist stabil
 * aus der Reihenfolge, die Beschriftung nennt den Score in Prozent und die
 * Persistenz (seen/runs).
 *
 * `hasManualLink(a,b)` (optional) unterdrueckt eine Guess-Kante, zwischen deren
 * Endpunkten der Betreiber schon eine manuelle Verbindung gelegt hat — sonst
 * laegen nach dem "Bestaetigen" (B4) beide uebereinander. Fehlt das Praedikat,
 * filtert nichts (Default: alle durch).
 */
export function guessEdgeElements(edges, hasNode, hasManualLink) {
    const out = [];
    if (!Array.isArray(edges)) return out;
    const linked = (typeof hasManualLink === 'function') ? hasManualLink : function() { return false; };
    let n = 0;
    edges.forEach(function(e) {
        if (!e) return;
        const a = String(e.a || '');
        const b = String(e.b || '');
        if (!a || !b) return;
        if (!hasNode(a) || !hasNode(b)) return;        // Endpunkt nicht in der Ansicht
        if (linked(a, b)) return;                      // schon manuell bestaetigt -> nicht doppelt
        const score = Number(e.score) || 0;
        const seen  = Number(e.seen) || 0;
        const runs  = Number(e.runs) || 0;
        const pct   = Math.round(score * 100);
        out.push({
            group:   'edges',
            classes: GUESS_CLASS,
            data: {
                id:          GUESS_PREFIX + (n++),
                source:      a,
                target:      b,
                _guessEdge:  true,
                _guessSeen:  seen,
                _guessRuns:  runs,
                _guessScore: score,
                _guessPortA: String(e.ai || ''),
                _guessPortB: String(e.bi || ''),
                tLabel:      t('guess.edge', { pct: pct, seen: seen, runs: runs }),
            },
        });
    });
    return out;
}

/**
 * Overlay anwenden: die bestaetigten Guess-Kanten der aktuellen Gruppen holen
 * und injizieren. Scope = die ausgewaehlten Gruppen (wie der Rest der Karte).
 * Ein Fehler/leere Antwort zeichnet schlicht nichts.
 */
export function applyGuess(cy) {
    if (!cy) return;
    clearGuess(cy);

    const cfg = (typeof window !== 'undefined' && window.NT_CONFIG) || {};
    const groupids = cfg.selected_groupids || [];
    if (!groupids.length) return;

    const base = (function() {
        const p = window.location.pathname;
        const i = p.indexOf('/zabbix.php');
        return i > 0 ? p.substring(0, i + 1) : '/';
    })();
    const params = new URLSearchParams();
    params.append('action', 'network.topology.linkguessedges');
    groupids.forEach(function(g) { params.append('groupids[]', String(g)); });
    const url = base + 'zabbix.php?' + params.toString();

    const mySeq = ++_seq;
    fetchJson(url, { credentials: 'same-origin', headers: { 'X-Requested-With': 'XMLHttpRequest' } })
        .then(function(resp) {
            if (mySeq !== _seq) return;                 // ein neuerer Lauf hat uebernommen
            if (!resp || !resp.available || !Array.isArray(resp.edges)) return;
            const els = guessEdgeElements(resp.edges, function(id) {
                return !cy.getElementById(id).empty();
            }, function(a, b) {
                // Schon eine manuelle Verbindung zwischen den beiden? Dann nicht
                // zusaetzlich die Vermutung zeichnen — sonst Doppelkante nach B4.
                return !cy.getElementById('ml_' + a + '_' + b).empty()
                    || !cy.getElementById('ml_' + b + '_' + a).empty();
            });
            if (els.length) {
                try { cy.add(els); } catch (e) {}
            }
        })
        .catch(function() { /* still: ein Vorschlag, der nicht kommt, fehlt niemandem */ });
}
