// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
//
// NT Insights Widget — eine Kachel, die ueber die Topologie BERICHTET statt sie
// zu zeichnen: Kennzahlen (Hosts, offline, Probleme, Geister), die
// Auffaelligkeiten, die man wissen will (STP instabil, Broadcast-Storm, MAC-
// Flapping, LLDP-Luecken, Selbst-Loops), und die lautesten Kanten — fuer die
// gewaehlten Hostgruppen. Es liest dieselben Daten wie die Karte ueber
// window.NtWidgetData (network.topology.data: nodes, edges, lldp_quality) und
// rechnet alles im Browser aus. NUR IST-STAND, keine Historie — der „was hat
// sich seit gestern geaendert"-Diff ist heute fluechtig (APCu), und eine Kachel
// soll nicht behaupten, was sie nicht wissen kann.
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

// ERZEUGT aus tools/widget-shared.js — dort bearbeiten, nicht hier.
if (!window.NtPresence) {
    window.NtPresence = (function () {
        var cache = {};
        var TTL   = 15000;

        return function (groupids) {
            var ids = (groupids || []).map(String).sort();
            var key = ids.join(',');
            var now = new Date().getTime();
            var hit = cache[key];

            if (hit && (now - hit.t) < TTL) {
                return hit.p;
            }

            var params = new URLSearchParams();
            params.append('action', 'network.topology.presence');
            for (var i = 0; i < ids.length; i++) {
                params.append('groupids[]', ids[i]);
            }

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

class WidgetNetworkTopologyInsights extends CWidget {

    onInitialize() {
        this._groupids = [];
        this._data     = null;
        this._presence = null;
        this._active   = false;
        this._SEV_COL = ['#22c55e', '#06b6d4', '#f59e0b', '#f97316', '#ef4444', '#991b1b'];
        this._SEV_LBL = ['OK', 'Info', 'Warning', 'Average', 'High', 'Disaster'];
        this._COL = { warning: '#f59e0b', critical: '#e53742' };
    }

    onStart() {
        var root = this._target.querySelector('[data-groupids]');
        if (root) {
            try { this._groupids = JSON.parse(root.dataset.groupids || '[]'); }
            catch (e) { this._groupids = []; }
            if (!this._groupids.length && this._fields && this._fields.groupids) {
                this._groupids = this._fields.groupids;
            }
        } else {
            this._groupids = (this._fields && this._fields.groupids) || [];
        }
    }

    onActivate() { this._active = true; }
    onDeactivate() { this._active = false; }

    promiseUpdate() {
        var self = this;
        return Promise.resolve(super.promiseUpdate()).then(function () {
            if (!self._active) return;
            return self._loadAll();
        });
    }

    _root() {
        return this._target.querySelector('.nt-insights-widget-root') || this._target;
    }

    _theme() {
        var dark = !!(window.NtTheme && window.NtTheme.isDark(this._target));
        return (window.NtTheme && window.NtTheme.palette)
            ? window.NtTheme.palette(dark)
            : { sub: '#768d99', text: '#1f2c33', surface: '#ffffff', border: '#dfe4e7',
                subSoft: '#f0f3f4', head: '#1f2c33', ok: '#166534', warn: '#92400e', crit: '#9c1a25' };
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

    _utilColor(u) {
        if (u < 40) return '#16a34a';
        if (u < 55) return '#eab308';
        if (u < 70) return '#f59e0b';
        if (u < 85) return '#f97316';
        return '#dc2626';
    }

    _loadAll() {
        var self = this;
        if (!this._groupids.length) {
            this._msg('Select host groups in widget settings');
            return Promise.resolve();
        }
        return window.NtWidgetData(this._groupids).then(function (data) {
            if (data && data.error) { self._msg(String(data.error)); return; }
            self._data = data || {};
            // IP-Konflikte (presence) best-effort dazu: fehlt das nt.presence-
            // Item oder scheitert die Action, bleibt self._presence leer und die
            // Kachel rendert ohne die Konflikt-Zeile — nie ein harter Fehler.
            var done = function () { self._render(); };
            if (!window.NtPresence) { self._presence = null; done(); return; }
            return window.NtPresence(self._groupids).then(function (p) {
                self._presence = (p && !p.error) ? p : null;
                done();
            }, function () { self._presence = null; done(); });
        }).catch(function (err) {
            self._msg('Error: ' + ((err && err.message) || err));
        });
    }

    // Alles aus nodes/edges/lldp_quality rechnen. Rein (keine DOM-Seiteneffekte),
    // damit die Zahl EINE Stelle hat.
    _compute() {
        var data = this._data || {};
        var nodes = data.nodes || [];
        var edges = data.edges || [];
        var lq = data.lldp_quality || [];
        var nowS = Math.floor(Date.now() / 1000);

        var r = { hosts: 0, offline: 0, stale: 0, problems: 0, worst: 0, ghosts: 0,
                  stpChurn: 0, bcastStorm: 0, macFlap: 0, lldpGaps: 0, selfLoops: 0, busiest: [] };

        var byId = {};
        for (var i = 0; i < nodes.length; i++) {
            var n = nodes[i];
            byId[String(n.id)] = n;
            if (n.type === 'ghost') { r.ghosts++; continue; }
            r.hosts++;
            if (n.unavailable) { r.offline++; }
            else if (n.last_seen && (nowS - n.last_seen) > 300) { r.stale++; }
            r.problems += n.problems || 0;
            if ((n.severity || 0) > r.worst) r.worst = n.severity || 0;
            if (n.stp_churn) r.stpChurn++;
            if (n.bcast_storm) r.bcastStorm++;
            if (n.mac_flap) r.macFlap++;
        }

        for (var j = 0; j < lq.length; j++) {
            var q = lq[j] || {};
            r.lldpGaps += (q.unmatched && q.unmatched.length ? q.unmatched.length : 0)
                        + (q.ambiguous && q.ambiguous.length ? q.ambiguous.length : 0);
            r.selfLoops += q.self || 0;
        }

        // Lauteste Kanten: Auslastung je Kante aus den Port-Zaehlern.
        var links = [];
        for (var k = 0; k < edges.length; k++) {
            var e = edges[k] || {};
            var a = String(e.from || e.source || '');
            var b = String(e.to || e.target || '');
            var na = byId[a], nb = byId[b];
            var pm = (e.port_metrics && e.port_metrics[a])
                  || (e.port_metrics && e.port_metrics[b]) || null;
            if (!pm || pm.in == null || pm.out == null) continue;
            var speed = pm.speed ? pm.speed
                : (na && na.link_speed) ? na.link_speed
                : (nb && nb.link_speed) ? nb.link_speed : 0;
            if (!(speed > 0)) continue;
            var util = Math.max(pm.in || 0, pm.out || 0) / speed * 100;
            links.push({
                a: na ? (na.label || na.host || a) : a,
                b: nb ? (nb.label || nb.host || b) : b,
                util: util
            });
        }
        links.sort(function (x, y) { return y.util - x.util; });
        r.busiest = links.slice(0, 5);
        return r;
    }

    _render() {
        if (!this._active) return;
        var th = this._theme();
        var root = this._root();
        root.innerHTML = '';

        if (!this._data || !this._data.nodes || !this._data.nodes.length) {
            this._msg('No hosts in the selected host groups.');
            return;
        }
        var r = this._compute();

        var wrap = document.createElement('div');
        wrap.style.cssText = 'padding:8px 10px;color:' + th.text + ';font-size:12px;line-height:1.5;';

        // 1) Kennzahlen als Chips.
        wrap.appendChild(this._statRow(th, [
            { label: 'Hosts', value: r.hosts, color: th.text },
            { label: 'Offline', value: r.offline, color: r.offline ? this._COL.critical : th.sub },
            { label: 'Problems', value: r.problems, color: r.problems ? this._COL.warning : th.sub },
            { label: 'Stale', value: r.stale, color: r.stale ? this._COL.warning : th.sub },
            { label: 'Ghosts', value: r.ghosts, color: r.ghosts ? th.sub : th.sub }
        ]));

        // 2) Auffaelligkeiten — nur was wirklich anliegt.
        var anomalies = [];
        // IP-Konflikt zuerst: eine fremde MAC beantwortet die IP eines Hosts
        // (Impersonation/Fehlkonfiguration). Fuchsia wie der Karten-Halo, theme-
        // abhaengig. counts.ip_conflicts deckt symmetrische Konflikte UND
        // Impersonationen (wie der Alarm).
        var nConf = (this._presence && this._presence.counts && this._presence.counts.ip_conflicts) || 0;
        if (nConf) {
            var darkC = !!(window.NtTheme && window.NtTheme.isDark(this._target));
            anomalies.push({ t: nConf + ' IP conflict' + (nConf === 1 ? '' : 's'), c: darkC ? '#e879f9' : '#c026d3' });
        }
        if (r.stpChurn)   anomalies.push({ t: r.stpChurn + ' STP unstable', c: this._COL.warning });
        if (r.bcastStorm) anomalies.push({ t: r.bcastStorm + ' broadcast storm', c: this._COL.critical });
        if (r.macFlap)    anomalies.push({ t: r.macFlap + ' MAC flapping', c: this._COL.critical });
        if (r.selfLoops)  anomalies.push({ t: r.selfLoops + ' self-loop' + (r.selfLoops === 1 ? '' : 's'), c: this._COL.warning });
        if (r.lldpGaps)   anomalies.push({ t: r.lldpGaps + ' LLDP gap' + (r.lldpGaps === 1 ? '' : 's'), c: th.sub });

        var secAnom = document.createElement('div');
        secAnom.style.cssText = 'margin-top:8px;';
        var h1 = document.createElement('div');
        h1.textContent = 'Anomalies';
        h1.style.cssText = 'font-weight:600;color:' + th.sub + ';font-size:11px;margin-bottom:3px;';
        secAnom.appendChild(h1);
        if (!anomalies.length) {
            var ok = document.createElement('div');
            ok.textContent = '✓ nothing unusual';
            ok.style.cssText = 'color:' + th.ok + ';';
            secAnom.appendChild(ok);
        } else {
            for (var i = 0; i < anomalies.length; i++) {
                var row = document.createElement('div');
                row.style.cssText = 'color:' + anomalies[i].c + ';';
                row.textContent = '⚠ ' + anomalies[i].t;
                secAnom.appendChild(row);
            }
        }
        wrap.appendChild(secAnom);

        // 3) Lauteste Kanten.
        if (r.busiest.length) {
            var secLinks = document.createElement('div');
            secLinks.style.cssText = 'margin-top:8px;';
            var h2 = document.createElement('div');
            h2.textContent = 'Busiest links';
            h2.style.cssText = 'font-weight:600;color:' + th.sub + ';font-size:11px;margin-bottom:3px;';
            secLinks.appendChild(h2);
            for (var j = 0; j < r.busiest.length; j++) {
                var l = r.busiest[j];
                var lr = document.createElement('div');
                lr.style.cssText = 'display:flex;justify-content:space-between;gap:10px;white-space:nowrap;';
                var nm = document.createElement('span');
                nm.textContent = l.a + '  ↔  ' + l.b;   // textContent: Namen aus fremder Hand
                nm.style.cssText = 'overflow:hidden;text-overflow:ellipsis;';
                var uv = document.createElement('span');
                uv.textContent = l.util.toFixed(1) + '%';
                uv.style.cssText = 'font-family:monospace;font-weight:600;color:' + this._utilColor(l.util) + ';';
                lr.appendChild(nm);
                lr.appendChild(uv);
                secLinks.appendChild(lr);
            }
            wrap.appendChild(secLinks);
        }

        root.appendChild(wrap);
    }

    _statRow(th, stats) {
        var row = document.createElement('div');
        row.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;';
        for (var i = 0; i < stats.length; i++) {
            var s = stats[i];
            var chip = document.createElement('div');
            chip.style.cssText = 'background:' + th.head + ';border:1px solid ' + th.border
                + ';border-radius:6px;padding:3px 8px;min-width:46px;text-align:center;';
            var v = document.createElement('div');
            v.textContent = String(s.value);
            v.style.cssText = 'font-weight:700;font-size:14px;color:' + s.color + ';';
            var lbl = document.createElement('div');
            lbl.textContent = s.label;
            lbl.style.cssText = 'font-size:10px;color:' + th.sub + ';';
            chip.appendChild(v);
            chip.appendChild(lbl);
            row.appendChild(chip);
        }
        return row;
    }
}
