<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\MikrotikHealthParser (MIKROTIK-MIB health).
 *
 * Im Blick:
 *   - Netzteil-Status ist das Fehlersignal: PSU=1 ok, PSU=0/2 crit (robust
 *     gegen beide Bool-Konventionen), sonst unknown.
 *   - Skalierung: Temperatur/Spannung sind deci-Werte (/10), Lüfter rpm roh.
 *   - Das Ausgabeformat MUSS zu HwSensorParser passen (gleiche {state,sensors},
 *     Temperatur type=8), damit HwSensorParser::gradeTemperature darauf greift.
 *
 * Laeuft ohne DB/Session/HTTP/Zabbix — nur PHP.
 *
 * Aufruf:  php tests/MikrotikHealthParserTest.php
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

use Modules\NetworkTopology\Topology\MikrotikHealthParser;
use Modules\NetworkTopology\Topology\HwSensorParser;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-56s got=%-18s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what,
        var_export($got, true), var_export($want, true));
}

/** Eine Health-Skalar-Zeile (.<col>.0). */
function hl(string $col, $val, string $typ = 'INTEGER'): string {
    return '1.3.6.1.4.1.14988.1.1.3.' . $col . '.0 = ' . $typ . ': ' . $val;
}
/** Ersten Sensor eines kind holen. */
function sensorOf(array $hw, string $kind): ?array {
    foreach ($hw['sensors'] as $s) {
        if ($s['kind'] === $kind) return $s;
    }
    return null;
}
/** Sensor mit passendem Namen holen. */
function sensorNamed(array $hw, string $name): ?array {
    foreach ($hw['sensors'] as $s) {
        if ($s['name'] === $name) return $s;
    }
    return null;
}
/** Eine volle mtxrGaugeTable-Zeile (.100.1.{2,3,4}.<idx>): Name, Wert, Einheit. */
function gaugeRow(string $idx, string $name, $val, int $unit): string {
    $b = '1.3.6.1.4.1.14988.1.1.3.100.1.';
    return $b . '2.' . $idx . ' = STRING: "' . $name . '"' . "\n"
         . $b . '3.' . $idx . ' = INTEGER: ' . $val . "\n"
         . $b . '4.' . $idx . ' = INTEGER: ' . $unit;
}

// ── 1. Skalierung ──────────────────────────────────────────────────────────
echo "\nSkalierung (deci → /10, rpm roh)\n";
$t = MikrotikHealthParser::parse(hl('11', 510));   // CPU temp
check('Temp 510 -> 51.0 °C',
    round(sensorOf($t, 'temp')['value'], 2), 51.0);
check('Temp-Sensor hat type=8 (für gradeTemperature)',
    sensorOf($t, 'temp')['type'], 8);
$v = MikrotikHealthParser::parse(hl('8', 240));     // Voltage
check('Voltage 240 -> 24.0 V',
    round(sensorOf($v, 'volt')['value'], 2), 24.0);
$f = MikrotikHealthParser::parse(hl('17', 3200));   // Fan 1
check('Fan 3200 -> 3200 rpm (roh)',
    sensorOf($f, 'fan')['value'], 3200.0);

// ── 2. Netzteil-Status = Fehlersignal ──────────────────────────────────────
echo "\nNetzteil-Status (BoolValue)\n";
check('PSU 1 -> ok (Gerät state 0)',
    MikrotikHealthParser::parse(hl('15', 1))['state'], HwSensorParser::ST_OK);
check('PSU 0 -> crit',
    MikrotikHealthParser::parse(hl('15', 0))['state'], HwSensorParser::ST_CRIT);
check('PSU 2 -> crit (andere Bool-Konvention)',
    MikrotikHealthParser::parse(hl('15', 2))['state'], HwSensorParser::ST_CRIT);
check('Backup-PSU 0 -> crit',
    MikrotikHealthParser::parse(hl('16', 0))['state'], HwSensorParser::ST_CRIT);

// ── 3. Temperatur-Schwelle über HwSensorParser::gradeTemperature ───────────
echo "\nTemperatur-Benotung (gemeinsam mit HwSensorParser)\n";
check('51 °C, Schwelle 60/75 -> ok',
    HwSensorParser::gradeTemperature(MikrotikHealthParser::parse(hl('11', 510)), 60.0, 75.0)['state'],
    HwSensorParser::ST_OK);
