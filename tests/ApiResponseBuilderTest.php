<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit test for Topology\ApiResponseBuilder.
 *
 * Guards the shaping of the external API's v1 schema: the hop-scope crop,
 * the relation axis (uplink/affected/dependent) relative to the queried
 * center, is_root_cause on exactly one node, the ghost -> empty-hostid rule,
 * and the edge-kind mapping. The reachability/cause math itself is covered by
 * RootCauseResolverTest; here we only check that it is projected onto the
 * schema correctly.
 *
 * Runs without DB/session/HTTP/Zabbix — pure PHP.
 *
 * Usage:  php tests/ApiResponseBuilderTest.php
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

use Modules\NetworkTopology\Topology\ApiResponseBuilder as B;
use Modules\NetworkTopology\Topology\RootCauseResolver as RC;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-50s got=%-24s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what,
        var_export($got, true), var_export($want, true));
}

function node(string $id, array $opts = []): array {
    return ['id' => $id] + $opts;
}

/** Find an output node by hostid (or by host name for ghosts). */
function findNode(array $res, string $key, string $val): ?array {
    foreach ($res['nodes'] as $n) {
        if (($n[$key] ?? null) === $val) {
            return $n;
        }
    }
    return null;
}

function nodeHostids(array $res): array {
    $out = [];
    foreach ($res['nodes'] as $n) {
        $out[] = $n['hostid'];
    }
    sort($out);
    return $out;
}

// Chain: fw(firewall) - sw1 - sw2 - srv. parent-free, from/to edges.
$chain = [
    node('fw',  ['host' => 'FW',  'role' => 'Firewall', 'type' => 'firewall']),
    node('sw1', ['host' => 'SW1', 'role' => 'Switch']),
    node('sw2', ['host' => 'SW2', 'role' => 'Switch']),
    node('srv', ['host' => 'SRV', 'role' => 'Server']),
];
$chainEdges = [
    ['from' => 'fw', 'to' => 'sw1', 'kind' => 'lldp', 'port' => 'Gi1/0/1'],
    ['from' => 'sw1', 'to' => 'sw2', 'kind' => 'lldp'],
    ['from' => 'sw2', 'to' => 'srv', 'kind' => 'lldp', 'port' => 'Te1/0/3'],
];

// ── 1) center = srv (down), sw2 down -> sw2 is the cause, uplink side ───────
echo "Scenario 1: cause on the uplink side, 1 hop\n";
{
    $nodes = $chain;
    $nodes[2]['down'] = true;                 // sw2
    $nodes[3]['down'] = true;                 // srv
    $r = B::build('srv', 1, $nodes, $chainEdges);

    check('scope hostids',   nodeHostids($r),                 ['srv', 'sw2']);
    check('srv relation',    findNode($r, 'hostid', 'srv')['relation'], B::REL_AFFECTED);
    check('srv status',      findNode($r, 'hostid', 'srv')['status'],   RC::STATUS_DOWN);
    check('sw2 relation',    findNode($r, 'hostid', 'sw2')['relation'], B::REL_UPLINK);
    check('sw2 is_cause',    findNode($r, 'hostid', 'sw2')['is_root_cause'], true);
    check('srv is_cause',    findNode($r, 'hostid', 'srv')['is_root_cause'], false);
    check('rc hostid',       $r['root_cause']['hostid'],       'sw2');
    check('rc reason code',  $r['root_cause']['reason'],       RC::REASON_HOST_DOWN_UPLINK_UP);
    $port = null;
    foreach ($r['edges'] as $e) {
        if ($e['from'] === 'sw2' && $e['to'] === 'srv') {
            $port = $e['port'] ?? null;
        }
    }
    check('edge port kept',  $port,                            'Te1/0/3');
}

// ── 2) center = sw2 (healthy): uplink vs dependent around it ────────────────
echo "Scenario 2: relation axis around a healthy center\n";
{
    $r = B::build('sw2', 1, $chain, $chainEdges);

    check('scope hostids', nodeHostids($r), ['srv', 'sw1', 'sw2']);
    check('sw1 uplink',    findNode($r, 'hostid', 'sw1')['relation'], B::REL_UPLINK);
    check('sw2 affected',  findNode($r, 'hostid', 'sw2')['relation'], B::REL_AFFECTED);
    check('srv dependent', findNode($r, 'hostid', 'srv')['relation'], B::REL_DEPENDENT);
    check('no outage -> rc null', $r['root_cause'], null);
    check('all online', array_values(array_map(static fn($n) => $n['status'], $r['nodes']))
        === array_fill(0, 3, RC::STATUS_ONLINE), true);
}

