<?php
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 PlaNet Fox / Alexander Fox
declare(strict_types = 1);

namespace Modules\NetworkTopology\Topology;

/**
 * HostTagParser
 *
 * Vierter Schnitt der Data.php-Aufteilung (Review §6).
 *
 * Liest die nt:*-Tags, mit denen ein Admin einzelne Hosts steuert:
 *
 *   nt:icon=<typ>     Icon erzwingen (ueberstimmt die Template-Heuristik)
 *   nt:show=<key>     zusaetzliche Item-Werte am Knoten einblenden
 *   nt:link=<label>|<url>   eigene Links ins Kontextmenue
 *   nt:parent=<host>  Traeger-Beziehung (VM->Hypervisor) -> hosts-Kante
 *   nt:uplink=<host>:<port>  an welchem PORT welches Geraets dieser Host haengt
 *   nt:expect=<host>[/<port>]  erwarteter Nachbar — Soll gegen gemessenes Ist
 *   nt:lldp=<name>    unter welchem Namen dieser Host auf dem Draht auftritt
 *
 * Das ist Verarbeitung von Daten, die ein Mensch frei eintippt — inklusive der
 * Validierung, die verhindert, dass daraus etwas Gefaehrliches wird (nur
 * http/https-URLs, Laengen-Caps, keine Steuerzeichen). Solche Regeln gehoeren
 * an eine Stelle, an der man sie einzeln pruefen kann, statt tief in einem
 * 1200-Zeilen-doAction() zu liegen.
 *
 * Rein: die Hosts (mit ihren Tags). Raus: vier Maps. Kein API-Call, kein
 * Controller-Zustand. Code unveraendert uebernommen — reiner Struktur-Umbau.
 */
final class HostTagParser {

