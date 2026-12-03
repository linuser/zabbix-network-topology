// build-elements.js — Cytoscape-Element-Aufbau für den Tech-Tab.
//
// Drei Schritte:
//   1. injectInternetCloud(nodes, edges, layoutId)
//      → Bei layout='hierarchy' und mind. 1 Firewall/Router wird ein
//        virtueller Internet-Knoten oben angeflanscht, mit synthetischen
//        Edges zu allen Edge-Devices.
//
//   2. buildNodeElements(nodes)
//      → Map über alle Hosts; gibt Cytoscape-Element-Array zurück mit
//        nodeData (severity, type, traffic, extra_items, links, ...) +
//        bgImage (SVG via makeNodeImage).
//
//   3. buildEdgeElements(edges, nodes)
//      → Edge-Map mit Deduplizierung (Self-Loops und A-B-vs-B-A) +
//        Traffic-Berechnung pro Edge. Internet-Edges werden separat
//        markiert damit die Style-Engine sie als Uplink rendert.
//
// Diese Funktionen kapseln den ganzen Element-Aufbau, sodass render() in
// render-tech.js sich aufs Cytoscape-Init und die Event-Handler konzentrieren
// kann.

import { fmt, linkCapacity } from './utils.js';
import { makeNodeImage } from './icons.js';
import { SEV_COL, statusColor } from './severity.js';
import { annotateBundles } from './parallel-links.js';
import { INFRA_CAPS } from './device-caps.js';
import { t } from './i18n.js';

// Synthetische Internet-Wolke + Edges injizieren, falls nötig.
// Mutiert NICHT die Eingabe-Arrays — gibt neue Arrays zurück.
export function injectInternetCloud(nodes, edges, layoutId) {
    if (layoutId !== 'hierarchy') return { nodes: nodes, edges: edges };

    const edgeDevices = nodes.filter(function(n) {
        return n.type === 'firewall' || n.type === 'router';
    });
    if (edgeDevices.length === 0) return { nodes: nodes, edges: edges };

    const internetLabel = (window.NT_CONFIG && window.NT_CONFIG.internet_label) || 'Internet';
    const internetNode = {
        id: 'internet_root',
        label: internetLabel,
        host: internetLabel,
        ip: '',
        iftype: '',
        type: 'internet',
        severity: 0,
        problems: 0,
        _isInternet: true,   // Flag für Render und Kontextmenü
        groups: [],
        traffic: { in: 0, out: 0 }
    };
    // Prepend statt push — semantisch oben
    const newNodes = [internetNode].concat(nodes);
    // Synthetische Edges: Internet → jedes Edge-Device
    const synthEdges = edgeDevices.map(function(dev) {
        return {
            id: 'einet_' + dev.id,
            source: 'internet_root',
            target: String(dev.id),
            _isInternetEdge: true
        };
    });
    const newEdges = synthEdges.concat(edges || []);
    return { nodes: newNodes, edges: newEdges };
}

// §9 Ghost-Nodes: LLDP/CDP-Nachbarn, die auf KEINEN ueberwachten Zabbix-Host
// aufloesen, als "Geisterknoten" zeigen. Sie existieren im Netz (ein Switch
// meldet sie), aber nicht in Zabbix — genau die Luecke, die man sehen will.
//
// Datenquelle ist lldp_quality[].unmatched, das das Backend ohnehin liefert:
// pro Reporter { id, label, unmatched: [{raw, src}] }. Mehrere Reporter koennen
// denselben Unbekannten melden → EIN Ghost-Knoten, mehrere Kanten.
//
// Mutiert die Eingabe-Arrays NICHT — gibt neue zurueck (wie injectInternetCloud).
// Traegt dieser Geist etwas, das nach Infrastruktur aussieht?
//
// KEINE FAEHIGKEITEN HEISST BEHALTEN. Ein Geraet, das nichts meldet — oder
// dessen Template die Spalte nicht holt —, ist unbekannt und nicht
// "Arbeitsplatzrechner". Es wegzufiltern hiesse, genau die unueberwachten
// Switches zu verstecken, wegen derer man die Geister einschaltet.
function istInfrastruktur(geist) {
    const caps = geist._ghostCaps || [];
    if (!caps.length) return true;
    return caps.some(function(c) { return INFRA_CAPS.indexOf(c) !== -1; });
}

