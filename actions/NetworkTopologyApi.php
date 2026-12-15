<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Actions;

use API;
use Modules\NetworkTopology\Topology\ApiResponseBuilder;
use Modules\NetworkTopology\Topology\RootCauseResolver;
use Modules\NetworkTopology\Topology\TopoDiff;

/**
 * NetworkTopologyApi — externe, session-authentifizierte Topologie-API (Schema v1).
 *
 * Zweck: ein externer Dienst (ZabFox Alert, Gateway) holt pro Problem-Host
 * einen Nachbarschafts-Ausschnitt (Uplink -> betroffenes Geraet -> Abhaengige)
 * samt Root-Cause-Hinweis. Read-only.
 *
 * ── Warum SESSION statt Bearer (am Live-System verifiziert) ────────────────
 *
 * Die naheliegende Idee war ein session-loser API-Bearer-Token. Das geht fuer
 * eine MODUL-Action nicht: ZBase::initModuleManager() registriert die Actions
 * eines Moduls NUR, wenn der aktuelle Nutzer schon Modulzugriff hat
 * (CWebUser::checkAccess('modules.module.<id>'), ZBase.php:938) — und der
 * Bearer-Token wird zu diesem Zeitpunkt gar nicht gesehen, weil die
 * Frontend-Authentifizierung (authenticateUser) nur Session-Cookies kennt, den
 * API-Bearer aber erst CLocalApiClient beim API-AUFRUF aufloest. Eine anonyme
 * Anfrage ist also "Gast", Gast hat keinen Modulzugriff -> die Action ist nicht
 * im Router -> "Seite nicht gefunden", lange vor checkPermissions/doAction. Am
 * 2026-12-10 auf einer Live-Instanz genau so gemessen (auch die bestehende
 * network.topology.data gibt anonym "Seite nicht gefunden").
 *
 * Darum authentifiziert sich der Client wie tools/topo-change-sender.sh: ein
 * dedizierter read-only Service-User macht einen Frontend-Login und schickt das
 * Session-Cookie + X-Requested-With mit. Vorteile:
 *  - Die Action laeuft als dieser User -> alle API::*->get() sind automatisch
 *    auf dessen Leserechte gescoped (Least-Privilege ueber die Rolle + ihre
 *    Hostgruppen). Kein eigener Secret-Store, keine Token-Logik im Modul.
 *  - Keine Zabbix-Posture-Aenderung (kein aktivierter Gast, kein anonym
 *    routbares Modul).
 *
 * Absicherung dieser Action:
 *  - checkPermissions(): USER_TYPE_ZABBIX_USER+ (wie network.topology.data).
 *  - X-Requested-With Pflicht (CSRF-Last-Schutz der lesenden Endpunkte); fehlt
 *    er -> JSON 400, kein HTML.
 *  - disableCsrfValidation(): GET, read-only -> kein CSRF-Token.
 *  - Rate-Limit ueber rateLimitOk() der Basisklasse (eigener Bucket).
 *  - Ausgabe IMMER roh (http_response_code + Content-Type + echo + exit) ->
 *    garantiert JSON, nie ein HTML-Layout drumherum.
 *
 * ERWEITERT NetworkTopologyData (nicht nur die Basis): die API baut den Graphen
 * mit DEMSELBEN Code wie die Karte — geerbtes hopScope() + assembleTopology().
 * Eine Quelle, keine Divergenz (Spec §7).
 *
 * ── completeness (additiv zu Schema v1, Review 5.6.40 P1-c) ────────────────
 *
 * Jede Antwort (auch die leere) traegt ein `completeness`-Objekt:
 *   { partial, analyzed_radius, emitted_radius, scope_truncated, scope_total,
 *     scope_complete_hops, scope_graph_incomplete, edges_truncated }
 * `partial:true` heisst, der Analysebereich war gekappt (MAX_HOP_HOSTS),
 * Kanten wurden verworfen (MAX_EDGES) oder API-Chunks fielen aus — die Ursache
 * kann dann ausserhalb des Bereichs liegen. Der Gateway behandelt die Ursache
 * bei `partial` als vorlaeufig und haelt sie aus automatischen Schluessen raus
 * (Spec §4: Felder duerfen innerhalb v1 additiv dazukommen). Die Karten-API
 * reichte diese Angaben schon durch; hier werden sie nicht mehr verworfen.
 *
 * @see tools/topo-change-sender.sh      Gleicher Frontend-Login (Vorbild)
 * @see topology/RootCauseResolver.php   Ursache/Status (Port aus root-cause.js)
 * @see topology/ApiResponseBuilder.php  Schema-v1-Shaping (relation, Zuschnitt)
 */