// ── 3) ghost node -> empty hostid; hosts edge -> dependency ────────────────
echo "Scenario 3: ghost hostid + hosts-edge kind mapping\n";
{
    $nodes = [
        node('fw', ['host' => 'FW', 'role' => 'Firewall', 'type' => 'firewall']),
        node('hv', ['host' => 'HV', 'role' => 'Hypervisor']),
        node('g1', ['host' => 'neighbor-sw', 'role' => 'LLDP device', 'is_ghost' => true]),
        node('vm', ['host' => 'VM', 'role' => 'VM']),
    ];
    $edges = [
        ['from' => 'fw', 'to' => 'hv', 'kind' => 'lldp'],
        ['from' => 'hv', 'to' => 'g1', 'kind' => 'lldp'],      // ghost neighbor
        ['from' => 'hv', 'to' => 'vm', '_type' => 'hosts'],    // carrier edge
    ];
    $r = B::build('hv', 1, $nodes, $edges);

    check('ghost empty hostid', findNode($r, 'host', 'neighbor-sw')['hostid'], '');
    // the hv->vm carrier edge must map to 'dependency'
    $dep = null;
    foreach ($r['edges'] as $e) {
        if ($e['from'] === 'hv' && $e['to'] === 'vm') {
            $dep = $e['kind'];
        }
    }
    check('hosts -> dependency', $dep, 'dependency');
    // Ghost hostid is '' (not joinable), so no edge may reference the ghost's
    // internal id 'g1' — that would be a dangling/un-correlatable edge.
    $ghostEdge = false;
    foreach ($r['edges'] as $e) {
        if ($e['from'] === 'g1' || $e['to'] === 'g1') {
            $ghostEdge = true;
        }
    }
    check('no dangling ghost edge', $ghostEdge, false);
}

// ── 4) NUMERIC hostids (real Zabbix) — array_flip turns them into INT keys ──
// Regression: ApiResponseBuilder::relation() is typed string $id. array_flip
// on the hop scope makes numeric hostid strings into INT array keys, and
// array_keys() then yields int -> TypeError. Only caught on a live instance because
// scenarios 1-3 use alpha ids that stay strings. Keep a numeric scenario so
// ci:test guards it.
echo "Scenario 4: numeric hostids (int-key coercion) still shape correctly\n";
{
    $nodes = [
        node('10234', ['host' => 'SW-CORE', 'role' => 'router', 'type' => 'router']),
        node('10456', ['host' => 'SRV-HV',  'role' => 'server', 'down' => true]),
        node('10478', ['host' => 'VM-DB',    'role' => 'server', 'down' => true]),
    ];
    $edges = [
        // 'ports' map (hostid -> local port), wie LldpEdgeBuilder sie liefert.
        ['from' => '10234', 'to' => '10456', 'kind' => 'lldp',
            'ports' => ['10234' => 'Gi1/0/12', '10456' => 'eth0']],
        ['from' => '10456', 'to' => '10478', '_type' => 'hosts'],
    ];
    $r = B::build('10456', 2, $nodes, $edges);

    check('numeric scope',      nodeHostids($r),                               ['10234', '10456', '10478']);
    // Port = lokaler Port der Quellseite (from=10234) aus der ports-Map.
    $corePort = null;
    foreach ($r['edges'] as $e) { if ($e['from'] === '10234' && $e['to'] === '10456') { $corePort = $e['port'] ?? null; } }
    check('port from ports[from]', $corePort,                                  'Gi1/0/12');
    check('hostid stays string', is_string(findNode($r, 'hostid', '10456')['hostid']), true);
    check('center affected',    findNode($r, 'hostid', '10456')['relation'],   B::REL_AFFECTED);
    check('core is uplink',     findNode($r, 'hostid', '10234')['relation'],   B::REL_UPLINK);
    check('vm dependent',       findNode($r, 'hostid', '10478')['relation'],   B::REL_DEPENDENT);
    check('cause = SRV-HV',     $r['root_cause']['hostid'],                    '10456');
}

