<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\LinkStateCorrelation.
 *
 * Der heikle Teil ist die FALSCHE Kante. Der Test haelt vor allem die
 * Diskriminatoren fest, die sie verhindern: Byte-Erhaltung (zwei Ports mit
 * gleicher Traffic-FORM aber anderer MENGE sind KEIN Kabel — der Tagesgang),
 * das Volumen-Gate (stille Ports), die beidseitige Kreuzkorrelation, und dass
 * Flap allein (Gemeinsame-Ursache) per Default kein Vorschlag ist.
 *
 * Alle Werte erfunden. Laeuft ohne DB/Session/HTTP — nur PHP.
 *
 * Aufruf:  php tests/LinkStateCorrelationTest.php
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

use Modules\NetworkTopology\Topology\LinkStateCorrelation as LSC;

$pass = 0;
$fail = 0;
function check(string $label, $got, $want): void {
    global $pass, $fail;
    $ok = $got === $want;
    if ($ok) { $pass++; } else { $fail++; }
    printf("  [%s] %-52s got=%-22s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $label,
        var_export($got, true), var_export($want, true));
}

// ── pearson ────────────────────────────────────────────────────────────────
$asc  = [1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0];
$asc2 = [2.0, 4.0, 6.0, 8.0, 10.0, 12.0, 14.0];      // perfekt positiv
$desc = [7.0, 6.0, 5.0, 4.0, 3.0, 2.0, 1.0];         // perfekt negativ
check('pearson: perfekt positiv', round((float) LSC::pearson($asc, $asc2), 3), 1.0);
check('pearson: perfekt negativ', round((float) LSC::pearson($asc, $desc), 3), -1.0);
check('pearson: konstante Reihe -> null', LSC::pearson($asc, [5.0,5.0,5.0,5.0,5.0,5.0,5.0]), null);
check('pearson: zu wenige Punkte -> null', LSC::pearson([1.0,2.0,3.0], [1.0,2.0,3.0]), null);
// null-Luecken paarweise ausgelassen: hier bleiben 6 Paare -> ok, r=1
$gap  = [1.0, 2.0, null, 4.0, 5.0, 6.0, 7.0];
$gap2 = [2.0, 4.0, 9.9,  8.0, 10.0, 12.0, 14.0];
check('pearson: null-Luecken ausgelassen', round((float) LSC::pearson($gap, $gap2), 3), 1.0);

// ── trafficEvidence ──────────────────────────────────────────────────────────
// Echtes Kabel: A.out == B.in, A.in == B.out (Byte-Erhaltung), variabel, Volumen.
$aOut = [1e6, 5e6, 2e6, 8e6, 3e6, 7e6, 4e6];
$bIn  = [1e6, 5e6, 2e6, 8e6, 3e6, 7e6, 4e6];
$aIn  = [2e6, 1e6, 6e6, 3e6, 9e6, 2e6, 5e6];
$bOut = [2e6, 1e6, 6e6, 3e6, 9e6, 2e6, 5e6];
$tr = LSC::trafficEvidence($aIn, $aOut, $bIn, $bOut);
check('traffic: echtes Kabel -> Beleg', is_array($tr), true);
check('traffic: r_cross ~1', $tr ? round($tr['r_cross'], 2) : null, 1.0);

// Tagesgang-Falle: GLEICHE Form, aber 10x andere Menge -> Byte-Erhaltung reisst.
$bIn10  = array_map(static fn($v) => $v * 10, $bIn);
$bOut10 = array_map(static fn($v) => $v * 10, $bOut);
check('traffic: gleiche Form, andere Menge -> null',
    LSC::trafficEvidence($aIn, $aOut, $bIn10, $bOut10), null);

// Stille Ports: Mengen stimmen ueberein, aber unter min_bps -> null.
$idleA = [10.0, 20.0, 15.0, 30.0, 12.0, 25.0, 18.0];
check('traffic: stille Ports -> null',
    LSC::trafficEvidence($idleA, $idleA, $idleA, $idleA), null);

// Nur EINE Kreuzrichtung korreliert -> null (beide noetig). A.in~B.out stimmt
// (bOut == aIn), aber B.in ist perfekt ANTI-korreliert zu A.out -> rOI < min_r.
$antiBin = [8e6, 4e6, 7e6, 1e6, 6e6, 2e6, 5e6];   // 9e6 - aOut, also r = -1
check('traffic: nur eine Richtung korreliert -> null',
    LSC::trafficEvidence($aIn, $aOut, $antiBin, $bOut), null);

// ── flapEvidence ─────────────────────────────────────────────────────────────
// up=1, down=2. Beide flappen in denselben Buckets in dieselbe Richtung.
$operA = [1, 1, 2, 2, 1, 1, 2];       // down@2, up@4, down@6
$operB = [1, 1, 2, 2, 1, 1, 2];
$fl = LSC::flapEvidence($operA, $operB);
check('flap: gleichzeitig -> Beleg', is_array($fl), true);
check('flap: coincident = 3', $fl['coincident'] ?? null, 3);

