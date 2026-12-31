// focus-mode.js — per-host focus with a hop limit ("show me the core switch
// and everything up to N hops around it").
//
// In large environments (thousands of hosts) the full map is unreadable and
// the force layout unaffordable. The focus filters the raw data BEFORE the
// Cytoscape build: right-click a host → "Focus: N hops" → depth-limited BFS
// over LLDP/CDP, hosts and manual edges, everything outside is dropped.
// Cytoscape only lays out the neighbourhood — exactly what makes the map
// readable AND fast again.
//
// The filter runs at the very top of render() (render-tech.js), BEFORE
// group-view aggregation, internet cloud and ghost injection. Consequences:
//   - the internet cloud only attaches to firewalls/routers inside the focus
//   - ghosts appear as leaves on focus hosts (strictly speaking one hop
//     more — intentional: "what hangs off this?" is the focus question)
//   - the KPI row counts the focus subset, the banner states the ratio
//     ("34 of 2180 hosts")
//
// Lifecycle mirrors whatif.js: module state (no localStorage — a reload
// shows the full map again), banner with an exit, ESC ends it (toolbar.js),
// re-render via injected callback (avoids circular imports, same pattern
// as setResolveAggregateCallback).

import { t } from './i18n.js';
import { loadLinks } from './storage.js';
import { edgeEnds } from './utils.js';
import { fetchServiceStatus, serviceStatusChip } from './service-status.js';

const MIN_HOPS = 1;
const MAX_HOPS = 6;

let _focusId   = null;   // host id in focus (string) or null
let _focusHops = 1;
// Service focus runs in PARALLEL to the single-host focus but is mutually
// exclusive with it: a set of host ids (the hosts carrying the same nt:service
// tag) plus the switch that connects them. Null when no service is focused.
// Kept separate from _focusId so the hop +/- buttons and the per-host BFS stay
// untouched — a service focus is "these hosts and what links them", not "n hops
// around one host".
let _serviceIds   = null;   // string[] of host ids, or null
let _serviceLabel = '';
// Stats of the last filter run — the banner is built in render() AFTER the
// wrap cleanup and needs the numbers from before.
let _lastStats = { shown: 0, total: 0, label: '' };

// Max connecting nodes pulled in beyond the service hosts themselves. Reiner
// Anti-Fan-out-Deckel, KEINE erwartete Grenze: ein Verbindungsknoten (≥2
// Mitglieds-Nachbarn) ist genau das Erwuenschte, nicht das Pathologische. Darum
// grosszuegig — bei zu kleinem Wert fiele in einem Dienst mit sehr vielen
// Switches ausgerechnet der Switch weg, der zwei Mitglieder verbindet, und die
// stuenden dann unverbunden da. 512 deckt jeden realistischen Dienst; der Deckel
// greift nur noch gegen echte Entgleisung.
const MAX_SERVICE_CONNECTORS = 512;

// Re-render callback, injected from network-topology.js.
let _rerender = null;
export function setFocusRenderCallback(fn) { _rerender = fn; }

// isFocusActive() stays the single truth the whole render pipeline guards on
// (position-save suppression, banner, KPI subset): it is true for EITHER focus
// kind, so none of those call sites need to learn about service focus.
export function isFocusActive()        { return _focusId !== null || _serviceIds !== null; }
export function isServiceFocusActive() { return _serviceIds !== null; }
export function getFocusId()           { return _focusId; }
export function getFocusHops()         { return _focusHops; }
// Host-IDs des aktiven Service-Fokus (Kopie) oder null — fuer den Deeplink,
// der die Menge (IDs, nie den Service-Namen) in die URL schreibt.
export function getServiceFocusIds()   { return _serviceIds ? _serviceIds.slice() : null; }

export function setFocus(hostId, hops) {
    _focusId   = String(hostId);
    _focusHops = Math.min(MAX_HOPS, Math.max(MIN_HOPS, hops | 0));
    _serviceIds = null;   // host focus replaces a service focus
    _serviceLabel = '';
    if (_rerender) _rerender();
}

// Focus the hosts of one service (by nt:service label). Mutually exclusive with
// the single-host focus. An empty/one-host set is still a valid focus — the
// filter reports how many were actually found in the current data.
export function setServiceFocus(hostIds, label) {
    _serviceIds   = (hostIds || []).map(String);
    _serviceLabel = String(label || '');
    _focusId      = null;
    if (_rerender) _rerender();
}

export function clearFocus() {
    if (_focusId === null && _serviceIds === null) return;
    _focusId = null;
    _serviceIds = null;
    _serviceLabel = '';
    _removeBanner();
    if (_rerender) _rerender();
}