// modus: 'all' (jeder Nachbar ohne Host) oder 'infra' (nur Switches, Router,
// Access Points und Unbekannte). An einem Access-Switch mit 48 Ports haengen
// sonst 48 Geister, und die Karte zeigt vor allem Arbeitsplatzrechner —
// gemeldet mit Screenshot von einem Standort, an dem genau das passiert ist.
export function injectGhostNodes(nodes, edges, lldpQuality, modus) {
    if (!lldpQuality || !lldpQuality.length) return { nodes: nodes, edges: edges };

    const known = {};
    nodes.forEach(function(n) { known[String(n.id)] = true; });

    const nurInfra   = (modus === 'infra');
    const ghosts     = {};   // gid → Ghost-Node
    const ghostEdges = [];
    const edgeSeen   = {};

    lldpQuality.forEach(function(q) {
        const reporter = String((q && q.id) || '');
        // Reporter muss selbst auf der Karte sein, sonst haengt der Ghost im Nichts
        // (z.B. wenn die Gruppen-Auswahl den meldenden Host gar nicht enthaelt).
        if (!reporter || !known[reporter]) return;

        (q.unmatched || []).forEach(function(u) {
            const raw = String((u && u.raw) || '').trim();
            if (!raw) return;
            const gid = 'ghost_' + raw.toLowerCase().replace(/[^a-z0-9_.-]+/g, '_');
            if (known[gid]) return;   // theoretische ID-Kollision → lieber auslassen

            if (!ghosts[gid]) {
                ghosts[gid] = {
                    id: gid, label: raw, host: raw, ip: '', iftype: '',
                    type: 'ghost', severity: 0, problems: 0,
                    _isGhost: true,
                    _ghostSrc:    [],   // 'lldp' / 'cdp'
                    _ghostSeenBy: [],   // Labels der meldenden Hosts (fuer Tooltip)
                    // Zusatzangaben aus der lldpRemTable, sofern das Template sie
                    // liefert. Ueber ein nicht ueberwachtes Geraet ist sonst nur
                    // der Name bekannt — damit wird aus "da haengt sw-edge-03"
                    // ein "da haengt ein Cisco-Switch".
                    _ghostDesc:    '',  // Hersteller/Modell (lldpRemSysDesc)
                    _ghostCaps:    [],  // Bridge / Router / WLAN AP / Telephone
                    _ghostChassis: '',  // Basis-MAC (lldpRemChassisId)
                    _ghostMgmtIp:  '',  // Management-IP (lldpRemManAddr) — echte Adresse
                    groups: [], traffic: { in: 0, out: 0 }
                };
            }
            const g   = ghosts[gid];
            const src = String((u && u.src) || 'lldp');
            if (g._ghostSrc.indexOf(src) === -1) g._ghostSrc.push(src);
            const rlbl = String((q && q.label) || reporter);
            if (g._ghostSeenBy.indexOf(rlbl) === -1) g._ghostSeenBy.push(rlbl);

            // Erster Melder gewinnt: dasselbe Geraet kann von mehreren Nachbarn
            // gesehen werden, und die Angaben sollten identisch sein. Sind sie
            // es nicht, ist die erste so gut wie jede andere — sie zu mischen
            // waere schlechter als eine zu nehmen.
            if (!g._ghostDesc && u && u.desc)       g._ghostDesc    = String(u.desc);
            if (!g._ghostChassis && u && u.chassis) g._ghostChassis = String(u.chassis);
            if (!g._ghostMgmtIp && u && u.mgmt_ip)  g._ghostMgmtIp  = String(u.mgmt_ip);
            if (!g._ghostCaps.length && u && u.caps && u.caps.length) {
                g._ghostCaps = u.caps.slice();
            }

            const eid = 'eghost_' + reporter + '_' + gid;
            if (edgeSeen[eid]) return;
            edgeSeen[eid] = true;
            // Ports in DERSELBEN Form wie bei echten Kanten ({ id: port }),
            // damit nichts, was Kanten liest, einen Sonderfall lernen muss —
            // die Tabellenspalte "Connected to", das Kanten-Panel und der
            // Tooltip greifen alle auf e.ports zu.
            //
            // u.port ist der Port am MELDER: "wo muss ich hin, um das Kabel zu
            // ziehen". u.remote_port ist der, den der Geist selbst nennt; er
            // fehlt oft, weil ein Geraet ohne Monitoring auch nicht
            // zwangslaeufig seinen Portnamen meldet.
            const gports = {};
            if (u && u.port) gports[reporter] = String(u.port);
            if (u && u.remote_port) gports[gid] = String(u.remote_port);
            ghostEdges.push({
                id: eid, source: reporter, target: gid, _isGhostEdge: true,
                ports: gports
            });
        });
    });

    // Erst filtern, wenn ALLE Melder durch sind: die Faehigkeiten eines Geistes
    // koennen vom zweiten Melder kommen, und wer zu frueh aussortiert, wirft
    // einen Switch weg, weil der erste Melder nichts ueber ihn wusste.
    let gefiltert = 0;
    if (nurInfra) {
        Object.keys(ghosts).forEach(function(gid) {
            if (istInfrastruktur(ghosts[gid])) return;
            delete ghosts[gid];
            gefiltert++;
            for (let i = ghostEdges.length - 1; i >= 0; i--) {
                if (ghostEdges[i].target === gid) ghostEdges.splice(i, 1);
            }
        });
    }

    const list = Object.keys(ghosts).map(function(k) { return ghosts[k]; });
    // gefiltert: wie viele der Filter verworfen hat. Null bei eingeschaltetem
    // Filter heisst, dass KEIN Nachbar seine Faehigkeiten meldet — dann sieht
    // die Stufe aus wie "alle", und genau so wurde sie gemeldet.
    if (!list.length) return { nodes: nodes, edges: edges, gefiltert: gefiltert };
    return { nodes: nodes.concat(list), edges: (edges || []).concat(ghostEdges),
             gefiltert: gefiltert };
}

