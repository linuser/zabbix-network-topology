<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * RootCauseResolver
 *
 * Server-seitige Portierung der Root-Cause-Analyse, die bisher NUR im
 * Frontend lebte: assets/js/modules/root-cause.js (Ursache/Folge) auf Basis
 * des geteilten BFS aus assets/js/modules/whatif.js (findRoots/reachable/
 * highestDegree). Gebraucht wird sie, weil die externe Topologie-API
 * (NetworkTopologyApi, ZabFox Alert) pro Problem-Host einen Verursacher-
 * Hinweis liefern soll — und ein Alert-Gateway kann keinen Cytoscape-Graphen
 * im Browser rechnen.
 *
 * WARUM eine zweite Implementierung (und nicht Wiederverwendung): der
 * jsLoader/Browser rechnet auf dem Cytoscape-Graphen, der Server hat ihn
 * nicht. Das ist dasselbe bewusste Duplikat wie die Health-Score-Formel
 * (render-health.js <-> widget_health, siehe CLAUDE.md). Wer hier etwas an
 * der Logik aendert, aendert root-cause.js/whatif.js mit — ci:parity soll
 * genau dieses Paar bewachen (JS <-> PHP, gleiche Szenarien in
 * tests/RootCauseResolverTest.php und den JS-Checks).
 *
 * Pur gehalten wie der Rest von topology/: keine API-Calls, kein Zabbix,
 * kein _(). Graph rein (Knoten + Kanten als Arrays), Verdikt raus. Darum
 * sind reason/confidence MASCHINEN-CODES — der Controller uebersetzt sie mit
 * _() in englischen Text (Sprachregel: Benutzertext = Englisch).
 *
 * WICHTIG fuer die API-Schicht: Ursache-vs-Folge entscheidet sich ueber die
 * Erreichbarkeit zum Uplink in der GANZEN Zusammenhangskomponente, nicht in
 * einer 1-Hop-Scheibe. Deshalb bekommt analyze() den vollen Graphen des
 * Center-Hosts; erst DANACH schneidet die API mit HopScope auf 'hops' zu.
 * Auf einer 1-Hop-Scheibe kaeme bei hops=1 falsches Verdikt heraus.
 *
 * Die in den Algorithmus eingebackenen Lehren (aus root-cause.js/whatif.js):
 *  - Verfuegbare Hosts werden NIE als Opfer markiert: erreicht Zabbix sie,
 *    sind sie kein Opfer, egal was der (unvollstaendige) Graph behauptet.
 *  - Inseln ohne Kante waren nie in der Baseline -> koennen nichts verlieren.
 *  - Die hosts-Kante (nt:parent, Traeger->Gast) ist ein Weg NUR in
 *    Traegerrichtung: ein Gast verschafft dem Wirt keine Netzanbindung.
 *    Fuer Frontier-Erkennung und Komponenten-Zerlegung zaehlt sie dagegen
 *    ungerichtet (so wie connectedEdges() in root-cause.js) — sonst fielen
 *    gehostete Gaeste aus Ursachen- und Opferrechnung ("1 Ursache, 5 Opfer"
 *    wurde "1 Ursache, 0 Opfer").
 *
 * @see assets/js/modules/root-cause.js
 * @see assets/js/modules/whatif.js
 * @see tests/RootCauseResolverTest.php
 */
final class RootCauseResolver {

    // Status eines Knotens relativ zum Ausfall (Schema-Enum der API, §4).
    public const STATUS_ONLINE   = 'online';    // erreichbar / gesund
    public const STATUS_DOWN     = 'down';      // ausgefallen (unavailable)
    public const STATUS_AFFECTED = 'affected';  // erreichbar, aber hinter dem Ausfall abgeschnitten

    // Confidence des Verdikts (Maschinen-Code, Controller uebersetzt).
    public const CONF_HIGH   = 'high';
    public const CONF_MEDIUM = 'medium';
    public const CONF_LOW    = 'low';

