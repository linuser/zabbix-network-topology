<?php declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * HwSensorParser — aus einem ENTITY-SENSOR-MIB-Walk die physische Gesundheit
 * eines Geräts ablesen: Temperatur, Spannung, Lüfter, Leistung — und ob ein
 * Sensor „kaputt" meldet (totes Netzteil, stehender Lüfter).
 *
 * WARUM DAS GEHT, OHNE HERSTELLERTRICK
 * -----------------------------------
 * Die ENTITY-SENSOR-MIB (RFC 3433) ist standardisiert: jeder Sensor ist eine
 * Zeile in `entPhySensorTable`, und drei Spalten reichen schon für ein ehrliches
 * Urteil —
 *   entPhySensorType     (…99.1.1.1.1) sagt, WAS gemessen wird (celsius(8),
 *                        voltsDC(4), rpm(10), watts(6) …),
 *   entPhySensorValue    (…99.1.1.1.4) der rohe Messwert,
 *   entPhySensorOperStatus (…99.1.1.1.5) das Selbsturteil des Geräts:
 *                        ok(1), unavailable(2), nonoperational(3).
 * `entPhySensorScale`/`-Precision` (…1.2/.3) skalieren den rohen Wert in seine
 * Einheit. Der Name kommt aus `entPhysicalDescr` (…47.1.1.1.1.2), gleicher
 * entPhysicalIndex wie die Sensor-Zeile.
 *
 * DER KERN IST operStatus, NICHT UNSERE SCHWELLE. `nonoperational(3)` heißt:
 * das Gerät selbst meldet diesen Sensor als defekt — cross-vendor, ohne dass wir
 * eine „gute" Spannung oder Drehzahl kennen müssten. Genau hier landet ein als
 * Sensor gemeldetes totes Netzteil oder ein stehender Lüfter. `unavailable(2)`
 * ist ehrlich **unknown** (Sensor bestückt, aber kein Wert) — nicht „gesund",
 * dieselbe Linie wie der Geist (severity 0 = „nichts bekannt").
 *
 * NUMERISCHE SCHWELLE NUR FÜR TEMPERATUR. °C ist geräteunabhängig sinnvoll,
 * darum bekommt die Temperatur zusätzlich Warn-/Crit-Grenzen
 * ({$NT.HW.TEMP.WARN/CRIT}, Default 60/75). Spannung/Lüfter/Leistung bekommen
 * KEINE eigene Zahlenschwelle — dort ist nur operStatus geräteunabhängig
 * vertrauenswürdig. Die Temperatur-Benotung ist bewusst ausgelagert
 * ({@see gradeTemperature}), weil sie Makros braucht; {@see parse} bleibt rein
 * aus dem Walk und ohne Makro, damit MetricExtractor es wie den Stack-Walk
 * ziehen kann.
 *
 * Bewusst NICHT dabei (erst mit echter Hardware je Hersteller): FRU-Status aus
 * CISCO-ENTITY-FRU-CONTROL-MIB (`cefcFRUPowerOperStatus`) oder HP CPQHLTH — ein
 * als FRU statt als Sensor gemeldetes Netzteil. Das ist der Herstellertrick, den
 * dieser Weg (wie EntityStackParser) vermeidet.
 *
 * Reine Logik ohne Zabbix-Abhängigkeit, darum in topology/ und direkt testbar
 * (tests/HwSensorParserTest.php).
 */
final class HwSensorParser {

    /** entPhySensorEntry-Spalten (…99.1.1.1.<col>.<entPhysicalIndex>). */
    private const OID_TYPE   = '1.3.6.1.2.1.99.1.1.1.1.';
    private const OID_SCALE  = '1.3.6.1.2.1.99.1.1.1.2.';
    private const OID_PREC   = '1.3.6.1.2.1.99.1.1.1.3.';
    private const OID_VALUE  = '1.3.6.1.2.1.99.1.1.1.4.';
    private const OID_OPER   = '1.3.6.1.2.1.99.1.1.1.5.';

    /** entPhysicalDescr (…47.1.1.1.1.2.<entPhysicalIndex>) — Sensorname. */
    private const OID_DESCR  = '1.3.6.1.2.1.47.1.1.1.1.2.';

    /** entPhySensorType (RFC 3433). */
    private const TYPE_CELSIUS = 8;

    /** entPhySensorOperStatus. */
    private const OPER_OK            = 1;
    private const OPER_UNAVAILABLE   = 2;
    private const OPER_NONOPERATIONAL = 3;

    /** Zustand je Sensor / Gerät: 0 ok, 1 warn, 2 crit, -1 unknown. */
    public const ST_OK      = 0;
    public const ST_WARN    = 1;
    public const ST_CRIT    = 2;
    public const ST_UNKNOWN = -1;

    /** Default-Temperaturschwellen (°C), überschreibbar per Makro. */
    public const TEMP_WARN_DEFAULT = 60.0;
    public const TEMP_CRIT_DEFAULT = 75.0;

    /** entPhySensorType => kurze Einheit (nur zur Anzeige). */
    private const UNIT = [
        3 => 'V', 4 => 'V', 5 => 'A', 6 => 'W', 7 => 'Hz',
        8 => '°C', 9 => '%', 10 => 'rpm', 11 => 'cmm',
    ];

    /** entPhySensorType => grobe Klasse (für Icon/Filter, nicht benotet). */
    private const KIND = [
        3 => 'volt', 4 => 'volt', 5 => 'current', 6 => 'power', 7 => 'freq',
        8 => 'temp', 9 => 'humidity', 10 => 'fan', 11 => 'airflow',
    ];

    /**
     * Walk → Gerätegesundheit, OHNE Temperatur-Schwelle (nur operStatus). Die
     * Temperatur-Benotung macht {@see gradeTemperature} mit den Host-Makros.
     *
     * @return array{state:int,sensors:array<int,array<string,mixed>>}|null
     *         null, wenn der Walk keinen einzigen Sensor enthält (kein Badge).
     *         sensors: je Sensor {index, name, kind, type, value|null, unit,
     *         oper, state}. state: ST_* (hier nur aus operStatus; Temp bleibt OK,
     *         bis gradeTemperature läuft).
     */
    public static function parse(string $walk): ?array {
        $type = $scale = $prec = $rawval = $oper = $descr = [];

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
            // "TYP: Wert" (INTEGER: 8, STRING: "PSU 1 temp") oder nackt — wie in
            // den anderen Walk-Parsern. Für Descr den String-Inhalt behalten.
            $strVal = $rhs;
            if (preg_match('/^[A-Za-z0-9-]+:[ ]?(.*)$/', $rhs, $m)) {
                $strVal = $m[1];
            }
            $strVal = trim($strVal, " \t\"");

            if (self::match($oid, self::OID_DESCR, $idx)) {
                $descr[$idx] = $strVal;
            }
            elseif (self::match($oid, self::OID_TYPE, $idx)) {
                $type[$idx] = self::intVal($strVal);
            }
            elseif (self::match($oid, self::OID_SCALE, $idx)) {
                $scale[$idx] = self::intVal($strVal);
            }
            elseif (self::match($oid, self::OID_PREC, $idx)) {
                $prec[$idx] = self::intVal($strVal);
            }
            elseif (self::match($oid, self::OID_VALUE, $idx)) {
                // Wert kann negativ sein (z. B. dBm) — nicht über intVal(), das
                // nur vorzeichenlose Enums zieht.
                $rawval[$idx] = (is_numeric($strVal)) ? (float) $strVal : null;
            }
            elseif (self::match($oid, self::OID_OPER, $idx)) {
                $oper[$idx] = self::intVal($strVal);
            }
        }

        // Ein Sensor existiert, sobald er einen Typ ODER einen operStatus hat.
        $indices = array_keys($type + $oper);
        if ($indices === []) {
            return null;
        }
        sort($indices, SORT_NATURAL);

        $sensors = [];
        $worst = self::ST_OK;
        foreach ($indices as $idx) {
            $t  = $type[$idx] ?? 0;
            $op = $oper[$idx] ?? null;
            $val = isset($rawval[$idx])
                ? self::scaled($rawval[$idx], $scale[$idx] ?? 9, $prec[$idx] ?? 0)
                : null;

            // Zustand allein aus operStatus: nonoperational = crit, unavailable
            // = unknown, sonst (ok / nicht gemeldet) = ok.
            $st = self::ST_OK;
            if ($op === self::OPER_NONOPERATIONAL) {
                $st = self::ST_CRIT;
            }
            elseif ($op === self::OPER_UNAVAILABLE) {
                $st = self::ST_UNKNOWN;
            }

            $sensors[] = [
                'index' => (string) $idx,
                'name'  => $descr[$idx] ?? ('sensor ' . $idx),
                'kind'  => self::KIND[$t] ?? 'other',
                'type'  => $t,
                'value' => $val,
                'unit'  => self::UNIT[$t] ?? '',
                'oper'  => $op,
                'state' => $st,
            ];
            $worst = self::worse($worst, $st);
        }

        return ['state' => $worst, 'sensors' => $sensors];
    }

    /**
     * Temperatur-Sensoren nach Warn-/Crit-Schwelle (°C) benoten und den
     * Gerätezustand neu bilden. Reine Funktion auf dem {@see parse}-Ergebnis;
     * null-Schwelle = diese Grenze aus. operStatus-Urteile bleiben erhalten (der
     * schlechtere Zustand gewinnt).
     *
     * @param array{state:int,sensors:array} $hw
     * @return array{state:int,sensors:array}
     */
    public static function gradeTemperature(array $hw, ?float $warn, ?float $crit): array {
        $worst = self::ST_OK;
        foreach ($hw['sensors'] as &$s) {
            if (($s['type'] ?? 0) === self::TYPE_CELSIUS && $s['value'] !== null) {
                $tempState = self::ST_OK;
                if ($crit !== null && $s['value'] >= $crit) {
                    $tempState = self::ST_CRIT;
                }
                elseif ($warn !== null && $s['value'] >= $warn) {
                    $tempState = self::ST_WARN;
                }
                // Der schlechtere von operStatus-Urteil und Temperatur gewinnt;
                // ST_UNKNOWN (-1) verliert gegen jede echte Note.
                $s['state'] = self::worse($s['state'], $tempState);
            }
            $worst = self::worse($worst, $s['state']);
        }
        unset($s);
        $hw['state'] = $worst;
        return $hw;
    }

    // ── Helfer ──────────────────────────────────────────────────────────────

    /** OID-Präfix testen und den Index (Rest) zurückgeben. */
    private static function match(string $oid, string $prefix, ?string &$idx): bool {
        if (strncmp($oid, $prefix, strlen($prefix)) === 0) {
            $rest = substr($oid, strlen($prefix));
            if ($rest !== '') { $idx = $rest; return true; }
        }
        return false;
    }

    /**
     * Rohwert in die Einheit skalieren. EntitySensorDataScale (RFC 3433):
     * units(9) = 10^0, je Schritt ±10^3; Precision = Nachkommastellen (÷10^p).
     * Gesamt-Exponent = (scale-9)*3 - precision.
     */
    private static function scaled(float $raw, int $scale, int $prec): float {
        $exp = ($scale - 9) * 3 - $prec;
        return $raw * (10 ** $exp);
    }

    /** Der schlechtere zweier Zustände; ST_UNKNOWN(-1) verliert gegen OK(0)+. */
    private static function worse(int $a, int $b): int {
        if ($a === self::ST_UNKNOWN) { return $b; }
        if ($b === self::ST_UNKNOWN) { return $a; }
        return max($a, $b);
    }

    /** Enum-Zahl aus einem Walk-Wert: "celsius(8)" -> 8, "8" -> 8, sonst 0. */
    private static function intVal(string $raw): int {
        $raw = trim($raw, " \t\"");
        if (preg_match('/\((\d+)\)/', $raw, $m)) {
            return (int) $m[1];
        }
        if (preg_match('/^-?\d+/', $raw, $m)) {
            return (int) $m[0];
        }
        return 0;
    }
}