// Baut Cytoscape-Element-Array für alle Hosts.
// Jedes Element bekommt:
//   - data.bgImage: SVG-data:URL aus makeNodeImage (Severity-Ring + Icons)
//   - alle Felder die Tooltip / Detail-Panel / Kontextmenü brauchen
//   - Aggregat-Marker werden durchgereicht (für Group-View)
// perfMode=true: vereinfachte Knoten (Severity-Punkt via sevColor statt SVG-
// Pie) — spart die makeNodeImage-SVG-Erzeugung, entscheidend bei 1000+ Hosts.
export function buildNodeElements(nodes, perfMode) {
    const elements = [];
    nodes.forEach(function(n) {
        const nodeData = {
            id: n.id,
            label: (function() {
                // IP-Adressen nicht als Label nehmen, falls Host-Name verfügbar
                const lbl = n.label || n.host || '';
                if (/^\d+\.\d+\.\d+\.\d+$/.test(lbl) && n.host && n.host !== lbl) return n.host;
                return lbl || String(n.id);
            })(),
            isGroup: false,
            severity: n.severity || 0,
            // Severity-Farbe fuer den Performance-Modus (background-color statt
            // SVG-Image). Offline (unavailable) sticht als grau heraus.
            // Offline sticht als grau heraus; sonst ueber statusColor, das
            // auch das Klemmen uebernimmt und einen Geist nicht gruen faerbt.
            sevColor: n.unavailable ? '#9ca3af' : statusColor(n),
            cpu: n.cpu, memory: n.memory, ping: n.ping, traffic: n.traffic,
            iface_health: n.iface_health || null,
            link_speed: n.link_speed || 0,
            // Blockt dieser Host irgendwo per STP? -> Ring-Klassifizierung
            // (rings.js) wertet es als "STP ist aktiv, kein Loop".
            _stpBlock: n.stp_block === true,
            // STP instabil (Topology-Changes steigen schnell) -> Loop-Fruehwarnung.
            _stpChurn: n.stp_churn === true,
            _stpChurnRate: (typeof n.stp_churn_rate === 'number') ? n.stp_churn_rate : null,
            // Broadcast-Storm (lautester Port ueber der Schwelle) -> aktiver Loop.
            _bcastStorm: n.bcast_storm === true,
            _bcastRate: (typeof n.bcast_rate === 'number') ? n.bcast_rate : null,
            // MAC-Flapping (MACs wechseln den Port, vom Sender gepusht) -> Loop.
            _macFlap: n.mac_flap === true,
            _macFlapN: (typeof n.mac_flap_n === 'number') ? n.mac_flap_n : null,
            // Root-Bridge (CIST/VLAN 1): ist dieser Switch die Wurzel, und wo
            // liegt sie sonst (MAC/Prioritaet/Pfadkosten). Marker + Detail-Panel.
            _stpRoot: n.stp_is_root === true,
            _stpRootMac: (typeof n.stp_root_mac === 'string') ? n.stp_root_mac : null,
            _stpRootPrio: (typeof n.stp_root_prio === 'number') ? n.stp_root_prio : null,
            _stpRootCost: (typeof n.stp_root_cost === 'number') ? n.stp_root_cost : null,
            type: n.type, host: n.host, ip: n.ip, iftype: n.iftype,
            groups: n.groups, _primaryGroup: n._primaryGroup,
            // Proxy-Felder durchreichen. Sie fehlten hier, und das schlug an
            // ZWEI Stellen durch, die beide aus n.data() lesen:
            //   - detail-panel.js baut daraus die "via <Proxy>"-Zeile; sie war
            //     dauerhaft leer
            //   - die Kartensuche fragt ueber nodeToQueryFields() danach.
            //     'proxy:core' verglich gegen einen einzelnen Leerraum, traf
            //     also nichts und dimmte JEDEN Host — eine leere Karte ohne
            //     Fehlermeldung, waehrend dieselbe Abfrage in der Tabelle
            //     funktionierte (die bekommt den Backend-Knoten direkt).
            proxy_name: n.proxy_name || '',
            proxy_group_name: n.proxy_group_name || '',
            problems: n.problems || 0,
            acknowledged: !!n.acknowledged,
            maintenance:  !!n.maintenance,
            // Offline-Status durchreichen (Backend liefert 'unavailable' bool +
            // 'down_since' Unix-TS) — render-tech-style + detail-panel nutzen das.
            unavailable:  !!n.unavailable,
            down_since:   n.down_since || 0,
            down_error:   n.down_error || '',
            // Stale-Detection: max(lastclock) aller Live-Metrik-Items.
            // Wenn das deutlich aelter als 5min ist, ist der Host stale.
            last_seen:    n.last_seen || 0,
            // Extra-Items aus nt:show-Tags + icon_override-Flag
            extra_items:  n.extra_items || [],
            icon_override: !!n.icon_override,
            // WLAN (UniFi-AP): Funkmodule {band:{channel,width,std}} + Client-Zahl
            // (per IP-Join vom SNMP-AP). null/undefined bei Nicht-APs. Badge (icons.js)
            // und WLAN-Sektion (detail-panel.js) lesen das.
            radios: n.radios || null,
            wlan_clients: (typeof n.wlan_clients === 'number') ? n.wlan_clients : null,
            ssids: (n.ssids && n.ssids.length) ? n.ssids : null,
            wlan_satisfaction: (typeof n.wlan_satisfaction === 'number') ? n.wlan_satisfaction : null,
            is_client: !!n.is_client,
            // UniFi-Client: Name des APs, an dem er haengt (aus der uplink.id-
            // Kante). render-tech ruft tagWlanAp VOR buildNodeElements und setzt
            // n.wlan_ap; Tooltip + Detail-Panel nennen ihn. null bei Nicht-Clients.
            wlan_ap: n.wlan_ap || null,
            // VLANs, auf denen dieses Geraet liegt (NT VLAN by SNMP): [{id,name}]
            // fuer den VLAN-Waehler/Filter; null, wo kein nt.vlan.walk vorliegt.
            vlans: (n.vlans && n.vlans.length) ? n.vlans : null,
            // Switch-Stack (NT Switch Stack by SNMP): {members, failed|null} fuer
            // das "×N"-Badge (icons.js) und die Detail-Panel-Zeile; null, wo der
            // Host kein Stack ist. Fehlte bis 5.6.36 hier — das Backend lieferte
            // stack, aber die Whitelist liess es fallen, also zeichnete die Karte
            // nie ein Badge (erst beim echten Gerät aufgefallen).
            stack:        n.stack || null,
            // Custom-Links aus nt:link-Tags (Kontextmenü)
            links:        n.links || [],
            // SLA-Relevanz: haengt ein aktives Problem an einem Zabbix-Service?
            // KPI-Pille (Filter) und Detail-Panel-Badge lesen das.
            sla_relevant: !!n.sla_relevant,
            sla_services: n.sla_services || [],
            pinned: false,   // wird nach cy-Init aus localStorage gesetzt
            note:   ''       // dito
        };
        // Internet-Wolken-Marker durchreichen
        if (n._isInternet) nodeData._isInternet = true;
        // Ghost-Marker + Herkunft durchreichen (§9) — Style, Tooltip und
        // Kontextmenue erkennen daran den nicht-ueberwachten Nachbarn.
        if (n._isGhost) {
            nodeData._isGhost     = true;
            nodeData._ghostSrc    = n._ghostSrc    || [];
            nodeData._ghostSeenBy = n._ghostSeenBy || [];
            // Hersteller, Faehigkeiten und MAC fehlten hier. Das Kontextmenue
            // liest sie aus dem Knoten-Objekt und kam daran; das Detail-Panel
            // liest data() und sah sie nie — es zeigte deshalb leere Felder
            // fuer ein Geraet, ueber das wir durchaus etwas wissen.
            nodeData._ghostDesc    = n._ghostDesc    || '';
            nodeData._ghostCaps    = n._ghostCaps    || [];
            nodeData._ghostChassis = n._ghostChassis || '';
            nodeData._ghostMgmtIp  = n._ghostMgmtIp  || '';
        }
        // Aggregat-Marker durchreichen, damit context-menu sie erkennt
        if (n._isAggregate) {
            nodeData._isAggregate = true;
            nodeData._childCount  = n._childCount;
            nodeData._topProblems = n._topProblems;
            // Der volle Gruppenpfad. Ohne ihn weiss der Klick-Handler in
            // render-tech nicht, WELCHE Ebene er aufklappen soll — und das
            // faellt nicht auf, es passiert dann einfach nichts.
            nodeData._gruppenPfad = n._gruppenPfad;
        }
        // Endgeraete-Buendel durchreichen. Der Tap-Handler in render-tech
        // liest _bundleSwitch, um genau diesen Switch aufzuklappen.
        if (n._isEndpointBundle) {
            nodeData._isEndpointBundle = true;
            nodeData._bundleSwitch     = n._bundleSwitch;
            nodeData._childCount       = n._childCount;
        }
        // Im Performance-Modus kein SVG bauen — der nt-perf-Style nutzt sevColor.
        // WICHTIG: 'none', NICHT '' — der Basis-Node-Style bildet
        // background-image: data(bgImage) ab; ein LEERER String crasht Cytoscapes
        // Style-Parser beim fit()/Layout ("background-image: is invalid" -> null
        // is not an object). 'none' ist ein gueltiger Wert (= kein Bild).
        nodeData.bgImage = perfMode ? 'none' : makeNodeImage(nodeData);
        elements.push({ data: nodeData });
    });
    return elements;
}

