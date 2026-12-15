// render-sites.js — Standortansicht: Hosts nach verschachtelten Hostgruppen
// gestaffelt (Land -> Stadt -> ... -> Gerätetyp), aufklappbar, mit Hostliste
// der Auswahl und Sprung in die Technik-Karte.
//
// WARUM DIESE QUELLE. MSPs organisieren Kundennetze ohnehin als Hostgruppen-
// Baum (`Kunden/München/Access`). Diese Pfade liegen je Node schon vor
// (`node.groups`, NodeBuilder baut sie aus den Zabbix-Hostgruppen) — kein neues
// Tag, kein Backend-Eingriff. Der Freitext `location` ist zu uneinheitlich, ein
// eigenes nt:site-Tag würde Arbeit auf die Kunden verlagern.
//
// ZWEI-EBENEN-DEDUP. Ein Host kann in mehreren verschachtelten Gruppen sein und
// erscheint dann unter JEDEM Pfad — gewollt. Im Hostzähler eines Teilbaums darf
// er aber nur EINMAL zählen, deshalb ist hostIds ein Set, nicht eine Länge.
//
// Wie render-mgmt: pure DOM (kein Cytoscape), theme-aware über isDark() mit
// neu berechneten Hex-Farben; tabs.js rendert den aktiven Tab beim Dark-Mode-
// Wechsel komplett neu. Nutzereingaben (Gruppennamen, Labels, IPs) gehen über
// textContent, nie über innerHTML — so greift no-unsanitized gar nicht erst.

import { isDark, clearWrap } from './utils.js';
import { statusLabel, statusColor, SEV_COL } from './severity.js';
import { t } from './i18n.js';
import { TYPE_ICON } from './icons.js';
import { NT_ICON_DS } from './nt-icons.js';
import { showCtx } from './context-menu.js';
import { showDetail } from './detail-panel.js';
import { hideMinimap } from './minimap.js';

// Sentinel-Segment für Hosts ohne verschachtelte Gruppe. Kein i18n-Text (die
// Baulogik bleibt sprachfrei und testbar); der Renderer bildet es auf
// t('sites.no_location') ab.
export const NO_LOCATION = '\u0000no-location';

// Lesbare Typ-Labels (dieselben Wörter wie render-table TYPE_LBL; die mit
// table.type.*-Schlüssel übersetzt). Bewusst zur Render-Zeit aufgelöst.
function typeLbl(type) {
    const map = {
        firewall: 'Firewall', router: 'Router', switch: 'Switch',
        wireless: 'WAP', server: 'Server', storage: 'Storage',
        hypervisor: 'Hypervisor', homeauto: 'Smart Home', mailserver: 'Mail',
        webserver: 'Web', container: 'Container', monitoring: 'Monitoring',
        linux: 'Linux', windows: 'Windows', macos: 'macOS',
        camera: t('table.type.camera'), printer: t('table.type.printer'),
        client: t('table.type.client'), ups: t('table.type.ups'),
        unknown: t('table.type.unknown')
    };
    return map[type] || (type || t('table.type.unknown'));
}

// ── Reine Baulogik ──────────────────────────────────────────────────────────
// buildSiteTree(nodes, { byType }) -> Wurzelknoten. Ein Knoten ist
//   { name, kind:'root'|'group'|'type', path:[seg], children:{key:node},
//     hostIds:Set, hosts:[node], maxSev, typeKey }.
// kind='type' ist die optionale Gerätetyp-Blattebene unter dem tiefsten
// Gruppensegment; byType:false lässt die Hosts direkt am Gruppenknoten hängen.

function newNode(name, kind, path) {
    return { name: name, kind: kind, path: path, children: {},
             hostIds: new Set(), hosts: [], maxSev: 0, typeKey: null };
}
function childNode(parent, key, name, kind, path) {
    if (!parent.children[key]) parent.children[key] = newNode(name, kind, path);
    return parent.children[key];
}
function bump(node, n) {
    node.hostIds.add(String(n.id));
    const s = n.severity || 0;
    if (s > node.maxSev) node.maxSev = s;
}

