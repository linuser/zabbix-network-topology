<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * ApiResponseBuilder
 *
 * Formt aus einem fertigen Rohgraphen (Knoten + Kanten, wie ihn der
 * Daten-Builder des Moduls liefert) die versionierte JSON-Struktur der
 * externen Topologie-API (Schema v1, actions/NetworkTopologyApi.php, ZabFox
 * Alert). Reine Logik, Zabbix-frei und testbar wie der Rest von topology/:
 * Graph rein, Schema-Arrays raus. Der Controller haengt nur noch die
 * Metadaten (schema, generated_at, center) an und uebersetzt den
 * reason-CODE per _() in englischen Text (Sprachregel).
 *
 * Trennung der Zustaende (zwei verschiedene Achsen, beide im Schema):
 *  - status   (online|down|affected): kommt aus RootCauseResolver, also aus
 *    der Erreichbarkeit zum Uplink im GANZEN Graphen.
 *  - relation (uplink|affected|dependent): rein topologisch, RELATIV zum
 *    angefragten center — liegt der Knoten naeher am Uplink (uplink), ist er
 *    der center selbst (affected) oder haengt er dahinter (dependent).
 *
 * Reihenfolge, die zaehlt: Root-Cause rechnet auf dem VOLLEN Graphen, erst
 * danach schneidet HopScope auf 'hops' zu. Die Ursache darf ausserhalb des
 * angefragten Radius liegen — dann traegt sie kein Knoten im Ausschnitt, aber
 * root_cause.hostid nennt sie trotzdem (ehrlich: "die Ursache liegt weiter
 * weg als du gefragt hast").
 *
 * @see topology/RootCauseResolver.php
 * @see topology/HopScope.php
 * @see tests/ApiResponseBuilderTest.php
 */
final class ApiResponseBuilder {

    public const REL_UPLINK    = 'uplink';
    public const REL_AFFECTED  = 'affected';
    public const REL_DEPENDENT = 'dependent';

    /**
     * @param string $center hostid des angefragten Hosts
     * @param int    $hops   Nachbarschaftsradius (>= 1)
     * @param array  $nodes  Knoten-Records (siehe RootCauseResolver::analyze):
     *                       id, host, role, type, down, problems, is_internet,
     *                       is_ghost, is_group
     * @param array  $edges  Kanten-Records: from/to (oder source/target),
     *                       kind/_type, ports (hostid->Portname) oder port
     * @param array  $links  manuelle Links (s/t) — zaehlen als Hops (HopScope)
     *
     * @return array { nodes: list, edges: list, root_cause: ?array }
     *         nodes[]:  hostid, host, role, status, relation, is_root_cause
     *         edges[]:  from, to, kind, (port)
     *         root_cause: { hostid, confidence, reason } | null  (reason = CODE)
     */
    public static function build(string $center, int $hops, array $nodes, array $edges,
            array $links = [], array $customers = []): array {
        $verdict = RootCauseResolver::analyze($nodes, $edges);

        // Knoten indexieren (fuer schnellen Zugriff + Namen/Rolle).
        $byId = [];
        foreach ($nodes as $n) {
            $id = (string) ($n['id'] ?? '');
            if ($id !== '') {
                $byId[$id] = $n;
            }
        }

        // Zuschnitt auf center + hops. HopScope liest from/to — Kanten darauf
        // normalisieren (der Rohgraph kann source/target tragen).
        $hop_edges = [];
        foreach ($edges as $e) {
            $hop_edges[] = [
                'from' => (string) ($e['from'] ?? $e['source'] ?? ''),
                'to'   => (string) ($e['to'] ?? $e['target'] ?? ''),
            ];
        }
        $scope = array_flip(HopScope::neighborhood($center, $hops, $hop_edges, $links));

        // Relation braucht die Hop-Distanz zum Uplink. Die Uplink-Referenz(en)
        // kommen aus RootCauseResolver (dieselbe Analyse, die root_cause liefert)
        // — NICHT hier zum zweiten Mal gewaehlt, sonst koennen Relation-Achse und
        // Verdikt auseinanderlaufen (Review 2026-12-10). Distanz bleibt
        // ungerichtet, weil "Richtung zum Uplink" rein ueber die Entfernung
        // entschieden wird.
        $dist = self::rootDistances($verdict['roots'] ?? [], $nodes, $hop_edges);
        $center_dist = $dist[$center] ?? null;

        // ── Knoten ins Schema ──────────────────────────────────────────────
        $out_nodes = [];
        // Interne ids der Knoten, die als JOINBARER Ausgabeknoten (nicht-leere
        // hostid) erscheinen. Kanten duerfen nur solche verbinden — sonst zeigt
        // eine Kante auf einen Endpunkt, den die nodes-Liste nicht als hostid
        // fuehrt (Internet/Gruppe werden ausgelassen, Ghosts tragen hostid '').
        $emitted = [];
        $rc = $verdict['root_cause'];
        $rc_hostid = $rc['hostid'] ?? null;
        foreach (array_keys($scope) as $id) {
            // array_flip() macht aus numerischen Hostid-Strings INT-Keys, und
            // array_keys() gibt sie als int zurueck — echte Zabbix-Hostids sind
            // numerisch. Zurueck auf string, bevor es in die (string)-getypten
            // Helfer und ins Schema geht (sonst TypeError in relation()).
            $id = (string) $id;
            $n = $byId[$id] ?? null;
            if ($n === null) {
                continue;
            }
            if (!empty($n['is_group']) || !empty($n['is_internet'])) {
                continue;
            }
            $is_ghost = !empty($n['is_ghost']);
            $out_nodes[] = [
                // Ghost = LLDP-Geraet ohne Zabbix-Host -> leere hostid (Schema §4).
                'hostid'        => $is_ghost ? '' : $id,
                'host'          => (string) ($n['host'] ?? $n['name'] ?? $id),
                'role'          => (string) ($n['role'] ?? ''),
                // §4: Kunden-Anzeigename aus dem Host-Tag (die Action reicht die
                // hostid->Kunde-Map herein; rein, kein API-Call hier). Ghosts
                // tragen keine hostid und damit keinen Kunden. Fehlt der Tag,
                // bleibt es leer -> das Gateway behandelt den Knoten kundenlos.
                // Bei MSP-Betrieb liegen in einem Ausschnitt mehrere Kunden; JEDER
                // Knoten traegt SEINEN eigenen, nicht den des center.
                'customer'      => $is_ghost ? '' : (string) ($customers[$id] ?? ''),
                'status'        => $verdict['status'][$id] ?? RootCauseResolver::STATUS_ONLINE,
                'relation'      => self::relation($id, $center, $center_dist, $dist[$id] ?? null),
                // §4 / Abnahme: is_root_cause auf GENAU EINEM Knoten (dem Top-
                // Pick). Weitere Ursachen aus redundanten Pfaden stehen im
                // Verdikt, aber die API nennt eine.
                'is_root_cause' => ($rc_hostid !== null && (string) $rc_hostid === $id),
            ];
            // Ghosts sind ueber ihre leere hostid nicht joinbar -> nicht als
            // Kanten-Endpunkt zulassen (sonst un-korrelierbare Kante).
            if (!$is_ghost) {
                $emitted[$id] = true;
            }
        }

        // ── Kanten ins Schema (nur zwischen joinbaren Ausgabeknoten) ────────
        $out_edges = [];
        foreach ($edges as $e) {
            $from = (string) ($e['from'] ?? $e['source'] ?? '');
            $to   = (string) ($e['to'] ?? $e['target'] ?? '');
            if ($from === '' || $to === '' || !isset($emitted[$from]) || !isset($emitted[$to])) {
                continue;
            }
            $kind_raw = $e['kind'] ?? $e['_type'] ?? null;
            $edge = [
                'from' => $from,
                'to'   => $to,
                // nt:parent-Traegerkante -> 'dependency' (Schema-Beispiel §4),
                // sonst der rohe Typ, ersatzweise 'link'.
                'kind' => $kind_raw === 'hosts' ? 'dependency' : ((string) ($kind_raw ?? '') !== '' ? (string) $kind_raw : 'link'),
            ];
            // Portlabel: LldpEdgeBuilder liefert keinen Skalar 'port', sondern
            // eine Map 'ports' (hostid -> Portname je Kabelende). Fuer die
            // gerichtete Kante from->to ist der lokale Port der Quellseite am
            // aussagekraeftigsten; Rueckfall auf die Gegenseite, dann auf einen
            // evtl. vorhandenen Skalar 'port'.
            $ports = is_array($e['ports'] ?? null) ? $e['ports'] : [];
            // Erster NICHT-LEERER Kandidat: lokaler Port der Quellseite, dann
            // Gegenseite, dann Skalar. '??' reicht nicht — ein gesetzter, aber
            // leerer ports[from] wuerde sonst den vorhandenen Port der Gegenseite
            // verdecken (Review 2026-12-10).
            foreach ([$ports[$from] ?? null, $ports[$to] ?? null, $e['port'] ?? null] as $cand) {
                if ($cand !== null && (string) $cand !== '') {
                    $edge['port'] = (string) $cand;
                    break;
                }
            }
            $out_edges[] = $edge;
        }

        return [
            'nodes'      => $out_nodes,
            'edges'      => $out_edges,
            'root_cause' => $rc,   // reason ist hier noch ein CODE; Controller -> _()
        ];
    }

    /**
     * Vollstaendigkeits-Metadaten fuer die Alarm-API (Review 5.6.40, P1-c).
     *
     * Die Karten-Antwort (respondData) reicht Scope-Cap, fehlende API-Chunks
     * und verworfene Kanten schon durch; die Alarm-API verwarf sie bisher. Das
     * ist gefaehrlich, WEIL die eine Zahl, die am meisten zaehlt — ob der echte
     * Uplink ueberhaupt im Analysebereich lag — genau an einem gekappten Scope
     * haengt: wurde die Komponente auf MAX_HOP_HOSTS beschnitten, kann die
     * wahre Ursache ausserhalb liegen, und ein `confidence: high` waere dann
     * eine Behauptung ohne Grundlage. ZabFox Alert soll bei `partial` die
     * Ursache als vorlaeufig behandeln und aus automatischen Schluessen
     * heraushalten.
     *
     * Rein und additiv (Schema v1, §4: neue Felder erlaubt). hostid-frei,
     * damit ohne DB/Session testbar. `partial` buendelt die drei Ursachen zu
     * EINEM Flag, das der Client pruefen kann, ohne jede Teilangabe zu kennen.
     *
     * analyzed_radius = wie weit der Server geschaut hat (scope_hops, groesser
     * als der angefragte Radius, s. assembleGraph); emitted_radius = der auf
     * `hops` zugeschnittene Ausgaberadius. Die Luecke dazwischen ist gewollt
     * (Root-Cause braucht die ganze Komponente), aber sie muss sichtbar sein.
     *
     * @param array $scope_info  Rueckgabe von hopScope(): truncated, total,
     *                           complete_hops, graph_incomplete
     * @param int   $edges_truncated  verworfene Kanten (MAX_EDGES), 0 = keine
     * @param int   $emitted_radius   ausgegebener Radius (angefragte hops)
     * @param int   $analyzed_radius  analysierter Radius (scope_hops)
     * @return array additive `completeness`-Form inkl. `partial`
     */
    public static function completeness(array $scope_info, int $edges_truncated,
            int $emitted_radius, int $analyzed_radius): array {
        $scope_truncated  = !empty($scope_info['truncated']);
        $graph_incomplete = max(0, (int) ($scope_info['graph_incomplete'] ?? 0));
        $edges_truncated  = max(0, $edges_truncated);

        // Jede der drei Unvollstaendigkeiten macht die Analyse partiell. Ein
        // gekappter Scope ist die schwerste (die Ursache kann fehlen), aber
        // auch verworfene Kanten oder ausgefallene API-Chunks verzerren die
        // Erreichbarkeit — darum zaehlt jede gleich in das eine Flag.
        $partial = $scope_truncated || $edges_truncated > 0 || $graph_incomplete > 0;

        return [
            'partial'                => $partial,
            'analyzed_radius'        => $analyzed_radius,
            'emitted_radius'         => $emitted_radius,
            'scope_truncated'        => $scope_truncated,
            'scope_total'            => max(0, (int) ($scope_info['total'] ?? 0)),
            'scope_complete_hops'    => max(0, (int) ($scope_info['complete_hops'] ?? 0)),
            'scope_graph_incomplete' => $graph_incomplete,
            'edges_truncated'        => $edges_truncated,
        ];
    }

    /**
     * Relation eines Knotens relativ zum center:
     *   center selbst          -> affected
     *   naeher am Uplink       -> uplink    (dist < center_dist)
     *   gleich weit / dahinter -> dependent
     * Ohne Uplink-Bezug (keine Referenz / center nicht erreichbar) ist "naeher
     * am Uplink" nicht bestimmbar -> alles ausser center = dependent.
     */
    private static function relation(string $id, string $center, ?int $center_dist, ?int $node_dist): string {
        if ($id === $center) {
            return self::REL_AFFECTED;
        }
        if ($center_dist === null || $node_dist === null) {
            return self::REL_DEPENDENT;
        }
        return $node_dist < $center_dist ? self::REL_UPLINK : self::REL_DEPENDENT;
    }

    /**
     * Ungerichtete Hop-Distanz von den (bereits von RootCauseResolver gewaehlten)
     * Uplink-Referenzen zu jedem Knoten. Die Referenz-Auswahl passiert NICHT hier
     * — $roots kommt aus dem Verdikt, damit es nur eine Quelle fuer die Heuristik
     * gibt (Internet > Firewall/Router > hoechster Grad). Ungerichtet reicht, weil
     * "Richtung zum Uplink" rein ueber die Entfernung entschieden wird.
     *
     * @param list<string>        $roots Uplink-Referenz-Hostids aus dem Verdikt
     * @return array<string,int>          hostid => Hops von der naechsten Referenz
     */
    private static function rootDistances(array $roots, array $nodes, array $edges): array {
        // Ungerichtete Adjazenz (is_group-Knoten tragen keine Topologie-Kanten).
        $adj = [];
        $known = [];
        foreach ($nodes as $n) {
            $id = (string) ($n['id'] ?? '');
            if ($id === '' || !empty($n['is_group'])) {
                continue;
            }
            $known[$id] = true;
            $adj[$id] = $adj[$id] ?? [];
        }
        foreach ($edges as $e) {
            $a = (string) ($e['from'] ?? '');
            $b = (string) ($e['to'] ?? '');
            if ($a === '' || $b === '' || !isset($known[$a]) || !isset($known[$b])) {
                continue;
            }
            $adj[$a][] = $b;
            $adj[$b][] = $a;
        }

        // BFS von allen Referenzen gleichzeitig (Multi-Source).
        $dist = [];
        $queue = [];
        foreach ($roots as $r) {
            if (!isset($dist[$r])) {
                $dist[$r] = 0;
                $queue[] = $r;
            }
        }
        $h = 0;
        while ($h < count($queue)) {
            $cur = $queue[$h++];
            foreach ($adj[$cur] ?? [] as $nb) {
                if (!isset($dist[$nb])) {
                    $dist[$nb] = $dist[$cur] + 1;
                    $queue[] = $nb;
                }
            }
        }
        return $dist;
    }
}
