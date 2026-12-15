<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\OspfEdgeBuilder.
 *
 * Aus OSPF-Nachbar-Records werden typisierte L3-Kanten. Die Fallen:
 *   - Aufloesung ueber Router-ID ZUERST (stabil), IP nur als Fallback;
 *   - beide Enden melden einander -> EINE Kante (mutual), nicht zwei;
 *   - ein Nachbar, der sich nicht auf einen sichtbaren Host aufloesen laesst
 *     (ISP-Peer, fernes Tunnel-Ende), ist kein stiller Verlust: er wird
 *     gezaehlt (unresolved), erzeugt aber keine Kante;
 *   - ein Paar, das LLDP/FDB schon deckt, wird NICHT doppelt gezeichnet.
 *
 * ALLE IPs/IDs ERFUNDEN. Laeuft ohne DB/Session/HTTP — nur PHP.
 * Aufruf:  php tests/OspfEdgeBuilderTest.php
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

use Modules\NetworkTopology\Topology\OspfEdgeBuilder;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-54s got=%-26s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what,
        var_export($got, true), var_export($want, true));
}

// Zwei ueberwachte Router, 100 und 200. Eigene Router-IDs 10.255.0.1 / .2.
$routerIdToHost = ['10.255.0.1' => '100', '10.255.0.2' => '200', '10.255.0.3' => '300'];
$ipToHost       = ['10.0.0.2' => '200', '10.0.0.1' => '100'];
$visible        = ['100' => true, '200' => true, '300' => true];

// ── 1. Beide melden einander per Router-ID -> EINE mutual-Kante ───────────
$both = [
    '100' => [['nbr_ip' => '10.0.0.2', 'nbr_rtr_id' => '10.255.0.2']],
    '200' => [['nbr_ip' => '10.0.0.1', 'nbr_rtr_id' => '10.255.0.1']],
];
$r = OspfEdgeBuilder::build($both, $routerIdToHost, $ipToHost, [], $visible);
check('mutual: genau 1 Kante', count($r['edges']), 1);
check('mutual: from=100',      $r['edges'][0]['from'] ?? null, '100');
check('mutual: to=200',        $r['edges'][0]['to'] ?? null,   '200');
check('mutual: confidence',    $r['edges'][0]['confidence'] ?? null, 'ospf-mutual');
check('mutual: confirmed',     $r['edges'][0]['confirmed'] ?? null,  true);
check('mutual: src ospf',      $r['edges'][0]['src'] ?? null,  ['ospf']);
check('mutual: _type ospf',    $r['edges'][0]['_type'] ?? null, 'ospf');
check('mutual: inferred=1',    $r['inferred'], 1);

// ── 2. Nur 100 meldet 200 -> one-sided, Melder 100 ────────────────────────
$one = ['100' => [['nbr_ip' => '10.0.0.2', 'nbr_rtr_id' => '10.255.0.2']]];
$r = OspfEdgeBuilder::build($one, $routerIdToHost, $ipToHost, [], $visible);
check('one-sided: 1 Kante',    count($r['edges']), 1);
check('one-sided: confidence', $r['edges'][0]['confidence'] ?? null, 'ospf-one-sided');
check('one-sided: reporter',   $r['edges'][0]['reporter'] ?? null, '100');
check('one-sided: confirmed=false', $r['edges'][0]['confirmed'] ?? null, false);

// ── 3. IP-Fallback: keine Router-ID, aber Nachbar-IP matcht ───────────────
$byIp = ['100' => [['nbr_ip' => '10.0.0.2', 'nbr_rtr_id' => '']]];
$r = OspfEdgeBuilder::build($byIp, $routerIdToHost, $ipToHost, [], $visible);
check('ip-fallback: loest auf 200 auf', $r['edges'][0]['to'] ?? null, '200');

// ── 4. Unaufloesbar (ISP-Peer) -> gezaehlt, keine Kante ───────────────────
$ghost = ['100' => [['nbr_ip' => '203.0.113.9', 'nbr_rtr_id' => '203.0.113.9']]];
$r = OspfEdgeBuilder::build($ghost, $routerIdToHost, $ipToHost, [], $visible);
check('unresolved: keine Kante', count($r['edges']), 0);
check('unresolved: gezaehlt',    $r['unresolved'], 1);

// ── 5. Paar schon physisch gedeckt -> keine OSPF-Kante ────────────────────
$existing = ['100|200' => true];
$r = OspfEdgeBuilder::build($both, $routerIdToHost, $ipToHost, $existing, $visible);
check('dedup: LLDP-Paar deckt, 0 OSPF', count($r['edges']), 0);

// ── 6. Self-Match (Nachbar loest auf eigenen Host auf) -> nichts ──────────
$self = ['100' => [['nbr_ip' => '10.0.0.1', 'nbr_rtr_id' => '10.255.0.1']]];
$r = OspfEdgeBuilder::build($self, $routerIdToHost, $ipToHost, [], $visible);
check('self: keine Kante',       count($r['edges']), 0);
check('self: nicht als offen gezaehlt', $r['unresolved'], 0);

