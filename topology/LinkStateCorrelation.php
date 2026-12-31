<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * LinkStateCorrelation — ein Kabel zwischen zwei Switch-Ports ERRATEN, wo
 * LLDP/CDP schweigen, aus der Korrelation ihrer Interface-Zeitreihen.
 *
 * Reine Mathematik, keine Zabbix-Abhaengigkeit — die Zeitreihen kommen vom
 * Aufrufer (History der ifHCIn/OutOctets und ifOperStatus, auf ein gemeinsames
 * Bucket-Raster gebracht). Testbar ohne DB/HTTP.
 *
 * DIE TEURE FEHLERART IST DIE FALSCHE KANTE, nicht die uebersehene. Eine
 * erratene Kante sieht aus wie eine Messung; wer ihr folgt, sucht an der
 * falschen Stelle. Deshalb ist die Schwelle hier bewusst hoch und mehrfach:
 *
 *   1) BYTE-ERHALTUNG ist der starke Beleg. Auf einem Punkt-zu-Punkt-Kabel ist
 *      jedes Frame, das A sendet, eines, das B empfaengt — also mean(A.out) ≈
 *      mean(B.in) UND mean(A.in) ≈ mean(B.out), in ABSOLUTER Hoehe, nicht nur
 *      in der Form. Das allein schlaegt die groesste Falle: zwei voellig
 *      unabhaengige Ports, die beide dem Buero-Tagesgang folgen, korrelieren
 *      stark — aber ihre Mengen stimmen nicht ueberein.
 *   2) KORRELATION der gekreuzten Richtungen (A.out~B.in und A.in~B.out) muss
 *      zusaetzlich hoch sein. Beide Richtungen, nicht eine.
 *   3) MINDEST-VOLUMEN: zwei stille Ports (~0 bps) "stimmen ueberein" trivial
 *      und korrelieren im Rauschen — darueber wird nichts behauptet.
 *
 * FLAP-GLEICHZEITIGKEIT (beide Ports gehen zur selben Zeit down/up) ist nur ein
 * STUETZENDER Beleg, nie allein ein Vorschlag: ein Stromausfall, ein Reboot
 * oder ein Ausfall weiter oben flappt DUTZENDE Ports gleichzeitig — reine
 * Gemeinsame-Ursache, kein Kabel. flapEvidence() wird berechnet und erhoeht die
 * Konfidenz, aber scorePair() verlangt per Default den Traffic-Beleg.
 *
 * "Erst messen": bevor eine Grenze als Default gesetzt oder eine Vorschlags-
 * Kante gezeichnet wird, gehoert die Fehlpaarungsrate auf echten Flap-/Traffic-
 * Daten gemessen. Die Schwellen sind deshalb Parameter, keine Konstanten im
 * Rechenweg.
 *
 * Idee von spidermap (AGPL) uebernommen, Code eigenstaendig.
 */
class LinkStateCorrelation {

    /** Vorgaben — bewusst konservativ. Der Aufrufer darf sie je Messlauf heben/senken. */
    public const DEFAULTS = [
        'min_samples'   => 6,      // weniger ueberlappende Punkte: kein Urteil
        'min_r'         => 0.9,    // Pearson je gekreuzter Richtung
        'min_bps'       => 1e5,    // mittleres Volumen beider Reihen (sonst "still")
        'vol_tol'       => 0.45,   // erlaubte Mengen-Abweichung mean(A.out) vs mean(B.in)
        'flap_tol'      => 1,      // Bucket-Toleranz fuer "gleichzeitig" geflappt
        'min_flaps'     => 2,      // weniger gemeinsame Flaps: kein Flap-Beleg
        'max_pairs'     => 200000, // Schutz gegen N^2-Explosion (Aufrufer begrenzt N)
        'max_suggest'   => 50,
        'require'       => 'traffic', // 'traffic' (Default, sicher) | 'any'
    ];

