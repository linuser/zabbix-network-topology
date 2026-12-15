# PoE-Einrichtung — Network Topology für Zabbix

Wie das Modul **Power-over-Ethernet** auf der Switch-Faceplate zeigt — die
PoE-**Klasse** jedes Ports und das Power-**Budget** des Switches — und das eine
Template, das Sie dafür hinzufügen.

*[← Documentation index](README.md)*

**🇩🇪 Deutsch**

> Das ist opt-in und additiv. Ohne das Template unten markiert die Faceplate
> weiterhin Ports, die Strom liefern (der Blitz, sofern Ihr Switch bereits das
> Erkennungs-Item hat); sie zeigt nur keine Klasse und kein Budget.

---

## Was es zeigt

Die Faceplate (host detail panel und das NT Faceplate widget) markiert einen Port,
der **Strom liefert**, bereits mit einem Blitz. Mit diesem Template kommt hinzu:

- **PoE-Klasse pro Port** — im Port-Tooltip: *"PoE: Class 4, delivering power"*
  (oder *"… , not delivering"* für einen Port, der eine Klasse ausgehandelt hat,
  aber nichts zieht).
- **Power-Budget des Switches** — im Fuß der Faceplate: *"PoE: 37 / 195 W"*
  (verbraucht / nominal).

Was es **nicht** zeigt: die tatsächlichen **Watt pro Port**. Die sind
herstellerspezifisch (z. B. Cisco `cpeExtPsePortPwrConsumption`), nicht Teil der
Standard-MIB, und werden daher hier nicht gesammelt.

---

## Das Template

Importieren Sie **`templates/nt_poe_snmp.yaml`** (*Data collection → Templates → Import*)
und verknüpfen Sie **„NT PoE by SNMP“** mit Ihren managed PoE-Switches. Alle Items
sind SNMP agent, über die standardmäßige **POWER-ETHERNET-MIB (RFC 3621)** — kein
externer Collector.

| Was | Key | Source OID | Speist |
|---|---|---|---|
| PoE-Port-Tabelle (walk) | `nt.poe.walk` | `pethPsePortDetectionStatus` + `pethPsePortPowerClassifications` | **Klasse** pro Port + den Liefer-Blitz |
| Switch-Budget, nominal | `nt.poe.nominal` | `pethMainPsePower.1` | Fuß-**Budget** (verfügbare W) |
| Switch-Budget, verbraucht | `nt.poe.used` | `pethMainPseConsumptionPower.1` | Fuß-**Budget** (verbrauchte W) |

Der Walk treibt eine Discovery-Regel, die die Per-Port-Items
(`pethPsePortDetectionStatus[…]`, `pethPsePortPowerClassifications[…]`)
automatisch anlegt — nichts zu konfigurieren.

**Makro** (sinnvoller Default, bei Bedarf pro Host überschreiben):

| Makro | Default | Bedeutung |
|---|---|---|
| `{$NT.POE.INTERVAL}` | `5m` | Poll-Intervall der PoE-Items (Klasse/Budget ändern sich selten — ein Gerät wird ein- oder ausgesteckt — daher reichen Minuten reichlich aus) |

---

## Was Ihr Switch liefern muss

PoE über SNMP ist über Hersteller hinweg uneinheitlich. Zwei unabhängige Fragen:

| Ziel | Braucht | Hinweise |
|---|---|---|
| Liefer-Blitz + **Klasse pro Port** | `pethPsePortDetectionStatus` / `…Classifications` | Standard; die meisten managed PoE-Switches liefern es. **Gemessen:** HPE/Aruba Instant On 1830 (JL813A) liefert beides sauber. |
| **Switch-Budget** | `pethMainPsePower` / `…ConsumptionPower` | Standard, aber **nicht jeder Switch füllt es**. Wenn leer, zeichnet das Modul schlicht keine Budget-Zeile. |

> **Herstellerhinweis — das Budget ist nicht universell.** Manche Switches liefern
> die Per-Port-Tabelle, lassen aber `pethMainPse*` leer und legen die Summe nur
> über eine Hersteller-MIB offen. Gemessen an einem HPE 1830 (JL813A): Klasse pro
> Port funktioniert, das Switch-Budget ist leer. Auf einem solchen Gerät erscheint
> die Klassen-Zeile und die Budget-Zeile nicht — das ist erwartet, kein Fehler. Ein
> Switch, der die POWER-ETHERNET-MIB gar nicht spricht (gemessen: TP-Link
> TL-SG2008P), zeigt keines von beiden; sein PoE lebt nur in einer Hersteller-MIB.

**Messwerkzeug.** `tools/nt-poe-probe.sh <ip>` liest die Standard-MIB read-only und
sagt Ihnen für einen Switch, was er liefert: Per-Port-Erkennung, Klasse pro Port
und ob das Budget gefüllt ist. Nutzen Sie es, bevor Sie das Template verknüpfen, um
zu sehen, was Sie erwartet.

---

## Zusammenfassung

| Am Switch hinzufügen | Bringt Ihnen |
|---|---|
| nichts Zusätzliches | den Liefer-Blitz, **wenn** das Erkennungs-Item bereits existiert |
| **NT PoE by SNMP** verknüpfen | Klasse pro Port und das Switch-Budget, **wenn** das Gerät `pethMainPse*` füllt |

Alles hier ist opt-in und additiv: ein Switch ohne das Template zeichnet weiterhin,
welche PoE-Erkennung er bereits hat.
