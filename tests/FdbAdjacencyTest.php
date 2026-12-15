<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\FdbAdjacency.
 *
 * Die heikle Aussage ist „direkt gegen transitiv": greift der Allein-am-Port-
 * Test daneben, entsteht in einer Kette A—B—C eine falsche A—C-Kante — eine
 * erfundene Nachbarschaft, die wie Messung aussieht. Genau das (und das
 * bewusste Schweigen der beidseitigen Stufe an den Kettenenden) faengt dieser
 * Test. Alle MAC-Werte sind erfunden.
 *
 * Laeuft ohne DB/Session/HTTP/Zabbix — nur PHP.
 *
 * Aufruf:  php tests/FdbAdjacencyTest.php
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

use Modules\NetworkTopology\Topology\FdbAdjacency;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-54s got=%-24s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what,
        var_export($got, true), var_export($want, true));
}

// Erfundene Eigen-MACs je Switch (eine Quelle fuer alle Szenarien).
$MAC = [
    's1' => 'aa:bb:cc:00:00:01',
    's2' => 'aa:bb:cc:00:00:02',
    's3' => 'aa:bb:cc:00:00:03',
];
$ENDPOINT = 'de:ad:be:ef:00:99';   // Endgeraet, steht in KEINER Eigen-MAC-Karte

// ── 1) Isoliertes Zwei-Switch-Segment: beidseitig FEUERT ─────────────────────
// s1 sieht s2 allein auf P1, s2 sieht s1 allein auf P2. Dazu eine Endgeraete-
// MAC am Zugangsport von s1 — die MUSS ignoriert werden (kein Laerm).
$self = ['s1' => [$MAC['s1']], 's2' => [$MAC['s2']]];
$hits = [
    ['hostid' => 's1', 'mac' => $MAC['s2'],  'port' => 'Gi1/0/1', 'ts' => 100, 'vlan' => null],
    ['hostid' => 's1', 'mac' => $ENDPOINT,   'port' => 'Gi1/0/8', 'ts' => 100, 'vlan' => null],
    ['hostid' => 's2', 'mac' => $MAC['s1'],  'port' => 'Gi1/0/2', 'ts' => 105, 'vlan' => null],
];
$r = FdbAdjacency::build($self, $hits);
check('pair: eine Kante',        count($r['edges']),            1);
check('pair: from',              $r['edges'][0]['from'],        's1');
check('pair: to',                $r['edges'][0]['to'],          's2');
check('pair: src=fdb',           $r['edges'][0]['src'],         ['fdb']);
check('pair: port s1',           $r['edges'][0]['ports']['s1'], 'Gi1/0/1');
check('pair: port s2',           $r['edges'][0]['ports']['s2'], 'Gi1/0/2');
check('pair: ts = neuester',     $r['edges'][0]['ts'],          105);
check('pair: confidence',        $r['edges'][0]['confidence'],  'fdb-mutual');
check('pair: stats mutual',      $r['stats']['mutual'],         1);
check('pair: self_mac_hosts',    $r['stats']['self_mac_hosts'], 2);

// ── 2) Kette A—B—C ohne jedes LLDP: beidseitig schweigt, EINSEITIG deckt ab ──
// s2 sieht s1 allein (Port-A) und s3 allein (Port-C). s1 sieht ueber seinen
// einen Uplink s2 UND s3 (beide jenseits) -> Transit. s3 ebenso s2 UND s1.
// Ergebnis: ZWEI einseitige Kanten s1—s2 und s2—s3 (beide ECHT), mutual=0, und
// vor allem KEIN falsches s1—s3.
$self = ['s1' => [$MAC['s1']], 's2' => [$MAC['s2']], 's3' => [$MAC['s3']]];
$hits = [
    ['hostid' => 's2', 'mac' => $MAC['s1'], 'port' => 'P2a', 'ts' => 10, 'vlan' => null],
    ['hostid' => 's2', 'mac' => $MAC['s3'], 'port' => 'P2c', 'ts' => 10, 'vlan' => null],
    ['hostid' => 's1', 'mac' => $MAC['s2'], 'port' => 'P1',  'ts' => 10, 'vlan' => null],
    ['hostid' => 's1', 'mac' => $MAC['s3'], 'port' => 'P1',  'ts' => 10, 'vlan' => null],
    ['hostid' => 's3', 'mac' => $MAC['s2'], 'port' => 'P3',  'ts' => 10, 'vlan' => null],
    ['hostid' => 's3', 'mac' => $MAC['s1'], 'port' => 'P3',  'ts' => 10, 'vlan' => null],
];
$r = FdbAdjacency::build($self, $hits);
$pairs = array_map(static function ($e) { return $e['from'] . '-' . $e['to']; }, $r['edges']);
sort($pairs);
$confs = array_values(array_unique(array_map(static function ($e) { return $e['confidence']; }, $r['edges'])));
$hasS1S3 = false;
foreach ($r['edges'] as $e) {
    if (($e['from'] === 's1' && $e['to'] === 's3') || ($e['from'] === 's3' && $e['to'] === 's1')) {
        $hasS1S3 = true;
    }
}
check('chain: zwei Kanten',      count($r['edges']),            2);
check('chain: genau s1—s2,s2—s3',$pairs,                        ['s1-s2', 's2-s3']);
check('chain: KEIN s1—s3',       $hasS1S3,                      false);
check('chain: alle one-sided',   $confs,                        ['fdb-one-sided']);
check('chain: mutual=0',         $r['stats']['mutual'],         0);
check('chain: one_sided=2',      $r['stats']['one_sided'],      2);
check('chain: transit=2',        $r['stats']['skipped_transit'], 2);

