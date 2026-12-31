// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
//
// Proxy-Perspektive — Erreichbarkeit aus Sicht der Zentrale.
//
// In Standard-Zabbix ueberwacht jeden Host GENAU EINE Richtung: sein Proxy (oder
// der Server direkt). Ist dieser Proxy selbst offline, sieht die ZENTRALE die
// Hosts dahinter nicht mehr — sie koennen lokal tadellos laufen, nur der Weg
// zur Zentrale ist blind. Genau diesen Unterschied macht diese Sicht sichtbar:
// jeder Host wird nach seiner Mess-Richtung eingefaerbt (gleiche Farbe = gleicher
// Proxy = derselbe Standort), und faellt ein Proxy aus, leuchten SEINE Hosts als
// blinder Fleck auf. Ein ganzer Standort hinter einem toten Proxy lenkt die Suche
// dann auf WAN/VPN/Zugangspfad statt auf die Geraete selbst.
//
// Das ist die ehrliche, datengestuetzte Variante: ein echtes "gleichzeitig aus
// zwei Richtungen angepingt" ist keine Standard-Datenlage (braeuchte eigens
// angelegte Doppel-Items). Hier zaehlt nur, was sicher da ist: welche Richtung
// einen Host misst (traegt das Modul schon je Knoten) und ob diese Richtung
// gerade erreichbar ist (proxy.get state/lastaccess, #2).
//
// Der Kern analyseVantage() ist rein (Knoten-Array rein, Klassifikation raus,
// kein cy/DOM) und wird im Frontend-Gate getestet.

import { t } from './i18n.js';
import { saveProxyView } from './storage.js';

var _active = false;

export function isProxyViewActive() { return _active; }

// ── Reiner Analysekern ─────────────────────────────────────────────────────
//
// @param nodes [{id, proxy_name, proxy_group_name, proxy_online, proxy_group_online}]
// @return {
//   vantages: { key -> {key, label, kind:'proxy'|'pgroup'|'server', online:bool|null, hosts:[id]} },
//   order:   [key…]      nach Hostzahl absteigend, 'server' zuletzt
//   blindHosts:  [id]    Hosts, deren Mess-Richtung offline ist
//   blindVantages: [key] Richtungen (Proxys/Gruppen), die offline sind
// }
export function analyseVantage(nodes, nowSec, staleS) {
    // nowSec/staleS optional (Default jetzt / 300 s) — so bleibt der bestehende
    // Aufruf analyseVantage(nodes) in Test und UI unveraendert gueltig.
    if (nowSec === undefined) nowSec = Date.now() / 1000;
    if (staleS === undefined) staleS = 300;
    var vantages = {};
    (nodes || []).forEach(function(n) {
        var key, label, kind, online;
        var pn = (n.proxy_name || '').trim();
        var pg = (n.proxy_group_name || '').trim();
        if (pn) {
            key = 'proxy:' + pn; label = pn; kind = 'proxy';
            online = (n.proxy_online === undefined ? null : n.proxy_online);
        } else if (pg) {
            key = 'pgroup:' + pg; label = pg; kind = 'pgroup';
            online = (n.proxy_group_online === undefined ? null : n.proxy_group_online);
        } else {
            // Host direkt am Server: die Zentrale selbst ist die Sicht. Waere der
            // Server weg, wuerde nichts rendern — also als bekannt-erreichbar.
            key = 'server'; label = t('pv.server'); kind = 'server'; online = null;
        }
        if (!vantages[key]) {
            vantages[key] = { key: key, label: label, kind: kind, online: online, hosts: [], fresh: 0, waiting: 0 };
        }
        // Eine offline-Meldung fuer die Richtung gewinnt (false ueber null/true):
        // sieht EIN Host sie als blind, ist die Richtung blind.
        if (online === false) vantages[key].online = false;
        else if (vantages[key].online !== false && online === true) vantages[key].online = true;
        vantages[key].hosts.push(String(n.id));
        // Erholungs-Signal: ein Host hinter einem Online-Proxy, der noch stale
        // ist, hat seit dessen Rueckkehr noch nicht neu gemeldet ("wartet"). Das
        // last_seen (max lastclock) traegt jeder Knoten schon. Ohne last_seen
        // zaehlt der Host weder frisch noch wartend — eine Vermutung waere hier
        // schlimmer als keine Angabe.
        var _ls = +n.last_seen || 0;
        if (_ls > 0) {
            if ((nowSec - _ls) > staleS) vantages[key].waiting++;
            else vantages[key].fresh++;
        }
    });

    var keys = Object.keys(vantages);
    keys.sort(function(a, b) {
        if (a === 'server') return 1;
        if (b === 'server') return -1;
        var d = vantages[b].hosts.length - vantages[a].hosts.length;
        return d !== 0 ? d : (a < b ? -1 : 1);
    });

    var blindHosts = [], blindVantages = [];
    keys.forEach(function(k) {
        if (vantages[k].online === false) {
            blindVantages.push(k);
            vantages[k].hosts.forEach(function(id) { blindHosts.push(id); });
        }
    });

    // Erholung: Richtungen, die ONLINE sind (nicht blind), aber noch Hosts ohne
    // frische Daten haben — der Standort wird nach der Rueckkehr schrittweise
    // wieder sichtbar. Nach Zahl der Wartenden sortiert (groesste zuerst).
    var recovering = [];
    keys.forEach(function(k) {
        if (vantages[k].online === true && vantages[k].waiting > 0) recovering.push(k);
    });
    recovering.sort(function(a, b) { return vantages[b].waiting - vantages[a].waiting; });

    return { vantages: vantages, order: keys, blindHosts: blindHosts,
             blindVantages: blindVantages, recovering: recovering };
}

