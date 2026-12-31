<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * PresenceDiff — Geraete-Anwesenheit ueber die Zeit vergleichen und Vorfaelle
 * melden: neu gesehen, auf einen anderen Port/Switch verschoben (MAC-Move),
 * IP gewechselt, und — der teuerste Fall — ein IP-KONFLIKT (eine IP, zwei MACs).
 *
 * ANLASS (ROADMAP, Idee aus spidermap, 2026-12-16)
 * ------------------------------------------------
 * NT loest MACs aus FDB/ARP bereits gegen ueberwachte Hosts auf (MAC/IP-Finder).
 * Was fehlte, ist die ZEITACHSE: denselben Stand gegen den vorigen diffen. Das
 * ist reine Logik ohne Zabbix — gehoert also hierher wie TopoDiff, an dem sich
 * diese Klasse Form fuer Form orientiert (snapshot/compare, APCu-Baseline im
 * Aufrufer, Sender pusht das Ergebnis als Trapper-Ereignis).
 *
 * IP-KONFLIKT NUR INNERHALB EINER HOSTGRUPPE
 * ------------------------------------------
 * Ein Konflikt heisst: eine IP, zwei verschiedene MACs. Das ist aber NUR
 * innerhalb desselben Broadcast-Bereichs ein Fehler. Dieselbe private IP
 * (10.0.0.10) liegt an Dutzenden Kundenstandorten voellig legitim — gruppen-
 * uebergreifend verglichen waere jeder Standort mit sich selbst ein Dauer-
 * Fehlalarm. Deshalb wird je Hostgruppe gruppiert und NUR innerhalb einer
 * Gruppe nach doppelt belegten IPs gesucht. (VLAN waere noch genauer, aber die
 * FDB-VLAN-Angabe ist lueckenhaft — die Gruppe ist die belastbare Grenze.)
 *
 * KONFLIKT IST EIN ZUSTAND, NEU/MOVE/IP-WECHSEL SIND EIN DIFF
 * ----------------------------------------------------------
 * `ip_conflicts` wird IMMER aus dem aktuellen Stand gerechnet, auch beim ersten
 * Lauf ohne Baseline — ein Konflikt besteht jetzt oder nicht, er braucht keinen
 * Vergleichspunkt. `new`/`moved`/`ip_changed` dagegen sind ein Diff gegen die
 * letzte Abfrage; ohne Baseline ist dort nichts zu melden (sonst leuchtete beim
 * ersten Poll das ganze Netz als "neu" — dieselbe Lehre wie bei TopoDiff).
 *
 * DATENSCHUTZ
 * -----------
 * MACs und IPs sind Kundendaten. Sie leben nur im Arbeitsspeicher (APCu-Baseline)
 * und im Zabbix-History-Text der eigenen Instanz des Betreibers — NIE in Export
 * oder Repository. Der Test speist ausschliesslich erfundene Werte.
 *
 * Eine Beobachtung (observation), wie der Aufrufer sie aus FDB+ARP baut:
 *   ['mac'=>string, 'hostid'=>string, 'port'=>string, 'ifindex'=>string,
 *    'ip'=>?string, 'groupid'=>string, 'ts'=>int]
 */
class PresenceDiff {

    /**
     * Beobachtungen zu einem kompakten Stand verdichten: je (MAC, Gruppe) der
     * aktuelle Ort + die IP. Schluessel ist "mac@groupid" — dieselbe MAC kann
     * (selten) in zwei Gruppen auftauchen und wird dann getrennt verfolgt, weil
     * Move und Konflikt ohnehin je Gruppe gelten.
     *
     * @param array $observations  Liste von Beobachtungen (siehe Klassendoc)
     * @return array  key => ['mac','g','h','p','i','ip','ts']
     */
    public static function snapshot(array $observations): array {
        $out = [];
        foreach ($observations as $o) {
            $mac = self::normMac((string) ($o['mac'] ?? ''));
            if ($mac === '') {
                continue;
            }
            $g   = (string) ($o['groupid'] ?? '');
            $key = $mac . '@' . $g;
            $ip  = self::normIp((string) ($o['ip'] ?? ''));
            $ts  = (int) ($o['ts'] ?? 0);

            $prev = $out[$key] ?? null;
            if ($prev !== null) {
                // Aeltere Beobachtung aendert den Ort nicht mehr; sie darf aber
                // eine fehlende IP nachtragen (ARP und FDB kommen getrennt).
                if ($ts < (int) $prev['ts']) {
                    if ($ip !== '' && (string) $prev['ip'] === '') {
                        $out[$key]['ip'] = $ip;
                    }
                    continue;
                }
                // Neuere (oder gleich alte) Beobachtung: Ort uebernehmen, aber
                // eine schon bekannte IP nicht durch eine leere verlieren.
                if ($ip === '') {
                    $ip = (string) $prev['ip'];
                }
            }

            $out[$key] = [
                'mac' => $mac,
                'g'   => $g,
                'h'   => (string) ($o['hostid'] ?? ''),
                'p'   => (string) ($o['port'] ?? ''),
                'i'   => (string) ($o['ifindex'] ?? ''),
                'ip'  => $ip,
                'ts'  => $ts,
            ];
        }
        return $out;
    }

