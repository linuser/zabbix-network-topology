<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\BgpEdgeBuilder.
 *
 * Wie OspfEdgeBuilder, aber: BGP-Fernenden tragen die AS-Nummer (die wichtigste
 * BGP-Angabe), und eBGP zu fremden AS ist der Normalfall fuer einen fernen Peer.
 * Die Fallen:
 *   - Router-ID zuerst (stabil), IP nur als Fallback;
 *   - beide Enden melden einander -> EINE Kante (iBGP-Vollmaschen);
 *   - ferner Peer (eBGP, ISP) -> gezaehlt UND als far_peer mit AS;
 *   - ein Paar, das LLDP/OSPF schon deckt, wird NICHT doppelt gezeichnet;
 *   - Melder ausserhalb des Scopes -> kein far_peer.
 *
 * ALLE IPs/AS/IDs ERFUNDEN. Laeuft ohne DB/Session/HTTP — nur PHP.
 * Aufruf:  php tests/BgpEdgeBuilderTest.php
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

use Modules\NetworkTopology\Topology\BgpEdgeBuilder;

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

// Zwei ueberwachte Router, 100 und 200. BGP-Router-IDs 10.255.0.1 / .2.
$routerIdToHost = ['10.255.0.1' => '100', '10.255.0.2' => '200', '10.255.0.3' => '300'];
$ipToHost       = ['10.0.0.2' => '200', '10.0.0.1' => '100'];
$visible        = ['100' => true, '200' => true, '300' => true];

// ── 1. iBGP: beide melden einander per Router-ID -> EINE mutual-Kante ──────
$both = [
    '100' => [['nbr_ip' => '10.0.0.2', 'nbr_rtr_id' => '10.255.0.2', 'remote_as' => '64512']],
    '200' => [['nbr_ip' => '10.0.0.1', 'nbr_rtr_id' => '10.255.0.1', 'remote_as' => '64512']],
];
$r = BgpEdgeBuilder::build($both, $routerIdToHost, $ipToHost, [], $visible);
check('mutual: genau 1 Kante', count($r['edges']), 1);
check('mutual: from=100',      $r['edges'][0]['from'] ?? null, '100');
check('mutual: to=200',        $r['edges'][0]['to'] ?? null,   '200');
check('mutual: confidence',    $r['edges'][0]['confidence'] ?? null, 'bgp-mutual');
check('mutual: src bgp',       $r['edges'][0]['src'] ?? null,  ['bgp']);
check('mutual: _type bgp',     $r['edges'][0]['_type'] ?? null, 'bgp');
check('mutual: inferred=1',    $r['inferred'], 1);
check('mutual: keine Fernenden', count($r['far_peers']), 0);

// ── 2. Nur 100 meldet 200 -> one-sided ─────────────────────────────────────
$one = ['100' => [['nbr_ip' => '10.0.0.2', 'nbr_rtr_id' => '10.255.0.2', 'remote_as' => '64512']]];
$r = BgpEdgeBuilder::build($one, $routerIdToHost, $ipToHost, [], $visible);
check('one-sided: confidence', $r['edges'][0]['confidence'] ?? null, 'bgp-one-sided');
check('one-sided: reporter',   $r['edges'][0]['reporter'] ?? null, '100');
check('one-sided: confirmed=false', $r['edges'][0]['confirmed'] ?? null, false);

// ── 3. IP-Fallback: keine Router-ID, aber Peer-IP matcht ──────────────────
$byIp = ['100' => [['nbr_ip' => '10.0.0.2', 'nbr_rtr_id' => '', 'remote_as' => '64512']]];
$r = BgpEdgeBuilder::build($byIp, $routerIdToHost, $ipToHost, [], $visible);
check('ip-fallback: loest auf 200 auf', $r['edges'][0]['to'] ?? null, '200');

// ── 4. eBGP zum ISP: ferner Peer mit AS -> gezaehlt + far_peer ────────────
$ebgp = ['100' => [['nbr_ip' => '203.0.113.9', 'nbr_rtr_id' => '198.51.100.1', 'remote_as' => '64501']]];
$r = BgpEdgeBuilder::build($ebgp, $routerIdToHost, $ipToHost, [], $visible);
check('eBGP: keine Kante',       count($r['edges']), 0);
check('eBGP: unresolved gezaehlt', $r['unresolved'], 1);
check('eBGP: ein ferner Peer',   count($r['far_peers']), 1);
check('eBGP: AS uebernommen',    $r['far_peers'][0]['remote_as'] ?? null, '64501');
check('eBGP: Router-ID uebernommen', $r['far_peers'][0]['rtr_id'] ?? null, '198.51.100.1');
check('eBGP: IP uebernommen',    $r['far_peers'][0]['ip'] ?? null, '203.0.113.9');
check('eBGP: Melder = 100',      $r['far_peers'][0]['reporter'] ?? null, '100');

// ── 5. Paar schon physisch/OSPF gedeckt -> keine BGP-Kante ─────────────────
$existing = ['100|200' => true];
$r = BgpEdgeBuilder::build($both, $routerIdToHost, $ipToHost, $existing, $visible);
check('dedup: Paar gedeckt, 0 BGP', count($r['edges']), 0);

// ── 6. Self-Match -> nichts ────────────────────────────────────────────────
$self = ['100' => [['nbr_ip' => '10.0.0.1', 'nbr_rtr_id' => '10.255.0.1', 'remote_as' => '64512']]];
$r = BgpEdgeBuilder::build($self, $routerIdToHost, $ipToHost, [], $visible);
check('self: keine Kante',       count($r['edges']), 0);
check('self: nicht gezaehlt',    $r['unresolved'], 0);
check('self: kein far_peer',     count($r['far_peers']), 0);

// ── 7. Ferner Peer NUR mit AS (keine IP/Router-ID) -> far_peer trotzdem ───
// Ein eBGP-Peer, von dem nur die AS bekannt ist, ist eine gueltige Identitaet.
$asOnly = ['100' => [['nbr_ip' => '', 'nbr_rtr_id' => '', 'remote_as' => '64501']]];
$r = BgpEdgeBuilder::build($asOnly, $routerIdToHost, $ipToHost, [], $visible);
check('AS-only: ein far_peer',   count($r['far_peers']), 1);
check('AS-only: AS da',          $r['far_peers'][0]['remote_as'] ?? null, '64501');

// ── 8. Peer ganz ohne Identitaet -> nur gezaehlt ──────────────────────────
$noId = ['100' => [['nbr_ip' => '', 'nbr_rtr_id' => '', 'remote_as' => '']]];
$r = BgpEdgeBuilder::build($noId, $routerIdToHost, $ipToHost, [], $visible);
check('ohne ID: 0 far_peers',    count($r['far_peers']), 0);
check('ohne ID: trotzdem gezaehlt', $r['unresolved'], 1);

// ── 9. Melder ausserhalb des Scopes -> kein far_peer ──────────────────────
$r = BgpEdgeBuilder::build($ebgp, $routerIdToHost, $ipToHost, [], ['200' => true]);
check('unsichtbarer Melder: 0 far_peers', count($r['far_peers']), 0);

echo "\n";
if ($failures > 0) {
    fwrite(STDERR, "✖ {$failures} Fehlschlag(e).\n");
    exit(1);
}
echo "✓ BgpEdgeBuilder: Router-ID zuerst, mutual-Dedup, eBGP-Fernende mit AS.\n";
