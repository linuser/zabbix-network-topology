// transit-shadow.js — LLDP-Kanten daempfen bzw. kollabieren, die durch eine
// transparente Bridge oder einen Fixed-Wireless-AP (Ubiquiti Wave u.a.)
// hindurch gemeldet wurden.
//
// DER VORFALL (Reddit, 2026-12)
// -----------------------------
// Ein Switch-Port, an dem ein Wave-AP haengt, meldet in LLDP nicht nur den AP,
// sondern auch jeden per Funk dahinter gebrueckten Subscriber — drei, dreissig
// Nachbarn auf EINEM Kabel. Ohne Behandlung zeichnet die Karte sie alle direkt
// am Switch-Port, als waeren es Kabel. Nur die Kante zum AP ist echt; die
// Subscriber haengen in Wahrheit hinter dem AP.
//
// Die Klassifikation liegt im Backend (topology/TransitShadow.php, PHP-getestet):
// die Kante traegt data._transitShadow = '' | 'weak' | 'strong', data.shadowVia
// (die echte Anbindung = der AP) und data.shadowReporter (der meldende Switch).
// Dieses Modul MISST nichts nach.
//
// ZWEI STUFEN DER BEHANDLUNG (nur mit aktivem Toggle — opt-in wie Rings/Guess):
//
//   weak   nur DIMMEN. Fan-out am Port allein ist mehrdeutig (Bridge ODER echter
//          Hub). Die Kante bleibt stehen und zaehlt weiter — nur blasser.
//
//   strong (Inkrement 2) KOLLABIEREN: Fan-out + FDB-Transit + bekannte echte
//          Anbindung. Die Switch->Subscriber-Kante ist mit hoher Sicherheit kein
//          Kabel an diesem Port; der Subscriber haengt hinter dem AP (shadowVia).
//          Die Kante wird deshalb aus dem gezeichneten Graphen ENTFERNT — und
//          damit zaehlt sie in KEINER cy.edges()-Analyse mehr (KPI-Kabelzahl,
//          Ringe, SPOF, Pfad, What-if, Export). Das ist die „cy.edges()-Disziplin"
//          aus dem Sketch, ohne jeden Verbraucher einzeln anzufassen: was nicht
//          im Graphen ist, zaehlt niemand.
//
// NIE VERWAISEN. Eine starke Kante wird nur entfernt, wenn ihr Subscriber noch
// eine ANDERE (nicht-starke) Kante hat, die ihn im Graphen haelt — im Wave-Fall
// die AP->Subscriber-Kante, die der AP auf seinem Funk-Interface meldet. Haelt
// nur die Shadow-Kante den Knoten, bleibt sie stehen (gedimmt wie weak), damit
// kein Knoten vom Graphen abreisst. Reversibel: Toggle aus stellt alles zurueck
// (restore), kein Re-Render noetig.

const SHADOW_CLASS = 'nt-transit-shadow';
const STRONG_CLASS = 'nt-transit-shadow-strong';

// Die zuletzt entfernten (kollabierten) Kanten, fuer die Wiederherstellung beim
// Ausschalten. Eine cytoscape-Collection; gehoert zu dem cy, auf dem applyShadows
// zuletzt lief. Ein spaeterer Voll-Render baut cy neu und ruft applyShadows
// erneut — dann zeigt _removed auf die neue Collection. clearShadows stellt die
// zuletzt entfernten wieder her.
let _removed = null;

// Der Subscriber-Endpunkt einer Shadow-Kante = das Ende, das NICHT der meldende
// Switch (shadowReporter) ist.
function subEnd(d) {
    const r = String(d.shadowReporter || '');
    const s = String(d.source);
    const tg = String(d.target);
    if (s === r) return tg;
    if (tg === r) return s;
    return '';   // Reporter ist kein Endpunkt — sollte nicht vorkommen
}

