<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * FeatureCatalog
 *
 * Welche Opt-in-Features der Setup-Assistent per Klick scharfschalten kann, und
 * mit WELCHEM Template. Rein (keine Zabbix-Abhaengigkeit), damit die Zuordnung
 * Feature -> Template an EINER Stelle steht und testbar ist.
 *
 * NUR SELBSTGENUEGSAME SNMP-GERAETETEMPLATES. Das Verlinken eines dieser
 * Templates genuegt: die SNMP-Discovery laeuft, das Feature wirkt — ohne einen
 * weiteren Schritt. Bewusst NICHT dabei sind die sender-abhaengigen Templates
 * (NT Presence, NT Blind Spots, NT Topology Change, NT Health Score): deren
 * Trapper-Items bleiben leer, bis der Host-seitige Cron (topo-change-sender)
 * laeuft, den eine Frontend-Action nicht einrichten kann. Sie hier anzubieten
 * hiesse, „scharf" zu behaupten, wo nichts fliesst — genau die Geister-/
 * Quality-Luege, die CLAUDE.md verbietet. Der Assistent nennt diese Features im
 * Dialog als „braucht einen Host-seitigen Schritt" statt sie zu verlinken.
 *
 * Der WHITELIST-Charakter ist Sicherheit, nicht Komfort: die Action loest den
 * Templatenamen NUR ueber diesen Katalog auf, nie aus einer vom Client
 * gelieferten Zeichenkette — sonst verlinkte ein manipulierter Request ein
 * beliebiges Template.
 *
 * Der technische Templatename ist der Schluessel in Zabbix (template.get filter
 * host=<name>); er muss BUCHSTABENGLEICH dem `template:`-Feld der YAML sein.
 */
final class FeatureCatalog {

    /**
     * Feature-Schluessel -> technischer Templatename. Reihenfolge = Anzeige-
     * reihenfolge im Dialog (die Topologie-Quellen zuerst, dann die Analysen,
     * dann die Port-/Modul-Details). Der Schluessel ist stabil; die Beschriftung
     * liegt im Frontend (i18n setup.features.<key>), damit ci:i18n sie prueft.
     */
    private const FEATURES = [
        'lldp'       => 'NT LLDP Neighbors by SNMP',
        'lldp_local' => 'NT LLDP Local Ports by SNMP',
        'fdb'        => 'NT FDB by SNMP',
        'ospf'       => 'NT OSPF by SNMP',
        'bgp'        => 'NT BGP by SNMP',
        'vlan'       => 'NT VLAN by SNMP',
        'stp'        => 'NT Spanning-Tree by SNMP',
        'stack'      => 'NT Switch Stack by SNMP',
        'poe'        => 'NT PoE by SNMP',
        'optical'    => 'NT Optical by SNMP',
    ];

    /**
     * Der Katalog als geordnete Liste fuer das Frontend.
     *
     * @return list<array{key: string, template: string}>
     */
    public static function all(): array {
        $out = [];
        foreach (self::FEATURES as $key => $template) {
            $out[] = ['key' => $key, 'template' => $template];
        }
        return $out;
    }

    /**
     * Technischer Templatename fuer einen Feature-Schluessel, oder null fuer
     * einen unbekannten Schluessel. Die Action verlinkt NUR, was hier einen
     * Namen hat — die Whitelist gegen client-gelieferte Schluessel.
     */
    public static function templateFor(string $key): ?string {
        return self::FEATURES[$key] ?? null;
    }

    /** Alle technischen Templatenamen des Katalogs (zum Lookup der IDs). */
    public static function templateNames(): array {
        return array_values(self::FEATURES);
    }

    /**
     * Scharf-Zustand eines Hosts: gegeben die technischen Namen der an ihm
     * verlinkten Templates, je Feature true/false. Rein und deshalb direkt
     * testbar; die Action reicht nur die Namensliste aus der API herein.
     *
     * @param list<string> $linkedTemplateNames
     * @return array<string, bool>  feature-key => armed
     */
    public static function armed(array $linkedTemplateNames): array {
        $set = [];
        foreach ($linkedTemplateNames as $n) {
            $set[(string) $n] = true;
        }
        $out = [];
        foreach (self::FEATURES as $key => $template) {
            $out[$key] = isset($set[$template]);
        }
        return $out;
    }
}
