#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
//
// check-templates — prueft, ob die mitgelieferten Zabbix-Templates die
// Gruppen-UUID tragen, ohne die Zabbix 7.0 den Import abweist.
//
// Anlass: zwei der drei Templates hatten in template_groups keinen uuid-Eintrag.
// Zabbix lehnte sie ab mit
//
//   Invalid tag "/zabbix_export/template_groups/template_group(1)":
//   the tag "uuid" is missing.
//
// waehrend INSTALL.md beide als Schritt 4 zum Import empfiehlt. Aufgefallen ist
// das erst, als jemand den dokumentierten Weg gegangen ist — in die Dateien hat
// nie eine Pruefung gesehen.
//
// BEWUSST ENG
// -----------
// Dieses Skript validiert NICHT das Schema. Ein erster Versuch tat das
// zeilenweise und produzierte 21 Falschtreffer: ohne echten Parser sind Makros,
// Widget-Felder und Beschreibungszeilen nicht von Listeneintraegen zu
// unterscheiden. Eine YAML-Bibliothek nur fuer ein Gate waere ein schlechter
// Tausch — der Build haengt an esbuild und sonst nichts.
//
// Geprueft wird deshalb genau die eine Stelle, die gebrochen ist: die
// Gruppenliste direkt unter zabbix_export. Sie steht immer am Dateianfang, auf
// fester Einrueckung, und ist ohne Parser eindeutig zu erkennen. Ein Gate, das
// eine echte Fehlerklasse zuverlaessig faengt, ist mehr wert als eines, das
// alles halb prueft.
//
// Sechs Regeln, jede aus einem Fehler entstanden, der real passiert ist:
//   1. Jeder Gruppeneintrag braucht ein uuid.
//   2. Derselbe Gruppenname braucht ueberall dasselbe uuid.
//   3. Dasselbe uuid darf nur an EINEM Gruppennamen haengen.
//   4. JEDES uuid in der Datei muss ein echtes UUIDv4 sein.
//   5. Jeder `type:`-Wert muss eine echte Zabbix-Export-Konstante sein
//      (Anlass TRAPPER-statt-TRAP in 5.5.42; die Regel steht weiter unten).
//   6. Jeder `priority:`-Wert muss eine echte Trigger-Severity sein
//      (Anlass INFORMATION-statt-INFO, f0f4379; die Regel steht weiter unten).
//
// Regel 4 ist die, die am laengsten unentdeckt blieb, und sie betrifft nicht
// nur Gruppen. In den zwei kaputten Templates waren fuenf uuids von Hand
// getippt — durchlaufende Muster wie 8a2b3c4d5e6f47081920a1b2c3d4e5f6, die wie
// ein uuid aussehen. Zabbix prueft aber Version und Variante:
//
//   Invalid parameter "/2/uuid": UUIDv4 is expected.
//
// 32 Hex-Zeichen reichen also nicht. Das 13. Zeichen muss '4' sein (Version),
// das 17. eines von 8/9/a/b (Variante). Erzeugen mit
//   python3 -c "import uuid; print(uuid.uuid4().hex)"
// und nicht selbst ausdenken.
//
// Regel 3 kam als letzte dazu und faengt den teuersten Fehler. Beim Reparieren
// von Regel 1 wurde die uuid aus dem einen funktionierenden Template kopiert —
// in der Annahme, das sei die eingebaute uuid der Gruppe "Templates". Sie
// gehoert aber zu "Templates/Network devices". Damit trugen zwei verschiedene
// Gruppennamen dieselbe uuid, und Zabbix wies genau die zwei reparierten
// Dateien wieder ab. Regel 2 allein sah das nicht: sie prueft nur Name -> uuid.
//
// Die echten Werte stehen in der Datenbank, Tabelle hstgrp:
//   Templates                  79f31eeab03146229b1e019097fad672
//   Templates/Network devices  7df96b18c230490a9a0a9e2307226338
// Sie sind bei jeder Zabbix-Installation gleich — das ist der Sinn der uuid.
// Wer eine neue Gruppe braucht, holt ihr uuid dort und wuerfelt es nicht.
//
// Aufruf: node tools/check-templates.mjs

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

