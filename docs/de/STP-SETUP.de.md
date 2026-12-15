# Einrichtung der Loop- und Ring-Erkennung — Network Topology für Zabbix

Wie das Modul **physische Schleifen in Ihrer Switch-Fabric** zeigt — redundante
Ringe und die aktiven Symptome einer Schleife, die tatsächlich weiterleitet — und
das eine Template (plus einen optionalen Cron), das Sie hinzufügen, damit es
funktioniert.

*[← Documentation index](README.md)*

**🇬🇧 English**

> Das ist opt-in. Ohne das untenstehende Template zeichnet die Karte schlicht
> keine Ringe und gibt keine Loop-Warnungen aus — sonst ändert sich nichts am
> Modul.

---

## Das gedankliche Modell

Die Karte kennt den **Kabelgraphen** bereits aus LLDP/CDP. Ein redundantes Layout
enthält **Zyklen** — Ringe. Ein Ring ist für sich genommen kein Problem: genau
dafür gibt es Spanning-Tree. Ein Ring ist nur dann gefährlich, wenn **nichts ihn
blockiert**, sodass ein Frame ewig kreisen kann (ein Broadcast-Sturm).

Das Modul tut also zweierlei:

1. **Findet die Ringe** im Kabelgraphen (`rings.js`, nur Frontend). Parallele
   Links / LAGs fallen zu einem logischen Paar zusammen, sodass ein Bündel nicht
   fälschlich für einen Ring gehalten wird.
2. **Klassifiziert jeden Ring** anhand des **Spanning-Tree-Zustands** der Switches
   und dreier aktiver Loop-Symptome, über SNMP aus dem untenstehenden Template
   gelesen.

Es ist bewusst konservativ: Ein Ring wird nur dann *safe* genannt, wenn bewiesen
ist, dass STP ihn irgendwo blockiert, und nur dann *dangerous*, wenn es echte
Belege gibt. Ein Ring, über den das Modul nichts weiß, wird **grau (unknown)**
gezeichnet — niemals ein Fehlalarm.

---

## Das Template

Importieren Sie **`templates/nt_stp_snmp.yaml`** (*Data collection → Templates →
Import*) und verknüpfen Sie **„NT Spanning-Tree by SNMP"** mit Ihren verwalteten
Switches. Alle Items sind **SNMP agent**, mit Ausnahme des einen unten genannten
Trappers.

| Was | Key | Quell-OID | Speist |
|---|---|---|---|
| STP-Port-State-Tabelle (walk) | `nt.stp.walk` | `dot1dStpPortState` + `dot1dBasePortIfIndex` + `dot1dStpPortDesignatedBridge/-Port` + `dot1dBaseBridgeAddress` + `dot1dStpDesignatedRoot` + `dot1dStpRootCost` | Per-Port-STP-Zustand → Ring *safe/blocked*, **der weiterleitende Partner eines Self-Loops auf der Faceplate** und die **Root-Bridge** |
| STP-Topologieänderungen/s | `nt.stp.topchanges` | `dot1dStpTopChanges` (1.3.6.1.2.1.17.2.4.0), Änderung/s | Ring *churn* (Stufe 3a) |
| STP-Root-Bridge-ID | `nt.stp.root` | `dot1dStpDesignatedRoot` (1.3.6.1.2.1.17.2.5.0) | Root-Bridge-Markierung + Detail-Panel |
| STP-eigene Bridge-Adresse | `nt.stp.self` | `dot1dBaseBridgeAddress` (1.3.6.1.2.1.17.1.1.0) | wird mit der Root-ID verglichen, um festzustellen, ob *dieser* Switch die Root ist |
| STP-Pfadkosten zur Root | `nt.stp.rootcost` | `dot1dStpRootCost` (1.3.6.1.2.1.17.2.6.0) | Abstand zur Root im Detail-Panel |
| Broadcast-In-Pakete-Tabelle (walk) | `nt.bcast.walk` | `ifHCInBroadcastPkts` | Per-Port-Rate → Ring *storm* (Stufe 3b) |
| MAC-Flapping (letztes Intervall) | `nt.mac.flap` | **trapper** — gespeist vom untenstehenden Cron | Ring *flap* (Stufe 3c) |