// Baut Cytoscape-Edge-Element-Array.
// - Self-Loops werden weggeworfen
// - Beidseitige Edges (A-B und B-A) werden zu einer reduziert (deduplizierung
//   per sortiertem Endpunkt-Paar) — ausser physischen Links: die sind pro
//   Kabel eine Kante (LAG, parallele Kabel) und werden per ID dedupliziert,
//   anschliessend gruppiert annotateBundles() sie (parallel-links.js)
// - Edges zu nicht-existierenden Knoten werden weggeworfen
// - Internet-Edges (e._isInternetEdge) bekommen einen eigenen leeren
//   Traffic-Datensatz und werden NICHT als isLLDP markiert (sonst würde
//   der LLDP-Toggle sie verstecken).
// UniFi-Client -> an welchem AP haengt er? Aus der uplink.id-Kante (src 'unifi')
// den AP-Namen auf den Client-ROHKNOTEN schreiben, VOR buildNodeElements, damit
// Tooltip und Detail-Panel ihn ohne Graph-Zugriff nennen koennen. Nur wenn das
// andere Ende wirklich ein AP ist (type 'wireless') -- ein kabelgebundener
// Client an einem Switch bekommt KEIN wlan_ap (sonst stuende dort faelschlich
// ein Switch als "AP"). Mutiert die uebergebenen Rohknoten.
export function tagWlanAp(nodes, edges) {
    if (!nodes || !edges) return;
    const byId = {};
    nodes.forEach(function(n) { byId[String(n.id)] = n; });
    edges.forEach(function(e) {
        if ((e.src || []).indexOf('unifi') === -1) return;
        const a = byId[String(e.source || e.from || '')];
        const b = byId[String(e.target || e.to || '')];
        if (!a || !b) return;
        if (a.is_client && b.type === 'wireless')      a.wlan_ap = b.label || b.host || '';
        else if (b.is_client && a.type === 'wireless') b.wlan_ap = a.label || a.host || '';
    });
}