// Discard the state WITHOUT a re-render — for the "focus host disappeared
// from the data" case, which is detected in the middle of render(). A
// re-render from there would recurse; the running render simply shows the
// full map.
export function dropFocus() {
    _focusId = null;
    _serviceIds = null;
    _serviceLabel = '';
    _removeBanner();
}

function _changeHops(delta) {
    const next = Math.min(MAX_HOPS, Math.max(MIN_HOPS, _focusHops + delta));
    if (next === _focusHops) return;
    _focusHops = next;
    if (_rerender) _rerender();
}

// Depth-limited BFS over the RAW arrays (before Cytoscape). Traverses
// LLDP/CDP edges, hosts edges (hypervisor→VM counts as a hop) and the
// manual links from storage.js — those are real topology, drawn by the
// user, and must not tear the focus apart.
//
// Does not mutate the inputs. Returns:
//   { found: false }                            focus host not in the data
//   { found: true, nodes, edges, shown, total } filtered subset
// ── Service focus: the pure rule ───────────────────────────────────────────
// REIN (kein DOM, kein Storage): gegeben die Knoten, die Kanten, die manuellen
// Links und die Service-Host-Menge → die sichtbare Knoten-Id-Menge.
//
//   sichtbar = S ∪ { n ∉ S : n ist zu ≥2 Mitgliedern von S direkt benachbart }
//
// Das ≥2 ist der ganze Trick: der Switch, an dem die Service-Hosts haengen,
// verbindet mindestens zwei von ihnen und kommt dazu; ein Switch, an dem nur
// EIN Service-Host haengt, ist nicht "der verbindende" und bleibt draussen.
// Kein Hop-BFS — die Service-Semantik ist "die Hosts und was sie verbindet".
// Exportiert, damit ci:frontend dieselbe Regel prueft, die die Karte filtert.
export function computeServiceVisible(nodes, edges, links, serviceIds) {
    const known = {};
    (nodes || []).forEach(function(n) { known[String(n.id)] = true; });

    const want = {};
    (serviceIds || []).forEach(function(id) { if (known[String(id)]) want[String(id)] = true; });

    const adj = {};
    function link(a, b) {
        (adj[a] = adj[a] || {})[b] = true;
        (adj[b] = adj[b] || {})[a] = true;
    }
    (edges || []).forEach(function(e) {
        const ends = edgeEnds(e), s = ends[0], tg = ends[1];
        if (!s || !tg || s === tg || !known[s] || !known[tg]) return;
        link(s, tg);
    });
    (links || []).forEach(function(l) {
        const s = String(l.s), tg = String(l.t);
        if (s === tg || !known[s] || !known[tg]) return;
        link(s, tg);
    });

    const visible = {};
    Object.keys(want).forEach(function(id) { visible[id] = true; });

    // Verbindende Knoten: zu ≥2 Service-Hosts benachbart, selbst kein Mitglied.
    let added = 0;
    Object.keys(adj).forEach(function(id) {
        if (want[id] || visible[id]) return;
        let touches = 0;
        const nbrs = adj[id];
        for (const nb in nbrs) { if (want[nb]) { touches++; if (touches >= 2) break; } }
        if (touches >= 2 && added < MAX_SERVICE_CONNECTORS) { visible[id] = true; added++; }
    });

    return { ids: visible, members: Object.keys(want).length };
}

function filterToFocusSet(nodes, edges) {
    const vis = computeServiceVisible(nodes, edges, loadLinks(), _serviceIds);
    if (vis.members === 0) return { found: false };   // kein Service-Host in den Daten

    const fNodes = nodes.filter(function(n) { return vis.ids[String(n.id)]; });
    const fEdges = (edges || []).filter(function(e) {
        const ends = edgeEnds(e);
        return vis.ids[ends[0]] && vis.ids[ends[1]];
    });

    _lastStats = { shown: fNodes.length, total: nodes.length, label: _serviceLabel };
    return { found: true, nodes: fNodes, edges: fEdges, shown: fNodes.length, total: nodes.length };
}