export function buildSiteTree(nodes, opts) {
    const byType = !(opts && opts.byType === false);
    const root = newNode('', 'root', []);
    (nodes || []).forEach(function(n) {
        if (!n || n.type === 'internet') return;   // Internet-Pseudoknoten ist kein Standort-Host
        const nested = (n.groups || []).filter(function(g) {
            return typeof g === 'string' && g.indexOf('/') >= 0;
        });
        const paths = nested.length ? nested : [NO_LOCATION];
        paths.forEach(function(g) {
            const segs = g === NO_LOCATION
                ? [NO_LOCATION]
                : g.split('/').map(function(s) { return s.trim(); }).filter(Boolean);
            if (!segs.length) return;
            let cur = root;
            bump(cur, n);
            const acc = [];
            segs.forEach(function(seg) {
                acc.push(seg);
                cur = childNode(cur, 'g:' + seg, seg, 'group', acc.slice());
                bump(cur, n);
            });
            if (byType) {
                const tk = n.type || 'unknown';
                const tn = childNode(cur, 't:' + tk, tk, 'type', cur.path.slice());
                tn.typeKey = tk;
                bump(tn, n);
                tn.hosts.push(n);
            } else {
                cur.hosts.push(n);
            }
        });
    });
    return root;
}

// Alle Hosts im Teilbaum, dedupliziert (ein Host unter mehreren Pfaden einmal).
function collectHosts(node, acc, seen) {
    node.hosts.forEach(function(h) {
        const id = String(h.id);
        if (!seen[id]) { seen[id] = 1; acc.push(h); }
    });
    Object.keys(node.children).forEach(function(k) { collectHosts(node.children[k], acc, seen); });
    return acc;
}

// Eindeutiger Schlüssel je Knoten (Typknoten teilt den Pfad mit seinem Eltern-
// Gruppenknoten, deshalb Kind + typeKey mit hinein).
function keyOf(node) {
    return node.kind === 'type'
        ? 't|' + node.path.join('/') + '|' + node.typeKey
        : 'g|' + node.path.join('/');
}

// Kinder sortiert: erst Gruppen (alphabetisch), dann Typknoten (worst-first).
function sortedChildren(node) {
    const groups = [], types = [];
    Object.keys(node.children).forEach(function(k) {
        const c = node.children[k];
        (c.kind === 'type' ? types : groups).push(c);
    });
    groups.sort(function(a, b) { return a.name.localeCompare(b.name); });
    types.sort(function(a, b) {
        return (b.maxSev - a.maxSev) || typeLbl(a.typeKey).localeCompare(typeLbl(b.typeKey));
    });
    return groups.concat(types);
}

// Suchquery für den Technik-Tab (query.js kennt group: und type:).
function siteQuery(node) {
    const grp = node.path.join('/');
    if (grp === NO_LOCATION || !grp) {
        return node.kind === 'type' ? 'type:' + node.typeKey : null;
    }
    const quoted = /[\s"]/.test(grp) ? '"' + grp.replace(/"/g, '') + '"' : grp;
    return node.kind === 'type'
        ? 'group:' + quoted + ' type:' + node.typeKey
        : 'group:' + quoted;
}

// ── Modul-State (überlebt Re-Render beim Dark-Mode-Wechsel) ──────────────────
let _wrap = null, _nodes = [], _edges = [];
let _tree = null, _byType = true;
const _expanded = {};         // keyOf -> true (aufgeklappt)
let _selectedKey = null;      // aktuell ausgewählter Knoten (Hostliste rechts)
const _byKey = {};            // keyOf -> node, pro paint() neu aufgebaut

// Kleines Typ-Icon (dieselben Tabler-Pfade wie auf der Karte), per DOM gebaut.
function typeIconSvg(type, color, size) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', color);
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.style.flexShrink = '0';
    const ds = NT_ICON_DS[TYPE_ICON[type] || 'server'] || NT_ICON_DS.server;
    for (let i = 0; i < ds.length; i++) {
        const path = document.createElementNS(NS, 'path');
        path.setAttribute('d', ds[i]);
        svg.appendChild(path);
    }
    return svg;
}