class NetworkTopologyApi extends NetworkTopologyData {

    /** Maximaler Nachbarschaftsradius (wie der UI-Datenpfad). */
    private const MAX_HOPS = 4;

    /**
     * Host-Tag, dessen Wert den Kunden benennt (Spec §4). Entspricht dem
     * Default von ZabFox Alert (ZABFOX_CUSTOMER_TAG). Ein abweichender Tag-Name
     * waere eine spaetere, additive Erweiterung (Macro/Config).
     */
    private const CUSTOMER_TAG = 'customer';

    protected function init(): void {
        // GET, read-only -> kein CSRF-Token. Siehe Klassenkopf (2)/(4).
        $this->disableCsrfValidation();
    }

    protected function checkInput(): bool {
        // Eingaben werden in doAction() von Hand aus $_GET gelesen und als JSON
        // quittiert — NICHT ueber validateInput(), dessen Fehlerpfad eine
        // CControllerResponseFatal (HTML) setzt. Ein externer Client braucht
        // JSON, kein Zabbix-Fehlerdokument.
        return true;
    }

    protected function checkPermissions(): bool {
        // Wie network.topology.data: ein eingeloggter Zabbix-User genuegt; die
        // eigentliche Daten-Rechtepruefung macht die API je Host selbst (die
        // Action laeuft als der Session-User). Ein anonymer Aufruf erreicht
        // diese Methode gar nicht erst — das Modul wird fuer einen Nutzer ohne
        // Modulzugriff nie geroutet (Klassenkopf). false -> Login-HTML, aber
        // ein korrekt eingeloggter Service-User ist immer >= ZABBIX_USER.
        return $this->getUserType() >= USER_TYPE_ZABBIX_USER;
    }

