<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * TopoDiff — Topologie-Stand vergleichen: neu, verschwunden, umgesteckt.
 *
 * WARUM DAS HIER LIEGT UND NICHT MEHR IN DER ACTION
 * -------------------------------------------------
 * Der Diff war als Inline-Block in NetworkTopologyData eingebaut und damit
 * nicht testbar — die Action braucht Zabbix. Es ist aber reine Logik ohne jede
 * Abhaengigkeit, gehoert also hierher, wie die anderen Klassen in topology/.
 * Der Anlass war die Port-Move-Erkennung: eine Fallunterscheidung mehr in
 * ungetestetem Code waere die falsche Richtung gewesen.
 *
 * WAS PORT-MOVE HEISST UND WARUM ES VORHER FEHLTE
 * ----------------------------------------------
 * Die Baseline schluesselte auf das Host-PAAR und merkte sich nur die Labels:
 *
 *     $current["idA|idB"] = [labelA, labelB];
 *
 * Steckt jemand ein Geraet auf einen anderen Port DESSELBEN Switches um,
 * bleibt das Paar gleich. Also weder added noch removed, also keine Meldung —
 * ausgerechnet der Fall, der betrieblich am interessantesten ist:
 *
 *     AP-07  SW01 Gi1/0/18  ->  SW01 Gi1/0/22
 *
 * Der Wert traegt jetzt zusaetzlich die Ports, und es gibt eine dritte
 * Kategorie 'moved'.
 *
 * ALTBESTAND IN DER BASELINE
 * --------------------------
 * Die Baseline liegt sieben Tage im Cache. Nach einem Update stehen dort also
 * noch Eintraege in der ALTEN Form [labelA, labelB] — ohne Ports. Die duerfen
 * nicht als "umgesteckt" gemeldet werden, sonst meldet die erste Abfrage nach
 * dem Update jede Kante des Netzes als Bewegung. Fehlen die Ports auf einer
 * der beiden Seiten, gilt der Vergleich schlicht als nicht entscheidbar.
 */
class TopoDiff {

    /**
     * Nur die GEMESSENEN Kanten — FDB-Schaetzungen raus.
     *
     * WARUM (Review 5.6.40, P1-a/P1-b)
     * --------------------------------
     * Der FDB-Slice haengt abgeleitete Kanten (src:['fdb'], _type 'fdb') an
     * dasselbe Kantenarray wie die gemessenen Kabel. Das ist fuer die KARTE
     * richtig (der Nutzer schaltet sie per Toggle ein), aber falsch fuer jeden
     * Verbraucher, der ueber physische Topologie urteilt:
     *
     *   - der physische Diff (topo_changes + Topologie-Sender): eine gealterte
     *     FDB-Schaetzung meldet sonst ein "entferntes Kabel", und ein
     *     Quellenwechsel FDB -> LLDP fuer dasselbe Paar ein "Umstecken";
     *   - die Historie-Snapshots: die Zeitreise zeigte Schaetzungen sonst als
     *     historische Kabel;
     *   - die Alarm-API (Root-Cause, Hop-Scope, ausgegebene Kanten): eine
     *     einzige einseitige Schaetzung zog in der Gegenprobe einen Router in
     *     die 1-Hop-Antwort und kippte das Urteil von 'high' auf 'medium'.
     *
     * Eine FDB-Schaetzung ist eine Erreichbarkeits-Vermutung, kein Kabel — sie
     * darf die Alarmkorrelation nicht beeinflussen, solange niemand sie
     * ausdruecklich dafuer waehlt. Die Karte baut ihre eigene FDB-Darstellung
     * aus dem ungefilterten Kantenarray; dieser Helfer ist fuer alle anderen.
     *
     * @param array $edges  Kanten-Records mit optionalem '_type'/'src'
     * @return array        dieselben Kanten ohne die FDB-abgeleiteten
     */
    public static function physicalOnly(array $edges): array {
        return array_values(array_filter($edges, static function($e) {
            // FDB ist geschaetzt, OSPF/BGP/IP sind Layer 3 — nichts davon ist
            // ein Kabel, keines gehoert in den physischen Diff / die
            // Alarm-Korrelation.
            $type = $e['_type'] ?? '';
            if ($type === 'fdb' || $type === 'ospf' || $type === 'bgp' || $type === 'ip') {
                return false;
            }
            // Doppelter Boden: auch an src:['fdb'|'ospf'|'bgp'|'ip'] erkennen, falls _type fehlt.
            $src = $e['src'] ?? null;
            if (is_array($src) && count($src) === 1
                    && in_array($src[0] ?? '', ['fdb', 'ospf', 'bgp', 'ip'], true)) {
                return false;
            }
            return true;
        }));
    }

