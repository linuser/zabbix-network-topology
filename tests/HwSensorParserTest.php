<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\HwSensorParser (ENTITY-SENSOR-MIB).
 *
 * Zwei Fehlerarten im Blick:
 *   - der VERSCHWIEGENE Defekt: ein operStatus nonoperational(3) MUSS crit
 *     ergeben, egal welcher Sensortyp — hier landet das tote Netzteil.
 *   - die FALSCHE Beruhigung: ein unavailable(2) ist unknown, nicht „gesund",
 *     und hebt den Gerätezustand NICHT auf ok-mit-gruenem-Haken an.
 * Dazu die Skalierung (scale/precision) und „schlechtester Sensor gewinnt".
 *
 * Laeuft ohne DB/Session/HTTP/Zabbix — nur PHP.
 *
 * Aufruf:  php tests/HwSensorParserTest.php
 */

spl_autoload_register(static function (string $class): void {
    $prefix = 'Modules\\NetworkTopology\\';
    if (strncmp($class, $prefix, strlen($prefix)) !== 0) {
        return;
    }
    $parts = explode('\\', substr($class, strlen($prefix)));
    $file  = array_pop($parts);
    $dir   = implode('/', array_map('strtolower', $parts));
    $path  = dirname(__DIR__) . '/' . $dir . '/' . $file . '.php';
    if (is_file($path)) {
        require $path;
    }
});

use Modules\NetworkTopology\Topology\HwSensorParser;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-58s got=%-18s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what,
        var_export($got, true), var_export($want, true));
}

/** Eine entPhySensor-Zeile fuer einen Index/eine Spalte. */
function col(int $idx, string $colOid, $val, string $typ = 'INTEGER'): string {
    return '1.3.6.1.2.1.99.1.1.1.' . $colOid . '.' . $idx . ' = ' . $typ . ': ' . $val;
}
/** Ein vollstaendiger Sensor: Typ, Scale, Precision, Value, OperStatus (+ Descr). */
function sensor(int $idx, int $type, int $value, int $oper, int $scale = 9,
                int $prec = 0, string $descr = ''): string {
    $lines = [
        col($idx, '1', $type),   // entPhySensorType
        col($idx, '2', $scale),  // entPhySensorScale
        col($idx, '3', $prec),   // entPhySensorPrecision
        col($idx, '4', $value),  // entPhySensorValue
        col($idx, '5', $oper),   // entPhySensorOperStatus
    ];
    if ($descr !== '') {
        $lines[] = '1.3.6.1.2.1.47.1.1.1.1.2.' . $idx . ' = STRING: "' . $descr . '"';
    }
    return implode("\n", $lines);
}

const C = 8;   // celsius
const V = 4;   // voltsDC
const F = 10;  // rpm (fan)
const OK = 1, UNAVAIL = 2, NONOP = 3;

// ── 1. operStatus ist der Kern ─────────────────────────────────────────────
echo "\noperStatus (ohne Temperatur-Schwelle)\n";
check('nonoperational(3) Luefter -> Gerät crit (2)',
    HwSensorParser::parse(sensor(1, F, 0, NONOP))['state'], HwSensorParser::ST_CRIT);
check('unavailable(2) -> Sensor unknown (-1)',
    HwSensorParser::parse(sensor(1, V, 0, UNAVAIL))['sensors'][0]['state'], HwSensorParser::ST_UNKNOWN);
check('unavailable(2) allein -> Gerät NICHT crit (bleibt ok=0)',
    HwSensorParser::parse(sensor(1, V, 0, UNAVAIL))['state'], HwSensorParser::ST_OK);
check('ok(1) Temperatur ohne Schwelle -> ok (0)',
    HwSensorParser::parse(sensor(1, C, 42, OK))['state'], HwSensorParser::ST_OK);