    /**
     * Baseline-Eintraege wegfiltern, deren Host NICHT in der Menge sichtbarer
     * Hostids steht (Datenschutz, wie TopoDiff::filterByVisible): sonst taucht
     * eine MAC an einem Host, auf den der Aufrufer den Zugriff verloren hat,
     * weiter in Move/IP-Wechsel auf. Rein und damit testbar; der Aufrufer baut
     * $visible via host.get, das die Leserechte durchsetzt.
     *
     * @param array              $snapshot  Ergebnis von snapshot()
     * @param array<string,bool> $visible   sichtbare Hostids als Set
     */
    public static function filterByVisible(array $snapshot, array $visible): array {
        $out = [];
        foreach ($snapshot as $k => $e) {
            $h = is_array($e) ? (string) ($e['h'] ?? '') : '';
            if ($h === '' || !empty($visible[$h])) {
                $out[$k] = $e;
            }
        }
        return $out;
    }

    /**
     * Vergleicht zwei Staende.
     *
     * @param ?array $baseline  letzter snapshot() oder null (erster Lauf)
     * @param array  $current   aktueller snapshot()
     * @return array{new: array, moved: array, ip_changed: array, ip_conflicts: array}
     */
    public static function compare(?array $baseline, array $current): array {
        $res = ['new' => [], 'moved' => [], 'ip_changed' => [], 'ip_conflicts' => []];

        // ── Konflikte: Zustand, immer aus dem aktuellen Stand, JE GRUPPE ──
        $byGroupIp = [];   // g -> ip -> [mac => true]
        foreach ($current as $e) {
            if (!is_array($e)) {
                continue;
            }
            $ip = (string) ($e['ip'] ?? '');
            if ($ip === '') {
                continue;
            }
            $byGroupIp[(string) ($e['g'] ?? '')][$ip][(string) ($e['mac'] ?? '')] = true;
        }
        foreach ($byGroupIp as $g => $ips) {
            foreach ($ips as $ip => $macs) {
                if (count($macs) >= 2) {
                    $ml = array_keys($macs);
                    sort($ml);
                    $res['ip_conflicts'][] = ['g' => (string) $g, 'ip' => (string) $ip, 'macs' => $ml];
                }
            }
        }

        // ── Diff: ohne Baseline kein neu/verschoben/IP-Wechsel ──
        if (!is_array($baseline)) {
            return $res;
        }

        foreach ($current as $key => $e) {
            if (!is_array($e)) {
                continue;
            }
            $was = $baseline[$key] ?? null;
            if (!is_array($was)) {
                $res['new'][] = [
                    'mac' => (string) $e['mac'], 'g' => (string) $e['g'],
                    'h' => (string) $e['h'], 'p' => (string) $e['p'],
                    'ip' => (string) $e['ip'],
                ];
                continue;
            }

            if (self::moved($was, $e)) {
                $res['moved'][] = [
                    'mac'  => (string) $e['mac'], 'g' => (string) $e['g'],
                    'from' => ['h' => (string) ($was['h'] ?? ''), 'p' => (string) ($was['p'] ?? '')],
                    'to'   => ['h' => (string) $e['h'],           'p' => (string) $e['p']],
                ];
            }

            $oldIp = (string) ($was['ip'] ?? '');
            $newIp = (string) ($e['ip'] ?? '');
            // Ein leerer Wert auf EINER Seite heisst "unbekannt", nicht
            // "gewechselt" — dieselbe Zurueckhaltung wie bei den Ports.
            if ($oldIp !== '' && $newIp !== '' && $oldIp !== $newIp) {
                $res['ip_changed'][] = [
                    'mac' => (string) $e['mac'], 'g' => (string) $e['g'],
                    'from' => $oldIp, 'to' => $newIp,
                ];
            }
        }

        return $res;
    }

