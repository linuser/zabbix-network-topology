<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * VpnStatus — die reine up/down/unknown-Logik der VPN-Overlay-Kanten
 * (nt:vpn=<Peer>/<status-item-key>). Kein SNMP, kein API-Call, testbar.
 *
 * WOZU getrennt
 * -------------
 * Zwei Regeln entscheiden die Farbe eines Tunnels, und beide sind genau die
 * Art Logik, die ein Diff nicht verrät, wenn sie kippt:
 *
 *  - FALTUNG (fold): ein Tunnel hat ZWEI Enden, jedes kann einen Status-Key
 *    tragen. Die Präzedenz down > up > unknown macht eine halb offene Leitung
 *    rot (ein Ende meldet down → Problem), ist assoziativ und
 *    reihenfolgeunabhängig. Dreht jemand sie zu up > down um, zeigt ein halber
 *    Ausfall still grün — deshalb steht sie hier mit Gegenprobe im Test.
 *
 *  - ABBILDUNG (map): der letzte Item-Wert gegen die Up-Menge. „up heißt Wert
 *    in {$NT.VPN.UP}" — nie behaupten, was man nicht weiß: ohne Wert bleibt es
 *    unknown (die Kante färbt dann nicht), dieselbe Linie wie quality.js. Der
 *    Vergleich ist numerisch-tolerant, damit ein Float-Item (lastvalue
 *    „1.0000") gegen die Menge ["1"] nicht fälschlich down wird.
 *
 * Aufgerufen aus NetworkTopologyData::vpnEdges()/vpnStatusByHostKey().
 */
final class VpnStatus {

    /**
     * Zwei VPN-Status falten. Präzedenz down > up > unknown, assoziativ und
     * reihenfolgeunabhängig; '' (keine Lesung) trägt nichts bei.
     */
    public static function fold(string $cur, string $add): string {
        if ($cur === 'down' || $add === 'down') return 'down';
        if ($cur === 'up'   || $add === 'up')   return 'up';
        return 'unknown';
    }

    /**
     * Letzten Item-Wert auf up/down/unknown abbilden.
     *
     *  - null / '' (kein Item, nie Daten) → 'unknown' (Kante färbt nicht)
     *  - Wert in der Up-Menge               → 'up'
     *  - Wert vorhanden, nicht in der Menge  → 'down'
     *
     * Vergleich tolerant: exakt als Zeichenkette ODER, wenn beide Seiten
     * numerisch sind, als Zahl (so matcht „1.0000" die Menge ["1"]).
     *
     * Leere Up-Menge → 'unknown' (kein Kriterium → nicht entscheidbar → nicht
     * faerben), NICHT 'down': upSet() liefert nie [], aber map() ist oeffentlich,
     * und ein direkter Aufruf mit [] soll degradieren, nicht alles rot faerben.
     *
     * @param ?string $lastvalue  letzter Wert des Status-Items (null = kein Wert)
     * @param array   $upset      Werte, die „up" bedeuten (z.B. ['1'])
     */
    public static function map(?string $lastvalue, array $upset): string {
        if ($lastvalue === null) return 'unknown';
        $val = trim($lastvalue);
        if ($val === '') return 'unknown';
        if (!$upset) return 'unknown';
        foreach ($upset as $u) {
            $u = trim((string) $u);
            if ($u === '') continue;
            if ($val === $u) return 'up';
            if (is_numeric($val) && is_numeric($u) && (float) $val === (float) $u) {
                return 'up';
            }
        }
        return 'down';
    }

    /**
     * Die Up-Menge aus einem rohen Makrowert bauen: kommagetrennt, getrimmt,
     * leere Teile raus. Leerer/fehlender Wert → Default ['1'] (deckt Agent
     * net.if.status 1/0 UND SNMP ifOperStatus 1/2 zugleich — beide up=1).
     */
    public static function upSet(string $macroValue): array {
        $raw = trim($macroValue);
        if ($raw === '') return ['1'];
        $set = array_values(array_filter(array_map('trim', explode(',', $raw)),
            static fn ($s) => $s !== ''));
        return $set ?: ['1'];
    }
}