// ── 2. Temperatur-Benotung (gradeTemperature mit Makros) ───────────────────
echo "\nTemperatur-Schwelle (warn 60 / crit 75 °C)\n";
$t42 = HwSensorParser::parse(sensor(1, C, 42, OK));
$t65 = HwSensorParser::parse(sensor(1, C, 65, OK));
$t80 = HwSensorParser::parse(sensor(1, C, 80, OK));
check('42 °C -> ok (0)',
    HwSensorParser::gradeTemperature($t42, 60.0, 75.0)['state'], HwSensorParser::ST_OK);
check('65 °C -> warn (1)',
    HwSensorParser::gradeTemperature($t65, 60.0, 75.0)['state'], HwSensorParser::ST_WARN);
check('80 °C -> crit (2)',
    HwSensorParser::gradeTemperature($t80, 60.0, 75.0)['state'], HwSensorParser::ST_CRIT);
check('80 °C, aber crit-Schwelle aus (null) -> warn (1)',
    HwSensorParser::gradeTemperature($t80, 60.0, null)['state'], HwSensorParser::ST_WARN);
check('nonoperational bleibt crit, auch wenn Temp ok waere',
    HwSensorParser::gradeTemperature(
        HwSensorParser::parse(sensor(1, C, 20, NONOP)), 60.0, 75.0)['state'],
    HwSensorParser::ST_CRIT);

// ── 3. Skalierung (scale/precision) ────────────────────────────────────────
echo "\nSkalierung aus EntitySensorDataScale + Precision\n";
check('3300 milli(8) prec 0 -> 3.3 V',
    round(HwSensorParser::parse(sensor(1, V, 3300, OK, 8, 0))['sensors'][0]['value'], 3), 3.3);
check('425 units(9) prec 1 -> 42.5 °C',
    round(HwSensorParser::parse(sensor(1, C, 425, OK, 9, 1))['sensors'][0]['value'], 3), 42.5);
check('42 units(9) prec 0 -> 42 °C',
    round(HwSensorParser::parse(sensor(1, C, 42, OK, 9, 0))['sensors'][0]['value'], 3), 42.0);

// ── 4. Schlechtester Sensor gewinnt + Zaehlung ─────────────────────────────
echo "\nSchlechtester Sensor gewinnt\n";
$mix = HwSensorParser::parse(
    sensor(1, C, 30, OK, 9, 0, 'Inlet temp') . "\n" .
    sensor(2, F, 0, NONOP, 9, 0, 'PSU 2 fan') . "\n" .
    sensor(3, V, 3300, OK, 8, 0, 'VCC 3V3'));
check('ok-Temp + totes Luefter-FRU + ok-Spannung -> Gerät crit (2)',
    HwSensorParser::gradeTemperature($mix, 60.0, 75.0)['state'], HwSensorParser::ST_CRIT);
check('drei Sensoren erkannt',
    count($mix['sensors']), 3);
check('Sensorname aus entPhysicalDescr',
    $mix['sensors'][1]['name'], 'PSU 2 fan');
check('kind aus Typ (rpm -> fan)',
    $mix['sensors'][1]['kind'], 'fan');

// ── 5. Leer / robust ───────────────────────────────────────────────────────
echo "\nLeer + Robustheit\n";
check('leerer Walk -> null',
    HwSensorParser::parse(''), null);
check('Walk ohne Sensor-OIDs -> null',
    HwSensorParser::parse("1.3.6.1.2.1.1.3.0 = Timeticks: 123\ngarbage"), null);
check('nackte Werte + Enum-Text "nonoperational(3)" -> crit',
    HwSensorParser::parse(
        "1.3.6.1.2.1.99.1.1.1.1.1 = rpm(10)\n"
      . "1.3.6.1.2.1.99.1.1.1.5.1 = nonoperational(3)")['state'],
    HwSensorParser::ST_CRIT);

echo "\n" . ($failures === 0
    ? "HwSensorParser: alle Faelle gruen.\n"
    : "HwSensorParser: {$failures} FEHLER.\n");
exit($failures === 0 ? 0 : 1);