let failures = 0;
let checked  = 0;

// Gruppenname -> { uuid, file } des ersten Vorkommens
const groupUuids = new Map();

// und die Gegenrichtung: uuid -> { name, file }
const uuidGroups = new Map();

/**
 * Sucht "  template_groups:" bzw. "  host_groups:" (zwei Leerzeichen, direkt
 * unter zabbix_export) und prueft jeden Eintrag der Liste auf ein uuid.
 *
 * Die Liste endet bei der naechsten Zeile mit hoechstens derselben
 * Einrueckung, die kein Listeneintrag ist.
 */
function checkGroups(file, text) {
    const lines = text.split('\n');
    const problems = [];
    let found = false;

    for (let i = 0; i < lines.length; i++) {
        if (!/^ {2}(template_groups|host_groups):\s*$/.test(lines[i])) continue;
        found = true;

        let n = 0;
        for (let j = i + 1; j < lines.length; j++) {
            const line = lines[j];
            if (!line.trim()) continue;

            // Ende der Liste: irgendetwas auf Ebene 2 oder flacher
            if (!/^ {4}/.test(line)) break;

            // Ein Eintrag beginnt mit "    - "
            if (!/^ {4}- /.test(line)) continue;

            // Block des Eintrags einsammeln: die Startzeile plus alle Zeilen
            // mit sechs Leerzeichen Einrueckung, bis der naechste Eintrag kommt.
            let block = line;
            for (let k = j + 1; k < lines.length; k++) {
                if (/^ {6}\S/.test(lines[k])) { block += '\n' + lines[k]; continue; }
                break;
            }

            const name = (block.match(/name:\s*'?([^'\n]+)'?/) || [, '?'])[1].trim();
            const uuid = (block.match(/\buuid:\s*([0-9a-f]{32})\b/) || [, null])[1];

            if (uuid === null) {
                problems.push(`uuid fehlt: ${name} (Zeile ${j + 1})`);
            }
            else {
                const prev = groupUuids.get(name);
                if (!prev) {
                    groupUuids.set(name, { uuid, file });
                }
                else if (prev.uuid !== uuid) {
                    problems.push(
                        `uuid weicht ab: ${name} (Zeile ${j + 1}) hat ${uuid}, `
                        + `${prev.file} hat ${prev.uuid}`
                    );
                }

                const owner = uuidGroups.get(uuid);
                if (!owner) {
                    uuidGroups.set(uuid, { name, file });
                }
                else if (owner.name !== name) {
                    problems.push(
                        `uuid doppelt vergeben: ${uuid} (Zeile ${j + 1}) steht hier `
                        + `an "${name}", in ${owner.file} an "${owner.name}"`
                    );
                }
            }
            n++;
        }

        if (n === 0) {
            problems.push('Gruppenliste ist leer');
        }
    }

    if (!found) {
        // Dashboards und andere Exporte haben keine Gruppenliste — kein Fehler.
        return null;
    }

    checked++;

    if (problems.length) {
        console.log(`  [FAIL] ${file}`);
        for (const p of problems) console.log(`         ${p}`);
        failures += problems.length;
    }
    else {
        console.log(`  [PASS] ${file}`);
    }
    return problems.length === 0;
}

/**
 * Regel 4 — gilt fuer JEDES uuid der Datei, nicht nur fuer Gruppen. Dafuer
 * braucht es keinen Parser: uuid-Zeilen sind eindeutig, egal wie tief sie
 * liegen. Die Zeilennummer macht den Fund auffindbar, der Name daneben
 * benennt das Objekt.
 */
