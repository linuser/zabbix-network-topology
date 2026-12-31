<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * FdbAdjacency — Switch-zu-Switch-Kanten aus der Forwarding-Database ABLEITEN,
 * dort wo LLDP/CDP schweigt. Rein, kein SNMP, kein API-Call, testbar wie
 * LldpEdgeBuilder / FdbResolver.
 *
 * WARUM DAS GEHT, OHNE IM FDB-LAERM ZU ERTRINKEN
 * ----------------------------------------------
 * Eine Endgeraete-MAC steht in der FDB JEDES Switches auf dem Pfad, jeweils auf
 * dem Uplink Richtung Geraet — ein nackter FDB-Dump ist ein MAC-Teppich und
 * keine Topologie. Diese Klasse sieht sich diese MACs GAR NICHT an. Sie
 * betrachtet ausschliesslich die EIGEN-MACs der ueberwachten Switches
 * (dot1dBaseBridgeAddress / lldpLocChassisId, als nt.self.basemac/chassis schon
 * erhoben). Das sind eine Handvoll statt Zehntausende, und jede bedeutet etwas
 * Praezises:
 *
 *   Steht Switch A's Eigen-MAC in Switch B's FDB auf Port P, fuehrt P Richtung A.
 *
 * DIREKT ODER TRANSITIV? — DER „ALLEIN AM PORT"-TEST
 * --------------------------------------------------
 * In einer Kette A—B—C traegt B's Port Richtung A nur A's Eigen-MAC, B's Port
 * Richtung C nur C's. Aber A's einziger Port traegt B's UND C's Eigen-MAC (C
 * liegt jenseits B, ueber denselben Port erreichbar). Daraus die Regel:
 *
 *   Ein Port, auf dem GENAU EINE fremde Switch-Eigen-MAC steht, ist ein
 *   sauberer Punkt-zu-Punkt-Link zu diesem Switch. Ein Port mit MEHREREN ist
 *   Transit/Uplink Richtung Segment — aus der FDB NICHT aufloesbar, also keine
 *   Kante (statt zu raten).
 *
 * ZWEI STUFEN: beidseitig (stark) und einseitig (abdeckend)
 * ---------------------------------------------------------
 *   fdb-mutual     A sieht B allein UND B sieht A allein — gegenseitige
 *                  Einzel-Sichtung, so stark wie FDB es hergibt, von Natur aus
 *                  Punkt-zu-Punkt. Feuert bei einem echten Zwei-Switch-Segment
 *                  und — der Kernfall — bei zwei ueberwachten Switches ueber
 *                  einen UNMANAGED Switch dazwischen (den wir ohnehin nicht
 *                  sehen; die Kante sagt ehrlich „FDB").
 *   fdb-one-sided  nur EINE Seite sieht die andere allein. In einer Kette
 *                  A—B—C OHNE LLDP schweigt beidseitig (die Kettenenden koennen
 *                  sich nicht bestaetigen: A's einziger Port traegt B UND C =
 *                  Transit), aber B sieht A und C je allein -> B—A, B—C
 *                  einseitig, beide ECHT, und KEIN falsches A—C (A/C haben nur
 *                  Transit-Ports). Immer noch sound: steht X allein auf Y's
 *                  Port, ist X der naechste ueberwachte Switch ueber diesen Port
 *                  (nichts Ueberwachtes dahinter, sonst stuende dessen MAC auch
 *                  dort). Schwaecher nur, weil eine einzige Messung sie stuetzt
 *                  — der Client zeichnet sie blasser, das Panel sagt es.
 *
 * Beide Stufen tragen src:['fdb']; 'confidence' unterscheidet sie. stats zaehlt
 * 'mutual' und 'one_sided' getrennt.
 *
 * NUR WO LLDP/CDP SCHWEIGT
 * ------------------------
 * $existingPairs traegt die Paare, die LLDP/CDP/uplink schon liefern; die
 * ueberspringt diese Klasse. Emittierte Kanten tragen src:['fdb'] und ihren
 * Mess-Zeitstempel (FDB altert) — die Anzeige stellt sie gestrichelt/gedaempft
 * dar und der Toggle blendet sie standardmaessig aus.
 */
final class FdbAdjacency {

    /**
     * @param array<array-key, list<string>> $hostSelfMac  [ hostid => [rohe Eigen-MAC, ...] ]
     *        wie $metrics['host_self_mac'] aus MetricExtractor.
     * @param list<array{hostid:string,mac:string,port:string,ts:int,vlan:?int}> $fdbHits
     *        FDB-Treffer wie FdbParser::parseHostMap() sie liefert.
     * @param array<string,bool> $existingPairs  schon durch LLDP/CDP abgedeckte
     *        Paar-Schluessel (pairKey()-Form) -> true. Diese Paare werden nicht
     *        noch einmal als FDB-Kante emittiert.
     * @param int $now     Referenzzeit (Unix) fuer das Altersfenster. 0 = aus.
     * @param int $maxAge  maximales Alter der aelteren Haelfte, damit eine
     *        beidseitige Evidenz als AKTUELLE Bestaetigung zaehlt (Sekunden,
     *        ans Pollintervall gekoppelt). 0 = Fenster aus (rueckwaertskompatibel):
     *        beidseitig bleibt beidseitig, egal wie alt eine Haelfte ist.
     *
     * @return array{edges:list<array{from:string,to:string,src:list<string>,ports:array<string,string>,ts:int,ts_peer:int,confidence:string,reporter:string}>,
     *               transit_ports:array<string,array<string,bool>>,
     *               stats:array{self_mac_hosts:int,mutual:int,one_sided:int,stale_degraded:int,skipped_transit:int,skipped_dup:int}}
     */
    public static function build(array $hostSelfMac, array $fdbHits,
            array $existingPairs = [], int $now = 0, int $maxAge = 0): array {

        // 1) Eigen-MAC -> Besitzer-Hostid. Eine MAC, die zu MEHR als einem Host
        //    passt, ist keine verlaessliche Identitaet (geklonte/virtuelle MAC)
        //    -> fallen lassen, lieber eine Kante weniger als eine falsche.
        $owner = [];                 // normMac => hostid | false (mehrdeutig)
        foreach ($hostSelfMac as $hid => $macs) {
            if (!is_array($macs)) {
                continue;
            }
            foreach ($macs as $raw) {
                $m = FdbResolver::normalizeMac((string) $raw);
                if ($m === null) {
                    continue;
                }
                if (!isset($owner[$m])) {
                    $owner[$m] = (string) $hid;
                }
                elseif ($owner[$m] !== (string) $hid) {
                    $owner[$m] = false;  // mehrdeutig markieren
                }
            }
        }
        $selfMacHosts = [];
        foreach ($owner as $m => $h) {
            if ($h !== false) {
                $selfMacHosts[$h] = true;
            }
        }

        // 2) Treffer, deren MAC eine fremde Switch-Eigen-MAC ist, nach
        //    (Reporter -> Port -> Menge der dort gesehenen Besitzer) gruppieren.
        //    Endgeraete-MACs (nicht in $owner) fallen hier komplett raus — das
        //    ist der Punkt, der den FDB-Laerm fernhaelt.
        //    portOwners[reporter][port] = [ownerHid => neuester ts]
        $portOwners = [];
        foreach ($fdbHits as $h) {
            if (!is_array($h)) {
                continue;
            }
            $reporter = (string) ($h['hostid'] ?? '');
            $port     = (string) ($h['port'] ?? '');
            $ts       = (int) ($h['ts'] ?? 0);
            $m        = FdbResolver::normalizeMac((string) ($h['mac'] ?? ''));
            if ($reporter === '' || $port === '' || $m === null) {
                continue;
            }
            $o = $owner[$m] ?? null;
            // Nur fremde, eindeutige Switch-Eigen-MACs. Ein Switch, der seine
            // EIGENE MAC auf einem Port sieht, ist kein Nachbar.
            if ($o === null || $o === false || $o === $reporter) {
                continue;
            }
            $prev = $portOwners[$reporter][$port][$o] ?? -1;
            if ($ts > $prev) {
                $portOwners[$reporter][$port][$o] = $ts;
            }
        }

        // 3) Je Reporter die „allein am Port"-Sichtungen bestimmen: Besitzer O
        //    gilt als sole-gesichtet, wenn es einen Port von R gibt, auf dem O
        //    der EINZIGE Besitzer ist. Port/ts = der neueste solche Port.
        //    sole[reporter][ownerHid] = ['port'=>..., 'ts'=>...]
        $sole           = [];
        $skippedTransit = 0;
        $transitPorts   = [];   // [reporter][port] = true: Port mit >=2 Switch-MACs
        foreach ($portOwners as $reporter => $ports) {
            foreach ($ports as $port => $owners) {
                if (count($owners) !== 1) {
                    // Mehrere Switch-Eigen-MACs am selben Port: Transit/Uplink,
                    // nicht aufloesbar. Einmal je solchem (Reporter,Port) zaehlen.
                    // Die MENGE merken wir zusaetzlich: TransitShadow nutzt sie, um
                    // durch eine transparente Bridge hindurch gemeldete LLDP-Kanten
                    // zu daempfen (der Fan-out-Port ist genau ein solcher Transit).
                    $skippedTransit++;
                    $transitPorts[(string) $reporter][(string) $port] = true;
                    continue;
                }
                $o  = (string) array_key_first($owners);
                $ts = (int) $owners[$o];
                $cur = $sole[$reporter][$o] ?? null;
                if ($cur === null || $ts > $cur['ts']) {
                    $sole[$reporter][$o] = ['port' => (string) $port, 'ts' => $ts];
                }
            }
        }

        // 4) Kanten emittieren, in ZWEI Stufen:
        //
        //   fdb-mutual     A sieht B allein UND B sieht A allein. Beidseitig
        //                  bestaetigt, so stark wie FDB es hergibt.
        //   fdb-one-sided  nur eine Seite sieht die andere allein (die
        //                  Gegenseite hat den Port als Transit, {mehrere
        //                  Switch-MACs} — oder gar kein FDB/Eigen-MAC). Immer
        //                  noch sound im Managed-Graph-Sinn: steht X allein auf
        //                  Y's Port, ist X der naechste ueberwachte Switch ueber
        //                  diesen Port (nichts Ueberwachtes dahinter, sonst
        //                  stuende dessen MAC auch dort -> Transit). Das deckt
        //                  Ketten/Sterne ab, wo beidseitig an den Enden schweigt
        //                  (B sieht A und C je allein -> B—A, B—C; A/C sehen
        //                  Transit -> nichts; KEIN falsches A—C). Schwaecher,
        //                  weil nur eine Messung sie stuetzt — der Client
        //                  zeichnet sie blasser und das Panel sagt es.
        //
        // Orientierung deterministisch ueber pair() (from = kleinere Hostid),
        // damit from/to nicht von der Iterationsreihenfolge abhaengt. Ports sind
        // nach Hostid verschluesselt, die Orientierung verliert also keinen
        // Portnamen. Dedup gegen schon vorhandene Paare (LLDP/CDP/uplink/parent)
        // und gegen sich selbst ueber $emitted.
        $edges      = [];
        $emitted    = [];
        $mutualCnt     = 0;
        $oneSided      = 0;
        $skippedDup    = 0;
        $staleDegraded = 0;   // beidseitig gefunden, aber eine Haelfte veraltet
        foreach ($sole as $a => $seen) {
            // PHP normalisiert einen numerischen Array-Schluessel zu int; eine
            // echte Hostid ("10659") kommt hier also als int zurueck, worauf
            // pair(string) unter strict_types mit einem TypeError abbrach (HTTP
            // 500, erst auf echten numerischen Hostids, nie im Test mit 's1').
            // Cast an DIESER Grenze, wie FdbParser::parseHostMap es tut.
            $a = (string) $a;
            foreach ($seen as $b => $ainfo) {
                $b = (string) $b;
                $pk = self::pair($a, $b);
                if (isset($emitted[$pk])) {
                    continue;                // Paar schon emittiert (Gegenrichtung)
                }
                if (isset($existingPairs[$pk])) {
                    $emitted[$pk] = true;    // einmal als Dup zaehlen, nicht je Richtung
                    $skippedDup++;
                    continue;
                }
                $binfo    = $sole[$b][$a] ?? null;
                $mutual   = $binfo !== null;
                [$lo, $hi] = (self::pair($a, $b) === $a . '|' . $b) ? [$a, $b] : [$b, $a];
                $emitted[$pk] = true;

                $tsPeer = 0;   // Gegen-Messzeit (nur bei beidseitiger Evidenz)
                if ($mutual) {
                    $tsA   = (int) $ainfo['ts'];
                    $tsB   = (int) $binfo['ts'];
                    $newer = max($tsA, $tsB);
                    $older = min($tsA, $tsB);
                    // Altersfenster (Review 5.6.40, P2-c): beidseitige Evidenz
                    // ist nur dann eine AKTUELLE Bestaetigung, wenn BEIDE
                    // Sichtungen frisch sind. Ist die aeltere Haelfte aelter als
                    // now-maxAge, stammt sie aus einem deutlich frueheren Poll und
                    // zaehlt nicht als jetzige Bestaetigung — sonst erschiene eine
                    // laengst veraltete Gegenrichtung als aktuelle Bidirektion.
                    // Dann auf EINSEITIG herabstufen, mit der FRISCHEN Seite als
                    // Melder. maxAge<=0 (Default) schaltet das Fenster ab -> altes
                    // Verhalten, rueckwaertskompatibel.
                    $staleHalf = ($now > 0 && $maxAge > 0 && $older < ($now - $maxAge));
                    if ($staleHalf) {
                        $freshIsA = ($tsA >= $tsB);
                        $reporter = $freshIsA ? $a : $b;
                        $ports    = [$reporter => $freshIsA ? $ainfo['port'] : $binfo['port']];
                        $ts       = $newer;
                        $tsPeer   = $older;        // die veraltete Gegen-Messzeit erhalten
                        $conf     = 'fdb-one-sided';
                        $staleDegraded++;
                        $oneSided++;
                    }
                    else {
                        $ports    = [$a => $ainfo['port'], $b => $binfo['port']];
                        $ts       = $newer;
                        $tsPeer   = $older;        // beide Messzeiten erhalten
                        $reporter = $a;            // mutual: Client nutzt beide Endpunkte
                        $conf     = 'fdb-mutual';
                        $mutualCnt++;
                    }
                }
                else {
                    // Nur der Beobachter ($a) kennt einen Port; die Gegenseite
                    // ($b) hat keinen Allein-am-Port-Treffer fuer $a.
                    $ports    = [$a => $ainfo['port']];
                    $ts       = (int) $ainfo['ts'];
                    $reporter = $a;
                    $conf     = 'fdb-one-sided';
                    $oneSided++;
                }

                $edges[] = [
                    'from'       => $lo,
                    'to'         => $hi,
                    // Array-Form (['fdb']), wie der Client sie liest. LLDP-Kanten
                    // tragen intern eine Map {lldp:true} und werden erst am Ende
                    // von LldpEdgeBuilder array-keyed; diese Kanten laufen nicht
                    // durch den Schritt, also direkt die Endform.
                    'src'        => ['fdb'],
                    'ports'      => $ports,
                    'ts'         => $ts,
                    // Gegen-Messzeit: bei mutual die aeltere der beiden Sichtungen
                    // (beide Messzeiten erhalten, P2-c), bei genuin einseitigem
                    // Treffer 0 (es gibt keine Gegenrichtung). Erlaubt dem Panel,
                    // die aeltere Haelfte einer Bestaetigung ehrlich zu zeigen.
                    'ts_peer'    => $tsPeer,
                    'confidence' => $conf,
                    // Der ECHTE Melder (der Beobachter), UNABHAENGIG von der
                    // from/to-Sortierung (Review 5.6.40, P2-c). from=$lo ist der
                    // sortiert-kleinere Host; bei einseitiger Evidenz meldet aber
                    // der Beobachter, und der kann $hi sein. Bei einer durch das
                    // Altersfenster herabgestuften Kante ist es die frische Seite.
                    // Der Client zeigte sonst den falschen Melder (reporters:
                    // [source]). Bei mutual melden beide — der Client nimmt dann
                    // [source,target] und ignoriert dieses Feld.
                    'reporter'   => $reporter,
                ];
            }
        }

        return [
            'edges' => $edges,
            // Transit-Ports (>=2 fremde Switch-MACs) je Reporter — fuer
            // TransitShadow. Rohe Portnamen; TransitShadow normalisiert sie.
            'transit_ports' => $transitPorts,
            'stats' => [
                'self_mac_hosts'  => count($selfMacHosts),
                'mutual'          => $mutualCnt,
                'one_sided'       => $oneSided,
                'stale_degraded'  => $staleDegraded,
                'skipped_transit' => $skippedTransit,
                'skipped_dup'     => $skippedDup,
            ],
        ];
    }

    /**
     * Ungeordneter Paar-Schluessel zweier Hostids, stabil sortiert — damit
     * {A,B} und {B,A} denselben Schluessel ergeben. Numerisch wo moeglich,
     * sonst lexikografisch (Ghost-/Alias-Ids sind nicht immer numerisch).
     */
    public static function pair(string $a, string $b): string {
        if (ctype_digit($a) && ctype_digit($b)) {
            return ((int) $a <= (int) $b) ? $a . '|' . $b : $b . '|' . $a;
        }
        return (strcmp($a, $b) <= 0) ? $a . '|' . $b : $b . '|' . $a;
    }
}