    // vol_tol: NICHT 0,15. Zwei Messreihen auf einer Produktivinstanz (3 h vs
    // 24 h/48 h ueber 11 Standort-Gruppen) zeigten: selbst ein ECHTES Leaf-Kabel
    // (NAS<->Switch) kommt bei 0,15 nicht durch, weil die schwaechere, oft
    // asymmetrische Gegenrichtung (ein NAS laedt anders hoch als runter) die
    // Byte-Erhaltung regiert. Bei 0,45 kam das echte Kabel durch, und ueber 11
    // Gruppen (133 Ports) wurde trotzdem KEIN Quer-Site-Paar erfunden. 0,15 war
    // ein Schreibtisch-Wert, 0,45 ist gemessen. Siehe ROADMAP "Messung 1/2".

    /**
     * Persistenz-Gate fuer die Vorschlags-Kante (confirm()). Eine erratene Kante
     * ist grenzwertig: dasselbe Paar kippt mit der Fensterlage ueber/unter die
     * Schwelle. Deshalb wird NIE aus einer Momentaufnahme gezeichnet, sondern
     * erst, wenn ein Port-Paar in mind. MIN_SEEN der letzten WINDOW Messlaeufe
     * belegt war. Bei 5-min-Sender-Takt sind das ~8 von 12 Laeufen einer Stunde.
     * Tunbar; der Aufrufer darf andere Werte an confirm() geben.
     */
    public const CONFIRM_WINDOW   = 12;
    public const CONFIRM_MIN_SEEN = 8;

    /**
     * Pearson-Korrelation zweier gleich langer Reihen. null-Eintraege = fehlender
     * Bucket, werden paarweise ausgelassen. Liefert null, wenn zu wenige
     * ueberlappende Punkte bleiben ODER eine Reihe konstant ist (keine Varianz
     * = keine Aussage, nicht etwa r=1).
     */
    public static function pearson(array $a, array $b, int $minSamples = 6): ?float {
        $xs = [];
        $ys = [];
        $n  = min(count($a), count($b));
        for ($i = 0; $i < $n; $i++) {
            $x = $a[$i] ?? null;
            $y = $b[$i] ?? null;
            if ($x === null || $y === null || !is_numeric($x) || !is_numeric($y)) {
                continue;
            }
            $xs[] = (float) $x;
            $ys[] = (float) $y;
        }
        $m = count($xs);
        if ($m < $minSamples) {
            return null;
        }
        $mx = array_sum($xs) / $m;
        $my = array_sum($ys) / $m;
        $cov = 0.0;
        $vx  = 0.0;
        $vy  = 0.0;
        for ($i = 0; $i < $m; $i++) {
            $dx = $xs[$i] - $mx;
            $dy = $ys[$i] - $my;
            $cov += $dx * $dy;
            $vx  += $dx * $dx;
            $vy  += $dy * $dy;
        }
        if ($vx <= 0.0 || $vy <= 0.0) {
            return null;                 // konstante Reihe: keine Aussage
        }
        $r = $cov / sqrt($vx * $vy);
        if ($r < -1.0) $r = -1.0;
        if ($r >  1.0) $r =  1.0;
        return $r;
    }

    /** Mittelwert der nicht-null Eintraege; null wenn keine. */
    public static function meanOf(array $a): ?float {
        $s = 0.0;
        $n = 0;
        foreach ($a as $v) {
            if ($v === null || !is_numeric($v)) {
                continue;
            }
            $s += (float) $v;
            $n++;
        }
        return $n === 0 ? null : $s / $n;
    }

