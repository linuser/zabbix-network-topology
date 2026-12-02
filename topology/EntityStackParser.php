<?php declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * EntityStackParser — aus einem ENTITY-MIB-Walk ablesen, ob ein Host ein
 * Switch-STACK ist (mehrere physische Einheiten unter einer Management-IP /
 * LLDP-Chassis-ID), wie viele Member er hat und ob einer ausgefallen ist.
 *
 * WARUM DAS GEHT, OHNE HERSTELLERTRICK
 * -----------------------------------
 * Ein Stack (Cisco StackWise/StackWise-Virtual/VSS, Juniper Virtual Chassis,
 * Aruba VSF, Dell …) tritt im Netz als EIN Knoten auf — eine Mgmt-IP, eine
 * Chassis-ID —, also zeichnet die Karte ihn schon heute richtig als einen
 * Knoten. Was fehlt, ist die Zahl DAHINTER. Die steht standardisiert in der
 * ENTITY-MIB (RFC 6933): jede physische Einheit ist eine Zeile in
 * `entPhysicalTable`, und `entPhysicalClass` (…47.1.1.1.1.5) sagt, was sie ist.
 * Ein Stack meldet je Member eine Einheit der Klasse `chassis(3)`; ein einzelner
 * Switch genau eine. **>= 2 Chassis-Einträge = Stack mit so vielen Membern** —
 * ein modulares Chassis (eine Einheit, viele `module(9)`/`port(10)`) löst das
 * NICHT aus, weil es nur ein `chassis(3)` trägt.
 *
 * Der Member-ZUSTAND kommt opportunistisch aus der ENTITY-STATE-MIB (RFC 4268):
 * `entStateOper` (…131.1.1.1.2), gleicher Index wie die Physical-Tabelle,
 * `disabled(2)` = ausgefallenes/abgeschaltetes Member. Liefert das Gerät diese
 * Spalte nicht mit, bleibt `failed = null` (unbekannt, nicht „alle gesund") —
 * dieselbe ehrliche Linie wie beim Geist (severity 0 heißt „nichts bekannt").
 *
 * Bewusst NICHT dabei: WELCHES Member der Master ist. Die Rolle steht nicht in
 * einem Standard-OID, sondern je Hersteller in einer eigenen MIB
 * (CISCO-STACKWISE-MIB `cswSwitchRole` u. a.) — das wäre genau der
 * Herstellertrick, den dieser Weg vermeidet, und gehört erst gebaut, wenn es auf
 * echter Hardware gemessen ist.
 *
 * Reine Logik ohne Zabbix-Abhängigkeit, darum in topology/ und direkt testbar
 * (tests/EntityStackParserTest.php).
 */
final class EntityStackParser {

    /** entPhysicalClass-Spalte (…47.1.1.1.1.5.<entPhysicalIndex>). */
    private const OID_CLASS = '1.3.6.1.2.1.47.1.1.1.1.5.';

    /** entStateOper-Spalte (…131.1.1.1.2.<entPhysicalIndex>). */
    private const OID_OPER  = '1.3.6.1.2.1.131.1.1.1.2.';

    /** entPhysicalClass: chassis. */
    private const CLASS_CHASSIS = 3;

    /** entStateOper: disabled (Member down). */
    private const OPER_DISABLED = 2;

    /**
     * @return array{members:int,failed:int|null}|null  null, wenn KEIN Stack
     *         (weniger als zwei Chassis-Einträge). `failed` ist null, wenn das
     *         Gerät keine entStateOper-Spalte mitliefert.
     */
    public static function parse(string $walk): ?array {
        $class = [];   // entPhysicalIndex => entPhysicalClass (int)
        $oper  = [];   // entPhysicalIndex => entStateOper (int)

        foreach (preg_split('/\r?\n/', $walk) as $line) {
            $line = trim((string) $line);
            if ($line === '') {
                continue;
            }
            $eq = strpos($line, ' = ');
            if ($eq === false) {
                continue;
            }
            $oid = ltrim(substr($line, 0, $eq), '.');
            $rhs = substr($line, $eq + 3);
            // "TYP: Wert" (INTEGER: 3) oder nackter Wert — wie in den anderen
            // Walk-Parsern. Danach die Zahl herausziehen: manche Agenten melden
            // den Enum als "chassis(3)", andere nackt als "3".
            if (preg_match('/^[A-Za-z0-9-]+:[ ]?(.*)$/', $rhs, $m)) {
                $rhs = $m[1];
            }
            $val = self::intVal($rhs);

            if (strncmp($oid, self::OID_CLASS, strlen(self::OID_CLASS)) === 0) {
                $idx = substr($oid, strlen(self::OID_CLASS));
                if ($idx !== '') {
                    $class[$idx] = $val;
                }
            }
            elseif (strncmp($oid, self::OID_OPER, strlen(self::OID_OPER)) === 0) {
                $idx = substr($oid, strlen(self::OID_OPER));
                if ($idx !== '') {
                    $oper[$idx] = $val;
                }
            }
        }

        // Member = physische Einheiten der Klasse chassis(3).
        $chassis = array_keys(array_filter($class,
            static fn($c) => $c === self::CLASS_CHASSIS));
        $members = count($chassis);
        if ($members < 2) {
            return null;   // kein Stack — ein einzelner Switch oder nichts
        }

        // Zustand nur, wenn das Gerät die entStateOper-Spalte überhaupt liefert;
        // sonst ehrlich unbekannt (null) statt falsch beruhigend "0 ausgefallen".
        $failed = null;
        if ($oper !== []) {
            $failed = 0;
            foreach ($chassis as $idx) {
                if (($oper[$idx] ?? null) === self::OPER_DISABLED) {
                    $failed++;
                }
            }
        }

        return ['members' => $members, 'failed' => $failed];
    }

    /** Die Enum-Zahl aus einem Walk-Wert: "chassis(3)" -> 3, "3" -> 3, sonst 0. */
    private static function intVal(string $raw): int {
        $raw = trim($raw, " \t\"");
        if (preg_match('/\((\d+)\)/', $raw, $m)) {   // "chassis(3)"
            return (int) $m[1];
        }
        if (preg_match('/^\d+/', $raw, $m)) {        // "3" / "3 units"
            return (int) $m[0];
        }
        return 0;
    }
}