    // Begruendungs-Codes (Controller -> _() englischer Text).
    public const REASON_HOST_DOWN_UPLINK_UP = 'host_down_uplink_up'; // Host down, Uplink erreichbar
    public const REASON_REDUNDANT_PATHS     = 'redundant_paths';     // mehrere moegliche Ursachen (redundant)
    public const REASON_NO_REFERENCE        = 'no_reference';        // kein Uplink-Bezug, aus Topologie geraten

    /**
     * Root-Cause-Analyse auf einem (vollstaendigen) Graphen.
     *
     * @param array $nodes Liste von Knoten-Records:
     *   'id'          string  (Pflicht; Hostid als String)
     *   'type'        ?string (fuer Uplink-Heuristik: 'firewall'|'router')
     *   'is_group'    bool    (Gruppenknoten werden ganz ignoriert)
     *   'is_internet' bool    (Internet-Wolke = bevorzugte Uplink-Referenz)
     *   'is_ghost'    bool    (LLDP-Geraet ohne Zabbix-Host)
     *   'down'        bool    (unavailable / in Problem)
     *   'problems'    int     (Anzahl offener Probleme; fuer die Gewichtung)
     * @param array $edges Liste von Kanten-Records:
     *   'source' string, 'target' string, 'kind' ?string
     *   kind === 'hosts' => Traegerkante (source=Parent -> target=Child),
     *   als Weg nur in dieser Richtung gueltig.
     *
     * @return array {
     *   status:         array<string,string>  id => STATUS_*  (ohne Gruppen/Internet)
     *   causes:         array<string,true>     alle Ursachen-Knoten (treu zu JS)
     *   victims:        array<string,true>     Opfer (offline + hinter einer Ursache)
     *   ranking:        list<array>            Ursachen desc nach victims, dann problems;
     *                                          je Eintrag: hostid, victims, problems, multi(bool)
     *   root_cause:     ?array                 Top-Pick { hostid, confidence, reason } | null
     *   roots_are_real: bool                   false = highestDegree-Rueckfall (kein echter Uplink)
     * }
     */
    public static function analyze(array $nodes, array $edges): array {
        // 1) Knoten normalisieren + indexieren.
        $N = [];
        foreach ($nodes as $n) {
            $id = (string) ($n['id'] ?? '');
            if ($id === '') {
                continue;
            }
            $N[$id] = [
                'type'        => $n['type'] ?? null,
                'is_group'    => !empty($n['is_group']),
                'is_internet' => !empty($n['is_internet']),
                'is_ghost'    => !empty($n['is_ghost']),
                'down'        => !empty($n['down']),
                'problems'    => (int) ($n['problems'] ?? 0),
            ];
        }

        // 2) Adjazenz aufbauen.
        //    $dir — gerichtet, fuer reachable(): hosts-Kante nur Parent->Child.
        //    $und — ungerichtet, fuer Frontier + Komponenten (connectedEdges).
        //    $deg — ungerichteter Grad ohne Schleifen (highestDegree-Rueckfall).
        $dir = [];
        $und = [];
        $deg = [];
        foreach (array_keys($N) as $id) {
            $dir[$id] = [];
            $und[$id] = [];
            $deg[$id] = 0;
        }
        foreach ($edges as $e) {
            // Kanten gibt es modulweit in zwei Schreibweisen: topology/-Klassen
            // und das data-Payload nutzen 'from'/'to' (HopScope liest genau das),
            // die JS-Vorlage denkt in source/target. Beide akzeptieren, damit
            // der Resolver an beiden Enden ohne Umbau andockt. Fuer kind='hosts'
            // gilt die Traegerrichtung from/source = Parent -> to/target = Child.
            $s = (string) ($e['source'] ?? $e['from'] ?? '');
            $t = (string) ($e['target'] ?? $e['to'] ?? '');
            // Nur Kanten zwischen bekannten Knoten — eine Kante auf einen
            // nicht gelieferten Host ist fuer die Erreichbarkeit kein Weg.
            if ($s === '' || $t === '' || !isset($N[$s]) || !isset($N[$t])) {
                continue;
            }
            // Kantentyp ebenfalls in zwei Schreibweisen: die PHP-Kanten tragen
            // '_type' (parentEdges: _type='hosts'), die JS-/source-target-Form
            // 'kind'. Beide lesen.
            $kind = $e['kind'] ?? $e['_type'] ?? null;

            $und[$s][] = $t;
            $und[$t][] = $s;
            if ($s !== $t) {
                $deg[$s]++;
                $deg[$t]++;
            }

            // Gerichtet: hosts nur source->target, sonst beide Richtungen.
            $dir[$s][] = $t;
            if ($kind !== 'hosts') {
                $dir[$t][] = $s;
            }
        }

        // 3) Offline-Menge: Nicht-Gruppen, nicht Internet, unavailable.
        $down = [];
        foreach ($N as $id => $n) {
            if ($n['is_group'] || $n['is_internet']) {
                continue;
            }
            if ($n['down']) {
                $down[$id] = true;
            }
        }

        // 4) Uplink-Referenz(en) bestimmen (findRoots + highestDegree-Rueckfall).
        //    Vor der "kein Ausfall"-Rueckgabe, weil die Relation-Achse die Roots
        //    auch dann braucht, wenn nichts ausgefallen ist.
        [$roots, $roots_are_real] = self::pickRoots($N, $deg);

        // Kein Ausfall -> keine Ursache, alles was erreichbar/up ist = online.
        // (root-cause.js beendet sich hier; wir liefern trotzdem die
        // Status-Karte, damit die API eine vollstaendige Antwort hat.)
        if (!$down) {
            return self::pack(self::statusOnlyUpDown($N, $down, [], []), [], [], [], null, $roots_are_real, $roots);
        }

        if (!$roots) {
            // Vollkommen kantenloser/leerer Graph: nichts erreichbar, aber
            // Offline bleibt Offline.
            return self::pack(self::statusOnlyUpDown($N, $down, [], []), [], [], [], null, $roots_are_real, $roots);
        }

        // 5) Zwei BFS: Baseline (ohne Ausfaelle) und alive (Ausfaelle blockieren).
        $baseline = self::reachable($dir, $roots, null);
        $alive    = self::reachable($dir, $roots, $down);

        // 6) Ursachen: offline + in Baseline + (Frontier oder selbst Referenz).
        //    Frontier = hat einen noch erreichbaren Nachbarn (ungerichtet).
        $root_set = array_flip($roots);
        $causes = [];
        foreach ($N as $id => $n) {
            if ($n['is_group']) {
                continue;
            }
            if (!isset($down[$id]) || !isset($baseline[$id])) {
                continue;
            }
            $frontier = isset($root_set[$id]);
            if (!$frontier) {
                foreach ($und[$id] as $nb) {
                    if (isset($alive[$nb])) {
                        $frontier = true;
                        break;
                    }
                }
            }
            if ($frontier) {
                $causes[$id] = true;
            }
        }

        // 7) Tote Zone (in Baseline, nicht mehr alive) in Komponenten zerlegen.
        //    Je Komponente: Ursachen vs. Opfer (offline Nicht-Ursachen).
        //    Erreichbar-aber-abgeschnittene Hosts werden fuer die
        //    Konnektivitaet durchlaufen, aber nicht gezaehlt (sie sind
        //    'affected', kein Opfer im Sinne von offline).
        $dead_zone = [];
        foreach ($N as $id => $n) {
            if ($n['is_group']) {
                continue;
            }
            if (isset($baseline[$id]) && !isset($alive[$id])) {
                $dead_zone[$id] = true;
            }
        }

        $comp_of = [];
        $comps   = [];
        foreach (array_keys($dead_zone) as $start) {
            if (isset($comp_of[$start])) {
                continue;
            }
            $ci = count($comps);
            $comps[$ci] = ['causes' => [], 'victims' => [], 'problems' => 0];
            $comp_of[$start] = $ci;

            $q = [$start];
            $h = 0;
            while ($h < count($q)) {
                $cur = $q[$h++];
                if (isset($causes[$cur])) {
                    $comps[$ci]['causes'][] = $cur;
                }
                elseif (isset($down[$cur])) {
                    $comps[$ci]['victims'][] = $cur;
                    $comps[$ci]['problems'] += $N[$cur]['problems'];
                }
                foreach ($und[$cur] as $nb) {
                    if (isset($dead_zone[$nb]) && !isset($comp_of[$nb])) {
                        $comp_of[$nb] = $ci;
                        $q[] = $nb;
                    }
                }
            }
        }

        // 8) Opfer-Menge + Status-Karte.
        $victims = [];
        foreach ($comps as $c) {
            foreach ($c['victims'] as $vid) {
                $victims[$vid] = true;
            }
        }
        $status = self::statusOnlyUpDown($N, $down, $baseline, $alive);

        // 9) Ranking der Ursachen (nach Opferzahl ihrer Komponente, dann
        //    Problemlast) und daraus der Top-Pick + Confidence/Reason.
        $ranking = [];
        foreach ($comps as $c) {
            $v = count($c['victims']);
            $p = $c['problems'];
            $multi = count($c['causes']) > 1;
            foreach ($c['causes'] as $cid) {
                $ranking[] = [
                    // (string): PHP wandelt numerische Array-Keys (echte Zabbix-
                    // Hostids) in int um; das Schema will hostid durchgaengig als
                    // String (Gateway deserialisiert string). Siehe auch den
                    // (string)-Cast in ApiResponseBuilder::build().
                    'hostid'   => (string) $cid,
                    'victims'  => $v,
                    'problems' => $p,
                    'multi'    => $multi,
                ];
            }
        }
        usort($ranking, static function (array $a, array $b): int {
            if ($a['victims'] !== $b['victims']) {
                return $b['victims'] <=> $a['victims'];
            }
            if ($a['problems'] !== $b['problems']) {
                return $b['problems'] <=> $a['problems'];
            }
            // Stabiler Tie-Break ueber die Hostid, damit die Antwort
            // deterministisch ist (Tests, Cache, gleiche Eingabe = gleiche
            // Ausgabe) — PHPs usort ist nicht stabil.
            return strcmp((string) $a['hostid'], (string) $b['hostid']);
        });

        $root_cause = null;
        if ($ranking) {
            $top = $ranking[0];
            if (!$roots_are_real) {
                $conf   = self::CONF_LOW;
                $reason = self::REASON_NO_REFERENCE;
            }
            elseif ($top['multi']) {
                $conf   = self::CONF_MEDIUM;
                $reason = self::REASON_REDUNDANT_PATHS;
            }
            else {
                $conf   = self::CONF_HIGH;
                $reason = self::REASON_HOST_DOWN_UPLINK_UP;
            }
            $root_cause = [
                'hostid'     => $top['hostid'],
                'confidence' => $conf,
                'reason'     => $reason,
            ];
        }

        return self::pack($status, $causes, $victims, $ranking, $root_cause, $roots_are_real, $roots);
    }