    /**
     * Traffic-Beleg fuer ein Kabel zwischen Port A und Port B.
     *
     * Verlangt beide gekreuzten Korrelationen hoch (A.out~B.in, A.in~B.out),
     * genug Volumen und Byte-Erhaltung (die Mengen stimmen ueberein). Liefert
     * null, wenn irgendeine Bedingung reisst — kein Teil-Beleg.
     *
     * @return array{r_cross:float,r_oi:float,r_io:float,vol_a_out:float,vol_b_in:float}|null
     */
    public static function trafficEvidence(array $aIn, array $aOut, array $bIn, array $bOut, array $opts = []): ?array {
        $o = $opts + self::DEFAULTS;

        // Gekreuzte Richtungen: was A sendet, empfaengt B — und umgekehrt.
        $rOI = self::pearson($aOut, $bIn, (int) $o['min_samples']);
        $rIO = self::pearson($aIn, $bOut, (int) $o['min_samples']);
        if ($rOI === null || $rIO === null) {
            return null;
        }
        if ($rOI < (float) $o['min_r'] || $rIO < (float) $o['min_r']) {
            return null;
        }

        $mAout = self::meanOf($aOut);
        $mBin  = self::meanOf($bIn);
        $mAin  = self::meanOf($aIn);
        $mBout = self::meanOf($bOut);
        if ($mAout === null || $mBin === null || $mAin === null || $mBout === null) {
            return null;
        }

        // Mindest-Volumen: stille Ports stimmen trivial ueberein.
        $minBps = (float) $o['min_bps'];
        if (max($mAout, $mBin) < $minBps && max($mAin, $mBout) < $minBps) {
            return null;
        }

        // Byte-Erhaltung: die Mengen muessen in ABSOLUTER Hoehe uebereinstimmen,
        // nicht nur in der Form. Das schlaegt den gemeinsamen Tagesgang.
        $tol = (float) $o['vol_tol'];
        if (!self::volumesAgree($mAout, $mBin, $tol) || !self::volumesAgree($mAin, $mBout, $tol)) {
            return null;
        }

        return [
            'r_cross'   => min($rOI, $rIO),
            'r_oi'      => $rOI,
            'r_io'      => $rIO,
            'vol_a_out' => $mAout,
            'vol_b_in'  => $mBin,
        ];
    }

    /** Zwei Mengen stimmen ueberein, wenn ihre relative Abweichung <= tol ist. */
    private static function volumesAgree(float $x, float $y, float $tol): bool {
        $hi = max(abs($x), abs($y));
        if ($hi <= 0.0) {
            return true;                 // beide 0 — das Volumen-Gate greift separat
        }
        return abs($x - $y) / $hi <= $tol;
    }

    /**
     * Flap-Beleg: wie oft A und B im selben Bucket (±flap_tol) in die GLEICHE
     * Richtung schalteten (beide down, beide up). Nur STUETZEND — siehe
     * Klassenkopf: Gemeinsame-Ursache flappt viele Ports zugleich.
     *
     * Reihen sind Zustaende je Bucket: 1=up, 2=down, null=unbekannt.
     *
     * @return array{coincident:int,a_trans:int,b_trans:int,ratio:float}|null
     */
    public static function flapEvidence(array $aOper, array $bOper, array $opts = []): ?array {
        $o   = $opts + self::DEFAULTS;
        $tA  = self::transitions($aOper);
        $tB  = self::transitions($bOper);
        if (!$tA || !$tB) {
            return null;
        }
        $tol  = (int) $o['flap_tol'];
        $coin = 0;
        foreach ($tA as $ia => $dirA) {
            foreach ($tB as $ib => $dirB) {
                if ($dirA === $dirB && abs($ia - $ib) <= $tol) {
                    $coin++;
                    break;               // dieser A-Uebergang ist belegt
                }
            }
        }
        if ($coin < (int) $o['min_flaps']) {
            return null;
        }
        $ratio = $coin / max(count($tA), count($tB));
        return [
            'coincident' => $coin,
            'a_trans'    => count($tA),
            'b_trans'    => count($tB),
            'ratio'      => $ratio,
        ];
    }

    /** Uebergaenge einer Zustandsreihe: [bucketIndex => neuerZustand]. */
    private static function transitions(array $oper): array {
        $out  = [];
        $prev = null;
        foreach ($oper as $i => $st) {
            if ($st === null || !is_numeric($st)) {
                continue;                // Luecke: kein Uebergang, prev behalten
            }
            $st = (int) $st;
            if ($prev !== null && $st !== $prev) {
                $out[$i] = $st;
            }
            $prev = $st;
        }
        return $out;
    }

