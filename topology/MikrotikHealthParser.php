<?php declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * MikrotikHealthParser — Gerätegesundheit bei MikroTik (RouterOS), das die
 * Standard-ENTITY-SENSOR-MIB NICHT bedient, sondern seine eigene MIKROTIK-MIB.
 *
 * WARUM EIN ZWEITER PARSER STATT HwSensorParser
 * ---------------------------------------------
 * Ein CRS310/CCR meldet KEIN OID 1.3.6.1.2.1.99 (ENTITY-SENSOR) — am echten
 * Gerät nachgemessen, der Walk kommt leer zurück. Temperatur, Spannung und
 * Lüfter stehen stattdessen in der MIKROTIK-MIB-Health-Branch
 * `1.3.6.1.4.1.14988.1.1.3`. Genau denselben Weg geht das offizielle
 * „Mikrotik by SNMP"-Template von Zabbix (Walk auf .3.10/.3.11, Multiplier 0.1).
 *
 * ZWEI QUELLEN IM SELBEN BRANCH — TABELLE SCHLÄGT SKALAR
 * -----------------------------------------------------
 * RouterOS 7 liefert BEIDES im selben Walk, am CRS310 live gemessen:
 *   - SKALARE (Instanz .0): .10/.11 Temp (deci-°C /10), .8/.1-.4 Spannung
 *     (decivolt /10), .17/.18 Lüfter (rpm), .15/.16 Netzteil-Status (BoolValue).
 *   - mtxrGaugeTable (.100.1.<col>.<idx>): .2 Name (z. B. "sfp-temperature"),
 *     .3 Wert, .4 Einheit (celsius(1), rpm(2), dV(3), dA(4), dW(5), status(6)).
 * Die TABELLE ist reicher (benannte Sensoren: cpu/sfp/phy/board-Temperatur,
 * Lüfterdrehzahl, Lüfter-Status) und trägt ihre Einheit explizit mit. Deshalb:
 * **ist die Tabelle belegt, gewinnt sie** für Temperatur/Spannung/Lüfter — und
 * die skalaren Gegenstücke (.10/.11/.8/.17 …) werden übersprungen, sonst stünde
 * die CPU-Temperatur doppelt da. Ist die Tabelle leer (ältere RouterOS,
 * Einstiegsboards), fällt der Parser auf die Skalare zurück.
 *
 * ACHTUNG, UNTERSCHIEDLICHE SKALIERUNG: der Skalar .11 meldet die CPU-Temperatur
 * als deci-°C (510 → 51 °C, /10), die Tabelle als GANZE °C (51, ohne Teiler).
 * Am selben Gerät gegengemessen (Skalar 510 ↔ Gauge 51).
 *
 * DAS NETZTEIL BLEIBT DER SKALAR. Die Tabellen-Einheit status(6) ist in der MIB
 * nicht dokumentiert — und am gesunden CRS310 steht „fan-state = 0", 0 ist dort
 * also ein VALIDER Laufzustand. Eine naive 0=Fehler-Benotung löste Fehlalarme
 * aus. Darum werden status(6)-Zeilen nur ANGEZEIGT, nie benotet. Das verlässliche
 * Fehlersignal (totes Netzteil) bleibt der dokumentierte Skalar
 * mtxrHlPowerSupplyState (.15 / Backup .16, BoolValue 1=ok, 0/2=Fehler) — der
 * wird IMMER mitgelesen, auch wenn die Tabelle belegt ist.
 *
 * Ausgabeformat = dasselbe {state, sensors} wie {@see HwSensorParser}, damit
 * Frontend (Badge/Detail/KPI) UND die Temperatur-Benotung
 * ({@see HwSensorParser::gradeTemperature}, keyt auf `type === 8`) unverändert
 * weiterlaufen. Beide Quellen schütten in denselben `$metrics['hw']`-Topf; ein
 * Host trägt das eine ODER das andere Template.
 *
 * Reine Logik ohne Zabbix-Abhängigkeit (tests/MikrotikHealthParserTest.php).
 */