// Stabile Farbe je Mess-Richtung: gleicher Schluessel -> gleicher Farbton, damit
// ein Standort immer dieselbe Faerbung traegt. Fester S/L (mittlerer Ton, in hell
// und dunkel als Overlay-Tint lesbar). 'server' bekommt ein neutrales Grau.
function _hueFor(key) {
    var h = 0;
    for (var i = 0; i < key.length; i++) { h = (h * 31 + key.charCodeAt(i)) >>> 0; }
    return h % 360;
}
function _colorFor(key) {
    if (key === 'server') return '#94a3b8';   // neutrales Slate
    return _hslToHex(_hueFor(key), 60, 50);
}
function _hslToHex(h, s, l) {
    s /= 100; l /= 100;
    var c = (1 - Math.abs(2 * l - 1)) * s;
    var x = c * (1 - Math.abs((h / 60) % 2 - 1));
    var m = l - c / 2;
    var r = 0, g = 0, b = 0;
    if (h < 60)      { r = c; g = x; }
    else if (h < 120){ r = x; g = c; }
    else if (h < 180){ g = c; b = x; }
    else if (h < 240){ g = x; b = c; }
    else if (h < 300){ r = x; b = c; }
    else             { r = c; b = x; }
    function hx(v) { var s2 = Math.round((v + m) * 255).toString(16); return s2.length === 1 ? '0' + s2 : s2; }
    return '#' + hx(r) + hx(g) + hx(b);
}

// ── An die Karte ───────────────────────────────────────────────────────────

var CLS = { tint: 'nt-pv-tint', blind: 'nt-pv-blind' };

function _clearClasses(cy) {
    if (!cy) return;
    cy.nodes('.' + CLS.tint).removeData('_pvColor').removeClass(CLS.tint);
    cy.nodes('.' + CLS.blind).removeClass(CLS.blind);
}

export function applyProxyView(cy) {
    if (!cy) return { blindVantages: [], blindHosts: [] };
    var nodes = cy.nodes('[!isGroup]').map(function(n) {
        return {
            id: n.id(),
            proxy_name: n.data('proxy_name'),
            proxy_group_name: n.data('proxy_group_name'),
            proxy_online: n.data('proxy_online'),
            proxy_group_online: n.data('proxy_group_online'),
            last_seen: n.data('last_seen')
        };
    });
    var r = analyseVantage(nodes);
    _clearClasses(cy);

    r.order.forEach(function(key) {
        var col = _colorFor(key);
        var blind = r.vantages[key].online === false;
        r.vantages[key].hosts.forEach(function(id) {
            var n = cy.getElementById(id);
            if (!n || !n.length) return;
            n.data('_pvColor', col);
            n.addClass(CLS.tint);
            if (blind) n.addClass(CLS.blind);
        });
    });

    _active = true;
    _banner(r, cy);
    return r;
}

