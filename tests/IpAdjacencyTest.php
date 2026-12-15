<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\IpAdjacency — L3-Nachbarschaft aus ARP, der letzte
 * Schnitt des §71-Blocks. Die Fallen, die der konservative Zuschnitt abfaengt:
 *   - eine Kante entsteht NUR, wenn die ARP-MAC einem anderen UEBERWACHTEN Host
 *     gehoert (Eigen-MAC); Endgeraete-MACs (der ARP-Laerm) fallen raus;
 *   - beide kennen einander -> EINE Kante (mutual), sonst einseitig;
 *   - ein Paar, das LLDP/CDP/FDB/OSPF/BGP schon deckt, wird NICHT gezeichnet;
 *   - eine mehrdeutige Eigen-MAC (zwei Hosts behaupten sie) wird ausgelassen;
 *   - ein Melder ausserhalb des Scopes erzeugt nichts.
 *
 * ALLE IPs/MACs ERFUNDEN (Doku-Bereiche / aa:bb:cc). Laeuft ohne DB/Session —
 * nur PHP. Aufruf:  php tests/IpAdjacencyTest.php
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

use Modules\NetworkTopology\Topology\IpAdjacency;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $g = var_export($got, true);
    $w = var_export($want, true);
    if ($g === $w) {
        echo "  [PASS] $what\n";
    } else {
        echo "  [FAIL] $what\n         got:  $g\n         want: $w\n";
        $failures++;
    }
}

// Eigen-MACs der ueberwachten Hosts (hostid => [mac, ...]), wie host_self_mac.
$selfMac = [
    '100' => ['aa:bb:cc:00:00:01'],   // fw-a
    '200' => ['aa:bb:cc:00:00:02'],   // nas-b
    '300' => ['aa:bb:cc:00:00:03'],   // rtr-c
];
$visible = ['100' => true, '200' => true, '300' => true];

// ---------------------------------------------------------------------------
// 1) Beidseitig: die Firewall (100) kennt die NAS-MAC, die NAS (200) kennt die
//    Firewall-MAC -> EINE Kante, ip-mutual.
// ---------------------------------------------------------------------------
$arpMutual = [
    '100' => ['192.0.2.20' => 'aa:bb:cc:00:00:02', '192.0.2.99' => 'aa:bb:cc:ff:ff:ff'],  // +Endgeraet-MAC (Laerm)
    '200' => ['192.0.2.10' => 'aa:bb:cc:00:00:01'],
];
$r1 = IpAdjacency::build($arpMutual, $selfMac, [], $visible);
check('mutual: genau eine Kante', count($r1['edges']), 1);
check('mutual: inferred=1', $r1['inferred'], 1);
check('mutual: Paar 100|200', $r1['edges'][0]['from'] . '|' . $r1['edges'][0]['to'], '100|200');
check('mutual: confidence ip-mutual', $r1['edges'][0]['confidence'], 'ip-mutual');
check('mutual: confirmed=true', $r1['edges'][0]['confirmed'], true);
check('mutual: _type ip', $r1['edges'][0]['_type'], 'ip');
check('mutual: src=[ip]', $r1['edges'][0]['src'], ['ip']);
check('mutual: Endgeraet-MAC erzeugt KEINE Kante (Laerm raus)', count($r1['edges']), 1);

// ---------------------------------------------------------------------------
// 2) Einseitig: nur die Firewall kennt die NAS-MAC -> eine Kante, Reporter 100.
// ---------------------------------------------------------------------------
$arpOne = [
    '100' => ['192.0.2.20' => 'aa:bb:cc:00:00:02'],
    '200' => ['192.0.2.50' => 'aa:bb:cc:ee:ee:ee'],   // nur Endgeraet -> nichts
];
$r2 = IpAdjacency::build($arpOne, $selfMac, [], $visible);
check('one-sided: eine Kante', count($r2['edges']), 1);
check('one-sided: confidence ip-one-sided', $r2['edges'][0]['confidence'], 'ip-one-sided');
check('one-sided: confirmed=false', $r2['edges'][0]['confirmed'], false);
check('one-sided: Reporter 100', $r2['edges'][0]['reporter'], '100');

// ---------------------------------------------------------------------------
// 3) Reiner Laerm: ARP voller Endgeraet-MACs, keine davon ein ueberwachter
//    Host -> keine Kante. Das ist der ganze Punkt des Zuschnitts.
// ---------------------------------------------------------------------------
$arpNoise = [
    '100' => [
        '192.0.2.31' => 'aa:bb:cc:11:11:11',
        '192.0.2.32' => 'aa:bb:cc:22:22:22',
        '192.0.2.33' => 'aa:bb:cc:33:33:33',
    ],
];
$r3 = IpAdjacency::build($arpNoise, $selfMac, [], $visible);
check('noise: keine Kante', count($r3['edges']), 0);