export function renderSites(wrap, nodes, edges) {
    // Vorherigen Tab-State aufräumen (wie render-mgmt): Cytoscape weg, Timer weg.
    if (window._ntCy)           { try { window._ntCy.destroy(); } catch (e) {} window._ntCy = null; }
    if (window._ntEdgeAnim)     { clearInterval(window._ntEdgeAnim);     window._ntEdgeAnim     = null; }
    if (window._ntRefreshTimer) { clearInterval(window._ntRefreshTimer); window._ntRefreshTimer = null; }
    if (window._ntMinimapTimer) { clearInterval(window._ntMinimapTimer); window._ntMinimapTimer = null; }
    window._ntToolbarDone = false;
    hideMinimap();
    clearWrap(wrap);

    // Technische KPI-Zeile ausblenden (gehört zum Tech-Tab, nicht hierher).
    const kpiRow = document.getElementById('nt-kpi');
    if (kpiRow) kpiRow.style.display = 'none';

    _wrap = wrap;
    _nodes = nodes || [];
    _edges = edges || [];
    _tree = buildSiteTree(_nodes, { byType: _byType });
    paint();
}

function paint() {
    const dark = isDark();
    const bg   = dark ? '#0d1117' : '#f0f2f5';
    const card = dark ? '#161b22' : '#ffffff';
    const text = dark ? '#e6edf3' : '#1e293b';
    const sub  = dark ? '#8b949e' : '#64748b';
    const bdr  = dark ? '#30363d' : '#e2e8f0';
    const selBg = dark ? '#1f6feb33' : '#dbeafe';

    for (const k in _byKey) delete _byKey[k];

    clearWrap(_wrap);

    const container = document.createElement('div');
    container.style.cssText = 'width:100%;height:100%;overflow:hidden;box-sizing:border-box;'
        + 'background:' + bg + ';display:flex;flex-direction:column';

    // Kopfzeile: Titel + Gesamtzahl + Toggle „Nach Typ gruppieren".
    const head = document.createElement('div');
    head.style.cssText = 'display:flex;align-items:center;gap:12px;padding:12px 18px;'
        + 'border-bottom:1px solid ' + bdr + ';flex-shrink:0';
    const title = document.createElement('div');
    title.style.cssText = 'font-size:13px;font-weight:700;color:' + text;
    title.textContent = t('tabs.sites');
    head.appendChild(title);
    const count = document.createElement('span');
    count.style.cssText = 'font-size:11px;font-weight:600;color:' + sub;
    count.textContent = t('sites.hosts', { n: _tree.hostIds.size });
    head.appendChild(count);

    const toggle = document.createElement('label');
    toggle.style.cssText = 'margin-left:auto;display:inline-flex;align-items:center;gap:6px;'
        + 'font-size:11px;font-weight:600;color:' + sub + ';cursor:pointer;user-select:none';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = _byType;
    cb.style.cssText = 'cursor:pointer';
    cb.addEventListener('change', function() {
        _byType = cb.checked;
        _selectedKey = null;
        _tree = buildSiteTree(_nodes, { byType: _byType });
        paint();
    });
    const tgLbl = document.createElement('span');
    tgLbl.textContent = t('sites.group_by_type');
    toggle.appendChild(cb);
    toggle.appendChild(tgLbl);
    head.appendChild(toggle);
    container.appendChild(head);

    // Zwei Spalten: Baum links, Hostliste rechts.
    const cols = document.createElement('div');
    cols.style.cssText = 'display:flex;flex:1;min-height:0';

    const treeCol = document.createElement('div');
    treeCol.style.cssText = 'flex:1;min-width:0;overflow:auto;padding:10px 6px 16px';
    const hostCol = document.createElement('div');
    hostCol.style.cssText = 'width:42%;max-width:560px;min-width:280px;overflow:auto;'
        + 'border-left:1px solid ' + bdr + ';padding:12px 14px 16px';

    const roots = sortedChildren(_tree);
    if (!roots.length) {
        const empty = document.createElement('div');
        empty.style.cssText = 'padding:18px;font-size:12px;color:' + sub;
        empty.textContent = t('sites.empty');
        treeCol.appendChild(empty);
    }
    roots.forEach(function(node) {
        renderTreeRow(node, 0, treeCol, { dark: dark, card: card, text: text, sub: sub, bdr: bdr, selBg: selBg });
    });

    renderHostPanel(hostCol, { dark: dark, card: card, text: text, sub: sub, bdr: bdr });

    cols.appendChild(treeCol);
    cols.appendChild(hostCol);
    container.appendChild(cols);
    _wrap.appendChild(container);
}

