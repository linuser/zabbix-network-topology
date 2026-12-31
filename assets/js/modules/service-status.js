// service-status.js — echten Zabbix-IT-Service-Status (service.get) nachladen und
// als farbigen Chip rendern. REICHERT den tag-basierten Service-Fokus nur an; die
// Mitgliedschaft bleibt bei nt:service. Eine Quelle fuer Banner UND Detailpanel.
//
// Abbildung bewusst NICHT ueber SEV_LBL[0]: service.status -1=OK, 0=nicht
// klassifiziert, 1..5=Severity. SEV_LBL[0]="Normal" wuerde einen nicht-
// klassifizierten Problemzustand als "Normal" (wie OK) ausgeben — dieselbe
// false-green-Falle, die der Ghost-/reachable-Pfad schon vermeidet.

import { t } from './i18n.js';
import { fetchJson } from './http.js';
import { SEV_COL, SEV_LBL } from './severity.js';

// Base-Path-Detektion wie im Detailpanel/Kontextmenue (Zabbix laeuft unter /,
// /zabbix/ oder anderem Prefix).
function zbxUrl(action) {
    const p = window.location.pathname;
    const i = p.indexOf('/zabbix.php');
    const base = i > 0 ? p.substring(0, i + 1) : '/';
    return window.location.origin + base + 'zabbix.php?action=' + action;
}

// Status fuer eine Label-Liste holen. Promise -> { "<label>": {matched,status,name} }.
// Dedup (case-insensitiv), leere raus; leere Liste -> kein Call.
export function fetchServiceStatus(labels) {
    const uniq = [];
    const seen = {};
    (labels || []).forEach(function(l) {
        const s = String(l);
        const k = s.toLowerCase();
        if (s && !seen[k]) { seen[k] = true; uniq.push(s); }
    });
    if (!uniq.length) return Promise.resolve({});
    let url = zbxUrl('network.topology.servicestatus');
    uniq.forEach(function(l) { url += '&labels%5B%5D=' + encodeURIComponent(l); });
    return fetchJson(url).then(function(resp) {
        return (resp && resp.services) || {};
    });
}

// Reine Abbildung status -> { matched, label, color }. Ausgelagert, damit
// ci:frontend genau die false-green-Grenze ohne DOM pruefen kann: -1 -> "OK"
// (gruen), 0 -> "Not classified" (NICHT "Normal"=SEV_LBL[0]), 1..5 -> Severity,
// kein Treffer -> "No linked service". Exportiert fuer den Gate.
export function serviceStatusText(info) {
    if (!info || !info.matched) {
        return { matched: false, label: t('servicestatus.none'), color: null };
    }
    const st = info.status | 0;
    if (st < 0)        return { matched: true, label: t('servicestatus.ok'),           color: SEV_COL[0] };
    if (st === 0)      return { matched: true, label: t('servicestatus.unclassified'), color: '#94a3b8' };
    const i = Math.min(5, st);
    return { matched: true, label: SEV_LBL[i], color: SEV_COL[i] };
}

// Status-Chip (DOM): farbiger Punkt + Text. onDark=true im Banner (dunkler Grund)
// -> heller Text; sonst themed. Kein Treffer -> "No linked service" gedaempft,
// nie ein gruenes OK vorgetaeuscht.
export function serviceStatusChip(info, onDark) {
    const span = document.createElement('span');
    span.style.cssText = 'display:inline-flex;align-items:center;gap:5px;font-size:11px;'
        + (onDark ? 'color:#fff' : 'color:var(--nt-text,#1e293b)');

    const s = serviceStatusText(info);
    const dotColor = s.color || (onDark ? 'rgba(255,255,255,0.5)' : 'var(--nt-sub,#94a3b8)');

    const dot = document.createElement('span');
    dot.style.cssText = 'width:8px;height:8px;border-radius:50%;flex-shrink:0;background:' + dotColor;
    span.appendChild(dot);
    const txt = document.createElement('span');
    // "Status: <x>" nur bei Treffer; sonst nur der gedaempfte Hinweis.
    txt.textContent = s.matched ? (t('servicestatus.label') + ' ' + s.label) : s.label;
    span.appendChild(txt);
    return span;
}