// ---------------------------------------------------------------------------
// 4) Schon gedecktes Paar: LLDP deckt 100|200 -> ARP zeichnet nicht doppelt.
// ---------------------------------------------------------------------------
$r4 = IpAdjacency::build($arpMutual, $selfMac, ['100|200' => true], $visible);
check('existing: gedecktes Paar uebersprungen', count($r4['edges']), 0);

// ---------------------------------------------------------------------------
// 5) Selbst-Treffer: ein Router hat seine EIGENE MAC in der ARP-Tabelle
//    (kommt vor) -> keine Kante auf sich selbst.
// ---------------------------------------------------------------------------
$arpSelf = ['100' => ['192.0.2.10' => 'aa:bb:cc:00:00:01']];
$r5 = IpAdjacency::build($arpSelf, $selfMac, [], $visible);
check('self: keine Selbst-Kante', count($r5['edges']), 0);

// ---------------------------------------------------------------------------
// 6) Mehrdeutige Eigen-MAC: zwei Hosts behaupten dieselbe MAC -> diese MAC
//    faellt aus der Besitzer-Map, ein ARP-Treffer darauf erzeugt nichts.
// ---------------------------------------------------------------------------
$selfAmbig = [
    '100' => ['aa:bb:cc:00:00:01'],
    '200' => ['aa:bb:cc:00:00:01'],   // Kollision
    '300' => ['aa:bb:cc:00:00:03'],
];
$arpAmbig = ['300' => ['192.0.2.10' => 'aa:bb:cc:00:00:01']];
$r6 = IpAdjacency::build($arpAmbig, $selfAmbig, [], $visible);
check('ambiguous: mehrdeutige MAC erzeugt keine Kante', count($r6['edges']), 0);

// ---------------------------------------------------------------------------
// 7) Melder ausserhalb des Scopes: 999 ist nicht sichtbar -> nichts.
// ---------------------------------------------------------------------------
$arpScope = ['999' => ['192.0.2.20' => 'aa:bb:cc:00:00:02']];
$r7 = IpAdjacency::build($arpScope, $selfMac, [], $visible);
check('scope: unsichtbarer Melder -> nichts', count($r7['edges']), 0);

// ---------------------------------------------------------------------------
// 8) Ziel ausserhalb des Scopes: 300 nicht sichtbar, obwohl seine MAC bekannt.
// ---------------------------------------------------------------------------
$arpTgt = ['100' => ['192.0.2.30' => 'aa:bb:cc:00:00:03']];
$r8 = IpAdjacency::build($arpTgt, $selfMac, [], ['100' => true, '200' => true]);
check('scope: unsichtbares Ziel -> nichts', count($r8['edges']), 0);

// ---------------------------------------------------------------------------
// 9) MAC-Schreibweise tolerant: ARP liefert "AA-BB-CC-00-00-02",
//    normalizeMac gleicht beide Seiten ab -> Kante entsteht trotzdem.
// ---------------------------------------------------------------------------
$arpForm = [
    '100' => ['192.0.2.20' => 'AA-BB-CC-00-00-02'],
    '200' => ['192.0.2.10' => 'AABB.CC00.0001'],
];
$r9 = IpAdjacency::build($arpForm, $selfMac, [], $visible);
check('form: abweichende MAC-Schreibweise loest trotzdem auf', count($r9['edges']), 1);
check('form: beidseitig erkannt', $r9['edges'][0]['confidence'], 'ip-mutual');

// ---------------------------------------------------------------------------
// 10) Dreieck: drei Router kennen einander paarweise -> drei Kanten (3 Paare),
//     keine Dubletten.
// ---------------------------------------------------------------------------
$arpTri = [
    '100' => ['192.0.2.20' => 'aa:bb:cc:00:00:02', '192.0.2.30' => 'aa:bb:cc:00:00:03'],
    '200' => ['192.0.2.10' => 'aa:bb:cc:00:00:01', '192.0.2.30' => 'aa:bb:cc:00:00:03'],
    '300' => ['192.0.2.10' => 'aa:bb:cc:00:00:01', '192.0.2.20' => 'aa:bb:cc:00:00:02'],
];
$r10 = IpAdjacency::build($arpTri, $selfMac, [], $visible);
check('triangle: drei Paare, keine Dubletten', count($r10['edges']), 3);
$keys = array_map(static fn($e) => $e['from'] . '|' . $e['to'], $r10['edges']);
sort($keys);
check('triangle: genau die drei Paare', $keys, ['100|200', '100|300', '200|300']);
check('triangle: alle mutual', array_values(array_unique(array_map(static fn($e) => $e['confidence'], $r10['edges']))), ['ip-mutual']);

echo $failures === 0 ? "\nALL PASS\n" : "\n$failures FAILURE(S)\n";
exit($failures === 0 ? 0 : 1);
