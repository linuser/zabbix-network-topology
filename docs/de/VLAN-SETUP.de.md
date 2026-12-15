# VLAN-Einrichtung — Network Topology für Zabbix

Wie das Modul **802.1Q-VLANs** auf der Karte zeigt — ein VLAN auswählen und nur
die Geräte und Links sehen, auf denen es läuft — und das eine Template, das Sie
dafür hinzufügen.

*[← Documentation index](README.md)*

> Das ist opt-in und additiv. Ohne das Template unten verhält sich die Karte
> genau wie zuvor; der VLAN-Picker erscheint schlicht nicht. Verknüpfen Sie das
> Template mit den Switches, deren VLANs Sie interessieren, und der Picker taucht
> von selbst auf.

---

## Was es zeigt

In der **Technical**-Ansicht erscheint ein VLAN-Picker — **⬡ VLAN** — in der
Toolbar, sobald mindestens ein Switch VLAN-Daten meldet. Er listet jedes auf der
Karte gesehene VLAN (id + Name). Wählen Sie eines aus und:

- alles, was **nicht** auf diesem VLAN liegt, wird abgedunkelt und lässt die
  Geräte und Links übrig, die es tragen;
- ein Knoten bleibt erleuchtet, wenn er das VLAN auf irgendeinem Port hat; eine
  **Kante** bleibt erhalten, wenn das VLAN am lokalen Port **mindestens eines**
  Endes egress-getaggt ist;
- in der gruppierten (**Fold groups**) Ansicht erbt ein aggregierter Knoten die
  **Vereinigung** der VLANs seiner Mitglieder, sodass der Picker sie weiterhin
  auflistet und eine Gruppe nur abdunkelt, wenn keines ihrer Mitglieder das VLAN
  trägt.

Die Auswahl bleibt pro Ansicht bestehen. Das Zurücksetzen (**⬡ VLAN: all**) stellt
die vollständige Karte wieder her.

VLAN-**Namen** stammen vom Switch (`dot1qVlanStaticName`). Sie tragen oft Standort-
oder Kundennamen (z. B. `VLAN_ACME_VOICE`) — sie werden dem Operator auf seiner
eigenen Instanz angezeigt und vom Modul **niemals** exportiert oder irgendwohin
gesendet.

---

## Das Template

Importieren Sie **`templates/nt_vlan_snmp.yaml`** (*Data collection → Templates → Import*)
und verknüpfen Sie **„NT VLAN by SNMP“** mit Ihren 802.1Q-Switches. Es ist ein
**frischer Import** (ein neues Template), kein Re-Import eines bestehenden. Ein
SNMP-agent-Item, ein einziger Bulk-Walk über die standardmäßige **Q-BRIDGE-MIB
(RFC 4363)** und **BRIDGE-MIB (RFC 4188)** — kein externer Collector, keine
Discovery-Regel.

| Was | Key | Sammelt |
|---|---|---|
| Q-BRIDGE-Tabelle (ein Bulk-Walk) | `nt.vlan.walk` | VLAN-Namen, static + current egress bitmasks, PVID, bridge-port→ifIndex, ifName |

Der einzelne Walk deckt sechs OIDs ab:

| OID | Name | Bedeutung |
|---|---|---|
| `1.3.6.1.2.1.17.7.1.4.3.1.1` | `dot1qVlanStaticName` | VLAN id → Name |
| `1.3.6.1.2.1.17.7.1.4.3.1.2` | `dot1qVlanStaticEgressPorts` | Mitglieder, static (**bitmask**) |
| `1.3.6.1.2.1.17.7.1.4.2.1.4` | `dot1qVlanCurrentEgressPorts` | Mitglieder, operational (**bitmask**) |
| `1.3.6.1.2.1.17.7.1.4.5.1.1` | `dot1qPvid` | bridge-port → access VLAN |
| `1.3.6.1.2.1.17.1.4.1.2` | `dot1dBasePortIfIndex` | bridge-port → ifIndex |
| `1.3.6.1.2.1.31.1.1.1.1` | `ifName` | ifIndex → Portname |