    /**
     * Ein Port-Paar bewerten. Ports: {hostid, ifindex, in[], out[], oper[]}.
     * Liefert null, wenn kein ausreichender Beleg vorliegt.
     *
     * Policy 'traffic' (Default): der Traffic-Beleg MUSS da sein; Flap erhoeht
     * nur die Konfidenz. 'any': Traffic ODER (fuer Messlaeufe) Flap allein —
     * NICHT fuer die Karte gedacht, nur um die Flap-Fehlpaarung zu messen.
     *
     * @return array{a:string,ai:string,b:string,bi:string,score:float,basis:string,traffic:?array,flap:?array}|null
     */
    public static function scorePair(array $a, array $b, array $opts = []): ?array {
        $o = $opts + self::DEFAULTS;

        $tr = self::trafficEvidence(
            $a['in'] ?? [], $a['out'] ?? [], $b['in'] ?? [], $b['out'] ?? [], $o
        );
        $fl = self::flapEvidence($a['oper'] ?? [], $b['oper'] ?? [], $o);

        $hasTraffic = $tr !== null;
        $hasFlap    = $fl !== null;

        if ((string) $o['require'] === 'traffic') {
            if (!$hasTraffic) {
                return null;
            }
        } else { // 'any'
            if (!$hasTraffic && !$hasFlap) {
                return null;
            }
        }

        // Score: Traffic-Korrelation ist die Basis; ein zusaetzlicher Flap-Beleg
        // hebt leicht an (gedeckelt bei 1.0). Flap allein (nur bei 'any') zaehlt
        // schwaecher, weil Gemeinsame-Ursache.
        if ($hasTraffic) {
            $score = (float) $tr['r_cross'];
            if ($hasFlap) {
                $score = min(1.0, $score + 0.05 * (float) $fl['ratio']);
            }
            $basis = $hasFlap ? 'traffic+flap' : 'traffic';
        } else {
            $score = 0.5 * (float) $fl['ratio'];   // nur 'any': schwach
            $basis = 'flap';
        }

        return [
            'a'       => (string) ($a['hostid'] ?? ''),
            'ai'      => (string) ($a['ifindex'] ?? ''),
            'b'       => (string) ($b['hostid'] ?? ''),
            'bi'      => (string) ($b['ifindex'] ?? ''),
            'score'   => $score,
            'basis'   => $basis,
            'traffic' => $tr,
            'flap'    => $fl,
        ];
    }

    /**
     * History-Punkte aufs Bucket-Raster als bit/s-Reihe bringen.
     *
     * $points: [{clock:int, value:float}, ...] (unsortiert erlaubt). Ergebnis:
     * Array der Laenge $buckets, null wo kein Datenpunkt.
     *
     * - $isCounter=false: der Wert IST schon eine Rate (net.if.* liefert bit/s).
     *   Pro Bucket der letzte Wert * $factor.
     * - $isCounter=true: der Wert ist ein kumulativer Oktett-Zaehler (ifHCInOctets).
     *   Pro Bucket der letzte Wert, dann die DIFFERENZ zum vorigen belegten Bucket
     *   geteilt durch die vergangene Zeit -> bit/s (* $factor, i.d.R. 8 fuer
     *   Bytes->Bits). Negativer Sprung (Counter-Reset/Wrap) -> null, nicht raten.
     *   Der erste belegte Bucket hat keinen Vorgaenger -> null.
     */
    public static function rateSeries(array $points, int $timeFrom, int $bucketSec,
                                      int $buckets, bool $isCounter, int $factor = 1): array {
        $last = array_fill(0, $buckets, null);   // bucket -> ['v'=>float,'c'=>int]
        foreach ($points as $p) {
            $c = (int) ($p['clock'] ?? 0);
            $b = (int) (($c - $timeFrom) / $bucketSec);
            if ($b < 0 || $b >= $buckets) {
                continue;
            }
            if ($last[$b] === null || $c >= $last[$b]['c']) {
                $last[$b] = ['v' => (float) ($p['value'] ?? 0), 'c' => $c];
            }
        }
        $out = array_fill(0, $buckets, null);
        if (!$isCounter) {
            foreach ($last as $b => $e) {
                if ($e !== null) {
                    $out[$b] = $e['v'] * $factor;
                }
            }
            return $out;
        }
        $prev = null;
        foreach ($last as $b => $e) {
            if ($e === null) {
                continue;
            }
            if ($prev !== null && $e['c'] > $prev['c']) {
                $dv = $e['v'] - $prev['v'];
                if ($dv >= 0.0) {                 // Reset/Wrap -> keine Aussage
                    $out[$b] = $dv * $factor / ($e['c'] - $prev['c']);
                }
            }
            $prev = $e;
        }
        return $out;
    }

