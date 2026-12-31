<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Actions;

use API;
use Modules\NetworkTopology\Topology\LinkStateCorrelation as LSC;

/**
 * NetworkTopologyLinkGuessEdges — BESTAETIGTE Vorschlags-Kanten zurueckgeben.
 *
 * WAS DAS BEANTWORTET
 * -------------------
 * "Zwischen welchen Switch-Ports liegt WAHRSCHEINLICH ein Kabel, das LLDP/CDP
 * nicht meldet?" — aber erst, wenn der Verdacht STABIL ist. Die Mess-Action
 * network.topology.linkguess rechnet die Korrelation je Lauf; der Sender pusht
 * die Kandidaten-Liste jedes Laufs (namenlos, gzip+base64) an das Trapper-Item
 * nt.topo.linkguess. Diese Action liest die letzten Laeufe zurueck und laesst
 * durch LinkStateCorrelation::confirm() nur die Paare durch, die in mind.
 * MIN_SEEN der letzten WINDOW Laeufe belegt waren.
 *
 * WARUM DAS PERSISTENZ-GATE
 * -------------------------
 * Eine erratene Kante ist grenzwertig: dasselbe echte Paar kippt mit der
 * Fensterlage ueber/unter die Schwelle (ROADMAP "Messung 2"). Wer aus EINEM
 * Lauf zeichnet, zeichnet dieses Flackern. Erst die Belegung ueber die Zeit
 * macht aus einem Verdacht eine Behauptung, der man eine (gestrichelte,
 * bestaetigungspflichtige) Kante zumuten darf. DIE TEURE FEHLERART IST DIE
 * FALSCHE KANTE.
 *
 * DATENSCHUTZ
 * -----------
 * Der gepushte Blob traegt KEINE Namen, nur hostid:ifindex-Paare — MAC/IP/Name
 * sind Kundendaten und bleiben aus der History. Namen werden erst HIER, fuer
 * DIESEN User, ueber host.get aufgeloest (Leserechte durchgesetzt). Eine Kante
 * wird nur zurueckgegeben, wenn BEIDE Endpunkte fuer den User sichtbar sind —
 * sonst verriete sie, dass ein Kabel einen Host beruehrt, den er nicht sehen
 * darf. Sichtbar = Hosts der ausgewaehlten, lesbaren Gruppen, wie beim Rest der
 * Karte.
 *
 * Opt-in: ohne das Item (und den Sender-Schritt) liefert die Action
 * available=false, und der Karten-Toggle zeigt schlicht nichts.
 *
 * Request (GET/POST):
 *   groupids[] = 1,2,...    (mind. 1, der Karten-Scope)
 *
 * Response JSON:
 *   {
 *     "available": true,
 *     "edges": [ { a, a_name, ai, b, b_name, bi, seen, runs, score } ],
 *     "runs":     12,        // dekodierte Laeufe im Fenster
 *     "window":   12,
 *     "min_seen": 8
 *   }
 */
class NetworkTopologyLinkGuessEdges extends NetworkTopologyController {

    // Marke am Anfang jedes gespeicherten Werts, versioniert (wie Snapshot).
    private const LG_PREFIX = 'ntlg1:';

    // So viele History-Zeilen (= Laeufe) hoechstens lesen. Das Fenster des
    // Persistenz-Gates; mehr braucht confirm() nicht. Jede Zeile = ein gunzip.
    private const MAX_ROWS = 48;

    // Wie weit zurueck History lesen. Bei stuendlichem Sender-Takt deckt das
    // ~2 Tage ab — reichlich fuer ein 12er-Fenster, falls Laeufe ausfielen.
    private const LOOKBACK_SECONDS = 2 * 86400 + 3600;

    protected function init(): void {
        $this->disableCsrfValidation();
    }

    protected function checkInput(): bool {
        if (!$this->requireAjax()) return false;
        $ret = $this->validateInput([
            'groupids' => 'array_id',
        ]);
        if (!$ret) {
            $this->jsonResponse(['error' => 'Invalid input']);
        }
        return $ret;
    }