    /**
     * Baut den Vergleichsstand aus den Kanten.
     *
     * @param array    $edges       Kanten wie von LldpEdgeBuilder
     * @param callable $host_label  hostid -> Anzeigename
     * @return array   "idA|idB" => ['a'=>label, 'b'=>label, 'pa'=>port, 'pb'=>port]
     */
    public static function snapshot(array $edges, callable $host_label): array {
        $out  = [];
        $keys = self::keys($edges);

        foreach ($edges as $i => $e) {
            if ($keys[$i] === null) {
                continue;
            }

            $pair = [(string) ($e['from'] ?? ''), (string) ($e['to'] ?? '')];
            sort($pair);
            $ports = is_array($e['ports'] ?? null) ? $e['ports'] : [];
            $idx   = is_array($e['port_idx'] ?? null) ? $e['port_idx'] : [];

            $out[$keys[$i]] = [
                'a'  => $host_label($pair[0]),
                'b'  => $host_label($pair[1]),
                // Ports seitenrichtig: pa gehoert zu pair[0], pb zu pair[1].
                // Das Paar ist sortiert, die ports-Map ist nach hostid
                // geschluesselt — ohne diese Zuordnung waere ein Vergleich
                // sinnlos, weil dieselbe Verkabelung mal so und mal so
                // herum stuende.
                'pa' => (string) ($ports[$pair[0]] ?? ''),
                'pb' => (string) ($ports[$pair[1]] ?? ''),
                // Zusaetzlich der ifIndex, wo bekannt. Verglichen wird
                // vorrangig DIESER: das Label kann von "9" auf "Gi1/0/9"
                // wechseln, weil ein ifName-Item auftaucht oder ausfaellt —
                // ohne dass jemand ein Kabel angefasst hat. Ueber Labels
                // verglichen gaebe das einen falschen "umgesteckt"-Alarm, und
                // der schickt jemanden in den Serverraum.
                'ia' => (string) ($idx[$pair[0]] ?? ''),
                'ib' => (string) ($idx[$pair[1]] ?? ''),
            ];
        }

        return $out;
    }

    /**
     * Kompaktform fuer die Persistenz in einem Trapper-Item (Zabbix-History).
     *
     * WARUM NICHT DIE SNAPSHOT-FORM DIREKT SPEICHERN
     * ----------------------------------------------
     * snapshot() traegt die Labels JE KANTE ('a','b'). In einem grossen Netz
     * steht derselbe Switch-Name dann an Dutzenden Kanten — und das Ziel ist
     * ein Text-Item, dessen History-Wert begrenzt ist. Deshalb wandern die
     * Labels EINMAL je Host nach 'h', die Kante traegt nur noch Ports/ifIndex.
     * Die Host-IDs stehen ohnehin schon im Schluessel ("idA|idB[#sfx]"), aus
     * dem expand() die Labels wieder zuordnet.
     *
     * Rein und testbar; die eigentliche Kompression (gzip/base64) macht der
     * Sender an der Speichergrenze, nicht diese Methode.
     *
     * @param array $snapshot  Ergebnis von snapshot()
     * @return array{h: array<string,string>, e: array<string,array>}
     */
    public static function compact(array $snapshot): array {
        $h = [];
        $e = [];
        foreach ($snapshot as $k => $entry) {
            if (!is_array($entry)) {
                continue;
            }
            // 'a' gehoert zu ids[0], 'b' zu ids[1] — das Paar ist in snapshot()
            // sortiert, der Schluessel traegt es in derselben Reihenfolge.
            $ids = explode('|', self::pairKey((string) $k));
            $id0 = $ids[0] ?? '';
            $id1 = $ids[1] ?? '';
            if ($id0 !== '' && !isset($h[$id0])) {
                $h[$id0] = (string) ($entry['a'] ?? '');
            }
            if ($id1 !== '' && !isset($h[$id1])) {
                $h[$id1] = (string) ($entry['b'] ?? '');
            }
            $e[(string) $k] = [
                (string) ($entry['pa'] ?? ''),
                (string) ($entry['pb'] ?? ''),
                (string) ($entry['ia'] ?? ''),
                (string) ($entry['ib'] ?? ''),
            ];
        }
        return ['h' => $h, 'e' => $e];
    }