// Gegenlaeufig (A down waehrend B up) -> nicht koinzident genug.
$operC = [2, 2, 1, 1, 2, 2, 1];       // invertiert zu operA
check('flap: gegenlaeufig -> null', LSC::flapEvidence($operA, $operC), null);

// Nur ein gemeinsamer Flap < min_flaps -> null. operD flappt einmal (down@2),
// bleibt sonst stabil — A's up@4/down@6 finden keinen Partner (auch nicht per
// flap_tol=1). coincident=1 < min_flaps=2.
$operD = [1, 1, 2, 2, 2, 2, 2];       // nur down@2 gemeinsam mit A
check('flap: zu wenige gemeinsame -> null', LSC::flapEvidence($operA, $operD), null);

// ── scorePair: Policy ────────────────────────────────────────────────────────
$portA = ['hostid' => '10', 'ifindex' => '3', 'in' => $aIn, 'out' => $aOut, 'oper' => $operA];
$portB = ['hostid' => '20', 'ifindex' => '5', 'in' => $bIn, 'out' => $bOut, 'oper' => $operB];
$sp = LSC::scorePair($portA, $portB);
check('scorePair: Traffic+Flap -> Beleg', is_array($sp), true);
check('scorePair: basis traffic+flap', $sp['basis'] ?? null, 'traffic+flap');

// Flap allein, kein Traffic: Policy 'traffic' (Default) -> null.
$flapOnlyA = ['hostid' => '10', 'ifindex' => '3', 'in' => $idleA, 'out' => $idleA, 'oper' => $operA];
$flapOnlyB = ['hostid' => '20', 'ifindex' => '5', 'in' => $idleA, 'out' => $idleA, 'oper' => $operB];
check('scorePair: Flap allein, Default -> null', LSC::scorePair($flapOnlyA, $flapOnlyB), null);
// Mit Policy 'any' wird Flap allein zum (schwachen) Beleg — nur fuer Messlaeufe.
$spAny = LSC::scorePair($flapOnlyA, $flapOnlyB, ['require' => 'any']);
check('scorePair: Flap allein, any -> basis flap', $spAny['basis'] ?? null, 'flap');

// ── rank: Ausschluesse + Sortierung ──────────────────────────────────────────
$ports = [
    ['hostid' => '10', 'ifindex' => '3', 'in' => $aIn, 'out' => $aOut, 'oper' => $operA],
    ['hostid' => '20', 'ifindex' => '5', 'in' => $bIn, 'out' => $bOut, 'oper' => $operB],
    // selber Host wie der erste: darf nicht gepaart werden
    ['hostid' => '10', 'ifindex' => '4', 'in' => $aOut, 'out' => $aIn, 'oper' => $operA],
];
$ranked = LSC::rank($ports, []);
check('rank: ein Vorschlag (10<->20)', count($ranked), 1);
check('rank: nicht derselbe Host', ($ranked[0]['a'] ?? '') !== ($ranked[0]['b'] ?? ''), true);

// bekannte Kante 10|20 -> kein Vorschlag mehr
$known = [LSC::pairKey('10', '20') => true];
check('rank: bekannte Kante ausgeschlossen', count(LSC::rank($ports, $known)), 0);

// ── rateSeries / stateSeries ─────────────────────────────────────────────────
// Raster: timeFrom=1000, bucket=10s, 4 Buckets (1000..1040).
// Counter (Bytes), +1000 B je 10s -> 800 bit/s, * factor 8.
$ctr = [
    ['clock' => 1001, 'value' => 5000.0],   // Bucket 0
    ['clock' => 1011, 'value' => 6000.0],   // Bucket 1: +1000 B / 10s
    ['clock' => 1021, 'value' => 7000.0],   // Bucket 2: +1000 B / 10s
    ['clock' => 1031, 'value' => 7500.0],   // Bucket 3: +500  B / 10s
];
$rs = LSC::rateSeries($ctr, 1000, 10, 4, true, 8);
check('rateSeries: Bucket0 ohne Vorgaenger -> null', $rs[0], null);
check('rateSeries: Counter-Delta -> bit/s', $rs[1], 800.0);     // 1000B*8/10s
check('rateSeries: halbe Rate',             $rs[3], 400.0);     // 500B*8/10s
// Counter-Reset (Wert faellt) -> null, nicht negativ.
$reset = [['clock' => 1001, 'value' => 9000.0], ['clock' => 1011, 'value' => 10.0]];
check('rateSeries: Reset -> null', LSC::rateSeries($reset, 1000, 10, 2, true, 8)[1], null);
// Rate-Item (net.if, schon bit/s): Wert direkt, factor 1.
$rate = [['clock' => 1005, 'value' => 300.0], ['clock' => 1015, 'value' => 500.0]];
$rr = LSC::rateSeries($rate, 1000, 10, 2, false, 1);
check('rateSeries: Rate-Item direkt', $rr[0], 300.0);

