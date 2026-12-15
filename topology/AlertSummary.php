<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * AlertSummary
 *
 * Reine, Zabbix-freie Aufbereitung der von alert.get gelieferten Alarm-Zeilen
 * fuer die „Wer wurde alarmiert?"-Zeile im Detail-Panel (ROADMAP „Alarm-
 * Empfaenger auf der Karte"). Die Action NetworkTopologyAlerts holt die Rohdaten
 * (alert.get + user.get + mediatype.get + die eventid->hostid-Zuordnung) und
 * reicht sie hier hinein — damit die Logik ohne DB/Session/HTTP getestet werden
 * kann (tests/AlertSummaryTest.php).
 *
 * Betriebsfrage dahinter: „der Switch ist rot — hat die Eskalation jemanden
 * erreicht, oder haengt sie?" Der wertvollste Fall ist der FEHLSCHLAG
 * (status=2). Live gemessen: von 138 offenen Problemen mit Alarmen
 * hatten 129 eine fehlgeschlagene Zustellung — darum traegt jede Host-
 * Zusammenfassung ein `notify_failed`-Flag fuer die KPI-Pille.
 *
 * DATENSCHUTZ (fix, nicht konfigurierbar):
 *  - Die rohe Empfaengeradresse (`sendto`) wird NIE hereingereicht und nie
 *    angezeigt. Gezeigt werden Anzeigename + Medium + Status.
 *  - Das `error`-Feld eines Fehlschlags kann die Adresse enthalten
 *    ("SIGNL4 to pat@kunde.de failed"); scrubError() maskiert Mail-Adressen
 *    und Telefon-/Nummernfolgen, bevor der Text das Haus verlaesst.
 */
final class AlertSummary {

    // alerts.status (Zabbix): 0 nicht gesendet, 1 gesendet, 2 fehlgeschlagen,
    // 3 neu/in Bearbeitung. Als stabile Enum-Strings nach aussen (das Frontend
    // uebersetzt sie via t()).
    public const ST_NOT_SENT = 'not_sent';
    public const ST_SENT     = 'sent';
    public const ST_FAILED   = 'failed';
    public const ST_NEW      = 'new';

    private const STATUS_MAP = [
        0 => self::ST_NOT_SENT,
        1 => self::ST_SENT,
        2 => self::ST_FAILED,
        3 => self::ST_NEW,
    ];

    // mediatype.type (Zabbix) -> Glyph-Schluessel. Signl4/„App" sind keine
    // Sonderfaelle: es sind Webhook-Medientypen (type 4) mit eigenem Namen.
    // Unbekannte/neue Typen fallen auf 'bell' zurueck.
    private const GLYPH_MAP = [
        0 => 'mail',     // Email
        1 => 'script',   // Script/Command
        2 => 'sms',      // SMS
        4 => 'webhook',  // Webhook (Signl4, App, …)
    ];

    // Ab dieser Severity (TRIGGER_SEVERITY_HIGH = 4; Disaster = 5) zaehlt ein
    // offenes Problem ohne Alarm als „niemand alarmiert". Darunter (Info/Warning/
    // Average) erzeugen die allermeisten Probleme bewusst keinen Alarm.
    public const SEV_HIGH = 4;

    // Karenz fuer no_contact: ein gerade erst aufgeschlagenes Problem hat seine
    // erste Eskalationsstufe evtl. noch nicht gefeuert (Stufen-Delay). Erst ab
    // diesem Alter ohne Alarm als „niemand alarmiert" werten, sonst Fehlalarm in
    // den ersten Minuten. 5 Minuten.
    public const NO_CONTACT_GRACE = 300;