    /**
     * Gegenstueck zu compact(): die gespeicherte Kompaktform zurueck in die
     * snapshot()-Form bringen, damit compare() sie unveraendert vergleichen
     * kann. Labels kommen aus 'h' ueber die Host-IDs im Schluessel; fehlt ein
     * Label (der Host war zum Snapshot-Zeitpunkt schon weg), bleibt es leer.
     *
     * @param array $compact  {h:{id:label}, e:{key:[pa,pb,ia,ib]}}
     * @return array  snapshot()-Form: key => [a,b,pa,pb,ia,ib]
     */
    public static function expand(array $compact): array {
        $h = is_array($compact['h'] ?? null) ? $compact['h'] : [];
        $e = is_array($compact['e'] ?? null) ? $compact['e'] : [];
        $out = [];
        foreach ($e as $k => $fields) {
            if (!is_array($fields)) {
                continue;
            }
            $ids = explode('|', self::pairKey((string) $k));
            $id0 = $ids[0] ?? '';
            $id1 = $ids[1] ?? '';
            $out[(string) $k] = [
                'a'  => (string) ($h[$id0] ?? ''),
                'b'  => (string) ($h[$id1] ?? ''),
                'pa' => (string) ($fields[0] ?? ''),
                'pb' => (string) ($fields[1] ?? ''),
                'ia' => (string) ($fields[2] ?? ''),
                'ib' => (string) ($fields[3] ?? ''),
            ];
        }
        return $out;
    }

    /**
     * Baseline key per edge, index-parallel to $edges; null = not tracked.
     *
     * A single link between two hosts keeps the key it always had,
     * "idA|idB" — so existing baselines, and the port-move detection that
     * relies on the key staying put when a cable is replugged, work as
     * before. PARALLEL links (a LAG, several cables) each get their own key,
     * "idA|idB#<port>": otherwise they would overwrite one another here, and
     * a failed LAG member could never be reported or drawn as ageing.
     *
     * The suffix is the member's port, ifIndex first (stable across label
     * changes, same reasoning as in movedPorts()).
     *
     * @return array<int|string, ?string>
     */
    public static function keys(array $edges): array {
        $pairs = [];
        $count = [];
        foreach ($edges as $i => $e) {
            // Die Internet-Wolke ist virtuell und wird pro Render neu
            // injiziert — sie waere sonst bei jedem Layoutwechsel "neu".
            if (!empty($e['_isInternetEdge'])) {
                $pairs[$i] = null;
                continue;
            }
            $pair = [(string) ($e['from'] ?? ''), (string) ($e['to'] ?? '')];
            sort($pair);
            $pk = $pair[0] . '|' . $pair[1];
            $pairs[$i] = [$pk, $pair];
            // A hosting edge (nt:parent) is not a cable and does not make a
            // physical link "parallel".
            if (($e['_type'] ?? '') !== 'hosts') {
                $count[$pk] = ($count[$pk] ?? 0) + 1;
            }
        }

        $out   = [];
        $taken = [];
        foreach ($edges as $i => $e) {
            if ($pairs[$i] === null) {
                $out[$i] = null;
                continue;
            }
            [$pk, $pair] = $pairs[$i];
            if (($count[$pk] ?? 0) <= 1 || ($e['_type'] ?? '') === 'hosts') {
                $out[$i] = $pk;
                continue;
            }
            $ports = is_array($e['ports'] ?? null) ? $e['ports'] : [];
            $idx   = is_array($e['port_idx'] ?? null) ? $e['port_idx'] : [];
            $sfx = '';
            foreach ([['i', $idx, 0], ['j', $idx, 1], ['p', $ports, 0], ['q', $ports, 1]] as [$tag, $src, $side]) {
                $v = (string) ($src[$pair[$side]] ?? '');
                if ($v !== '') {
                    $sfx = $tag . $v;
                    break;
                }
            }
            $k = $pk . '#' . $sfx;
            for ($n = 2; isset($taken[$k]); $n++) {
                $k = $pk . '#' . $sfx . '~' . $n;
            }
            $taken[$k] = true;
            $out[$i] = $k;
        }
        return $out;
    }