export function filterToFocus(nodes, edges) {
    if (_serviceIds !== null) return filterToFocusSet(nodes, edges);
    const focusId = _focusId;
    const known = {};
    let focusNode = null;
    nodes.forEach(function(n) {
        const id = String(n.id);
        known[id] = true;
        if (id === focusId) focusNode = n;
    });
    if (!focusNode) return { found: false };

    const adj = {};
    function link(a, b) {
        (adj[a] = adj[a] || []).push(b);
        (adj[b] = adj[b] || []).push(a);
    }
    (edges || []).forEach(function(e) {
        const ends = edgeEnds(e), s = ends[0], tg = ends[1];
        if (!s || !tg || s === tg || !known[s] || !known[tg]) return;
        link(s, tg);
    });
    loadLinks().forEach(function(l) {
        const s = String(l.s), tg = String(l.t);
        if (s === tg || !known[s] || !known[tg]) return;
        link(s, tg);
    });

    // depth[id] = hop distance to the focus host; only expand up to _focusHops.
    const depth = {};
    depth[focusId] = 0;
    const queue = [focusId];
    while (queue.length) {
        const cur = queue.shift();
        const d = depth[cur];
        if (d >= _focusHops) continue;
        (adj[cur] || []).forEach(function(nb) {
            if (depth[nb] !== undefined) return;
            depth[nb] = d + 1;
            queue.push(nb);
        });
    }

    const fNodes = nodes.filter(function(n) { return depth[String(n.id)] !== undefined; });
    const fEdges = (edges || []).filter(function(e) {
        const ends = edgeEnds(e), s = ends[0], tg = ends[1];
        return depth[s] !== undefined && depth[tg] !== undefined;
    });

    _lastStats = {
        shown: fNodes.length,
        total: nodes.length,
        label: focusNode.label || focusNode.host || focusId
    };
    return { found: true, nodes: fNodes, edges: fEdges, shown: fNodes.length, total: nodes.length };
}

// ── Banner: make the running focus visible + change hops + exit ────────────
// Called by render() after the wrap cleanup (which also removes a stale
// banner — hence rebuilt from scratch every time).
function _removeBanner() {
    const b = document.getElementById('nt-focus-banner');
    if (b) b.remove();
}

export function renderFocusBanner(wrap) {
    _removeBanner();
    // Banner bei BEIDEN Fokus-Arten — nicht nur Einzelhost. Der Service-Fokus
    // hat _focusId === null, aber _serviceIds gesetzt; die alte Bedingung hat
    // seinen Banner verschluckt.
    if ((_focusId === null && _serviceIds === null) || !wrap) return;

    const banner = document.createElement('div');
    banner.id = 'nt-focus-banner';
    banner.style.cssText = 'position:absolute;top:12px;left:50%;transform:translateX(-50%);'
        + 'z-index:60;background:#1e3a8a;color:#fff;padding:7px 14px;border-radius:6px;'
        + 'font-size:12px;font-family:sans-serif;display:flex;align-items:center;gap:10px;'
        + 'box-shadow:0 4px 16px rgba(0,0,0,0.3)';

    const txt = document.createElement('span');
    txt.textContent = _serviceIds !== null
        ? t('focus.service.banner', {
            service: _lastStats.label,
            shown:   _lastStats.shown,
            total:   _lastStats.total
        })
        : t('focus.banner', {
            host:  _lastStats.label,
            hops:  _focusHops === 1 ? t('focus.hop_one') : t('focus.hop_n', { n: _focusHops }),
            shown: _lastStats.shown,
            total: _lastStats.total
        });
    banner.appendChild(txt);

    // Service-Fokus: den ECHTEN IT-Service-Status (service.get) nachladen und als
    // Chip zwischen Text und Exit zeigen. Reichert nur an — die Mitgliedschaft
    // bleibt tag-basiert. Platzhalter sofort, Fuellung async; ein spaeter
    // ersetzter Banner bekommt beim naechsten Render seinen eigenen Chip.
    if (_serviceIds !== null && _lastStats.label) {
        const chipWrap = document.createElement('span');
        chipWrap.style.cssText = 'display:inline-flex;align-items:center';
        banner.appendChild(chipWrap);
        const wantLabel = _lastStats.label;
        fetchServiceStatus([wantLabel]).then(function(map) {
            const info = map[wantLabel] || null;
            chipWrap.appendChild(serviceStatusChip(info, true));
        }, function() { /* kein Status -> Banner bleibt ohne Chip */ });
    }

    const btnCss = 'background:rgba(255,255,255,0.15);border:1px solid rgba(255,255,255,0.4);'
        + 'color:#fff;border-radius:4px;padding:2px 10px;font-size:11px;cursor:pointer;'
        + 'font-family:inherit';
    // Hop +/- nur beim Einzelhost-Fokus: beim Service-Fokus gibt es keine
    // Hop-Tiefe (die Auswahl ist die Host-Menge, nicht ein Radius).
    if (_serviceIds === null) {
        [['−', t('focus.minus.tip'), -1], ['+', t('focus.plus.tip'), +1]].forEach(function(def) {
            const b = document.createElement('button');
            b.textContent = def[0];
            b.title = def[1];
            b.style.cssText = btnCss;
            b.addEventListener('click', function() { _changeHops(def[2]); });
            banner.appendChild(b);
        });
    }

    const end = document.createElement('button');
    end.textContent = t('focus.end');
    end.style.cssText = btnCss;
    end.addEventListener('click', function() { clearFocus(); });
    banner.appendChild(end);

    wrap.appendChild(banner);
}