final class MikrotikHealthParser {

    /** MIKROTIK-MIB Health-Branch. */
    private const BASE = '1.3.6.1.4.1.14988.1.1.3.';

    /** mtxrGaugeTable-Präfix (…3.100.1.<col>.<idx>). */
    private const GAUGE = '1.3.6.1.4.1.14988.1.1.3.100.1.';

    // Zustände/Typen aus HwSensorParser spiegeln, damit das Frontend und die
    // Temperatur-Benotung dieselben Werte sehen.
    private const TYPE_CELSIUS = 8;
    private const TYPE_VOLT    = 4;
    private const TYPE_CURRENT = 5;
    private const TYPE_POWER   = 6;
    private const TYPE_FAN     = 10;
    private const TYPE_STATUS  = 0;

    /**
     * Skalar-Spalte (.<col>.0) → Sensor-Bauplan. kind/type wie HwSensorParser;
     * scale = Teiler für den Rohwert; psu markiert den Bool-Status. Bei belegter
     * Gauge-Tabelle werden nur die psu-Spalten (15/16) hieraus gelesen.
     */
    private const MAP = [
        // Temperaturen (deci-°C → /10), type 8 → gradeTemperature greift später.
        '5'  => ['name' => 'Sensor temperature', 'kind' => 'temp', 'type' => self::TYPE_CELSIUS, 'scale' => 10, 'unit' => '°C'],
        '6'  => ['name' => 'CPU temperature',    'kind' => 'temp', 'type' => self::TYPE_CELSIUS, 'scale' => 10, 'unit' => '°C'],
        '7'  => ['name' => 'Board temperature',  'kind' => 'temp', 'type' => self::TYPE_CELSIUS, 'scale' => 10, 'unit' => '°C'],
        '10' => ['name' => 'Temperature',        'kind' => 'temp', 'type' => self::TYPE_CELSIUS, 'scale' => 10, 'unit' => '°C'],
        '11' => ['name' => 'CPU temperature',    'kind' => 'temp', 'type' => self::TYPE_CELSIUS, 'scale' => 10, 'unit' => '°C'],
        // Spannungen (decivolt → /10), nur Anzeige.
        '1'  => ['name' => 'Core voltage', 'kind' => 'volt', 'type' => self::TYPE_VOLT, 'scale' => 10, 'unit' => 'V'],
        '2'  => ['name' => '3.3V',         'kind' => 'volt', 'type' => self::TYPE_VOLT, 'scale' => 10, 'unit' => 'V'],
        '3'  => ['name' => '5V',           'kind' => 'volt', 'type' => self::TYPE_VOLT, 'scale' => 10, 'unit' => 'V'],
        '4'  => ['name' => '12V',          'kind' => 'volt', 'type' => self::TYPE_VOLT, 'scale' => 10, 'unit' => 'V'],
        '8'  => ['name' => 'Voltage',      'kind' => 'volt', 'type' => self::TYPE_VOLT, 'scale' => 10, 'unit' => 'V'],
        // Lüfterdrehzahl (rpm), nur Anzeige.
        '17' => ['name' => 'Fan 1', 'kind' => 'fan', 'type' => self::TYPE_FAN, 'scale' => 1, 'unit' => 'rpm'],
        '18' => ['name' => 'Fan 2', 'kind' => 'fan', 'type' => self::TYPE_FAN, 'scale' => 1, 'unit' => 'rpm'],
        // Netzteil-Status (BoolValue) — das eigentliche Fehlersignal.
        '15' => ['name' => 'Power supply',        'kind' => 'power', 'type' => self::TYPE_POWER, 'psu' => true],
        '16' => ['name' => 'Backup power supply', 'kind' => 'power', 'type' => self::TYPE_POWER, 'psu' => true],
    ];

    /** Nur die Netzteil-Spalten — bei belegter Gauge-Tabelle das einzige Skalare. */
    private const PSU_COLS = ['15', '16'];