// ── 3) Dedup gegen LLDP/CDP: schon vorhandenes Paar wird NICHT doppelt ───────
$self = ['s1' => [$MAC['s1']], 's2' => [$MAC['s2']]];
$hits = [
    ['hostid' => 's1', 'mac' => $MAC['s2'], 'port' => 'Gi1/0/1', 'ts' => 1, 'vlan' => null],
    ['hostid' => 's2', 'mac' => $MAC['s1'], 'port' => 'Gi1/0/2', 'ts' => 1, 'vlan' => null],
];
$r = FdbAdjacency::build($self, $hits, [FdbAdjacency::pair('s1', 's2') => true]);
check('dedup: keine Kante',      count($r['edges']),            0);
check('dedup: skipped_dup=1',    $r['stats']['skipped_dup'],    1);

// ── 4) Mehrdeutige Eigen-MAC + Eigen-MAC am eigenen Port -> ignoriert ────────
// $MAC['s1'] ist faelschlich ZWEI Hosts zugeordnet (geklont) -> als Identitaet
// unbrauchbar, faellt komplett raus. s1 hat zusaetzlich eine saubere MAC. Ein
// Treffer, bei dem s1 seine EIGENE (saubere) MAC auf einem Port sieht, zaehlt
// nicht als Nachbar.
$S1_CLEAN = 'aa:bb:cc:00:00:11';
$self = [
    's1' => [$S1_CLEAN, $MAC['s1']],
    's2' => [$MAC['s2'], $MAC['s1']],   // kollidiert auf $MAC['s1']
];
$hits = [
    ['hostid' => 's1', 'mac' => $S1_CLEAN, 'port' => 'Pself', 'ts' => 1, 'vlan' => null], // eigene MAC
    ['hostid' => 's1', 'mac' => $MAC['s2'], 'port' => 'P1',    'ts' => 1, 'vlan' => null], // s2 (gueltig? s2 self ok)
    ['hostid' => 's2', 'mac' => $MAC['s1'], 'port' => 'P2',    'ts' => 1, 'vlan' => null], // mehrdeutige MAC -> ignoriert
];
$r = FdbAdjacency::build($self, $hits);
// s1 sieht s2 allein; s2 sieht s1 NICHT (dessen MAC ist mehrdeutig) -> EINE
// einseitige Kante, Port nur auf der Beobachterseite (s1).
check('ambig: eine Kante',       count($r['edges']),            1);
check('ambig: one-sided',        $r['edges'][0]['confidence'],  'fdb-one-sided');
check('ambig: port nur s1',      $r['edges'][0]['ports'],       ['s1' => 'P1']);
check('ambig: one_sided=1',      $r['stats']['one_sided'],      1);
check('ambig: mutual=0',         $r['stats']['mutual'],         0);
// Nur s2 hat eine eindeutige Eigen-MAC ($MAC['s2']); $S1_CLEAN ist eindeutig
// -> s1 zaehlt auch. $MAC['s1'] ist mehrdeutig und zaehlt fuer keinen.
check('ambig: self_mac_hosts=2', $r['stats']['self_mac_hosts'], 2);

