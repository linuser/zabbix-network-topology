// detail-panel.js — Detail-Panel rechts unten, das nach Klick auf einen Host
// dessen vollständige Werte und verbundene Peers anzeigt.
//
// Wird vom Tap-Handler im Render-Modul mit der Cytoscape-Node-Data gefüttert.
// Schließbar über das X oben rechts; setzt dabei alle Node-Opacities zurück
// (war zuvor durch Pfad-Highlight gedimmt).
//
// AUS ZEICHENKETTEN WURDEN ELEMENTE
// ---------------------------------
// Bis 5.4.2 baute dieses Panel seinen Inhalt als eine große HTML-Zeichenkette
// und wies sie innerHTML zu. Das war nicht falsch — jede eingesetzte Angabe
// lief durch esc() —, aber es war nur so lange richtig, wie jemand daran
// dachte. Und was hier eingesetzt wird, ist genau das, wovor die Projektregel
// warnt: Hostnamen, Notizen, IPs und vor allem LLDP/CDP-Namen und
// -Beschreibungen von FREMDEN Geräten, die niemand kontrolliert.
//
// Jetzt entsteht alles als Elemente, Text geht über textContent. Eine
// vergessene Maskierung kann es damit nicht mehr geben: Text ist Text, auch
// wenn er wie Markup aussieht. Dafür steht der Eintrag dieser Datei nicht
// mehr in eslint-suppressions.json.
//
// Die Stilangaben sind dabei ZEICHENWEISE dieselben geblieben und nur von
// der Zeichenkette an style.cssText gewandert. Das war Absicht: ein Umbau
// ohne Netz soll wenigstens nichts am Aussehen ändern, und so bleibt die
// Verschachtelung Zeile für Zeile vergleichbar.
//
// Die Ereignisse hängen jetzt direkt an den Knöpfen. Vorher wurden sie nach
// dem Zuweisen über document.getElementById('nt-detail-close') und
// querySelectorAll('button[data-act]') wieder eingesammelt — ein Umweg, den
// es nur gab, weil die Knöpfe zwischendurch Text waren.

import { el, esc, fmt, fmtItemValue, hostEditUrl, isDark } from './utils.js';
import { nticon } from './nt-icons.js';
import { fetchJson } from './http.js';
import { buildFaceplateSvg } from './faceplate-svg.js';
import { SEV_COL, SEV_LBL, statusLabel, statusColor } from './severity.js';
import { meta as qualiMeta, QUALITY } from './quality.js';
import { herstellerVon } from './oui.js';
import { businessplanGlyph } from './icons.js';
import { setServiceFocus, isServiceFocusActive, clearFocus } from './focus-mode.js';
import { fetchServiceStatus, serviceStatusChip } from './service-status.js';
import { t } from './i18n.js';

// Mapping von Backend-Type-String zu deutschem Label + Emoji-Icon.
// Die Strings hier müssen mit deviceType() in NetworkTopologyData.php
// und mit $allowed_icons (Whitelist für nt:icon) konsistent sein.
const TYPE_INFO = {
    firewall:   { lbl: 'Firewall',     ti: 'shield',          col: '#dc2626' },
    router:     { lbl: 'Router',       ti: 'router',          col: '#7c3aed' },
    switch:     { lbl: 'Switch',       ti: 'network',         col: '#2563eb' },
    wireless:   { lbl: 'Wireless AP',  ti: 'wifi',            col: '#0891b2' },
    server:     { lbl: 'Server',       ti: 'server',          col: '#475569' },
    storage:    { lbl: 'Storage',      ti: 'database',        col: '#0e7490' },
    hypervisor: { lbl: 'Hypervisor',   ti: 'stack-2',         col: '#7c2d12' },
    camera:     { lbl: t('detail.type.camera'),  ti: 'camera',         col: '#71717a' },
    printer:    { lbl: t('detail.type.printer'), ti: 'printer',        col: '#52525b' },
    client:     { lbl: t('detail.type.client'),  ti: 'device-desktop', col: '#0ea5e9' },
    ups:        { lbl: t('detail.type.ups'),     ti: 'battery',        col: '#16a34a' },
    homeauto:   { lbl: 'Smart Home',   ti: 'home',            col: '#ea580c' },
    mailserver: { lbl: 'Mail-Server',  ti: 'mail',            col: '#7c3aed' },
    webserver:  { lbl: 'Web-Server',   ti: 'world-www',       col: '#0d9488' },
    container:  { lbl: 'Container',    ti: 'box',             col: '#0369a1' },
    monitoring: { lbl: 'Monitoring',   ti: 'chart-bar',       col: '#9333ea' },
    linux:      { lbl: 'Linux Server', ti: 'terminal-2',      col: '#0f172a' },
    windows:    { lbl: 'Windows',      ti: 'brand-windows',   col: '#1d4ed8' },
    macos:      { lbl: 'macOS',        ti: 'brand-apple',     col: '#52525b' },
    internet:   { lbl: 'Internet',     ti: 'world',           col: '#3b82f6' },
};

function typeInfo(type) {
    return TYPE_INFO[type] || { lbl: t('detail.type.unknown'), ti: 'help-circle', col: '#94a3b8' };  // ❓
}

// lesbareHue — eine Typ-Farbe (TYPE_INFO.col) so zurueckgeben, dass sie als TEXT
// lesbar bleibt. Die Werte sind fuer HELLEN Grund getont; dunkle Huetöne wie
// linux #0f172a, hypervisor #7c2d12 oder printer #52525b verschwinden auf einem
// dunklen Panel (das Detail-Panel haengt als .nt-float am body — CLAUDE.md:
// feste Farben loesen dort nicht ueber Token auf). Das Icon ist darum laengst
// var(--nt-text); fuer das farbige Typ-Label/die Typ-Pille, die die Hue tragen
// SOLLEN, heben wir auf dunklem Theme nur die Helligkeit auf eine Schwelle an
// (Richtung Weiss, Hue bleibt). Luminanz ist linear in R/G/B, darum ist der
// Misch-Anteil t = (Ziel - L) / (1 - L). Hell-Theme + schon helle Hues: identisch.
function lesbareHue(hex) {
    if (!isDark()) return hex;
    const m = /^#?([0-9a-fA-F]{6})$/.exec(hex);
    if (!m) return hex;
    const n = parseInt(m[1], 16);
    let r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
    const L = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const ZIEL = 0.62;            // genug Kontrast auf --nt-surface (dunkel)
    if (L >= ZIEL) return hex;
    const t = (ZIEL - L) / (1 - L);
    r = Math.round(r + (255 - r) * t);
    g = Math.round(g + (255 - g) * t);
    b = Math.round(b + (255 - b) * t);
    return '#' + (0x1000000 | (r << 16) | (g << 8) | b).toString(16).slice(1);
}

/** Mehrere Kinder auf einmal anhaengen; null und '' werden uebersprungen. */
function fuege(eltern) {
    for (let i = 1; i < arguments.length; i++) {
        const k = arguments[i];
        if (k) eltern.appendChild(k);
    }
    return eltern;
}

/** Textknoten — kuerzer als document.createTextNode an zwanzig Stellen. */
function tx(s) {
    return document.createTextNode(String(s));
}

/**
 * Kleiner Güte-Chip (Glyph + Wort), Farbe aus quality.meta (Theme-Token).
 * Für einen fehlenden Messwert statt eines nackten "—": ein Strich liest sich
 * wie ein gesunder Nullwert, der Chip sagt "nicht erfasst" ausdrücklich.
 */
function qualiChip(state) {
    const m = qualiMeta(state);
    const c = el('span', 'display:inline-flex;align-items:center;gap:3px;'
        + 'font-size:10px;font-weight:600;color:' + m.cssVar + ';'
        + 'padding:1px 6px;border-radius:8px;background:rgba(148,163,184,0.14)');
    fuege(c, tx(m.glyph + ' ' + t(m.key)));
    return c;
}

// Merkt sich den offenen Knoten, damit ein Layer-Toggle (SPOF/Resilience) ein
// BEREITS offenes Panel neu rendern kann. Ohne das zeigt das Panel die Badges
// des alten Standes: Toggle an bei offenem Panel -> kein Resilience-/SPOF-Badge,
// bis man schliesst und neu oeffnet. Zweimal mit Screenshot gemeldet.
let _openDetail = null;   // { panel, id, cy } oder null

