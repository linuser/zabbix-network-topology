/*
 * Network Topology — Dashboard Widget
 * PlaNet Fox | Alexander Fox
 * Compatible with Zabbix 7.4 jsLoader (no template literals, no spread, no const).
 *
 * v2.0 — Offline/Stale-Detection + Zabbix-Native-Look (parallel zum Hauptmodul):
 *   - Offline-Hosts: graue dashed-Ring, halbtransparentes Icon, rotes X overlay
 *   - Stale-Hosts (last_seen > 5min): orange dashed-Ring
 *   - Mgmt-Tiles: gedimmte Tile + OFFLINE/STALE-Pille
 *   - Tooltip zeigt Offline/Stale-Hinweis prominent
 *   - Optional: hide_offline-Setting blendet Offline-Hosts komplett aus
 *   - Zabbix-native Farb-Palette + flache 2px Ecken
 *
 * Voraussetzung: Hauptmodul "network_topology" muss installiert sein
 * (das Widget ruft die network.topology.data Action auf).
 */

/*
 * Geteilter Datenzugriff fuer alle NT-Widgets.
 *
 * Liegen mehrere davon auf einem Dashboard, fragen sie dieselbe Action mit
 * denselben Hostgruppen ab — network.topology.data, laut eigenem Kommentar
 * "der teuerste Endpoint" (Host + Trigger + Problem + Item + Lastvalues +
 * LLDP). Ein Response-Cache existiert serverseitig nicht; NtCache haelt nur
 * die Topologie-Baseline. Drei Widgets bedeuteten also drei volle Laeufe.
 *
 * Deshalb hier zwei Dinge:
 *   Coalescing  laeuft schon eine Anfrage fuer denselben Schluessel, bekommen
 *               alle Aufrufer dasselbe Promise statt einer zweiten Anfrage.
 *   Kurzer TTL  ein frisches Ergebnis wird ein paar Sekunden weitergereicht.
 *               15 s liegen deutlich unter jedem Refresh-Intervall, die Daten
 *               sind also nie aelter als eine Runde.
 *
 * Fehler werden NICHT gecacht — sonst haengt ein Aussetzer 15 s lang an allen
 * Widgets. Definiert wird nur einmal; welches Widget zuerst laedt, ist egal.
 */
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

class WidgetNetworkTopology extends CWidget {

    onInitialize() {
        this._cy           = null;
        this._nodes        = [];
        this._edges        = [];
        this._tab          = 'tech';
        this._libsOk       = false;
        this._nodeMap      = {};
        // Zabbix-native Farb-Palette (matches Hauptmodul mkTheme light).
        this._COL = {
            head:    '#f6fafd',
            border:  '#dfe4e7',
            text:    '#1f2c33',
            sub:     '#768d99',
            subSoft: '#a4afb5',
            accent:  '#0275b8',
            critical:'#e53742',
            warning: '#f59e0b',
            offline: '#9ca3af'
        };
        this._SEV_COL = ['#22c55e', '#06b6d4', '#f59e0b', '#f97316', '#ef4444', '#991b1b'];
        this._SEV_LBL = ['OK', 'Info', 'Warn', 'Avg', 'High', 'Krit'];
    }

