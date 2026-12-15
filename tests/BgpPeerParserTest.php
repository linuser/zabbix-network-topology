<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\BgpPeerParser.
 *
 * Die Fallen:
 *   - Index der bgpPeerTable ist die Peer-IP = die LETZTEN VIER Oktette (bei
 *     OSPF waren es fuenf);
 *   - nur Zustand established (6) zaehlt, alles darunter ist Session-Aufbau;
 *   - AS-Nummer und Router-ID des Peers werden ueber denselben IP-Index
 *     zugeordnet;
 *   - ein Doppel-Index faellt raus.
 *
 * ALLE IPs/AS/IDs ERFUNDEN (AS aus dem privaten Bereich 64512–65534, IPs aus
 * Doku-/Privatbereichen). Laeuft ohne DB/Session/HTTP — nur PHP.
 * Aufruf:  php tests/BgpPeerParserTest.php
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

use Modules\NetworkTopology\Topology\BgpPeerParser;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-52s got=%-24s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what,
        var_export($got, true), var_export($want, true));
}

// Zwei etablierte Peers (10.0.0.2 established, 203.0.113.9 established), einer
// im Aufbau (10.0.0.9 active=3). Je Peer AS + Router-ID. SNMP-Walk-Form
// (OID = TYP: Wert), wie FdbParser::lines sie zerlegt.
$state = implode("\n", [
    '.1.3.6.1.2.1.15.3.1.2.10.0.0.2 = INTEGER: 6',       // established
    '.1.3.6.1.2.1.15.3.1.2.203.0.113.9 = INTEGER: 6',    // established (eBGP)
    '.1.3.6.1.2.1.15.3.1.2.10.0.0.9 = INTEGER: 3',       // active -> raus
]);
$as = implode("\n", [
    '.1.3.6.1.2.1.15.3.1.9.10.0.0.2 = INTEGER: 64512',
    '.1.3.6.1.2.1.15.3.1.9.203.0.113.9 = INTEGER: 64501',
    '.1.3.6.1.2.1.15.3.1.9.10.0.0.9 = INTEGER: 64512',
]);
$rtrid = implode("\n", [
    '.1.3.6.1.2.1.15.3.1.1.10.0.0.2 = IpAddress: 10.255.0.2',
    '.1.3.6.1.2.1.15.3.1.1.203.0.113.9 = IpAddress: 198.51.100.1',
]);

// ── 1. Nur established, mit AS + Router-ID ─────────────────────────────────
$r = BgpPeerParser::parse('100', $state, $as, $rtrid, '10.255.0.1');
check('established: genau 2 Peers', count($r), 2);
check('erster Peer IP',            $r[0]['nbr_ip'] ?? null, '10.0.0.2');
check('erster Peer AS',            $r[0]['remote_as'] ?? null, '64512');
check('erster Peer Router-ID',     $r[0]['nbr_rtr_id'] ?? null, '10.255.0.2');
check('erster state=6',            $r[0]['state'] ?? null, 6);
check('eigener Router-ID',         $r[0]['local_rtr_id'] ?? null, '10.255.0.1');
check('zweiter Peer IP',           $r[1]['nbr_ip'] ?? null, '203.0.113.9');
check('zweiter Peer AS (eBGP)',    $r[1]['remote_as'] ?? null, '64501');

// ── 2. active/idle werden NICHT als Peer gezaehlt ──────────────────────────
$onlyActive = '.1.3.6.1.2.1.15.3.1.2.10.0.0.9 = INTEGER: 3';
$r = BgpPeerParser::parse('100', $onlyActive, '', '', '');
check('active: kein Peer', count($r), 0);

// ── 3. Peer ohne AS/Router-ID -> IP bleibt, AS leer ───────────────────────
$bare = '.1.3.6.1.2.1.15.3.1.2.192.0.2.7 = INTEGER: 6';
$r = BgpPeerParser::parse('100', $bare, '', '', '');
check('ohne AS: Peer da',   count($r), 1);
check('ohne AS: IP da',     $r[0]['nbr_ip'] ?? null, '192.0.2.7');
check('ohne AS: AS leer',   $r[0]['remote_as'] ?? null, '');
check('ohne AS: rtrid leer', $r[0]['nbr_rtr_id'] ?? null, '');

// ── 4. Doppelter Index -> nur einmal ───────────────────────────────────────
$dup = ".1.3.6.1.2.1.15.3.1.2.10.0.0.2 = INTEGER: 6\n.1.3.6.1.2.1.15.3.1.2.10.0.0.2 = INTEGER: 6";
$r = BgpPeerParser::parse('100', $dup, '', '', '');
check('doppelter Index: ein Peer', count($r), 1);

// ── 5. AS aber als Index 4 Oktette (nicht 5 wie OSPF) ──────────────────────
// Ein 5-Oktett-Index (OSPF-Form) wuerde die falsche IP ziehen. Hier muss die
// Peer-IP exakt die vier letzten Oktette sein.
$r = BgpPeerParser::parse('100', '.1.3.6.1.2.1.15.3.1.2.198.51.100.23 = INTEGER: 6', '', '', '');
check('4-Oktett-Index: exakte Peer-IP', $r[0]['nbr_ip'] ?? null, '198.51.100.23');

echo "\n";
if ($failures > 0) {
    fwrite(STDERR, "✖ {$failures} Fehlschlag(e).\n");
    exit(1);
}
echo "✓ BgpPeerParser: established-only, 4-Oktett-Index, AS + Router-ID je Peer.\n";