    /**
     * IMPERSONATION — "jemand antwortet auf meine IP".
     *
     * Die symmetrische Konfliktregel (compare) sieht eine IP mit ZWEI MACs nur,
     * wenn zwei ARP-Quellen sich widersprechen oder eine Quelle zwei MACs zeigt.
     * Bei EINEM klebrigen Router je Gruppe haelt die ARP-Tabelle je IP genau
     * eine — die des Gewinners — und der Streit ist von dort unsichtbar. Anlass:
     * ein echter IP-Konflikt auf einer Switch-Mgmt-IP (2026-12-16), bei dem eine
     * fremde VM die IP uebernahm; der Switch fiel per ICMP aus, presence meldete
     * 0, weil der einzige Router der Gruppe stabil nur die MAC des Gewinners zeigte.
     *
     * Erkennbarer Fingerabdruck dieses (haeufigen) Falls ist ein anderer: ein
     * UEBERWACHTER Host besitzt IP X (seine Interface-IP, kennt Zabbix) und hat
     * eine bekannte Eigen-MAC (nt.self.basemac/chassis); die ARP-Tabelle loest X
     * aber auf eine FREMDE MAC auf. Dann antwortet ein anderes Geraet auf seine IP.
     *
     * FALSCHALARM-SPERRE: nur melden, wenn die fremde MAC eine andere OUI (erste
     * 3 Byte) traegt als JEDE Eigen-MAC des Hosts. Die zweite Schnittstelle oder
     * die Mgmt-VLAN-MAC eines Geraets teilt praktisch immer die Hersteller-OUI
     * mit der Basis-MAC — ein Eindringling ist ein anderes Geraet, meist anderer
     * Hersteller. Das nagelt den realen Fall und schweigt beim Basis-vs-Interface-
     * Versatz. Die Kehrseite (gleiche OUI, anderes Geraet — zwei gleiche
     * Appliances mit derselben IP) bleibt v1 unerkannt; dafuer braeuchte es die
     * Interface-MACs je Port. Bewusst benannt, nicht uebersehen.
     *
     * Reine Logik, je Gruppe, ohne Zabbix — wie der Rest der Klasse.
     *
     * @param array $identities    Liste ['hostid','groupid','ip','macs'=>[mac,...]]
     *                             (ein Eintrag je Host-IP; Hosts ohne Eigen-MAC
     *                             uebergibt der Aufrufer gar nicht — nicht beurteilbar)
     * @param array $arpByGroupIp  gid => ip => [normMac => true]  (wer ARP-antwortet)
     * @return array  Liste ['g','ip','victim'=>hostid,'expected'=>mac,'by'=>[mac,...]]
     */
    public static function impersonations(array $identities, array $arpByGroupIp): array {
        $out = [];
        foreach ($identities as $id) {
            $own = [];
            foreach ((array) ($id['macs'] ?? []) as $m) {
                $m = self::normMac((string) $m);
                if ($m !== '') {
                    $own[$m] = true;
                }
            }
            if (!$own) {
                continue;                       // ohne Eigen-MAC nicht beurteilbar
            }
            $g  = (string) ($id['groupid'] ?? '');
            $ip = self::normIp((string) ($id['ip'] ?? ''));
            if ($ip === '') {
                continue;
            }
            $answers = $arpByGroupIp[$g][$ip] ?? null;
            if (!is_array($answers)) {
                continue;                       // niemand antwortet -> nichts zu sagen
            }
            $ownOuis = [];
            foreach ($own as $m => $_) {
                $ownOuis[self::oui($m)] = true;
            }
            $foreign = [];
            foreach ($answers as $m => $_) {
                $m = self::normMac((string) $m);
                if ($m === '' || isset($own[$m])) {
                    continue;                   // die eigene MAC ist kein Eindringling
                }
                if (!isset($ownOuis[self::oui($m)])) {
                    $foreign[$m] = true;        // fremde OUI -> echter Verdacht
                }
            }
            if ($foreign) {
                $fl = array_keys($foreign);
                sort($fl);
                $ol = array_keys($own);
                sort($ol);
                $out[] = [
                    'g'        => $g,
                    'ip'       => $ip,
                    'victim'   => (string) ($id['hostid'] ?? ''),
                    'expected' => $ol[0],
                    'by'       => $fl,
                ];
            }
        }
        return $out;
    }

    /** OUI = erste 3 Byte einer normalisierten MAC ("aa:bb:cc:dd:ee:ff" -> "aa:bb:cc"). */
    private static function oui(string $normMac): string {
        return substr($normMac, 0, 8);
    }

    /**
     * Hat die MAC ihren Ort gewechselt? Anderer Switch zaehlt immer; am selben
     * Switch entscheidet der ifIndex (stabil ueber Namenswechsel), und nur wo
     * er auf BEIDEN Staenden fehlt, der Portname als Rueckfall. Ein leerer Port
     * auf einer Seite ist "unbekannt", kein Umzug.
     */
    private static function moved(array $was, array $now): bool {
        if ((string) ($was['h'] ?? '') !== (string) ($now['h'] ?? '')) {
            return true;
        }
        $iv = (string) ($was['i'] ?? '');
        $in = (string) ($now['i'] ?? '');
        if ($iv !== '' && $in !== '') {
            return $iv !== $in;
        }
        $pv = (string) ($was['p'] ?? '');
        $pn = (string) ($now['p'] ?? '');
        if ($pv === '' || $pn === '') {
            return false;
        }
        return $pv !== $pn;
    }

    /** MAC auf 12 Hex-Zeichen normalisieren, Doppelpunkt-getrennt; '' = ungueltig. */
    public static function normMac(string $raw): string {
        $hex = strtolower(preg_replace('/[^0-9a-fA-F]/', '', $raw) ?? '');
        if (strlen($hex) !== 12) {
            return '';
        }
        return implode(':', str_split($hex, 2));
    }

    /** IP trimmen; v6 klein. Die eigentliche Kanonisierung macht ArpParser. */
    public static function normIp(string $raw): string {
        $ip = trim($raw);
        return strpos($ip, ':') !== false ? strtolower($ip) : $ip;
    }
}
