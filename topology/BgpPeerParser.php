<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * BgpPeerParser
 *
 * Layer-3-Nachbarschaft aus BGP — der zweite L3-Schnitt neben OSPF (ROADMAP
 * §71). Wo OSPF das Innere einer Routing-Domaene zeichnet, zeichnet BGP ihre
 * RAENDER: iBGP zwischen den eigenen Routern, vor allem aber eBGP zu fremden
 * autonomen Systemen — der Uplink zum Provider, die Peering-Verbindung. Genau
 * dort, wo das eigene Monitoring aufhoert und trotzdem eine Nachbarschaft
 * besteht, die ein Betreiber sehen will.
 *
 * Quelle sind SNMP-Walks der BGP4-MIB (RFC 1657), die Zabbix (ggf. ueber den
 * Proxy) schon gesammelt hat — das Modul macht selbst kein SNMP:
 *   bgpPeerState       1.3.6.1.2.1.15.3.1.2   Index = Peer-IP (4 Oktette),
 *                                             Wert = Zustand (1..6)
 *   bgpPeerRemoteAs    1.3.6.1.2.1.15.3.1.9   gleicher Index, Wert = AS des Peers
 *   bgpPeerIdentifier  1.3.6.1.2.1.15.3.1.1   gleicher Index, Wert = Router-ID
 *                                             des Peers (IpAddress, als Quad)
 *   bgpIdentifier      1.3.6.1.2.1.15.4.0     eigener BGP-Router-ID (Skalar)
 *
 * WICHTIG: der Index der bgpPeerTable IST die Peer-IP (vier Oktette) — anders
 * als bei OSPF, wo noch ein AddressLessIndex dranhaengt (fuenf Zahlen). Hier
 * also die LETZTEN VIER Oktette des OID.
 *
 * Nur ETABLIERTE Sessions zaehlen: Zustand `established` (6). Alles darunter
 * (idle, connect, active, opensent, openconfirm) ist eine Session im Aufbau
 * oder gestoert — keine bestehende Nachbarschaft. Die teure Fehlerart ist die
 * falsche Kante, deshalb konservativ wie OSPF (dort `full`).
 *
 * Rein und testbar: kein SNMP, keine DB, nur Textzerlegung. Die Walk-Zerlegung
 * kommt aus FdbParser (lines/lastN), damit es EINE Quelle dafuer gibt (wie
 * OspfNeighborParser und ArpParser).
 */
final class BgpPeerParser
{
    /** BGP4-MIB bgpPeerState: Session steht (established). */
    private const PEER_STATE_ESTABLISHED = 6;

    /**
     * @param string $hostid        Zabbix-hostid des meldenden Routers
     * @param string $peerStateWalk Walk von bgpPeerState (1.3.6.1.2.1.15.3.1.2)
     * @param string $peerAsWalk    Walk von bgpPeerRemoteAs (…15.3.1.9), optional
     * @param string $peerRtrIdWalk Walk von bgpPeerIdentifier (…15.3.1.1), optional
     * @param string $ownRouterId   bgpIdentifier des Melders (Quad), optional
     * @return array<int, array{hostid:string, nbr_ip:string, nbr_rtr_id:string,
     *                           remote_as:string, state:int, local_rtr_id:string}>
     *         Ein Eintrag je ETABLIERTEM Peer.
     */
    public static function parse(string $hostid, string $peerStateWalk,
            string $peerAsWalk = '', string $peerRtrIdWalk = '',
            string $ownRouterId = ''): array
    {
        // Index (Peer-IP, 4 Oktette) -> AS des Peers.
        $asByIp = [];
        foreach (FdbParser::lines($peerAsWalk) as [$oid, $val]) {
            $idx = FdbParser::lastN($oid, 4);
            if ($idx !== null && $val !== '' && ctype_digit($val)) {
                $asByIp[implode('.', $idx)] = $val;
            }
        }

        // Index (Peer-IP) -> Router-ID des Peers.
        $ridByIp = [];
        foreach (FdbParser::lines($peerRtrIdWalk) as [$oid, $val]) {
            $idx = FdbParser::lastN($oid, 4);
            if ($idx !== null && $val !== '') {
                $ridByIp[implode('.', $idx)] = $val;
            }
        }

        $out  = [];
        $seen = [];
        foreach (FdbParser::lines($peerStateWalk) as [$oid, $val]) {
            if (!is_numeric($val)) {
                continue;
            }
            $idx = FdbParser::lastN($oid, 4);
            if ($idx === null) {
                continue;
            }
            if ((int) $val !== self::PEER_STATE_ESTABLISHED) {
                continue;                       // nur etablierte Sessions
            }
            $ip = self::ipFromOctets($idx);
            if ($ip === null) {
                continue;
            }
            if (isset($seen[$ip])) {
                continue;                       // Doppel-Index raus
            }
            $seen[$ip] = true;
            $out[] = [
                'hostid'       => $hostid,
                'nbr_ip'       => $ip,
                'nbr_rtr_id'   => $ridByIp[$ip] ?? '',
                'remote_as'    => $asByIp[$ip]  ?? '',
                'state'        => self::PEER_STATE_ESTABLISHED,
                'local_rtr_id' => $ownRouterId,
            ];
        }

        return $out;
    }

    /** Vier OID-Index-Oktette -> gepunktete IPv4, mit Bereichspruefung. */
    private static function ipFromOctets(array $octs): ?string
    {
        if (count($octs) !== 4) {
            return null;
        }
        foreach ($octs as $o) {
            if ($o < 0 || $o > 255) {
                return null;
            }
        }
        return implode('.', $octs);
    }
}
