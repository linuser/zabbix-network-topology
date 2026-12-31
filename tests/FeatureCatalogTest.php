<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\FeatureCatalog (Setup-Assistent).
 *
 * Zwei Dinge muessen stimmen, sonst verlinkt der Assistent das Falsche:
 *   - templateFor() ist eine WHITELIST: ein unbekannter (client-gelieferter)
 *     Schluessel ergibt null, nie einen Templatenamen.
 *   - armed() stuft den Scharf-Zustand allein an den verlinkten Templatenamen
 *     ab — kein Template verlinkt heisst jedes Feature unscharf.
 *
 * Laeuft ohne DB/Session/HTTP/Zabbix — nur PHP.
 *
 * Aufruf:  php tests/FeatureCatalogTest.php
 */

spl_autoload_register(static function (string $class): void {
    $prefix = 'Modules\\NetworkTopology\\';
    if (strncmp($class, $prefix, strlen($prefix)) !== 0) {
        return;
    }
    $parts = explode('\\', substr($class, strlen($prefix)));
    $file  = array_pop($parts);
    $dir   = implode('/', array_map('strtolower', $parts));
    $path  = dirname(__DIR__) . '/' . $dir . '/' . $file . '.php';
    if (is_file($path)) {
        require $path;
    }
});

use Modules\NetworkTopology\Topology\FeatureCatalog;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-58s got=%-30s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what,
        var_export($got, true), var_export($want, true));
}

// ── 1. Whitelist: templateFor ─────────────────────────────────────────────
echo "\ntemplateFor() ist eine Whitelist\n";
check('fdb -> NT FDB by SNMP',
    FeatureCatalog::templateFor('fdb'), 'NT FDB by SNMP');
check('optical -> NT Optical by SNMP',
    FeatureCatalog::templateFor('optical'), 'NT Optical by SNMP');
check('lldp_local -> NT LLDP Local Ports by SNMP',
    FeatureCatalog::templateFor('lldp_local'), 'NT LLDP Local Ports by SNMP');
check('unbekannter Schluessel -> null',
    FeatureCatalog::templateFor('rm -rf'), null);
check('leerer Schluessel -> null',
    FeatureCatalog::templateFor(''), null);
// Ein sender-abhaengiges Template ist bewusst NICHT im Katalog (es waere ohne
// Host-seitigen Cron "scharf" ohne Daten) — der Schluessel darf nichts liefern.
check('presence NICHT im Katalog (sender-abhaengig) -> null',
    FeatureCatalog::templateFor('presence'), null);
check('blind NICHT im Katalog -> null',
    FeatureCatalog::templateFor('blind'), null);

// ── 2. Katalog-Form ───────────────────────────────────────────────────────
echo "\nall() / templateNames()\n";
$all = FeatureCatalog::all();
check('all() liefert 10 Features', count($all), 10);
check('erstes Feature ist lldp (Topologie-Quelle zuerst)',
    $all[0]['key'], 'lldp');
check('jeder Eintrag hat key+template',
    array_keys($all[0]), ['key', 'template']);
// templateFor und all() muessen auf DASSELBE zeigen (eine Quelle).
$consistent = true;
foreach ($all as $f) {
    if (FeatureCatalog::templateFor($f['key']) !== $f['template']) {
        $consistent = false;
    }
}
check('all() und templateFor() konsistent', $consistent, true);
check('templateNames() = 10 eindeutige Namen',
    count(array_unique(FeatureCatalog::templateNames())), 10);

// ── 3. armed(): Scharf-Zustand aus verlinkten Templatenamen ───────────────
echo "\narmed()\n";
check('kein Template verlinkt -> alles unscharf',
    FeatureCatalog::armed([]),
    ['lldp' => false, 'lldp_local' => false, 'fdb' => false, 'ospf' => false,
     'bgp' => false, 'vlan' => false, 'stp' => false, 'stack' => false,
     'poe' => false, 'optical' => false]);

$one = FeatureCatalog::armed(['NT FDB by SNMP']);
check('nur FDB verlinkt -> fdb scharf', $one['fdb'], true);
check('nur FDB verlinkt -> optical bleibt unscharf', $one['optical'], false);

$many = FeatureCatalog::armed(['NT FDB by SNMP', 'NT Optical by SNMP', 'Some Vendor Template']);
check('FDB+Optical verlinkt (plus Fremdtemplate) -> fdb scharf', $many['fdb'], true);
check('FDB+Optical verlinkt -> optical scharf', $many['optical'], true);
check('FDB+Optical verlinkt -> vlan unscharf', $many['vlan'], false);
// Ein fremdes Template (kein NT-Feature) aendert nichts.
check('Fremdtemplate zaehlt fuer kein Feature',
    FeatureCatalog::armed(['Linux by Zabbix agent']),
    FeatureCatalog::armed([]));

echo "\n" . ($failures === 0
    ? "FeatureCatalog: alle Faelle gruen.\n"
    : "FeatureCatalog: {$failures} FEHLER.\n");
exit($failures === 0 ? 0 : 1);
