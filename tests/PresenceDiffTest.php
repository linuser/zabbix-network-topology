<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\PresenceDiff.
 *
 * Der heikle Teil ist der IP-Konflikt: eine IP mit zwei MACs ist NUR innerhalb
 * einer Hostgruppe ein Fehler — gruppenuebergreifend ist dieselbe private IP
 * normal. Ein Fehler hier schickt jemanden einem Phantom-Konflikt hinterher.
 * Dazu die Diff-Faelle (neu/verschoben/IP-Wechsel) mit ihren Zurueckhaltungen.
 *
 * Alle MAC-/IP-Werte sind erfunden. Laeuft ohne DB/Session/HTTP — nur PHP.
 *
 * Aufruf:  php tests/PresenceDiffTest.php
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

use Modules\NetworkTopology\Topology\PresenceDiff;

$failures = 0;
function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-56s %s\n", $ok ? 'PASS' : 'FAIL', $what,
        $ok ? '' : 'got=' . json_encode($got) . ' want=' . json_encode($want));
}

// Zahl der Vorfaelle je Kategorie — kuerzt die Assertions ab.
$n = static function (array $res): array {
    return [count($res['new']), count($res['moved']),
            count($res['ip_changed']), count($res['ip_conflicts'])];
};

// ── snapshot: Normalisierung, Dedup, IP-Nachtrag ──────────────────────────
echo "\n  snapshot: MAC normalisiert, neuere Beobachtung + IP-Nachtrag\n";
$snap = PresenceDiff::snapshot([
    ['mac' => 'AA-BB-CC-00-00-01', 'hostid' => '10', 'port' => 'Gi1/0/5', 'ifindex' => '5', 'ip' => '', 'groupid' => '22', 'ts' => 100],
    // dieselbe MAC, spaeter, mit IP -> Ort vom neueren, IP uebernommen
    ['mac' => 'aa:bb:cc:00:00:01', 'hostid' => '10', 'port' => 'Gi1/0/5', 'ifindex' => '5', 'ip' => '10.0.0.5', 'groupid' => '22', 'ts' => 200],
    // Muell-MAC faellt raus
    ['mac' => 'nonsense', 'hostid' => '10', 'port' => 'x', 'groupid' => '22', 'ts' => 200],
]);
check('eine MAC im Snapshot',            count($snap), 1);
check('MAC normalisiert (:)',            $snap['aa:bb:cc:00:00:01@22']['mac'] ?? '', 'aa:bb:cc:00:00:01');
check('IP vom neueren Datensatz',        $snap['aa:bb:cc:00:00:01@22']['ip'] ?? '', '10.0.0.5');

// aeltere Beobachtung traegt fehlende IP nach, ohne den Ort zu aendern
$snap2 = PresenceDiff::snapshot([
    ['mac' => 'aa:bb:cc:00:00:02', 'hostid' => '11', 'port' => 'Gi1/0/9', 'ifindex' => '9', 'ip' => '', 'groupid' => '22', 'ts' => 300],
    ['mac' => 'aa:bb:cc:00:00:02', 'hostid' => '99', 'port' => 'Gi9/9/9', 'ifindex' => '', 'ip' => '10.0.0.9', 'groupid' => '22', 'ts' => 100],
]);
check('Ort vom neueren, IP vom aelteren', [$snap2['aa:bb:cc:00:00:02@22']['h'], $snap2['aa:bb:cc:00:00:02@22']['ip']], ['11', '10.0.0.9']);

// ── erster Lauf: nur Konflikte, kein Diff ─────────────────────────────────
echo "\n  erster Lauf (ohne Baseline): kein neu/verschoben, aber Konflikte\n";
$cur = PresenceDiff::snapshot([
    ['mac' => 'aa:00:00:00:00:01', 'hostid' => '10', 'port' => 'p1', 'ip' => '10.0.0.50', 'groupid' => '22', 'ts' => 1],
    ['mac' => 'aa:00:00:00:00:02', 'hostid' => '11', 'port' => 'p2', 'ip' => '10.0.0.50', 'groupid' => '22', 'ts' => 1],
]);
$r = PresenceDiff::compare(null, $cur);
check('erster Lauf: [neu,move,ipw,konflikt]', $n($r), [0, 0, 0, 1]);
check('Konflikt nennt beide MACs sortiert', $r['ip_conflicts'][0]['macs'] ?? [], ['aa:00:00:00:00:01', 'aa:00:00:00:00:02']);