    protected function doAction(): void {
        // Rate-Limit vor allem anderen (Bucket getrennt vom UI-'data').
        if (!$this->rateLimitOk('api', 60, 60)) {
            $this->send(429, ['error' => 'too_many_requests']);
        }

        // ── 1. XHR-Pflicht (CSRF-Last-Schutz der lesenden Endpunkte) ───────
        // Wie requireAjax() der Basis, aber mit JSON-Fehler statt HTML-Fatal.
        // Der Client (Gateway) schickt X-Requested-With: XMLHttpRequest, genau
        // wie topo-change-sender.sh.
        if (($_SERVER['HTTP_X_REQUESTED_WITH'] ?? '') === '') {
            $this->send(400, ['error' => 'bad_request', 'detail' => 'XMLHttpRequest required']);
        }

        // ── 2. Parameter ───────────────────────────────────────────────────
        $host_param = trim((string) ($_GET['host'] ?? ''));
        if ($host_param === '') {
            $this->send(400, ['error' => 'bad_request', 'detail' => 'host required']);
        }
        $hops = max(1, min(self::MAX_HOPS, (int) ($_GET['hops'] ?? 1)));

        // ── 3. Host aufloesen (gegen die API schneiden) ────────────────────
        // hostid bevorzugt (stabil, ueberlebt Umbenennungen); sonst
        // technischer Hostname. Die Rechte-Filterung erledigt die API als
        // Session-User automatisch — ein Host ausserhalb seiner Leserechte
        // kommt gar nicht erst zurueck (-> 404 unknown_host, kein Leak).
        try {
            $base = ['output' => ['hostid', 'host', 'name'], 'limit' => 1];
            if (ctype_digit($host_param)) {
                // Numerisch -> hostid bevorzugt. Ein technischer Hostname kann
                // aber ebenfalls rein numerisch sein; findet die hostid nichts,
                // auf den Namen zurueckfallen, damit so ein Host adressierbar
                // bleibt (sonst 404 trotz sichtbarem Host 'namens' <n>).
                $hosts = API::Host()->get($base + ['hostids' => [$host_param]]);
                if (!$hosts) {
                    $hosts = API::Host()->get($base + ['filter' => ['host' => [$host_param]]]);
                }
            }
            else {
                $hosts = API::Host()->get($base + ['filter' => ['host' => [$host_param]]]);
            }
        }
        catch (\Exception $e) {
            // Keine Interna/Stacktrace nach aussen.
            $this->send(403, ['error' => 'forbidden']);
        }

        if (!$hosts) {
            $this->send(404, ['error' => 'unknown_host']);
        }
        $center = (string) $hosts[0]['hostid'];
        $center_label = (string) ($hosts[0]['host'] ?? $center);

        // ── 5. Rohgraph der Nachbarschaft holen ────────────────────────────
        // assembleGraph() nutzt denselben Builder wie die UI. Root-Cause
        // braucht die ganze Komponente; der Zuschnitt auf 'hops' passiert erst
        // im Builder (siehe assembleGraph()/ApiResponseBuilder).
        $graph = $this->assembleGraph($center, $hops);

        // Host bekannt, aber keine (sichtbare) Topologie -> 200 mit leerem
        // nodes (Schema). Gilt fuer leeren Scope ebenso wie fuer 0 Knoten.
        // completeness reist auch hier mit (P1-c): eine durch einen API-Fehler
        // leer gewordene Antwort traegt dann partial:true.
        if (!$graph['nodes']) {
            $this->send(200, $this->meta($center_label) + [
                'nodes' => [], 'edges' => [], 'root_cause' => null,
                'completeness' => $graph['completeness'],
            ]);
        }

        // ── 6. Schema v1 bauen (Resolver + Shaping) ────────────────────────
        // §4: Kunden-Anzeigename je Knoten aus dem Host-Tag 'customer' — DER
        // Tag, den ZabFox Alert fuer die Vorfall-Zuordnung nutzt (dort
        // ZABFOX_CUSTOMER_TAG, Default 'customer'). Eine gebuendelte host.get
        // mit selectTags, als Map an den reinen Builder gereicht. Sichtbarkeit
        // scopet der Service-User selbst (API laeuft als er): nur Tags von
        // Hosts, die er sehen darf.
        $customers = $this->customerMap($graph['nodes']);

        $shaped = ApiResponseBuilder::build(
            $center, $hops, $graph['nodes'], $graph['edges'], $graph['links'] ?? [], $customers
        );

        $body = $this->meta($center_label) + [
            'nodes'      => $shaped['nodes'],
            'edges'      => $shaped['edges'],
            'root_cause' => $shaped['root_cause'] === null
                ? null
                : $this->translateRootCause($shaped['root_cause']),
            // Additiv neben Schema v1 (P1-c): der Gateway behandelt die Ursache
            // bei partial:true als vorlaeufig. Scope-Cap heisst, der echte
            // Uplink kann ausserhalb des Analysebereichs liegen.
            'completeness' => $graph['completeness'],
        ];
        $this->send(200, $body);
    }

