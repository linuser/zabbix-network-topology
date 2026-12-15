<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * OspfNeighborParser
 *
 * Layer-3-Nachbarschaft aus OSPF, dort wo Layer 2 (LLDP/CDP) nichts mehr sieht:
 * ueber Firewalls, VPN-Tunnel und zwischen Standorten. ROADMAP "Nachbarschaft
 * jenseits LLDP/CDP" (§71) — erstes Protokoll, bewusst OSPF zuerst: eine
 * OSPF-Nachbarschaft ist eine GEMESSENE Adjazenz (nicht geschaetzt wie FDB),
 * und die Nachbarn sind fast immer selbst ueberwachte Router.
 *
 * Quelle sind zwei SNMP-Walks der OSPF-MIB (RFC 1850), die Zabbix (ggf. ueber
 * den Proxy) schon gesammelt hat — das Modul macht selbst kein SNMP:
 *   ospfNbrState  1.3.6.1.2.1.14.10.1.6   Index = NbrIP(4) + AddressLessIdx(1),
 *                                         Wert = Zustand (1..8)
 *   ospfNbrRtrId  1.3.6.1.2.1.14.10.1.3   gleicher Index, Wert = Router-ID des
 *                                         Nachbarn (IpAddress, als Quad)
 *   ospfRouterId  1.3.6.1.2.1.14.1.1.0    eigener Router-ID (Skalar), optional
 *
 * Nur ADJAZENTE Nachbarn zaehlen, und das heisst hier Zustand `full` (8). Auf
 * einem Broadcast-Segment bilden zwei DROTHER untereinander nur `twoWay` (4) —
 * sie sind adjazent zum DR, nicht zueinander. `full` liefert daher den Stern
 * ueber den DR, also genau das richtige Bild; twoWay wuerde falsche
 * Direktkanten zwischen DROTHERn zeichnen. Punkt-zu-Punkt-Links sind immer
 * `full`. Die teure Fehlerart ist die falsche Kante — deshalb konservativ.
 *
 * Rein und testbar: kein SNMP, keine DB, nur Textzerlegung. Die Walk-Zerlegung
 * kommt aus FdbParser (lines/lastN), damit es EINE Quelle dafuer gibt (wie
 * ArpParser es auch haelt).
 */
final class OspfNeighborParser
{
    /** OSPF-MIB ospfNbrState: Nachbar ist voll adjazent. */
    private const NBR_STATE_FULL = 8;

    /**
     * @param string $hostid        Zabbix-hostid des meldenden Routers
     * @param string $nbrStateWalk  Walk von ospfNbrState (1.3.6.1.2.1.14.10.1.6)
     * @param string $nbrRtrIdWalk  Walk von ospfNbrRtrId (…14.10.1.3), optional
     * @param string $ownRouterId   ospfRouterId des Melders (Quad), optional
     * @return array<int, array{hostid:string, nbr_ip:string, nbr_rtr_id:string,
     *                           state:int, local_rtr_id:string}>
     *         Ein Eintrag je VOLL adjazentem Nachbarn.
     */
    public static function parse(string $hostid, string $nbrStateWalk,
            string $nbrRtrIdWalk = '', string $ownRouterId = ''): array
    {
        // Index (NbrIP + AddressLessIdx, 5 Zahlen) -> Router-ID des Nachbarn.
        $rtridByIndex = [];
        foreach (FdbParser::lines($nbrRtrIdWalk) as [$oid, $val]) {
            $idx = FdbParser::lastN($oid, 5);
            if ($idx !== null && $val !== '') {
                $rtridByIndex[implode('.', $idx)] = $val;
            }
        }

        $out = [];
        $seen = [];
        foreach (FdbParser::lines($nbrStateWalk) as [$oid, $val]) {
            if (!is_numeric($val)) {
                continue;
            }
            $idx = FdbParser::lastN($oid, 5);
            if ($idx === null) {
                continue;
            }
            if ((int) $val !== self::NBR_STATE_FULL) {
                continue;                       // nur voll adjazente Nachbarn
            }
            $ip = self::ipFromOctets(array_slice($idx, 0, 4));
            if ($ip === null) {
                continue;
            }
            // Unnumbered-OSPF: ueber ein addressloses Interface (PtP, Tunnel) ist
            // ospfNbrIpAddr 0.0.0.0 und der AddressLessIndex (Oktett 5) traegt den
            // ifIndex. 0.0.0.0 ist KEINE Adresse: als nbr_ip weitergereicht fiele
            // sie downstream bei JEDEM solchen Nachbarn auf denselben Geist
            // ospfghost_0.0.0.0 zusammen (mehrere Tunnel -> ein Geist) und koennte
            // einen Host mit kaputter 0.0.0.0-Interface-IP falsch als Ziel matchen.
            // Also als addresslos ('') fuehren — die Identitaet traegt dann die
            // Router-ID (ospfNbrRtrId, gleicher Index); fehlt die auch, bleibt es
            // ehrlich bei der blossen Zaehlung (unresolved), kein falscher Geist.
            // Die Nachbarn bleiben trotzdem auseinander: $seen deduped ueber den
            // VOLLEN 5-Oktett-Index inklusive AddressLessIndex, nicht ueber die IP.
            if ($ip === '0.0.0.0') {
                $ip = '';
            }
            $key = implode('.', $idx);
            if (isset($seen[$key])) {
                continue;                       // Doppel-Index raus
            }
            $seen[$key] = true;
            $out[] = [
                'hostid'       => $hostid,
                'nbr_ip'       => $ip,
                'nbr_rtr_id'   => $rtridByIndex[$key] ?? '',
                'state'        => self::NBR_STATE_FULL,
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