Die Walks treiben zwei Discovery-Regeln, die die Per-Port-Items
`nt.if.stp[…]` und `nt.if.bcast[…]` automatisch anlegen — nichts zu
konfigurieren.

> **Upgrade von einer früheren Version? Importieren Sie das Template erneut.** Seit
> 5.5.57 walkt das `nt.stp.walk`-Item drei weitere OIDs (designated bridge/port +
> die base bridge address) und hält eine kurze History, sodass die Faceplate das
> *andere* Ende eines Self-Loops benennen kann. Seit 5.6.15 walkt es auch
> `dot1dStpDesignatedRoot` und `dot1dStpRootCost` und speist drei kleine Items
> (`nt.stp.root`, `nt.stp.self`, `nt.stp.rootcost`), die die **Root-Bridge**
> markieren. Importieren Sie das YAML über *Data collection → Templates → Import*
> mit „Update existing" für Items; die neuen Spalten und Items erscheinen beim
> nächsten Poll.

### Die Root-Bridge

Mit den vorhandenen Root-Items markiert das Modul den Switch, der die STP-**Root-Bridge**
ist — eine violette Krone an seinem Knoten und ein *STP root*-Chip in seinem
Detail-Panel (mit der Bridge-Priority). Jeder andere Switch zeigt beim Hovern, wo
die Root ist (ihre MAC und die Pfadkosten von dort). Das ist die erste Frage in
jedem STP-Layout: Sitzt die Root auf dem Core, wo sie hingehört, oder hat ein
Access-Switch mit niedrigerer Priority — das klassische „jemand hat einen alten
Switch mit Priority 0 eingesteckt" — sie an sich gezogen.

> **Nur CIST / VLAN 1.** Die schlichte BRIDGE-MIB meldet die Root der Common
> Instance (CIST) auf einem MSTP-Switch bzw. VLAN 1 auf einem PVST-Switch. Die
> Per-MSTI- oder Per-VLAN-Root braucht die erweiterten MIBs (oft eine
> VLAN-Context-Community) und ist ein separater Schritt — siehe den Hinweis oben
> in der Template-Beschreibung.

**Makros** (sinnvolle Standardwerte, bei Bedarf pro Host überschreiben):

| Makro | Default | Bedeutung |
|---|---|---|
| `{$NT.STP.INTERVAL}` | `5m` | Poll-Intervall der STP-Items (STP ändert sich bei Konvergenz; Minuten reichen reichlich) |
| `{$NT.BCAST.INTERVAL}` | `2m` | Poll-Intervall der Per-Port-Broadcast-Rate (kürzer — eine Schleife flutet Broadcast, früher fangen) |

Switches, die STP nicht über SNMP sprechen, lassen diese Items schlicht
unsupported; ihre Ringe bleiben **unknown** (grau), und das Modul warnt nicht bei
ihnen.

> **Herstellerhinweis — `dot1dStpTopChanges` ist nicht universell.** Manche Switches
> liefern den Per-Port-STP-Zustand (`nt.stp.walk`), aber **nicht** den
> Topologieänderungs-Zähler. MikroTik RouterOS (gemessen an einer CRS310) lässt
> `nt.stp.topchanges` *not supported* — die **churn**-Frühwarnung (Stufe 3a) kann
> dort also nicht feuern. Das ist kein Problem: Eine Schleife auf einem solchen
> Switch zeigt sich trotzdem, denn RSTP **blockiert** einen der verschleiften Ports,
> und der Per-Port-Zustand (`nt.if.stp[…] = 2`, blocking) wird erfasst — der Switch
> erhält das `stp_block`-Flag, und ein Ring um ihn herum liest sich als **safe**.
> Kurz: Auf Hardware ohne den Zähler wird eine Schleife über den blockierten Port
> gefangen, nicht über churn. Ein Self-Loop (ein Port zurück in denselben Switch
> verkabelt) wird auf dieselbe Weise gefangen, auch wenn er keinen Ring auf der
> Karte zeichnet.

