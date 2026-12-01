<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 0);

namespace Modules\NetworkTopologyNeighboursWidget\Actions;

use CControllerDashboardWidgetView;
use CControllerResponseData;

/**
 * Neighbours-Widget-Backend: reicht den gewaehlten Host an die View weiter. Das
 * JS holt die Knoten+Kanten ueber network.topology.data im Host+Hop-Modus
 * (hostid + hops=1) — derselbe Refresh-Zyklus und dieselbe Datenquelle wie bei
 * den anderen NT-Widgets, nur auf einen Host statt Hostgruppen zugeschnitten.
 * Die Nachbar-Liste baut das JS aus den Kanten, die den Host beruehren.
 *
 * Das Host-Feld ist ein MultiSelectHost (setMultiple(false)) — es kommt als
 * Liste mit hoechstens einem Eintrag; wir nehmen den ersten.
 *
 * Voraussetzung: Hauptmodul "network_topology" ist installiert + enabled.
 */
class WidgetView extends CControllerDashboardWidgetView {

    protected function doAction(): void {
        $hostids = array_values(array_map('strval', $this->fields_values['hostids'] ?? []));
        $this->setResponse(new CControllerResponseData([
            'name'   => $this->getInput('name', $this->widget->getDefaultName()),
            'hostid' => $hostids[0] ?? '',
            'user'   => ['debug_mode' => $this->getDebugMode()]
        ]));
    }
}
