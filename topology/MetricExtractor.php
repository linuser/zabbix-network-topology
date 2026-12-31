<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * MetricExtractor
 *
 * Zweiter Schnitt der Data.php-Aufteilung (Review §6) — und der wichtigste:
 * die Metrik-Klassifikation. Sie war mit ~290 Zeilen der groesste Block im
 * 1200-Zeilen-doAction() und zugleich der, der am dringendsten Tests braucht:
 * hier wird aus rohen Item-Keys geraten, was CPU, Memory, Traffic, Link-Speed,
 * Interface-Health und Ping eines Hosts sind — quer ueber Agent-, SNMP-,
 * Proxmox-, Windows- und hrStorage-Varianten. Genau in dieser Heuristik sass
 * schon einmal ein Bug, der CPU/Memory fuer JEDEN Host leer liess.
 *
 * Der Block ist vollstaendig REIN: rein gehen die Items (mit injiziertem
 * 'lastvalue'), raus kommen sieben Arrays. Kein API-Call, kein Controller-
 * Zustand, keine Seiteneffekte. Dadurch ist er erstmals einzeln pruefbar,
 * ohne eine ganze Zabbix-Request-Umgebung hochzuziehen — was das Review als
 * Kernproblem der Monolith-Datei benennt.
 *
 * Die interne Mechanik (Reihenfolge der Branches, Oper/Admin-Korrelation,
 * Memory-Prioritaeten, hrStorage-Aufloesung) ist unveraendert aus Data.php
 * uebernommen — dies ist ein reiner Struktur-Umbau, keine Verhaltensaenderung.
 */
final class MetricExtractor {