export function buildEdgeElements(edges, nodes) {
    const elements = [];
    const nodeIds = {}, edgeSeen = {};
    // nodeById-Map einmal bauen statt pro Edge .find() — bei 500 Hosts × 800
    // Edges spart das ~800k Vergleiche pro Render.
    const nodeById = {};
    nodes.forEach(function(n) { nodeIds[n.id] = true; nodeById[String(n.id)] = n; });

    edges.forEach(function(e, i) {
        const src = String(e.source || e.from || '');
        const tgt = String(e.target || e.to || '');
        if (!nodeIds[src] || !nodeIds[tgt] || src === tgt) return;
        const isHosts = (e._type === 'hosts' || e.kind === 'hosts');
        // hosts-Kanten mit eigenem Key-Prefix dedupen, damit sie NICHT mit
        // einer physischen LLDP-Kante zwischen denselben zwei Hosts kollidieren
        // (Hypervisor↔VM koennte theoretisch beides haben — die gerichtete
        // hosts-Kante soll dann ueberleben).
        // Physical links (LLDP/CDP, ageing) are deduped per EDGE, not per
        // pair: since the backend delivers one edge per cable, two edges
        // between the same hosts are a LAG or parallel cables, not a
        // duplicate. The backend already merges both ends' reports of one
        // cable (LldpEdgeBuilder::findMember). parallel-links.js groups them.
        const isPhysical = !isHosts && !e._isGhostEdge && !e._isInternetEdge
                        && e._type !== 'manual' && e.id !== undefined;
        const k = (isHosts ? 'h_' : '') + [src, tgt].sort().join('_')
                + (isPhysical ? '#' + e.id : '');
        if (edgeSeen[k]) return;
        edgeSeen[k] = true;

        // Hosting/Containment-Kante (nt:parent): GERICHTET Parent→Child, kein
        // Traffic, kein LLDP-Flag (der LLDP-Toggle soll sie nicht verstecken).
        // Style-Engine rendert edge[kind="hosts"] gestrichelt mit Pfeil aufs Child.
        if (isHosts) {
            elements.push({
                data: { id: e.id || ('hosts_' + i), source: src, target: tgt,
                        kind: 'hosts', isLLDP: false,
                        trafficIn: 0, trafficOut: 0, tLabel: '' }
            });
            return;
        }

        // §9 Ghost-Kanten: KEINE Traffic-Berechnung. Sonst erbt die Kante den
        // Node-Summen-Traffic des meldenden Hosts (der Ghost selbst hat 0) und
        // die Weathermap faerbt sie als hoch ausgelastet — voellig irrefuehrend
        // fuer eine Verbindung zu einem Geraet, das wir gar nicht messen.
        // Alternde Kante: nicht mehr gemeldet, aber noch nicht abgelaufen.
        // Wie bei den Ghost-Kanten KEINE Traffic-Berechnung — es gibt keine
        // aktuellen Werte, und der Node-Summen-Traffic der Endpunkte wuerde
        // eine Auslastung vortaeuschen, die niemand gemessen hat.
        if (e.stale) {
            elements.push({
                data: { id: e.id || ('estale_' + i), source: src, target: tgt,
                        trafficIn: 0, trafficOut: 0, tLabel: '', isLLDP: false,
                        portSrc: (e.ports && e.ports[src]) || '',
                        portTgt: (e.ports && e.ports[tgt]) || '',
                        _isStaleEdge: true, lastSeen: e.last_seen || 0 }
            });
            return;
        }

        if (e._isGhostEdge) {
            elements.push({
                data: { id: e.id || ('eghost_' + i), source: src, target: tgt,
                        trafficIn: 0, trafficOut: 0, tLabel: '', isLLDP: false,
                        _isGhostEdge: true }
            });
            return;
        }

        // Endgeraete-Buendel-Kante: eine reine Darstellungskante zum
        // Buendel-Knoten. KEIN Traffic, KEIN isLLDP — ohne eigenen Zweig fiele
        // sie in den Default-Pfad unten und wuerde zur vollwertigen
        // LLDP-Kante: der LLDP-Toggle wuerde sie verstecken, die KPI-Zeile
        // zaehlte sie als echten Link, und sie erbte den Node-Summen-Traffic
        // des Switches. Die Buendel-Kennung bleibt fuers Styling erhalten.
        if (e._isBundleEdge) {
            elements.push({
                data: { id: e.id || ('ebundle_' + i), source: src, target: tgt,
                        trafficIn: 0, trafficOut: 0, tLabel: '', isLLDP: false,
                        _isBundleEdge: true }
            });
            return;
        }

        // Synthetische Internet-Edges: ohne Traffic-Berechnung, ohne LLDP-Flag
        if (e._isInternetEdge) {
            elements.push({
                data: { id: e.id || ('einet_' + i), source: src, target: tgt,
                        trafficIn: 0, trafficOut: 0, tLabel: '', isLLDP: false,
                        _isInternetEdge: true }
            });
            return;
        }

        const srcNode = nodeById[src];
        const tgtNode = nodeById[tgt];
        const tIn  = (srcNode && srcNode.traffic ? srcNode.traffic.in  : 0)
                   + (tgtNode && tgtNode.traffic ? tgtNode.traffic.in  : 0);
        const tOut = (srcNode && srcNode.traffic ? srcNode.traffic.out : 0)
                   + (tgtNode && tgtNode.traffic ? tgtNode.traffic.out : 0);
        const srcDead = (srcNode || {}).severity || 0;
        const tgtDead = (tgtNode || {}).severity || 0;
        const tLabel = (srcDead >= 5 || tgtDead >= 5) ? t('edge.label.no_connection')
                     : (tIn || tOut) ? '\u2193' + fmt(tIn / 2) + '\n\u2191' + fmt(tOut / 2) : '';
        // Edge-Health aus den iface_health-Aggregaten beider Endpunkte:
        // worst-case (max) → wenn EITHER seite Down-Interfaces oder Errors meldet,
        // ist die Verbindung suspekt. False-positives moeglich wenn der Reporter
        // viele Interfaces hat — Tooltip zeigt detaillierte Werte.
        const srcH = (srcNode && srcNode.iface_health) || null;
        const tgtH = (tgtNode && tgtNode.iface_health) || null;
        let downCnt = 0, errorsRate = 0, discardsRate = 0, downRatio = 0;
        if (srcH) {
            downCnt      += srcH.down || 0;
            errorsRate    = Math.max(errorsRate,   srcH.errors   || 0);
            discardsRate  = Math.max(discardsRate, srcH.discards || 0);
            if (srcH.count > 0) downRatio = Math.max(downRatio, (srcH.down || 0) / srcH.count);
        }
        if (tgtH) {
            downCnt      += tgtH.down || 0;
            errorsRate    = Math.max(errorsRate,   tgtH.errors   || 0);
            discardsRate  = Math.max(discardsRate, tgtH.discards || 0);
            if (tgtH.count > 0) downRatio = Math.max(downRatio, (tgtH.down || 0) / tgtH.count);
        }
        // Weathermap-Kapazitaet: Engpass = min der Max-Link-Speeds beider
        // Endpunkte (>0). Ohne Port-Mapping ist das eine Schaetzung — der
        // Tooltip nennt die Basis explizit.
        const spdA = (srcNode && srcNode.link_speed) || 0;
        const spdB = (tgtNode && tgtNode.link_speed) || 0;
        const capBps = linkCapacity(spdA, spdB);
        // Port-Labels (Best-Effort aus dem LLDP-Item-Key des Reporters):
        // Backend liefert edge.ports = {hostid: port} pro gemeldeter Seite —
        // seit §3 lokaler Port am Reporter- UND Remote-Port am Nachbar-Ende.
        const ports = e.ports || {};

        // §3 Per-Link-Traffic: liegt fuer ein Ende eine echte Port-Metrik vor
        // (LLDP-Lokalport ↔ ifIndex korreliert im Backend), ersetzt sie die
        // Node-Summen-Schaetzung — aus geschaetzter Weathermap wird gemessene.
        // port_metrics ist nach Reporter-Hostid gekeyt (in/out/speed des Ports).
        // perLink steuert, dass traffic.js NICHT durch 2 teilt (kein Doppelzaehlen).
        // NUR wenn wirklich Port-Traffic vorliegt. Seit der Builder auch aus
        // Speed, Errors oder Discards allein einen port_metrics-Eintrag
        // anlegt, gibt es Eintraege OHNE in/out — und die als "am Port
        // gemessen" auszuzeichnen waere genau die Halbwahrheit, gegen die das
        // Panel antritt: 0 b/s mit gruener Messmarke statt der ehrlichen
        // Schaetzung aus den Knotensummen.
        // Der Eintrag MIT Zaehlern gewinnt, egal an welchem Ende er haengt.
        // Vorher gewann das SRC-Ende schon dadurch, dass es existierte: hatte
        // es nur Speed oder Errors, fiel die Kante auf die Schaetzung zurueck,
        // obwohl das andere Ende gemessene Werte hatte.
        const pmSrc = (e.port_metrics && e.port_metrics[src]) || null;
        const pmTgt = (e.port_metrics && e.port_metrics[tgt]) || null;
        const hatZaehler = function(p) { return !!(p && p.in !== undefined && p.out !== undefined); };
        const pm = hatZaehler(pmSrc) ? pmSrc : (hatZaehler(pmTgt) ? pmTgt : null);
        const pmRaw = pm || pmSrc || pmTgt;
        let perLink = false, eIn = tIn, eOut = tOut, eCap = capBps, tLbl = tLabel;
        let portErr = null, portDrop = null;
        // Errors/Discards gelten auch ohne Traffic-Item — sie sind eine eigene
        // Messung am Port und haengen nicht daran, ob Octets gezaehlt werden.
        if (pmRaw) {
            if (pmRaw.errors   !== undefined) portErr  = pmRaw.errors;
            if (pmRaw.discards !== undefined) portDrop = pmRaw.discards;
        }
        // IST DIESER PORT UNTEN? Nicht: wie viele Ports des Gehaeuses sind es.
        //
        // Die Kantenfarbe hing an einem Anteil ueber ALLE Interfaces beider
        // Hosts, und ab der Haelfte wurde sie rot. Auf einem Access-Switch, wo
        // die Haelfte der Ports ungenutzt (aber aktiv) ist, faerbte das jede
        // Verbindung des Geraets rot — gemeldet mit Screenshot: "Ports down 17
        // (55%)" neben einer Kante mit 0 Fehlern und 0 Discards. Die Farbe log
        // damit an genau der Stelle, an der man ihr glauben soll.
        //
        // Wissen wir es fuer die Ports DIESER Kante, entscheiden die. Nur wenn
        // keine Portzuordnung existiert, bleibt die Hostsumme als Rueckfall.
        let portDown = null;
        [pmSrc, pmTgt].forEach(function(pm2) {
            if (pm2 && pm2.down !== undefined) portDown = portDown || pm2.down === true;
        });
        if (pm) {
            perLink = true;
            // in/out konsistent aus Sicht des SRC-Knotens: pm ist nach Reporter-
            // Hostid gekeyt; ist der Reporter das TGT-Ende, sind pm.in/out relativ
            // zu SRC gespiegelt → sonst kippen ↓/↑ je nach Melde-Reihenfolge.
            const fromSrc = (pm === pmSrc);
            eIn  = (fromSrc ? pm.in  : pm.out) || 0;
            eOut = (fromSrc ? pm.out : pm.in)  || 0;
            if (pm.speed) eCap = pm.speed;
            // Errors/Discards AN DIESEM PORT. Die Felder ifaceErr/ifaceDrop
            // weiter unten sind etwas anderes: ein Host-Aggregat ueber ALLE
            // Interfaces beider Endpunkte, gebaut fuer die Kantenfaerbung.
            // Fuer eine Portansicht sagt es nichts — ein Switch mit einem
            // defekten Uplink traegt es sonst an jeder seiner Kanten.
            if (pm.errors   !== undefined) portErr  = pm.errors;
            if (pm.discards !== undefined) portDrop = pm.discards;
            tLbl = (srcDead >= 5 || tgtDead >= 5) ? t('edge.label.no_connection')
                 : (eIn || eOut) ? '↓' + fmt(eIn) + '\n↑' + fmt(eOut) : '';
        }

        // UniFi-WLAN-Assoziation: eine uplink.id-Kante (src 'unifi') ist
        // DRAHTLOS, wenn ein Ende ein Client ist (Client haengt per WLAN am AP)
        // oder BEIDE Enden APs sind (Mesh). AP->Switch ueber uplink.id bleibt
        // kabelgebunden. traffic.js zeichnet drahtlose Kanten eigen (cyan,
        // gepunktet), das Detail-Panel markiert den Peer mit dem WLAN-Glyph.
        const _isUnifiEdge = (e.src || []).indexOf('unifi') !== -1;
        const _unifiWireless = _isUnifiEdge && (
            (srcNode && srcNode.is_client) || (tgtNode && tgtNode.is_client)
            || (srcNode && tgtNode && srcNode.type === 'wireless' && tgtNode.type === 'wireless'));

        elements.push({
            data: { id: 'e' + i, source: src, target: tgt,
                    portSrc: ports[src] || '', portTgt: ports[tgt] || '',
                    // ifIndex je Seite, fuers Port-Panel: damit es die
                    // Spark-Kurve genau dieses Ports anfragen kann. Derselbe
                    // Index wie in der Spark-Action (port_idx vom Backend).
                    portSrcIdx: (e.port_idx && e.port_idx[src]) || '',
                    portTgtIdx: (e.port_idx && e.port_idx[tgt]) || '',
                    trafficIn: eIn, trafficOut: eOut, tLabel: tLbl, isLLDP: true,
                    // Discovery-Quelle(n): ['lldp'], ['cdp'], oder ['cdp','lldp']
                    // wenn die Verbindung von beiden Protokollen gemeldet wurde
                    src: e.src || [],
                    // WER die Kante gemeldet hat. Melden beide Endpunkte
                    // einander, ist sie beidseitig bestaetigt; sieht nur eine
                    // Seite den Nachbarn, ist das ein Diagnosehinweis — meist
                    // LLDP auf der Gegenseite aus, seltener eine Fehlzuordnung.
                    // Seit kurzem da. Gegenstueck zu _isStaleEdge; wird
                    // serverseitig gesetzt, weil nur dort bekannt ist, wann
                    // die Kante zum ersten Mal auftauchte.
                    _isFreshEdge: e.fresh === true,
                    confirmed: e.confirmed === true,
                    reporters: e.reporters || [],
                    // Wie sicher diese Kante ist (0-100) und WORAUF sie beruht.
                    // Bis 5.3 sah auf der Karte jede Verbindung gleich sicher
                    // aus, obwohl die eine von zwei Geraeten unabhaengig
                    // bestaetigt wird und die andere auf einem gekuerzten Namen
                    // beruht.
                    confidence: (typeof e.confidence === 'number') ? e.confidence : null,
                    matchKind: e.match || '',
                    // Wie der gemeldete Nachbar-Port auf ein Interface der
                    // Gegenseite aufgeloest wurde: '' (gar nicht), 'exact'
                    // oder 'normalized'. Letzteres ist eine Annahme ueber
                    // Schreibweisen und wird im Panel als solche benannt.
                    portMatch: e.port_match || '',
                    // Interface-Health-Aggregat fuer Edge-Styling + Tooltip.
                    // downRatio (worst-case beider Endpunkte) steuert das
                    // Edge-Coloring — der Roh-Count wuerde bei einem Switch
                    // mit vielen unbenutzten Ports jede Edge rot faerben.
                    ifaceDown: downCnt, ifaceErr: errorsRate, ifaceDrop: discardsRate,
                    ifaceDownRatio: downRatio,
                    // true/false = an DIESEM Port gemessen, null = unbekannt.
                    portDown: portDown,
                    // Link-Kapazitaet in bps (0 = unbekannt) fuer Weathermap;
                    // perLink=true → echte Port-Metrik statt Node-Schaetzung
                    capBps: eCap, perLink: perLink,
                    portErr: portErr, portDrop: portDrop,
                    // Link-Uptime je Seite (Sekunden, aus port_metrics.uptime).
                    // Per Seite, nicht als einzelner Wert: die beiden Ports
                    // einer Leitung koennen verschieden lange stehen.
                    portSrcUptime: (pmSrc && pmSrc.uptime !== undefined) ? pmSrc.uptime : null,
                    portTgtUptime: (pmTgt && pmTgt.uptime !== undefined) ? pmTgt.uptime : null,
                    // STP-Zustand je Ende (dot1dStpPortState: 2=blocking,
                    // 5=forwarding, 1/3/4/6 = disabled/listening/learning/broken).
                    // _isStpBlocked, wenn IRGENDEIN Ende blockt: ein geblockter
                    // Redundanzlink traegt LLDP und meldet "up", leitet aber nicht
                    // weiter -- die Karte strichelt/dimmt ihn statt ihn als aktiv
                    // zu zeichnen.
                    stpSrc: (pmSrc && pmSrc.stp !== undefined) ? pmSrc.stp : null,
                    stpTgt: (pmTgt && pmTgt.stp !== undefined) ? pmTgt.stp : null,
                    _isStpBlocked: !!((pmSrc && pmSrc.stp === 2) || (pmTgt && pmTgt.stp === 2)),
                    // UniFi-Funkverbindung (Client<->AP oder AP<->AP-Mesh) —
                    // traffic.js faerbt sie cyan/gepunktet, nicht nach Auslastung.
                    _unifiWireless: _unifiWireless,
                    // VLANs auf dieser Kante (NT VLAN by SNMP, "mindestens ein
                    // Ende") -> VLAN-Filter; null ohne VLAN-Daten.
                    vlans: (e.vlans && e.vlans.length) ? e.vlans : null }
        });
    });
    return annotateBundles(elements);
}

