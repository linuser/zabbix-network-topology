# LLDP/CDP-Topologie einrichten — Network Topology für Zabbix

Wie das Modul LLDP/CDP-Daten in **Kanten** verwandelt, und was man dafür auf
Switches, auf Clients und in Zabbix konfigurieren muss.

*[← Documentation index](README.md)*

> **Du siehst Knoten, aber keine Kanten?** Die Antwort steht fast immer hier —
> meist fehlendes LLDP, fehlendes SNMP oder eine Namensabweichung. Der **LLDP-Q tab**
> im Modul meldet je Host, wo es hakt (siehe [Fehlersuche](#why-are-edges-missing-troubleshooting)).

---

## Wie Kanten entstehen (das Denkmodell)

Für jeden Zabbix-Host liest das Modul ein Item, dessen **Wert der/die
Nachbar-Systemname(n)** ist — die LLDP/CDP-Nachbartabelle des Geräts. Für jeden
gemeldeten Nachbarn versucht es, diesen Namen zu **einem anderen Zabbix-Host**
aufzulösen. Gelingt das, wird eine Kante gezeichnet.

> **Kante A–B = „Die Nachbartabelle von A nennt B — und B ist ein überwachter
> Host mit passendem Namen."**

Zwei Folgen, die man kennen sollte:

- **Beide Endpunkte müssen überwachte Zabbix-Hosts sein.** Ein Nachbar, der nicht
  in Zabbix steht, erzeugt keine Kante — es sei denn, du schaltest
  [Geisterknoten](#the-five-tools) ein, die ihn als Platzhalter zeichnen, damit
  die Lücke wenigstens sichtbar ist.
- **Der Meldende braucht eine abfragbare Nachbartabelle.** Ein Gerät, das LLDP
  nur *sendet*, aber die Nachbartabelle nicht vorhält oder sie nicht über SNMP
  bereitstellt, **meldet selbst keine Nachbarn** → von ihm gehen keine Kanten
  aus. Es taucht nur auf, wenn seine Nachbarn *es* melden.

### Wenn der Nachbar eine MAC-Adresse statt eines Namens ist

Manche Geräte antworten mit der **Basis-MAC** des Nachbarn statt mit seinem Namen.
Aruba-Switches tun das im CDP-Cache: dasselbe Kabel erscheint zweimal, einmal als
Name über LLDP und einmal als `00 11 22 AA BB 01` über CDP.

Ab 5.3.2 erkennt das Modul diese Form, hält sie zusammen und normalisiert sie, so
dass die drei Schreibweisen `00 11 22 AA BB 01`, `00:11:22:AA:BB:01` und
`0011.22aa.bb01` ein Gerät sind. Vorher wurde der Wert am ersten Leerzeichen
abgeschnitten, was zwei Hex-Ziffern übrig ließ — und jedes Gerät, dessen MAC mit
demselben Byte begann, verschmolz zu einem einzigen Knoten.

Es versucht dann, der Adresse einen Namen zuzuordnen, aus bereits vorhandenen
Daten:

- **Gleicher lokaler Port, beide Protokolle.** Nennt das meldende Gerät den
  Nachbarn an diesem Port über das eine Protokoll und gibt über das andere eine
  MAC an, beschreiben beide dasselbe Kabel, also ist es dasselbe Gerät.
- **Chassis-id.** Hat ein anderer Switch diese MAC zusammen mit einem Namen
  gemeldet, der zu einem Host passte, ist die Adresse von da an bekannt.

Beides verweigert das Raten. Zwei offene Zeilen an einem Port oder zwei Hosts, die
eine MAC beanspruchen, und es wird keine Kante gezeichnet. Was ungelöst bleibt,
bleibt ein Geisterknoten, nun mit der vollen Adresse statt zwei Ziffern
beschriftet.

> **Seit 5.5.96 ist die chassis-id typisiert, nicht geraten.** Das Template walkt
> zusätzlich `lldpRemChassisIdSubtype`, das angibt, ob die chassis-id eine MAC (4),
> eine IP (5) oder ein Name (7) ist. Eine chassis-id, die keine MAC ist, wird nicht
> mehr als solche behandelt, kann also keinen Nachbarn fehlauflösen. Hast du das
> Template vor 5.5.96 eingerichtet, **importiere `NT LLDP Neighbors by SNMP` neu**
> (Data collection → Templates → Import, *Update existing*), um die neue
> Walk-Spalte und den Item-Prototyp aufzunehmen — sonst ändert sich nichts.

> **Seit 5.5.97 nutzt das Modul die Management-IP des Nachbarn.** Das Template
> walkt zusätzlich `lldpRemManAddr` (OID-Tabelle …4.2). Ein Nachbar, dessen Name
> und Chassis-MAC sich nicht auflösen, dessen beworbene Management-IP aber zu einem
> überwachten Host passt, wird nun trotzdem mit diesem Host verbunden. Für nicht
> überwachte Nachbarn erscheint die IP im Detail-Panel und im Tooltip, und
> „create host" füllt eine SNMP-Schnittstelle darauf vor (Community
> `{$SNMP_COMMUNITY}`). Es ist ein optionales LLDP-TLV — auf manchen Geräten
> vorhanden (HPE), auf anderen nicht (MikroTik); fehlt es, bedeutet das schlicht
> keine zusätzliche Übereinstimmung. **Importiere `NT LLDP Neighbors by SNMP`
> neu**, um es aufzunehmen.
>
> Die vorgefüllte Schnittstellen-IP ist die Adresse, die der Nachbar über LLDP
> **bewirbt** — sie wird dir im Detail-Panel gezeigt, bevor du den Host anlegst,
> und wie ein von Hand gewählter Wert behandelt, nicht serverseitig gegen die
> Discovery geprüft. Prüfe sie (und die Community) vor dem Speichern. Die
> Host-Anlage selbst braucht das Konfigurationsrollenrecht *Hosts* in Zabbix,
> genau wie das native Host-Formular.

---

## Welche Items das Modul liest

Ein Item wird erkannt, wenn sein **Key** eines davon enthält (Wert =
Nachbar-SysName; eine durch Komma, Zeilenumbruch oder Pipe getrennte Liste
mehrerer Nachbarn ist in Ordnung):

| Key contains | Source |
|---|---|
| `lldpRemSysName` | **LLDP** (IEEE 802.1AB) — SNMP-Standard, OID `1.0.8802.1.1.2.1.4.1.1.9` |
| `cdpCacheDeviceId` | **CDP** (Cisco Discovery Protocol) — SNMP |
| `neighbor.sysName` | Generisch / Ubiquiti UniFi (z. B. über Controller-API) |
| `discovery.neighbor` | MikroTik und andere / eigene |
| `uplink.id` (exakter Key) | **UniFi Network API** — Sicht des Controllers, siehe unten |

Der Wert wird an `,`, Zeilenumbruch und `|` aufgeteilt — ein einzelnes Item kann
also die ganze Nachbarliste tragen.

> **Sonderfall UniFi (`uplink.id`):** Ubiquiti stellt die LLDP-Nachbartabelle in
> der Regel **nicht** über SNMP bereit — nur der Controller kennt die Topologie.
> Die offiziellen *UniFi Network API*-Templates stellen sie als Item `uplink.id`
> bereit („an welchem Gerät hänge ich") — aber **nur für Clients**: das
> *Client*-Template holt es per JSONPath `$.uplinkDeviceId` aus `details.json`. Das
> *Device*-Template hat kein solches Item, also bleiben Switches, Access Points und
> das Gateway unverbunden, bis du selbst eins hinzufügst: ein abhängiges Item
> `uplink.id` auf `details.json` mit JSONPath **`$.uplink.deviceId`** — die API
> verschachtelt das Feld für Geräte. So oder so ist der Wert die **Geräte-UUID** des
> Uplinks, und weil die Site-Discovery ihre Hosts nach genau dieser UUID benennt,
> löst gewöhnliches Namens-Matching ihn zum richtigen Host auf. Die Quelle
> erscheint im LLDP-Q tab als `unifi`.
>
> Zwei Einschränkungen, die man kennen sollte: es ist die **Sicht des Controllers**,
> kein Geräteprotokoll (fällt der Controller aus, veraltet die Topologie). Und es
> funktioniert nur, solange Hosts **nach der UUID benannt** sind — benennt deine
> Discovery sie anders, greift das Matching nicht. `uplink.rx` / `uplink.tx`
> (Verkehr je Link) werden vom Modul derzeit **nicht** ausgewertet.

### Optional, aber lohnenswert: echte Portnamen

Hat ein Host zusätzlich eines davon je Schnittstelle, beschriftet die Karte den
**lokalen** Port mit seinem Namen statt mit dem bloßen Index:

| Key contains | Used as |
|---|---|
| `ifName` | erste Wahl — `Gi1/0/24` |
| `ifDescr` | zweite Wahl |
| `ifAlias` | dritte Wahl — oft das Patchpanel-Label, das jemand eingetippt hat |

Ohne sie bricht nichts; der Port heißt dann schlicht `24`. Zwei Dinge bringen sie
dir:

- **Ein umgestecktes Kabel wird lesbar.** Das Modul vergleicht Ports über
  `ifIndex`, was stabil ist, aber es *zeigt* dir den Namen — „Gi1/0/24 → Gi1/0/7"
  sagt mehr als „24 → 7".
- **Die Gegenseite bekommt Messwerte.** Portnamen werden normalisiert (`Gi1/0/1` ↔
  `GigabitEthernet1/0/1`), und diese Übereinstimmung bringt Verkehr, Fehler und
  Discards zu Links, die sonst nur die Zahlen des meldenden Endes hatten. Das
  Edge-Panel markiert einen solchen Link als am Port gemessen statt aus
  Host-Summen geschätzt.

Beachte, dass `ifAlias` freier Text vom Gerät ist — er wird für die Anzeige
gekürzt und, wie jede Nachbar-Zeichenkette, nie vertraut.

**Stock-Cisco-IOS-Template, keine `ifName`-Items?** Zabbix' offizielles *Cisco IOS
by SNMP*-Template erzeugt keine `ifName`/`ifDescr`/`ifAlias`-Items — es keyt
Schnittstellen als `net.if.status[ifOperStatus.<ifIndex>]` und trägt den Portnamen
nur im **Item-Namen** (`Interface Gi1/0/24(...): ...`, aus dem `{#IFNAME}` der
Interface-LLD). Das Modul liest den Namen dort als Rückfall, also bekommen solche
Hosts Portnamen — und die dadurch ermöglichte Auflösung des Ports der Gegenseite —
ohne dass du zusätzliche `ifName[<ifIndex>]`-Items hinzufügen musst. Die oben
genannten benannten Quellen gewinnen weiterhin, wo es sie gibt; dies füllt nur für
Hosts auf, die keine haben.

---

## Was du tun musst

### 1. Auf Switches / Routern / Firewalls
- **LLDP einschalten** (`lldp run` global, plus je Schnittstelle, wo nötig). Cisco:
  **CDP ist standardmäßig an**.
- **SNMP einschalten** (v2c/v3), damit Zabbix die LLDP-MIB (`lldpRemSysName`) oder
  die CDP-MIB lesen kann.

### 2. Auf Clients / Servern
- **`lldpd` installieren** (`apt install lldpd` / `pkg install lldpd`). Der Server
  kündigt sich dann an → der Switch führt ihn **namentlich** statt nur mit einer MAC,
  und die Kante Switch↔Server erscheint.
- **Hostname = Zabbix-Hostname.** Der angekündigte SysName muss zum Zabbix-Host
  passen (siehe unten).
- **Windows** sendet LLDP meist nicht von sich aus → dort leisten die Switch-Seite
  plus Namens-/IP-Matching die Arbeit.

### 3. In Zabbix
- **SNMP-LLD** auf dem Switch: die `lldpRemSysName`-Tabelle entdecken →
  Item-Prototyp `lldpRemSysName[{#SNMPINDEX}]` (ein Item je Nachbar). Viele
  **Hersteller-Templates liefern das bereits mit** — prüfe zuerst *Latest data* auf
  `lldpRemSysName`-Items.
- **Schlüsselfertig:** importiere [`nt_lldp_snmp_template.yaml`](https://raw.githubusercontent.com/linuser/zabbix-network-topology/main/templates/nt_lldp_snmp_template.yaml)
  und verknüpfe es mit SNMP-Switches — es bringt LLDP **und** Cisco-CDP-Discovery
  einsatzbereit mit (Makros `{$NT.LLDP.INTERVAL}` / `{$NT.LLDP.DISCOVERY.INTERVAL}`).

  Es ist **nicht** im Modul-ZIP: das Modulverzeichnis ist über den Web-Root
  öffentlich erreichbar, und dort gehört nur Laufzeitcode hin. Hole es direkt:

  ```bash
  curl -fLO https://raw.githubusercontent.com/linuser/zabbix-network-topology/main/templates/nt_lldp_snmp_template.yaml
  ```
- **Nach dem Verknüpfen nicht auf die Karte schauen — auf die Discovery schauen.**
  Das ist mit Abstand der häufigste Grund für „LLDP funktioniert nicht":

  | Macro | Default | Means |
  |---|---|---|
  | `{$NT.LLDP.DISCOVERY.INTERVAL}` | **3h** | wie lange es dauern darf, bis Nachbarn *gefunden* werden |
  | `{$NT.LLDP.INTERVAL}` | **1h** | wie lange, bis ihre Werte *aktuell* sind |

  Template verknüpfen, Karte neu laden, nichts sehen und schließen, es funktioniere
  nicht: verständlich, aber voreilig. Zabbix hat schlicht noch nicht gefragt.
  Erzwinge es:

  > *Data collection → Hosts → \<switch\> → **Discovery rules** → **LLDP neighbor
  > discovery** → **Execute now***

  Dann *Latest data* nach `lldpRemSysName` filtern. **Erst wenn dort Werte stehen,
  kann das Modul Kanten zeichnen** — vorher ist die Karte zwangsläufig leer, und
  kein Neuladen des Moduls ändert daran etwas.

  Bei vielen Switches: die Regel lässt sich in der Hostliste über mehrere Hosts
  hinweg auswählen und in einem Rutsch ausführen.
- **Namens-Matching ist der Knackpunkt.** Das Modul löst einen Nachbarnamen in
  dieser Reihenfolge auf:
  1. exakter **Host-/sichtbarer Name** (Groß-/Kleinschreibung egal)
  2. **IP-Adresse**
  3. bereinigter Name (Hersteller-Suffixe wie `(Serial)` entfernt)
  4. Reverse-DNS-Muster `ip-10-0-0-5` → extrahierte IP
  5. **eindeutiger** Kurzname (erster Teil vor dem `.`)

  → Best Practice: **Zabbix-Hosts so benennen, wie die Geräte benannt sind** (oder
  die SNMP-Schnittstellen-IP passend setzen). Mehrdeutige Kurznamen (mehrere Hosts,
  die sich einen Kurznamen teilen) erzeugen **keine** Kante — sie landen im LLDP-Q
  tab als *ambiguous*.
- **Port-Labels an beiden Enden** (optional, seit v4.35): der *lokale* Port kommt
  aus der Klammer des Item-Keys (`lldpRemSysName[0.24.1]` → mittlere Zahl = lokaler
  Port; `lldp.rem.sysname[eth0]` → `eth0`), der *entfernte* Port aus
  `lldpRemPortId` / `lldpRemPortDesc`, die denselben SNMPINDEX tragen (PortDesc
  bevorzugt — PortId kann eine MAC sein). Mehr unter
  [port-to-port](#port-to-port--per-link-weathermap).

> **Arista EOS / Mellanox Onyx / Cumulus: die lokale Portnummer ist nicht der
> ifIndex (seit 5.6.10, #31).** Auf den meisten Switches entspricht die mittlere
> Zahl des Nachbar-Index dem IF-MIB-ifIndex, also keyt das Modul die Zähler und den
> Status des Ports direkt darüber. Diese drei NOS-Familien tun das **nicht**: der
> LLDP-Agent vergibt seine eigene `lldpLocPortNum`, also ist z. B. lokaler Port `13`
> nicht ifIndex `13` — und falls zufällig `Vlan13` existiert, bindet der Link dieses
> SVI statt des physischen `Ethernet3/1`, zeigt die Zähler des SVI und verpasst den
> Down-Zustand des Ports. Abhilfe: das optionale
> [`nt_lldp_local_ports_snmp.yaml`](https://raw.githubusercontent.com/linuser/zabbix-network-topology/main/templates/nt_lldp_local_ports_snmp.yaml)
> (*NT LLDP Local Ports by SNMP*) auf den betroffenen Hosts verknüpfen. Es walkt die
> `lldpLocPortTable`; das Modul löst dann jeden lokalen Port über die eigenen
> Schnittstellennamen des Hosts zu seinem echten ifIndex auf (typisierte Port-ID
> zuerst, Beschreibung als eindeutiger Rückfall, ungelöst, wenn sie sich
> widersprechen). Es braucht die Schnittstellennamen ebenfalls (ifName/ifDescr oder
> den `{#IFNAME}`-Rückfall von oben). Auf Switches, wo die Zahl bereits dem ifIndex
> entspricht, brauchst du nichts davon — verknüpfe das Template nur, wo die beiden
> auseinandergehen.

---

## Herstellermatrix — was erzeugt Kanten?

Nicht jedes Gerät gibt seine Nachbartabelle über SNMP heraus. Grobe Orientierung
(im Zweifel mit dem [Test unten](#the-test-that-settles-it) prüfen):

| Vendor / line | SNMP + LLDP neighbour table? | For the module | Note |
|---|---|---|---|
| **HP Aruba** (AOS-Switch / AOS-CX) | ✓ full | **works** | Standard-LLDP-MIB. Der CDP-Cache antwortet mit der **MAC** des Nachbarn statt seinem Namen; ab 5.3.2 löst das Modul das zurück zum Host auf (siehe oben) |
| **HP ProCurve** (older, e.g. 2500) | ⚠ partly send-only | limited | ältere Serien senden LLDP, halten aber teils **keine** abfragbare Nachbartabelle vor |
| **TP-Link Omada / JetStream** (*managed*) | ✓ | **works** | vollwertiges NOS mit SNMP + LLDP-MIB. Manche Modelle (bestätigt: T2600G-28TS, HW v4) lassen die TimeMark im Nachbar-Index weg; das mitgelieferte Template behandelt das **ab 5.3.1** — frühere Versionen entdeckten auf solchen Switches gar keine Items (issue #15) |
| **TP-Link Easy Smart** (TL-SG2008P, …E) | ✗ no SNMP | **no edges** | der „dumb switch"-Fall → manuell hinzufügen |
| **TP-Link unmanaged** | ✗ | invisible | Geräte erscheinen direkt verbunden, der Switch fehlt |
| **Ubiquiti EdgeSwitch / EdgeMax** | ✓ mostly | **works** | EdgeOS, brauchbares SNMP |
| **Ubiquiti UniFi** (USW/UDM) | ✗ SNMP answers, but **no** LLDP-MIB | **works via API** | Geprüft an einer UDM Pro (UniFi OS) und einem USW-Switch: SNMP antwortet, `lldpRemSysName` liefert auf beiden *No Such Object*. LLDP liegt stattdessen im Controller. Die offiziellen *UniFi Network API*-Templates melden `uplink.id` **nur für Clients** — für Kanten zwischen Geräten füge dem *UniFi Network API - Device*-Template ein abhängiges Item `uplink.id` auf `details.json` mit JSONPath `$.uplink.deviceId` hinzu. Das Modul liest es direkt |
| **Cisco** (IOS/NX-OS) | ✓ | **works** | CDP standardmäßig an, LLDP opt-in (`lldp run`) |
| **Huawei** (VRP, e.g. S5700) | ✓ | **works** | bestätigt an einem S5700 in einem Produktivnetz. VRP beantwortet die Standard-LLDP-MIB — aber die Standard-SNMP-View kann sie verbergen, siehe unten. Das offizielle *Huawei VRP by SNMP*-Template sammelt die Nachbartabelle **nicht** |
| **MikroTik** (RouterOS) | ✓ walks only | **works** | bestätigt an einem CRS326-24S+2Q+ (RouterOS 7.22): die LLDP-MIB beantwortet Walks, aber exakte Instanz-GETs liefern `noSuchObject` — siehe unten |

**Hersteller fehlt oder eine Zeile sagt „unverified"?** Beides sind Lücken, keine
Entscheidungen. Ein Befehl auf deinem Gerät klärt eine Zeile —
[das Skript](#or-let-a-script-tell-them-apart) druckt einen fertigen Bericht, und
es gibt ein Formular dafür: [report a device](https://github.com/linuser/zabbix-network-topology/issues/new?template=device_report.yml). Ein
**negatives** Ergebnis zählt genauso viel: „✗ no queryable neighbour table" erspart
dem Nächsten den Nachmittag, den du gerade aufgewendet hast.

> **Huawei: der Fall, der das häufigste Missverständnis zeigt.** Gemeldet aus einem
> Produktivnetz mit S5700-Switches: LLDP auf den Geräten aktiv, Namen passend, und
> trotzdem ein Kreis ohne eine einzige Kante. Kein Modulfehler — die Kette hat drei
> Glieder, und das mittlere fehlte:
>
> ```
> switch (LLDP on)  →  Zabbix items  →  this module
> ```
>
> Das Modul spricht **kein SNMP**. Es liest Items. Das offizielle *Huawei VRP by
> SNMP*-Template erzeugt keine für die LLDP-Nachbartabelle, also fragt Zabbix den
> Switch nie danach. Dasselbe gilt für die Stock-Cisco- und HP-Templates: LLDP auf
> dem Gerät einzuschalten ist nur die halbe Arbeit — ohne
> `nt_lldp_snmp_template.yaml` (oder eigene Items) bleibt die Karte leer.
>
> **Geklärt, an einem Gerät.** Der Melder verknüpfte `nt_lldp_snmp_template.yaml`,
> ließ die Discovery laufen — und die Kanten erschienen. VRP beantwortet die
> IEEE-Standard-LLDP-MIB doch; die Zeile oben ist jetzt ein Messwert, keine
> Erwartung.
>
> **Aber ein Schritt mehr war nötig, und er ist leicht zu übersehen.** Auf seinen
> Switches waren die LLDP-OIDs gar nicht in der SNMP-View: `snmpwalk` lieferte
> nichts, während LLDP nachweislich lief. VRP bringt eine eingeschränkte
> Standard-View mit, und was nicht in der View steht, existiert aus Sicht von SNMP
> nicht. Zwei Befehle beheben es:
>
> ```
> snmp-agent mib-view include iso-view iso
> snmp-agent community read <SNMP_COMMUNITY> mib-view iso-view
> ```
>
> Das ist im Prinzip nicht Huawei-spezifisch — jedes Gerät mit eingeschränkter
> SNMP-View verhält sich genauso. Es sieht genau aus wie „der Switch kann kein
> LLDP", weshalb es in den ersten Test gehört, nicht ins Kleingedruckte.
>
> Quelle: [Issue #2](https://github.com/linuser/zabbix-network-topology/issues/2),
> vom Melder am 2026-08-31 bestätigt.

> **MikroTik: gemessen, und es hat das Template geändert.** Diese Zeile las sich ab
> dem Tag, an dem sie geschrieben wurde, „unverified", weil nie jemand bestätigt
> hatte, was RouterOS tut. Jetzt wissen wir es, von einem CRS326-24S+2Q+ auf
> RouterOS 7.22: der Agent **beantwortet Walks** auf dem LLDP-Teilbaum und liefert
> `noSuchObject` für **exakte Instanz-GETs** auf genau den Zeilen, die ein Walk
> eben gedruckt hat.
>
> Das ist keine MikroTik-Kuriosität, es ist der Grund, warum sich das mitgelieferte
> Template geändert hat. Zabbix-LLD nutzt einen Walk (also funktionierte die
> Discovery immer), während die alten Item-Prototypen exakte GETs nutzten — so ging
> jedes entdeckte Item dauerhaft unsupported. Seit 5.1.1 pollt das Template ein
> `walk[]`-Master-Item und leitet Discovery und alle Prototypen daraus ab, was den
> GET je Instanz ganz entfernt.
>
> Quelle: [Issue #4](https://github.com/linuser/zabbix-network-topology/issues/4) und der Pull Request, der darauf folgte.

> **UniFi im Detail:** UniFi baut LLDP für seinen *eigenen* Controller, nicht für
> externes SNMP-Polling. In der Praxis ist es noch krasser: auf einer **UDM Pro
> Max** mit aktiviertem SNMP lieferte `sysDescr` **gar nichts** (v1 *und* v2c,
> Community `public`) — obwohl das Gerät auf Pings antwortete. Der SNMP-Schalter in
> der Network-App aktiviert SNMP auf den *adoptierten Geräten*, nicht auf der Konsole
> selbst; und Ubiquiti fährt SNMP seit Jahren zurück. Baue also nicht auf einem
> LLDP-Walk gegen UniFi.
>
> Erneut gemessen im September 2026 an einer UDM Pro und einem UniFi-Switch: mit in
> der Network-Anwendung aktiviertem SNMP antworten beide — aber `lldpRemSysName`
> liefert auf beiden *No Such Object*, und auf der UDM Pro auch die Storage-Tabelle
> der HOST-RESOURCES-MIB. SNMPv3 auf der UDM Pro authentifiziert und gewährt dann
> eine leere View. Die SNMP-Einstellung der Konsole selbst hat kein Community-Feld;
> die der Network-Anwendung schon.
>
> **Der Weg, der hält:** die offiziellen **UniFi Network API**-Templates und
> `uplink.id` — siehe den Sonderfall weiter oben. Für Clients reicht es, das Template
> zu verknüpfen. Für Kanten zwischen Geräten muss dem *Device*-Template ein Item
> hinzugefügt werden (`$.uplink.deviceId` auf `details.json`); ohne es schweben die
> Switches unverbunden. Quelle im LLDP-Q tab: `unifi`.

---

## Der Test, der es entscheidet

Nicht raten — **die LLDP-Nachbartabelle per snmpwalk abfragen** und sehen, ob
Namen zurückkommen:

```bash
snmpwalk -v2c -c <community> <switch-ip> 1.0.8802.1.1.2.1.4.1.1.9
```

(`…4.1.1.9` = `lldpRemSysName`.)

- **Namen kommen zurück** → das Modul zeichnet daraus Kanten. ✓
- **Leer / „No Such Object"** → dieser Switch liefert **keine** Kanten über SNMP
  (Easy Smart, UniFi ohne die API, Send-only-Geräte) →
  [manuell hinzufügen](#filling-the-gaps-manually).

> **Vorsicht mit „leer" — es bedeutet drei verschiedene Dinge.** Das Gerät kann
> unerreichbar oder die Community falsch sein (hat nichts mit LLDP zu tun); das
> Gerät kann antworten, aber die LLDP-MIB hinter einer eingeschränkten **SNMP-View**
> verbergen; oder die MIB kann sichtbar sein, nur noch ohne Nachbarn in der Tabelle.
> Diese auseinanderzuhalten ist das, was Nachmittage kostet.

### Oder ein Skript sie unterscheiden lassen

`tools/nt-lldp-probe.sh` fährt alle drei Abfragen, benennt, in welchem der drei
Fälle du bist, und druckt einen Berichtsblock, den du in ein Issue einfügen kannst.
Es ist **nicht im Modul-ZIP** — `tools/` kommt nie unter den Web-Root — also hole es
aus dem Repository:

```bash
curl -fLO https://raw.githubusercontent.com/linuser/zabbix-network-topology/main/tools/nt-lldp-probe.sh
chmod +x nt-lldp-probe.sh
NT_COMMUNITY=<community> ./nt-lldp-probe.sh <switch-ip>
```

Braucht `snmpwalk` (net-snmp). Es liest nur, schreibt nie und **sendet nichts
irgendwohin** — die einzige Verbindung geht zu der IP, die du übergeben hast. Der
Bericht enthält Zählwerte, keine Nachbarnamen, und nie die Community-Zeichenkette,
es gibt also vor dem Posten nichts zu schwärzen.

CDP-Äquivalent (Cisco): `1.3.6.1.4.1.9.9.23.1.2.1.1.6` (`cdpCacheDeviceId`).

---

## Port-zu-Port & Weathermap je Link

Seit **v4.35** trägt jede LLDP-Kante nicht nur den *lokalen* Port des meldenden
Switches, sondern auch den **entfernten Port** am Ende des Nachbarn — und, wo die
Daten es hergeben, die **gemessene** Auslastung des physischen Links
(Weathermap-Modus) statt einer aus Host-Verkehrssummen abgeleiteten Schätzung.

**Was das Modul dafür liest** (das mitgelieferte Template bringt es automatisch):

| Item key | OID | Purpose |
|---|---|---|
| `lldpRemPortId[{#SNMPINDEX}]` | `1.0.8802.1.1.2.1.4.1.1.7` | entfernter Port (kann eine MAC sein, je nach PortIdSubtype) |
| `lldpRemPortDesc[{#SNMPINDEX}]` | `1.0.8802.1.1.2.1.4.1.1.8` | entfernter Port im Klartext — **bevorzugt** für das Label |
| `cdpCacheDevicePort[{#SNMPINDEX}]` | `1.3.6.1.4.1.9.9.23.1.2.1.1.7` | entfernter Port unter CDP |
| `net.if.in[ifHCInOctets.<ifIndex>]` / `…out` | Interface-MIB | Verkehr je Link (Standard-SNMP-Schnittstellenüberwachung) |

Der entfernte Port korreliert über **denselben `{#SNMPINDEX}`** wie der
Nachbar-SysName; der lokale Port ist die mittlere Zahl des LLDP-Index
(`…[TimeMark.LocalPort.RemIndex]`).

**Voraussetzung für die *gemessene* Weathermap** (nicht nur die Labels): der lokale
LLDP-Port muss dem **ifIndex** entsprechen, unter dem der Switch seinen
Schnittstellenverkehr zählt. Auf Aruba/ProCurve ist das 1:1. Wo es nicht
zusammenpasst, bleiben die Port-**Labels** — nur die Kante fällt auf die
Knoten-Gesamt-**Schätzung** zurück (kein Fehler). Zum Prüfen:

```bash
snmpwalk -v2c -c <community> <switch-ip> 1.0.8802.1.1.2.1.4.1.1.7   # lldpRemPortId
snmpwalk -v2c -c <community> <switch-ip> 1.0.8802.1.1.2.1.4.1.1.8   # lldpRemPortDesc
```

Kommen Werte zurück → Port-zu-Port funktioniert. Ob der Index `<LocalPort>` als
`net.if.in[ifHCInOctets.<LocalPort>]` existiert, entscheidet, ob die Auslastung
*gemessen* ist.

> **CDP:** der CDP-`{#SNMPINDEX}` hat zwei Teile (`cdpCacheIfIndex.devIndex`). Das
> Modul nimmt den lokalen Port aus dem *ersten* Teil (= ifIndex) — so funktionieren
> Labels des entfernten Ports **und** gemessene Auslastung je Link auch mit reinem
> CDP.

> **Absolut vs. % Weathermap:** der **%-Modus** der Weathermap normalisiert jede
> Kante gegen ihre Kapazität und ist die konsistente Vergleichsansicht. Die
> Standard-Ansicht **absolut** färbt nach rohem Verkehr — dort sitzen Port-zu-Port-
> Kanten mit einer *gemessenen* Zahl je Link neben Kanten mit einer *geschätzten*
> Knoten-Summe. Zum Vergleichen von Farben zwischen Kanten den %-Modus nutzen.

### Optional: wie lange der Link schon steht

Das Edge-Panel zeigt **Link-Uptime** je Port („up for 12d 4h"), wenn die Daten da
sind. Sie wird **opportunistisch** gelesen — das Modul fügt nichts hinzu, um sie zu
sammeln, und nichts ändert sich, wenn du sie nie einrichtest:

| Item key | OID | Purpose |
|---|---|---|
| `sysUpTime` | `1.3.6.1.2.1.1.3.0` | Geräte-Uptime (TimeTicks) — meist schon gesammelt |
| `ifLastChange[{#SNMPINDEX}]` | `1.3.6.1.2.1.2.2.1.9` | sysUpTime, als die Schnittstelle zuletzt ihren Zustand wechselte |

Die Uptime ist `sysUpTime - ifLastChange`, im Modul berechnet. `sysUpTime` kommt mit
den meisten Interface-Templates mit; `ifLastChange` meist **nicht**, also füge es
deiner eigenen Interface-Discovery hinzu, wenn du die Zahl willst. Das ist eine
Änderung an *deinem* Template, nicht am Modul — das Modul liest sie nur, wo es sie
gibt, also gibt es keinen Re-Import und keine erzwungene Änderung für andere.

### Mehrere Kabel zwischen denselben zwei Geräten (LAG, Bonding)

Seit **v5.4.0** ist jedes Kabel seine eigene Kante. Was entscheidet, ob sie
auseinandergehalten werden können, ist der **lokale Port** jedes Berichts — das ist
die mittlere Zahl des LLDP-Index, also erzeugt ein Switch, der Port-zu-Port-Kanten
erzeugt, auch getrennte Mitglieder. Es muss nichts zusätzlich konfiguriert werden.

Zwei Dinge folgen daraus, und beide sind es wert, sie zu kennen, bevor sie dich
überraschen:

- **Ohne einen brauchbaren lokalen Port** — gar keine Port-zu-Port-Daten, oder
  Nachbarn, die über `nt:parent` oder einen manuellen Link deklariert sind — behält
  das Paar **eine** Kante, wie zuvor. Das sind keine Kabel.
- **Schreibweisen müssen nicht übereinstimmen.** Das eine Ende kann `10101` sagen
  und das andere `GigabitEthernet1/0/1`. Das Modul spaltet ein Kabel darüber nicht
  in zwei: ein Bericht öffnet erst dann ein neues Mitglied, wenn dasselbe Gerät
  jedes bekannte Mitglied über dasselbe Protokoll auf anderen Ports gemeldet hat.
  Die **Anzahl** der Linien ist daher auch bei unvergleichbaren Bezeichnungen
  exakt; was danebenliegen kann, ist, welcher Port der Gegenseite mit welchem Port
  der Nahseite gepaart ist.

Mitglieder-Zähler folgen derselben Regel wie die Weathermap oben: sie existieren,
wo der lokale LLDP-Port dem `ifIndex` entspricht, unter dem der Switch zählt. Wo er
es nicht tut, zeigt das Bundle trotzdem die richtige Anzahl Kabel — es misst sie
nur zusammen statt einzeln.

---

## Warum fehlen Kanten? (Fehlersuche)

### Zuerst: die Frage, die die Suche halbiert

Bevor du im Modul selbst nachsiehst — **gibt es überhaupt LLDP-Items?**
*Monitoring → Latest data*, Filter `lldpRemSysName`:

- **Keine Ergebnisse** → das Problem liegt **vor** dem Modul, in Zabbix oder auf dem
  Gerät. Weiter bei [„Was du tun musst", Schritt 3](#3-in-zabbix) — meist fehlt das
  Template oder die Discovery ist noch nicht gelaufen (Default **3h**, mit *Execute
  now* erzwingen).
- **Ergebnisse, aber die Karte bleibt leer** → das Problem ist das
  **Namens-Matching**. Weiter mit dem LLDP-Q tab unten.

Diese eine Minute spart den Großteil der Fehlersuche. „Kein Item" und „Item passt
zu keinem Host" sehen im Modul identisch aus — ein Kreis ohne Kanten — haben aber
nichts miteinander zu tun.

### Dann: der LLDP-Q tab

Öffne den **LLDP-Q tab** im Modul — er meldet je Host:

- **matched** — Nachbar sauber zu einem Host aufgelöst ✓
- **unmatched** — der Nachbarname löst sich zu **keinem** Host auf
- **ambiguous** — der Kurzname (oder eine geteilte private IP) passt zu **mehreren**
  Hosts → keine Kante (Raten wäre schlechter). Eine Ausnahme: sitzt genau **einer**
  dieser Kandidaten hinter demselben **Proxy** wie das meldende Gerät, wird der
  genommen — ein LLDP-Nachbar steht physisch direkt neben dem Meldenden, also fast
  sicher am selben Standort. Mehrere am selben Proxy, oder ein server-überwachter
  Meldender, bleiben ambiguous.

Häufigste Ursachen:

| Symptom | Cause | Fix |
|---|---|---|
| Host zeigt `matched: 0` | Switch hält keine Nachbartabelle (Easy Smart, Send-only, kein SNMP) | snmpwalk-Test; bei Bedarf manuell hinzufügen |
| Nachbar *unmatched* | angekündigter SysName ≠ Zabbix-Hostname | Hosts umbenennen / die SNMP-IP passend setzen |
| Server erscheint nie als Nachbar | kein `lldpd` auf dem Server | `lldpd` installieren |
| Nachbar *ambiguous* | mehrere Hosts teilen einen Kurznamen | eindeutige (FQDN-)Namen verwenden |
| gar keine LLDP-Items | kein SNMP-LLD / Template ohne LLDP | eine LLD-Regel für `lldpRemSysName` anlegen |
| Template verknüpft, trotzdem keine Items | **Discovery ist noch nicht gelaufen** — Default ist 3h | *Discovery rules → LLDP neighbor discovery → **Execute now*** |
| Hersteller-Template verknüpft, keine LLDP-Items | die offiziellen Templates (Huawei VRP, Cisco IOS, HP) sammeln die Nachbartabelle **nicht** | zusätzlich `nt_lldp_snmp_template.yaml` verknüpfen |
| `snmpwalk` liefert nichts, obwohl LLDP läuft | die OIDs sind nicht in der **SNMP-View** des Geräts | Huawei VRP: `snmp-agent mib-view include iso-view iso` plus `snmp-agent community read <community> mib-view iso-view`. Andere Hersteller: die View entsprechend weiten |

---

## Die Lücken füllen (manuell)

Für alles, was LLDP/SNMP nicht hergibt (Easy-Smart-Switches, Unmanaged-Geräte,
UniFi ohne die API, Send-only-Geräte), bleibt das **Deklarieren von Hand**. Gut
funktioniert ein **LLDP-Backbone plus gezielte manuelle Ergänzungen** — du bekommst
die selbst-aktualisierende Natur von LLDP *und* die Vollständigkeit der Handarbeit.

### Was passiert mit Geräten, die gar nichts melden?

Zwei Fälle, mit unterschiedlichen Wirkungen:

**Ein Unmanaged-Switch ist meist unsichtbar.** Er spricht kein LLDP, reicht die
Frames aber durch, weil er sie nicht verarbeitet. Die Managed-Geräte links und
rechts von ihm sehen daher *einander* und erscheinen direkt verbunden.
Topologisch falsch — aber die Aussage „diese beiden sind verbunden" stimmt
weiterhin.

**Eine Firewall ohne LLDP ist der unangenehmere Fall.** Sie ist überwacht,
erscheint also als Knoten — aber ohne Kanten. Sie sitzt als **Insel** auf der
Karte, obwohl die Hälfte des Verkehrs durch sie läuft.

### Die fünf Werkzeuge

**1. Host-Tag `nt:parent=<hostname>`** — der empfohlene Weg. Setze ein Tag auf den
Host, das das Gerät nennt, an dem er hängt:

```
nt:parent = fw-core
```

Ein gewöhnliches Zabbix-Host-Tag, also **serverseitig** gespeichert und für jeden
Benutzer sichtbar. Gedacht für Trägerbeziehungen (VM→Hypervisor, Container→Node),
aber es funktioniert ebenso gut für „dieser Host sitzt hinter dieser Firewall". Die
Ausfallsimulation behandelt es als **harte Abhängigkeit**: fällt der Parent, fällt
das Kind — unabhängig vom Netzpfad.

**2. Host-Tag `nt:uplink=<hostname>:<port>`** — dieselbe Idee, eine Stufe präziser:

```
nt:uplink = dell-sw-01:Gi1/0/8
```

Nutze es für Geräte, die gar keinen Nachbarn melden können — eine USV, eine PDU,
einen Drucker, eine ältere Kamera. Das Tag zeichnet die Kante **und** hängt die
Zähler genau dieses Ports daran: Verkehr, Fehler, Discards und Link-Geschwindigkeit,
genau wie an einer LLDP-Kante, weil das Modul Schnittstellenzähler ohnehin je
ifIndex vorhält. Am Switch-Ende gemessen — das stumme Gerät hat nichts zu bieten.

**Mehrere Kabel zwischen denselben zwei Geräten?** Füge ein `nt:uplink`-Tag je Kabel
hinzu, jedes mit seinem eigenen Port — sie rendern als parallele Links, jeder trägt
die Zähler seines eigenen Ports:

```
nt:uplink = dell-sw-01:Gi1/0/8
nt:uplink = dell-sw-01:Gi1/0/9
```

Zwei Tags zum selben Nachbarn auf *demselben* Port werden einmal gehalten; ein Tag,
dessen Port eine gemeldete LLDP/CDP-Kante schon abdeckt, vervollständigt diese Kante,
statt eine zweite Linie zu zeichnen. Du kannst also mischen: LLDP zeichnen lassen,
was es sieht, und ein `nt:uplink` nur für das Kabel hinzufügen, das es verpasst.

Der Port kann der ifIndex (`8`) oder sein Name sein (`Gi1/0/8`,
`GigabitEthernet1/0/8`); Schreibweisen werden genauso normalisiert wie ein
gemeldeter Nachbarport. Die Kante nennt ihren Ursprung im Detail-Panel und trägt
eine geringere Konfidenz als eine gemeldete: ein Mensch hat sie angegeben, kein
Gerät hat sie bestätigt. Fängt das Gerät später doch an zu melden, wird die Kante
**vervollständigt**, nicht dupliziert.

**3. Manuelle Links**, direkt im Stern-Modus auf die Karte gezeichnet. Seit 5.0
**serverseitig**, in zwei Ebenen: zeichnet ein **Super admin**, gilt die Kante für
alle. Zeichnet jemand anderes, ist es seine persönliche Notiz — aber sie folgt ihm
über Browser und Rechner hinweg. Beide sind auf der Karte unterscheidbar; die
geteilte ist stärker gestrichelt.
> Das macht manuelle Links auch für eine *geteilte* Topologie nutzbar. Wo ein
> `nt:parent`-Tag besser passt: es ist eine **harte Abhängigkeit** in der
> Ausfallsimulation, während ein manueller Link nur eine Kante auf der Karte ist.
> Für „sitzt hinter dieser Firewall" das Tag; für „hier liegt ein Kabel, das
> niemand meldet" den Link.

**4. Host-Tag `nt:lldp=<name>`** — für den Fall, dass die Karte einen Geist direkt
neben dem Host zeichnet, den er meint:

```
nt:lldp = SW-CORE-OLD
```

Der Name, den ein Gerät über LLDP sendet, und der Name, den es in Zabbix hat, sind
zwei verschiedene Dinge, und sie driften auseinander: ein hier, aber nicht dort
umbenannter Host, ein Inventarname gegen einen Konfigurationsnamen, ein Gerät, das
seinen eigenen Hostnamen nicht kennt. Die Nachbarn melden dann etwas, von dem Zabbix
nie gehört hat. Das Tag deklariert den Namen auf der Leitung, und die
Übereinstimmung löst zu `alias` bei 55 Punkten auf, knapp unter einem exakten
Treffer — die einzige verbleibende Annahme ist die Deklaration selbst.

Wiederholbar, bis zu vier Namen je Host, und die Domain darf von der gemeldeten
abweichen. Ein deklarierter Name verdrängt nie einen echten: passt ein gemeldeter
Name zum technischen oder sichtbaren Namen irgendeines Hosts, gewinnt dieser Host.
Zwei Hosts, die denselben deklarierten Namen beanspruchen, zeichnen nichts und
erscheinen als ambiguous im LLDP-Q tab.

**5. Geisterknoten** decken den umgekehrten Fall ab, den oben unter
[Wie Kanten entstehen](#how-edges-come-to-exist-the-mental-model) genannten: meldet
ein Nachbar ein Gerät, das in Zabbix gar nicht überwacht wird, erscheint es als
gestrichelter Platzhalter (Umschalter in der Toolbar, standardmäßig aus). Das macht
die Lücke **sichtbar**, statt sie verschwinden zu lassen.

### Wichtig für die Ausfallsimulation

Die Simulation kennt **nur die Kanten, die ihr gegeben wurden**. Zwei Dinge folgen
daraus:

- Ein Gerät, das nicht im Graphen ist, kann nicht als Ausfallpunkt simuliert werden.
- Eine von Hand gezeichnete Kante, die nicht der Realität entspricht, macht die
  Simulation **zuverlässig falsch** — sie meldet dann Hosts als „safe", die es
  physisch nicht sind.

Für die Pfade, die wirklich zählen, lohnt sich daher ein Gegencheck: sind diese
Kanten **measured** oder **assumed**?