    /**
     * Klassifiziert die Items eines Requests zu Host-Metriken.
     *
     * @param array $items_a  Items MIT bereits injiziertem 'lastvalue'
     *
     * @return array{
     *     traffic:  array<string, array{in: float, out: float}>,
     *     iface:    array<string, array{down: int, errors: float, discards: float, count: int}>,
     *     speed:    array<string, float>,
     *     cpu:      array<string, float>,
     *     memory:   array<string, int>,
     *     ping:     array<string, mixed>,
     *     lldp_raw: array<int, array{hostid: string, key_: string, lastvalue: mixed, src: string}>,
     *     port_traffic: array<string, array<string, array{in: float, out: float}>>,
     *     port_speed:   array<string, array<string, float>>,
     *     lldp_ports:   array<string, array<string, array{id?: string, desc?: string}>>,
     *     lldp_meta:    array<string, array<string, array{desc?: string, caps?: string, chassis?: string, chassis_subtype?: string, mgmt_ip?: string}>>
     * }
     */
    public static function extract(array $items_a): array {
        // ── 4. PROCESS ITEMS ──────────────────────────────────────────────
        $host_traffic   = [];
        // Interface-Health pro Host: aggregiert ueber alle Interfaces.
        //   down_count    Anzahl Interfaces mit ifOperStatus != 1 (up)
        //   errors_rate   Summe in+out Errors/sec ueber alle Interfaces
        //   discards_rate Summe in+out Discards/sec ueber alle Interfaces
        //   iface_count   Anzahl beobachteter Interfaces (Kontext)
        $host_iface     = [];   // hid => ['down'=>N, 'errors'=>X, 'discards'=>X, 'count'=>N]
        $port_status    = [];   // hid => [ifIndex => true(=down) | false(=up)]
        $iface_lastchg  = [];   // hid => [ifIndex => ifLastChange (TimeTicks)]
        $sys_uptime     = [];   // hid => sysUpTime (TimeTicks)
        $iface_oper     = [];   // hid => [ifaceParam => operStatus]  (Roh-Sammlung)
        $iface_admin    = [];   // hid => [ifaceParam => adminStatus] (fuer Korrelation)
        $host_speed     = [];   // hid => max Link-Speed in bps (Weathermap-Kapazitaet)
        $lldp_raw       = [];
        // §3 Port-zu-Port: per-Interface-Traffic/-Speed (ifIndex-Key) + Remote-Port
        // je LLDP/CDP-SNMPINDEX. Getrennt von den Host-Aggregaten oben, damit die
        // bestehende Knoten-Metrik unveraendert bleibt.
        $port_traffic   = [];   // hid => [ifIndex => ['in'=>bps, 'out'=>bps]]
        $port_speed     = [];   // hid => [ifIndex => bps]
        // Errors/Discards PRO Interface — zusaetzlich zur Host-Summe unten.
        //
        // Die Werte wurden schon immer erhoben, aber nur aufsummiert. Damit
        // trug eine Kante am Ende die Host-Zahl ("worst case beider
        // Endpunkte"), und die sagt ueber DIESEN Link nichts: ein Switch mit
        // einem einzigen defekten Uplink faerbte so jede seiner Kanten. Fuer
        // die Faerbung ist das Aggregat richtig, fuer eine Portansicht nicht.
        $port_errors    = [];   // hid => [ifIndex => errors/s]
        $port_discards  = [];   // hid => [ifIndex => discards/s]
        $port_stp       = [];   // hid => [ifIndex => dot1dStpPortState (2=blocking,5=forwarding)]
        $host_stp_churn = [];   // hid => dot1dStpTopChanges-Rate (changes/s) — Loop-Fruehwarnung
        $host_stp_root  = [];   // hid => dot1dStpDesignatedRoot (Hex der Wurzel-Bridge-ID)
        $host_stp_self  = [];   // hid => dot1dBaseBridgeAddress (Hex der eigenen Bridge-MAC)
        $host_stp_rootcost = []; // hid => dot1dStpRootCost (Pfadkosten zur Wurzel, 0 = ist Wurzel)
        $host_bcast_max = [];   // hid => max Broadcast-Paketrate ueber alle Ports (pkts/s) — Storm
        $host_mac_flap  = [];   // hid => Anzahl MACs mit Portwechsel (Trapper nt.mac.flap) — Flap
        // EIGEN-Identitaet: die MAC(s), die ein Host als seine eigene meldet
        // (lldpLocChassisId / dot1dBaseBridgeAddress). Damit loest der
        // LldpEdgeBuilder einen Nachbarn, der diesen Host nur per MAC nennt
        // (Cisco CDP: device-id = MAC, kein Name), direkt auf ihn auf.
        $host_self_mac  = [];   // hid => [mac-string, ...]
        // Interface-NAME je ifIndex, sofern das Template ihn liefert.
        //
        // Ohne ihn zeigt die Kante am eigenen Ende eine nackte Zahl ("9") und
        // am Nachbar-Ende einen Namen ("Gi1/0/8") — der Nachbar meldet seinen
        // Port ueber LLDP als Text, das eigene Ende kennt nur den ifIndex, mit
        // dem die Metrik korreliert wird. Asymmetrisch und fuer den Leser
        // unbrauchbar.
        //
        // Reihenfolge: ifName ("Gi1/0/9") vor ifDescr ("GigabitEthernet1/0/9")
        // vor ifAlias (frei vergebene Beschreibung). ifAlias ist zuletzt, weil
        // er oft leer ist oder etwas ganz anderes sagt ("Uplink Rechenzentrum")
        // — als Portbezeichnung taugt er nur, wenn nichts anderes da ist.
        $port_names     = [];   // hid => [ifIndex => name]
        $port_name_rank = [];   // hid => [ifIndex => Rang der Quelle]
        $lldp_ports     = [];   // hid => [snmpindex => ['id'=>?, 'desc'=>?]]
        $lldp_meta      = [];   // hid => [snmpindex => ['desc'|'caps'|'chassis']]
        $lldp_named     = [];   // hid => [snmpindex => true] — Index hat schon einen Namen
        $host_cpu       = [];
        // hrProcessorLoad: Summe und Kernzahl getrennt, damit am Ende ein
        // echter Mittelwert steht und nicht eine Kette von Halbierungen.
        $hr_cpu_sum     = [];
        $hr_cpu_cnt     = [];
        // system.cpu.util[<n>] (reine CPU-Index-Form, z.B. TrueNAS-SNMP): echte
        // Gesamtlast dieses Prozessors, aber nur als FALLBACK — ein direkter
        // Gesamtwert (bare key / idle / perf_counter) gewinnt. Summe/Anzahl, am
        // Ende gemittelt (ein oder mehrere Indizes -> ein %), aufgeloest nach
        // dem Item-Loop, damit die Reihenfolge der Items nichts entscheidet.
        $cpu_idx_sum    = [];
        $cpu_idx_cnt    = [];
        $host_mem_used  = [];   // bytes (used)
        $host_mem_total = [];   // bytes (total)
        $host_mem_avail = [];   // bytes (available/free) \u2014 wenn used fehlt
        $host_mem_pct   = [];   // direkter Prozent-Wert (Top-Prio)
        $host_ping      = [];

        // SNMP memory helper: hrStorage entries per host
        // hrStorageType .1.3.6.1.2.1.25.2.1.2 = RAM
        $hr_used  = [];  // hostid => [index => bytes]
        $hr_total = [];
        $hr_type  = [];

        // UniFi geraeteweiter Uplink-Durchsatz (uplink.rx/tx): hid => [in, out].
        $uplink_rate = [];
        // WLAN-Funkmodule je UniFi-AP (hid => band => {channel,width,std,cu}).
        $radios = [];
        // WLAN-Client-Zahl je UniFi-AP (hid => int), aus wlan.clients.
        $wlan_clients = [];
        // Ausgestrahlte SSIDs je UniFi-AP (hid => [{ssid,clients,guest},...]),
        // aus wlan.ssids (vap_table, nach Name zusammengefasst).
        $ssids = [];
        // WLAN-Satisfaction je UniFi-AP (hid => int 0..100), aus wlan.satisfaction
        // (geraeteweiter UniFi-Erlebnisscore). Niedrig = WLAN degradiert.
        $wlan_sat = [];
        // VLAN-Mitgliedschaft je Host (hid => {vlans, byIfIndex, access}), aus
        // dem nt.vlan.walk-Text (NT VLAN by SNMP). Fuer Knoten + Kanten (3.5b).
        $host_vlan = [];
        // Switch-Stack je Host (hid => {members, failed|null}), aus dem
        // nt.stack.walk-Text (NT Switch Stack by SNMP) via EntityStackParser.
        // null/fehlend, wo der Host kein Stack ist — dann kein Badge.
        $host_stack = [];
        // Hardware-Gesundheit je Host (hid => {state, sensors[]}), aus dem
        // nt.hw.walk-Text (NT Hardware Health by SNMP) via HwSensorParser —
        // HIER nur operStatus-Benotung; die Temperatur-Schwelle kommt spaeter
        // (NetworkTopologyData, braucht {$NT.HW.TEMP.*}-Makros). Fehlend, wo der
        // Host keine ENTITY-SENSOR-Daten liefert — dann kein Badge.
        $host_hw = [];
        // #31: lokale LLDP-Port-Tabelle je Host (hid => [localPort => {id,subtype,
        // desc}]), aus dem nt.lldp.locports-Walk (NT LLDP Local Ports by SNMP).
        // LldpEdgeBuilder loest damit den echten ifIndex auf, wo
        // lldpRemLocalPortNum != ifIndex ist (Arista/Mellanox/Cumulus).
        $lldp_local = [];

        foreach ($items_a as $item) {
            $hid = $item['hostid'];
            $key = $item['key_'];
            $val = $item['lastvalue'];

            // VLAN-Tabellen: EIN Walk-Text, vom VlanParser in die VLAN-
            // Mitgliedschaft je Host zerlegt. Exakter Key, kein Substring —
            // danach ist fuer dieses Item nichts weiter zu tun.
            if ($key === 'nt.vlan.walk') {
                if ((string) $val !== '') {
                    $host_vlan[$hid] = VlanParser::vlansForHost((string) $val);
                }
                continue;
            }

            // Switch-Stack: EIN ENTITY-MIB-Walk, vom EntityStackParser in
            // {members, failed} zerlegt (null, wenn kein Stack). Exakter Key,
            // kein Substring; danach ist fuer dieses Item nichts weiter zu tun.
            if ($key === 'nt.stack.walk') {
                if ((string) $val !== '') {
                    $stack = EntityStackParser::parse((string) $val);
                    if ($stack !== null) {
                        $host_stack[$hid] = $stack;
                    }
                }
                continue;
            }

            // Hardware-Gesundheit: EIN ENTITY-SENSOR-Walk, vom HwSensorParser in
            // {state, sensors} zerlegt (null, wenn kein Sensor). Exakter Key;
            // die Temperatur-Schwelle folgt spaeter (Makros), hier reicht der
            // operStatus. Danach ist fuer dieses Item nichts weiter zu tun.
            if ($key === 'nt.hw.walk') {
                if ((string) $val !== '') {
                    $hw = HwSensorParser::parse((string) $val);
                    if ($hw !== null) {
                        $host_hw[$hid] = $hw;
                    }
                }
                continue;
            }

            // Hardware-Gesundheit bei MikroTik: EIN MIKROTIK-MIB-Health-Walk,
            // vom MikrotikHealthParser in DASSELBE {state, sensors}-Format
            // zerlegt wie ENTITY-SENSOR (MikroTik bedient OID 99 nicht). Ein Host
            // trägt das eine ODER das andere Template; derselbe hw-Topf.
            if ($key === 'nt.hw.mt.walk') {
                if ((string) $val !== '') {
                    $hw = MikrotikHealthParser::parse((string) $val);
                    if ($hw !== null) {
                        $host_hw[$hid] = $hw;
                    }
                }
                continue;
            }

            // #31: lokale LLDP-Port-Tabelle — EIN Walk-Text, vom
            // LldpLocalPortParser in [localPort => {id,subtype,desc}] zerlegt.
            // Exakter Key, kein Substring; danach ist nichts weiter zu tun.
            if ($key === 'nt.lldp.locports') {
                if ((string) $val !== '') {
                    $lldp_local[$hid] = LldpLocalPortParser::parseWalk((string) $val);
                }
                continue;
            }

            // §3b Per-Interface-Traffic: ifIndex + Richtung aus SNMP-Octets-Keys
            // (ifHCInOctets.8 / net.if.in[ifHCInOctets.8] / ifInOctets.8). Eigenes
            // Array — stoert die Host-Aggregation unten NICHT. net.if.*-Werte sind
            // schon bits/s (Template-Preprocessing ×8); rohe *Octets sind octets/s
            // → hier ×8. Nur numerische ifIndex-Keys; agent-Namens-Interfaces
            // ("ens18") haben ohnehin keinen LLDP-Port-Bezug.
            // ifIndex-Trenner ist je nach Template ein Punkt (net.if.in[ifHCInOctets.8])
            // oder eine Klammer (ifHCInOctets[8]) → [.\[] deckt beide.
            // Billiger strpos-Vorfilter vor dem Regex: die grosse Mehrheit der
            // Items (CPU/Mem/Ping/Status) enthaelt weder "Octets" noch "Speed",
            // spart also je einen Regex-Lauf pro Item im Hot-Loop.
            if (strpos($key, 'Octets') !== false
                    && preg_match('/(?:HC)?(In|Out)Octets[.\[](\d+)/', $key, $om)) {
                $ifx  = $om[2];
                $bits = (strpos($key, 'net.if') === 0) ? (float) $val : (float) $val * 8;
                if (!isset($port_traffic[$hid][$ifx])) $port_traffic[$hid][$ifx] = ['in' => 0.0, 'out' => 0.0];
                $port_traffic[$hid][$ifx][strtolower($om[1])] += $bits;
            } elseif (($snmp_if = self::snmpIfKey($key)) !== null
                    && ($snmp_if[0] === 'in' || $snmp_if[0] === 'out')) {
                // net.if.in[24] — der MIB-Name fehlt im Schluessel, der Index
                // steht nackt in der Klammer. So heissen die Interface-Items in
                // einer ganzen Familie offizieller Zabbix-Templates (Cisco
                // Catalyst 3750V2, Nexus 9000, pfSense, OPNsense) und in
                // Vorlagen, die davon abgeleitet sind. Die Werte sind dort per
                // Preprocessing schon bits/s.
                //
                // Die Suche oben verlangte "Octets" im Schluessel und sah diese
                // Items deshalb nie. Die Karte schaetzte aus Knotensummen und
                // gab als Grund an, lldpRemLocalPortNum passe nicht zum ifIndex
                // — der Melder hat daraufhin beide Switches durchgewalkt und
                // bewiesen, dass es passt (Issue #16). Der Hinweis war falsch,
                // nicht seine Geraete.
                $ifx = $snmp_if[1];
                if (!isset($port_traffic[$hid][$ifx])) $port_traffic[$hid][$ifx] = ['in' => 0.0, 'out' => 0.0];
                $port_traffic[$hid][$ifx][$snmp_if[0]] += (float) $val;
            }
            // §3b Per-Interface-Speed als Auslastungs-Divisor (optional). ifHighSpeed
            // = Mbps (highSpeedBps normalisiert, gleiche Heuristik wie Host-Speed);
            // ifSpeed = bps direkt.
            if (($snmp_sp = self::snmpIfKey($key)) !== null && $snmp_sp[0] === 'speed') {
                // net.if.speed[24]: dieselbe Template-Familie, schon in bps.
                $sp = (float) $val;
                if ($sp > 0) $port_speed[$hid][$snmp_sp[1]] = $sp;
            }
            if (strpos($key, 'Speed') !== false) {
                if (preg_match('/ifHighSpeed[.\[](\d+)/', $key, $sm)) {
                    $sp = self::highSpeedBps($val);
                    if ($sp > 0) $port_speed[$hid][$sm[1]] = $sp;
                } elseif (preg_match('/ifSpeed[.\[](\d+)/', $key, $sm)) {
                    $sp = self::speedBps($val);
                    if ($sp > 0 && !isset($port_speed[$hid][$sm[1]])) $port_speed[$hid][$sm[1]] = $sp;
                }
            }

            // §3f UniFi-Ports (Vorlage „UniFi Network API – Device"): die Portliste
            // kommt NICHT per SNMP, sondern als eigene port.<feld>[<idx>]-Items aus
            // der Controller-API. Damit Knoten-Health (down-Count) und der
            // Auslastungs-Divisor OHNE Sonderpfad greifen, wird port.state in
            // dieselbe Oper/Admin-Korrelation wie SNMP eingespeist (UP->1, DOWN->2,
            // admin immer up — die API trennt admin-down nicht) und port.speed in
            // port_speed. KEIN Per-Port-Traffic: die neue UniFi Network Integration
            // API liefert je Port kein Byte-Feld (gemessen 2026-10-26), nur
            // geraeteweit (uplink.rx/tx) — darum hier bewusst keine port_traffic-Zeile.
            // strpos-Vorfilter wie bei Octets/Speed/STP, damit das Regex nicht auf
            // jedes Item laeuft; <idx> ist schon die Frontportnummer.
            if (strpos($key, 'port.') === 0) {
                if (preg_match('/^port\.state\[(\d+)\]$/', $key, $pm) && (string) $val !== '') {
                    $iface_oper[$hid][$pm[1]]  = strcasecmp((string) $val, 'UP') === 0 ? 1 : 2;
                    $iface_admin[$hid][$pm[1]] = 1;
                } elseif (preg_match('/^port\.speed\[(\d+)\]$/', $key, $pm)) {
                    $sp = (float) $val;
                    if ($sp > 0) $port_speed[$hid][$pm[1]] = $sp;
                }
            }

            // §3g UniFi geraeteweiter Uplink-Durchsatz. uplink.rx/tx sind je Geraet
            // EIN Wert (der Durchsatz ueber seinen Uplink), laut Item-Unit schon
            // bit/s — rx = empfangen (Download), tx = gesendet (Upload). Die Kante
            // aus uplink.id haengt ihn als ihren Durchsatz an (LldpEdgeBuilder),
            // ehrlich geraeteweit, NICHT per Port: die UniFi-API liefert keinen
            // Per-Port-Traffic. Ohne Kapazitaet (die API nennt keine) faerbt die
            // Weathermap diese Kante nicht nach Auslastung, zeigt aber den Durchsatz.
            if ($key === 'uplink.rx') {
                if ((string) $val !== '') $uplink_rate[$hid]['in'] = (float) $val;
            } elseif ($key === 'uplink.tx') {
                if ((string) $val !== '') $uplink_rate[$hid]['out'] = (float) $val;
            }

            // §3h WLAN-Funkmodule je UniFi-AP: Kanal/Standard/Breite aus der
            // Integration-API (radio.channel/standard/channelWidth[<band>],
            // band = "2.4"/"5"), die Client-ZAHL (wlan.clients) und die
            // Funkkanal-Auslastung (wlan.cu[<band>], Prozent) aus der KLASSISCHEN
            // Controller-API (/stat/device: num_sta bzw. radio_table_stats.cu_total,
            // gemessen 2026-10-26, derselbe API-Key). Seit 5.5.83 liegt die
            // Client-Zahl damit direkt am AP-Host statt per IP-Join von einem
            // separaten SNMP-Host — der frühere WlanResolver-Umweg entfällt. Den
            // 802.11-Standard liefert nur die Integration-API, darum bleibt die
            // dort; cu nur die klassische. Beide schreiben in dieselbe radios-Map.
            if (strpos($key, 'radio.') === 0
                    && preg_match('/^radio\.(channel|standard|channelWidth)\[([0-9.]+)\]$/', $key, $rm)
                    && (string) $val !== '') {
                $band = $rm[2];
                if ($rm[1] === 'channel') {
                    $radios[$hid][$band]['channel'] = (int) $val;
                }
                elseif ($rm[1] === 'standard') {
                    $radios[$hid][$band]['std'] = (string) $val;
                }
                else {   // channelWidth, Hz -> MHz
                    $radios[$hid][$band]['width'] = (int) round((float) $val / 1e6);
                }
            }
            elseif ($key === 'wlan.clients') {
                if ((string) $val !== '') $wlan_clients[$hid] = (int) $val;
            }
            elseif ($key === 'wlan.satisfaction') {
                // Negativ = UniFi-Idle-Sentinel (-1, AP ohne Clients) -> KEIN Score.
                // Defensiv auch im Backend geklammert, falls das Item nicht die
                // dokumentierte JS-Vorverarbeitung nutzt (sonst „-1 %" rot). 5.5.90.
                if ((string) $val !== '' && (float) $val >= 0) {
                    $wlan_sat[$hid] = (int) round((float) $val);
                }
            }
            elseif (strpos($key, 'wlan.cu[') === 0
                    && preg_match('/^wlan\.cu\[([0-9.]+)\]$/', $key, $cm)
                    && (string) $val !== '') {
                // Funkauslastung in Prozent, je Band in die radios-Map gefaltet.
                $radios[$hid][$cm[1]]['cu'] = (int) round((float) $val);
            }
            elseif (strpos($key, 'radios.txRestries[') === 0
                    && preg_match('/^radios\.txRestries\[([0-9.]+)\]$/', $key, $tm)
                    && (string) $val !== '') {
                // Sendewiederholungen in Prozent (Integration-API, Key traegt den
                // Template-Tippfehler „txRestries"). Degradations-Indikator, je
                // Band in die radios-Map gefaltet. Eine Nachkommastelle.
                $radios[$hid][$tm[1]]['retr'] = round((float) $val, 1);
            }
            elseif ($key === 'wlan.ssids' && (string) $val !== '') {
                // Ausgestrahlte SSIDs, von der klassischen API je AP als kompaktes
                // JSON [{ssid,clients,guest}] vorverdichtet (vap_table nach Name
                // zusammengefasst, Clients ueber beide Baender summiert). Defensiv
                // dekodiert; SSID-Namen stammen aus fremder Konfiguration -> Laenge
                // gekappt (capName), das HTML-Escaping macht das Frontend. Deckel
                // bei 16 Eintraegen gegen eine ausufernde Payload.
                $dec = json_decode((string) $val, true);
                if (is_array($dec)) {
                    $list = [];
                    foreach ($dec as $e) {
                        if (!is_array($e) || !isset($e['ssid']) || (string) $e['ssid'] === '') {
                            continue;
                        }
                        $list[] = [
                            'ssid'    => self::capName((string) $e['ssid']),
                            'clients' => isset($e['clients']) ? (int) $e['clients'] : 0,
                            'guest'   => !empty($e['guest']),
                        ];
                        if (count($list) >= 16) {
                            break;
                        }
                    }
                    if ($list) {
                        $ssids[$hid] = $list;
                    }
                }
            }

            // §3c STP-Portzustand (dot1dStpPortState, Item nt.if.stp[ifIndex]). Nach
            // ifIndex gekeyt wie der uebrige Port-Kram -- die Kante liest spaeter den
            // Zustand ihres lokalen Ports und markiert blocking(2) als per-STP
            // geblockte Redundanz (NT Spanning-Tree by SNMP Template). strpos-Vorfilter
            // wie bei Octets/Speed, damit das Regex nicht auf JEDES Item laeuft. Nur
            // gueltige Zustaende 1..6 merken -- ein noch nicht gepolltes Item hat
            // leeren lastvalue, und (int)'' = 0 waere ein Phantom-Zustand ("state 0").
            if (strpos($key, 'nt.if.stp') === 0
                    && preg_match('/^nt\.if\.stp\[(\d+)\]$/', $key, $stpm)) {
                $st = (int) $val;
                if ((string) $val !== '' && $st >= 1 && $st <= 6) {
                    $port_stp[$hid][$stpm[1]] = $st;
                }
            } elseif ($key === 'nt.stp.topchanges') {
                // §3d STP-Topology-Change-RATE (dot1dStpTopChanges change-per-second).
                // ~0 bei stabilem Baum; dauerhaft hoch = der Baum konvergiert staendig
                // neu = Loop-Fruehwarnung (Stufe 3a). Leerer lastvalue -> nicht merken.
                if ((string) $val !== '') {
                    $host_stp_churn[$hid] = (float) $val;
                }
            } elseif ($key === 'nt.stp.root') {
                // Root-Bridge: dot1dStpDesignatedRoot (8-Byte-Bridge-ID der Wurzel),
                // roh als Hex. Der Vergleich mit der eigenen MAC (nt.stp.self) passiert
                // spaeter im NodeBuilder ueber StpRootResolver -- hier nur einsammeln.
                if ((string) $val !== '') {
                    $host_stp_root[$hid] = (string) $val;
                }
            } elseif ($key === 'nt.stp.self') {
                // Eigene Bridge-MAC (dot1dBaseBridgeAddress), roh als Hex. Selbst-
                // enthalten im STP-Template, damit die Root-Erkennung nicht am
                // LLDP-Template haengt.
                if ((string) $val !== '') {
                    $host_stp_self[$hid] = (string) $val;
                }
            } elseif ($key === 'nt.stp.rootcost') {
                // Pfadkosten zur Wurzel (dot1dStpRootCost). 0 auf der Wurzel -- das
                // ist eine Aussage, kein fehlender Wert, darum NICHT auf leer pruefen
                // und verwerfen wie oben, sondern nur den wirklich leeren lastvalue.
                if ((string) $val !== '') {
                    $host_stp_rootcost[$hid] = (int) $val;
                }
            } elseif (strpos($key, 'nt.if.bcast') === 0
                    && preg_match('/^nt\.if\.bcast\[\d+\]$/', $key)) {
                // §3e Broadcast-Paketrate je Port (ifHCInBroadcastPkts change/s).
                // Je Host das MAXIMUM ueber alle Ports -- ein Loop flutet die
                // Schleifen-Ports, der lauteste Port verraet den Storm. Stufe 3b.
                if ((string) $val !== '') {
                    $r = (float) $val;
                    if (!isset($host_bcast_max[$hid]) || $r > $host_bcast_max[$hid]) {
                        $host_bcast_max[$hid] = $r;
                    }
                }
            } elseif ($key === 'nt.mac.flap') {
                // §3f MAC-Flapping (Anzahl MACs mit Portwechsel seit letztem Lauf,
                // vom Cron nt-mac-flap-sender.sh per Trapper gepusht). Stufe 3c.
                if ((string) $val !== '') {
                    $host_mac_flap[$hid] = (int) $val;
                }
            }

            // Interface-Namen einsammeln. Eigener Block VOR den Health-Branches,
            // weil ifAlias/ifName/ifDescr sonst im generischen net.if-Zweig
            // haengenblieben.
            if (strpos($key, 'ifName') !== false || strpos($key, 'ifDescr') !== false
                    || strpos($key, 'ifAlias') !== false) {
                $rang = (strpos($key, 'ifName') !== false) ? 1
                      : ((strpos($key, 'ifDescr') !== false) ? 2 : 3);
                if (preg_match('/if(?:Name|Descr|Alias)[.\[](\d+)/', $key, $nm)) {
                    $ifx  = $nm[1];
                    $name = trim((string) $val);
                    // Leere Werte nicht uebernehmen: ein leerer ifAlias wuerde
                    // sonst einen vorhandenen ifName verdraengen.
                    if ($name !== ''
                            && (!isset($port_name_rank[$hid][$ifx]) || $rang < $port_name_rank[$hid][$ifx])) {
                        $port_names[$hid][$ifx]     = self::capName($name);
                        $port_name_rank[$hid][$ifx] = $rang;
                    }
                }
            }

            // WICHTIG: Health-Branches VOR dem generischen net.if-Traffic-Branch.
            // Moderne SNMP-Template-Keys wie net.if.status[ifOperStatus.1] und
            // net.if.in.errors[ifInErrors.1] beginnen mit "net.if" — der
            // Traffic-Branch wuerde sie sonst schlucken und iface_health bliebe
            // fuer Standard-Zabbix-7-Templates leer.
            // Ist das ueberhaupt ein Agent-Key? Einmal fragen, dreimal nutzen.
            //
            // Die beiden Agent-Regexe unten (net.if.in[...,errors] und
            // ...,dropped]) standen als letztes Oder-Glied in ihrem elseif und
            // liefen damit fuer JEDES Item, das weder Errors noch Discards ist
            // — bei 134k Items also rund 268k Mal ins Leere.
            //
            // UND DAS KOSTETE NICHTS MESSBARES. Nachgemessen mit 800 Hosts und
            // 134k Items, fuenf Laeufe je Variante: 101,7 ms gegen 102,6 ms,
            // bei einer Streuung von zwei Millisekunden. PCRE haelt kompilierte
            // Muster im Cache und steigt am fehlenden "net.if." sofort aus.
            //
            // Es bleibt trotzdem so stehen, aber aus dem anderen Grund: die
            // Kette fragt dieselbe Sache jetzt einmal statt dreimal (die
            // Abfrage stand unten im Traffic-Zweig noch einmal), und das ist
            // die Vorfilter-Form, die der Octets-Zweig weiter oben schon hat.
            // Wer hier spaeter Zeit sucht, soll nicht noch einmal an dieser
            // Stelle danach graben.
            $agent_if = strpos($key, 'net.if') === 0;

            $snmp_h = $agent_if ? self::snmpIfKey($key) : null;
            if ($snmp_h !== null && $snmp_h[0] === 'status') {
                // net.if.status[24] — Oper-Status ohne MIB-Namen. Gleicher
                // Korrelations-Key wie ifOperStatus.24 ("24").
                $iface_oper[$hid][$snmp_h[1]] = (int) $val;
            } elseif ($snmp_h !== null && ($snmp_h[0] === 'in' || $snmp_h[0] === 'out' || $snmp_h[0] === 'type')) {
                // Traffic je Port ist oben schon verbucht. Zur HOST-Summe
                // unten im Agent-Zweig — der erkennt die Richtung am Itemnamen
                // und kann sie deshalb fuer diese Keys genauso zaehlen wie
                // bisher. 'type' gehoert nirgends hin.
                if ($snmp_h[0] !== 'type') {
                    if (!isset($host_traffic[$hid])) {
                        $host_traffic[$hid] = ['in' => 0.0, 'out' => 0.0];
                    }
                    $host_traffic[$hid][$snmp_h[0]] += (float) $val;
                }
            } elseif ($snmp_h !== null && ($snmp_h[0] === 'errors' || $snmp_h[0] === 'discards')) {
                if (!isset($host_iface[$hid])) $host_iface[$hid] = ['down'=>0,'errors'=>0.0,'discards'=>0.0,'count'=>0];
                $host_iface[$hid][$snmp_h[0]] += (float) $val;
                if ($snmp_h[0] === 'errors') {
                    $port_errors[$hid][$snmp_h[1]] = ($port_errors[$hid][$snmp_h[1]] ?? 0.0) + (float) $val;
                } else {
                    $port_discards[$hid][$snmp_h[1]] = ($port_discards[$hid][$snmp_h[1]] ?? 0.0) + (float) $val;
                }
            } elseif ($snmp_h !== null && $snmp_h[0] === 'speed') {
                $sp = (float) $val;
                if ($sp > 0 && (!isset($host_speed[$hid]) || $sp > $host_speed[$hid])) {
                    $host_speed[$hid] = $sp;
                }
            } elseif (strpos($key, 'ifOperStatus') !== false) {
                // Oper-Status pro Interface. Bracket-Param als Korrelations-
                // Key zu ifAdminStatus, damit admin-down (absichtlich
                // deaktivierte Ports) unten nicht als "Link down" zaehlt.
                $iface_oper[$hid][HostMetadata::ifaceParam($key)] = (int) $val;
            } elseif (strpos($key, 'ifAdminStatus') !== false) {
                $iface_admin[$hid][HostMetadata::ifaceParam($key)] = (int) $val;
            } elseif (strpos($key, 'ifLastChange') !== false) {
                // Wann das Interface zuletzt seinen Zustand wechselte
                // (sysUpTime-Wert zu dem Zeitpunkt). Die Uptime daraus steht
                // unten im Nachlauf — hier erst die Rohwerte sammeln, weil
                // sysUpTime desselben Hosts spaeter im Stueck kommen kann.
                $iface_lastchg[$hid][HostMetadata::ifaceParam($key)] = (int) $val;
            } elseif (strpos($key, 'sysUpTime') !== false) {
                // Ein Wert je Host (SNMP sysUpTime). Der groesste gewinnt, falls
                // mehrere Keys matchen (hrSystemUptime neben sysUpTime).
                $u = (int) $val;
                if ($u > ($sys_uptime[$hid] ?? 0)) $sys_uptime[$hid] = $u;
            } elseif (strpos($key, 'ifInErrors') !== false || strpos($key, 'ifOutErrors') !== false
                  || ($agent_if && preg_match('/net\.if\.(?:in|out)\[[^\]]*,errors\]/', $key))) {
                if (!isset($host_iface[$hid])) $host_iface[$hid] = ['down'=>0,'errors'=>0.0,'discards'=>0.0,'count'=>0];
                $host_iface[$hid]['errors'] += (float) $val;
                $ifx_e = self::ifIndexOf($key);
                if ($ifx_e !== '') {
                    $port_errors[$hid][$ifx_e] = ($port_errors[$hid][$ifx_e] ?? 0.0) + (float) $val;
                }
            } elseif (strpos($key, 'ifInDiscards') !== false || strpos($key, 'ifOutDiscards') !== false
                  || ($agent_if && preg_match('/net\.if\.(?:in|out)\[[^\]]*,dropped\]/', $key))) {
                if (!isset($host_iface[$hid])) $host_iface[$hid] = ['down'=>0,'errors'=>0.0,'discards'=>0.0,'count'=>0];
                $host_iface[$hid]['discards'] += (float) $val;
                $ifx_d = self::ifIndexOf($key);
                if ($ifx_d !== '') {
                    $port_discards[$hid][$ifx_d] = ($port_discards[$hid][$ifx_d] ?? 0.0) + (float) $val;
                }
            } elseif (strpos($key, 'ifHighSpeed') !== false) {
                // ifHighSpeed = Mbps (highSpeedBps normalisiert Mbps→bps; das
                // Zabbix-Standard-Template liefert teils schon bps → Heuristik dort).
                $sp = self::highSpeedBps($val);
                if ($sp > 0 && (!isset($host_speed[$hid]) || $sp > $host_speed[$hid])) {
                    $host_speed[$hid] = $sp;
                }
            } elseif (strpos($key, 'ifSpeed') !== false) {
                // ifSpeed = bps direkt (32bit-Counter, capped bei ~4.3G)
                $sp = self::speedBps($val);
                if ($sp > 0 && (!isset($host_speed[$hid]) || $sp > $host_speed[$hid])) {
                    $host_speed[$hid] = $sp;
                }
            } elseif ($agent_if) {
                // RICHTUNG AUS DEM KEY, NICHT AUS DEM ANZEIGENAMEN.
                //
                // Hier stand eine Suche nach "received" / "bits in" / "sent" /
                // "bits out" im Itemnamen. Das traf die mitgelieferten
                // Vorlagen und sonst nichts: ein Item, das jemand in
                // "Eingehender Verkehr" umbenannt hat — oder das aus einer
                // uebersetzten Vorlage kommt —, passte auf kein Muster, und
                // sein Verkehr fiel STILL aus der Host-Summe. Kein Fehler,
                // keine Meldung, nur eine zu kleine Zahl.
                //
                // Die Richtung steht laengst im Key: net.if.in[...] gegen
                // net.if.out[...]. snmpIfKey() holt sie zwei Zweige weiter
                // oben selbst heraus und scheitert hier nur daran, dass in
                // der Klammer kein reiner Index steht (net.if.in[eth0],
                // net.if.in[ifHCInOctets.3]).
                //
                // Ein Key gewinnt dabei absichtlich gegen einen
                // widersprechenden Namen: er ist die Zusicherung des Agenten,
                // der Name ist frei editierbar.
                $richtung = self::ifRichtung($key);
                if ($richtung !== null) {
                    if (!isset($host_traffic[$hid])) {
                        $host_traffic[$hid] = ['in' => 0.0, 'out' => 0.0];
                    }
                    $host_traffic[$hid][$richtung] += (float) $val;
                }
            } elseif (strpos($key, 'ifHCInOctets') !== false || strpos($key, 'ifInOctets') !== false) {
                // SNMP traffic in — octets/s → bits/s × 8
                if (!isset($host_traffic[$hid])) {
                    $host_traffic[$hid] = ['in' => 0.0, 'out' => 0.0];
                }
                $host_traffic[$hid]['in'] += (float) $val * 8;
            } elseif (strpos($key, 'ifHCOutOctets') !== false || strpos($key, 'ifOutOctets') !== false) {
                // SNMP traffic out
                if (!isset($host_traffic[$hid])) {
                    $host_traffic[$hid] = ['in' => 0.0, 'out' => 0.0];
                }
                $host_traffic[$hid]['out'] += (float) $val * 8;
            } elseif ($key === 'nt.self.chassis' || $key === 'nt.self.basemac') {
                // EIGEN-MAC des Hosts (lldpLocChassisId / dot1dBaseBridgeAddress).
                // KEIN Nachbar — die eigene Identitaet. LldpEdgeBuilder seedet
                // damit den Chassis-Index, sodass ein Nachbar, der diesen Host
                // nur per MAC nennt (CDP device-id), direkt auf ihn trifft.
                // Rohform behalten; macForm/macUsable normalisiert & prueft dort.
                if ((string) $val !== '') {
                    $host_self_mac[$hid][] = (string) $val;
                }
            } elseif (strpos($key, 'lldpRemPortId') !== false) {
                // §3 Remote-Port (LLDP). Gleicher SNMPINDEX wie lldpRemSysName →
                // LldpEdgeBuilder ordnet ihn der Nachbar-Zeile zu. PortId kann laut
                // PortIdSubtype eine MAC sein → beim Label gewinnt PortDesc.
                $lldp_ports[$hid][HostMetadata::ifaceParam($key)]['id'] = (string) $val;
            } elseif (strpos($key, 'lldpRemPortDesc') !== false) {
                $lldp_ports[$hid][HostMetadata::ifaceParam($key)]['desc'] = (string) $val;
            } elseif (strpos($key, 'lldpRemSysDesc') !== false) {
                // §5 Zusatzangaben ueber den Nachbarn. Gleicher SNMPINDEX wie
                // lldpRemSysName → LldpEdgeBuilder ordnet sie derselben
                // Nachbar-Zeile zu. Wichtig sind sie bei NICHT ueberwachten
                // Nachbarn: dort ist sonst nur der Name bekannt.
                $lldp_meta[$hid][HostMetadata::ifaceParam($key)]['desc'] = (string) $val;
            } elseif (strpos($key, 'lldpRemSysCapEnabled') !== false) {
                $lldp_meta[$hid][HostMetadata::ifaceParam($key)]['caps'] = (string) $val;
            } elseif (strpos($key, 'lldpRemChassisIdSubtype') !== false) {
                // §4a Chassis-ID-SUBTYPE (lldpRemChassisIdSubtype): WELCHES Format
                // die Chassis-ID hat — 4=MAC, 5=Netzadresse(IP), 7=lokal/Name. Damit
                // muss der EdgeBuilder nicht mehr aus der Zeichenform raten, ob die
                // ID eine MAC ist. MUSS vor der chassis-Branch stehen: der Substring
                // 'lldpRemChassisId' matcht sonst zuerst. Gemessen 2026-10-28:
                // MikroTik und HPE liefern ihn beide.
                $lldp_meta[$hid][HostMetadata::ifaceParam($key)]['chassis_subtype'] = (string) $val;
            } elseif (strpos($key, 'lldpRemChassisId') !== false) {
                $lldp_meta[$hid][HostMetadata::ifaceParam($key)]['chassis'] = (string) $val;
            } elseif (strpos($key, 'lldpRemManAddr') !== false) {
                // §4b Management-Adresse des Nachbarn (lldpRemManAddr). Die IPv4
                // zieht das Template schon aus dem OID-INDEX der getrennten
                // lldpRemManAddrTable (dort steckt die Adresse, nicht im Wert)
                // und liefert sie hier als fertige punktierte IP. Gleicher
                // SNMPINDEX wie die uebrige Nachbarzeile. Gibt dem EdgeBuilder
                // einen letzten Treffer-Pfad (resolveByMgmtIp) und bereichert
                // sonst den Geist um eine echte Adresse. Gemessen 2026-10-28:
                // HPE strahlt sie aus, MikroTik nicht — fehlend ist kein Fehler.
                $lldp_meta[$hid][HostMetadata::ifaceParam($key)]['mgmt_ip'] = (string) $val;
            } elseif (strpos($key, 'cdpCacheDevicePort') !== false) {
                // CDP-Remote-Port: menschenlesbar → als 'desc'. MUSS vor der
                // Neighbor-Branch stehen, deren Regex "cdp.*device" diesen Port sonst
                // faelschlich als Device-NAMEN (Nachbar) einsammeln wuerde.
                $lldp_ports[$hid][HostMetadata::ifaceParam($key)]['desc'] = (string) $val;
            } elseif (!empty($val) && (
                    $key === 'lldpRemSysName'
                 || $key === 'uplink.id'                          // UniFi Network API
                 || strpos($key, 'cdpCacheDeviceId')  !== false   // Cisco CDP
                 || strpos($key, 'neighbor.sysName')  !== false   // generisch / Ubiquiti
                 || strpos($key, 'discovery.neighbor') !== false  // MikroTik & andere
                 || strpos($key, 'mndp') !== false                // MikroTik MNDP
                 || preg_match('/(?:^|\.)(lldp.*sysname|cdp.*device)/i', $key)
                 )) {
                // uplink.id (UniFi Network API): KEIN Geraete-Protokoll wie LLDP/CDP,
                // sondern die Controller-Sicht — "an welchem Geraet haenge ich".
                // Das offizielle Client-Template holt ihn per JSONPath
                // $.uplinkDeviceId. Das Geraete-Template hat das Item NICHT; wer
                // Kanten zwischen Switches und APs will, ergaenzt es dort selbst,
                // und zwar mit $.uplink.deviceId — die API verschachtelt das Feld
                // bei Geraeten (am 08.09.2026 an einem USW 24 PoE nachgesehen,
                // siehe LLDP-SETUP.md). Der Wert ist in beiden Faellen die
                // UniFi-Geraete-UUID, und weil die Site-Discovery ihre Hosts nach
                // eben dieser UUID benennt, ist er zugleich der technische Hostname
                // des Uplink-Hosts → das bestehende Namens-Matching im
                // LldpEdgeBuilder loest ihn ohne Sonderlogik auf.
                // Quelle merken (lldp/cdp/unifi/other) — Frontend kann das anzeigen
                // oder zum Debuggen nutzen. Fuer den Match selber egal.
                // MNDP vor der generischen Einordnung: MikroTiks eigenes
                // Nachbarprotokoll kam bisher ueber discovery.neighbor herein
                // und landete als 'other'. Damit war es im Confidence-Score
                // nichts wert, obwohl es dieselbe Aussage macht wie CDP —
                // beides sind Hersteller-Protokolle, die einen Nachbarn
                // benennen. Angeregt aus r/zabbix von jemandem, der LLDP,
                // MNDP, CDP und FIB nebeneinander auswertet.
                //
                // Erkannt am Schluesselnamen, nicht am Wert: wer sein Item
                // mndp.neighbor oder neighbor.mndp nennt, bekommt die eigene
                // Quelle. Ein blosses discovery.neighbor bleibt 'other',
                // weil dort nicht drinsteht, welches Protokoll es war.
                //
                // Der Schluessel muss dafuer auch durch die Bedingung OBEN
                // kommen — das war beim ersten Anlauf nicht so. Die Zuordnung
                // hier stand da, aber kein mndp-Schluessel erreichte sie je,
                // weil die umschliessende Bedingung ihn gar nicht einliess.
                // Tote Zuordnung mit einem Kommentar, der das Gegenteil
                // behauptete.
                $src = ($key === 'uplink.id')            ? 'unifi'
                    : ((strpos($key, 'mndp') !== false)  ? 'mndp'
                    : ((strpos($key, 'cdp')  !== false)  ? 'cdp'
                    : ((strpos($key, 'lldp') !== false)  ? 'lldp' : 'other')));
                $lldp_raw[] = ['hostid' => $hid, 'key_' => $key, 'lastvalue' => $val, 'src' => $src];
                // Merken, dass dieser SNMPINDEX einen Namen hat — die
                // Chassis-Synthese unten darf ihn dann nicht noch einmal
                // ueber die MAC einfuehren (sonst: falsche Aufspaltung).
                $lldp_named[$hid][HostMetadata::ifaceParam($key)] = true;
            }
        }

        // ── NACHBAR OHNE NAMEN, ABER MIT CHASSIS-MAC ──────────────────────────
        //
        // GEFUNDEN AN ECHTER HARDWARE (03.10.2026). Ein managed Switch meldet
        // ueber LLDP einen vollstaendigen Datensatz — Chassis-MAC,
        // Port, SysDesc, Capability — aber KEINEN SysName. Bis hierher wurde ein
        // Nachbar NUR ueber den Namen eingefuehrt (oben, !empty($val)), also fiel
        // dieses reale Geraet komplett heraus: kein Nachbar, kein Geist, keine
        // Kante. Jede snmpsim-Fixture dieses Projekts hatte einen Namen — nur
        // echte Hardware zeigte die Luecke.
        //
        // Jetzt: hat ein Index KEINEN Namen, aber eine brauchbare Chassis-MAC,
        // wird der Nachbar ueber die MAC eingefuehrt. LldpEdgeBuilder loest
        // MAC-foermige Namen ohnehin auf (macForm/macUsable) — unaufgeloest wird
        // daraus ein Geist, und die Herstellererkennung macht im Panel "Hewlett
        // Packard" daraus.
        //
        // Als lldpRemSysName[<idx>] eingetragen, damit der Builder ueber denselben
        // SNMPINDEX die Metadaten (desc/caps/chassis) findet, die oben schon
        // abgelegt sind. Lief zu diesem Zeitpunkt die Schleife durch, stehen
        // lldp_meta UND lldp_named vollstaendig.
        foreach ($lldp_meta as $hid => $idxmap) {
            foreach ($idxmap as $idx => $meta) {
                if (isset($lldp_named[$hid][$idx])) {
                    continue;   // hat schon einen Namen (gleicher SNMPINDEX)
                }
                // SKALARER FALL. Ein bracket-loses lldpRemChassisId hat als
                // ifaceParam den Key-NAMEN ('lldpRemChassisId', mit Buchstaben)
                // — einen anderen Pseudo-Index als ein skalares lldpRemSysName
                // ('lldpRemSysName'). Der isset-Guard oben vergleicht aber
                // Index gegen Index und greift deshalb nicht: er sah den Namen
                // unter 'lldpRemSysName', die MAC unter 'lldpRemChassisId'. Ein
                // Host mit skalarem Namen bekam so aus derselben Meldung einen
                // ECHTEN Nachbarn UND einen MAC-Geist — die falsche Aufspaltung.
                //
                // Ein echter SNMPINDEX ist rein numerisch (0.5.1); nur die
                // skalare Form traegt Buchstaben. Hat der Host irgendeinen
                // skalaren Namen, ist DER der Nachbar, und ein skalarer Chassis
                // synthetisiert nicht. Der indexierte Echt-Hardware-Fall
                // (cd34dff) bleibt unberuehrt, und ein skalarer Chassis OHNE
                // Namen fuehrt weiter zu einem Geist.
                if (preg_match('/[A-Za-z]/', (string) $idx)) {
                    foreach ($lldp_named[$hid] ?? [] as $nidx => $_) {
                        if (preg_match('/[A-Za-z]/', (string) $nidx)) {
                            continue 2;
                        }
                    }
                }
                $chassis = (string) ($meta['chassis'] ?? '');
                if ($chassis === '') {
                    continue;
                }
                // Nur eine echte MAC taugt als Identitaet. Ein lokal vergebener
                // String oder eine andere Chassis-Subtype-Form wird NICHT zur
                // Identitaet geraten. Null- und Broadcast-MAC ebenso wenig: die
                // melden Geraete, die ihre eigene nicht kennen.
                $hex = strtoupper(preg_replace('/[^0-9A-Fa-f]/', '', $chassis));
                if (strlen($hex) !== 12 || $hex === '000000000000' || $hex === 'FFFFFFFFFFFF') {
                    continue;
                }
                $lldp_raw[] = ['hostid' => $hid, 'key_' => 'lldpRemSysName[' . $idx . ']',
                               'lastvalue' => $chassis, 'src' => 'lldp'];
            }
        }

        // Oper/Admin-Korrelation → down-Count pro Host. Ein Interface zaehlt
        // nur als down wenn oper=down(2)/lowerLayerDown(7) UND es nicht
        // absichtlich deaktiviert ist (admin=down(2)). notPresent(6)/unknown(4)
        // zaehlen weder als up noch down (typisch: ungenutzte Ports).
        foreach ($iface_oper as $hid => $params) {
            if (!isset($host_iface[$hid])) $host_iface[$hid] = ['down'=>0,'errors'=>0.0,'discards'=>0.0,'count'=>0];
            foreach ($params as $param => $oper) {
                if ($oper === 4 || $oper === 6) continue;
                $admin = $iface_admin[$hid][$param] ?? 1;
                if ($admin === 2) continue;   // admin-down: gewollt, kein Issue
                $host_iface[$hid]['count']++;
                $down = ($oper === 2 || $oper === 7);
                if ($down) $host_iface[$hid]['down']++;
                // ZUSAETZLICH je Port merken. Die Hostsumme beantwortet "wie
                // geht es dem Geraet"; fuer die Farbe einer KANTE ist sie die
                // falsche Groesse. Ein Access-Switch, auf dem die Haelfte der
                // Ports ungenutzt (aber aktiv) ist, faerbte bisher jede seiner
                // Verbindungen rot — gemeldet mit Screenshot, "Ports down 17
                // (55%)" neben einer Verbindung mit 0 Fehlern.
                if (preg_match('/^\d+$/', (string) $param)) {
                    $port_status[$hid][(string) $param] = $down;
                }
            }
        }

        // Zweiter Durchlauf ueber dieselben Items: Metrik-Klassifikation
        // (CPU/Memory/Ping/SNMP-Varianten). Frueher lief das ueber ein separates
        // $items_b, das seit einem Fetch-Merge dauerhaft leer war — dadurch
        // blieben CPU/Memory fuer JEDEN Host "—" (Fix in 4.34.0). Beide
        // Durchlaeufe iterieren jetzt eindeutig $items_a.
        foreach ($items_a as $item) {
            $hid = $item['hostid'];
            $key = $item['key_'];
            $val = (float) $item['lastvalue'];

            // ── CPU ──────────────────────────────────────────────────────
            // Prio: direkter Prozent-Wert > Aggregate.
            // Erst gefundener Wert "gewinnt" (Templates können doppelt liefern).
            if ($key === 'system.cpu.util' || $key === 'system.cpu.utilization'
                    || $key === 'cpu.utilization') {
                // cpu.utilization = UniFi-Device-Template (HTTP-Agent, direkter
                // Prozentwert). Lag bisher nicht im Satz, darum zeigten UniFi-APs/
                // -Switches „not collected", obwohl das Item sammelt.
                if (!isset($host_cpu[$hid])) $host_cpu[$hid] = round($val, 1);
            } elseif (preg_match('/^system\.cpu\.util\[/', $key)) {
                // NUR die idle-Variante (-> 100 - idle) ist hier ein verlaesslicher
                // GESAMTWERT. Die benannten Teilkategorien (user/system/nice/
                // iowait/...) und die geklammerte Form mit leerem Typ sind es
                // NICHT: der Default-Typ ist user (Linux) bzw. system (Windows),
                // also ebenfalls nur ein Anteil. Frueher wurde jeder Nicht-idle-
                // Key direkt als CPU% genommen -> je nach Item-Reihenfolge gewann
                // system.cpu.util[,user] (z.B. 7 %) vor dem echten Gesamtwert
                // (80 %). Review #5. Den Gesamtwert liefert bare system.cpu.util
                // (oben) bzw. 100 - idle hier.
                //
                // AUSNAHME: die reine Index-Form system.cpu.util[0]/[1] (nur eine
                // CPU-Nummer, KEIN Typ, kein Komma) ist die Gesamtlast genau
                // dieses Prozessors. SNMP-Templates wie "TrueNAS CORE by SNMP"
                // keyen ihren (aus 100-idle berechneten) Aggregatwert so und
                // zeigten sonst „not collected". Nur als FALLBACK sammeln, damit
                // ein echter Gesamt-/idle-Wert weiter zuerst gewinnt.
                // Der Key allein unterscheidet Auslastung nicht von Leerlauf,
                // wenn ein Template idle faelschlich als system.cpu.util[n]
                // keyed (Wert 95 bei Leerlauf -> saehe aus wie 95 % Last). Der
                // Item-NAME ist das einzige Zusatzsignal: nennt er "idle", wird
                // die Index-Form NICHT als Last genommen (lieber kein Wert als
                // ein invertierter).
                if (strpos($key, 'idle') !== false) {
                    if (!isset($host_cpu[$hid])) {
                        $host_cpu[$hid] = round(max(0.0, 100.0 - $val), 1);
                    }
                } elseif (preg_match('/^system\.cpu\.util\[\s*\d+\s*\]$/', $key)
                          && stripos((string) ($item['name'] ?? ''), 'idle') === false) {
                    $cpu_idx_sum[$hid] = ($cpu_idx_sum[$hid] ?? 0.0) + $val;
                    $cpu_idx_cnt[$hid] = ($cpu_idx_cnt[$hid] ?? 0) + 1;
                }
            } elseif (preg_match('/proxmox\.[^.]*\.?cpu\.usage/', $key)) {
                // Proxmox liefert CPU als 0..1 Float (z.B. 0.42 = 42%)
                if (!isset($host_cpu[$hid])) {
                    $cpu_pct = $val <= 1.0 ? $val * 100.0 : $val;
                    $host_cpu[$hid] = round($cpu_pct, 1);
                }
            } elseif (strpos($key, 'perf_counter') === 0 && stripos($key, 'Processor') !== false
                      && stripos($key, 'Processor Time') !== false) {
                // Windows: perf_counter[\Processor(_Total)\% Processor Time]
                if (!isset($host_cpu[$hid])) $host_cpu[$hid] = round($val, 1);
            } elseif (strpos($key, 'hrProcessorLoad') !== false) {
                // ECHTER Mittelwert ueber alle Kerne — Summe und Anzahl
                // getrennt fuehren, erst am Ende teilen.
                //
                // Hier stand ($alt + $neu) / 2 je weiterem Kern. Das ist keine
                // Mittelung, sondern eine fortlaufende Halbierung: der zuletzt
                // gelesene Kern wiegt die Haelfte, der erste bei acht Kernen
                // noch ein Hundertachtundzwanzigstel. Ein Achtkerner mit
                // [80,0,0,0,0,0,0,0] ergab 0,6 % statt 10 %, und weil die
                // Reihenfolge der Items mitentscheidet, konnte derselbe Host
                // zwischen zwei Abfragen verschiedene Werte zeigen.
                $hr_cpu_sum[$hid] = ($hr_cpu_sum[$hid] ?? 0.0) + $val;
                $hr_cpu_cnt[$hid] = ($hr_cpu_cnt[$hid] ?? 0) + 1;
                $host_cpu[$hid]   = round($hr_cpu_sum[$hid] / $hr_cpu_cnt[$hid], 1);
            } elseif ($key === 'ssCpuUser' || $key === 'ssCpuSystem') {
                if (!isset($host_cpu[$hid])) $host_cpu[$hid] = 0.0;
                $host_cpu[$hid] = round($host_cpu[$hid] + $val, 1);
            } elseif ($key === 'synoSystem.ssCpuIdle') {
                if (!isset($host_cpu[$hid])) {
                    // Die MIB legt die Einheit fest: UCD-SNMP-MIB beschreibt
                    // ssCpuIdle als "percentage of processor time spent
                    // idle", also 0..100. Der feste Faktor 0.01 stand hier
                    // ohne Beleg und ergab bei jedem standardkonformen Geraet
                    // dauerhaft 99 % CPU.
                    //
                    // Werte ueber 100 kann es in Prozent nicht geben — sie
                    // stammen von Templates, die per Multiplikator in
                    // Hundertstel skalieren, und werden zurueckgerechnet.
                    // EINE Grenze bleibt, und sie stand hier zuerst als
                    // "eindeutig", was nicht stimmte: liefert so ein Template
                    // unter 100 (weniger als 1 % Leerlauf, also 99 % Last und
                    // mehr), sieht der Wert aus wie Prozent und wird so
                    // gelesen — ausgerechnet bei Volllast. Ohne die Einheit
                    // des Items ist das nicht zu trennen, und die kennt
                    // MetricExtractor nicht.
                    $idle = $val > 100.0 ? $val * 0.01 : $val;
                    $host_cpu[$hid] = round(min(100.0, max(0.0, 100.0 - $idle)), 1);
                }

            // ── Memory Agent (klassisch: used/total getrennt) ─────────────
            } elseif (strpos($key, 'vm.memory.size[used]') !== false) {
                $host_mem_used[$hid] = $val;
            } elseif (strpos($key, 'vm.memory.size[total]') !== false) {
                $host_mem_total[$hid] = $val;

            // ── Memory: direkter Prozent-Wert (Top-Prio) ──────────────────
            // vm.memory.size[pused], vm.memory.utilization \u2192 sofort fertig
            } elseif (strpos($key, 'vm.memory.size[pused]') !== false
                      || $key === 'vm.memory.utilization'
                      || $key === 'memory.utilization') {
                // memory.utilization = UniFi-Device-Template (direkter Prozent),
                // bisher nicht erkannt -> „not collected" trotz vorhandenem Wert.
                $host_mem_pct[$hid] = round($val, 1);

            // ── Memory: available/free statt used ─────────────────────────
            // Wenn nur available + total verf\u00FCgbar sind, rechnen wir den
            // used-Wert sp\u00E4ter aus (im Resolve-Schritt).
            } elseif (strpos($key, 'vm.memory.size[available]') !== false
                      || strpos($key, 'vm.memory.size[free]') !== false) {
                $host_mem_avail[$hid] = $val;

            // ── Memory: pavailable als direkter Prozent ───────────────────
            } elseif (strpos($key, 'vm.memory.size[pavailable]') !== false) {
                if (!isset($host_mem_pct[$hid])) {
                    $host_mem_pct[$hid] = round(max(0.0, 100.0 - $val), 1);
                }

            // ── Memory: Proxmox-Template ──────────────────────────────────
            } elseif (preg_match('/proxmox\.[^.]*\.?memory\.used/', $key)) {
                $host_mem_used[$hid] = $val;
            } elseif (preg_match('/proxmox\.[^.]*\.?memory\.total/', $key)) {
                $host_mem_total[$hid] = $val;

            // ── Memory: Windows perf_counter ──────────────────────────────
            } elseif (strpos($key, 'perf_counter') === 0
                      && stripos($key, 'Committed Bytes In Use') !== false) {
                if (!isset($host_mem_pct[$hid])) $host_mem_pct[$hid] = round($val, 1);

            // ── Memory SNMP (hrStorage) ───────────────────────────────────
            // Key format: hrStorageUsed[index] / hrStorageSize[index] / hrStorageType[index]
            } elseif (strpos($key, 'hrStorageType') !== false) {
                preg_match('/\[([^\]]+)\]/', $key, $m);
                $idx = $m[1] ?? '0';
                // hrStorageType kann als Integer (2) oder OID-String kommen:
                // "2", ".2", "1.3.6.1.2.1.25.2.1.2" -> alle bedeuten RAM
                // ROHWERT, nicht $val.
                //
                // $val ist weiter oben (float)-gecastet, und aus dem OID
                // "1.3.6.1.2.1.25.2.1.2" macht das die Zahl 1.3. Damit schlug
                // JEDER Test hier fehl: nicht "2", nicht ".2", endet nicht auf
                // ".2", enthaelt kein "25.2.1.2". RAM wurde also nie erkannt —
                // der Knoten zeigte dauerhaft "—" fuer Speicher, obwohl
                // hrStorageUsed und hrStorageSize vorlagen. Schlimmer noch:
                // "1.3" endet auf ".3" und lief damit in den Zweig fuer
                // VIRTUELLEN Speicher.
                $hr_type_raw = trim((string) ($item['lastvalue'] ?? ''));
                if (
                    $hr_type_raw === '2' ||
                    $hr_type_raw === '.2' ||
                    substr($hr_type_raw, -2) === '.2' ||
                    strpos($hr_type_raw, '25.2.1.2') !== false
                ) {
                    $hr_type[$hid][$idx] = 2; // RAM
                } elseif (
                    $hr_type_raw === '3' ||
                    substr($hr_type_raw, -2) === '.3' ||
                    strpos($hr_type_raw, '25.2.1.3') !== false
                ) {
                    $hr_type[$hid][$idx] = 3; // Virtual Memory
                } else {
                    $hr_type[$hid][$idx] = (int) $hr_type_raw;
                }
            } elseif (strpos($key, 'hrStorageUsed') !== false) {
                preg_match('/\[([^\]]+)\]/', $key, $m);
                $idx = $m[1] ?? '0';
                $hr_used[$hid][$idx] = $val;
            } elseif (strpos($key, 'hrStorageSize') !== false) {
                preg_match('/\[([^\]]+)\]/', $key, $m);
                $idx = $m[1] ?? '0';
                $hr_total[$hid][$idx] = $val;

            // ── Ping ──────────────────────────────────────────────────────
            } elseif (strpos($key, 'icmppingsec') !== false) {
                $ms = round($val * 1000, 1);
                if (!isset($host_ping[$hid]) || $ms < $host_ping[$hid]) {
                    $host_ping[$hid] = $ms;
                }
            }
        }

        // ── Resolve SNMP hrStorage memory (pick RAM entry, type=2) ───────
        foreach ($hr_used as $hid => $entries) {
            if (isset($host_mem_used[$hid])) continue; // Agent already found
            $total_used  = 0.0;
            $total_total = 0.0;
            foreach ($entries as $idx => $used) {
                $size = $hr_total[$hid][$idx] ?? 0;
                $type = $hr_type[$hid][$idx] ?? 0;
                // type 2 = hrStorageRam only; type 0 (unknown) absichtlich ausgeschlossen
                if ($type === 2 && $size > 0) {
                    $total_used  += $used;
                    $total_total += $size;
                }
            }
            if ($total_total > 0) {
                $host_mem_used[$hid]  = $total_used;
                $host_mem_total[$hid] = $total_total;
            }
        }

        // ── Resolve available/free \u2192 used (wenn used fehlt, total da ist) ──
        foreach ($host_mem_avail as $hid => $avail) {
            if (isset($host_mem_used[$hid])) continue;
            $total = $host_mem_total[$hid] ?? 0.0;
            if ($total > 0.0 && $avail >= 0.0) {
                $host_mem_used[$hid] = max(0.0, $total - $avail);
            }
        }

        // ── CPU Fallback: reine Index-Form system.cpu.util[<n>] ───────────
        // Erst jetzt, nach dem Item-Loop: ein echter Gesamt-/idle-/perf_counter-
        // Wert hat Vorrang und steht schon in $host_cpu. Fehlt er, mittelt der
        // gesammelte Index-Wert (ein oder mehrere Kerne) zu einem %.
        foreach ($cpu_idx_sum as $hid => $sum) {
            if (isset($host_cpu[$hid])) continue;
            $n = $cpu_idx_cnt[$hid] ?? 1;
            $host_cpu[$hid] = round(max(0.0, min(100.0, $sum / max(1, $n))), 1);
        }

        // ── Memory % \u2014 Prio: direkter pct > used/total ────────────────────
        $host_memory = [];
        // 1. Direkte Prozent-Werte (vm.memory.utilization, perf_counter, ...)
        foreach ($host_mem_pct as $hid => $pct) {
            $host_memory[$hid] = (int) round(max(0.0, min(100.0, $pct)));
        }
        // 2. used/total \u2014 nur wenn nicht schon Prozent vorhanden
        foreach ($host_mem_used as $hid => $used) {
            if (isset($host_memory[$hid])) continue;
            $total = $host_mem_total[$hid] ?? 0.0;
            if ($total > 0.0) {
                $host_memory[$hid] = (int) round($used / $total * 100);
            }
        }


        // ── Link-Uptime je Port ───────────────────────────────────────────
        // sysUpTime (Host) minus ifLastChange (Interface), die Rechnung samt
        // Counter-Wrap in HostMetadata. Erst JETZT, weil beide Werte erst nach
        // der Schleife vollstaendig vorliegen.
        $port_uptime = [];   // hid => [ifIndex => Sekunden]
        foreach ($iface_lastchg as $hid => $perIdx) {
            $sys = $sys_uptime[$hid] ?? 0;
            if ($sys <= 0) {
                continue;   // ohne sysUpTime keine Aussage
            }
            foreach ($perIdx as $ix => $last) {
                $up = HostMetadata::linkUptimeSec($sys, $last);
                if ($up !== null) {
                    $port_uptime[$hid][$ix] = $up;
                }
            }
        }

        return [
            'traffic'  => $host_traffic,
            'iface'    => $host_iface,
            'speed'    => $host_speed,
            'cpu'      => $host_cpu,
            'memory'   => $host_memory,
            'ping'     => $host_ping,
            'lldp_raw' => $lldp_raw,
            // §3 Port-zu-Port (Review „fehlende Funktionen" §3): per-Interface-
            // Traffic/-Speed nach ifIndex + Remote-Port je LLDP/CDP-SNMPINDEX.
            'port_traffic' => $port_traffic,
            'port_speed'   => $port_speed,
            'port_errors'   => $port_errors,
            'port_discards' => $port_discards,
            'port_names'    => $port_names,
            'port_status'   => $port_status,
            'port_uptime'   => $port_uptime,
            'port_stp'      => $port_stp,
            'stp_churn'     => $host_stp_churn,
            'stp_root'      => $host_stp_root,
            'stp_self'      => $host_stp_self,
            'stp_rootcost'  => $host_stp_rootcost,
            'bcast_max'     => $host_bcast_max,
            'mac_flap'      => $host_mac_flap,
            'lldp_ports'   => $lldp_ports,
            'lldp_meta'    => $lldp_meta,
            'host_self_mac' => $host_self_mac,
            // UniFi geraeteweiter Uplink-Durchsatz, je Host [in, out] (bit/s).
            'uplink_rate'  => $uplink_rate,
            // WLAN-Funkmodule je UniFi-AP (band => {channel,width,std,cu}).
            'radios'       => $radios,
            // WLAN-Client-Zahl je UniFi-AP (hid => int), aus wlan.clients.
            'wlan_clients' => $wlan_clients,
            // Ausgestrahlte SSIDs je UniFi-AP (hid => [{ssid,clients,guest},...]).
            'ssids'        => $ssids,
            // WLAN-Satisfaction je UniFi-AP (hid => int 0..100).
            'wlan_satisfaction' => $wlan_sat,
            // VLAN-Mitgliedschaft je Host (hid => {vlans, byIfIndex, access}).
            'vlan'              => $host_vlan,
            // Switch-Stack je Host (hid => {members, failed|null}); nur Stacks.
            'stack'             => $host_stack,
            // Hardware-Gesundheit je Host (hid => {state, sensors[]}); nur Hosts
            // mit ENTITY-SENSOR-Daten. Temperatur noch ungewertet (s. o.).
            'hw'                => $host_hw,
            // #31: lokale LLDP-Port-Tabelle je Host (hid => [localPort => {id,
            // subtype, desc}]) fuer die ifIndex-Aufloesung in LldpEdgeBuilder.
            'lldp_local'        => $lldp_local,
        ];
    }