// Reiner Plan (ohne cy/DOM, fuer check-frontend.mjs testbar): aus den Kanten-
// data-Objekten entscheiden, welche Shadow-Kanten KOLLABIEREN (entfernen) und
// welche nur DIMMEN. Die Fan-out-/Tier-Entscheidung kommt fertig vom Backend
// (_transitShadow); hier faellt nur die Nie-verwaisen-Pruefung.
//
//   collapse  starke Shadow-Kante, deren Subscriber noch eine andere, nicht-
//             starke Kante hat (bleibt angebunden). Wird entfernt.
//   dim       schwache Shadow-Kante; ODER starke, deren Subscriber SONST keine
//             Anbindung haette (nicht verwaisen) -> stehen lassen, nur blass.
//
// @returns {{collapse:Set<string>, dim:Set<string>}} je Kanten-id.
export function planShadows(edges) {
    const collapse = new Set();
    const dim = new Set();
    if (!Array.isArray(edges)) return { collapse, dim };

    // Anker je Knoten: hat der Knoten mindestens eine Kante, die KEINE starke
    // Shadow-Kante ist? Nur solche halten ihn verlaesslich im Graphen (die
    // AP->Subscriber-Kante, ein echtes Kabel, ein manueller Link …). Strenge
    // Shadow-Kanten zaehlen NICHT als Anker — sonst hielten sich zwei kollabierende
    // Kanten gegenseitig am Leben und beide fielen weg.
    const hasAnchor = {};
    edges.forEach(function(d) {
        if (!d || d._transitShadow === 'strong') return;
        hasAnchor[String(d.source)] = true;
        hasAnchor[String(d.target)] = true;
    });

    edges.forEach(function(d) {
        if (!d || d.isLLDP !== true) return;
        const tier = d._transitShadow || '';
        if (tier !== 'weak' && tier !== 'strong') return;
        if (tier === 'strong') {
            const sub = subEnd(d);
            if (sub && hasAnchor[sub]) {
                collapse.add(String(d.id));
                return;
            }
            // sonst: wuerde verwaisen -> nur dimmen
        }
        dim.add(String(d.id));
    });
    return { collapse, dim };
}

// Welche Klassen-Zeichenkette eine gedimmte (nicht kollabierte) Kante bekommt.
// '' = keine. Rein, fuer check-frontend.mjs.
export function dimClass(d) {
    if (!d || d.isLLDP !== true) return '';
    const tier = d._transitShadow || '';
    if (tier === 'strong') return SHADOW_CLASS + ' ' + STRONG_CLASS;
    if (tier === 'weak')   return SHADOW_CLASS;
    return '';
}

// Toggle AN: starke Durchreicher entfernen (wenn der Subscriber angebunden
// bleibt), den Rest dimmen.
export function applyShadows(cy) {
    if (!cy) return;
    clearShadows(cy);
    try {
        const plan = planShadows(cy.edges().map(function(e) { return e.data(); }));
        cy.batch(function() {
            // Erst dimmen …
            cy.edges().forEach(function(ele) {
                if (plan.dim.has(String(ele.id()))) {
                    const cls = dimClass(ele.data());
                    if (cls) ele.addClass(cls);
                }
            });
            // … dann die kollabierenden entfernen und fuer restore merken.
            const toRemove = cy.edges().filter(function(ele) {
                return plan.collapse.has(String(ele.id()));
            });
            _removed = toRemove.length ? toRemove.remove() : null;
        });
    } catch (e) { /* Styling/Entfernen, das nicht greift, soll nichts reissen */ }
}

// Toggle AUS: entfernte Kanten wiederherstellen, Dim-Klassen abnehmen. Kanten
// stehen danach unveraendert wie zuvor.
export function clearShadows(cy) {
    if (!cy) return;
    // Zuerst nullen, dann wiederherstellen: zeigt _removed auf ein inzwischen
    // verworfenes cy (Voll-Render dazwischen), wirft restore() — der stale
    // Verweis darf dann trotzdem nicht haengen bleiben.
    const rem = _removed;
    _removed = null;
    try { if (rem) rem.restore(); } catch (e) {}
    try { cy.edges('.' + SHADOW_CLASS).removeClass(SHADOW_CLASS + ' ' + STRONG_CLASS); } catch (e) {}
}
