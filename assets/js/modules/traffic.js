// traffic.js — Traffic-Heatmap auf Edges plus animierte "fließende Punkte".
//
// applyTrafficHeatmap() färbt und skaliert jede Edge nach Spitzen-Traffic:
//   0 b/s         → grau gestrichelt   (kein Traffic)
//   < 10 Kb/s     → grün
//   < 100 Kb/s    → cyan
//   < 1 Mb/s      → blau
//   < 10 Mb/s     → orange
//   ≥ 10 Mb/s     → rot dick
//
// startEdgeAnimation() markiert Edges zu Disaster-Hosts als "dead-edge",
// laesst diese Hosts pulsieren und
// startet eine setInterval-Schleife, die line-dash-offset auf allen lebenden
// Edges animiert — das erzeugt die wandernden Punkte in der Karte.

// Both scales exist as data (not just as an if-cascade) so the legend
// (legend.js) and the tooltip (tooltip.js) show the same thresholds and colors
// as the edges. Three copies used to drift apart: the legend gradient had
// different colors than the edges, and the tooltip turned the percentage
// orange at 40% while the edge only did so at 55%.
// max = exclusive upper bound of the tier; the last tier has max: Infinity.
//
// Since 5.2 a Super admin can override both scales (View menu →
// "Color scales…", stored in module.config, action network.topology.scales).
// Scale format: { bounds: [ascending exclusive upper bounds],
// colors: [bounds.length + 1 colors] } — the last color applies above the
// last bound. The tier arrays below are built from it; line width grows
// linearly across the tiers from 2 to 8 px, the label color is the line
// color slightly darkened.
import { trunkData, bundleLabel } from './parallel-links.js';
import { t } from './i18n.js';
import { linkQualityScore } from './link-quality.js';

export const DEFAULT_SCALES = {
    traffic: { bounds: [10e3, 100e3, 1e6, 10e6],
               colors: ['#22c55e', '#06b6d4', '#3b82f6', '#f97316', '#ef4444'] },
    util:    { bounds: [1, 10, 25, 40, 55, 70, 85],
               colors: ['#94a3b8', '#3b82f6', '#22c55e', '#a3e635', '#facc15', '#f97316', '#ef4444', '#a21caf'] },
};
export const MAX_SCALE_COLORS = 12;

// Filled in place (applyColorScales) so imports in legend.js and friends
// always see the current state.
export const TRAFFIC_TIERS = [];
export const UTIL_TIERS    = [];
export const IDLE_TIER = { w: 2, col: '#94a3b8', tcol: '#94a3b8' };

function darken(hex, f) {
    const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
    if (!m) return hex;
    return '#' + [1, 2, 3].map(function(i) {
        return ('0' + Math.round(parseInt(m[i], 16) * (1 - f)).toString(16)).slice(-2);
    }).join('');
}

function buildTiers(target, scale) {
    target.length = 0;
    const n = scale.colors.length;
    scale.colors.forEach(function(col, i) {
        const w = n > 1 ? 2 + 6 * i / (n - 1) : 4;
        target.push({
            max:  i < scale.bounds.length ? scale.bounds[i] : Infinity,
            w:    Math.round(w * 2) / 2,
            col:  col,
            tcol: darken(col, 0.25),
        });
    });
}

