<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Actions;

use Modules\NetworkTopology\Topology\HostMetadata;
use Modules\NetworkTopology\Topology\MetricExtractor;
use Modules\NetworkTopology\Topology\LldpEdgeBuilder;
use Modules\NetworkTopology\Topology\HostTagParser;
use Modules\NetworkTopology\Topology\ExpectedLinks;
use Modules\NetworkTopology\Topology\HopScope;
use Modules\NetworkTopology\Topology\ManualLinks;
use Modules\NetworkTopology\Topology\NodeBuilder;
use Modules\NetworkTopology\Topology\HwSensorParser;
use Modules\NetworkTopology\Topology\StructuralKpi;
use Modules\NetworkTopology\Topology\OspfNeighborParser;
use Modules\NetworkTopology\Topology\OspfEdgeBuilder;
use Modules\NetworkTopology\Topology\BgpPeerParser;
use Modules\NetworkTopology\Topology\BgpEdgeBuilder;
use Modules\NetworkTopology\Topology\PortNameParser;
use Modules\NetworkTopology\Topology\ProblemLoader;
use Modules\NetworkTopology\Topology\SlaResolver;
use Modules\NetworkTopology\Topology\VlanParser;
use Modules\NetworkTopology\Topology\TopoDiff;
use Modules\NetworkTopology\Topology\FdbParser;
use Modules\NetworkTopology\Topology\FdbAdjacency;
use Modules\NetworkTopology\Topology\TransitShadow;
use Modules\NetworkTopology\Topology\ArpParser;
use Modules\NetworkTopology\Topology\IpAdjacency;
use Modules\NetworkTopology\Topology\VpnStatus;
use CControllerResponseFatal;
use API;
use Manager;

class NetworkTopologyData extends NetworkTopologyController {

    /**
     * Wie lange eine nicht mehr gemeldete Kante auf der Karte bleibt, bevor
     * sie endgueltig verschwindet.
     *
     * 15 Minuten, weil die LLDP-Discovery ueblicherweise deutlich seltener
     * laeuft als der Karten-Refresh: ein einzelner ausgefallener Durchlauf
     * darf die Verbindung nicht loeschen. Laenger waere schlechter — dann
     * stuenden echte Abbauten zu lange als "alternd" auf der Karte.
     */
    private const STALE_TTL = 900;

    /**
     * Wie lange eine neu aufgetauchte Kante als "neu" markiert bleibt.
     *
     * Kuerzer als STALE_TTL: eine neue Verbindung ist eine erfreuliche
     * Nachricht, eine verschwundene eine, der man nachgehen muss. Fuenf
     * Minuten reichen, um sie beim naechsten Blick auf die Karte zu sehen,
     * ohne dass sie dort tagelang gruen leuchtet.
     */
    private const NEW_TTL = 300;

    // Schutz vor CSRF-Last-Abuse (Lese-Endpoint, kein CSRF-Token):
    // Cap auf max 100 Gruppen pro Request. Realistisch hat ein User
    // selten >10 Gruppen ausgewaehlt — 100 ist 10x Sicherheits-Puffer
    // gegen einen Browser-Cross-Origin-Trigger mit riesigem Group-Array.
    /**
     * Wie viele Hosts je Item-Abruf. Eine SPEICHER-Groesse, keine Geschwindigkeit.
     *
     * Nachgemessen an 5.000 Hosts mit je 24 Ports — dem unguenstigsten Fall,
     * einer reinen Switch-Landschaft, 840.000 Items:
     *
     *   ohne Stueckelung   566 MB   (PHP bricht bei 128 MB ab)
     *   Stueck 500         127 MB
     *   Stueck 250         103 MB
     *   Stueck 150          90 MB
     *   Stueck 100          86 MB
     *   Stueck  50          82 MB
     *
     * Unterhalb von etwa 100 bringt es nichts mehr: die verbleibenden ~80 MB
     * sind das VERDICHTETE ERGEBNIS selbst, und das muss liegen bleiben. Nach
     * unten begrenzt also nicht die Stueckgroesse, sondern das Ergebnis.
     *
     * 150 laesst in einem 128-MB-Frontend rund 38 MB Luft und braucht fuer
     * 5.000 Hosts 34 Abfragen. Der realistischere Fall — 5.000 Server mit je
     * zwei Interfaces statt 24 — liegt bei 22 MB und 63 ms.
     *
     * Die Laufzeit haengt kaum daran (704 bis 738 ms ueber alle Stueckgroessen
     * hinweg gemessen); was kleinere Stuecke wirklich kosten, sind Roundtrips
     * zur API, und die bildet die Messung nicht ab.
     */
    private const HOSTS_PER_ITEM_CHUNK = 150;

    /**
     * Item-Schluessel, die einen NACHBARN benennen — jede Quelle, aus der eine
     * Kante entsteht. Die Suche ist eine Teilstring-Suche (searchByAny).
     *
     * EINE Liste fuer beide Abfragen, die Kanten bauen: die Hauptabfrage und
     * hopScope(). Vorher standen zwei, und sie liefen auseinander: der
     * Hop-Abfrage fehlten uplink.id und mndp, der Hop-Modus kannte also keine
     * einzige UniFi- oder MNDP-Kante und zeigte um einen UniFi-Switch nur den
     * Switch selbst. Das vierte Mal in einem Release dasselbe Muster — die
     * Auswertung existiert, die Daten kommen nie an (vorher ifName/ifDescr/
     * ifAlias, uplink.id und mndp in der Hauptabfrage).
     *
     *   uplink.id   UniFi Network API: exakter Schluessel, kein Protokoll
     *   mndp        MikroTik MNDP, als eigene Quelle bewertet —
     *               'mndp.neighbor' enthaelt keinen der uebrigen Begriffe
     *   neighbor.sysName / discovery.neighbor   generisch, Ubiquiti, custom
     */
    private const EDGE_NAME_KEYS = [
        'lldpRemSysName', 'cdpCacheDeviceId',
        'neighbor.sysName', 'discovery.neighbor',
        'mndp', 'uplink.id',
    ];

    private const MAX_GROUPS = 100;

    /**
     * TTL des Response-Caches in Sekunden.
     *
     * Diese Action ist der teuerste Endpoint des Moduls (Host + Trigger +
     * Problem + Item + gebatchte Lastvalues + LLDP) und war als einzige der
     * sieben cachenden Actions ohne Response-Cache — sie hielt in NtCache nur
     * die Topologie-Baseline.
     *
     * Der Client dedupliziert seit 5.0 bereits innerhalb EINER Seite (mehrere
     * Widgets auf einem Dashboard teilen sich eine Anfrage). Das hilft aber
     * nicht ueber Tabs, Nutzer und die Kartenansicht hinweg — genau die Faelle
     * deckt dieser Cache ab.
     *
     * Hier standen 15 s, begruendet damit, dass sie "deutlich unter jedem
     * Refresh-Intervall" liegen — Dashboard 1 min, Karte 30 s. Genau diese
     * Praemisse gilt nicht mehr: oberhalb von 400 Knoten laeuft der
     * Karten-Refresh seit 5.4.2 auf zwei Minuten (refreshIntervallMs in
     * utils.js). Ein Fenster von 15 Sekunden kann dort NIE greifen, und auf
     * dem Lasttest ist es auch nie: 0 % Trefferquote bei einem Aufruf, der
     * 4,7 Sekunden kostet.
     *
     * 60 s liegen auf dem Dashboard-Default und darunter bei der kleinen
     * Karte. Was der Cache ausliefert, sind letzte Werte, die selbst im
     * Poll-Intervall entstehen — meist eine Minute oder mehr. Eine Minute
     * Alter heisst also hoechstens "ein Durchgang hinterher", nicht
     * "veraltet".
     *
     * Dem einzelnen Betrachter bringt das nichts, der liegt mit zwei Minuten
     * ohnehin ausserhalb. Es greift bei MEHREREN: zweiter Tab, zweiter
     * Nutzer, Widgets neben der Karte. Die teure Arbeit faellt dann einmal
     * an statt dreimal.
     */
    private const CACHE_TTL = 60;

    /**
     * #35 Kaltaufbau-Schutz — drei zusammengehoerige Groessen.
     *
     * Der 60-s-Response-Cache (CACHE_TTL) deckt nur TREFFER ab. Ein MISS —
     * abgelaufen, erster Aufruf, Tab nach Pause — baut den ganzen Graphen teuer
     * neu, und der items:last-Rueckfall kann auf partitioniertem MariaDB-History
     * so lange ueber alte Partitionen scannen, dass das Gateway (nginx-504) vorher
     * abbricht. Parallele Kalt-Requests desselben Users taten das bisher ALLE
     * zugleich (Thundering Herd). #35 aus dem Feld, mit Zahlen: 104 Mio Zeilen,
     * 33 Tagespartitionen, 30-s-Timeout -> 504; mit Single-Flight + letztem
     * gutem Stand 1,8-2 s.
     *
     *   REBUILD_LOCK_TTL — Lebensdauer der Single-Flight-Sperre. Selbstheilung,
     *     falls der Builder nicht freigibt; in der Groessenordnung der
     *     Gateway-Frist.
     *   SNAPSHOT_TTL     — der "letzte gute Stand", den wartende Requests
     *     bekommen, waehrend einer baut. Muss den 60-s-Response-Cache ueberleben,
     *     sonst ist er beim Miss schon weg und der Stale-Pfad greift nie; 5 min
     *     decken auch einen langen (pathologischen) Kaltbau ab. Das RECHTE-
     *     Veraltungsfenster, das ein laengerer Snapshot gegenueber dem 60-s-Cache
     *     aufrisse, schliesst die host.get-Nachpruefung in cachedHostsStillVisible()
     *     beim Ausliefern — nicht die TTL (#35-Review).
     *   REBUILD_WAIT_*   — ganz kalt (noch kein Snapshot): so lange auf den
     *     frischen Cache des Builders warten, bevor man doch selbst baut. Kurz
     *     gehalten, um keinen FPM-Worker lange zu binden; der Erst-Herd ist ein
     *     einmaliger Preis, danach existiert immer ein Snapshot.
     */
    private const REBUILD_LOCK_TTL   = 30;
    private const SNAPSHOT_TTL       = 300;
    private const REBUILD_WAIT_TRIES = 10;
    private const REBUILD_WAIT_US    = 300000;   // 0,3 s × 10 = bis 3 s

    // Deckel fuer den opt-in Topologie-Snapshot (&snapshot=1), der in ein
    // Text-History-Item wandert. Kompaktform + gzip halten das klein (grobe
    // Messung ~4 B/Kante gzip), aber ein Text-Wert hat eine Grenze — darum ein
    // harter Deckel mit Trunkierungs-Flag statt stillem Abschneiden. 4000 Kanten
    // deckt jedes reale Netz, das wir gemessen haben (nt-last: ~3000 Hosts).
    private const MAX_SNAPSHOT_EDGES = 4000;

    /**
     * Zeitfenster fuer den schnellen Weg in fetchLastValues(), in Sekunden.
     *
     * Eine Stunde, und die Zahl ist gemessen, nicht gewaehlt: 15 Minuten
     * waren gleich schnell, 2 Stunden schon langsamer, 24 Stunden
     * langsamer als gar kein Fenster. Eine Stunde liegt am flachen Ende
     * der Kurve und faengt zugleich Items mit stuendlichem Intervall ein,
     * die sonst alle in den Rueckfall liefen.
     *
     * Wer sie vergroessert, macht den schnellen Weg langsamer UND spart
     * nur Nachzuegler, die ohnehin billig sind. Wer sie verkleinert, spart
     * fast nichts und schiebt mehr in den Rueckfall.
     */
    private const LASTVALUE_FENSTER = 3600;

    /** Wie viele Itemids in ein IN(...) des Fenster-Scans gehen. */
    private const LASTVALUE_FENSTER_CHUNK = 1000;

    /**
     * Stueckgroesse des Rueckfalls. Gemessen fast wirkungslos (13 % zwischen
     * 20 und 300), deshalb ein Wert, der die SQL-Zeichenkette handlich
     * haelt, statt einer, der etwas verspricht.
     */
    private const LASTVALUE_RUECKFALL_CHUNK = 200;

    /**
     * Host+hops mode: upper bound for the hop distance. Mirrors MAX_HOPS in
     * the client-side focus mode (focus-mode.js) — one shared mental model.
     */
    private const MAX_HOPS = 6;

    /**
     * Host+hops mode: upper bound for the number of hosts in the scope.
     *
     * The group mode has MAX_GROUPS; the hop mode had nothing, and on a large
     * network six hops reach practically every device. The whole pipeline
     * then ran over all of them in ONE request, nginx cut it off after its
     * 60 s default, and the browser was left with an HTML error page.
     * HopScope::cap() keeps the nearest hosts, so the map stays correct
     * around the focus host and only the outer rings are missing — the
     * response says so (scope_truncated), the client shows a warning.
     *
     * 1000 is far past what a hop map can show legibly and well below the
     * 5000 hosts at which HOSTS_PER_ITEM_CHUNK was measured.
     *
     * MEASURED 2026-09-27, and the number survives — but not for the reason
     * it was chosen. A 2000-host tree (branching 4, depth 6) was built on the
     * load-test cluster from nt:parent tags, and the enrichment calls were
     * timed against it:
     *
     *   100 hosts  2.07 s      1000 hosts  3.14 s      2000 hosts  4.15 s
     *
     * Twenty times the hosts for twice the time. THE HOST COUNT IS NOT THE
     * COST. Those hosts carry five items each; the 200 SNMP hosts next to
     * them carry 57.5, and there the picture changes: item.get follows the
     * ITEM count (11,495 items 1.42 s, 10,000 items 1.51 s — the same, at a
     * tenth of the hosts), and history.get follows it too, sub-linearly:
     *
     *   500 items 1.63 s   1500 items 2.37 s   3000 items 3.03 s   6537 items 3.86 s
     *
     * Extrapolated to a campus host at 57.5 items: 1000 hosts are 57,500
     * items, around 16 s of history plus 7 s of item.get, so 25-30 s in the
     * API alone on the four shared cores of the test VM — and 2000 hosts land
     * near 50 s, which is where nginx's 60 s begins to matter. That is
     * exactly the report in #22.
     *
     * So the honest form of this limit is "about 60,000 items", and 1000
     * hosts is that number divided by a typical switch. On beefier hardware
     * it is conservative; for a host with 200 items it is already too high.
     * If it ever needs to move, move it against items, not hosts.
     *
     * The cut itself was verified against the same tree: 6 hops reach 2000,
     * 1000 are shown, and complete_hops comes back as 4 — the last ring that
     * fits whole, since the cumulative count goes 341 at hop 4 and 1365 at
     * hop 5.
     */
    private const MAX_HOP_HOSTS = 1000;

    /**
     * Spitzenverbrauch VOR dem Kantenbau, oder null, wenn gar nicht gebaut
     * wurde (Cache-Treffer).
     *
     * Eine Eigenschaft und keine lokale Variable, weil die Marke in
     * doAction() gesetzt und in respondData() gelesen wird — zwei Methoden.
     * Als lokale Variable war sie beim Lesen schlicht undefiniert, PHP machte
     * daraus 0, und der Diag-Tab meldete den GESAMTEN Spitzenwert geteilt
     * durch die Kantenzahl: 28 KB je Kante statt der gemessenen 5,9. Die Zahl
     * sah plausibel genug aus, um sie fast zu glauben — aufgefallen ist es
     * daran, dass sie mit dem Spitzenwert uebereinstimmte, und bestaetigt im
     * php-fpm-Log ("Undefined variable").
     *
     * Gemessen mit memory_get_usage(), NICHT mit memory_get_peak_usage().
     *
     * Zwei Anlaeufe waren vorher falsch, jeder auf eigene Art. Der erste nahm
     * peak(true): das waechst in Bloecken von zwei Megabyte, und eine
     * Differenz daraus ist auf 2 MB gerundet — dabei kam stur "7,1 KB/edge"
     * bei stur "10,0 MB" heraus, zu glatt fuer eine Messung. Der zweite nahm
     * peak(false), fein genug, aber immer noch der HOECHSTSTAND: der entsteht
     * beim Holen und Aufbereiten der Items, also BEVOR eine Kante existiert,
     * und bewegt sich danach nicht mehr. Die Differenz war null, und die
     * Spalte blieb leer.
     *
     * Was MAX_EDGES schuetzt, ist nicht die Spitze waehrend des Bauens,
     * sondern was danach LIEGENBLEIBT — die Kantenliste selbst. Das misst der
     * aktuelle Verbrauch vorher gegen nachher. Fuer den Vergleich gegen
     * memory_limit bleibt peak(true) richtig, denn danach bemisst PHP die
     * Grenze: zwei Fragen, zwei Instrumente.
     */
    private ?int $mem_vor_kanten = null;

    /**
     * Zeit je Abschnitt in Millisekunden, in der Reihenfolge des Durchlaufs.
     *
     * Der Anlass: bei 1000 Geraeten brauchte diese Action 4,4 Sekunden, und
     * der Diag-Tab konnte nur sagen DASS, nicht WO. Ohne diese Aufteilung
     * optimiert man die Stelle, die man sich vorstellt, statt der, die
     * kostet — beim Hop-Limit war die Vermutung "Hosts" schon einmal falsch
     * und die Antwort "Items".
     *
     * Wiederholte Marken addieren sich. Das ist fuer 'items' noetig, die je
     * Stueck einmal anfaellt; eine Zuweisung wuerde nur das letzte Stueck
     * zeigen.
     */
    private array $phasen = [];

    /** Zeitpunkt der letzten Marke. */
    private float $phase_t = 0.0;

    /**
     * Wie viele Items in DIESEM Aufruf geholt wurden — und damit, wie viele
     * letzte Werte einzeln nachgeschlagen werden mussten.
     *
     * Die Zahl ist der Kostentreiber. items:last traegt 85 % der Laufzeit,
     * und diese Phase besteht aus genau einem Nachschlag je Item. Bisher war
     * sie hochgerechnet: 3900 ms gemessen, 490 ms fuer 6000 Items im
     * Vergleichslauf, macht "ungefaehr 47.000". Eine Hochrechnung ist keine
     * Messung, und auf ihr sollte kein Umbau stehen.
     *
     * null bei Cache-Treffer: dann wurde nichts geholt, und eine 0 saehe aus
     * wie ein Ergebnis.
     */
    private ?int $item_zahl = null;

    private function markiere(string $name): void {
        $jetzt = microtime(true);
        if ($this->phase_t > 0.0) {
            $this->phasen[$name] = round(($this->phasen[$name] ?? 0)
                + ($jetzt - $this->phase_t) * 1000, 1);
        }
        $this->phase_t = $jetzt;
    }

    /**
     * TTL of the discovered edge graph (host+hops mode). LLDP tables change
     * on the scale of minutes, and the graph is rebuilt per user anyway —
     * 60 s makes repeated hop queries (banner +/− clicks, 30 s refresh)
     * cheap without serving a noticeably stale neighbourhood.
     */
    private const EDGE_GRAPH_TTL = 60;

    // Ab wann ein Proxy als "nicht erreichbar" (blinder Fleck) gilt: lastaccess
    // aelter als dieses Fenster. Online-Proxys melden im Sekundentakt; die
    // Grenze ist bewusst grosszuegig (10 min), damit ein kurz verzoegerter
    // Proxy keinen falschen blinden Fleck ausloest. (Proxy-Perspektive, #2.)
    private const PROXY_STALE_SECONDS = 600;

    protected function init(): void {
        $this->disableCsrfValidation();
    }

