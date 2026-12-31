<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * StructuralKpi
 *
 * Verdichtet die Analyse-Sichten der Karte zu ALARMIERBAREN Zahlen. Die
 * Sichten (Proxy-Blickwinkel, SPOF, …) sieht sonst nur ein Mensch, der die
 * Karte oeffnet; als Trapper-Metrik kann Zabbix selbst darauf triggern
 * ("ein Standort ist aus Sicht der Zentrale blind"). Der Sender
 * (tools/topo-change-sender.sh) liest den kpi-Block aus der Data-Action und
 * pusht ihn — wie health auch.
 *
 * Rein und testbar: nur Aggregation ueber die schon je Knoten gesetzten
 * Flags. Die DEFINITION "blind" lebt in NodeBuilder (proxy_online /
 * proxy_group_online), nicht hier — hier wird nur gezaehlt.
 */
final class StructuralKpi
{
    /**
     * Blinde Flecken (Proxy-Perspektive): Hosts, deren Mess-Richtung offline
     * ist, und wie viele verschiedene Richtungen (Proxys/Gruppen) das betrifft.
     *
     * proxy_online === false bedeutet: der Proxy, der diesen Host ueberwacht,
     * ist offline — die Zentrale sieht den Host nicht (lokal evtl. gesund).
     * null (unbekannt / direkt am Server) zaehlt NICHT als blind.
     *
     * Zusaetzlich zur Zahl liefert `blind_detail` je blinder Richtung ihren
     * Namen und die Zahl dahinter unsichtbarer Hosts (bestes zuerst). Der Sender
     * macht daraus den Alarmtext — sonst sagt der Alarm nur "N Richtungen blind",
     * aber kein Mensch sieht WELCHE, ohne die Karte zu oeffnen.
     *
     * @param array $nodes Knoten der Data-Action (jeder mit proxy_online /
     *                     proxy_group_online / proxy_name / proxy_group_name)
     * @return array{blind_hosts:int, blind_sites:int, blind_detail:array}
     */
    public static function blindSpots(array $nodes): array
    {
        $hosts = 0;
        $sites = [];   // key → ['site' => Anzeigename, 'hosts' => Zahl]
        foreach ($nodes as $n) {
            if (($n['proxy_online'] ?? null) === false) {
                $hosts++;
                $name = (string) ($n['proxy_name'] ?? '');
                if ($name !== '') {
                    $sites[$name]['site']   = $name;
                    $sites[$name]['hosts']  = ($sites[$name]['hosts'] ?? 0) + 1;
                }
            } elseif (($n['proxy_group_online'] ?? null) === false) {
                $hosts++;
                $name = (string) ($n['proxy_group_name'] ?? '');
                if ($name !== '') {
                    $key = 'grp:' . $name;
                    $sites[$key]['site']  = $key;
                    $sites[$key]['hosts'] = ($sites[$key]['hosts'] ?? 0) + 1;
                }
            }
        }

        // bestes zuerst: meiste blinde Hosts, bei Gleichstand Name — stabil, damit
        // der Alarmtext nicht zwischen Polls ohne Grund umsortiert.
        $detail = array_values($sites);
        usort($detail, static function (array $a, array $b): int {
            return ($b['hosts'] <=> $a['hosts']) ?: strcmp((string) $a['site'], (string) $b['site']);
        });

        return [
            'blind_hosts'  => $hosts,
            'blind_sites'  => count($sites),
            'blind_detail' => $detail,
        ];
    }
}