check('65 °C -> warn',
    HwSensorParser::gradeTemperature(MikrotikHealthParser::parse(hl('11', 650)), 60.0, 75.0)['state'],
    HwSensorParser::ST_WARN);
check('80 °C -> crit',
    HwSensorParser::gradeTemperature(MikrotikHealthParser::parse(hl('11', 800)), 60.0, 75.0)['state'],
    HwSensorParser::ST_CRIT);

// ── 4. Schlechtester gewinnt + Mischung ────────────────────────────────────
echo "\nSchlechtester Sensor gewinnt\n";
$mix = MikrotikHealthParser::parse(
    hl('11', 480) . "\n" . hl('8', 240) . "\n" . hl('17', 3000) . "\n" . hl('15', 0));
check('ok-Temp + ok-Spannung + Lüfter + totes PSU -> crit',
    $mix['state'], HwSensorParser::ST_CRIT);
check('vier Sensoren erkannt', count($mix['sensors']), 4);
check('Reihenfolge: Temp zuerst (MAP-Ordnung)', $mix['sensors'][0]['kind'], 'temp');

// ── 5. Leer / robust ───────────────────────────────────────────────────────
echo "\nLeer + Robustheit\n";
check('leerer Walk -> null', MikrotikHealthParser::parse(''), null);
check('nur fremde OIDs -> null',
    MikrotikHealthParser::parse("1.3.6.1.2.1.1.3.0 = Timeticks: 1\n1.3.6.1.2.1.1.5.0 = STRING: host"), null);
check('Gauge-Zeile ohne Einheit -> übersprungen (null)',
    MikrotikHealthParser::parse("1.3.6.1.4.1.14988.1.1.3.100.1.3.1 = INTEGER: 42"), null);
check('unbekannte Spalte .12 (Power) wird ignoriert',
    MikrotikHealthParser::parse(hl('12', 150)), null);
check('nackte Werte + Gauge32-Tag',
    round(sensorOf(MikrotikHealthParser::parse(hl('17', 2500, 'Gauge32')), 'fan')['value'], 1), 2500.0);
check('führender Punkt am OID toleriert',
    round(sensorOf(MikrotikHealthParser::parse('.1.3.6.1.4.1.14988.1.1.3.11.0 = INTEGER: 300'), 'temp')['value'], 1), 30.0);

// ── 6. mtxrGaugeTable (RouterOS 7, am CRS310 live belegt) ──────────────────
echo "\nGauge-Tabelle (.100): Einheiten + Skalierung\n";
$gc = MikrotikHealthParser::parse(gaugeRow('17', 'cpu-temperature', 51, 1));
check('celsius(1) ist GANZE °C (kein /10 wie beim Skalar)',
    sensorOf($gc, 'temp')['value'], 51.0);
check('celsius-Sensor hat type=8 (für gradeTemperature)',
    sensorOf($gc, 'temp')['type'], 8);
check('Gauge-Sensor trägt den Gerätenamen',
    sensorOf($gc, 'temp')['name'], 'cpu-temperature');
check('rpm(2) roh',
    sensorOf(MikrotikHealthParser::parse(gaugeRow('7001', 'fan1-speed', 1365, 2)), 'fan')['value'], 1365.0);
check('dV(3) -> /10 (240 -> 24.0 V)',
    sensorOf(MikrotikHealthParser::parse(gaugeRow('9', 'psu-voltage', 240, 3)), 'volt')['value'], 24.0);
check('dA(4) -> /10 (12 -> 1.2 A)',
    sensorOf(MikrotikHealthParser::parse(gaugeRow('9', 'psu-current', 12, 4)), 'current')['value'], 1.2);
check('dW(5) -> /10 (155 -> 15.5 W)',
    sensorOf(MikrotikHealthParser::parse(gaugeRow('9', 'psu-power', 155, 5)), 'power')['value'], 15.5);

echo "\nGauge status(6): nur Anzeige, NIE benotet (0 = gesund am CRS310)\n";
$fs = MikrotikHealthParser::parse(gaugeRow('54', 'fan-state', 0, 6));
check('fan-state=0 -> Sensor-state ok', sensorOf($fs, 'status')['state'], HwSensorParser::ST_OK);
check('fan-state=0 -> Gerät ok (kein Fehlalarm)', $fs['state'], HwSensorParser::ST_OK);
check('status-Wert bleibt roh (kein /10)', sensorOf($fs, 'status')['value'], 0.0);
check('fan-state=2 -> trotzdem ok (Enum undokumentiert, nie benotet)',
    MikrotikHealthParser::parse(gaugeRow('54', 'fan-state', 2, 6))['state'], HwSensorParser::ST_OK);
