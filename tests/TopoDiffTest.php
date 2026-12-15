<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\TopoDiff.
 *
 * Der Diff meldet dem Nutzer, was sich im Netz geaendert hat. Faellt er falsch
 * aus, ist das teurer als eine fehlende Meldung: "SW01 umgesteckt" schickt
 * jemanden in den Serverraum. Zwei Fehlerarten sind hier moeglich, und beide
 * haben ihren eigenen Fall unten:
 *
 *   - zu WENIG: der Port-Wechsel faellt durchs Raster (war bis 5.3 so, weil
 *     der Schluessel nur aus dem Host-Paar bestand)
 *   - zu VIEL: nach einem Update stehen Alt-Eintraege ohne Ports in der
 *     Baseline, und jede Kante des Netzes wird als Bewegung gemeldet
 *
 * Laeuft ohne DB/Session/HTTP/Zabbix — nur PHP.
 *
 * Aufruf:  php tests/TopoDiffTest.php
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

use Modules\NetworkTopology\Topology\TopoDiff;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-58s got=%-14s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what,
        var_export($got, true), var_export($want, true));
}

$label = static function ($hid) {
    $map = ['h1' => 'SW01', 'h2' => 'AP-07', 'h3' => 'SW04'];
    return $map[(string) $hid] ?? (string) $hid;
};

/** Kante bauen: from/to plus optional die Ports beider Seiten. */
$edge = static function (string $a, string $b, string $pa = '', string $pb = ''): array {
    $ports = [];
    if ($pa !== '') $ports[$a] = $pa;
    if ($pb !== '') $ports[$b] = $pb;
    return ['from' => $a, 'to' => $b, 'ports' => $ports];
};

echo "\nSnapshot\n";

$snap = TopoDiff::snapshot([$edge('h1', 'h2', 'Gi1/0/18', 'eth0')], $label);
$k    = 'h1|h2';
check('Schluessel ist das sortierte Paar',  array_keys($snap), [$k]);
check('Label der einen Seite',              $snap[$k]['a'],  'SW01');
check('Port seitenrichtig zugeordnet',      $snap[$k]['pa'], 'Gi1/0/18');
check('Port der Gegenseite',                $snap[$k]['pb'], 'eth0');

// Die Internet-Wolke ist virtuell und wird pro Render neu injiziert — sie waere
// sonst bei jedem Layoutwechsel "neu".
$snapI = TopoDiff::snapshot([
    $edge('h1', 'h2'),
    ['from' => 'internet_root', 'to' => 'h1', '_isInternetEdge' => true],
], $label);
check('Internet-Kante zaehlt nicht mit',    count($snapI), 1);

echo "\nNeu und verschwunden\n";

$alt = TopoDiff::snapshot([$edge('h1', 'h2', 'Gi1/0/18', 'eth0')], $label);
$neu = TopoDiff::snapshot([$edge('h1', 'h3', 'Te1/1', 'Te1/48')], $label);
$d   = TopoDiff::compare($alt, $neu);

check('neue Kante gemeldet',                count($d['added']),   1);
check('verschwundene Kante gemeldet',       count($d['removed']), 1);
check('nichts als Bewegung gemeldet',       count($d['moved']),   0);
check('Namen der neuen Kante',              $d['added'][0]['b'],  'SW04');

echo "\nOhne Baseline\n";

$d0 = TopoDiff::compare(null, $neu);
check('erster Lauf meldet nichts',          count($d0['added']) + count($d0['removed']) + count($d0['moved']), 0);

echo "\nPort-Move — der Fall, der bis 5.3 durchfiel\n";

$vorher  = TopoDiff::snapshot([$edge('h1', 'h2', 'Gi1/0/18', 'eth0')], $label);
$nachher = TopoDiff::snapshot([$edge('h1', 'h2', 'Gi1/0/22', 'eth0')], $label);
$dm      = TopoDiff::compare($vorher, $nachher);

