<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 0);

namespace Modules\NetworkTopologyWidget\Actions;

use CControllerDashboardWidgetView;
use CControllerResponseData;
use Modules\NetworkTopologyWidget\Includes\WidgetForm;

/**
 * Widget-Backend: liest die Form-Werte (Hostgroups, Default-View, LLDP)
 * und gibt sie an die View weiter. Reicht zusaetzlich die Data-URL durch
 * die auf die Action des Hauptmoduls (network.topology.data) zeigt.
 *
 * Voraussetzung: Hauptmodul "network_topology" ist installiert + enabled.
 * Falls nicht, liefert die Data-Action 404 und das Widget zeigt einen Fehler.
 */
class WidgetView extends CControllerDashboardWidgetView {

    protected function doAction(): void {
        $view_mode_int = (int) ($this->fields_values['view_mode'] ?? WidgetForm::VIEW_TECH);
        $view_mode = $view_mode_int === WidgetForm::VIEW_MGMT ? 'mgmt' : 'tech';

        $groupids = array_values(array_map('strval', $this->fields_values['groupids'] ?? []));

        $this->setResponse(new CControllerResponseData([
            'name'         => $this->getInput('name', $this->widget->getDefaultName()),
            'groupids'     => $groupids,
            'view_mode'    => $view_mode,
            'show_lldp'    => (bool) ($this->fields_values['show_lldp'] ?? true),
            'hide_offline' => (bool) ($this->fields_values['hide_offline'] ?? false),
            // data_url ist entfallen: seit die Widgets ueber den geteilten
            // Zugriff (window.NtWidgetData) laufen, bauen sie die URL selbst —
            // sonst haetten drei Widgets drei Wahrheiten ueber dieselbe Action.
            // Gespeichertes Layout der Hauptseite fuer DIESE Gruppenauswahl,
            // als Startpositionen des Widgets (siehe loadSavedLayout).
            'positions'    => $this->loadSavedLayout($groupids),
            'user' => ['debug_mode' => $this->getDebugMode()]
        ]));
    }

    /**
     * Das auf der Haupt-Network-Topology-Seite gespeicherte Layout wiederverwenden.
     *
     * Die Positionen dort liegen serverseitig (geteilt in module.config + persoenlich
     * im CProfile, siehe NodePositions), geschluesselt nach einem View-Key = der
     * sortierten Gruppenauswahl. Das Dashboard-Widget zeigt dieselben Host-Knoten
     * (dieselben hostids) wie die aufgeklappte Host-Ansicht der Hauptseite — bei
     * gleicher Gruppenauswahl setzen deren gespeicherte Koordinaten also direkt das
     * Widget-Layout. Und weil der Speicher serverseitig ist, ueberlebt das
     * F5/Ctrl+F5, eine neue Browser-Sitzung, und die geteilte Ebene ist fuer ALLE
     * berechtigten Dashboard-User gleich — genau das, was der In-Memory-`_posCache`
     * allein nie konnte (der haelt nur ueber Auto-Refresh, nicht ueber Reload).
     *
     * Nur-Lesend und best-effort: ist das Hauptmodul nicht geladen, oder wurde diese
     * Gruppenauswahl auf der Hauptseite nie angeordnet, kommt eine leere Karte zurueck
     * und das Widget faellt auf sein automatisches Layout zurueck. NodePositions wird
     * bewusst ueber einen FQCN-String + class_exists angesprochen, nicht per `use`:
     * es ist eine Klasse des SEPARATEN Hauptmoduls, die nur geladen ist, wenn jenes
     * aktiv ist — ein hartes `use` wuerde das Widget sonst beim Rendern zerlegen.
     */
    private function loadSavedLayout(array $groupids): array {
        $cls = 'Modules\\NetworkTopology\\Topology\\NodePositions';
        if (!$groupids || !class_exists($cls)) {
            return [];
        }

        // View-Key muss zu dem passen, was die Hauptseite schreibt (storage.js
        // selectedGroupIds(): die Gruppen-IDs, sortiert wie JavaScript ein
        // String-Array sortiert — lexikografisch nach Code-Unit — mit "_" verbunden).
        // PHPs SORT_STRING sortiert fuer diese Ziffernstrings genauso. KEIN
        // "_grp"-Suffix: das Widget zeigt die aufgeklappte Host-Ansicht, nicht die
        // Gruppen-Ansicht mit ihren grp_*-Pseudoknoten.
        $ids = $groupids;
        sort($ids, SORT_STRING);
        $view_key = implode('_', $ids);

        $shared   = $cls::loadShared();
        $personal = $cls::loadPersonal();

        // Persoenlich gewinnt PRO KNOTEN ueber geteilt — dieselbe Regel, die die
        // Hauptseite beim Zusammenfuehren ihrer beiden Ebenen anwendet.
        $merged = isset($shared[$view_key]) && is_array($shared[$view_key]) ? $shared[$view_key] : [];
        if (isset($personal[$view_key]) && is_array($personal[$view_key])) {
            foreach ($personal[$view_key] as $id => $p) {
                $merged[$id] = $p;
            }
        }

        return $merged;
    }
}