function renderTreeRow(node, depth, mount, c) {
    const key = keyOf(node);
    _byKey[key] = node;
    const hasChildren = Object.keys(node.children).length > 0;
    const isSel = _selectedKey === key;
    const sevCol = node.maxSev > 0 ? SEV_COL[node.maxSev] : (c.dark ? '#30363d' : '#cbd5e1');

    const row = document.createElement('div');
    row.style.cssText = 'display:flex;align-items:center;gap:7px;cursor:pointer;'
        + 'padding:5px 8px;border-radius:7px;'
        + 'padding-left:' + (8 + depth * 18) + 'px;'
        + (isSel ? 'background:' + c.selBg + ';' : '');

    // Aufklapp-Caret (nur wenn Kinder da sind).
    const caret = document.createElement('span');
    caret.style.cssText = 'width:12px;flex-shrink:0;color:' + c.sub + ';font-size:10px;'
        + 'transition:transform 0.1s;text-align:center';
    caret.textContent = hasChildren ? '▶' : '';
    if (hasChildren && _expanded[key]) caret.style.transform = 'rotate(90deg)';
    row.appendChild(caret);

    // Icon: Typknoten -> Gerätetyp-Glyph; Gruppenknoten -> Severity-Punkt.
    if (node.kind === 'type') {
        row.appendChild(typeIconSvg(node.typeKey, sevCol, 16));
    } else {
        const dot = document.createElement('span');
        dot.style.cssText = 'width:9px;height:9px;border-radius:50%;flex-shrink:0;background:' + sevCol;
        row.appendChild(dot);
    }

    const name = document.createElement('span');
    name.style.cssText = 'font-size:12px;color:' + c.text + ';white-space:nowrap;'
        + 'overflow:hidden;text-overflow:ellipsis';
    if (node.kind === 'type') {
        name.style.fontStyle = 'italic';
        name.textContent = typeLbl(node.typeKey);
    } else if (node.name === NO_LOCATION) {
        name.style.color = c.sub;
        name.textContent = t('sites.no_location');
    } else {
        name.textContent = node.name;
    }
    row.appendChild(name);

    const badge = document.createElement('span');
    badge.style.cssText = 'font-size:10px;font-weight:700;color:' + c.sub + ';background:'
        + (c.dark ? '#21262d' : '#eef2f6') + ';border-radius:9px;padding:1px 7px;flex-shrink:0';
    badge.textContent = String(node.hostIds.size);
    row.appendChild(badge);

    // „Auf Karte zeigen" — nur sinnvoll, wenn eine Query ableitbar ist.
    const q = siteQuery(node);
    if (q) {
        const mapBtn = document.createElement('button');
        mapBtn.type = 'button';
        mapBtn.title = t('sites.show_on_map');
        mapBtn.style.cssText = 'margin-left:4px;flex-shrink:0;border:none;background:transparent;'
            + 'cursor:pointer;color:' + c.sub + ';font-size:13px;padding:0 4px;line-height:1';
        mapBtn.textContent = '⌖';   // ⌖ Zielkreuz
        mapBtn.addEventListener('click', function(e) {
            e.stopPropagation();
            showOnMap(q);
        });
        row.appendChild(mapBtn);
    }

    row.addEventListener('mouseenter', function() {
        if (!isSel) row.style.background = c.dark ? '#161b22' : '#eef2f6';
    });
    row.addEventListener('mouseleave', function() {
        if (!isSel) row.style.background = '';
    });
    row.addEventListener('click', function() {
        _selectedKey = key;
        if (hasChildren) _expanded[key] = !_expanded[key];
        paint();
    });

    mount.appendChild(row);

    if (hasChildren && _expanded[key]) {
        sortedChildren(node).forEach(function(child) {
            renderTreeRow(child, depth + 1, mount, c);
        });
    }
}