    /**
     * Zwei extract()-Ergebnisse zusammenfuehren.
     *
     * Damit der Controller die Items STUECKWEISE holen kann statt alle auf
     * einmal — warum das noetig ist und wie gross ein Stueck sein soll, steht
     * bei HOSTS_PER_ITEM_CHUNK in NetworkTopologyData.
     *
     * WAS DIESE FUNKTION ZUSICHERT
     * ----------------------------
     * Bis auf lldp_raw ist jedes Feld eine Karte `hostid => …`. Stueckelt man
     * nach HOSTS, sind die Schluessel zweier Stuecke disjunkt — die
     * Vereinigung ist dann verlustfrei, egal in welcher Reihenfolge.
     *
     * Das gilt NUR bei Stueckelung nach Hosts. Wer nach Items stueckelt,
     * zerreisst einen Host ueber zwei Stuecke, und dann gewinnt beim
     * Vereinigen ein Teilergebnis gegen das andere — etwa host_speed, das
     * innerhalb eines Stuecks das Maximum bildet.
     *
     * @param array $acc   bisheriges Ergebnis (leeres Array beim ersten Mal)
     * @param array $chunk Ergebnis von extract() fuer das naechste Stueck
     */
    public static function merge(array $acc, array $chunk): array {
        if (!$acc) {
            return $chunk;
        }

        foreach ($chunk as $feld => $wert) {
            if ($feld === 'lldp_raw') {
                // Flache Liste — anhaengen, nicht vereinigen.
                $acc['lldp_raw'] = array_merge($acc['lldp_raw'] ?? [], $wert);
                continue;
            }
            if ($feld === 'host_self_mac') {
                // hid => [mac,...]: die Innenlisten sind integer-indiziert, ein
                // blosses '+' auf der Host-Map (unten) wuerde bei ITEM-Stueckelung
                // (ein Host ueber zwei Stuecke) eine der MACs verlieren. Pro Host
                // die Listen anhaengen. Doppelte MACs schaden nicht — der Resolver
                // normalisiert und dedupliziert ohnehin ueber seine Map.
                foreach ($wert as $hid => $macs) {
                    $acc['host_self_mac'][$hid] = array_merge(
                        $acc['host_self_mac'][$hid] ?? [], (array) $macs);
                }
                continue;
            }
            if (!isset($acc[$feld])) {
                $acc[$feld] = $wert;
                continue;
            }
            // '+' statt array_merge: die Schluessel sind Hostids und sollen
            // Hostids BLEIBEN. array_merge nummeriert numerische Schluessel
            // neu durch — aus Host 10084 wuerde 0, und jede spaetere
            // Zuordnung liefe ins Leere.
            $acc[$feld] = $acc[$feld] + $wert;
        }

        return $acc;
    }

