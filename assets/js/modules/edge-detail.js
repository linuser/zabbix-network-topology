// edge-detail.js — Detail-Panel fuer eine KANTE, nach Klick darauf.
//
// WARUM ES DAS BRAUCHT
// --------------------
// Kanten trugen ihre Daten seit jeher mit — Ports beider Enden, Traffic,
// Kapazitaet, Interface-Health — und es gab **keinen einzigen Klick-Handler
// auf Kanten**. Nur Knoten hatten ein Kontextmenue und ein Panel. Sichtbar war
// das alles ausschliesslich im Hover-Tooltip: der verschwindet beim ersten
// Mausschubser, man kann nichts daraus kopieren und nichts darin anklicken.
//
// Dieses Panel zeigt dieselben Daten bleibend, mit Platz fuer das, wofuer im
// Tooltip keiner war: die Interface-Health aufgeschluesselt statt als
// Aggregat, die Herkunft der Kante, und — der eigentliche Punkt — eine
// ehrliche Auskunft darueber, WOHER die Traffic-Zahl stammt.
//
// DER VORBEHALT, DER HIER SICHTBAR WIRD
// -------------------------------------
// Eine Kante bekommt ihre Port-Metrik nur, wenn das Backend sie einer Seite
// zuordnen konnte (perLink). Das setzt `lldpRemLocalPortNum == ifIndex`
// voraus — auf Aruba/ProCurve stimmt das 1:1, anderswo nicht. Ist es nicht so,
// zeigt die Karte die SCHAETZUNG aus den Knotensummen (halbiert), und das sah
// bisher genauso aus wie eine echte Messung.
//
// In einer Ansicht, deren Zweck Portdetails sind, faellt das viel staerker auf
// als im bisherigen Beiwerk. Deshalb sagt das Panel es hin: "am Port gemessen"
// gegen "geschaetzt", und wo Ports gemeldet sind, aber keine Metrik zugeordnet
// werden konnte, steht daneben warum. Eine Zahl ohne ihre Herkunft ist hier
// schlimmer als keine Zahl.
//
// WARUM DOM STATT innerHTML
// -------------------------
// Der Bestand baut sein HTML per String-Konkatenation, und die ~100 daraus
// entstandenen Sinks sind in eslint-suppressions.json gebaselined. Fuer NEUEN
// Code ist das ausdruecklich nicht der Weg — die beiden Widgets aus 5.1.0
// bauen deshalb mit createElement/textContent und brauchen keinen Eintrag.
// Hier dasselbe: Portnamen kommen von FREMDEN Geraeten ueber LLDP/CDP, und
// ueber textContent gibt es die Escaping-Frage gar nicht erst.

import { el, fmt } from './utils.js';
import { fetchJson } from './http.js';
import { hideDetail } from './detail-panel.js';
import { meta as qualiMeta, QUALITY } from './quality.js';
import { t } from './i18n.js';
import { utilizationColor, utilizationPct } from './traffic.js';
import { linkQualityScore } from './link-quality.js';
import { bundleMembers, trunkData, memberDown } from './parallel-links.js';
import { loadShadows } from './storage.js';

// Schwellen wie in traffic.js — Errors/Discards sind nach Zabbix-Preprocessing
// 'change per second', 1 Error/s ist bereits viel.
const ERR_THRESHOLD  = 1;
const DROP_THRESHOLD = 5;

// B4 — "Bestaetigen" an der Guess-Kante: das Panel zeigt den Knopf, aber das
// Anlegen der manuellen Verbindung (optimistischer Server-Write, Undo-Punkt,
// KPI-Refresh) lebt im Hauptmodul. Statt hier storage/kpi/layout-history zu
// importieren (zirkulaer, und die Logik stuende doppelt neben dem Link-Modus),
// injiziert render-tech.js den Handler — dasselbe Muster wie
// context-menu.js::setResolveAggregateCallback. Fehlt er, ist der Knopf still.
let _onGuessConfirm = null;
export function setGuessConfirmHandler(fn) { _onGuessConfirm = fn; }

function section(parent, label) {
    parent.appendChild(el('div',
        'font-size:9px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;'
        + 'color:var(--nt-muted,#94a3b8);margin:9px 0 4px;border-top:1px solid var(--nt-line-soft,#f1f5f9);padding-top:6px', label));
}

/** Beschriftete Zeile. `value` ist Text; `valueEl` erlaubt eigene Auszeichnung. */
function row(parent, label, value, valueEl) {
    const r = el('div', 'display:flex;gap:8px;font-size:11px;margin-bottom:3px');
    r.appendChild(el('span', 'color:var(--nt-muted,#94a3b8);min-width:88px;flex-shrink:0', label));
    if (valueEl) { valueEl.style.color = valueEl.style.color || '#475569'; r.appendChild(valueEl); }
    else         { r.appendChild(el('span', 'color:var(--nt-text-2,#475569)', value)); }
    parent.appendChild(r);
}

function pill(text, col, tip) {
    const p = el('span',
        'display:inline-block;padding:1px 6px;border-radius:9px;background:' + col + '22;'
        + 'color:' + col + ';font-size:9px;font-weight:700;letter-spacing:0.04em;'
        + 'text-transform:uppercase', text);
    if (tip) p.title = tip;
    return p;
}

