<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

/**
 * Unit-Test fuer Topology\HostTagParser.
 *
 * Der Tag-Parser verarbeitet, was ein Admin FREI EINTIPPT (nt:link=Label|URL).
 * Die Validierung darin ist damit sicherheitsrelevant: nur http/https, Laengen-
 * Caps, Icon-Whitelist. Faellt eine dieser Regeln bei einem Umbau still weg,
 * ist das ein echter Vektor (javascript:-URL im Kontextmenue) — und genau so
 * etwas sieht man einem Diff nicht an. Deshalb steht es hier als Test.
 *
 * Laeuft ohne DB/Session/HTTP/Zabbix — nur PHP.
 *
 * Aufruf:  php tests/HostTagParserTest.php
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

use Modules\NetworkTopology\Topology\HostTagParser;

$failures = 0;

function check(string $what, $got, $want): void {
    global $failures;
    $ok = $got === $want;
    if (!$ok) {
        $failures++;
    }
    printf("  [%s] %-58s got=%-22s want=%s\n",
        $ok ? 'PASS' : 'FAIL', $what,
        var_export($got, true), var_export($want, true));
}

/** Baut einen Host mit den gegebenen Tags. */
function host(array $tags): array {
    return ['host' => 'h', 'name' => 'h', 'tags' => $tags];
}
function tag(string $t, string $v): array {
    return ['tag' => $t, 'value' => $v];
}

$hosts = [
    // h1 — gueltige Tags
    'h1' => host([
        tag('nt:icon',   'router'),
        tag('nt:show',   'system.cpu.util'),
        tag('nt:parent', 'pve-01'),
        tag('nt:link',   'NAS|https://nas.example.com'),
    ]),

    // h2 — Icon ausserhalb der Whitelist -> muss IGNORIERT werden
    'h2' => host([
        tag('nt:icon', 'raumschiff'),
    ]),

    // h3 — boesartige / unerlaubte URL-Schemata -> muessen ALLE verworfen werden
    'h3' => host([
        tag('nt:link', 'XSS|javascript:alert(1)'),
        tag('nt:link', 'Data|data:text/html;base64,PHNjcmlwdD4='),
        tag('nt:link', 'FTP|ftp://files.example.com'),
    ]),

    // h4 — Link-Cap: 7 gueltige Links, erlaubt sind 6
    'h4' => host([
        tag('nt:link', 'A|https://a.example.com'),
        tag('nt:link', 'B|https://b.example.com'),
        tag('nt:link', 'C|https://c.example.com'),
        tag('nt:link', 'D|https://d.example.com'),
        tag('nt:link', 'E|https://e.example.com'),
        tag('nt:link', 'F|https://f.example.com'),
        tag('nt:link', 'G|https://g.example.com'),
    ]),
];

$r = HostTagParser::parse($hosts);

echo "\nGueltige Tags\n";
check('nt:icon aus der Whitelist wird uebernommen', $r['icon_override']['h1'] ?? null, 'router');
check('nt:show landet in show_keys',                $r['show_keys']['h1'][0]  ?? null, 'system.cpu.util');
check('nt:parent wird uebernommen',                 $r['parent']['h1']        ?? null, 'pve-01');
check('nt:link (https) wird uebernommen',           $r['links']['h1'][0]['url'] ?? null, 'https://nas.example.com');
check('nt:link Label',                              $r['links']['h1'][0]['label'] ?? null, 'NAS');

echo "\nWhitelist\n";
check('nt:icon ausserhalb der Whitelist -> ignoriert', isset($r['icon_override']['h2']), false);

echo "\nURL-Validierung (sicherheitsrelevant)\n";
check('javascript:-URL wird verworfen',   count($r['links']['h3'] ?? []), 0);
check('data:-URL wird verworfen',         count($r['links']['h3'] ?? []), 0);
check('ftp://-URL wird verworfen',        count($r['links']['h3'] ?? []), 0);

echo "\nLink-Cap\n";
check('max 6 Links pro Host (7 angeboten)', count($r['links']['h4'] ?? []), 6);

// ── nt:uplink: an welchem Port welches Geraets (#18) ───────────────────────
echo "\n  HostTagParser — nt:uplink\n\n";

$tagUp = static function (string $wert): array {
    return HostTagParser::parse(['h1' => ['tags' => [['tag' => 'nt:uplink', 'value' => $wert]]]])['uplink'];
};