function checkUuidFormat(file, text) {
    const lines = text.split('\n');
    const problems = [];

    for (let i = 0; i < lines.length; i++) {
        // Kommentare raus, BEVOR nach uuid gesucht wird. Sonst schlaegt eine
        // Zeile wie "# Kein uuid: der Validator weist es ab" als angeblich
        // ungueltige uuid an — genau das passierte beim Dokumentieren der
        // Dashboard-Datei. Ein Gate, das an Prosa scheitert, gewoehnt einem
        // das Hinsehen ab.
        const code = lines[i].replace(/#.*$/, '');
        const m = code.match(/\buuid:\s*(\S+)/);
        if (!m) continue;

        const u = m[1];
        let why = null;

        if (!/^[0-9a-f]{32}$/.test(u)) {
            why = 'kein 32-stelliger Hex-String';
        }
        else if (u[12] !== '4') {
            why = `Version-Nibble ist '${u[12]}', erwartet '4'`;
        }
        else if (!'89ab'.includes(u[16])) {
            why = `Varianten-Nibble ist '${u[16]}', erwartet 8/9/a/b`;
        }

        if (why) {
            // Der Name steht meist in der Folgezeile desselben Blocks.
            const ctx = (lines.slice(i, i + 3).join(' ')
                .match(/(?:name|template|key):\s*'?([^'\n]{1,60})/) || [, ''])[1].trim();
            problems.push(
                `kein UUIDv4: ${u} (Zeile ${i + 1}${ctx ? ', ' + ctx : ''}) — ${why}`
            );
        }
    }

    if (problems.length) {
        console.log(`  [FAIL] ${file}`);
        for (const p of problems) console.log(`         ${p}`);
        failures += problems.length;
    }
    return problems.length === 0;
}

// ── Regel 5 — das `type`-Feld gegen die Zabbix-Export-Enums ──────────────
//
// Anlass: 5.5.42 gab dem neuen Trapper-Item nt.mac.flap den Typ TRAPPER statt
// TRAP. Zabbix lehnt den Import ab —
//
//   Invalid tag "/zabbix_export/.../item(…)/type": unexpected constant "TRAPPER".
//
// — aber kein Gate sah es: check-templates prueft(e) nur UUIDs, und TRAPPER ist
// syntaktisch sauberes YAML. Es fiel erst beim Anwender auf, 5.5.43 reparierte
// es. Seither prueft das Gate auch diese eine Stelle.
//
// BEWUSST ENG, wie der Rest der Datei (kein Schema-Parser). Zwei Beobachtungen
// machen es ohne Parser zuverlaessig:
//   - Ein Preprocessing-Schritt ist ein Listeneintrag ("- type: X"), ein
//     Item-/LLD-/Prototyp-Typ ein bares Feld ("type: X"). Die beiden Enums sind
//     disjunkt; die Form trennt sie, ohne die Kontexte verwechseln zu koennen.
//   - TRAPPER steht in KEINER der Enums — die Trennung faengt den Anlass also
//     doppelt sicher.
// Das bare `type:` wird gegen eine UNION geprueft (Item- + Makro- + Graph-
// Typen), weil ein Template neben Items auch Makros und Graphen tragen darf, die
// alle ein bares `type:` fuehren. Das haelt die Pruefung falsch-treffer-frei und
// faengt trotzdem jeden erfundenen Konstanten-Namen. Gegen alle mitgelieferten
// Templates gegengeprueft, bevor das Gate scharf wurde; ein Selbsttest unten
// stellt sicher, dass es nicht still alles durchwinkt.

// Item-Typen (CXmlConstantName) + Makro-Typen + Graph-/Graph-Item-Typen: alles,
// was in einem Template-Export legitim hinter einem BAREN `type:` stehen darf.
const BARE_TYPES = new Set([
    // item / LLD rule / item prototype
    'ZABBIX_PASSIVE', 'ZABBIX_ACTIVE', 'TRAP', 'SIMPLE', 'INTERNAL', 'SNMP_TRAP',
    'EXTERNAL', 'DB_MONITOR', 'IPMI', 'SSH', 'TELNET', 'CALCULATED', 'JMX',
    'DEPENDENT', 'HTTP_AGENT', 'SNMP_AGENT', 'SCRIPT', 'BROWSER',
    // macro (unter macros:)
    'TEXT', 'SECRET_TEXT', 'VAULT',
    // graph / graph item
    'NORMAL', 'STACKED', 'PIE', 'EXPLODED', 'SINGLE', 'GRAPH_SUM',
]);

