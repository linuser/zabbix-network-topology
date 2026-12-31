<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Actions;

use API;

/**
 * NetworkTopologyServiceStatus
 *
 * Reichert den Service-Fokus um den ECHTEN Zabbix-IT-Service-Status an, ohne die
 * tag-basierte Mitgliedschaft zu ersetzen. Eingang: die `nt:service`-Label
 * (Dienst-Namen, wie sie am Host als Tag stehen). Ausgang je Label:
 *
 *   { matched: bool, status: int(-1..5), name: string }
 *
 * MATCHING: `nt:service`-Wert == IT-Service-NAME, exakt aber case-insensitiv.
 * Der `filter`-Parameter von service.get ist case-SENSITIV, deshalb grenzt ein
 * `search` (Teilstring) die Kandidaten ein und der exakte Abgleich passiert in
 * PHP (klein, da IT-Services wenige sind). Treffen mehrere Services denselben
 * Namen, gewinnt der SCHLIMMSTE Status (max; -1=OK ist der kleinste).
 *
 * STATUS-SEMANTIK (Zabbix >= 6.0, so auch 7.x auf dem Zielserver):
 *   -1 = OK, 0 = nicht klassifiziert, 1..5 = Severity. Die Einfaerbung/Benennung
 *   macht das Frontend (serviceStatusChip) — hier wird NICHTS interpretiert.
 *   Kein Treffer => matched:false; das Frontend zeigt "No linked service", nie
 *   ein gruenes OK (dieselbe false-green-Disziplin wie bei reachable/Ghost).
 *
 * Read-only, XHR-only, rechte-gated: service.get respektiert die Rechte des
 * Nutzers von sich aus; wir pruefen zusaetzlich den Mindest-Benutzertyp und
 * drosseln wie die Geschwister-Actions.
 *
 * DATENSCHUTZ: Dienst-Namen koennen Kundendaten tragen; sie reisen nur als Daten
 * und werden im Panel/Banner ueber textContent gesetzt, nie als Markup.
 */
class NetworkTopologyServiceStatus extends NetworkTopologyController {

    private const MAX_LABELS     = 64;
    private const MAX_LABEL_LEN  = 128;   // wie HostTagParser::nt:service
    private const MAX_CANDIDATES = 2000;  // Missbrauchs-Deckel auf das service.get-Ergebnis

    protected function init(): void {
        $this->disableCsrfValidation();
    }

    protected function checkInput(): bool {
        if (!$this->requireAjax()) {
            return false;
        }
        $ret = $this->validateInput([
            'labels' => 'array',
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
        if (!$this->throttle('servicestatus')) {
            return;
        }

        // Label saeubern: trimmen, leere raus, Laenge kappen, dedup (case-insensitiv),
        // Anzahl deckeln. Der Original-Schreibweise des ERSTEN Vorkommens folgt die
        // Antwort-Taste, der Abgleich laeuft klein.
        $requested = $this->getInput('labels', []);
        $wanted = [];                 // lowerKey => Original-Label (Antwort-Taste)
        foreach ((array) $requested as $raw) {
            if (!is_string($raw) && !is_numeric($raw)) {
                continue;
            }
            $label = trim((string) $raw);
            if ($label === '' || mb_strlen($label) > self::MAX_LABEL_LEN) {
                continue;
            }
            $key = mb_strtolower($label);
            if (!isset($wanted[$key])) {
                $wanted[$key] = $label;
            }
            if (count($wanted) >= self::MAX_LABELS) {
                break;
            }
        }
        if (!$wanted) {
            $this->jsonResponse(['services' => new \stdClass()]);
            return;
        }

        // Kandidaten eingrenzen: search (Teilstring, ANY) auf die Namen. Der exakte,
        // case-insensitive Abgleich folgt in PHP — search ist nur der Vorfilter.
        $services = API::Service()->get([
            'output'      => ['serviceid', 'name', 'status'],
            'search'      => ['name' => array_values($wanted)],
            'searchByAny' => true,
        ]);
        $services = array_slice($services ?: [], 0, self::MAX_CANDIDATES);

        // Je gewuenschtem Label den schlimmsten Status der exakt (case-insensitiv)
        // passenden Services. -1=OK ist der kleinste, max() liefert also den
        // schlimmsten; nur -1-Treffer bleiben -1 (OK).
        $out = [];
        foreach ($wanted as $key => $orig) {
            $worst   = null;
            $svcName = '';
            foreach ($services as $svc) {
                if (mb_strtolower((string) ($svc['name'] ?? '')) !== $key) {
                    continue;
                }
                $st = (int) ($svc['status'] ?? -1);
                if ($worst === null || $st > $worst) {
                    $worst   = $st;
                    $svcName = (string) ($svc['name'] ?? '');
                }
            }
            $out[$orig] = $worst === null
                ? ['matched' => false, 'status' => -1, 'name' => '']
                : ['matched' => true,  'status' => $worst, 'name' => $svcName];
        }

        $this->jsonResponse(['services' => $out ?: new \stdClass()]);
    }
}
