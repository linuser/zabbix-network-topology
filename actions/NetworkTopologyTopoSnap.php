<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Actions;

use API;
use Modules\NetworkTopology\Topology\TopoDiff;

/**
 * NetworkTopologyTopoSnap — Zeitreise durch die Topologie-Historie.
 *
 * WAS DAS BEANTWORTET
 * -------------------
 * "Wie sah das Netz gestern um 14:00 aus — und was hat sich seither geaendert?"
 * Der Live-Diff in NetworkTopologyData ist fluechtig (7-Tage-APCu-Baseline, beim
 * php-fpm-Neustart weg). Diese Action liest PERSISTIERTE Voll-Snapshots zurueck,
 * die der Sender (topo-change-sender.sh, &snapshot=1) gzip+base64-kodiert an das
 * Trapper-Item nt.topo.snapshot pusht — also aus Zabbix-History, mit der vom
 * Betreiber gewaehlten Aufbewahrung. Opt-in: ohne das Item (und den Cron) liefert
 * die Action schlicht available=false, und der Zeitregler zeigt keine Topo-Ebene.
 *
 * WARUM NICHT ALLE SNAPSHOTS DEKODIEREN
 * -------------------------------------
 * Fuer die Marker auf der Leiste reicht der clock-Wert — der steht in der History
 * ohne dass man den gzip-Blob auspacken muss. Ausgepackt werden nur ZWEI: der
 * Stand am Cursor T (naechstgelegener Snapshot <= T) und der juengste. Mehr
 * braucht der Diff nicht, und ein Scrub ueber die Leiste kostet so zwei gunzip,
 * nicht dreihundert.
 *
 * DATENSCHUTZ (Review #11)
 * ------------------------
 * Ein Snapshot traegt Host-LABELS. Der Sender laeuft als Monitoring-User und
 * sieht womoeglich mehr Hosts als der, der jetzt die Zeitreise macht. Deshalb
 * wird jeder zurueckgelesene Stand gegen die fuer DIESEN User sichtbaren Hosts
 * gefiltert (TopoDiff::filterByVisible) — bevor irgendein Label die Antwort
 * erreicht. Sichtbar = Hosts der ausgewaehlten, fuer den User lesbaren Gruppen
 * (host.get/hostgroup.get setzen die Leserechte durch), genau wie beim Rest der
 * Karte. Ghost-/Internet-Endpunkte (nicht-numerisch) bleiben — sie tragen keinen
 * aus Zabbix stammenden Namen.
 *
 * Request (GET/POST):
 *   groupids[] = 1,2,...   (mind. 1, wie beim History-Slider)
 *   at         = 1710000000  (Ziel-Zeitpunkt der Zeitreise)
 *   from       = 1709990000  (optional, Fensteranfang fuer die Marker)
 *   to         = 1710086400  (optional, Fensterende; Standard: jetzt)
 *
 * Response JSON:
 *   {
 *     "available": true,
 *     "at":        1710000000,   // angefragter Zeitpunkt
 *     "at_ts":     1709998800,   // tatsaechlich verwendeter Snapshot
 *     "latest_ts": 1710085000,   // juengster Snapshot ("jetzt")
 *     "snap_ts":   [ ... ],      // alle Snapshot-Zeiten im Fenster (Marker)
 *     "diff": { "added": [...], "removed": [...], "moved": [...] },
 *     "truncated": false         // war ein verwendeter Snapshot gedeckelt?
 *   }
 */
class NetworkTopologyTopoSnap extends NetworkTopologyController {

    // Marke am Anfang jedes gespeicherten Werts. Versioniert, damit ein Leser
    // ein Format, das er nicht kennt, erkennt und auslaesst statt zu raten.
    private const SNAP_PREFIX = 'ntsnap1:';

    // Wie viele History-Zeilen das Fenster hoechstens liefert. Marker brauchen
    // nur den clock-Wert, der Deckel bremst also nur die Abfrage, nicht die
    // Dekodierung (die trifft eh nur zwei Werte).
    private const MAX_SNAP_ROWS = 2000;

    // Fenster-Obergrenze wie beim Severity-Slider — dieselbe Leiste.
    private const MAX_RANGE_SECONDS = 31 * 86400 + 3600;

    // Standardfenster, wenn der Aufrufer kein 'from' nennt: einen Tag vor dem
    // Zielzeitpunkt, damit ein Snapshot <= T ueberhaupt im Fenster liegt.
    private const DEFAULT_WINDOW = 86400;

    protected function init(): void {
        $this->disableCsrfValidation();
    }