// Ein Uplink ist jetzt eine LISTE je Host (mehrere parallele Kabel moeglich).
check('Host und Port getrennt',
    $tagUp('lab-sw-01:Gi1/0/8')['h1'] ?? null, [['host' => 'lab-sw-01', 'port' => 'Gi1/0/8']]);
check('Leerzeichen werden gekappt',
    $tagUp('  lab-sw-01 : Gi1/0/8 ')['h1'] ?? null, [['host' => 'lab-sw-01', 'port' => 'Gi1/0/8']]);
check('ohne Port bleibt der Port leer',
    $tagUp('lab-sw-01')['h1'] ?? null, [['host' => 'lab-sw-01', 'port' => '']]);
// Getrennt wird am LETZTEN Doppelpunkt — ein Name mit Doppelpunkten bleibt heil.
check('letzter Doppelpunkt trennt',
    $tagUp('fd00::1:8')['h1'] ?? null, [['host' => 'fd00::1', 'port' => '8']]);
check('Steuerzeichen werden verworfen', $tagUp("lab-sw-01:\x07Gi1"), []);
check('zu lang wird verworfen',         $tagUp(str_repeat('x', 300)), []);
// MEHRERE nt:uplink je Host bleiben ALLE, in Tag-Reihenfolge (parallele Kabel).
// Frueher gewann die erste und der Rest fiel still weg — das war der Melder-Bug.
check('mehrere Uplinks bleiben alle',
    HostTagParser::parse(['h1' => ['tags' => [
        ['tag' => 'nt:uplink', 'value' => 'lab-sw-01:1'],
        ['tag' => 'nt:uplink', 'value' => 'lab-sw-02:2'],
    ]]])['uplink']['h1'] ?? null,
    [['host' => 'lab-sw-01', 'port' => '1'], ['host' => 'lab-sw-02', 'port' => '2']]);
// Exaktes Doppel (gleiches Ziel + Port, Gross/Klein egal) nur einmal.
check('exaktes Doppel nur einmal',
    HostTagParser::parse(['h1' => ['tags' => [
        ['tag' => 'nt:uplink', 'value' => 'lab-sw-01:Gi1/0/8'],
        ['tag' => 'nt:uplink', 'value' => 'LAB-SW-01:Gi1/0/8'],
    ]]])['uplink']['h1'] ?? null,
    [['host' => 'lab-sw-01', 'port' => 'Gi1/0/8']]);
// Gleicher Switch, ANDERER Port = zweites Kabel, beide bleiben.
check('selber Switch, zwei Ports',
    HostTagParser::parse(['h1' => ['tags' => [
        ['tag' => 'nt:uplink', 'value' => 'lab-sw-01:Gi1/0/9'],
        ['tag' => 'nt:uplink', 'value' => 'lab-sw-01:Gi1/0/10'],
    ]]])['uplink']['h1'] ?? null,
    [['host' => 'lab-sw-01', 'port' => 'Gi1/0/9'], ['host' => 'lab-sw-01', 'port' => 'Gi1/0/10']]);

// ── nt:lldp: unter welchem Namen der Host auf dem Draht auftritt (#14) ─────
echo "\n  HostTagParser — nt:lldp\n\n";

$tagLldp = static function (array $werte): array {
    $tags = array_map(static fn ($w) => ['tag' => 'nt:lldp', 'value' => $w], $werte);
    return HostTagParser::parse(['h1' => ['tags' => $tags]])['lldp'];
};

check('ein erklaerter Name',        $tagLldp(['sw-core-01'])['h1'] ?? null, ['sw-core-01']);
check('mehrere Namen erlaubt',      $tagLldp(['sw-core-01', 'sw-core-01.lan'])['h1'] ?? null,
    ['sw-core-01', 'sw-core-01.lan']);
check('Doppelte fallen weg',        $tagLldp(['sw-a', 'sw-a'])['h1'] ?? null, ['sw-a']);
check('hoechstens vier',            count($tagLldp(['a', 'b', 'c', 'd', 'e'])['h1'] ?? []), 4);
check('Steuerzeichen verworfen',    $tagLldp(["sw\x07a"]), []);
check('zu lang verworfen',          $tagLldp([str_repeat('x', 200)]), []);

// ── {$NT_PARENT}-Macro: Traeger-Beziehung als Macro (Tag gewinnt) ──────────
echo "\n  HostTagParser — {\$NT_PARENT}-Macro\n\n";