    /**
     * mtxrGaugeUnit (…100.1.4.<idx>) → Sensor-Bauplan. scale = Teiler für den
     * Rohwert. status(6) ist bewusst „nur Anzeige" (undokumentierter Enum).
     */
    private const GAUGE_UNIT = [
        1 => ['kind' => 'temp',    'type' => self::TYPE_CELSIUS, 'scale' => 1,  'unit' => '°C'],
        2 => ['kind' => 'fan',     'type' => self::TYPE_FAN,     'scale' => 1,  'unit' => 'rpm'],
        3 => ['kind' => 'volt',    'type' => self::TYPE_VOLT,    'scale' => 10, 'unit' => 'V'],
        4 => ['kind' => 'current', 'type' => self::TYPE_CURRENT, 'scale' => 10, 'unit' => 'A'],
        5 => ['kind' => 'power',   'type' => self::TYPE_POWER,   'scale' => 10, 'unit' => 'W'],
        6 => ['kind' => 'status',  'type' => self::TYPE_STATUS,  'scale' => 1,  'unit' => ''],
    ];

    /**
     * Walk der MIKROTIK-MIB-Health-Branch → Gerätegesundheit, OHNE
     * Temperatur-Schwelle (die kommt über {@see HwSensorParser::gradeTemperature}).
     *
     * @return array{state:int,sensors:array<int,array<string,mixed>>}|null
     *         null, wenn kein bekannter Health-Wert im Walk steht.
     */
    public static function parse(string $walk): ?array {
        $scalars = [];                    // col => rohwert (float|null)
        $gauge   = [];                    // idx => ['name'=>?, 'value'=>?, 'unit'=>?]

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
            if (strncmp($oid, self::BASE, strlen(self::BASE)) !== 0) {
                continue;
            }
            $rhs = substr($line, $eq + 3);
            $strVal = $rhs;
            if (preg_match('/^[A-Za-z0-9-]+:[ ]?(.*)$/', $rhs, $m)) {
                $strVal = $m[1];
            }
            $strVal = trim($strVal, " \t\"");

            // mtxrGaugeTable: …100.1.<col>.<idx> (col 2 Name, 3 Wert, 4 Einheit).
            if (strncmp($oid, self::GAUGE, strlen(self::GAUGE)) === 0) {
                $rest = substr($oid, strlen(self::GAUGE));
                if (preg_match('/^([234])\.(\d+)$/', $rest, $gm)) {
                    $idx = $gm[2];
                    if (!isset($gauge[$idx])) {
                        $gauge[$idx] = ['name' => null, 'value' => null, 'unit' => null];
                    }
                    if ($gm[1] === '2') {
                        $gauge[$idx]['name'] = $strVal;
                    } elseif ($gm[1] === '3') {
                        $gauge[$idx]['value'] = is_numeric($strVal) ? (float) $strVal : null;
                    } else { // '4'
                        $gauge[$idx]['unit'] = is_numeric($strVal) ? (int) $strVal : null;
                    }
                }
                continue;
            }

            // Skalar: …3.<col>.0 (Instanz 0). Tabellen-Rest (mehr als ein Punkt)
            // fällt oben schon raus; hier bleibt nur "<col>.0".
            $rest = substr($oid, strlen(self::BASE));
            if (preg_match('/^(\d+)\.0$/', $rest, $mm) && isset(self::MAP[$mm[1]])) {
                $scalars[$mm[1]] = is_numeric($strVal) ? (float) $strVal : null;
            }
        }

        // Lieferte die Tabelle echte Sensoren, gewinnt sie für Temp/Spannung/
        // Lüfter; das Netzteil bleibt der Skalar (.15/.16). Prüfung auf das
        // ERGEBNIS, nicht nur auf „Tabelle vorhanden": ein abgeschnittener Walk
        // (Namen/Werte ohne Einheitsspalte .4) ließe gaugeSensors leer zurück —
        // dann soll der volle Skalar-Weg greifen, nicht ein leeres hw entstehen.
        $sensors = ($gauge !== []) ? self::gaugeSensors($gauge) : [];
        if ($sensors !== []) {
            foreach (self::PSU_COLS as $col) {
                if (array_key_exists($col, $scalars)) {
                    $sensors[] = self::scalarSensor($col, $scalars[$col]);
                }
            }
        } else {
            foreach (self::MAP as $col => $def) {
                // PHP castet numerische Array-Schlüssel zu int — scalarSensor will string.
                $col = (string) $col;
                if (array_key_exists($col, $scalars)) {
                    $sensors[] = self::scalarSensor($col, $scalars[$col]);
                }
            }
        }