check('Paar unveraendert -> nicht added',   count($dm['added']),   0);
check('Paar unveraendert -> nicht removed', count($dm['removed']), 0);
check('aber als Bewegung gemeldet',         count($dm['moved']),   1);
check('nennt den betroffenen Host',         $dm['moved'][0]['ports'][0]['host'], 'SW01');
check('nennt den alten Port',               $dm['moved'][0]['ports'][0]['from'], 'Gi1/0/18');
check('nennt den neuen Port',               $dm['moved'][0]['ports'][0]['to'],   'Gi1/0/22');
check('nur die geaenderte Seite',           count($dm['moved'][0]['ports']),     1);

// Gar keine Aenderung darf auch nichts melden — sonst waere jeder Poll eine
// Bewegung.
$dg = TopoDiff::compare($vorher, $vorher);
check('identischer Stand meldet nichts',    count($dg['moved']),   0);

echo "\nAltbestand in der Baseline — die teure Fehlerart\n";

// Nach einem Update liegen in APCu noch Eintraege der ALTEN Form: numerisch
// indiziert [labelA, labelB], ohne Ports. Wuerde das als "Port von '' auf
// 'Gi1/0/18' gewechselt" gelesen, meldete die erste Abfrage nach dem Update
// JEDE Kante des Netzes als Bewegung.
$altesFormat = ['h1|h2' => ['SW01', 'AP-07']];
$dA = TopoDiff::compare($altesFormat, $vorher);

check('Alt-Eintrag ohne Ports -> keine Bewegung', count($dA['moved']),   0);
check('Alt-Eintrag -> auch nicht added',          count($dA['added']),   0);
check('Alt-Eintrag -> auch nicht removed',        count($dA['removed']), 0);

// Und umgekehrt: verschwindet eine Kante, deren Baseline-Eintrag noch alt ist,
// muss die Meldung trotzdem lesbare Namen tragen.
$dA2 = TopoDiff::compare($altesFormat, []);
check('altes Format -> Namen in removed',   $dA2['removed'][0]['a'], 'SW01');

echo "\nPort erstmals oder nicht mehr gemeldet\n";

// Ein leerer Wert auf einer Seite heisst "unbekannt", nicht "umgesteckt".
// Ein Geraet, das nach einem Template-Update erstmals Ports meldet, hat nichts
// am Kabel geaendert.
$ohnePort = TopoDiff::snapshot([$edge('h1', 'h2', '', 'eth0')], $label);
check('Port kommt neu dazu -> keine Bewegung',  count(TopoDiff::compare($ohnePort, $vorher)['moved']), 0);
check('Port faellt weg -> keine Bewegung',      count(TopoDiff::compare($vorher, $ohnePort)['moved']), 0);

echo "\nBeide Seiten umgesteckt\n";

$beide = TopoDiff::snapshot([$edge('h1', 'h2', 'Gi1/0/22', 'eth3')], $label);
$dB    = TopoDiff::compare($vorher, $beide);
check('zwei geaenderte Ports an einer Kante',   count($dB['moved'][0]['ports']), 2);

// ── Alterung ───────────────────────────────────────────────────────────────
//
// LLDP-Tabellen haben Aussetzer. Ohne Frist sprang die Karte bei jedem davon:
// Kante weg, Toast, naechster Poll, Kante wieder da, Toast. Nach dem dritten
// Fehlalarm ignoriert man die Meldung — dann ist sie wertlos.

echo "\nLabel-Wechsel ist kein Umstecken\n";

// Wechselwirkung zweier Aenderungen aus 5.3: die Portbezeichnung kommt jetzt
// aus ifName statt aus dem ifIndex. Faellt dieses Item aus, steht wieder "9"
// statt "Gi1/0/9" — ohne dass jemand ein Kabel angefasst hat. Ueber Labels
// verglichen gaebe das einen falschen Alarm, und der schickt jemanden in den
// Serverraum.
$mitIdx = static function (string $lbl) {
    return ['h1|h2' => ['a'=>'SW01','b'=>'AP-07','pa'=>$lbl,'pb'=>'eth0','ia'=>'9','ib'=>'2']];
};
$dL = TopoDiff::compare($mitIdx('Gi1/0/9'), $mitIdx('9'));
check('Label wechselt, Index gleich -> kein Alarm', count($dL['moved']), 0);

