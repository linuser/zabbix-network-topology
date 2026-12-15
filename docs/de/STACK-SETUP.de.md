# Switch-Stack-Einrichtung — Network Topology für Zabbix

Wie das Modul einen **Switch-Stack** zeigt — ein „×N“-Badge am Knoten, das Ihnen
sagt, wie viele physische Einheiten hinter einem logischen Switch stecken — und das
eine Template, das Sie dafür hinzufügen.

*[← Documentation index](README.md)*

**🇩🇪 Deutsch**

> Das ist opt-in und additiv. Ohne das Template unten zeichnet ein gestackter
> Switch weiterhin korrekt als ein Knoten — er zeigt nur keine Mitgliederzahl. Ein
> nicht gestackter Switch bekommt nie ein Badge.

---

## Was es zeigt

Ein Stack (Cisco StackWise / StackWise-Virtual / VSS, Juniper Virtual Chassis,
Aruba VSF, …) tritt dem Netz als **ein** Gerät bei — eine Management-IP, eine
LLDP-Chassis-ID — sodass die Karte ihn bereits als einzelnen Knoten zeichnet. Was
fehlte, ist die Zahl dahinter. Mit diesem Template gewinnt der Knoten:

- **Ein „×N“-Badge** (unten rechts am Knoten), wobei N die Anzahl der
  Stack-Mitglieder ist. Das detail panel schreibt es aus: *"Stack: 4 members"*.
- **Ein ausgefallenes Mitglied.** Wenn eine Einheit `disabled` meldet, wird das
  Badge **bernsteinfarben** und das Panel ergänzt *"1 down"*.

Was es **nicht** zeigt: **welche** Einheit der Master ist. Diese Rolle steckt in
keiner Standard-OID — jeder Hersteller hält sie in seiner eigenen MIB (Cisco
`cswSwitchRole` und so weiter) — und wird daher hier bewusst nicht gesammelt.

Ein einzelner Switch oder ein **modulares Chassis** mit Line Cards (ein Chassis,
viele Module) bekommt **kein** Badge: nur zwei oder mehr physische Chassis-Einheiten
zählen als Stack.

---

## Das Template

Importieren Sie **`templates/nt_stack_snmp.yaml`** (*Data collection → Templates →
Import*) und verknüpfen Sie **„NT Switch Stack by SNMP“** mit Ihren gestackten
Switches. Ein SNMP-agent-Walk-Item, über die standardmäßige **ENTITY-MIB (RFC 6933)**
und die optionale **ENTITY-STATE-MIB (RFC 4268)** — kein externer Collector.

| Was | Key | Source OID | Speist |
|---|---|---|---|
| Entity-Tabelle (walk) | `nt.stack.walk` | `entPhysicalClass` + `entStateOper` | Mitglieder-**zahl** (chassis-Einträge) + **ausgefallenes** Mitglied (disabled) |

**Makro** (sinnvoller Default, bei Bedarf pro Host überschreiben):

| Makro | Default | Bedeutung |
|---|---|---|
| `{$NT.STACK.INTERVAL}` | `1h` | Poll-Intervall der Stack-Tabelle (Mitgliedschaft ändert sich sehr selten — eine Einheit wird hinzugefügt, entfernt oder fällt aus — daher reicht eine Stunde reichlich aus) |

---

## Was Ihr Switch liefern muss

- **`entPhysicalClass` (1.3.6.1.2.1.47.1.1.1.1.5)** — die eine erforderliche Spalte.
  Jede Einheit eines Stacks meldet class `chassis(3)`; ein einzelner Switch meldet
  genau eine. Das Modul zählt die `chassis(3)`-Einträge: zwei oder mehr ⇒ ein Stack
  dieser Größe. Fast jeder managed Switch liefert `entPhysicalTable`.
- **`entStateOper` (1.3.6.1.2.1.131.1.1.1.2)** — **optional**. Wo der Switch es
  liefert, wird ein Mitglied, dessen operationaler Zustand `disabled(2)` ist, als
  down gezählt; wo nicht, zeigt das Badge schlicht die Mitgliederzahl ohne Zustand
  (nie ein falsches „all good“).

---

## Zusammenfassung

- `nt_stack_snmp.yaml` importieren, **NT Switch Stack by SNMP** mit gestackten
  Switches verknüpfen.
- Standardbasiert (ENTITY-MIB RFC 6933; ENTITY-STATE-MIB RFC 4268 für den Zustand).
- Der Knoten gewinnt ein **×N**-Badge; bernsteinfarben + *"n down"*, wenn ein
  Mitglied ausfällt.
- Die Master-Einheit ist herstellerspezifisch und wird nicht gezeigt. Ein einzelner
  oder modularer Switch bekommt kein Badge.