export function clearProxyView(cy) {
    _clearClasses(cy);
    _removeBanner();
    _active = false;
    // Persistent aus — egal ob Toggle-Button oder "Beenden" im Banner.
    saveProxyView(false);
}

// Banner wie bei den anderen Analyse-Sichten: Inline-Styles an #nt-canvas-wrap,
// feste Farben (dark-mode-sicher), gestapelt unter vorhandenen Bannern.
function _removeBanner() {
    var b = document.getElementById('nt-pv-banner');
    if (b) b.remove();
}
function _banner(r, cy) {
    _removeBanner();
    var wrap = document.getElementById('nt-canvas-wrap');
    if (!wrap) return;
    var top = 12;
    ['nt-whatif-banner', 'nt-rc-banner', 'nt-incident-banner', 'nt-fc-banner'].forEach(function(id) {
        if (document.getElementById(id)) top += 40;
    });

    var nV = r.order.length;
    var hasBlind = r.blindVantages.length > 0;
    var b = document.createElement('div');
    b.id = 'nt-pv-banner';
    b.style.cssText = 'position:absolute;top:' + top + 'px;left:50%;transform:translateX(-50%);'
        + 'z-index:60;background:' + (hasBlind ? '#7f1d1d' : '#1e3a5f') + ';color:#fff;'
        + 'padding:7px 14px;border-radius:6px;font-size:12px;font-family:sans-serif;'
        + 'display:flex;align-items:center;gap:12px;max-width:92%;box-shadow:0 4px 16px rgba(0,0,0,0.3)';

    var span = document.createElement('span');
    span.textContent = t('pv.banner', { vantages: nV });
    b.appendChild(span);

    if (hasBlind) {
        var labels = r.blindVantages.map(function(k) {
            return r.vantages[k].label + ' (' + r.vantages[k].hosts.length + ')';
        }).join(', ');
        var hint = document.createElement('span');
        hint.style.cssText = 'opacity:0.95;border-left:1px solid rgba(255,255,255,0.35);padding-left:12px';
        hint.textContent = t('pv.blind', { n: r.blindHosts.length, where: labels });
        b.appendChild(hint);
    }

    // Erholung: ein Proxy ist wieder online, aber noch nicht alle seine Hosts
    // haben seitdem gemeldet. "<label> frisch/gesamt" je Richtung (bis zu zwei,
    // sonst "+N"), plus die Gesamtzahl der Wartenden.
    if (r.recovering && r.recovering.length) {
        var rl = r.recovering.slice(0, 2).map(function(k) {
            var v = r.vantages[k];
            return v.label + ' ' + v.fresh + '/' + (v.fresh + v.waiting);
        });
        if (r.recovering.length > 2) rl.push('+' + (r.recovering.length - 2));
        var totalWaiting = r.recovering.reduce(function(s, k) { return s + r.vantages[k].waiting; }, 0);
        var rh = document.createElement('span');
        rh.style.cssText = 'opacity:0.95;border-left:1px solid rgba(255,255,255,0.35);padding-left:12px';
        rh.textContent = t('pv.recovering', { n: totalWaiting, list: rl.join(', ') });
        b.appendChild(rh);
    }

    var btn = document.createElement('button');
    btn.textContent = t('pv.end');
    btn.style.cssText = 'background:rgba(255,255,255,0.15);border:1px solid rgba(255,255,255,0.4);'
        + 'color:#fff;border-radius:4px;padding:2px 10px;font-size:11px;cursor:pointer;font-family:inherit';
    btn.addEventListener('click', function() { clearProxyView(cy); });
    b.appendChild(btn);
    wrap.appendChild(b);
}