    /**
     * Rohgraph der Nachbarschaft des center, in der Form, die
     * RootCauseResolver/ApiResponseBuilder erwarten (id, host, role, type,
     * down, problems; is_internet/is_ghost/is_group optional).
     *
     * Nutzt den EXAKT gleichen Builder wie die UI: hopScope() loest den Scope
     * (BFS ueber die Nachbarschaft) wie der Host+Hops-Modus auf, assembleTopology()
     * baut daraus den Graphen wie fuer die Karte. Beide sind von
     * NetworkTopologyData geerbt — eine Quelle, keine Divergenz (Spec §7).
     *
     * Scope-Radius bewusst GROESSER als 'hops': Root-Cause entscheidet sich
     * ueber die Erreichbarkeit zum Uplink in der ganzen Komponente, nicht in
     * der 1-Hop-Scheibe (RootCauseResolver-Klassenkopf). Der ApiResponseBuilder
     * schneidet die AUSGABE danach wieder auf 'hops' zu — die Ursache darf also
     * ausserhalb des angefragten Radius liegen und wird trotzdem korrekt
     * benannt. Gedeckelt bei 6 (= UI-MAX_HOPS) und ueber MAX_HOP_HOSTS.
     *
     * Die NodeBuilder-Knotenform traegt 'unavailable' und 'type', aber kein
     * 'down'/'is_*' — hier auf die Resolver-Form abgebildet. Ghost-/Internet-/
     * Gruppenknoten gibt es serverseitig nicht (sie entstehen im Frontend), was
     * fuer die Alert-Sicht richtig ist: ein nicht ueberwachtes Geraet kann in
     * Zabbix nicht "down" sein.
     *
     * Traegt immer `completeness` (Review 5.6.40, P1-c): Scope-Cap, fehlende
     * API-Chunks und verworfene Kanten, auch wenn `nodes` leer ist — eine
     * durch einen API-Fehler leer gewordene Antwort ist NICHT dasselbe wie ein
     * Host ganz ohne Topologie, und der Gateway muss beide unterscheiden.
     *
     * @return array{nodes:array,edges:array,links:array,completeness:array}
     */
    private function assembleGraph(string $center, int $hops): array {
        // Scope der vollen Nachbarschaft (groesszuegiger Radius, s.o.).
        $scope_hops    = min(6, $hops + 2);
        $scope_info    = $this->hopScope($center, $scope_hops);
        $scope_hostids = $scope_info['hostids'] ?? [];
        if (!$scope_hostids) {
            // Leerer Scope: trotzdem die Vollstaendigkeit melden. War der Scope
            // nur wegen eines API-Fehlers leer (hopScope: graph_incomplete),
            // sieht der Gateway hier partial:true statt "keine Topologie".
            return [
                'nodes' => [], 'edges' => [], 'links' => [],
                'completeness' => ApiResponseBuilder::completeness(
                    $scope_info, 0, $hops, $scope_hops),
            ];
        }

        $core = $this->assembleTopology(['hostids' => $scope_hostids]);
        if ($core === null) {
            // Scope stand, aber der Graph-Aufbau scheiterte (seltener tiefer
            // Fehler). Als unvollstaendig melden, nicht als leere Nachbarschaft.
            $scope_info['graph_incomplete'] = max(1, (int) ($scope_info['graph_incomplete'] ?? 0));
            return [
                'nodes' => [], 'edges' => [], 'links' => [],
                'completeness' => ApiResponseBuilder::completeness(
                    $scope_info, 0, $hops, $scope_hops),
            ];
        }

        // NodeBuilder-Knoten -> Resolver/Builder-Form. Nur die Felder, die die
        // reine Logik liest; der Rest der reichen Knoten reist nicht mit.
        $nodes = [];
        foreach ($core['nodes'] as $n) {
            $nodes[] = [
                'id'       => (string) ($n['id'] ?? ''),
                // Anzeigename (NodeBuilder: label = name, sonst host).
                'host'     => (string) ($n['label'] ?? $n['host'] ?? ($n['id'] ?? '')),
                // role = Geraetetyp-Label (frei, Schema §4). type bleibt separat
                // fuer die Uplink-Heuristik (firewall/router).
                'role'     => (string) ($n['type'] ?? ''),
                'type'     => $n['type'] ?? null,
                'down'     => !empty($n['unavailable']),
                'problems' => (int) ($n['problems'] ?? 0),
            ];
        }

        return [
            'nodes' => $nodes,
            // FDB-Schaetzungen (src:['fdb']) raus: die Alarm-API ist fuer die
            // Korrelation, und eine Vermutung darf Root-Cause, Hop-Scope und die
            // ausgegebene Kantenliste nicht beeinflussen (Review 5.6.40, P1-b:
            // eine einseitige FDB-Kante zog sonst einen Router in die
            // 1-Hop-Antwort und kippte das Urteil high->medium). FDB kann spaeter
            // als eigener Hinweis mit Herkunft+Alter additiv dazukommen.
            'edges' => TopoDiff::physicalOnly($core['edges']),
            // Manuelle Links wandern nicht mit: sie sind UI-/user-persoenlich
            // (CProfile) und fuer die Alert-Sicht irrelevant.
            'links' => [],
            // Vollstaendigkeit additiv neben Schema v1 (P1-c). edges_truncated
            // aus assembleTopology (MAX_EDGES), Scope-Angaben aus hopScope.
            'completeness' => ApiResponseBuilder::completeness(
                $scope_info, (int) ($core['edges_truncated'] ?? 0), $hops, $scope_hops),
        ];
    }