check('unbekannte Einheit (7) -> übersprungen -> null',
    MikrotikHealthParser::parse(gaugeRow('99', 'mystery', 5, 7)), null);

echo "\nTabelle schlägt Skalar, Netzteil bleibt der Skalar\n";
// cpu-temperature aus der Tabelle (51) UND skalare CPU-Temp .11 (800 -> 80 °C):
// die Tabelle gewinnt, der Skalar-Temp wird übersprungen (keine Dopplung).
$dup = MikrotikHealthParser::parse(gaugeRow('17', 'cpu-temperature', 51, 1) . "\n" . hl('11', 800));
check('nur EIN Temp-Sensor (Tabelle gewinnt)',
    count(array_filter($dup['sensors'], fn($s) => $s['kind'] === 'temp')), 1);
check('und zwar der Tabellenwert (51), nicht der Skalar (80)',
    sensorOf($dup, 'temp')['value'], 51.0);
// Tabelle belegt + totes Backup-Netzteil (Skalar .16=0): PSU wird mitgelesen.
$withPsu = MikrotikHealthParser::parse(gaugeRow('17', 'cpu-temperature', 45, 1) . "\n" . hl('16', 0));
check('Netzteil-Skalar bleibt bei belegter Tabelle erhalten',
    sensorNamed($withPsu, 'Backup power supply')['state'], HwSensorParser::ST_CRIT);
check('totes Netzteil -> Gerät crit (auch über die Tabelle)',
    $withPsu['state'], HwSensorParser::ST_CRIT);

echo "\nAbgeschnittener Walk (Gauge ohne Einheitsspalte .4) -> Skalar-Rückfall\n";
// Spaltenweiser Walk abgeschnitten: Name (.2) + Wert (.3) da, Einheit (.4) fehlt.
// Gauge liefert damit NICHTS Brauchbares -> der skalare Temp-Wert muss greifen.
$trunc = MikrotikHealthParser::parse(
    "1.3.6.1.4.1.14988.1.1.3.100.1.2.17 = STRING: \"cpu-temperature\"\n" .
    "1.3.6.1.4.1.14988.1.1.3.100.1.3.17 = INTEGER: 51\n" .
    hl('11', 480));
check('Skalar-Temp greift trotz (unvollständiger) Tabelle',
    sensorOf($trunc, 'temp') !== null ? round(sensorOf($trunc, 'temp')['value'], 1) : null, 48.0);
check('nur eine Temperatur (Skalar), keine leere Gauge-Zeile',
    count(array_filter($trunc['sensors'], fn($s) => $s['kind'] === 'temp')), 1);

echo "\nGauge-Temperatur wird von gradeTemperature benotet\n";
check('Gauge 65 °C, Schwelle 60/75 -> warn',
    HwSensorParser::gradeTemperature(MikrotikHealthParser::parse(gaugeRow('52', 'phy-temperature', 65, 1)), 60.0, 75.0)['state'],
    HwSensorParser::ST_WARN);
// Mehrere Tabellen-Temperaturen: die heißeste bestimmt den Zustand.
$multi = MikrotikHealthParser::parse(
    gaugeRow('17', 'cpu-temperature', 45, 1) . "\n" .
    gaugeRow('52', 'phy-temperature', 80, 1) . "\n" .
    gaugeRow('7101', 'board-temperature1', 40, 1));
check('drei Tabellen-Temperaturen erkannt',
    count(array_filter($multi['sensors'], fn($s) => $s['kind'] === 'temp')), 3);
check('heißeste (80 °C) -> crit nach gradeTemperature',
    HwSensorParser::gradeTemperature($multi, 60.0, 75.0)['state'], HwSensorParser::ST_CRIT);

echo "\n" . ($failures === 0
    ? "MikrotikHealthParser: alle Faelle gruen.\n"
    : "MikrotikHealthParser: {$failures} FEHLER.\n");
exit($failures === 0 ? 0 : 1);