// ── IP-Konflikt NUR innerhalb einer Gruppe ────────────────────────────────
echo "\n  IP-Konflikt ist gruppen-lokal\n";
$crossGroup = PresenceDiff::snapshot([
    ['mac' => 'bb:00:00:00:00:01', 'hostid' => '10', 'port' => 'p1', 'ip' => '10.0.0.1', 'groupid' => '22', 'ts' => 1],
    ['mac' => 'bb:00:00:00:00:02', 'hostid' => '20', 'port' => 'p1', 'ip' => '10.0.0.1', 'groupid' => '30', 'ts' => 1],  // andere Gruppe
]);
check('gleiche IP in zwei Gruppen = KEIN Konflikt', count(PresenceDiff::compare(null, $crossGroup)['ip_conflicts']), 0);

$sameMacTwice = PresenceDiff::snapshot([
    ['mac' => 'bb:00:00:00:00:03', 'hostid' => '10', 'port' => 'p1', 'ip' => '10.0.0.7', 'groupid' => '22', 'ts' => 1],
    ['mac' => 'bb:00:00:00:00:03', 'hostid' => '10', 'port' => 'p1', 'ip' => '10.0.0.7', 'groupid' => '22', 'ts' => 2],
]);
check('gleiche IP, gleiche MAC = KEIN Konflikt', count(PresenceDiff::compare(null, $sameMacTwice)['ip_conflicts']), 0);

// ── Diff: neu / verschoben / IP-Wechsel ───────────────────────────────────
echo "\n  Diff gegen Baseline: neu, verschoben, IP-Wechsel\n";
$base = PresenceDiff::snapshot([
    ['mac' => 'cc:00:00:00:00:01', 'hostid' => '10', 'port' => 'Gi1/0/1', 'ifindex' => '1', 'ip' => '10.0.0.11', 'groupid' => '22', 'ts' => 1],
    ['mac' => 'cc:00:00:00:00:02', 'hostid' => '10', 'port' => 'Gi1/0/2', 'ifindex' => '2', 'ip' => '10.0.0.12', 'groupid' => '22', 'ts' => 1],
    ['mac' => 'cc:00:00:00:00:03', 'hostid' => '10', 'port' => 'Gi1/0/3', 'ifindex' => '3', 'ip' => '',          'groupid' => '22', 'ts' => 1],
]);
$now = PresenceDiff::snapshot([
    // .01 unveraendert
    ['mac' => 'cc:00:00:00:00:01', 'hostid' => '10', 'port' => 'Gi1/0/1', 'ifindex' => '1', 'ip' => '10.0.0.11', 'groupid' => '22', 'ts' => 2],
    // .02 auf anderen ifIndex verschoben
    ['mac' => 'cc:00:00:00:00:02', 'hostid' => '10', 'port' => 'Gi1/0/8', 'ifindex' => '8', 'ip' => '10.0.0.99', 'groupid' => '22', 'ts' => 2],  // + IP-Wechsel
    // .03 bekommt erstmals eine IP -> KEIN IP-Wechsel (leere Seite)
    ['mac' => 'cc:00:00:00:00:03', 'hostid' => '10', 'port' => 'Gi1/0/3', 'ifindex' => '3', 'ip' => '10.0.0.13', 'groupid' => '22', 'ts' => 2],
    // .04 ganz neu
    ['mac' => 'cc:00:00:00:00:04', 'hostid' => '11', 'port' => 'Gi1/0/4', 'ifindex' => '4', 'ip' => '10.0.0.14', 'groupid' => '22', 'ts' => 2],
]);
$d = PresenceDiff::compare($base, $now);
check('[neu, verschoben, IP-Wechsel, Konflikt]', $n($d), [1, 1, 1, 0]);
check('neu ist .04',           $d['new'][0]['mac'] ?? '', 'cc:00:00:00:00:04');
check('verschoben ist .02',    $d['moved'][0]['mac'] ?? '', 'cc:00:00:00:00:02');
check('IP-Wechsel ist .02',    $d['ip_changed'][0]['mac'] ?? '', 'cc:00:00:00:00:02');
check('IP-Wechsel von->auf',   [$d['ip_changed'][0]['from'] ?? '', $d['ip_changed'][0]['to'] ?? ''], ['10.0.0.12', '10.0.0.99']);

// Umzug auf einen anderen SWITCH (Host) zaehlt, auch ohne ifIndex-Vergleich
$bH = PresenceDiff::snapshot([['mac' => 'dd:00:00:00:00:01', 'hostid' => '10', 'port' => 'p1', 'ifindex' => '1', 'groupid' => '22', 'ts' => 1]]);
$nH = PresenceDiff::snapshot([['mac' => 'dd:00:00:00:00:01', 'hostid' => '20', 'port' => 'p1', 'ifindex' => '1', 'groupid' => '22', 'ts' => 2]]);
check('anderer Switch = verschoben', count(PresenceDiff::compare($bH, $nH)['moved']), 1);

