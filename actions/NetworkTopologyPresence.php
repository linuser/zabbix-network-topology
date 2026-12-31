<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Actions;

use API;
use Modules\NetworkTopology\Topology\ArpParser;
use Modules\NetworkTopology\Topology\FdbParser;
use Modules\NetworkTopology\Topology\FdbResolver;
use Modules\NetworkTopology\Topology\LldpEdgeBuilder;
use Modules\NetworkTopology\Topology\PresenceDiff;

/**
 * NetworkTopologyPresence — Geraete-Anwesenheit diffen und Vorfaelle melden.
 *
 * Sammelt aus FDB (wo haengt die MAC?) und ARP (welche IP hat sie?) den
 * aktuellen Stand je Hostgruppe, vergleicht ihn gegen die letzte Abfrage
 * (APCu-Baseline, je Gruppen-Scope), und gibt neu/verschoben/IP-Wechsel sowie
 * IP-Konflikte zurueck. Die reine Vergleichslogik liegt in PresenceDiff; diese
 * Action ist nur der Zabbix-Rand (Rechte, Gather, Baseline).
 *
 * GEDACHT FUER DEN SENDER, NICHT DIE UI
 * -------------------------------------
 * Wie nt.topo.changes: ein Cron-Sender (tools/nt-presence-sender.sh) pollt diese
 * Action als Super-Admin ueber seinen Gruppen-Scope und pusht die Zahlen +
 * Text an Trapper-Items, auf denen Zabbix ganz normal triggert. Opt-in — ohne
 * den Sender aendert sich nichts.
 *
 * IP-KONFLIKT IST GRUPPEN-LOKAL
 * -----------------------------
 * Eine IP mit zwei MACs ist nur innerhalb desselben Broadcast-Bereichs ein
 * Fehler. Der ARP-meldende Router definiert diesen Bereich, seine Hostgruppe
 * ist die belastbare Grenze — dieselbe private IP an zwei Standorten ist KEIN
 * Konflikt. PresenceDiff gruppiert deshalb je Gruppe (siehe dort).
 *
 * DATENSCHUTZ: MACs/IPs sind Kundendaten, leben nur in APCu (Baseline) und im
 * History-Text der eigenen Instanz — nie in Export/Repo.
 *
 * Request:  groupids[] (optional; leer = alle lesbaren)
 * Response: { scope, counts, new[], moved[], ip_changed[], ip_conflicts[],
 *             impersonations[], host_names, truncated, ts }
 *
 * IMPERSONATION ergaenzt die symmetrische Konfliktregel: ein ueberwachter Host
 * besitzt IP X, aber ARP loest X auf eine fremde MAC (andere OUI) auf — "jemand
 * antwortet auf meine IP". Faengt den Ein-Vantage-Fall, den eine einzelne
 * klebrige ARP-Tabelle sonst verschluckt (siehe PresenceDiff::impersonations).
 * Zaehlt in counts.ip_conflicts mit, damit der bestehende Trigger ihn deckt.
 */
class NetworkTopologyPresence extends NetworkTopologyController {

    /** walk[]-Item-Keys -> Rolle (wie FdbSearch; eine Quelle der Wahrheit). */
    private const FDB_KEYS = [
        'nt.fdb.dot1d'    => 'dot1d',
        'nt.fdb.dot1q'    => 'dot1q',
        'nt.fdb.baseport' => 'baseport',
        'nt.fdb.ifname'   => 'ifname',
    ];
    private const ARP_KEY = 'nt.arp';
    private const MIN_UPLINK_MACS = 5;

    /** Deckel gegen aus dem Ruder laufende Baselines auf sehr grossen Netzen. */
    private const MAX_OBS = 50000;

    protected function init(): void {
        $this->disableCsrfValidation();
    }

    protected function checkInput(): bool {
        if (!$this->requireAjax()) {
            return false;
        }
        $ret = $this->validateInput(['groupids' => 'array_id']);
        if (!$ret) {
            $this->jsonResponse(['error' => 'Invalid input']);
        }
        return $ret;
    }