// Aendert sich der INDEX, ist es echt.
$echt = ['h1|h2' => ['a'=>'SW01','b'=>'AP-07','pa'=>'Gi1/0/22','pb'=>'eth0','ia'=>'22','ib'=>'2']];
$dE = TopoDiff::compare($mitIdx('Gi1/0/9'), $echt);
check('Index wechselt -> Bewegung',                count($dE['moved']), 1);

// Ohne Index auf beiden Seiten bleibt der Label-Vergleich als Rueckfall.
$ohneIdx = static function (string $lbl) {
    return ['h1|h2' => ['a'=>'SW01','b'=>'AP-07','pa'=>$lbl,'pb'=>'eth0']];
};
$dR = TopoDiff::compare($ohneIdx('Gi1/0/18'), $ohneIdx('Gi1/0/22'));
check('ohne Index -> Label entscheidet',           count($dR['moved']), 1);

echo "\nRueckkehr einer Kante\n";

// Eine Kante, die weg war und zurueckkommt, ist eine Nachricht. Sonst
// widersprechen sich Karte (badged sie als neu) und Toast (schwiege).
$eR  = TopoDiff::snapshot([$edge('h1', 'h2', 'Gi1/0/18', 'eth0')], $label);
$r1  = TopoDiff::ageOut(TopoDiff::ageOut(null, $eR, 100, 900)['store'], [], 200, 900);
check('vorher: Eintrag ist alternd',   $r1['store']['h1|h2']['stale'] ?? null, true);
$dRk = TopoDiff::compare($r1['store'], $eR);
check('Rueckkehr wird als neu gemeldet', count($dRk['added']), 1);

echo "\nAlterung\n";

$e1  = TopoDiff::snapshot([$edge('h1', 'h2', 'Gi1/0/18', 'eth0')], $label);
$T   = 900;

// Erster Lauf: alles frisch, nichts alternd.
$a1 = TopoDiff::ageOut(null, $e1, 1000, $T);
check('erster Lauf -> nichts alternd',       count($a1['stale']), 0);
check('erster Lauf -> im Speicher',          count($a1['store']), 1);
check('Zeitstempel gesetzt',                 $a1['store']['h1|h2']['seen'], 1000);

// Kante faellt aus, kurz danach: alternd, bleibt auf der Karte.
$a2 = TopoDiff::ageOut($a1['store'], [], 1100, $T);
check('kurz weg -> alternd',                 count($a2['stale']), 1);
check('alternd -> bleibt im Speicher',       count($a2['store']), 1);
check('alternd -> markiert',                 $a2['store']['h1|h2']['stale'] ?? null, true);
check('alternd -> Zeitstempel NICHT erneuert', $a2['store']['h1|h2']['seen'], 1000);

// Immer noch weg, aber jetzt zu lange.
$a3 = TopoDiff::ageOut($a2['store'], [], 1000 + $T + 1, $T);
check('zu alt -> endgueltig weg',            count($a3['stale']), 0);
check('zu alt -> auch aus dem Speicher',     count($a3['store']), 0);

// Kommt sie zurueck, ist sie wieder frisch und nicht mehr markiert.
$a4 = TopoDiff::ageOut($a2['store'], $e1, 1200, $T);
check('zurueck -> nicht mehr alternd',       count($a4['stale']), 0);
check('zurueck -> Zeitstempel erneuert',     $a4['store']['h1|h2']['seen'], 1200);
check('zurueck -> Markierung weg',           isset($a4['store']['h1|h2']['stale']), false);

