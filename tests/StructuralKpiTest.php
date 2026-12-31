<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\StructuralKpi.
 *
 * Verdichtet die Proxy-Perspektive zu zwei alarmierbaren Zahlen: wie viele
 * Hosts hinter einem offline-Proxy haengen (blinder Fleck aus Sicht der
 * Zentrale) und wie viele verschiedene Richtungen das betrifft. Die Fallen:
 *   - null (unbekannt / direkt am Server) ist NICHT blind, nur false ist es;
 *   - blind_sites zaehlt verschiedene Proxys, nicht Hosts (ein toter Proxy mit
 *     fuenf Hosts = 5 blind_hosts, 1 blind_site);
 *   - Proxy-Gruppen zaehlen getrennt von Einzel-Proxys gleichen Namens.
 *
 * Laeuft ohne DB/Session/HTTP/Zabbix — nur PHP.
 * Aufruf:  php tests/StructuralKpiTest.php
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

use Modules\NetworkTopology\Topology\StructuralKpi;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-52s got=%-10s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what,
        var_export($got, true), var_export($want, true));
}

// blindSpots() liefert jetzt zusaetzlich blind_detail (der Alarmtext). Die
// bestehenden Zaehl-Checks interessiert nur hosts/sites — ueber counts()
// kapseln, damit sie unberuehrt bleiben; blind_detail prueft Abschnitt 8.
function counts(array $r): array {
    return ['blind_hosts' => $r['blind_hosts'], 'blind_sites' => $r['blind_sites']];
}

// ── 1. Leer / nur gesunde / direkt am Server ──────────────────────────────
check('leer -> 0/0',        counts(StructuralKpi::blindSpots([])),         ['blind_hosts' => 0, 'blind_sites' => 0]);
check('alle online -> 0/0', counts(StructuralKpi::blindSpots([
    ['proxy_online' => true, 'proxy_name' => 'prx-a'],
    ['proxy_online' => true, 'proxy_name' => 'prx-b'],
])), ['blind_hosts' => 0, 'blind_sites' => 0]);
// null = unbekannt oder direkt am Server -> NICHT blind.
check('null zaehlt nicht',  counts(StructuralKpi::blindSpots([
    ['proxy_online' => null],
    ['host' => 'ohne Feld'],
])), ['blind_hosts' => 0, 'blind_sites' => 0]);

// ── 2. Ein toter Proxy mit mehreren Hosts = viele Hosts, EINE Richtung ─────
check('1 toter Proxy, 3 Hosts -> 3h/1s', counts(StructuralKpi::blindSpots([
    ['proxy_online' => false, 'proxy_name' => 'prx-site1'],
    ['proxy_online' => false, 'proxy_name' => 'prx-site1'],
    ['proxy_online' => false, 'proxy_name' => 'prx-site1'],
    ['proxy_online' => true,  'proxy_name' => 'prx-core'],
])), ['blind_hosts' => 3, 'blind_sites' => 1]);

// ── 3. Zwei verschiedene tote Proxys -> zwei Richtungen ────────────────────
check('2 tote Proxys -> 2h/2s', counts(StructuralKpi::blindSpots([
    ['proxy_online' => false, 'proxy_name' => 'prx-a'],
    ['proxy_online' => false, 'proxy_name' => 'prx-b'],
])), ['blind_hosts' => 2, 'blind_sites' => 2]);

// ── 4. Proxy-Gruppe offline (proxy_group_online) ──────────────────────────
check('tote Gruppe -> 2h/1s', counts(StructuralKpi::blindSpots([
    ['proxy_group_online' => false, 'proxy_group_name' => 'pg-nord'],
    ['proxy_group_online' => false, 'proxy_group_name' => 'pg-nord'],
])), ['blind_hosts' => 2, 'blind_sites' => 1]);

// ── 5. Gruppe und Einzel-Proxy gleichen Namens zaehlen GETRENNT ───────────
check('Proxy + Gruppe gleicher Name -> 2h/2s', counts(StructuralKpi::blindSpots([
    ['proxy_online' => false, 'proxy_name' => 'nord'],
    ['proxy_group_online' => false, 'proxy_group_name' => 'nord'],
])), ['blind_hosts' => 2, 'blind_sites' => 2]);

// ── 6. Blinder Host ohne Proxy-Namen zaehlt als Host, nicht als Richtung ──
check('blind ohne Namen -> 1h/0s', counts(StructuralKpi::blindSpots([
    ['proxy_online' => false],
])), ['blind_hosts' => 1, 'blind_sites' => 0]);

// ── 7. Proxy gewinnt vor Gruppe (Host hat beide Felder, Proxy false) ──────
// Ein Host wird von EINER Richtung ueberwacht; faellt die (Proxy), zaehlt die,
// nicht zusaetzlich die Gruppe — sonst doppelte Zaehlung desselben Hosts.
check('Proxy-Feld hat Vorrang -> 1h/1s', counts(StructuralKpi::blindSpots([
    ['proxy_online' => false, 'proxy_name' => 'prx-a',
     'proxy_group_online' => false, 'proxy_group_name' => 'pg-x'],
])), ['blind_hosts' => 1, 'blind_sites' => 1]);

// ── 8. blind_detail: WELCHE Richtungen, Host-Zahl dahinter, bestes zuerst ──
check('detail leer', StructuralKpi::blindSpots([])['blind_detail'], []);
// ein toter Proxy, drei Hosts -> eine Richtung mit hosts=3
check('detail 1 Proxy/3 Hosts', StructuralKpi::blindSpots([
    ['proxy_online' => false, 'proxy_name' => 'prx-site1'],
    ['proxy_online' => false, 'proxy_name' => 'prx-site1'],
    ['proxy_online' => false, 'proxy_name' => 'prx-site1'],
])['blind_detail'], [['site' => 'prx-site1', 'hosts' => 3]]);
// Sortierung: meiste Hosts zuerst (prx-b=2 vor prx-a=1), Gruppe mit "grp:"-Praefix
check('detail sortiert, bestes zuerst', StructuralKpi::blindSpots([
    ['proxy_online' => false, 'proxy_name' => 'prx-a'],
    ['proxy_online' => false, 'proxy_name' => 'prx-b'],
    ['proxy_online' => false, 'proxy_name' => 'prx-b'],
    ['proxy_group_online' => false, 'proxy_group_name' => 'pg-nord'],
])['blind_detail'], [
    ['site' => 'prx-b', 'hosts' => 2],
    ['site' => 'grp:pg-nord', 'hosts' => 1],
    ['site' => 'prx-a', 'hosts' => 1],
]);

echo "\n";
if ($failures > 0) {
    fwrite(STDERR, "✖ {$failures} Fehlschlag(e).\n");
    exit(1);
}
echo "✓ StructuralKpi: blinde Flecken -> Hosts + Richtungen, null != blind.\n";