    protected function checkPermissions(): bool {
        return $this->getUserType() >= USER_TYPE_ZABBIX_USER;
    }

    protected function doAction(): void {
        if (!$this->throttle('linkguessedges')) return;
        $_t0 = microtime(true);

        $groupids = $this->getInput('groupids', []);
        if (empty($groupids)) {
            $this->jsonResponse(['error' => 'groupids required']);
            return;
        }

        // Sichtbare Hosts = Hosts der ausgewaehlten, fuer den User lesbaren
        // Gruppen. host.get/hostgroup.get setzen die Leserechte durch — zugleich
        // Datenschutzfilter und Scope. Namen gleich mitnehmen (hier aufgeloest,
        // nicht aus der History).
        $allowed_groups = API::HostGroup()->get([
            'output'       => ['groupid'],
            'groupids'     => $groupids,
            'preservekeys' => true,
        ]);
        $allowed_ids = array_keys($allowed_groups);
        if (!$allowed_ids) {
            $this->jsonResponse(['available' => false, 'reason' => 'no_groups']);
            return;
        }
        $hosts = API::Host()->get([
            'output'       => ['hostid', 'name'],
            'groupids'     => $allowed_ids,
            'preservekeys' => true,
        ]);
        $name = [];
        foreach ($hosts as $hid => $h) {
            $name[(string) $hid] = (string) ($h['name'] ?? $hid);
        }

        // Das Trapper-Item finden (nt.topo.linkguess, Text). Wie beim Snapshot:
        // liegt auf dem Monitoring-Host des Senders, item.get ehrt Leserechte.
        $items = API::Item()->get([
            'output'       => ['itemid', 'value_type'],
            'search'       => ['key_' => 'nt.topo.linkguess'],
            'preservekeys' => true,
        ]);
        $textids = [];
        foreach ($items as $iid => $it) {
            if ((int) ($it['value_type'] ?? -1) === ITEM_VALUE_TYPE_TEXT) {
                $textids[] = (string) $iid;
            }
        }
        if (!$textids) {
            $this->jsonResponse(['available' => false, 'reason' => 'no_item']);
            return;
        }

        $now  = time();
        $rows = API::History()->get([
            'output'    => ['itemid', 'clock', 'value'],
            'itemids'   => $textids,
            'history'   => ITEM_VALUE_TYPE_TEXT,
            'time_from' => $now - self::LOOKBACK_SECONDS,
            'time_till' => $now,
            'sortfield' => 'clock',
            'sortorder' => 'DESC',
            'limit'     => self::MAX_ROWS,
        ]);
        if (!is_array($rows) || !$rows) {
            $this->jsonResponse([
                'available' => true, 'edges' => [], 'runs' => 0,
                'window'    => LSC::CONFIRM_WINDOW, 'min_seen' => LSC::CONFIRM_MIN_SEEN,
            ]);
            return;
        }

        // Mehrere Instanzen? Die Zeitreihe des Items mit dem juengsten Wert
        // nehmen, sonst mischten sich zwei Sender. (Wie beim Snapshot.)
        $latest_by_item = [];
        foreach ($rows as $r) {
            $iid = (string) $r['itemid'];
            $c   = (int) $r['clock'];
            if ($c > ($latest_by_item[$iid] ?? 0)) {
                $latest_by_item[$iid] = $c;
            }
        }
        arsort($latest_by_item);
        $use_item = (string) array_key_first($latest_by_item);

        // Jeden Lauf des gewaehlten Items dekodieren. $rows kam sortorder DESC
        // (neueste zuerst), also ist $runs hier NEUESTE zuerst.
        $runs = [];
        foreach ($rows as $r) {
            if ((string) $r['itemid'] !== $use_item) {
                continue;
            }
            $cands = $this->decode((string) $r['value']);
            if ($cands !== null) {
                $runs[] = $cands;
            }
        }
        // confirm() erwartet die Laeufe AELTESTE zuerst: sein Fenster ist der Tail
        // (array_slice(-WINDOW) = die juengsten WINDOW Laeufe), so wie der Test es
        // festklopft (Index 0 = aeltester). $runs ist aber neueste-zuerst -> ohne
        // Umkehr naehme das Fenster die AELTESTEN 12 und ein seit Stunden stabiles
        // Kabel fiele durchs Gate, waehrend ein laengst verschwundenes noch
        // gezeichnet wuerde (genau die teure Falschkante). Also umkehren.
        $runs = array_reverse($runs);
        if (!$runs) {
            $this->jsonResponse([
                'available' => true, 'edges' => [], 'runs' => 0,
                'window'    => LSC::CONFIRM_WINDOW, 'min_seen' => LSC::CONFIRM_MIN_SEEN,
            ]);
            return;
        }

        $confirmed = LSC::confirm($runs, LSC::CONFIRM_MIN_SEEN, LSC::CONFIRM_WINDOW);

        // Datenschutz + Namensaufloesung: eine Kante nur, wenn BEIDE Endpunkte
        // fuer diesen User sichtbar sind. Namen aus host.get, nie aus der History.
        $edges = [];
        foreach ($confirmed as $e) {
            $a = (string) $e['a'];
            $b = (string) $e['b'];
            if (!isset($name[$a]) || !isset($name[$b])) {
                continue;                    // ein Endpunkt unsichtbar -> ganze Kante raus
            }
            $edges[] = [
                'a'      => $a, 'a_name' => $name[$a], 'ai' => (string) $e['ai'],
                'b'      => $b, 'b_name' => $name[$b], 'bi' => (string) $e['bi'],
                'seen'   => (int) $e['seen'],
                'runs'   => (int) $e['runs'],
                'score'  => round((float) $e['score'], 4),
            ];
        }

        $_payload = [
            'available' => true,
            'edges'     => $edges,
            'runs'      => count($runs),
            'window'    => LSC::CONFIRM_WINDOW,
            'min_seen'  => LSC::CONFIRM_MIN_SEEN,
        ];
        NetworkTopologyDiag::record([
            'action'     => 'linkguessedges',
            'elapsed_ms' => round((microtime(true) - $_t0) * 1000, 1),
            'bytes'      => strlen($this->encodeJson($_payload)),
            'cache_hit'  => false,
            'counts'     => ['runs' => count($runs), 'confirmed' => count($confirmed), 'visible' => count($edges)],
        ]);
        $this->jsonResponse($_payload);
    }