    /** The host-pair part of a key: "idA|idB#i3" -> "idA|idB". */
    public static function pairKey(string $k): string {
        $p = strpos($k, '#');
        return $p === false ? $k : substr($k, 0, $p);
    }

    /**
     * Baseline-Eintraege wegfiltern, deren realer Host-Endpunkt NICHT in der
     * Menge sichtbarer Hostids steht (Review #11, Datenschutz).
     *
     * Die Schluessel tragen die Host-IDs ("idA|idB[#port]"). Ein Endpunkt, der
     * eine numerische Hostid ist, muss in $visible stehen — sonst taucht ein
     * Host, auf den der aufrufende User den Zugriff verloren hat, mit seinem in
     * der Baseline gespeicherten Namen als "removed" auf. Nicht-numerische
     * Endpunkte (Ghosts, Internet-Wolke) bleiben: sie tragen keinen aus Zabbix
     * stammenden Hostnamen, den man leaken koennte.
     *
     * Rein und damit ohne Datenbank testbar; der Aufrufer baut $visible via
     * host.get, das die Leserechte durchsetzt.
     *
     * @param array              $baseline  topo_baseline (key => entry)
     * @param array<string,bool> $visible   sichtbare Hostids als Set
     */
    public static function filterByVisible(array $baseline, array $visible): array {
        $out = [];
        foreach ($baseline as $k => $e) {
            $ok = true;
            foreach (explode('|', self::pairKey((string) $k)) as $id) {
                if ($id !== '' && ctype_digit($id) && empty($visible[$id])) {
                    $ok = false;
                    break;
                }
            }
            if ($ok) {
                $out[$k] = $e;
            }
        }
        return $out;
    }

    /**
     * Carry baseline entries over to the key their link has NOW.
     *
     * The key of a link changes when a second cable joins it ("a|b" becomes
     * "a|b#i1" and "a|b#i2") or when a LAG shrinks back to one. It is the
     * same cable, and without this step the diff would report it as removed
     * and added in one go — and the ageing would put its old key back on the
     * map as a stale line next to the very link it is.
     *
     * Only renamed when the current key is absent from the baseline and the
     * ports prove the identity (sameLink). Anything else stays as it was.
     */
    private static function reconcile(array $baseline, array $current): array {
        $by_pair = [];
        foreach ($current as $ck => $_) {
            $by_pair[self::pairKey((string) $ck)][] = (string) $ck;
        }
        $out   = [];
        $taken = [];
        foreach ($baseline as $k => $e) {
            $pk = self::pairKey((string) $k);
            if (isset($current[$k]) || !is_array($e) || !isset($by_pair[$pk])) {
                $out[$k] = $e;
                continue;
            }
            $neu = null;
            foreach ($by_pair[$pk] as $ck) {
                if (!isset($baseline[$ck]) && !isset($taken[$ck]) && self::sameLink($e, $current[$ck])) {
                    $neu = $ck;
                    break;
                }
            }
            if ($neu === null) {
                $out[$k] = $e;
            } else {
                $out[$neu]   = $e;
                $taken[$neu] = true;
            }
        }
        return $out;
    }

