<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * LldpEdgeBuilder
 *
 * Dritter Schnitt der Data.php-Aufteilung (Review §6, dort "LldpParser").
 *
 * Baut aus den LLDP-/CDP-Nachbarmeldungen der Geraete die Kanten der Topologie.
 * Das ist die heikelste Zuordnung im ganzen Modul: ein Switch meldet einen
 * Nachbarn als Namen ("sw-core", "sw-core.fritz.box", "SW-CORE") und wir muessen
 * raten, WELCHER Zabbix-Host das ist — ueber technischen Namen, Anzeigenamen,
 * FQDN-Kuerzung und Gross-/Kleinschreibung hinweg. Faellt das Matching still auf
 * die Nase, fehlen Kanten und niemand merkt es: die Karte sieht nur "leerer" aus.
 *
 * Genau deshalb gehoert die Logik hier raus aus dem 1200-Zeilen-doAction() —
 * jetzt ist sie mit synthetischen Nachbarn testbar (siehe tests/).
 *
 * Rein: die Hosts + die rohen Nachbarmeldungen (+ optional Remote-Port- und
 * Per-Interface-Traffic-Maps). Raus: Kanten, Qualitaets-Statistik (was wurde
 * gematcht, was nicht) und die unmatched-Liste fuers Frontend. Kein API-Call,
 * kein Controller-Zustand.
 *
 * Urspruenglich reiner Struktur-Umbau aus Data.php; seit v4.35 zusaetzlich die
 * Port-zu-Port-Zuordnung (Review „fehlende Funktionen" §3): Remote-Port am
 * Nachbar-Ende (lldpRemPortId/-Desc, gleicher SNMPINDEX) und Per-Link-Traffic
 * am lokalen Port des Reporters (port_traffic[hostid][ifIndex]).
 */
final class LldpEdgeBuilder {

    /**
     * @param array $hosts         hostid => Host-Datensatz (mit 'host', 'name', ...)
     * @param array $lldp_raw      Roh-Nachbarmeldungen aus dem MetricExtractor
     * @param array $lldp_ports    §3: hostid => [snmpindex => ['id'?, 'desc'?]] (Remote-Port)
     * @param array $port_traffic  §3b: hostid => [ifIndex => ['in'=>bps,'out'=>bps]]
     * @param array $port_speed    §3b: hostid => [ifIndex => bps] (Auslastungs-Divisor)
     * @param array $lldp_meta     §5: hostid => [snmpindex => ['desc','caps','chassis','chassis_subtype','mgmt_ip']]
     *                             Zusatzangaben ueber den Nachbarn — nur bei NICHT
     *                             ueberwachten von Belang, dort ist sonst nur der
     *                             Name bekannt.
     *
     * @return array{edges: array, quality: array, unmatched: array}
     */
    /**
     * Obergrenze fuer LLDP/CDP-Kanten. NICHT gegen Unuebersichtlichkeit —
     * gegen einen PHP-Fatal.
     *
     * NACHGEMESSEN, nicht geschaetzt. Messaufbau: synthetische Hosts, je 24
     * gemeldete Nachbarn, Portnamen dabei, `memory_get_peak_usage(true)` um
     * build() herum. Die Zahlen sind linear in der Kantenzahl:
     *
     *   2.400 Kanten -> 14 MB | 4.800 -> 28 MB | 8.000 -> 46 MB
     *
     * Das sind rund 5,9 KB je Kante — vor den parallelen Links (5.4.0) waren
     * es 4,6 KB und bei 8.000 Kanten 36 MB. Ein Viertel mehr, und es ist
     * bezahlt: Member-Schluessel, Reporter je Protokoll, Ports und Metrik je
     * Kabelende.
     *
     * Zabbix verlangt fuer das Frontend mindestens 128 MB, und in diesem
     * Prozess liegen daneben schon die Host- und Item-Listen — bei 800 Hosts
     * und 19.200 gemeldeten Nachbarn stieg der Spitzenwert auf 60 MB, ohne
     * dass eine Kante mehr entstand. Der erste Messlauf ueberhaupt ist genau
     * daran gestorben: "Allowed memory size exhausted", also eine WEISSE
     * SEITE ohne Meldung, mitten im Kartenaufbau.
     *
     * Deshalb 6.000 statt der frueheren 8.000: gemessen 38 MB, also wieder
     * die Luft, fuer die die Zahl einmal gewaehlt wurde. Die Grenze soll nie
     * greifen — eine lesbare Karte liegt weit darunter, die Obergrenze fuer
     * manuelle Verbindungen bei 2.000 —, und wenn sie doch greift, sagt die
     * Karte es an (`edges_truncated`, Toast) statt abzustuerzen.
     *
     * ── NACHTRAG AUS DEM LASTTEST (1000 Geraete, 1425 Kanten) ────────────
     *
     * Die Zahlen oben stammen aus einem synthetischen Messaufbau. Am echten
     * Aufbau kam heraus:
     *
     *   7,3 KB je Kante statt 5,9      |      33 ms fuer 1425 Kanten
     *
     * Die 5,9 sind damit NICHT widerlegt: sie messen mit
     * memory_get_peak_usage(true) die Spitze um build() herum, die 7,3
     * messen mit memory_get_usage(), was nach dem Bauen LIEGENBLEIBT —
     * zwei Instrumente, zwei Fragen. Fuer die Frage "wie nah ist die Grenze
     * am memory_limit" ist die Spitze richtig, fuer "was kostet eine Kante
     * dauerhaft" der Verbrauch. Hochgerechnet auf 6.000 Kanten sind das 44
     * MB statt 38 — in derselben Groessenordnung, die Zahl 6.000 bleibt
     * also begruendet.
     *
     * WOGEGEN DIESE GRENZE NICHT SCHUETZT, und das ist der eigentliche
     * Nachtrag: gegen die Laufzeit. Der Kantenbau kostet 33 ms von 1581 ms
     * — zwei Prozent. Teuer ist das Beschaffen der Werte, und das haengt
     * an der ITEMZAHL: 43.200 Items fuer diese 1425 Kanten, dreissig je
     * gezeichneter Kante. Dafuer gibt es keine Obergrenze.
     *
     * Dasselbe Muster wie bei MAX_HOP_HOSTS, wo die Hostzahl als Waechter
     * gewaehlt war und sich die Itemzahl als Kostentreiber herausstellte.
     * Wer hier eine Grenze SUCHT, findet sie nicht in dieser Konstante —
     * die Diag-Zeile nennt `items:` neben `edges:`, und das Verhaeltnis
     * der beiden ist die Zahl, auf die es ankommt.
     */
    private const MAX_EDGES = 6000;

    /**
     * Wie viele Kanten die Obergrenze verworfen hat. Wer eine gekappte Karte
     * bekommt, soll das ERFAHREN — eine stillschweigend unvollstaendige
     * Topologie ist schlimmer als gar keine, weil sie aussieht wie eine
     * vollstaendige. Dieselbe Ueberlegung wie bei ManualLinks.
     */
    private static int $truncated = 0;

    public static function lastTruncated(): int {
        return self::$truncated;
    }

    public static function build(array $hosts, array $lldp_raw,
            array $lldp_ports = [], array $port_traffic = [], array $port_speed = [],
            array $lldp_meta = [], array $port_errors = [], array $port_discards = [],
            array $port_names = [], array $rtt = [], array $port_status = [],
            array $port_uptime = [], array $port_stp = [],
            array $host_self_mac = [], array $uplink_rate = [],
            // #31: lldpLocPortTable je Host — [localPort => {id, subtype, desc}].
            // Optional. Loest den ECHTEN ifIndex des lokalen Ports auf, wo
            // lldpRemLocalPortNum (Mitte des 3-teiligen LLDP-Index) NICHT der
            // IF-MIB-ifIndex ist (Arista EOS / Mellanox Onyx / Cumulus) — sonst
            // bindet die Kante den SVI (Vlan13) statt des physischen Ports
            // (Ethernet3/1@3001). Fehlt die Tabelle, bleibt es beim Legacy-
            // Direktindex (rueckwaertskompatibel).
            array $lldp_local = []): array {
        // ── 5. LLDP EDGES ─────────────────────────────────────────────────
        self::$truncated = 0;

        $name_map = [];
        $ip_map   = [];
        // Namen, unter denen ein Host laut Tag nt:lldp auf dem DRAHT auftritt.
        // Der Name in Zabbix und der ausgesendete Name sind zwei Dinge, und wo
        // sie auseinanderlaufen, melden die Nachbarn etwas, das es in Zabbix
        // nicht gibt: ein Geist neben dem Host, den er meint. Eigene Map, damit
        // ein erklaerter Name einen ECHTEN Namen nie verdraengt.
        $alias_map = [];
        // Aliase, die eine MAC sind, zusaetzlich in kanonischer Form. Ein Tag
        // nt:lldp traegt die MAC in einer Schreibweise, der Nachbar meldet sie
        // in einer anderen (Issue #24).
        $alias_mac_map = [];
        foreach ($hosts as $hid => $h) {
            $name_map[strtolower($h['host'])] = $hid;
            $name_map[strtolower($h['name'])] = $hid;
            foreach ($h['nt_aliases'] ?? [] as $alias) {
                $alias = strtolower(trim((string) $alias));
                if ($alias !== '') {
                    $alias_map[$alias][(string) $hid] = $hid;
                    // Ist der Alias eine MAC, in kanonischer Form gegenlegen —
                    // sonst matcht "aa:bb:cc:dd:ee:ff" den Nachbarn "aa bb cc dd
                    // ee ff" nicht, obwohl es dasselbe Geraet ist (Issue #24).
                    $alias_mac = self::macForm($alias);
                    if ($alias_mac !== null) {
                        $alias_mac_map[$alias_mac][(string) $hid] = $hid;
                    }
                }
            }
            foreach ($h['interfaces'] ?? [] as $iface) {
                if (!empty($iface['ip'])) {
                    // KANDIDATENLISTE, nicht Ueberschreiben. Dieselbe private
                    // Adresse kommt bei mehreren Kunden vor — 192.168.1.1 steht
                    // in jedem zweiten Netz. Bis 5.3.1 gewann hier der zuletzt
                    // eingelesene Host, still: der Melder bekam eine Kante zu
                    // einem fremden Mandanten, mit 60 Punkten Sicherheit und
                    // ohne einen Hinweis im Qualitaets-Tab. Gemeldet von einem
                    // Dienstleister mit mehreren Kunden auf einer Karte (#14).
                    $ip_map[$iface['ip']][(string) $hid] = $hid;
                }
            }
        }
        // Kurzform der erklaerten Namen: ein Nachbar kann denselben Namen mit
        // einer anderen Domain melden als der, die im Tag steht.
        $alias_short_map = [];
        foreach ($alias_map as $alias => $hids) {
            $kurz = explode('.', (string) $alias)[0];
            foreach ($hids as $ahid) {
                $alias_short_map[$kurz][(string) $ahid] = $ahid;
            }
        }

        // Einen erklaerten Namen auf EINEN Host aufloesen. Gleiche Regel wie bei
        // der IP: mehrere Anspruchsteller heisst keine Kante, sondern eine
        // Meldung im Qualitaets-Tab. Zwei Hosts, die denselben Namen fuer sich
        // beanspruchen, sind ein Konfigurationsfehler, und ihn zu raten hiesse,
        // die Haelfte der Faelle falsch zu zeichnen.
        $aliasTreffer = static function (string $name, bool $kurz = false)
                use ($alias_map, $alias_short_map): array {
            $name = strtolower($name);
            $kandidaten = $kurz
                ? ($alias_short_map[explode('.', $name)[0]] ?? [])
                : ($alias_map[$name] ?? []);
            if (count($kandidaten) === 1) {
                return [reset($kandidaten), null];
            }
            if (count($kandidaten) > 1) {
                return [null, array_values($kandidaten)];
            }
            return [null, null];
        };

        // Eine IP auf EINEN Host aufloesen. Gibt [hostid, null] bei genau einem
        // Kandidaten, [null, [hostids]] bei mehreren und [null, null] wenn die
        // Adresse unbekannt ist. Mehrdeutig heisst: keine Kante. Dieselbe Regel
        // wie beim Kurznamen — eine falsche Kante ist schlimmer als eine
        // fehlende, weil sie wie eine Messung aussieht.
        $ipTreffer = static function (string $ip) use ($ip_map): array {
            $kandidaten = $ip_map[$ip] ?? [];
            if (count($kandidaten) === 1) {
                return [reset($kandidaten), null];
            }
            if (count($kandidaten) > 1) {
                return [null, array_values($kandidaten)];
            }
            return [null, null];
        };

        // Short-Name-Map einmal vorberechnen statt pro Edge linear durch
        // alle name_map-Eintraege zu iterieren. Bei 500 Hosts × 500 LLDP-
        // Neighbors war das vorher 250k Vergleiche.
        // (string) ist Pflicht, kein Zierrat: PHP macht aus einem numerischen
        // Array-Schluessel ein int. Ein Host, der schlicht "192" oder "42"
        // heisst, liefert hier also eine Zahl, und explode() wirft unter PHP 8
        // einen TypeError — die Karte waere eine weisse Seite. Gefunden beim
        // Test zur doppelt vergebenen IP, nicht im Feld.
        $short_name_map = [];   // short → [hid, ...]
        foreach ($name_map as $mapped_name => $mapped_hid) {
            $short = explode('.', (string) $mapped_name)[0];
            $short_name_map[$short][$mapped_hid] = true;
        }

        $edges          = [];
        // Host pair "a-b" => list of edge indices. One entry per physical
        // link: a LAG or a set of parallel cables is SEVERAL edges between
        // the same two hosts, not one. See findMember().
        $seen_edges     = [];
        // Per edge index: hostid => [port key => true], and the set of
        // "reporter|protocol" that already reported it. Internal only.
        $member_keys    = [];
        $member_rep     = [];
        $lldp_unmatched = [];

        // Capabilities der GETROFFENEN Nachbarn: hostid → ['Bridge','Router',…].
        //
        // Bisher wurden die nur fuer Ghosts ausgewertet. Sie sind aber auch fuer
        // ueberwachte Hosts die beste Antwort auf "was ist das Geraet?" — und
        // zwar eine herstellerunabhaengige: IEEE 802.1AB, das Geraet sagt es
        // selbst. Eine Keyword-Liste pro Hersteller waere die Alternative, und
        // die veraltet schneller als man sie pflegt (allein Cisco hat neun
        // Templates, davon zwei Server).
        //
        // Gemeldet wird immer vom NACHBARN, nie vom Geraet selbst: Switch A
        // sagt, was B ist. Ein Geraet ohne ueberwachten Nachbarn taucht hier
        // deshalb nicht auf — dafuer gibt es die schwaechere Stufe "spricht
        // ueberhaupt LLDP".
        $host_caps = [];
        // LLDP-Quality-Sammlung: pro Host-Reporter detailliertere Statistik
        // fuer den Quality-Tab. Vereinheitlicht 4 Kategorien:
        //   matched / unmatched / ambiguous / self
        // Strukturierte Liste plus aggregat: { hostid → { matched: N, unmatched: [{raw,src}],
        //   ambiguous: [{raw,src,candidates:[hid]}], self_loops: N } }
        $lldp_quality = [];   // hostid → counters + lists
        $ensureQ = function($hid) use (&$lldp_quality) {
            if (!isset($lldp_quality[$hid])) {
                $lldp_quality[$hid] = ['matched' => 0, 'unmatched' => [], 'ambiguous' => [], 'self' => 0];
            }
        };

        // Cleanup-Helper fuer Vendor-spezifische Neighbor-Strings:
        //   Cisco IP-Phones: "SEP00112233AABB" → enthaelt MAC, kein Host-Match
        //   Cisco APs:       "AP-corp-01.example.com(JAFXXXXXXX)" → Serial in Klammern
        //   HP/Aruba:        "ProCurve_Switch_2530-24G" → manchmal SysDescr statt SysName
        //   Ubiquiti:        "UAP-AC-PRO" oder "ubnt-12345"
        //   reverse-DNS:     "ip-10-0-0-5.eu-central-1.compute.internal"
        // Wir reduzieren auf den ersten "echten" Token vor Leerzeichen/Klammer.
        $cleanNeighbor = static function(string $raw): string {
            $s = trim($raw);
            // Vor erstem Leerzeichen abschneiden ("hostname Description...")
            $sp = strpos($s, ' ');  if ($sp !== false) $s = substr($s, 0, $sp);
            // Vor offener Klammer abschneiden ("hostname(serial)")
            $br = strpos($s, '(');  if ($br !== false) $s = substr($s, 0, $br);
            // Trailing-Punkte (FQDN-Wurzel) entfernen
            $s = rtrim($s, '.');
            return trim($s);
        };

        // ── Durchgang 1: jede gemeldete Zeile einem Host zuordnen ─────────────
        //
        // ZWEI DURCHGAENGE STATT EINEM, seit Nachbarn auch ueber MAC und Port
        // aufgeloest werden. Beides braucht das GESAMTBILD: welche Chassis-ID
        // zu welchem Host gehoert, weiss man erst, wenn ein anderer Melder
        // denselben Host mit Namen UND Chassis-ID genannt hat — und welcher
        // Host am anderen Ende eines Kabels steckt, erst, wenn dessen eigene
        // Meldung gelesen ist. Beides kann in $lldp_raw spaeter kommen.
        $rows = [];
        foreach ($lldp_raw as $item) {
            // Wert kann komma-separierte Liste sein: "hv-01,SW-CORE-01".
            // CDP kann auch "\n"-separiert oder mit Pipe kommen.
            $neighbors = preg_split('/[,\n\r\|]+/', $item['lastvalue']);
            foreach ($neighbors as $neighbor_full) {
                // 0. Exact-Match auf den ROHEN Wert zuerst — SysNames/Visible-
                // Names mit Leerzeichen ("Core Switch 1") matchten bis v4.21.1
                // exakt; cleanNeighbor() wuerde sie am Leerzeichen zerschneiden
                // (Regression). Cleanup nur als Fallback fuer Vendor-Suffixe.
                $neighbor_full = trim((string) $neighbor_full);
                if ($neighbor_full === '') continue;
                $match_kind = '';
                $ip_mehrdeutig = null;
                $alias_mehrdeutig = null;
                $rhid = $name_map[strtolower($neighbor_full)] ?? null;
                if ($rhid) $match_kind = 'exact';
                if (!$rhid) {
                    [$treffer, $mehrere] = $aliasTreffer($neighbor_full);
                    if ($treffer !== null) {
                        $rhid = $treffer;
                        $match_kind = 'alias';
                    } elseif ($mehrere !== null) {
                        $alias_mehrdeutig = $mehrere;
                    }
                }
                if (!$rhid) {
                    [$treffer, $mehrere] = $ipTreffer($neighbor_full);
                    if ($treffer !== null) {
                        $rhid = $treffer;
                        $match_kind = 'ip';
                    } elseif ($mehrere !== null) {
                        $ip_mehrdeutig = $mehrere;
                    }
                }

                // MAC STATT NAME. Manche Geraete nennen ihren Nachbarn nicht
                // beim Namen, sondern bei seiner Basis-MAC — als Bytefolge, die
                // Zabbix als "02 5E 10 00 00 01" liefert. cleanNeighbor() schnitt
                // die am ersten Leerzeichen ab, uebrig blieb das erste Byte.
                // Gemeldet aus dem Feld: ein Geisterknoten aus zwei Hex-Ziffern
                // mit denselben Kanten wie der Core-Switch. Schlimmer als der falsche Name war die Folge:
                // ALLE Geraete, deren MAC mit demselben Byte beginnt, fielen in
                // EINEN Geist zusammen — ein Verteiler, den es nicht gibt, mit
                // Kanten zu Switches, die nichts miteinander zu tun haben.
                $mac = $rhid ? null : self::macForm($neighbor_full);

                // OPAKE HEX-ID, DIE KEINE MAC IST. Eine CDP Device-ID kann eine
                // leerzeichengetrennte Hex-Folge sein, die NICHT sechs Byte lang
                // ist (z.B. fuenf: "01 02 03 04 05"). macForm() oben nimmt nur
                // 6-Byte-Formen, also faellt so eine Folge sonst in cleanNeighbor()
                // und wird am ersten Leerzeichen auf "01" gekuerzt — und trifft
                // unten als Kurzname einen fremden Host namens "01". Schlimmer:
                // mehrere solche IDs fielen zu EINEM Geist "01" zusammen, demselben
                // Phantom-Verteiler wie beim MAC-Erstbyte oben. Darum die
                // vollstaendige Beobachtung behalten und die Namens-Fallbacks
                // ueberspringen; ein exakter Treffer auf den vollen Rohwert (Stufe 0
                // oben) bleibt moeglich. Gefunden im Liberamente-Fork (mmajer, PR #7).
                $opaque_hex = $mac === null
                    && preg_match('/^(?:[0-9a-f]{2}\s+)+[0-9a-f]{2}$/iD', $neighbor_full) === 1;

                $neighbor_raw = $rhid ? $neighbor_full
                    : (($mac !== null || $opaque_hex) ? ($mac ?? $neighbor_full) : $cleanNeighbor($neighbor_full));
                if ($neighbor_raw === '') continue;
                $lldp_val = strtolower($neighbor_raw);

                // Eine MAC ist kein Name: die Namensstufen 1-3 duerfen sie
                // nicht sehen. Ein Host, der zufaellig "02" heisst, waere sonst
                // ein Kurznamen-Treffer.
                $ambiguous_candidates = null;
                // MAC-Alias: der Nachbar meldet eine MAC, und ein nt:lldp-Tag
                // traegt dieselbe MAC in anderer Schreibweise. Der Rohtext-
                // Vergleich oben hat sie verfehlt; hier gegen die kanonische
                // Form, bevor der Namens-Zweig die MAC ganz aussperrt (#24).
                if (!$rhid && $mac !== null && self::macUsable($mac)) {
                    $mac_kandidaten = $alias_mac_map[$mac] ?? [];
                    if (count($mac_kandidaten) === 1) {
                        $rhid = reset($mac_kandidaten);
                        $match_kind = 'alias';
                    } elseif (count($mac_kandidaten) > 1) {
                        $alias_mehrdeutig = array_values($mac_kandidaten);
                    }
                }
                if ($mac === null && !$opaque_hex) {
                    // 1. Exakter Match gegen cleaned host/visiblename/lowercase
                    if (!$rhid) {
                        $rhid = $name_map[$lldp_val] ?? null;
                        if ($rhid) $match_kind = 'exact_clean';
                    }

                    // 1b. Erklaerter Name, jetzt gegen die bereinigte Form —
                    //     ein Nachbar kann den Namen mit Domain melden.
                    if (!$rhid) {
                        [$treffer, $mehrere] = $aliasTreffer($neighbor_raw);
                        if ($treffer !== null) {
                            $rhid = $treffer;
                            $match_kind = 'alias';
                        } elseif ($mehrere !== null) {
                            $alias_mehrdeutig = $mehrere;
                        }
                    }

                    // 1c. Erklaerter Name als Kurzform — der Nachbar meldet
                    //     denselben Namen mit einer anderen Domain.
                    if (!$rhid && $alias_mehrdeutig === null) {
                        [$treffer, $mehrere] = $aliasTreffer($neighbor_raw, true);
                        if ($treffer !== null) {
                            $rhid = $treffer;
                            $match_kind = 'alias';
                        } elseif ($mehrere !== null) {
                            $alias_mehrdeutig = $mehrere;
                        }
                    }

                    // 2. IP-Match (auch falls Klammern/Praefix entfernt wurden)
                    if (!$rhid) {
                        [$treffer, $mehrere] = $ipTreffer($neighbor_raw);
                        if ($treffer !== null) {
                            $rhid = $treffer;
                            $match_kind = 'ip';
                        } elseif ($mehrere !== null) {
                            $ip_mehrdeutig = $mehrere;
                        }
                    }

                    // 2b. reverse-DNS-Pattern wie "ip-10-0-0-5" oder "host-10-0-0-5"
                    //     → extrahiere die IP und versuche IP-Match
                    if (!$rhid && preg_match('/(?:^|[-_])(\d{1,3}-\d{1,3}-\d{1,3}-\d{1,3})/', $lldp_val, $mm)) {
                        $extracted_ip = str_replace('-', '.', $mm[1]);
                        [$treffer, $mehrere] = $ipTreffer($extracted_ip);
                        if ($treffer !== null) {
                            $rhid = $treffer;
                            $match_kind = 'ip_derived';
                        } elseif ($mehrere !== null) {
                            $ip_mehrdeutig = $mehrere;
                        }
                    }

                    // 3. Short-Hostname (O(1)-Lookup via Map) — unique vs ambiguous tracken
                    //
                    // Eine mehrdeutige IP bricht hier ab: "192.168.1.10" wuerde
                    // sonst auf den Kurznamen "192" zurueckfallen und bei einem
                    // Host dieses Namens zufaellig treffen.
                    if (!$rhid && $alias_mehrdeutig !== null) {
                        $ambiguous_candidates = $alias_mehrdeutig;
                    }
                    if (!$rhid && $ambiguous_candidates === null && $ip_mehrdeutig !== null) {
                        $ambiguous_candidates = $ip_mehrdeutig;
                    }
                    if (!$rhid && $ambiguous_candidates === null) {
                        $lldp_short = explode('.', $lldp_val)[0];
                        $candidates = $short_name_map[$lldp_short] ?? [];
                        if (count($candidates) === 1) {
                            $rhid = array_key_first($candidates);
                            $match_kind = 'short';
                        } elseif (count($candidates) > 1) {
                            // Ambiguous: Short-Name matched mehrere Hosts → fuer
                            // Quality-Tab merken, aber nicht als Edge anlegen
                            // (sonst zufaellige Zuordnung).
                            $ambiguous_candidates = array_keys($candidates);
                        }
                    }
                }

                if (!$rhid && $ambiguous_candidates === null) {
                    $ambiguous_candidates = $alias_mehrdeutig ?? $ip_mehrdeutig;
                }

                // #14 Punkt 4: Proxy-Tie-Breaker. Mehrere Kandidaten heissen
                // sonst "keine Kante" — dieselbe private Adresse und derselbe
                // Kurzname kommen bei mehreren Mandanten auf EINER Karte vor
                // (192.168.1.1 steht in jedem zweiten Netz). Ein LLDP-Nachbar
                // ist aber physisch benachbart und damit fast immer am SELBEN
                // Standort = hinter demselben Proxy wie der Melder. Teilt GENAU
                // EIN Kandidat den Proxy des Melders, ist er gemeint; sonst
                // bleibt es mehrdeutig. Laeuft NUR hier, im Mehrdeutigkeitsfall:
                // ein eindeutiger Treffer (auch ueber Proxy-Grenzen, etwa Core
                // am Server zu Edge hinter Proxy) ist oben laengst als $rhid
                // gesetzt und kommt nie an. Nur EINGRENZEN, nie erfinden — das
                // Ergebnis ist immer einer der uebergebenen Kandidaten. Gemeldet
                // von einem Dienstleister mit mehreren Kunden auf einer Karte.
                if (!$rhid && $ambiguous_candidates !== null) {
                    $proxy_hid = self::proxyTieBreak(
                        $ambiguous_candidates, (string) $item['hostid'], $hosts);
                    if ($proxy_hid !== null) {
                        $rhid = $proxy_hid;
                        $match_kind = 'proxy';
                        $ambiguous_candidates = null;
                    }
                }

                $rid = $item['hostid'];
                $rows[] = [
                    'item'      => $item,
                    'rid'       => $rid,
                    'rhid'      => $rhid,
                    'match'     => $match_kind,
                    'raw'       => $neighbor_raw,
                    'mac'       => $mac !== null,
                    'ambiguous' => $ambiguous_candidates,
                    'ctx'       => self::portContext($item, (string) $rid, $lldp_ports, $port_names, $lldp_local),
                ];
            }
        }

        self::resolveByChassis($rows, $lldp_meta, $host_self_mac);
        self::resolveByMgmtIp($rows, $lldp_meta, $ip_map);
        self::resolveByPort($rows, $port_names);

        // ── Durchgang 2: Kanten, Qualitaet, Geister ───────────────────────────
        foreach ($rows as $row) {
            $item                 = $row['item'];
            $rid                  = $row['rid'];
            $rhid                 = $row['rhid'];
            $match_kind           = $row['match'];
            $neighbor_raw         = $row['raw'];
            $ambiguous_candidates = $row['ambiguous'];
            [$idx, $port, $port_idx, $remote_port, $local_proven] = $row['ctx'];
            $src = $item['src'] ?? 'other';
            $ensureQ($rid);
            if (!$rhid) {
                if ($ambiguous_candidates !== null) {
                    $lldp_quality[$rid]['ambiguous'][] = [
                        'raw' => $neighbor_raw, 'src' => $src, 'candidates' => $ambiguous_candidates
                    ];
                } else {
                    // Zusatzangaben mitgeben, sofern das Template sie
                    // liefert. Ueber denselben SNMPINDEX wie der SysName —
                    // dieselbe Nachbar-Zeile in der lldpRemTable.
                    $entry = ['raw' => $neighbor_raw, 'src' => $src];
                    // DER PORT, AN DEM DER GEIST HAENGT.
                    //
                    // Das ist die Frage, wegen der ein Nutzer dieses Modul
                    // ueberhaupt gesucht hat: ein Access Point ist tot und
                    // soll per PoE neu gestartet werden — an welchem Port?
                    // Gerade die interessanten Geraete sind oft keine
                    // Zabbix-Hosts.
                    //
                    // $port (Port am MELDER — dort muss man hin) und
                    // $remote_port (der Port, den der Nachbar selbst nennt)
                    // stehen hier schon im Geltungsbereich, aus $row['ctx'].
                    // Sie wurden nur nie weitergegeben: ohne aufgeloesten Host
                    // entsteht keine Kante, auf der sie sonst landen koennten.
                    if ($port !== '') {
                        $entry['port'] = $port;
                    }
                    if ($remote_port !== '') {
                        $entry['remote_port'] = $remote_port;
                    }
                    $midx  = HostMetadata::ifaceParam($item['key_']);
                    if ($midx !== '' && isset($lldp_meta[$rid][$midx])) {
                        $m = $lldp_meta[$rid][$midx];
                        if (($m['desc'] ?? '') !== '') {
                            // Auf eine Zeile kuerzen: SysDesc ist bei Cisco &
                            // Co. ein mehrzeiliger Absatz mit Copyright und
                            // Compile-Datum. Fuer "was ist das?" reicht der
                            // Anfang, und der Rest blaeht die Antwort auf.
                            $entry['desc'] = mb_substr(trim(preg_replace('/\s+/u', ' ', $m['desc'])), 0, 120);
                        }
                        if (($m['chassis'] ?? '') !== '') {
                            $entry['chassis'] = mb_substr(trim($m['chassis']), 0, 64);
                        }
                        // Management-IP, die der Nachbar per LLDP ausstrahlt.
                        // Bei einem GEIST die wertvollste Angabe: ohne Host
                        // kennt das Modul sonst keine Adresse. Die Karte zeigt
                        // sie im Detail-Panel, und "Host anlegen" fuellt damit
                        // ein SNMP-Interface vor — aus dem toten Namen wird ein
                        // abfragbares Geraet. 45 = Platz fuer eine IPv6.
                        if (($m['mgmt_ip'] ?? '') !== '') {
                            $entry['mgmt_ip'] = mb_substr(trim($m['mgmt_ip']), 0, 45);
                        }
                        $caps = self::decodeCaps($m['caps'] ?? '');
                        if ($caps) {
                            $entry['caps'] = $caps;
                        }
                    }
                    $lldp_quality[$rid]['unmatched'][] = $entry;
                    $lldp_unmatched[] = $neighbor_raw . ' (from hostid=' . $rid . ', src=' . $src . ')';
                }
                continue;
            }
            // (string)-Vergleich, NICHT ===.
            //
            // $hosts kommt aus API::Host()->get([...'preservekeys' => true]),
            // und PHP normalisiert numerische Array-Schluessel zu int. $rhid
            // ist damit 10084, waehrend $rid = $item['hostid'] der rohe
            // API-String "10084" ist. Ein striktes === war immer falsch:
            // der Self-Loop wurde nie erkannt, ein Host der sich selbst
            // meldet bekam eine echte Schleifen-Kante, und die "self"-Spalte
            // im LLDP-Q-Tab stand auf JEDER Installation auf null.
            //
            // Im Test faellt das nicht auf, weil die Host-IDs dort
            // 'h1'/'aruba' heissen — nicht numerisch, also keine
            // Normalisierung, also stimmen die Typen zufaellig ueberein.
            if ((string) $rhid === (string) $rid) {
                // Self-Loop ignorieren (Host meldet sich selbst als Nachbarn)
                $lldp_quality[$rid]['self']++;
                continue;
            }
            $lldp_quality[$rid]['matched']++;

            // Capabilities des getroffenen Nachbarn merken — gleiche
            // Zeile der lldpRemTable wie der SysName, also gleicher Index.
            // Erster Melder gewinnt: sehen zwei Switches dasselbe Geraet,
            // sind die Angaben identisch; waeren sie es nicht, ist die
            // erste so gut wie jede andere.
            if (!isset($host_caps[$rhid])) {
                $cidx = HostMetadata::ifaceParam($item['key_']);
                if ($cidx !== '' && isset($lldp_meta[$rid][$cidx]['caps'])) {
                    $c = self::decodeCaps($lldp_meta[$rid][$cidx]['caps']);
                    if ($c) {
                        $host_caps[$rhid] = $c;
                    }
                }
            }

            // §3b Per-Link-Traffic am lokalen Port des Reporters. Setzt
            // lldpRemLocalPortNum == ifIndex voraus (auf Aruba/ProCurve 1:1);
            // passt es nicht, gibt es schlicht keinen Treffer → keine Metrik.
            // Nicht mehr nur an $port_traffic gebunden: Errors und Discards
            // koennen vorliegen, wo kein Traffic-Item existiert, und
            // umgekehrt. Frueher fiel dann alles weg, weil der Traffic den
            // Einstieg bildete.
            // ACHTUNG: ab hier der INDEX, nicht das Label. Seit der Port
            // einen Namen tragen kann, sind die beiden verschieden — und
            // port_traffic/-speed/-errors sind nach ifIndex gekeyt. Mit dem
            // Label gesucht faende man nichts mehr, und zwar still: es gaebe
            // schlicht keine Per-Link-Metrik mehr.
            $pidx = $port_idx ?? $port;
            $my_metrics = null;
            if ($pidx !== '') {
                if (isset($port_traffic[$rid][$pidx])) {
                    $pt = $port_traffic[$rid][$pidx];
                    $my_metrics = ['in' => round($pt['in']), 'out' => round($pt['out'])];
                }
                if (isset($port_speed[$rid][$pidx]) && $port_speed[$rid][$pidx] > 0) {
                    $my_metrics ??= [];
                    $my_metrics['speed'] = round($port_speed[$rid][$pidx]);
                }
                // Errors/Discards AN DIESEM PORT — nicht die Host-Summe.
                // Der Unterschied ist der ganze Punkt: ein Switch mit einem
                // defekten Uplink traegt sonst an jeder seiner Kanten
                // dieselbe Fehlerrate.
                if (isset($port_errors[$rid][$pidx])) {
                    $my_metrics ??= [];
                    $my_metrics['errors'] = round((float) $port_errors[$rid][$pidx], 3);
                }
                if (isset($port_discards[$rid][$pidx])) {
                    $my_metrics ??= [];
                    $my_metrics['discards'] = round((float) $port_discards[$rid][$pidx], 3);
                }
                // Zustand DIESES Ports. Die Kantenfarbe soll sich daran halten
                // und nicht an der Hostsumme ueber alle Interfaces.
                if (isset($port_status[$rid][$pidx])) {
                    $my_metrics ??= [];
                    $my_metrics['down'] = (bool) $port_status[$rid][$pidx];
                }
                // Wie lange dieser Link schon steht (Sekunden) — aus
                // sysUpTime - ifLastChange, in MetricExtractor berechnet.
                if (isset($port_uptime[$rid][$pidx])) {
                    $my_metrics ??= [];
                    $my_metrics['uptime'] = (int) $port_uptime[$rid][$pidx];
                }
                // STP-Zustand DIESES Ports (dot1dStpPortState, Item nt.if.stp[ifIndex]).
                // blocking(2) heisst: der Link traegt zwar LLDP und meldet ifOperStatus
                // "up", LEITET aber nicht weiter -- eine per Spanning-Tree geblockte
                // Redundanz. Nur so laesst sich ein geblockter Pfad von einem aktiven
                // unterscheiden; das Frontend dimmt/strichelt die Kante danach.
                if (isset($port_stp[$rid][$pidx])) {
                    $my_metrics ??= [];
                    $my_metrics['stp'] = (int) $port_stp[$rid][$pidx];
                }
            }

            // UniFi-Kante (uplink.id): sie traegt KEINEN lokalen Port — die
            // Controller-API nennt nur das Eltern-GERAET —, also fand der
            // ifIndex-Pfad oben keine Metrik. Stattdessen den geraeteweiten
            // Uplink-Durchsatz des Melders anhaengen (uplink.rx/tx, schon bit/s):
            // rx = empfangen = in, tx = gesendet = out. Ehrlich der Durchsatz des
            // Kindes ueber seinen Uplink, NICHT ein Per-Port-Wert (den gibt die
            // API nicht her). Kein speed/cap -> die Weathermap faerbt diese Kante
            // nicht nach Auslastung, zeigt aber den Durchsatz. Nur, wenn der
            // ifIndex-Pfad nichts fand (sonst gewinnt die echte Port-Metrik).
            if ($src === 'unifi' && isset($uplink_rate[$rid])
                    && !isset($my_metrics['in']) && !isset($my_metrics['out'])) {
                $ur = $uplink_rate[$rid];
                $my_metrics ??= [];
                $my_metrics['in']  = round((float) ($ur['in'] ?? 0));
                $my_metrics['out'] = round((float) ($ur['out'] ?? 0));
            }

            // Den gemeldeten Nachbar-Port auf ein Interface DES NACHBARN
            // aufloesen. Gelingt es, hat die Kante Messwerte an beiden
            // Enden — und die Aufloesung belegt zugleich, dass der
            // gemeldete Port auf dem vermuteten Host existiert.
            $far_metrics = null;
            $port_match  = '';
            $fidx        = '';
            if ($remote_port !== '' && !empty($port_names[$rhid])) {
                $auf = self::resolveRemotePort($remote_port, $port_names[$rhid]);
                if ($auf !== null) {
                    [$fidx, $port_match] = $auf;
                    if (isset($port_traffic[$rhid][$fidx])) {
                        $ft = $port_traffic[$rhid][$fidx];
                        $far_metrics = ['in' => round($ft['in']), 'out' => round($ft['out'])];
                    }
                    if (isset($port_speed[$rhid][$fidx]) && $port_speed[$rhid][$fidx] > 0) {
                        $far_metrics ??= [];
                        $far_metrics['speed'] = round($port_speed[$rhid][$fidx]);
                    }
                    if (isset($port_errors[$rhid][$fidx])) {
                        $far_metrics ??= [];
                        $far_metrics['errors'] = round((float) $port_errors[$rhid][$fidx], 3);
                    }
                    if (isset($port_discards[$rhid][$fidx])) {
                        $far_metrics ??= [];
                        $far_metrics['discards'] = round((float) $port_discards[$rhid][$fidx], 3);
                    }
                    if (isset($port_status[$rhid][$fidx])) {
                        $far_metrics ??= [];
                        $far_metrics['down'] = (bool) $port_status[$rhid][$fidx];
                    }
                    if (isset($port_uptime[$rhid][$fidx])) {
                        $far_metrics ??= [];
                        $far_metrics['uptime'] = (int) $port_uptime[$rhid][$fidx];
                    }
                    // STP auch am FERNEN Ende: meldet nur der Nachbar den
                    // blocking-Port (asymmetrische Discovery), stuende die Kante
                    // sonst trotzdem als aktiv da -- _isStpBlocked prueft beide Enden.
                    if (isset($port_stp[$rhid][$fidx])) {
                        $far_metrics ??= [];
                        $far_metrics['stp'] = (int) $port_stp[$rhid][$fidx];
                    }
                    // Der Name, den der Nachbar SELBST fuer diesen Port fuehrt,
                    // schlaegt den angekuendigten Text: "Gi1/0/9" ist brauchbarer
                    // als "Port 9", und es ist seine eigene Auskunft statt der des
                    // Gegenuebers.
                    if (($port_names[$rhid][$fidx] ?? '') !== '') {
                        $remote_port = self::capLabel((string) $port_names[$rhid][$fidx]);
                    }
                }
            }

            $pair = [(string) $rid, (string) $rhid];
            sort($pair);
            $edge_key = implode('-', $pair);
            // Obergrenze NUR fuer NEUE Kanten. Der Merge-Zweig unten
            // ergaenzt eine bereits bekannte Kante um Quelle, Ports und
            // Metrik — das kostet keinen nennenswerten Speicher und macht
            // die Kanten, die wir behalten, VOLLSTAENDIGER. Hier
            // abzubrechen wuerde also nichts sparen und stattdessen
            // halbfertige Kanten hinterlassen.
            // $local_proven: lokaler ifIndex nur bei CDP bewiesen. $fidx stammt
            // aus resolveRemotePort und ist damit immer ein bewiesener ifIndex
            // des Nachbarn — beide fuettern den p:-Key (siehe portKeys/findMember).
            $lkeys = self::portKeys($port, $port_idx, $local_proven);
            $rkeys = self::portKeys($remote_port, $fidx, $fidx !== '');
            $eidx  = self::findMember($seen_edges[$edge_key] ?? [], $member_keys, $member_rep,
                                      (string) $rid, (string) $rhid, $src, $lkeys, $rkeys);
            if ($eidx === null && count($edges) >= self::MAX_EDGES) {
                self::$truncated++;
                continue;
            }
            if ($eidx === null) {
                $eidx = count($edges);
                $seen_edges[$edge_key][] = $eidx;
                $member_keys[$eidx] = [(string) $rid => $lkeys, (string) $rhid => $rkeys];
                $member_rep[$eidx]  = [(string) $rid . '|' . $src => true];
                // ports: lokaler Port am Reporter-Ende + Remote-Port am
                // Nachbar-Ende. Meldet die Gegenseite dieselbe Edge, ergaenzt
                // der Merge-Zweig unten ihre Sicht (first-wins).
                $ports = [];
                if ($port !== '')        $ports[(string) $rid]  = $port;
                if ($remote_port !== '') $ports[(string) $rhid] = $remote_port;
                $edges[] = ['id' => 'e'.count($edges), 'from' => $rid,
                            'to' => $rhid, 'iface' => $item['key_'],
                            'src' => [$src => true],
                            // WER die Kante gemeldet hat, nicht nur DASS sie
                            // gemeldet wurde. Siehe den Kommentar am Ende der
                            // Schleife: daraus faellt die Unterscheidung
                            // "beidseitig bestaetigt" gegen "einseitig".
                            'reporters' => [(string) $rid => true],
                            'match' => $match_kind,
                            'port_match' => $port_match,
                            'ports' => $ports,
                            // Der ifIndex des Reporter-Ports. Das LABEL
                            // kann sich aendern, ohne dass jemand ein Kabel
                            // angefasst hat — faellt das ifName-Item aus,
                            // steht dort wieder die nackte Zahl. Der Index
                            // ist stabil und deshalb die richtige Groesse
                            // fuer den Vergleich zweier Staende.
                            'port_idx' => $port_idx !== '' ? [(string) $rid => $port_idx] : [],
                            'port_metrics' => array_filter([
                                (string) $rid  => $my_metrics,
                                (string) $rhid => $far_metrics,
                            ], static fn($v) => $v !== null)];
            } else {
                // Edge schon bekannt (z.B. von LLDP) — Source/Ports/Metrik
                // ergaenzen, wenn jetzt CDP oder die Gegenseite dieselbe
                // Verbindung meldet (merge-Logik, first-wins pro Feld).
                $member_keys[$eidx][(string) $rid]  = ($member_keys[$eidx][(string) $rid] ?? []) + $lkeys;
                $member_keys[$eidx][(string) $rhid] = ($member_keys[$eidx][(string) $rhid] ?? []) + $rkeys;
                $member_rep[$eidx][(string) $rid . '|' . $src] = true;
                // Dieser Zweig WUSSTE schon immer, dass die Kante ein
                // zweites Mal gemeldet wird — er hat es nur nie
                // aufgeschrieben. Genau hier entsteht die Bestaetigung.
                $edges[$eidx]['reporters'][(string) $rid] = true;
                // Beste Match-Art gewinnt, nicht die erste: melden beide
                // Seiten, hat womoeglich nur eine den Namen exakt getroffen
                // — und dann ist die Kante so sicher wie ihr BESTER Beleg,
                // nicht so unsicher wie ihr schlechtester.
                if (self::matchRank($match_kind) > self::matchRank($edges[$eidx]['match'] ?? '')) {
                    $edges[$eidx]['match'] = $match_kind;
                }
                if (!isset($edges[$eidx]['src'][$src])) {
                    $edges[$eidx]['src'][$src] = true;
                }
                // Der EIGENE lokale Port ueberschreibt, was die Gegenseite
                // ueber ihn behauptet hat. Bisher gewann, was zuerst eintraf —
                // auf einer Kante stand dann "29" (roher ifIndex des Melders)
                // und "Port 9" (Text des Nachbarn), und es sah aus, als kenne
                // das Modul nur eine Seite. Gemeldet mit Screenshot.
                // Seit es mehrere Kanten je Hostpaar gibt, ist "die Kante"
                // aber nicht mehr eindeutig: findMember() ordnet in Regel 3
                // zu, OHNE die Ports vergleichen zu koennen. Traegt die Kante
                // fuer uns bereits einen anderen eigenen ifIndex, ist das ein
                // anderes Kabel desselben Buendels — und das Ueberschreiben
                // wuerde unser Label auf das falsche Mitglied stempeln.
                // Indizes vergleichen sich verlaesslich, Labels nicht; ohne
                // Index auf einer der beiden Seiten bleibt es deshalb beim
                // bereits belegten Namen.
                $eigen_idx = (string) ($edges[$eidx]['port_idx'][(string) $rid] ?? '');
                $selber_port = $eigen_idx === '' || $eigen_idx === $port_idx;
                if ($port !== '' && $selber_port) {
                    $edges[$eidx]['ports'][(string) $rid] = $port;
                }
                if ($port_idx !== '' && !isset($edges[$eidx]['port_idx'][(string) $rid])) {
                    $edges[$eidx]['port_idx'][(string) $rid] = $port_idx;
                }
                if ($remote_port !== '' && !isset($edges[$eidx]['ports'][(string) $rhid])) {
                    $edges[$eidx]['ports'][(string) $rhid] = $remote_port;
                }
                if ($my_metrics !== null && !isset($edges[$eidx]['port_metrics'][(string) $rid])) {
                    $edges[$eidx]['port_metrics'][(string) $rid] = $my_metrics;
                }
                if ($far_metrics !== null && !isset($edges[$eidx]['port_metrics'][(string) $rhid])) {
                    $edges[$eidx]['port_metrics'][(string) $rhid] = $far_metrics;
                }
                // Ein EXAKTER Porttreffer schlaegt einen normalisierten.
                if ($port_match === 'exact'
                        || ($port_match === 'normalized' && ($edges[$eidx]['port_match'] ?? '') === '')) {
                    $edges[$eidx]['port_match'] = $port_match;
                }
            }
        }
        // src-Map zu sortierter Liste konvertieren fuers Frontend ("lldp", "cdp")
        //
        // Dasselbe fuer reporters — und daraus 'confirmed'. Eine Kante gilt als
        // beidseitig bestaetigt, wenn BEIDE Endpunkte einander gemeldet haben.
        //
        // ACHTUNG, die naheliegende Abkuerzung ist falsch: count(ports) === 2
        // beweist das NICHT. Ein einzelner Melder traegt beide Ports ein — den
        // eigenen lokalen (lldpRemLocalPortNum) und den vom Nachbarn gelernten
        // (lldpRemPortId/-Desc). Zwei Port-Eintraege sind also kein Beleg fuer
        // zwei Melder, und wer danach ginge, meldete praktisch jede Kante als
        // bestaetigt. Deshalb das explizite Set.
        foreach ($edges as &$_e) {
            if (isset($_e['src']) && is_array($_e['src'])) {
                $_e['src'] = array_keys($_e['src']);
                sort($_e['src']);
            }
            if (isset($_e['reporters']) && is_array($_e['reporters'])) {
                $_e['reporters'] = array_keys($_e['reporters']);
                sort($_e['reporters']);
                $_e['confirmed'] = count($_e['reporters']) >= 2;
                $_e['confidence'] = self::confidence($_e, $hosts, $rtt);
            }
        }
        unset($_e);


        return [
            'edges'     => $edges,
            'quality'   => $lldp_quality,
            'unmatched' => $lldp_unmatched,
            'host_caps' => $host_caps,
        ];
    }

    /**
     * Ist der gemeldete Nachbar eine MAC-Adresse? Liefert sie in einer
     * einheitlichen Form ("02:5E:10:00:00:01") oder null.
     *
     * Erkannt werden die Schreibweisen, die tatsaechlich ankommen:
     *
     *   "02 5E 10 00 00 01"   Bytefolge — so gibt Zabbix einen OCTET STRING
     *                         aus, der kein druckbarer Text ist
     *   "02:5e:10:00:00:01"   "02-5e-10-00-00-01"
     *   "025e.1000.0001"      Cisco
     *   "025e10000001"
     *
     * Die einheitliche Form ist der Punkt: dasselbe Geraet, von einem Switch
     * als Bytefolge und vom anderen mit Doppelpunkten gemeldet, wird EIN
     * Geist und nicht zwei.
     */
    private static function macForm(string $s): ?string {
        $s = trim($s);
        if (preg_match('/^(?:0x)?([0-9a-f]{12})$/i', $s, $m)) {
            $hex = $m[1];
        } elseif (preg_match('/^([0-9a-f]{2})([ :-])([0-9a-f]{2})\2([0-9a-f]{2})\2([0-9a-f]{2})\2([0-9a-f]{2})\2([0-9a-f]{2})$/i', $s, $m)) {
            $hex = $m[1] . $m[3] . $m[4] . $m[5] . $m[6] . $m[7];
        } elseif (preg_match('/^([0-9a-f]{4})\.([0-9a-f]{4})\.([0-9a-f]{4})$/i', $s, $m)) {
            $hex = $m[1] . $m[2] . $m[3];
        } else {
            return null;
        }
        return implode(':', str_split(strtoupper($hex), 2));
    }

    /**
     * Taugt diese MAC als Identitaet? 00:00:00:00:00:00 und FF:FF:FF:FF:FF:FF
     * melden Geraete, die ihre eigene nicht kennen — viele verschiedene
     * Geraete koennen sie tragen, eine Zuordnung darueber waere geraten.
     */
    private static function macUsable(?string $mac): bool {
        return $mac !== null && $mac !== '00:00:00:00:00:00' && $mac !== 'FF:FF:FF:FF:FF:FF';
    }

    /** Chassis-ID der Zeile aus lldpRemChassisId, sofern sie eine MAC ist. */
    private static function rowChassis(array $row, array $lldp_meta): ?string {
        $cidx = HostMetadata::ifaceParam($row['item']['key_'] ?? '');
        if ($cidx === '') {
            return null;
        }
        $meta = $lldp_meta[$row['rid']][$cidx] ?? [];
        // lldpRemChassisIdSubtype, falls erhoben: 4 = MAC-Adresse. Ist der Subtype
        // da und eine ANDERE Zahl (5=Netzadresse/IP, 7=lokal/Name), ist die ID
        // keine MAC — dann NICHT als MAC aufloesen, sonst wird eine IP oder ein
        // Name zu einer erfundenen MAC verbogen. Fehlt der Subtype (altes Template
        // oder ein Vendor ohne die Spalte), bleibt es bei der macForm-Heuristik
        // unten — der Weg ADDIERT also nur Sicherheit, nimmt keine weg.
        $subtype = (string) ($meta['chassis_subtype'] ?? '');
        if ($subtype !== '' && preg_match('/\d+/', $subtype, $mm) && (int) $mm[0] !== 4) {
            return null;
        }
        $raw = (string) ($meta['chassis'] ?? '');
        $mac = $raw === '' ? null : self::macForm($raw);
        return self::macUsable($mac) ? $mac : null;
    }

    /**
     * Nicht zugeordnete Zeilen ueber die Chassis-ID aufloesen.
     *
     * Die Chassis-ID ist die einzige STABILE Kennung, die LLDP ueber einen
     * Nachbarn liefert. Welche davon zu welchem Host gehoert, wissen wir aus
     * zwei Quellen: der EIGEN-Identitaet jedes ueberwachten Hosts
     * ($host_self_mac aus lldpLocChassisId / dot1dBaseBridgeAddress), und den
     * Zeilen, die ueber den NAMEN sicher getroffen haben und die Chassis-ID
     * mitbringen. Meldet ein anderer Switch dasselbe Geraet nur per MAC — oder
     * unter einem alten Namen —, ist es damit trotzdem erkannt. Der CDP-Fall
     * (device-id = MAC, LLDP-Name leer) haengt an der Eigen-Identitaet.
     *
     * Nur sichere Namenstreffer lehren eine Chassis-ID. Ein Kurznamen-Treffer
     * kann danebenliegen, und ein Fehler hier vervielfaeltigt sich: jede
     * weitere Meldung dieser MAC landete am falschen Host.
     *
     * Beanspruchen zwei Hosts dieselbe MAC (Stacks, HA-Paare mit geteilter
     * Adresse), wird sie gar nicht verwendet.
     */
    private static function resolveByChassis(array &$rows, array $lldp_meta,
            array $host_self_mac = []): void {
        $sicher = ['exact' => true, 'exact_clean' => true, 'ip' => true];
        $map = [];   // MAC => hostid, oder null bei Widerspruch
        // EIGEN-Identitaet zuerst: jeder ueberwachte Host kennt seine eigene
        // MAC (lldpLocChassisId / dot1dBaseBridgeAddress). Ein Nachbar, der ihn
        // nur per MAC nennt — Cisco CDP liefert die device-id als MAC, nicht als
        // Name, und auf Cisco ist der LLDP-SysName oft leer — trifft damit
        // direkt, auch wenn kein ANDERER Switch die MAC je mit Namen meldete.
        // Das war die Luecke: ohne Namenssichtung wurde daraus ein Geist.
        // Beanspruchen zwei Hosts dieselbe MAC (Stack/HA), wird sie — wie beim
        // Lernen aus Nachbarzeilen — gar nicht verwendet.
        foreach ($host_self_mac as $hid => $macs) {
            foreach ((array) $macs as $raw) {
                $mac = self::macForm((string) $raw);
                if (!self::macUsable($mac)) {
                    continue;
                }
                if (!array_key_exists($mac, $map)) {
                    $map[$mac] = (string) $hid;
                } elseif ($map[$mac] !== null && (string) $map[$mac] !== (string) $hid) {
                    $map[$mac] = null;
                }
            }
        }
        foreach ($rows as $r) {
            if (!$r['rhid'] || !isset($sicher[$r['match']])) {
                continue;
            }
            $mac = self::rowChassis($r, $lldp_meta);
            if ($mac === null) {
                continue;
            }
            if (!array_key_exists($mac, $map)) {
                $map[$mac] = $r['rhid'];
            } elseif ($map[$mac] !== null && (string) $map[$mac] !== (string) $r['rhid']) {
                $map[$mac] = null;
            }
        }
        if (!$map) {
            return;
        }
        foreach ($rows as &$r) {
            if ($r['rhid'] || $r['ambiguous'] !== null) {
                continue;
            }
            $kandidaten = [
                ($r['mac'] && self::macUsable($r['raw'])) ? $r['raw'] : null,
                self::rowChassis($r, $lldp_meta),
            ];
            foreach ($kandidaten as $mac) {
                if ($mac !== null && ($map[$mac] ?? null) !== null) {
                    $r['rhid']  = $map[$mac];
                    $r['match'] = 'chassis';
                    break;
                }
            }
        }
        unset($r);
    }

    /**
     * Noch nicht zugeordnete Nachbarn ueber ihre MANAGEMENT-IP aufloesen.
     *
     * Ein Nachbar strahlt per LLDP seine Management-Adresse aus (lldpRemManAddr,
     * seit 5.5.97 erhoben). Gehoert diese IP zu GENAU EINEM ueberwachten Host —
     * dieselbe $ip_map, die der Namensabgleich oben fuer "Name ist eine IP"
     * nutzt —, dann IST der Nachbar dieser Host, auch wenn weder sein SysName
     * noch seine Chassis-MAC getroffen haben. Das schliesst die Luecke bei
     * Geraeten, deren LLDP-Name nicht zum Hostnamen passt (ein Alias, eine
     * Seriennummer), die aber unter einer bekannten IP ueberwacht werden.
     *
     * LETZTER PFAD, mit Absicht. Laeuft erst NACH Name und Chassis, und nur fuer
     * Zeilen ohne Treffer. Name und Chassis sind die staerkeren Aussagen; die
     * Mgmt-IP faengt den Rest.
     *
     * MEHRDEUTIG HEISST KEINE KANTE — dieselbe Regel wie ueberall: nennen zwei
     * Hosts dieselbe IP (NAT, geteiltes Management-VLAN, Fehlkonfiguration),
     * wird sie nicht verwendet. Eine falsche Kante sieht aus wie eine Messung.
     */
    private static function resolveByMgmtIp(array &$rows, array $lldp_meta, array $ip_map): void {
        if (!$ip_map) {
            return;
        }
        foreach ($rows as &$r) {
            if ($r['rhid'] || $r['ambiguous'] !== null) {
                continue;
            }
            $midx = HostMetadata::ifaceParam($r['item']['key_']);
            if ($midx === '') {
                continue;
            }
            $ip = (string) ($lldp_meta[$r['rid']][$midx]['mgmt_ip'] ?? '');
            if ($ip === '') {
                continue;
            }
            $kandidaten = $ip_map[$ip] ?? [];
            if (count($kandidaten) > 1) {
                // Mehrdeutig: dieselbe Mgmt-IP bei mehreren Hosts (NAT, geteiltes
                // Management-VLAN). Kein Treffer — aber als mehrdeutig VERMERKEN,
                // damit der LLDP-Q-Tab "mehrdeutig, N Kandidaten" zeigt, statt den
                // Nachbarn stumm als Geist durchzureichen. Gleiche Linie wie die
                // Namens- und IP-Aufloesung oben (Review-Fund).
                $r['ambiguous'] = array_values($kandidaten);
                continue;
            }
            if (count($kandidaten) !== 1) {
                continue;   // unbekannt -> kein Treffer
            }
            $hid = (string) reset($kandidaten);
            if ($hid === (string) $r['rid']) {
                continue;   // der Melder selbst, keine Kante
            }
            $r['rhid']  = $hid;
            $r['match'] = 'mgmt_ip';
        }
        unset($r);
    }

    /**
     * Nicht zugeordnete MAC-Zeilen ueber das KABEL aufloesen.
     *
     * Beide Enden einer Verbindung melden ihren Port. Sagt der Core "an mir
     * haengt sw-access, dort auf Port 48" und sagt sw-access "an meinem Port
     * 48 haengt 02:5E:10:…", dann beschreiben beide dasselbe Kabel — und die
     * MAC ist der Core. Gemeldet aus dem Feld: Access-Switches, die ihren Core
     * nur per MAC nennen, waehrend der Core sie mit Namen meldet. Jede
     * Verbindung stand doppelt auf der Karte, einmal richtig und einmal zu
     * einem Geist.
     *
     * Das braucht keine Daten, die wir nicht schon haben, und haengt an keiner
     * Schreibweise eines Namens — nur daran, dass der Port auf beiden Seiten
     * derselbe ist.
     *
     * DREI BEDINGUNGEN, SONST NICHTS
     *
     *   * Nur Zeilen, die eine MAC melden. Eine Zeile mit einem NAMEN, der auf
     *     keinen Host passt, ist ein anderes Geraet — der Port-Treffer waere
     *     dann ein Widerspruch, keine Bestaetigung.
     *   * Der Port des Melders traegt genau EINE Nachbarzeile. Sieht ein Port
     *     mehrere Nachbarn (ein nicht verwalteter Switch dazwischen), ist
     *     nicht zu sagen, welche Zeile welches Geraet ist.
     *   * Genau EIN Host meldet diesen Port als Gegenstelle.
     */
    private static function resolveByPort(array &$rows, array $port_names): void {
        // Wer meldet welchen Port welches Hosts als Gegenstelle?
        //   "<host>|i:<ifIndex>" — aufgeloest auf ein Interface des Hosts
        //   "<host>|n:<portname>" — nur der normalisierte Name
        $gegenstelle = [];
        foreach ($rows as $r) {
            if (!$r['rhid']) {
                continue;
            }
            $rp = $r['ctx'][3];
            if ($rp === '') {
                continue;
            }
            $ziel = (string) $r['rhid'];
            if (!empty($port_names[$ziel])) {
                $auf = self::resolveRemotePort($rp, $port_names[$ziel]);
                if ($auf !== null) {
                    $gegenstelle[$ziel . '|i:' . $auf[0]][(string) $r['rid']] = $r['rid'];
                }
            }
            $gegenstelle[$ziel . '|n:' . self::normPort($rp)][(string) $r['rid']] = $r['rid'];
        }

        $schluessel = static function (array $r): array {
            $melder = (string) $r['rid'];
            return [
                $r['ctx'][2] !== '' ? $melder . '|i:' . $r['ctx'][2] : '',
                $r['ctx'][1] !== '' ? $melder . '|n:' . self::normPort($r['ctx'][1]) : '',
            ];
        };

        // Was haengt sonst noch an diesem Port? Zwei Zahlen je Port:
        //   offen    — Zeilen ohne Zuordnung (die MAC selbst zaehlt mit)
        //   zu       — Hosts, auf die andere Zeilen dieses Ports zeigen
        $offen = [];
        $zu    = [];
        foreach ($rows as $r) {
            foreach ($schluessel($r) as $k) {
                if ($k === '') {
                    continue;
                }
                if ($r['rhid']) {
                    $zu[$k][(string) $r['rhid']] = $r['rhid'];
                } else {
                    $offen[$k] = ($offen[$k] ?? 0) + 1;
                }
            }
        }

        foreach ($rows as &$r) {
            if ($r['rhid'] || !$r['mac'] || $r['ambiguous'] !== null) {
                continue;
            }
            foreach ($schluessel($r) as $k) {
                if ($k === '') {
                    continue;
                }
                // Zwei offene Zeilen am selben Port: welche welches Geraet ist,
                // steht nirgends. Das passiert mit einem nicht verwalteten
                // Switch dazwischen.
                if (($offen[$k] ?? 0) !== 1) {
                    continue;
                }
                $andere = $zu[$k] ?? [];

                // 1. DERSELBE PORT MELDET DEN HOST SCHON MIT NAMEN.
                //
                // Aruba-Switches beantworten die CDP-Nachbartabelle mit der MAC
                // des Nachbarn, waehrend dieselbe Verbindung ueber LLDP einen
                // sauberen Namen traegt. Beide Zeilen haengen am selben lokalen
                // Port — also ist es dasselbe Kabel und dasselbe Geraet.
                // Gemeldet mit Screenshot: die Karte zeigte die Verbindung zum
                // Core und daneben einen Geist aus zwei Hex-Ziffern.
                if (count($andere) === 1) {
                    $host = reset($andere);
                    if ((string) $host !== (string) $r['rid']) {
                        $r['rhid']  = $host;
                        $r['match'] = 'port';
                        break;
                    }
                    continue;
                }
                if ($andere !== []) {
                    // Mehrere verschiedene Hosts an diesem Port — nichts raten.
                    continue;
                }

                // 2. DAS ANDERE KABELENDE MELDET DIESEN PORT.
                if (!isset($gegenstelle[$k]) || count($gegenstelle[$k]) !== 1) {
                    continue;
                }
                $host = reset($gegenstelle[$k]);
                if ((string) $host === (string) $r['rid']) {
                    continue;
                }
                $r['rhid']  = $host;
                $r['match'] = 'port';
                break;
            }
        }
        unset($r);
    }

    /**
     * Portangaben einer Nachbarzeile: [SNMP-Index, lokales Port-Label,
     * lokaler ifIndex, Port-Label am Nachbar-Ende]. Haengt nur an der Zeile
     * selbst, nicht an der Zuordnung — deshalb schon im ersten Durchgang,
     * wo die Port-Zuordnung (resolveByPort) sie braucht.
     */
    private static function portContext(array $item, string $rid, array $lldp_ports, array $port_names, array $lldp_local = []): array {
        // Port-Label (Best-Effort): Bracket-Param des Reporter-Keys.
        // LLD-Keys wie lldpRemSysName[0.24.1] tragen den LLDP-MIB-
        // Index lldpRemTimeMark.lldpRemLocalPortNum.lldpRemIndex —
        // die Mitte ist der lokale Port des Reporters. Keys wie
        // lldp.rem.sysname[eth0] liefern den Namen direkt. Comma-
        // Listen-Items ohne Bracket haben keinen Port-Bezug → leer.
        // $idx = voller Index; korreliert Remote-Port + Traffic (§3).
        // Lokaler Port auf den ifIndex reduzieren: LLDP-Index ist
        // TimeMark.LocalPort.RemIndex (3-teilig, Mitte = Port), CDP-Index
        // ist cdpCacheIfIndex.devIndex (2-teilig, erster Teil = ifIndex).
        // Beide muessen auf den ifIndex zeigen, sonst verfehlt die
        // Traffic-Korrelation (port_traffic ist nach ifIndex gekeyt).
        $idx      = '';
        $port     = '';
        $port_idx = '';
        // Ist der lokale Index ein BEWIESENER ifIndex? Nur CDP (cdpCacheIfIndex,
        // erster Teil des 2-teiligen Index). LLDPs lldpRemLocalPortNum (Mitte des
        // 3-teiligen Index) kann vom ifIndex abweichen und ist deshalb unbewiesen
        // — er darf kein Kabel aufspalten. Der Remote-Index aus
        // resolveRemotePort() ist dagegen immer bewiesen (gegen die Portnamen des
        // Nachbarn aufgeloest). findMember() nutzt das, um ein BEWEISBAR anderes
        // Kabel nicht faelschlich zu vereinen (Issue #29).
        $local_proven = false;
        if (strpos($item['key_'], '[') !== false) {
            $idx  = HostMetadata::ifaceParam($item['key_']);
            $port = $idx;
            if (preg_match('/^\d+\.(\d+)\.\d+$/', $idx, $pm)) {
                $port = $pm[1];            // LLDP: Mitte = lokaler Port (unbewiesen)
            } elseif (preg_match('/^(\d+)\.(\d+)$/', $idx, $pm)) {
                // Zweiteiliger Index — mehrdeutig. CDP: cdpCacheIfIndex.devIndex,
                // erster Teil = ifIndex. LLDP ohne TimeMark: je nach Firmware
                // port-FIRST (TP-Link JetStream #15: 25.1 -> lokaler Port 25)
                // ODER port-LAST (BDCOM S2900 #36: <Zeilennr>.<lokalerPort>,
                // 6.264 -> Port 264; die 6 ist nur ein 1..N-Zaehler, kein
                // ifIndex). Die Position allein unterscheidet beide nicht, und
                // bisher gewann immer die erste Komponente — auf BDCOM also die
                // Zeilennummer, die zu keinem Interface aufloest ("Port 6").
                // Verlaesslicher Diskriminator ist die lldpLocPortTable: welche
                // Komponente DORT als lokaler Port steht, ist die echte. Nur fuer
                // LLDP — CDP hat keine solche Tabelle und seine erste Komponente
                // ist immer der ifIndex.
                $a      = $pm[1];
                $b      = $pm[2];
                $loc    = $lldp_local[$rid] ?? [];
                $is_cdp = stripos((string) $item['key_'], 'cdp') !== false;
                if (!$is_cdp && isset($loc[$b]) && !isset($loc[$a])) {
                    // port-LAST (#36): die zweite Komponente ist der lokale Port.
                    // local_proven bleibt FALSE, damit der #31-Block unten ihn
                    // ueber die eigenen Portnamen auf den echten ifIndex aufloest
                    // (robust auch dort, wo lldpRemLocalPortNum != ifIndex ist).
                    $port = $b;
                } else {
                    // port-FIRST: CDP, oder LLDP ohne Tabelle bzw. mit
                    // port-first-Layout (#15). Erste Komponente = ifIndex.
                    $port         = $a;
                    $local_proven = true;
                }
            }
            // Der ifIndex ist die Korrelationsgroesse — als ANZEIGE
            // taugt eine nackte "9" nichts, waehrend das Nachbar-Ende
            // "Gi1/0/8" zeigt. Liefert das Template einen
            // Interface-Namen, gewinnt der; sonst bleibt es beim Index.
            // $port_idx behaelt den Index fuer die Metrik-Zuordnung.
            $port_idx = $port;
            // #31: Auf Arista EOS / Mellanox Onyx / Cumulus ist diese Zahl
            // (lldpRemLocalPortNum) NICHT der IF-MIB-ifIndex — sie direkt als
            // Index zu nehmen bindet den SVI (Vlan13) statt des physischen Ports
            // (Ethernet3/1@3001): die Karte zeigt die SVI-Zaehler und verpasst
            // den Down-State des Kabels. Liegt die optionale lldpLocPortTable vor,
            // den echten ifIndex ueber die EIGENEN Interface-Namen des Hosts
            // aufloesen (typisierte Port-ID zuerst, Desc nur als eindeutiger
            // Rueckfall — localIfIndex()). Gelingt es, ist der lokale Index
            // ebenso BEWIESEN wie CDPs cdpCacheIfIndex und speist den #29-p:-Guard.
            // Nur solange nicht schon bewiesen (CDP) und die Tabelle den Port kennt.
            if (!$local_proven && $port !== '' && isset($lldp_local[$rid][$port])) {
                $real = self::localIfIndex($lldp_local[$rid][$port], $port_names[$rid] ?? []);
                if ($real !== null) {
                    $port_idx     = $real;                   // echter ifIndex fuer die Metrik
                    $port         = (string) $port_names[$rid][$real];  // der physische Portname
                    $local_proven = true;
                }
            }
            if ($port !== '' && isset($port_names[$rid][$port]) && $port_names[$rid][$port] !== '') {
                $port = $port_names[$rid][$port];
            }
            $port = self::capLabel($port);
        }

        // §3 Remote-Port des Nachbarn: gleicher SNMPINDEX wie der SysName
        // (lldpRemPortId/-Desc bzw. cdpCacheDevicePort). PortDesc ("nic0",
        // "Gi1/0/8") gewinnt vor PortId, die laut PortIdSubtype eine MAC
        // sein kann. Ergibt das Port-Label am NACHBAR-Ende der Kante —
        // Port-zu-Port auch dann, wenn nur der Reporter ueberwacht ist.
        // trim() VOR dem Leer-Test, sonst gewinnt ein whitespace-only
        // PortDesc den Ternary und faellt NICHT auf die PortId zurueck.
        $remote_port = '';
        if ($idx !== '' && isset($lldp_ports[$rid][$idx])) {
            $rp   = $lldp_ports[$rid][$idx];
            $desc = trim((string) ($rp['desc'] ?? ''));
            $remote_port = self::capLabel($desc !== '' ? $desc : trim((string) ($rp['id'] ?? '')));
        }

        return [$idx, $port, $port_idx, $remote_port, $local_proven];
    }

    /**
     * #31: den echten IF-MIB-ifIndex eines lokalen LLDP-Ports aus den EIGENEN
     * Interface-Namen des Hosts aufloesen. Noetig auf Arista EOS / Mellanox
     * Onyx / Cumulus, wo lldpRemLocalPortNum nicht der ifIndex ist.
     *
     * Praezedenz (am echten Walk zweier Hersteller festgemacht, 2026-11-11):
     * die TYPISIERTE Port-ID gewinnt, die Beschreibung ist nur ein eindeutiger
     * Rueckfall, und zeigen beide auf VERSCHIEDENE Interfaces, bleibt es
     * unaufgeloest. Auf EOS und Onyx traegt die Port-ID (Subtype 5) den IF-MIB-
     * Namen ("Ethernet3/1" / "Eth1/2"), waehrend lldpLocPortDesc ein frei
     * konfigurierter Alias ist ("Uplink to peer") — die naive Vereinigung von
     * Desc+ID geht auf echter Hardware nur gut, weil der Alias zufaellig nichts
     * matcht. Die Port-ID wird NUR verwendet, wenn der Subtype sie als
     * Interface-Namen ausweist (5 = interfaceName, 7 = local) — nie eine MAC
     * oder Netzadresse.
     *
     * Der Abgleich laeuft ueber resolveRemotePort() (exakt, sonst normalisiert
     * und nur bei Eindeutigkeit) — dieselbe Regel wie fuer den Nachbar-Port:
     * mehrdeutig heisst nichts zuordnen.
     *
     * @param array{id?:string,subtype?:int|string,desc?:string} $local
     * @param array<string,string> $ifnames  [ifIndex => Portname] DIESES Hosts
     * @return string|null  der ifIndex, oder null wenn nicht eindeutig aufloesbar
     */
    private static function localIfIndex(array $local, array $ifnames): ?string {
        if (!$ifnames) {
            return null;
        }
        $subtype = isset($local['subtype']) ? (int) $local['subtype'] : 0;
        $idHit   = ($subtype === 5 || $subtype === 7)
            ? self::resolveRemotePort(trim((string) ($local['id'] ?? '')), $ifnames)
            : null;
        $descHit = self::resolveRemotePort(trim((string) ($local['desc'] ?? '')), $ifnames);
        $byId    = $idHit[0]   ?? null;
        $byDesc  = $descHit[0] ?? null;
        if ($byId !== null && $byDesc !== null && $byId !== $byDesc) {
            return null;              // ID und Desc widersprechen sich -> unaufgeloest
        }
        return $byId ?? $byDesc;      // typisierte ID zuerst, Desc als Rueckfall
    }

    /**
     * Kanten aus dem Tag nt:uplink=<host>:<port>.
     *
     * WOFUER
     * ------
     * Eine USV, eine PDU, ein Drucker: angeschlossen, aber stumm. Sie melden
     * keinen Nachbarn, also zeichnet die Karte auch keine Verbindung — obwohl
     * der Admin genau weiss, in welchem Port das Kabel steckt. Bisher blieb
     * nur die von Hand gezogene Verbindung, und die traegt keinen Port.
     *
     * DER PORT IST DER PUNKT. Mit ihm bekommt die Kante alles, was eine
     * LLDP-Kante auch hat: Verkehr, Fehler, Discards und Geschwindigkeit an
     * genau diesem Port, denn die Zaehler liegen ohnehin nach ifIndex vor. Die
     * Verbindung ist damit nicht nur gezeichnet, sondern gemessen — gemessen
     * wird das Switch-Ende, das stumme Geraet gibt nichts her.
     *
     * WAS SIE NICHT IST: ein Beleg. Ein Mensch hat sie behauptet; kein Geraet
     * hat sie bestaetigt. Deshalb eine eigene Match-Art ('tag'), keine
     * beidseitige Bestaetigung und eine Sicherheit, die das ausdrueckt.
     *
     * Der Port darf der ifIndex selbst sein ("8") oder ein Name ("Gi1/0/8");
     * Namen werden ueber dieselbe Aufloesung wie beim LLDP-Nachbarn auf einen
     * ifIndex gebracht, inklusive Schreibweisen-Normalisierung.
     *
     * Gibt es die Kante schon (das Geraet spricht doch LLDP, oder die
     * Gegenseite meldet es), wird sie ERGAENZT statt verdoppelt: die Messung
     * ist dieselbe, und zwei Linien zwischen denselben Knoten waeren eine
     * Aussage ueber das Netz, die niemand gemacht hat.
     *
     * @param array $uplinks hostid => Liste von ['host' => <Name>, 'port' => <Port|''>]
     *                       (altes Einzel-Assoc wird rueckwaertskompatibel akzeptiert)
     */
    public static function uplinkEdges(array $hosts, array $uplinks, array $edges,
            array $port_traffic = [], array $port_speed = [], array $port_errors = [],
            array $port_discards = [], array $port_names = []): array {
        if (!$uplinks) {
            return $edges;
        }
        // Namensaufloesung wie bei nt:parent: technischer Name gewinnt.
        $name_to_id = [];
        foreach ($hosts as $hid => $h) {
            $vis = strtolower(trim((string) ($h['name'] ?? '')));
            if ($vis !== '' && !isset($name_to_id[$vis])) {
                $name_to_id[$vis] = $hid;
            }
        }
        foreach ($hosts as $hid => $h) {
            $tech = strtolower(trim((string) ($h['host'] ?? '')));
            if ($tech !== '') {
                $name_to_id[$tech] = $hid;
            }
        }

        $vorhanden = [];   // "a-b" => [Index in $edges, ...] — parallel links
        foreach ($edges as $i => $e) {
            $paar = [(string) ($e['from'] ?? ''), (string) ($e['to'] ?? '')];
            sort($paar);
            $vorhanden[implode('-', $paar)][] = $i;
        }

        foreach ($uplinks as $hid => $angaben) {
            // Rueckwaertskompatibel: altes Einzel-Assoc ['host'=>..,'port'=>..]
            // ODER die neue Liste [ ['host'=>..], ... ]. Mehrere nt:uplink je
            // Host sind mehrere (parallele) Kabel zu einem stummen Geraet, jede
            // mit eigenem Port. Weil die Kanten-Identitaet ohnehin das Port-Paar
            // ist, rendert parallel-links.js sie als getrennte Linien.
            $liste = isset($angaben['host']) ? [$angaben] : $angaben;
            if (!is_array($liste)) {
                continue;
            }
            foreach ($liste as $angabe) {
                if (!is_array($angabe)) {
                    continue;
                }
                $ziel = $name_to_id[strtolower((string) ($angabe['host'] ?? ''))] ?? null;
                if ($ziel === null || (string) $ziel === (string) $hid) {
                    continue;
                }

                // Port auf einen ifIndex des ZIELS bringen.
                $port  = trim((string) ($angabe['port'] ?? ''));
                $ifidx = '';
                $label = '';
                if ($port !== '') {
                    if (preg_match('/^\d+$/', $port)) {
                        $ifidx = $port;
                        $label = $port_names[(string) $ziel][$port] ?? $port;
                    } else {
                        $auf = self::resolveRemotePort($port, $port_names[(string) $ziel] ?? []);
                        $ifidx = $auf !== null ? $auf[0] : '';
                        $label = $port;
                    }
                    $label = self::capLabel($label);
                }

                $metrik = null;
                if ($ifidx !== '') {
                    if (isset($port_traffic[(string) $ziel][$ifidx])) {
                        $pt = $port_traffic[(string) $ziel][$ifidx];
                        $metrik = ['in' => round($pt['in']), 'out' => round($pt['out'])];
                    }
                    if (isset($port_speed[(string) $ziel][$ifidx]) && $port_speed[(string) $ziel][$ifidx] > 0) {
                        $metrik ??= [];
                        $metrik['speed'] = round($port_speed[(string) $ziel][$ifidx]);
                    }
                    if (isset($port_errors[(string) $ziel][$ifidx])) {
                        $metrik ??= [];
                        $metrik['errors'] = round((float) $port_errors[(string) $ziel][$ifidx], 3);
                    }
                    if (isset($port_discards[(string) $ziel][$ifidx])) {
                        $metrik ??= [];
                        $metrik['discards'] = round((float) $port_discards[(string) $ziel][$ifidx], 3);
                    }
                }

                $paar = [(string) $ziel, (string) $hid];
                sort($paar);
                $key = implode('-', $paar);

                if (isset($vorhanden[$key])) {
                    // Auf diesem Paar gibt es schon Kante(n). Drei Faelle — und
                    // der teure Fehler ist die FALSCHE AUFSPALTUNG (CLAUDE.md):
                    // dasselbe Kabel darf nicht als zwei Linien erscheinen.
                    //  (a) Ein Member traegt am ziel-Ende GENAU diesen Port:
                    //      dieselbe Leitung — ergaenzen. Label normalisiert
                    //      verglichen, ifIndex nicht ("Gi1/0/8" == "Gigabit…1/0/8").
                    //  (b) Ein Member hat am ziel-Ende NOCH KEINEN Port: das ist
                    //      die von der Gegenseite beschriebene Haelfte desselben
                    //      Kabels — beidseitiges nt:uplink (A->B und B->A), oder
                    //      eine gemeldete Kante, die den ziel-Port nicht kennt.
                    //      Den Port nachtragen statt eine zweite Linie zu ziehen.
                    //  (c) ALLE Member haben am ziel-Ende schon einen ANDEREN
                    //      Port: erst DANN ist es ein weiteres Kabel (paralleler
                    //      Link) und unten entsteht eine eigene Kante.
                    // src ist eine sortierte LISTE (build() wandelt die Map um);
                    // mit ['tag']=>true entstuende ein Objekt, und Panel, Tooltip,
                    // Export und Bericht pruefen alle auf eine Liste.
                    $norm     = $label !== '' ? self::normPort($label) : '';
                    $match    = null;   // Member mit genau diesem ziel-Port
                    $unported = null;   // Member ohne ziel-Port (andere Kabelhaelfte)
                    foreach ($vorhanden[$key] as $cand) {
                        $kidx = (string) ($edges[$cand]['port_idx'][(string) $ziel] ?? '');
                        $klab = (string) ($edges[$cand]['ports'][(string) $ziel] ?? '');
                        if (($ifidx !== '' && $kidx === $ifidx)
                                || ($norm !== '' && $klab !== '' && self::normPort($klab) === $norm)) {
                            $match = $cand;
                            break;
                        }
                        if ($kidx === '' && $klab === '' && $unported === null) {
                            $unported = $cand;
                        }
                    }
                    // Eine eigene Kante nur fuer ein WIRKLICH neues Kabel: diese
                    // Angabe nennt einen Port (sonst nicht unterscheidbar) UND
                    // kein Member ist am ziel-Ende noch offen (Fall b). Sonst
                    // ergaenzen — den Treffer, die offene Haelfte, oder den ersten.
                    $neuesKabel = $match === null
                        && ($ifidx !== '' || $norm !== '')
                        && $unported === null;
                    if (!$neuesKabel) {
                        $idx = $match ?? $unported ?? $vorhanden[$key][0];
                        if (is_array($edges[$idx]['src']) && !in_array('tag', $edges[$idx]['src'], true)) {
                            $edges[$idx]['src'][] = 'tag';
                            sort($edges[$idx]['src']);
                        }
                        if ($label !== '' && !isset($edges[$idx]['ports'][(string) $ziel])) {
                            $edges[$idx]['ports'][(string) $ziel] = $label;
                        }
                        if ($ifidx !== '' && !isset($edges[$idx]['port_idx'][(string) $ziel])) {
                            $edges[$idx]['port_idx'][(string) $ziel] = $ifidx;
                        }
                        if ($metrik !== null && !isset($edges[$idx]['port_metrics'][(string) $ziel])) {
                            $edges[$idx]['port_metrics'][(string) $ziel] = $metrik;
                        }
                        continue;
                    }
                }

                $kante = [
                    'id'    => 'u' . count($edges),
                    'from'  => $ziel,
                    'to'    => $hid,
                    'iface' => 'nt:uplink',
                    'src'   => ['tag'],
                    // Kein Melder: niemand hat diese Kante gesehen, jemand hat
                    // sie erklaert. 'reporters' leer zu lassen haelt 'confirmed'
                    // falsch.
                    'reporters'    => [],
                    'confirmed'    => false,
                    'match'        => 'tag',
                    'port_match'   => '',
                    'ports'        => $label !== '' ? [(string) $ziel => $label] : [],
                    'port_idx'     => $ifidx !== '' ? [(string) $ziel => $ifidx] : [],
                    'port_metrics' => $metrik !== null ? [(string) $ziel => $metrik] : [],
                ];
                $kante['confidence'] = self::confidence($kante, $hosts);
                $edges[] = $kante;
                $vorhanden[$key][] = count($edges) - 1;
            }
        }

        return $edges;
    }

    /** Port-Label auf 24 Zeichen kappen (einheitlich fuer lokalen + Remote-Port). */
    /**
     * Rang einer Match-Art. Hoeher = besserer Beleg.
     * Nur fuer den Vergleich beim Merge; die Punkte stehen in confidence().
     */
    private static function matchRank(string $kind): int {
        switch ($kind) {
            case 'exact':       return 9;
            case 'alias':       return 8;
            case 'ip':          return 7;
            // Die ausgestrahlte Management-IP, die zu genau einem Host gehoert,
            // ist so verlaesslich wie ein Name, der eine IP IST — gleiche Stufe.
            case 'mgmt_ip':     return 7;
            case 'chassis':     return 6;
            case 'exact_clean': return 5;
            case 'tag':         return 4;
            case 'port':        return 3;
            case 'ip_derived':  return 2;
            // Aus einer mehrdeutigen Namens-/IP-Lage per Proxy-Naehe aufgeloest
            // (#14 Punkt 4): ein schwacher Beleg fuer das Merge-Rennen — ein
            // sauberer Treffer derselben Kante soll die Art stellen, nicht der
            // tie-gebrochene. Darum niedrig, neben dem abgeleiteten.
            case 'proxy':       return 2;
            case 'short':       return 1;
            default:            return 0;
        }
    }

    /**
     * Proxy-Tie-Breaker fuer mehrdeutige Namens-/IP-Treffer (#14 Punkt 4).
     *
     * Gibt GENAU DANN einen Kandidaten zurueck, wenn er als einziger den
     * Proxy des Melders teilt — sonst null (bleibt mehrdeutig, keine Kante).
     * Rueckgabe ist immer einer der uebergebenen Kandidaten; die Funktion
     * erfindet nichts und wird nur bei >1 Kandidat aufgerufen, ein eindeutiger
     * Cross-Proxy-Treffer bleibt also unberuehrt.
     *
     * Melder am Server (kein Proxy, keine Gruppe) hat KEINE Mandantengrenze:
     * "derselbe Messpunkt" waere dort die server-seitige Menge quer ueber alle
     * Kunden, kein Standort. Dann kein Tie-Break.
     */
    private static function proxyTieBreak(array $candidates, string $reporter, array $hosts): ?string {
        $rk = self::proxySchluessel($hosts[$reporter] ?? []);
        if ($rk === '') {
            return null;
        }
        $treffer = [];
        foreach ($candidates as $hid) {
            if (self::proxySchluessel($hosts[(string) $hid] ?? []) === $rk) {
                $treffer[] = (string) $hid;
            }
        }
        return count($treffer) === 1 ? $treffer[0] : null;
    }

    /**
     * Kanonischer Proxy-/Mandanten-Schluessel eines Hosts.
     *
     * Proxy-GRUPPE schlaegt proxyid: ein Host ueber eine Gruppe traegt proxyid 0
     * wie ein Server-Host (Zabbix 7.0+), gehoert aber klar zu einem Mandanten;
     * zwei Hosts derselben Gruppe sind dieselbe Grenze. Ein Host direkt am
     * Server, ohne Proxy und ohne Gruppe, hat keine Grenze → leerer Schluessel.
     *
     * Bewusst NICHT mit rttAbschlag() geteilt: dort bedeutet eine Proxy-Gruppe
     * "Werte nicht vergleichbar" (welcher Proxy der Gruppe pingt, wechselt),
     * hier dagegen "stabile Mandantengrenze". Andere Frage, andere Regel.
     */
    private static function proxySchluessel(array $host): string {
        $pg = (string) ($host['proxy_groupid'] ?? '0');
        if ($pg !== '0' && $pg !== '') {
            return 'g:' . $pg;
        }
        $p = (string) ($host['proxyid'] ?? '0');
        if ($p !== '0' && $p !== '') {
            return 'p:' . $p;
        }
        return '';
    }

    /**
     * Wie sicher ist diese Kante? 0-100.
     *
     * WARUM DAS UEBERHAUPT NOETIG IST
     * -------------------------------
     * Auf der Karte sah bisher jede Kante gleich sicher aus. Tatsaechlich
     * beruht die eine darauf, dass zwei Geraete einander unabhaengig melden
     * und der Name exakt auf einen Host passt — die andere darauf, dass ein
     * einzelner Switch einen Namen nannte, den wir nach Abschneiden der Domain
     * auf genau einen Host zurueckfuehren konnten.
     *
     * Der Score ist zudem die VORBEDINGUNG fuer eine Normalisierung von
     * Port-IDs. Die erzeugt zwangslaeufig Fehltreffer, und eine falsche Kante
     * ist schlimmer als eine fehlende, weil sie wie eine Messung aussieht. Mit
     * einer Sicherheitsangabe daneben wird aus dem Risiko eine Auskunft.
     *
     * WARUM DIESE SKALA UND NICHT DIE VORGESCHLAGENE
     * ----------------------------------------------
     * Der urspruengliche Vorschlag stuetzt sich auf Chassis-ID und Management-
     * Adresse. Beide werden inzwischen erhoben, aber unterschiedlich verwertet.
     * Der lldpRemChassisIdSubtype (seit 5.5.96) bekommt KEINEN eigenen Punkt: er
     * macht nur die bestehende chassis-Aufloesung verlaesslicher (eine ID als MAC
     * behandeln, statt es aus der Zeichenform zu raten, siehe rowChassis). Die
     * Management-IP (lldpRemManAddr, seit 5.5.97) dagegen ist ein eigener
     * TREFFER-Pfad (resolveByMgmtIp) und bekommt deshalb eine eigene Stufe —
     * genau wie ein Name, der eine IP IST. Bewertet wird, was wirklich eine
     * Aussage ueber die Zuordnung traegt: WIE der Name/die Adresse getroffen hat,
     * ob BEIDE Seiten es melden, und wie viel Beiwerk (Protokolle, Ports)
     * dazukommt.
     *
     * Die Grundpunkte spiegeln die Reihenfolge des Abgleichs oben:
     *
     *   exact        60  der gemeldete Name IST der Hostname
     *   ip           50  der Nachbar nannte eine IP, die zu einem Host gehoert
     *   exact_clean  50  exakt, aber erst nach Abschneiden eines Zusatzes
     *   chassis      50  die gemeldete MAC gehoert zu einem sicher getroffenen Host
     *   mgmt_ip      50  die ausgestrahlte Management-IP gehoert zu einem Host
     *   port         40  eine MAC, aufgeloest ueber denselben Port an beiden Kabelenden
     *   ip_derived   35  IP aus einem Namensmuster ("ip-10-0-0-5") GERATEN
     *   short        30  nur der Kurzname, in DIESER Auswahl eindeutig
     *
     * Der groesste Zuschlag ist die beidseitige Bestaetigung: zwei Geraete, die
     * unabhaengig voneinander dasselbe sagen, wiegen mehr als jede Feinheit des
     * Namensabgleichs.
     */
    private static function confidence(array $e, array $hosts = [], array $rtt = []): int {
        $basis = [
            'exact'       => 60,
            // Der gemeldete Name IST der erklaerte Name. Die einzige Annahme
            // ist die Erklaerung selbst, und die hat ein Mensch getippt.
            'alias'       => 55,
            'ip'          => 50,
            'exact_clean' => 50,
            'chassis'     => 50,
            // Der Nachbar nannte eine Management-IP, die zu einem Host gehoert.
            // So gut wie ein IP-Name-Treffer: eine Adresse, kein geratenes Muster.
            'mgmt_ip'     => 50,
            // Von Hand erklaert (nt:uplink). Kein Geraet hat sie bestaetigt,
            // aber auch nichts daran ist geraten — jemand weiss, wo das Kabel
            // steckt. Zwischen "IP getroffen" und "nur der Kurzname".
            'tag'         => 45,
            'port'        => 40,
            // Aus einer mehrdeutigen Lage per Proxy-Naehe aufgeloest (#14 P4).
            // Mehr als ein geratenes Muster (die Naehe ist physisch: ein
            // LLDP-Nachbar steht am selben Standort), aber weniger als ein
            // sauberer Treffer — der Name/die IP selbst war mehrdeutig. Der
            // Tooltip nennt die Art offen, damit die Herkunft sichtbar bleibt.
            'proxy'       => 40,
            'ip_derived'  => 35,
            'short'       => 30,
        ];
        $score = $basis[$e['match'] ?? ''] ?? 25;

        if (!empty($e['confirmed'])) {
            $score += 30;
        }
        // Zwei Protokolle sahen dieselbe Verbindung.
        if (isset($e['src']) && is_array($e['src']) && count($e['src']) >= 2) {
            $score += 10;
        }
        // Ports an BEIDEN Enden bekannt — spricht dafuer, dass die Zuordnung
        // nicht nur ueber den Namen laeuft.
        if (isset($e['ports']) && is_array($e['ports']) && count($e['ports']) >= 2) {
            $score += 10;
        }

        // Der gemeldete Nachbar-Port liess sich auf ein Interface des
        // vermuteten Nachbarn aufloesen. Das ist ein Beleg fuer die Kante
        // selbst — der gemeldete Port EXISTIERT dort.
        //
        // Normalisiert zaehlt weniger als exakt, und das ist der Punkt:
        // "GigabitEthernet1/0/1" auf "Gi1/0/1" abzubilden ist eine Annahme
        // ueber Schreibweisen, kein Messwert. Sie darf den Score heben, aber
        // nicht so weit wie ein Treffer, der keine Annahme braucht.
        if (($e['port_match'] ?? '') === 'exact') {
            $score += 10;
        } elseif (($e['port_match'] ?? '') === 'normalized') {
            $score += 5;
        }

        $score -= self::rttAbschlag($e, $hosts, $rtt);

        return max(0, min(100, $score));
    }

    /**
     * Abschlag, wenn die Laufzeiten beider Enden nicht zu Nachbarn passen.
     *
     * WOHER DIE IDEE
     * --------------
     * Aus r/zabbix, von jemandem, der ein aehnliches Werkzeug baut und LLDP,
     * MNDP, CDP, FIB UND Laufzeiten in seinen Score einrechnet. Der Punkt, den
     * er trifft: unser Score bewertet ausschliesslich, WIE der Name zugeordnet
     * wurde. Er ist damit blind gegen einen Treffer, der physikalisch unmoeglich
     * ist — ein exakter Namenstreffer bekommt 60 Punkte, auch wenn das Geraet
     * nachweislich hinter einer WAN-Strecke sitzt.
     *
     * WARUM DIE SCHWELLE SO HOCH IST
     * ------------------------------
     * Unser einziger Laufzeitwert ist icmppingsec — gemessen vom Server oder
     * Proxy zum Host, NICHT zwischen den beiden Nachbarn. Verwertbar ist daran
     * nur der UNTERSCHIED, und auch der nur mit Vorsicht: LLDP-Kanten
     * verbinden ueberwiegend Switches, und Switches sind fuer traege
     * ICMP-Antworten beruechtigt, weil ihre CPU sie nachrangig behandelt. Ein
     * belasteter Switch kann zweistellige Millisekunden zeigen und trotzdem
     * direkt angeschlossen sein.
     *
     * Deshalb 100 ms und nicht 20: bei diesem Abstand ist keine
     * ICMP-Nachrangigkeit mehr die Erklaerung, sondern eine andere Strecke.
     * Lieber ein Signal, das selten anschlaegt und dann recht hat, als eines,
     * das oft anschlaegt und richtige Kanten abwertet — eine falsch
     * abgewertete Kante ist derselbe Schaden wie eine falsch aufgewertete.
     *
     * NUR ABSCHLAG, NIE BONUS. Aehnliche Laufzeiten beweisen keine
     * Nachbarschaft; zwei Geraete im selben Rack sehen gleich aus, egal ob ein
     * Kabel zwischen ihnen liegt.
     *
     * NUR BEI GLEICHEM PROXY. Werden zwei Hosts von verschiedenen Proxies
     * gemessen, sind die Werte gar nicht vergleichbar — dann sagt der
     * Unterschied etwas ueber die Standorte der Proxies, nicht ueber die Hosts.
     */
    private static function rttAbschlag(array $e, array $hosts, array $rtt): int {
        if (!$rtt) {
            return 0;
        }
        $a = (string) ($e['from'] ?? '');
        $b = (string) ($e['to']   ?? '');

        $ra = (float) ($rtt[$a] ?? 0);
        $rb = (float) ($rtt[$b] ?? 0);
        if ($ra <= 0 || $rb <= 0) {
            return 0;   // ohne beide Werte keine Aussage
        }

        // Verschiedene Messpunkte => nicht vergleichbar.
        //
        // Proxy-GRUPPEN (Zabbix 7.0+) zuerst: ein Host, der ueber eine
        // Proxy-Gruppe laeuft, traegt proxyid 0 — genau wie einer am Server.
        // Der Vergleich der proxyid allein hielt die beiden deshalb fuer
        // denselben Messpunkt, und eine korrekt verkabelte Kante ueber einen
        // entfernten Proxy verlor bis zu 20 Punkte. Welcher Proxy der Gruppe
        // gerade pingt, wechselt zudem; zwei Hosts derselben Gruppe sind also
        // ebenso wenig vergleichbar. Diese Pruefung zieht nur ab und vergibt
        // nie etwas — im Zweifel zu schweigen kostet nichts.
        foreach ([$a, $b] as $hid) {
            $pg = (string) ($hosts[$hid]['proxy_groupid'] ?? '0');
            if ($pg !== '0' && $pg !== '') {
                return 0;
            }
        }
        $pa = (string) ($hosts[$a]['proxyid'] ?? '');
        $pb = (string) ($hosts[$b]['proxyid'] ?? '');
        if ($pa !== $pb) {
            return 0;
        }

        // MetricExtractor legt den Wert bereits in MILLISEKUNDEN ab
        // (round($val * 1000, 1) bei icmppingsec) — hier NICHT noch einmal
        // umrechnen.
        //
        // Genau das stand hier zuerst, und der Fehler war schlimmer als er
        // aussieht: aus 0,5 ms und 1,2 ms wurden 700 "ms", also der volle
        // Abschlag von 20 Punkten auf JEDE Kante in einem gesunden LAN. Der
        // Test hat es nicht gefangen, weil ich ihn mit Sekundenwerten
        // gefuettert habe — er pruefte meine Annahme, nicht die Wirklichkeit.
        $diff_ms = abs($ra - $rb);

        if ($diff_ms > 250.0) {
            return 20;
        }
        if ($diff_ms > 100.0) {
            return 10;
        }
        return 0;
    }

    /**
     * Identity keys of ONE end of a link: the ifIndex where known, the
     * normalised label otherwise (both, when both are known). Two reports
     * name the same cable end if they share any key.
     */
    private static function portKeys(string $label, string $ifidx, bool $proven = false): array {
        $k = [];
        if ($ifidx !== '') {
            $k['i:' . $ifidx] = true;
            // BEWIESENER ifIndex (CDP-cdpCacheIfIndex lokal, resolveRemotePort
            // remote). Nur diese duerfen zwei Berichte als VERSCHIEDENE Kabel
            // auseinanderhalten (idxConflict); 'i:' allein nicht, denn LLDPs
            // lokale Portnummer steht auch unter 'i:' und kann vom ifIndex
            // abweichen. Siehe findMember(), Issue #29.
            if ($proven) {
                $k['p:' . $ifidx] = true;
            }
        }
        if ($label !== '') {
            $k['n:' . self::normPort($label)] = true;
        }
        return $k;
    }

    /**
     * Widersprechen sich zwei Portschluessel-Saetze AM SELBEN Ende beweisbar?
     * Nur wenn BEIDE einen bewiesenen ifIndex (p:) tragen und keiner davon
     * uebereinstimmt. Labels (n:) und unbewiesene Indizes (i: ohne p:) zaehlen
     * NICHT — die duerfen sich an den zwei Enden eines Kabels legitim
     * unterscheiden. So trennt der Vergleich ein beweisbar anderes Kabel ab,
     * ohne dasselbe Kabel, von beiden Enden verschieden benannt, zu spalten.
     */
    private static function idxConflict(array $a, array $b): bool {
        $pa = [];
        foreach ($a as $key => $_) {
            if (strncmp($key, 'p:', 2) === 0) { $pa[$key] = true; }
        }
        if (!$pa) { return false; }
        $pb = [];
        foreach ($b as $key => $_) {
            if (strncmp($key, 'p:', 2) === 0) { $pb[$key] = true; }
        }
        if (!$pb) { return false; }
        return !array_intersect_key($pa, $pb);
    }

    /**
     * Which existing edge between this host pair does a report belong to?
     * Returns its index, or null for "a further physical link".
     *
     * PARALLEL LINKS
     * --------------
     * Until 5.3 every pair had exactly one edge, and a second report for the
     * same pair was merged first-wins. For a LAG that meant: one member's
     * port, one member's counters, and a failed member was invisible. Now
     * each cable is its own edge; the frontend fans them out.
     *
     * THE DANGER IS THE FALSE SPLIT, NOT THE MISSED ONE
     * ------------------------------------------------
     * Both ends report the same cable, often with labels that do not compare
     * ("10101" here, "GigabitEthernet1/0/1" there), and LLDP and CDP may
     * number the same local port differently. A naive "different port =
     * different link" would draw every such cable twice. Hence the order:
     *
     *   1. a shared port key at either end -> same link
     *   2. the report carries no local port at all -> old behaviour, merge
     *   3. an edge this reporter has NOT yet reported with this protocol,
     *      UNLESS a proven ifIndex shows it is another cable -> same link
     *   4. an edge the reporter reported port-less (same proven-index guard)
     *      -> same link; otherwise it is a further cable.
     *
     * THE PROVEN-INDEX GUARD (Issue #29)
     * ----------------------------------
     * Rule 3 is for "the same cable seen from the other end, or by the other
     * protocol". But between two switches with several cables, some reported
     * over CDP and some over LLDP, it fired even for a member that provably
     * carries a DIFFERENT port at this end — merging two cables into one and
     * pairing one cable's local port with another's remote port. A key is
     * "proven" (p:) only when it is a real ifIndex: CDP's cdpCacheIfIndex
     * locally, and a far port resolved against the neighbour's own port names.
     * LLDP's local port number and bare labels are not — they may legitimately
     * differ between the two ends of one cable. idxConflict() denies rules 3
     * and 4 any member whose proven index at one end contradicts the report's.
     *
     * This needs the ports to RESOLVE. A CDP report always proves its local
     * end; an LLDP report proves only its far end, and only when the neighbour's
     * port names are known. ifName/ifDescr/ifAlias items supply them directly;
     * where a host lacks those (e.g. Cisco's stock IOS template, which keys
     * interfaces as net.if.status[ifOperStatus.<idx>] and carries the name only
     * in the item name), PortNameParser reads the port name from the interface
     * LLD's {#IFNAME} in the item name, so the far ports resolve there too. Only
     * where neither source names the port does nothing resolve, no proven key
     * exists, and a mixed CDP/LLDP pair falls back to the old merge of rules
     * 3/4: fewer lines than cables, never a false split. So: exact where the
     * ports resolve, conservatively merged where they do not.
     */
    private static function findMember(array $members, array $keys, array $rep,
            string $rid, string $rhid, string $src, array $lkeys, array $rkeys): ?int {
        if (!$members) {
            return null;
        }
        foreach ($members as $m) {
            if (array_intersect_key($keys[$m][$rid] ?? [], $lkeys)
                    || array_intersect_key($keys[$m][$rhid] ?? [], $rkeys)) {
                return $m;
            }
        }
        if (!$lkeys) {
            return $members[0];
        }
        foreach ($members as $m) {
            // Regel 3, aber NICHT fuer ein beweisbar anderes Kabel: traegt das
            // Mitglied am selben Ende einen bewiesenen ifIndex, der dem dieses
            // Berichts widerspricht, ist es nicht "dieselbe Kante von der anderen
            // Seite", sondern eine eigene Leitung (Issue #29: CDP- und
            // LLDP-Kabel desselben Paars wurden sonst zusammengezogen).
            if (!isset($rep[$m][$rid . '|' . $src])
                    && !self::idxConflict($keys[$m][$rid] ?? [], $lkeys)
                    && !self::idxConflict($keys[$m][$rhid] ?? [], $rkeys)) {
                return $m;
            }
        }
        // Regel 4: ein Melder, der diesen Nachbarn ueber dieses Protokoll
        // schon OHNE Port gemeldet hat, meldet ihn jetzt MIT Port. Das ist
        // dasselbe Kabel, nur praeziser — kein zweites.
        //
        // Ohne diese Regel hing die Zahl der Kanten an der REIHENFOLGE der
        // Items: eine skalare Nachbarmeldung (lldpRemSysName ohne Index, auch
        // CDP/MNDP) VOR der per-Port-Tabelle ergab zwei Kanten, die umgekehrte
        // Reihenfolge eine. Regel 1 kann die leere Port-Menge des portlosen
        // Mitglieds nicht schneiden, und Regel 3 ueberspringt es, weil der
        // Melder es (portlos) bereits gemeldet hat — es fiel also durch.
        //
        // Reporter-eng gehalten ($rid, nicht beide Enden): echte LAG-Mitglieder
        // tragen beide einen Port und werden hier NICHT ueber-vereint. Regel 3
        // hat zuvor jedes Mitglied zurueckgegeben, das dieser Melder noch gar
        // nicht kennt; was hier bleibt, hat er schon gemeldet — ein leerer
        // Port-Satz heisst dann genau "portlos gemeldet". Die portlose Meldung
        // nimmt so die ERSTE geportete auf; eine zweite mit anderem Port
        // spaltet dann korrekt wieder ab.
        foreach ($members as $m) {
            if (empty($keys[$m][$rid])
                    && !self::idxConflict($keys[$m][$rhid] ?? [], $rkeys)) {
                return $m;
            }
        }
        return null;
    }

    /**
     * Portnamen auf eine Vergleichsform bringen.
     *
     *   "GigabitEthernet1/0/1"  ->  "gi1/0/1"
     *   "Gi1/0/1"               ->  "gi1/0/1"
     *   "Te 1/1/4"              ->  "te1/1/4"
     *   "ether1"                ->  "ether1"
     *
     * Nur Kleinschreibung, Leerzeichen weg und die gaengigen Langformen auf
     * ihre uebliche Kurzform. BEWUSST KEIN Abschneiden von Ziffern oder
     * Trennern: "1/0/1" und "1/0/11" duerfen nie zusammenfallen.
     *
     * Die Liste ist nach Laenge sortiert und bricht beim ersten Treffer ab —
     * sonst machte "ethernet" aus "gigabitethernet1/0/1" ein "gigabiteth...".
     */
    // Public, damit TransitShadow denselben Normalisierer nutzt, statt ihn zu
    // kopieren: der FDB-Transit-Port-Join haengt daran, dass "GigabitEthernet1/0/5"
    // und "Gi1/0/5" denselben Schluessel ergeben. Eine Handkopie koennte still
    // auseinanderlaufen (strong faellt dann lautlos auf weak) — eine Quelle
    // schliesst das aus.
    public static function normPort(string $p): string {
        $p = preg_replace('/\s+/', '', strtolower(trim($p)));
        $syn = [
            'tengigabitethernet'    => 'te',
            'fortygigabitethernet'  => 'fo',
            'hundredgigabitethernet'=> 'hu',
            'twentyfivegigabitethernet' => 'twe',
            'gigabitethernet'       => 'gi',
            'fastethernet'          => 'fa',
            'tengige'               => 'te',
            'ethernet'              => 'eth',
        ];
        foreach ($syn as $lang => $kurz) {
            if (strpos($p, $lang) === 0) {
                return $kurz . substr($p, strlen($lang));
            }
        }
        return $p;
    }

    /**
     * Den vom Nachbarn gemeldeten Portnamen auf ein Interface DES NACHBARN
     * aufloesen. Gibt [ifIndex, 'exact'|'normalized'] zurueck oder null.
     *
     * WARUM DAS MEHR IST ALS KOSMETIK
     * -------------------------------
     * Gelingt es, hat die Kante Messwerte an BEIDEN Enden statt nur beim
     * Melder — und die Aufloesung ist zugleich ein Beleg: der gemeldete Port
     * existiert auf dem Geraet, das wir fuer den Nachbarn halten.
     *
     * WARUM MEHRDEUTIGKEIT VERWORFEN WIRD
     * -----------------------------------
     * Faellt die normalisierte Form auf mehrere Interfaces, wird NICHTS
     * zugeordnet. Dieselbe Regel wie beim Kurznamen-Abgleich der Hosts: eine
     * falsche Zuordnung ist schlimmer als keine, weil die Zahlen danach
     * aussehen wie eine Messung am richtigen Port.
     */
    private static function resolveRemotePort(string $name, array $names): ?array {
        if ($name === '' || !$names) {
            return null;
        }
        // 1. Exakt, wie gemeldet.
        foreach ($names as $ifx => $nm) {
            if ((string) $nm === $name) {
                return [(string) $ifx, 'exact'];
            }
        }
        // 2. Normalisiert — und nur, wenn eindeutig.
        $ziel = self::normPort($name);
        $treffer = [];
        foreach ($names as $ifx => $nm) {
            if (self::normPort((string) $nm) === $ziel) {
                $treffer[] = (string) $ifx;
            }
        }
        return count($treffer) === 1 ? [$treffer[0], 'normalized'] : null;
    }

    private static function capLabel(string $s): string {
        // mb_substr, NICHT substr. Seit hier auch Interface-Namen durchlaufen
        // (ifName/ifDescr/ifAlias, und ifAlias ist frei getippter Text), ist
        // ein byteweiser Schnitt gefaehrlich: mitten in einer UTF-8-Sequenz
        // gekappt scheitert json_encode() an der ganzen Antwort — die Karte
        // laedt dann GAR NICHT mehr, wegen eines Umlauts in einer
        // Portbeschreibung. Die Geschwisterstellen (Zeile 203, 206,
        // MetricExtractor::capName) machen es laengst richtig.
        return mb_strlen($s) > 24 ? mb_substr($s, 0, 24) : $s;
    }

    /**
     * Uplink-Ports je Switch aus LLDP-Capabilities — fuer die MAC/FDB-Suche.
     *
     * Ein lokaler Port ist ein Uplink, wenn sein LLDP-Nachbar **Bridge** oder
     * **Router** meldet (fuehrt weiter ins Netz); AP, Telefon und Station sind
     * Zugangsgeraete und damit kein Uplink. Das ist verlaesslicher als die
     * MAC-Zahl-Heuristik (FdbResolver::uplinkPortsByCount), die einen
     * Hypervisor- oder Downstream-Port nicht vom echten Uplink unterscheiden
     * kann — genau der Fall, vor dem der Panel-Hinweis warnt.
     *
     * Rein und testbar: kein SNMP, kein API-Call. Die lldpRemSysCapEnabled-
     * Items holt die Action per API und reicht sie als Zeilen herein.
     *
     * @param list<array{hostid:string,key_:string,value:string}> $capsRows
     *        Der Key traegt den LLDP-Index TimeMark.LocalPort.RemIndex (Mitte =
     *        lokaler Port, == ifIndex auf Aruba/ProCurve) bzw. den CDP-Index
     *        ifIndex.devIndex; value ist lldpRemSysCapEnabled.
     * @param array<string, array<string,string>> $ifNamesByHost
     *        [hostid => [ifIndex => Portname]] — DIESELBE ifName-Quelle wie die
     *        FDB-Treffer (FdbParser::ifNames), damit die Portnamen zusammenpassen.
     * @return array{ports: array<string, array<string,bool>>, known: array<string,bool>}
     *        ports[hid][portname]=true = Uplink; known[hid]=true = hat LLDP-Caps
     *        (seine uebrigen Ports sind damit sicher Zugang, nicht bloss „unbekannt").
     */
    public static function uplinkPortsByCaps(array $capsRows, array $ifNamesByHost): array {
        $ports = [];
        $known = [];
        foreach ($capsRows as $row) {
            $hid = (string) ($row['hostid'] ?? '');
            if ($hid === '') {
                continue;
            }
            $known[$hid] = true;
            // Lokalen Port aus dem Key-Index ziehen — gleiche Regel wie
            // portContext(): LLDP 3-teilig (Mitte), CDP 2-teilig (erster Teil),
            // ein nacktes ifIndex-Item direkt.
            $idx = HostMetadata::ifaceParam((string) ($row['key_'] ?? ''));
            $portNum = '';
            if (preg_match('/^\d+\.(\d+)\.\d+$/', $idx, $m)) {
                $portNum = $m[1];
            } elseif (preg_match('/^(\d+)\.\d+$/', $idx, $m)) {
                $portNum = $m[1];
            } elseif (preg_match('/^\d+$/', $idx)) {
                $portNum = $idx;
            }
            if ($portNum === '') {
                continue;
            }
            $caps = self::decodeCaps((string) ($row['value'] ?? ''));
            if (!in_array('Bridge', $caps, true) && !in_array('Router', $caps, true)) {
                continue;   // Zugangsgeraet (AP/Telefon/Station) -> kein Uplink
            }
            // ifIndex -> Portname EXAKT wie FdbParser (kein capLabel): der
            // Uplink-Portname muss zeichengleich zum FDB-Treffer-Portnamen sein.
            $name = $ifNamesByHost[$hid][$portNum] ?? $portNum;
            $ports[$hid][$name] = true;
        }
        return ['ports' => $ports, 'known' => $known];
    }

    /**
     * lldpRemSysCapEnabled in lesbare Namen.
     *
     * Der Wert ist laut IEEE 802.1AB ein OCTET STRING mit zwei Bytes, dessen
     * Bits die Faehigkeiten tragen. Was davon in Zabbix ankommt, haengt am
     * Geraet UND am Template. An zwei echten Switches nachgesehen:
     *
     *   HP Instant On   "20 00", "28 00"          → rohe Hex-Bytes
     *   TP-Link         "Bridge", "WLAN Access Point" → schon aufgeloest
     *
     * Die zweite Form entsteht, wenn das Template eine Value-Map auf das Item
     * legt. Sie MUSS getrennt behandelt werden: als Hex gelesen ergibt
     * "Bridge" die Zeichen B, d, e, daraus 0xBD, daraus fuenf Faehigkeiten,
     * die nie gemeldet wurden — und aus einem Switch wird ein Access Point.
     * Das ist nicht nur falsch, es ist selbstbewusst falsch.
     *
     * Unterschieden wird an den Zeichen: reine Hex-Ziffern plus Leerraum → Hex,
     * alles andere → Text. Kein Faehigkeitsname besteht nur aus Hex-Ziffern,
     * die Unterscheidung ist also eindeutig.
     *
     * Bit-Reihenfolge nach lldpRemSysCapEnabled, hoechstwertiges Bit zuerst.
     */
    private static function decodeCaps(string $raw): array {
        $raw = trim($raw);
        if ($raw === '') {
            return [];
        }

        // ── Textform (Value-Map im Template) ────────────────────────────────
        if (!preg_match('/^[0-9a-fA-F\s]+$/', $raw)) {
            $hay   = strtolower($raw);
            $found = [];
            // Reihenfolge wie die Bits, damit die Ausgabe unabhaengig von der
            // Schreibweise des Geraets immer gleich sortiert ist.
            foreach ([
                'Repeater'  => ['repeater'],
                'Bridge'    => ['bridge'],
                'WLAN AP'   => ['wlan', 'access point'],
                'Router'    => ['router'],
                'Telephone' => ['telephone', 'phone'],
                'DOCSIS'    => ['docsis'],
                'Station'   => ['station'],
            ] as $name => $needles) {
                foreach ($needles as $n) {
                    if (strpos($hay, $n) !== false) {
                        $found[] = $name;
                        break;
                    }
                }
            }

            return $found;
        }

        // ── Hexform ─────────────────────────────────────────────────────────
        $hex = preg_replace('/[^0-9a-fA-F]/', '', $raw);

        if ($hex !== '' && strlen($hex) >= 2 && strlen($hex) <= 4) {
            $byte = hexdec(substr($hex, 0, 2));
        }
        elseif (strlen($raw) >= 1) {
            // Rohbytes: erstes Zeichen als Bitmaske deuten. Erreichbar nur
            // noch fuer Werte aus reinen Hex-Ziffern, deren Laenge nicht
            // passt — Text ist oben schon abgebogen.
            $byte = ord($raw[0]);
        }
        else {
            return [];
        }

        $bits = [
            0x40 => 'Repeater',
            0x20 => 'Bridge',
            0x10 => 'WLAN AP',
            0x08 => 'Router',
            0x04 => 'Telephone',
            0x02 => 'DOCSIS',
            0x01 => 'Station',
        ];

        $out = [];
        foreach ($bits as $mask => $name) {
            if ($byte & $mask) {
                $out[] = $name;
            }
        }

        return $out;
    }
}