/** Rendert das offene Detail-Panel mit frischen node.data() neu (z.B. nachdem
 *  ein Toggle _resilTier/_spofIsolates an den Knoten geschrieben hat). No-op,
 *  wenn kein Panel offen ist oder der Knoten verschwand. */
export function refreshDetail() {
    if (!_openDetail) return;
    const o = _openDetail;
    if (!o.panel || o.panel.style.display === 'none') return;
    if (!o.cy || typeof o.cy.getElementById !== 'function') return;
    const n = o.cy.getElementById(o.id);
    if (n && n.length) showDetail(o.panel, n.data(), o.cy);
}

// Close the panel — and let the color guide return to its place. Every site
// that hides the panel goes through here (close X, background click in
// render-tech).
export function hideDetail(panel) {
    if (panel) panel.style.display = 'none';
    const root = document.getElementById('nt-root');
    if (root) root.classList.remove('nt-detail-open');
    _openDetail = null;
}

export function showDetail(panel, d, cy) {
    // Offenen Knoten merken (nur bei echter cy-Instanz mit id) — fuer refreshDetail.
    if (cy && typeof cy.getElementById === 'function' && d && d.id != null) {
        _openDetail = { panel: panel, id: d.id, cy: cy };
    }
    const sc = statusColor(d);
    // GEISTER SIND KEINE HOSTS. Bis hierher wurden sie wie welche behandelt:
    // eine gruene Pille "Normal" fuer ein Geraet, das gar nicht ueberwacht
    // wird, daneben leere Felder fuer CPU, Speicher und Ping. Beides ist eine
    // Aussage, die niemand gemacht hat. Die Karte selbst haelt sich laengst
    // daran (kein Severity-Ring am Geisterknoten), nur dieses Panel nicht.
    // Gemeldet mit Screenshot.
    const istGeist = !!d._isGhost;

    const ti = typeInfo(d.type);
    /** Das Sternchen hinter dem Typ, wenn das Icon von Hand gesetzt wurde. */
    const sternchen = function() {
        if (!d.icon_override) return null;
        const s = el('span', 'color:#f59e0b;font-weight:700', ' *');
        s.setAttribute('title', t('detail.custom_icon_tip'));
        return s;
    };

    // Interface-Zeile mit Proxy-Info anreichern: nach dem Iftype steht in
    // grau "via <Proxy>" oder "via grp:<Group>" — hilft beim Debuggen wenn
    // Daten fehlen weil ein Proxy down ist.
    const proxyTxt = (function() {
        const pn = d.proxy_name || '', pg = d.proxy_group_name || '';
        if (pn && pg) return ' via ' + pn + ' [grp:' + pg + ']';
        if (pn)       return ' via ' + pn;
        if (pg)       return ' via grp:' + pg;
        return '';
    })();
    // Blinder Fleck (Proxy-Perspektive): ist die Mess-Richtung offline, sieht
    // die Zentrale diesen Host nicht — lokal evtl. gesund. Rot kennzeichnen.
    const vantageBlind = (d.proxy_online === false) || (d.proxy_group_online === false);
    const ifaceCell = function() {
        const s = el('span');
        s.appendChild(tx(d.iftype || '—'));
        if (proxyTxt) {
            s.appendChild(el('span', 'color:var(--nt-muted);font-size:11px', proxyTxt));
        }
        if (vantageBlind) {
            s.appendChild(el('span', 'color:var(--nt-crit-text);font-size:11px;margin-left:6px',
                ' · ' + t('pv.blind.detail')));
        }
        return s;
    };

    // Offline-Detection: wenn Host laut Zabbix unavailable ist, kennzeichnen
    // wir alle Metriken als STALE (letzter Wert vor Disconnect). Sonst sieht
    // ein toter Host mit eingefrorenem CPU 96% wie ein heisser Host aus.
    const isOff = !!d.unavailable;
    // Stale-Detection: Host scheint zwar online (unavailable=false) aber
    // letzter Item-Update liegt > 5min zurueck. Kann passieren wenn der
    // Agent zwar antwortet aber Items disabled / not-supported sind, oder
    // wenn ein Polling-Pause aktiv ist. Schwellwert: 5min
    // (300s) — typisch fuer Live-Metriken die alle 30-60s aktualisiert werden.
    const STALE_S = 300;
    const nowSec = Math.floor(Date.now() / 1000);
    const ageSec = (d.last_seen && d.last_seen > 0) ? (nowSec - d.last_seen) : 0;
    const isStale = !isOff && d.last_seen > 0 && ageSec > STALE_S;
    const offColor = '#9ca3af';   // grey-500
    const staleStyle = (isOff || isStale)
        ? 'opacity:0.55;text-decoration:line-through;' + 'text-decoration-style:wavy;'
        : '';
    /** Metrikwert durchstreichen und "(stale)" dahinter, wenn er alt ist. */
    const fmtMetric = function(innen) {
        if (!(isOff || isStale)) return innen;
        const wrap = el('span');
        fuege(wrap, fuege(el('span', staleStyle), innen),
                    el('span', 'color:' + offColor + ';font-size:10px', ' (stale)'));
        return wrap;
    };

    // Card-Sections: Detail-Panel als sequenz von kleinen Sections statt
    // einer flachen Rows-Tabelle. Macht den Inhalt strukturierter und gibt
    // Raum fuer logische Hierarchie (Status oben, Identitaet, Metriken,
    // Custom Items, Peers).
    //
    // Section-Helper: kleines Uppercase-Header-Label + duenne Trennlinie,
    // standardisiertes Format quer durch alle Sections.
    const section = function(label) {
        return el('div', 'margin-top:10px;padding-top:6px;'
            + 'border-top:1px solid var(--nt-line-soft);'
            + 'font-size:10px;color:var(--nt-muted);font-weight:700;'
            + 'text-transform:uppercase;letter-spacing:0.06em;'
            + 'margin-bottom:6px', label);
    };

    /** Die farbige Pille mit einem Punkt davor — Status wie Severity. */
    const pille = function(stil, punktStil, text) {
        const p = el('span', 'display:inline-flex;align-items:center;gap:4px;'
            + 'padding:3px 10px;border-radius:11px;' + stil
            + 'font-size:12px;font-weight:700');
        fuege(p, el('span', 'width:8px;height:8px;border-radius:50%;' + punktStil
            + 'display:inline-block'), tx(text));
        return p;
    };

    // Status-Pille (gross + prominent) — Offline > Stale > Severity Hierarchie
    const statusPill = istGeist
        ? pille('background:rgba(148,163,184,0.16);color:var(--nt-muted);',
                'border:2px dashed currentColor;', t('detail.ghost.status'))
        : isOff
        ? pille('background:rgba(229,55,66,0.13);color:#e53742;',
                'background:#e53742;', 'OFFLINE')
        : isStale
        ? pille('background:rgba(245,158,11,0.13);color:var(--nt-warn-text);',
                'background:#f59e0b;', 'STALE')
        : pille('background:' + sc + '22;color:' + sc + ';',
                'background:' + sc + ';', statusLabel(d));

    // Status-Badges (Pinned, Wartung, Acked, Note) als kleine Chips daneben
    const chip = function(stil, text, titel) {
        const c = el('span', stil + 'font-size:10px;font-weight:600;'
            + 'padding:2px 7px;border-radius:9px', text);
        if (titel) c.setAttribute('title', titel);
        return c;
    };
    const badges = [];
    if (d.pinned) {
        badges.push(chip('background:rgba(59,130,246,0.13);color:#3b82f6;',
            '\u{1F4CC} ' + t('detail.badge.pinned')));
    }
    if (d.maintenance) {
        badges.push(chip('background:rgba(245,158,11,0.13);color:var(--nt-warn-text);',
            '\u{1F527} ' + t('detail.badge.maintenance')));
    }
    // STP instabil: Spanning-Tree konvergiert staendig neu (Loop-Fruehwarnung).
    if (d._stpChurn) {
        badges.push(chip('background:rgba(217,119,6,0.14);color:var(--nt-warn-text);',
            '⚠ ' + t('detail.badge.stpchurn')
            + (d._stpChurnRate != null ? ' (' + d._stpChurnRate + '/s)' : '')));
    }
    // Broadcast-Storm: aktiver Loop JETZT (lautester Port flutet).
    if (d._bcastStorm) {
        badges.push(chip('background:rgba(220,38,38,0.14);color:var(--nt-crit-text);',
            '⚠ ' + t('detail.badge.bcaststorm')
            + (d._bcastRate != null ? ' (' + d._bcastRate + ' pkt/s)' : '')));
    }
    // MAC-Flapping: MACs wechseln den Port (Loop).
    if (d._macFlap) {
        badges.push(chip('background:rgba(220,38,38,0.14);color:var(--nt-crit-text);',
            '⚠ ' + t('detail.badge.macflap')
            + (d._macFlapN != null ? ' (' + d._macFlapN + ')' : '')));
    }
    // STP blockt: ein Port ist per Spanning-Tree geblockt. Meist normale
    // Redundanz (RSTP sperrt einen Ring-Zweig) — aber der einzige Hinweis auf
    // einen per STP gefangenen Selbst-Loop (Kabel auf denselben Switch), der
    // KEINE Kante bildet und sich sonst nirgends zeigt. Neutral cyan: STP wirkt.
    if (d._stpBlock) {
        badges.push(chip('background:rgba(8,145,178,0.15);color:var(--nt-text-2,#0e7490);',
            '⊘ ' + t('detail.badge.stpblock')));
    }
    // SPOF: Articulation Point — Ausfall zerteilt das Netz, _spofIsolates Hosts
    // verlieren ihren Pfad zum Rest. Nur gesetzt, wenn der SPOF-Toggle an ist.
    // Orange (Warnung "kein Backup"), nicht rot (kein aktiver Fehler).
    if (d._spofIsolates) {
        badges.push(chip('background:rgba(234,88,12,0.14);color:#9a3412;',
            '⚠ ' + t('detail.badge.spof', { n: d._spofIsolates })));
    }
    // Resilience-Ampel (Toggle "Resilience"): gruen/amber/rot je Tier, mit dem
    // Grund. Stack als Zusatz (schuetzt gegen Member-, nicht Uplink-Ausfall).
    if (d._resilTier) {
        const w = d._resilWhy || {};
        let rbg, rtxt;
        if (d._resilTier === 'choke') {
            rbg = 'background:rgba(220,38,38,0.14);color:var(--nt-crit-text);';
            rtxt = '⚠ ' + t('detail.badge.resil.choke', { n: w.isolate || 0 });
        } else if (d._resilTier === 'good') {
            rbg = 'background:rgba(22,163,74,0.14);color:var(--nt-ok-text);';
            rtxt = '● ' + t('detail.badge.resil.good');
        } else {
            rbg = 'background:rgba(217,119,6,0.14);color:var(--nt-warn-text);';
            rtxt = '◐ ' + t('detail.badge.resil.single');
        }
        if ((w.stack || 0) >= 2) rtxt += ' · ' + t('detail.resil.stack', { n: w.stack });
        badges.push(chip(rbg, rtxt));
    }
    // Hardware-Gesundheit (NT Hardware Health by SNMP): eigener Kanal, NICHT in
    // die Problem-Severity eingespeist. Nur warn(1)/crit(2) — ok braucht kein
    // Badge, unknown(-1) behauptet nichts (Geist-Linie). Der schlechteste Sensor
    // steht dran; die ganze Sensorliste kommt unten in der Hardware-Sektion.
    if (d.hw && (d.hw.state === 1 || d.hw.state === 2)) {
        const hwWorst = Array.isArray(d.hw.sensors)
            ? d.hw.sensors.find(function (s) { return s.state === d.hw.state; })
            : null;
        const hwName = hwWorst ? hwWorst.name : '';
        if (d.hw.state === 2) {
            badges.push(chip('background:rgba(220,38,38,0.14);color:var(--nt-crit-text);',
                '⚠ ' + t('detail.badge.hw.crit') + (hwName ? ' · ' + hwName : '')));
        } else {
            badges.push(chip('background:rgba(217,119,6,0.14);color:var(--nt-warn-text);',
                '⚠ ' + t('detail.badge.hw.warn') + (hwName ? ' · ' + hwName : '')));
        }
    }
    // Root-Bridge (STP, CIST/VLAN 1): dieser Switch IST die Wurzel -> Krone.
    // Lila wie der Karten-Marker. Sonst, wenn die Wurzel bekannt ist, ein
    // dezenter Hinweis, WO sie liegt (MAC + Pfadkosten im Tooltip).
    if (d._stpRoot) {
        const rtip = (d._stpRootPrio != null)
            ? t('detail.stproot.tip_prio', { prio: d._stpRootPrio })
            : t('detail.stproot.tip');
        badges.push(chip('background:rgba(168,85,247,0.14);color:' + (isDark() ? '#c084fc' : '#7e22ce') + ';',
            '\u{1F451} ' + t('detail.badge.stproot'), rtip));
    } else if (d._stpRootMac) {
        badges.push(chip('background:rgba(168,85,247,0.10);color:' + (isDark() ? '#c084fc' : '#7e22ce') + ';',
            '⇡ ' + t('detail.badge.stprootat'),
            t('detail.stprootat.tip', { mac: d._stpRootMac, cost: (d._stpRootCost != null ? d._stpRootCost : '—') })));
    }
    // SLA-relevant: ein aktives Problem dieses Hosts haengt an einem
    // Zabbix-Service (zahlt auf eine SLA-Zusage ein). Eigene Farbe (Magenta) und
    // der businessplan-Glyph — dieselbe Aussage wie die KPI-Pille, hier mit dem
    // betroffenen Service-Namen, der oben keinen Platz hat.
    if (d.sla_relevant && Array.isArray(d.sla_services) && d.sla_services.length) {
        const slaCol = isDark() ? '#f472b6' : '#be185d';
        const svcs = d.sla_services;
        const first = (svcs[0] && svcs[0].service) ? String(svcs[0].service) : '';
        const slo = (svcs[0] && svcs[0].slo != null) ? svcs[0].slo : null;
        // Text: Service-Name (+ ggf. "+N" fuer weitere) und das SLA-Ziel, wenn
        // bekannt. Namen koennen von ueberall kommen → textContent, kein Markup.
        let txt = first + (svcs.length > 1 ? ' (+' + (svcs.length - 1) + ')' : '');
        if (slo != null) txt += ' · ' + slo + '%';
        const b = el('span', 'background:rgba(190,24,93,0.12);color:' + slaCol + ';'
            + 'font-size:10px;font-weight:600;padding:2px 7px;border-radius:9px;'
            + 'display:inline-flex;align-items:center;gap:4px');
        b.appendChild(businessplanGlyph(slaCol, 12));
        b.appendChild(document.createTextNode(t('detail.badge.sla') + ': ' + txt));
        b.setAttribute('title', t('detail.badge.sla.tip'));
        badges.push(b);
    }
    if (d.acknowledged) {
        badges.push(chip('background:rgba(34,197,94,0.13);color:var(--nt-ok-text);',
            '✔ Acked'));
    }
    if (d.note) {
        badges.push(chip('background:rgba(245,158,11,0.13);color:var(--nt-warn-text);',
            '\u{1F3F7} ' + t('detail.badge.note'), d.note));
    }

    // Identitaets-Section (Host, Type, IP, Interface) — kompakte Key-Value-Liste
    //
    // v nimmt Text ODER einen Knoten. Text geht ueber textContent und kann
    // damit kein Markup mehr sein — genau darum ging der Umbau.
    const idRow = function(k, v) {
        // gap statt allein min-width: ein Key, der breiter als 72px ist
        // (lange Sensornamen wie "board-temperature1"), frisst sonst die
        // Mindestbreite auf und der Wert klebt direkt am Namen.
        const row = el('div', 'display:flex;gap:8px;font-size:12px;line-height:1.4;'
            + 'padding:1px 0');
        const wert = el('span', 'color:var(--nt-text-2);font-weight:500;'
            + 'overflow:hidden;text-overflow:ellipsis');
        if (typeof v === 'string') wert.textContent = v; else fuege(wert, v);
        fuege(row, el('span', 'color:var(--nt-sub);min-width:72px;flex-shrink:0', k), wert);
        return row;
    };
    /** Die Typ-Zelle: fettes Icon + Label in der Typfarbe. */
    const typZelle = function(mitStern) {
        const s = el('span');
        const bEl = el('b', 'color:' + lesbareHue(ti.col));
        // Icon theme-sicher (var(--nt-text)); das Label traegt die Typ-Farbe,
        // auf Dunkel aufgehellt (lesbareHue), sonst unlesbar bei dunklen Huetönen.
        bEl.innerHTML = '<span style="color:var(--nt-text)">' + nticon(ti.ti)
            + '</span> ' + esc(ti.lbl);
        fuege(s, bEl, mitStern ? sternchen() : null);
        return s;
    };

    const identitaet = [];
    identitaet.push(idRow('Host', d.host || d.label));
    identitaet.push(idRow('Type', typZelle(!istGeist)));
    if (istGeist) {
        identitaet.push(idRow(t('detail.ghost.seen_via'),
            (d._ghostSrc || []).join(', ').toUpperCase() || '—'));
        identitaet.push(idRow(t('detail.ghost.seen_by'),
            (d._ghostSeenBy || []).join(', ') || '—'));
        // OSPF-Fernende (§71 Inkrement 3): ein L3-Nachbar ohne Host. Statt MAC/
        // Hersteller sind die Router-ID und die OSPF-faehige IP das, was das
        // Geraet selbst nennt — genau wie bei LLDP die Management-IP.
        if (d._isOspfGhost) {
            if (d._ghostRtrId) {
                identitaet.push(idRow(t('detail.ghost.ospf_rtrid'), d._ghostRtrId));
            }
            if (d._ghostOspfIp) {
                identitaet.push(idRow(t('detail.ghost.ospf_ip'), d._ghostOspfIp));
            }
        }
        // BGP-Fernende (§71): das fremde AS ist die wichtigste Angabe, dann die
        // BGP-Router-ID und die Peer-IP.
        if (d._isBgpGhost) {
            if (d._ghostAsn) {
                identitaet.push(idRow(t('detail.ghost.bgp_asn'), 'AS' + d._ghostAsn));
            }
            if (d._ghostRtrId) {
                identitaet.push(idRow(t('detail.ghost.bgp_rtrid'), d._ghostRtrId));
            }
            if (d._ghostBgpIp) {
                identitaet.push(idRow(t('detail.ghost.bgp_ip'), d._ghostBgpIp));
            }
        }
        // Die Management-IP, die der Nachbar selbst ausstrahlt (lldpRemManAddr).
        // Bei einem Geist die handfesteste Angabe — damit laesst er sich
        // anpingen oder zum Host machen. Steht deshalb weit oben.
        if (d._ghostMgmtIp) {
            identitaet.push(idRow(t('detail.ghost.mgmt'), d._ghostMgmtIp));
        }
        if (d._ghostChassis) {
            identitaet.push(idRow('MAC', d._ghostChassis));
            // HERSTELLER AUS DER MAC — ohne eine einzige neue Abfrage: die
            // Chassis-ID liegt ohnehin an jedem Geist, und ihre ersten drei
            // Bytes sind die Hersteller-Kennung. Aus "unbekanntes Geraet an
            // sw-og-2, Port 8" wird damit oft schon "Ubiquiti-Geraet an
            // sw-og-2, Port 8".
            //
            // Die Zeile entsteht SOFORT und fuellt sich nach: die Tabelle wird
            // beim ersten Mal nachgeladen (sie liegt bewusst nicht im Bundle),
            // und ein Panel, das darauf wartet, fuehlt sich kaputt an.
            const hz = idRow(t('detail.ghost.vendor'), '…');
            identitaet.push(hz);
            const ziel = hz.lastChild;
            herstellerVon(d._ghostChassis).then(function(r) {
                if (!ziel) return;
                // JEDER ZUSTAND BEKOMMT EINEN EIGENEN SATZ. "unbekannt" heisst,
                // dass unsere AUSWAHL die Kennung nicht fuehrt — das ist etwas
                // anderes als "lokal vergeben", wo es per Definition keinen
                // Hersteller gibt. Beides als "—" zu zeigen hiesse, eine
                // unvollstaendige Liste wie eine Aussage ueber das Geraet
                // klingen zu lassen.
                ziel.textContent = r.zustand === 'treffer' ? r.hersteller
                    : r.zustand === 'lokal'      ? t('detail.ghost.vendor.local')
                    : r.zustand === 'multicast'  ? t('detail.ghost.vendor.multicast')
                    : r.zustand === 'unbekannt'  ? t('detail.ghost.vendor.unknown')
                    : '—';
            }).catch(function() { if (ziel) ziel.textContent = '—'; });
        }
        if (d._ghostCaps && d._ghostCaps.length) {
            identitaet.push(idRow(t('detail.ghost.caps'), d._ghostCaps.join(', ')));
        }
        if (d._ghostDesc) identitaet.push(idRow(t('detail.ghost.desc'), d._ghostDesc));
    } else {
        identitaet.push(idRow('IP', d.ip || '—'));
        identitaet.push(idRow('Interface', ifaceCell()));
        // Switch-Stack: "4 members" (+ "1 down" in Gefahrfarbe, wenn ein Member
        // ausgefallen ist). Nur an echten Stacks (>=2 Einheiten). failed==null
        // heisst "Zustand nicht gemeldet" -> nur die Member-Zahl, kein Alarm.
        if (d.stack && d.stack.members >= 2) {
            const sv = el('span');
            sv.appendChild(el('b', '', t('detail.stack.members', { n: d.stack.members })));
            if (typeof d.stack.failed === 'number' && d.stack.failed > 0) {
                sv.appendChild(el('span',
                    'color:' + lesbareHue('#dc2626') + ';margin-left:5px;font-weight:700',
                    t('detail.stack.down', { n: d.stack.failed })));
            }
            identitaet.push(idRow(t('detail.stack.label'), sv));
        }
    }

    // Metrik-Numeric-Liste (zusaetzlich zu den Rings — gibt exakte Werte
    // mit Unit). Ein VORHANDENER Wert geht durch fmtMetric() (bei stale
    // durchgestrichen + "(stale)"); ein FEHLENDER wird jetzt zum
    // "nicht erfasst"-Chip statt zu einem nackten "—" — ein Strich sah aus wie
    // ein gesunder Nullwert (quality.js, dieselbe Idee wie ci:ghost).
    // Beim Traffic ist das die wichtige Unterscheidung: kein Traffic-Item
    // (d.traffic == null) heisst "nicht erfasst", nicht "0 b/s gemessen".
    const metrikWert = function(vorhanden, innen) {
        return vorhanden ? fmtMetric(innen) : qualiChip(QUALITY.UNKNOWN);
    };
    const metriken = [
        idRow('CPU',    metrikWert(d.cpu != null,    el('b', '', d.cpu + '%'))),
        idRow('Memory', metrikWert(d.memory != null, el('b', '', d.memory + '%'))),
        idRow('Ping',   metrikWert(d.ping > 0,       el('b', '', d.ping + ' ms'))),
        idRow('↓ In',  metrikWert(d.traffic != null, el('span', 'color:#22c55e',
            fmt(d.traffic ? d.traffic.in : 0)))),
        idRow('↑ Out', metrikWert(d.traffic != null, el('span', 'color:#38bdf8',
            fmt(d.traffic ? d.traffic.out : 0)))),
    ];

    // Offline-Banner: rote prominente Box ueber dem Action-Bar.
    // "vor 5m" / "vor 2h" / "vor 3d" relative-time-Format.
    const fmtAgo = function(unixTs) {
        unixTs = Number(unixTs);
        if (!unixTs || unixTs <= 0) return '';   // NaN/0/negativ -> keine Angabe
        const sec = Math.max(0, Math.floor(Date.now() / 1000) - unixTs);
        if (sec < 60)    return t('detail.ago', { v: sec + 's' });
        if (sec < 3600)  return t('detail.ago', { v: Math.floor(sec / 60) + 'm' });
        if (sec < 86400) return t('detail.ago', { v: Math.floor(sec / 3600) + 'h' });
        return t('detail.ago', { v: Math.floor(sec / 86400) + 'd' });
    };

    // "Zuletzt gesehen" als Zeile in der Identitaets-Liste. Vor allem bei einem
    // offline/stale-Host die Frage, die das Panel bisher nicht beantwortete:
    // seit wann ist es still? (Der Offline-Banner nennt down_since; last_seen
    // ist der letzte EINGANG von Daten.) Bei online ein ruhiges "vor Xs".
    // Absolute Zeit als Tooltip. fmtAgo steht erst hier — die Zeile wird darum
    // jetzt angehaengt, die Liste rendert ohnehin erst spaeter.
    if (!istGeist && d.last_seen && d.last_seen > 0) {
        const lsRow = idRow(t('detail.last_seen'), fmtAgo(d.last_seen));
        try {
            lsRow.lastChild.setAttribute('title', new Date(d.last_seen * 1000).toLocaleString());
        } catch (e) {}
        identitaet.push(lsRow);
    }

    // Stale-Banner: orangener Hinweis wenn Host zwar online aber Items
    // veraltet sind — separate Box, kommt NACH dem Offline-Banner falls beide
    // zutreffen (selten, aber moeglich wenn Zabbix unavailable=false meldet
    // und gleichzeitig keine neuen Werte ankommen).
    const staleBanner = (isStale && !isOff)
        ? fuege(el('div', 'background:rgba(245,158,11,0.13);border:1px solid #f59e0b;'
                + 'border-left:4px solid #f59e0b;border-radius:2px;padding:6px 10px;'
                + 'margin-bottom:8px;color:var(--nt-warn-text);font-size:12px'),
            el('div', 'font-weight:700',
                '⚠ STALE · ' + t('detail.stale.last_value', { ago: fmtAgo(d.last_seen) })),
            el('div', 'font-size:11px;margin-top:2px;font-style:italic',
                t('detail.stale.hint')))
        : null;
    const offlineBanner = isOff
        ? (function() {
            const b = el('div', 'background:rgba(229,55,66,0.12);border:1px solid #e53742;'
                + 'border-left:4px solid #e53742;border-radius:2px;padding:6px 10px;'
                + 'margin-bottom:8px;color:#e53742;font-size:12px');
            b.appendChild(el('div', 'font-weight:700',
                '⚠ OFFLINE' + (d.down_since ? ' · ' + fmtAgo(d.down_since) : '')));
            if (d.down_error) {
                const z = el('div', 'font-size:11px;color:var(--nt-crit-text);margin-top:2px;'
                    + 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap',
                    d.down_error);
                z.setAttribute('title', d.down_error);
                b.appendChild(z);
            }
            b.appendChild(el('div', 'font-size:11px;color:var(--nt-crit-text);margin-top:2px;'
                + 'font-style:italic', t('detail.offline.hint')));
            return b;
        })()
        : null;

    // IP-Konflikt/Impersonation (Toggle "Conflicts"): eine fremde MAC antwortet
    // auf die IP dieses Geraets. Bewusst Fuchsia wie der Karten-Halo — eine
    // Sicherheits-/Diagnose-Aussage, getrennt von der Severity-Farbe. Die
    // MAC-/IP-Strings stammen aus fremden ARP-Tabellen -> ueber el() (textContent),
    // nie innerHTML (CLAUDE.md/ci:xss). _ipConflict setzt conflict-layer.js.
    const ipConflictBanner = (Array.isArray(d._ipConflict) && d._ipConflict.length)
        ? (function() {
            const b = el('div', 'background:rgba(192,38,211,0.12);border:1px solid #c026d3;'
                + 'border-left:4px solid #c026d3;border-radius:2px;padding:6px 10px;'
                + 'margin-bottom:8px;color:#c026d3;font-size:12px');
            b.appendChild(el('div', 'font-weight:700', '⚠ ' + t('detail.conflict.title')));
            d._ipConflict.forEach(function(c) {
                const z = el('div', 'font-size:11px;margin-top:2px;'
                    + 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap',
                    t('detail.conflict.answered', {
                        ip: c.ip, by: (c.by || []).join(' / '), expected: c.expected || '?',
                    }));
                z.setAttribute('title', t('detail.conflict.answered', {
                    ip: c.ip, by: (c.by || []).join(' / '), expected: c.expected || '?',
                }));
                b.appendChild(z);
            });
            b.appendChild(el('div', 'font-size:11px;margin-top:2px;font-style:italic',
                t('detail.conflict.hint')));
            return b;
        })()
        : null;

    // cy kann null sein (Tabellen-Tab ruft showDetail ohne Cytoscape) → Peers-
    // Liste nur bauen, wenn ein Graph da ist; sonst leer statt null-Deref-Crash.
    const peers = [];
    if (cy) {
        cy.getElementById(d.id).connectedEdges().forEach(function(edge) {
            const other = edge.source().id() === d.id ? edge.target() : edge.source();
            if (other.data('isGroup')) return;
            // AN WELCHEM PORT HAENGT DAS DING.
            //
            // Die Frage, mit der jemand die Karte ueberhaupt erst sucht: ein
            // Access Point ist tot und soll per PoE neu gestartet werden, also
            // "show lldp neighbors" auf dem Switch und mit der Konfiguration
            // vergleichen, welcher Port fehlt. Die Antwort lag schon in der
            // Kante, nur eine Ebene tiefer — im Kanten-Panel, das man erst
            // treffen muss. Hier steht sie an dem Geraet, das man ohnehin
            // angeklickt hat.
            //
            // Bleibt auch stehen, wenn das Geraet nicht mehr meldet: Kanten
            // altern (stale), statt zu verschwinden. Dann ist es der Port, an
            // dem es ZULETZT hing — und genau den sucht man.
            const eigener = edge.data('source') === d.id ? edge.data('portSrc') : edge.data('portTgt');
            const drueben = edge.data('source') === d.id ? edge.data('portTgt') : edge.data('portSrc');
            const zeile = el('span');
            // UniFi-Funkverbindung mit dem WLAN-Glyph markieren -- so liest sich
            // in der Verbindungsliste eines Clients sofort, dass er per WLAN am
            // AP haengt (statt dem ↔ einer Kabelverbindung).
            const istWlan = edge.data('_unifiWireless');
            zeile.appendChild(tx((istWlan ? '📶 ' : '↔ ') + other.data('label')));
            if (eigener || drueben) {
                zeile.appendChild(el('span', 'color:var(--nt-muted);font-size:10px',
                    (eigener ? ' ' + eigener : '') + (drueben ? ' → ' + drueben : '')));
            }
            peers.push(zeile);
        });
    }

    // Ring-Legend (CPU/Memory/Traffic/Ping als kleine Donuts)
    const _tPct = (!d.traffic) ? 0 : Math.min((d.traffic.in + d.traffic.out) / 2e7 * 100, 100);
    const _pPct = (!d.ping || d.ping <= 0) ? 0 : Math.min(d.ping / 200 * 100, 100);
    const rings = [
        { col: '#3b82f6', lbl: 'CPU',     val: d.cpu    != null ? d.cpu    + '%' : '—', pct: Math.min(d.cpu    || 0, 100) },
        { col: '#8b5cf6', lbl: 'Memory',  val: d.memory != null ? d.memory + '%' : '—', pct: Math.min(d.memory || 0, 100) },
        { col: '#22c55e', lbl: 'Traffic', val: d.traffic ? fmt(d.traffic.in) + ' / ' + fmt(d.traffic.out) : '—', pct: _tPct },
        { col: '#f59e0b', lbl: 'Ping',    val: d.ping > 0 ? d.ping + ' ms' : '—', pct: _pPct },
    ];

    const SVGNS = 'http://www.w3.org/2000/svg';
    const kreis = function(col, pct) {
        const svg = document.createElementNS(SVGNS, 'svg');
        svg.setAttribute('width', '36');
        svg.setAttribute('height', '36');
        svg.setAttribute('viewBox', '0 0 36 36');
        const spur = document.createElementNS(SVGNS, 'circle');
        spur.setAttribute('cx', '18'); spur.setAttribute('cy', '18');
        spur.setAttribute('r', '14');  spur.setAttribute('fill', 'none');
        spur.setAttribute('stroke', col + '22');
        spur.setAttribute('stroke-width', '4');
        svg.appendChild(spur);
        if (pct > 0) {
            const bogen = document.createElementNS(SVGNS, 'circle');
            bogen.setAttribute('cx', '18'); bogen.setAttribute('cy', '18');
            bogen.setAttribute('r', '14');  bogen.setAttribute('fill', 'none');
            bogen.setAttribute('stroke', col);
            bogen.setAttribute('stroke-width', '4');
            bogen.setAttribute('stroke-dasharray', (pct / 100 * 87.96).toFixed(1) + ' 87.96');
            bogen.setAttribute('stroke-dashoffset', '21.99');
            bogen.setAttribute('stroke-linecap', 'round');
            svg.appendChild(bogen);
        }
        return svg;
    };
    const ringBlock = el('div', 'display:flex;gap:8px;margin-bottom:6px;padding:2px 0');
    rings.forEach(function(r) {
        fuege(ringBlock, fuege(el('div', 'flex:1;text-align:center'),
            kreis(r.col, r.pct),
            el('div', 'font-size:9px;color:' + r.col + ';font-weight:700;margin-top:1px', r.lbl),
            el('div', 'font-size:10px;color:var(--nt-text-2);font-weight:600', r.val)));
    });

    panel.style.display = 'block';
    // The color guide at the bottom left moves out of the panel's way (CSS: .nt-detail-open).
    const _root = document.getElementById('nt-root');
    if (_root) _root.classList.add('nt-detail-open');
    // Extra-Items-Block (nt:show-Tags) — bei mehr als 4 Items collapsible
    // mit Summary "X Items anzeigen", verhindert dass das Panel ausufert.
    const _items = d.extra_items || [];
    const _itemsCollapsible = _items.length > 4;
    const itemZeilen = _items.map(function(it) {
        const wert = it.error
            ? el('span', 'color:var(--nt-muted);font-style:italic', it.error)
            : el('b', '', fmtItemValue(it.value, it.units));
        const name = el('span', 'color:var(--nt-sub);flex:1;min-width:0;'
            + 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'
            + 'padding-right:10px', (it.name || '').substring(0, 40));
        name.setAttribute('title', it.name || '');
        return fuege(el('div', 'display:flex;font-size:11px;line-height:1.45;padding:1px 0'),
            name,
            fuege(el('span', 'color:var(--nt-text-2);font-weight:500;flex-shrink:0'), wert));
    });
    const extraBlock = _items.length > 0
        ? (function() {
            const halter = el('div');
            halter.appendChild(section('Items'));
            if (_itemsCollapsible) {
                const det = el('details');
                det.appendChild(el('summary', 'font-size:11px;color:#0275b8;cursor:pointer;'
                    + 'user-select:none;margin-bottom:4px',
                    t('detail.items.show', { n: _items.length })));
                itemZeilen.forEach(function(z) { det.appendChild(z); });
                halter.appendChild(det);
            } else {
                itemZeilen.forEach(function(z) { halter.appendChild(z); });
            }
            return halter;
        })()
        : null;

    // Zabbix-URLs für Action-Buttons. Base-Path detektion wie im
    // Kontextmenü — Zabbix kann unter /, /zabbix/ oder anderen Prefixes laufen.
    const zbxBase = (function() {
        const p = window.location.pathname;
        const i = p.indexOf('/zabbix.php');
        return i > 0 ? p.substring(0, i + 1) : '/';
    })();
    const zbxOrigin = window.location.origin + zbxBase;
    const hostId = encodeURIComponent(d.id);
    // Edit-Action nur fuer Admins (NT_CONFIG.can_edit). Zabbix wuerde es
    // serverseitig blocken, aber die UI soll keinen Button anzeigen der
    // dann auf "Forbidden" landet.
    const actions = [
        { lbl: '\u{1F4CA}', title: 'Latest Data',
          url: zbxOrigin + 'zabbix.php?action=latest.view&filter_set=1&hostids%5B%5D=' + hostId },
        { lbl: '⚠',    title: t('detail.act.problems'),
          url: zbxOrigin + 'zabbix.php?action=problem.view&filter_set=1&hostids%5B%5D=' + hostId },
        { lbl: '\u{1F4C8}', title: 'Graphs',
          url: zbxOrigin + 'zabbix.php?action=charts.view&filter_set=1&filter_hostids%5B%5D=' + hostId },
    ];
    if (window.NT_CONFIG && window.NT_CONFIG.can_edit) {
        actions.push({ lbl: '⚙️', title: t('detail.act.edit'),
          url: hostEditUrl(zbxOrigin, { hostid: d.id }) });
    }
    const actionBar = el('div', 'display:flex;gap:4px;margin-bottom:4px');
    actions.forEach(function(a) {
        const b = el('button', 'flex:1;padding:5px;background:var(--nt-surface-2);'
            + 'border:1px solid var(--nt-line);'
            + 'border-radius:2px;cursor:pointer;font-size:13px;color:var(--nt-text-2);'
            + 'transition:background 0.12s', a.lbl);
        b.setAttribute('title', a.title);
        // Direkt gebunden statt ueber data-act und einen Rueckgriff auf das
        // DOM: der Knopf kennt seine Aktion jetzt selbst.
        b.addEventListener('mouseenter', function() { b.style.background = 'var(--nt-surface-3)'; });
        b.addEventListener('mouseleave', function() { b.style.background = 'var(--nt-surface-2)'; });
        b.addEventListener('click', function(e) {
            e.stopPropagation();
            window.open(a.url, '_blank', 'noopener,noreferrer');
        });
        actionBar.appendChild(b);
    });

    // Status-Section: Status-Pille + optionale Status-Badges nebeneinander.
    const statusZeile = el('div', 'display:flex;align-items:center;flex-wrap:wrap;gap:5px');
    statusZeile.appendChild(statusPill);
    badges.forEach(function(b) { statusZeile.appendChild(b); });

    // ── Zusammensetzen ────────────────────────────────────────────────────
    while (panel.firstChild) panel.removeChild(panel.firstChild);

    // Header: Icon + Hostname + Type-Pille + Close-Button
    const kopf = el('div', 'display:flex;align-items:center;justify-content:space-between;'
        + 'margin-bottom:8px;gap:6px');
    const kopfLinks = el('div', 'display:flex;align-items:center;gap:6px;flex:1;min-width:0');
    // Icon-Farbe aus dem Theme-Token, NICHT der festen Typ-Farbe: ti.col ist fuer
    // hellen Grund getont (dunkle Huetöne wie linux #0f172a) und verschwindet auf
    // dunklem Panel (CLAUDE.md: feste Farben auf .nt-float). Die Typ-Farbe traegt
    // die Typ-Pille daneben — dort auf Dunkel via lesbareHue aufgehellt.
    const kopfIcon = el('span', 'line-height:1;flex-shrink:0;color:var(--nt-text)');
    kopfIcon.innerHTML = nticon(ti.ti, 18);
    kopfLinks.appendChild(kopfIcon);
    const name = el('span', 'font-weight:700;font-size:14px;color:var(--nt-text);'
        + 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap', d.label);
    name.setAttribute('title', d.label || '');
    kopfLinks.appendChild(name);
    const pilleCol = lesbareHue(ti.col);
    const typPille = el('span', 'display:inline-block;padding:1px 6px;border-radius:9px;'
        + 'background:' + pilleCol + '22;color:' + pilleCol + ';'
        + 'font-size:9px;font-weight:700;letter-spacing:0.04em;text-transform:uppercase;'
        + 'flex-shrink:0', ti.lbl);
    fuege(typPille, sternchen());
    kopfLinks.appendChild(typPille);

    const schliessen = el('button', 'background:none;border:none;cursor:pointer;'
        + 'color:var(--nt-muted);font-size:18px;line-height:1;padding:0;flex-shrink:0', '✕');
    schliessen.addEventListener('click', function(e) {
        e.stopPropagation();
        hideDetail(panel);
        if (window._ntCy) {
            window._ntCy.nodes('[!isGroup]').forEach(function(n) { n.style('opacity', 1); });
            window._ntCy.edges().forEach(function(ed) { ed.style('opacity', 0.85); });
        }
    });
    fuege(kopf, kopfLinks, schliessen);

    fuege(panel, kopf, ipConflictBanner, offlineBanner, staleBanner,
        istGeist ? null : actionBar,
        section('Status'), statusZeile,
        section(t('detail.sec.identity')));
    identitaet.forEach(function(r) { panel.appendChild(r); });

    if (istGeist) {
        panel.appendChild(el('div', 'margin-top:8px;font-size:11px;color:var(--nt-muted);'
            + 'line-height:1.5', t('detail.ghost.hint')));
    } else {
        fuege(panel, section(t('detail.sec.metrics')), ringBlock);
        metriken.forEach(function(r) { panel.appendChild(r); });
        fuege(panel, extraBlock);

        // Hardware-Gesundheit (NT Hardware Health by SNMP): je Sensor Name + Wert,
        // nach Zustand gefaerbt. Sensornamen kommen aus der ENTITY-SENSOR-MIB
        // (fremde Zeichenketten) -> ueber idRow/el (textContent), nie innerHTML
        // (CLAUDE.md/ci:xss). unknown = kein Messwert -> "(no reading)" statt "—",
        // damit es nicht wie ein gesunder Nullwert aussieht (quality.js-Linie).
        if (d.hw && Array.isArray(d.hw.sensors) && d.hw.sensors.length) {
            panel.appendChild(section(t('detail.sec.hardware')));
            const hwColor = function(st) {
                if (st === 2) return lesbareHue('#dc2626');
                if (st === 1) return lesbareHue('#d97706');
                if (st === -1) return 'var(--nt-muted)';
                return 'var(--nt-text-2)';
            };
            d.hw.sensors.forEach(function(s) {
                let vTxt;
                if (s.value == null) {
                    vTxt = t('detail.hw.noread');
                } else {
                    const num = (s.value % 1 === 0) ? s.value : Number(s.value).toFixed(1);
                    vTxt = num + (s.unit ? ' ' + s.unit : '');
                }
                const vEl = el('b', 'color:' + hwColor(s.state), vTxt);
                panel.appendChild(idRow(s.name || t('detail.hw.sensor'), vEl));
            });
        }
    }

    // Faceplate: bei einem Switch die Frontblende inline. Lazy per Fetch der
    // network.topology.faceplate-Action (ein Host, guenstig) -- nur echter
    // Switch-Typ, kein Geist. Der Fetch haengt an einem lokalen Container; wird
    // waehrenddessen ein anderer Host gewaehlt, leert showDetail das Panel (538)
    // und das Ergebnis landet auf einem detachten Element -- ohne Schaden.
    if (!istGeist && d.type === 'switch' && d.id) {
        panel.appendChild(section(t('detail.sec.faceplate')));
        const fpBody = el('div', 'margin-bottom:2px');
        fpBody.appendChild(el('div', 'font-size:11px;color:var(--nt-muted);padding:4px 0',
            t('detail.faceplate.loading')));
        panel.appendChild(fpBody);
        const fpMsg = function(text) {
            fpBody.textContent = '';
            fpBody.appendChild(el('div', 'font-size:11px;color:var(--nt-muted);padding:4px 0', text));
        };
        fetchJson(zbxOrigin + 'zabbix.php?action=network.topology.faceplate&hostid=' + hostId)
            .then(function(data) {
                if (data && !data.error && data.ports && data.ports.length) {
                    fpBody.textContent = '';
                    fpBody.appendChild(buildFaceplateSvg(data, isDark(), zbxBase));
                }
                else {
                    fpMsg((data && data.error) ? String(data.error) : t('detail.faceplate.empty'));
                }
            })
            .catch(function(e) { fpMsg((e && e.message) || t('detail.faceplate.empty')); });
    }

    // ── Service-Fokus: Mitgliedschaft + Pruefergebnisse ───────────────────
    // Nur wenn dieser Host via nt:service einem Dienst zugeordnet ist. Zeigt den
    // Dienst + "Show on map" (fokussiert die beteiligten Hosts + den verbindenden
    // Switch) und darunter die Pruefergebnisse je Messpunkt — mit der Host-
    // Erreichbarkeit in EINER eigenen, getrennt beschrifteten Zeile (nicht als
    // ein mehrdeutiger Punkt: der Host kann antworten und der Dienst trotzdem rot
    // sein). Namen/Werte koennen Kundendaten sein → alles ueber el()/textContent.
    if (!istGeist && Array.isArray(d.services) && d.services.length) {
        panel.appendChild(section(t('detail.sec.service')));

        // Label → Host-Ids aus dem zuletzt geladenen Graphen (node.services) —
        // kein Backend-Parallelfeld, eine Quelle der Wahrheit.
        const allNodes = (window._ntLastData && window._ntLastData.nodes) || [];
        const hostsOf = function(label) {
            const lo = String(label).toLowerCase();
            const ids = [];
            allNodes.forEach(function(n) {
                const svs = n.services || [];
                for (let i = 0; i < svs.length; i++) {
                    if (String(svs[i]).toLowerCase() === lo) { ids.push(String(n.id)); break; }
                }
            });
            return ids;
        };

        const svcBtnCss = 'flex-shrink:0;padding:3px 9px;background:var(--nt-surface-2);'
            + 'border:1px solid var(--nt-line);border-radius:3px;cursor:pointer;'
            + 'font-size:11px;color:var(--nt-text-2)';

        // Status-Chips je Dienst in EINEM service.get nachladen (echter IT-Service-
        // Status, reichert die Tag-Mitgliedschaft nur an). Pro Zeile ein Platzhalter,
        // gefuellt wenn die Antwort da ist.
        const svcChipCells = {};   // label -> span
        d.services.forEach(function(label) {
            const row = el('div', 'display:flex;align-items:center;justify-content:space-between;'
                + 'gap:8px;margin:3px 0');
            const left = el('div', 'display:flex;align-items:center;gap:8px;min-width:0');
            left.appendChild(el('span', 'font-size:12px;color:var(--nt-text);min-width:0;'
                + 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap', label));
            const chipCell = el('span', 'flex-shrink:0');
            svcChipCells[label] = chipCell;
            left.appendChild(chipCell);
            row.appendChild(left);
            const show = el('button', svcBtnCss, t('detail.service.show'));
            show.addEventListener('click', function(e) {
                e.stopPropagation();
                const ids = hostsOf(label);
                if (ids.length) setServiceFocus(ids, label);
            });
            row.appendChild(show);
            panel.appendChild(row);
        });
        fetchServiceStatus(d.services).then(function(map) {
            d.services.forEach(function(label) {
                const cell = svcChipCells[label];
                if (cell) cell.appendChild(serviceStatusChip(map[label] || null, false));
            });
        }, function() { /* kein Status -> Zeilen bleiben ohne Chip */ });

        if (isServiceFocusActive()) {
            const clr = el('button', svcBtnCss + ';margin-top:2px', t('focus.clear'));
            clr.addEventListener('click', function(e) { e.stopPropagation(); clearFocus(); });
            panel.appendChild(clr);
        }

        // Pruefergebnisse je Messpunkt (nt:check) + Host-Erreichbarkeit.
        const scBody = el('div', 'margin-top:4px');
        scBody.appendChild(el('div', 'font-size:11px;color:var(--nt-muted);padding:4px 0',
            t('detail.service.loading')));
        panel.appendChild(scBody);

        const scZeile = function(labelText, valueText, col) {
            const z = el('div', 'display:flex;align-items:baseline;justify-content:space-between;'
                + 'gap:8px;margin:2px 0;font-size:12px');
            z.appendChild(el('span', 'color:var(--nt-muted);min-width:0;'
                + 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap', labelText));
            z.appendChild(el('span', 'flex-shrink:0;font-weight:600;'
                + (col ? 'color:' + col : 'color:var(--nt-text-2)'), valueText));
            return z;
        };

        fetchJson(zbxOrigin + 'zabbix.php?action=network.topology.servicechecks&hostids%5B%5D=' + hostId)
            .then(function(data) {
                const h = data && data.hosts && data.hosts[String(hostId)];
                scBody.textContent = '';
                // Host-Erreichbarkeit — EIGENE Zeile, bewusst getrennt vom Dienst.
                // Erreichbarkeit UNBEKANNT, wenn der Host in der Antwort fehlt
                // (rechte-getrimmt / Host hat die Daten zwischen Laden und Klick
                // verlassen) ODER das Backend null meldet (kein Heartbeat-Signal,
                // nur Trapper/berechnete Items) — kein gruenes "Reachable"
                // behaupten, das niemand gemessen hat.
                if (!h || h.reachable === null || h.reachable === undefined) {
                    scBody.appendChild(scZeile(t('servicechecks.hoststatus'),
                        t('servicechecks.unknown'), 'var(--nt-muted)'));
                } else {
                    const reach = !!h.reachable;
                    scBody.appendChild(scZeile(
                        t('servicechecks.hoststatus'),
                        reach ? t('servicechecks.reachable') : t('servicechecks.unreachable'),
                        reach ? 'var(--nt-ok-text)' : 'var(--nt-crit-text)'));
                }
                const checks = (h && h.checks) || [];
                if (!checks.length) {
                    scBody.appendChild(el('div', 'font-size:11px;color:var(--nt-muted);padding:2px 0',
                        t('servicechecks.none')));
                    return;
                }
                checks.forEach(function(c) {
                    const val = fmtItemValue(c.value, c.units);
                    const age = fmtAgo(c.clock);
                    scBody.appendChild(scZeile(
                        c.name,
                        age ? (val + ' · ' + age) : val,
                        null));
                });
            })
            .catch(function(e) {
                scBody.textContent = '';
                scBody.appendChild(el('div', 'font-size:11px;color:var(--nt-muted);padding:2px 0',
                    (e && e.message) || t('servicechecks.none')));
            });
    }

    // WLAN: bei einem UniFi-AP (type wireless) die Funkmodule je Band und die
    // Client-Zahl. Kanal/Standard/Breite aus der UniFi-Integration-API (radio.*),
    // Client-Zahl (wlan.clients) und Funkauslastung (wlan.cu[band], Prozent) aus
    // der klassischen Controller-API — seit 5.5.83 alles am AP-Host selbst.
    if (!istGeist && d.type === 'wireless'
            && (d.radios || typeof d.wlan_clients === 'number' || (d.ssids && d.ssids.length)
                || typeof d.wlan_satisfaction === 'number')) {
        panel.appendChild(section(t('detail.sec.wlan')));
        if (typeof d.wlan_clients === 'number') {
            panel.appendChild(idRow(t('detail.wlan.clients'),
                el('b', '', String(d.wlan_clients))));
        }
        // Satisfaction (UniFi-Erlebnisscore 0..100), nach Schwelle gefaerbt. Der
        // eigentliche Alarm kommt aus einem Zabbix-Trigger darauf (faerbt den
        // Knoten); hier steht nur der Wert.
        if (typeof d.wlan_satisfaction === 'number') {
            var sv = d.wlan_satisfaction;
            // Schwellen/Farben mit widget_wlan (_render, Sat-Zelle) SYNCHRON halten
            // — kein ci:parity darauf, bei Aenderung beide Seiten anfassen.
            var svc = sv >= 70 ? '#22c55e' : (sv >= 40 ? '#f97316' : '#ef4444');
            panel.appendChild(idRow(t('detail.wlan.sat'), el('b', 'color:' + svc, sv + '%')));
        }
        // Ausgestrahlte SSIDs (wlan.ssids), nach Name zusammengefasst, Clients
        // ueber beide Baender summiert. SSID-Name aus fremder Hand -> idRow setzt
        // ihn per textContent (XSS-sicher). Gast-SSIDs gekennzeichnet.
        if (d.ssids && d.ssids.length) {
            d.ssids.forEach(function(s) {
                var name = (s && s.ssid != null) ? String(s.ssid) : '';
                if (!name) return;
                if (s && s.guest) name += ' · ' + t('detail.wlan.guest');
                panel.appendChild(idRow(name,
                    el('b', '', String((s && typeof s.clients === 'number') ? s.clients : 0))));
            });
        }
        if (d.radios) {
            // Baender aufsteigend: "2.4" vor "5". Je Band "Ch X · Y MHz · STD".
            Object.keys(d.radios).sort(function(a, b) { return parseFloat(a) - parseFloat(b); })
                .forEach(function(band) {
                    const r = d.radios[band] || {};
                    const teile = [];
                    if (r.channel != null) teile.push(t('detail.wlan.ch') + ' ' + r.channel);
                    if (r.width)           teile.push(r.width + ' MHz');
                    if (r.std)             teile.push(r.std);
                    if (r.cu != null)      teile.push(t('detail.wlan.cu') + ' ' + r.cu + '%');
                    if (r.retr != null)    teile.push(t('detail.wlan.retr') + ' ' + r.retr + '%');
                    panel.appendChild(idRow(band + ' GHz',
                        el('span', 'color:var(--nt-text-2)', teile.join(' · ') || '—')));
                });
        }
    }

    // Benachrichtigungen: wer wurde zu den OFFENEN Problemen dieses Hosts
    // alarmiert -- und vor allem, ob eine Zustellung HAENGT. Die Betriebsfrage
    // "der Switch ist rot, hat die Eskalation jemanden erreicht?" Opportunistisch
    // nachgeladen (network.topology.alerts, ein Host, rechte-gated); ist kein
    // Medium/keine Action konfiguriert, taucht der Host im Ergebnis nicht auf ->
    // keine Zeile (wie Link-Uptime). Der Fetch haengt an einem lokalen Container
    // (alWrap); wird waehrenddessen ein anderer Host gewaehlt, leert showDetail
    // das Panel und das Ergebnis landet auf einem detachten Element -- ohne Schaden.
    if (!istGeist && d.id) {
        const alWrap = el('div');   // bleibt leer, wenn es nichts zu zeigen gibt
        panel.appendChild(alWrap);
        // Glyph je Medientyp (Signl4/App sind Webhooks). Farbe/Text kommen aus
        // Status + i18n; das Glyph ist nur ein Emoji, keine CSS-Variable noetig.
        const GLYPH = {
            mail: '✉️', sms: '💬', webhook: '🔗',
            script: '⚙️', bell: '🔔'
        };
        const stInfo = function(st) {
            return st === 'sent'     ? { lbl: t('detail.alerts.sent'),     col: '#22c55e' }
                 : st === 'failed'   ? { lbl: t('detail.alerts.failed'),   col: '#e53742' }
                 : st === 'not_sent' ? { lbl: t('detail.alerts.not_sent'), col: 'var(--nt-muted)' }
                 :                     { lbl: t('detail.alerts.new'),      col: '#f59e0b' };
        };
        fetchJson(zbxOrigin + 'zabbix.php?action=network.topology.alerts&hostids%5B%5D=' + hostId)
            .then(function(data) {
                if (!data || data.error || !data.hosts) return;
                const info = data.hosts[d.id];
                const rows = (info && info.rows) || [];
                // Zeigen, wenn es Alarm-Zeilen gibt ODER ein High+-Problem ganz
                // ohne Alarm (no_contact). Sonst nichts konfiguriert/gelaufen.
                if (!info || (!rows.length && !info.no_contact)) return;
                alWrap.appendChild(section(t('detail.sec.alerts')));
                // Schaerfster Fall zuerst: ein ernstes Problem, bei dem NIEMAND
                // benachrichtigt wurde (keine Action/kein Medium) — amber.
                if (info.no_contact) {
                    alWrap.appendChild(pille(
                        'background:rgba(245,158,11,0.15);color:var(--nt-warn-text);margin-bottom:6px;',
                        'background:#f59e0b;', t('detail.alerts.no_contact')));
                }
                // Dann: hat eine Zustellung versucht, aber niemand erreicht?
                if (info.notify_failed) {
                    alWrap.appendChild(pille(
                        'background:rgba(229,55,66,0.13);color:#e53742;margin-bottom:6px;',
                        'background:#e53742;', t('detail.alerts.notify_failed')));
                }
                rows.forEach(function(r) {
                    const si = stInfo(r.status);
                    // Medium: admin-vergebener Name, sonst generisch je Glyph.
                    const medium = r.medium || t('detail.alerts.medium.' + (GLYPH[r.glyph] ? r.glyph : 'bell'));
                    const line = el('div', 'font-size:11px;line-height:1.5;padding:1px 0;color:var(--nt-text-2)');
                    line.appendChild(tx((GLYPH[r.glyph] || GLYPH.bell) + ' '));
                    line.appendChild(el('b', '', medium));            // el() -> textContent (XSS-sicher)
                    if (r.user) { line.appendChild(tx(' · ' + r.user)); }
                    line.appendChild(tx(' · '));
                    line.appendChild(el('span', 'color:' + si.col + ';font-weight:700', si.lbl));
                    if (r.clock) {
                        line.appendChild(el('span', 'color:var(--nt-muted)', ' · ' + fmtAgo(r.clock)));
                    }
                    alWrap.appendChild(line);
                    // Fehlertext NUR bei Fehlschlag -- serverseitig bereits
                    // gescrubbt (Mail/Nummern maskiert); textContent = XSS-sicher.
                    if (r.status === 'failed' && r.error) {
                        const er = el('div', 'font-size:10px;color:var(--nt-crit-text);'
                            + 'margin:0 0 3px 16px;overflow:hidden;text-overflow:ellipsis;'
                            + 'white-space:nowrap', r.error);
                        er.setAttribute('title', r.error);
                        alWrap.appendChild(er);
                    }
                });
            })
            .catch(function() { /* Beiwerk -- ein Fehler hier darf das Panel nicht stoeren */ });
    }

    if (peers.length) {
        panel.appendChild(section(t('detail.sec.connections')));
        const liste = el('div', 'font-size:11px;color:var(--nt-text-2);line-height:1.6');
        peers.forEach(function(z, i) {
            if (i) liste.appendChild(el('br'));
            liste.appendChild(z);
        });
        panel.appendChild(liste);
    }
}