    /**
     * Uplink-Referenz(en) in absteigender Prioritaet (findRoots + Rueckfall):
     *  1. Internet-Wolke(n)
     *  2. alle Firewall-/Router-Knoten
     *  3. Rueckfall: Knoten mit dem hoechsten (ungerichteten) Grad
     *
     * @return array{0: list<string>, 1: bool}  [roots, roots_are_real]
     *         roots_are_real = false, wenn nur der Grad-Rueckfall griff.
     */
    private static function pickRoots(array $N, array $deg): array {
        $internet = [];
        $fwr = [];
        foreach ($N as $id => $n) {
            if ($n['is_group']) {
                continue;
            }
            if ($n['is_internet']) {
                $internet[] = $id;
                continue;
            }
            if ($n['type'] === 'firewall' || $n['type'] === 'router') {
                $fwr[] = $id;
            }
        }
        if ($internet) {
            return [$internet, true];
        }
        if ($fwr) {
            return [$fwr, true];
        }

        // Rueckfall 3: hoechster Grad. Kein echter Uplink -> low confidence.
        $best = null;
        $best_deg = -1;
        foreach ($N as $id => $n) {
            if ($n['is_group']) {
                continue;
            }
            $d = $deg[$id] ?? 0;
            // Tie-Break wie im finalen Ranking: bei gleichem Grad die kleinere
            // hostid (strcmp), damit die Referenzwahl deterministisch ist und
            // nicht an der host.get-Reihenfolge haengt (Review 2026-12-11).
            if ($d > $best_deg
                    || ($d === $best_deg && $best !== null && strcmp((string) $id, (string) $best) < 0)) {
                $best_deg = $d;
                $best = $id;
            }
        }
        return [$best === null ? [] : [$best], false];
    }

