<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * IpAdjacency — L3-Nachbarschaft aus ARP, der letzte Schnitt des §71-Blocks
 * (nach FDB, OSPF, BGP). Wo zwei ueberwachte L3-Geraete auf demselben Subnetz
 * liegen und KEIN Protokoll laeuft (eine Firewall, ein NAS, eine Appliance am
 * Gateway), bleibt die ARP-Tabelle das einzige Signal: der eine kennt die
 * IP->MAC des anderen.
 *
 * WARUM SO KONSERVATIV
 * --------------------
 * ARP ist LAUT: die Tabelle eines Routers enthaelt JEDES Geraet, mit dem er je
 * gesprochen hat — Dutzende, Hunderte Endgeraete. Eine Kante je ARP-Eintrag
 * wuerde die Karte zumuellen. Deshalb GENAU wie der FDB-Slice: eine Kante
 * entsteht NUR, wenn die ARP-MAC einem anderen UEBERWACHTEN Host gehoert (seine
 * Eigen-MAC aus nt.self.basemac/chassis). Endgeraete-MACs (nicht in der
 * Besitzer-Map) fallen komplett raus — das ist der Punkt, der den Laerm
 * fernhaelt. KEINE Geister fuer fremde IPs: anders als der ferne OSPF-/BGP-Peer
 * ist ein unaufgeloester ARP-Eintrag meist nur ein x-beliebiges Endgeraet, kein
 * bedeutsamer Nachbar.
 *
 * Dedup wie FdbAdjacency/OspfEdgeBuilder: ein ungeordnetes Paar = EINE Kante.
 * Kennen beide einander (jeder die IP->MAC des anderen), ist sie beidseitig
 * bestaetigt (ip-mutual), sonst einseitig (ip-one-sided). Paare, die LLDP/CDP/
 * FDB/OSPF/BGP schon decken ($existingPairs), werden uebersprungen — ARP ist
 * der Rueckfall, nicht die bevorzugte Quelle.
 *
 * Rein und testbar: kein SNMP, keine DB. Nutzt FdbResolver::normalizeMac (eine
 * Quelle fuer die MAC-Kanonform) und FdbAdjacency::pair (eine fuer den
 * Paarschluessel).
 */
final class IpAdjacency
{
    /**
     * @param array $arpByHost     { reporterHostid => [ IPv4 => MAC, … ] }
     *                             (je Host die ArpParser::parse-Ausgabe)
     * @param array $hostSelfMac   { hostid => [ mac-string, … ] } Eigen-MACs der
     *                             ueberwachten Hosts, wie $metrics['host_self_mac'].
     * @param array $existingPairs { "a|b" => true } schon gedeckte Paare
     * @param array $visibleHosts  { hostid => true } Rechte-/Scope-Gate
     * @return array{edges: array, inferred: int}
     */
    public static function build(array $arpByHost, array $hostSelfMac,
            array $existingPairs, array $visibleHosts): array
    {
        // 1) MAC -> Besitzer-Host. Mehrdeutige MACs (zwei Hosts behaupten
        //    dieselbe) als false markieren und spaeter auslassen — wie FdbAdjacency.
        $owner = [];
        foreach ($hostSelfMac as $hid => $macs) {
            $hid = (string) $hid;
            foreach ((array) $macs as $raw) {
                $m = FdbResolver::normalizeMac((string) $raw);
                if ($m === null) {
                    continue;
                }
                if (!isset($owner[$m])) {
                    $owner[$m] = $hid;
                } elseif ($owner[$m] !== $hid) {
                    $owner[$m] = false;         // mehrdeutig
                }
            }
        }

        // 2) ARP-Eintraege -> Paare, aber nur zwischen ueberwachten Hosts.
        $pairs = [];
        foreach ($arpByHost as $reporter => $ipMac) {
            $reporter = (string) $reporter;
            if (!isset($visibleHosts[$reporter])) {
                continue;
            }
            foreach ((array) $ipMac as $ip => $mac) {
                $m = FdbResolver::normalizeMac((string) $mac);
                if ($m === null) {
                    continue;
                }
                $target = $owner[$m] ?? null;
                if ($target === null || $target === false) {
                    continue;                   // nicht ueberwacht / mehrdeutig -> keine Kante
                }
                $target = (string) $target;
                if (!isset($visibleHosts[$target]) || $target === $reporter) {
                    continue;
                }
                $key = FdbAdjacency::pair($reporter, $target);
                if (isset($existingPairs[$key])) {
                    continue;                   // schon anderweitig gedeckt
                }
                if (!isset($pairs[$key])) {
                    $sorted = explode('|', $key);
                    $pairs[$key] = [
                        'lo'        => $sorted[0],
                        'hi'        => $sorted[1],
                        'reporters' => [],
                    ];
                }
                $pairs[$key]['reporters'][$reporter] = true;
            }
        }

        $edges = [];
        foreach ($pairs as $p) {
            $lo       = $p['lo'];
            $hi       = $p['hi'];
            $mutual   = count($p['reporters']) >= 2;
            $reporter = $mutual ? $lo : (string) array_key_first($p['reporters']);
            $edges[] = [
                'id'         => 'ip_' . $lo . '_' . $hi,
                'from'       => $lo,
                'to'         => $hi,
                'src'        => ['ip'],
                'ports'      => [],             // ARP kennt keine Ports
                'reporters'  => $mutual ? [$lo => true, $hi => true] : [$reporter => true],
                'reporter'   => $reporter,
                'confirmed'  => $mutual,
                '_type'      => 'ip',
                'confidence' => $mutual ? 'ip-mutual' : 'ip-one-sided',
            ];
        }

        return ['edges' => $edges, 'inferred' => count($edges)];
    }
}