    /**
     * @param array $hosts  hostid => Host-Datensatz (mit 'tags')
     *
     * @return array{icon_override: array, show_keys: array, links: array, parent: array, uplink: array, expect: array, vpn: array, service: array, lldp: array}
     */
    public static function parse(array $hosts): array {
        // ── 2b. TAG-SCAN: nt:icon, nt:show ────────────────────────────────
        // Per Host: 'nt:icon'-Tag (max 1) und 'nt:show'-Tags (n) sammeln.
        // - nt:icon=router  → überschreibt die Auto-Erkennung in deviceType()
        // - nt:show=<key>   → das Item wird in den Tooltip aufgenommen
        // - nt:link=Label|URL  → Custom-Link im Kontextmenü (mehrfach möglich)
        $host_icon_override = [];   // hid => 'router'|'firewall'|...
        $host_show_keys     = [];   // hid => ['system.cpu.util', 'vfs.fs.size[/,pused]', ...]
        $host_links         = [];   // hid => [{label, url}, ...]
        $host_parent        = [];   // hid => 'ParentHostname' (nt:parent-Tag → hosts-Kante)
        $host_uplink        = [];   // hid => [ ['host' => 'sw-01', 'port' => 'Gi1/0/8'], ... ]
        $host_expect        = [];   // hid => [{host, port}, ...] (nt:expect → Soll/Ist)
        $host_vpn           = [];   // hid => [['host'=>'PeerHost','key'=>'<statusItem>'], ...] (nt:vpn → logische VPN-Overlay-Kante)
        $host_service       = [];   // hid => ['Webshop', ...] (nt:service → Service-Fokus-Mitgliedschaft)
        $host_lldp_names    = [];   // hid => ['sw-core-01', 'SW-CORE-01.lan'] (nt:lldp)
        // Whitelist für nt:icon: nur bekannte Typen, sonst wird ignoriert
        $allowed_icons = ['firewall', 'router', 'switch', 'wireless',
                          'server', 'storage', 'camera', 'printer', 'client',
                          'hypervisor', 'linux', 'windows', 'macos',
                          'webserver', 'container', 'mailserver',
                          'monitoring', 'homeauto', 'ups', 'internet'];

        foreach ($hosts as $hid => $h) {
            foreach ($h['tags'] ?? [] as $tag) {
                $name  = $tag['tag']   ?? '';
                $value = $tag['value'] ?? '';
                if ($name === 'nt:icon' && $value !== '') {
                    $value = strtolower(trim($value));
                    if (in_array($value, $allowed_icons, true)) {
                        $host_icon_override[$hid] = $value;
                    }
                } elseif ($name === 'nt:show' && $value !== '') {
                    // Item-Key-Cap: realistisch nie >200 Zeichen. Schutz gegen
                    // teure API-Filter-Listen wenn jemand pathologisch lange
                    // Tag-Werte setzt (Host-Tag-Edit-Rechte vorausgesetzt).
                    $v = trim($value);
                    if (strlen($v) > 200) continue;
                    if (!isset($host_show_keys[$hid])) $host_show_keys[$hid] = [];
                    // Begrenzung pro Host: 4 (Tooltip-Platz). Weitere Tags ignorieren.
                    if (count($host_show_keys[$hid]) < 4) {
                        $host_show_keys[$hid][] = $v;
                    }
                } elseif ($name === 'nt:link' && $value !== '') {
                    // Format: "Label|URL" — Pipe-getrennt. Wenn kein Pipe vorhanden,
                    // ist der ganze Wert die URL und das Label wird die Domain.
                    // Begrenzung pro Host: 6 (sonst wird das Untermenü unhandlich).
                    if (!isset($host_links[$hid])) $host_links[$hid] = [];
                    if (count($host_links[$hid]) >= 6) continue;

                    // Hard cap am ganzen Tag-Value: 2500 Zeichen reicht für jede
                    // realistische URL+Label, schützt aber vor pathologisch großen
                    // Tags die das JSON-Response aufblähen.
                    if (strlen($value) > 2500) continue;

                    $pipe_pos = strpos($value, '|');
                    if ($pipe_pos !== false) {
                        $label = trim(substr($value, 0, $pipe_pos));
                        $url   = trim(substr($value, $pipe_pos + 1));
                    } else {
                        $url   = trim($value);
                        // Domain als Label extrahieren ("https://nas.example.com:5000" → "nas.example.com")
                        $parsed = parse_url($url);
                        $label  = $parsed['host'] ?? $url;
                    }

                    // Sicherheits-Validierung der URL: nur http/https, keine
                    // javascript:/data:/file: Schemes (würden XSS via Tooltip
                    // ermöglichen wenn ein User die Tags eines anderen sehen
                    // kann). Anchor-Tags werden im Frontend zusätzlich escaped.
                    if ($label === '' || $url === '') continue;
                    if (!preg_match('#^https?://#i', $url)) continue;

                    // Length-Caps + Control-Char-Filter:
                    //   - URL > 2048 Zeichen: realistisch nie sinnvoll, bricht
                    //     den meisten Browsern eh
                    //   - Label > 200 Zeichen: würde das Kontextmenü zerstören
                    //   - Control-Chars (CR/LF/Tab/0x00-0x1F) raus damit kein
                    //     Header-Injection o.ä. möglich ist falls die URL irgendwo
                    //     unsauber landet (z.B. in Logs, in einer redirect-Kette)
                    if (strlen($url) > 2048 || strlen($label) > 200) continue;
                    if (preg_match('/[\x00-\x1F\x7F]/', $url)) continue;
                    if (preg_match('/[\x00-\x1F\x7F]/', $label)) continue;

                    $host_links[$hid][] = ['label' => $label, 'url' => $url];
                } elseif ($name === 'nt:lldp' && $value !== '') {
                    // UNTER WELCHEM NAMEN TRITT DIESER HOST AUF DEM DRAHT AUF.
                    //
                    // Der Name in Zabbix und der Name, den ein Geraet per LLDP
                    // aussendet, sind zwei verschiedene Dinge, und sie muessen
                    // nicht zusammenpassen: umbenannte Hosts, ein Inventarname
                    // in Zabbix gegen den Konfigurationsnamen auf dem Geraet,
                    // oder ein Geraet, das seinen Hostnamen gar nicht kennt.
                    // Dann melden die Nachbarn einen Namen, den es in Zabbix
                    // nicht gibt, und die Karte zeichnet einen Geist neben dem
                    // Host, den er meint. Gemeldet von einem Dienstleister mit
                    // mehreren Mandanten (#14).
                    //
                    // Mehrfach erlaubt: ein Geraet kann unter mehreren Namen
                    // auftreten (Kurzname und FQDN, Stack-Mitglieder).
                    $lv = trim($value);
                    if ($lv !== '' && strlen($lv) <= 128
                            && !preg_match('/[\x00-\x1F\x7F]/', $lv)
                            && count($host_lldp_names[$hid] ?? []) < 4
                            && !in_array($lv, $host_lldp_names[$hid] ?? [], true)) {
                        $host_lldp_names[$hid][] = $lv;
                    }
                } elseif ($name === 'nt:uplink' && $value !== '') {
                    // AN WELCHEM PORT HAENGT DIESES GERAET.
                    //
                    // Fuer alles, was keinen Nachbarn melden kann: USV, PDU,
                    // Drucker, aeltere Kameras. Der Admin weiss es, das Kabel
                    // ist gesteckt, nur sagt es niemandem. Gemeldet als Wunsch
                    // (#18) — und der Unterschied zu einer von Hand gezogenen
                    // Verbindung ist der PORT: mit ihm haengen Verkehr,
                    // Fehler, Discards und Portzustand an der Kante, weil das
                    // Modul die Zaehler ohnehin je ifIndex vorhaelt.
                    //
                    // Getrennt wird am LETZTEN Doppelpunkt: Portnamen tragen
                    // keinen, Hostnamen theoretisch schon (IPv6 als Name).
                    $uv = trim($value);
                    if ($uv !== '' && strlen($uv) <= 256
                            && !preg_match('/[\x00-\x1F\x7F]/', $uv)) {
                        $pos = strrpos($uv, ':');
                        $ziel = $pos === false ? $uv : trim(substr($uv, 0, $pos));
                        $port = $pos === false ? '' : trim(substr($uv, $pos + 1));
                        if ($ziel !== '' && strlen($ziel) <= 128 && strlen($port) <= 64) {
                            // MEHRERE nt:uplink je Host sind erlaubt: parallele
                            // Kabel zu einem stummen Geraet, jede mit eigenem
                            // Port (#18-Folgewunsch). Deshalb eine LISTE statt
                            // eines Einzelwerts — frueher gewann die erste Tag
                            // und der Rest fiel still weg. Exakte Doppel
                            // (gleiches Ziel + Port) einmal; je Host gekappt,
                            // damit ein Tag-Wust nicht Dutzende Kanten erzeugt.
                            $cur = $host_uplink[$hid] ?? [];
                            $dup = false;
                            foreach ($cur as $u) {
                                if (strcasecmp((string) $u['host'], $ziel) === 0
                                        && (string) $u['port'] === $port) {
                                    $dup = true;
                                    break;
                                }
                            }
                            if (!$dup && count($cur) < 32) {
                                $cur[] = ['host' => $ziel, 'port' => $port];
                                $host_uplink[$hid] = $cur;
                            }
                        }
                    }
                } elseif ($name === 'nt:expect' && $value !== '') {
                    // ERWARTETE Verkabelung: "dieser Host sollte an <Nachbar>
                    // haengen", optional an einem Port (<Nachbar>/<Port>). Anders
                    // als nt:uplink wird hier NICHTS gezeichnet — es wird gegen
                    // die gemessene LLDP/CDP-Adjazenz GEPRUEFT (Soll gegen Ist).
                    // Ein Host darf mehrere Nachbarn erwarten, also eine Liste.
                    // Getrennt am ERSTEN '/': Hostnamen tragen keins, Portnamen
                    // (Gi1/0/1) schon — also host vor dem ersten '/', Port danach.
                    $ev = trim($value);
                    if ($ev !== '' && strlen($ev) <= 256
                            && !preg_match('/[\x00-\x1F\x7F]/', $ev)) {
                        $slash = strpos($ev, '/');
                        $ziel  = $slash === false ? $ev : trim(substr($ev, 0, $slash));
                        $port  = $slash === false ? '' : trim(substr($ev, $slash + 1));
                        if ($ziel !== '' && strlen($ziel) <= 128 && strlen($port) <= 64) {
                            $host_expect[$hid][] = ['host' => $ziel, 'port' => $port];
                        }
                    }
                } elseif ($name === 'nt:vpn' && $value !== '') {
                    // VPN-TUNNEL als LOGISCHE Overlay-Kante: dieser Host hat
                    // einen Tunnel zu <Peer>. Plattformunabhaengig per Tag, weil
                    // es fuer WireGuard/OpenVPN keine (gemeinsame) MIB gibt und
                    // IPsec je Hersteller anders — anders als OSPF/BGP, die per
                    // SNMP kommen. Mehrere Tunnel je Host erlaubt (Liste, dedup
                    // nach Peer, gekappt). NUR der Peer-Hostname, KEIN Port: eine
                    // VPN-Kante ist kein Kabel und zaehlt nie als Weg (edge-class.js).
                    //
                    // Inkrement 2 — STATUS (up/down): der Tag darf optional ein
                    // Status-Item nach dem Peer tragen, getrennt durch '/', genau
                    // wie nt:expect=<host>/<port>: nt:vpn=<Peer>/<item-key>. Der
                    // Vollbau liest den letzten Wert dieses Items und faerbt die
                    // Kante gruen/rot (NetworkTopologyData::vpnEdges). Ohne '/'
                    // bleibt es beim reinen Zeichnen aus Inkrement 1 (Kante lila).
                    // Item-Keys fuehren keinen Slash (SNMP: Punkte/Klammern; Agent:
                    // net.if.status[wg0]), deshalb ist der erste Slash eindeutig
                    // die Peer/Key-Grenze. Namensaufloesung spaeter in vpnEdges().
                    $vv = trim($value);
                    if ($vv !== '' && strlen($vv) <= 512
                            && !preg_match('/[\x00-\x1F\x7F]/', $vv)) {
                        $slash = strpos($vv, '/');
                        $peer  = $slash === false ? $vv : trim(substr($vv, 0, $slash));
                        $skey  = $slash === false ? '' : trim(substr($vv, $slash + 1));
                        // Ein zu langer Key darf den Tunnel nicht verschwinden
                        // lassen (schlimmer als lila ohne Status): Peer behalten,
                        // nur den Status-Key fallenlassen.
                        if (strlen($skey) > 255) $skey = '';
                        if ($peer !== '' && strlen($peer) <= 128) {
                            $cur = $host_vpn[$hid] ?? [];
                            $dupIdx = -1;
                            foreach ($cur as $i => $rec) {
                                if (strcasecmp((string) $rec['host'], $peer) === 0) { $dupIdx = $i; break; }
                            }
                            if ($dupIdx >= 0) {
                                // Peer schon da. Reihenfolgeunabhaengig: traegt der
                                // bestehende Eintrag keinen Key, der neue aber einen,
                                // den Key nachruesten — sonst gewinnt ein frueher
                                // keyloser Tag und der Status faellt still weg.
                                if ($cur[$dupIdx]['key'] === '' && $skey !== '') {
                                    $cur[$dupIdx]['key'] = $skey;
                                    $host_vpn[$hid] = $cur;
                                }
                            } elseif (count($cur) < 32) {
                                $cur[] = ['host' => $peer, 'key' => $skey];
                                $host_vpn[$hid] = $cur;
                            }
                        }
                    }
                } elseif ($name === 'nt:service' && $value !== '') {
                    // SERVICE-MITGLIEDSCHAFT fuer den Service-Fokus: dieser Host
                    // gehoert zum Dienst <Label>. Rein deklarativ, es wird NICHTS
                    // gezeichnet — der Fokus-Mechanismus (focus-mode.js) nimmt das
                    // Label als Auswahlquelle und blendet die beteiligten Hosts
                    // plus den verbindenden Switch ein. Bewusst tag-basiert statt
                    // ueber den Zabbix-Service-Baum: deterministisch, auch wenn der
                    // Dienst gesund ist (der service.get-Problem-Join in SlaResolver
                    // zeigt nur Hosts mit offenem Problem). Mehrere Dienste je Host
                    // erlaubt (Liste, dedup case-insensitiv, gekappt).
                    $sv = trim($value);
                    if ($sv !== '' && strlen($sv) <= 128
                            && !preg_match('/[\x00-\x1F\x7F]/', $sv)) {
                        $cur = $host_service[$hid] ?? [];
                        $dup = false;
                        foreach ($cur as $svc) {
                            if (strcasecmp((string) $svc, $sv) === 0) { $dup = true; break; }
                        }
                        if (!$dup && count($cur) < 16) {
                            $cur[] = $sv;
                            $host_service[$hid] = $cur;
                        }
                    }
                } elseif ($name === 'nt:parent' && $value !== '') {
                    // Containment/Hosting: dieser Host laeuft auf $value
                    // (Traeger-Host, z.B. Hypervisor). Erste Angabe gewinnt —
                    // ein Host hat genau einen Traeger. Namensaufloesung unten,
                    // sobald alle sichtbaren Hosts bekannt sind.
                    if (!isset($host_parent[$hid])) {
                        $pv = trim($value);
                        if ($pv !== '' && strlen($pv) <= 128) $host_parent[$hid] = $pv;
                    }
                }
            }

            // {$NT_PARENT}-Macro als Alternative zum nt:parent-Tag. Gleiche
            // Semantik (ein Traeger, Namensaufloesung unten), aber per Template
            // oder LLD massenhaft setzbar — fuer Proxmox-/k8s-Baeume, wo jede VM
            // bzw. jeder Pod ein eigener Host ist und niemand hunderte Tags von
            // Hand pflegt. Der TAG GEWINNT, falls beides gesetzt ist.
            if (!isset($host_parent[$hid])) {
                foreach ($h['macros'] ?? [] as $m) {
                    if (($m['macro'] ?? '') === '{$NT_PARENT}') {
                        $pv = trim((string) ($m['value'] ?? ''));
                        if ($pv !== '' && strlen($pv) <= 128) {
                            $host_parent[$hid] = $pv;
                        }
                        break;
                    }
                }
            }
        }


        return [
            'icon_override' => $host_icon_override,
            'show_keys'     => $host_show_keys,
            'links'         => $host_links,
            'parent'        => $host_parent,
            'uplink'        => $host_uplink,
            'expect'        => $host_expect,
            'vpn'           => $host_vpn,
            'service'       => $host_service,
            'lldp'          => $host_lldp_names,
        ];
    }
}