    protected function checkInput(): bool {
        if (!$this->requireAjax()) return false;
        $ret = $this->validateInput([
            'groupids' => 'array_id',
            // Host+hops mode: scope the map to one host and its neighbourhood
            // instead of a host-group selection. hostid wins over groupids.
            'hostid'   => 'id',
            'hops'     => 'int32',
            // Nur die Widgets setzen das. Siehe respondData(): sie haben keinen
            // View-Controller und kommen sonst nie an manuelle Verbindungen.
            'manual_links' => 'in 0,1',
            // Opt-in: der Historie-Sender (topo-change-sender.sh) fordert damit
            // einen kompakten Voll-Snapshot in der Antwort an. UI-Sessions
            // setzen es nie — so bleibt die normale Antwort unveraendert.
            'snapshot'     => 'in 0,1',
        ]);
        if (!$ret) $this->setResponse(new CControllerResponseFatal());
        return $ret;
    }

    protected function checkPermissions(): bool {
        return $this->getUserType() >= USER_TYPE_ZABBIX_USER;
    }

    protected function doAction(): void {
        // Grosszuegiges Rate-Limit: data ist der teuerste Endpoint (Host + Trigger
        // + Problem + Item + gebatchte Lastvalues). Der Auto-Refresh macht ~1
        // Call/30s, manuelles Gruppen-Umschalten ein paar mehr — 30/10s trifft
        // legitime Nutzung nie, kappt aber ein Runaway-Skript / viele Tabs.
        if (!$this->throttle('data', 30, 10)) return;
        $_t0 = microtime(true);
        $this->phase_t = $_t0;
        $groupids = $this->getInput('groupids', []);

        // Host+hops mode: the map is scoped to ONE host and its N-hop
        // neighbourhood instead of a host-group selection. The neighbourhood
        // is resolved FIRST (cheap discovery over neighbour-name items only,
        // see hopScope()) — the expensive enrichment pipeline below then runs
        // unchanged, just on 'hostids' instead of 'groupids'.
        $hostid    = (string) $this->getInput('hostid', '0');
        $hops      = max(1, min(self::MAX_HOPS, (int) $this->getInput('hops', 1)));
        $host_mode = ($hostid !== '' && $hostid !== '0');
        $scope_hostids = [];
        $scope_info    = null;

        if ($host_mode) {
            $scope_info    = $this->hopScope($hostid, $hops);
            $scope_hostids = $scope_info['hostids'];
            if (!$scope_hostids) {
                // Focus host not visible/monitored for this user — same
                // response shape as an empty group selection.
                $this->jsonResponse(['nodes' => [], 'edges' => []]);
                return;
            }
            $groupids = [];
            $requested_groups = 0;
            // Own cache-key space ('host' prefix): a host scope must never
            // collide with a groupids list in data_payload/topo_baseline.
            $cache_parts = ['host', $hostid, (string) $hops];
        } else {
            if (!$groupids) {
                $this->jsonResponse(['nodes' => [], 'edges' => []]);
                return;
            }
            // Nicht still abschneiden: die Zahlen gehen mit in die Antwort, damit das
            // Frontend warnen kann, statt ein unvollstaendiges Bild als vollstaendig
            // darzustellen.
            $requested_groups = count($groupids);
            if ($requested_groups > self::MAX_GROUPS) {
                $groupids = array_slice($groupids, 0, self::MAX_GROUPS);
            }
            $cache_parts = [$groupids];
        }

        // Response-Cache. Der Schluessel ist user- UND gruppengebunden (das
        // Scoping macht NtCache); ohne APCu ist der Aufruf ein No-Op und alles
        // laeuft wie bisher.
        //
        // Gecacht wird nur der TEURE Teil. Bewusst NICHT im Cache:
        //   topo_changes    beruht auf einem Diff gegen die letzte Abfrage. Aus
        //                   dem Cache bedient, liefe der Diff nur noch bei
        //                   Cache-Misses — dieselbe "neue Verbindung" wuerde
        //                   fuer die Dauer der TTL wiederholt gemeldet und
        //                   dazwischen Aenderungen verschluckt.
        //   requested_count haengt am UNGEKUERZTEN Eingabewert, der nicht im
        //                   Schluessel steckt: zwei Anfragen mit 150 und 100
        //                   Gruppen teilen sich nach dem Kuerzen denselben
        //                   Eintrag, muessen aber verschieden warnen.
        $cached = NtCache::get('data_payload', $cache_parts);
        if (is_array($cached)) {
            // RECHTE-NACHPRUEFUNG auch hier (Review 5.6.40, P1-d). Der Key
            // traegt nur Rolle+Typ (permSig), nicht die effektiven Hostgruppen-
            // Rechte — die zu ermitteln IST der teure Fetch. Verliert ein User
            // Gruppenzugriff bei gleicher Rolle/Typ, bliebe der Key gleich und
            // dieser 60-s-Treffer zeigte ihm bis TTL eine Karte mit jetzt
            // unsichtbaren Hosts. Der laenger lebende Stale-Snapshot prueft das
            // schon; der regulaere Treffer tat es NICHT — das war das eigentlich
            // immer offene Fenster. Dieselbe billige Gegenpruefung auf beiden
            // Pfaden (ein host.get nur auf die Knoten-Hostids, als AKTUELLER
            // User). Bei nachweislich entzogener Sicht den Payload VERWERFEN und
            // unten frisch (rechtegefiltert) neu bauen.
            if ($this->cachedHostsStillVisible($cached)) {
                $this->respondData($cached, $cache_parts, $requested_groups, count($groupids), $_t0, true, $scope_info);
                return;
            }
            // Sicht nicht bestaetigt -> Treffer fallen lassen, regulaer neu bauen.
        }

        // #35 Kaltaufbau-Schutz (Single-Flight + Stale-While-Rebuild).
        // Cache-Miss: GENAU EINER baut neu. Die Sperre ist pro User+Map (NtCache
        // keyt die uid und die cache_parts mit). Fail-open ohne APCu -> lock()
        // gibt true, jeder baut wie bisher.
        $rebuild_lock = NtCache::lock('data_rebuild', $cache_parts, self::REBUILD_LOCK_TTL);
        if (!$rebuild_lock) {
            // Ein anderer Request baut gerade. Statt eines zweiten teuren Baus:
            $snapshot = NtCache::get('data_snapshot', $cache_parts);
            // RECHTE-NACHPRUEFUNG vor dem Ausliefern (#35-Review, rhysjoseph):
            // Der Cache-Key traegt nur Rolle + Benutzertyp (permSig), nicht die
            // effektiven Hostgruppen-Rechte — die zu ermitteln IST der teure
            // Fetch. Verliert ein User Gruppenzugriff bei gleicher Rolle/Typ,
            // bliebe der Key gleich und der laenger lebende Snapshot zeigte ihm
            // bis SNAPSHOT_TTL eine Karte mit jetzt unsichtbaren Hosts. Darum
            // billig gegenpruefen (ein host.get nur auf die Knoten-Hostids, als
            // AKTUELLER User), und den Snapshot nur ausliefern, wenn ALLE seine
            // Hosts noch sichtbar sind — sonst durchfallen auf Warten/Neubau, der
            // korrekt rechtegefiltert baut. Schliesst das Fenster, das der
            // laenger lebende Snapshot sonst gegenueber dem 60-s-Response-Cache
            // aufriss.
            if (is_array($snapshot) && $this->cachedHostsStillVisible($snapshot)) {
                // Letzter guter Stand (hoechstens SNAPSHOT_TTL alt). respondData
                // behandelt ihn wie einen Cache-Treffer — derselbe Pfad, den der
                // 60-s-Cache oben nimmt, inklusive topo_changes-Diff.
                $this->respondData($snapshot, $cache_parts, $requested_groups, count($groupids), $_t0, true, $scope_info);
                return;
            }
            // Ganz kalt, noch kein Snapshot: kurz auf den frischen Cache des
            // Builders warten, dann ausliefern. Das ist der einmalige Erst-Aufruf.
            for ($_w = 0; $_w < self::REBUILD_WAIT_TRIES; $_w++) {
                usleep(self::REBUILD_WAIT_US);
                $fresh = NtCache::get('data_payload', $cache_parts);
                if (is_array($fresh)) {
                    $this->respondData($fresh, $cache_parts, $requested_groups, count($groupids), $_t0, true, $scope_info);
                    return;
                }
            }
            // Wartefenster erschoepft (der Builder braucht laenger als wir warten):
            // lieber selbst bauen als eine leere Karte zeigen. Ohne Sperre — die
            // bleibt beim Erstbauer, unser unlock() unten laeuft deshalb ins Leere
            // (ist durch $rebuild_lock=false gegen das Freigeben fremder Sperren
            // geschuetzt).
        } else {
            // Double-checked: zwischen dem Miss oben und dieser Sperre kann ein
            // anderer Builder fertig geworden und den frischen Cache gesetzt
            // haben. Dann seinen Stand ausliefern statt ein zweites Mal teuer zu
            // bauen — und die eben genommene Sperre gleich wieder freigeben.
            $fresh = NtCache::get('data_payload', $cache_parts);
            if (is_array($fresh)) {
                NtCache::unlock('data_rebuild', $cache_parts);
                $this->respondData($fresh, $cache_parts, $requested_groups, count($groupids), $_t0, true, $scope_info);
                return;
            }
        }

        // Graph bauen (Hosts → Items → Kanten → Knoten). Genau DIESELBE
        // Assemblierung nutzt die Topologie-API (NetworkTopologyApi) — eine
        // Quelle, keine Divergenz. Nur der Scope unterscheidet die Modi.
        $scope = $host_mode ? ['hostids' => $scope_hostids] : ['groupids' => $groupids];
        $core  = $this->assembleTopology($scope);
        if ($core === null) {
            // Kein sichtbarer/monitorter Host im Scope — Single-Flight-Sperre
            // freigeben (sonst laeuft sie erst nach REBUILD_LOCK_TTL ab) und
            // dieselbe leere Antwort wie bei leerer Auswahl liefern.
            if ($rebuild_lock) {
                NtCache::unlock('data_rebuild', $cache_parts);
            }
            $this->jsonResponse(['nodes' => [], 'edges' => []]);
            return;
        }

        NtCache::set('data_payload', $cache_parts, $core, self::CACHE_TTL);
        // #35: denselben Stand zusaetzlich als "letzter guter Snapshot" ablegen
        // (laenger als der 60-s-Cache), damit wartende Requests ihn waehrend des
        // naechsten Kaltaufbaus bekommen, statt selbst teuer zu bauen. Danach die
        // Single-Flight-Sperre freigeben — nur wenn wir sie halten (ein
        // Wartefenster-Ueberlauf baut ohne Sperre, siehe oben).
        NtCache::set('data_snapshot', $cache_parts, $core, self::SNAPSHOT_TTL);
        if ($rebuild_lock) {
            NtCache::unlock('data_rebuild', $cache_parts);
        }

        $this->respondData($core, $cache_parts, $requested_groups, count($groupids), $_t0, false, $scope_info);
    }