Das Modul liest den Walk-Text direkt und parst ihn (derselbe Ansatz wie beim
`nt.stp.walk` des STP-Templates), sodass das Item nur eine kurze History (1h) trägt.

**Warum eine Bitmaske, und warum zwei Schritte.** Die egress-Spalten sind eine
802.1Q-**PortList**: ein Bitfeld, in dem **Port 1 das höchstwertige Bit von Byte 0**
ist. Die gesetzten Bits benennen **bridge-ports**, keine ifIndexes —
`dot1dBasePortIfIndex` ist der zweite Schritt, der ein gesetztes Bit in ein echtes
Interface verwandelt. Der `VlanParser` des Moduls erledigt beides
(`VlanParser::membership`); `dot1qPvid` liefert das access VLAN pro bridge-port
(`VlanParser::accessVlans`), für einen access-Port oft aussagekräftiger als die
egress-Maske.

**Makro** (sinnvoller Default, bei Bedarf pro Host überschreiben):

| Makro | Default | Bedeutung |
|---|---|---|
| `{$NT.VLAN.INTERVAL}` | `10m` | Poll-Intervall des VLAN-Walks. VLAN-Mitgliedschaft ändert sich selten (eine Konfigurationsänderung, kein Traffic), daher reicht ein langsames Intervall reichlich aus und hält die Last pro Switch niedrig. |

---

## Was Ihr Switch liefern muss

VLAN über SNMP stützt sich auf die standardmäßige Q-BRIDGE-`dot1q`-Gruppe. Nicht
jeder Hersteller füllt sie — manche halten VLANs nur in einer privaten MIB.

| Hersteller / Modell | Standard Q-BRIDGE `dot1q`? | In der VLAN-Ansicht |
|---|---|---|
| **HPE / Aruba Instant On 1830** (gemessen: 24p JL813A, 8p) | **Ja** — Namen, egress-Masken, PVID, base-port alle gefüllt | vollständige VLAN-Mitgliedschaft |
| **Aruba CX / HP 2930** (standard Q-BRIDGE) | Ja (erwartet) | vollständige VLAN-Mitgliedschaft |
| **MikroTik** RouterOS (gemessen: CRS310) | **Nein** — die `dot1q`-Gruppe ist nicht implementiert | nicht sichtbar; bräuchte die MIKROTIK-private MIB |
| **TP-Link** JetStream (gemessen: TL-SG2008P) | **Nein** — Namen/egress leer, nur private MIB | nicht sichtbar |

> **Zuerst messen.** `tools/nt-vlan-probe.sh <ip>` liest die Q-BRIDGE-Tabellen
> read-only und sagt Ihnen für einen Switch, ob `dot1qVlanStaticName`, die
> egress-Bitmasken und `dot1dBasePortIfIndex` gefüllt sind — also ob sich die
> Maske überhaupt zu echten Ports auflösen lässt. Führen Sie es aus, **bevor** Sie
> das Template verknüpfen, damit Sie wissen, was Sie erwartet. Ein leerer
> `nt.vlan.walk` bedeutet, dass der Switch die Standardtabelle nicht füllt (nur
> private MIB) **oder** schlicht keine 802.1Q-VLANs konfiguriert hat — die Probe
> unterscheidet die beiden.

---

## Zusammenfassung

| Am Switch hinzufügen | Bringt Ihnen |
|---|---|
| nichts Zusätzliches | kein VLAN-Picker (die Karte ist unverändert) |
| **NT VLAN by SNMP** auf einem Standard-Q-BRIDGE-Switch verknüpfen | den **⬡ VLAN**-Picker und VLAN-bewusstes Abdunkeln über die ganze Karte |
| es auf einem Switch ohne Standard-Q-BRIDGE verknüpfen | ein leerer `nt.vlan.walk`; zuerst proben, um ein totes Item zu vermeiden |

Alles hier ist opt-in und additiv: ein Switch ohne das Template trägt nichts zur
VLAN-Ansicht bei und die Karte bleibt ansonsten unberührt.