// stateSeries: letzter Zustand je Bucket, null wo leer.
$st = [['clock' => 1002, 'value' => 1], ['clock' => 1004, 'value' => 2], ['clock' => 1025, 'value' => 1]];
$ss = LSC::stateSeries($st, 1000, 10, 4);
check('stateSeries: letzter im Bucket', $ss[0], 2);    // 1004 schlaegt 1002
check('stateSeries: leerer Bucket null', $ss[1], null);
check('stateSeries: Bucket2',            $ss[2], 1);

// ── edgeKey: ungeordnet ueber Endpunkte UND Ports ─────────────────────────────
check('edgeKey: A/B-Swap gleich',
    LSC::edgeKey('10', '3', '20', '5') === LSC::edgeKey('20', '5', '10', '3'), true);
check('edgeKey: andere Ports -> anderer Schluessel',
    LSC::edgeKey('10', '3', '20', '5') === LSC::edgeKey('10', '4', '20', '5'), false);

// ── confirm: Persistenz-Gate ─────────────────────────────────────────────────
// Eine Guess-Kante wird NIE aus einem Snapshot gezeichnet: erst nach Belegung in
// mind. MIN_SEEN der letzten WINDOW Laeufe. Das filtert genau das grenzwertige
// Paar weg, das mit der Fensterlage kippt (ROADMAP "Messung 2").
$cand = static fn($a, $ai, $b, $bi, $s = 0.95) => ['a' => $a, 'ai' => $ai, 'b' => $b, 'bi' => $bi, 'score' => $s];
// 12 Laeufe: E1 (10/3<->20/5) in 10, E2 (10/4<->30/7) nur in 3 (grenzwertig).
$runs = [];
for ($i = 0; $i < 12; $i++) {
    $run = [];
    if ($i < 10) { $run[] = $cand('10', '3', '20', '5', 0.90); }
    if ($i < 3)  { $run[] = $cand('10', '4', '30', '7', 0.80); }
    $runs[] = $run;
}
$conf = LSC::confirm($runs, LSC::CONFIRM_MIN_SEEN, LSC::CONFIRM_WINDOW);
check('confirm: nur das stabile Paar bleibt', count($conf), 1);
check('confirm: seen = 10', $conf[0]['seen'] ?? null, 10);
check('confirm: runs = 12', $conf[0]['runs'] ?? null, 12);
$confKeys = array_map(static fn($e) => LSC::edgeKey($e['a'], $e['ai'], $e['b'], $e['bi']), $conf);
check('confirm: grenzwertiges Paar (3<8) ausgeschlossen',
    in_array(LSC::edgeKey('10', '4', '30', '7'), $confKeys, true), false);

// Orientierung kanonisch: vertauschte Reihenfolge = dieselbe Kante, stabile Endpunkte.
$cs = LSC::confirm([[$cand('10', '3', '20', '5')], [$cand('20', '5', '10', '3')], [$cand('10', '3', '20', '5')]], 3, 0);
check('confirm: Swap = dieselbe Kante (seen 3)', $cs[0]['seen'] ?? null, 3);
check('confirm: Endpunkte kanonisch sortiert',
    ($cs[0]['a'] . ':' . $cs[0]['ai']) <= ($cs[0]['b'] . ':' . $cs[0]['bi']), true);

// Doppelnennung im selben Lauf zaehlt einmal, bester Score gewinnt.
$cd = LSC::confirm([[$cand('10', '3', '20', '5', 0.9), $cand('20', '5', '10', '3', 0.95)]], 1, 0);
check('confirm: Doppelnennung zaehlt einmal', $cd[0]['seen'] ?? null, 1);
check('confirm: bester Score im Lauf', $cd[0]['score'] ?? null, 0.95);

// window schneidet alte Laeufe ab: nur in den ERSTEN 8 von 20 belegt -> im Fenster 12 nie.
$old = [];
for ($i = 0; $i < 20; $i++) {
    $old[] = ($i < 8) ? [$cand('10', '3', '20', '5')] : [];
}
check('confirm: window schneidet alte Laeufe ab', count(LSC::confirm($old, 1, 12)), 0);

echo "\n";
if ($fail === 0) {
    echo "✓ LinkStateCorrelation: Pearson, Byte-Erhaltung, Flap-Stuetze, rank-Ausschluesse, Persistenz-Gate.\n";
    echo "=== ALLE TESTS BESTANDEN ===\n";
    exit(0);
}
printf("=== %d FEHLGESCHLAGEN, %d bestanden ===\n", $fail, $pass);
exit(1);