// ── 5) internet node excluded from nodes -> its edge must not dangle; and an
//       empty-string local port must fall back to the far side ───────────────
echo "Scenario 5: internet node drops its edge; empty port falls back\n";
{
    $nodes = [
        node('inet', ['host' => 'Internet', 'is_internet' => true]),
        node('fw',   ['host' => 'FW', 'role' => 'Firewall', 'type' => 'firewall']),
        node('hv',   ['host' => 'HV', 'role' => 'Hypervisor']),
    ];
    $edges = [
        // inet is in scope but excluded from output nodes; this edge must drop.
        ['from' => 'inet', 'to' => 'fw', 'kind' => 'lldp'],
        // ports[from] is set but empty -> port must fall back to ports[to].
        ['from' => 'fw', 'to' => 'hv', 'kind' => 'lldp', 'ports' => ['fw' => '', 'hv' => 'Gi0/1']],
    ];
    $r = B::build('fw', 2, $nodes, $edges);

    check('internet excluded from nodes', findNode($r, 'host', 'Internet'),   null);
    // No emitted edge may reference 'inet' (not an output node -> would dangle).
    $inetEdge = false;
    $fwhvPort = null;
    foreach ($r['edges'] as $e) {
        if ($e['from'] === 'inet' || $e['to'] === 'inet') { $inetEdge = true; }
        if ($e['from'] === 'fw' && $e['to'] === 'hv') { $fwhvPort = $e['port'] ?? null; }
    }
    check('no dangling internet edge', $inetEdge,                             false);
    check('empty port falls back to far side', $fwhvPort,                    'Gi0/1');
    check('fw relation = affected (center)', findNode($r, 'hostid', 'fw')['relation'], B::REL_AFFECTED);
    check('hv relation = dependent',         findNode($r, 'hostid', 'hv')['relation'], B::REL_DEPENDENT);
}

// ── 6) customer per node (#38 §4): own tag, empty for ghost/untagged ───────
// MSP case: a shared hypervisor outage hits VMs of DIFFERENT customers. Each
// node carries ITS OWN customer (not the center's); shared infra is "". Ghosts
// have no hostid and therefore no customer. Values invented.
echo "Scenario 6: per-node customer from the hostid->customer map\n";
{
    $nodes = [
        node('core', ['host' => 'SW-CORE-DC', 'role' => 'router', 'type' => 'router']),
        node('hv',   ['host' => 'SRV-CLOUD',  'role' => 'server', 'down' => true]),
        node('v1',   ['host' => 'VM-A',        'role' => 'server', 'down' => true]),
        node('v2',   ['host' => 'VM-B',        'role' => 'server', 'down' => true]),
        node('g1',   ['host' => 'nbr-sw',      'role' => 'LLDP device', 'is_ghost' => true]),
    ];
    $edges = [
        ['from' => 'core', 'to' => 'hv', 'kind' => 'lldp'],
        ['from' => 'hv', 'to' => 'v1', '_type' => 'hosts'],
        ['from' => 'hv', 'to' => 'v2', '_type' => 'hosts'],
        ['from' => 'hv', 'to' => 'g1', 'kind' => 'lldp'],
    ];
    // core = shared infra (no tag), two VMs of two different customers.
    $customers = ['hv' => 'Example Cloud GmbH', 'v1' => 'Example GmbH', 'v2' => 'Beispiel AG'];
    $r = B::build('hv', 2, $nodes, $edges, [], $customers);

    check('customer: own value (center)',     findNode($r, 'hostid', 'hv')['customer'], 'Example Cloud GmbH');
    check('customer: dependent VM A',         findNode($r, 'hostid', 'v1')['customer'], 'Example GmbH');
    check('customer: dependent VM B (other)', findNode($r, 'hostid', 'v2')['customer'], 'Beispiel AG');
    check('customer: untagged infra -> ""',   findNode($r, 'hostid', 'core')['customer'], '');
    check('customer: ghost -> ""',            findNode($r, 'host', 'nbr-sw')['customer'], '');
    // Distinct customers in one cutout = the MSP multi-customer signal (§4).
    $distinct = array_values(array_unique(array_filter(array_map(
        static fn($n) => $n['customer'], $r['nodes']))));
    sort($distinct);
    check('distinct customers in the cutout', $distinct, ['Beispiel AG', 'Example Cloud GmbH', 'Example GmbH']);

    // No map at all -> every node "" (backward compatible, field always present).
    $r0 = B::build('hv', 2, $nodes, $edges);
    check('no map -> customer "" everywhere',
        array_values(array_unique(array_map(static fn($n) => $n['customer'], $r0['nodes']))), ['']);
}

