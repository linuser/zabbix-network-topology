<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit test for Topology\RootCauseResolver.
 *
 * Mirrors the scenarios the frontend original (root-cause.js + whatif.js) was
 * built around, so the server-side port cannot silently drift from the map:
 *  - chain: one offline switch is the cause, the host behind it is the victim
 *  - available-but-cut hosts are 'affected', NOT victims (the Zabbix-reaches-it
 *    rule) and never attributed
 *  - the hosts edge (nt:parent) carries only parent->child: a dead hypervisor
 *    takes its guest down even though the guest's own interface has a path
 *  - redundant dual-homing yields two causes in one component -> medium
 *  - no firewall/router/internet reference -> highestDegree fallback -> low
 *  - islands (no path to the uplink) are never counted as victims
 *  - no outage -> everything online, no cause
 *
 * Runs without DB/session/HTTP/Zabbix — pure PHP.
 *
 * Usage:  php tests/RootCauseResolverTest.php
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

use Modules\NetworkTopology\Topology\RootCauseResolver as RC;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-56s got=%-26s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what,
        var_export($got, true), var_export($want, true));
}

/** Node record helper. */
function node(string $id, array $opts = []): array {
    return ['id' => $id] + $opts;
}

/** Edge record helper. */
function edge(string $s, string $t, ?string $kind = null): array {
    return ['source' => $s, 'target' => $t, 'kind' => $kind];
}

/** Sorted key list of a set (id => true). */
function ids(array $set): array {
    $k = array_keys($set);
    sort($k);
    return $k;
}

// ── 1) Chain: fw - sw1 - sw2(down) - srv(down) ─────────────────────────────
echo "Scenario 1: simple chain, one cause + one victim\n";
{
    $nodes = [
        node('fw',  ['type' => 'firewall']),
        node('sw1'),
        node('sw2', ['down' => true, 'problems' => 1]),
        node('srv', ['down' => true, 'problems' => 2]),
    ];
    $edges = [edge('fw', 'sw1'), edge('sw1', 'sw2'), edge('sw2', 'srv')];
    $r = RC::analyze($nodes, $edges);

    check('status fw',  $r['status']['fw'],  RC::STATUS_ONLINE);
    check('status sw1', $r['status']['sw1'], RC::STATUS_ONLINE);
    check('status sw2', $r['status']['sw2'], RC::STATUS_DOWN);
    check('status srv', $r['status']['srv'], RC::STATUS_DOWN);
    check('causes',  ids($r['causes']),  ['sw2']);
    check('victims', ids($r['victims']), ['srv']);
    check('rc hostid',     $r['root_cause']['hostid'],     'sw2');
    check('rc confidence', $r['root_cause']['confidence'], RC::CONF_HIGH);
    check('rc reason',     $r['root_cause']['reason'],     RC::REASON_HOST_DOWN_UPLINK_UP);
    check('roots real',    $r['roots_are_real'], true);
}

// ── 2) Available-but-cut host is 'affected', not a victim ──────────────────
echo "Scenario 2: cut-but-up host = affected\n";
{
    $nodes = [
        node('fw', ['type' => 'firewall']),
        node('sw', ['down' => true]),
        node('up1'),
    ];
    $edges = [edge('fw', 'sw'), edge('sw', 'up1')];
    $r = RC::analyze($nodes, $edges);

    check('status up1',  $r['status']['up1'], RC::STATUS_AFFECTED);
    check('causes',      ids($r['causes']),   ['sw']);
    check('victims',     ids($r['victims']),  []);     // up1 is up -> not a victim
    check('rc hostid',   $r['root_cause']['hostid'], 'sw');
    check('rc victims0', $r['ranking'][0]['victims'], 0);
}

// ── 3) hosts edge directionality: dead hypervisor takes its guest down ─────
echo "Scenario 3: hosts (nt:parent) carrier direction\n";
{
    $nodes = [
        node('fw', ['type' => 'firewall']),
        node('hv', ['down' => true]),
        node('vm'),                    // up, only reachable via hv's hosts edge
    ];
    $edges = [edge('fw', 'hv'), edge('hv', 'vm', 'hosts')];
    $r = RC::analyze($nodes, $edges);

    // vm's interface is up, but its only path is the carrier hv (hosts edge is
    // valid parent->child only, so vm cannot back-reach fw) -> cut -> affected.
    check('status vm', $r['status']['vm'], RC::STATUS_AFFECTED);
    check('status hv', $r['status']['hv'], RC::STATUS_DOWN);
    check('cause hv',  ids($r['causes']),  ['hv']);
}