    /**
     * ifHighSpeed → bps. ifHighSpeed ist Mbps, ABER das Zabbix-Standard-Template
     * multipliziert per Preprocessing teils schon auf bps. Heuristik: < 1e7 = Mbps
     * (800G-Link = 8e5 Mbps), >= 1e7 = bereits bps (kleinster realer bps: 10M = 1e7).
     *
     * @return float bps, oder 0.0 bei nicht-positivem Wert.
     */
    /**
     * ifIndex aus einem Error-/Discard-Schluessel ziehen — oder '', wenn er
     * sich nicht bestimmen laesst.
     *
     * Zwei Formen kommen vor, beide im selben Indexraum wie beim Traffic
     * (ifIndex), damit sich Port-Metrik und LLDP-Port spaeter treffen:
     *
     *   ifInErrors[3]                       klassisch
     *   net.if.in.errors[ifInErrors.3]      Zabbix-7-SNMP-Templates
     *   net.if.in[ifHCInOctets.3,errors]    Variante mit Suffix im Parameter
     *
     * Findet sich keiner, bleibt es bei der Host-Summe. Ein GERATENER Index
     * waere schlimmer als keiner: die Zahl landete an der falschen Kante und
     * saehe dort aus wie eine Messung.
     */
    /** Portname kappen — er landet im DOM und kommt aus fremder Hand. */
    public static function capName(string $v): string {
        $v = preg_replace('/\s+/', ' ', $v);
        return mb_substr($v, 0, 40);
    }