// ── 7. Loest auf Host AUSSERHALB des Scopes -> unresolved ─────────────────
$outOfScope = ['100' => [['nbr_ip' => '', 'nbr_rtr_id' => '10.255.0.3']]];
$r = OspfEdgeBuilder::build($outOfScope, $routerIdToHost, $ipToHost, [], ['100' => true]);
check('scope: 300 unsichtbar -> keine Kante', count($r['edges']), 0);
check('scope: als offen gezaehlt', $r['unresolved'], 1);

// ── 8. Ghost-Fernende (§71 Inkrement 3): ferner Peer mit Identitaet ───────
// Derselbe ISP-Peer wie Fall 4: zaehlt unresolved UND erscheint als far_peer,
// mit Router-ID, IP und dem meldenden Host.
$r = OspfEdgeBuilder::build($ghost, $routerIdToHost, $ipToHost, [], $visible);
check('far: ein ferner Peer',       count($r['far_peers']), 1);
check('far: Router-ID uebernommen', $r['far_peers'][0]['rtr_id'] ?? null, '203.0.113.9');
check('far: IP uebernommen',        $r['far_peers'][0]['ip'] ?? null, '203.0.113.9');
check('far: Melder = 100',          $r['far_peers'][0]['reporter'] ?? null, '100');

// ── 9. Zwei eigene Router melden DENSELBEN fernen Peer -> zwei far-Records ─
// (Der Client dedupt zu EINEM Geist mit zwei Kanten; der Builder meldet beide
// Sichtungen, damit die Melder-Liste vollstaendig ist.)
$twoSeers = [
    '100' => [['nbr_ip' => '203.0.113.9', 'nbr_rtr_id' => '203.0.113.9']],
    '200' => [['nbr_ip' => '203.0.113.9', 'nbr_rtr_id' => '203.0.113.9']],
];
$r = OspfEdgeBuilder::build($twoSeers, $routerIdToHost, $ipToHost, [], $visible);
check('far: zwei Sichtungen',  count($r['far_peers']), 2);
check('far: beide Melder da',  [$r['far_peers'][0]['reporter'], $r['far_peers'][1]['reporter']], ['100', '200']);

// ── 10. Ferner Peer OHNE Identitaet -> nur gezaehlt, kein far-Record ───────
// Ein Nachbar ohne Router-ID UND ohne IP hat keine stabile Knoten-Identitaet;
// er bleibt in unresolved, wird aber nicht als Geist gezeichnet.
$noIdent = ['100' => [['nbr_ip' => '', 'nbr_rtr_id' => '']]];
$r = OspfEdgeBuilder::build($noIdent, $routerIdToHost, $ipToHost, [], $visible);
check('far: ohne ID -> 0 far_peers', count($r['far_peers']), 0);
check('far: ohne ID -> trotzdem gezaehlt', $r['unresolved'], 1);

// ── 11. Melder ausserhalb des Scopes -> kein far-Record (Privacy/Scope) ────
// Sieht ein nicht sichtbarer Host den fernen Peer, taucht er nicht auf — der
// Fernende haengt sonst an einem Melder, den die Karte gar nicht zeigt.
$r = OspfEdgeBuilder::build($ghost, $routerIdToHost, $ipToHost, [], ['200' => true]);
check('far: unsichtbarer Melder -> 0 far_peers', count($r['far_peers']), 0);

// Unnumbered-OSPF-Riegel: ein addressloser Nachbar (nbr_ip 0.0.0.0, keine
// Router-ID) darf NIE einen Host matchen — auch nicht, wenn ein Host faelschlich
// 0.0.0.0 als Interface-IP traegt — und wird nicht als Geist mit Pseudo-IP
// gemerkt. Sonst zoege dieser eine Host jeden Unnumbered-Nachbarn an sich, und
// alle fielen auf EINEN Geist ospfghost_0.0.0.0 zusammen.
$addrless = ['100' => [['nbr_ip' => '0.0.0.0', 'nbr_rtr_id' => '']]];
$ipToZero = ['0.0.0.0' => '200'] + $ipToHost;
$r = OspfEdgeBuilder::build($addrless, $routerIdToHost, $ipToZero, [], $visible);
check('unnumbered: 0.0.0.0 matcht keinen Host', count($r['edges']), 0);
check('unnumbered: 0.0.0.0 -> unresolved',      $r['unresolved'], 1);
check('unnumbered: 0.0.0.0 -> kein Geist',      count($r['far_peers']), 0);

echo "\n";
if ($failures > 0) {
    fwrite(STDERR, "✖ {$failures} Fehlschlag(e).\n");
    exit(1);
}
echo "✓ OspfEdgeBuilder: Router-ID zuerst, mutual-Dedup, unresolved ehrlich gezaehlt.\n";
