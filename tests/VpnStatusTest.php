<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\VpnStatus (VPN-Overlay Inkrement 2).
 *
 * Zwei Regeln, die ein Diff nicht verraet, wenn sie kippen:
 *  - fold(): Praezedenz down > up > unknown, assoziativ und
 *    reihenfolgeunabhaengig (eine halb offene Leitung ist rot). Gegenprobe in
 *    BEIDEN Richtungen, sonst zeigte ein umgedrehtes up > down einen halben
 *    Ausfall still gruen.
 *  - map(): numerisch-tolerant, damit ein Float-Item ("1.0000") gegen ["1"]
 *    nicht faelschlich down wird; ohne Wert bleibt es unknown (faerbt nicht).
 *
 * Laeuft ohne DB/Session/HTTP/Zabbix — nur PHP.
 *
 * Aufruf:  php tests/VpnStatusTest.php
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

use Modules\NetworkTopology\Topology\VpnStatus;

$failures = 0;
function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) { $failures++; }
    printf("  [%s] %-56s got=%-10s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what, var_export($got, true), var_export($want, true));
}

// ── fold(): Praezedenz down > up > unknown ─────────────────────────────────
echo "\n  VpnStatus::fold\n\n";
check('unknown + unknown = unknown',    VpnStatus::fold('unknown', 'unknown'), 'unknown');
check('leere Lesung aendert nichts',    VpnStatus::fold('unknown', ''),        'unknown');
check('up ueber unknown',               VpnStatus::fold('unknown', 'up'),      'up');
check('up + leer bleibt up',            VpnStatus::fold('up', ''),             'up');
check('down ueber up (A)',              VpnStatus::fold('up', 'down'),         'down');
check('down ueber up (B, andere Reihenfolge)', VpnStatus::fold('down', 'up'), 'down');
check('down ueber unknown',             VpnStatus::fold('unknown', 'down'),    'down');
check('down bleibt down',               VpnStatus::fold('down', ''),           'down');

// ── map(): Wert gegen Up-Menge, numerisch-tolerant ─────────────────────────
echo "\n  VpnStatus::map\n\n";
check('null -> unknown',                VpnStatus::map(null, ['1']),           'unknown');
check('leerer String -> unknown',       VpnStatus::map('', ['1']),             'unknown');
check('Default up=1: Wert 1 -> up',     VpnStatus::map('1', ['1']),            'up');
check('ifOperStatus down=2 -> down',    VpnStatus::map('2', ['1']),            'down');
check('Float 1.0000 gegen [1] -> up',   VpnStatus::map('1.0000', ['1']),       'up');
check('Float 0.0 gegen [1] -> down',    VpnStatus::map('0.0', ['1']),          'down');
check('String-Menge: connected -> up',  VpnStatus::map('connected', ['connected', 'up']), 'up');
check('String-Menge: anderer Wert -> down', VpnStatus::map('stale', ['connected']), 'down');
check('Leerraum um den Wert -> up',     VpnStatus::map(' 1 ', ['1']),          'up');
check('leere Up-Menge -> unknown (nicht down)', VpnStatus::map('1', []),       'unknown');

// ── upSet(): Makro -> Up-Menge ─────────────────────────────────────────────
echo "\n  VpnStatus::upSet\n\n";
check('leer -> Default [1]',            VpnStatus::upSet(''),                  ['1']);
check('nur Leerraum -> Default [1]',    VpnStatus::upSet('  '),                ['1']);
check('kommagetrennt, getrimmt',        VpnStatus::upSet('1, connected ,up'),  ['1', 'connected', 'up']);
check('leere Teile fallen raus',        VpnStatus::upSet('1,,,2'),             ['1', '2']);

echo "\n", $failures === 0
    ? "=== ALLE TESTS PASS ===\n"
    : "=== {$failures} TEST(S) FEHLGESCHLAGEN ===\n";