// DIE WIEDERHOLUNGSFALLE: eine alternde Kante steht noch im Speicher. Ohne
// Markierung faende compare() sie bei JEDEM Poll erneut als verschwunden und
// meldete sie wieder und wieder.
$d1 = TopoDiff::compare($a1['store'], []);
check('Verschwinden wird EINMAL gemeldet',   count($d1['removed']), 1);
$d2 = TopoDiff::compare($a2['store'], []);
check('alternde Kante nicht erneut gemeldet', count($d2['removed']), 0);

// Altbestand ohne Zeitstempel darf nicht wiederbelebt werden — sonst zoege
// die erste Abfrage nach einem Update jede laengst tote Kante zurueck.
$altbestand = ['h1|h2' => ['a'=>'SW01','b'=>'AP-07','pa'=>'','pb'=>'']];
$a5 = TopoDiff::ageOut($altbestand, [], 5000, $T);
check('ohne Zeitstempel -> nicht alternd',   count($a5['stale']), 0);
check('ohne Zeitstempel -> nicht behalten',  count($a5['store']), 0);

echo "\nNeu aufgetauchte Kanten\n";

// Gegenstueck zur Alterung: eine neue Kante ist eine Weile als neu erkennbar.
// OHNE Baseline ist nichts neu — sonst leuchtete beim ersten Poll die ganze
// Karte gruen, und ohne APCu (NtCache liefert dann immer null) dauerhaft.
$n0 = TopoDiff::ageOut(null, $e1, 2000, $T);
check('ohne Baseline -> nichts ist neu',     isset($n0['store']['h1|h2']['first']), false);

// Mit Baseline: eine Kante, die vorher nicht da war, ist neu.
$leer = TopoDiff::ageOut(null, [], 1900, $T);
$n1   = TopoDiff::ageOut($leer['store'], $e1, 2000, $T);
check('erstes Auftauchen -> first gesetzt',  $n1['store']['h1|h2']['first'], 2000);

// Bleibt sie, bleibt auch der erste Zeitpunkt stehen — sonst waere jede Kante
// bei jedem Poll wieder neu.
$n2 = TopoDiff::ageOut($n1['store'], $e1, 2500, $T);
check('bleibt bestehen -> first unveraendert', $n2['store']['h1|h2']['first'], 2000);
check('bleibt bestehen -> seen erneuert',      $n2['store']['h1|h2']['seen'],  2500);

// War sie weg und kommt zurueck, ist sie WIEDER neu — sonst bliebe eine
// wiederhergestellte Verbindung unbemerkt.
$n3 = TopoDiff::ageOut($n1['store'], [],  2100, $T);   // wird alternd
$n4 = TopoDiff::ageOut($n3['store'], $e1, 2200, $T);   // kommt zurueck
check('zurueck nach Ausfall -> wieder neu',    $n4['store']['h1|h2']['first'], 2200);

// Der Diff nennt den Schluessel, sonst findet die Karte die Kante nicht.
$dk = TopoDiff::compare($e1, TopoDiff::snapshot([$edge('h1','h3')], $label));
check('added traegt den Schluessel',           $dk['added'][0]['k'] ?? null,   'h1|h3');
check('removed traegt den Schluessel',         $dk['removed'][0]['k'] ?? null, 'h1|h2');

echo "\nParallele Links (LAG)\n";

$idxEdge = static function (string $a, string $b, string $ia, string $ib) use ($edge): array {
    $e = $edge($a, $b, 'p' . $ia, 'p' . $ib);
    $e['port_idx'] = [$a => $ia, $b => $ib];
    return $e;
};
$lag2 = [$idxEdge('h1', 'h2', '1', '49'), $idxEdge('h1', 'h2', '2', '50')];
$sLag = TopoDiff::snapshot($lag2, $label);
check('zwei Member -> zwei Eintraege',         count($sLag), 2);
check('Member-Schluessel tragen den Port',     array_keys($sLag), ['h1|h2#i1', 'h1|h2#i2']);
check('pairKey schneidet den Port ab',         TopoDiff::pairKey('h1|h2#i1'), 'h1|h2');
check('Einzelkante behaelt den alten Schluessel',
    array_keys(TopoDiff::snapshot([$lag2[0]], $label)), ['h1|h2']);