// ── 4) Redundant dual-homing: two causes, one component -> medium ──────────
echo "Scenario 4: redundant paths -> medium confidence\n";
{
    $nodes = [
        node('inet', ['is_internet' => true]),
        node('sw1',  ['down' => true]),
        node('sw2',  ['down' => true]),
        node('srv',  ['down' => true, 'problems' => 3]),
    ];
    $edges = [
        edge('inet', 'sw1'), edge('inet', 'sw2'),
        edge('sw1', 'srv'),  edge('sw2', 'srv'),
    ];
    $r = RC::analyze($nodes, $edges);

    check('causes',  ids($r['causes']),  ['sw1', 'sw2']);
    check('victims', ids($r['victims']), ['srv']);
    check('rc hostid',     $r['root_cause']['hostid'],     'sw1'); // tie -> strcmp
    check('rc confidence', $r['root_cause']['confidence'], RC::CONF_MEDIUM);
    check('rc reason',     $r['root_cause']['reason'],     RC::REASON_REDUNDANT_PATHS);
    check('rank multi',    $r['ranking'][0]['multi'],      true);
}

// ── 5) No uplink reference -> highestDegree fallback -> low ─────────────────
echo "Scenario 5: no firewall/router/internet -> low confidence\n";
{
    $nodes = [
        node('sw1', ['type' => 'switch']),
        node('sw2', ['type' => 'switch', 'down' => true]),
        node('srv', ['down' => true]),
    ];
    // sw2 has the highest degree (2) -> becomes the (unreal) reference.
    $edges = [edge('sw1', 'sw2'), edge('sw2', 'srv')];
    $r = RC::analyze($nodes, $edges);

    check('roots real',    $r['roots_are_real'], false);
    check('rc confidence', $r['root_cause']['confidence'], RC::CONF_LOW);
    check('rc reason',     $r['root_cause']['reason'],     RC::REASON_NO_REFERENCE);
    check('sw2 is down',   $r['status']['sw2'], RC::STATUS_DOWN);
}

// ── 5b) Fallback reference tie-break is deterministic (lowest hostid) ───────
echo "Scenario 5b: highestDegree tie -> strcmp hostid (deterministic)\n";
{
    // Two switches tie at degree 2, no uplink reference. Listed cB BEFORE cA
    // so the pre-fix "first max-degree wins" would pick cB; the strcmp
    // tie-break must pick cA regardless of host.get() order.
    $nodes = [
        node('cB', ['type' => 'switch']),
        node('cA', ['type' => 'switch']),
        node('leaf'),
        node('victim', ['down' => true]),
    ];
    $edges = [edge('cA', 'cB'), edge('cA', 'leaf'), edge('cB', 'victim')];
    $r = RC::analyze($nodes, $edges);

    check('tie: roots not real', $r['roots_are_real'], false);
    check('tie -> cA reference', $r['roots'],          ['cA']);
}

// ── 6) No outage: everything online, no cause ──────────────────────────────
echo "Scenario 6: no outage\n";
{
    $nodes = [node('fw', ['type' => 'firewall']), node('sw'), node('srv')];
    $edges = [edge('fw', 'sw'), edge('sw', 'srv')];
    $r = RC::analyze($nodes, $edges);

    check('all online', ids(array_filter($r['status'], static fn($s) => $s === RC::STATUS_ONLINE)),
        ['fw', 'srv', 'sw']);
    check('no causes',  ids($r['causes']),  []);
    check('rc null',    $r['root_cause'],   null);
}

// ── 7) Islands are never attributed as victims ─────────────────────────────
echo "Scenario 7: islands (no path to uplink)\n";
{
    $nodes = [
        node('fw',  ['type' => 'firewall']),
        node('sw',  ['down' => true]),
        node('srv', ['down' => true]),
        node('isoA'),                         // up island, no edges to uplink
        node('isoB'),
        node('isoC', ['down' => true]),       // down island, disconnected
    ];
    $edges = [edge('fw', 'sw'), edge('sw', 'srv'), edge('isoA', 'isoB')];
    $r = RC::analyze($nodes, $edges);

    check('isoA online',       $r['status']['isoA'], RC::STATUS_ONLINE);
    check('isoC down',         $r['status']['isoC'], RC::STATUS_DOWN);
    check('victims only srv',  ids($r['victims']),   ['srv']);  // isoC NOT a victim
    check('causes only sw',    ids($r['causes']),    ['sw']);
}

// ── 8) Native module edge shape: from/to + _type='hosts' ───────────────────
echo "Scenario 8: native edge shape (from/to, _type)\n";
{
    $nodes = [
        node('fw', ['type' => 'firewall']),
        node('hv', ['down' => true]),
        node('vm'),
    ];
    // parentEdges() emits ['from'=>parent,'to'=>child,'_type'=>'hosts'] — the
    // resolver must read that identically to source/target + kind.
    $edges = [
        ['from' => 'fw', 'to' => 'hv'],
        ['from' => 'hv', 'to' => 'vm', '_type' => 'hosts'],
    ];
    $r = RC::analyze($nodes, $edges);

    check('status vm affected', $r['status']['vm'], RC::STATUS_AFFECTED);
    check('cause hv',           ids($r['causes']),  ['hv']);
}

echo "\n";
if ($failures === 0) {
    echo "RootCauseResolverTest: ALL PASS\n";
    exit(0);
}
printf("RootCauseResolverTest: %d FAILURE(S)\n", $failures);
exit(1);
