// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
//
// NT Neighbours Widget — ein Host und die Geraete, die direkt an ihm haengen:
// je Kabel eine Zeile mit Nachbar, lokalem Port, Link-Speed und -Auslastung,
// Traffic und Status. Beantwortet „zeig mir diesen Switch und was dranhaengt"
// direkt am Host. Es liest dieselben Daten wie die Karte ueber
// window.NtWidgetData(hostid-Modus) → network.topology.data mit hostid + hops=1,
// und baut die Liste aus den Kanten, die den Host beruehren. Eine Liste, KEIN
// Graph — fuer den Graphen ist die Karte da (ROADMAP: der Ein-Hop-Fall ist eine
// Liste, ein Zehntel des ES5-Aufwands eines eingebetteten Cytoscape).
//
// ES5 (kein Template-Literal, kein Spread, keine Pfeilfunktion, var statt const/
// let) — der jsLoader von Zabbix verlangt es. NtFetchJson/NtTheme/NtWidgetData
// werden aus tools/widget-shared.js hierher erzeugt (ci:parity bewacht das);
// nicht von Hand bearbeiten.

// ERZEUGT aus tools/widget-shared.js — dort bearbeiten, nicht hier.
if (!window.NtFetchJson) {
    window.NtFetchJson = function (url, opts) {
        return fetch(url, opts).then(
            function (r) {
                var s = r.status;
                if (!r.ok) {
                    if (s === 502 || s === 503 || s === 504) {
                        throw new Error('The server did not answer in time (HTTP ' + s + '). The request was probably too large \u2014 select fewer host groups.');
                    }
                    // Auf einem Dashboard faellt eine abgelaufene Sitzung
                    // zuerst hier auf: die Kacheln laden im Hintergrund weiter,
                    // waehrend niemand mehr angemeldet ist.
                    if (s === 401 || s === 403) {
                        throw new Error('No permission for this request any more (HTTP ' + s + '). Usually the session has expired \u2014 reload the page and sign in again.');
                    }
                    throw new Error('The server answered with HTTP ' + s + (r.statusText ? ' ' + r.statusText : ''));
                }
                return r.text().then(function (body) {
                    try {
                        return JSON.parse(body);
                    } catch (e) {
                        // Der Anfang der Antwort sagt, wo man nachsieht: nginx,
                        // Anmeldeseite oder PHP-Fatal. Spitze Klammern fallen
                        // weg, der Text kann in einer Kachel landen.
                        var anf = String(body).replace(/[<>&"']/g, ' ').replace(/\s+/g, ' ').replace(/^ /, '').substring(0, 60);
                        throw new Error('The server sent a web page instead of data \u2014 the session may have expired, or PHP failed. Reload the page.'
                            + (anf ? ' The answer began with: ' + anf : ''));
                    }
                });
            },
            function () {
                throw new Error('The server could not be reached. Check the network connection and reload the page.');
            }
        );
    };
}

// ERZEUGT aus tools/widget-shared.js — dort bearbeiten, nicht hier.
if (!window.NtTheme) {
    window.NtTheme = {
        isDark: function (el) {
            try {
                var node = el || document.body;
                while (node && node.nodeType === 1) {
                    var bg = window.getComputedStyle(node).backgroundColor || '';
                    var m = bg.replace(/\s/g, '').match(/^rgba?\((\d+),(\d+),(\d+)(?:,([0-9.]+))?\)$/i);
                    if (m) {
                        var a = m[4] === undefined ? 1 : parseFloat(m[4]);
                        if (a > 0.1) {
                            var lin = function (v) {
                                v = parseInt(v, 10) / 255;
                                return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
                            };
                            var L = 0.2126 * lin(m[1]) + 0.7152 * lin(m[2]) + 0.0722 * lin(m[3]);
                            return L < 0.4;
                        }
                    }
                    node = node.parentNode;
                }
            } catch (e) {}
            return false;
        },
        palette: function (dark) {
            // sev[] ist die Severity-Skala (Normal, Info, Warning, Average,
            // High, Disaster) fuer Punkte/Balken in Topology- und Table-Widget.
            // head = Kopfzeilen-/Flaechenton eine Stufe von surface abgesetzt.
            return dark ? {
                text:    '#e6edf3',
                ok:      '#4ade80',
                warn:    '#fbbf24',
                bad:     '#fb923c',
                crit:    '#fca5a5',
                link:    '#a78bfa',
                accent:  '#58a6ff',
                ghost:   '#8b949e',
                sub:     '#8b949e',
                subSoft: '#6e7681',
                border:  '#30363d',
                track:   '#21262d',
                surface: '#161b22',
                head:    '#1c2128',
                sev:     ['#4ade80', '#22d3ee', '#fbbf24', '#fb923c', '#f87171', '#dc2626']
            } : {
                text:    '#1f2c33',
                ok:      '#166534',
                warn:    '#92400e',
                bad:     '#c2410c',
                crit:    '#9c1a25',
                link:    '#7c3aed',
                accent:  '#0275b8',
                ghost:   '#64748b',
                sub:     '#64748b',
                subSoft: '#94a3b8',
                border:  '#dfe4e7',
                track:   '#eef2f5',
                surface: '#f8fafc',
                head:    '#f1f5f9',
                sev:     ['#16a34a', '#0891b2', '#ca8a04', '#ea580c', '#dc2626', '#991b1b']
            };
        }
    };
}

// ERZEUGT aus tools/widget-shared.js — dort bearbeiten, nicht hier.
if (!window.NtWidgetData) {
    window.NtWidgetData = (function () {
        var cache = {};
        var TTL   = 15000;

        return function (groupids, opts) {
            // opts.hostid + opts.hops: Host-Modus (ein Host und seine N-Hop-
            // Nachbarschaft) statt Hostgruppen — die Data-Action kann das schon
            // (hostid schlaegt groupids), nur NtWidgetData brauchte den Weg.
            // Das NT-Neighbours-Widget nutzt ihn, die uebrigen rufen weiter
            // NtWidgetData(groupids) ohne opts.
            opts = opts || {};
            var hostid = opts.hostid ? String(opts.hostid) : '';
            var hops = opts.hops ? parseInt(opts.hops, 10) : 0;
            if (!(hops > 0)) hops = 1;

            var ids = (groupids || []).map(String).sort();
            var key = hostid ? ('h:' + hostid + ':' + hops) : ids.join(',');
            var now = new Date().getTime();
            var hit = cache[key];

            if (hit && (now - hit.t) < TTL) {
                return hit.p;
            }

            var params = new URLSearchParams();
            params.append('action', 'network.topology.data');
            if (hostid) {
                params.append('hostid', hostid);
                params.append('hops', String(hops));
            } else {
                for (var i = 0; i < ids.length; i++) {
                    params.append('groupids[]', ids[i]);
                }
            }
            // Widgets haben keinen View-Controller und bekommen manuelle
            // Verbindungen sonst nie zu sehen — das Hauptmodul zaehlte sie mit,
            // die Widgets nicht. Server liefert nur die GETEILTE Ebene.
            params.append('manual_links', '1');

            var p = window.NtFetchJson('zabbix.php?' + params.toString(), {
                credentials: 'same-origin',
                headers: { 'X-Requested-With': 'XMLHttpRequest' }
            });

            p.catch(function () {
                if (cache[key] && cache[key].p === p) { delete cache[key]; }
            });

            cache[key] = { t: now, p: p };
            return p;
        };
    })();
}

class WidgetNetworkTopologyNeighbours extends CWidget {

    onInitialize() {
        this._hostid = '';
        this._nodes  = [];
        this._edges  = [];
        this._active = false;
        // Severity-Skala wie im Hauptmodul/den anderen NT-Widgets (ES5-Kopie,
        // der jsLoader kennt keine ES-Module — dasselbe Prinzip wie sonst).
        this._SEV_COL = ['#22c55e', '#06b6d4', '#f59e0b', '#f97316', '#ef4444', '#991b1b'];
        this._SEV_LBL = ['OK', 'Info', 'Warn', 'Avg', 'High', 'Crit'];
        this._COL = { warning: '#f59e0b', critical: '#e53742' };
    }

    onStart() {
        var root = this._target.querySelector('[data-hostid]');
        this._hostid = root ? String(root.dataset.hostid || '') : '';
        // data-hostid kommt in Zabbix 7.4 teils leer am Client an — Fallback auf
        // den Feldwert, sonst bleibt die Kachel auf "Loading..." stehen.
        if (!this._hostid && this._fields && this._fields.hostids && this._fields.hostids.length) {
            this._hostid = String(this._fields.hostids[0]);
        }
    }

    onActivate() { this._active = true; }
    onDeactivate() { this._active = false; }

    // Refresh ueber Zabbix' eigenen Update-Zyklus (kein setInterval), wie die
    // anderen NT-Widgets.
    promiseUpdate() {
        var self = this;
        return Promise.resolve(super.promiseUpdate()).then(function () {
            if (!self._active) return;
            return self._loadAll();
        });
    }

    _root() {
        return this._target.querySelector('.nt-neighbours-widget-root') || this._target;
    }

    _theme() {
        var dark = !!(window.NtTheme && window.NtTheme.isDark(this._target));
        return (window.NtTheme && window.NtTheme.palette)
            ? window.NtTheme.palette(dark)
            : { sub: '#768d99', text: '#1f2c33', surface: '#ffffff', border: '#dfe4e7',
                subSoft: '#f0f3f4', head: '#1f2c33', ok: '#166534', warn: '#92400e' };
    }

    _msg(text) {
        var root = this._root();
        root.innerHTML = '';
        var d = document.createElement('div');
        d.style.cssText = 'position:absolute;inset:0;display:flex;align-items:center;'
            + 'justify-content:center;text-align:center;padding:10px;color:' + this._theme().sub
            + ';font-size:11px;line-height:1.5;';
        d.textContent = text;   // textContent: kein HTML aus Fehlermeldungen
        root.appendChild(d);
    }

    // Statushierarchie wie die anderen NT-Widgets: offline > stale (>5min) > severity.
    _hostState(n) {
        if (!n) return { col: this._theme().sub, lbl: '?' };
        if (n.unavailable) {
            return { col: this._COL.critical, lbl: 'OFFLINE' };
        }
        if (n.last_seen && n.last_seen > 0) {
            var ageSec = Math.floor(Date.now() / 1000) - n.last_seen;
            if (ageSec > 300) {
                return { col: this._COL.warning, lbl: 'STALE' };
            }
        }
        var sev = Math.min(n.severity || 0, 5);
        return { col: this._SEV_COL[sev], lbl: this._SEV_LBL[sev] };
    }

    // bit/s menschlich. "—" wenn unbekannt/0 (kein Zaehler am Port).
    _fmtBps(v) {
        if (v == null || !(v > 0)) return '—';
        var u = ['bps', 'kbps', 'Mbps', 'Gbps', 'Tbps'], i = 0;
        while (v >= 1000 && i < u.length - 1) { v /= 1000; i++; }
        return (v >= 100 ? String(Math.round(v)) : v.toFixed(v >= 10 ? 0 : 1)) + ' ' + u[i];
    }

    // Farbstufen grob analog Weathermap-Skala (wie _utilColor im Hauptmodul).
    _utilColor(u) {
        if (u < 40) return '#16a34a';
        if (u < 55) return '#eab308';
        if (u < 70) return '#f59e0b';
        if (u < 85) return '#f97316';
        return '#dc2626';
    }

    _loadAll() {
        var self = this;
        if (!this._hostid) {
            this._msg('Select a host in widget settings');
            return Promise.resolve();
        }
        return window.NtWidgetData([], { hostid: this._hostid, hops: 1 }).then(function (data) {
            if (data && data.error) { self._msg(String(data.error)); return; }
            self._nodes = (data && data.nodes) || [];
            self._edges = (data && data.edges) || [];
            self._render();
        }).catch(function (err) {
            self._msg('Error: ' + ((err && err.message) || err));
        });
    }

    // Die Kanten, die den Fokus-Host beruehren, zu Nachbar-Zeilen machen. Je
    // Kabel eine Zeile (parallele Links/LAG = mehrere Zeilen, je eigener Port).
    _neighbourRows(byId) {
        var self = this;
        var hid = this._hostid;
        var rows = [];
        for (var i = 0; i < this._edges.length; i++) {
            var e = this._edges[i] || {};
            var a = String(e.from || e.source || '');
            var b = String(e.to || e.target || '');
            var nbId;
            if (a === hid) { nbId = b; }
            else if (b === hid) { nbId = a; }
            else { continue; }

            var ports = e.ports || {};
            var pm = (e.port_metrics && e.port_metrics[hid])
                || (e.port_metrics && e.port_metrics[nbId]) || null;
            // Auslastung aus der groesseren der beiden Richtungen — die Richtung
            // (in/out) ist nach Melder gekeyt, fuers Maximum egal.
            var inB = (pm && pm.in != null) ? pm.in : null;
            var outB = (pm && pm.out != null) ? pm.out : null;
            var nbNode = byId[nbId] || null;
            var speed = (pm && pm.speed) ? pm.speed
                : (nbNode && nbNode.link_speed) ? nbNode.link_speed : 0;
            var busy = Math.max(inB || 0, outB || 0);
            var util = (speed > 0 && (inB != null || outB != null)) ? (busy / speed * 100) : null;

            rows.push({
                nb:     nbNode,
                nbId:   nbId,
                label:  nbNode ? (nbNode.label || nbNode.host || nbId) : nbId,
                ghost:  !nbNode || nbNode.type === 'ghost',
                port:   ports[hid] || '',
                speed:  speed,
                util:   util,
                inB:    inB,
                outB:   outB
            });
        }
        // Wie eine Patchliste: nach lokalem Port, dann Nachbarname.
        rows.sort(function (x, y) {
            var pc = String(x.port).localeCompare(String(y.port), undefined, { numeric: true });
            if (pc !== 0) return pc;
            return String(x.label).toLowerCase().localeCompare(String(y.label).toLowerCase());
        });
        return rows;
    }

    _render() {
        if (!this._active) return;
        var th = this._theme();
        var root = this._root();
        root.innerHTML = '';

        var byId = {};
        for (var i = 0; i < this._nodes.length; i++) {
            byId[String(this._nodes[i].id)] = this._nodes[i];
        }
        var focus = byId[this._hostid] || null;
        var rows = this._neighbourRows(byId);

        // Kopfzeile: Fokus-Host + Zahl der Nachbarn.
        var cap = document.createElement('div');
        cap.style.cssText = 'padding:4px 6px;font-size:11px;font-weight:600;color:' + th.text
            + ';border-bottom:1px solid ' + th.border + ';position:sticky;top:0;background:'
            + th.surface + ';white-space:nowrap;';
        cap.textContent = (focus ? (focus.label || focus.host || this._hostid) : this._hostid)
            + '  ·  ' + rows.length + (rows.length === 1 ? ' neighbour' : ' neighbours');
        root.appendChild(cap);

        if (!rows.length) {
            var d = document.createElement('div');
            d.style.cssText = 'padding:12px;text-align:center;color:' + th.sub + ';font-size:11px;';
            d.textContent = focus
                ? 'No wired neighbours found for this host (needs LLDP/CDP on the link).'
                : 'Host not found in the topology — is it in a monitored host group?';
            root.appendChild(d);
            return;
        }

        var tbl = document.createElement('table');
        tbl.style.cssText = 'width:100%;border-collapse:collapse;font-size:11px;color:' + th.text + ';';

        var cols = ['Neighbour', 'Port', 'Speed', 'Util', 'In', 'Out', 'Status'];
        var rightCol = { 2: 1, 3: 1, 4: 1, 5: 1 };   // Speed/Util/In/Out rechtsbuendig
        var thead = document.createElement('thead');
        var hr = document.createElement('tr');
        for (var c = 0; c < cols.length; c++) {
            var hc = document.createElement('th');
            hc.textContent = cols[c];
            hc.style.cssText = 'text-align:' + (rightCol[c] ? 'right' : 'left')
                + ';padding:3px 6px;border-bottom:1px solid ' + th.border + ';color:' + th.sub
                + ';font-weight:600;white-space:nowrap;';
            hr.appendChild(hc);
        }
        thead.appendChild(hr);
        tbl.appendChild(thead);

        var tbody = document.createElement('tbody');
        for (var r = 0; r < rows.length; r++) {
            var row = rows[r];
            var st = this._hostState(row.ghost ? null : row.nb);
            var tr = document.createElement('tr');
            tr.style.cssText = 'border-bottom:1px solid ' + th.subSoft + ';';

            // Nachbar (Geister dezenter).
            this._cell(tr, row.label, 'left', row.ghost ? th.sub : th.text, !row.ghost);
            // Lokaler Port auf dem Fokus-Host.
            this._cell(tr, row.port || '—', 'left', th.sub, false);
            // Link-Speed.
            this._cell(tr, this._fmtBps(row.speed), 'right', th.sub, false);
            // Auslastung (max Richtung), gefaerbt.
            if (row.util == null) {
                this._cell(tr, '—', 'right', th.sub, false);
            } else {
                this._cell(tr, row.util.toFixed(1) + '%', 'right', this._utilColor(row.util), true);
            }
            // Traffic in/out.
            this._cell(tr, this._fmtBps(row.inB), 'right', th.sub, false);
            this._cell(tr, this._fmtBps(row.outB), 'right', th.sub, false);
            // Status als farbige Pille.
            var sc = document.createElement('td');
            sc.style.cssText = 'padding:3px 6px;white-space:nowrap;';
            var pill = document.createElement('span');
            pill.textContent = row.ghost ? 'GHOST' : st.lbl;
            pill.style.cssText = 'display:inline-block;padding:1px 6px;border-radius:8px;font-size:10px;'
                + 'font-weight:700;color:#fff;background:' + (row.ghost ? th.sub : st.col) + ';';
            sc.appendChild(pill);
            tr.appendChild(sc);

            tbody.appendChild(tr);
        }
        tbl.appendChild(tbody);
        root.appendChild(tbl);
    }

    _cell(tr, text, align, color, bold) {
        var td = document.createElement('td');
        td.textContent = text;   // textContent: kein HTML aus Namen/Werten (XSS)
        td.style.cssText = 'padding:3px 6px;text-align:' + align + ';color:' + color
            + ';white-space:nowrap;' + (bold ? 'font-weight:600;' : '');
        tr.appendChild(td);
    }
}