    /**
     * Baut den teuren Graphen (Hosts → Items → Metriken → LLDP/Hosting-
     * Kanten → Knoten → Health/Expected/VLAN) und gibt den Cache-Kern $core
     * zurueck, oder null, wenn der Scope keine sichtbaren/monitorten Hosts hat.
     *
     * Aus doAction() herausgezogen, damit die externe JSON-Schnittstelle
     * (NetworkTopologyApi, die diese Klasse erweitert) EXAKT denselben Builder
     * nutzt — eine Quelle, keine Divergenz zwischen UI und API. Der Cache-/
     * Single-Flight-/Baseline-Mantel bleibt bewusst in doAction(): er ist
     * UI-spezifisch, die reine Graph-Assemblierung nicht.
     *
     * $scope ist genau EIN API::Host()->get-Selektor: ['hostids'=>…] (Host+Hops
     * ODER die API) oder ['groupids'=>…] (Gruppen-Auswahl der UI). Alle anderen
     * Query-Felder (output/select*) stehen hier zentral — divergieren sie, sehen
     * UI und API verschiedene Daten.
     *
     * @param array $scope ['hostids'=>int[]] oder ['groupids'=>int[]]
     * @return array|null  $core oder null bei leerem Scope
     */
    protected function assembleTopology(array $scope): ?array {
        // ── 1. HOSTS ──────────────────────────────────────────────────────
        // proxyid + proxy_groupid sind seit Zabbix 7.0 verfügbar (in 6.x hieß
        // proxyid noch "proxy_hostid"). Bei Verwendung in älteren Versionen
        // einfach aus dem output-Array entfernen.
        // active_available: Zabbix 7.0+ exposes ACTIVE-agent availability als
        // Top-Level-Feld am Host (separat von interface.available das nur den
        // PASSIVEN Heartbeat-Agent trackt). Aelteren Versionen ignorieren das
        // Feld silently — keine Auswirkung. Werte: 0=unknown, 1=available,
        // 2=unavailable.
        $host_query = [
            'output'                => ['hostid', 'host', 'name', 'status', 'maintenance_status', 'maintenanceid', 'proxyid', 'proxy_groupid', 'active_available'],
            // available + errors_from + disable_until pro Interface — fuer
            // Offline-Detection. Zabbix-API: available 0=unknown, 1=available,
            // 2=unavailable. errors_from = Unix-Timestamp seit wann es
            // Probleme gibt (= last_seen-Aequivalent fuer "down since").
            'selectInterfaces'      => ['ip', 'type', 'main', 'available', 'errors_from', 'error'],
            'selectParentTemplates' => ['name'],
            'selectInventory'       => ['location_lat', 'location_lon', 'location'],
            'selectTags'            => ['tag', 'value'],
            // Fuer das {$NT_PARENT}-Macro (Traeger-Beziehung als Macro statt Tag,
            // damit sie per Template/LLD massenhaft setzbar ist — eine VM je
            // Host braucht so keinen einzelnen nt:parent-Tag).
            'selectMacros'          => ['macro', 'value'],
            // Seit Zabbix 7.0 verfuegbar — spart einen zweiten HostGroup.get
            // Roundtrip plus N×M-Loop fuers Hostid→Groups-Mapping.
            'selectHostGroups'      => ['name'],
            'monitored_hosts'       => true,
            'preservekeys'          => true
        ];
        $host_query += $scope;
        $hosts = API::Host()->get($host_query);

        if (!$hosts) {
            return null;
        }

        $hostids = array_keys($hosts);

        // hostid → ['Group A', 'Group B', ...] aus dem schon geholten Host.get
        $host_group_names = [];
        foreach ($hosts as $hid => $h) {
            $host_group_names[$hid] = array_column($h['hostgroups'] ?? [], 'name');
        }

        // ── 2. SEVERITY + ACKNOWLEDGED ────────────────────────────────────
        // Trigger + Probleme holen und verdichten — ausgelagert nach
        // topology/ProblemLoader.php (§6). Der API-Kontakt steckt dort in EINER
        // duennen Methode, die eigentliche Aggregation (worst-case-Severity,
        // Ack-Zaehler, gekappte Problemliste) in zwei REINEN, getesteten.
        $prob              = ProblemLoader::load($hostids);
        $host_severity     = $prob['severity'];
        $host_problems     = $prob['problems'];
        $host_ack_total    = $prob['ack_total'];
        $host_ack_acked    = $prob['ack_acked'];
        $host_problem_list = $prob['problem_list'];

        // ── 2a. SLA-RELEVANZ ──────────────────────────────────────────────
        // Welche Hosts haengen mit einem aktiven Problem an einem Zabbix-Service
        // (und damit an einer SLA-Zusage)? Join ueber die Problem-eventids —
        // reine Logik in SlaResolver (getestet), hier nur der API-Kontakt.
        // Ohne Probleme (leere event_hosts) kostet das keinen API-Call; ohne
        // Services eine leere Antwort → graue "0 SLA-relevant"-Pille.
        $sla     = SlaResolver::load($prob['event_hosts'] ?? []);
        $host_sla = $sla['host_sla'];

        // ── 2b. TAG-SCAN: nt:icon, nt:show, nt:link, nt:parent, nt:uplink ─
        // Tag-Auswertung ausgelagert nach topology/HostTagParser.php (Review §6).
        // Hosts rein, vier Maps raus — rein, kein API-Call, einzeln testbar.
        $tags               = HostTagParser::parse($hosts);
        $host_icon_override = $tags['icon_override'];
        $host_show_keys     = $tags['show_keys'];
        $host_links         = $tags['links'];
        $host_parent        = $tags['parent'];
        $host_uplink        = $tags['uplink'] ?? [];
        $host_vpn           = $tags['vpn'] ?? [];
        // nt:service (Service-Fokus-Mitgliedschaft) reicht NodeBuilder selbst aus
        // $tags durch (dort $host_service = $tags['service']) — hier kein Alias.
        // nt:lldp reist IM Host mit, nicht als weiterer Parameter: der
        // Kantenbau baut seine Namenstabelle ohnehin aus $hosts, und jede
        // andere Stelle, die build() aufruft, bekommt die erklaerten Namen so
        // automatisch mit — auch die Nachbarschaftssuche.
        foreach ($tags['lldp'] ?? [] as $hid_alias => $namen) {
            if (isset($hosts[$hid_alias])) {
                $hosts[$hid_alias]['nt_aliases'] = $namen;
            }
        }
        // ── 2c. Integration-Links aus Zabbix Global-Macros ────────────────
        // Pattern: {$NT.INT.<NAME>.LABEL} / {$NT.INT.<NAME>.URL}. Beide
        // muessen gesetzt sein. URL-Templates duerfen Tokens enthalten:
        //   {host}, {label}, {ip}, {location}
        // Pro Host wird der Template-String mit URL-encoded Werten gefuellt
        // und an host_links angehaengt. Cap analog nt:link bei 6 Links/Host.
        $integration_templates = HostMetadata::loadIntegrationTemplates();
        // primaryIp() sortiert die interfaces in-place (usort) — beim wiederholten
        // Aufruf pro Template UND spaeter in der Host-Assembly nicht noetig.
        // Einmal pro Host cachen.
        $primary_ip_cache = [];
        if (!empty($integration_templates)) {
            foreach ($hosts as $hid => $h) {
                if (!isset($host_links[$hid])) $host_links[$hid] = [];
                if (!isset($primary_ip_cache[$hid])) {
                    $primary_ip_cache[$hid] = HostMetadata::primaryIp($h['interfaces'] ?? []);
                }
                foreach ($integration_templates as $tpl) {
                    if (count($host_links[$hid]) >= 6) break;
                    $ip = $primary_ip_cache[$hid];
                    $loc = '';
                    $inv = $h['inventory'] ?? null;
                    if (is_array($inv) && isset($inv['location'])) $loc = (string) $inv['location'];
                    $url = strtr($tpl['url'], [
                        '{host}'     => rawurlencode($h['host']  ?? ''),
                        '{label}'    => rawurlencode($h['name']  ?? ''),
                        '{ip}'       => rawurlencode($ip),
                        '{location}' => rawurlencode($loc),
                    ]);
                    // Validierung wie bei nt:link
                    if (!preg_match('#^https?://#i', $url)) continue;
                    if (strlen($url) > 2048) continue;
                    if (preg_match('/[\x00-\x1F\x7F]/', $url)) continue;
                    $host_links[$hid][] = ['label' => $tpl['label'], 'url' => $url];
                }
            }
        }

        // Items für nt:show-Tags holen. Nur wenn überhaupt jemand Tags gesetzt hat.
        // Wir nutzen exakte Key-Match (nicht 'search' substring) und filtern
        // pro Host, damit ein 'system.cpu.util'-Tag nicht versehentlich beim
        // falschen Host landet.
        $items_show = [];
        $show_item_per_host = [];   // hid => [key => itemid]
        if (!empty($host_show_keys)) {
            $all_show_keys = [];
            foreach ($host_show_keys as $keys) {
                foreach ($keys as $k) $all_show_keys[$k] = true;
            }
            $hosts_with_show = array_keys($host_show_keys);
            $items_show = API::Item()->get([
                'output'       => ['itemid', 'hostid', 'key_', 'name', 'value_type', 'units'],
                'hostids'      => $hosts_with_show,
                'filter'       => ['key_' => array_keys($all_show_keys)],
                'monitored'    => true,
                'preservekeys' => true
            ]);
            // Pro Host die gefundenen Items nach Key indexieren
            foreach ($items_show as $iid => $it) {
                $hid = $it['hostid'];
                if (!isset($show_item_per_host[$hid])) $show_item_per_host[$hid] = [];
                $show_item_per_host[$hid][$it['key_']] = $iid;
            }
        }

        $this->markiere('hosts');

        // ── 3. ITEMS — STUECKWEISE, nicht alle auf einmal ─────────────────
        //
        // Alle relevanten Keys in EINEM Aufruf je Stueck: frueher waren es zwei
        // getrennte Calls (Traffic+LLDP separat von CPU+Mem+Ping), bis
        // searchByAny=true sie von der API-Logik her identisch machte.
        //
        // Hier stand ein einziger Aufruf ueber ALLE Hosts, und der sprengte bei
        // grossen Gruppen den Prozess, bevor eine einzige Kante gebaut war. Die
        // Messwerte dazu stehen bei HOSTS_PER_ITEM_CHUNK, wo die Stueckgroesse
        // gewaehlt wird — hier waeren sie nur eine zweite Kopie.
        //
        // STUECKELN NACH HOSTS, NIEMALS NACH ITEMS. Das ist der Punkt, der beim
        // Aendern zaehlt: MetricExtractor::merge() vereinigt Karten der Form
        // `hostid => …`, und verlustfrei ist das nur, wenn die Items eines
        // Hosts vollstaendig in EINEM Stueck liegen. Wer nach Items stueckelt,
        // zerreisst einen Host, und dann gewinnt beim Vereinigen ein
        // Teilergebnis gegen das andere — etwa host_speed, das innerhalb eines
        // Stuecks das Maximum bildet. MetricExtractorTest haelt genau diese
        // Zusicherung fest.
        $metrics         = [];
        $host_last_seen  = [];
        $this->item_zahl = 0;

        foreach (array_chunk($hostids, self::HOSTS_PER_ITEM_CHUNK) as $chunk_hostids) {
            $chunk = API::Item()->get([
                // OHNE 'name'. Es war die groessere Haelfte der Nutzlast —
                // am Lastfeld gemessen 4844 kB gegen 2359 kB fuer dieselben
                // 43 200 Items — und wurde an genau EINER Stelle gebraucht:
                // MetricExtractor las die Verkehrsrichtung aus dem
                // Anzeigenamen ("bits received"). Seit 5.5.0 kommt sie aus
                // dem Key, wo sie ohnehin steht.
                //
                // Die Zeit spart das kaum (in der Datenbank gemessen 104 ms
                // gegen 106 ms, der Array-Aufbau 4,0 ms gegen 2,6 ms) — es
                // halbiert aber, was ueber den Socket geht und im Speicher
                // liegt. Die Zusicherung dafuer steht in
                // MetricExtractorTest: ein Lauf GANZ OHNE name-Feld muss
                // dieselben Summen liefern.
                //
                // $items_show weiter unten holt 'name' weiter selbst — das
                // ist eine andere, kleine Abfrage fuer die Tooltip-Items.
                'output'       => ['itemid', 'hostid', 'key_', 'value_type'],
                'hostids'      => $chunk_hostids,
                    'search'       => ['key_' => [
                    // Traffic — Agent + SNMP
                    'net.if', 'ifInOctets', 'ifOutOctets', 'ifHCInOctets', 'ifHCOutOctets',
                    // Interface-Health: oper-/admin-status + errors + discards
                    // (SNMP IF-MIB, moderne net.if.*-Template-Keys enthalten die
                    // MIB-Namen im Bracket und matchen ueber dieselben Substrings,
                    // Agent-Varianten net.if.*[*,errors|dropped] via Regex unten)
                    'ifOperStatus', 'ifAdminStatus', 'ifInErrors', 'ifOutErrors',
                    'ifInDiscards', 'ifOutDiscards',
                    // Link-Kapazitaet fuer den Weathermap-Modus (ifSpeed = bps
                    // 32bit, ifHighSpeed = Mbps 64bit; matcht auch die modernen
                    // net.if.speed[ifHighSpeed.X]-Template-Keys via Substring)
                    'ifHighSpeed', 'ifSpeed',
                    // Link-Uptime: wann das Interface zuletzt wechselte
                    // (ifLastChange) und seit wann das Geraet laeuft
                    // (sysUpTime). Opportunistisch — nur wo ein Template
                    // sie sammelt, sonst bleibt die Uptime im Panel leer.
                    'ifLastChange', 'sysUpTime',
                    // STP-Portzustand (NT Spanning-Tree by SNMP Template):
                    // nt.if.stp[ifIndex] = dot1dStpPortState. Markiert per STP
                    // geblockte Redundanzlinks gegenueber aktiven Pfaden.
                    // nt.stp.topchanges = Topology-Change-Rate (Loop-Fruehwarnung).
                    // nt.if.bcast[ifIndex] = Broadcast-Paketrate je Port (Storm, 3b).
                    // nt.mac.flap = MACs mit Portwechsel (Trapper, MAC-Flap, 3c).
                    // nt.stp.root/.self/.rootcost = Root-Bridge-Erkennung
                    // (dot1dStpDesignatedRoot vs eigene MAC + Pfadkosten); kleine
                    // Skalare aus dem Walk, damit der Graph nicht den Walk-Text zieht.
                    'nt.if.stp', 'nt.stp.topchanges', 'nt.if.bcast', 'nt.mac.flap',
                    'nt.stp.root', 'nt.stp.self', 'nt.stp.rootcost',
                    // VLAN-Tabellen (NT VLAN by SNMP): EIN Walk-Text, den
                    // MetricExtractor per VlanParser in die VLAN-Mitgliedschaft
                    // je Host zerlegt (VLAN-Filter: Knoten + Kanten, 3.5b).
                    'nt.vlan.walk',
                    // Switch-Stack (NT Switch Stack by SNMP): EIN ENTITY-MIB-Walk
                    // (entPhysicalClass + entStateOper), den MetricExtractor per
                    // EntityStackParser in {members, failed} zerlegt. Badge "×N"
                    // am Stack-Knoten (mehrere Einheiten unter einer Mgmt-IP).
                    'nt.stack.walk',
                    // Hardware-Gesundheit (NT Hardware Health by SNMP): EIN
                    // ENTITY-SENSOR-Walk (entPhySensorType/Value/OperStatus/Scale/
                    // Precision + entPhysicalDescr), den MetricExtractor per
                    // HwSensorParser in {state, sensors} zerlegt. Badge/Glyph am
                    // Knoten (totes Netzteil, Uebertemperatur, stehender Luefter).
                    'nt.hw.walk',
                    // Hardware-Gesundheit bei MikroTik (NT Hardware Health by SNMP
                    // (MikroTik)): EIN MIKROTIK-MIB-Health-Walk, den MetricExtractor
                    // per MikrotikHealthParser in dasselbe hw-Format zerlegt — für
                    // Geräte, die die Standard-ENTITY-SENSOR-MIB nicht bedienen.
                    'nt.hw.mt.walk',
                    // #31 lokale LLDP-Port-Tabelle (NT LLDP Local Ports by SNMP):
                    // EIN Walk-Text (lldpLocPortId/-Subtype/-Desc), den
                    // MetricExtractor per LldpLocalPortParser zerlegt. Loest den
                    // echten ifIndex des lokalen Ports auf, wo lldpRemLocalPortNum
                    // != ifIndex ist (Arista EOS / Mellanox Onyx / Cumulus).
                    'nt.lldp.locports',
                    // EIGEN-MAC des Hosts (lldpLocChassisId / dot1dBaseBridgeAddress,
                    // NT LLDP Neighbors by SNMP): nt.self.chassis / nt.self.basemac.
                    // Loest einen Nachbarn auf, der den Host nur per MAC nennt
                    // (Cisco CDP device-id = MAC, LLDP-Name leer).
                    'nt.self.',
                    // UniFi-Ports (Vorlage „UniFi Network API – Device"): die
                    // Portliste kommt als eigene port.<feld>[<idx>]-Items statt per
                    // SNMP. port.state speist die Oper/Admin-Korrelation (Knoten-
                    // Health), port.speed den Auslastungs-Divisor — beides in
                    // MetricExtractor §3f. Die Topologie-Kante kommt schon ueber
                    // uplink.id (in EDGE_NAME_KEYS). Kein Per-Port-Traffic (API
                    // liefert keins), darum nur state/speed hier. uplink.rx/tx ist
                    // der geraeteweite Uplink-Durchsatz -> an die uplink.id-Kante.
                    'port.state', 'port.speed', 'uplink.rx', 'uplink.tx',
                    // WLAN je UniFi-AP: Kanal/Standard/Breite aus der Integration-
                    // API (radio.*), Client-Zahl (wlan.clients) und Funkauslastung
                    // (wlan.cu[<band>]) aus der klassischen Controller-API — beide
                    // seit 5.5.83 Items am AP-Host selbst (kein IP-Join mehr).
                    'radio.channel', 'radio.standard', 'radio.channelWidth',
                    'radios.txRestries',
                    'wlan.clients', 'wlan.cu', 'wlan.ssids', 'wlan.satisfaction',
                    // Interface-NAMEN. Ohne sie heisst der Port "9" statt
                    // "Gi1/0/9" — und die Normalisierung, die der Gegenseite
                    // Messwerte verschafft, hat nichts zu vergleichen.
                    //
                    // Sie fehlten hier, obwohl MetricExtractor sie seit 5.3
                    // auswertet und LLDP-SETUP.md sie als Funktion beschreibt.
                    // Der Zweig war also erreichbar, aber die Items kamen nie
                    // an: eine dokumentierte Funktion, die nie laufen konnte.
                    'ifName', 'ifDescr', 'ifAlias',
                    // Alle Schluessel, die einen Nachbarn BENENNEN — geteilt
                    // mit hopScope(), damit beide nicht wieder auseinander-
                    // laufen. Darin auch uplink.id und mndp.
                    ...self::EDGE_NAME_KEYS,
                    // LLDP (IEEE 802.1AB standard MIB)
                    //
                    // 'lldpRemPort' MUSS hier stehen, nicht nur 'lldpRemSysName':
                    // die Suche ist eine Substring-Suche, und lldpRemPortId /
                    // lldpRemPortDesc enthalten "lldpRemSysName" natuerlich nicht.
                    // Sie wurden deshalb NIE geholt — der MetricExtractor hat
                    // Zweige dafuer, LldpEdgeBuilder wertet sie aus, und beides
                    // lief ins Leere, weil die Items nie ankamen. Damit konnten die
                    // Port-zu-Port-Labels nicht funktionieren, obwohl README und
                    // LLDP-SETUP sie als Hauptmerkmal fuehren und das Template die
                    // Werte einsammelt.
                    'lldpRemPort',
                    // Zusatzangaben ueber den Nachbarn — zahlen vor allem auf die
                    // NICHT ueberwachten ein, ueber die sonst nur der Name bekannt ist.
                    'lldpRemSysDesc', 'lldpRemSysCapEnabled', 'lldpRemChassisId',
                    // CDP (Cisco Discovery Protocol, Cisco-spezifisch)
                    //
                    // cdpCacheDevicePort traf 'cdpCacheDeviceId' ebenfalls nicht —
                    // dieselbe Luecke auf der CDP-Seite.
                    'cdpCacheDevicePort',
                    // CPU — Agent + SNMP variants, plus UniFi (cpu.utilization)
                    'system.cpu.util', 'hrProcessorLoad', 'ssCpuUser', 'ssCpuSystem',
                    'synoSystem.ssCpuIdle', 'cpu.utilization',
                    // Windows: die Zabbix-Vorlage liefert "CPU utilization" als
                    // perf_counter auf \Processor(_Total)\% Processor Time — KEIN
                    // system.cpu.util. MetricExtractor klassifiziert den Key
                    // laengst, nur die Suche holte ihn nicht, also stand CPU auf
                    // "nicht erhoben" waehrend Memory (vm.memory.size) durchkam.
                    // "Processor Time" ist eng: trifft nicht Queue Length / User /
                    // Privileged Time.
                    'Processor Time',
                    // Memory — Agent + SNMP HOST-RESOURCES-MIB, plus UniFi
                    'vm.memory.size', 'hrStorageUsed', 'hrStorageSize', 'hrStorageType',
                    'memory.utilization',
                    // Ping
                    'icmppingsec',
                ]],
                'searchByAny'  => true,
                'monitored'    => true,
                'preservekeys' => true
            ]);

            // ── 3b. LASTVALUE, je Stueck ──────────────────────────────────
            //
            // SETZT SQL-HISTORY VORAUS. Zabbix kann History auch nach
            // Elasticsearch schreiben (HistoryStorageURL in zabbix.conf.php);
            // dann bleiben diese Tabellen leer und die Karte zeigt Knoten ohne
            // Metriken — kein Fehler, aber auch keine Zahlen.
            //
            // Warum direkt und nicht ueber history.get: das kennt kein
            // "letzter Wert je Item" und braeuchte pro Item eine eigene
            // Abfrage mit Zeitfenster. Die UNION-ALL-Variante in
            // fetchLastValues() macht daraus rund 25 Abfragen je Stueck.
            //
            // Die Itemids stammen aus einer rechtegefilterten
            // API::Item()-Abfrage und werden vor der Interpolation nach int
            // gecastet; sie kommen nie ungeprueft aus einer Benutzereingabe.
            $this->item_zahl += count($chunk);
            $this->markiere('items:get');
            $lv = $this->fetchLastValues($chunk);
            $this->markiere('items:last');

            // Stale-Detection: pro Host das max(lastclock) seiner Items. Wenn
            // alle Items eines Hosts mehrere Minuten alt sind, kommen keine
            // neuen Daten mehr an — der Host ist effektiv stale, auch wenn
            // unavailable=false meldet.
            foreach ($chunk as $iid => $item) {
                if (!isset($lv['clocks'][$iid])) continue;
                $hid = (int) $item['hostid'];
                $clk = $lv['clocks'][$iid];
                if (!isset($host_last_seen[$hid]) || $clk > $host_last_seen[$hid]) {
                    $host_last_seen[$hid] = $clk;
                }
            }

            foreach ($chunk as $iid => &$item) {
                $item['lastvalue'] = $lv['values'][$iid] ?? null;
            }
            unset($item);

            // ── 4. Eindampfen und das Stueck FREIGEBEN ────────────────────
            // Das unset() ist der ganze Zweck der Uebung: ohne es liegen am
            // Ende doch wieder alle Stuecke gleichzeitig im Speicher.
            $metrics = MetricExtractor::merge($metrics, MetricExtractor::extract($chunk));
            unset($chunk, $lv);
            $this->markiere('items:extract');
        }

        // Die "show"-Items sind eine eigene, kleine Menge (nur was per
        // Host-Tag angefordert wurde) und laufen deshalb ausserhalb der
        // Stueckelung. Ihre Lastvalues brauchen einen eigenen Durchgang, seit
        // sie nicht mehr mit den Metrik-Items zusammen geholt werden.
        if ($items_show) {
            $this->item_zahl += count($items_show);
            $lv_show = $this->fetchLastValues($items_show);
            foreach ($items_show as $iid => &$item) {
                $item['lastvalue'] = $lv_show['values'][$iid] ?? null;
                $hid = (int) $item['hostid'];
                $clk = $lv_show['clocks'][$iid] ?? null;
                if ($clk !== null && (!isset($host_last_seen[$hid]) || $clk > $host_last_seen[$hid])) {
                    $host_last_seen[$hid] = $clk;
                }
            }
            unset($item, $lv_show);
        }

        // ── 4b. PORT-NAMEN-RUECKFALL aus dem Interface-Item-NAMEN ({#IFNAME}) ─
        // Hosts auf Zabbix' offiziellem „Cisco IOS by SNMP"-Template tragen
        // KEINE ifName/ifDescr/ifAlias-Items — den Portnamen kennt dort nur der
        // Item-NAME („Interface Gi1/0/9: …"). Ohne ihn loest
        // resolveRemotePort() den Gegenport nicht auf, der #29-Proven-Index-
        // Guard bleibt wirkungslos, und mehrere Kabel zwischen zwei solchen
        // Switches fallen auf den konservativen Merge zurueck (Issue #29,
        // Nebenbefund). Der Haupt-Item-Abruf holt bewusst kein 'name'-Feld
        // (halbe Nutzlast, eigene Test-Zusicherung) — deshalb ein GEZIELTER
        // Zweitabruf, und zwar nur:
        //   • wenn es ueberhaupt Nachbardaten gibt (sonst ist die
        //     Portaufloesung gegenstandslos), und
        //   • nur fuer Hosts OHNE bereits bekannten Portnamen — ein Host mit
        //     ifName-Items (der Normalfall) wird gar nicht erst abgefragt, die
        //     Kosten sind dort also null.
        if (!empty($metrics['lldp_raw'])) {
            $named_hosts = array_map('strval', array_keys($metrics['port_names'] ?? []));
            $missing     = array_values(array_diff(array_map('strval', $hostids), $named_hosts));
            if ($missing) {
                $fb_rows = [];
                foreach (array_chunk($missing, self::HOSTS_PER_ITEM_CHUNK) as $mchunk) {
                    // startSearch => LIKE 'net.if.%' (Praefix, nicht Substring):
                    // holt die Interface-Items des Stock-Templates, nicht
                    // nt.if.stp u. ae. 'name' ist hier der ganze Zweck.
                    $teil = API::Item()->get([
                        'output'      => ['hostid', 'key_', 'name'],
                        'hostids'     => $mchunk,
                        'search'      => ['key_' => 'net.if.'],
                        'startSearch' => true,
                        'monitored'   => true,
                    ]);
                    foreach ($teil as $it) {
                        $fb_rows[] = $it;
                    }
                    $this->item_zahl += count($teil);
                }
                // Nur fuellen, nie ueberschreiben: ifName/ifDescr/ifAlias
                // bleiben die erste Wahl (dieser Zweig sieht ohnehin nur Hosts
                // ganz ohne Portnamen).
                foreach (PortNameParser::build($fb_rows) as $hid => $map) {
                    foreach ($map as $ifx => $nm) {
                        if (!isset($metrics['port_names'][$hid][$ifx])) {
                            $metrics['port_names'][$hid][$ifx] = $nm;
                        }
                    }
                }
            }
        }

        $lldp_raw     = $metrics['lldp_raw'];
        // ── 5. LLDP EDGES ─────────────────────────────────────────────────
        // Nachbar-Matching + Kantenbau ausgelagert nach
        // topology/LldpEdgeBuilder.php (Review §6). Hosts + Roh-Nachbarn rein,
        // Kanten + Qualitaetsstatistik raus — rein, kein API-Call, testbar.
        // §3 Port-zu-Port: Remote-Port + Per-Interface-Traffic mitgeben, damit die
        // Kanten Port-Labels (beide Enden) und Per-Link-Auslastung tragen.
        // Spitzenverbrauch VOR dem Kantenbau festhalten. Der Wert allein
        // taugt nicht: in diesem Prozess liegen die Host- und Item-Listen
        // schon daneben, und genau die verwaeschen die Frage, was eine Kante
        // kostet. Die Differenz zum Spitzenwert am Ende ist die Zahl, die im
        // MAX_EDGES-Docblock steht (5,9 KB je Kante) — bisher einmal von Hand
        // gemessen und seitdem geglaubt. Zwei Aufrufe von memory_get_*, das
        // kostet nichts und ist ohne Messlauf ohnehin nur ein Diag-Eintrag.
        $this->markiere('items:show');
        $this->mem_vor_kanten = memory_get_usage();
        $lldp           = LldpEdgeBuilder::build($hosts, $lldp_raw,
                              $metrics['lldp_ports'], $metrics['port_traffic'], $metrics['port_speed'],
                              $metrics['lldp_meta'] ?? [],
                              $metrics['port_errors'] ?? [], $metrics['port_discards'] ?? [],
                              $metrics['port_names'] ?? [],
                              // Laufzeiten fuer die Plausibilitaetspruefung im
                              // Confidence-Score (siehe rttAbschlag).
                              $metrics['ping'] ?? [],
                              // Zustand je Port: die Kantenfarbe soll den Port
                              // meinen und nicht den Durchschnitt des Gehaeuses.
                              $metrics['port_status'] ?? [],
                              $metrics['port_uptime'] ?? [],
                              // STP-Portzustand: geblockte Redundanz von aktiv unterscheiden.
                              $metrics['port_stp'] ?? [],
                              // EIGEN-MAC je Host: CDP-only-Nachbar (device-id = MAC,
                              // kein Name) direkt auf den besitzenden Host aufloesen.
                              $metrics['host_self_mac'] ?? [],
                              // UniFi geraeteweiter Uplink-Durchsatz (uplink.rx/tx):
                              // haengt an die uplink.id-Kante, die keinen Port hat.
                              $metrics['uplink_rate'] ?? [],
                              // #31 lokale LLDP-Port-Tabelle: echter ifIndex, wo
                              // lldpRemLocalPortNum != ifIndex (Arista/Mellanox).
                              $metrics['lldp_local'] ?? []);
        $edges          = $lldp['edges'];
        // ── 5a0. ERKLAERTE UPLINKS (nt:uplink-Tag) ────────────────────────
        // Geraete ohne Nachbarprotokoll — USV, PDU, Drucker — haengen an einem
        // Port, den nur der Admin kennt. Das Tag traegt ihn nach, und weil die
        // Portzaehler ohnehin nach ifIndex vorliegen, ist die Kante damit
        // gemessen statt bloss gezeichnet. Direkt nach dem LLDP-Bau, damit
        // eine schon gemeldete Verbindung ERGAENZT und nicht verdoppelt wird.
        if ($host_uplink) {
            $edges = LldpEdgeBuilder::uplinkEdges($hosts, $host_uplink, $edges,
                $metrics['port_traffic'], $metrics['port_speed'],
                $metrics['port_errors'] ?? [], $metrics['port_discards'] ?? [],
                $metrics['port_names'] ?? []);
        }
        $lldp_quality   = $lldp['quality'];
        $lldp_unmatched = $lldp['unmatched'];
        $lldp_host_caps = $lldp['host_caps'] ?? [];

        // Wer selbst eine Nachbartabelle fuehrt, ist ein Netzwerkgeraet — ein
        // Server tut das nicht. Die Auswahl steht in HostMetadata, damit sie
        // testbar ist; sie war frueher hier inline und deshalb von keinem Test
        // erreichbar (siehe tests/DeviceTypeTest.php).
        $lldp_speakers = HostMetadata::speakers($lldp_raw);
        // ── 5a. HOSTING/CONTAINMENT-KANTEN (nt:parent-Tag) ────────────────
        // Ein Host deklariert via Tag  nt:parent = <Hostname>  seinen Traeger
        // (VM → Hypervisor, Container → Node, ...). Ergibt eine GERICHTETE
        // hosts-Kante Parent→Child. Anders als LLDP ist das eine harte
        // Abhaengigkeit: faellt der Parent, ist der Child weg — What-if/
        // Root-Cause werten _type=hosts entsprechend aus. Aufloesung nach
        // technischem Namen (host) ODER Anzeigename (name), case-insensitiv;
        // technischer Name gewinnt. Referenzen auf nicht sichtbare/unbekannte
        // Hosts werden still verworfen (Kante zu Nicht-Knoten faellt eh weg).
        // (Aufloesung extracted to parentEdges() — the host+hops discovery
        // builds the same edges so a VM is reachable via its hypervisor.)
        if ($host_parent) {
            $edges = array_merge($edges, self::parentEdges($hosts, $host_parent));
        }

        // ── 5b. VPN-OVERLAY (nt:vpn-Tag) ──────────────────────────────────
        // Ein logischer Tunnel ueber der physischen Topologie, tag-deklariert
        // (nt:vpn=<Peer>), weil es fuer WireGuard/OpenVPN keine MIB gibt und
        // IPsec je Hersteller anders ist — anders als OSPF/BGP, die per SNMP
        // kommen. KEINE Portmetriken (ein Tunnel ist kein Kabel). _type/kind
        // 'vpn' + _isVpnEdge → edge-class.js haelt die Kante aus allen
        // physischen Durchlaeufen (SPOF/Pfad/Root-Cause/What-if) heraus; sie
        // erscheint nur mit aktivem VPN-Toggle (gezeichnet in build-elements).
        if ($host_vpn) {
            // Inkrement 2: Status-Items (nt:vpn=<Peer>/<key>) einlesen und die
            // Kanten gruen/rot faerben; ohne Key bleibt es beim reinen Zeichnen.
            $vpn_status = self::vpnStatusByHostKey($hosts, $host_vpn);
            $edges = array_merge($edges, self::vpnEdges($hosts, $host_vpn, $vpn_status));
        }

        // ── 5c. FDB-ABGELEITETE NACHBARSCHAFT (nur wo LLDP/CDP schweigt) ───
        // Zwei ueberwachte Switches koennen direkt verkabelt sein, ohne dass
        // einer LLDP/CDP spricht — oder mit einem UNMANAGED Switch dazwischen,
        // den wir ohnehin nicht sehen. Die Forwarding-Database verraet das:
        // steht Switch A's EIGEN-MAC (nt.self.*) in B's FDB ALLEIN auf einem
        // Port, und B's in A's ebenso, ist das ein Punkt-zu-Punkt-Link.
        // Endgeraete-MACs sieht FdbAdjacency gar nicht an — daher kein FDB-
        // Laerm. Die Kanten tragen src:['fdb'] + _type 'fdb', sind beidseitig
        // bestaetigt und erscheinen im Client nur mit aktivem Toggle
        // (gestrichelt). Opt-in: die nt.fdb.*-walk[]-Items legt der Betreiber je
        // Switch an; fehlen sie, greift die API-Suche leer und es entsteht
        // nichts. Direkt nach LLDP/uplink/parent, damit $edges die schon
        // abgedeckten Paare traegt und FdbAdjacency sie nicht verdoppelt.
        $fdb_inferred = 0;
        // Transit-Ports (>=2 fremde Switch-MACs) je Reporter — spaeter von
        // TransitShadow genutzt, um durch transparente Bridges hindurch gemeldete
        // LLDP-Kanten zu daempfen. Leer, wenn der FDB-Block nicht laeuft.
        $fdb_transit_ports = [];
        if ($hosts) {
            // Key -> Rolle, Quelle ist NetworkTopologyFdbSearch::FDB_KEYS.
            $fdb_keys = [
                'nt.fdb.dot1d'    => 'dot1d',
                'nt.fdb.dot1q'    => 'dot1q',
                'nt.fdb.baseport' => 'baseport',
                'nt.fdb.ifname'   => 'ifname',
            ];
            $fdb_items = API::Item()->get([
                'output'      => ['hostid', 'key_', 'lastvalue', 'lastclock', 'delay'],
                'hostids'     => array_keys($hosts),
                'search'      => ['key_' => array_keys($fdb_keys)],
                'searchByAny' => true,
                'monitored'   => true,
            ]);
            if (is_array($fdb_items) && $fdb_items) {
                $fdb_byHost = [];
                $fdb_poll   = 0;   // groesstes geparstes Pollintervall der Walks
                foreach ($fdb_items as $it) {
                    $kind = $fdb_keys[$it['key_']] ?? null;
                    if ($kind === null) {
                        continue;
                    }
                    $hid = (string) $it['hostid'];
                    $fdb_byHost[$hid][$kind] = (string) ($it['lastvalue'] ?? '');
                    // Frische NUR aus den SICHTUNGS-Walks (dot1d/dot1q), nicht aus
                    // den Hilfstabellen baseport/ifname (Review 5.6.40, P2-c).
                    // baseport/ifname sind Portnamen-Lookups, keine MAC-Sichtungen.
                    // Floss ihr lastclock in ts, gab eine frisch aktualisierte
                    // Portnamensliste einer ALTEN MAC-Sichtung einen jungen
                    // Zeitstempel — die Kante sah frischer aus als die Messung,
                    // auf der sie beruht.
                    if ($kind === 'dot1d' || $kind === 'dot1q') {
                        $fdb_byHost[$hid]['ts'] = max((int) ($fdb_byHost[$hid]['ts'] ?? 0),
                                                      (int) ($it['lastclock'] ?? 0));
                        // Pollintervall der Sichtungs-Walks fuers Altersfenster
                        // (unten). Nur die einfachen delay-Formen; Makros/flexible
                        // Intervalle -> null -> Default.
                        $pi = FdbParser::pollIntervalSeconds((string) ($it['delay'] ?? ''));
                        if ($pi !== null) {
                            $fdb_poll = max($fdb_poll, $pi);
                        }
                    }
                }
                // Altersfenster fuer den "beidseitig"-Status (P2-c): zwei
                // verpasste Polls gelten als veraltet. Boden 600 s (kein
                // Sekundentakt soll eine Bestaetigung sofort killen), Default
                // 1800 s Poll, wenn kein delay parsebar war. An das tatsaechliche
                // Intervall gekoppelt, nicht geraten.
                $fdb_poll_eff = $fdb_poll > 0 ? $fdb_poll : 1800;
                $fdb_max_age  = max(2 * $fdb_poll_eff, 600);
                $existing_pairs = [];
                foreach ($edges as $e) {
                    $existing_pairs[FdbAdjacency::pair(
                        (string) $e['from'], (string) $e['to'])] = true;
                }
                $fdb_adj = FdbAdjacency::build(
                    $metrics['host_self_mac'] ?? [],
                    FdbParser::parseHostMap($fdb_byHost),
                    $existing_pairs, time(), $fdb_max_age);
                $fdb_transit_ports = $fdb_adj['transit_ports'] ?? [];
                foreach ($fdb_adj['edges'] as $fe) {
                    $a = (string) $fe['from'];
                    $b = (string) $fe['to'];
                    // Nur zwischen sichtbaren Hosts (Rechte/Scope), wie LLDP.
                    if (!isset($hosts[$a]) || !isset($hosts[$b])) {
                        continue;
                    }
                    // 'confirmed' nur bei beidseitiger Bestaetigung — einseitige
                    // Kanten sind genau NICHT beidseitig bestaetigt, und das
                    // Kanten-Panel soll das ehrlich zeigen (kein gruenes Haekchen).
                    $mutual = ($fe['confidence'] ?? '') === 'fdb-mutual';
                    // Echter Melder aus FdbAdjacency (der Beobachter), NICHT das
                    // sortierte from (Review 5.6.40, P2-c). from/to sind hier
                    // sortiert ($lo/$hi); der einseitige Melder kann $hi sein.
                    $fdb_reporter = (string) ($fe['reporter'] ?? $a);
                    $edges[] = [
                        'id'           => 'fdb_' . $a . '_' . $b,
                        'from'         => $a,
                        'to'           => $b,
                        'src'          => ['fdb'],
                        'ports'        => $fe['ports'],
                        'port_metrics' => [],
                        'reporters'    => $mutual ? [$a => true, $b => true] : [$fdb_reporter => true],
                        'reporter'     => $fdb_reporter,
                        'confirmed'    => $mutual,
                        '_type'        => 'fdb',
                        'confidence'   => (string) ($fe['confidence'] ?? 'fdb-one-sided'),
                        'fdb_ts'       => (int) $fe['ts'],
                        // Gegen-Messzeit (P2-c): bei beidseitiger Evidenz die
                        // aeltere der beiden Sichtungen, sonst 0. Fuer eine
                        // ehrliche "Gegenseite zuletzt gesehen"-Anzeige.
                        'fdb_ts_peer'  => (int) ($fe['ts_peer'] ?? 0),
                    ];
                    $fdb_inferred++;
                }
            }
        }

        // ── 5c2. OSPF-NACHBARSCHAFT (Layer 3, wo LLDP/CDP schweigt) ───────
        // Ueber Firewalls, VPN-Tunnel und zwischen Standorten gibt es keine
        // L2-Adjazenz zu lesen — fuer OSPF-Router aber eine L3-Nachbarschaft.
        // Nur VOLL adjazente Nachbarn (state full), aufgeloest ueber die
        // Router-ID (primaer) bzw. Interface-IP (Fallback) auf einen SICHTBAREN
        // Host; ferne Peers (ISP/Tunnelende) bleiben vorerst ungezeichnet, aber
        // gezaehlt. Kanten src:['ospf'], _type 'ospf' — Toggle im Client, aus den
        // physischen Analysen heraus (TopoDiff::physicalOnly), wie FDB. Opt-in:
        // die nt.ospf.*-Items legt der Betreiber je Router an. Nach dem FDB-Block,
        // damit $edges die schon gedeckten Paare traegt (kein Doppelzeichnen).
        $ospf_inferred   = 0;
        $ospf_unresolved = 0;
        $ospf_far_peers  = [];
        if ($hosts) {
            $ospf_keys = [
                'nt.ospf.nbr.state' => 'state',
                'nt.ospf.nbr.rtrid' => 'rtrid',
                'nt.ospf.routerid'  => 'routerid',
            ];
            $ospf_items = API::Item()->get([
                'output'      => ['hostid', 'key_', 'lastvalue'],
                'hostids'     => array_keys($hosts),
                'search'      => ['key_' => array_keys($ospf_keys)],
                'searchByAny' => true,
                'monitored'   => true,
            ]);
            if (is_array($ospf_items) && $ospf_items) {
                $ospf_byHost = [];
                foreach ($ospf_items as $it) {
                    $kind = $ospf_keys[$it['key_']] ?? null;
                    if ($kind === null) {
                        continue;
                    }
                    $ospf_byHost[(string) $it['hostid']][$kind] = (string) ($it['lastvalue'] ?? '');
                }
                // Router-ID -> Host (primaere, stabile Aufloesung, wie LLDP-Chassis).
                $ospf_rid2host = [];
                foreach ($ospf_byHost as $hid => $w) {
                    $rid = trim((string) ($w['routerid'] ?? ''));
                    if ($rid !== '') {
                        $ospf_rid2host[$rid] = (string) $hid;
                    }
                }
                // Interface-IP -> Host (Fallback). Alle Interface-IPs, erster gewinnt.
                $ospf_ip2host = [];
                foreach ($hosts as $hid => $h) {
                    foreach (($h['interfaces'] ?? []) as $iface) {
                        $ip = trim((string) ($iface['ip'] ?? ''));
                        if ($ip !== '' && !isset($ospf_ip2host[$ip])) {
                            $ospf_ip2host[$ip] = (string) $hid;
                        }
                    }
                }
                // Nachbar-Records je Host aus den beiden Walks.
                $ospf_nbrs = [];
                foreach ($ospf_byHost as $hid => $w) {
                    $recs = OspfNeighborParser::parse(
                        (string) $hid,
                        (string) ($w['state'] ?? ''),
                        (string) ($w['rtrid'] ?? ''),
                        (string) ($w['routerid'] ?? ''));
                    if ($recs) {
                        $ospf_nbrs[(string) $hid] = $recs;
                    }
                }
                // Schon gedeckte Paare (LLDP/CDP/uplink/parent/FDB) nicht verdoppeln.
                $ospf_existing = [];
                foreach ($edges as $e) {
                    $ospf_existing[FdbAdjacency::pair((string) $e['from'], (string) $e['to'])] = true;
                }
                $ospf_out = OspfEdgeBuilder::build(
                    $ospf_nbrs, $ospf_rid2host, $ospf_ip2host, $ospf_existing, $hosts);
                foreach ($ospf_out['edges'] as $oe) {
                    $oe['port_metrics'] = [];
                    $edges[] = $oe;
                }
                $ospf_inferred   = $ospf_out['inferred'];
                $ospf_unresolved = $ospf_out['unresolved'];
                $ospf_far_peers  = $ospf_out['far_peers'];
            }
        }

        // ── 5c3. BGP-NACHBARSCHAFT (Layer 3, die Raender der Routing-Welt) ──
        // Der Zwilling von 5c2: wo OSPF das Innere einer Domaene zeichnet,
        // zeichnet BGP ihre Grenzen — iBGP zwischen eigenen Routern, vor allem
        // eBGP zum Provider/Peering. Nur ETABLIERTE Sessions (state 6),
        // aufgeloest ueber Router-ID (primaer) bzw. Peer-IP (Fallback). Ferne
        // Peers (fremdes AS, ISP) werden als Geister mit AS-Nummer gezeichnet.
        // Kanten src:['bgp'], _type 'bgp' — Toggle, aus den physischen Analysen
        // heraus. Nach dem OSPF-Block, damit $edges die dort gedeckten Paare
        // traegt (kein Doppelzeichnen L3-gegen-L3).
        $bgp_inferred   = 0;
        $bgp_unresolved = 0;
        $bgp_far_peers  = [];
        if ($hosts) {
            $bgp_keys = [
                'nt.bgp.peer.state'    => 'state',
                'nt.bgp.peer.remoteas' => 'remoteas',
                'nt.bgp.peer.rtrid'    => 'rtrid',
                'nt.bgp.routerid'      => 'routerid',
            ];
            $bgp_items = API::Item()->get([
                'output'      => ['hostid', 'key_', 'lastvalue'],
                'hostids'     => array_keys($hosts),
                'search'      => ['key_' => array_keys($bgp_keys)],
                'searchByAny' => true,
                'monitored'   => true,
            ]);
            if (is_array($bgp_items) && $bgp_items) {
                $bgp_byHost = [];
                foreach ($bgp_items as $it) {
                    $kind = $bgp_keys[$it['key_']] ?? null;
                    if ($kind === null) {
                        continue;
                    }
                    $bgp_byHost[(string) $it['hostid']][$kind] = (string) ($it['lastvalue'] ?? '');
                }
                // BGP-Router-ID -> Host (primaere, stabile Aufloesung).
                $bgp_rid2host = [];
                foreach ($bgp_byHost as $hid => $w) {
                    $rid = trim((string) ($w['routerid'] ?? ''));
                    if ($rid !== '') {
                        $bgp_rid2host[$rid] = (string) $hid;
                    }
                }
                // Interface-IP -> Host (Fallback). Erster gewinnt.
                $bgp_ip2host = [];
                foreach ($hosts as $hid => $h) {
                    foreach (($h['interfaces'] ?? []) as $iface) {
                        $ip = trim((string) ($iface['ip'] ?? ''));
                        if ($ip !== '' && !isset($bgp_ip2host[$ip])) {
                            $bgp_ip2host[$ip] = (string) $hid;
                        }
                    }
                }
                // Peer-Records je Host aus den drei Walks.
                $bgp_peers = [];
                foreach ($bgp_byHost as $hid => $w) {
                    $recs = BgpPeerParser::parse(
                        (string) $hid,
                        (string) ($w['state'] ?? ''),
                        (string) ($w['remoteas'] ?? ''),
                        (string) ($w['rtrid'] ?? ''),
                        (string) ($w['routerid'] ?? ''));
                    if ($recs) {
                        $bgp_peers[(string) $hid] = $recs;
                    }
                }
                // Schon gedeckte Paare (LLDP/CDP/uplink/parent/FDB/OSPF) nicht verdoppeln.
                $bgp_existing = [];
                foreach ($edges as $e) {
                    $bgp_existing[FdbAdjacency::pair((string) $e['from'], (string) $e['to'])] = true;
                }
                $bgp_out = BgpEdgeBuilder::build(
                    $bgp_peers, $bgp_rid2host, $bgp_ip2host, $bgp_existing, $hosts);
                foreach ($bgp_out['edges'] as $be) {
                    $be['port_metrics'] = [];
                    $edges[] = $be;
                }
                $bgp_inferred   = $bgp_out['inferred'];
                $bgp_unresolved = $bgp_out['unresolved'];
                $bgp_far_peers  = $bgp_out['far_peers'];
            }
        }

        // ── 5c4. IP/ARP-NACHBARSCHAFT (Layer 3, der letzte Rueckfall) ──────
        // Der Abschluss des §71-Blocks. Wo zwei ueberwachte L3-Geraete auf
        // demselben Subnetz liegen und KEIN Protokoll laeuft (Firewall, NAS,
        // Appliance am Gateway), bleibt die ARP-Tabelle das einzige Signal.
        // ARP ist LAUT — jeder je angesprochene Host steht drin — deshalb
        // konservativ: eine Kante NUR, wenn die ARP-MAC einem anderen
        // ueberwachten Host gehoert (Eigen-MAC aus nt.self.*, dieselbe
        // Besitzer-Logik wie der FDB-Slice). KEINE Geister fuer fremde IPs.
        // Nach OSPF/BGP, damit $edges alle schon gedeckten Paare traegt; ARP
        // ist der Rueckfall, nicht die bevorzugte Quelle. Item nt.arp existiert
        // schon (MAC/FDB-Finder), kein neues Template.
        $ip_inferred = 0;
        if ($hosts) {
            $arp_items = API::Item()->get([
                'output'      => ['hostid', 'key_', 'lastvalue'],
                'hostids'     => array_keys($hosts),
                'search'      => ['key_' => ['nt.arp']],
                'startSearch' => true,
                'monitored'   => true,
            ]);
            if (is_array($arp_items) && $arp_items) {
                // Je Host den nt.arp-Walk zu IP->MAC machen. Ein Host kann nur
                // ein nt.arp-Item haben; der erste gewinnt.
                $arp_byHost = [];
                foreach ($arp_items as $it) {
                    if (($it['key_'] ?? '') !== 'nt.arp') {
                        continue;               // startSearch faengt nt.arp.* mit — nur den Walk nehmen
                    }
                    $hid = (string) $it['hostid'];
                    if (!isset($arp_byHost[$hid])) {
                        $arp_byHost[$hid] = ArpParser::parse((string) ($it['lastvalue'] ?? ''));
                    }
                }
                // Schon gedeckte Paare (LLDP/CDP/uplink/parent/FDB/OSPF/BGP) nicht verdoppeln.
                $ip_existing = [];
                foreach ($edges as $e) {
                    $ip_existing[FdbAdjacency::pair((string) $e['from'], (string) $e['to'])] = true;
                }
                $ip_out = IpAdjacency::build(
                    $arp_byHost, $metrics['host_self_mac'] ?? [], $ip_existing, $hosts);
                foreach ($ip_out['edges'] as $ie) {
                    $ie['port_metrics'] = [];
                    $edges[] = $ie;
                }
                $ip_inferred = $ip_out['inferred'];
            }
        }

        // ── 5c5. TRANSIT-SHADOW (LLDP durch transparente Bridges daempfen) ─
        // Fixed-Wireless/transparente Bridges (Ubiquiti Wave u.a.) lassen einen
        // Switch-Port MEHRERE LLDP-Nachbarn melden: den AP (echtes Kabel) und
        // jeden dahinter per Funk gebrueckten Subscriber. TransitShadow markiert
        // die einseitig gemeldeten Durchreiche-Kanten (transit_shadow), ENTFERNT
        // aber nichts — der Client dimmt sie nur mit aktivem Toggle und erklaert
        // es im Panel. Nach allen Kanten-Bloecken, damit Tag/uplink-Marken schon
        // gesetzt sind (sie gewinnen und bleiben ungedaempft). Nutzt die
        // FDB-Transit-Ports als Beleg fuer die STARKE Stufe; ohne FDB bleibt es
        // bei der schwachen (Fan-out allein).
        $shadow = TransitShadow::mark($edges, $fdb_transit_ports);
        $edges  = $shadow['edges'];
        $transit_shadowed = (int) ($shadow['stats']['strong'] ?? 0)
                          + (int) ($shadow['stats']['weak'] ?? 0);

        // ── 5b. PROXY + PROXY-GROUP LOOKUP ────────────────────────────────
        // Hosts können via Proxy oder Proxy-Group (Zabbix 7+) monitored werden.
        // Wir sammeln die unique Proxy-IDs und Proxy-Group-IDs aus den Hosts
        // und holen dann je einen Lookup-Call (proxy.get / proxygroup.get).
        // Hosts ohne Proxy haben proxyid=0, ohne Group proxy_groupid=0.
        $unique_proxyids = [];
        $unique_pgids    = [];
        foreach ($hosts as $h) {
            $pid  = (string) ($h['proxyid']        ?? '0');
            $pgid = (string) ($h['proxy_groupid']  ?? '0');
            if ($pid !== '0' && $pid !== '')  $unique_proxyids[$pid]  = true;
            if ($pgid !== '0' && $pgid !== '') $unique_pgids[$pgid]   = true;
        }
        $proxy_names = [];        // proxyid → name
        $pgroup_names = [];       // proxy_groupid → name
        $proxy_state = [];        // proxyid → {lastaccess, online}
        $pgroup_state = [];       // proxy_groupid → {online}
        if ($unique_proxyids) {
            // proxy.get gibt es seit Zabbix 7.0; in 6.x hieß es noch nicht so.
            // Bei Versions-Inkompatibilität fängt der try-catch den Fehler ab,
            // damit das Modul nicht komplett abbricht.
            try {
                // state + lastaccess fuer die Proxy-Perspektive (Mail-Idee #2):
                // ist der Proxy, der einen Host ueberwacht, selbst offline, dann
                // ist dieser Host aus Sicht der ZENTRALE ein blinder Fleck —
                // lokal evtl. gesund, nur der Weg dorthin ist blind. state gibt
                // es seit Zabbix 7.0 (proxy_rtdata); lastaccess ist der Epoch
                // des letzten Kontakts. Wir entscheiden "online" am lastaccess-
                // Alter (eindeutig: online-Proxys melden im Sekundentakt, ein
                // toter liegt Tage zurueck) — enum-unabhaengig und robust.
                $proxies = API::Proxy()->get([
                    'output'   => ['proxyid', 'name', 'state', 'lastaccess'],
                    'proxyids' => array_keys($unique_proxyids),
                    'preservekeys' => true,
                ]);
                $now = time();
                foreach ($proxies as $pid => $p) {
                    $proxy_names[$pid] = $p['name'] ?? '';
                    $la = (int) ($p['lastaccess'] ?? 0);
                    // state ist Zabbix' EIGENES Urteil (1 = offline, 2 = online;
                    // auf 7.0+ verfuegbar). Wir folgen ihm, damit NT nicht der
                    // Statusanzeige von Zabbix widerspricht — sonst zeigte NT
                    // bis zu PROXY_STALE_SECONDS "online", waehrend Zabbix den
                    // Proxy laengst offline nennt. Nur wo state fehlt (aeltere
                    // Version), faellt es auf das lastaccess-Fenster zurueck.
                    $st = $p['state'] ?? null;
                    $online = ($st !== null && $st !== '')
                        ? ((int) $st === 2)
                        : ($la > 0 && ($now - $la) <= self::PROXY_STALE_SECONDS);
                    $proxy_state[$pid] = [
                        'lastaccess' => $la,
                        'online'     => $online,
                    ];
                }
            } catch (\Throwable $e) {
                // Silent fail — Proxy-Info bleibt leer
            }
        }
        if ($unique_pgids) {
            try {
                // state seit Zabbix 7.0: eine Proxy-Gruppe ist "online", wenn
                // genug ihrer Proxys online sind (Failover). Fuer den blinden
                // Fleck zaehlt genau das — faellt die Gruppe als Ganzes aus,
                // ist der Standort fuer die Zentrale blind. Enum: 1 = offline,
                // 2 = online, 3 = recovering (wir werten nur 2 als online).
                $pgroups = API::ProxyGroup()->get([
                    'output'        => ['proxy_groupid', 'name', 'state'],
                    'proxy_groupids' => array_keys($unique_pgids),
                    'preservekeys'  => true,
                ]);
                foreach ($pgroups as $pgid => $pg) {
                    $pgroup_names[$pgid] = $pg['name'] ?? '';
                    $pgroup_state[$pgid] = [
                        'online' => ((int) ($pg['state'] ?? 0)) === 2,
                    ];
                }
            } catch (\Throwable $e) {
                // Silent fail — ProxyGroup-Info bleibt leer
            }
        }

        $this->markiere('edges');

        // ── 6. BUILD NODES ────────────────────────────────────────────────
        // Hardware-Temperatur benoten, BEVOR NodeBuilder die hw-Struktur an die
        // Knoten haengt. MetricExtractor hat nur nach operStatus benotet; die
        // °C-Schwelle braucht {$NT.HW.TEMP.WARN/CRIT} je Host (global < Template
        // < Host), die hier aufgeloest werden. Ohne hw-Daten ist das ein No-op.
        self::applyHwTempThresholds($metrics, $hosts);

        // Knoten-Zusammenbau ausgelagert nach topology/NodeBuilder.php (§6).
        // Die Buendel von MetricExtractor und HostTagParser gehen UNENTPACKT
        // durch — genau deshalb sind es fuenf Parameter und nicht 23.
        $built = NodeBuilder::build(
            $hosts,
            $metrics,
            $tags,
            [
                'severity'     => $host_severity,
                'problems'     => $host_problems,
                'problem_list' => $host_problem_list,
                'ack_total'    => $host_ack_total,
                'ack_acked'    => $host_ack_acked,
                'last_seen'    => $host_last_seen,
            ],
            [
                'group_names'        => $host_group_names,
                'proxy_names'        => $proxy_names,
                'pgroup_names'       => $pgroup_names,
                'proxy_state'        => $proxy_state,
                'pgroup_state'       => $pgroup_state,
                'lldp_quality'       => $lldp_quality,
                'lldp_host_caps'     => $lldp_host_caps,
                'lldp_speakers'      => $lldp_speakers,
                'items_show'         => $items_show,
                'show_item_per_host' => $show_item_per_host,
                'primary_ip_cache'   => $primary_ip_cache,
                'sla'                => $host_sla,
            ]
        );
        $nodes            = $built['nodes'];
        $lldp_quality_out = $built['lldp_quality'];
        // WLAN-Client-Zahl liegt seit 5.5.83 als eigenes Item (wlan.clients) am
        // UniFi-AP-Host selbst (klassische Controller-API) und kommt damit über
        // den normalen Metrik-Pfad (MetricExtractor → NodeBuilder) an den Knoten.
        // Der frühere Cross-Host-IP-Join (WlanResolver) entfällt ersatzlos.
        // ── Health-Score (Server-Spiegel der Formel aus render-health.js) ──
        // 100 − offline%·40 − stale%·15 − critical%·25 − unacked%·20 pro
        // Gruppe; avg/min ueber alle Gruppen. Der Sender-Cron pusht beides
        // an Trapper-Items (nt.health.score / .min) → echte Zabbix-Historie
        // + Trigger. Formel-Aenderungen HIER und in render-health.js
        // synchron halten.
        $g_stats = [];
        $now_ts  = time();
        foreach ($nodes as $n) {
            foreach ($n['groups'] as $gname) {
                if ($gname === '') continue;
                if (!isset($g_stats[$gname])) {
                    $g_stats[$gname] = ['total'=>0, 'offline'=>0, 'stale'=>0, 'critical'=>0, 'unacked'=>0];
                }
                $gs =& $g_stats[$gname];
                $gs['total']++;
                if ($n['unavailable']) {
                    $gs['offline']++;
                }
                elseif ($n['last_seen'] > 0 && ($now_ts - $n['last_seen']) > 300) {
                    $gs['stale']++;
                }
                if ($n['severity'] >= 4) $gs['critical']++;
                if ($n['problems'] > 0 && !$n['acknowledged']) $gs['unacked']++;
                unset($gs);
            }
        }
        $health = ['avg' => null, 'min' => null];
        if ($g_stats) {
            $sum = 0;
            $min = 100;
            foreach ($g_stats as $gs) {
                $tot = max(1, $gs['total']);
                $score = 100
                    - ($gs['offline']  / $tot) * 40
                    - ($gs['stale']    / $tot) * 15
                    - ($gs['critical'] / $tot) * 25
                    - ($gs['unacked']  / $tot) * 20;
                $score = (int) round(max(0, min(100, $score)));
                $sum += $score;
                if ($score < $min) $min = $score;
            }
            $health['avg'] = (int) round($sum / count($g_stats));
            $health['min'] = $min;
        }

        $this->markiere('nodes');

        // ── Soll gegen Ist (nt:expect-Tag) ────────────────────────────────
        // Erwartete Verkabelung gegen die GEMESSENE LLDP/CDP-Adjazenz halten.
        // Reine Logik in ExpectedLinks (getestet); hier nur Namen aufloesen
        // (wie parentEdges: technischer Name gewinnt, case-insensitiv), die
        // Adjazenz aus den gemessenen LLDP-Kanten bauen ($lldp['edges'] — NICHT
        // nt:parent/uplink, das waeren Deklarationen, keine Messung) und Labels
        // mitgeben. Nur arbeiten, wenn ueberhaupt ein Host etwas erwartet.
        $expected_links = ['deviations' => [], 'expected' => 0, 'matched' => 0];
        $host_expect = $tags['expect'] ?? [];
        if ($host_expect) {
            $name_to_id = [];
            $labels     = [];
            foreach ($hosts as $h2id => $h2) {
                $vis = strtolower(trim((string) ($h2['name'] ?? '')));
                if ($vis !== '' && !isset($name_to_id[$vis])) $name_to_id[$vis] = (string) $h2id;
                $labels[(string) $h2id] = (string) (($h2['name'] ?? '') !== ''
                    ? $h2['name'] : ($h2['host'] ?? ''));
            }
            foreach ($hosts as $h2id => $h2) {
                $tech = strtolower(trim((string) ($h2['host'] ?? '')));
                if ($tech !== '') $name_to_id[$tech] = (string) $h2id;   // technischer Name gewinnt
            }
            $expected_links = ExpectedLinks::compare($host_expect, $name_to_id,
                ExpectedLinks::adjacency($lldp['edges']), $labels);
        }

        // ── VLAN je Kante (NT VLAN by SNMP, 3.5b) ─────────────────────────
        // Welche VLANs liegen auf den LOKALEN Ports der Kanten-Endpunkte?
        // „Mindestens ein Ende": ein VLAN-Trunk soll sichtbar sein, auch wenn
        // nur eine Seite das nt.vlan.walk-Item liefert. Kreuzt edge.port_idx[hid]
        // (ifIndex je Seite) gegen node.vlan_by_if[ifIndex] (ifIndex -> VLAN-IDs).
        // Nur wenn ueberhaupt ein Host VLAN-Daten hat — sonst keine Schleife.
        $vlan_by_host = [];
        foreach ($nodes as $vn) {
            if (!empty($vn['vlan_by_if'])) {
                $vlan_by_host[(string) $vn['id']] = $vn['vlan_by_if'];
            }
        }
        $edges = VlanParser::annotateEdges($edges, $vlan_by_host);

        // ── Topology-Change-Detection ─────────────────────────────────────
        // Aktuellen Edge-Stand gegen die APCu-Baseline diffen und die
        // Baseline weiterrollen. Kein Baseline-Eintrag (Erstaufruf oder
        // php-fpm-Restart) → seed + leerer Diff, kein False-Alarm.
        // Key ist user+groups-scoped: verschiedene User sehen permission-
        // bedingt verschiedene Subgraphen und wuerden sich sonst gegenseitig
        // die Baseline verrollen. Der Sender-Cron (eigener Monitoring-User)
        // rollt damit unabhaengig von UI-Usern.
        $core = [
            'nodes'          => $nodes,
            'edges'          => $edges,
            // Wie viele Kanten rein aus der FDB abgeleitet wurden (src:['fdb']).
            // Diagnose + Grundlage fuer die Client-Zeile/den Toggle.
            'fdb_inferred'   => $fdb_inferred,
            // Wie viele LLDP-Kanten als Transit-Shadow markiert wurden (durch
            // eine transparente Bridge hindurch gemeldet) — Diagnose + Toggle.
            'transit_shadowed' => $transit_shadowed,
            // L3/OSPF: Anzahl gezeichneter OSPF-Kanten + nicht aufloesbarer
            // Nachbarn (ferne Peers ohne ueberwachten Host). Diagnose + Toggle.
            'ospf_inferred'   => $ospf_inferred,
            'ospf_unresolved' => $ospf_unresolved,
            // Ferne OSPF-Peers ohne ueberwachten Host (ISP, Tunnelende): der
            // Client zeichnet sie als Geister-Fernenden, wenn der OSPF-Toggle an
            // ist. [ {reporter, rtr_id, ip}, … ].
            'ospf_far_peers' => $ospf_far_peers,
            // L3/BGP: wie OSPF — gezeichnete Sessions + unaufgeloeste + ferne
            // Peers (fremdes AS/ISP), die der Client als Geister zeichnet.
            'bgp_inferred'   => $bgp_inferred,
            'bgp_unresolved' => $bgp_unresolved,
            'bgp_far_peers'  => $bgp_far_peers,
            // L3/ARP: nur gezeichnete Kanten (ueberwacht-zu-ueberwacht), keine
            // Geister, kein unresolved-Zaehler — ein unaufgeloester ARP-Eintrag
            // ist nur ein Endgeraet, kein Peer.
            'ip_inferred'    => $ip_inferred,
            'lldp_unmatched' => $lldp_unmatched,
            'lldp_quality'   => $lldp_quality_out,
            'expected_links'       => $expected_links,
            'health'         => $health,
            // Struktur-KPIs fuer Zabbix-Alarme (#1): aktuell die blinden Flecken
            // der Proxy-Perspektive (Hosts hinter einem offline-Proxy). Der
            // Sender pusht sie als Trapper-Metrik, damit Zabbix selbst triggert.
            'kpi'            => StructuralKpi::blindSpots($nodes),
            // SLA-relevante Hosts (Problem haengt an einem Zabbix-Service). Nur
            // die Summe fuer die KPI-Pille; die Zuordnung je Host reist am
            // Knoten mit (sla_relevant/sla_services). Ganzer Block im Cache,
            // weil er sich mit den Problemen aendert, nicht unabhaengig davon.
            'sla'            => ['count' => $sla['count'], 'services' => $sla['services']],
            // Hat die Obergrenze im Kantenbau zugeschlagen? Gehoert IN den
            // Cache-Eintrag, nicht daneben: sonst verschwindet der Hinweis
            // beim ersten Cache-Treffer, waehrend die gekappte Karte bleibt.
            'edges_truncated' => LldpEdgeBuilder::lastTruncated(),
        ];

        return $core;
    }