    /**
     * Do two entries of the same pair describe the same cable?
     *
     * EIN KABEL HAT ZWEI ENDEN, UND EINS DAVON REICHT
     * -----------------------------------------------
     * Geprueft wird je Ende, nicht Feld fuer Feld. Wird ein Bündelmitglied
     * am einen Ende umgesteckt, aendert sich dort der Port — am anderen
     * Ende steckt dasselbe Kabel weiter im selben Port, und genau das ist
     * der Beleg, dass es dasselbe ist.
     *
     * Zuerst verglichen wurde stattdessen Feld fuer Feld mit Rueckgabe beim
     * ERSTEN vergleichbaren: ein Umstecken auf Seite A endete damit sofort
     * bei "anderes Kabel". Der Diff meldete dann "Kante weg" plus "Kante
     * neu" statt einer Bewegung, und die Alterung legte fuer die Dauer der
     * TTL eine Geisterlinie neben das Kabel, das sie selbst ist.
     *
     * Zwei Mitglieder desselben Paars koennen sich ein Ende nicht teilen —
     * ein Port traegt ein Kabel. Ein Treffer an einem Ende ist deshalb
     * eindeutig. Der ifIndex hat Vorrang, der Name ist nur Rueckfall.
     */
    private static function sameLink(array $a, array $b): bool {
        if (!array_key_exists('pa', $a)) {
            return false;   // Altbestand ohne Ports: nicht entscheidbar
        }
        foreach ([['ia', 'pa'], ['ib', 'pb']] as [$ifeld, $pfeld]) {
            $x = (string) ($a[$ifeld] ?? '');
            $y = (string) ($b[$ifeld] ?? '');
            if ($x !== '' && $y !== '') {
                if ($x === $y) {
                    return true;
                }
                continue;   // Index entscheidet; der Name darf ihn nicht ueberstimmen
            }
            $x = (string) ($a[$pfeld] ?? '');
            $y = (string) ($b[$pfeld] ?? '');
            if ($x !== '' && $y !== '' && $x === $y) {
                return true;
            }
        }
        return false;
    }

    /**
     * Alternde Kanten: was verschwunden ist, aber noch nicht lange genug.
     *
     * WARUM ES DAS BRAUCHT
     * --------------------
     * Bisher galt: eine Kante wird gemeldet oder sie ist weg. LLDP-Tabellen
     * haben aber Aussetzer — ein Geraet startet neu, eine Discovery faellt
     * einmal aus, ein Poll kommt zu frueh. Die Karte sprang dann jedes Mal:
     * Kante weg, Toast, naechster Poll, Kante wieder da, Toast. Das macht die
     * Aenderungsmeldung wertlos, weil man sie nach dem dritten Fehlalarm
     * ignoriert.
     *
     * UND ES BEANTWORTET DIE OFFENE FRAGE BEIM TOPOLOGY-DIFF
     * -----------------------------------------------------
     * "Eine verschwundene Kante existiert nicht mehr — wie lange zeichnet man
     * sie?" Genau so lange, wie sie altern darf. Beides ist dieselbe Frage,
     * und getrennt gebaut ergaebe es zwei halbe Antworten.
     *
     * ALTBESTAND
     * ----------
     * Eintraege ohne Zeitstempel stammen aus der Zeit vor dieser Funktion.
     * Sie werden NICHT wiederbelebt: sonst zoege die erste Abfrage nach einem
     * Update jede laengst verschwundene Kante als "stale" zurueck auf die
     * Karte. Dieselbe Ueberlegung wie bei den Ports ohne Zeitstempel.
     *
     * @param int $now  Zeitstempel, als Parameter fuer testbare Alterung
     * @param int $ttl  Sekunden, die eine Kante ueberlebt
     * @return array{store: array, stale: array}
     */
    public static function ageOut(?array $baseline, array $current, int $now, int $ttl): array {
        $store = [];
        $stale = [];
        if ($baseline !== null) {
            $baseline = self::reconcile($baseline, $current);
        }

        foreach ($current as $k => $e) {
            $e['seen'] = $now;
            // Wann diese Kante zum ERSTEN Mal gesehen wurde. Gegenstueck zur
            // Alterung: so wie eine verschwundene Kante eine Weile stehen
            // bleibt, ist eine neue eine Weile als neu erkennbar. Beim
            // Wiederauftauchen wird der Wert bewusst NICHT uebernommen — eine
            // Kante, die weg war und zurueckkommt, ist wieder neu.
            // OHNE Baseline gibt es keinen Vergleichspunkt, also ist NICHTS
            // neu — genauso wie compare() beim ersten Lauf nichts meldet.
            //
            // Ohne diese Unterscheidung bekaeme beim ersten Poll jede Kante
            // 'first = jetzt' und die ganze Karte leuchtete gruen. Ohne APCu
            // liefert NtCache::get() IMMER null, dort waere es also der
            // Dauerzustand — und bei jedem Wechsel der Gruppenauswahl
            // ebenfalls, weil der Cache-Schluessel die Gruppen enthaelt.
            $vorher = $baseline[$k] ?? null;
            if ($baseline === null) {
                unset($e['first']);
            } else {
                $e['first'] = (is_array($vorher) && empty($vorher['stale']) && !empty($vorher['first']))
                    ? (int) $vorher['first']
                    : $now;
            }
            $store[$k] = $e;
        }

        foreach (($baseline ?? []) as $k => $e) {
            if (isset($current[$k]) || !is_array($e)) {
                continue;
            }
            $seen = (int) ($e['seen'] ?? 0);
            if ($seen <= 0 || ($now - $seen) > $ttl) {
                continue;   // ohne Zeitstempel oder zu alt -> endgueltig weg
            }
            // seen NICHT auffrischen: sonst altert die Kante nie und bliebe
            // fuer immer auf der Karte stehen.
            //
            // Die Markierung ist noetig, weil die alternde Kante im Speicher
            // BLEIBT: ohne sie faende compare() sie bei jedem folgenden Poll
            // erneut "in der Baseline, aber nicht aktuell" und meldete sie
            // wieder und wieder als verschwunden.
            $e['stale'] = true;
            $store[$k] = $e;
            $stale[$k] = $e;
        }

        return ['store' => $store, 'stale' => $stale];
    }