// Stabiler Schluessel einer Kante aus Hostpaar + Portindex-Paar,
// richtungsunabhaengig (beide Paare sortiert). Der Auto-Refresh braucht ihn,
// um gemessene Portwerte auf die SCHON GEZEICHNETE Cytoscape-Kante zu
// uebertragen, ohne neu zu layouten — die Kanten-id ('e'+i) ist dafuer
// unbrauchbar, weil i an der Array-Reihenfolge haengt. Parallele Member
// desselben Hostpaars trennt das Portindex-Paar; Member ganz ohne Portindex
// tragen auch keine Port-Metrik, ihre Kollision ist damit folgenlos.
export function edgeStatusKey(d) {
    const pair = [String(d.source), String(d.target)].sort().join('\u0001');
    const idx  = [String(d.portSrcIdx || ''), String(d.portTgtIdx || '')].sort().join('\u0001');
    return pair + '\u0002' + idx;
}

// Nur die GEMESSENEN/abgeleiteten Felder einer Kante: alles, was zwischen zwei
// Refreshes kippen kann und was applyTrafficHeatmap()/link-quality.js liest.
// Strukturelles (Buendel-Geometrie bundleIdx/cpd/portShift, Ghost-/Stale-
// Flags, Portlabels) bleibt bewusst aussen vor — das aendert sich nur beim
// Voll-Render, und es zu ueberschreiben wuerde ein collapstes Buendel zerlegen.
// ABGELEITETE Felder (_isStpBlocked, _unifiWireless) gehoeren MIT in die Liste,
// nicht nur ihre Rohwerte: applyTrafficHeatmap liest den BOOLEAN _isStpBlocked
// (nicht stpSrc/stpTgt direkt) und _unifiWireless. stpSrc/stpTgt allein zu
// uebertragen faerbte einen frisch geblockten Redundanzlink erst beim
// Voll-Render gedimmt — genau die #32-Luecke, nur fuer STP statt portDown.
export const MEASURED_EDGE_FIELDS = ['trafficIn', 'trafficOut', 'tLabel', 'portDown',
    'ifaceDown', 'ifaceErr', 'ifaceDrop', 'ifaceDownRatio', 'capBps', 'perLink',
    'portErr', 'portDrop', 'portSrcUptime', 'portTgtUptime', 'stpSrc', 'stpTgt',
    '_isStpBlocked', '_unifiWireless', 'confirmed', 'reporters', 'confidence'];

// Aus frischen Backend-Kanten den gemessenen Stand je edgeStatusKey. Baut die
// Kanten mit DERSELBEN Logik wie der Erstaufbau (buildEdgeElements), damit
// Refresh und Render den Portzustand nie verschieden ableiten — genau die
// Luecke aus #32: der Refresh liess portDown auf der bestehenden Kante stehen,
// weil die Heatmap ihn von dort las und niemand ihn nachzog. Reine Funktion
// (kein Cytoscape) -> ci:frontend kann sie pruefen.
export function measuredEdgeStatus(edges, nodes) {
    const out = {};
    buildEdgeElements(edges || [], nodes || []).forEach(function(el) {
        const d = el.data;
        if (!d || !d.isLLDP) return;
        const m = {};
        MEASURED_EDGE_FIELDS.forEach(function(k) { m[k] = d[k]; });
        out[edgeStatusKey(d)] = m;
    });
    return out;
}
