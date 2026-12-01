<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\StpRootResolver.
 *
 * Prueft die Root-Bridge-Erkennung aus den drei BRIDGE-MIB-Werten
 * (dot1dStpDesignatedRoot, dot1dBaseBridgeAddress, dot1dStpRootCost): ist die
 * eigene Bridge die Wurzel, welche MAC/Prioritaet traegt die Wurzel, wie weit
 * weg liegt sie. Werte erfunden, aber im Format der echten Walk-Ausgabe.
 *
 * Laeuft ohne DB/Session/HTTP/Zabbix — nur PHP.  Aufruf: php tests/StpRootResolverTest.php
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

use Modules\NetworkTopology\Topology\StpRootResolver;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
        fwrite(STDERR, "  [FAIL] $what\n    got=" . var_export($got, true)
            . "\n    want=" . var_export($want, true) . "\n");
    } else {
        echo "  [PASS] $what\n";
    }
}

echo "\n  StpRootResolver — Root-Bridge-Erkennung\n\n";

$ownMac = '02 00 00 38 0F C0';   // eigene Bridge-MAC (wie im Loop-Test)

// 1) Die eigene Bridge IST die Wurzel: Root-ID = Prio 8000 + eigene MAC,
//    Pfadkosten 0.
$r = StpRootResolver::rootInfo('80 00 02 00 00 38 0F C0', $ownMac, 0);
check('eigene = Wurzel: is_root',      $r['is_root'],       true);
check('eigene = Wurzel: root_mac',     $r['root_mac'],      '02:00:00:38:0f:c0');
check('eigene = Wurzel: Prioritaet',   $r['root_priority'], 32768);
check('eigene = Wurzel: Kosten 0',     $r['cost'],          0);

// 2) Nicht die Wurzel: fremde Root-MAC, Pfadkosten > 0.
$r2 = StpRootResolver::rootInfo('80 00 AA BB CC DD EE FF', $ownMac, 20000);
check('fremde Wurzel: is_root false',  $r2['is_root'],      false);
check('fremde Wurzel: root_mac',       $r2['root_mac'],     'aa:bb:cc:dd:ee:ff');
check('fremde Wurzel: Kosten',         $r2['cost'],         20000);

// 3) Der klassische Fehlerfall: ein alter Switch mit Prioritaet 0 hat die
//    Wurzel an sich gezogen. Prio-Prefix 00 00.
$r3 = StpRootResolver::rootInfo('00 00 AA BB CC DD EE FF', $ownMac, 4);
check('Prio 0 zieht Wurzel: Prioritaet', $r3['root_priority'], 0);
check('Prio 0: nicht die eigene',        $r3['is_root'],       false);

// 4) Pfadkosten nicht gemeldet -> null durchgereicht.
$r4 = StpRootResolver::rootInfo('80 00 02 00 00 38 0F C0', $ownMac, null);
check('Kosten null durchgereicht',       $r4['cost'],          null);
check('trotzdem is_root',                $r4['is_root'],       true);

// 5) Tolerant gegen fuehrendes Typ-Label (so, wie die REGEX es evtl. laesst).
$r5 = StpRootResolver::rootInfo('Hex-STRING: 80 00 02 00 00 38 0F C0', 'Hex-STRING: ' . $ownMac, 0);
check('Typ-Label toleriert: is_root',    $r5['is_root'],       true);

// 6) Robust gegen Rand-Leerzeichen und Kleinschreibung (so, wie die
//    REGEX-Extraktion den Wert evtl. laesst). Zabbix rendert OCTET STRINGs
//    leerzeichen-getrennt ("Hex-STRING: 80 00 ..."), nie doppelpunkt-getrennt.
$r6 = StpRootResolver::rootInfo('  80 00 02 00 00 38 0f c0  ', '  ' . $ownMac . ' ', 0);
check('Rand-Leerzeichen/klein: is_root', $r6['is_root'],       true);

// 7) Eigene MAC fehlt: kein is_root-Urteil, aber Wurzel + Kosten bleiben.
$r7 = StpRootResolver::rootInfo('80 00 AA BB CC DD EE FF', '', 15);
check('ohne eigene MAC: is_root false',  $r7['is_root'],       false);
check('ohne eigene MAC: root_mac bleibt', $r7['root_mac'],     'aa:bb:cc:dd:ee:ff');
check('ohne eigene MAC: Kosten bleiben',  $r7['cost'],         15);

// 8) Wurzel-ID fehlt ganz: nichts auszusagen -> null.
$r8 = StpRootResolver::rootInfo('', $ownMac, 0);
check('ohne Wurzel-ID: null',            $r8,                  null);

// 9) Nackte 6-Byte-Root-ohne-Prioritaet: MAC noch nutzbar, Prioritaet null.
$r9 = StpRootResolver::rootInfo('02 00 00 38 0F C0', $ownMac, 0);
check('6-Byte-Root: is_root',            $r9['is_root'],       true);
check('6-Byte-Root: keine Prioritaet',   $r9['root_priority'], null);

echo "\n";
if ($failures === 0) {
    echo "=== ALLE TESTS PASS ===\n";
} else {
    fwrite(STDERR, "=== $failures FEHLER ===\n");
    exit(1);
}