// Validates a scales configuration (client draft or NT_CONFIG) and returns a
// cleaned copy — or null. Mirror of ColorScales::sanitize() in the backend;
// both must accept the same input.
export function normalizeScales(cfg) {
    if (!cfg || typeof cfg !== 'object') return null;
    const out = {};
    const limits = { traffic: Infinity, util: 1000 };
    for (const key in limits) {
        const s = cfg[key];
        if (!s || !Array.isArray(s.bounds) || !Array.isArray(s.colors)) return null;
        const n = s.colors.length;
        if (n < 2 || n > MAX_SCALE_COLORS || s.bounds.length !== n - 1) return null;
        const bounds = [], colors = [];
        let prev = 0;
        for (let i = 0; i < s.bounds.length; i++) {
            const v = Number(s.bounds[i]);
            if (!isFinite(v) || v <= prev || v > limits[key]) return null;
            bounds.push(v); prev = v;
        }
        for (let i = 0; i < n; i++) {
            const c = String(s.colors[i] || '');
            if (!/^#[0-9a-fA-F]{6}$/.test(c)) return null;
            colors.push(c.toLowerCase());
        }
        out[key] = { bounds: bounds, colors: colors };
    }
    return out;
}

let _scales = null;     // active scales (cleaned)
let _custom = false;    // true = overridden by an admin, false = defaults

// Activate scales. null/invalid → defaults. Rebuilds the tier arrays; the
// caller must follow up with applyTrafficHeatmap() so the edges follow.
export function applyColorScales(cfg) {
    const norm = normalizeScales(cfg);
    _custom = norm !== null;
    _scales = norm || normalizeScales(DEFAULT_SCALES);
    buildTiers(TRAFFIC_TIERS, _scales.traffic);
    buildTiers(UTIL_TIERS,    _scales.util);
}
export function getColorScales() { return JSON.parse(JSON.stringify(_scales)); }
export function hasCustomScales() { return _custom; }
applyColorScales(null);

function trafficTier(bitsPerSec) {
    if (bitsPerSec <= 0) return { w: IDLE_TIER.w, col: IDLE_TIER.col, tcol: IDLE_TIER.tcol, dash: true };
    const tier = TRAFFIC_TIERS.find(function(x) { return bitsPerSec < x.max; });
    return { w: tier.w, col: tier.col, tcol: tier.tcol, dash: false };
}

// Schwellen fuer Interface-Health-Override. Errors/Discards sind nach
// Zabbix-Preprocessing 'change per second' — 1 Error/sec ist schon viel.
const HEALTH_ERR_THRESHOLD  = 1;
const HEALTH_DROP_THRESHOLD = 5;

// ── Weathermap-Modus ───────────────────────────────────────────────────────
// Klassische PHP-Weathermap-Skala: Farbe nach Auslastungs-% statt absolutem
// Traffic. 51 Mbps sind auf einem 1G-Link 5% (gruen), auf einem 100M-Link
// 51% (gelb) — genau die Info die absolute Faerbung verschluckt.
// Kapazitaet kommt als edge.data('capBps') aus min(ifSpeed beider Endpunkte).
let _weathermap = false;
export function setWeathermapMode(on) { _weathermap = !!on; }
export function isWeathermapMode() { return _weathermap; }

// Link-Quality-Modus: Kantenfarbe nach Güte-Score (link-quality.js) statt
// Auslastung. Schliesst den Weathermap-Modus gegenseitig aus (die Toolbar
// schaltet den jeweils anderen ab) — eine Kante kann nur EINE Aussage farblich
// tragen.
let _linkQuality = false;
export function setLinkQualityMode(on) { _linkQuality = !!on; }
export function isLinkQualityMode() { return _linkQuality; }

function utilizationTier(pct) {
    return UTIL_TIERS.find(function(x) { return pct < x.max; });
}

// Color for a utilization % — for the tooltip, so the number there is tinted
// in the same tier as the edge next to it.
export function utilizationColor(pct) {
    return utilizationTier(pct).col;
}

// Utilization label: one decimal below 10% ("0.2%"), integer otherwise. Below
// 1% an empty label used to be set — but Cytoscape treats an empty bypass as
// "remove the bypass", so the traffic label from the stylesheet came back and
// the edge looked as if weathermap mode were off.
export function formatUtilization(pct) {
    return (pct < 10 ? pct.toFixed(1) : pct.toFixed(0)) + '%';
}

// Auslastung einer Edge in %, aus ihrem DATENOBJEKT — null, wenn die
// Kapazitaet fehlt.
//
// Bei der Node-Summen-Schaetzung ist Traffic die SUMME beider Endpunkte (siehe
// build-elements) → /2 fuer die Link-Schaetzung. Bei §3-Per-Link-Metrik
// (perLink) ist trafficIn/Out bereits der echte Port-Wert → NICHT teilen.
//
// EXPORTIERT, WEIL DIESELBE RECHNUNG VIERMAL IM CODE STAND: hier, im Tooltip,
// im Kanten-Panel und in der Pfadliste. Bei den FARBSTUFEN ist dieselbe
// Verdopplung schon einmal auseinandergelaufen — der Tooltip wurde bei 40 %
// orange, die Kante erst bei 55 %. Das ist der Grund fuer utilizationColor(),
// und es ist derselbe Grund hier.
//
// Nimmt bewusst das Datenobjekt und kein Cytoscape-Element: die drei Aufrufer
// ausserhalb haben nur die Daten, nicht das Element.
export function utilizationPct(d) {
    const cap = (d && d.capBps) || 0;
    if (cap <= 0) return null;
    const raw = Math.max(d.trafficIn || 0, d.trafficOut || 0);
    // Untergrenze 0: ein negativer Zaehler (Backend normalerweise >= 0, aber
    // ein kaputter Wert darf keine negative Auslastung ergeben) wuerde sonst
    // als "-12 %" durchschlagen. Obergrenze 999 kappt den Ueberlauf.
    return Math.max(0, Math.min(999, ((d.perLink ? raw : raw / 2) / cap) * 100));
}

export function applyTrafficHeatmap(cy) {
    if (!cy) return;
    // On the dark canvas the edges look thinner at the same opacity than on
    // the light one — above all the grey idle/<1% edges. A bit more opacity
    // there; the colors themselves stay (the scale is the statement).
    const root = document.getElementById('nt-root');
    const dark = !!(root && root.classList.contains('nt-dark'));
    cy.edges().forEach(function(edge) {
        if (edge.hasClass('dead-edge')) return;
        // §9 Ghost-Kanten haben keine gemessenen Daten — die Heatmap wuerde ihre
        // Inline-Styles ueber den (bewusst dezenten) Ghost-Style aus dem
        // Stylesheet legen. Also auslassen.
        if (edge.data('_isGhostEdge')) return;
        // §9 Dasselbe fuer die anderen SYNTHETISCHEN Kanten. Die Internet-Wolke
        // (_isInternetEdge) hat einen eigenen, bewussten Stylesheet-Style (fett,
        // blau, durchgezogen), und die Buendel-Kante (_isBundleEdge) traegt den
        // Basis-Stil — beide haben keine gemessenen Daten. Ohne diesen Ausschluss
        // legte die Heatmap ihren Inline-"idle"-Stil darueber (Inline schlaegt
        // Stylesheet): die fette Uplink-Linie wurde duenn-grau-gestrichelt.
        if (edge.data('_isInternetEdge') || edge.data('_isBundleEdge')) return;
        // Getypte L3-/FDB-Kanten (kind fdb/ospf/bgp/ip) sind KEINE Kabel und
        // tragen keine gemessene Auslastung — sie haben einen eigenen, bewussten
        // Stylesheet-Stil (indigo FDB, teal OSPF, amber BGP, rose IP). Ohne
        // diesen Ausschluss legte die Heatmap ihren Inline-"idle"-Grauton
        // darueber (Inline schlaegt Stylesheet) und machte alle vier slate-grau
        // — der Fund, der beim ersten echten IP/ARP-Paar live auffiel.
        var _kind = edge.data('kind');
        if (_kind === 'fdb' || _kind === 'ospf' || _kind === 'bgp' || _kind === 'ip'
                || _kind === 'vpn') return;   // VPN-Tunnel: logisch, kein Traffic, eigener Stil
        // Same for an ageing edge: nothing measured, and its dotted style is
        // the statement. It matters most inside a LAG, where a failed member
        // must stand out from the live ones next to it.
        if (edge.data('_isStaleEdge')) {
            // Das Label muss trotzdem stimmen. Es steht hier oft INLINE vom
            // letzten Lauf ("45 %"), und der misst niemand mehr. Ein Member
            // eines Buendels bleibt stumm, alle anderen fallen auf das
            // Stylesheet-Mapping data(tLabel) zurueck — beim Lead ist das
            // "xN (n down)", also genau die Aussage, die eine ausgefallene
            // Sammelverbindung braucht.
            if ((edge.data('bundleSize') || 1) > 1 && edge.data('bundleIdx') !== 0) {
                edge.style('label', '');
            } else {
                edge.removeStyle('label');
            }
            return;
        }
        // UniFi-WLAN-Assoziation (Client<->AP, oder AP<->AP-Mesh): keine
        // Kabel-Auslastung, sondern eine Funkverbindung. Eigener Stil -- cyan,
        // gepunktet -- damit sie sich klar von verkabelten Links abhebt; die
        // Weathermap-/Health-/STP-Logik unten gilt fuer sie nicht (ueber eine
        // WLAN-Zuordnung sagt Port-Auslastung nichts). Der Durchsatz (uplink.rx/
        // tx des Clients) bleibt ueber das Stylesheet-Label data(tLabel).
        if (edge.data('_unifiWireless')) {
            const wc = dark ? '#22d3ee' : '#0891b2';   // cyan
            edge.style('width', 2);
            edge.style('line-color', wc);
            edge.style('color', wc);
            edge.style('line-style', 'dotted');
            edge.style('line-dash-pattern', [2, 4]);
            edge.style('opacity', dark ? 0.75 : 0.7);
            edge.removeStyle('label');
            return;
        }
        // A collapsed bundle is coloured from its TOTALS (parallel-links.js).
        const trunk = edge.hasClass('nt-trunk');
        const ed = trunk ? trunkData(edge) : edge.data();
        const tIn  = ed.trafficIn  || 0;
        const tOut = ed.trafficOut || 0;
        const total = Math.max(tIn, tOut);   // Spitzenwert entscheidet
        let tier = trafficTier(total);

        // Weathermap-Modus: Auslastungs-% statt absoluter Traffic — sofern
        // die Kapazitaet bekannt ist. Edges ohne Kapazitaet fallen auf die
        // absolute Skala zurueck. Zusaetzlich zeigt das Edge-Label die %.
        let wmPct = null;
        if (_weathermap) {
            wmPct = utilizationPct(ed);
            if (wmPct !== null) {
                const u = utilizationTier(wmPct);
                tier = { w: u.w, col: u.col, tcol: u.col, dash: total <= 0 };
            }
        }

        // Link-Quality-Modus: Farbe nach Güte-Score. Der Score enthaelt
        // Errors/Drops/Down/Auslastung/Flap bereits — darum wird der
        // Health-Override unten uebersprungen, wenn ein Score vorliegt. Kanten
        // ohne gemessene Daten (lqScore null) fallen auf das normale Styling
        // zurueck.
        let lqScore = null;
        if (_linkQuality) {
            const lq = linkQualityScore(ed);
            if (lq) {
                lqScore = lq.score;
                // Breite je Güte-Band (schlechter = dicker), an denselben
                // Schwellen wie die Baender in link-quality.js. Als if/else-Kette
                // statt verschachteltem Ternary — so will es der Hausstil.
                let lw = 2.5;
                if (lqScore < 40) lw = 4;
                else if (lqScore < 65) lw = 3.5;
                else if (lqScore < 85) lw = 3;
                tier = { w: lw, col: lq.color, tcol: lq.color, dash: false };
            }
        }

        // Interface-Health-Override: wenn einer der Endpunkte Down-Interfaces
        // oder hohe Error/Discard-Raten meldet, ueberschreiben wir das Traffic-
        // Styling mit einer Health-Warnung. Hierarchie:
        //   downRatio >= 0.5 → rot dashed (Mehrheit der Ports down = Incident;
        //                      Roh-Count wuerde bei Switches mit unbenutzten
        //                      Ports jede Edge einfaerben — Tooltip zeigt den
        //                      Count weiterhin)
        //   errors > T       → orange (CRC, framing etc.)
        //   discards > T     → orange dashed (queue full)
        // Kennen wir den Zustand der Ports DIESER Kante, gilt er. Die Quote
        // ueber alle Interfaces des Hosts ist nur der Rueckfall, wenn es keine
        // Portzuordnung gibt — sie faerbte sonst jede Kante eines Switches rot,
        // auf dem die Haelfte der Ports schlicht ungenutzt ist.
        // Beim eingeklappten Buendel kommen diese drei aus trunkData() —
        // aus ALLEN Membern, nicht aus dem fuehrenden. Sonst entschied ueber
        // die Farbe des Trunks, welches Kabel zufaellig zuerst sortierte.
        const portDown = ed.portDown;
        const ifDownRatio = (portDown === true || portDown === false)
            ? (portDown ? 1 : 0)
            : (ed.ifaceDownRatio || 0);
        const ifErr  = ed.ifaceErr  || 0;
        const ifDrop = ed.ifaceDrop || 0;

        let w = tier.w, col = tier.col, dashPat = tier.dash ? [4, 8] : [6, 5];
        let op = dark ? (tier.dash ? 0.85 : 0.95) : (tier.dash ? 0.75 : 0.9);
        // Im Link-Quality-Modus traegt der Score die Farbe (enthaelt Health
        // schon) — Override nur ausserhalb bzw. fuer ungemessene Kanten.
        if (lqScore !== null) {
            dashPat = [6, 5];
        } else if (ifDownRatio >= 0.5) {
            w = Math.max(w, 4); col = '#dc2626'; dashPat = [4, 4]; op = 0.95;
        } else if (ifErr > HEALTH_ERR_THRESHOLD) {
            w = Math.max(w, 4); col = '#f97316'; dashPat = [6, 5]; op = 0.9;
        } else if (ifDrop > HEALTH_DROP_THRESHOLD) {
            w = Math.max(w, 3); col = '#f59e0b'; dashPat = [3, 5]; op = 0.9;
        }

        // A trunk is n cables: thicker, so it reads as a bundle at a glance —
        // but only a little. On a meshed core with ×6/×7 between every pair,
        // full-width bars would be the next kind of clutter; the ×N label
        // says how many.
        const n = edge.data('bundleSize') || 1;
        // Fanned out, the members stay thin: at the full 8 px of the top tier
        // the curves, 14 px apart, merge into one band. The colour still
        // carries the utilisation.
        if (trunk) w = Math.min(w + Math.min(1.5 * (n - 1), 3), 10);
        else if (n > 1) w = Math.min(w, 3);

        // STP-geblockt (dot1dStpPortState=blocking an einem Ende): der Link
        // traegt LLDP und meldet "up", LEITET aber nicht weiter. Als parkende
        // Redundanz zeichnen -- klar gedimmt, lang gestrichelt, in einem kuehlen
        // Ton, damit er nicht wie ein aktiver Pfad aussieht. NACH dem
        // Health-Override: ein echter Ausfall (rot) bleibt die wichtigere Aussage.
        const stpBlk = ed._isStpBlocked && ifDownRatio < 0.5;
        if (stpBlk) {
            col = dark ? '#94a3b8' : '#64748b';
            dashPat = [2, 4];
            op = 0.4;
            w = Math.max(2, Math.min(w, 2.5));
        }

        edge.style('width',      w);
        edge.style('line-color', col);
        edge.style('color',      tier.tcol);
        edge.style('line-style', 'dashed');
        edge.style('line-dash-pattern', dashPat);
        edge.style('opacity', op);

        // Label: im Weathermap-Modus die Auslastung inline, sonst zurueck
        // auf das Stylesheet-Mapping (data(tLabel) mit Traffic-Werten).
        // In a bundle only the lead is labelled, with the bundle's figure.
        const lead = n > 1 && edge.data('bundleIdx') === 0;
        if (n > 1 && !lead) {
            edge.style('label', '');
        } else if (stpBlk) {
            edge.style('label', t('edge.label.stp_blocked'));
        } else if (_linkQuality && lqScore !== null && (n <= 1 || lead)) {
            edge.style('label', String(lqScore));
        } else if (_weathermap && lead) {
            const bd = trunkData(edge, true);
            const bPct = utilizationPct(bd);
            const moving = (bd.trafficIn || 0) > 0 || (bd.trafficOut || 0) > 0;
            edge.style('label', bundleLabel(n, edge.data('bundleDown') || 0,
                bPct !== null && moving ? formatUtilization(bPct) : ''));
        } else if (_weathermap && wmPct !== null && total > 0) {
            edge.style('label', formatUtilization(wmPct));
        } else {
            edge.removeStyle('label');
        }
    });
}

// IDs der Knoten, denen wir zuletzt eine Puls-Glorie verpasst haben. Ohne
// dieses Gedaechtnis muesste man zum Aufraeumen ueber ALLE Knoten gehen — und
// genau das hat fremde Glorien mitgeloescht.
let _gepulst = [];

/**
 * Disaster-Zustand auf Knoten und Kanten anwenden — und zurueckgeben, wer
 * betroffen ist.
 *
 * ALS EIGENE FUNKTION, NICHT ALS CLOSURE IN DER ANIMATIONSSCHLEIFE.
 * Genau hier sass der Fehler, und in einer setInterval-Closure ist er nicht
 * pruefbar: Chrome drosselt Timer in Hintergrund-Tabs auf einmal pro Minute,
 * eine laufende Animation laesst sich dort also gar nicht beobachten. So ist
 * die Logik ein direkter Aufruf und damit nachmessbar — die Animation bleibt
 * das Duenne obendrauf.
 *
 * @returns Cytoscape-Collection der Disaster-Knoten
 */
export function markDisasterState(c) {
    const tote = c.nodes('[!isGroup]').filter(function(n) {
        return (n.data('severity') || 0) >= 5;
    });
    const ids = {};
    tote.forEach(function(n) { ids[n.id()] = true; });
    c.edges().forEach(function(e) {
        if (ids[e.source().id()] || ids[e.target().id()]) e.addClass('dead-edge');
        else e.removeClass('dead-edge');
    });
    // NUR die Knoten zuruecksetzen, die WIR gepulst haben.
    //
    // Vorher lief hier ein pauschales removeStyle ueber alle Nicht-Disaster-
    // Knoten, etwa jede Sekunde. Ein Cytoscape-Bypass sticht das Stylesheet,
    // also loeschte das im Sekundentakt: die Auswahl-Glorie (:selected), das
    // cyanfarbene Pfad-Highlight (auf dem die Pfadliste aufbaut), die Markierung
    // des ersten Knotens im Stern-Modus und den Erfolgsblitz nach einer
    // manuellen Kante. Alles binnen einer Sekunde weg, ohne dass jemand den
    // Zusammenhang zum Disaster-Puls vermutet haette.
    //
    // removeStyle statt style(...,0): der Bypass verschwindet ganz, das
    // Stylesheet greift wieder.
    const jetzt = {};
    tote.forEach(function(n) { jetzt[n.id()] = true; });
    _gepulst.forEach(function(id) {
        if (jetzt[id]) return;
        const n = c.getElementById(id);
        if (n && n.length) {
            n.removeStyle('underlay-opacity');
            n.removeStyle('underlay-padding');
            n.removeStyle('underlay-color');
        }
    });
    _gepulst = Object.keys(jetzt);
    return tote;
}

export function startEdgeAnimation(cy) {
    // Disaster-Zustand NEU BEWERTEN, nicht einmalig festhalten.
    //
    // Vorher wurde die Liste der Disaster-Hosts genau einmal bestimmt — beim
    // Render — und der Auto-Refresh ruft diese Funktion nicht erneut auf. Er
    // schreibt nur node.data('severity'). Damit war die dead-edge-Markierung
    // zwischen zwei Renders veraltet: eine Kante zu einem gerade ausgefallenen
    // Host animierte munter weiter, und eine zu einem genesenen blieb tot. Das
    // ist so lange drin, wie es den Refresh gibt, und niemandem aufgefallen —
    // weil ein Refresh selten mit einem Ausfall zusammenfaellt und der naechste
    // Render es wieder geradezieht.
    //
    // Jetzt einmal pro Sekunde neu bewertet (jeder 20. Tick), nicht bei jedem
    // Tick: die Bewertung laeuft ueber alle Knoten, 50 ms waeren dafuer zu oft.
    // Eine Sekunde Verzug bei einem Ausfall merkt niemand.
    let deadNodes = markDisasterState(cy);

    // Lebende Edges animieren — "fließende Punkte" via line-dash-offset.
    // Defenses: cy.destroyed()-Check, document.hidden-Guard (kein Render
    // wenn Tab im Hintergrund), interval-Handle in window damit Tab-Wechsel
    // sie sauber clearen kann.
    if (window._ntEdgeAnim) clearInterval(window._ntEdgeAnim);
    let offset = 0;
    window._ntEdgeAnim = setInterval(function() {
        const c = window._ntCy;
        if (!c || (c.destroyed && c.destroyed())) {
            clearInterval(window._ntEdgeAnim);
            window._ntEdgeAnim = null;
            return;
        }
        if (document.hidden) return;   // CPU sparen wenn Tab unsichtbar
        offset = (offset + 1) % 22;
        // % 22 laeuft der Zaehler, deshalb NICHT "% 20 === 0": das trifft 20
        // und 0, also zweimal je Zyklus im Abstand von 100 ms. Ein fester Wert
        // trifft genau einmal pro Umlauf.
        if (offset === 20) deadNodes = markDisasterState(c);

        c.edges().filter(function(e) { return !e.hasClass('dead-edge'); })
            .style('line-dash-offset', -offset);

        // Disaster-Knoten pulsieren lassen.
        //
        // Die Projektseite verspricht "faerbt den Ring rot und pulst" — rot
        // stimmte, gepulst hat nie etwas: kein pulse, kein blink, keine
        // Keyframes ausser dem Lade-Spinner. Eine Zusage auf der Startseite,
        // die der Code nicht einloest, ist derselbe Fehler wie eine Legende,
        // die die falsche Skala erklaert.
        //
        // Warum underlay und nicht CSS: Cytoscape zeichnet Knoten auf ein
        // Canvas, CSS-Animationen greifen dort nicht. underlay ist die
        // vorgesehene Glorie hinter dem Knoten und wird im Modul bereits
        // benutzt (Klick-Blitz in render-tech.js). Auf einem pulsierenden
        // Knoten ueberschreibt der Puls den Blitz — hinnehmbar, der Puls sagt
        // mehr.
        if (deadNodes.length) {
            const t = (Math.sin(offset / 22 * Math.PI * 2) + 1) / 2;   // 0..1
            deadNodes.style('underlay-color', '#dc2626');
            deadNodes.style('underlay-padding', 5 + t * 7);
            deadNodes.style('underlay-opacity', 0.18 + t * 0.32);
        }
    }, 50);
}