    /**
     * Vergleicht zwei Staende.
     *
     * @return array{added: array, removed: array, moved: array}
     */
    public static function compare(?array $baseline, array $current): array {
        $res = ['added' => [], 'removed' => [], 'moved' => []];

        if (!is_array($baseline)) {
            return $res;
        }
        $baseline = self::reconcile($baseline, $current);

        // Wie viele Kabel liegen zwischen diesem Hostpaar — vorher und jetzt?
        //
        // WARUM DIE MELDUNG DAS BRAUCHT
        // -----------------------------
        // Bis 5.3 war "Kante weg" dasselbe wie "Verbindung weg", weil ein
        // Paar eine Kante hatte. Mit parallelen Links stimmt das nicht mehr:
        // faellt EIN Mitglied eines Buendels aus, meldete die Karte "link
        // core <-> acc disappeared" — und die Verbindung steht, drei von vier
        // Kabeln tragen sie weiter. Der Satz schickt damit jemanden in den
        // Serverraum, der dort nichts verloren hat, und beim naechsten Mal
        // glaubt er der Meldung nicht mehr.
        //
        // Gezaehlt wird pro PAAR, nicht pro Kante: daraus wird "3 von 4".
        $cur_pairs = $base_pairs = [];
        foreach ($current as $ck => $_) {
            $p = self::pairKey((string) $ck);
            $cur_pairs[$p] = ($cur_pairs[$p] ?? 0) + 1;
        }
        foreach ($baseline as $bk => $be) {
            // Alternde Eintraege zaehlen nicht mit: sie stehen noch im
            // Speicher, aber als "war mal da", nicht als Kabel.
            if (is_array($be) && !empty($be['stale'])) {
                continue;
            }
            $p = self::pairKey((string) $bk);
            $base_pairs[$p] = ($base_pairs[$p] ?? 0) + 1;
        }
        // Zusatzangaben NUR fuer Mitglieder eines Buendels (Schluessel mit
        // '#'). Bei einer einzelnen Leitung bleibt die Meldung wie bisher —
        // "Kabel 1 von 1 weg" waere eine Verschlimmbesserung.
        $kabel = static function(string $k, $entry, array $extra): array {
            if (strpos($k, '#') === false || !is_array($entry)) {
                return [];
            }
            return $extra + [
                'pa' => (string) ($entry['pa'] ?? ''),
                'pb' => (string) ($entry['pb'] ?? ''),
            ];
        };

        foreach ($current as $k => $now) {
            // Ein alternder Eintrag zaehlt hier als NICHT vorhanden: die Kante
            // war weg, ist zurueck, und das ist eine Nachricht. Sonst
            // widersprechen sich Karte und Meldung — die Karte zeigt sie als
            // neu (ageOut setzt 'first' zurueck), der Toast schwiege.
            $vorhanden = isset($baseline[$k])
                && !(is_array($baseline[$k]) && !empty($baseline[$k]['stale']));
            if (!$vorhanden) {
                // Der Schluessel traegt die Host-IDs ("idA|idB"). Ohne ihn
                // liefert der Diff nur Labels, und die Karte kann die
                // betroffene Kante nicht finden — genau das stand dem
                // Hervorheben auf der Karte im Weg.
                $res['added'][] = ['a' => $now['a'], 'b' => $now['b'], 'k' => $k]
                    + $kabel((string) $k, $now,
                        ['n' => $cur_pairs[self::pairKey((string) $k)] ?? 1]);
                continue;
            }

            $was = $baseline[$k];
            $m   = self::movedPorts($was, $now);

            if ($m !== null) {
                $res['moved'][] = $m;
            }
        }

        foreach ($baseline as $k => $was) {
            // Bereits als alternd gemeldete Kanten nicht erneut melden — sie
            // stehen noch auf der Karte und wurden beim Verschwinden angesagt.
            if (is_array($was) && !empty($was['stale'])) {
                continue;
            }
            if (!isset($current[$k])) {
                $pk = self::pairKey((string) $k);
                $res['removed'][] = [
                    'a' => self::label($was, 'a', 0),
                    'b' => self::label($was, 'b', 1),
                    'k' => $k,
                ] + $kabel((string) $k, $was, [
                    'left' => $cur_pairs[$pk] ?? 0,
                    'was'  => $base_pairs[$pk] ?? 0,
                ]);
            }
        }

        return $res;
    }

