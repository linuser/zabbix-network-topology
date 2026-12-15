<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * BgpEdgeBuilder
 *
 * Zweiter L3-Schnitt (ROADMAP §71, BGP): aus den BgpPeerParser-Records
 * typisierte Kanten `src:['bgp']`. BGP zeichnet die RAENDER der eigenen
 * Routing-Welt — iBGP zwischen eigenen Routern, eBGP zum Provider/Peering.
 *
 * Aufloesung Peer -> Host, zweistufig (wie OSPF/LLDP: stabile Kennung zuerst,
 * nicht die Mess-IP):
 *   1. PRIMAER: Router-ID des Peers (bgpPeerIdentifier) -> Host, dessen eigener
 *      bgpIdentifier passt.
 *   2. FALLBACK: Peer-IP -> Host ueber dessen Interface-IPs.
 *   3. Sonst: Ghost-Fernende. Ein BGP-Peer, der auf keinen ueberwachten Host
 *      zeigt — bei eBGP der Normalfall (das fremde AS gehoert niemandem, den
 *      wir ueberwachen) — wird als ferner Peer gemerkt (`far_peers`) und vom
 *      Client als Geisterknoten severity 0 gezeichnet, beschriftet mit seiner
 *      AS-Nummer. Das ist bei BGP die wichtigste Angabe: „da haengt AS64501"
 *      sagt einem Betreiber mehr als eine IP. Nur mit Identitaet (AS, Router-ID
 *      ODER IP); ohne alles bleibt es bei der reinen Zaehlung.
 *
 * Dedup wie OSPF/LldpEdgeBuilder: ein ungeordnetes Paar = EINE Kante. Melden
 * beide Enden einander (iBGP-Vollmaschen), ist sie beidseitig bestaetigt
 * (bgp-mutual), sonst einseitig (bgp-one-sided). Paare, die LLDP/CDP/FDB/OSPF
 * schon decken ($existingPairs), werden uebersprungen — eine zweite Kante
 * daneben waere Doppelzeichnung.
 *
 * Rein und testbar: kein SNMP, keine DB.
 */
final class BgpEdgeBuilder
{
    /**
     * @param array $peersByHost     { hostid => [ {nbr_ip, nbr_rtr_id, remote_as, …}, … ] }
     * @param array $routerIdToHost  { bgpRouterId => hostid } aller Melder
     * @param array $ipToHost        { interface-IP => hostid } aller Hosts
     * @param array $existingPairs   { "a|b" => true } schon gedeckte Paare
     * @param array $visibleHosts    { hostid => true } Rechte-/Scope-Gate
     * @return array{edges: array, inferred: int, unresolved: int, far_peers: array}
     *         far_peers: [ {reporter, rtr_id, ip, remote_as}, … ] — ferne Peers
     *         ohne ueberwachten Host, die der Client als Geister zeichnet.
     */
    public static function build(array $peersByHost, array $routerIdToHost,
            array $ipToHost, array $existingPairs, array $visibleHosts): array
    {
        $pairs      = [];
        $unresolved = 0;
        $far        = [];   // ferne Peers: [ {reporter, rtr_id, ip, remote_as}, … ]

        foreach ($peersByHost as $reporter => $peers) {
            $reporter = (string) $reporter;
            if (!isset($visibleHosts[$reporter])) {
                continue;
            }
            foreach ($peers as $peer) {
                $target = self::resolve($peer, $routerIdToHost, $ipToHost);
                if ($target === null || !isset($visibleHosts[$target]) || $target === $reporter) {
                    // Nicht auf einen sichtbaren, anderen Host aufloesbar.
                    // (Self-Match zaehlt nicht als offener Peer.)
                    if ($target === null || !isset($visibleHosts[$target])) {
                        $unresolved++;
                        // Ferner Peer: hat er eine Identitaet (AS, Router-ID
                        // ODER IP), merken wir ihn als Geister-Fernende. Ohne
                        // alles bleibt es bei der reinen Zaehlung.
                        $frid = (string) ($peer['nbr_rtr_id'] ?? '');
                        $fip  = (string) ($peer['nbr_ip'] ?? '');
                        $fas  = (string) ($peer['remote_as'] ?? '');
                        if ($frid !== '' || $fip !== '' || $fas !== '') {
                            $far[] = ['reporter' => $reporter, 'rtr_id' => $frid,
                                      'ip' => $fip, 'remote_as' => $fas];
                        }
                    }
                    continue;
                }
                $key = FdbAdjacency::pair($reporter, $target);
                if (isset($existingPairs[$key])) {
                    continue;                       // schon gedeckt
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
            $lo       = $p['lo'];
            $hi       = $p['hi'];
            $mutual   = count($p['reporters']) >= 2;
            $reporter = $mutual ? $lo : (string) array_key_first($p['reporters']);
            $edges[] = [
                'id'         => 'bgp_' . $lo . '_' . $hi,
                'from'       => $lo,
                'to'         => $hi,
                'src'        => ['bgp'],
                'ports'      => [],                 // BGP kennt keine Ports
                'reporters'  => $mutual ? [$lo => true, $hi => true] : [$reporter => true],
                'reporter'   => $reporter,
                'confirmed'  => $mutual,
                '_type'      => 'bgp',
                'confidence' => $mutual ? 'bgp-mutual' : 'bgp-one-sided',
            ];
        }

        return ['edges' => $edges, 'inferred' => count($edges),
                'unresolved' => $unresolved, 'far_peers' => $far];
    }

    /**
     * Peer-Record -> hostid oder null. Router-ID zuerst (stabil), dann IP.
     */
    private static function resolve(array $peer, array $routerIdToHost, array $ipToHost): ?string
    {
        $rid = (string) ($peer['nbr_rtr_id'] ?? '');
        if ($rid !== '' && isset($routerIdToHost[$rid])) {
            return (string) $routerIdToHost[$rid];
        }
        $ip = (string) ($peer['nbr_ip'] ?? '');
        if ($ip !== '' && isset($ipToHost[$ip])) {
            return (string) $ipToHost[$ip];
        }
        return null;
    }
}