    protected function checkInput(): bool {
        if (!$this->requireAjax()) return false;
        $ret = $this->validateInput([
            'groupids' => 'array_id',
            'at'       => 'int32',
            'from'     => 'int32',
            'to'       => 'int32',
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
        if (!$this->throttle('toposnap')) return;
        $_t0 = microtime(true);

        $groupids = $this->getInput('groupids', []);
        $at       = (int) $this->getInput('at', 0);
        if ($at <= 0 || empty($groupids)) {
            $this->jsonResponse(['error' => 'Invalid input']);
            return;
        }

        $now  = time();
        $to   = (int) $this->getInput('to', 0);
        if ($to <= 0 || $to > $now) {
            $to = $now;
        }
        $from = (int) $this->getInput('from', 0);
        if ($from <= 0) {
            $from = $at - self::DEFAULT_WINDOW;
        }
        // Immer bis mindestens kurz hinter T lesen, damit der Stand AM Cursor
        // gefunden wird, auch wenn der Aufrufer ein zu enges Fenster schickt.
        if ($to < $at) {
            $to = min($now, $at + self::DEFAULT_WINDOW);
        }
        if ($from >= $to) {
            $from = $to - self::DEFAULT_WINDOW;
        }
        if (($to - $from) > self::MAX_RANGE_SECONDS) {
            $from = $to - self::MAX_RANGE_SECONDS;
        }

        // Sichtbare Hosts = Hosts der ausgewaehlten, fuer den User lesbaren
        // Gruppen. host.get/hostgroup.get setzen die Leserechte durch; das ist
        // zugleich der Datenschutzfilter und die Scope-Begrenzung (nur was auf
        // der Karte liegt). Leer -> keine Zeitreise moeglich.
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
            'output'       => ['hostid'],
            'groupids'     => $allowed_ids,
            'preservekeys' => true,
        ]);
        $visible = [];
        foreach (array_keys($hosts) as $hid) {
            $visible[(string) $hid] = true;
        }

        // Das Snapshot-Item finden. Es ist ein Trapper-Item auf dem Monitoring-
        // Host des Senders — nicht notwendig in den gewaehlten Gruppen. Item.get
        // ehrt die Leserechte; mehrere Instanzen koennen dasselbe Item fuehren.
        $items = API::Item()->get([
            'output'       => ['itemid', 'value_type'],
            'search'       => ['key_' => 'nt.topo.snapshot'],
            'preservekeys' => true,
        ]);
        $textids = [];
        foreach ($items as $iid => $it) {
            // Nur Text-Items (value_type 4) — das Format ist Text. Ein
            // gleichnamiges Item anderen Typs waere nicht unser Snapshot.
            if ((int) ($it['value_type'] ?? -1) === ITEM_VALUE_TYPE_TEXT) {
                $textids[] = (string) $iid;
            }
        }
        if (!$textids) {
            $this->jsonResponse(['available' => false, 'reason' => 'no_item']);
            return;
        }

        // History lesen — nur clock+value, DESC (die juengsten zuerst), gedeckelt.
        $rows = API::History()->get([
            'output'    => ['itemid', 'clock', 'value'],
            'itemids'   => $textids,
            'history'   => ITEM_VALUE_TYPE_TEXT,
            'time_from' => $from,
            'time_till' => $to,
            'sortfield' => 'clock',
            'sortorder' => 'DESC',
            'limit'     => self::MAX_SNAP_ROWS,
        ]);
        if (!is_array($rows) || !$rows) {
            $this->jsonResponse(['available' => false, 'reason' => 'no_history',
                                 'snap_ts' => [], 'at' => $at]);
            return;
        }

        // Mehrere Instanzen? Eine kohaerente Zeitachse nehmen — die des Items mit
        // dem juengsten Wert. Sonst mischten sich zwei Sender-Zeitreihen.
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

        // Zeilen dieses Items, nach clock. snap_ts (Marker) braucht nur clock —
        // kein gunzip. Den Rohwert je clock fuer das spaetere Auspacken merken.
        $by_clock = [];
        foreach ($rows as $r) {
            if ((string) $r['itemid'] !== $use_item) {
                continue;
            }
            $by_clock[(int) $r['clock']] = (string) $r['value'];
        }
        ksort($by_clock);
        $clocks = array_keys($by_clock);
        if (!$clocks) {
            $this->jsonResponse(['available' => false, 'reason' => 'no_history',
                                 'snap_ts' => [], 'at' => $at]);
            return;
        }

        // Stand AM Cursor: der juengste Snapshot mit clock <= at.
        $t_clock = null;
        foreach ($clocks as $c) {
            if ($c <= $at) {
                $t_clock = $c;
            } else {
                break;
            }
        }
        $baseline_incomplete = false;
        if ($t_clock === null) {
            // Keiner der geholten Snapshots liegt <= at. Das kann daran liegen,
            // dass die DESC-Abfrage bei MAX_SNAP_ROWS gedeckelt wurde und die
            // aelteren Snapshots des Fensters abgeschnitten hat (bei dichter
            // Kadenz schon ab ~7 Tagen). Darum den juengsten Wert <= at GEZIELT
            // nachladen — sonst zeigte der Rueckfall auf den aeltesten GEHOLTEN
            // Snapshot (der > at ist) am linken Fensterrand still einen zu neuen
            // Stand ("nie still", CLAUDE.md).
            $pre = API::History()->get([
                'itemids'   => [$use_item],
                'history'   => ITEM_VALUE_TYPE_TEXT,
                'time_from' => $from,
                'time_till' => $at,
                'sortfield' => 'clock',
                'sortorder' => 'DESC',
                'limit'     => 1,
            ]);
            if (is_array($pre) && $pre) {
                $t_clock = (int) $pre[0]['clock'];
                // Fuer das spaetere Auspacken verfuegbar machen.
                $by_clock[$t_clock] = (string) $pre[0]['value'];
            } else {
                // Wirklich kein Snapshot <= at im Fenster: aeltesten nehmen, aber
                // flaggen — die Baseline ist dann juenger als der Cursor.
                $t_clock = $clocks[0];
                $baseline_incomplete = true;
            }
        }
        $latest_clock = $clocks[count($clocks) - 1];

        // NUR diese zwei auspacken.
        $snapT      = $this->decode($by_clock[$t_clock] ?? '');
        $snapLatest = $this->decode($by_clock[$latest_clock] ?? '');
        if ($snapT === null || $snapLatest === null) {
            $this->jsonResponse(['available' => false, 'reason' => 'decode_error',
                                 'snap_ts' => $clocks, 'at' => $at]);
            return;
        }

        $truncated = !empty($snapT['truncated']) || !empty($snapLatest['truncated']);

        // Kompaktform -> snapshot()-Form -> Datenschutzfilter. compare() liefert
        // dann added (seit T dazugekommen), removed (seit T weg) und moved.
        $mapT      = TopoDiff::filterByVisible(TopoDiff::expand($snapT), $visible);
        $mapLatest = TopoDiff::filterByVisible(TopoDiff::expand($snapLatest), $visible);
        $diff      = TopoDiff::compare($mapT, $mapLatest);

        $_payload = [
            'available' => true,
            'at'        => $at,
            'at_ts'     => $t_clock,
            'latest_ts' => $latest_clock,
            'snap_ts'   => $clocks,
            'diff'      => $diff,
            'truncated' => $truncated,
            // true = kein Snapshot <= at vorhanden, Baseline ist juenger als der
            // Cursor (der Diff bezieht sich dann auf einen zu neuen Stand).
            'baseline_incomplete' => $baseline_incomplete,
        ];
        NetworkTopologyDiag::record([
            'action'     => 'toposnap',
            'elapsed_ms' => round((microtime(true) - $_t0) * 1000, 1),
            'bytes'      => strlen($this->encodeJson($_payload)),
            'cache_hit'  => false,
            'counts'     => [
                'snapshots' => count($clocks),
                'added'     => count($diff['added']),
                'removed'   => count($diff['removed']),
                'moved'     => count($diff['moved']),
            ],
        ]);
        $this->jsonResponse($_payload);
    }

    /**
     * Einen gespeicherten Wert auspacken: "ntsnap1:" + base64(gzip(json)).
     * Jeder Schritt mit Guard — ein kaputter oder fremder Wert liefert null,
     * nie eine Warnung oder einen Teil-Parse.
     *
     * @return array|null  die Kompaktform {h, e, t, truncated} oder null
     */
    private function decode(string $raw): ?array {
        if (strncmp($raw, self::SNAP_PREFIX, strlen(self::SNAP_PREFIX)) !== 0) {
            return null;
        }
        $b64 = substr($raw, strlen(self::SNAP_PREFIX));
        $gz  = base64_decode($b64, true);
        if ($gz === false || $gz === '') {
            return null;
        }
        // @ unterdrueckt die Warnung bei einem Nicht-gzip-Wert; der false-Check
        // faengt den Fehler ab.
        $json = @gzdecode($gz);
        if ($json === false || $json === '') {
            return null;
        }
        $data = json_decode($json, true);
        if (!is_array($data) || !isset($data['e']) || !is_array($data['e'])) {
            return null;
        }
        return $data;
    }
}