// Ein Member faellt aus: genau dieser verschwindet, nichts "umgesteckt".
$sLag1 = TopoDiff::snapshot([$lag2[0], $lag2[1], $idxEdge('h1', 'h3', '5', '6')], $label);
$dL = TopoDiff::compare($sLag1, TopoDiff::snapshot([$lag2[0], $idxEdge('h1', 'h3', '5', '6')], $label));
check('Member weg: ein removed',               count($dL['removed']), 1);
check('Member weg: der richtige',              $dL['removed'][0]['k'] ?? null, 'h1|h2#i2');
check('Member weg: kein moved',                count($dL['moved']), 0);
check('Member weg: kein added',                count($dL['added']), 0);

// Aus einem Kabel werden zwei: das alte ist dasselbe Kabel unter neuem
// Schluessel — nur das zweite ist neu.
$dUp = TopoDiff::compare(TopoDiff::snapshot([$lag2[0]], $label), $sLag);
check('1 -> 2 Kabel: nur eins added',          count($dUp['added']), 1);
check('1 -> 2 Kabel: das neue',                $dUp['added'][0]['k'] ?? null, 'h1|h2#i2');
check('1 -> 2 Kabel: nichts removed',          count($dUp['removed']), 0);

// Und die Alterung zieht das alte "h1|h2" nicht als Geisterlinie zurueck.
$aUp = TopoDiff::ageOut(TopoDiff::snapshot([$lag2[0]], $label), $sLag, 1000, 3600);
check('1 -> 2 Kabel: keine alternde Kante',    count($aUp['stale']), 0);

// Rueckweg: 2 -> 1, der verbleibende ist kein neues Kabel.
$dDown = TopoDiff::compare($sLag, TopoDiff::snapshot([$lag2[0]], $label));
check('2 -> 1 Kabel: nichts added',            count($dDown['added']), 0);
check('2 -> 1 Kabel: der ausgefallene removed', $dDown['removed'][0]['k'] ?? null, 'h1|h2#i2');
check('2 -> 1 Kabel: kein moved',              count($dDown['moved']), 0);

// Ein Member wird UMGESTECKT: auf h1 von Port 2 auf Port 3, das andere Ende
// bleibt. Das Kabel ist dasselbe, also eine Bewegung — nicht weg und neu.
// Feld fuer Feld verglichen brach die Pruefung beim ersten Unterschied ab und
// hielt es fuer ein anderes Kabel; die Alterung legte dann fuer 900 s eine
// Geisterlinie neben das Kabel, das sie selbst ist.
$sMove = TopoDiff::snapshot([$lag2[0], $idxEdge('h1', 'h2', '3', '50')], $label);
$dMove = TopoDiff::compare($sLag, $sMove);
check('Member umgesteckt: als Bewegung',       count($dMove['moved']), 1);
check('Member umgesteckt: nichts added',       count($dMove['added']), 0);
check('Member umgesteckt: nichts removed',     count($dMove['removed']), 0);
check('Member umgesteckt: nennt den Host',     $dMove['moved'][0]['ports'][0]['host'] ?? null, 'SW01');
check('Member umgesteckt: alter Port',         $dMove['moved'][0]['ports'][0]['from'] ?? null, 'p2');
check('Member umgesteckt: neuer Port',         $dMove['moved'][0]['ports'][0]['to'] ?? null, 'p3');
$aMove = TopoDiff::ageOut($sLag, $sMove, 1000, 3600);
check('Member umgesteckt: keine Geisterlinie', count($aMove['stale']), 0);

// Beide Enden anders: das ist wirklich ein anderes Kabel.
$sAnders = TopoDiff::snapshot([$lag2[0], $idxEdge('h1', 'h2', '3', '51')], $label);
$dAnders = TopoDiff::compare($sLag, $sAnders);
check('anderes Kabel: added und removed',
    [count($dAnders['added']), count($dAnders['removed']), count($dAnders['moved'])], [1, 1, 0]);