// Preprocessing-Schritt-Typen (Listenform "- type:"), Zabbix 7.0+.
const PREPROC_TYPES = new Set([
    'MULTIPLIER', 'RTRIM', 'LTRIM', 'TRIM', 'REGEX', 'BOOL_TO_DECIMAL',
    'OCTAL_TO_DECIMAL', 'HEX_TO_DECIMAL', 'SIMPLE_CHANGE', 'CHANGE_PER_SECOND',
    'XMLPATH', 'JSONPATH', 'IN_RANGE', 'MATCHES_REGEX', 'NOT_MATCHES_REGEX',
    'CHECK_JSON_ERROR', 'CHECK_XML_ERROR', 'CHECK_REGEX_ERROR',
    'DISCARD_UNCHANGED', 'DISCARD_UNCHANGED_HEARTBEAT', 'JAVASCRIPT',
    'PROMETHEUS_PATTERN', 'PROMETHEUS_TO_JSON', 'CSV_TO_JSON', 'STR_REPLACE',
    'VALIDATE_NOT_SUPPORTED', 'XML_TO_JSON', 'SNMP_WALK_VALUE',
    'SNMP_WALK_TO_JSON', 'SNMP_GET_VALUE',
]);

// ── Regel 6 — das `priority`-Feld gegen die Trigger-Severity-Enum ────────
//
// Anlass: der nt.presence.ip_changed-Trigger trug `priority: INFORMATION`. Die
// gueltige Zabbix-Export-Konstante heisst INFO —
//
//   Invalid tag "/zabbix_export/.../trigger(…)/priority":
//   unexpected constant "INFORMATION".
//
// — aber kein Gate sah es: INFORMATION ist sauberes YAML und check-templates
// pruefte Severities nicht. Eine Instanz war vor dem Tippfehler importiert
// (Trigger dort INFO), nur ein Frisch-Import fiel darauf herein. f0f4379
// reparierte den Wert, dieses Gate faengt die Klasse.
//
// BEWUSST ENG wie Regel 5: `priority:` steht in einem Template nur am Trigger
// und immer als bares GROSS-Feld mit einer der sechs Konstanten. Kein anderer
// Kontext fuehrt ein bares `priority:` mit diesen Werten, also trennt die Form
// sauber, ohne Parser.
const TRIGGER_PRIORITIES = new Set([
    'NOT_CLASSIFIED', 'INFO', 'WARNING', 'AVERAGE', 'HIGH', 'DISASTER',
]);

/**
 * Prueft jeden baren `priority:`-Wert (Trigger-Severity) gegen die Enum.
 * Nur fuer templates/ — Dashboards fuehren kein Trigger-priority.
 */