> **Self-Loop auf der Faceplate.** Ein Self-Loop bildet keine Kante und keinen Ring,
> die Karte kann ihn also nicht zeichnen — aber die **Frontplatte** (Host-Detail-Panel
> und das NT Faceplate-Widget) markiert nun **beide Enden**: den Port, den RSTP
> blockiert, als bernsteinfarbenes Badge mit Schrägstrich, den weiterleitenden
> Partner als Ring, und einen gestrichelten Bogen mit einem ⚠, der sie verbindet —
> sodass es sich als *ein Kabel, das auf diesem Switch geschleift ist, geh es ziehen*
> liest. Der Partner wird aus der designated bridge/port im obigen Walk aufgelöst;
> ein schlichter STP-blockierter Redundanz-Link zu **einem anderen** Switch bleibt
> neutral cyan, und ein Port, der lediglich **down** ist (manche Switches melden ihn
> als *discarding*), wird nicht als blockiert behandelt.

---

## Die Ring-Farben

Schalten Sie das Overlay mit dem **„◯ Rings"**-Toolbar-Toggle ein. Die Kabel-Kanten
jedes Rings bekommen einen farbigen Halo; die KPI-Reihe zeigt eine passende Pille.

| Farbe | Zustand | Wann |
|---|---|---|
| cyan | **safe** | STP blockiert den Ring irgendwo (ein Port im Cluster des Rings ist *blocking*) |
| amber | **churn** | STP-Topologieänderungen **> 0.1/s** an einem Ring-Mitglied |
| red | **loop risk** (*open*) | STP-Daten vorhanden, **nichts** blockiert den Ring |
| red | **broadcast storm** | der Port eines Ring-Mitglieds überschreitet **200 broadcast pkt/s** |
| red | **MAC flapping** | **> 2** MACs haben im letzten Intervall den Port gewechselt (braucht den untenstehenden Cron) |
| grey | **unknown** | keine STP-Daten für den Ring — **kein Alarm** |

Wenn mehrere zutreffen, gewinnt das schlimmste:
**storm > flap > open > churn > safe > unknown.**

> Die Klassifizierung erfolgt pro 2-fach-kantenzusammenhängendem **Cluster**, nicht
> pro Kante. Bei einer Figur-8-Topologie kann das *unter*-warnen (ein blockierter
> Port markiert das ganze Cluster als safe), aber es warnt nie falsch — der bewusste
> Kompromiss.

Die Per-Host-Symptome zeigen sich auch ohne das Overlay: ein Badge im
Host-Detail-Panel (mit der gemessenen Rate/Zahl) und ihre eigenen KPI-Pillen
(*STP unstable*, *Broadcast storm*, *MAC flapping*).

---

## MAC-Flapping: der Cron-Sender (Stufe 3c)

MAC-Flapping — dieselbe MAC, die zwischen Ports hin- und herspringt — ist das
klassische Symptom einer Weiterleitungsschleife, aber es ist **temporal**: eine MAC,
die sich *über die Zeit* bewegt. Weder das zustandslose Frontend noch
SNMP-Preprocessing kann das berechnen. Ein kleiner Cron tut es also:

`tools/nt-mac-flap-sender.sh` liest die FDB jedes Switches aus Zabbix (die
`nt.fdb.dot1d` / `nt.fdb.dot1q`-Items — siehe **[FDB-SETUP.md](FDB-SETUP.md)**),
vergleicht sie mit dem letzten Snapshot, zählt die MACs, die den **Port gewechselt**
haben, und schiebt die Zahl mit `zabbix_sender` an den `nt.mac.flap`-Trapper. Neue
oder gealterte MACs (nur in einem Snapshot gesehen) zählen nicht — das ist normales
Lernen, kein Flap.