// Faellt EIN Kabel eines Buendels aus, ist die Verbindung nicht weg. Die
// Meldung muss das sagen koennen — Ports und "3 von 4" reisen deshalb mit.
$dCable = TopoDiff::compare($sLag, TopoDiff::snapshot([$lag2[0]], $label));
$wegC = $dCable['removed'][0] ?? [];
check('Kabel weg: Port der einen Seite',       $wegC['pa'] ?? null, 'p2');
check('Kabel weg: Port der anderen Seite',     $wegC['pb'] ?? null, 'p50');
check('Kabel weg: wie viele bleiben',          $wegC['left'] ?? null, 1);
check('Kabel weg: wie viele waren es',         $wegC['was'] ?? null, 2);

// Kommt ein Kabel DAZU, zaehlt die neue Gesamtzahl.
$dCable2 = TopoDiff::compare(TopoDiff::snapshot([$lag2[0]], $label), $sLag);
check('Kabel neu: neue Gesamtzahl',            $dCable2['added'][0]['n'] ?? null, 2);
check('Kabel neu: Port dabei',                 $dCable2['added'][0]['pa'] ?? null, 'p2');

// Eine EINZELNE Leitung bleibt bei der alten, kuerzeren Meldung: "Kabel 1
// von 1 weg" waere keine Verbesserung.
$dSingle = TopoDiff::compare(TopoDiff::snapshot([$edge('h1', 'h3', 'p5', 'p6')], $label), []);
check('Einzelne Leitung: keine Kabelangaben',
    [isset($dSingle['removed'][0]['pa']), isset($dSingle['removed'][0]['left'])], [false, false]);

// Eine hosts-Kante (nt:parent) macht eine physische nicht "parallel".
$kH = TopoDiff::keys([$lag2[0], ['from' => 'h1', 'to' => 'h2', '_type' => 'hosts']]);
check('hosts-Kante zaehlt nicht als Member',   $kH[0], 'h1|h2');

// ── #11: Baseline-Eintraege ohne sichtbaren Endpunkt fallen raus ────────────
// Datenschutz: verliert der User den Zugriff auf Host 30, darf dessen in der
// Baseline gespeicherter Name ("Secret C") nicht mehr ueber den Diff geleakt
// werden. Ghost-/Internet-Endpunkte (nicht-numerisch) bleiben — sie tragen
// keinen aus Zabbix stammenden Hostnamen. (Hier mit numerischen Hostids, wie
// sie real in den Schluesseln stehen.)
$baseVis = [
    '10|20'      => ['a' => 'Host A', 'b' => 'Host B'],
    '10|20#i3'   => ['a' => 'Host A', 'b' => 'Host B', 'pa' => '1'],
    '10|30'      => ['a' => 'Host A', 'b' => 'Secret C'],
    '10|ghost_x' => ['a' => 'Host A', 'b' => 'Neighbour'],
];
$fv = TopoDiff::filterByVisible($baseVis, ['10' => true, '20' => true]);
check('#11: sichtbares Paar bleibt',             isset($fv['10|20']),      true);
check('#11: Member des sichtbaren Paars bleibt', isset($fv['10|20#i3']),   true);
check('#11: Ghost-Endpunkt bleibt',              isset($fv['10|ghost_x']), true);
check('#11: Host ohne Sichtbarkeit faellt raus', isset($fv['10|30']),      false);

echo "\nKompaktform fuer die Persistenz (compact/expand)\n";