        if ($sensors === []) {
            return null;
        }

        $worst = HwSensorParser::ST_OK;
        foreach ($sensors as $s) {
            $worst = self::worse($worst, $s['state']);
        }
        return ['state' => $worst, 'sensors' => $sensors];
    }

    /** Einen Skalar-Sensor aus MAP bauen (psu = Bool-Status, sonst Messwert). */
    private static function scalarSensor(string $col, ?float $raw): array {
        $def = self::MAP[$col];

        if (!empty($def['psu'])) {
            // BoolValue: 1 = ok. 0 ODER 2 = Fehler (robust gegen beide
            // Konventionen false(0)/true(1) und true(1)/false(2)). Sonst unknown.
            $iv = ($raw === null) ? null : (int) $raw;
            if ($iv === 1) {
                $st = HwSensorParser::ST_OK;
            } elseif ($iv === 0 || $iv === 2) {
                $st = HwSensorParser::ST_CRIT;
            } else {
                $st = HwSensorParser::ST_UNKNOWN;
            }
            return [
                'index' => $col, 'name' => $def['name'], 'kind' => $def['kind'],
                'type' => $def['type'], 'value' => null, 'unit' => '',
                'oper' => $iv, 'state' => $st,
            ];
        }

        $val = ($raw === null) ? null : $raw / (float) $def['scale'];
        return [
            'index' => $col, 'name' => $def['name'], 'kind' => $def['kind'],
            'type' => $def['type'], 'value' => $val, 'unit' => $def['unit'],
            'oper' => null, 'state' => HwSensorParser::ST_OK,
        ];
    }

    /**
     * Sensoren aus der mtxrGaugeTable, nach Index sortiert (stabile Reihenfolge).
     * Temperatur bekommt type 8 (gradeTemperature benotet später); alles andere
     * ist Anzeige, status(6) ohne Einheit.
     *
     * @param array<string,array{name:?string,value:?float,unit:?int}> $gauge
     * @return array<int,array<string,mixed>>
     */
    private static function gaugeSensors(array $gauge): array {
        $idxs = array_keys($gauge);
        sort($idxs, SORT_NATURAL);

        $sensors = [];
        foreach ($idxs as $idx) {
            $row = $gauge[$idx];
            $unit = $row['unit'];
            if ($unit === null || !isset(self::GAUGE_UNIT[$unit])) {
                continue; // ohne bekannte Einheit kein verlässlicher Messwert
            }
            $def = self::GAUGE_UNIT[$unit];
            $raw = $row['value'];
            // status(6): rohen Zahlwert behalten (Enum undokumentiert), sonst skalieren.
            $val = ($raw === null)
                ? null
                : ($def['kind'] === 'status' ? $raw : $raw / (float) $def['scale']);

            $sensors[] = [
                'index' => (string) $idx,
                'name'  => ($row['name'] !== null && $row['name'] !== '') ? $row['name'] : ('gauge ' . $idx),
                'kind'  => $def['kind'],
                'type'  => $def['type'],
                'value' => $val,
                'unit'  => $def['unit'],
                'oper'  => null,
                'state' => HwSensorParser::ST_OK, // Temp benotet gradeTemperature; Rest nur Anzeige
            ];
        }
        return $sensors;
    }

    /** Der schlechtere zweier Zustände; ST_UNKNOWN(-1) verliert gegen OK(0)+. */
    private static function worse(int $a, int $b): int {
        if ($a === HwSensorParser::ST_UNKNOWN) { return $b; }
        if ($b === HwSensorParser::ST_UNKNOWN) { return $a; }
        return max($a, $b);
    }
}