$parMac = static function (array $tags, array $macros): ?string {
    return HostTagParser::parse([
        'h1' => ['host' => 'h', 'name' => 'h', 'tags' => $tags, 'macros' => $macros],
    ])['parent']['h1'] ?? null;
};

check('Macro ohne Tag -> parent aus Macro',
    $parMac([], [['macro' => '{$NT_PARENT}', 'value' => 'pve-01']]), 'pve-01');
check('Tag gewinnt gegen Macro',
    $parMac([['tag' => 'nt:parent', 'value' => 'tag-host']],
            [['macro' => '{$NT_PARENT}', 'value' => 'macro-host']]), 'tag-host');
check('anderes Macro wird ignoriert',
    $parMac([], [['macro' => '{$SNMP_COMMUNITY}', 'value' => 'public']]), null);
check('zu langer Macro-Wert wird verworfen',
    $parMac([], [['macro' => '{$NT_PARENT}', 'value' => str_repeat('x', 200)]]), null);

// ── nt:vpn: logische VPN-Overlay-Kante (tag-deklariert) ────────────────────
echo "\n  HostTagParser — nt:vpn\n\n";

$tagVpn = static function (array $werte): array {
    $tags = array_map(static fn ($w) => ['tag' => 'nt:vpn', 'value' => $w], $werte);
    return HostTagParser::parse(['h1' => ['tags' => $tags]])['vpn']['h1'] ?? [];
};

// Shape seit Inkrement 2: je Eintrag ['host'=>Peer, 'key'=>StatusItem|''].
check('nt:vpn einzelner Peer (ohne Status)',
    $tagVpn(['vpn-peer-01']), [['host' => 'vpn-peer-01', 'key' => '']]);
check('mehrere Tunnel bleiben ALLE, in Tag-Reihenfolge',
    $tagVpn(['vpn-peer-01', 'vpn-peer-02']),
    [['host' => 'vpn-peer-01', 'key' => ''], ['host' => 'vpn-peer-02', 'key' => '']]);
check('exaktes Doppel (case-insensitiv, nach Peer) nur einmal',
    $tagVpn(['vpn-peer-01', 'VPN-PEER-01']), [['host' => 'vpn-peer-01', 'key' => '']]);
check('Steuerzeichen verwirft den Wert',
    $tagVpn(["bad\x01peer"]), []);
check('leerer Wert ergibt nichts',
    HostTagParser::parse(['h1' => ['tags' => [['tag' => 'nt:vpn', 'value' => '']]]])['vpn'], []);

// Inkrement 2: Peer/Status-Item-Key am ersten Slash getrennt.
check('nt:vpn mit Status-Item (Peer/Key)',
    $tagVpn(['vpn-peer-01/net.if.status[wg0]']),
    [['host' => 'vpn-peer-01', 'key' => 'net.if.status[wg0]']]);
check('Dedup nach Peer: zweiter Eintrag (anderer Key) faellt weg',
    $tagVpn(['vpn-peer-01/keyA', 'vpn-peer-01/keyB']),
    [['host' => 'vpn-peer-01', 'key' => 'keyA']]);
check('Dedup-Upgrade: bare dann keyed ruestet den Key nach',
    $tagVpn(['vpn-peer-01', 'vpn-peer-01/keyB']),
    [['host' => 'vpn-peer-01', 'key' => 'keyB']]);
check('keyed dann bare laesst den Key stehen',
    $tagVpn(['vpn-peer-01/keyA', 'vpn-peer-01']),
    [['host' => 'vpn-peer-01', 'key' => 'keyA']]);
check('zu langer Key: Peer bleibt, nur Status faellt weg',
    $tagVpn(['vpn-peer-01/' . str_repeat('x', 300)]),
    [['host' => 'vpn-peer-01', 'key' => '']]);
check('leerer Peer vor dem Slash verwirft den Wert',
    $tagVpn(['/net.if.status[wg0]']), []);
check('Leerraum um Peer und Key wird getrimmt',
    $tagVpn([' vpn-peer-01 / keyA ']),
    [['host' => 'vpn-peer-01', 'key' => 'keyA']]);

echo "\n", $failures === 0
    ? "=== ALLE TESTS PASS ===\n"
    : "=== {$failures} TEST(S) FEHLGESCHLAGEN ===\n";

exit($failures === 0 ? 0 : 1);
