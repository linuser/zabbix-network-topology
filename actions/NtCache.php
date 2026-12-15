<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Actions;

/**
 * NtCache
 *
 * Zentrale APCu-Schicht fuer die Read-Actions (Review #11). Vorher baute jede
 * Action ihren Key selbst ('nt_fc_'.$uid.'_'.md5(...)) mit eigener TTL —
 * divergierend und vor allem OHNE Schema-Version: nach einem Modul-Update
 * konnten strukturell veraltete Eintraege weiterbedient werden, bis ihre TTL
 * ablief.
 *
 * Der Key enthaelt jetzt immer:
 *   - SCHEMA        → ein Bump invalidiert schlagartig ALLE Eintraege
 *   - Namespace     → die Action
 *   - User-ID       → Permissions sind userabhaengig; NIE user-uebergreifend
 *                     cachen, sonst leakt ein Ergebnis ueber Rechtegrenzen
 *   - normalisierte Bestandteile (sortierte IDs, Zeitraum, …) — die Reihenfolge
 *     der IDs darf den Key nicht veraendern, sonst cacht man dieselbe Anfrage
 *     mehrfach
 *
 * Beispiel:  nt:v1:capacity:42:7,12,15:30
 *
 * Ohne APCu (oder ohne eingeloggten User) ist alles ein No-Op: get() liefert
 * null, set() verwirft. Die Actions rechnen dann jedes Mal frisch und
 * funktionieren normal weiter (fail-open).
 *
 * Permissions-Hinweis (ehrlich): ein gecachter Wert wurde mit den Rechten von
 * damals berechnet und liegt user-gebunden. VERLIERT ein User Rechte, sieht er
 * sein EIGENES Ergebnis noch bis zum TTL-Ablauf — die TTLs sind deshalb kurz
 * (Sekunden bis Minuten); einzige Ausnahme ist die topo_baseline in
 * NetworkTopologyData (7 Tage, siehe dort). Cross-User kann nichts lecken, weil
 * die uid Teil des Keys ist. Ein AKTIVES Invalidieren bei Rechteaenderungen
 * gibt es bewusst nicht: Zabbix reicht Modulen keinen solchen Hook, ein
 * entsprechendes deleteByUser() waere nie aufgerufen worden (toter Code) und
 * haette einen Schutz nur vorgetaeuscht.
 */
final class NtCache {

    /**
     * Cache-Schema-Version. BUMPEN, sobald sich die Struktur eines gecachten
     * Payloads aendert — sonst bedient ein frisch deploytes Modul noch alte
     * Eintraege aus dem laufenden APCu.
     *
     * v1 -> v2 (Review 5.6.40, P1-a): die topo_baseline enthielt bis hierher
     * FDB-abgeleitete Kanten. Nach dem Fix snapshotet respondData nur noch
     * physische Kanten; eine alte Baseline MIT FDB wuerde beim ersten Vergleich
     * jede FDB-Kante als "entfernt" melden (steht in der Baseline, fehlt im
     * neuen Stand). Der Bump verwirft alle Alt-Eintraege, inkl. Baseline, und
     * der erste Abruf nach dem Deploy startet sauber neu.
     */
    private const SCHEMA = 'v2';

    /** Laenge, ab der die Key-Bestandteile gehasht werden (APCu-Keys kurz halten). */
    private const MAX_TAIL = 120;

    /**
     * Baut den Key. Arrays werden sortiert + kommasepariert, damit
     * [7,12] und [12,7] denselben Key ergeben.
     */
    private static function key(string $namespace, int $userid, array $parts): string {
        $flat = [];
        foreach ($parts as $p) {
            if (is_array($p)) {
                $p = array_map('strval', $p);
                sort($p);
                $p = implode(',', $p);
            }
            $flat[] = (string) $p;
        }
        $tail = implode(':', $flat);
        if (strlen($tail) > self::MAX_TAIL) {
            $tail = 'h' . md5($tail);   // z.B. 500 itemids
        }

        return 'nt:' . self::SCHEMA . ':' . self::permSig() . ':'
             . $namespace . ':' . $userid . ':' . $tail;
    }