    /**
     * Baut aus dem (frisch berechneten oder gecachten) Kern die Antwort.
     *
     * Alles, was hier passiert, muss bei JEDEM Aufruf laufen — sonst waere es
     * im Cache besser aufgehoben. Das betrifft vor allem den Baseline-Diff:
     * er vergleicht die aktuellen Kanten mit denen der letzten Abfrage und
     * ergibt topo_changes. Wuerde er nur bei Cache-Misses laufen, meldete das
     * Frontend dieselbe neue Verbindung mehrfach und verschluckte die
     * Aenderungen dazwischen.
     *
     * @param array $core             nodes, edges, lldp_*, health
     * @param array $cache_parts      cache key parts — the (truncated) group
     *                                list, or ['host', hostid, hops] in
     *                                host+hops mode
     * @param int   $requested_groups Anzahl VOR dem Kuerzen (0 in host mode)
     * @param int   $processed_groups Anzahl NACH dem Kuerzen (0 in host mode)
     * @param float $t0               Startzeit fuer die Diagnose
     * @param bool  $cache_hit        kam der Kern aus dem Cache?
     * @param array|null $scope_info  host+hops mode: HopScope::cap() result,
     *                                null in group mode. Computed on every
     *                                call, not cached — the cached core only
     *                                holds the capped result.
     */
    /**
     * Sind ALLE echten Hosts eines gecachten Kerns dem aktuellen User noch
     * sichtbar? Ein billiger host.get nur auf die Knoten-Hostids (als dieser
     * User) — viel guenstiger als ein Neubau. Geister-/Internet-Knoten tragen
     * nicht-numerische IDs und zaehlen nicht.
     *
     * Laeuft jetzt auf BEIDEN Cache-Pfaden (Review 5.6.40, P1-d): dem seltenen
     * Stale-Serve (paralleler Request waehrend eines Neubaus, #35) UND dem
     * regulaeren 60-s-Response-Treffer. Der 60-s-Treffer pruefte frueher GAR
     * NICHT — das war das eigentlich immer offene Fenster: der Key traegt nur
     * Rolle+Typ (permSig), nicht die effektiven Hostgruppen-Rechte, also zeigte
     * ein Rechteentzug bei gleicher Rolle bis zu 60 s lang jetzt unsichtbare
     * Hosts. Jetzt dieselbe Gegenpruefung auf beiden Pfaden.
     *
     * Nur ein POSITIV festgestellter Verlust haelt den Kern zurueck (host.get
     * lieferte erfolgreich, ein Host fehlt -> false -> der Aufrufer verwirft und
     * baut rechtegefiltert neu). Ein API-FEHLER dagegen ist KEIN Rechteentzug:
     * gerade unter Last liesse ein Durchfall JEDEN Request selbst bauen, also
     * genau der #35-Herd/504, den die Single-Flight verhindern soll. Darum bei
     * Fehler/Anomalie ZULASSEN (fail-open) — eine bewusste Verfuegbarkeits-
     * Entscheidung, jetzt einheitlich auf beiden Pfaden statt nur implizit auf
     * dem ungeprueften 60-s-Treffer. Das Restfenster (derselbe User, dieselbe
     * Rolle, nur waehrend eines echten API-Ausfalls) ist eng und bewusst in
     * Kauf genommen; ein Rollen-/Typwechsel oder SCHEMA-Bump raeumt sofort.
     */
    private function cachedHostsStillVisible(array $core): bool {
        $ids = [];
        foreach (($core['nodes'] ?? []) as $n) {
            $id = (string) ($n['id'] ?? '');
            if ($id !== '' && ctype_digit($id)) {
                $ids[$id] = true;
            }
        }
        if (!$ids) {
            return true;   // nur Geister/Internet — keine echten Hosts zu pruefen
        }
        try {
            $vis = API::Host()->get([
                'output'       => ['hostid'],
                'hostids'      => array_keys($ids),
                'preservekeys' => true,
            ]);
        }
        catch (\Throwable $e) {
            return true;    // transienter Fehler != Rechteentzug (s. Docblock)
        }
        if (!is_array($vis)) {
            return true;
        }
        foreach ($ids as $id => $_) {
            if (!isset($vis[$id])) {
                return false;   // ein Host ist dem User NACHWEISLICH nicht mehr sichtbar
            }
        }
        return true;
    }

