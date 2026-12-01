<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * StpRootResolver
 *
 * Bestimmt, ob ein Switch die ROOT-BRIDGE des Spanning-Tree ist, und — wenn
 * nicht — WELCHE Bridge die Wurzel ist und wie weit weg sie liegt. Die Karte
 * zeigt die physische Nachbarschaft; wo der Baum seine Wurzel hat, steht
 * nirgends darin. Genau das ist aber die erste Frage bei jeder STP-Auslegung:
 * liegt die Wurzel auf dem Core, wo sie hingehoert, oder hat ein Zugangs-Switch
 * mit niedrigerer Prioritaet sie an sich gezogen (der klassische Fehler nach
 * dem Einstecken eines alten Switch mit Prioritaet 0).
 *
 * Datenquelle (BRIDGE-MIB, RFC 4188), alles aus dem nt.stp.walk-Item, hier
 * ueber kleine abhaengige Items gereicht, damit der Graph nicht den ganzen
 * Walk ziehen muss:
 *   dot1dStpDesignatedRoot  .17.2.5.0  8 Byte Bridge-ID der Wurzel
 *                           (2 Byte Prioritaet + 6 Byte MAC).
 *   dot1dBaseBridgeAddress  .17.1.1.0  6 Byte eigene Bridge-MAC.
 *   dot1dStpRootCost        .17.2.6.0  Pfadkosten zur Wurzel (0 auf der Wurzel).
 *
 * Die eigene Bridge IST die Wurzel, wenn die MAC der designierten Wurzel die
 * eigene ist — dann ist dot1dStpRootCost auch 0. Die Prioritaet steht in den
 * ersten zwei Byte der Bridge-ID; wir geben sie mit aus, weil "Prioritaet
 * 32768" die uebliche Diagnose ist (wer hat die Wurzel, und mit welcher Zahl).
 *
 * Rein und testbar, kein API-Call. ES IST NUR DER CIST/IST-ZUSTAND: an einem
 * MSTP-/PVST-Switch meldet die schlichte BRIDGE-MIB die Wurzel der gemeinsamen
 * Instanz (CIST) bzw. von VLAN 1, nicht die je MSTI/VLAN. Das steht so auch in
 * der Template-Beschreibung — die Wurzel je Instanz ist ein eigener Schritt.
 */
final class StpRootResolver {

    /**
     * @param string   $rootHex  dot1dStpDesignatedRoot (8 Byte als Walk-Hex), roh
     * @param string   $selfHex  dot1dBaseBridgeAddress (6 Byte als Walk-Hex), roh
     * @param int|null $cost     dot1dStpRootCost, oder null wenn nicht gemeldet
     *
     * @return array{is_root:bool, root_mac:?string, root_priority:?int, cost:?int}|null
     *         null, wenn weder Wurzel-ID noch eigene MAC lesbar sind (nichts
     *         auszusagen — ehrlich, statt eine Wurzel zu erfinden).
     */
    public static function rootInfo(string $rootHex, string $selfHex, ?int $cost): ?array {
        $root = self::hexBytes($rootHex);     // erwartet 8 Byte: Prio(2) + MAC(6)
        $self = self::hexBytes($selfHex);     // erwartet 6 Byte MAC

        $rootMac = count($root) >= 6 ? implode('', array_slice($root, -6)) : '';
        $selfMac = count($self) >= 6 ? implode('', array_slice($self, -6)) : '';

        // Ohne die Wurzel-MAC gibt es nichts zu sagen. Die eigene MAC darf
        // fehlen (dann kein is_root-Urteil, aber Wurzel + Kosten bleiben
        // nutzbar — man sieht wenigstens, WO die Wurzel liegt).
        if ($rootMac === '') {
            return null;
        }

        // Prioritaet: die ersten zwei Byte der 8-Byte-Bridge-ID. Nur wenn die
        // ID wirklich 8 (oder mehr) Byte lang ist — eine nackte 6-Byte-MAC
        // traegt keine Prioritaet.
        $priority = null;
        if (count($root) >= 8) {
            $priority = (hexdec($root[0]) << 8) | hexdec($root[1]);
        }

        // is_root nur mit beiden MACs entscheidbar. Fehlt die eigene, bleibt
        // es bei false (nicht nachweisbar die Wurzel), aber root_mac/cost
        // stehen trotzdem.
        $isRoot = $selfMac !== '' && $rootMac === $selfMac;

        return [
            'is_root'       => $isRoot,
            'root_mac'      => self::formatMac($rootMac),
            'root_priority' => $priority,
            // Auf der Wurzel sind die Pfadkosten 0; das ist kein fehlender
            // Wert, sondern die Aussage selbst.
            'cost'          => $cost,
        ];
    }

    /**
     * Hex-Bytepaare aus einem Zabbix-walk-Wert. Ein fuehrendes Typ-Label
     * ("Hex-STRING: ", "STRING: ") faellt weg, dann zaehlen die Bytepaare,
     * egal ob durch Leerzeichen oder Doppelpunkt getrennt. Spiegelbild der
     * gleichnamigen Routine in StpLoopResolver — bewusst dupliziert, damit die
     * beiden Resolver nichts voneinander wissen muessen (dieselbe Ueberlegung
     * wie bei den getrennten Parsern im Modul).
     *
     * @return array<int,string>  Byte als zweistelliges Kleinbuchstaben-Hex
     */
    private static function hexBytes(string $s): array {
        $s = preg_replace('/^\s*[A-Za-z0-9-]+:\s*/', '', trim($s));
        preg_match_all('/[0-9A-Fa-f]{2}/', (string) $s, $mm);
        return array_map('strtolower', $mm[0]);
    }

    /** 12-stelliges Hex zu aa:bb:cc:dd:ee:ff. */
    private static function formatMac(string $hex12): string {
        return implode(':', str_split($hex12, 2));
    }
}
