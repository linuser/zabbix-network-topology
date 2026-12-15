<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

use API;

/**
 * HostMetadata
 *
 * Erster Schnitt der Data.php-Aufteilung (Review §6): die Host-Metadaten-
 * Ableitungen. Das sind reine Ableitungen aus Host-Feldern und Item-Keys —
 * kein Zustand, keine Abhaengigkeit zum Controller. Genau deshalb lagen sie
 * falsch in einem 1200-Zeilen-doAction(): so sind sie einzeln testbar, ohne
 * eine ganze Zabbix-Request-Umgebung hochzuziehen.
 *
 * Alles static: die Methoden haengen an keinem Objektzustand.
 *
 * Ausnahme von "rein": loadIntegrationTemplates() liest Zabbix-Global-Macros
 * (der einzige API-Call hier) — es gehoert trotzdem hierher, weil es dieselbe
 * Frage beantwortet ("was fuer ein Ding ist dieser Host und was haengt dran").
 */
final class HostMetadata {

    /**
     * Integration-Links aus den Zabbix-Global-Macros.
     *
     * Kanonisch ist die Dot-Notation ({$NT.INT.<NAME>.URL}) — Zabbix-Konvention;
     * die alte Underscore-Form ({$NT_INT_..._URL}) wird aus Kompatibilitaet
     * weiter akzeptiert.
     *
     * @return array<int, array{name: string, label: string, url: string}>
     */
    public static function loadIntegrationTemplates(): array {
        try {
            $macros = API::UserMacro()->get([
                'output'      => ['macro', 'value'],
                'globalmacro' => true,
            ]);
        } catch (\Throwable $e) {
            return [];   // API nicht verfuegbar → leise no-op
        }

        $by_name = [];   // name → ['label' => ?, 'url' => ?]
        foreach ($macros as $m) {
            $macro = $m['macro'] ?? '';
            if (!preg_match('/^\{\$NT[._]INT[._]([A-Z0-9_]+)[._](LABEL|URL)\}$/', $macro, $mm)) continue;
            $name = $mm[1];
            $part = strtolower($mm[2]);
            $by_name[$name][$part] = (string) ($m['value'] ?? '');
        }

        $out = [];
        foreach ($by_name as $name => $parts) {
            $label = trim($parts['label'] ?? '');
            $url   = trim($parts['url']   ?? '');
            if ($label === '' || $url === '') continue;
            // Schutz-Caps analog nt:link
            if (strlen($label) > 200 || strlen($url) > 2048) continue;
            if (!preg_match('#^https?://#i', $url)) continue;
            if (preg_match('/[\x00-\x1F\x7F]/', $url . $label)) continue;
            $out[] = ['name' => $name, 'label' => $label, 'url' => $url];
        }

        return $out;
    }

    /**
     * Extrahiert den Bracket-Parameter eines Item-Keys als Korrelations-Key
     * fuer Interface-Items ("ifOperStatus[eth0]" → "eth0",
     * "net.if.status[ifOperStatus.3]" → "ifOperStatus.3" → normalisiert "3").
     * Ohne Bracket: ganzer Key.
     */
    /**
     * Link-Uptime in Sekunden aus sysUpTime und ifLastChange.
     *
     * ifLastChange (IF-MIB) ist der sysUpTime-Wert im Moment, als das
     * Interface seinen aktuellen Betriebszustand annahm. Die Uptime ist also
     * sysUpTime JETZT minus ifLastChange — beide in TimeTicks (1/100 s).
     *
     * ifLastChange = 0 heisst: seit dem Boot unveraendert -> Uptime = sysUpTime
     * (der Link ist, solange das Geraet laeuft).
     *
     * COUNTER-WRAP: sysUpTime ist ein 32-Bit-TimeTicks und laeuft nach ~497
     * Tagen ueber. Steht ifLastChange VOR einem Ueberlauf und sysUpTime schon
     * danach, ist die rohe Differenz negativ — dann 2^32 Ticks addieren. Das
     * ist der einzige Fall, in dem last > sys plausibel ist.
     *
     * Gibt null zurueck, wenn sich nichts sagen laesst (kein sysUpTime).
     */
    public static function linkUptimeSec($sysUpTimeTicks, $ifLastChangeTicks): ?int {
        $sys  = (int) $sysUpTimeTicks;
        $last = (int) $ifLastChangeTicks;
        if ($sys <= 0 || $last < 0) {
            return null;
        }
        $diff = $sys - $last;
        if ($diff < 0) {
            $diff += 4294967296;   // 2^32 TimeTicks
        }
        return intdiv($diff, 100);
    }