    /**
     * Interface-Schluessel ohne MIB-Namen: net.if.in[24], net.if.out[24],
     * net.if.speed[24], net.if.status[24], net.if.type[24],
     * net.if.in.errors[24], net.if.out.discards[24].
     *
     * Liefert [Art, ifIndex] — Art ist in, out, speed, status, type, errors
     * oder discards — oder null.
     *
     * NUR EIN NACKTER INDEX. Agent-Schluessel sehen gleich aus, tragen in der
     * Klammer aber den Interface-NAMEN (net.if.in[eth0], net.if.in["ens18"]);
     * reine Ziffern kommen dort nicht vor. Die Unterscheidung haengt also an
     * der Klammer, nicht am Itemtyp — der steht in der Item-Abfrage gar nicht.
     */
    public static function snmpIfKey(string $key): ?array {
        if (strncmp($key, 'net.if.', 7) !== 0) {
            return null;
        }
        if (!preg_match('/^net\.if\.(in|out|speed|status|type)(?:\.(errors|discards))?\[(\d+)\]$/', $key, $m)) {
            return null;
        }
        if ($m[2] !== '') {
            return ($m[1] === 'in' || $m[1] === 'out') ? [$m[2], $m[3]] : null;
        }
        return [$m[1], $m[3]];
    }