    // HTML-Escape fuer alle User-Daten die in innerHTML/title-Attribute landen.
    // Hostnames kommen via LLDP/SNMP-sysName aus dem Netzwerk und sind nicht
    // vertrauenswuerdig — ohne Escape waere ein boesartiger sysName ein
    // Stored-XSS-Vektor fuer jeden Dashboard-Besucher.
    _esc(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    onStart() {
        var root = this._target.querySelector('[data-view-mode]');
        if (root) {
            this._tab         = root.dataset.viewMode  || 'tech';
            this._showLldp    = root.dataset.showLldp  !== '0';
            this._hideOffline = root.dataset.hideOffline === '1';
            try {
                this._groupids = JSON.parse(root.dataset.groupids || '[]');
            } catch (e) {
                this._groupids = [];
            }
            // data-groupids kommt in Zabbix 7.4 leer am Client an — die Feldwerte
            // stehen zu dem Zeitpunkt nur in this._fields. Ohne diesen Fallback
            // fetcht das Widget nie und bleibt auf "Loading..." stehen. Welches
            // Widget es trifft, entschied bisher das Timing: existiert der Canvas
            // bei onStart schon, greift der (leere) dataset-Zweig; existiert er
            // noch nicht, rettete der else-Zweig unten die Konfiguration.
            if (!this._groupids.length && this._fields && this._fields.groupids) {
                this._groupids = this._fields.groupids;
            }
        } else {
            this._tab         = this._fields.view_mode === 1 ? 'mgmt' : 'tech';
            this._showLldp    = this._fields.show_lldp !== false && this._fields.show_lldp !== 0;
            this._hideOffline = this._fields.hide_offline === 1 || this._fields.hide_offline === true;
            this._groupids    = this._fields.groupids || [];
        }
    }

    onActivate() {
        this._active = true;
        this._setupButtons();
    }

    onDeactivate() {
        this._active = false;
        this._destroyCy();
    }

    /*
     * Refresh ueber Zabbix' eigenen Update-Zyklus statt ueber einen Timer.
     *
     * Vorher lief hier ein setInterval, waehrend die Basisklasse parallel
     * periodisch die View-Action rief und den Widget-Koerper durch frisches
     * View-HTML ersetzte — den "Loading..."-Platzhalter, den der Timer erst bis
     * zu 30 s spaeter ueberschrieb. Auf der Demo war der zweite Zyklus im
     * Zugriffslog als POST auf widget.network_topology_widget.view alle 60 s zu
     * sehen. Fuer den Graphen war das besonders unangenehm: der Cytoscape-
     * Container verschwand mitsamt gerendertem Graph.
     *
     * Cytoscape wird weiterhin nachgeladen, aber innerhalb der Promise-Kette —
     * ohne das gaebe es ein Zeitfenster, in dem gerendert wird, bevor die
     * Bibliothek da ist. _active bleibt als Wache: laedt die Bibliothek erst
     * nach dem Deaktivieren fertig, wird nicht mehr gerendert.
     */
    promiseUpdate() {
        var self = this;
        return Promise.resolve(super.promiseUpdate())
            .then(function () {
                return new Promise(function (resolve) { self._loadLibs(resolve); });
            })
            .then(function () {
                if (!self._active) return;
                self._setupButtons();
                return self._loadData();
            });
    }

    _setupButtons() {
        var self = this;
        // Per-Element-Flag: die Buttons ueberleben Deaktivieren/Aktivieren im DOM,
        // ohne Guard wuerde jedes onActivate einen weiteren Click-Handler anhaengen.
        this._target.querySelectorAll('.nt-tab-btn').forEach(function (btn) {
            if (btn.dataset.ntWired) return;
            btn.dataset.ntWired = '1';
            btn.addEventListener('click', function () { self._setTab(btn.dataset.tab); });
        });
        var fitBtn = this._target.querySelector('.nt-fit-btn');
        if (fitBtn && !fitBtn.dataset.ntWired) {
            fitBtn.dataset.ntWired = '1';
            fitBtn.addEventListener('click', function () {
                if (self._cy) { self._cy.fit(self._cy.nodes(), 16); }
            });
        }
    }

    _setTab(tab) {
        this._tab = tab;
        var c = this._COL;
        this._target.querySelectorAll('.nt-tab-btn').forEach(function (btn) {
            var active = btn.dataset.tab === tab;
            btn.style.background  = active ? c.accent : '#fff';
            btn.style.color       = active ? '#fff'   : c.text;
            btn.style.borderColor = active ? c.accent : c.border;
        });
        this._render();
    }

    _loadLibs(callback) {
        if (typeof cytoscape !== 'undefined') {
            this._libsOk = true;
            callback();
            return;
        }
        var self = this;
        var base = 'modules/network_topology/assets/js/';

        // Ein Skript laden; cb(true) bei Erfolg, cb(false) bei Fehler. Ein
        // bereits vorhandenes Tag zaehlt als geladen (zweites Widget auf dem
        // Dashboard).
        var loadScript = function (src, cb) {
            if (document.querySelector('script[src="' + src + '"]')) { cb(true); return; }
            var s = document.createElement('script');
            s.src = src;
            s.onload  = function () { cb(true); };
            s.onerror = function () { cb(false); };
            document.head.appendChild(s);
        };

        // Zabbix 8 macht Array.prototype.xor nicht beschreibbar — Cytoscape
        // bricht dann beim Laden ab und window.cytoscape bleibt undefined, ohne
        // Fehler im eigenen Code. Erst den Guard laden, on() VOR dem
        // Cytoscape-Laden, off() danach. Auf 7.x ein No-op. Siehe
        // nt-assign-guard.js. Der Guard zaehlt verschachtelte on()/off() mit,
        // damit zwei Widgets auf einem Dashboard sich nicht in die Quere kommen.
        loadScript(base + 'nt-assign-guard.js', function () {
            if (window.NT_ASSIGN_GUARD) window.NT_ASSIGN_GUARD.on();
            loadScript(base + 'cytoscape.min.js', function (ok) {
                if (window.NT_ASSIGN_GUARD) window.NT_ASSIGN_GUARD.off();
                self._libsOk = (ok && typeof cytoscape !== 'undefined');
                callback();
            });
        });
    }

    /*
     * Ist dieses Kabel tot? Zwei Arten, dieselbe Regel wie im Hauptmodul
     * (parallel-links.js memberDown): nicht mehr gemeldet ODER Port unten.
     * Die zweite Art zeigt sich zuerst — die Gegenseite meldet ein gezogenes
     * Kabel noch, bis die Alterung greift.
     */
    _kabelTot(e) {
        if (e.stale) return true;
        var pm = e.port_metrics;
        if (!pm) return false;
        var tot = false;
        Object.keys(pm).forEach(function (hid) {
            if (pm[hid] && pm[hid].down === true) tot = true;
        });
        return tot;
    }

    _loadData() {
        var self     = this;
        var groupids = this._groupids;
        if (!groupids.length) {
            this._showMsg('Select host groups in widget settings');
            return Promise.resolve();
        }
        // Geteilt mit den anderen NT-Widgets auf derselben Seite: liegen
        // mehrere auf einem Dashboard, holt nur eines die Daten.
        return window.NtWidgetData(groupids)
            .then(function (data) {
                if (data && data.error) { self._showMsg(String(data.error), true); return; }
                self._nodes = (data && data.nodes) || [];
                self._edges = (data && data.edges) || [];
                self._render();
            })
            .catch(function (err) { self._showMsg('Error: ' + err.message, true); });
    }

    _applyTheme() {
        // Farben + Severity-Skala frisch aus dem geteilten NtTheme: am
        // Canvas-Hintergrund gemessen (hell/dunkel), damit der Mini-Graph dem
        // Dashboard-Theme folgt statt fest hell zu zeichnen.
        var p = window.NtTheme.palette(window.NtTheme.isDark(this._getCanvas() || this._target));
        this._COL = {
            head:     p.head,
            border:   p.border,
            text:     p.text,
            sub:      p.sub,
            subSoft:  p.subSoft,
            accent:   p.accent,
            critical: p.crit,
            warning:  p.warn,
            offline:  p.ghost
        };
        this._SEV_COL = p.sev;
    }

    _render() {
        this._applyTheme();
        // Optional Offline-Hosts ausblenden (per Widget-Setting).
        var visible = this._hideOffline
            ? this._nodes.filter(function (n) { return !n.unavailable; })
            : this._nodes;
        this._visibleNodes = visible;
        if (this._tab === 'mgmt') {
            this._renderMgmt();
        } else {
            this._renderCyto();
        }
    }

    _showMsg(msg, error) {
        this._applyTheme();
        var el = this._target.querySelector('.nt-widget-loading');
        if (el) {
            el.style.display = 'flex';
            // textContent statt innerHTML: msg ist der einzige String hier, der
            // nicht aus eigenem Code stammt (Fetch-/JSON-Fehlermeldungen, und
            // bei einer Angleichung an die anderen Widgets auch data.error vom
            // Backend). Per Konstruktion kein HTML-Sink — kein Escaping noetig.
            el.textContent = '';
            var span = document.createElement('span');
            span.style.color = error ? this._COL.critical : this._COL.sub;
            span.textContent = msg;
            el.appendChild(span);
        }
    }

    _getCanvas() {
        return this._target.querySelector('.nt-widget-canvas');
    }

    _destroyCy() {
        // Den ResizeObserver des Layout-Nachlaufs mit abraeumen — sonst bleibt
        // pro Re-Render einer haengen (Wallboard-Betrieb: ein Leak je Refresh).
        if (this._ro) {
            try { this._ro.disconnect(); } catch (e) {}
            this._ro = null;
        }
        if (this._cy) {
            try { this._cy.destroy(); } catch (e) {}
            this._cy = null;
        }
    }

    // Status-Detection: Offline > Stale > Severity-Hierarchy.
    // Returns { state: 'offline'|'stale'|'normal', col, lbl, ageMin }
    _hostState(n) {
        if (n.unavailable) {
            return { state: 'offline', col: this._COL.critical, lbl: 'OFFLINE', ageMin: 0 };
        }
        var STALE_S = 300;   // 5min
        var nowSec = Math.floor(Date.now() / 1000);
        if (n.last_seen && n.last_seen > 0) {
            var ageSec = nowSec - n.last_seen;
            if (ageSec > STALE_S) {
                return {
                    state: 'stale',
                    col:   this._COL.warning,
                    lbl:   'STALE',
                    ageMin: Math.floor(ageSec / 60)
                };
            }
        }
        var sev = Math.min(n.severity || 0, 5);
        return {
            state: 'normal',
            col:   this._SEV_COL[sev],
            lbl:   this._SEV_LBL[sev],
            ageMin: 0
        };
    }

    // Farbiges, typ-spezifisches Geraete-Icon (gefuellt), zentriert auf (0,0) —
    // dasselbe Formvokabular wie TYPE_ICON in icons.js des Hauptmoduls, aber als
    // ES5-Kopie, weil der Widget-jsLoader keine ES-Module importieren kann (wie
    // bei der Health-Formel; das Duplikat ist bewusst). Feinere/unbekannte Typen
    // (webserver, mailserver, hypervisor, ups, homeauto ...) fallen wie im
    // Hauptmodul auf 'server' zurueck. Der Severity-Ring kommt drumherum.
    _typeIcon(type) {
        switch (type) {
        case 'switch':
            return '<rect x="-13" y="-3" width="26" height="11" rx="2" fill="#2f6fb3"/>'
                + '<g fill="#fff"><rect x="-10" y="0" width="3" height="5" rx="1"/>'
                + '<rect x="-5" y="0" width="3" height="5" rx="1"/>'
                + '<rect x="0" y="0" width="3" height="5" rx="1"/>'
                + '<rect x="5" y="0" width="3" height="5" rx="1"/>'
                + '<rect x="10" y="0" width="2" height="5" rx="1"/></g>';
        case 'router':
            return '<circle r="12" fill="#0f8a6a"/>'
                + '<g stroke="#fff" stroke-width="2.2" stroke-linecap="round">'
                + '<line x1="0" y1="-7" x2="0" y2="7"/><line x1="-7" y1="0" x2="7" y2="0"/></g>'
                + '<g fill="#fff"><polygon points="0,-10 -3,-6 3,-6"/>'
                + '<polygon points="0,10 -3,6 3,6"/><polygon points="-10,0 -6,-3 -6,3"/>'
                + '<polygon points="10,0 6,-3 6,3"/></g>';
        case 'firewall':
            return '<path d="M0,-13 L12,-8 L12,2 C12,10 6,15 0,17 C-6,15 -12,10 -12,2 L-12,-8 Z" fill="#c0392b"/>'
                + '<g stroke="#fff" stroke-width="1.6"><line x1="-8" y1="-1" x2="8" y2="-1"/>'
                + '<line x1="-8" y1="5" x2="8" y2="5"/><line x1="0" y1="-7" x2="0" y2="-1"/>'
                + '<line x1="-5" y1="-1" x2="-5" y2="5"/><line x1="5" y1="-1" x2="5" y2="5"/></g>';
        case 'wireless':
            return '<g fill="none" stroke="#b5730f" stroke-width="2.4" stroke-linecap="round">'
                + '<path d="M-7,2 a9,9 0 0,1 14,0"/><path d="M-11,-2.5 a14.5,14.5 0 0,1 22,0"/></g>'
                + '<rect x="-5" y="6" width="10" height="7" rx="1.5" fill="#b5730f"/>'
                + '<circle cx="0" cy="9.5" r="1.4" fill="#fff"/>';
        case 'client':
            return '<rect x="-11" y="-9" width="22" height="13" rx="2" fill="#0ea5e9"/>'
                + '<rect x="-8" y="-6" width="16" height="8" rx="1" fill="#fff"/>'
                + '<rect x="-2" y="4" width="4" height="3" fill="#0ea5e9"/>'
                + '<rect x="-7" y="7" width="14" height="2" rx="1" fill="#0ea5e9"/>';
        case 'storage':
            return '<g fill="#6d28d9"><rect x="-12" y="-10" width="24" height="6" rx="3"/>'
                + '<rect x="-12" y="-2" width="24" height="6" rx="3"/>'
                + '<rect x="-12" y="6" width="24" height="6" rx="3"/></g>'
                + '<g fill="#fff"><circle cx="7" cy="-7" r="1.4"/><circle cx="7" cy="1" r="1.4"/>'
                + '<circle cx="7" cy="9" r="1.4"/></g>';
        case 'camera':
            return '<rect x="-12" y="-6" width="18" height="13" rx="2" fill="#0891b2"/>'
                + '<polygon points="6,-3 12,-6 12,7 6,4" fill="#0891b2"/>'
                + '<circle cx="-3" cy="0.5" r="4" fill="#fff"/>'
                + '<circle cx="-3" cy="0.5" r="2" fill="#0891b2"/>';
        default:
            return '<g fill="#475569"><rect x="-12" y="-11" width="24" height="5.5" rx="1.5"/>'
                + '<rect x="-12" y="-3" width="24" height="5.5" rx="1.5"/>'
                + '<rect x="-12" y="5" width="24" height="5.5" rx="1.5"/></g>'
                + '<g fill="#fff"><circle cx="-8" cy="-8.25" r="1.4"/>'
                + '<circle cx="-8" cy="-0.25" r="1.4"/><circle cx="-8" cy="7.75" r="1.4"/></g>';
        }
    }

    // Knoten-Bild fuer eine kleine Widget-Tile: weisse Scheibe + Severity-Ring
    // (unveraendert, Ringfarbe = Status) und in der Mitte das typ-spezifische,
    // farbige Geraete-Icon statt eines generischen Blobs (_typeIcon). Bei Offline
    // ein rotes X overlay, damit man tote Hosts sofort erkennt. Volle CPU/Memory/
    // Traffic/Ping-Pies wuerden bei 44px Cytoscape-Nodes nichts mehr zeigen.
    _makeSvgNode(n) {
        var st = this._hostState(n);
        var ring = st.col;
        // Bei Offline/Stale Ring grau bzw orange + dashed
        var ringDash = (st.state === 'offline' || st.state === 'stale')
            ? ' stroke-dasharray="3,3"'
            : '';
        if (st.state === 'offline') ring = this._COL.offline;
        var iconOpacity = (st.state === 'offline') ? '0.4' : '1';
        var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48">'
            + '<circle cx="24" cy="24" r="20" fill="white" stroke="' + ring
            +     '" stroke-width="3"' + ringDash + '/>'
            + '<g transform="translate(24,24)" opacity="' + iconOpacity + '">'
            + this._typeIcon(n.type)
            + '</g>';
        // Rotes X bei Offline druebergelegt
        if (st.state === 'offline') {
            svg += '<g transform="translate(24,24)" stroke="#e53742"'
                +  ' stroke-width="2.5" stroke-linecap="round">'
                +  '<line x1="-9" y1="-9" x2="9" y2="9"/>'
                +  '<line x1="9" y1="-9" x2="-9" y2="9"/>'
                +  '</g>';
        }
        svg += '</svg>';
        return 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svg)));
    }

    _renderCyto() {
        var self   = this;
        var canvas = this._getCanvas();
        if (!canvas) return;

        var old = canvas.querySelector('.nt-mgmt-view');
        if (old) old.remove();

        var cyDiv = canvas.querySelector('.nt-cy-div');
        if (!cyDiv) {
            cyDiv           = document.createElement('div');
            cyDiv.className = 'nt-cy-div';
            cyDiv.style.cssText = 'position:absolute;inset:0;';
            canvas.appendChild(cyDiv);
        }

        var loading = canvas.querySelector('.nt-widget-loading');
        if (loading) loading.style.display = 'none';

        this._destroyCy();

        if (!this._libsOk || typeof cytoscape === 'undefined') {
            this._showMsg('Cytoscape.js not loaded — Hauptmodul installiert?', true);
            return;
        }

        var elements = [];
        var nodeMap  = {};
        var nodes = this._visibleNodes || this._nodes;
        nodes.forEach(function (n) {
            nodeMap[String(n.id)] = n;
            var el = { data: {
                id:           String(n.id),
                label:        n.label || n.host,
                bgImage:      self._makeSvgNode(n),
                _unavailable: !!n.unavailable
            }};
            // Position aus einem frueheren Lauf wiederverwenden: sonst wuerfelt
            // JEDER Dashboard-Refresh die Karte neu, weil der Nachlauf unten ein
            // nicht-deterministisches Kraefte-Layout (cola/cose) faehrt. Mit der
            // gecachten Position + 'preset' (siehe _layoutOpts) bleiben die
            // Knoten stehen. Gemeldet per Mail (Aruba-2530/2930F-Dashboard).
            var cp = self._posCache && self._posCache[String(n.id)];
            if (cp) { el.position = { x: cp.x, y: cp.y }; }
            elements.push(el);
        });
        this._nodeMap = nodeMap;

        // Edges: nur die rendern wo BEIDE Endpunkte sichtbar sind
        var visibleIds = {};
        nodes.forEach(function (n) { visibleIds[String(n.id)] = true; });
        // One line per device pair. The backend delivers one edge per cable
        // since parallel links (LAG) exist; the main module fans them out,
        // this tile is too small for that — and drawn with the same bow they
        // would sit on top of each other, or mirror into an ellipse when
        // reported from opposite ends.
        // Eine Linie je Paar — aber die Kabel werden GEZAEHLT, nicht
        // weggeworfen. Ohne die Zahl behauptet die Kachel bei einem
        // 4x10G-Buendel dasselbe wie bei einem einzelnen Kabel, und ein
        // ausgefallenes Mitglied sieht man gar nicht. Genau das war der
        // Grund fuer den ganzen Umbau im Hauptmodul.
        var proPaar = {};
        this._edges.forEach(function (e) {
            if (!self._showLldp && e.iface === 'lldpRemSysName') return;
            var src = String(e.from || e.source);
            var tgt = String(e.to   || e.target);
            if (!visibleIds[src] || !visibleIds[tgt]) return;
            var pk = src < tgt ? src + '|' + tgt : tgt + '|' + src;
            if (!proPaar[pk]) proPaar[pk] = { n: 0, tot: 0, src: src, tgt: tgt };
            proPaar[pk].n++;
            if (self._kabelTot(e)) proPaar[pk].tot++;
        });
        var pi = 0;
        Object.keys(proPaar).forEach(function (pk) {
            var b = proPaar[pk];
            var label = '';
            if (b.n > 1) {
                label = '\u00d7' + b.n + (b.tot > 0 ? ' (' + b.tot + ' down)' : '');
            }
            elements.push({ data: {
                id: 'e' + (pi++), source: b.src, target: b.tgt,
                label: label,
                // Alle Kabel tot: die Verbindung ist unten, nicht degradiert.
                _tot: b.n > 1 && b.tot >= b.n
            }});
        });

        // Cola-Layout falls verfuegbar, sonst Cose. Fixer Bug: vorher hatten
        // wir die gleiche Bedingung doppelt im OR — Copy-Paste-Unfall.
        var hasCola = (typeof cytoscapeCola !== 'undefined');
        if (hasCola) {
            try { cytoscape.use(cytoscapeCola); } catch (e) {}
        }

        this._cy = cytoscape({
            container: cyDiv,
            elements:  elements,
            style: [
                { selector: 'node', style: {
                    'width': 44, 'height': 44,
                    'background-opacity': 0,
                    'background-image': 'data(bgImage)',
                    'background-fit': 'contain',
                    'label': 'data(label)',
                    'font-size': 9,
                    'text-valign': 'bottom',
                    'text-halign': 'center',
                    'color': self._COL.text,
                    'text-margin-y': 3,
                    'text-background-opacity': 0.85,
                    'text-background-color': self._COL.head,
                    'text-background-padding': '1px',
                    'min-zoomed-font-size': 7
                }},
                // Offline-Nodes mit reduzierter Gesamt-Opacity damit sie auch
                // im Cluster optisch zurueckfallen
                { selector: 'node[?_unavailable]', style: {
                    'opacity': 0.6
                }},
                { selector: 'edge', style: {
                    'width': 2,
                    'line-color': '#22c55e',
                    'line-style': 'dashed',
                    'line-dash-pattern': [5, 4],
                    'curve-style': 'unbundled-bezier',
                    'control-point-distances': [40],
                    'control-point-weights': [0.5],
                    'opacity': 0.8,
                    // "x4 (1 down)" bei mehreren Kabeln, sonst leer. Klein
                    // und grau: die Kachel soll nicht zur Beschriftungswand
                    // werden, aber die Zahl gehoert dorthin, wo die Linie ist.
                    'label': 'data(label)',
                    'font-size': 9,
                    'color': '#768d99',
                    'text-background-color': '#ffffff',
                    'text-background-opacity': 0.75,
                    'text-background-padding': '1px'
                }},
                { selector: 'edge[?_tot]', style: {
                    'line-color': '#e45959',
                    'color': '#e45959',
                    'opacity': 0.9
                }}
            ],
            // KEIN Layout im Konstruktor. Hier stand eines mit animate:true,
            // und das war die Ursache von #7: es laeuft noch, waehrend der
            // Nachlauf weiter unten ein zweites startet. Beide schreiben
            // Positionen. Der Nachlauf ist nach ~30ms fertig und liefert ein
            // brauchbares Bild — und dann wird das animierte Init-Layout
            // fertig und legt ALLE Knoten wieder auf einen Punkt. Danach
            // fittet niemand mehr, der Zoom bleibt stehen, und ein einzelner
            // aufgeblasener Knoten fuellt das Widget.
            //
            // Auf einer frischen 7.4-Instanz mit sechs Hosts protokolliert:
            //   901ms  gebaut          6 Knoten, 1 Position
            //   901ms  Nachlauf startet
            //   911ms  layoutready     6 Positionen   <- Nachlauf
            //   912ms  layoutready     6 Positionen   <- Init-Layout, zweites!
            //   926ms  fit()           6 Positionen, Zoom 2.7   (gut)
            //  18585ms layoutready     1 Position               (kaputt)
            //
            // 'preset' bewegt nichts. Damit ist der Nachlauf unten die
            // einzige Stelle, die je ein Layout laufen laesst.
            layout: { name: 'preset' },
            userZoomingEnabled: true,
            userPanningEnabled: true,
            minZoom: 0.1,
            maxZoom: 4
        });

        this._setupTooltip(canvas);
        this._hasCola = hasCola;

        // Zieht der Nutzer einen Knoten, die neue Position sofort in den Cache
        // schreiben — sonst saehe der naechste Refresh nur den letzten
        // Auto-Layout-Stand und die Handplatzierung schnappte zurueck.
        this._cy.on('dragfree', 'node', function () { self._snapshotPositions(); });
        // Pan/Zoom des Nutzers ebenfalls merken, damit der naechste Refresh die
        // Ansicht haelt statt per fit() zurueckzuspringen. Feuert auch bei
        // programmatischem fit/zoom/pan — dann wird derselbe Wert gesichert,
        // was unschaedlich ist.
        this._cy.on('pan zoom', function () {
            self._viewCache = { pan: self._cy.pan(), zoom: self._cy.zoom() };
        });

        // Layout-Nachlauf, sobald der Container echte Groesse hat.
        //
        // Im Dashboard ist die Widget-Flaeche beim Init haeufig noch 0px gross.
        // cose/cola koennen dann nicht verteilen und legen ALLE Knoten auf
        // {0,0}; das anschliessende fit() zoomt auf eine entartete Bounding-Box
        // (Zoom 4) — der Graph ist geladen, aber unsichtbar. Ein blosses
        // resize()+fit() heilt das NICHT, weil die Positionen da schon
        // feststehen: das Layout muss neu laufen. Das Hauptmodul loest denselben
        // Race in render-tech.js per ResizeObserver.
        // Der einzige Ort, an dem ein Layout laeuft — und er gilt erst als
        // erledigt, wenn sein ERGEBNIS brauchbar ist.
        //
        // Vorher stand 'done = true' VOR dem Lauf: die Containergroesse war
        // das einzige Kriterium. Das allein war nicht die Ursache von #7 (die
        // steht oben am Konstruktor), aber es ist der Grund, warum sich der
        // Fehler nie von selbst heilte — ein misslungener erster Versuch wurde
        // nie wiederholt. Jetzt wird nachgefasst, bis die Knoten wirklich
        // auseinanderliegen.
        var self     = this;
        var cy       = this._cy;
        var done     = false;
        var laeuft   = false;
        var versuche = 0;
        var MAX      = 5;

        // Entartet = alle Knoten auf einem Punkt. Nicht ueber die Bounding-Box
        // pruefbar: die traegt die Knotengroesse und war im Fehlerfall 109x61,
        // also unauffaellig gross. Nur die POSITIONEN verraten den Zustand.
        var entartet = function () {
            var ns = cy.nodes();
            if (ns.length < 2) { return false; }
            var p0 = ns[0].position();
            for (var i = 1; i < ns.length; i++) {
                var p = ns[i].position();
                if (Math.abs(p.x - p0.x) > 1 || Math.abs(p.y - p0.y) > 1) { return false; }
            }
            return true;
        };

        var fertig = function () {
            done = true;
            try { if (cy) cy.nodes().unlock(); } catch (e) {}
            if (self._ro) {
                try { self._ro.disconnect(); } catch (e) {}
                self._ro = null;
            }
        };

        var relayout = function () {
            // 'laeuft' verhindert, dass ein zweites Layout in ein noch
            // laufendes hineingreift — der Init-Lauf oben ist animiert.
            if (done || laeuft || !cy) { return done; }
            var c = cy.container();
            if (!c || c.offsetWidth < 50 || c.offsetHeight < 50) { return false; }
            if (versuche >= MAX) { fertig(); return true; }
            versuche++;
            laeuft = true;
            cy.resize();
            cy.nodes().unlock();                   // sauberer Ausgangszustand
            var preset = self._allCached();
            if (!preset) { self._lockCached(); }   // neue Knoten platzieren, alte fixieren
            var l = cy.layout(self._layoutOpts());
            l.one('layoutstop', function () {
                laeuft = false;
                cy.nodes().unlock();
                // Positionen stabil (alle gecacht) -> die gemerkte Handansicht
                // (Pan/Zoom) wiederherstellen statt neu zu fitten; nur ein
                // echtes (Kraefte-)Layout reframed per fit.
                if (self._viewCache && preset) {
                    cy.zoom(self._viewCache.zoom);
                    cy.pan(self._viewCache.pan);
                } else {
                    cy.fit(cy.nodes(), 16);
                }
                // Ergebnis je Knoten-ID merken, damit der naechste Refresh es
                // als preset wiederverwenden kann statt neu zu rechnen.
                if (!entartet()) { self._snapshotPositions(); fertig(); return; }
                setTimeout(relayout, 250 * versuche);
            });
            l.run();
            return true;
        };

        // Der Beobachter bleibt bestehen, bis ein Lauf ETWAS TAUGLICHES
        // geliefert hat — nicht bis irgendein Lauf gestartet wurde.
        if (window.ResizeObserver) {
            if (this._ro) { try { this._ro.disconnect(); } catch (e) {} }
            this._ro = new ResizeObserver(function () { relayout(); });
            try { this._ro.observe(cyDiv); } catch (e) {}
        }
        relayout();
        // Fallback fuer Browser ohne ResizeObserver bzw. wenn er nicht feuert.
        setTimeout(relayout, 700);
    }

    // Layout-Optionen fuer den Nachlauf — ohne Animation, damit das Ergebnis
    // sofort steht (der Init-Lauf animiert, der Nachlauf soll nur korrigieren).
    _layoutOpts() {
        // Haben ALLE sichtbaren Knoten eine gecachte Position (Refresh bei
        // unveraendertem Hostsatz), haelt 'preset' sie fest, statt das
        // nicht-deterministische Kraefte-Layout neu zu wuerfeln — genau das
        // liess die Kachel bei jedem Refresh springen. Nur wenn ein Knoten neu
        // ist (erster Render ODER ein neuer Host), laeuft cola/cose; die schon
        // gecachten Knoten werden dabei fixiert (_lockCached im Nachlauf), sodass
        // der neue Knoten um den bestehenden Graphen platziert wird, ohne die
        // Hand-Anordnung zu zerstoeren. Danach cacht _snapshotPositions() alles.
        if (this._allCached()) {
            return { name: 'preset', padding: 16 };
        }
        return this._hasCola
            ? { name: 'cola', animate: false, padding: 16, nodeSpacing: 10,
                edgeLength: 100, handleDisconnected: true }
            : { name: 'cose', animate: false, padding: 16, nodeRepulsion: 5000 };
    }

    // Trifft der Positions-Cache JEDEN aktuell sichtbaren Knoten? Nur dann darf
    // _layoutOpts preset fahren. Ein leerer Satz zaehlt NICHT als gecacht (sonst
    // liefe nie ein echtes Layout).
    _allCached() {
        var cache = this._posCache;
        if (!cache) { return false; }
        var nodes = this._visibleNodes || this._nodes || [];
        if (!nodes.length) { return false; }
        for (var i = 0; i < nodes.length; i++) {
            if (!cache[String(nodes[i].id)]) { return false; }
        }
        return true;
    }

    // Die aktuellen Knoten-Positionen je ID festhalten. GEMERGED, nicht neu
    // aufgebaut: ein mit hide_offline ausgeblendeter Host steht nicht in
    // cy.nodes(), seine Position soll aber erhalten bleiben — sonst wuerfelt
    // sein Wiederauftauchen die Karte neu. Nur WIRKLICH verschwundene Hosts
    // (nicht mehr im vollen Knotensatz _nodes) werden als Leichen entfernt,
    // damit _allCached() nicht an ihnen haengenbleibt.
    _snapshotPositions() {
        if (!this._cy) { return; }
        var cache = this._posCache || {};
        this._cy.nodes().forEach(function (n) {
            var p = n.position();
            cache[n.id()] = { x: p.x, y: p.y };
        });
        var alive = {};
        (this._nodes || []).forEach(function (n) { alive[String(n.id)] = true; });
        Object.keys(cache).forEach(function (id) { if (!alive[id]) { delete cache[id]; } });
        this._posCache = cache;
        // Handansicht (Pan/Zoom) mitmerken, damit ein Refresh sie nicht per
        // fit() zuruecksetzt (siehe Nachlauf unten).
        this._viewCache = { pan: this._cy.pan(), zoom: this._cy.zoom() };
    }

    // Gecachte (= schon platzierte) Knoten fixieren, bevor ein Kraefte-Layout
    // laeuft: so platziert cola/cose nur die NEUEN Knoten um den bestehenden
    // Graphen herum, statt alles — auch die Hand-Anordnung — neu zu wuerfeln.
    _lockCached() {
        var cache = this._posCache || {};
        this._cy.nodes().forEach(function (n) {
            if (cache[n.id()]) { n.lock(); }
        });
    }

    _setupTooltip(canvas) {
        var self    = this;
        var nodeMap = this._nodeMap || {};

        var tooltip = canvas.querySelector('.nt-tooltip');
        if (!tooltip) {
            tooltip = document.createElement('div');
            tooltip.className = 'nt-tooltip';
            tooltip.style.cssText = [
                'position:absolute;z-index:999;pointer-events:none',
                'background:rgba(15,23,42,0.92);color:#f1f5f9',
                'border-radius:2px;padding:8px 10px;font-size:11px',
                'box-shadow:0 4px 16px rgba(0,0,0,0.3)',
                'max-width:200px;display:none;line-height:1.5'
            ].join(';');
            canvas.appendChild(tooltip);
        }

        var cy = this._cy;
        cy.on('mouseover', 'node', function (e) {
            var node = e.target;
            var nd = nodeMap[node.id()];
            if (!nd) return;
            var st = self._hostState(nd);

            // Status-Header mit der State-Farbe. Hostnames/IPs werden escaped —
            // LLDP-sysName aus dem Netzwerk ist nicht vertrauenswuerdig.
            var html = '<div style="font-weight:600;margin-bottom:4px;color:'
                + st.col + '">' + self._esc(nd.label || nd.host || '') + '</div>';
            html += '<div style="color:#94a3b8;font-size:10px;margin-bottom:4px">'
                + self._esc(nd.ip || '') + '</div>';
            html += '<div>Status: <b style="color:' + st.col + '">' + self._esc(st.lbl) + '</b>';
            if (st.state === 'stale') {
                html += ' <span style="color:#94a3b8">(' + Number(st.ageMin || 0) + 'm)</span>';
            }
            if (nd.problems) {
                html += ' <span style="background:#e53742;color:#fff;border-radius:8px;'
                     +  'padding:0 4px;font-size:9px">' + Number(nd.problems || 0) + '</span>';
            }
            html += '</div>';

            // Bei Offline/Stale: Metriken als "stale" markieren — sind eingefrorene
            // Werte vor dem Disconnect, kein Live-Stand. Numerische Felder
            // explizit zu Number gecastet (Defense-in-depth gegen Backend-Drift).
            var stale = (st.state === 'offline' || st.state === 'stale');
            var dimStyle = stale
                ? ';opacity:0.6;text-decoration:line-through'
                : '';
            if (nd.cpu != null) {
                html += '<div style="' + dimStyle.substring(1) + '">CPU: <b>'
                    + Number(nd.cpu) + '%</b></div>';
            }
            if (nd.memory != null) {
                html += '<div style="' + dimStyle.substring(1) + '">Memory: <b>'
                    + Number(nd.memory) + '%</b></div>';
            }
            if (nd.ping != null) {
                html += '<div style="' + dimStyle.substring(1) + '">Ping: <b>'
                    + Number(nd.ping) + ' ms</b></div>';
            }
            if (stale) {
                html += '<div style="margin-top:4px;color:#fbbf24;font-size:9px;'
                     +  'font-style:italic">Values are frozen</div>';
            }

            tooltip.innerHTML = html;
            tooltip.style.display = 'block';
        });

        cy.on('mouseout', 'node', function () {
            tooltip.style.display = 'none';
        });

        cy.on('mousemove', function (e) {
            if (tooltip.style.display === 'none') return;
            var rect = canvas.getBoundingClientRect();
            var x = e.originalEvent.clientX - rect.left + 12;
            var y = e.originalEvent.clientY - rect.top  + 12;
            if (x + 210 > canvas.offsetWidth)  x = x - 224;
            if (y + 130 > canvas.offsetHeight) y = y - 130;
            tooltip.style.left = x + 'px';
            tooltip.style.top  = y + 'px';
        });
    }

    _renderMgmt() {
        this._destroyCy();

        var canvas = this._getCanvas();
        if (!canvas) return;

        var cyDiv = canvas.querySelector('.nt-cy-div');
        if (cyDiv) cyDiv.remove();
        var oldTooltip = canvas.querySelector('.nt-tooltip');
        if (oldTooltip) oldTooltip.remove();

        var loading = canvas.querySelector('.nt-widget-loading');
        if (loading) loading.style.display = 'none';

        var view = canvas.querySelector('.nt-mgmt-view');
        if (!view) {
            view           = document.createElement('div');
            view.className = 'nt-mgmt-view';
            view.style.cssText = 'position:absolute;inset:0;overflow-y:auto;padding:8px;'
                + 'display:flex;flex-wrap:wrap;gap:6px;align-content:flex-start;';
            canvas.appendChild(view);
        }
        view.innerHTML = '';

        var self = this;
        var nodes = this._visibleNodes || this._nodes;

        // Sort: Offline > Stale > Severity desc — kritischste/toteste oben.
        // Internet-Cloud-Knoten ausnehmen (sind virtuell, kein echter Host).
        var sorted = nodes.filter(function(n) { return !n._isInternet; }).sort(function (a, b) {
            var sa = self._hostState(a);
            var sb = self._hostState(b);
            // Rank-Closure muss den Node + State des jeweiligen Vergleichs-Elements
            // sehen — vorher griff sie aus dem aeusseren Scope auf a.severity zu,
            // was beide Seiten gleich rankte. Fix: explizite Args.
            var rank = function (node, s) {
                if (s.state === 'offline') return 100;
                if (s.state === 'stale')   return 80;
                return Math.min(node.severity || 0, 5);
            };
            return rank(b, sb) - rank(a, sa)
                || ((b.severity || 0) - (a.severity || 0))
                || (a.label || '').localeCompare(b.label || '');
        });

        sorted.forEach(function (n) {
            var st    = self._hostState(n);
            var name  = n.label || n.host || '';
            var short = name.length > 13 ? name.slice(0, 12) + '…' : name;
            // Border-Color: Offline grey, Stale orange, sonst Severity
            var borderCol = st.state === 'offline' ? self._COL.offline
                          : st.state === 'stale'   ? self._COL.warning
                          : st.col;
            var dimOpacity = (st.state === 'offline' || st.state === 'stale') ? '0.65' : '1';

            // Alle User-Daten (name, n.ip) werden mit _esc() escaped — Hostnames
            // sind via LLDP-Discovery nicht vertrauenswuerdig. Numerische Felder
            // explizit zu Number gecastet als Defense-in-depth.
            var probBadge = n.problems
                ? '<span style="margin-left:auto;background:' + self._COL.critical
                    + ';color:#fff;border-radius:8px;padding:0 4px;font-size:9px">'
                    + Number(n.problems || 0) + '</span>'
                : '';
            var ipRow  = n.ip      ? '<div style="color:#94a3b8;margin-top:1px;font-size:9px">'  + self._esc(n.ip) + '</div>' : '';
            // CPU bei Stale/Offline gedimmt (eingefrorener Wert)
            var dimMetricStyle = (st.state === 'offline' || st.state === 'stale')
                ? 'color:' + self._COL.subSoft + ';text-decoration:line-through'
                : 'color:' + self._COL.accent;
            var cpuRow = n.cpu != null
                ? '<div style="' + dimMetricStyle + ';margin-top:2px">CPU ' + Number(n.cpu) + '%</div>'
                : '';

            var tile = document.createElement('div');
            tile.style.cssText = 'min-width:110px;max-width:140px;padding:6px 8px;'
                + 'border-radius:2px;border:1.5px solid ' + borderCol
                + ';background:white;font-size:10px;cursor:pointer;flex:1 1 110px;'
                + 'opacity:' + dimOpacity + ';transition:opacity 0.12s';
            tile.title = name + (st.state === 'stale'
                ? ' — last value ' + Number(st.ageMin || 0) + 'm ago'
                : '');
            tile.innerHTML =
                '<div style="display:flex;align-items:center;gap:4px;margin-bottom:3px">'
                    + '<span style="width:6px;height:6px;border-radius:50%;background:'
                    +     borderCol + ';flex-shrink:0"></span>'
                    + '<b style="color:' + borderCol + '">' + self._esc(st.lbl) + '</b>'
                    + probBadge
                + '</div>'
                + '<div style="font-weight:600;color:' + self._COL.text
                +     ';overflow:hidden;text-overflow:ellipsis;white-space:nowrap" '
                +     'title="' + self._esc(name) + '">' + self._esc(short) + '</div>'
                + ipRow
                + cpuRow;

            view.appendChild(tile);
        });
    }
}
