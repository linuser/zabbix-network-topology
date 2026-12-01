<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * TrendRegression
 *
 * Kleinste-Quadrate-Geradenfit ueber zeitgekeyte Punkte, plus Bestimmtheitsmass
 * R^2. Das ist die Mathematik hinter beiden Forecast-Tabs:
 * NetworkTopologyCapacityForecast (Link-Auslastung, bps) und
 * NetworkTopologyResourceForecast (CPU/Memory, %). Beide hatten bis 5.6.15 eine
 * eigene private regress() — zweimal dieselbe Formel, einmal MIT R^2 (Resource),
 * einmal OHNE (Capacity), und keine davon testbar, weil sie im HTTP-Controller
 * sass. Hier liegt sie EINMAL, rein und ohne Zabbix, und beide Controller rufen
 * sie auf. Die Jahresprojektion und das domaenenspezifische Clampen (bps hat
 * keine Obergrenze, Prozent schon) bleiben beim jeweiligen Controller.
 *
 * Reine Funktion, kein API-Call, im PHP-Harness testbar.
 */
final class TrendRegression {

    /**
     * Fit value ≈ intercept + slope·(t − t0) an die Punkte.
     *
     * @param array<int,float|int> $points     clock (Unix-s) => Wert; wird ksort-iert
     * @param int                  $min_points  Mindestzahl Punkte, sonst null
     *
     * @return array{slope:float, intercept:float, t0:int, n:int, r2:float}|null
     *   slope in Wert-Einheiten pro Sekunde; der Wert zur Zeit t ist
     *   intercept + slope·(t − t0). r2 ∈ [0,1]: 1 = die Punkte liegen sauber
     *   auf der Geraden, ~0 = Rauschen. null, wenn zu wenige Punkte oder die
     *   x-Werte alle gleich sind (senkrechte Gerade, keine Steigung bestimmbar).
     */
    public static function fit(array $points, int $min_points): ?array {
        $n = count($points);
        if ($n < $min_points) {
            return null;
        }
        ksort($points);
        $t0 = (int) array_key_first($points);

        $sx = $sy = $sxx = $sxy = $syy = 0.0;
        foreach ($points as $clk => $v) {
            $v = (float) $v;
            $x = (float) ($clk - $t0);
            $sx  += $x;
            $sy  += $v;
            $sxx += $x * $x;
            $sxy += $x * $v;
            $syy += $v * $v;
        }

        $den = $n * $sxx - $sx * $sx;
        if ($den == 0.0) {
            return null;    // alle Zeitpunkte gleich -> keine Steigung
        }
        $slope = ($n * $sxy - $sx * $sy) / $den;
        $icept = ($sy - $slope * $sx) / $n;

        // R^2 der Geraden: 1 − SS_res/SS_tot. SS_tot ist die Streuung der
        // y-Werte, SS_res der Rest nach dem Fit. Liegen alle y gleich (SS_tot
        // ~ 0), ist die Gerade trivial perfekt — R^2 = 1 (eine flache Linie
        // trifft konstante Punkte exakt).
        $ss_tot = $syy - $sy * $sy / $n;
        $ss_res = $syy - $icept * $sy - $slope * $sxy;
        $r2 = $ss_tot > 1e-9 ? max(0.0, min(1.0, 1.0 - $ss_res / $ss_tot)) : 1.0;

        return [
            'slope'     => $slope,
            'intercept' => $icept,
            't0'        => $t0,
            'n'         => $n,
            'r2'        => round($r2, 3),
        ];
    }
}
