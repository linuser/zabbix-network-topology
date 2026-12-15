<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\OspfNeighborParser.
 *
 * Die Nachbar-IP steckt im OID-INDEX (vier Oktette + AddressLessIndex), die
 * Router-ID im Wert eines zweiten Walks, der Zustand im Wert des ersten. Die
 * Fallen: nur `full` (8) ist eine Adjazenz — `twoWay` (4) zwischen zwei
 * DROTHERn ist KEINE und darf keine Kante werden; eine kaputte IP im Index
 * (Oktett > 255) ist kein Nachbar; ein Nachbar ohne Router-ID-Walk bleibt ein
 * Nachbar (Router-ID leer), kein stiller Verlust.
 *
 * ALLE IPs HIER SIND ERFUNDEN (10.0.0.0/8-Labor). Kein Walk aus einem Netz.
 *
 * Laeuft ohne DB/Session/HTTP/Zabbix — nur PHP.
 * Aufruf:  php tests/OspfNeighborParserTest.php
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

use Modules\NetworkTopology\Topology\OspfNeighborParser;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-52s got=%-28s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what,
        var_export($got, true), var_export($want, true));
}

/** Ersten Eintrag zu einer Nachbar-IP finden. */
function nbrFor(array $rows, string $ip): ?array {
    foreach ($rows as $r) {
        if ($r['nbr_ip'] === $ip) {
            return $r;
        }
    }
    return null;
}

// ospfNbrState (…14.10.1.6): Index = NbrIP(4) + AddressLessIdx(1), Wert = Zustand.
// 10.0.0.2 -> full(8), 10.0.0.6 -> full(8), 10.0.0.9 -> init(3), 10.0.0.13 -> twoWay(4).
// Format bewusst gemischt (mit/ohne fuehrenden Punkt, mit/ohne Typ-Praefix).
$stateWalk = <<<TXT
.1.3.6.1.2.1.14.10.1.6.10.0.0.2.0 = INTEGER: 8
1.3.6.1.2.1.14.10.1.6.10.0.0.6.0 = 8
.1.3.6.1.2.1.14.10.1.6.10.0.0.9.0 = INTEGER: 3
.1.3.6.1.2.1.14.10.1.6.10.0.0.13.0 = INTEGER: 4
TXT;
// ospfNbrRtrId (…14.10.1.3): gleicher Index, Wert = Router-ID des Nachbarn.
$rtridWalk = <<<TXT
.1.3.6.1.2.1.14.10.1.3.10.0.0.2.0 = IpAddress: 10.255.0.2
.1.3.6.1.2.1.14.10.1.3.10.0.0.6.0 = IpAddress: 10.255.0.6
TXT;

$rows = OspfNeighborParser::parse('10101', $stateWalk, $rtridWalk, '10.255.0.1');

// Nur die zwei VOLL adjazenten Nachbarn — init und twoWay fallen raus.
check('nur full-Nachbarn (Anzahl)', count($rows), 2);
check('init(3) ausgeschlossen',   nbrFor($rows, '10.0.0.9'),  null);
check('twoWay(4) ausgeschlossen', nbrFor($rows, '10.0.0.13'), null);

$n2 = nbrFor($rows, '10.0.0.2');
check('Nachbar-IP aus Index',   $n2['nbr_ip'] ?? null,       '10.0.0.2');
check('Router-ID aus rtrid-Walk', $n2['nbr_rtr_id'] ?? null, '10.255.0.2');
check('Zustand = full',         $n2['state'] ?? null,        8);
check('eigener Router-ID durchgereicht', $n2['local_rtr_id'] ?? null, '10.255.0.1');
check('hostid durchgereicht',   $n2['hostid'] ?? null,       '10101');

// Nachbar OHNE Router-ID-Walk -> bleibt Nachbar, Router-ID leer.
$rowsNoRtr = OspfNeighborParser::parse('10101', $stateWalk, '', '');
$m2 = nbrFor($rowsNoRtr, '10.0.0.6');
check('ohne rtrid-Walk: Nachbar bleibt', $m2['nbr_ip'] ?? null, '10.0.0.6');
check('ohne rtrid-Walk: Router-ID leer', $m2['nbr_rtr_id'] ?? null, '');

// Kaputte IP im Index (Oktett > 255) ist kein Nachbar.
$badWalk = ".1.3.6.1.2.1.14.10.1.6.10.0.0.300.0 = INTEGER: 8\n";
check('Oktett > 255 -> kein Nachbar', OspfNeighborParser::parse('1', $badWalk), []);

// Leerer Walk -> leer.
check('leerer Walk -> []', OspfNeighborParser::parse('1', ''), []);

// Doppelter Index -> einmal.
$dupWalk = <<<TXT
.1.3.6.1.2.1.14.10.1.6.10.0.0.2.0 = INTEGER: 8
.1.3.6.1.2.1.14.10.1.6.10.0.0.2.0 = INTEGER: 8
TXT;
check('Doppel-Index -> einmal', count(OspfNeighborParser::parse('1', $dupWalk)), 1);

// Unnumbered-OSPF: NbrIP 0.0.0.0, AddressLessIndex (Oktett 5) = ifIndex. Zwei
// addresslose Nachbarn aus zwei Interfaces. 0.0.0.0 ist KEINE Adresse -> nbr_ip
// leer, sonst fielen downstream alle auf EINEN Geist ospfghost_0.0.0.0 zusammen.
// Trotzdem bleiben die beiden getrennt (verschiedener AddressLessIndex), und
// mit rtrid-Walk traegt jeder seine eigene Router-ID.
$unWalk = <<<TXT
.1.3.6.1.2.1.14.10.1.6.0.0.0.0.7 = INTEGER: 8
.1.3.6.1.2.1.14.10.1.6.0.0.0.0.12 = INTEGER: 8
TXT;
$unRtr = <<<TXT
.1.3.6.1.2.1.14.10.1.3.0.0.0.0.7 = IpAddress: 10.255.0.7
.1.3.6.1.2.1.14.10.1.3.0.0.0.0.12 = IpAddress: 10.255.0.12
TXT;
$un = OspfNeighborParser::parse('10101', $unWalk, $unRtr, '10.255.0.1');
check('unnumbered: beide Nachbarn getrennt', count($un), 2);
check('unnumbered: nbr_ip addresslos (leer)', $un[0]['nbr_ip'] ?? null, '');
check('unnumbered: 0.0.0.0 NICHT als IP gefuehrt', nbrFor($un, '0.0.0.0'), null);
$rids = array_map(static function (array $r): string { return $r['nbr_rtr_id']; }, $un);
sort($rids);
check('unnumbered: beide Router-IDs erhalten', $rids, ['10.255.0.12', '10.255.0.7']);

// Unnumbered OHNE rtrid-Walk: addresslos UND ohne Router-ID -> Nachbar bleibt
// (ehrliche Zaehlung), ohne jede Identitaet; faellt NICHT auf 0.0.0.0 zusammen.
$unNo = OspfNeighborParser::parse('10101', $unWalk, '', '');
check('unnumbered ohne rtrid: beide getrennt', count($unNo), 2);
check('unnumbered ohne rtrid: nbr_ip leer', $unNo[0]['nbr_ip'] ?? null, '');
check('unnumbered ohne rtrid: Router-ID leer', $unNo[0]['nbr_rtr_id'] ?? null, '');

echo "\n";
if ($failures > 0) {
    fwrite(STDERR, "✖ {$failures} Fehlschlag(e).\n");
    exit(1);
}
echo "✓ OspfNeighborParser: Index -> Nachbar-IP, full-only, Router-ID verknuepft.\n";