    /**
     * BFS von den Referenzknoten aus. $blocked (Set id=>true oder null) gilt
     * als tot und blockiert Seeding wie Weg. Nutzt die GERICHTETE Adjazenz
     * ($dir): hosts-Kanten nur in Traegerrichtung.
     *
     * @param array            $dir     gerichtete Adjazenz id => list<nbr>
     * @param list<string>     $roots   Referenz-Hostids
     * @param array<string,true>|null $blocked  tote Knoten oder null
     *
     * @return array<string,true>  besuchte (erreichbare) Hostids
     */
    private static function reachable(array $dir, array $roots, ?array $blocked): array {
        $visited = [];
        $queue = [];
        foreach ($roots as $r) {
            if ($blocked !== null && isset($blocked[$r])) {
                continue;
            }
            if (isset($visited[$r])) {
                continue;
            }
            $visited[$r] = true;
            $queue[] = $r;
        }
        $h = 0;
        while ($h < count($queue)) {
            $cur = $queue[$h++];
            foreach ($dir[$cur] ?? [] as $nbr) {
                if (isset($visited[$nbr])) {
                    continue;
                }
                if ($blocked !== null && isset($blocked[$nbr])) {
                    continue;
                }
                $visited[$nbr] = true;
                $queue[] = $nbr;
            }
        }
        return $visited;
    }