// ── 5) Portlabel = neuester Allein-am-Port, MAC-Schreibweise egal ────────────
$self = ['s1' => ['AABB.CC00.0001'], 's2' => ['aa-bb-cc-00-00-02']];   // andere Schreibweisen
$hits = [
    ['hostid' => 's1', 'mac' => 'aabbcc000002', 'port' => 'Pold', 'ts' => 10, 'vlan' => null],
    ['hostid' => 's1', 'mac' => 'aabbcc000002', 'port' => 'Pnew', 'ts' => 20, 'vlan' => null],
    ['hostid' => 's2', 'mac' => 'aabbcc000001', 'port' => 'P2',   'ts' => 15, 'vlan' => null],
];
$r = FdbAdjacency::build($self, $hits);
check('newest: eine Kante',      count($r['edges']),            1);
check('newest: port s1 = Pnew',  $r['edges'][0]['ports']['s1'], 'Pnew');
check('newest: ts = 20',         $r['edges'][0]['ts'],          20);

// ── 6b) NUMERISCHE Hostids: der int-Normalisierungs-Fall ─────────────────────
// Echte Hostids sind numerische Strings. Als Array-Schluessel normalisiert PHP
// sie zu int; build() muss an der Schleifengrenze zurueck auf string casten,
// sonst bricht pair(string) unter strict_types ab (HTTP 500 auf echten Daten,
// den der 's1'-Test nie traf). Mutual zwischen 10659 und 10688.
$self = ['10659' => ['aa:bb:cc:00:00:01'], '10688' => ['aa:bb:cc:00:00:02']];
$hits = [
    ['hostid' => '10659', 'mac' => 'aa:bb:cc:00:00:02', 'port' => 'Gi1', 'ts' => 5, 'vlan' => null],
    ['hostid' => '10688', 'mac' => 'aa:bb:cc:00:00:01', 'port' => 'Gi2', 'ts' => 5, 'vlan' => null],
];
$r = FdbAdjacency::build($self, $hits);
check('numeric: eine Kante',     count($r['edges']),            1);
check('numeric: from (string)',  $r['edges'][0]['from'],        '10659');
check('numeric: to (string)',    $r['edges'][0]['to'],          '10688');
check('numeric: mutual',         $r['edges'][0]['confidence'],  'fdb-mutual');

// ── 5c) Einseitig: der Melder ist der BEOBACHTER, nicht das sortierte from ───
// (Review 5.6.40, P2-c). Beobachter s2 sieht s1 allein am Port; s1 sieht s2
// NICHT. pair() sortiert zu from=s1, to=s2 — aber gemeldet hat s2 (=to). Das
// Kanten-Panel darf nicht s1 als Melder zeigen. Genau der Fall, den der
// Review mit einer PHP-Gegenprobe belegt (ein einseitiger Treffer am to-Ende).
$self = ['s1' => ['aa:bb:cc:00:00:01'], 's2' => ['aa:bb:cc:00:00:02']];
$hits = [
    // Nur s2 meldet: s1s Identitaets-MAC allein auf einem Port von s2.
    ['hostid' => 's2', 'mac' => 'aa:bb:cc:00:00:01', 'port' => 'Gi1/0/9', 'ts' => 7, 'vlan' => null],
];
$r = FdbAdjacency::build($self, $hits);
check('reporter: eine Kante',       count($r['edges']),           1);
check('reporter: one-sided',        $r['edges'][0]['confidence'], 'fdb-one-sided');
check('reporter: from sortiert lo', $r['edges'][0]['from'],       's1');
check('reporter: to sortiert hi',   $r['edges'][0]['to'],         's2');
// DER PUNKT: Melder = Beobachter s2 (=to), NICHT das sortierte from s1.
check('reporter: echter Melder s2', $r['edges'][0]['reporter'],   's2');
check('reporter: port nur bei s2',  $r['edges'][0]['ports'],      ['s2' => 'Gi1/0/9']);
// Gegenprobe: dreht man die Rollen (s1 beobachtet s2), ist der Melder s1 (=from).
$r2 = FdbAdjacency::build($self, [
    ['hostid' => 's1', 'mac' => 'aa:bb:cc:00:00:02', 'port' => 'Gi1/0/3', 'ts' => 7, 'vlan' => null],
]);
check('reporter: Gegenrichtung s1', $r2['edges'][0]['reporter'],  's1');
// Mutual traegt auch ein reporter-Feld (einer der beiden); der Client nutzt
// dort beide Endpunkte und ignoriert es — hier nur: Feld ist gesetzt.
$rm = FdbAdjacency::build($self, [
    ['hostid' => 's1', 'mac' => 'aa:bb:cc:00:00:02', 'port' => 'Ga', 'ts' => 7, 'vlan' => null],
    ['hostid' => 's2', 'mac' => 'aa:bb:cc:00:00:01', 'port' => 'Gb', 'ts' => 7, 'vlan' => null],
]);
check('reporter: mutual hat Feld',  in_array($rm['edges'][0]['reporter'], ['s1', 's2'], true), true);

