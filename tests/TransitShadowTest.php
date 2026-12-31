<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\TransitShadow.
 *
 * Die heikle Aussage ist „einseitig hinter einer transparenten Bridge" gegen
 * „zwei echte Switches an einem Unmanaged-Hub". Beide zeigen Fan-out am Port;
 * nur der erste darf STARK gedaempft werden (FDB-Transit UND eine beidseitig
 * bestaetigte Geschwister-Kante am Port). Faellt diese Unterscheidung, wird aus
 * einem echten Hub-Segment faelschlich ein Geist. Genau das faengt dieser Test.
 * Dazu: die echte Anbindung (AP) wird NIE gedaempft, Tag/manuelle Links
 * gewinnen, und der Port-Join haelt verschiedene Schreibweisen zusammen. Alle
 * Werte sind erfunden.
 *
 * Laeuft ohne DB/Session/HTTP/Zabbix — nur PHP.
 *
 * Aufruf:  php tests/TransitShadowTest.php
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

use Modules\NetworkTopology\Topology\TransitShadow;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-56s got=%-20s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what,
        var_export($got, true), var_export($want, true));
}

// Hilfskonstruktoren fuer Kanten in der FERTIGEN Form (wie NetworkTopologyData
// sie nach dem LldpEdgeBuilder haelt: src/reporters als Liste, confirmed bool).
function lldp(string $id, string $from, string $to, array $reporters,
             array $ports, bool $confirmed, array $src = ['lldp']): array {
    return ['id' => $id, 'from' => $from, 'to' => $to,
            'src' => $src, 'reporters' => $reporters,
            'ports' => $ports, 'confirmed' => $confirmed];
}

// Shadow-Tier einer Kante nach id finden.
function tierOf(array $res, string $id): string {
    foreach ($res['edges'] as $e) {
        if (($e['id'] ?? '') === $id) {
            return (string) ($e['transit_shadow'] ?? '');
        }
    }
    return '__missing__';
}
function viaOf(array $res, string $id): string {
    foreach ($res['edges'] as $e) {
        if (($e['id'] ?? '') === $id) {
            return (string) ($e['shadow_via'] ?? '');
        }
    }
    return '__missing__';
}

// Hostids: sw = Switch, ap = Wave-AP, s1/s2 = Nano-Subscriber.
$SW = '100'; $AP = '200'; $S1 = '301'; $S2 = '302';
$PORT = 'Gi1/0/5';   // der eine Switch-Port, an dem alles haengt

// ── Szenario 1: Wave-Fan-out, FDB-Transit vorhanden ────────────────────────
// Switch meldet AP (beidseitig: AP meldet Switch zurueck) + sub1 + sub2
// (einseitig) alle auf Gi1/0/5. Der Port traegt FDB-Transit. Erwartung:
// sub1/sub2 STARK gedaempft, shadow_via = AP; die AP-Kante unangetastet.
echo "Szenario 1: Wave-Fan-out mit FDB-Transit (strong + via=AP)\n";
$edges = [
    lldp('e_ap', $SW, $AP, [$SW, $AP], [$SW => $PORT, $AP => 'eth0'], true),
    lldp('e_s1', $SW, $S1, [$SW],      [$SW => $PORT], false),
    lldp('e_s2', $SW, $S2, [$SW],      [$SW => $PORT], false),
];
$transit = [$SW => [$PORT => true]];
$res = TransitShadow::mark($edges, $transit);
check('sub1 strong',          tierOf($res, 'e_s1'), 'strong');
check('sub2 strong',          tierOf($res, 'e_s2'), 'strong');
check('sub1 via = AP',        viaOf($res, 'e_s1'),  $AP);
check('AP never shadowed',    tierOf($res, 'e_ap'), '');
check('stats strong=2',       $res['stats']['strong'], 2);
check('stats weak=0',         $res['stats']['weak'],   0);
check('stats fanout_ports=1', $res['stats']['fanout_ports'], 1);

// ── Szenario 2: Fan-out OHNE FDB-Transit -> nur schwach ─────────────────────
// Dieselbe LLDP-Sicht, aber keine FDB-Daten. Ohne Transit-Beleg darf nur
// schwach gedaempft werden (markieren/dimmen, nie kollabieren).
echo "\nSzenario 2: Fan-out ohne FDB-Transit (nur weak)\n";
$res = TransitShadow::mark($edges, []);
check('sub1 weak',      tierOf($res, 'e_s1'), 'weak');
check('sub2 weak',      tierOf($res, 'e_s2'), 'weak');
check('AP untouched',   tierOf($res, 'e_ap'), '');
check('stats strong=0', $res['stats']['strong'], 0);
check('stats weak=2',   $res['stats']['weak'],   2);

