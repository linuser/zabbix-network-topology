<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Actions;

use API;

/**
 * NetworkTopologyServiceChecks
 *
 * Die Pruefergebnisse je Messpunkt fuer den Service-Fokus — opportunistisch ins
 * Detail-Panel nachgeladen, wie Alerts/Faceplate. Je angefragtem Host:
 *
 *   - die ERREICHBARKEIT des Hosts selbst (interface.available / active_available),
 *   - die mit `nt:check` getaggten Items mit letztem Wert + Zeitstempel.
 *
 * WARUM GETRENNT: Host-Erreichbarkeit und Dienst-Status sind zwei Ebenen, und
 * genau ihre Entkopplung ist der Mehrwert (der Host antwortet, der Dienst nicht).
 * Deshalb liefert die Antwort `reachable` SEPARAT von den Check-Werten — das
 * Panel beschriftet beide getrennt ("Host status: Reachable" neben einem roten
 * HTTP-Check), statt einen mehrdeutigen Punkt zu zeigen (UX-Lehre aus dem
 * Entwurf).
 *
 * Read-only, XHR-only, rechte-gated: die vom Client gelieferten hostids werden
 * gegen host.get geschnitten (keine fremden Hosts), item.get ist ebenfalls
 * rechte-gated. KEIN Wert wird interpretiert — Formatierung/Einfaerbung macht
 * das Frontend; hier nur das Daten-Holen.
 *
 * DATENSCHUTZ: Item-Namen und -Werte koennen Kundendaten tragen; sie reisen nur
 * als Daten und werden im Panel ueber textContent gesetzt, nie als Markup.
 */
class NetworkTopologyServiceChecks extends NetworkTopologyController {

    // In der Praxis EIN Host je Aufruf: das Detail-Panel laedt die Checks des
    // gerade geoeffneten Hosts. Der Input bleibt eine Liste (array_id), damit der
    // Aufruf dem Alerts-/Faceplate-Muster gleicht, aber MAX_HOSTS ist nur ein
    // Missbrauchs-Deckel. ACHTUNG bei einem kuenftigen Mehr-Host-Aufrufer: die
    // globale MAX_ITEMS-Kappung (nach name-Sortierung) koennte dann Hosts mit
    // spaet sortierten Namen leer ausgehen lassen — dann pro Host abfragen/kappen.
    private const MAX_HOSTS           = 64;
    private const MAX_CHECKS_PER_HOST = 12;
    private const MAX_ITEMS           = 500;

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
        if (!$this->throttle('servicechecks')) {
            return;
        }

        $requested = $this->getInput('hostids', []);
        if (empty($requested)) {
            $this->jsonResponse(['hosts' => new \stdClass()]);
            return;
        }
        $hostids_in = array_slice(array_values($requested), 0, self::MAX_HOSTS);

        // Rechte schneiden + Erreichbarkeits-Signale in EINEM Call: nur sichtbare
        // Hosts. selectInterfaces(available) = passiver Heartbeat (SNMP/Agent/IPMI),
        // active_available = Active-Agent (Zabbix 7.0+). Zwei-Signal-Logik wie in
        // NodeBuilder: available===2 ODER active_available===2 bedeutet "nicht
        // erreichbar".
        $visible = API::Host()->get([
            'output'            => ['hostid', 'active_available'],
            'hostids'           => $hostids_in,
            'selectInterfaces'  => ['available'],
            'preservekeys'      => true,
        ]);
        if (empty($visible)) {
            $this->jsonResponse(['hosts' => new \stdClass()]);
            return;
        }
        $allowed = array_keys($visible);

        // DREI Zustaende, nicht zwei: available/active_available kennen 0=unbekannt,
        // 1=erreichbar, 2=nicht erreichbar. Ein Host, den NICHTS per Heartbeat
        // prueft (nur Trapper/berechnete Items → alles 0), ist nicht "erreichbar",
        // sondern UNBEKANNT — sonst stuende ein gruenes "Reachable", das niemand
        // gemessen hat (genau die false-green-Falle, die das Panel schon vermeidet).
        //   true  = mind. ein Signal meldet erreichbar, keins meldet unten
        //   false = mind. ein Signal meldet nicht erreichbar
        //   null  = kein Signal (unbekannt)
        $reachable = [];
        foreach ($visible as $hid => $h) {
            $down = false; $up = false;
            foreach ($h['interfaces'] ?? [] as $iface) {
                $a = (int) ($iface['available'] ?? 0);
                if ($a === 2) { $down = true; }
                elseif ($a === 1) { $up = true; }
            }
            $aa = isset($h['active_available']) ? (int) $h['active_available'] : 0;
            if ($aa === 2) { $down = true; }
            elseif ($aa === 1) { $up = true; }
            $reachable[(string) $hid] = $down ? false : ($up ? true : null);
        }

        // Die mit `nt:check` getaggten Items dieser Hosts, mit letztem Wert +
        // Zeitstempel. Tag-Existenz (operator 4), nicht Wert-Match: der Tag
        // MARKIERT ein Item als Messpunkt, egal welchen Wert er traegt.
        $items = API::Item()->get([
            'output'       => ['itemid', 'hostid', 'name', 'value_type', 'units', 'lastvalue', 'lastclock'],
            'hostids'      => $allowed,
            'tags'         => [['tag' => 'nt:check', 'operator' => 4]],
            'monitored'    => true,
            'sortfield'    => 'name',
        ]);
        $items = array_slice($items, 0, self::MAX_ITEMS);

        $checks = [];   // hostid => [ {name, value, value_type, units, clock}, ... ]
        foreach ($items as $it) {
            $hid = (string) ($it['hostid'] ?? '');
            if ($hid === '' || !isset($reachable[$hid])) {
                continue;
            }
            if (!isset($checks[$hid])) $checks[$hid] = [];
            if (count($checks[$hid]) >= self::MAX_CHECKS_PER_HOST) {
                continue;
            }
            $checks[$hid][] = [
                'name'       => (string) ($it['name'] ?? ''),
                'value'      => isset($it['lastvalue']) ? (string) $it['lastvalue'] : '',
                'value_type' => (int) ($it['value_type'] ?? 0),
                'units'      => (string) ($it['units'] ?? ''),
                'clock'      => (int) ($it['lastclock'] ?? 0),
            ];
        }

        $hosts = [];
        foreach ($allowed as $hid) {
            $hid = (string) $hid;
            $hosts[$hid] = [
                // true/false/null (unbekannt) — NICHT `?? true`, sonst wuerde das
                // echte null zu true verfaelscht. array_key_exists, weil der Wert
                // null sein darf.
                'reachable' => array_key_exists($hid, $reachable) ? $reachable[$hid] : null,
                'checks'    => $checks[$hid] ?? [],
            ];
        }

        $this->jsonResponse(['hosts' => $hosts ?: new \stdClass()]);
    }
}