    private function respondData(array $core, array $cache_parts, int $requested_groups,
            int $processed_groups, float $t0, bool $cache_hit, ?array $scope_info = null): void {

        $nodes = $core['nodes'] ?? [];
        $edges = $core['edges'] ?? [];

        // Labels aus den Knoten statt aus dem Host-API-Ergebnis: bei einem
        // Cache-Treffer gibt es Letzteres nicht, und der Knoten traegt
        // dieselbe Beschriftung (NodeBuilder: name, sonst host).
        $labels = [];
        foreach ($nodes as $n) {
            $labels[(string) ($n['id'] ?? '')] =
                ($n['label'] ?? '') !== '' ? $n['label'] : (string) ($n['host'] ?? $n['id'] ?? '');
        }
        $host_label = static function($hid) use ($labels) {
            return $labels[(string) $hid] ?? (string) $hid;
        };

        // Baseline der letzten Abfrage (user- + gruppengebunden, 7 Tage). Das ist
        // KEIN Response-Cache, sondern ein "letzter Stand"-Speicher: der Diff
        // dagegen ergibt topo_changes. User-Scoping, Sortierung der groupids und
        // Schema-Version macht NtCache; ohne APCu ist es ein No-Op und
        // topo_changes bleibt schlicht leer.
        // Der Vergleich selbst liegt in TopoDiff: reine Logik, ohne Zabbix, und
        // damit testbar. Er kennt jetzt eine dritte Kategorie neben added und
        // removed — 'moved', wenn dasselbe Paar an einem anderen Port haengt.
        // Vorher fiel genau dieser Fall durchs Raster, weil der Schluessel nur
        // aus dem Host-Paar bestand und sich beim Umstecken nicht aendert.
        // FDB-Kanten sind SCHAETZUNGEN, kein gemessenes Kabel (Review 5.6.40,
        // P1-a). Sie bleiben in $edges fuer den Response-Payload (die Karte
        // zeichnet sie per Toggle), gehoeren aber NICHT in den physischen Stand
        // $current: der speist topo_changes, den Topologie-Sender, die
        // ageOut-Baseline UND den Historie-Snapshot. Dort wuerde eine gealterte
        // Schaetzung ein "entferntes Kabel" melden und ein Wechsel FDB->LLDP ein
        // "Umstecken". Ein Filter, alle vier Verbraucher sauber.
        $current  = TopoDiff::snapshot(TopoDiff::physicalOnly($edges), $host_label);
        $baseline = NtCache::get('topo_baseline', $cache_parts);
        $base_arr = is_array($baseline) ? $baseline : null;

        // Opt-in Voll-Snapshot fuer die Topologie-Historie. Nur wenn der Sender
        // ihn anfordert (&snapshot=1) — kein Bloat fuer UI-Sessions. Kompaktform
        // (Labels einmal je Host, Kante nur Ports/Index) wegen der Groesse des
        // Text-History-Items; Deckel mit Flag statt stillem Abschneiden. Der
        // Snapshot enthaelt nur die FUER DIESEN USER sichtbaren Kanten (der Graph
        // ist aus host.get gebaut) — die Datenschutzpruefe beim Ruecklesen in
        // NetworkTopologyTopoSnap gilt dann gegen den jeweils anfragenden User.
        $topo_snapshot = null;
        if ((int) $this->getInput('snapshot', 0) === 1) {
            $snap_src   = $current;
            $snap_trunc = false;
            if (count($snap_src) > self::MAX_SNAPSHOT_EDGES) {
                $snap_src   = array_slice($snap_src, 0, self::MAX_SNAPSHOT_EDGES, true);
                $snap_trunc = true;
            }
            $topo_snapshot = TopoDiff::compact($snap_src)
                + ['t' => time(), 'truncated' => $snap_trunc];
        }

        // Datenschutz (Review #11): die Baseline speichert Hostnamen. Verliert
        // ein User den Zugriff auf einen Host, darf dessen Name nicht ueber den
        // Diff als "removed" geleakt werden — und ein Rechteverlust ist keine
        // physische Topologie-Aenderung. Baseline-Endpunkte, die nicht schon in
        // der aktuellen host.get-Sicht stehen, gezielt gegen die Leserechte
        // pruefen (ein Host kann aus der Auswahl fallen und doch sichtbar
        // bleiben — der zaehlt weiter als echte Aenderung). Filter trifft
        // compare UND ageOut, also leakt auch der gespeicherte Stand nicht.
        if ($base_arr !== null) {
            // Sichtbare Hosts aus den Knoten, NICHT aus einem $hosts-Array:
            // respondData() bekommt kein host.get-Ergebnis (bei einem
            // Cache-Treffer gibt es keins), und die numerischen Knoten-IDs sind
            // genau die aktuell gezeigten echten Hosts. Ghost-/Internet-Knoten
            // tragen nicht-numerische IDs und zaehlen hier ohnehin nicht (der
            // ctype_digit-Filter unten laesst sie aus). Hier stand bis 5.5.12
            // array_keys($hosts) — in der GitHub-Linie lebt dieser Block in
            // doAction(), wo $hosts im Scope ist; hierher cherry-gepickt war die
            // Variable undefiniert -> array_keys(null) -> Fatal, sobald eine
            // Baseline gecacht war (APCu + zweiter Aufruf).
            $sichtbar = [];
            foreach ($nodes as $n) {
                $nid = (string) ($n['id'] ?? '');
                if ($nid !== '' && ctype_digit($nid)) {
                    $sichtbar[$nid] = true;
                }
            }
            $zu_pruefen = [];
            foreach ($base_arr as $bk => $_) {
                foreach (explode('|', TopoDiff::pairKey((string) $bk)) as $bid) {
                    if ($bid !== '' && ctype_digit($bid) && !isset($sichtbar[$bid])) {
                        $zu_pruefen[$bid] = true;
                    }
                }
            }
            if ($zu_pruefen) {
                try {
                    $noch = API::Host()->get([
                        'output'       => ['hostid'],
                        'hostids'      => array_keys($zu_pruefen),
                        'preservekeys' => true,
                    ]);
                    if (is_array($noch)) {
                        foreach ($noch as $hid => $_) {
                            $sichtbar[(string) $hid] = true;
                        }
                    }
                }
                catch (\Throwable $e) {
                    // Konservativ: nicht bestaetigte Hosts bleiben unsichtbar.
                }
            }
            $base_arr = TopoDiff::filterByVisible($base_arr, $sichtbar);
        }

        $topo_changes = TopoDiff::compare($base_arr, $current);

        // Alterung: was gerade nicht gemeldet wird, verschwindet nicht sofort
        // von der Karte, sondern altert. LLDP-Tabellen haben Aussetzer — ein
        // Neustart, eine ausgefallene Discovery, ein zu frueher Poll —, und
        // ohne diese Frist sprang die Karte bei jedem davon.
        $aged = TopoDiff::ageOut($base_arr, $current, time(), self::STALE_TTL);
        NtCache::set('topo_baseline', $cache_parts, $aged['store'], 7 * 86400);

        // Neu aufgetauchte Kanten markieren — Gegenstueck zur Alterung.
        // Same keys as the snapshot — with parallel links "a|b" alone no
        // longer names one edge.
        $jetzt = time();
        $_keys = TopoDiff::keys($edges);
        foreach ($edges as $_i => &$_ne) {
            if ($_keys[$_i] === null) {
                continue;
            }
            $st = $aged['store'][$_keys[$_i]] ?? null;
            if (is_array($st) && !empty($st['first']) && ($jetzt - (int) $st['first']) <= self::NEW_TTL) {
                $_ne['fresh'] = true;
            }
        }
        unset($_ne);

        // Alternde Kanten zurueck in die Kantenliste — aber NUR, wenn beide
        // Endpunkte noch sichtbare Knoten sind. Sonst haenge eine Kante ins
        // Leere, etwa wenn die Gruppenauswahl einen der beiden Hosts nicht
        // mehr enthaelt.
        if ($aged['stale']) {
            $sichtbar = [];
            foreach ($nodes as $n) {
                $sichtbar[(string) ($n['id'] ?? '')] = true;
            }
            $i = 0;
            foreach ($aged['stale'] as $k => $alt_e) {
                // A LAG member's key carries its port: "a|b#i3".
                [$ka, $kb] = array_pad(explode('|', TopoDiff::pairKey((string) $k), 2), 2, '');
                if ($ka === '' || $kb === '' || !isset($sichtbar[$ka], $sichtbar[$kb])) {
                    continue;
                }
                $ports = [];
                if (($alt_e['pa'] ?? '') !== '') $ports[$ka] = $alt_e['pa'];
                if (($alt_e['pb'] ?? '') !== '') $ports[$kb] = $alt_e['pb'];
                $edges[] = [
                    'id' => 'stale' . ($i++), 'from' => $ka, 'to' => $kb,
                    'src' => [], 'ports' => $ports, 'port_metrics' => [],
                    'reporters' => [], 'confirmed' => false,
                    'stale' => true, 'last_seen' => (int) ($alt_e['seen'] ?? 0),
                ];
            }
        }

        // ── Manuelle Verbindungen, nur fuer Widgets ───────────────────────
        //
        // Das Hauptmodul bekommt sie ueber NT_CONFIG (NetworkTopologyView) und
        // baut die Kanten im Client. Ein Dashboard-Widget hat keinen solchen
        // View-Controller und sah sie deshalb nie: das Hauptmodul zeigte
        // "4 Edges, 4 manual", NT KPI daneben "0 Edges" — dieselben Daten,
        // verschiedene Zahlen. Der ml_-Zaehler im KPI-Widget war toter Code.
        //
        // NUR die GETEILTE Ebene. Die persoenliche gehoert einem einzelnen
        // Nutzer (CProfile); ein Dashboard, das je nach Betrachter eine andere
        // Kantenzahl zeigt, waere schlimmer als eine zu niedrige.
        //
        // Die Platzierung ist nicht beliebig: HIER, nach dem Baseline-Diff und
        // ausserhalb von $core. Weiter oben wuerden die Links in den
        // data_payload-Cache wandern (und damit auch ohne Flag ausgeliefert)
        // und in die topo_baseline, deren Schluessel das Flag nicht enthaelt —
        // jeder Widget-Aufruf haette dann "neue Verbindung" gemeldet.
        if ((int) $this->getInput('manual_links', 0) === 1) {
            $known = [];
            foreach ($nodes as $n) {
                $known[(string) ($n['id'] ?? '')] = true;
            }
            $seen = [];
            foreach ($edges as $e) {
                $seen[(string) ($e['id'] ?? '')] = true;
            }
            foreach (ManualLinks::loadShared() as $l) {
                $a = (string) ($l['s'] ?? '');
                $b = (string) ($l['t'] ?? '');
                // Endpunkte, die es in dieser Auswahl nicht gibt (fremde Gruppe,
                // Ghost-Node), waeren Kanten ins Leere.
                if ($a === '' || $b === '' || !isset($known[$a]) || !isset($known[$b])) {
                    continue;
                }
                // Beide Richtungen pruefen, wie der Client es tut.
                if (isset($seen['ml_' . $a . '_' . $b]) || isset($seen['ml_' . $b . '_' . $a])) {
                    continue;
                }
                $seen['ml_' . $a . '_' . $b] = true;
                $edges[] = ['id' => 'ml_' . $a . '_' . $b, 'from' => $a, 'to' => $b,
                            '_type' => 'manual'];
            }
        }

        $_payload = $this->encodeJson(
            ['nodes' => $nodes, 'edges' => $edges,
             'lldp_unmatched' => $core['lldp_unmatched'] ?? [],
             'lldp_quality'   => $core['lldp_quality']   ?? [],
             'expected_links'       => $core['expected_links'] ?? ['deviations' => [], 'expected' => 0, 'matched' => 0],
             // SLA-relevante Hosts (Summe + Service-Namen). Die KPI-Pille zaehlt
             // selbst aus den Knoten (sla_relevant), aber die Summary gehoert in
             // die Antwort — fuer Diag/Export und damit die Zahl EINE Quelle hat.
             'sla'            => $core['sla'] ?? ['count' => 0, 'services' => []],
             // Verworfene Kanten. 0 heisst: die Karte ist vollstaendig.
             'edges_truncated' => (int) ($core['edges_truncated'] ?? 0),
             // Wie viele Kanten rein aus der FDB abgeleitet wurden (src:['fdb']).
             // Diagnose + Grundlage fuer die Toggle-/Legenden-Anzeige. Die Kanten
             // selbst stecken schon in 'edges'; das ist nur die Zahl.
             'fdb_inferred'   => (int) ($core['fdb_inferred'] ?? 0),
             'transit_shadowed' => (int) ($core['transit_shadowed'] ?? 0),
             'ospf_inferred'   => (int) ($core['ospf_inferred'] ?? 0),
             'ospf_unresolved' => (int) ($core['ospf_unresolved'] ?? 0),
             'ospf_far_peers'  => $core['ospf_far_peers'] ?? [],
             'bgp_inferred'    => (int) ($core['bgp_inferred'] ?? 0),
             'bgp_unresolved'  => (int) ($core['bgp_unresolved'] ?? 0),
             'bgp_far_peers'   => $core['bgp_far_peers'] ?? [],
             'ip_inferred'     => (int) ($core['ip_inferred'] ?? 0),
             'topo_changes'   => $topo_changes,
             // Nur gesetzt, wenn &snapshot=1 angefragt wurde (sonst null) — der
             // Historie-Sender zieht das und pusht es gzip+base64 an das
             // Trapper-Item nt.topo.snapshot.
             'topo_snapshot'  => $topo_snapshot,
             'health'         => $core['health'] ?? [],
             // Struktur-KPIs (blinde Flecken usw.) — der Sender pusht sie an
             // Zabbix-Trapper, damit Struktur-Funde alarmierbar werden (#1).
             'kpi'            => $core['kpi'] ?? ['blind_hosts' => 0, 'blind_sites' => 0],
             // Truncation sichtbar machen (statt still abzuschneiden).
             'truncated'       => $requested_groups > self::MAX_GROUPS,
             'requested_count' => $requested_groups,
             'processed_count' => $processed_groups,
             // Host+hops mode: the hop scope hit MAX_HOP_HOSTS. A different
             // statement from 'truncated' (host groups) — own fields, own
             // warning. scope_complete_hops = every host up to that distance
             // is on the map.
             'scope_truncated'     => $scope_info !== null && $scope_info['truncated'],
             'scope_total'         => $scope_info !== null ? $scope_info['total'] : 0,
             'scope_shown'         => $scope_info !== null ? count($scope_info['hostids']) : 0,
             'scope_complete_hops' => $scope_info !== null ? $scope_info['complete_hops'] : 0,
             // Host+hops mode: wie viele Host-Chunks beim Graph-Aufbau mit einem
             // API-Fehler ausfielen — dann kann der Hop-Graph Kanten vermissen.
             // 0 = vollstaendig (wie edges_truncated). Nicht still verschlucken.
             'scope_graph_incomplete' => $scope_info !== null ? (int) ($scope_info['graph_incomplete'] ?? 0) : 0,
             // Review §12: versionierter, dokumentierter API-Contract. Additiv,
             // bestehende Top-Level-Felder bleiben unveraendert.
             'api_version'     => self::API_VERSION,
             'generated_at'    => time(),
             'capabilities'    => $this->capabilities()]
        );
        $_mem_peak = memory_get_peak_usage(true);
        $_elapsed  = round((microtime(true) - $t0) * 1000, 1);

        // Der Rest ist alles, was NACH der letzten Marke liegt: das Diffen
        // gegen die Baseline, json_encode und das Zusammensetzen hier. Er wird
        // ausgerechnet und nicht gemessen, damit die Summe der Abschnitte
        // immer die Gesamtzeit ergibt — sonst sucht man den Unterschied.
        $_phasen = $this->phasen;
        if ($_phasen) {
            $_rest = $_elapsed - array_sum($_phasen);
            // Nur wenn es der Rede wert ist. Eine Zeile "rest: 0.4 ms" sagt
            // nichts und verdeckt die drei, die etwas sagen.
            if ($_rest >= 1.0) {
                $_phasen['rest'] = round($_rest, 1);
            }
        }

        NetworkTopologyDiag::record([
            'action'     => 'data',
            'elapsed_ms' => $_elapsed,
            // Leer bei Cache-Treffer: dann lief die Pipeline nicht, und eine
            // Aufteilung waere die des vorigen Aufrufs.
            'phases'     => $_phasen ?: null,
            'bytes'      => strlen($_payload),
            'cache_hit'  => $cache_hit,
            // items nur, wenn wirklich geholt wurde — bei einem Cache-Treffer
            // stuende sonst eine 0 da, die nach Messung aussieht.
            'counts'     => ['hosts' => count($nodes), 'edges' => count($edges)]
                + ($this->item_zahl === null ? [] : ['items' => $this->item_zahl]),
            // Der Spitzenwert und wie nah er an der Grenze lag. Ein Absturz
            // wegen "Allowed memory size exhausted" ist eine WEISSE SEITE
            // ohne Meldung; wer vorher sehen will, dass es eng wird, braucht
            // beide Zahlen nebeneinander und nicht nur die eine.
            'mem_peak_kb'  => (int) round($_mem_peak / 1024),
            'mem_limit_kb' => self::speicherGrenzeKb(),
            // Nur der Anteil, den der Kantenbau hinzugefuegt hat — geteilt
            // durch die Kantenzahl ist das die Groesse, an der MAX_EDGES
            // haengt.
            // null bei Cache-Treffer: dann wurden keine Kanten gebaut, und eine
            // Zahl je Kante waere erfunden. Der Diag-Tab laesst die Spalte
            // dann leer, statt eine Null zu zeigen, die nach Messung aussieht.
            'mem_edges_kb' => $this->mem_vor_kanten === null
                ? null
                : (int) round(max(0, memory_get_usage() - $this->mem_vor_kanten) / 1024),
        ]);
        $this->jsonResponseRaw($_payload);
    }