// ── 5d) Altersfenster: beidseitig nur bei frischer Gegenseite (P2-c) ─────────
// Zeitversetzte Sichtungen (FDB-Frische = Zabbix lastclock). Ist die aeltere
// Haelfte aelter als now-maxAge, zaehlt sie nicht als AKTUELLE Bestaetigung ->
// Herabstufung auf einseitig, Melder = die frische Seite, beide Messzeiten
// bleiben erhalten (ts = frisch, ts_peer = alt).
$self = ['s1' => ['aa:bb:cc:00:00:01'], 's2' => ['aa:bb:cc:00:00:02']];
$mkHits = static function (int $tsA, int $tsB): array {
    return [
        ['hostid' => 's1', 'mac' => 'aa:bb:cc:00:00:02', 'port' => 'Ga', 'ts' => $tsA, 'vlan' => null],
        ['hostid' => 's2', 'mac' => 'aa:bb:cc:00:00:01', 'port' => 'Gb', 'ts' => $tsB, 'vlan' => null],
    ];
};
$NOW = 10000; $MAXAGE = 3600;   // Grenze: alles aelter als 6400 ist veraltet

// Beide frisch -> mutual, beide Messzeiten erhalten.
$r = FdbAdjacency::build($self, $mkHits(9000, 9500), [], $NOW, $MAXAGE);
check('agewin: beide frisch -> mutual',  $r['edges'][0]['confidence'],   'fdb-mutual');
check('agewin: ts = neuere',             $r['edges'][0]['ts'],            9500);
check('agewin: ts_peer = aeltere',       $r['edges'][0]['ts_peer'],      9000);
check('agewin: stale_degraded=0',        $r['stats']['stale_degraded'],  0);

// s2-Haelfte veraltet (5000 < 6400) -> herabstufen, Melder = frische s1.
$r = FdbAdjacency::build($self, $mkHits(9500, 5000), [], $NOW, $MAXAGE);
check('agewin: eine Haelfte alt -> one-sided', $r['edges'][0]['confidence'], 'fdb-one-sided');
check('agewin: Melder = frische Seite s1',     $r['edges'][0]['reporter'],   's1');
check('agewin: ts = frische 9500',             $r['edges'][0]['ts'],         9500);
check('agewin: ts_peer = alte 5000',           $r['edges'][0]['ts_peer'],    5000);
check('agewin: Port nur frische Seite',        $r['edges'][0]['ports'],      ['s1' => 'Ga']);
check('agewin: stale_degraded=1',              $r['stats']['stale_degraded'], 1);
check('agewin: mutual=0',                      $r['stats']['mutual'],        0);
check('agewin: one_sided=1',                   $r['stats']['one_sided'],     1);

// Andersherum veraltet (s1 alt) -> Melder = frische s2, Port nur s2.
$r = FdbAdjacency::build($self, $mkHits(5000, 9500), [], $NOW, $MAXAGE);
check('agewin: andere Haelfte alt -> Melder s2', $r['edges'][0]['reporter'], 's2');
check('agewin: Port nur s2',                     $r['edges'][0]['ports'],    ['s2' => 'Gb']);

// Ohne Fenster (maxAge=0, Default): veraltete Haelfte bleibt mutual (kompat).
$r = FdbAdjacency::build($self, $mkHits(9500, 5000));
check('agewin: ohne Fenster bleibt mutual',   $r['edges'][0]['confidence'],  'fdb-mutual');
check('agewin: ohne Fenster degraded=0',      $r['stats']['stale_degraded'], 0);

// ── 6) pair() ist ungeordnet und numerisch-stabil ────────────────────────────
check('pair: numerisch sortiert', FdbAdjacency::pair('10456', '9999'), '9999|10456');
check('pair: symmetrisch',        FdbAdjacency::pair('9999', '10456'), '9999|10456');
check('pair: lexikografisch',     FdbAdjacency::pair('ghost-b', 'ghost-a'), 'ghost-a|ghost-b');

echo "\n";
if ($failures > 0) {
    fwrite(STDERR, "✖ {$failures} Fehlschlag(e).\n");
    exit(1);
}
echo "✓ FdbAdjacency: Zwei-Switch-Segment (mutual), Kette (one-sided, kein A—C), Dedup, mehrdeutige MAC, Portlabel.\n";