function hint(parent, text) {
    parent.appendChild(el('div',
        'font-size:10px;color:var(--nt-warn-text,#92400e);background:rgba(245,158,11,0.10);border-radius:5px;'
        + 'padding:5px 7px;margin-top:5px;line-height:1.45', text));
}

// STP-Portzustand (dot1dStpPortState). blocking rot -- genau der Fall, der eine
// aktiv wirkende Kante als per Spanning-Tree geblockte Redundanz entlarvt;
// forwarding gruen, der Rest dezent. Zeigt nur, wo das STP-Template Daten liefert.
const STP_STATE = { 1: 'disabled', 2: 'blocking', 3: 'listening', 4: 'learning', 5: 'forwarding', 6: 'broken' };
function stpRow(parent, state) {
    if (state === null || state === undefined || state === '') return;
    const s = Number(state);
    const col = s === 2 ? '#dc2626' : (s === 5 ? '#16a34a' : '#64748b');
    row(parent, 'STP', null, pill(STP_STATE[s] || ('state ' + s), col, t('edge.stp.tip')));
}

// Ring-/Loop-Status dieser Kante (gesetzt von rings.js, wenn der Toggle an ist):
// 'safe' (Zyklus mit STP-Block), 'open' (Loop-Gefahr), 'unknown' (ohne STP-Daten).
function ringRow(parent, status) {
    if (!status) return;
    const col = (status === 'storm' || status === 'flap' || status === 'open') ? '#dc2626'
              : (status === 'churn' ? '#d97706'
              : (status === 'safe' ? '#0891b2' : '#64748b'));
    row(parent, t('edge.ring.label'), null, pill(t('edge.ring.' + status), col, t('edge.ring.tip')));
}

/**
 * Baut das Panel fuer eine Kante.
 *
 * `ed` ist das Cytoscape-Edge-Objekt, nicht nur .data() — die Endpunkte kommen
 * ueber source()/target(), deren Labels stehen nicht an der Kante.
 */
// Eine kleine Sparkline als ECHTES SVG-Element (kein innerHTML — das Panel
// ist bewusst DOM-gebaut, und die Werte kaemen zwar aus eigener Zahl, aber die
// Regel gilt ohne Ausnahme). Geometrie wie drawSparkline im Tooltip.
// Sekunden lesbar: "12d 4h", "3h 20m", "45m", "30s".
function fmtUptime(sec) {
    sec = +sec;
    // Nicht-endlich (Infinity/NaN) wuerde zu "Infinityd Infinityh"; auf 0.
    if (!isFinite(sec)) sec = 0;
    sec = Math.max(0, Math.floor(sec));
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return d + 'd ' + h + 'h';
    if (h > 0) return h + 'h ' + m + 'm';
    if (m > 0) return m + 'm';
    return sec + 's';
}

// "up for X" unter die Port-Zeile, wenn die Uptime bekannt ist.
function portUptimeRow(parent, sec) {
    if (sec === null || sec === undefined) return;
    parent.appendChild(el('div',
        'font-size:10px;color:var(--nt-muted,#94a3b8);margin:0 0 4px 0',
        t('edge.port.uptime', { t: fmtUptime(sec) })));
}

export function sparklineEl(values, color) {
    const NS = 'http://www.w3.org/2000/svg';
    const w = 72, h = 18;
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', w);
    svg.setAttribute('height', h);
    svg.style.cssText = 'vertical-align:middle';
    if (!values || !values.length) return svg;
    const min = Math.min.apply(null, values);
    const max = Math.max.apply(null, values);
    const range = Math.max(max - min, 1);
    const step = w / (values.length - 1 || 1);
    const pts = values.map(function(v, i) {
        return (i * step).toFixed(1) + ',' + (h - ((v - min) / range * (h - 2) + 1)).toFixed(1);
    }).join(' ');
    const line = document.createElementNS(NS, 'polyline');
    line.setAttribute('points', pts);
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke', color);
    line.setAttribute('stroke-width', '1.5');
    line.setAttribute('stroke-linejoin', 'round');
    line.setAttribute('stroke-linecap', 'round');
    svg.appendChild(line);
    return svg;
}

