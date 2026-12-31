<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Actions;

use Modules\NetworkTopology\Topology\FeatureCatalog;
use CCsrfTokenHelper;
use API;

/**
 * NetworkTopologySetup
 *
 * Der Setup-Assistent: schaltet ein Opt-in-Feature auf mehreren Hosts per Klick
 * scharf, statt dass der Admin das passende „NT … by SNMP"-Template von Hand an
 * jeden Switch linkt. Zwei Operationen in einer Action:
 *
 *   op=state  (lesen)   Fuer die uebergebenen Hosts je Feature zurueckgeben,
 *                       ob das Template schon verlinkt ist (scharf) — das
 *                       Frontend malt daraus die „X von Y scharf"-Zeilen.
 *   op=arm    (schreiben) Das Template des gewaehlten Features an die
 *                       uebergebenen Hosts linken (host.massadd). Idempotent:
 *                       schon verlinkte Hosts kommen als „already" zurueck,
 *                       nicht als Fehler.
 *
 * WRITE-Action — Schutz in derselben Tiefe wie NetworkTopologyCreateHost:
 *   - Echter CSRF-Token (action- + session-gebunden, Feld nt_csrf).
 *   - POST, requireAjax(), same-origin-Session.
 *   - checkPermissions() >= USER_TYPE_ZABBIX_ADMIN UND UI_CONFIGURATION_HOSTS
 *     (ein Template an einen Host zu linken aendert dessen Konfiguration).
 *   - op=arm drosselt: ein Runaway-Skript soll nicht in Serie linken.
 *   - WHITELIST: der Templatename kommt NUR aus FeatureCatalog, nie aus dem
 *     Request — der Client schickt einen Feature-Schluessel, nie einen Namen.
 *   - Die Host-IDs werden gegen die API geschnitten: op=arm wirkt nur auf
 *     Hosts mit Schreibrecht (editable=true), der Rest wird gemeldet, nicht
 *     stillschweigend uebergangen.
 *
 * TEILERFOLG IST ERLAUBT (wie CreateHost): an einem Host zu scheitern soll die
 * anderen nicht verhindern; jeder Fall steht namentlich in der Antwort.
 */
class NetworkTopologySetup extends NetworkTopologyController {

    /** Mehr Hosts auf einmal ist kein Bedienvorgang mehr. */
    private const MAX_HOSTS = 500;

    /** Grenze fuer die hostids-JSON-Nutzlast. */
    private const MAX_PAYLOAD = 64 * 1024;

    protected function init(): void {
        $this->disableCsrfValidation();
    }

