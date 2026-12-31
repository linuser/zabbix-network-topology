<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Actions;

use API;
use Modules\NetworkTopology\Topology\LinkStateCorrelation as LSC;

/**
 * NetworkTopologyLinkGuess — MESS-Action fuer die Link-state-Correlation.
 *
 * Laesst LinkStateCorrelation ueber die echte Interface-History der gewaehlten
 * Hostgruppen laufen und liefert eine VERTEILUNG (wie viele Port-Paare bestehen
 * bei welcher Schwelle) plus die bestbewerteten Kandidaten mit Hostnamen.
 *
 * Das ist das "erst messen" der ROADMAP: BEVOR eine Schwelle als Default
 * festgezurrt oder eine Vorschlags-Kante gezeichnet wird, soll man an echten
 * Flap-/Traffic-Daten sehen, wie sauber die Byte-Erhaltung die echten Kabel von
 * Zufallspaaren trennt. Deshalb zeichnet diese Action NICHTS auf die Karte und
 * schliesst bekannte Kanten NICHT aus — man will ja sehen, ob die hohen Scores
 * genau die bekannten Uplinks treffen (True Positives) und was daneben auftaucht.
 *
 * Request (GET/POST):
 *   groupids[] = ...            Pflicht
 *   window     = Sekunden       (Default 10800 = 3 h; der History-Rueckblick)
 *   bucket     = Sekunden       (Default 120; Rasterweite)
 *   max_ports  = int            (Default 150; deckelt N gegen N^2)
 *   min_r, vol_tol, min_bps, require  — Schwellen-Overrides (sonst DEFAULTS)
 *
 * Response JSON:
 *   { window, bucket, ports_evaluated, pairs_scored, truncated,
 *     distribution: { "0.70":n, "0.80":n, "0.90":n, "0.95":n },
 *     top: [ { a, a_name, ai, b, b_name, bi, score, basis,
 *              r_cross, vol_a_out, vol_b_in, flap_coincident } ] }
 */
class NetworkTopologyLinkGuess extends NetworkTopologyController {

    private const WINDOW_DEF = 10800;
    private const WINDOW_MAX = 604800;   // 7 Tage
    private const BUCKET_DEF  = 120;
    private const BUCKET_MIN  = 60;
    private const BUCKET_MAX  = 3600;
    private const BUCKETS_CAP = 1440;
    private const PORTS_DEF   = 150;
    private const PORTS_CAP   = 500;
    private const HIST_CAP    = 500000;

    protected function init(): void {
        $this->disableCsrfValidation();
    }