**Voraussetzungen**

- Die **FDB-Items** `nt.fdb.dot1d` / `nt.fdb.dot1q` auf den Switches (FDB-SETUP.md).
- Dieses **STP-Template** verknüpft (es trägt den `nt.mac.flap`-Trapper).
- Die Switches in einer **Hostgruppe**, die Sie unten benennen können.

**Konfigurieren** über die Umgebung (in eine Datei legen, die der Cron sourcet,
`chmod 600`):

| Variable | Beispiel | Hinweise |
|---|---|---|
| `ZBX_URL` | `https://zabbix.example.com` | Frontend- / API-Basis-URL |
| `ZBX_TOKEN` | *(persistenter API-Token)* | *Users → API tokens*. Ein **read-only**-Benutzer genügt — der Push selbst nutzt keinen API-Token. |
| `GROUPIDS` | `Switches,Fox` | Gruppen-**namen oder numerische IDs** (gemischt ist in Ordnung) |
| `ZBX_SENDER_HOST` | `127.0.0.1` | **hinter einem Zabbix-Proxy:** den Sender *auf dem Proxy* laufen lassen und an dessen lokalen Trapper pushen. Bei einer Direkt-Konfiguration weglassen und stattdessen `SENDER_CONF` setzen. |
| `ZBX_SENDER_PORT` | `10051` | Trapper-Port für `-z` (Default) |
| `SENDER_CONF` | `/etc/zabbix/zabbix_agent2.conf` | nur genutzt, wenn `ZBX_SENDER_HOST` nicht gesetzt ist |
| `STATE_DIR` | `/var/lib/nt-mac-flap` | Per-Host-Snapshots (halten MACs — werden `700`/`600` gehalten) |

**Aus dem Cron ausführen**, alle 1–5 Minuten:

```cron
*/2 * * * * . $HOME/.nt-mac-flap.env && $HOME/nt-mac-flap-sender.sh >/dev/null 2>&1
```

Der **erste Lauf baut nur die Baseline** (`pushing: 0`); ab dem zweiten Lauf meldet
er die Zahl bewegter MACs. Eine echte Schleife bewegt viele MACs auf einmal — ein
einzelnes roamendes Gerät löst die `> 2`-Schwelle nicht aus.

> **Hinter einem NAT'd / aktiven Proxy** kann der Zabbix-Server den Proxy nicht
> erreichen, lassen Sie den Sender also **auf dem Proxy** mit
> `ZBX_SENDER_HOST=127.0.0.1` laufen: Er liest über die API und pusht an den eigenen
> Trapper des Proxys, der an den Server weiterleitet. `-c` mit der Config des Proxys
> zu nutzen wäre falsch — diese Config zeigt auf den Hauptserver, der einen
> Trapper-Wert für einen vom Proxy überwachten Host ablehnt.

---

## Was jeder Switch braucht (Zusammenfassung)

| Ziel | Dem Switch hinzufügen |
|---|---|
| Ring überhaupt gezeichnet | nichts extra — LLDP/CDP-Nachbarn (siehe LLDP-SETUP.md) |
| Ring *safe vs loop-risk* | **NT Spanning-Tree by SNMP** verknüpfen |
| STP-churn- / Broadcast-storm-Warnung | dasselbe Template (automatisch, sobald verknüpft) |
| MAC-Flapping-Warnung | dasselbe Template **+** FDB-Items (FDB-SETUP.md) **+** der Cron-Sender |

Alles hier ist opt-in und additiv: Ein Switch ohne das Template zeichnet weiterhin
seine Ringe — sie bleiben nur *unknown* statt klassifiziert.