    /**
     * Einen gespeicherten Lauf auspacken: "ntlg1:" + base64(gzip(json)), json =
     * {t, p:[[a,ai,b,bi,r],...]}. Jeder Schritt mit Guard — ein kaputter oder
     * fremder Wert liefert null, nie ein Teil-Parse. Rueckgabe ist die
     * confirm()-Kandidatenform [{a,ai,b,bi,score}, ...].
     *
     * @return array<array{a:string,ai:string,b:string,bi:string,score:float}>|null
     */
    private function decode(string $raw): ?array {
        if (strncmp($raw, self::LG_PREFIX, strlen(self::LG_PREFIX)) !== 0) {
            return null;
        }
        $gz = base64_decode(substr($raw, strlen(self::LG_PREFIX)), true);
        if ($gz === false || $gz === '') {
            return null;
        }
        $json = @gzdecode($gz);
        if ($json === false || $json === '') {
            return null;
        }
        $data = json_decode($json, true);
        if (!is_array($data) || !isset($data['p']) || !is_array($data['p'])) {
            return null;
        }
        $cands = [];
        foreach ($data['p'] as $row) {
            if (!is_array($row) || count($row) < 4) {
                continue;
            }
            $cands[] = [
                'a'     => (string) $row[0],
                'ai'    => (string) $row[1],
                'b'     => (string) $row[2],
                'bi'    => (string) $row[3],
                'score' => isset($row[4]) ? (float) $row[4] : 0.0,
            ];
        }
        return $cands;
    }
}