    protected function checkInput(): bool {
        if (!$this->requireAjax()) return false;
        $ret = $this->validateInput([
            'groupids'  => 'array_id',
            'window'    => 'int32',
            'bucket'    => 'int32',
            'max_ports' => 'int32',
            'min_r'     => 'string',
            'vol_tol'   => 'string',
            'min_bps'   => 'string',
            'require'   => 'string',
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
        $_t0 = microtime(true);
        // Teuer (History ueber viele Items), aber vom Betreiber von Hand mit
        // verschiedenen Schwellen gefahren: moderat drosseln, nicht knebeln.
        if (!$this->throttle('linkguess', 10, 60)) return;

        $groupids = $this->getInput('groupids', []);
        if (!$groupids) {
            $this->jsonResponse(['error' => 'groupids required']);
            return;
        }
        $window   = $this->clampInt((int) $this->getInput('window', self::WINDOW_DEF), self::BUCKET_MIN, self::WINDOW_MAX);
        $bucket   = $this->clampInt((int) $this->getInput('bucket', self::BUCKET_DEF), self::BUCKET_MIN, self::BUCKET_MAX);
        $maxPorts = $this->clampInt((int) $this->getInput('max_ports', self::PORTS_DEF), 2, self::PORTS_CAP);
        $buckets  = (int) floor($window / $bucket);
        if ($buckets < 2) $buckets = 2;
        if ($buckets > self::BUCKETS_CAP) {
            $buckets = self::BUCKETS_CAP;
            $window  = $buckets * $bucket;
        }

        $opts = LSC::DEFAULTS;
        $opts['min_samples'] = max(3, (int) floor($buckets / 6));  // ~1/6 der Buckets
        foreach (['min_r' => 'min_r', 'vol_tol' => 'vol_tol', 'min_bps' => 'min_bps'] as $in => $k) {
            $v = (string) $this->getInput($in, '');
            if ($v !== '' && is_numeric($v)) $opts[$k] = (float) $v;
        }
        $req = (string) $this->getInput('require', '');
        if ($req === 'any' || $req === 'traffic') $opts['require'] = $req;
        $opts['max_suggest'] = 0;   // alle, fuer die Verteilung

        $now      = time();
        $timeFrom = $now - $window;

        // ── Hosts der Gruppen ────────────────────────────────────────────────
        $hosts = API::Host()->get([
            'output'       => ['hostid', 'name'],
            'groupids'     => $groupids,
            'monitored_hosts' => true,
            'preservekeys' => true,
        ]);
        if (!is_array($hosts) || !$hosts) {
            $this->jsonResponse(['error' => 'no hosts in scope']);
            return;
        }
        $hostName = [];
        foreach ($hosts as $hid => $h) {
            $hostName[(string) $hid] = (string) ($h['name'] ?? $hid);
        }

        // ── Items: Traffic in/out + ifOperStatus, je Interface ───────────────
        $items = API::Item()->get([
            'output'      => ['itemid', 'hostid', 'key_', 'value_type'],
            'hostids'     => array_keys($hosts),
            'search'      => ['key_' => [
                'net.if.in', 'net.if.out', 'ifInOctets', 'ifOutOctets',
                'ifHCInOctets', 'ifHCOutOctets', 'ifOperStatus', 'net.if.status',
            ]],
            'searchByAny' => true,
            'monitored'   => true,
            'preservekeys' => true,
        ]);
        if (!is_array($items)) $items = [];

        // Port-Register: "hostid|ifindex" -> ['hid','ifx','in'=>itemid,'inC'=>bool,
        //   'inF'=>factor,'out'=>...,'oper'=>itemid]
        $ports = [];
        $trafFloat = []; $trafUint = []; $operIds = [];
        foreach ($items as $itemid => $it) {
            // preservekeys macht numerische itemids zu int-Array-Schluesseln;
            // ueberall als string fuehren (so wie API::History sie zurueckgibt).
            $itemid = (string) $itemid;
            $hid = (string) $it['hostid'];
            $key = (string) $it['key_'];
            // Fehler-/Verwurf-Zaehler sind kein Traffic (wie Spark/CapacityForecast).
            if (preg_match('/[,.](?:errors|dropped|discards)\b/i', $key)) {
                continue;
            }
            $ifx = self::ifIndexFromKey($key);
            if ($ifx === '') continue;                 // ohne ifIndex nicht zuordenbar
            $pk  = $hid . '|' . $ifx;
            if (!isset($ports[$pk])) {
                $ports[$pk] = ['hid' => $hid, 'ifx' => $ifx,
                    'in' => null, 'inC' => false, 'inF' => 1,
                    'out' => null, 'outC' => false, 'outF' => 1, 'oper' => null];
            }
            $vt = (int) $it['value_type'];
            $isNetIf = strpos($key, 'net.if') === 0;    // schon bit/s -> keine Counter
            if (strpos($key, 'ifOperStatus') !== false || strpos($key, 'net.if.status') !== false) {
                if ($ports[$pk]['oper'] === null) $ports[$pk]['oper'] = $itemid;
                $operIds[$itemid] = $vt;
            } elseif (self::isInKey($key)) {
                if ($ports[$pk]['in'] === null) {
                    $ports[$pk]['in']  = $itemid;
                    $ports[$pk]['inC'] = !$isNetIf;         // rohe Oktette = Counter
                    $ports[$pk]['inF'] = $isNetIf ? 1 : 8;  // Bytes->Bits
                    self::bucketItem($itemid, $vt, $trafFloat, $trafUint);
                }
            } elseif (self::isOutKey($key)) {
                if ($ports[$pk]['out'] === null) {
                    $ports[$pk]['out']  = $itemid;
                    $ports[$pk]['outC'] = !$isNetIf;
                    $ports[$pk]['outF'] = $isNetIf ? 1 : 8;
                    self::bucketItem($itemid, $vt, $trafFloat, $trafUint);
                }
            }
        }

        // Nur Ports mit mindestens einer Traffic-Richtung behalten.
        $ports = array_filter($ports, static function ($p) {
            return $p['in'] !== null || $p['out'] !== null;
        });
        $truncated = false;
        if (count($ports) > $maxPorts) {
            $ports = array_slice($ports, 0, $maxPorts, true);
            $truncated = true;
        }
        if (count($ports) < 2) {
            $this->jsonResponse(['error' => 'too few ports with traffic in scope',
                'ports_evaluated' => count($ports)]);
            return;
        }

        // ── History holen (nur die Items der behaltenen Ports) ───────────────
        $need = [];
        foreach ($ports as $p) {
            foreach (['in', 'out', 'oper'] as $r) {
                if ($p[$r] !== null) $need[$p[$r]] = true;
            }
        }
        // Die itemids sind die SCHLUESSEL von $trafFloat/$trafUint/$operIds
        // (Wert ist nur true bzw. value_type) — array_keys, nicht array_values.
        $fIds = array_keys(array_intersect_key($trafFloat, $need));
        $uIds = array_keys(array_intersect_key($trafUint,  $need));
        $oIds = array_keys(array_intersect_key($operIds, $need));

        $hist = [];   // itemid -> [{clock,value}]
        $this->pullHistory($fIds, ITEM_VALUE_TYPE_FLOAT,  $timeFrom, $now, $buckets, $hist);
        $this->pullHistory($uIds, ITEM_VALUE_TYPE_UINT64, $timeFrom, $now, $buckets, $hist);
        // Oper kann UINT64 oder FLOAT sein — beide versuchen.
        $this->pullHistory($oIds, ITEM_VALUE_TYPE_UINT64, $timeFrom, $now, $buckets, $hist);
        $this->pullHistory($oIds, ITEM_VALUE_TYPE_FLOAT,  $timeFrom, $now, $buckets, $hist);

        // ── Reihen bauen ─────────────────────────────────────────────────────
        $portSeries = [];
        foreach ($ports as $p) {
            $in  = $p['in']  !== null ? LSC::rateSeries($hist[$p['in']]  ?? [], $timeFrom, $bucket, $buckets, $p['inC'],  $p['inF'])  : array_fill(0, $buckets, null);
            $out = $p['out'] !== null ? LSC::rateSeries($hist[$p['out']] ?? [], $timeFrom, $bucket, $buckets, $p['outC'], $p['outF']) : array_fill(0, $buckets, null);
            $op  = $p['oper'] !== null ? LSC::stateSeries($hist[$p['oper']] ?? [], $timeFrom, $bucket, $buckets) : [];
            $portSeries[] = ['hostid' => $p['hid'], 'ifindex' => $p['ifx'],
                'in' => $in, 'out' => $out, 'oper' => $op];
        }

        // ── Diagnose: warum (nicht) Paare? Wie viele Ports tragen genug Punkte? ──
        // Ein Paar braucht in BEIDEN gekreuzten Richtungen min_samples
        // ueberlappende Nicht-null-Buckets. Ohne diese Zahlen sieht man bei
        // "0 Paare" nicht, ob die Heuristik streng war oder die Daten duenn sind.
        $minS   = (int) $opts['min_samples'];
        $cntNN  = static function (array $s): int {
            $n = 0; foreach ($s as $v) { if ($v !== null) $n++; } return $n;
        };
        $inGe = 0; $outGe = 0; $bothGe = 0; $maxIn = 0; $maxOut = 0;
        foreach ($portSeries as $ps) {
            $ni = $cntNN($ps['in']); $no = $cntNN($ps['out']);
            if ($ni > $maxIn)  $maxIn  = $ni;
            if ($no > $maxOut) $maxOut = $no;
            if ($ni >= $minS) $inGe++;
            if ($no >= $minS) $outGe++;
            if ($ni >= $minS && $no >= $minS) $bothGe++;
        }

        // ── Bewerten ─────────────────────────────────────────────────────────
        $scored = LSC::rank($portSeries, [], $opts);

        $dist = ['0.70' => 0, '0.80' => 0, '0.90' => 0, '0.95' => 0];
        foreach ($scored as $s) {
            foreach (['0.95' => 0.95, '0.90' => 0.90, '0.80' => 0.80, '0.70' => 0.70] as $lbl => $thr) {
                if ($s['score'] >= $thr) $dist[$lbl]++;
            }
        }

        $top = [];
        foreach (array_slice($scored, 0, 50) as $s) {
            $top[] = [
                'a' => $s['a'], 'a_name' => $hostName[$s['a']] ?? $s['a'], 'ai' => $s['ai'],
                'b' => $s['b'], 'b_name' => $hostName[$s['b']] ?? $s['b'], 'bi' => $s['bi'],
                'score' => round($s['score'], 4),
                'basis' => $s['basis'],
                'r_cross'   => isset($s['traffic']['r_cross']) ? round((float) $s['traffic']['r_cross'], 4) : null,
                'vol_a_out' => isset($s['traffic']['vol_a_out']) ? round((float) $s['traffic']['vol_a_out']) : null,
                'vol_b_in'  => isset($s['traffic']['vol_b_in'])  ? round((float) $s['traffic']['vol_b_in'])  : null,
                'flap_coincident' => $s['flap']['coincident'] ?? null,
            ];
        }

        $payload = $this->encodeJson([
            'window'          => $window,
            'bucket'          => $bucket,
            'ports_evaluated' => count($portSeries),
            'pairs_scored'    => count($scored),
            'truncated'       => $truncated,
            'distribution'    => $dist,
            'diag'            => [
                'min_samples'       => $minS,
                'ports_in_ge_min'   => $inGe,
                'ports_out_ge_min'  => $outGe,
                'ports_both_ge_min' => $bothGe,
                'max_in_samples'    => $maxIn,
                'max_out_samples'   => $maxOut,
            ],
            'top'             => $top,
        ]);
        NetworkTopologyDiag::record([
            'action'     => 'linkguess',
            'elapsed_ms' => round((microtime(true) - $_t0) * 1000, 1),
            'bytes'      => strlen($payload),
            'cache_hit'  => false,
            'counts'     => ['ports' => count($portSeries), 'pairs' => count($scored)],
        ]);
        $this->jsonResponseRaw($payload);
    }

    private function clampInt(int $v, int $lo, int $hi): int {
        return $v < $lo ? $lo : ($v > $hi ? $hi : $v);
    }

    private static function bucketItem(string $itemid, int $vt, array &$fl, array &$ui): void {
        if ($vt === ITEM_VALUE_TYPE_UINT64) { $ui[$itemid] = true; }
        else { $fl[$itemid] = true; }   // FLOAT (oder Fallback)
    }

    private static function isInKey(string $k): bool {
        return strpos($k, 'net.if.in') === 0 || strpos($k, 'ifInOctets') !== false || strpos($k, 'ifHCInOctets') !== false;
    }

    private static function isOutKey(string $k): bool {
        return strpos($k, 'net.if.out') === 0 || strpos($k, 'ifOutOctets') !== false || strpos($k, 'ifHCOutOctets') !== false;
    }

    /** Wie Spark: letzte Zahl eines Interface-Keys ist der ifIndex. */
    private static function ifIndexFromKey(string $key): string {
        return preg_match('/[.\[](\d+)\]?$/', $key, $m) === 1 ? $m[1] : '';
    }

    /**
     * History eines Werttyps holen und in $hist einsortieren. DESC + grosszuegiges
     * Limit (wie Spark: ASC + gemeinsames Limit frisst sonst einzelne Items auf).
     */
    private function pullHistory(array $itemids, int $vtype, int $from, int $to, int $buckets, array &$hist): void {
        if (!$itemids) return;
        $limit = min(self::HIST_CAP, max($buckets, count($itemids) * $buckets * 2));
        $rows = API::History()->get([
            'output'    => ['itemid', 'clock', 'value'],
            'itemids'   => $itemids,
            'history'   => $vtype,
            'time_from' => $from,
            'time_till' => $to,
            'sortfield' => 'clock',
            'sortorder' => 'DESC',
            'limit'     => $limit,
        ]);
        if (!is_array($rows)) return;
        foreach ($rows as $r) {
            $hist[$r['itemid']][] = ['clock' => (int) $r['clock'], 'value' => (float) $r['value']];
        }
    }
}
