<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\EntityStackParser.
 *
 * Die teure Fehlerart ist der FALSCHE Stack-Alarm: ein modulares Chassis (eine
 * Einheit, viele Module/Ports) darf NICHT als Stack gelten. Deshalb hat jeder
 * Positiv-Fall hier seine Gegenprobe — ein Einzelgeraet, das dieselben
 * Modul-/Port-Zeilen traegt, aber nur ein chassis(3), muss null liefern.
 *
 * Laeuft ohne DB/Session/HTTP/Zabbix — nur PHP.
 *
 * Aufruf:  php tests/EntityStackParserTest.php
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

use Modules\NetworkTopology\Topology\EntityStackParser;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-56s got=%-26s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what,
        var_export($got, true), var_export($want, true));
}

// Baut n chassis(3)-Zeilen an entPhysicalIndex 1001..1000+n.
function chassisWalk(int $n): string {
    $out = [];
    for ($i = 1; $i <= $n; $i++) {
        $out[] = '1.3.6.1.2.1.47.1.1.1.1.5.' . (1000 + $i) . ' = INTEGER: 3';
    }
    return implode("\n", $out);
}
// entStateOper-Zeile fuer ein Member.
function operLine(int $unit, int $oper): string {
    return '1.3.6.1.2.1.131.1.1.1.2.' . (1000 + $unit) . ' = INTEGER: ' . $oper;
}

// ── 1. Member-Zahl aus chassis(3) ─────────────────────────────────────────
echo "\nMember-Zahl (entPhysicalClass == chassis)\n";
check('4 Chassis, keine State-Spalte -> ×4, Zustand unbekannt',
    EntityStackParser::parse(chassisWalk(4)), ['members' => 4, 'failed' => null]);
check('2 Chassis (StackWise-Virtual/VSS-Paar) -> ×2',
    EntityStackParser::parse(chassisWalk(2)), ['members' => 2, 'failed' => null]);
check('1 Chassis -> KEIN Stack (null)',
    EntityStackParser::parse(chassisWalk(1)), null);
check('leerer Walk -> null',
    EntityStackParser::parse(''), null);

// ── 2. Zustand aus entStateOper (opportunistisch) ─────────────────────────
echo "\nMember-Zustand (entStateOper == disabled)\n";
check('4 Chassis, eins disabled(2) -> failed = 1',
    EntityStackParser::parse(
        chassisWalk(4) . "\n" . operLine(1, 3) . "\n" . operLine(2, 3) . "\n"
        . operLine(3, 2) . "\n" . operLine(4, 3)),
    ['members' => 4, 'failed' => 1]);
check('4 Chassis, alle enabled(3) -> failed = 0',
    EntityStackParser::parse(
        chassisWalk(4) . "\n" . operLine(1, 3) . "\n" . operLine(2, 3) . "\n"
        . operLine(3, 3) . "\n" . operLine(4, 3)),
    ['members' => 4, 'failed' => 0]);
check('State-Spalte vorhanden, aber nicht fuer die Chassis -> failed = 0',
    EntityStackParser::parse(
        chassisWalk(3) . "\n" . '1.3.6.1.2.1.131.1.1.1.2.9 = INTEGER: 3'),
    ['members' => 3, 'failed' => 0]);

// ── 3. Gegenprobe: modulares Chassis ist KEIN Stack ───────────────────────
echo "\nGegenprobe — modulares Chassis darf nicht als Stack gelten\n";
$modular =
    "1.3.6.1.2.1.47.1.1.1.1.5.1 = INTEGER: 3\n"    // ein chassis(3)
  . "1.3.6.1.2.1.47.1.1.1.1.5.2 = INTEGER: 5\n"    // container(5)
  . "1.3.6.1.2.1.47.1.1.1.1.5.10 = INTEGER: 9\n"   // module(9)
  . "1.3.6.1.2.1.47.1.1.1.1.5.11 = INTEGER: 9\n"   // module(9)
  . "1.3.6.1.2.1.47.1.1.1.1.5.100 = INTEGER: 10\n" // port(10)
  . "1.3.6.1.2.1.47.1.1.1.1.5.101 = INTEGER: 10";  // port(10)
check('1 Chassis + Module + Ports -> null (kein Stack)',
    EntityStackParser::parse($modular), null);
check('Stack von 2 MIT Modulen/Ports dazwischen -> ×2 (nur Chassis zaehlen)',
    EntityStackParser::parse(
        "1.3.6.1.2.1.47.1.1.1.1.5.1001 = INTEGER: 3\n"
      . "1.3.6.1.2.1.47.1.1.1.1.5.1002 = INTEGER: 3\n"
      . "1.3.6.1.2.1.47.1.1.1.1.5.2001 = INTEGER: 9\n"
      . "1.3.6.1.2.1.47.1.1.1.1.5.3001 = INTEGER: 10"),
    ['members' => 2, 'failed' => null]);

// ── 4. Robustheit der Wertform ────────────────────────────────────────────
echo "\nWertform + Robustheit\n";
check('Enum-Text "chassis(3)" statt nackter 3',
    EntityStackParser::parse(
        "1.3.6.1.2.1.47.1.1.1.1.5.1 = chassis(3)\n"
      . "1.3.6.1.2.1.47.1.1.1.1.5.2 = chassis(3)"),
    ['members' => 2, 'failed' => null]);
check('nackte Werte ohne "TYP:"-Praefix',
    EntityStackParser::parse(
        "1.3.6.1.2.1.47.1.1.1.1.5.1 = 3\n"
      . "1.3.6.1.2.1.47.1.1.1.1.5.2 = 3\n"
      . "1.3.6.1.2.1.47.1.1.1.1.5.3 = 3"),
    ['members' => 3, 'failed' => null]);
check('Muellzeilen + Leerzeilen werden ignoriert',
    EntityStackParser::parse(
        "\n  \ngarbage without equals\n"
      . "1.3.6.1.2.1.47.1.1.1.1.5.1 = INTEGER: 3\n"
      . "1.3.6.1.2.1.47.1.1.1.1.5.2 = INTEGER: 3\n"
      . "unrelated.9.9.9 = INTEGER: 7"),
    ['members' => 2, 'failed' => null]);
check('fuehrender Punkt am OID wird toleriert',
    EntityStackParser::parse(
        ".1.3.6.1.2.1.47.1.1.1.1.5.1 = INTEGER: 3\n"
      . ".1.3.6.1.2.1.47.1.1.1.1.5.2 = INTEGER: 3"),
    ['members' => 2, 'failed' => null]);

echo "\n" . ($failures === 0
    ? "EntityStackParser: alle Faelle gruen.\n"
    : "EntityStackParser: {$failures} FEHLER.\n");
exit($failures === 0 ? 0 : 1);