    public static function ifaceParam(string $key): string {
        $p = strpos($key, '[');
        if ($p === false) return $key;
        $q = strrpos($key, ']');
        $param = substr($key, $p + 1, ($q !== false ? $q : strlen($key)) - $p - 1);
        // "ifOperStatus.3" / "ifAdminStatus.3" → "3", damit Oper und Admin
        // desselben Interfaces trotz MIB-Name-Praefix korrelieren.
        return preg_replace('/^if(?:Oper|Admin)Status\./', '', $param);
    }

    /**
     * IP des primaeren Interfaces. Bevorzugt main=1, dann nach Typ
     * (1=Agent, 2=SNMP, 3=IPMI, 4=JMX).
     */
    public static function primaryIp(array $ifaces): string {
        if (!$ifaces) return '';
        // Verglichen werden die GECASTETEN Werte, nicht die rohen.
        //
        // Vorher stand hier $b['main'] !== $a['main'] — strikt, und damit
        // eine Falle: int 1 und string '1' sind ungleich, ihre Differenz ist
        // aber null. Der Sortierer meldete dann "gleich", der Typ-Stichent-
        // scheid lief nie, und es gewann, was zufaellig vorne stand. Mit
        // einem IPMI- und einem Agent-Interface stand so die IPMI-Adresse
        // auf der Karte.
        //
        // Die Zabbix-API liefert heute durchgehend Zeichenketten, also hat
        // es nie zugeschlagen. Das macht es nicht richtig: ein einziger Cast
        // irgendwo weiter oben verschiebt die angezeigte IP, ohne dass etwas
        // rot wird — und dieselbe IP geht in die Nachbar-Zuordnung ein.
        usort($ifaces, static function (array $a, array $b): int {
            $ma = (int) ($a['main'] ?? 0);
            $mb = (int) ($b['main'] ?? 0);
            return $ma !== $mb
                ? $mb - $ma
                : (int) ($a['type'] ?? 0) - (int) ($b['type'] ?? 0);
        });

        return $ifaces[0]['ip'] ?? '';
    }

    /**
     * Interface-Typ des primaeren Interfaces als Anzeige-String fuers Frontend.
     */
    public static function ifaceType(array $ifaces): string {
        foreach ($ifaces as $i) {
            if ((int) $i['main'] === 1) {
                return match((int) $i['type']) {
                    1 => 'Agent',
                    2 => 'SNMP',
                    3 => 'IPMI',
                    4 => 'JMX',
                    default => 'Unknown'
                };
            }
        }

        return 'Unknown';
    }

    /**
     * Geraetetyp aus den LLDP-Capabilities (IEEE 802.1AB), die ein Nachbar
     * ueber das Geraet meldet. Leerstring, wenn sich daraus nichts ableiten
     * laesst — dann entscheidet der Aufrufer weiter.
     *
     * Das ist die herstellerunabhaengige Antwort auf "was ist das": das Geraet
     * kuendigt es selbst an, in einem Bitfeld, das seit 2005 gleich ist. Die
     * Alternative waere eine Liste von Template-Namen je Hersteller — und die
     * ist nicht pflegbar. Zabbix liefert allein fuer Cisco neun Templates, von
     * denen zwei (UCS, UCS Manager) Server sind; ein Muster 'cisco' wuerde die
     * falsch einsortieren.
     *
     * Reihenfolge der Pruefung ist bedeutsam, weil Geraete mehrere Bits
     * setzen:
     *   - Ein Access Point ist fast immer AUCH Bridge → WLAN zuerst.
     *   - Ein Layer-3-Switch meldet Bridge UND Router. Fuer eine Topologie-
     *     karte ist "Switch" dort die nuetzlichere Aussage, also Bridge vor
     *     Router. Ein reiner Router meldet nur Router und kommt trotzdem an.
     *
     * 'Telephone', 'Repeater', 'Station' und 'DOCSIS' fuehren bewusst zu
     * nichts: fuer sie gibt es kein Icon, und ein falsches waere schlechter
     * als der bisherige Fallback.
     */
    public static function typeFromCaps(array $caps): string {
        if (in_array('WLAN AP', $caps, true)) return 'wireless';
        if (in_array('Bridge',  $caps, true)) return 'switch';
        if (in_array('Router',  $caps, true)) return 'router';

        return '';
    }

    /**
     * Geraetetyp aus Hostname + Template-Namen raten (steuert das Icon).
     * Erster Treffer gewinnt — die Reihenfolge der Map ist daher bedeutsam
     * (spezifisch vor generisch), Fallback 'server'.
     */
    public static function deviceType(string $host, array $tpls): string {
        return self::matchType(strtolower($host . ' ' . implode(' ', $tpls)));
    }

