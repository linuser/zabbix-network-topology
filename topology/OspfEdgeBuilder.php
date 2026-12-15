<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * OspfEdgeBuilder
 *
 * Zweiter Schnitt der L3-Nachbarschaft (ROADMAP §71, OSPF): aus den
 * OspfNeighborParser-Records typisierte Kanten `src:['ospf']` zwischen
 * ueberwachten Routern. Dort, wo Layer 2 schweigt (Firewall, VPN-Tunnel,
 * zwischen Standorten), ist das die einzige automatische Verbindung.
 *
 * Aufloesung Nachbar -> Host, zweistufig (wie LLDP ueber die Chassis-ID, nicht
 * ueber die Mess-IP, weil die OSPF-faehige IP oft eine Loopback-/Transit-IP
 * ist, die NICHT die Zabbix-Monitoring-IP ist):
 *   1. PRIMAER: Router-ID des Nachbarn -> Host, dessen eigener ospfRouterId
 *      passt. Stabil.
 *   2. FALLBACK: Nachbar-IP -> Host ueber dessen Interface-IPs.
 *   3. Sonst: NICHT aufgeloest -> Ghost-Fernende. Ein OSPF-Nachbar, der auf
 *      keinen ueberwachten Host zeigt (ISP-Peer, fernes Tunnel-Ende), wird als
 *      ferner Peer gemerkt (`far_peers`) und vom Client als Geisterknoten mit
 *      severity 0 gezeichnet — ehrlich „da ist ein L3-Nachbar, ueber den wir
 *      nichts wissen". Das ist genau die Stelle, an der der Backbone ueber die
 *      Grenze des eigenen Monitorings hinausreicht; sie unsichtbar zu lassen
 *      hiesse, den Rand des Netzes zu verschweigen. Nur mit Router-ID ODER IP:
 *      ohne beides gibt es keine stabile Knoten-Identitaet, dann bleibt es bei
 *      der reinen Zaehlung (`unresolved`). Die Kanten selbst bleiben wie
 *      FdbAdjacency auf SICHTBARE Hosts beschraenkt; der Fernende ist ein
 *      Geist, kein zweiter gemessener Router.
 *
 * Dedup wie LldpEdgeBuilder/FdbAdjacency: ein ungeordnetes Paar = EINE Kante.
 * Melden beide Enden einander, ist sie beidseitig bestaetigt (ospf-mutual),
 * sonst einseitig (ospf-one-sided). Paare, die LLDP/CDP/FDB schon abdecken
 * ($existingPairs), werden uebersprungen — die physische Kante ist
 * massgeblich, eine zweite L3-Kante daneben waere Doppelzeichnung.
 *
 * Rein und testbar: kein SNMP, keine DB.
 */
final class OspfEdgeBuilder
{
    /**
     * @param array $neighborsByHost  { hostid => [ {nbr_ip, nbr_rtr_id, ...}, … ] }
     *                                (je Host die OspfNeighborParser-Records)
     * @param array $routerIdToHost   { ospfRouterId => hostid } aller Melder
     * @param array $ipToHost         { interface-IP => hostid } aller Hosts
     * @param array $existingPairs    { "a|b" => true } schon gedeckte Paare
     * @param array $visibleHosts     { hostid => true } Rechte-/Scope-Gate
     * @return array{edges: array, inferred: int, unresolved: int, far_peers: array}
     *         far_peers: [ {reporter: hostid, rtr_id, ip}, … ] — ferne Peers
     *         ohne ueberwachten Host, die der Client als Geister zeichnet.
     */
    public static function build(array $neighborsByHost, array $routerIdToHost,
            array $ipToHost, array $existingPairs, array $visibleHosts): array
    {
        $pairs      = [];   // "lo|hi" => ['lo'=>, 'hi'=>, 'reporters'=>[hostid=>true]]
        $unresolved = 0;
        $far        = [];   // ferne Peers: [ {reporter, rtr_id, ip}, … ]

        foreach ($neighborsByHost as $reporter => $neighbors) {
            $reporter = (string) $reporter;
            if (!isset($visibleHosts[$reporter])) {
                continue;
            }
            foreach ($neighbors as $nbr) {
                $target = self::resolve($nbr, $routerIdToHost, $ipToHost);
                if ($target === null || !isset($visibleHosts[$target]) || $target === $reporter) {
                    // Nicht auf einen sichtbaren, anderen Host aufloesbar.
                    // (Self-Match zaehlt nicht als offener Nachbar.)
                    if ($target === null || !isset($visibleHosts[$target])) {
                        $unresolved++;
                        // Ferner Peer: hat der Nachbar eine Identitaet (Router-ID
                        // ODER IP), merken wir ihn als Geister-Fernende. Ohne
                        // beides bleibt es bei der reinen Zaehlung — ein Geist
                        // ohne stabile ID fiele bei jedem Abruf anders zusammen.
                        $frid = (string) ($nbr['nbr_rtr_id'] ?? '');
                        $fip  = (string) ($nbr['nbr_ip'] ?? '');
                        if ($fip === '0.0.0.0') {
                            $fip = '';      // addressloses Unnumbered-OSPF, keine IP
                        }
                        if ($frid !== '' || $fip !== '') {
                            $far[] = ['reporter' => $reporter, 'rtr_id' => $frid, 'ip' => $fip];
                        }
                    }
                    continue;
                }
                $key = FdbAdjacency::pair($reporter, $target);
                if (isset($existingPairs[$key])) {
                    continue;                       // schon physisch gedeckt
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
        foreach ($pairs as $key => $p) {
            $lo     = $p['lo'];
            $hi     = $p['hi'];
            $mutual = count($p['reporters']) >= 2;
            // Einseitig: der einzige Melder ist der Beobachter (kann hi sein).
            $reporter = $mutual ? $lo : (string) array_key_first($p['reporters']);
            $edges[] = [
                'id'         => 'ospf_' . $lo . '_' . $hi,
                'from'       => $lo,
                'to'         => $hi,
                'src'        => ['ospf'],
                'ports'      => [],                 // OSPF kennt keine Ports
                'reporters'  => $mutual ? [$lo => true, $hi => true] : [$reporter => true],
                'reporter'   => $reporter,
                'confirmed'  => $mutual,
                '_type'      => 'ospf',
                'confidence' => $mutual ? 'ospf-mutual' : 'ospf-one-sided',
            ];
        }

        return ['edges' => $edges, 'inferred' => count($edges),
                'unresolved' => $unresolved, 'far_peers' => $far];
    }

    /**
     * Nachbar-Record -> hostid oder null. Router-ID zuerst (stabil), dann IP.
     */
    private static function resolve(array $nbr, array $routerIdToHost, array $ipToHost): ?string
    {
        $rid = (string) ($nbr['nbr_rtr_id'] ?? '');
        if ($rid !== '' && isset($routerIdToHost[$rid])) {
            return (string) $routerIdToHost[$rid];
        }
        $ip = (string) ($nbr['nbr_ip'] ?? '');
        // 0.0.0.0 ist addressloses Unnumbered-OSPF, keine echte Nachbar-IP: nie
        // als Ziel aufloesen (ein Host mit kaputter 0.0.0.0-Interface-IP wuerde
        // sonst jeden Unnumbered-Nachbarn an sich ziehen). Der Parser liefert
        // hier bereits '', der Riegel haelt die Invariante auch fuer fremde Quellen.
        if ($ip !== '' && $ip !== '0.0.0.0' && isset($ipToHost[$ip])) {
            return (string) $ipToHost[$ip];
        }
        return null;
    }
}