    /**
     * Zustandsreihe (ifOperStatus) aufs Raster: pro Bucket der letzte Zustand,
     * null wo kein Punkt. Fuer flapEvidence().
     */
    public static function stateSeries(array $points, int $timeFrom, int $bucketSec, int $buckets): array {
        $out = array_fill(0, $buckets, null);
        $cl  = array_fill(0, $buckets, -1);
        foreach ($points as $p) {
            $c = (int) ($p['clock'] ?? 0);
            $b = (int) (($c - $timeFrom) / $bucketSec);
            if ($b < 0 || $b >= $buckets) {
                continue;
            }
            if ($c >= $cl[$b]) {
                $cl[$b]  = $c;
                $out[$b] = (int) ($p['value'] ?? 0);
            }
        }
        return $out;
    }

    /** Ungeordneter Host-Paar-Schluessel, damit A|B und B|A derselbe sind. */
    public static function pairKey(string $h1, string $h2): string {
        return $h1 <= $h2 ? $h1 . '|' . $h2 : $h2 . '|' . $h1;
    }

    /**
     * Alle Port-Paare bewerten und die belegten zurueckgeben, bestes zuerst.
     *
     * - Ports desselben Hosts werden nicht gepaart (ein Kabel verbindet zwei
     *   Geraete; Port-zu-Port am selben Switch waere eine Schleife, kein Edge).
     * - $knownPairs: Menge ungeordneter Host-Paar-Schluessel (pairKey), die schon
     *   per LLDP/CDP/FDB bekannt sind — die werden NICHT neu vorgeschlagen.
     * - max_pairs deckelt die N^2-Auswertung; der Aufrufer begrenzt N vorab.
     *
     * @param array<array{hostid:string,ifindex:string,in?:array,out?:array,oper?:array}> $ports
     * @param array<string,bool> $knownPairs
     * @return array<array{a:string,ai:string,b:string,bi:string,score:float,basis:string,traffic:?array,flap:?array}>
     */
    public static function rank(array $ports, array $knownPairs = [], array $opts = []): array {
        $o    = $opts + self::DEFAULTS;
        $out  = [];
        $n    = count($ports);
        $seen = 0;
        $cap  = (int) $o['max_pairs'];
        for ($i = 0; $i < $n; $i++) {
            for ($j = $i + 1; $j < $n; $j++) {
                if (++$seen > $cap) {
                    break 2;
                }
                $pa = $ports[$i];
                $pb = $ports[$j];
                $ha = (string) ($pa['hostid'] ?? '');
                $hb = (string) ($pb['hostid'] ?? '');
                if ($ha === '' || $hb === '' || $ha === $hb) {
                    continue;            // kein Paar am selben Host
                }
                if (isset($knownPairs[self::pairKey($ha, $hb)])) {
                    continue;            // Kabel schon bekannt -> nicht raten
                }
                $s = self::scorePair($pa, $pb, $o);
                if ($s !== null) {
                    $out[] = $s;
                }
            }
        }
        usort($out, static function ($x, $y) {
            return $y['score'] <=> $x['score'];
        });
        $max = (int) $o['max_suggest'];
        return $max > 0 ? array_slice($out, 0, $max) : $out;
    }

    /**
     * Ungeordneter PORT-Paar-Schluessel: eine Guess-Kante ist ein konkretes
     * Kabel zwischen (hostA, ifA) und (hostB, ifB), nicht nur ein Host-Paar.
     * A/B-Vertauschung und Port-Vertauschung ergeben denselben Schluessel.
     */
    public static function edgeKey(string $a, string $ai, string $b, string $bi): string {
        $x = $a . ':' . $ai;
        $y = $b . ':' . $bi;
        return $x <= $y ? $x . '|' . $y : $y . '|' . $x;
    }

