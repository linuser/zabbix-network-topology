# Installation — Network Topology for Zabbix

Technische Modul-ID: **`network_topology`** — das Installationsverzeichnis
**muss** genau so heißen.

## Voraussetzungen

- **Zabbix 7.0 LTS, 7.4 oder 8.0** (Frontend) — die Dashboard-Widgets (Abschnitt 3) eingeschlossen
- **PHP 8.x** mit php-fpm (bzw. der PHP-Handler deines Webservers)
- **`unzip`** auf dem Frontend-Host (für Variante A). Minimal-Installationen bringen es nicht immer mit: `sudo apt install unzip` bzw. `sudo dnf install unzip`
- Schreibzugriff auf das Zabbix-UI-Verzeichnis `modules/` und die Möglichkeit, php-fpm neu zu laden
- Moderner Browser (ES2019 — Chrome/Firefox/Safari/Edge, aktuelle Versionen)
- **Keine Build-Tools nötig**: das fertige JS-Bundle (`assets/js/dist/nt-bundle.js`) liegt im Paket. Node/esbuild brauchst du nur, wenn du aus dem Quellcode neu bauen willst (siehe [Aus Source bauen](#5-optional-aus-source-bauen-entwickler)).
- **Für den Weathermap-Modus** (Edge-Farbe nach Auslastung): die Geräte müssen per **SNMP** mit einem Interface-Template überwacht werden, das `ifSpeed`/`ifHighSpeed` liefert. Der Zabbix-Agent liefert **keine** Link-Speed (siehe README → Weathermap).

## Welche Templates deine Geräte brauchen

Das Modul **liest Zabbix-Items, es spricht selbst kein SNMP** — „was brauche ich auf
einem Switch" heißt also immer „welches Template erzeugt diese Items". Ein Host wird
gezeichnet, sobald er überhaupt überwacht wird; die Tabelle zeigt, was jede
**zusätzliche** Ebene braucht. Verlinke das offizielle Vendor-/Generic-Template für
die Interfaces und ergänze die `NT …`-Templates (liegen in `templates/`) für die
Funktionen, die du willst.

| Gerät | Interfaces · Traffic · Health | Topologie-Kanten | PoE | STP / Loops | MAC-Finder |
|---|---|---|---|---|---|
| **HP / Aruba** (SNMP) | offiziell *HPE Aruba … by SNMP* (oder *Generic by SNMP*) | **NT LLDP Neighbors by SNMP** | NT PoE by SNMP | NT Spanning-Tree by SNMP | FDB-Items |
| **Cisco** (SNMP) | offiziell *Cisco … by SNMP* | **NT LLDP Neighbors by SNMP** (LLDP, oder CDP — meist an) | NT PoE by SNMP | NT Spanning-Tree by SNMP | FDB-Items |
| **MikroTik** (SNMP) | offiziell *MikroTik by SNMP* | **NT LLDP Neighbors by SNMP** | — (meist keine PoE-MIB) | NT Spanning-Tree by SNMP | FDB-Items |
| **Anderer SNMP-Switch** | beliebiges Template mit `ifName`/`ifHCOctets`/`ifHighSpeed` | **NT LLDP Neighbors by SNMP** | NT PoE by SNMP (falls POWER-ETHERNET-MIB) | NT Spanning-Tree by SNMP | FDB-Items |
| **Ubiquiti UniFi** | *UniFi Network API* + *… – Device* (HTTP, **nicht** SNMP) | **eingebaut** (`uplink.id`) | **eingebaut** (`port.poe.*`) | nicht verfügbar (nicht in der UniFi-API) | nicht verfügbar |

Hinweise:

- **Topologie-Kanten** sind das Einzige, das **nicht** in den offiziellen Vendor-
  Templates steckt: die Karte braucht ein Item, dessen Wert der Nachbarname ist —
  das liefert **NT LLDP Neighbors by SNMP** (standardbasiert, LLDP-MIB, herstellerneutral;
  optional Cisco-CDP). Ohne es siehst du Knoten, aber keine Verbindungen. Details +
  Fehlersuche: [LLDP-SETUP.md](LLDP-SETUP.md).
- **PoE** → [POE-SETUP.md](POE-SETUP.md), **STP / Loop- & Ring-Erkennung** →
  [STP-SETUP.md](STP-SETUP.md), **MAC-/IP-Finder** → [FDB-SETUP.md](FDB-SETUP.md),
  **VLAN-Ansicht** → [VLAN-SETUP.md](VLAN-SETUP.md), **Switch-Stack-Badge** →
  [STACK-SETUP.md](STACK-SETUP.md).
- **UniFi ist die Ausnahme**: wird über die UniFi-Controller-API überwacht, deshalb
  greift **kein** `NT …`-SNMP-Template — die offiziellen *UniFi Network API*-Templates
  tragen Ports, PoE und die Uplink-Topologie schon. STP, Loop-Erkennung und MAC-Finder
  bleiben SNMP-only. Siehe [UNIFI-SETUP.md](UNIFI-SETUP.md).

## 1. Hauptmodul installieren

> Das Verzeichnis **muss** `network_topology` heißen (= die Modul-ID). Ein direkt heruntergeladenes Repo heißt evtl. `zabbix-network-topology-v2-main` o. ä. → **umbenennen**.

**Der kurze Weg.** `nt-install.sh` erledigt genau das, was unten von Hand steht:
Es findet das `modules/`-Verzeichnis unabhängig vom Layout, entpackt das ZIP,
setzt die Rechte, stellt auf der RHEL-Familie den SELinux-Kontext wieder her,
lädt php-fpm neu und sichert beim Update die vorherige Version.

```bash
curl -fLO https://github.com/linuser/zabbix-network-topology/releases/latest/download/network_topology.zip
curl -fLO https://raw.githubusercontent.com/linuser/zabbix-network-topology/main/nt-install.sh
chmod +x nt-install.sh
sudo ./nt-install.sh install
```

`sudo ./nt-install.sh check` prüft Umgebung und vorhandene Installation, ohne
etwas zu verändern — der richtige erste Befehl, wenn du unsicher bist. Später
aktualisiert `sudo ./nt-install.sh update`, und `update --rollback` führt zurück.

Danach weiter mit **Schritt 2**: Das Modul muss in der Zabbix-Oberfläche noch
gescannt und aktiviert werden. Dafür gibt es keine API.

<details>
<summary><b>Lieber von Hand?</b> Alle Schritte einzeln — Verzeichnis-Layouts, Rechte, SELinux, Service-Namen, Installation ohne Internet.</summary>

**Zuerst: wo liegt `modules/` bei dir?** Das ist nicht überall gleich. Pakete aus dem Zabbix-Repo legen das Frontend nach `/usr/share/zabbix` — **ohne** `ui`. Andere Installationen haben `/usr/share/zabbix/ui`. Statt zu raten:

```bash
# findet das richtige Verzeichnis, egal welches Layout
sudo find / -maxdepth 6 -type d -path '*zabbix*' -name modules 2>/dev/null
```

Beide Layouts sind normal. `nt-install.sh` und `deploy.sh` erkennen sie selbst — der Handbetrieb unten nicht, dort musst du den gefundenen Pfad einsetzen.

```bash
# In den gefundenen Modules-Ordner wechseln — einer von beiden:
cd /usr/share/zabbix/modules        # Pakete aus dem Zabbix-Repo
cd /usr/share/zabbix/ui/modules     # andere Installationen

# Release-ZIP entpacken (Download: github.com/linuser/zabbix-network-topology/releases)
sudo unzip /pfad/zu/network_topology.zip

# Rechte setzen. root:root genügt — der Webserver muss die Dateien nur LESEN.
# Ihm den Besitz zu geben (www-data:www-data) heißt: ein kompromittierter
# PHP-Prozess könnte den Modulcode überschreiben.
sudo chown -R root:root network_topology

# php-fpm neu laden. ACHTUNG: Der Dienstname haengt von Distribution UND
# PHP-Version ab — erst nachsehen, dann neu laden:
systemctl list-units --type=service | grep -i fpm
sudo systemctl reload php8.2-fpm       # gefundenen Namen einsetzen!
```

> **Der Dienstname ist die haeufigste Stolperfalle.** `php8.2-fpm` (Debian 12) ·
> `php8.3-fpm` / `php8.4-fpm` (neuere PHP-Versionen) · `php-fpm` (RHEL/Rocky/Alma).
> Findet `grep -i fpm` gar nichts, laeuft PHP als Webserver-Modul — dann stattdessen
> `sudo systemctl reload apache2` bzw. `httpd`.
>
> [`deploy.sh`](deploy.sh) erkennt den Dienst **selbst** und nimmt dir das ab.

> **Nicht per `git clone` installieren.** Der Weg liegt nahe und funktioniert
> auch — er legt aber das **gesamte Repository** unter deinen Web-Root, und
> Zabbix' nginx-Konfiguration sperrt dort nur `/\.ht`, nicht `.git`. An einer
> Testinstallation nachgemessen:
>
> ```
> /modules/<verzeichnis>/.git/HEAD                    HTTP 200   lesbar
> /modules/<verzeichnis>/.git/index                   HTTP 200   lesbar
> /modules/<verzeichnis>/tools/topo-change-sender.sh  HTTP 200   lesbar
> ```
>
> Das Repository ist öffentlich, es entweicht also zunächst nichts Geheimes.
> Aber `tools/` enthält ein Skript, das Zabbix-Zugangsdaten aus
> Umgebungsvariablen liest — trägt sie jemand stattdessen in die Datei ein,
> stehen sie im Netz. Genau deshalb schließt das Release-ZIP `tools/`,
> `templates/`, `tests/` und die Skripte aus.
>
> Wer den Clone-Weg trotzdem geht, räumt hinterher auf:
>
> ```bash
> cd <modules>/network_topology
> sudo rm -rf .git tools templates tests .github deploy.sh nt-*.sh
> ```

> **Kein Internet auf dem Zabbix-Server?** Der Normalfall bei Monitoring-Systemen —
> sie stehen oft bewusst ohne ausgehenden Zugang. Dann das ZIP **nicht dort** laden,
> sondern auf einem Arbeitsplatz und übertragen:
>
> ```bash
> # auf dem Arbeitsplatz
> scp network_topology*.zip <server>:/tmp/
>
> # auf dem Zabbix-Server
> cd /usr/share/zabbix/ui/modules
> sudo unzip -q /tmp/network_topology.zip && rm /tmp/network_topology*.zip
> ```
>
> Merke: Der Server antwortet auf `ping`, aber `curl` scheitert nach wenigen
> Millisekunden? Dann blockiert eine Firewall ausgehend TCP/443 (ICMP ist oft
> erlaubt) — kein DNS- oder IPv6-Problem. Gegenprobe:
> `curl -4 -sS -o /dev/null -w '%{http_code}\n' --max-time 8 https://github.com`
>
> Am bequemsten ist in dem Fall [`deploy.sh`](deploy.sh): es baut lokal, überträgt
> per SSH und braucht auf dem Server **keinerlei** Internet-Zugang.

> **RHEL / RedHat / Rocky / Alma** — drei Extra-Punkte:
> - **SELinux** (Hauptursache für „Modul erscheint nicht"): nach dem Ablegen den httpd-Lesekontext setzen, sonst kann php-fpm die Dateien nicht lesen → `sudo restorecon -Rv /usr/share/zabbix/ui/modules/network_topology`. **Wer `nt-install.sh` oder `deploy.sh` nutzt, braucht das nicht** — beide rufen `restorecon` seit 5.0 selbst auf. Nötig ist es nur beim Entpacken von Hand.
> - **Owner/Service**: der Dienst heißt `php-fpm` (nicht php8.x-fpm) → `sudo systemctl reload php-fpm`. **Der Eigentümer bleibt `root:root`** — auch hier. php-fpm braucht nur Leserechte; gäbe man dem Web-User den Modulcode zu eigen, könnte ein kompromittierter PHP-Prozess ihn umschreiben. Was auf RHEL wirklich fehlt, ist der SELinux-Kontext (Punkt darüber), nicht der Eigentümer.
> - **APCu** (optional, empfohlen für Cache + Rate-Limit): `sudo dnf install php-pecl-apcu` und für die **FPM**-SAPI aktivieren. Ohne APCu läuft das Modul trotzdem: der Cache entfällt, die Drosselung fällt auf einen schwächeren Session-Fallback zurück (pro Sitzung statt pro Benutzer). Für den Portscan ist APCu deshalb **empfohlen**, nicht nur nett — er arbeitet synchron, und ohne Drosselung blockieren elf Ports mal Timeout einen PHP-Worker mehrere Sekunden.

</details>

## 2. Modul aktivieren

1. **Administration → General → Modules → Scan directory**
2. In der Liste **„Network Topology for Zabbix"** auf **Enabled** stellen.
3. Aufruf über **Monitoring → Network Topology for Zabbix**.

## 3. Optional: Dashboard-Widgets

Zehn separate Widget-Module (alle nutzen die Daten des Hauptmoduls):

| ZIP | Im Dashboard-Menü | Zeigt |
|---|---|---|
| `network_topology_widget.zip` | **NT Topology** | die Karte als Kachel |
| `network_topology_health_widget.zip` | **NT Health Score** | Score je Hostgruppe |
| `network_topology_table_widget.zip` | **NT Table** | Nagios-Style Hostliste |
| `network_topology_kpi_widget.zip` | **NT KPI** | Kennzahlen als Ring oder Kacheln |
| `network_topology_items_widget.zip` | **NT Items** | ein Item-Muster über alle Hosts |
| `network_topology_faceplate_widget.zip` | **NT Faceplate** | Frontansicht eines Switches |
| `network_topology_plan_widget.zip` | **NT Plan** | die Karte auf Grundriss/Luftbild |
| `network_topology_wlan_widget.zip` | **NT WLAN** | UniFi-APs mit Funkbändern und Client-Zahl |
| `network_topology_neighbours_widget.zip` | **NT Neighbours** | ein Host und seine direkt verkabelten Nachbarn |
| `network_topology_insights_widget.zip` | **NT Insights** | Ist-Stand-Kachel (Knoten, Kanten, LLDP-Güte) |

**Der einfache Weg:** die gewünschten Widget-ZIPs in **dasselbe Verzeichnis** wie `network_topology.zip` legen, dann installiert `sudo ./nt-install.sh install` das Hauptmodul **und** jedes danebenliegende Widget-ZIP. Nur die ZIPs, die du heruntergeladen hast, werden installiert; mit `--no-widgets` bleibt es beim Hauptmodul allein. (`update` nimmt sie genauso mit.)

Von Hand stattdessen:

```bash
cd /usr/share/zabbix/ui/modules
for w in widget health_widget table_widget kpi_widget items_widget faceplate_widget \
         plan_widget wlan_widget neighbours_widget insights_widget; do
    sudo unzip "/pfad/network_topology_$w.zip" -d "network_topology_$w"
done
sudo chown -R root:root network_topology_*_widget network_topology_widget
sudo systemctl reload php8.2-fpm      # Dienstname wie oben ermittelt
```
Dann **Scan directory** → die gewünschten Module auf *Enabled* → im Dashboard-Editor verfügbar. Die ZIPs enthalten ihre Dateien **direkt**, ohne Oberordner — deshalb ist `-d <ziel>` beim Entpacken von Hand zwingend (ein nacktes `unzip` kippt die Dateien sonst ins `modules/`-Verzeichnis, und das Widget wird nicht registriert).
**Voraussetzung:** Das Hauptmodul muss installiert + aktiviert sein. Bei der Version sind die Widgets keine Ausnahme mehr: am 2026-09-24 auf **7.0.30** nachgeprüft, dort rendern alle.

> **Warum nicht eigenständig?** Die Daten-Action `network.topology.data` gehört dem Hauptmodul, und das Topologie-Widget lädt Cytoscape.js aus `modules/network_topology/assets/js/` — die Bibliothek liegt bewusst nur einmal im Paket. Ohne (oder mit deaktiviertem) Hauptmodul zeigen die Kacheln eine Fehlermeldung. Deshalb **erst das Hauptmodul installieren und aktivieren, dann die Widgets.**

## 4. Optional: Topologie-Events + Health-Score-Historie

Für echte Zabbix-Events bei Topologie-Änderungen und einen Health-Score-Verlauf:

> **Die drei Dateien für diesen Schritt sind absichtlich nicht im Modul-ZIP.**
> Das Modulverzeichnis liegt unter dem Web-Root und ist öffentlich abrufbar —
> dort gehört nur hinein, was zur Laufzeit gebraucht wird. Templates und das
> Sender-Skript holst du direkt aus dem Repository:
>
> ```bash
> curl -fLO https://raw.githubusercontent.com/linuser/zabbix-network-topology/main/templates/nt_topology_change_template.yaml
> curl -fLO https://raw.githubusercontent.com/linuser/zabbix-network-topology/main/templates/nt_health_score_template.yaml
> curl -fLO https://raw.githubusercontent.com/linuser/zabbix-network-topology/main/tools/topo-change-sender.sh
> ```

1. Templates importieren (Data collection → Templates → Import):
   - `nt_topology_change_template.yaml`
   - `nt_health_score_template.yaml`
   → an einen Trägerhost linken (z. B. „Zabbix server").
2. **Dedizierten Monitoring-User** anlegen (USER-Rolle, Lesezugriff auf die Hostgruppen). Wichtig: die APCu-Baseline ist user-scoped — ein geteilter User würde sich die Baseline mit UI-Sessions verrollen.
3. `topo-change-sender.sh` auf den Zabbix-Server, als **Cron** (alle 2 min), konfiguriert per ENV (`ZBX_URL`, `ZBX_USER`, `ZBX_PASS`, `GROUPIDS`, `SENDER_HOST`). Das Skript pusht Topo-Änderungen **und** den Health-Score per `zabbix_sender`.

> **Loops & Ringe (optional):** die Erkennung physischer Loops und Ringe —
> redundante Ringe über den Spanning-Tree klassifiziert, dazu die Symptome
> STP-Churn / Broadcast-Storm / MAC-Flapping — ist ein eigenes Opt-in-Feature mit
> eigenem Template (`nt_stp_snmp.yaml`) und, für MAC-Flapping, einem Cron-Sender.
> Siehe **[STP-SETUP.md](STP-SETUP.md)**.

## 5. Optional: Aus Source bauen (Entwickler)

Nur nötig, wenn du die JS-Module änderst:

```bash
npm install          # esbuild (devDependency)
npm run build        # -> assets/js/dist/nt-bundle.js
```
`deploy.sh` baut das Bundle vor dem Ausrollen ohnehin frisch aus dem Source.

## Update

Verzeichnis `network_topology` durch die neue Version ersetzen, `chown`, php-fpm reload. Kartenanordnung und manuelle Links liegen serverseitig und bleiben ohnehin erhalten; Pins, Notizen und Presets im Browser-`localStorage`.

**„Scan directory" ist für neue Modul-*Verzeichnisse* da, nicht für neue Actions.** Hier stand lange das Gegenteil, und das ist falsch: `CModuleManager::loadManifest()` liest `manifest.json` bei jeder Anfrage von der Platte, und in der Tabelle `module` stehen nur Pfad, Status und Konfiguration. Eine Version, die einem bereits registrierten Modul Actions hinzufügt, funktioniert also, sobald die Dateien liegen — am 2026-09-02 auf 7.4 gemessen und am 2026-09-25 im Quelltext von 7.0.30 nachgelesen. **Nötig** ist „Scan directory" für ein Modul, das Zabbix noch nie gesehen hat: die zehn Widgets sind eigene Module, ihre Erstinstallation braucht es. Im Zweifel einfach ausführen — ein Klick, und es macht nichts kaputt.

> **Von 5.5.0 auf 5.6.0:** Verzeichnis ersetzen, `chown`, php-fpm neu laden und
> die Topologie-Seite einmal mit Cache-Bypass neu laden (das Bundle hat sich
> geändert). Das Hauptmodul hat über die 5.5.x-Linie viele Actions bekommen
> (faceplate, plan, create_host, fdb_search, die Forecasts, maintenance, …) —
> die funktionieren, sobald die Dateien liegen, ohne „Scan directory". Drei
> Dinge **außerhalb** des Modulverzeichnisses:
> - **Zwei neue Widgets:** `network_topology_plan_widget` (**NT Plan**) und
>   `network_topology_wlan_widget` (**NT WLAN**). Das sind neue Modul-
>   Verzeichnisse, also installieren (Abschnitt 3) und einmal **Scan directory**
>   ausführen, damit Zabbix sie registriert. Die sechs vorhandenen Widgets
>   bekommen nur ihre Dateien ersetzt.
> - **`templates/nt_lldp_snmp_template.yaml` neu importieren** (Data collection →
>   Templates → Import, *Update existing* bei Discovery-Regeln und Item-
>   Prototypen), für die typisierte Chassis-ID (`lldpRemChassisIdSubtype`,
>   5.5.96) und die Management-IP der Nachbarn (`lldpRemManAddr`, 5.5.97). Sendet
>   ein Gerät beides nicht, ändert sich nichts. Die optionalen VLAN-/STP-/PoE-
>   Features haben eigene Templates — siehe den jeweiligen SETUP-Guide.
> - **Plan-Hintergrundbilder per URL müssen jetzt `https://` sein** (5.6.0,
>   Security-Härtung); ein vorhandener `http://`-URL-Hintergrund wird verworfen
>   und nicht mehr angezeigt. Bilder aus dem Zabbix-Bild-Store sind nicht betroffen.

> **Von 5.4.1 auf 5.5.0:** **Keine neuen Actions, kein Template geaendert,
> und die Widget-Skripte sind byteweise identisch** — Dashboards brauchen
> also gar nichts, nicht einmal eine Cache-Umgehung, und „Scan directory"
> ist nicht noetig. Verzeichnis ersetzen, `chown`, php-fpm neu laden. Die
> Topologie-Seite einmal mit Cache-Umgehung laden, denn das Bundle hat sich
> geaendert. Anordnungen, manuelle Links, Pins, Notizen und Presets bleiben
> liegen; die Gruppenansicht legt einen zusaetzlichen Browser-Schluessel
> dafuer an, welche Ebenen offen sind — ein alter Browser startet einfach
> zugeklappt.

> **Von 5.4.0 auf 5.4.1:** eine neue Action (`network.topology.update_check`),
> und **kein „Scan directory" nötig** — eine neue Action in einem Modul, das
> Zabbix schon kennt, verlangt keines. Verzeichnis ersetzen, `chown`, php-fpm
> neu laden. Kein Template hat sich geändert. Einmal mit Cache-Umgehung neu
> laden: das Bundle **und alle zehn Widget-Skripte** haben sich geändert, und
> ein Dashboard, das ein zwischengespeichertes Widget-Skript ausliefert,
> behält die alte Fehlerbehandlung.

> **Von 5.0 auf 5.1:** Es sind drei Actions dazugekommen (`links`, `positions`, `portscan`). Ohne „Scan directory" lädt die Karte zwar, aber manuelle Verbindungen und die gespeicherte Knotenanordnung bleiben mit „Unknown action" stehen. `nt-install.sh update` sagt es beim Update dazu, sobald es neue Actions findet; `nt-install.sh check` zeigt die installierte Version und die vorhandenen Widgets.

> **Von 5.2 auf 5.3:** **Keine neuen Actions** — Verzeichnis ersetzen, `chown`, php-fpm neu laden, das war es; „Scan directory" ist hier optional. Zwei Dinge danach:
>
> - **Einmal mit Cache-Umgehung neu laden** (Strg/Cmd + Umschalt + R). Das Bundle hat sich stark geändert; ein normales Neuladen liefert unter Umständen weiter das zwischengespeicherte, und man sieht die alte Oberfläche und wundert sich.
> - **Die Karte folgt jetzt deinem Zabbix-Theme.** Steht im Profil ein dunkles Theme, zeichnet die Karte ab dem ersten Aufruf dunkel. Einen Schalter gibt es nicht — das ist die Absicht. Es wird nichts gespeichert, es ist nichts zu migrieren.

> **Von 5.3.2 auf 5.4.0:** **keine neuen Actions und kein Template-Wechsel** —
> Verzeichnis ersetzen, `chown`, php-fpm neu laden; „Scan directory" ist nicht
> nötig. Einmal mit Cache-Umgehung neu laden, das Bundle hat sich geändert.
> Drei Dinge zur Kenntnis:
>
> - **Ein Gerätepaar mit mehreren Kabeln ist jetzt mehrere Linien**, jede mit
>   eigenen Ports und Zählern, herausgezoomt zu einer Linie mit `×N`
>   gebündelt. *View → All parallel links: off* bleibt bei einer Linie je Paar.
> - **Die erste Aktualisierung meldet alle Bündelmitglieder bis auf eines als
>   neu.** Einmalig, pro Benutzer: die Vergleichsbasis kannte einen Schlüssel
>   je Paar und kennt jetzt einen je Kabel.
> - **Die Widgets laufen auch auf 7.0 LTS**, anders als es hier früher stand.

> **Von 5.3.1 auf 5.3.2:** **keine neuen Actions und kein Template-Wechsel** — Verzeichnis ersetzen, `chown`, php-fpm neu laden; „Scan directory" ist nicht nötig. Einmal mit Cache-Umgehung neu laden, das Bundle hat sich geändert. Zwei Dinge zur Kenntnis, beide ohne Handlungsbedarf:
>
> - **Der Ghost-Schalter hat jetzt drei Stufen:** aus, nur Netzgeräte, alle. Wer ihn an hatte, landet auf *alle* und sieht genau das, was er vorher sah; ein Klick weiter bleiben nur Switches, Router, Access Points und Geräte, die nichts über sich sagen.
> - **Zwei neue Host-Tags stehen bereit:** `nt:uplink=<host>:<port>` für Geräte, die keinen Nachbarn melden können, und `nt:lldp=<name>` für Hosts, deren Name auf dem Draht von dem in Zabbix abweicht. Wer sie nie setzt, merkt nichts davon.

> **Von 5.3.0 auf 5.3.1:** wieder **keine neuen Actions** — Verzeichnis ersetzen, `chown`, php-fpm neu laden; „Scan directory" ist optional. Einmal mit Cache-Umgehung neu laden, das Bundle hat sich geändert. Zwei Dinge außerhalb des Modulverzeichnisses:
>
> - **Ein Template neu importieren: `templates/nt_lldp_snmp_template.yaml`**, mit *Update existing* für Discovery-Regeln und Item-Prototypen. Damit funktioniert die LLDP-Discovery auf Switches, die die TimeMark im Nachbar-Index weglassen (bestätigt: TP-Link JetStream T2600G). An allen anderen Geräten ändert es nichts. Die beiden übrigen Templates sind unverändert.
> - **UniFi über die offiziellen *UniFi Network API*-Templates:** nur deren *Client*-Template trägt `uplink.id`. Für Kanten zwischen Switches, Access Points und Gateway ein abhängiges Item `uplink.id` auf `details.json` mit JSONPath `$.uplink.deviceId` im Template *UniFi Network API - Device* ergänzen — siehe [LLDP-SETUP.md](LLDP-SETUP.md).

### Update per git

Wer lieber dem Repository folgt, als jedes Mal eine ZIP zu laden: das gebaute
Bundle ist eingecheckt, ein Checkout braucht also kein Node.

**Nicht in das Modulverzeichnis klonen.** Es liegt unter dem Web-Root, und ein
`.git`-Verzeichnis dort ist für jeden lesbar, der die URL errät — Konfiguration,
Historie, alles. Stattdessen *außerhalb* klonen und *hinein* exportieren:

```bash
# einmalig
sudo git clone --depth 1 https://github.com/linuser/zabbix-network-topology.git /opt/nt-src

# bei jedem Update — Pfad je nach Layout, siehe Abschnitt 1
UI=/usr/share/zabbix/ui/modules          # oder /usr/share/zabbix/modules
sudo git -C /opt/nt-src pull
sudo git -C /opt/nt-src archive HEAD | sudo tar -x -C "$UI/network_topology" \
  --exclude='widget*' --exclude='tools*' --exclude='tests*' --exclude='templates*' \
  --exclude='screenshots*' --exclude='dashboards*' --exclude='deploy.sh' \
  --exclude='nt-*.sh' --exclude='package*.json' --exclude='eslint*' \
  --exclude='CLAUDE.md' --exclude='ROADMAP.md' --exclude='.gitlab-ci.yml'
sudo chown -R root:root "$UI/network_topology"
sudo systemctl reload php8.2-fpm         # Servicename kann abweichen
```

Die Ausschlüsse stehen absichtlich ausgeschrieben da statt versteckt in einer
`.gitattributes`. Eine frühere Fassung nutzte `export-ignore`, damit
`git archive` den Release-Satz von allein liefert — kürzer zu tippen und eine
Falle: GitHubs Quelltext-Tarball und der „Download ZIP"-Knopf werden ebenfalls
mit `git archive` erzeugt. Beitragende bekamen also ein Repository ohne
`tests/` und ohne `tools/`, und ein CI-Job in einem Container ohne git holte
sich still denselben verstümmelten Baum. Eine ausgeschriebene Liste ist länger
und tut nur, was dasteht.

Das `--exclude='widget*'` steht da, weil die Widgets **eigene Module** mit
eigenem Zielverzeichnis sind; die entweder aus den Release-ZIPs installieren
oder auf demselben Weg nach `$UI/network_topology_widget` und so weiter
entpacken.

Statt `main` zu folgen, lässt sich mit
`git -C /opt/nt-src checkout v5.4.0` auf ein Release festnageln.

### Umstieg von 4.x auf 5.0

In 5.0 ist der `_v6`-Suffix aus allen Bezeichnern entfallen — das Verzeichnis heißt jetzt `network_topology` statt `network_topology_v6`. **Das alte Verzeichnis muss weg**, sonst registriert Zabbix beide Module und der Menüeintrag erscheint doppelt:

Am sichersten mit dem Uninstaller — er kennt die alten Namen, verschiebt statt zu löschen und lässt fremde Module in Ruhe:

```bash
./nt-uninstall.sh --dry-run     # erst ansehen
./nt-uninstall.sh
```

Von Hand geht es auch, dann aber **vorher nachsehen, was wirklich dort liegt**:

```bash
# Pfad je nach Layout — siehe Abschnitt 1, "wo liegt modules/ bei dir?"
cd /usr/share/zabbix/ui/modules      # oder /usr/share/zabbix/modules
grep -l '"id".*network_topology' */manifest.json     # zeigt ALLE Verzeichnisse des Moduls
sudo rm -rf network_topology_v6 network_topology_v6_widget \
            network_topology_v6_health_widget network_topology_v6_table_widget
```

Der `grep` ist nicht überflüssig: Bei einer Handinstallation wird gern das **Quellverzeichnis** als Name genommen — `widget_health/` statt `network_topology_v6_health_widget/`. Beide deklarieren dann dieselbe Modul-ID, und Zabbix registriert **keines** von beiden. Auf einer realen Instanz genau so vorgefunden; von vier Modulen standen nur zwei in der Datenbank, ohne jede Fehlermeldung.

Danach normal installieren (Schritt 1–3) und **Scan directory** ausführen; die alten Einträge verschwinden dabei von selbst.

Zwei Dinge musst du danach von Hand nachziehen:

- **Dashboard-Kacheln.** Die Widget-IDs sind Teil des Dashboards; Zabbix kennt den alten Typ nicht mehr und blendet die Kacheln aus. Einmalig neu hinzufügen und konfigurieren — das Dashboard selbst bleibt intakt.

  Wer das vermeiden will, findet im [CHANGELOG](../CHANGELOG.md) unter „Optional: Dashboards per SQL erhalten" ein `UPDATE`-Skript, das die Bezeichner direkt in der Datenbank umschreibt. **Auf diesem Weg entfallen auch Schritt 2 und 3**: die Module bleiben aktiviert, „Scan directory" ist nicht nötig, und die Kacheln bleiben stehen. Nachgefahren auf zwei unabhängigen Installationen, davon eine auf PostgreSQL.
- **Lesezeichen.** Die Ansicht liegt jetzt unter `zabbix.php?action=network.topology.view`.

Alles Nutzerseitige bleibt erhalten. Kartenanordnung und manuelle Links liegen serverseitig — an `module.config` und am Benutzerprofil, nicht am Modulnamen. Pins, Notizen, Filter-Presets und Toolbar-Einstellungen liegen im `localStorage`, dessen Schlüssel nie an den Modulnamen gebunden waren. Host-Tags (`nt:parent`) sind ohnehin unberührt.

## Kompression — eine Empfehlung, keine Vorgabe

**Das Modul ändert daran nichts, und niemand muss es tun.** Es steht hier,
weil es messbar ist und weil die Zahlen uns überrascht haben; was mit deinem
Webserver geschieht, ist deine Entscheidung.

Eine Karte mit 1000 Hosts ist rund **1,2 MB JSON** und lädt alle zwei Minuten
je Betrachter neu. Am Lasttestfeld gemessen: **gzip macht daraus 73 KB, Faktor
17**. Der Diag-Tab misst dasselbe für deine Installation an deiner eigenen
Karte — glauben muss man das hier also nicht.

**Gefunden haben wir keine fehlende Einstellung, sondern eine unvollständige
Liste.** Die offiziellen Zabbix-Container haben gzip bereits an — für
`text/plain`, `text/css` und `application/x-javascript`. Zwei Dinge fallen
durch:

- **`application/json` steht gar nicht in der Liste**, die Kartenantwort wird
  also nie komprimiert.
- **`application/x-javascript` ist der veraltete MIME-Typ.** Moderne nginx
  liefern `.js` als `application/javascript` aus, Skriptdateien werden also
  ebenfalls nicht erfasst — das betrifft Zabbix' eigenen `jsLoader.php` (rund
  1 MB je Seitenaufruf) und `cytoscape.min.js` (357 KB) genauso wie das Bundle
  dieses Moduls.

Die beiden Typen zu ergänzen ist die ganze Änderung:

```nginx
gzip_types application/json application/javascript text/javascript;
```

```apache
AddOutputFilterByType DEFLATE application/json application/javascript text/javascript
```

**Worüber nachzudenken lohnt, ist der Ort.** Bei einer Paketinstallation
gehört es in die eigene nginx- oder Apache-Konfiguration. **Im Container nicht
die Dateien darin ändern** — die sind mit dem nächsten Image weg. Der
vorgesehene Haken `includes/user.conf` des Images hilft hier auch nicht: er
wird im *main*-Kontext eingebunden, und `gzip_types` ist nur in `http`,
`server` oder `location` gültig. Bleiben eine Datei, die nach
`/etc/nginx/http.d/` gemountet wird, oder — meist einfacher und ohnehin
vorhanden, wo TLS woanders endet — der vorgelagerte Reverse Proxy.

**Im lokalen Netz merkt man von all dem nichts.** 1,2 MB bei Gigabit sind rund
10 ms. Es zählt dort, wo Monitoring tatsächlich angesehen wird: über VPN, aus
dem Homeoffice, vom Mobilgerät. Bei 10 Mbit/s wird aus 1,2 MB eine Sekunde,
bei 2 Mbit/s fünf — mehr, als im Modul selbst irgendwo zu holen wäre.

Das Modul komprimiert seine Antworten bewusst **nicht** selbst.
`ob_gzhandler` oder `gzencode()` gingen und würden `Content-Length` und
Caching an Stellen brechen, an denen niemand die Ursache sucht. Komprimieren
gehört in den Webserver.

## Deinstallation

```bash
./nt-uninstall.sh --dry-run     # zeigt nur, was passieren würde
./nt-uninstall.sh               # entfernt Hauptmodul + alle Widgets
```

Das Skript **verschiebt** die Verzeichnisse nach `/var/backups/nt-uninstall-<datum>/`, statt sie zu löschen, und nennt am Ende den Befehl zum Zurückholen. Es fasst nur Verzeichnisse an, deren `manifest.json` eine `network_topology`-ID trägt — ein fremdes Modul, das zufällig `widget/` heißt, bleibt liegen. Alte `_v6`-Verzeichnisse aus 4.x nimmt es mit.

Danach in der UI **Administration → General → Modules → Scan directory**. Erst dann verschwinden die Modul-Einträge aus der Datenbank — und mit ihnen die **geteilten** Links und Positionen, die als `module.config` an der Modul-Zeile hängen.

Von Hand geht es genauso: Modul in der UI auf **Disabled**, Verzeichnisse löschen, php-fpm reloaden, *Scan directory*.

**Was liegen bleibt.** Die **persönliche** Ebene hängt nicht an der Modul-Zeile, sondern im Benutzerprofil, und überlebt jede Deinstallation:

```sql
DELETE FROM profiles WHERE idx = 'web.network_topology.manual_links';
DELETE FROM profiles WHERE idx = 'web.network_topology.positions';
```

`./nt-uninstall.sh --purge` erledigt das nach Rückfrage — es zeigt vorher, wie viele Zeilen wie viele Benutzer betrifft.

**Was das Skript bewusst nicht anfasst:** die Host-Tags (`nt:parent`, `nt:icon`, …), die importierten Templates, den Cron für `topo-change-sender.sh` und den dafür angelegten Monitoring-User. Das sind selbst angelegte Daten — `nt:parent` beschreibt deine Infrastruktur, nicht das Modul. Das Skript zählt sie auf und gibt das SQL aus, ausführen musst du es selbst. Pins, Notizen und Filter-Presets liegen im `localStorage` der jeweiligen Browser und lassen sich serverseitig ohnehin nicht entfernen.

## Troubleshooting

| Symptom | Ursache / Lösung |
|---|---|
| `Unit php8.3-fpm.service not found` | Dein php-fpm heißt anders. `systemctl list-units --type=service \| grep -i fpm` zeigt den echten Namen (Debian 12 → `php8.2-fpm`, RHEL → `php-fpm`). |
| `curl: (7) Failed to connect … after 1 ms` | Firewall blockt ausgehend TCP/443. ZIP auf einem Arbeitsplatz laden und per `scp` übertragen — oder `deploy.sh` nutzen (braucht kein Server-Internet). |
| Modul erscheint nicht in der Liste | Verzeichnis heißt nicht exakt `network_topology`, oder falsche Rechte/Owner. Auf **RHEL/Rocky/Alma** zusätzlich `sudo restorecon -Rv …` (SELinux). |
| „Loading topology…" bleibt / leerer Bereich | Browser-**Console** öffnen (F12). Häufigste Ursache in gehärteten Setups: eine **Content-Security-Policy**. Ab v4.30.0 (Bundle) reicht `script-src 'self'`; es werden echte Stacktraces (Datei + Zeile) angezeigt. |
| Weathermap färbt Edges nicht | Kein `ifSpeed`/`ifHighSpeed`-Item auf den Hosts → SNMP-Interface-Monitoring nötig. |
| Keine Switch-Frontblende (Faceplate) im Detail-Panel | Die Faceplate wird nur für Hosts gezeichnet, die das Modul als **Switch** typisiert. Steht im Detail-Panel ein anderer *Type* (z. B. *Server*), wurde das Gerät nicht erkannt — mit dem Host-Tag **`nt:icon` = `switch`** erzwingen (überstimmt die Auto-Erkennung). Danach noch leer? Die Faceplate entsteht aus **Per-Port-Interface-Items** (`ifOperStatus`/`ifType` je ifIndex); ein Host mit nur Aggregat-/Traffic-Items (keine ifTable) hat keine Ports zum Zeichnen — ein SNMP-Interface-Template verlinken. |
| „Unknown action …" (Wartung/Forecast) | Nach dem Update „Scan directory" vergessen. |

---

**Projektseite / project site: [zabfox.de](https://zabfox.de)** · **Repo + Issues: [github.com/linuser/zabbix-network-topology](https://github.com/linuser/zabbix-network-topology)**

*Lizenz / License: **AGPL-3.0-or-later** — © 2026 PlaNet Fox / Alexander Fox. Siehe / see [LICENSE](../LICENSE) & [README](../README.md).*