    /**
     * memory_limit in KB, oder 0 wenn unbegrenzt.
     *
     * Die Angabe kommt als "128M", "1G" oder "-1" zurueck — ein blosses
     * (int) daraus macht aus 128M die Zahl 128, und der Diag-Eintrag behauptet
     * dann eine Grenze von 128 KB.
     */
    private static function speicherGrenzeKb(): int {
        $roh = trim((string) ini_get('memory_limit'));
        if ($roh === '' || $roh === '-1') {
            return 0;
        }
        $zahl = (float) $roh;
        switch (strtoupper(substr($roh, -1))) {
            case 'G': return (int) round($zahl * 1024 * 1024);
            case 'M': return (int) round($zahl * 1024);
            case 'K': return (int) round($zahl);
            default:  return (int) round($zahl / 1024);
        }
    }

    /**
     * Host+hops mode: resolve the N-hop neighbourhood of one host, cheaply.
     *
     * The discovery fetches ONLY what edge building needs — host names/IPs/
     * tags plus the neighbour-NAME items (same key list as the main pipeline,
     * so the scope never contains an edge the map afterwards cannot show) —
     * across ALL hosts the user may see. The expensive metric enrichment then
     * runs on just the resulting subset. The edge graph is cached per user
     * (EDGE_GRAPH_TTL) so the banner's +/− hop clicks and the 30 s refresh
     * do not re-discover; manual links are merged in fresh on every call —
     * they are cheap to load and the personal layer changes in-session.
     *
     * @return array HopScope::cap() result — hostids within $hops of $hostid
     *               (incl. itself), nearest first, filtered to hosts visible
     *               to this user and cut to MAX_HOP_HOSTS; hostids is empty
     *               if the focus host itself is not visible/monitored.
     */
    // protected (nicht private): die Topologie-API (NetworkTopologyApi, die
    // diese Klasse erweitert) loest den Scope eines Problem-Hosts ueber genau
    // dieselbe Nachbarschafts-BFS auf wie der UI-Host+Hops-Modus — eine Quelle.
    protected function hopScope(string $hostid, int $hops): array {
        $graph = NtCache::get('edge_graph', []);
        if (!is_array($graph) || !isset($graph['edges'], $graph['visible'])) {
            $hosts = API::Host()->get([
                'output'           => ['hostid', 'host', 'name'],
                'selectInterfaces' => ['ip'],
                'selectTags'       => ['tag', 'value'],
                // {$NT_PARENT}-Macro, damit Hosting-Kanten auch im Hop-Graphen
                // entstehen (nt:parent-Kanten sind hop-relevant, HopScope.php).
                'selectMacros'     => ['macro', 'value'],
                'monitored_hosts'  => true,
                'preservekeys'     => true
            ]);
            // API::Host()->get kann bei einem Fehler false liefern (der
            // Frontend-Wrapper gibt bei JEDEM Fehler false zurueck, Review #2).
            // Ohne diese Pruefung liefe array_fill_keys(array_keys($hosts)...)
            // weiter unten in array_keys(false) -> TypeError -> HTTP 500 —
            // dieselbe Klasse wie der respondData-500, und ausgerechnet im
            // Hop-Pfad, der gerade gehaertet wurde. Leeren, als unvollstaendig
            // markierten Scope zurueckgeben und NICHT cachen, damit ein
            // transienter Fehler nicht EDGE_GRAPH_TTL lang eine leere Karte
            // festhaelt.
            if (!is_array($hosts)) {
                return ['graph_incomplete' => 1] + HopScope::cap([], self::MAX_HOP_HOSTS);
            }
            $edges = [];
            // Wie viele Host-Chunks ihre Nachbar-Item-Abfrage mit einem
            // API-Fehler quittiert haben (Review-Nachtrag zu #10). Deren Hosts
            // fehlen dann im Graphen — der Graph ist unvollstaendig, und das
            // soll NICHT still passieren (wie edges_truncated: 0 = vollstaendig).
            $fehlende_chunks = 0;
            if ($hosts) {
                // Nachbar-Items in Host-Chunks holen (Review #10). Vorher zog
                // EIN item.get die Nachbar-Items ALLER sichtbaren Hosts in einer
                // Abfrage, samt der Fenster-Scan der letzten Werte ueber dasselbe
                // unbegrenzte Set lief — bei grossen Bestaenden der Spitzenwert,
                // noch bevor ueberhaupt auf die Nachbarschaft gekappt wird. Jetzt
                // bleibt jede Abfrage auf HOSTS_PER_ITEM_CHUNK begrenzt, wie die
                // Hauptabfrage (L552).
                //
                // Akkumuliert wird trotzdem: der LLDP-Kantenbau loest Nachbarnamen
                // HOSTUEBERGREIFEND auf und braucht danach den vollen Item-Satz.
                // Das chunked also die Abfrage, nicht den Gesamtspeicher des
                // Graph-Aufbaus — ein inkrementeller Adjazenzindex (BFS, der nur
                // die Frontier expandiert, statt den ganzen Graphen zu bauen)
                // waere der naechste, groessere Schritt und braucht einen eigenen
                // Lasttest an einem realistisch grossen Bestand.
                $items = [];
                foreach (array_chunk(array_keys($hosts), self::HOSTS_PER_ITEM_CHUNK) as $chunk_hids) {
                    $teil = API::Item()->get([
                        'output'       => ['itemid', 'hostid', 'key_', 'name', 'value_type'],
                        'hostids'      => $chunk_hids,
                        // Dieselben Nachbar-Schluessel wie die Hauptabfrage. Hier
                        // stand eine eigene, kuerzere Liste ohne uplink.id und mndp.
                        // Plus nt.self.* (Eigen-MAC): damit ein reiner CDP-only-
                        // Nachbar (device-id = MAC, kein Name) auch im Hop-Scoping
                        // auf den Host trifft statt Geist zu bleiben.
                        'search'       => ['key_' => array_merge(self::EDGE_NAME_KEYS, ['nt.self.'])],
                        'searchByAny'  => true,
                        'monitored'    => true,
                        'preservekeys' => true
                    ]);
                    if ($teil === false) {
                        // API-Fehler fuer diesen Chunk (der Frontend-Wrapper
                        // gibt bei JEDEM Fehler false zurueck, Review #2): die
                        // Hosts dieses Chunks fehlen im Graphen. Zaehlen, damit
                        // es gemeldet statt verschluckt wird.
                        $fehlende_chunks++;
                        continue;
                    }
                    if (!is_array($teil) || !$teil) {
                        // Leeres Ergebnis ist legitim (Chunk ohne Nachbar-Items)
                        // und keine Unvollstaendigkeit — nur nichts beizutragen.
                        continue;
                    }
                    $lv = $this->fetchLastValues($teil);
                    foreach ($teil as $iid => $it) {
                        $it['lastvalue'] = $lv['values'][$iid] ?? null;
                        $items[$iid]     = $it;
                    }
                }
                $metrics = MetricExtractor::extract($items);
                // Erst die Tags, dann die Kanten: nt:lldp haengt an den Hosts
                // und muss stehen, bevor der Kantenbau seine Namenstabelle
                // baut. Danach auf Endpunkt-Paare eindampfen — die Suche
                // braucht nichts weiter, und der Cache-Eintrag bleibt auch bei
                // tausenden Kanten klein.
                $tags = HostTagParser::parse($hosts);
                foreach ($tags['lldp'] ?? [] as $hid_alias => $namen) {
                    if (isset($hosts[$hid_alias])) {
                        $hosts[$hid_alias]['nt_aliases'] = $namen;
                    }
                }
                $lldp = LldpEdgeBuilder::build($hosts, $metrics['lldp_raw'],
                    host_self_mac: $metrics['host_self_mac'] ?? []);
                foreach ($lldp['edges'] as $e) {
                    $edges[] = ['from' => (string) $e['from'], 'to' => (string) $e['to']];
                }
                if ($tags['parent']) {
                    foreach (self::parentEdges($hosts, $tags['parent']) as $e) {
                        $edges[] = ['from' => (string) $e['from'], 'to' => (string) $e['to']];
                    }
                }
                // nt:uplink gehoert genauso hierher wie nt:parent. Sonst
                // traegt die Hauptkarte die erklaerte Verbindung, der
                // Host+Hops-Modus aber nicht — und das stumme Geraet bliebe
                // genau die Insel, gegen die das Tag gebaut wurde. Ports und
                // Metriken interessieren die Suche nicht, nur die Endpunkte.
                if (!empty($tags['uplink'])) {
                    foreach (LldpEdgeBuilder::uplinkEdges($hosts, $tags['uplink'], []) as $e) {
                        $edges[] = ['from' => (string) $e['from'], 'to' => (string) $e['to']];
                    }
                }
                // nt:vpn ebenso: der Tunnel-Peer gehoert in den Host+Hops-Modus,
                // sonst faende die Suche ihn nie und der Tunnel waere im Fokus
                // unsichtbar. Nur die Endpunkte (die VPN-Typisierung setzt der
                // Vollbau; hier zaehlt nur, wer erreichbar ist).
                if (!empty($tags['vpn'])) {
                    foreach (self::vpnEdges($hosts, $tags['vpn']) as $e) {
                        $edges[] = ['from' => (string) $e['from'], 'to' => (string) $e['to']];
                    }
                }
            }
            $graph = [
                'edges'      => $edges,
                'visible'    => array_fill_keys(array_map('strval', array_keys($hosts)), true),
                // Im Cache-Eintrag mitfuehren, damit auch ein Cache-Treffer im
                // 60-s-Fenster die Unvollstaendigkeit weitermeldet.
                'incomplete' => $fehlende_chunks,
            ];
            NtCache::set('edge_graph', [], $graph, self::EDGE_GRAPH_TTL);
        }

        // Fehlende Chunks aus Aufbau ODER Cache-Treffer (?? 0 fuer alte
        // Cache-Eintraege ohne das Feld) in jedes cap()-Ergebnis mergen.
        $incomplete = (int) ($graph['incomplete'] ?? 0);

        if (!isset($graph['visible'][$hostid])) {
            return ['graph_incomplete' => $incomplete] + HopScope::cap([], self::MAX_HOP_HOSTS);
        }
        $links = array_merge(ManualLinks::loadShared(), ManualLinks::loadPersonal());
        $dist  = HopScope::distances($hostid, $hops, $graph['edges'], $links);

        // Manual links may reference nodes that are no monitored hosts (ghost
        // or otherwise stale ids) — they may act as bridges in the BFS, but
        // must not reach host.get: a non-numeric id there is an API error,
        // and an invisible one would leak through the permission model.
        // Filter BEFORE the cap, so bridges do not eat into it; array_filter
        // keeps the BFS order cap() depends on.
        $dist = array_filter($dist, static function ($id) use ($graph) {
            return isset($graph['visible'][(string) $id]);
        }, ARRAY_FILTER_USE_KEY);

        return ['graph_incomplete' => $incomplete] + HopScope::cap($dist, self::MAX_HOP_HOSTS);
    }