    /**
     * PERSISTENZ-GATE. Aus mehreren Messlaeufen nur die Port-Paare durchlassen,
     * die STABIL ueber die Zeit belegt waren — nie aus einer Momentaufnahme.
     *
     * Hintergrund: eine erratene Kante ist grenzwertig; dasselbe echte Paar kam
     * im 24-h-Fenster erst bei vol_tol 0,5 durch, im 48-h-Fenster schon bei 0,35
     * (ROADMAP "Messung 2"). Wer aus einem Snapshot zeichnet, zeichnet dieses
     * Flackern. confirm() verlangt Belegung in mind. $minSeen der letzten
     * $window Laeufe und meldet erst dann die Kante.
     *
     * $runs: Liste von Messlaeufen, je ein Lauf eine Liste Kandidaten
     *        [{a,ai,b,bi,score|r}, ...] (aeltester zuerst). Mehrfachnennung
     *        desselben Paars im selben Lauf zaehlt einmal (bester Score).
     * $window > 0: nur die juengsten $window Laeufe betrachten (0 = alle).
     *
     * @return array<array{a:string,ai:string,b:string,bi:string,seen:int,runs:int,score:float}>
     *         bestaetigte Kanten, stabilste zuerst (seen desc, dann Median-Score).
     */
    public static function confirm(array $runs, int $minSeen, int $window = 0): array {
        if ($window > 0 && count($runs) > $window) {
            $runs = array_slice($runs, -$window);
        }
        $total = count($runs);
        $agg   = [];                         // edgeKey -> endpoints + seen + scores

        foreach ($runs as $run) {
            if (!is_array($run)) {
                continue;
            }
            $inRun = [];                     // edgeKey -> bester Score DIESES Laufs
            foreach ($run as $e) {
                if (!is_array($e)) {
                    continue;
                }
                $a  = (string) ($e['a']  ?? '');
                $ai = (string) ($e['ai'] ?? '');
                $b  = (string) ($e['b']  ?? '');
                $bi = (string) ($e['bi'] ?? '');
                if ($a === '' || $ai === '' || $b === '' || $bi === '') {
                    continue;
                }
                $sc = isset($e['score']) ? (float) $e['score']
                    : (isset($e['r']) ? (float) $e['r'] : 0.0);

                // Kanonische Orientierung, damit der Schluessel UND die gemeldeten
                // Endpunkte stabil sind, egal in welcher Reihenfolge der Lauf kam.
                $x = $a . ':' . $ai;
                $y = $b . ':' . $bi;
                if ($x <= $y) {
                    $k = $x . '|' . $y; $ea = $a; $eai = $ai; $eb = $b; $ebi = $bi;
                } else {
                    $k = $y . '|' . $x; $ea = $b; $eai = $bi; $eb = $a; $ebi = $ai;
                }
                if (!isset($inRun[$k]) || $sc > $inRun[$k]['s']) {
                    $inRun[$k] = ['a' => $ea, 'ai' => $eai, 'b' => $eb, 'bi' => $ebi, 's' => $sc];
                }
            }
            foreach ($inRun as $k => $v) {
                if (!isset($agg[$k])) {
                    $agg[$k] = [
                        'a' => $v['a'], 'ai' => $v['ai'], 'b' => $v['b'], 'bi' => $v['bi'],
                        'seen' => 0, 'scores' => [],
                    ];
                }
                $agg[$k]['seen']++;
                $agg[$k]['scores'][] = $v['s'];
            }
        }

        $out = [];
        foreach ($agg as $v) {
            if ($v['seen'] < $minSeen) {
                continue;                    // nicht stabil genug -> nicht vorschlagen
            }
            $out[] = [
                'a'     => $v['a'], 'ai' => $v['ai'], 'b' => $v['b'], 'bi' => $v['bi'],
                'seen'  => $v['seen'],
                'runs'  => $total,
                'score' => self::median($v['scores']),
            ];
        }
        usort($out, static function ($x, $y) {
            return [$y['seen'], $y['score']] <=> [$x['seen'], $x['score']];
        });
        return $out;
    }

    /** Median der Werte; 0.0 wenn leer. */
    private static function median(array $xs): float {
        $n = count($xs);
        if ($n === 0) {
            return 0.0;
        }
        sort($xs);
        $mid = intdiv($n, 2);
        return $n % 2
            ? (float) $xs[$mid]
            : ((float) $xs[$mid - 1] + (float) $xs[$mid]) / 2.0;
    }
}