    protected function checkPermissions(): bool {
        // Lesen reicht; die API schneidet jede Abfrage auf die Leserechte des
        // Users. Der Sender laeuft als Super-Admin, damit er alle Gruppen sieht.
        return $this->getUserType() >= USER_TYPE_ZABBIX_USER;
    }

    protected function doAction(): void {
        if (!$this->throttle('presence', 4, 5)) {
            return;
        }

        $groupids = $this->getInput('groupids', []);
        $groupids = array_values(array_unique(array_map('strval', (array) $groupids)));
        sort($groupids);

        // ── Hosts im Scope: hostid -> Gruppe (deterministisch die kleinste der
        //    angefragten, sonst die kleinste Hostgruppe) + sichtbare Menge. ──
        $host_get = [
            'output'          => ['hostid', 'name'],
            'selectHostGroups' => ['groupid', 'name'],   // name: fuers "wo" im Alarmtext
            'selectInterfaces' => ['ip'],      // Eigen-IP fuer die Impersonation-Pruefung
            'monitored_hosts' => true,
            'preservekeys'    => true,
        ];
        if ($groupids) {
            $host_get['groupids'] = $groupids;
        }
        $hosts = API::Host()->get($host_get);
        if (!is_array($hosts)) {
            $hosts = [];
        }

        $want = array_fill_keys($groupids, true);   // leer = jede Gruppe zaehlt
        $hostGid   = [];
        $visible   = [];
        $host_names = [];
        $group_names = [];   // groupid -> Name, fuers "wo" (Hostgruppe) im Alarmtext
        $hostIps   = [];   // hostid -> [ip, ...] (eigene Interface-IPs)
        foreach ($hosts as $hid => $h) {
            $hid = (string) $hid;
            $visible[$hid]    = true;
            $host_names[$hid] = (string) ($h['name'] ?? $hid);
            $gids = [];
            foreach (($h['hostgroups'] ?? []) as $g) {
                $gid = (string) ($g['groupid'] ?? '');
                if ($gid !== '' && (!$want || isset($want[$gid]))) {
                    $gids[] = $gid;
                    $group_names[$gid] = (string) ($g['name'] ?? $gid);
                }
            }
            sort($gids, SORT_NUMERIC);
            $hostGid[$hid] = $gids[0] ?? '';

            $ips = [];
            foreach (($h['interfaces'] ?? []) as $iface) {
                $ip = PresenceDiff::normIp((string) ($iface['ip'] ?? ''));
                if ($ip !== '') {
                    $ips[$ip] = true;        // dedup je Host
                }
            }
            $hostIps[$hid] = array_keys($ips);
        }

        // ── FDB: Zugangsort je MAC (Uplink-Treffer raus) ──
        $fdbLoc = $this->fdbAccessByMac(array_keys($visible));

        // ── ARP: je Router IP->MAC; daraus die Beobachtungen bauen ──
        $observations = [];
        $seen_mac_group = [];   // "mac@gid" schon aus ARP gebaut?
        $arpByGroupIp = [];     // gid -> ip -> [mac => true] (wer antwortet auf die IP?)
        $truncated = false;

        $arp_items = [];
        if ($visible) {
            $arp_items = API::Item()->get([
                'output'      => ['hostid', 'key_', 'lastvalue', 'lastclock'],
                'hostids'     => array_keys($visible),
                'search'      => ['key_' => [self::ARP_KEY]],
                'startSearch' => true,
                'monitored'   => true,
            ]);
            if (!is_array($arp_items)) {
                $arp_items = [];
            }
        }
        foreach ($arp_items as $it) {
            if (($it['key_'] ?? '') !== self::ARP_KEY) {
                continue;                       // startSearch faengt nt.arp.* mit
            }
            $hid = (string) $it['hostid'];
            $gid = $hostGid[$hid] ?? '';
            $ts  = (int) ($it['lastclock'] ?? 0);
            foreach (ArpParser::parse((string) ($it['lastvalue'] ?? '')) as $ip => $mac) {
                $mac = PresenceDiff::normMac((string) $mac);
                if ($mac === '') {
                    continue;
                }
                // Wer antwortet auf diese IP? (je Gruppe, fuer die Impersonation-
                // Pruefung — unabhaengig vom Observation-Deckel darunter.)
                $nip = PresenceDiff::normIp((string) $ip);
                if ($nip !== '') {
                    $arpByGroupIp[$gid][$nip][$mac] = true;
                }
                if (count($observations) >= self::MAX_OBS) {
                    $truncated = true;
                    break 2;
                }
                $loc = $fdbLoc[$mac] ?? null;
                $observations[] = [
                    'mac'     => $mac,
                    'hostid'  => $loc['hid'] ?? $hid,   // Ort aus FDB, sonst der Router
                    'port'    => $loc['port'] ?? '',
                    'ifindex' => (string) ($loc['ifindex'] ?? ''),
                    'ip'      => (string) $ip,
                    'groupid' => $gid,                   // Konflikt-Scope = Router-Gruppe
                    'ts'      => max($ts, (int) ($loc['ts'] ?? 0)),
                ];
                $seen_mac_group[$mac . '@' . $gid] = true;
            }
        }

        // FDB-MACs ohne ARP-IP: trotzdem fuer neu/verschoben verfolgen.
        foreach ($fdbLoc as $mac => $loc) {
            if ($truncated || count($observations) >= self::MAX_OBS) {
                $truncated = true;
                break;
            }
            $gid = $hostGid[(string) $loc['hid']] ?? '';
            if (isset($seen_mac_group[$mac . '@' . $gid])) {
                continue;                       // schon aus ARP (mit IP) gebaut
            }
            $observations[] = [
                'mac'     => $mac,
                'hostid'  => (string) $loc['hid'],
                'port'    => (string) $loc['port'],
                'ifindex' => (string) ($loc['ifindex'] ?? ''),
                'ip'      => '',
                'groupid' => $gid,
                'ts'      => (int) $loc['ts'],
            ];
        }

        // ── Diff gegen die Baseline des Scopes ──
        $parts   = ['presence', $groupids];
        $current = PresenceDiff::filterByVisible(PresenceDiff::snapshot($observations), $visible);
        $baseline = NtCache::get('presence_baseline', $parts);
        $base_arr = is_array($baseline)
            ? PresenceDiff::filterByVisible($baseline, $visible)
            : null;
        $diff = PresenceDiff::compare($base_arr, $current);
        NtCache::set('presence_baseline', $parts, $current, 7 * 86400);

        // ── Impersonation: "fremde MAC antwortet auf die IP eines Hosts" ──
        //    Eigen-MAC je Host aus nt.self.basemac/chassis; Identitaet = (Host,
        //    seine IP, seine MACs). Nur Hosts MIT Eigen-MAC sind beurteilbar.
        $selfMac = [];   // hostid -> [mac, ...]
        if ($visible) {
            $self_items = API::Item()->get([
                'output'      => ['hostid', 'key_', 'lastvalue'],
                'hostids'     => array_keys($visible),
                'search'      => ['key_' => ['nt.self.basemac', 'nt.self.chassis']],
                'searchByAny' => true,          // sonst UND -> ein Key kann nie beide sein -> leer
                'monitored'   => true,
            ]);
            if (is_array($self_items)) {
                foreach ($self_items as $it) {
                    $m = PresenceDiff::normMac((string) ($it['lastvalue'] ?? ''));
                    if ($m !== '') {
                        $selfMac[(string) $it['hostid']][$m] = true;
                    }
                }
            }
        }
        $identities = [];
        foreach ($selfMac as $hid => $macs) {
            foreach (($hostIps[$hid] ?? []) as $ip) {
                $identities[] = [
                    'hostid'  => (string) $hid,
                    'groupid' => $hostGid[$hid] ?? '',
                    'ip'      => $ip,
                    'macs'    => array_keys($macs),
                ];
            }
        }
        $imp = PresenceDiff::impersonations($identities, $arpByGroupIp);

        // Nur die in den Vorfaellen genannten Hosts benennen.
        $named = [];
        foreach ([$diff['new'], $diff['moved'], $diff['ip_changed']] as $list) {
            foreach ($list as $row) {
                foreach ([$row['h'] ?? '', $row['from']['h'] ?? '', $row['to']['h'] ?? ''] as $hh) {
                    if ($hh !== '' && isset($host_names[$hh])) {
                        $named[$hh] = $host_names[$hh];
                    }
                }
            }
        }
        foreach ($imp as $row) {
            $hh = (string) ($row['victim'] ?? '');
            if ($hh !== '' && isset($host_names[$hh])) {
                $named[$hh] = $host_names[$hh];
            }
        }

        // group_names nur fuer Gruppen, die in einem Vorfall vorkommen — knapp,
        // und es verlaesst die Instanz ohnehin nicht (Sender -> eigene History).
        // Jede Vorfallzeile traegt ihre Gruppe schon: ip_conflicts als 'groupid'
        // (hier gesetzt), new/moved/ip_changed und die Impersonationen als 'g'
        // (aus PresenceDiff bzw. impersonations()). Der Sender praefixt daraus
        // "[Gruppe]" — ohne dass die Zeilen angefasst werden muessen.
        $usedGids = [];
        foreach ($diff['ip_conflicts'] as $r) { if (!empty($r['groupid'])) { $usedGids[(string) $r['groupid']] = true; } }
        foreach ($imp as $r)                   { if (!empty($r['g']))       { $usedGids[(string) $r['g']] = true; } }
        foreach ([$diff['new'], $diff['moved'], $diff['ip_changed']] as $list) {
            foreach ($list as $r) { if (!empty($r['g'])) { $usedGids[(string) $r['g']] = true; } }
        }
        $gnames = [];
        foreach ($usedGids as $gid => $_) {
            if (isset($group_names[$gid])) { $gnames[$gid] = $group_names[$gid]; }
        }

        $this->jsonResponse([
            'scope'        => ['groupids' => $groupids, 'hosts' => count($visible)],
            'counts'       => [
                'new'          => count($diff['new']),
                'moved'        => count($diff['moved']),
                'ip_changed'   => count($diff['ip_changed']),
                // Impersonation IST ein IP-Konflikt (die Ein-Vantage-Variante):
                // zaehlt in denselben Trigger, damit kein neues Item noetig wird.
                'ip_conflicts' => count($diff['ip_conflicts']) + count($imp),
            ],
            'new'          => $diff['new'],
            'moved'        => $diff['moved'],
            'ip_changed'   => $diff['ip_changed'],
            'ip_conflicts' => $diff['ip_conflicts'],
            'impersonations' => $imp,
            'host_names'   => $named ? $named : (object) [],
            'group_names'  => $gnames ? $gnames : (object) [],
            'truncated'    => $truncated,
            'ts'           => time(),
        ]);
    }