    /**
     * Letzte Werte fuer eine Item-Menge — Fenster-Scan mit Rueckfall.
     *
     * DIESE METHODE IST DER TEUERSTE TEIL DER KARTE. Auf dem Lasttest mit
     * 1000 Geraeten traegt sie 86 % der Antwortzeit: 4017 von 4681 ms, bei
     * 43.200 Items. Jedes Item ist genau ein Nachschlag, also entscheidet
     * nicht die Hostzahl, sondern die Itemzahl.
     *
     * Vorher stand hier UNION ALL aus Unterabfragen mit je
     * "ORDER BY clock DESC LIMIT 1". Gemessen an 6000 echten Items aus dem
     * Lasttest, jeweils zwei Laeufe:
     *
     *   UNION ALL, 20 je Anweisung       456 / 499 ms
     *   UNION ALL, 300 je Anweisung      426 / 444 ms
     *   Fensterfunktion, 15 min            68 /  45 ms
     *   Fensterfunktion,  1 h              64 /  61 ms
     *   Fensterfunktion,  2 h              96 / 150 ms
     *   Fensterfunktion, 24 h             922 / 690 ms
     *
     * Zwei Dinge stehen darin, und beide waren gegen die Erwartung:
     *
     * Die STUECKGROESSE ist fast egal — 13 % zwischen 20 und 300, im
     * DB-Pod wie ueber das Pod-Netz gemessen. Der Rundlauf kostet hier
     * nichts, die Indexzugriffe kosten alles. Wer hier optimieren will,
     * muss die Zahl der Zugriffe senken, nicht die der Anweisungen.
     *
     * Das ZEITFENSTER ist alles. Ohne Fenster muss die Datenbank je Item
     * den ganzen Indexbereich ansehen; mit Fenster nur den jungen Teil.
     * Deshalb ist ein zu GROSSES Fenster schlechter als gar keins: bei 24
     * Stunden war die Variante langsamer als der alte Weg.
     *
     * Ein Fenster allein waere aber falsch. Von denselben 6000 Items hatten
     * nur 3786 ueberhaupt einen Wert darin — der Rest meldet selten, ist
     * abgeschaltet oder hat nie geliefert. Stumm wegzulassen hiesse, dass
     * ein stillgelegter Port aus der Karte verschwindet, statt als alt
     * erkannt zu werden. Deshalb DANACH der alte Weg fuer genau die, die
     * das Fenster nicht gefunden hat: 2214 Nachzuegler in 143 ms.
     *
     * Zusammen ~200 ms statt 435 ms fuer dieselben 6000 Items, bei
     * unveraenderter Semantik — jedes Item bekommt denselben Wert wie
     * vorher, nur auf einem billigeren Weg.
     *
     * AN DER ECHTEN KARTE nachgemessen, 1000 Geraete, 43.200 Items:
     *
     *            vorher                     nachher
     *   items:last  4017 ms (86 %)   →    ~ 950 ms (58 %)
     *   Gesamtaufruf 4681 ms         →     1581 ms
     *
     * Also 4,3-fach auf diesem Abschnitt und 2,9-fach auf dem ganzen
     * Aufruf. Die Hochrechnung aus den 6000 Items hatte 1850 ms erwartet
     * und war damit zu pessimistisch: im Grossen faellt ein groesserer
     * Anteil ins Fenster, und der Rueckfall waechst langsamer als linear.
     *
     * Der teuerste Abschnitt ist seitdem nicht mehr dieser, sondern
     * items:get mit 450 ms (26 %) — die Item-Abfrage ueber die Zabbix-API.
     * Wer als Naechstes etwas holen will, faengt dort an.
     *
     * ROW_NUMBER() OVER laeuft auf allen von Zabbix 7.0 unterstuetzten
     * Datenbanken (PostgreSQL 13+, MySQL 8.0+, MariaDB 10.5+).
     * PostgreSQLs eigenes DISTINCT ON waere knapp schneller gewesen und
     * steht deshalb NICHT hier.
     *
     * @param array $items itemid => Item (braucht 'value_type')
     * @return array{values: array<int, mixed>, clocks: array<int, int>}
     */
    private function fetchLastValues(array $items): array {
        $last_values = [];
        $last_clocks = [];
        $grenze      = time() - self::LASTVALUE_FENSTER;

        // Zabbix 8 kann History ausserhalb von SQL speichern (HistoryProvider /
        // $HISTORY_PROVIDERS -> ClickHouse, oder seit jeher Elasticsearch). Dann
        // sind die history*-Tabellen leer und der schnelle Direkt-SQL-Scan unten
        // liefert fuer jedes Item null -> keine Metriken, keine LLDP-Kanten
        // (GitHub #26). Darum fragen wir pro value_type den konfigurierten Storage:
        // bei SQL bleibt der schnelle Fenster-Scan, bei einem externen Provider
        // holt die Frontend-History-Abstraktion die Werte, genau wie die Zabbix-UI.
        $hm = Manager::History();

        foreach ([
            ITEM_VALUE_TYPE_FLOAT  => 'history',
            ITEM_VALUE_TYPE_UINT64 => 'history_uint',
            ITEM_VALUE_TYPE_STR    => 'history_str',
            ITEM_VALUE_TYPE_TEXT   => 'history_text',
        ] as $vtype => $table) {
            $type_itemids = array_keys(array_filter($items, function($i) use ($vtype) {
                return (int)$i['value_type'] === $vtype;
            }));
            if (empty($type_itemids)) continue;

            // Externer History-Provider (ClickHouse/Elasticsearch): der Direkt-SQL-
            // Weg unten greift nicht, die Werte liegen woanders. Manager::History()
            // kennt den konfigurierten Storage und liefert den letzten Wert je Item
            // (limit 1, kein Zeitfenster: auch ein alter Wert zaehlt, die Stale-
            // Erkennung laeuft ueber den mitgelieferten clock).
            if ($hm->getDataSourceType($vtype) !== ZBX_HISTORY_SOURCE_SQL) {
                $wanted = [];
                foreach ($type_itemids as $iid) {
                    $wanted[] = ['itemid' => (string) $iid, 'value_type' => $vtype];
                }
                foreach ($hm->getLastValues($wanted, 1, null) as $iid => $rows) {
                    if (isset($rows[0])) {
                        $last_values[(int) $iid] = $rows[0]['value'];
                        $last_clocks[(int) $iid] = (int) $rows[0]['clock'];
                    }
                }
                continue;
            }

            // ── Stufe 1: ein Scan ueber das Zeitfenster ───────────────────
            $offen = [];
            foreach (array_chunk($type_itemids, self::LASTVALUE_FENSTER_CHUNK) as $chunk) {
                $ids = [];
                foreach ($chunk as $iid) {
                    $ids[] = (int) $iid;
                }
                // value + clock beide aus demselben SELECT — die
                // Stale-Erkennung braucht die Uhrzeit, und ein zweiter
                // Durchgang dafuer waere die Haelfte der Ersparnis.
                $sql = 'SELECT itemid, value, clock FROM ('
                     . 'SELECT itemid, value, clock, ROW_NUMBER() OVER '
                     . '(PARTITION BY itemid ORDER BY clock DESC) AS rn FROM ' . $table
                     . ' WHERE itemid IN (' . implode(',', $ids) . ')'
                     . ' AND clock > ' . $grenze
                     . ') t WHERE rn = 1';
                $res = DBselect($sql);
                $gefunden = [];
                while ($row = DBfetch($res)) {
                    $iid = (int) $row['itemid'];
                    $last_values[$iid] = $row['value'];
                    $last_clocks[$iid] = (int) $row['clock'];
                    $gefunden[$iid] = true;
                }
                foreach ($ids as $iid) {
                    if (!isset($gefunden[$iid])) {
                        $offen[] = $iid;
                    }
                }
            }

            // ── Stufe 2: der alte Weg, nur fuer die Nachzuegler ───────────
            // Wer im Fenster nichts hatte, bekommt trotzdem seinen letzten
            // Wert — egal wie alt. Ein Port, der seit Tagen schweigt, soll
            // als ALT erkennbar sein und nicht verschwinden.
            foreach (array_chunk($offen, self::LASTVALUE_RUECKFALL_CHUNK) as $chunk) {
                $parts = [];
                foreach ($chunk as $iid) {
                    // Der Cast steht hier, obwohl $offen schon nur Ganzzahlen
                    // traegt. An einer Interpolationsstelle soll die Zusicherung
                    // LOKAL gelten und nicht davon abhaengen, was zwanzig Zeilen
                    // weiter oben passiert — das ueberlebt den naechsten Umbau.
                    $iid = (int) $iid;
                    $parts[] = '(SELECT ' . $iid . ' AS itemid, value, clock FROM ' . $table
                             . ' WHERE itemid=' . $iid
                             . ' ORDER BY clock DESC LIMIT 1)';
                }
                $res = DBselect(implode(' UNION ALL ', $parts));
                while ($row = DBfetch($res)) {
                    $iid = (int) $row['itemid'];
                    $last_values[$iid] = $row['value'];
                    $last_clocks[$iid] = (int) $row['clock'];
                }
            }
        }

        return ['values' => $last_values, 'clocks' => $last_clocks];
    }