    /**
     * Geraetetyp aus sichtbarem Namen und Host-Gruppen — die LETZTE Stufe in
     * NodeBuilder, nach Template, LLDP-Capabilities und Nachbartabelle.
     * Leerstring, wenn nichts passt; dann bleibt es beim 'server'.
     *
     * Der Grund dafuer ist strukturell und nicht auf einen Hersteller
     * beschraenkt: bei jedem per LLD erzeugten Host ist der TECHNISCHE Name
     * eine UUID, und die Templates heissen fuer alle Geraeteklassen gleich.
     * Bei UniFi trugen Switch, Access Point und Gateway saemtlich
     * 'UniFi Network API - Device' und eine UUID als Host — die Heuristik lief
     * ins Leere und lieferte dreimal 'server'. Der sichtbare Name (LABNODE01)
     * und die Gruppe stehen im selben Datensatz und wurden nie angesehen.
     *
     * LETZTE Stufe, weil die Muster kurz und gierig sind und Gruppennamen frei
     * gewaehlt: in der ersten Fassung liefen die Hints innerhalb von
     * deviceType() und damit VOR den Capabilities — ein Switch, dessen
     * Bridge-Bit ein Nachbar meldet, wurde in der Gruppe "Site A/Storage room"
     * zu 'storage' und in "Backups" zu 'ups'. Der Kommentar behauptete schon
     * damals das Gegenteil. Gefunden in einer Review. Was ein Geraet ueber
     * sich selbst ankuendigt, schlaegt jeden Namen.
     */
    public static function typeFromHints(array $hints): string {
        $hints = array_filter(array_map('strval', $hints), static fn ($h) => $h !== '');
        if ($hints === []) {
            return '';
        }
        $t = self::matchType(strtolower(implode(' ', $hints)));

        return $t === 'server' ? '' : $t;
    }