    /**
     * Status-Karte: down / affected / online. $baseline und $alive leer =>
     * nichts ist abgeschnitten (nur down/online). Gruppen und Internet
     * bleiben aussen vor.
     *
     * @return array<string,string>
     */
    private static function statusOnlyUpDown(array $N, array $down, array $baseline, array $alive): array {
        $status = [];
        foreach ($N as $id => $n) {
            if ($n['is_group'] || $n['is_internet']) {
                continue;
            }
            if (isset($down[$id])) {
                $status[$id] = self::STATUS_DOWN;
            }
            elseif (isset($baseline[$id]) && !isset($alive[$id])) {
                $status[$id] = self::STATUS_AFFECTED;
            }
            else {
                $status[$id] = self::STATUS_ONLINE;
            }
        }
        return $status;
    }

    /** @return array result-Struktur (siehe analyze()). */
    private static function pack(array $status, array $causes, array $victims, array $ranking,
            ?array $root_cause, bool $roots_are_real, array $roots = []): array {
        return [
            'status'         => $status,
            'causes'         => $causes,
            'victims'        => $victims,
            'ranking'        => $ranking,
            'root_cause'     => $root_cause,
            'roots_are_real' => $roots_are_real,
            // Uplink-Referenz(en), die diese Analyse gewaehlt hat. Nach aussen
            // gegeben, damit ApiResponseBuilder die Relation-Achse (uplink/
            // dependent) an DENSELBEN Wurzeln ausrichtet statt die Heuristik ein
            // zweites Mal zu implementieren — sonst koennen Verdikt und Achse
            // auseinanderlaufen (Review 2026-12-10).
            'roots'          => array_values(array_map('strval', $roots)),
        ];
    }
}