// Die Historie speichert Snapshots in einem Text-Item mit begrenzter Groesse.
// snapshot() traegt die Labels JE KANTE — in einem grossen Netz steht derselbe
// Switch-Name dann an Dutzenden Kanten. compact() zieht die Labels einmal je
// Host heraus; die Kante behaelt nur Ports/Index.
$snapC = TopoDiff::snapshot([
    $edge('h1', 'h2', 'Gi1/0/18', 'eth0'),
    $edge('h1', 'h3', 'Te1/1', 'Te1/48'),
], $label);
$c = TopoDiff::compact($snapC);
check('compact: Labels je Host entdoppelt',    $c['h'], ['h1'=>'SW01','h2'=>'AP-07','h3'=>'SW04']);
check('compact: eine Kante je Schluessel',     array_keys($c['e']), ['h1|h2','h1|h3']);
check('compact: Kante traegt nur Ports/Index', $c['e']['h1|h2'], ['Gi1/0/18','eth0','','']);

// Hin und zurueck muss EXAKT den Snapshot ergeben — sonst vergleicht compare()
// spaeter einen anders geformten Stand und meldet Phantom-Aenderungen.
check('expand(compact(x)) == x', TopoDiff::expand($c), $snapC);

// Der eigentliche Zweck: ein gespeicherter Stand T, zurueckgeholt, difft gegen
// jetzt genauso wie der Original-Snapshot es taete.
$spaeter = TopoDiff::snapshot([$edge('h1', 'h3', 'Te1/1', 'Te1/48')], $label);
check('Diff auf expandiertem Stand == Diff auf Original',
    TopoDiff::compare(TopoDiff::expand($c), $spaeter),
    TopoDiff::compare($snapC, $spaeter));

// Parallele Links (LAG) behalten ihre '#'-Member-Schluessel durch die Kompaktform.
check('compact/expand erhaelt Member-Schluessel',
    array_keys(TopoDiff::expand(TopoDiff::compact($sLag))), ['h1|h2#i1', 'h1|h2#i2']);

// Ein Host, der zum Snapshot-Zeitpunkt schon weg war, hat kein Label in 'h' —
// expand() laesst es leer statt zu raten (dasselbe Prinzip wie beim Altbestand).
$fehlt = TopoDiff::expand(['h' => ['h1' => 'SW01'], 'e' => ['h1|h9' => ['p1', 'p2', '1', '2']]]);
check('fehlendes Label -> leer, nicht geraten', $fehlt['h1|h9']['b'], '');
check('vorhandenes Label -> gesetzt',           $fehlt['h1|h9']['a'], 'SW01');

// ---------------------------------------------------------------------------
// physicalOnly: FDB-Schaetzungen raus (Review 5.6.40, P1-a/P1-b).
// Eine FDB-Kante ist eine Erreichbarkeits-Vermutung, kein Kabel. Sie darf nicht
// in den physischen Diff, den Historie-Snapshot oder die Alarm-API.
// ---------------------------------------------------------------------------
echo "\nphysicalOnly\n";

$lldp = ['from' => 'h1', 'to' => 'h2', 'ports' => ['h1' => 'Gi1/0/1', 'h2' => 'eth0']];
$fdbMut = ['from' => 'h1', 'to' => 'h3', 'ports' => [], '_type' => 'fdb',
           'src' => ['fdb'], 'confidence' => 'fdb-mutual'];
$fdbOne = ['from' => 'h1', 'to' => 'h4', 'ports' => [], '_type' => 'fdb',
           'src' => ['fdb'], 'confidence' => 'fdb-one-sided'];
// Doppelter Boden: src:['fdb'], aber _type fehlt (defensiv).
$fdbNoType = ['from' => 'h1', 'to' => 'h5', 'ports' => [], 'src' => ['fdb']];

// OSPF/BGP sind Layer 3 (kein Kabel) -> ebenfalls raus aus dem physischen Diff.
$ospf = ['from' => 'h1', 'to' => 'h6', 'ports' => [], '_type' => 'ospf',
         'src' => ['ospf'], 'confidence' => 'ospf-mutual'];
$ospfNoType = ['from' => 'h1', 'to' => 'h7', 'ports' => [], 'src' => ['ospf']];
$bgp = ['from' => 'h1', 'to' => 'h8', 'ports' => [], '_type' => 'bgp',
        'src' => ['bgp'], 'confidence' => 'bgp-mutual'];