    protected function checkInput(): bool {
        if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
            $this->jsonResponse(['error' => 'Method not allowed']);
            return false;
        }
        if (!$this->requireAjax()) {
            return false;
        }
        $ret = $this->validateInput([
            'op'      => 'required|string',
            'hostids' => 'required|string',
            'feature' => 'string',
            'nt_csrf' => 'string',
        ]);
        if (!$ret) {
            $this->jsonResponse(['error' => 'Invalid input']);
            return false;
        }
        if (!CCsrfTokenHelper::check((string) $this->getInput('nt_csrf', ''),
                'network.topology.setup')) {
            $this->jsonResponse(['error' => 'CSRF token invalid']);
            return false;
        }
        return true;
    }

    protected function checkPermissions(): bool {
        // Ein Template an einen Host zu linken ist eine Host-Konfigurations-
        // aenderung — wie beim Host-Anlegen (CreateHost, Security-Review F01):
        // Admin-Typ UND das UI-Konfigurationsrecht fuer Hosts; eine Rolle kann
        // Letzteres sperren, waehrend der Typ Admin bleibt.
        return $this->getUserType() >= USER_TYPE_ZABBIX_ADMIN
            && $this->checkAccess(\CRoleHelper::UI_CONFIGURATION_HOSTS);
    }

    protected function doAction(): void {
        $hostids = $this->readHostids();
        if ($hostids === null) {
            return;                                   // Fehler schon gesendet
        }
        $op = (string) $this->getInput('op');
        if ($op === 'state') {
            $this->doState($hostids);
            return;
        }
        if ($op === 'arm') {
            $this->doArm($hostids);
            return;
        }
        $this->jsonResponse(['error' => 'Unknown op']);
    }

    /** hostids-JSON lesen, Grenzen pruefen, auf Ziffern-IDs reduzieren. */
    private function readHostids(): ?array {
        $raw = (string) $this->getInput('hostids', '[]');
        if (strlen($raw) > self::MAX_PAYLOAD) {
            $this->jsonResponse(['error' => 'Payload too large']);
            return null;
        }
        $liste = json_decode($raw, true);
        if (!is_array($liste) || !$liste) {
            $this->jsonResponse(['error' => 'Invalid hostids payload']);
            return null;
        }
        if (count($liste) > self::MAX_HOSTS) {
            $this->jsonResponse(['error' => sprintf('Too many hosts at once (max. %d).',
                self::MAX_HOSTS)]);
            return null;
        }
        $ids = [];
        foreach ($liste as $h) {
            $id = (string) $h;
            if ($id !== '' && ctype_digit($id)) {
                $ids[$id] = $id;                      // dedupe
            }
        }
        if (!$ids) {
            $this->jsonResponse(['error' => 'No valid host ids']);
            return null;
        }
        return array_values($ids);
    }

    /** op=state: je Host den Scharf-Zustand aller Features. */
    private function doState(array $hostids): void {
        // Lese-Drossel: selectParentTemplates ueber bis zu MAX_HOSTS Hosts bei
        // jedem Dialog-Oeffnen ist nicht gratis — wie op=arm und die anderen
        // teuren Lese-Actions begrenzen (Review-Nit).
        if (!$this->throttle('setup_state', 60, 30)) {
            return;
        }
        // Nur sichtbare Hosts; selectParentTemplates liefert die DIREKT
        // verlinkten Templates (nicht vererbte) — genau die Frage „ist NT …
        // an diesem Host verlinkt?".
        $hosts = API::Host()->get([
            'output'              => ['hostid', 'host', 'name'],
            'hostids'             => $hostids,
            'selectParentTemplates' => ['host'],
        ]);
        $out = [];
        foreach ($hosts as $h) {
            $names = array_column($h['parentTemplates'] ?? [], 'host');
            $out[] = [
                'hostid' => (string) $h['hostid'],
                'host'   => (string) $h['name'],      // Anzeigename
                'armed'  => FeatureCatalog::armed($names),
            ];
        }
        $this->jsonResponse([
            'ok'      => true,
            'catalog' => FeatureCatalog::all(),
            'hosts'   => $out,
        ]);
    }

    /** op=arm: Template des Features an die editierbaren Hosts linken. */
    private function doArm(array $hostids): void {
        if (!$this->throttle('setup_arm', 20, 20)) {
            return;
        }
        $feature  = (string) $this->getInput('feature', '');
        $template = FeatureCatalog::templateFor($feature);
        if ($template === null) {
            // WHITELIST: unbekannter Schluessel -> kein Link. Nie einen vom
            // Client gelieferten Namen verlinken.
            $this->jsonResponse(['error' => _('Unknown feature.')]);
            return;
        }

        // Templatename -> templateid (eine Quelle: der technische Name aus dem
        // Katalog). Fehlt es, ist das Template nicht importiert — das ist der
        // haeufigste Fall und bekommt eine eigene, klare Meldung.
        $tpls = API::Template()->get([
            'output' => ['templateid', 'host'],
            'filter' => ['host' => [$template]],
        ]);
        if (!$tpls) {
            $this->jsonResponse([
                'error' => sprintf(
                    _('Template "%1$s" is not imported yet — import it once under Data collection → Templates, then arm the feature.'),
                    $template)
            ]);
            return;
        }
        $templateid = (string) $tpls[0]['templateid'];

        // Host-IDs gegen die API schneiden: nur Hosts mit Schreibrecht. Was
        // der Nutzer nicht schreiben darf (oder was nicht existiert), wird
        // gemeldet, nicht still uebergangen.
        $editable = API::Host()->get([
            'output'                => ['hostid', 'host', 'name'],
            'hostids'               => $hostids,
            'editable'              => true,
            'selectParentTemplates' => ['templateid'],
            'preservekeys'          => true,
        ]);

        $armed = [];
        $already = [];
        $failed = [];

        foreach ($hostids as $hid) {
            if (!isset($editable[$hid])) {
                $failed[] = [
                    'host'  => $hid,
                    'error' => _('No write permission for this host (or it does not exist).'),
                ];
                continue;
            }
            $h = $editable[$hid];
            $name = (string) $h['name'];

            // Schon verlinkt? Dann idempotent ueberspringen — massadd wuerde
            // bei einem bestehenden Link fehlschlagen.
            $linked = array_column($h['parentTemplates'] ?? [], 'templateid');
            if (in_array($templateid, $linked, true)) {
                $already[] = ['hostid' => $hid, 'host' => $name];
                continue;
            }

            try {
                $res = API::Host()->massadd([
                    'hosts'     => [['hostid' => $hid]],
                    'templates' => [['templateid' => $templateid]],
                ]);
                // Der Frontend-API-Wrapper WIRFT nicht, er gibt false zurueck
                // und legt die Meldung auf den Stack (wie bei CreateHost).
                if ($res === false) {
                    $failed[] = [
                        'host'  => $name,
                        'error' => mb_substr(implode('; ',
                            array_column(get_and_clear_messages() ?: [], 'message'))
                            ?: _('Linking the template failed.'), 0, 250),
                    ];
                    continue;
                }
                $armed[] = ['hostid' => $hid, 'host' => $name];
            } catch (\Throwable $e) {
                $failed[] = [
                    'host'  => $name,
                    'error' => mb_substr($e->getMessage(), 0, 250),
                ];
            }
        }

        $this->jsonResponse([
            'ok'       => true,
            'feature'  => $feature,
            'template' => $template,
            'armed'    => $armed,
            'already'  => $already,
            'failed'   => $failed,
        ]);
    }
}