    /**
     * @param array $alerts   alert.get-Zeilen: je {eventid, userid, mediatypeid,
     *                         status, clock, error}
     * @param array $open_events  eventid(string) -> {hostid:string, severity:int,
     *                            suppressed:bool, clock:int} — die offenen
     *                            Problem-Events der angefragten Hosts, mit
     *                            Severity + Startzeit fuer die „niemand
     *                            alarmiert"-Erkennung (inkl. Karenz).
     * @param array $user_names   userid(string) -> Anzeigename(string)
     * @param array $media        mediatypeid(string) -> {type:int, name:string}
     * @param int|null $now        Referenzzeit (Unix) fuer die Karenz; null = jetzt.
     *
     * @return array<string,array{notify_failed:bool,no_contact:bool,rows:array}>
     *         hostid -> Zusammenfassung. Ein Host taucht auf, wenn er Alarm-Zeilen
     *         hat ODER ein offenes High+-Problem ganz ohne Alarm (no_contact);
     *         sonst nicht (opportunistisch wie Link-Uptime).
     */
    public static function build(array $alerts, array $open_events, array $user_names,
            array $media, ?int $now = null): array {
        $now = $now ?? time();
        $by_host = [];
        // Welche (Host,Event)-Paare haben ueberhaupt einen Alarm erzeugt — fuer die
        // no_contact-Erkennung (ein High+-Event ganz OHNE Alarm = niemand alarmiert).
        $alerted = [];

        foreach ($alerts as $a) {
            $eventid = (string) ($a['eventid'] ?? '');
            $ev      = $open_events[$eventid] ?? null;
            if ($ev === null) {
                // Alarm zu einem Event, das nicht zu den angefragten Hosts
                // gehoert (oder ausserhalb der Sichtbarkeit) — ueberspringen.
                continue;
            }
            $hostid = (string) ($ev['hostid'] ?? '');
            if ($hostid === '') {
                continue;
            }

            $status_i = (int) ($a['status'] ?? -1);
            $status   = self::STATUS_MAP[$status_i] ?? self::ST_NEW;

            $mtid = (string) ($a['mediatypeid'] ?? '');
            $m    = $media[$mtid] ?? null;
            $type = $m !== null ? (int) ($m['type'] ?? -1) : -1;
            // Admin-vergebener Kanalname (z.B. „Signl4") — Konfiguration, keine
            // personenbezogene Adresse. Leer/geloeschter Medientyp -> null, das
            // Frontend zeigt dann ein generisches Label je Glyph.
            $name = $m !== null ? trim((string) ($m['name'] ?? '')) : '';

            $uid  = (string) ($a['userid'] ?? '');
            $user = isset($user_names[$uid]) ? trim((string) $user_names[$uid]) : '';

            $error = null;
            if ($status === self::ST_FAILED) {
                $raw = trim((string) ($a['error'] ?? ''));
                if ($raw !== '') {
                    $error = self::scrubError($raw);
                }
            }

            if (!isset($by_host[$hostid])) {
                $by_host[$hostid] = ['notify_failed' => false, 'no_contact' => false, 'rows' => []];
            }
            $alerted[$hostid][$eventid] = true;
            $by_host[$hostid]['rows'][] = [
                'user'   => $user !== '' ? $user : null,
                'medium' => $name !== '' ? $name : null,
                'glyph'  => self::GLYPH_MAP[$type] ?? 'bell',
                'status' => $status,
                'clock'  => (int) ($a['clock'] ?? 0),
                'error'  => $error,
            ];
        }

        // no_contact: ein offenes Problem ab Severity High, das NICHT unterdrueckt
        // (Wartung) ist und KEINEN einzigen Alarm erzeugt hat — niemand wurde
        // benachrichtigt. Nur High+: ~91% der offenen Probleme erzeugen bewusst
        // keinen Alarm (Info/Warning), ein pauschales „kein Alarm" waere Laerm.
        $no_contact = [];
        foreach ($open_events as $eid => $ev) {
            if ((int) ($ev['severity'] ?? 0) < self::SEV_HIGH) {
                continue;
            }
            if (!empty($ev['suppressed'])) {
                continue;   // Wartung: Stille ist gewollt.
            }
            // Karenz: zu frisch -> erste Eskalationsstufe evtl. noch nicht gefeuert.
            // clock==0 (unbekannt) NICHT ueberspringen: lieber flaggen als
            // verstecken, wenn wir das Alter nicht kennen.
            $clock = (int) ($ev['clock'] ?? 0);
            if ($clock > 0 && ($now - $clock) < self::NO_CONTACT_GRACE) {
                continue;
            }
            $hostid = (string) ($ev['hostid'] ?? '');
            if ($hostid === '') {
                continue;
            }
            if (!isset($alerted[$hostid][(string) $eid])) {
                $no_contact[$hostid] = true;
            }
        }
        // Hosts, die NUR wegen no_contact auftauchen (gar keine Alarm-Zeile), anlegen.
        foreach (array_keys($no_contact) as $hostid) {
            if (!isset($by_host[$hostid])) {
                $by_host[$hostid] = ['notify_failed' => false, 'no_contact' => false, 'rows' => []];
            }
        }

        // Zeilen je Host chronologisch (aelteste zuerst = Eskalationsreihenfolge).
        // Live gemessen: je Event meist 1 Zeile, selten bis 3 — eine kurze Liste
        // reicht, keine Timeline-Gruppierung noetig.
        //
        // notify_failed = eine Zustellung schlug fehl UND KEINE war erfolgreich.
        // Nicht „irgendeine fehlgeschlagen": schlaegt Stufe 1 fehl und erreicht
        // Stufe 2 einen anderen Empfaenger, IST jemand erreicht — dann schweigt
        // die Pille (die Zeilen zeigen den Fehlschlag weiterhin). Das „UND failed"
        // trennt den echten Ausfall von einer blossen Warteschlange (alles
        // not_sent/new -> noch kein Fehler, keine Pille).
        foreach ($by_host as $hostid => &$h) {
            usort($h['rows'], static fn($x, $y) => $x['clock'] <=> $y['clock']);
            $any_failed = false;
            $any_sent   = false;
            foreach ($h['rows'] as $r) {
                if ($r['status'] === self::ST_FAILED) {
                    $any_failed = true;
                }
                elseif ($r['status'] === self::ST_SENT) {
                    $any_sent = true;
                }
            }
            $h['notify_failed'] = $any_failed && !$any_sent;
            $h['no_contact']    = isset($no_contact[$hostid]);
        }
        unset($h);

        return $by_host;
    }

    /**
     * Maskiert personenbezogene Teile eines Fehlertexts: Mail-Adressen und
     * Telefon-/Nummernfolgen. Bewusst grosszuegig (lieber zu viel maskiert als
     * eine Adresse geleakt) — der diagnostische Rest ("TLS handshake failed",
     * "connection refused") bleibt lesbar.
     */
    public static function scrubError(string $text): string {
        // Mail-Adressen zuerst (sonst frisst die Nummern-Regel Teile davon).
        $text = preg_replace('/[\w.+-]+@[\w-]+\.[\w.-]+/u', '[address]', $text) ?? $text;
        // Telefon-/Account-Nummern: +?, dann eine laengere Ziffern-/Trenner-Folge.
        $text = preg_replace('/\+?\d[\d\s().\/-]{6,}\d/u', '[number]', $text) ?? $text;

        return $text;
    }
}