    /**
     * Grober Berechtigungs-Fingerabdruck im Key: Rolle + Benutzertyp.
     *
     * WARUM NUR GROB. Ein PRAEZISER Abdruck muesste die effektiven
     * Hostgruppen-Rechte des Benutzers kennen — und genau die zu ermitteln ist
     * der teure, berechtigungsgefilterte Fetch, den dieser Cache einspart. Ein
     * Rollen- oder Typwechsel aendert den Abdruck und invalidiert sofort; ein
     * Entzug von Hostgruppen-Rechten INNERHALB derselben Rolle wirkt dagegen
     * erst nach TTL-Ablauf (Daten: 60 s). Das ist ein bewusst begrenztes
     * Zeitfenster fuer DENSELBEN Benutzer — kein Cross-User-Leak, denn die
     * userid steht ohnehin im Key (Security-Review F09). Ein SCHEMA-Bump oder
     * Neustart raeumt alles schlagartig.
     */
    private static function permSig(): string {
        return 'r' . (int) (\CWebUser::$data['roleid'] ?? 0)
             . 't' . (int) (\CWebUser::$data['type'] ?? 0);
    }

    /** Aktuelle User-ID; 0 = kein eingeloggter User → nicht cachen. */
    private static function uid(): int {
        return (int) (\CWebUser::$data['userid'] ?? 0);
    }

    /**
     * Cache-Wert oder null (Miss / kein APCu / kein User).
     */
    public static function get(string $namespace, array $parts) {
        $uid = self::uid();
        if ($uid <= 0 || !function_exists('apcu_fetch')) {
            return null;
        }
        $ok  = false;
        $val = apcu_fetch(self::key($namespace, $uid, $parts), $ok);

        return $ok ? $val : null;
    }

    /**
     * Wert ablegen. No-Op ohne APCu/User.
     */
    public static function set(string $namespace, array $parts, $value, int $ttl): void {
        $uid = self::uid();
        if ($uid <= 0 || !function_exists('apcu_store')) {
            return;
        }
        apcu_store(self::key($namespace, $uid, $parts), $value, $ttl);
    }

    /**
     * Single-Flight-Sperre (#35). Atomar: liefert true, wenn der Aufrufer die
     * Sperre bekommt (und damit als Einziger neu bauen soll), false, wenn sie
     * schon jemand haelt. `apcu_add` schreibt nur, wenn der Schluessel NICHT
     * existiert — das ist die ganze Atomizitaet, kein eigenes Locking noetig.
     *
     * FAIL-OPEN wie der ganze Cache: ohne APCu/User gibt es kein Single-Flight,
     * dann baut jeder Request selbst — exakt das bisherige Verhalten. Deshalb
     * `true` (= "du haelst die Sperre, bau"), nicht `false`.
     *
     * Die TTL ist eine SELBSTHEILUNG, kein Korrektheitsmittel: stuerzt der
     * Builder ab oder kehrt er auf einem frueh-return zurueck, ohne freizugeben,
     * laeuft die Sperre nach $ttl von selbst ab. Sie gehoert deshalb in die
     * Groessenordnung der Gateway-Frist, nicht laenger.
     */
    public static function lock(string $namespace, array $parts, int $ttl): bool {
        $uid = self::uid();
        if ($uid <= 0 || !function_exists('apcu_add')) {
            return true;
        }
        return apcu_add(self::key($namespace, $uid, $parts), 1, $ttl);
    }

    /**
     * Single-Flight-Sperre freigeben. No-Op ohne APCu/User. Nur der Halter ruft
     * das — ein fremdes Delete wuerde die Sperre eines anderen Builders loeschen.
     */
    public static function unlock(string $namespace, array $parts): void {
        $uid = self::uid();
        if ($uid <= 0 || !function_exists('apcu_delete')) {
            return;
        }
        apcu_delete(self::key($namespace, $uid, $parts));
    }
}