// gleicher ifIndex, aber Portname-Wechsel (ifName-Item kam/ging) = KEIN Move
$bP = PresenceDiff::snapshot([['mac' => 'dd:00:00:00:00:02', 'hostid' => '10', 'port' => '8',        'ifindex' => '8', 'groupid' => '22', 'ts' => 1]]);
$nP = PresenceDiff::snapshot([['mac' => 'dd:00:00:00:00:02', 'hostid' => '10', 'port' => 'Gi1/0/8', 'ifindex' => '8', 'groupid' => '22', 'ts' => 2]]);
check('gleicher ifIndex, Label-Wechsel = kein Move', count(PresenceDiff::compare($bP, $nP)['moved']), 0);

// ── Impersonation: fremde MAC antwortet auf die IP eines Hosts ────────────
echo "\n  impersonation: fremde OUI auf eigener IP, Eigen-/Gleich-OUI schweigt\n";
// Nachstellung des realen Anlasses (ein Switch, dessen Mgmt-IP von einem
// fremden Geraet anderer Hersteller-OUI uebernommen wurde). ALLE Werte erfunden.
$OWN     = 'aa:bb:cc:00:00:01';   // Eigen-MAC des Hosts (OUI aa:bb:cc)
$INTRUDE = 'd0:0d:fe:00:00:09';   // Eindringling, andere OUI (d0:0d:fe)
$ident = [
    ['hostid' => '10', 'groupid' => '27', 'ip' => '10.0.0.17', 'macs' => [$OWN]],
];
$arp = ['27' => ['10.0.0.17' => [$INTRUDE => true]]];
$im  = PresenceDiff::impersonations($ident, $arp);
check('fremde OUI -> ein Treffer',       count($im), 1);
check('Opfer-Host benannt',              $im[0]['victim'] ?? '', '10');
check('Eindringling-MAC gelistet',       $im[0]['by'] ?? [], [$INTRUDE]);
check('erwartete Eigen-MAC genannt',     $im[0]['expected'] ?? '', $OWN);

// Eigene MAC auf eigener IP = kein Konflikt.
check('eigene MAC antwortet = still',
    count(PresenceDiff::impersonations(
        [['hostid' => '10', 'groupid' => '27', 'ip' => '10.0.0.17', 'macs' => [$OWN]]],
        ['27' => ['10.0.0.17' => [$OWN => true]]])), 0);

// Andere MAC, aber GLEICHE OUI (zweite Schnittstelle/Mgmt-VLAN) = still (v1-Sperre).
check('gleiche OUI, andere MAC = still (v1)',
    count(PresenceDiff::impersonations(
        [['hostid' => '10', 'groupid' => '27', 'ip' => '10.0.0.17', 'macs' => [$OWN]]],
        ['27' => ['10.0.0.17' => ['aa:bb:cc:00:00:ff' => true]]])), 0);

// Host ohne Eigen-MAC ist nicht beurteilbar.
check('ohne Eigen-MAC = nicht beurteilt',
    count(PresenceDiff::impersonations(
        [['hostid' => '10', 'groupid' => '27', 'ip' => '10.0.0.17', 'macs' => []]],
        ['27' => ['10.0.0.17' => [$INTRUDE => true]]])), 0);

// Gruppen-lokal: dieselbe IP in einer ANDEREN Gruppe zaehlt nicht.
check('IP nur in anderer Gruppe = still',
    count(PresenceDiff::impersonations(
        [['hostid' => '10', 'groupid' => '27', 'ip' => '10.0.0.17', 'macs' => [$OWN]]],
        ['30' => ['10.0.0.17' => [$INTRUDE => true]]])), 0);

// Mehrere Eigen-MACs (basemac + chassis verschiedener OUI): beide decken ab.
check('fremd nur wenn zu KEINER Eigen-OUI passend',
    count(PresenceDiff::impersonations(
        [['hostid' => '10', 'groupid' => '27', 'ip' => '10.0.0.17',
          'macs' => [$OWN, 'd0:0d:fe:11:22:33']]],
        ['27' => ['10.0.0.17' => [$INTRUDE => true]]])), 0);

// ── filterByVisible ───────────────────────────────────────────────────────
echo "\n  filterByVisible: unsichtbarer Host faellt raus\n";
$vis = PresenceDiff::filterByVisible($base, ['10' => true]);  // nur Host 10 sichtbar
check('alle an Host 10 bleiben',  count($vis), 3);
$vis2 = PresenceDiff::filterByVisible($now, ['10' => true]);  // .04 haengt an Host 11
check('Host 11 (.04) faellt raus', isset($vis2['cc:00:00:00:00:04@22']), false);

echo "\n", $failures === 0
    ? "=== ALLE TESTS BESTANDEN ===\n"
    : "=== {$failures} TEST(S) FEHLGESCHLAGEN ===\n";
exit($failures === 0 ? 0 : 1);