    /**
     * Der eigentliche Musterabgleich — fuer deviceType() und typeFromHints().
     */
    private static function matchType(string $s): string {
        $map = [
            // Network security
            'firewall'       => ['fw-','firewall','fortigate','pfsense','opnsense','-asa-','srx',
                                 'opnsense by snmp'],
            'router'         => ['rtr-','router','-gw-','gateway','mikrotik routeros','vyos'],
            'switch'         => ['sw-','switch','-core-','-acc-','catalyst','procurve','nexus',
                                 'hp enterprise switch','tp-link by snmp'],
            // NUR echte Access Points. 'unifi' und 'omada' standen hier frueher
            // und waren der Grund, warum eine UDM Pro (Firewall) und ein NVR
            // (Videorecorder) beide als WAP angezeigt wurden: das sind
            // PRODUKTLINIEN, keine Geraeteklassen. UniFi umfasst Gateways,
            // Switches, Kameras, Recorder und APs; Omada bei TP-Link genauso.
            // Ein Herstellername sagt nichts darueber, WAS ein Geraet ist.
            // Die Modellreihen, die sehr wohl APs sind, stehen unten in $rx.
            'wireless'       => ['-ap-','wlan','wifi','wireless','unifi access point'],
            // Storage & backup
            'storage'        => ['nas-','synology','qnap','netapp','storage','truenas',
                                 'truenas core by snmp','synology active backup'],
            // Virtualization
            'hypervisor'     => ['esxi','vmware','proxmox','proxmox ve by http',
                                 'hypervisor','pve'],
            // Surveillance
            'camera'         => ['cam-','camera','nvr','dvr','hikvision','dahua','axis'],
            // Power
            // 'ups' und 'usv' stehen unten als Ausdruck: als Teilstring trafen
            // sie "backups01", "workgroups" und "busverbindung".
            'ups'            => ['apc','eaton','powerware','network ups'],
            // Home automation
            'homeauto'       => ['home assistant','homeassistant','home-assistant',
                                 'zigbee','z-wave','domoticz','openhab'],
            // Mail
            'mailserver'     => ['mail','smtp','imap','mailcow','postfix','dovecot',
                                 'mailcow complete'],
            // Web & apps
            'webserver'      => ['nginx by zabbix','apache','web-','www-'],
            // Containers
            'container'      => ['docker by zabbix','docker','container','kubernetes'],
            // Monitoring
            'monitoring'     => ['tactical rmm','meshcentral','rmm'],
            // Printer
            'printer'        => ['prt-','printer','mfp'],
            // Linux/Windows/macOS generic servers
            'linux'          => ['linux by zabbix agent','zfs on linux'],
            'windows'        => ['windows','win-'],
            'macos'          => ['macos by zabbix agent'],
            // Generic server fallback
            'server'         => ['srv-','server'],
        ];

        // Modellreihen statt Herstellernamen — und als Ausdruck statt als
        // Teilstring, weil diese Tokens zu kurz zum blinden Suchen sind:
        // 'udm' steckt in "cloudmail", 'uxg' in "luxgate", und beide stuenden
        // in der ZUERST geprueften Klasse. Ein Mailserver waere damit eine
        // Firewall gewesen.
        //
        // \b bindet nur VORNE, weil hinter dem Token die Modellnummer folgt
        // (UDM Pro, USG-3P, U6-Lite, USW24). Die eine Ausnahme ist 'unifi ap':
        // dort muss auch hinten eine Grenze stehen, sonst passt "UniFi API" —
        // und dann haengt der NVR wieder als WAP im Netz, also genau der
        // Fehler, dessentwegen 'unifi' oben verschwunden ist.
        //
        // 'eap' verlangt eine Ziffer dahinter (EAP245, EAP660 sind die Omada-
        // APs). Ohne sie faenge es "radius-eap-01" mit — EAP ist auch ein
        // Authentifizierungsprotokoll.
        $rx = [
            'firewall' => '/\budm|\busg|\buxg/',
            // '\bcrs\d'/'\bcss\d' = MikroTik-Switches (CRS1xx-5xx laufen RouterOS,
            // CSS1xx-6xx SwOS). Modellprefix + Ziffer wie 'usw': der Template-Name
            // taugt nicht — 'MikroTik by SNMP' ist geraeteklassen-neutral (siehe
            // device06 im Test), und SwOS-Switches tragen nur 'Network Generic
            // Device by SNMP'. MikroTik-ROUTER (CCR/hEX/RB) bleiben bewusst aussen vor.
            'switch'   => '/\busw|\bcrs\d|\bcss\d/',
            'wireless' => '/\buap|\bu6|\bu7|\beap\d|\bunifi ap\b/',
            // Vorn eine Wortgrenze, hinten kein Buchstabe: "ups01", "ups-rack",
            // "usv keller" ja — "backups", "upstream", "busverbindung" nein.
            'ups'      => '/\bups(?![a-z])|\busv(?![a-z])/',
        ];

        // Ein Durchlauf, damit die Reihenfolge der Map fuer beide Formen
        // gilt — sonst haetten Ausdruecke stillschweigend Vorrang vor
        // spezifischeren Teilstring-Treffern.
        foreach ($map as $type => $kws) {
            foreach ($kws as $kw) {
                if (strpos($s, $kw) !== false) return $type;
            }
            if (isset($rx[$type]) && preg_match($rx[$type], $s)) return $type;
        }

        return 'server';
    }

    /**
     * Aus den eingesammelten Nachbar-Rohzeilen die Hosts bestimmen, die SELBST
     * eine Nachbartabelle fuehren. Ergebnis ist ein Set hostid => true, weil
     * der Aufrufer es nur per isset() abfragt.
     *
     * Der Sinn dahinter: wer Nachbarn aufzaehlt, ist ein Netzwerkgeraet — ein
     * Server tut das nicht. NodeBuilder stuft damit einen Host, den Name und
     * Template nur als 'server' erkennen, zum Switch hoch.
     *
     * 'unifi' ist davon ausgenommen, und das ist der Punkt dieser Methode:
     * uplink.id aus der UniFi-Network-API ist KEINE Nachbartabelle. Eine
     * Nachbartabelle sagt "wen sehe ich alles", uplink.id nur "an wem haenge
     * ich" — und das meldet jedes Handy, jede Kamera, jeder Fernseher, den der
     * Controller kennt. An einem Hotel-Standort standen deshalb 41 Clients als
     * "Switch" in der Uebersicht, darunter ein MagentaTV-Stick. Aufgefallen
     * ist es erst, als die Hosts kurze Namen bekamen und die Liste lesbar
     * wurde; vorher hiess jeder Knoten 'UniFi Network - Site: "…" - Client:
     * "…"' und niemand las bis zum Ende.
     *
     * Fuer die KANTEN bleibt uplink.id unveraendert gueltig — nur als Indiz
     * dafuer, WAS ein Geraet ist, taugt es nicht.
     */
    public static function speakers(array $lldp_raw): array {
        $out = [];

        foreach ($lldp_raw as $row) {
            if (!isset($row['hostid'])) {
                continue;
            }
            if (($row['src'] ?? '') === 'unifi') {
                continue;
            }
            $out[$row['hostid']] = true;
        }

        return $out;
    }
}
