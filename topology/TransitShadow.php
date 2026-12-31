<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * TransitShadow — LLDP-Kanten DAEMPFEN, die durch ein transparentes
 * Bridge-/Fixed-Wireless-Geraet hindurch gemeldet werden. Rein, kein SNMP,
 * kein API-Call, testbar wie LldpEdgeBuilder / FdbAdjacency.
 *
 * DER VORFALL (Reddit, 2026-12)
 * -----------------------------
 * Fixed-Wireless: ein Ubiquiti-Wave-AP am Switch, dahinter per Funk mehrere
 * Nano-Subscriber. AP und Subscriber bruecken transparent. Am Switch-Port steht
 * dann der AP UND jeder Subscriber in LLDP — der Switch meldet drei (oder dreissig)
 * Nachbarn auf EINEM physischen Port. Der AP selbst zeigt die Subscriber auf
 * seinem FUNK-Interface, das Kabel zum Switch auf einem anderen. Ohne Daempfung
 * zeichnet die Karte Switch—AP, Switch—sub1, Switch—sub2 … als waeren alle direkt
 * am Switch-Port verkabelt. Nur Switch—AP ist das echte Kabel.
 *
 * DAS SIGNAL — aus Daten, die der Graph SCHON HAT (keine neue SNMP-Erhebung)
 * -------------------------------------------------------------------------
 *   Fan-out am Port   Der Melder R meldet >=2 LLDP-Nachbarn auf demselben
 *                     lokalen Port P (gruppiert nach (R, normPort(P))).
 *   FDB-Transit       Derselbe Port P traegt >=2 fremde Switch-Eigen-MACs —
 *                     FdbAdjacency verwirft solche Ports schon als Transit
 *                     ($skippedTransit) und liefert die Menge jetzt zusaetzlich
 *                     als $transitPorts.
 *   beidseitig / einseitig   edge['confirmed'] (reporters >= 2). Der BEIDSEITIG
 *                     bestaetigte Nachbar am Port ist die echte Anbindung (der
 *                     AP meldet R zurueck); die EINSEITIGEN (R sieht sie, sie
 *                     melden R nicht) haengen dahinter.
 *
 * ZWEI STUFEN
 * -----------
 *   strong  einseitige Kante auf einem Fan-out-Port, der FDB-Transit traegt UND
 *           auf dem eine BEIDSEITIG bestaetigte Geschwister-Kante liegt (der AP).
 *           Das ist exakt die Wave-Signatur. shadow_via = das Fernende dieser
 *           bestaetigten Kante (der AP) — der Client kann die Sub-Kante an den
 *           AP umhaengen (Inkrement 2). Standardmaessig gedaempft, umschaltbar.
 *   weak    einseitige Kante auf einem Fan-out-Port OHNE beides (kein FDB-Transit
 *           ODER kein bestaetigtes Geschwister). Nur markiert/gedimmt, NIE
 *           kollabiert — ein echtes Unmanaged-Hub-Segment mit zwei realen,
 *           beidseitig schweigenden Switches sieht genauso aus, und das darf die
 *           Karte nicht als Geist wegwerfen. Das Panel sagt den Zweifel, ein
 *           Mensch entscheidet.
 *
 * WAS NIE GEDAEMPFT WIRD
 * ----------------------
 * - die beidseitig bestaetigte Kante am Port (die echte Anbindung).
 * - eine Kante, die ein Tag/manueller Link traegt (src enthaelt 'tag'): der
 *   Betreiber hat sie ausdruecklich gesetzt, sie gewinnt immer.
 * - FDB/OSPF/BGP/VPN-Kanten: diese Klasse fasst nur LLDP/CDP an (src-Marke).
 *
 * Diese Klasse ENTFERNT keine Kante. Sie setzt nur transit_shadow +
 * shadow_reporter/shadow_port/shadow_via; der Client dimmt, erklaert im Panel und
 * schaltet per Toggle. Kollabieren (die Sub-Kante an den AP umhaengen) ist
 * Inkrement 2 und gehoert in den Client, nicht hierher.
 */
final class TransitShadow {