// ── completeness(): Vollstaendigkeits-Metadaten der Alarm-API (P1-c) ────────
//
// Die drei Unvollstaendigkeiten (Scope-Cap, verworfene Kanten, fehlende
// API-Chunks) muessen jede fuer sich partial:true ausloesen, und die Radien
// muessen durchgereicht werden. hostid-frei, rein.
{
    // Vollstaendig: nichts gekappt -> partial:false, Radien korrekt.
    $full = B::completeness(
        ['truncated' => false, 'total' => 5, 'complete_hops' => 3, 'graph_incomplete' => 0],
        0, 1, 3);
    check('complete: partial false',           $full['partial'], false);
    check('complete: analyzed_radius',         $full['analyzed_radius'], 3);
    check('complete: emitted_radius',          $full['emitted_radius'], 1);
    check('complete: scope_truncated false',   $full['scope_truncated'], false);
    check('complete: scope_total',             $full['scope_total'], 5);
    check('complete: scope_complete_hops',     $full['scope_complete_hops'], 3);
    check('complete: edges_truncated 0',       $full['edges_truncated'], 0);

    // Scope gekappt (MAX_HOP_HOSTS): der echte Uplink kann fehlen -> partial.
    $cap = B::completeness(
        ['truncated' => true, 'total' => 1200, 'complete_hops' => 2, 'graph_incomplete' => 0],
        0, 1, 3);
    check('scope cap: partial true',           $cap['partial'], true);
    check('scope cap: scope_truncated',        $cap['scope_truncated'], true);
    check('scope cap: scope_total kept',       $cap['scope_total'], 1200);
    check('scope cap: complete_hops kept',     $cap['scope_complete_hops'], 2);

    // Verworfene Kanten (MAX_EDGES) -> partial, Zahl durchgereicht.
    $et = B::completeness(
        ['truncated' => false, 'total' => 8, 'complete_hops' => 4, 'graph_incomplete' => 0],
        50, 2, 4);
    check('edges trunc: partial true',         $et['partial'], true);
    check('edges trunc: count',                $et['edges_truncated'], 50);

    // Fehlende API-Chunks -> partial, Zahl durchgereicht.
    $gi = B::completeness(
        ['truncated' => false, 'total' => 8, 'complete_hops' => 4, 'graph_incomplete' => 2],
        0, 2, 4);
    check('graph incomplete: partial true',    $gi['partial'], true);
    check('graph incomplete: count',           $gi['scope_graph_incomplete'], 2);

    // Fehlende Schluessel defaulten sicher (alte Cache-Eintraege / leerer Scope).
    $def = B::completeness([], 0, 1, 3);
    check('defaults: partial false',           $def['partial'], false);
    check('defaults: scope_total 0',           $def['scope_total'], 0);
    check('defaults: complete_hops 0',         $def['scope_complete_hops'], 0);
    check('defaults: graph_incomplete 0',      $def['scope_graph_incomplete'], 0);

    // Negatives edges_truncated wird auf 0 geklemmt (Defensive).
    $neg = B::completeness(['truncated' => false], -5, 1, 3);
    check('negative edges_truncated clamped',  $neg['edges_truncated'], 0);
    check('negative -> partial false',         $neg['partial'], false);
}

echo "\n";
if ($failures === 0) {
    echo "ApiResponseBuilderTest: ALL PASS\n";
    exit(0);
}
printf("ApiResponseBuilderTest: %d FAILURE(S)\n", $failures);
exit(1);