// Die RX/TX-Kurve EINES Ports unter seine Zeile haengen — nachgeladen, weil
// die History ein eigener Fetch ist (die Spark-Action, Port-Modus). Der Port
// ist ueber seinen ifIndex adressiert, den die Kante seit diesem Release
// mitbringt (portSrcIdx/portTgtIdx).
//
// GEISTER UND UNUEBERWACHTE SEITEN UEBERSPRINGEN: ein Geist hat keine Items,
// die Anfrage liefe ins Leere. Ebenso ohne ifIndex (Agent-Interface,
// manuelle Kante).
function portSparkline(parent, hostId, ifIndex) {
    const hid = String(hostId || '');
    const ix  = String(ifIndex || '');
    if (!hid || !ix || hid.indexOf('ghost_') === 0 || hid.indexOf('internet_') === 0) {
        return;
    }
    const cfg = (typeof window !== 'undefined' && window.NT_CONFIG) || {};
    if (!cfg.data_url) return;
    const url = cfg.data_url.replace('network.topology.data', 'network.topology.spark')
        + '&hostids%5B%5D=' + encodeURIComponent(hid) + '&ports=1';
    const zeile = el('div',
        'display:flex;align-items:center;gap:8px;margin:1px 0 4px 0;'
        + 'font-size:10px;color:var(--nt-muted,#94a3b8)');
    parent.appendChild(zeile);
    fetchJson(url, { credentials: 'same-origin', headers: { 'X-Requested-With': 'XMLHttpRequest' } })
        .then(function(data) {
            const h = (data && data[hid]) || {};
            const pr = (h.ports && h.ports[ix]) || {};
            const rx = pr.in || [], tx = pr.out || [];
            if (!rx.length && !tx.length) { if (zeile.parentNode) zeile.parentNode.removeChild(zeile); return; }
            if (rx.length) {
                zeile.appendChild(el('span', 'color:#16a34a;font-weight:600', 'RX'));
                zeile.appendChild(sparklineEl(rx, '#22c55e'));
            }
            if (tx.length) {
                zeile.appendChild(el('span', 'color:#2563eb;font-weight:600;margin-left:6px', 'TX'));
                zeile.appendChild(sparklineEl(tx, '#3b82f6'));
            }
        })
        .catch(function() { if (zeile.parentNode) zeile.parentNode.removeChild(zeile); });
}

// Alter eines Belegs: die Kante ist so frisch wie der letzte Poll des Hosts,
// der sie gemeldet hat. Ganze Minuten/Stunden — eine Sekundenangabe suggeriert
// eine Genauigkeit, die der Poll-Takt nicht hergibt (wie bei der Stale-Pille).
function fmtEvidenceAge(nowSec, ls) {
    if (!ls || ls <= 0) return null;
    const m = Math.max(0, Math.round((nowSec - ls) / 60));
    if (m < 1)  return t('edge.evidence.age.now');
    if (m < 90) return t('edge.evidence.age.min', { n: m });
    const h = Math.round(m / 60);
    if (h < 48) return t('edge.evidence.age.hr', { n: h });
    return t('edge.evidence.age.day', { n: Math.round(h / 24) });
}