    /**
     * Hat sich an DIESER Kante ein Port geaendert?
     *
     * Gibt null zurueck, wenn nichts entschieden werden kann — das ist der
     * Normalfall bei Altbestand ohne Ports und bei Geraeten, die gar keine
     * Portnamen melden. Lieber nichts sagen als etwas Falsches.
     */
    private static function movedPorts($was, array $now): ?array {
        // Altbestand: numerisch indiziertes [labelA, labelB], keine Ports.
        // Der spaeter hinzugekommene Zeitstempel 'seen' zaehlt hier NICHT als
        // Feld — verglichen werden nur die Ports.
        if (!is_array($was) || !array_key_exists('pa', $was)) {
            return null;
        }

        $changed = [];
        foreach ([['pa', 'a', 'ia'], ['pb', 'b', 'ib']] as $seite) {
            // Vorrang hat der ifIndex; nur wo er auf BEIDEN Staenden fehlt,
            // bleibt der Label-Vergleich als Rueckfall. So loest ein Label-
            // Wechsel bei gleichem Index keinen Alarm mehr aus.
            $iv = (string) ($was[$seite[2]] ?? '');
            $in = (string) ($now[$seite[2]] ?? '');
            if ($iv !== '' && $in !== '') {
                if ($iv === $in) {
                    continue;   // selber Port, egal wie er gerade heisst
                }
                $changed[] = [
                    'host' => (string) ($now[$seite[1]] ?? ''),
                    'from' => (string) ($was[$seite[0]] ?? $iv),
                    'to'   => (string) ($now[$seite[0]] ?? $in),
                ];
                continue;
            }

            $vorher  = (string) ($was[$seite[0]] ?? '');
            $nachher = (string) ($now[$seite[0]] ?? '');

            // Ein leerer Wert auf EINER Seite heisst nicht "umgesteckt",
            // sondern "unbekannt": das Geraet meldet den Port nicht mehr
            // (oder erstmals). Ein Wechsel von "" auf "Gi1/0/5" ist ein
            // Datenzuwachs, keine Bewegung am Kabel.
            if ($vorher === '' || $nachher === '' || $vorher === $nachher) {
                continue;
            }

            $changed[] = [
                'host' => (string) ($now[$seite[1]] ?? ''),
                'from' => $vorher,
                'to'   => $nachher,
            ];
        }

        if (!$changed) {
            return null;
        }

        return [
            'a'     => (string) ($now['a'] ?? ''),
            'b'     => (string) ($now['b'] ?? ''),
            'ports' => $changed,
        ];
    }

    /** Label aus altem (numerisch) oder neuem (assoziativ) Eintrag holen. */
    private static function label($entry, string $key, int $idx): string {
        if (!is_array($entry)) {
            return '';
        }
        return (string) ($entry[$key] ?? $entry[$idx] ?? '');
    }
}