    /**
     * @param list<array<string,mixed>> $edges  die FERTIGEN Kanten (LLDP finalisiert:
     *        'confirmed' bool, 'reporters' list<string>, 'ports' array<string,string>,
     *        'src' list<string>, 'from','to','id'). FDB/OSPF/BGP/VPN-Kanten duerfen
     *        mitlaufen — sie werden an der src-Marke uebersprungen.
     * @param array<string,array<string,bool>> $transitPorts  [ reporterHostid =>
     *        [ ROHER Portname => true ] ] aus FdbAdjacency: Ports mit >=2 fremden
     *        Switch-Eigen-MACs. Die Portnamen werden hier normalisiert (normPort),
     *        damit die FDB-Schreibweise und die LLDP-Schreibweise desselben Ports
     *        zusammenfinden. Leer = keine FDB-Daten -> nur die schwache Stufe
     *        moeglich (Fan-out allein).
     *
     * @return array{edges:list<array<string,mixed>>,stats:array{fanout_ports:int,strong:int,weak:int}}
     *         Dieselben Kanten, Shadow-Kandidaten um transit_shadow ('strong'|'weak'),
     *         shadow_reporter, shadow_port, shadow_via erweitert.
     */
    public static function mark(array $edges, array $transitPorts = []): array {
        // Transit-Ports auf die normalisierte Form bringen, damit der Join mit
        // den LLDP-Portlabels nicht an "GigabitEthernet1/0/5" vs "Gi1/0/5"
        // scheitert. transitNorm[reporter][normPort] = true.
        $transitNorm = [];
        foreach ($transitPorts as $rid => $ports) {
            if (!is_array($ports)) {
                continue;
            }
            foreach ($ports as $p => $_v) {
                $transitNorm[(string) $rid][LldpEdgeBuilder::normPort((string) $p)] = true;
            }
        }

        // 1) LLDP/CDP-Kanten nach (Melder, normalisierter lokaler Port) gruppieren.
        //    group[rid][normPort] = list<edgeIndex>. Nur echte LLDP/CDP-Kanten,
        //    keine mit Tag-Marke (manueller Link / nt:uplink gewinnt immer).
        $group = [];
        foreach ($edges as $i => $e) {
            if (!self::isLldpCdp($e)) {
                continue;
            }
            $reporters = isset($e['reporters']) && is_array($e['reporters']) ? $e['reporters'] : [];
            $ports     = isset($e['ports']) && is_array($e['ports']) ? $e['ports'] : [];
            foreach ($reporters as $rid) {
                $rid = (string) $rid;
                $lbl = (string) ($ports[$rid] ?? '');
                if ($lbl === '') {
                    continue;   // ohne lokalen Port keine Port-Gruppierung moeglich
                }
                $group[$rid][LldpEdgeBuilder::normPort($lbl)][] = $i;
            }
        }

        // 2) Je Fan-out-Port (>=2 Kanten) die einseitigen Kandidaten daempfen.
        $fanoutPorts = 0;
        $strong      = 0;
        $weak        = 0;
        $markedTier  = [];   // edgeIndex => 'strong'|'weak' (verhindert Doppelzaehlung)
        foreach ($group as $rid => $byPort) {
            // PHP normalisiert einen numerischen Array-Schluessel zu int; eine
            // echte Hostid ("100") kommt hier also als int zurueck, worauf
            // farEnd(string) / isset($transitNorm[$rid]) stolpern. Cast an der
            // Grenze, wie FdbAdjacency es tut.
            $rid = (string) $rid;
            foreach ($byPort as $nport => $idxs) {
                $nport = (string) $nport;
                if (count($idxs) < 2) {
                    continue;   // ein einzelner Nachbar am Port ist kein Fan-out
                }
                $fanoutPorts++;

                // Die beidseitig bestaetigte Geschwister-Kante = die echte
                // Anbindung (der AP). Ihr Fernende ist shadow_via.
                $via = '';
                foreach ($idxs as $i) {
                    if (!empty($edges[$i]['confirmed'])) {
                        $via = self::farEnd($edges[$i], $rid);
                        if ($via !== '') {
                            break;
                        }
                    }
                }
                $hasConfirmedSibling = ($via !== '');
                $isFdbTransit        = isset($transitNorm[$rid][$nport]);

                foreach ($idxs as $i) {
                    if (!empty($edges[$i]['confirmed'])) {
                        continue;   // die echte Anbindung wird NIE gedaempft
                    }
                    // strong NUR bei der vollen Wave-Signatur: FDB-Transit UND
                    // ein bestaetigtes Geschwister am selben Port. Sonst schwach
                    // (Fan-out allein reicht fuer "sieh hin", nicht fuers
                    // Kollabieren) — der Unmanaged-Hub-Fall bleibt damit weak.
                    $tier = ($isFdbTransit && $hasConfirmedSibling) ? 'strong' : 'weak';

                    // Eine Kante kann (theoretisch) ueber zwei Melder-Gruppen
                    // laufen; strong gewinnt gegen weak, und doppelt zaehlen wir
                    // nicht. Einseitige Kanten haben aber genau EINEN Melder, der
                    // Fall ist also die Ausnahme.
                    $prev = $markedTier[$i] ?? '';
                    if ($prev === 'strong') {
                        continue;
                    }
                    if ($prev === 'weak') {
                        if ($tier === 'strong') {
                            $weak--;
                            $strong++;
                            $markedTier[$i] = 'strong';
                            $edges[$i]['transit_shadow'] = 'strong';
                            $edges[$i]['shadow_reporter'] = $rid;
                            $edges[$i]['shadow_port']     = (string) ($edges[$i]['ports'][$rid] ?? '');
                            $edges[$i]['shadow_via']      = $via;
                        }
                        continue;
                    }

                    $markedTier[$i] = $tier;
                    $edges[$i]['transit_shadow']  = $tier;
                    $edges[$i]['shadow_reporter'] = $rid;
                    $edges[$i]['shadow_port']     = (string) ($edges[$i]['ports'][$rid] ?? '');
                    $edges[$i]['shadow_via']      = $via;
                    if ($tier === 'strong') {
                        $strong++;
                    }
                    else {
                        $weak++;
                    }
                }
            }
        }

        return [
            'edges' => $edges,
            'stats' => [
                'fanout_ports' => $fanoutPorts,
                'strong'       => $strong,
                'weak'         => $weak,
            ],
        ];
    }

    /** Traegt die Kante eine LLDP/CDP-Marke und KEINE Tag-Marke? */
    private static function isLldpCdp(array $e): bool {
        $src = isset($e['src']) && is_array($e['src']) ? $e['src'] : [];
        if (in_array('tag', $src, true)) {
            return false;   // manueller Link / nt:uplink gewinnt immer
        }
        return in_array('lldp', $src, true) || in_array('cdp', $src, true);
    }

    /** Das Fernende der Kante aus Sicht von $rid (from oder to, je nachdem). */
    private static function farEnd(array $e, string $rid): string {
        $from = (string) ($e['from'] ?? '');
        $to   = (string) ($e['to'] ?? '');
        if ($from === $rid) {
            return $to;
        }
        if ($to === $rid) {
            return $from;
        }
        return '';   // Melder ist kein Endpunkt — sollte nicht vorkommen
    }
}