    /**
     * nt:parent-Tags → gerichtete hosts-Kanten (Parent→Child). Aufloesung nach
     * technischem Namen (host) ODER Anzeigename (name), case-insensitiv;
     * technischer Name gewinnt. Referenzen auf nicht sichtbare/unbekannte
     * Hosts werden still verworfen (Kante zu Nicht-Knoten faellt eh weg).
     *
     * @param array $hosts       hostid => Host ('host', 'name')
     * @param array $host_parent child hostid => Parent-Referenz (Name)
     */
    private static function parentEdges(array $hosts, array $host_parent): array {
        $name_to_id = [];
        foreach ($hosts as $h2id => $h2) {
            $vis = strtolower(trim((string) ($h2['name'] ?? '')));
            if ($vis !== '' && !isset($name_to_id[$vis])) $name_to_id[$vis] = $h2id;
        }
        foreach ($hosts as $h2id => $h2) {
            $tech = strtolower(trim((string) ($h2['host'] ?? '')));
            if ($tech !== '') $name_to_id[$tech] = $h2id;   // technischer Name gewinnt
        }
        $edges = [];
        $hn = 0;
        foreach ($host_parent as $child_id => $ref) {
            $pid = $name_to_id[strtolower($ref)] ?? null;
            if ($pid === null || (string) $pid === (string) $child_id) continue;
            $edges[] = ['id' => 'h' . $hn++, 'from' => $pid, 'to' => $child_id,
                        '_type' => 'hosts'];
        }
        return $edges;
    }

    /**
     * nt:vpn-Tunnel in logische VPN-Overlay-Kanten aufloesen. Wie parentEdges
     * nach Name (technisch gewinnt, case-insensitiv), aber MEHRWERTIG (ein Host
     * kann mehrere Tunnel haben) und UNGERICHTET: ein Tunnel ist dieselbe
     * Beziehung von beiden Enden, deshalb je Knotenpaar nur EINE Kante — auch
     * wenn beide Enden den Tag tragen. _type/kind 'vpn' + _isVpnEdge markieren
     * sie als logisch (edge-class.js: nie ein Kabel). Peer nicht sichtbar oder
     * Selbstbezug → still verworfen.
     *
     * Inkrement 2 — STATUS: traegt ein Endpunkt einen Status-Item-Key
     * (nt:vpn=<Peer>/<key>), steht sein up/down/unknown in $status_by_host_key
     * [hid][key]. Je Paar werden die Lesungen BEIDER Enden gefaltet: down
     * gewinnt vor up vor unknown (eine halb offene Leitung ist ein Problem, also
     * rot). Ohne Key/ohne Wert bleibt _vpnStatus 'unknown' → die Kante faerbt
     * nicht, sie bleibt lila wie in Inkrement 1 (nie behaupten, was man nicht
     * weiss — dieselbe Linie wie quality.js/Optical).
     *
     * @param array $hosts                hostid => Host
     * @param array $host_vpn             hostid => [['host'=>Peer,'key'=>Item], ...]
     * @param array $status_by_host_key   hostid => [itemKey => 'up'|'down'|'unknown']
     * @return array                      Liste von Kanten-Datensaetzen
     */
    private static function vpnEdges(array $hosts, array $host_vpn, array $status_by_host_key = []): array {
        $name_to_id = [];
        foreach ($hosts as $h2id => $h2) {
            $vis = strtolower(trim((string) ($h2['name'] ?? '')));
            if ($vis !== '' && !isset($name_to_id[$vis])) $name_to_id[$vis] = $h2id;
        }
        foreach ($hosts as $h2id => $h2) {
            $tech = strtolower(trim((string) ($h2['host'] ?? '')));
            if ($tech !== '') $name_to_id[$tech] = $h2id;   // technischer Name gewinnt
        }
        $by_pair = [];   // Paar-Schluessel => Kante (Status aus beiden Richtungen gefaltet)
        $vn      = 0;
        foreach ($host_vpn as $hid => $recs) {
            foreach ((array) $recs as $rec) {
                // Rueckwaertskompatibel: altes Format war ein nackter Peer-String.
                $peer = is_array($rec) ? (string) ($rec['host'] ?? '') : (string) $rec;
                $skey = is_array($rec) ? (string) ($rec['key'] ?? '')  : '';
                if ($peer === '') continue;
                $pid = $name_to_id[strtolower($peer)] ?? null;
                if ($pid === null || (string) $pid === (string) $hid) continue;
                $a  = (string) $hid;
                $b  = (string) $pid;
                $pk = $a < $b ? $a . '|' . $b : $b . '|' . $a;
                if (!isset($by_pair[$pk])) {
                    $by_pair[$pk] = ['id' => 'vpn' . $vn++, 'from' => $a, 'to' => $b,
                                     '_type' => 'vpn', 'kind' => 'vpn', 'src' => ['vpn'],
                                     '_isVpnEdge' => true, 'isLLDP' => false,
                                     '_vpnStatus' => 'unknown', '_vpnReadings' => []];
                }
                // Lesung DIESES Endpunkts (leer, wenn kein Key oder kein Wert).
                $r  = ($skey !== '' && isset($status_by_host_key[$hid][$skey]))
                    ? $status_by_host_key[$hid][$skey] : null;
                $st = $r !== null ? (string) ($r['state'] ?? '') : '';
                $by_pair[$pk]['_vpnStatus'] = VpnStatus::fold($by_pair[$pk]['_vpnStatus'], $st);
                // Beleg fuers Detail-Panel: WELCHES Item die Faerbung treibt, mit
                // letztem Wert + Alter — ehrlich wie die LLDP-Belege. Nur Endpunkte,
                // die einen Key deklarieren; ohne Status-Daten bleibt Wert null.
                if ($skey !== '') {
                    $by_pair[$pk]['_vpnReadings'][] = [
                        'host'  => $a,
                        'key'   => $skey,
                        'state' => $r !== null ? (string) ($r['state'] ?? 'unknown') : 'unknown',
                        'value' => $r !== null ? ($r['value'] ?? null) : null,
                        'clock' => $r !== null ? (int) ($r['clock'] ?? 0) : 0,
                    ];
                }
            }
        }
        return array_values($by_pair);
    }

    /**
     * Status-Item je (Host, Key) auf up/down/unknown abbilden. EIN item.get holt
     * die letzten Werte aller deklarierten Status-Items; je Host bestimmt das
     * Makro {$NT.VPN.UP} (kommagetrennt, Default "1") die Up-Menge. Die Abbildung
     * selbst liegt in der testbaren Topology\VpnStatus (numerisch-tolerant).
     *
     * Das Makro wird EFFEKTIV aufgeloest, mit der Praezedenz global < Template
     * < Host. Ohne diesen Merge bliebe ein auf dem Template (der uebliche Weg)
     * oder global gesetztes {$NT.VPN.UP} unsichtbar und ein Nicht-"1"-up (z.B.
     * up=2) faerbte gesunde Tunnel rot. Die Template-Ebene holt dasselbe Muster
     * wie NetworkTopologyFaceplate (selectMacros auf Template.get) und deckt die
     * DIREKT verlinkten Templates ab — ein Makro auf einem Eltern-/verschachtelten
     * Template wird nicht gesehen; selectInheritedMacros gibt es auf host.get
     * hier nicht.
     *
     * @param array $hosts     hostid => Host (mit 'macros' aus selectMacros)
     * @param array $host_vpn  hostid => [['host'=>Peer,'key'=>Item], ...]
     * @return array           hostid => [itemKey => ['state'=>'up'|'down'|'unknown',
     *                          'value'=>string|null, 'clock'=>int]]
     */
    private static function vpnStatusByHostKey(array $hosts, array $host_vpn): array {
        // Alle (Host, Key)-Deklarationen mit nicht-leerem Key sammeln.
        $want_keys = [];                 // itemKey => true (fuer den Filter)
        $host_keys = [];                 // hid => [key, ...]
        foreach ($host_vpn as $hid => $recs) {
            foreach ((array) $recs as $rec) {
                $skey = is_array($rec) ? trim((string) ($rec['key'] ?? '')) : '';
                if ($skey === '') continue;
                $want_keys[$skey] = true;
                $host_keys[(string) $hid][] = $skey;
            }
        }
        if (!$want_keys) return [];

        // EIN item.get ueber alle beteiligten Hosts und Keys (wie OSPF/BGP).
        $items = API::Item()->get([
            'output'    => ['hostid', 'key_', 'lastvalue', 'lastclock'],
            'hostids'   => array_keys($host_keys),
            'filter'    => ['key_' => array_keys($want_keys)],
            'monitored' => true,
        ]);
        $last  = [];   // hid => key => lastvalue (string|null)
        $clock = [];   // hid => key => lastclock (int, 0 = nie)
        if (is_array($items)) {
            foreach ($items as $it) {
                $hid = (string) ($it['hostid'] ?? '');
                $k   = (string) ($it['key_'] ?? '');
                if ($hid === '' || $k === '') continue;
                // lastclock 0 = nie Daten erhalten → als unbekannt behandeln.
                $lc  = (int) ($it['lastclock'] ?? 0);
                $last[$hid][$k]  = $lc > 0 ? (string) ($it['lastvalue'] ?? '') : null;
                $clock[$hid][$k] = $lc;
            }
        }

        // {$NT.VPN.UP} EFFEKTIV je Host, Praezedenz global < Template < Host.
        // (1) global — ein Aufruf.
        $global_up = null;
        $gm = API::UserMacro()->get([
            'globalmacro' => true,
            'output'      => ['macro', 'value'],
            'filter'      => ['macro' => '{$NT.VPN.UP}'],
        ]);
        if (is_array($gm)) {
            foreach ($gm as $m) { $global_up = (string) ($m['value'] ?? ''); }
        }
        // (2) Template-Ebene je Host — ein Aufruf, Zuordnung ueber selectHosts.
        // NUR direkt verlinkte Templates: Template.get(hostids) liefert die am
        // Host haengenden Templates, NICHT deren Eltern-Templates. Ein Makro auf
        // einem verschachtelten Template wird also nicht gesehen (wie im Faceplate
        // — voll aufzuloesen waere unverhaeltnismaessig). Bei mehreren Templates
        // mit demselben Makro ein DETERMINISTISCHER Tie-Break: nach templateid
        // aufsteigend, das erste gewinnt (sonst entschiede die API-Reihenfolge,
        // und gleiche Konfig faerbte auf zwei Servern verschieden).
        $tpl_up = [];   // hid => macro value
        $tpls = API::Template()->get([
            'output'       => ['templateid'],
            'selectMacros' => ['macro', 'value'],
            'selectHosts'  => ['hostid'],
            'hostids'      => array_keys($host_keys),
        ]);
        if (is_array($tpls)) {
            usort($tpls, static fn ($a, $b) =>
                (int) ($a['templateid'] ?? 0) <=> (int) ($b['templateid'] ?? 0));
            foreach ($tpls as $tpl) {
                $v = null;
                foreach ($tpl['macros'] ?? [] as $m) {
                    if (($m['macro'] ?? '') === '{$NT.VPN.UP}') { $v = (string) ($m['value'] ?? ''); }
                }
                if ($v === null) continue;
                foreach ($tpl['hosts'] ?? [] as $th) {
                    $hid = (string) ($th['hostid'] ?? '');
                    if (!isset($tpl_up[$hid])) { $tpl_up[$hid] = $v; }   // erstes (kleinste templateid) gewinnt
                }
            }
        }

        $out = [];
        foreach ($host_keys as $hid => $keys) {
            // (3) Host-eigenes Makro gewinnt ueber Template ueber global.
            $eff = $global_up;
            if (isset($tpl_up[$hid])) { $eff = $tpl_up[$hid]; }
            foreach (($hosts[$hid]['macros'] ?? []) as $m) {
                if (($m['macro'] ?? '') === '{$NT.VPN.UP}') { $eff = (string) ($m['value'] ?? ''); }
            }
            $upset = VpnStatus::upSet($eff ?? '');
            foreach (array_unique($keys) as $k) {
                $out[$hid][$k] = [
                    'state' => VpnStatus::map($last[$hid][$k] ?? null, $upset),
                    'value' => $last[$hid][$k] ?? null,
                    'clock' => $clock[$hid][$k] ?? 0,
                ];
            }
        }
        return $out;
    }

    /**
     * Temperatur-Schwellen {$NT.HW.TEMP.WARN} / {$NT.HW.TEMP.CRIT} (°C) EFFEKTIV
     * je Host aufloesen (Praezedenz global < Template < Host, wie bei
     * {@see vpnStatusByHostKey}) und damit die von MetricExtractor nur nach
     * operStatus benotete Hardware-Struktur temperaturbenoten. Ohne hw-Daten ein
     * No-op; fehlt ein Makro, gilt der Default aus HwSensorParser (60/75 °C).
     *
     * @param array $metrics  wird in-place ergaenzt ($metrics['hw'][hid] neu benotet)
     * @param array $hosts    hostid => Host (mit 'macros' aus selectMacros)
     */
    private static function applyHwTempThresholds(array &$metrics, array $hosts): void {
        if (empty($metrics['hw']) || !is_array($metrics['hw'])) {
            return;
        }
        $hids = array_keys($metrics['hw']);

        // (1) global — ein Aufruf fuer beide Makros.
        $g_warn = null; $g_crit = null;
        $gm = API::UserMacro()->get([
            'globalmacro' => true,
            'output'      => ['macro', 'value'],
            'filter'      => ['macro' => ['{$NT.HW.TEMP.WARN}', '{$NT.HW.TEMP.CRIT}']],
        ]);
        if (is_array($gm)) {
            foreach ($gm as $m) {
                if (($m['macro'] ?? '') === '{$NT.HW.TEMP.WARN}') { $g_warn = (string) ($m['value'] ?? ''); }
                if (($m['macro'] ?? '') === '{$NT.HW.TEMP.CRIT}') { $g_crit = (string) ($m['value'] ?? ''); }
            }
        }

        // (2) Template-Ebene je Host — ein Aufruf, direkt verlinkte Templates,
        // deterministischer Tie-Break nach templateid (wie bei VPN).
        $t_warn = []; $t_crit = [];
        $tpls = API::Template()->get([
            'output'       => ['templateid'],
            'selectMacros' => ['macro', 'value'],
            'selectHosts'  => ['hostid'],
            'hostids'      => $hids,
        ]);
        if (is_array($tpls)) {
            usort($tpls, static fn ($a, $b) =>
                (int) ($a['templateid'] ?? 0) <=> (int) ($b['templateid'] ?? 0));
            foreach ($tpls as $tpl) {
                $w = null; $c = null;
                foreach ($tpl['macros'] ?? [] as $m) {
                    if (($m['macro'] ?? '') === '{$NT.HW.TEMP.WARN}') { $w = (string) ($m['value'] ?? ''); }
                    if (($m['macro'] ?? '') === '{$NT.HW.TEMP.CRIT}') { $c = (string) ($m['value'] ?? ''); }
                }
                foreach ($tpl['hosts'] ?? [] as $th) {
                    $hid = (string) ($th['hostid'] ?? '');
                    if ($w !== null && !isset($t_warn[$hid])) { $t_warn[$hid] = $w; }
                    if ($c !== null && !isset($t_crit[$hid])) { $t_crit[$hid] = $c; }
                }
            }
        }

        // Numerischer Wert aus einem Makro-String oder null (leer/keine Zahl).
        $num = static function (?string $v): ?float {
            if ($v === null) return null;
            $v = trim($v);
            return ($v !== '' && is_numeric($v)) ? (float) $v : null;
        };

        foreach ($hids as $hid) {
            $hid = (string) $hid;
            // (3) Host gewinnt ueber Template ueber global; Default aus dem Parser.
            $warn = $num($g_warn); $crit = $num($g_crit);
            if (isset($t_warn[$hid])) { $warn = $num($t_warn[$hid]); }
            if (isset($t_crit[$hid])) { $crit = $num($t_crit[$hid]); }
            foreach (($hosts[$hid]['macros'] ?? []) as $m) {
                if (($m['macro'] ?? '') === '{$NT.HW.TEMP.WARN}') { $warn = $num((string) ($m['value'] ?? '')); }
                if (($m['macro'] ?? '') === '{$NT.HW.TEMP.CRIT}') { $crit = $num((string) ($m['value'] ?? '')); }
            }
            if ($warn === null) { $warn = HwSensorParser::TEMP_WARN_DEFAULT; }
            if ($crit === null) { $crit = HwSensorParser::TEMP_CRIT_DEFAULT; }
            $metrics['hw'][$hid] = HwSensorParser::gradeTemperature($metrics['hw'][$hid], $warn, $crit);
        }
    }

}