// ── Szenario 3: Zwei echte Switches am Unmanaged-Hub ────────────────────────
// Fan-out + FDB-Transit, ABER keine beidseitig bestaetigte Geschwister-Kante
// (beide einseitig). Das ist der Falsch-positiv-Fall: NICHT strong, hoechstens
// weak, und kein shadow_via (es gibt keine echte Anbindung zum Umhaengen).
echo "\nSzenario 3: Unmanaged-Hub, beide einseitig (weak, kein via)\n";
$hub = [
    lldp('h1', $SW, $S1, [$SW], [$SW => $PORT], false),
    lldp('h2', $SW, $S2, [$SW], [$SW => $PORT], false),
];
$res = TransitShadow::mark($hub, [$SW => [$PORT => true]]);
check('hub1 weak not strong', tierOf($res, 'h1'), 'weak');
check('hub2 weak not strong', tierOf($res, 'h2'), 'weak');
check('hub1 via empty',       viaOf($res, 'h1'),  '');
check('stats strong=0',       $res['stats']['strong'], 0);

// ── Szenario 4: Einzelner Nachbar am Port -> kein Fan-out ───────────────────
echo "\nSzenario 4: ein Nachbar am Port (unangetastet)\n";
$single = [ lldp('only', $SW, $AP, [$SW], [$SW => $PORT], false) ];
$res = TransitShadow::mark($single, [$SW => [$PORT => true]]);
check('single untouched',     tierOf($res, 'only'), '');
check('stats fanout_ports=0', $res['stats']['fanout_ports'], 0);

// ── Szenario 5: Tag/manueller Link gewinnt ──────────────────────────────────
// sub1 traegt zusaetzlich eine Tag-Marke (Betreiber hat nt:uplink gesetzt).
// Diese Kante darf NIE gedaempft werden — und zaehlt auch nicht als Fan-out-
// Mitglied, sodass die AP+sub2-Lage sauber bleibt.
echo "\nSzenario 5: Tag-Marke auf sub1 (nie gedaempft)\n";
$tagged = [
    lldp('t_ap', $SW, $AP, [$SW, $AP], [$SW => $PORT, $AP => 'eth0'], true),
    lldp('t_s1', $SW, $S1, [$SW],      [$SW => $PORT], false, ['lldp', 'tag']),
    lldp('t_s2', $SW, $S2, [$SW],      [$SW => $PORT], false),
];
$res = TransitShadow::mark($tagged, [$SW => [$PORT => true]]);
check('tagged sub1 untouched', tierOf($res, 't_s1'), '');
check('sub2 still strong',     tierOf($res, 't_s2'), 'strong');

// ── Szenario 6: Nicht-LLDP-Kante (FDB) wird nicht angefasst ─────────────────
echo "\nSzenario 6: FDB-Kante bleibt unberuehrt\n";
$mixed = [
    lldp('m_ap', $SW, $AP, [$SW, $AP], [$SW => $PORT, $AP => 'eth0'], true),
    lldp('m_s1', $SW, $S1, [$SW],      [$SW => $PORT], false),
    // FDB-Kante am selben Port — src ['fdb'], darf nicht als Shadow markiert
    // werden (diese Klasse fasst nur LLDP/CDP an).
    ['id' => 'm_fdb', 'from' => $SW, 'to' => $S2, 'src' => ['fdb'],
     'reporters' => [$SW], 'ports' => [$SW => $PORT], 'confirmed' => false],
];
$res = TransitShadow::mark($mixed, [$SW => [$PORT => true]]);
check('fdb edge untouched', tierOf($res, 'm_fdb'), '');
// sub1 ist jetzt der einzige LLDP-Shadow-Kandidat am Port; mit AP (confirmed)
// gibt es ein bestaetigtes Geschwister -> Fan-out (AP + sub1) -> strong.
check('lldp sub1 strong',   tierOf($res, 'm_s1'), 'strong');

// ── Szenario 7: Port-Schreibweise FDB != LLDP, Join haelt trotzdem ──────────
// FDB meldet den Transit-Port als "GigabitEthernet1/0/5", LLDP als "Gi1/0/5".
// normPort() muss beide auf denselben Schluessel bringen, sonst bliebe es weak.
echo "\nSzenario 7: Port-Join ueber Schreibweisen (strong trotz Gi vs GigabitEthernet)\n";
$spell = [
    lldp('w_ap', $SW, $AP, [$SW, $AP], [$SW => 'Gi1/0/5', $AP => 'eth0'], true),
    lldp('w_s1', $SW, $S1, [$SW],      [$SW => 'Gi1/0/5'], false),
    lldp('w_s2', $SW, $S2, [$SW],      [$SW => 'Gi1/0/5'], false),
];
$res = TransitShadow::mark($spell, [$SW => ['GigabitEthernet1/0/5' => true]]);
check('sub1 strong via spelling-join', tierOf($res, 'w_s1'), 'strong');

echo "\n" . ($failures === 0 ? "ALLE TESTS GRUEN\n" : "$failures FEHLER\n");
exit($failures === 0 ? 0 : 1);