    /**
     * hostid -> Kunden-Anzeigename aus dem Host-Tag CUSTOMER_TAG. Eine
     * gebuendelte host.get mit selectTags; erster nicht-leerer Tag-Wert je Host
     * gewinnt. Hosts ohne den Tag (oder fuer den Service-User unsichtbar) fehlen
     * in der Map -> der Builder setzt dort "" (kundenlos). Rein lesend, hostid
     * als Schluessel (Spec §6). Ghosts/Pseudoknoten (nicht-numerische id) raus.
     *
     * @param array $graph_nodes  Rohgraph-Knoten (NodeBuilder-Form, 'id' = hostid)
     * @return array<string,string>
     */
    private function customerMap(array $graph_nodes): array {
        $ids = [];
        foreach ($graph_nodes as $n) {
            $id = (string) ($n['id'] ?? '');
            if ($id !== '' && ctype_digit($id)) {
                $ids[$id] = true;
            }
        }
        if (!$ids) {
            return [];
        }
        $hosts = API::Host()->get([
            'output'       => ['hostid'],
            'hostids'      => array_keys($ids),
            'selectTags'   => ['tag', 'value'],
            'preservekeys' => true,
        ]);
        if (!is_array($hosts)) {
            return [];
        }
        $map = [];
        foreach ($hosts as $hid => $h) {
            foreach (($h['tags'] ?? []) as $t) {
                if (($t['tag'] ?? '') === self::CUSTOMER_TAG) {
                    $val = trim((string) ($t['value'] ?? ''));
                    if ($val !== '') {
                        $map[(string) $hid] = $val;
                        break;                 // erster nicht-leerer gewinnt
                    }
                }
            }
        }
        return $map;
    }

    /** Schema-Metadaten (schema, generated_at RFC-3339 UTC, center). */
    private function meta(string $center_label): array {
        return [
            'schema'       => 1,
            'generated_at' => gmdate('Y-m-d\TH:i:s\Z'),
            'center'       => $center_label,
        ];
    }

    /**
     * Uebersetzt den reason-CODE des Resolvers in englischen Text (Sprachregel:
     * Benutzertext = Englisch; _() ist Zabbix' Uebersetzungsfunktion). Die
     * reine Resolver-Klasse bleibt so ohne _() testbar.
     */
    private function translateRootCause(array $rc): array {
        $map = [
            RootCauseResolver::REASON_HOST_DOWN_UPLINK_UP => _('Host down, uplink reachable'),
            RootCauseResolver::REASON_REDUNDANT_PATHS     => _('Multiple possible causes on redundant paths'),
            RootCauseResolver::REASON_NO_REFERENCE        => _('No uplink reference; cause inferred from topology'),
        ];
        $rc['reason'] = $map[$rc['reason']] ?? (string) $rc['reason'];
        return $rc;
    }

    /** Rohe JSON-Antwort mit HTTP-Status; beendet die Verarbeitung. */
    private function send(int $code, array $body): void {
        http_response_code($code);
        header('Content-Type: application/json; charset=utf-8');
        header('X-Content-Type-Options: nosniff');
        echo $this->encodeJson($body);
        exit;
    }
}