export function showEdgeDetail(panel, ed, asMember) {
    // Collapsed bundle: the trunk's totals, not the lead member's own values
    // — unless a member row asked for exactly this member.
    const d  = asMember ? ed.data() : trunkData(ed);
    const istTrunk = !!d._trunk;
    const s  = ed.source(), tg = ed.target();
    const sLbl = (s && s.data('label')) || (s && s.id()) || '?';
    const tLbl = (tg && tg.data('label')) || (tg && tg.id()) || '?';

    // Drei Sorten Kante, und sie tragen voellig verschiedene Daten: LLDP/CDP
    // hat Ports und Metrik, eine manuelle hat nichts davon, eine Ghost-Kante
    // fuehrt zu einem Geraet, das Zabbix gar nicht kennt.
    const istManuell = String(d.id || '').indexOf('ml_') === 0;
    const istGhost   = !!d._isGhostEdge;
    const istStale   = !!d._isStaleEdge;
    const istGuess   = !!d._guessEdge;
    const quellen    = Array.isArray(d.src) ? d.src : [];

    panel.style.display = 'block';
    panel.textContent = '';

    // ── Kopf ────────────────────────────────────────────────────────────────
    const head = el('div', 'display:flex;align-items:center;gap:7px;margin-bottom:2px');
    const title = el('div',
        'flex:1;min-width:0;font-size:13px;font-weight:600;color:var(--nt-text,#0f172a);'
        + 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap');
    title.appendChild(el('span', '', sLbl));
    title.appendChild(el('span', 'color:var(--nt-muted,#94a3b8);margin:0 4px', '↔'));
    title.appendChild(el('span', '', tLbl));
    head.appendChild(title);

    const close = el('button',
        'background:none;border:none;cursor:pointer;color:var(--nt-muted,#94a3b8);font-size:18px;'
        + 'line-height:1;padding:0;flex-shrink:0', '✕');
    close.addEventListener('click', function(e) {
        e.stopPropagation();
        // ueber hideDetail(), nicht direkt: dort wird auch
        // nt-detail-open geloescht. Wer nur display umstellt,
        // laesst die Klasse stehen — und die Farblegende bleibt
        // zur Seite geschoben, obwohl kein Panel mehr da ist.
        hideDetail(panel);
    });
    head.appendChild(close);
    panel.appendChild(head);

    // ── Herkunft ────────────────────────────────────────────────────────────
    // Die Protokollnamen stehen als Literale da, statt d.src durchzureichen:
    // der Satz ist geschlossen, das Backend meldet 'lldp' und 'cdp'. Ein
    // Zugehoerigkeitstest ist besser als escapen — so gelangt gar nichts
    // Fremdes in die Ausgabe.
    const srcRow = el('div', 'display:flex;gap:4px;margin-bottom:2px');
    if (d._isFreshEdge) {
        srcRow.appendChild(pill(t('edge.src.fresh'), '#16a34a', t('edge.src.fresh.tip')));
    }
    if (istStale) {
        // Wie lange her, in ganzen Minuten: eine Sekundenangabe suggeriert eine
        // Genauigkeit, die der Poll-Takt nicht hergibt.
        const min = d.lastSeen ? Math.max(0, Math.round((Date.now()/1000 - d.lastSeen) / 60)) : null;
        srcRow.appendChild(pill(t('edge.src.stale'), '#c2410c',
            min === null ? t('edge.src.stale.tip') : t('edge.src.stale.tip_min', { n: min })));
    } else if (istManuell) {
        srcRow.appendChild(pill(t('edge.src.manual'), '#7c3aed', t('edge.src.manual.tip')));
    } else if (istGhost) {
        srcRow.appendChild(pill(t('edge.src.ghost'), '#94a3b8', t('edge.src.ghost.tip')));
    } else if (istGuess) {
        // Teal wie der gepunktete Kantenstil (render-tech-style.js): erschlossen,
        // ueber viele Laeufe bestaetigt, aber eine Vermutung — keine Messung.
        srcRow.appendChild(pill(t('edge.src.guess'), '#0d9488', t('edge.src.guess.tip')));
    } else {
        if (quellen.indexOf('lldp') >= 0) srcRow.appendChild(pill('LLDP', '#16a34a', ''));
        if (quellen.indexOf('cdp')  >= 0) srcRow.appendChild(pill('CDP',  '#16a34a', ''));
        // UniFi-Kante aus uplink.id (Controller-API, kein LLDP/CDP): sonst bliebe
        // die gezeichnete Kante im Panel ohne Herkunfts-Pille und faellt auf das
        // "—" unten. Eigene Farbe (UniFi-Blau), damit sie sich von LLDP/CDP abhebt.
        if (quellen.indexOf('unifi') >= 0) srcRow.appendChild(pill('UniFi', '#3b82f6', t('edge.src.unifi.tip')));
        // FDB-abgeleitete Kante: keine LLDP/CDP-Meldung, sondern beidseitig aus
        // der Forwarding-Database geschlossen. Eigene Farbe (indigo, wie der
        // gestrichelte Kantenstil), damit klar ist: geschaetzt, nicht gemessen.
        if (quellen.indexOf('fdb') >= 0) {
            var _fdbOne = d.confidence === 'fdb-one-sided';
            srcRow.appendChild(pill(_fdbOne ? 'FDB?' : 'FDB', '#6366f1',
                t(_fdbOne ? 'edge.src.fdb.oneside.tip' : 'edge.src.fdb.tip')));
        }
    }
    if (!srcRow.childNodes.length) srcRow.appendChild(el('span', 'color:var(--nt-muted,#94a3b8)', '—'));

    // ── Guess-Kante: Beleg + Ein-Klick-Bestaetigen (B4) ──────────────────────
    // Eine Vermutung traegt NICHTS von dem, was unten kommt (Ports beider Enden,
    // Traffic, Interface-Health) — nur Korrelation, Persistenz und die rohen
    // ifIndex-Paare. Deshalb eigener, frueher Zweig mit eigenem Abschluss.
    if (istGuess) {
        panel.appendChild(srcRow);
        section(panel, t('guess.sec'));
        const pct  = Math.round((Number(d._guessScore) || 0) * 100);
        const seen = Number(d._guessSeen) || 0;
        const runs = Number(d._guessRuns) || 0;
        row(panel, t('guess.correlation'), pct + '%');
        row(panel, t('guess.persistence'), seen + ' / ' + runs);
        if (d._guessPortA || d._guessPortB) {
            row(panel, t('guess.ports'),
                'ifIndex ' + (d._guessPortA || '?') + ' ↔ ' + (d._guessPortB || '?'));
        }
        // Der Knopf. Teal wie die Kante; er legt eine manuelle Verbindung an
        // (Handler aus render-tech.js) und schliesst danach das Panel.
        const btn = el('button',
            'margin-top:9px;width:100%;padding:6px 10px;border:1px solid #0d9488;border-radius:6px;'
            + 'background:rgba(13,148,136,0.10);color:#0f766e;font-size:11px;font-weight:600;'
            + 'cursor:pointer', t('guess.confirm'));
        btn.title = t('guess.confirm.tip');
        btn.addEventListener('click', function(ev) {
            ev.stopPropagation();
            if (_onGuessConfirm) {
                try { _onGuessConfirm(ed); } catch (e) {}
            }
            hideDetail(panel);
        });
        panel.appendChild(btn);
        hint(panel, t('guess.confirm.hint'));
        return;
    }

    // ── VPN-Overlay-Kante ─────────────────────────────────────────────────────
    // Ein tag-deklarierter Tunnel (nt:vpn), logisch — kein Kabel, kein Port, kein
    // Traffic. Die generischen Abschnitte unten (Belege/Ports/Traffic/Health)
    // passen alle nicht; sie laufen zudem auf die am Element gesetzten
    // reporters=[src,tgt]/confirmed=true auf und zeigten die Kante irrefuehrend
    // als beidseitig bestaetigtes Kabel ohne Ports. Deshalb eigener, frueher
    // Zweig mit eigenem Abschluss — wie Guess. Zeigt Zugehoerigkeit, den
    // gefalteten up/down/unknown-Status und — ehrlich wie die LLDP-Belege —
    // WELCHES Item die Faerbung treibt, mit letztem Wert und Alter.
    if (d.kind === 'vpn' || d._isVpnEdge) {
        srcRow.textContent = '';
        srcRow.appendChild(pill('VPN', '#9333ea', t('edge.src.vpn.tip')));
        const st = d.vpnStatus || 'unknown';
        const stCol = st === 'up' ? '#16a34a' : (st === 'down' ? '#dc2626' : '#9333ea');
        srcRow.appendChild(pill(t('edge.vpn.' + st), stCol, t('edge.vpn.status.tip')));
        panel.appendChild(srcRow);

        const readings = Array.isArray(d.vpnReadings) ? d.vpnReadings : [];
        if (readings.length) {
            section(panel, t('edge.vpn.sec'));
            const nowSec = Date.now() / 1000;
            readings.forEach(function(rd) {
                const node  = ed.cy().getElementById(String((rd && rd.host) || ''));
                const label = (node && node.length && node.data('label')) || String((rd && rd.host) || '');
                // Key (admin-definiert) und Wert (vom Geraet) ueber el()/textContent.
                const v = el('span', 'color:var(--nt-muted,#94a3b8);font-size:11px');
                v.appendChild(el('span', 'color:var(--nt-text,#0f172a)', String((rd && rd.key) || '')));
                if (rd && rd.value !== null && rd.value !== undefined && rd.value !== '') {
                    v.appendChild(document.createTextNode(' = '));
                    v.appendChild(el('b', 'color:var(--nt-text,#0f172a)', String(rd.value)));
                }
                const age = fmtEvidenceAge(nowSec, Number((rd && rd.clock) || 0));
                v.appendChild(document.createTextNode(' \u00B7 ' + (age || t('edge.evidence.age.unknown'))));
                row(panel, label, null, v);
            });
        } else {
            // Kein Status-Item am Tag (nt:vpn ohne /<key>): nur die Zugehoerigkeit,
            // ehrlich kein up/down. Hinweis, wie man es scharfschaltet.
            panel.appendChild(el('div',
                'font-size:11px;color:var(--nt-muted,#94a3b8);line-height:1.45', t('edge.vpn.nokey')));
        }
        return;
    }

    // Beidseitig bestaetigt oder nur von einer Seite gesehen. Das ist die
    // ehrlichste Auskunft, die diese Karte ueber eine Kante geben kann: bis
    // hierher sah jede Verbindung gleich sicher aus, obwohl die eine von
    // beiden Enden bestaetigt wird und die andere auf einer einzigen Meldung
    // beruht. Bei manuellen und Ghost-Kanten sagt das nichts — dort weggelassen.
    if (!istManuell && !istGhost && !istStale && Array.isArray(d.reporters) && d.reporters.length) {
        if (d.confirmed) {
            srcRow.appendChild(pill('\u2713 ' + t('edge.confirmed'), '#16a34a',
                t('edge.confirmed.tip')));
        } else {
            const wer = ed.cy().getElementById(String(d.reporters[0]));
            const name = (wer && wer.length && wer.data('label')) || '';
            srcRow.appendChild(pill('\u2192 ' + t('edge.onesided'), '#f59e0b',
                name ? t('edge.onesided.tip_named', { host: name }) : t('edge.onesided.tip')));
        }
    }
    // Sicherheit der Zuordnung. Die Farbe folgt derselben Logik wie ueberall
    // sonst im Modul: gruen heisst nicht "gut", sondern "belegt".
    if (!istManuell && !istGhost && !istStale && typeof d.confidence === 'number') {
        const c = d.confidence;
        const col = c >= 80 ? '#16a34a' : (c >= 50 ? '#f59e0b' : '#c2410c');
        const wie = d.matchKind ? t('edge.match.' + d.matchKind) : '';
        srcRow.appendChild(pill(c + '%', col,
            wie ? t('edge.confidence.tip', { how: wie }) : t('edge.confidence.tip_plain')));
    }
    panel.appendChild(srcRow);

    // ── Transit-Shadow ───────────────────────────────────────────────────────
    // Diese LLDP-Kante wurde durch eine transparente Bridge / einen
    // Fixed-Wireless-AP hindurch gemeldet: der Melder sieht den Nachbarn an
    // einem Port, an dem auch der echte AP (und weitere Geraete) haengen. Das
    // ist KEIN eigenes Kabel an diesem Port. Ehrlich benennen statt still
    // verstecken — der Abschnitt sagt den Port, die Stufe und (stark) die
    // wahrscheinliche echte Anbindung. Nur bei markierten Kanten.
    // Nur bei aktivem Toggle: der Abschnitt gehoert zur Transit-Shadow-Ebene,
    // und die ist opt-in. Aus bedeutet, die Karte zeichnet die Kante unveraendert
    // — dann widerspraeche ein "Transit-Shadow"-Abschnitt im Panel der Karte.
    // loadShadows() statt eines Flags am Element, damit refreshDetail() nach dem
    // Umschalten den Abschnitt ein-/ausblendet (so der Toolbar-Kommentar).
    if (!istManuell && !istGhost && !istStale && loadShadows()
            && (d._transitShadow === 'weak' || d._transitShadow === 'strong')) {
        section(panel, t('edge.shadow.sec'));
        const stark = d._transitShadow === 'strong';
        row(panel, t('edge.shadow.tier'), null,
            pill(t(stark ? 'edge.shadow.strong' : 'edge.shadow.weak'),
                 stark ? '#64748b' : '#94a3b8',
                 t('edge.shadow.tip')));
        if (d.shadowPort) {
            row(panel, t('edge.shadow.port'), String(d.shadowPort));
        }
        if (stark && d.shadowVia) {
            const via = ed.cy().getElementById(String(d.shadowVia));
            const vlab = (via && via.length && via.data('label')) || String(d.shadowVia);
            row(panel, t('edge.shadow.via'), null,
                el('span', 'color:var(--nt-text,#0f172a)', vlab));
        }
        hint(panel, t(stark ? 'edge.shadow.hint_strong' : 'edge.shadow.hint_weak'));
    }

    // ── Beleg ────────────────────────────────────────────────────────────────
    // Bis hierher stand im Panel, DASS eine Kante da ist — nicht, worauf sie
    // beruht und wie alt der Beleg ist. Beides ist schon im Graphen: reporters
    // sagt, welche Hosts den Nachbarn gemeldet haben, und jeder Knoten traegt
    // sein last_seen (max lastclock). Die Kante ist nur so frisch wie der
    // juengste Poll ihrer Melder — eine beidseitig bestaetigte Verbindung, deren
    // beide Enden seit einer Stunde still sind, ist eben KEINE frische Auskunft.
    // Pro Melder: sein Name, der Port, den er als sein Ende meldet, und das Alter.
    // Beim Trunk weggelassen — die Member haben ihre eigenen Panels.
    if (!istTrunk && Array.isArray(d.reporters) && d.reporters.length) {
        section(panel, t('edge.sec.evidence'));
        const nowSec = Date.now() / 1000;
        const sId = String((s && s.id()) || ''), tId = String((tg && tg.id()) || '');
        d.reporters.forEach(function(rid) {
            rid = String(rid);
            const node  = ed.cy().getElementById(rid);
            const label = (node && node.length && node.data('label')) || rid;
            // Der Port, den GENAU dieser Host als sein Kabelende meldet — nur
            // wenn er einer der beiden Endpunkte ist (bei Ghost/Member nicht
            // immer der Fall). Direkt aus d gelesen: pS/pT werden erst in der
            // Ports-Section darunter als const deklariert, und ein Zugriff von
            // hier oben liefe in die temporale Todeszone.
            let port = '';
            if (rid === sId) port = d.portSrc || ''; else if (rid === tId) port = d.portTgt || '';
            const ls  = (node && node.length && node.data('last_seen')) || 0;
            const age = fmtEvidenceAge(nowSec, ls);
            const v = el('span', 'color:var(--nt-muted,#94a3b8);font-size:11px');
            if (port) {
                v.appendChild(el('span', 'color:var(--nt-text,#0f172a)', t('edge.evidence.port', { p: port })));
                v.appendChild(document.createTextNode(' · '));
            }
            v.appendChild(document.createTextNode(age || t('edge.evidence.age.unknown')));
            row(panel, label, null, v);
        });
        // Worauf die Zuordnung beruht — als sichtbarer Satz, nicht nur im
        // Tooltip der Confidence-Pille. Dieselben Match-Texte wie dort.
        if (d.matchKind) {
            panel.appendChild(el('div',
                'font-size:10px;color:var(--nt-muted,#94a3b8);line-height:1.4;margin-top:3px',
                t('edge.evidence.basis', { how: t('edge.match.' + d.matchKind) })));
        }
    }

    // ── Ports ───────────────────────────────────────────────────────────────
    // A trunk has no port of its own — its members are listed below.
    const pS = d.portSrc || '', pT = d.portTgt || '';
    if (!istTrunk) section(panel, t('edge.sec.ports'));
    if (istTrunk) {
        // nothing here, see memberSection()
    } else if (pS || pT) {
        row(panel, sLbl, null, el('b', '', pS || '?'));
        portUptimeRow(panel, d.portSrcUptime);
        stpRow(panel, d.stpSrc);
        portSparkline(panel, s && s.id(), d.portSrcIdx);
        row(panel, tLbl, null, el('b', '', pT || '?'));
        portUptimeRow(panel, d.portTgtUptime);
        stpRow(panel, d.stpTgt);
        portSparkline(panel, tg && tg.id(), d.portTgtIdx);
    } else {
        panel.appendChild(el('div', 'font-size:11px;color:var(--nt-muted,#94a3b8)',
            (istManuell || istGhost || istStale) ? t('edge.ports.none_kind') : t('edge.ports.none')));
    }

    // Ring-/Loop-Status der Kante (Toggle "◯ Rings"): auf Kantenebene, nicht
    // pro Port — ein Zyklus betrifft die ganze Verbindung.
    ringRow(panel, d._ringStatus);

    // SPOF: diese Kante ist eine Bruecke (kein Alternativpfad). _spofIsolates =
    // wie viele Hosts bei Ausfall abgeschnitten wuerden. Nur gesetzt, wenn der
    // SPOF-Toggle an ist und applySpof die Kante markiert hat.
    if (d._spofIsolates) {
        panel.appendChild(el('div',
            'font-size:10px;color:#9a3412;background:rgba(234,88,12,0.10);border-radius:5px;'
            + 'padding:5px 7px;margin-top:5px;line-height:1.45',
            t('edge.spof', { n: d._spofIsolates })));
    }

    // Wurde der gemeldete Nachbar-Port auf ein echtes Interface aufgeloest?
    // Nur der normalisierte Fall wird benannt — er beruht auf einer Annahme
    // ueber Schreibweisen, und der Leser soll sie kennen. Ein exakter Treffer
    // braucht keine Erklaerung.
    if (d.portMatch === 'normalized') {
        panel.appendChild(el('div', 'font-size:10px;color:var(--nt-muted,#94a3b8);line-height:1.4;margin-top:3px',
            t('edge.port.normalized')));
    }

    // ── Traffic, mit der Herkunft der Zahl ──────────────────────────────────
    const tIn = d.trafficIn || 0, tOut = d.trafficOut || 0;
    const cap = d.capBps || 0;
    section(panel, t('edge.sec.traffic'));

    if (!tIn && !tOut && !cap) {
        panel.appendChild(el('div', 'font-size:11px;color:var(--nt-muted,#94a3b8)', t('edge.traffic.none')));
    } else {
        const live = el('div',
            'display:flex;gap:12px;font-size:12px;margin-bottom:5px;align-items:center');
        [['↓', '#06b6d4', tIn], ['↑', '#f97316', tOut]].forEach(function(pair) {
            const w = el('span');
            w.appendChild(el('span', 'color:' + pair[1], pair[0]));
            w.appendChild(document.createTextNode(' '));
            w.appendChild(el('b', '', fmt(pair[2])));
            live.appendChild(w);
        });
        // Glyph aus quality.js voranstellen, damit measured/estimated hier
        // dasselbe Zeichen tragen wie die Chips im Knoten-Panel und der Tabelle
        // (● gemessen / ◐ geschätzt) — eine Aussage, ein Symbol, überall.
        live.appendChild((istTrunk ? d.bundleMeasured : d.perLink)
            ? pill(qualiMeta(QUALITY.MEASURED).glyph + ' ' + t('edge.metric.perlink'),
                   '#16a34a', t('edge.metric.perlink.tip'))
            : pill(qualiMeta(QUALITY.ESTIMATED).glyph + ' ' + t('edge.metric.estimate'),
                   '#f59e0b', t('edge.metric.estimate.tip')));
        panel.appendChild(live);

        if (cap > 0) {
            const pct = utilizationPct(d);
            const v = el('span');
            v.appendChild(el('b', 'color:' + utilizationColor(pct), pct.toFixed(1) + '%'));
            v.appendChild(document.createTextNode(' '));
            v.appendChild(el('span', 'color:var(--nt-muted,#94a3b8)', t('edge.of', { cap: fmt(cap) })));
            row(panel, t('edge.util'), null, v);
        } else {
            row(panel, t('edge.util'), null, el('span', 'color:var(--nt-muted,#94a3b8)', t('edge.cap.unknown')));
        }

        // Ports gemeldet, aber keine Metrik zugeordnet — genau der Fall, den
        // der Vorbehalt im Kopf beschreibt. Ohne diesen Hinweis sieht die
        // Schaetzung aus wie eine Messung am Port.
        if (!d.perLink && (pS || pT)) hint(panel, t('edge.metric.why_estimate'));
    }

    if ((d.bundleSize || 0) > 1) memberSection(panel, ed, s, istTrunk);

    // ── Interface-Zustand ───────────────────────────────────────────────────
    //
    // ZWEI EBENEN, und sie auseinanderzuhalten ist der Punkt. Die erste
    // Fassung dieses Panels zeigte ifaceErr/ifaceDrop unter der Ueberschrift
    // "Interface health", als beschrieben sie DIESEN Link. Sie tun es nicht:
    // es ist ein Host-Aggregat ueber ALLE Interfaces beider Endpunkte, gebaut
    // fuer die Kantenfaerbung. Ein Switch mit einem einzigen defekten Uplink
    // trug damit an jeder seiner Kanten dieselbe Fehlerrate — dieselbe Sorte
    // Halbwahrheit wie die geschaetzte Traffic-Zahl darueber.
    //
    // portErr/portDrop sind die Werte am tatsaechlichen Port. Liegen sie vor,
    // stehen sie oben und das Aggregat darunter, ausdruecklich als
    // "hostweit" beschriftet.
    const down  = d.ifaceDown || 0;
    const ratio = d.ifaceDownRatio || 0;
    const errs  = d.ifaceErr || 0;
    const drops = d.ifaceDrop || 0;
    const pErr  = (d.portErr  === null || d.portErr  === undefined) ? null : d.portErr;
    const pDrop = (d.portDrop === null || d.portDrop === undefined) ? null : d.portDrop;

    // Link Quality Score — ein Güte-Wert (0–100) aus Errors/Drops/Auslastung/
    // Down/Flap. Nur bei gemessenen Daten (null bei Ghost/ohne Metrik).
    const lq = linkQualityScore(d);
    if (lq) {
        section(panel, t('edge.sec.quality'));
        const qv = el('span');
        qv.appendChild(el('b', 'color:' + lq.color + ';font-size:14px', String(lq.score)));
        qv.appendChild(el('span', 'color:var(--nt-muted,#94a3b8)', ' / 100'));
        row(panel, t('edge.quality'), null, qv);
        if (lq.parts.length) {
            const names = lq.parts.slice(0, 3).map(function(p) { return t('edge.quality.' + p.key); });
            panel.appendChild(el('div',
                'font-size:10px;color:var(--nt-muted,#94a3b8);line-height:1.4;margin-top:2px',
                names.join(' · ')));
        }
    }

    if (pErr !== null || pDrop !== null) {
        section(panel, t('edge.sec.port_health'));
        [[t('edge.errors'), pErr, ERR_THRESHOLD], [t('edge.discards'), pDrop, DROP_THRESHOLD]]
            .forEach(function(m) {
                if (m[1] === null) return;
                const v = el('span');
                v.appendChild(el('b', 'color:' + (m[1] > m[2] ? '#c2410c' : '#475569'), m[1].toFixed(2)));
                v.appendChild(document.createTextNode(' '));
                v.appendChild(el('span', 'color:var(--nt-muted,#94a3b8)', t('edge.threshold', { n: m[2] })));
                row(panel, m[0], null, v);
            });
    }

    if (down || errs || drops) {
        section(panel, t('edge.sec.health'));
        // Ohne diese Zeile liest sich das Aggregat wie eine Aussage ueber den
        // Link. Sie steht bewusst VOR den Zahlen.
        panel.appendChild(el('div',
            'font-size:10px;color:var(--nt-muted,#94a3b8);line-height:1.4;margin-bottom:4px',
            t('edge.health.hostwide')));
        if (down) {
            const v = el('span');
            v.appendChild(el('b', '', String(down)));
            v.appendChild(document.createTextNode(' '));
            v.appendChild(el('span', 'color:var(--nt-muted,#94a3b8)', '(' + Math.round(ratio * 100) + '%)'));
            row(panel, t('edge.down'), null, v);
        }
        [[t('edge.errors'), errs, ERR_THRESHOLD], [t('edge.discards'), drops, DROP_THRESHOLD]]
            .forEach(function(m) {
                if (!m[1]) return;
                const v = el('span');
                v.appendChild(el('b', 'color:' + (m[1] > m[2] ? '#c2410c' : '#475569'), m[1].toFixed(2)));
                v.appendChild(document.createTextNode(' '));
                v.appendChild(el('span', 'color:var(--nt-muted,#94a3b8)', t('edge.threshold', { n: m[2] })));
                row(panel, m[0], null, v);
            });
    }
}

/**
 * The members of a parallel-link bundle (LAG, several cables), one row each:
 * ports, traffic, utilisation, and whether it is still reported. A click on
 * a row opens that member's own panel — the place for its full details.
 *
 * Ports are shown in the orientation of the panel's title (lead source
 * first): a member reported from the other end has source and target
 * swapped, and its ports would otherwise appear the wrong way round.
 */
function memberSection(panel, ed, s, istTrunk) {
    const members = bundleMembers(ed).toArray().sort(function(a, b) {
        return (a.data('bundleIdx') || 0) - (b.data('bundleIdx') || 0);
    });
    // Dieselbe Regel wie im Buendel-Label, sonst sagt die Linie "(1 down)"
    // und die Liste darunter zaehlt null: ein Member ist auch dann tot, wenn
    // er noch gemeldet wird, sein Port aber unten ist.
    const down = members.filter(function(m) { return memberDown(m.data()); }).length;
    section(panel, t('parlinks.sec', { n: members.length })
        + (down ? ' \u00B7 ' + t('parlinks.down', { n: down }) : ''));

    members.forEach(function(m) {
        const md = m.data();
        const same = s && m.source().id() === s.id();
        const pa = (same ? md.portSrc : md.portTgt) || '?';
        const pb = (same ? md.portTgt : md.portSrc) || '?';
        // Two lines: ports get the full width (they are the identification),
        // the figures go underneath.
        const r = el('div',
            'font-size:11px;padding:3px 5px;margin:0 -5px 1px;border-radius:4px;cursor:pointer'
            + (!istTrunk && m.id() === ed.id() ? ';background:var(--nt-line-soft,#f1f5f9)' : ''));
        const top = el('div', 'display:flex;gap:6px;align-items:baseline');
        const ports = el('span', 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap');
        ports.appendChild(el('b', '', pa));
        ports.appendChild(el('span', 'color:var(--nt-muted,#94a3b8);margin:0 4px', '\u2194'));
        ports.appendChild(el('b', '', pb));
        top.appendChild(ports);
        r.appendChild(top);

        if (md._isStaleEdge) {
            const l2 = el('div', 'margin-top:1px');
            l2.appendChild(pill(t('edge.src.stale'), '#c2410c', t('edge.src.stale.tip')));
            r.appendChild(l2);
        } else {
            const pct = utilizationPct(md);
            if (pct !== null) {
                top.appendChild(el('b', 'color:' + utilizationColor(pct), pct.toFixed(0) + '%'));
            }
            r.appendChild(el('div', 'font-size:10px;color:var(--nt-muted,#94a3b8)',
                '\u2193 ' + fmt(md.trafficIn || 0) + '   \u2191 ' + fmt(md.trafficOut || 0)
                + (md.capBps ? '   \u00B7 ' + fmt(md.capBps) : '')));
        }
        r.title = t('parlinks.row.tip');
        r.addEventListener('click', function(e) {
            e.stopPropagation();
            showEdgeDetail(panel, m, true);
        });
        panel.appendChild(r);
    });
}