$bgpNoType = ['from' => 'h1', 'to' => 'h9', 'ports' => [], 'src' => ['bgp']];
$ip = ['from' => 'h1', 'to' => 'h10', 'ports' => [], '_type' => 'ip',
       'src' => ['ip'], 'confidence' => 'ip-mutual'];
$ipNoType = ['from' => 'h1', 'to' => 'h11', 'ports' => [], 'src' => ['ip']];

$phys = TopoDiff::physicalOnly([$lldp, $fdbMut, $fdbOne, $fdbNoType, $ospf, $ospfNoType, $bgp, $bgpNoType, $ip, $ipNoType]);
check('physicalOnly behaelt genau die gemessene Kante', count($phys), 1);
check('physicalOnly: die behaltene ist die LLDP-Kante',  $phys[0]['to'], 'h2');
check('physicalOnly: OSPF-Kante (L3) ist raus',
    TopoDiff::snapshot(TopoDiff::physicalOnly([$ospf]), $label), []);
check('physicalOnly: OSPF ohne _type (src) ist raus',
    TopoDiff::snapshot(TopoDiff::physicalOnly([$ospfNoType]), $label), []);
check('physicalOnly: BGP-Kante (L3) ist raus',
    TopoDiff::snapshot(TopoDiff::physicalOnly([$bgp]), $label), []);
check('physicalOnly: BGP ohne _type (src) ist raus',
    TopoDiff::snapshot(TopoDiff::physicalOnly([$bgpNoType]), $label), []);
check('physicalOnly: IP/ARP-Kante (L3) ist raus',
    TopoDiff::snapshot(TopoDiff::physicalOnly([$ip]), $label), []);
check('physicalOnly: IP/ARP ohne _type (src) ist raus',
    TopoDiff::snapshot(TopoDiff::physicalOnly([$ipNoType]), $label), []);

// Eine reine FDB-Kante landet NIE im Snapshot -> kann nie "entfernt" melden,
// auch nicht beim Auslaufen (der genannte Overlay-aus-Fall).
check('FDB-Kante erzeugt leeren physischen Snapshot',
    TopoDiff::snapshot(TopoDiff::physicalOnly([$fdbMut]), $label), []);

// Quellenwechsel FDB -> LLDP fuer DASSELBE Paar: der Reviewer-Fall "Umstecken".
// Vorher nur FDB (h1|h3), nachher echtes LLDP (h1|h3). Ueber physicalOnly darf
// das KEIN 'moved' sein (es war physisch nie da), sondern schlicht 'added'.
$vorherFdb = TopoDiff::snapshot(TopoDiff::physicalOnly(
    [['from' => 'h1', 'to' => 'h3', 'ports' => [], '_type' => 'fdb', 'src' => ['fdb']]]), $label);
$nachherLldp = TopoDiff::snapshot(TopoDiff::physicalOnly(
    [$edge('h1', 'h3', 'Te1/1', 'Te1/48')]), $label);
$wechsel = TopoDiff::compare($vorherFdb, $nachherLldp);
check('FDB->LLDP ist added, nicht moved: 1 added',  count($wechsel['added']),  1);
check('FDB->LLDP ist added, nicht moved: 0 moved',  count($wechsel['moved']),  0);
check('FDB->LLDP ist added, nicht moved: 0 removed', count($wechsel['removed']), 0);

// Gemischt: nur die FDB-Anteile fallen, die gemessene Verkabelung bleibt
// seitenrichtig erhalten (kein Kollateralschaden am echten Diff).
check('gemischter Stand: nur gemessenes Paar im Snapshot',
    array_keys(TopoDiff::snapshot(TopoDiff::physicalOnly([$lldp, $fdbMut, $fdbOne]), $label)),
    ['h1|h2']);

echo "\n", $failures === 0
    ? "=== ALLE TESTS PASS ===\n"
    : "=== {$failures} TEST(S) FEHLGESCHLAGEN ===\n";

exit($failures === 0 ? 0 : 1);
