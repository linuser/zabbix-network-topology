// conflict-layer.js — IP-Konflikt-/Impersonation-Overlay auf der Technical Map.
//
// Die Karte (network.topology.data) zeigt bei einem IP-Diebstahl nur das
// SYMPTOM: der bestohlene Host ist rot/down, weil Zabbix ihn per ICMP nicht
// mehr erreicht (eine fremde MAC antwortet auf seine IP). Die DIAGNOSE —
// "jemand antwortet auf die IP dieses Geraets" — lebte bisher nur im
// Alarm-Pfad (network.topology.presence -> Sender -> Trapper -> Trigger).
//
// Diese Ebene holt dieselbe presence-Action (EINE Quelle fuer Alarm UND Karte)
// und markiert den betroffenen Knoten: ein Halo + das Detail im Panel. Anders
// als rings/expected liegt die Liste NICHT in der Hauptantwort, sondern wird
// async geholt — wie guess-links. Reine Darstellung, keine Layout-Abhaengigkeit;
// AUS wird die Markierung entfernt, nie neu gerechnet.
//
// Markiert werden IMPERSONATIONEN (fremde MAC auf der IP eines ueberwachten
// Hosts) — die tragen ein Opfer (victim = hostid). Die symmetrischen
// ip_conflicts (eine IP, >=2 MACs in einer Gruppe) haben keinen bestimmten
// Host und werden hier nicht am Knoten gezeigt.

import { fetchJson } from './http.js';

const CONFLICT_CLASS = 'nt-ip-conflict';

let _seq = 0;   // Race-Guard: ein spaeter Fetch darf einen neueren nicht ueberschreiben

export function clearConflicts(cy) {
    if (!cy) return;
    try {
        cy.nodes('.' + CONFLICT_CLASS).forEach(function(n) {
            n.removeData('_ipConflict');
            n.removeClass(CONFLICT_CLASS);
        });
    } catch (e) {}
}

/**
 * Reiner Data-Join (ohne cy/DOM, fuer ci:frontend testbar): Impersonationen +
 * ein hasNode(id)-Praedikat -> Map hostid -> [{ip, by:[...], expected}, ...].
 * Nur Opfer, die in der Ansicht liegen; mehrere Konflikte je Host werden
 * aggregiert (ein Router kann mehrere IPs tragen). Zeilen ohne victim/ip
 * werden uebersprungen.
 */
export function conflictVictims(impersonations, hasNode) {
    const out = {};
    if (!Array.isArray(impersonations)) return out;
    impersonations.forEach(function(x) {
        if (!x) return;
        const victim = String(x.victim || '');
        const ip     = String(x.ip || '');
        if (!victim || !ip) return;
        if (!hasNode(victim)) return;              // Opfer nicht in der Ansicht
        const by = Array.isArray(x.by) ? x.by.map(String) : [];
        if (!out[victim]) out[victim] = [];
        out[victim].push({ ip: ip, by: by, expected: String(x.expected || '') });
    });
    return out;
}

/**
 * Overlay anwenden: die Impersonationen der aktuellen Gruppen holen und die
 * betroffenen Knoten markieren (Klasse + _ipConflict-Daten fuers Detail-Panel).
 * Scope = die ausgewaehlten Gruppen (wie der Rest der Karte). Ein Fehler/leere
 * Antwort markiert schlicht nichts. onDone (optional) wird nach dem Anwenden
 * gerufen — damit ein offenes Detail-Panel neu rendern kann.
 */
export function applyConflicts(cy, onDone) {
    if (!cy) return;
    clearConflicts(cy);

    const cfg = (typeof window !== 'undefined' && window.NT_CONFIG) || {};
    const groupids = cfg.selected_groupids || [];

    const base = (function() {
        const p = window.location.pathname;
        const i = p.indexOf('/zabbix.php');
        return i > 0 ? p.substring(0, i + 1) : '/';
    })();
    const params = new URLSearchParams();
    params.append('action', 'network.topology.presence');
    groupids.forEach(function(g) { params.append('groupids[]', String(g)); });
    const url = base + 'zabbix.php?' + params.toString();

    const mySeq = ++_seq;
    fetchJson(url, { credentials: 'same-origin', headers: { 'X-Requested-With': 'XMLHttpRequest' } })
        .then(function(resp) {
            if (mySeq !== _seq) return;                 // ein neuerer Lauf hat uebernommen
            if (!resp || typeof resp !== 'object') return;
            const victims = conflictVictims(resp.impersonations, function(id) {
                return !cy.getElementById(id).empty();
            });
            Object.keys(victims).forEach(function(hid) {
                const n = cy.getElementById(hid);
                if (n.empty()) return;
                n.data('_ipConflict', victims[hid]);
                n.addClass(CONFLICT_CLASS);
            });
            if (typeof onDone === 'function') { try { onDone(); } catch (e) {} }
        })
        .catch(function() { /* still: die Markierung, die nicht kommt, fehlt niemandem */ });
}