    /**
     * Zugangsort je MAC aus der FDB aller Switches im Scope.
     *
     * Dieselbe Uplink-Erkennung wie der MAC-Finder (LLDP-Caps wo vorhanden,
     * sonst MAC-Zahl-Heuristik): Uplink-Treffer fallen raus, nur der Zugangsport
     * platziert ein Geraet. Bei mehreren Zugangstreffern (nachgelagerter
     * unmanaged Switch) gewinnt deterministisch der kleinste "hid|port" — so
     * springt eine mehrdeutige MAC nicht zwischen Polls und erzeugt keinen
     * falschen Umzug.
     *
     * @param array $hostids  Hostids im Scope
     * @return array<string, array{hid:string,port:string,ts:int}>  mac -> Ort
     */
    private function fdbAccessByMac(array $hostids): array {
        if (!$hostids) {
            return [];
        }
        $items = API::Item()->get([
            'output'      => ['hostid', 'key_', 'lastvalue', 'lastclock'],
            'hostids'     => $hostids,
            'search'      => ['key_' => array_keys(self::FDB_KEYS)],
            'searchByAny' => true,
            'monitored'   => true,
        ]);
        if (!is_array($items)) {
            return [];
        }
        $byHost = [];
        foreach ($items as $it) {
            $kind = self::FDB_KEYS[$it['key_']] ?? null;
            if ($kind === null) {
                continue;
            }
            $hid = (string) $it['hostid'];
            $byHost[$hid][$kind] = (string) ($it['lastvalue'] ?? '');
            $byHost[$hid]['ts']  = max((int) ($byHost[$hid]['ts'] ?? 0),
                                       (int) ($it['lastclock'] ?? 0));
        }
        $hits = FdbParser::parseHostMap($byHost);
        if (!$hits) {
            return [];
        }

        // Uplink je Host: LLDP-Caps wo vorhanden, sonst MAC-Zahl-Heuristik.
        $ifNamesByHost = [];
        foreach ($byHost as $hid => $w) {
            $ifNamesByHost[(string) $hid] = FdbParser::ifNames($w['ifname'] ?? '');
        }
        $hitHostids = [];
        foreach ($hits as $h) {
            $hitHostids[(string) $h['hostid']] = true;
        }
        $capsRows = [];
        if ($hitHostids) {
            $capItems = API::Item()->get([
                'output'    => ['hostid', 'key_', 'lastvalue'],
                'hostids'   => array_keys($hitHostids),
                'search'    => ['key_' => 'lldpRemSysCapEnabled'],
                'monitored' => true,
            ]);
            if (is_array($capItems)) {
                foreach ($capItems as $it) {
                    $capsRows[] = ['hostid' => (string) $it['hostid'],
                        'key_' => (string) $it['key_'], 'value' => (string) ($it['lastvalue'] ?? '')];
                }
            }
        }
        $lldp    = LldpEdgeBuilder::uplinkPortsByCaps($capsRows, $ifNamesByHost);
        $byCount = FdbResolver::uplinkPortsByCount($hits, self::MIN_UPLINK_MACS);
        $switchPorts = [];
        foreach ($hits as $h) {
            $hid = (string) $h['hostid'];
            if (!isset($switchPorts[$hid])) {
                $switchPorts[$hid] = isset($lldp['known'][$hid])
                    ? ($lldp['ports'][$hid] ?? [])
                    : ($byCount[$hid] ?? []);
            }
        }

        // Je MAC die Zugangstreffer sammeln, dann deterministisch einen waehlen.
        $cand = [];   // mac -> [ "hid|port" => ['hid','port','ts'] ]
        foreach ($hits as $h) {
            $mac = FdbResolver::normalizeMac((string) ($h['mac'] ?? ''));
            if ($mac === null) {
                continue;
            }
            $hid  = (string) ($h['hostid'] ?? '');
            $port = (string) ($h['port'] ?? '');
            if (isset($switchPorts[$hid][$port])) {
                continue;                       // Uplink: platziert nichts
            }
            $ts  = (int) ($h['ts'] ?? 0);
            $ifx = (string) ($h['ifindex'] ?? '');
            $k   = $hid . '|' . $port;
            if (!isset($cand[$mac][$k]) || $ts > $cand[$mac][$k]['ts']) {
                // ifindex mitfuehren: der Move-Vergleich nimmt ihn statt des
                // churn-anfaelligen Portnamens (siehe PresenceDiff::moved).
                $cand[$mac][$k] = ['hid' => $hid, 'port' => $port, 'ifindex' => $ifx, 'ts' => $ts];
            }
        }
        $out = [];
        foreach ($cand as $mac => $locs) {
            ksort($locs);                       // kleinster "hid|port" -> stabil
            $out[(string) $mac] = reset($locs);
        }
        return $out;
    }
}