function checkPriorities(file, text) {
    const lines = text.split('\n');
    const problems = [];

    for (let i = 0; i < lines.length; i++) {
        const code = lines[i].replace(/#.*$/, '');
        const m = /^\s*priority:\s*([A-Z0-9_]+)\s*$/.exec(code);
        if (m && !TRIGGER_PRIORITIES.has(m[1])) {
            problems.push(
                `unbekannte Trigger-Severity: ${m[1]} (Zeile ${i + 1}) — `
                + `erlaubt: ${[...TRIGGER_PRIORITIES].join('/')}; Zabbix weist den Import ab`
            );
        }
    }

    if (problems.length) {
        console.log(`  [FAIL] ${file}`);
        for (const p of problems) console.log(`         ${p}`);
        failures += problems.length;
    }
    return problems.length === 0;
}

/**
 * Prueft jeden `type:`-Wert einer Template-Datei gegen die passende Enum.
 * Nur fuer templates/ gedacht — Dashboard-Widgets fuehren eigene (klein
 * geschriebene) type-Werte, die hier nichts zu suchen haben.
 */
function checkTypes(file, text) {
    const lines = text.split('\n');
    const problems = [];

    for (let i = 0; i < lines.length; i++) {
        const code = lines[i].replace(/#.*$/, '');

        // Preprocessing-Schritt: Listenform.
        let m = /^\s*- type:\s*([A-Z0-9_]+)\s*$/.exec(code);
        if (m) {
            if (!PREPROC_TYPES.has(m[1])) {
                problems.push(`unbekannter Preprocessing-Typ: ${m[1]} (Zeile ${i + 1})`);
            }
            continue;
        }

        // Item / LLD / Prototyp / Makro / Graph: bares Feld. Nur GROSS_BUCHSTABEN-
        // Konstanten; andere type-Felder (etwa klein geschriebene) ignoriert das
        // Muster bewusst.
        m = /^\s*type:\s*([A-Z0-9_]+)\s*$/.exec(code);
        if (m && !BARE_TYPES.has(m[1])) {
            problems.push(
                `unbekannter Item-Typ: ${m[1]} (Zeile ${i + 1}) — Zabbix weist den Import ab`
            );
        }
    }

    if (problems.length) {
        console.log(`  [FAIL] ${file}`);
        for (const p of problems) console.log(`         ${p}`);
        failures += problems.length;
    }
    return problems.length === 0;
}

// Selbsttest: das Gate muss einen erfundenen Item-Typ UND einen erfundenen
// Preprocessing-Typ melden. Ein Gate, das nach einem Umbau still alles durch-
// laesst, ist schlimmer als keines — darum hier bewiesen, bevor die echten
// Dateien laufen. Schlaegt der Selbsttest an, ist das Muster oder die Enum
// kaputt, nicht das Template.
(function selfTest() {
    const before = failures;
    const bad = 'items:\n  - key: x\n    type: TRAPPER\n'
        + '    preprocessing:\n      - type: BOGUS_STEP\n';
    const quiet = [];
    const realLog = console.log;
    console.log = (s) => quiet.push(s);
    const ok = checkTypes('<selbsttest>', bad);
    console.log = realLog;
    const caught = failures - before;
    failures = before;   // der Selbsttest zaehlt nicht als echter Fund
    if (ok || caught !== 2) {
        console.log(`  [FAIL] Selbsttest: erwartete 2 Funde (TRAPPER, BOGUS_STEP), bekam ${caught}`);
        failures++;
    }

    // Regel 6: ein erfundener Severity-Name MUSS gemeldet werden, der echte
    // Anlass (INFORMATION statt INFO) als Fall.
    const before2 = failures;
    const badPrio = 'triggers:\n  - expression: x\n    priority: INFORMATION\n';
    console.log = (s) => quiet.push(s);
    const okP = checkPriorities('<selbsttest>', badPrio);
    console.log = realLog;
    const caughtP = failures - before2;
    failures = before2;
    if (okP || caughtP !== 1) {
        console.log(`  [FAIL] Selbsttest: erwartete 1 Fund (INFORMATION), bekam ${caughtP}`);
        failures++;
    }
})();

let seen = 0;
for (const dir of ['templates', 'dashboards']) {
    let entries;
    try {
        entries = readdirSync(dir);
    }
    catch (e) {
        continue;
    }
    // Sortiert, damit bei abweichenden uuids immer dieselbe Datei als
    // Referenz genannt wird und die Meldung nicht mit der Dateisystem-
    // Reihenfolge wechselt.
    for (const f of entries.filter((x) => /\.ya?ml$/.test(x)).sort()) {
        const path = join(dir, f);
        const text = readFileSync(path, 'utf8');

        // Regel 4 laeuft ueber jede Datei, auch ueber die ohne Gruppenliste —
        // ein Dashboard-Export traegt ebenfalls uuids.
        const fmt_ok = checkUuidFormat(path, text);

        // Regel 5 (type-Enums) nur fuer Templates — Dashboards fuehren eigene
        // type-Werte (Widgets), die nicht gegen die Item-Enum gehoeren.
        if (dir === 'templates') { checkTypes(path, text); checkPriorities(path, text); }

        const r = checkGroups(path, text);
        if (r === null && fmt_ok) {
            console.log(`  [ ok ] ${path} (keine Gruppenliste)`);
        }
        seen++;
    }
}

// Findet das Skript gar nichts, ist das ein Fehler und kein Durchlauf — sonst
// bestuende das Gate stillschweigend weiter, nachdem jemand die Dateien
// verschoben hat.
if (seen === 0) {
    console.log('  [FAIL] keine Template-Dateien gefunden — Pfade geaendert?');
    failures++;
}

console.log('');
if (failures) {
    console.log(`check-templates: ${failures} Problem(e) — das weist Zabbix beim Import ab.`);
    process.exit(1);
}
console.log(`check-templates: ${checked} Datei(en) mit Gruppenliste geprueft, alle importierbar.`);
