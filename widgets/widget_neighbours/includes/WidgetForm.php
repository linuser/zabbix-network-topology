<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 0);

namespace Modules\NetworkTopologyNeighboursWidget\Includes;

use Zabbix\Widgets\CWidgetField;
use Zabbix\Widgets\CWidgetForm;
use Zabbix\Widgets\Fields\CWidgetFieldMultiSelectHost;

/**
 * Widget-Konfiguration:
 *   - Host (genau einer) — der Switch/das Geraet, dessen direkte Nachbarn
 *     aufgelistet werden. Die Liste zeigt „dieser Host + ein Hop": je Kabel
 *     eine Zeile mit Nachbar, lokalem Port, Speed/Auslastung, Traffic und
 *     Status. Datenquelle ist dieselbe wie auf der Karte
 *     (network.topology.data im Host+Hop-Modus) — keine neue Quelle.
 *
 * Bewusst KEIN hops-Feld: eine Nachbar-Liste ist der Ein-Hop-Fall. Zwei Hops
 * waeren Nachbarn-von-Nachbarn und damit ein Graph, nicht mehr eine Liste —
 * dafuer ist die Karte da.
 */
class WidgetForm extends CWidgetForm {

    public function addFields(): self {
        return $this
            ->addField(
                (new CWidgetFieldMultiSelectHost('hostids', _('Host')))
                    ->setFlags(CWidgetField::FLAG_NOT_EMPTY | CWidgetField::FLAG_LABEL_ASTERISK)
                    ->setMultiple(false)
            );
    }
}