    /**
     * Richtung eines Agent-/Vorlagen-Interface-Keys: 'in', 'out' oder nichts.
     *
     * Das Zeichen NACH der Richtung muss '[' oder '.' sein. Ein blosses
     * Praefix-strncmp auf 'net.if.in' wuerde sonst auch einen Key wie
     * net.if.info[...] als Eingang zaehlen — den gibt es heute nicht, aber
     * die Pruefung kostet nichts und die Annahme waere unausgesprochen.
     *
     * net.if.total[...] liefert bewusst null: es ist keine Richtung, und es
     * zu einer zu machen wuerde den Verkehr doppelt zaehlen.
     */
    private static function ifRichtung(string $key): ?string {
        return preg_match('/^net\.if\.(in|out)[\[.]/', $key, $m) === 1 ? $m[1] : null;
    }

    private static function ifIndexOf(string $key): string {
        if (preg_match('/(?:In|Out)(?:Errors|Discards)[.\[](\d+)/', $key, $m)) {
            return $m[1];
        }
        if (preg_match('/net\.if\.(?:in|out)\[[^\],]*[.\[](\d+)[^\],]*,\s*(?:errors|dropped)\]/', $key, $m)) {
            return $m[1];
        }
        return '';
    }

    /**
     * ifSpeed → bps, aber 4294967295 ist KEINE Geschwindigkeit.
     *
     * Der Wert ist 2^32-1, also der Anschlag des 32-Bit-Zaehlers. RFC 2863
     * sagt es ausdruecklich: liegt die Geschwindigkeit darueber, traegt
     * ifSpeed den Maximalwert und die Wahrheit steht in ifHighSpeed. Ein
     * 10G-Port meldet also exakt diese Zahl.
     *
     * Gemeldet aus dem Feld: "der Link hat 10 Gb/s, im Panel steht 4.3 Gb/s".
     * Wir nahmen den Anschlag fuer bare Muenze, und weil die Auslastung gegen
     * diese Zahl gerechnet wird, waren auch alle Prozentwerte falsch — zu
     * hoch, nicht zu niedrig. Ohne ifHighSpeed bleibt die Geschwindigkeit
     * lieber unbekannt als erfunden.
     */
    public static function speedBps($val): float {
        $sp = (float) $val;
        return ($sp >= 4294967295.0) ? 0.0 : $sp;
    }

    public static function highSpeedBps($val): float {
        $sp = (float) $val;
        if ($sp <= 0) return 0.0;
        return $sp < 1.0e7 ? $sp * 1.0e6 : $sp;
    }
}