function renderHostPanel(mount, c) {
    const node = _selectedKey ? _byKey[_selectedKey] : null;
    if (!node) {
        const hint = document.createElement('div');
        hint.style.cssText = 'font-size:12px;color:' + c.sub + ';padding:6px 2px';
        hint.textContent = t('sites.pick_hint');
        mount.appendChild(hint);
        return;
    }

    const header = document.createElement('div');
    header.style.cssText = 'font-size:12px;font-weight:700;color:' + c.text + ';margin-bottom:10px;'
        + 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
    const label = node.kind === 'type'
        ? (node.path.join(' / ') + ' / ' + typeLbl(node.typeKey))
        : (node.name === NO_LOCATION ? t('sites.no_location') : node.path.join(' / '));
    header.textContent = label;
    header.title = label;
    mount.appendChild(header);

    const hosts = collectHosts(node, [], {});
    hosts.sort(function(a, b) {
        return (b.severity || 0) - (a.severity || 0)
            || (a.label || '').localeCompare(b.label || '');
    });

    hosts.forEach(function(h) {
        const col = statusColor(h);
        const lab = statusLabel(h, t('table.type.ghost'));

        const rowEl = document.createElement('div');
        rowEl.style.cssText = 'display:flex;align-items:center;gap:9px;padding:7px 9px;'
            + 'border:1px solid ' + c.bdr + ';border-left:3px solid ' + col + ';border-radius:7px;'
            + 'margin-bottom:6px;cursor:pointer;background:' + c.card;

        rowEl.appendChild(typeIconSvg(h.type, col, 17));

        const mid = document.createElement('div');
        mid.style.cssText = 'min-width:0;flex:1';
        const nm = document.createElement('div');
        nm.style.cssText = 'font-size:12px;font-weight:600;color:' + c.text
            + ';white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
        nm.textContent = h.label || h.host || String(h.id);
        nm.title = nm.textContent;
        mid.appendChild(nm);
        const meta = document.createElement('div');
        meta.style.cssText = 'font-size:10px;color:' + c.sub + ';margin-top:1px';
        meta.textContent = [typeLbl(h.type), h.ip || ''].filter(Boolean).join('  ·  ');
        mid.appendChild(meta);
        rowEl.appendChild(mid);

        const pill = document.createElement('span');
        pill.style.cssText = 'flex-shrink:0;display:inline-flex;align-items:center;gap:5px;'
            + 'padding:2px 8px;border-radius:10px;font-size:10px;font-weight:700;'
            + 'background:' + col + '1a;color:' + col;
        const pdot = document.createElement('span');
        pdot.style.cssText = 'width:7px;height:7px;border-radius:50%;background:' + col;
        pill.appendChild(pdot);
        const plbl = document.createElement('span');
        plbl.textContent = lab;
        pill.appendChild(plbl);
        rowEl.appendChild(pill);

        rowEl.addEventListener('contextmenu', function(e) {
            e.preventDefault();
            showCtx(e.clientX, e.clientY, h);
        });
        rowEl.addEventListener('click', function() {
            const pnl = document.getElementById('nt-detail');
            if (pnl) showDetail(pnl, h, {
                getElementById: function() {
                    return {
                        data: function() { return {}; },
                        connectedEdges: function() { return { forEach: function() {} }; }
                    };
                }
            });
        });

        mount.appendChild(rowEl);
    });
}

// Technik-Karte öffnen und das vorhandene Suchfeld mit der Query füllen —
// der bestehende Filter (query.js) grenzt die Karte dann auf die Auswahl ein.
// setFocus/applyHighlight sind einzel-host-basiert und hier bewusst nicht
// genutzt; der Suchfilter ist der einzige Weg, die Karte auf eine Host-MENGE
// einzuschränken.
function showOnMap(query) {
    const ld = window._ntLastData || {};
    if (window.switchTab) {
        window.switchTab('tech', _wrap, ld.nodes || _nodes, ld.edges || _edges, ld.url || '');
    }
    // Das Suchfeld baut die Toolbar erst beim Tech-Render — ein paar Versuche,
    // bis es da ist.
    let tries = 0;
    (function trySet() {
        const si = document.getElementById('nt-search-input');
        if (si) {
            si.value = query;
            si.dispatchEvent(new Event('input', { bubbles: true }));
            return;
        }
        if (tries++ < 20) setTimeout(trySet, 50);
    })();
}
