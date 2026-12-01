<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 0);

namespace Modules\NetworkTopologyInsightsWidget\Includes;

use Zabbix\Widgets\CWidgetForm;
use Zabbix\Widgets\Fields\CWidgetFieldMultiSelectGroup;

/**
 * Widget-Konfiguration:
 *   - Host groups (multi-select) — die Kachel berichtet ueber die Topologie
 *     dieser Gruppen: Kennzahlen (Hosts, offline, Probleme, Geister), die
 *     Auffaelligkeiten (STP instabil, Broadcast-Storm, MAC-Flapping, LLDP-
 *     Luecken, Selbst-Loops) und die lautesten Kanten. Dieselben Daten wie auf
 *     der Karte (network.topology.data), nur Ist-Stand, keine Historie.
 */
class WidgetForm extends CWidgetForm {

    public function addFields(): self {
        return $this
            ->addField(
                new CWidgetFieldMultiSelectGroup('groupids', _('Host groups'))
            );
    }
}
