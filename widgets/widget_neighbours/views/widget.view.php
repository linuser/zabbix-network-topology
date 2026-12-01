<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 0);

/**
 * NT Neighbours Widget — View
 *
 * Setzt data-hostid auf den Container; das JS liest den Host daraus, mit
 * Fallback auf this._fields (in Zabbix 7.4 kommt data-hostid am Client teils
 * leer an — wie bei den anderen NT-Widgets).
 *
 * @var CView $this
 * @var array $data
 */

(new CWidgetView($data))
    ->addItem(
        (new CDiv())
            ->addClass('nt-neighbours-widget-root')
            ->setAttribute('data-hostid', (string) ($data['hostid'] ?? ''))
            ->addStyle('width:100%;height:100%;position:relative;min-height:60px;overflow:auto;')
            ->addItem(
                (new CDiv(_('Loading...')))
                    ->addClass('nt-neighbours-widget-loading')
                    ->addStyle('position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#768d99;font-size:11px;')
            )
    )
    ->show();
