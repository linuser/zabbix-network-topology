<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 0);

namespace Modules\NetworkTopologyInsightsWidget\Actions;

use CControllerDashboardWidgetView;
use CControllerResponseData;

/**
 * Insights-Widget-Backend: reicht die Hostgroups an die View weiter. Das JS holt
 * Knoten + Kanten + lldp_quality ueber network.topology.data (derselbe Weg wie
 * die anderen NT-Widgets, damit Zabbix' Refresh-Zyklus die Daten erneuert) und
 * rechnet die Kennzahlen/Auffaelligkeiten im Browser aus — kein eigener
 * Endpoint, nur Ist-Stand (keine Historie; der Diff ist heute fluechtig).
 *
 * Voraussetzung: Hauptmodul "network_topology" ist installiert + enabled.
 */
class WidgetView extends CControllerDashboardWidgetView {

    protected function doAction(): void {
        $this->setResponse(new CControllerResponseData([
            'name'     => $this->getInput('name', $this->widget->getDefaultName()),
            'groupids' => array_values(array_map('strval', $this->fields_values['groupids'] ?? [])),
            'user' => ['debug_mode' => $this->getDebugMode()]
        ]));
    }
}
