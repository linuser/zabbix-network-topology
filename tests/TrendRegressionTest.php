<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\TrendRegression.
 *
 * Prueft den Kleinste-Quadrate-Fit + R^2, der beiden Forecast-Tabs
 * (Capacity bps, Resource %) zugrunde liegt. Die erwarteten Werte sind von
 * Hand gerechnet, damit der Test die Mathematik pinnt, nicht sich selbst.
 *
 * Laeuft ohne DB/Session/HTTP/Zabbix — nur PHP.  Aufruf: php tests/TrendRegressionTest.php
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

use Modules\NetworkTopology\Topology\TrendRegression;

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

/** Float-Vergleich mit Toleranz. */
function approx(string $what, float $got, float $want, float $eps = 1e-9): void {
    global $failures;
    if (abs($got - $want) <= $eps) {
        echo "  [PASS] $what\n";
    } else {
        $failures++;
        fwrite(STDERR, "  [FAIL] $what\n    got=$got\n    want=$want\n");
    }
}

echo "\n  TrendRegression — Kleinste-Quadrate + R^2\n\n";

// 1) Perfekte steigende Gerade: clocks 0..300s, Werte 0..300 -> slope 1/s.
$f = TrendRegression::fit([0 => 0, 100 => 100, 200 => 200, 300 => 300], 4);
check('steigend: nicht null',   $f !== null, true);
approx('steigend: slope 1.0/s', $f['slope'], 1.0);
approx('steigend: intercept 0', $f['intercept'], 0.0);
check('steigend: t0 0',         $f['t0'], 0);
check('steigend: n 4',          $f['n'], 4);
approx('steigend: R^2 = 1',     $f['r2'], 1.0);

// 2) Perfekt fallende Gerade -> slope negativ, R^2 = 1.
$f2 = TrendRegression::fit([0 => 300, 100 => 200, 200 => 100, 300 => 0], 4);
approx('fallend: slope -1.0/s', $f2['slope'], -1.0);
approx('fallend: intercept 300', $f2['intercept'], 300.0);
approx('fallend: R^2 = 1',      $f2['r2'], 1.0);

// 3) Konstante Werte: flache Gerade trifft konstante Punkte exakt -> slope 0,
//    R^2 = 1 (SS_tot ~ 0 -> die Gerade ist trivial perfekt).
$f3 = TrendRegression::fit([0 => 50, 100 => 50, 200 => 50], 3);
approx('konstant: slope 0',     $f3['slope'], 0.0);
approx('konstant: intercept 50', $f3['intercept'], 50.0);
approx('konstant: R^2 = 1',     $f3['r2'], 1.0);

// 4) Verrauscht, von Hand gerechnet: x=0..3, y=[1,2,3,2].
//    slope=0.4, intercept=1.4, SS_tot=2, SS_res=1.2 -> R^2 = 0.4.
$f4 = TrendRegression::fit([0 => 1, 1 => 2, 2 => 3, 3 => 2], 4);
approx('verrauscht: slope 0.4', $f4['slope'], 0.4);
approx('verrauscht: intercept 1.4', $f4['intercept'], 1.4);
check('verrauscht: R^2 = 0.4 (gerundet)', $f4['r2'], 0.4);

// 5) Zu wenige Punkte fuer die Mindestzahl -> null.
check('zu wenige Punkte: null', TrendRegression::fit([0 => 1, 10 => 2, 20 => 3], 4), null);

// 6) Genau die Mindestzahl -> nicht null (Grenzfall).
check('genau MIN: nicht null',  TrendRegression::fit([0 => 1, 10 => 2, 20 => 3], 3) !== null, true);

// 7) R^2 wird auf 3 Stellen gerundet (und bleibt in [0,1]).
$f7 = TrendRegression::fit([0 => 0, 1 => 1, 2 => 1, 3 => 2, 4 => 2, 5 => 4], 4);
check('R^2 gerundet auf 3 Stellen', $f7['r2'] === round($f7['r2'], 3), true);
check('R^2 in [0,1]', $f7['r2'] >= 0.0 && $f7['r2'] <= 1.0, true);

// 8) Werte werden nach clock sortiert, egal in welcher Reihenfolge sie kommen.
$f8 = TrendRegression::fit([300 => 300, 0 => 0, 200 => 200, 100 => 100], 4);
check('unsortierte Eingabe: t0 0',   $f8['t0'], 0);
approx('unsortierte Eingabe: slope', $f8['slope'], 1.0);

echo "\n";
if ($failures === 0) {
    echo "=== ALLE TESTS PASS ===\n";
} else {
    fwrite(STDERR, "=== $failures FEHLER ===\n");
    exit(1);
}
