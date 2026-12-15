<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Actions;

use API;
use Modules\NetworkTopology\Topology\AlertSummary;

/**
 * NetworkTopologyAlerts
 *
 * „Wer wurde alarmiert, und hat es geklappt?" — fuer die angefragten Hosts die
 * Alarme ihrer aktuell OFFENEN Probleme (ROADMAP „Alarm-Empfaenger auf der
 * Karte"). Opportunistisch nachgeladen ins Detail-Panel, wie Link-Uptime: ist
 * fuer einen Host keine Benachrichtigung konfiguriert/gelaufen, kommt er im
 * Ergebnis gar nicht vor.
 *
 * Read-only, XHR-only, rechte-gated. Die eigentliche Aufbereitung (Gruppierung,
 * notify_failed, Glyph, Error-Scrubbing) liegt in der testbaren, Zabbix-freien
 * Topology\AlertSummary — hier nur das Daten-Holen gegen die Zabbix-API.
 *
 * Datenfluss: problem.get (offene Probleme der Hosts) -> deren eventids ->
 * event.get selectHosts (eventid->hostid; selectHosts ist auf event.get gueltig,
 * auf problem.get nicht) -> alert.get (eventids) -> user.get + mediatype.get ->
 * AlertSummary::build.
 *
 * DATENSCHUTZ: `sendto` wird nie abgefragt und nie ausgegeben; das `error`-Feld
 * wird in AlertSummary gescrubbt (Mail/Nummern maskiert). alert.get ist zudem
 * API-rechte-gated — ein User sieht nur Alarme, die er sehen darf.
 */
class NetworkTopologyAlerts extends NetworkTopologyController {

    private const MAX_HOSTS  = 64;
    private const MAX_EVENTS = 2000;
    private const MAX_ALERTS = 2000;

    protected function init(): void {
        $this->disableCsrfValidation();
    }

    protected function checkInput(): bool {
        if (!$this->requireAjax()) {
            return false;
        }
        $ret = $this->validateInput([
            'hostids' => 'array_id',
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
        if (!$this->throttle('alerts')) {
            return;
        }

        $requested = $this->getInput('hostids', []);
        if (empty($requested)) {
            $this->jsonResponse(['hosts' => new \stdClass()]);
            return;
        }
        $requested_n = count($requested);
        $hostids_in  = array_slice(array_values($requested), 0, self::MAX_HOSTS);

        // Rechte schneiden: nur sichtbare Hosts (alle folgenden API-Aufrufe sind
        // ebenfalls rechte-gated, das hier ist die erste Linie).
        $visible = API::Host()->get([
            'output'       => ['hostid'],
            'hostids'      => $hostids_in,
            'preservekeys' => true,
        ]);
        $allowed = array_keys($visible);
        if (empty($allowed)) {
            $this->jsonResponse(['hosts' => new \stdClass()]);
            return;
        }

        // Aktuell offene Probleme dieser Hosts, mit Severity + Unterdrueckung
        // (fuer die „niemand alarmiert"-Erkennung). problem.get traegt keinen Host
        // mit (selectHosts dort nicht gueltig) — die Zuordnung kommt gleich ueber
        // event.get.
        $problems = API::Problem()->get([
            'output'  => ['eventid', 'severity', 'suppressed', 'clock'],
            'hostids' => $allowed,
            'recent'  => false,
        ]);
        $problems = array_slice($problems, 0, self::MAX_EVENTS);
        if (empty($problems)) {
            $this->jsonResponse(['hosts' => new \stdClass()]);
            return;
        }
        $prob_meta = [];
        $eventids  = [];
        foreach ($problems as $p) {
            $eid = (string) ($p['eventid'] ?? '');
            if ($eid === '') {
                continue;
            }
            $prob_meta[$eid] = [
                'severity'   => (int) ($p['severity'] ?? 0),
                'suppressed' => !empty($p['suppressed']),
                'clock'      => (int) ($p['clock'] ?? 0),
            ];
            $eventids[] = $eid;
        }

        // eventid -> {hostid, severity, suppressed} (nur auf die angefragten/
        // sichtbaren Hosts). Ein Trigger kann mehrere Hosts umfassen; der erste
        // erlaubte reicht fuer die Panel-Zeile.
        $allowed_set = array_flip($allowed);
        $events = API::Event()->get([
            'output'      => ['eventid'],
            'eventids'    => $eventids,
            'selectHosts' => ['hostid'],
        ]);
        $open_events = [];
        foreach ($events as $ev) {
            foreach ($ev['hosts'] ?? [] as $h) {
                $hid = (string) ($h['hostid'] ?? '');
                if ($hid !== '' && isset($allowed_set[$hid])) {
                    $eid  = (string) $ev['eventid'];
                    $meta = $prob_meta[$eid] ?? ['severity' => 0, 'suppressed' => false, 'clock' => 0];
                    $open_events[$eid] = [
                        'hostid'     => $hid,
                        'severity'   => $meta['severity'],
                        'suppressed' => $meta['suppressed'],
                        'clock'      => $meta['clock'],
                    ];
                    break;
                }
            }
        }
        if (empty($open_events)) {
            $this->jsonResponse(['hosts' => new \stdClass()]);
            return;
        }

        // Alarme zu diesen Events. KEIN sendto/subject/message — nur was die
        // Panel-Zeile braucht.
        $alerts = API::Alert()->get([
            'output'   => ['eventid', 'userid', 'mediatypeid', 'status', 'clock', 'error'],
            'eventids' => array_keys($open_events),
        ]);
        $alerts_n = count($alerts);
        if ($alerts_n > self::MAX_ALERTS) {
            $alerts = array_slice($alerts, 0, self::MAX_ALERTS);
        }

        // Anzeigenamen + Medientypen nachladen (fuer die geloeschten mediatypeids
        // liefert mediatype.get schlicht nichts -> Fallback in AlertSummary).
        $userids = [];
        $mtids   = [];
        foreach ($alerts as $a) {
            $uid = (int) ($a['userid'] ?? 0);
            if ($uid > 0) {
                $userids[$uid] = true;
            }
            $mt = (int) ($a['mediatypeid'] ?? 0);
            if ($mt > 0) {
                $mtids[$mt] = true;
            }
        }

        $user_names = [];
        if ($userids) {
            $users = API::User()->get([
                'output'  => ['userid', 'username', 'name', 'surname'],
                'userids' => array_keys($userids),
            ]);
            foreach ($users as $u) {
                $full = trim(($u['name'] ?? '') . ' ' . ($u['surname'] ?? ''));
                $user_names[(string) $u['userid']] = $full !== '' ? $full : (string) ($u['username'] ?? '');
            }
        }

        $media = [];
        if ($mtids) {
            $mtypes = API::MediaType()->get([
                'output'        => ['mediatypeid', 'type', 'name'],
                'mediatypeids'  => array_keys($mtids),
            ]);
            foreach ($mtypes as $m) {
                $media[(string) $m['mediatypeid']] = [
                    'type' => (int) ($m['type'] ?? -1),
                    'name' => (string) ($m['name'] ?? ''),
                ];
            }
        }

        $by_host = AlertSummary::build($alerts, $open_events, $user_names, $media);

        $payload = ['hosts' => $by_host ?: new \stdClass()];
        // Truncation ehrlich melden (Review §9): gekappte Hostliste oder Alarme.
        $payload = $this->withTruncation($payload, $requested_n, min($requested_n, self::MAX_HOSTS));
        if ($alerts_n > self::MAX_ALERTS) {
            $payload['alerts_truncated'] = true;
        }

        $this->jsonResponse($payload);
    }
}
