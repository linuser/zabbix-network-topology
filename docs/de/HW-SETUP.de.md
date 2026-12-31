# Hardware-Gesundheit einrichten — Network Topology for Zabbix

Wie das Modul die **physische Gesundheit** eines Geräts — **Temperatur**,
**Versorgungsspannung** und **Lüfter** — direkt auf der Karte zeigt, aus der
Standard-`ENTITY-SENSOR-MIB`, und die eine Vorlage, die das möglich macht.

*[← Dokumentationsübersicht](README.de.md)*

> Opt-in und additiv. Ohne die Vorlage unten ändert sich nichts; ein Gerät ohne
> Sensoren bekommt nie ein Badge. Hardware-Gesundheit ist ein **eigener Kanal** —
> sie färbt die Problem-Severity eines Knotens **nicht** um.

---

## Was es zeigt

Sobald ein Gerät seine Sensortabelle liefert, ergänzt das Modul drei Dinge — und
nur, wenn tatsächlich etwas nicht stimmt:

- ein **Warn-Dreieck** unten links am Knoten (amber bei einer Warnung, rot bei
  einem Fehler),
- einen Abschnitt **Hardware-Gesundheit** im Detail-Panel, eine Zeile je Sensor
  mit seinem Messwert, nach Zustand gefärbt,
- eine KPI **Hardware-Fehler**, die die Knoten in warn/crit zählt.

Ein gesundes Gerät zeigt **nichts** — kein Badge, kein KPI-Rauschen. Genau das ist
der Punkt: die Karte bleibt ruhig, bis ein Netzteil, ein Lüfter oder eine
Temperatur wirklich Aufmerksamkeit verlangt.

## Wie ein Sensor benotet wird

Das Eigenurteil des Geräts zuerst, eine Zahlenschwelle nur dort, wo sie
herstellerunabhängig ist:

- **operStatus ist der Kern.** `entPhySensorOperStatus = nonoperational(3)` gilt
  für *jeden* Sensortyp als **kritisch** — das Gerät selbst meldet diesen Sensor
  als defekt. Hier landet ein totes Netzteil oder ein stehender Lüfter,
  cross-vendor, ohne eine Schwelle einzustellen. `unavailable(2)` gilt als
  **unbekannt** — der Sensor ist bestückt, hat aber keinen Wert; das Modul
  behauptet **nicht**, er sei gesund, und alarmiert **nicht** (dieselbe
  Ehrlichkeit wie beim Geisterknoten: „nichts bekannt" ist nicht „normal").
- **Temperatur bekommt eine Schwelle.** Ein `celsius(8)`-Sensor ab
  `{$NT.HW.TEMP.CRIT}` gilt als kritisch, ab `{$NT.HW.TEMP.WARN}` als Warnung.
  Celsius ist der einzige Messwert mit einer herstellerunabhängigen Schwelle;
  **Spannung, Lüfter und Leistung verlassen sich nur auf operStatus** — eine
  cross-vendor „gute" Spannung oder Drehzahl gibt es nicht.
- **Der Gerätezustand ist der schlechteste seiner Sensoren.**

Die Benotung liegt in `HwSensorParser` (rein, unit-getestet); die
Celsius-Schwellen werden je Host mit der Präzedenz global < Template < Host
aufgelöst.

## Was es vom Gerät braucht

Die Standard-Sensortabelle der `ENTITY-SENSOR-MIB` (RFC 3433), dazu die
Entity-Beschreibung für die Sensornamen:

| Spalte | OID | Bedeutung |
|---|---|---|
| `entPhySensorType` | `1.3.6.1.2.1.99.1.1.1.1` | Temperatur / Spannung / rpm … |
| `entPhySensorScale` | `1.3.6.1.2.1.99.1.1.1.2` | skaliert den Rohwert |
| `entPhySensorPrecision` | `1.3.6.1.2.1.99.1.1.1.3` | Nachkommastellen |
| `entPhySensorValue` | `1.3.6.1.2.1.99.1.1.1.4` | der Rohwert |
| `entPhySensorOperStatus` | `1.3.6.1.2.1.99.1.1.1.5` | ok / unavailable / nonoperational |
| `entPhysicalDescr` | `1.3.6.1.2.1.47.1.1.1.1.2` | der Sensorname |

Viele Switches, Router und PDUs liefern Lüfter und Netzteile hier bereits — dann
zeigt sich ein Ausfall ohne weitere Konfiguration.

## Schwellen (optional)

Die Temperatur-Benotung nutzt Host-/Template-Makros, mit sinnvollen Defaults:

| Makro | Default | Bedeutung |
|---|---|---|
| `{$NT.HW.TEMP.WARN}` | `60` | Temperatur-Warnung (°C); leer schaltet die Stufe aus |
| `{$NT.HW.TEMP.CRIT}` | `75` | Temperatur-kritisch (°C); leer schaltet die Stufe aus |

Am Host oder an einer Vorlage auf das Datenblatt des Geräts einstellen.
operStatus-Fehler brauchen kein Makro.

## Die Vorlage

**`templates/nt_hw_snmp.yaml`** (*NT Hardware Health by SNMP*) importieren und an
ein Gerät linken, das die `ENTITY-SENSOR-MIB` liefert, neben seiner
SNMP-Interface-Vorlage. Sie fügt hinzu:

- `nt.hw.walk` — einen gebündelten SNMP-Walk über die Sensortabelle und die
  Beschreibungen,
- die Makros oben.

Das Abfrageintervall ist `{$NT.HW.INTERVAL}` (Default 5m — Temperatur- und
Lüfterwerte bewegen sich im Minutenbereich).

## MikroTik (RouterOS)

MikroTik bedient die Standard-`ENTITY-SENSOR-MIB` **nicht** — die Gesundheit
steht stattdessen in der **MIKROTIK-MIB**-Health-Branch
(`1.3.6.1.4.1.14988.1.1.3`). Für MikroTik-Geräte **`templates/nt_hw_mikrotik_snmp.yaml`**
(*NT Hardware Health by SNMP (MikroTik)*) statt der Standard-Vorlage linken. Sie
speist denselben Hardware-Kanal — dasselbe Dreieck, dieselbe Panel-Sektion,
dieselbe KPI, dieselben `{$NT.HW.TEMP.*}`-Schwellen — aus den MikroTik-Skalaren:

| Messwert | OID (Präfix `…14988.1.1.3`) | Behandlung |
|---|---|---|
| Temperatur / CPU / Board | `.5` `.6` `.7` `.10` `.11` | deci-°C ÷10, benotet gegen `{$NT.HW.TEMP.*}` |
| Spannung (Core / 3.3 / 5 / 12 / allg.) | `.1`–`.4` `.8` | Decivolt ÷10, nur Anzeige |
| Lüfterdrehzahl | `.17` `.18` | rpm, nur Anzeige |
| Netzteil-Status | `.15` `.16` | **1 = ok, 0/2 = Fehler (kritisch)** |

RouterOS 7 füllt zusätzlich die **`mtxrGaugeTable`** (`.100.1.*`): benannte
Sensoren (`cpu-temperature`, `sfp-temperature`, `phy-temperature`,
`board-temperature`, `fan1-speed`, `fan-state`) mit expliziter Einheit —
`celsius(1)`, `rpm(2)`, `dV(3)`, `dA(4)`, `dW(5)`, `status(6)`. **Ist die Tabelle
belegt, gewinnt sie** für Temperatur/Spannung/Lüfter — reicher und besser
benannt — und die skalaren Gegenstücke oben werden übersprungen, sodass ein
Messwert nie doppelt erscheint. Ist die Tabelle leer (ältere RouterOS,
Einstiegsboards), fällt der Parser auf die Skalare zurück.

Zwei Fallstricke:

- **Unterschiedliche Skalierung.** Der Skalar-Temperaturwert ist deci-°C (÷10),
  die Tabelle meldet ganze °C. Beide landen vor der Benotung in °C. Die
  `dV`/`dA`/`dW` der Tabelle sind ÷10.
- **`status(6)`-Zeilen werden angezeigt, nie benotet.** Ihre Bedeutung ist nicht
  dokumentiert, und ein gesunder CRS310 meldet `fan-state = 0` — `0` ist also ein
  gültiger Laufwert, eine naive „0 = Fehler"-Regel löste Fehlalarme aus. Das
  verlässliche Fehlersignal bleibt der dokumentierte Netzteil-Skalar
  (`.15`/`.16`), der auch bei belegter Tabelle immer gelesen wird.

Der Netzteil-Status ist das verlässliche Fehlersignal (totes Netzteil). Spannung,
Strom, Leistung und Lüfter werden ohne Schwelle gezeigt. **Nicht beide Vorlagen an
einen Host linken.**

## Umfang

Das deckt die **Standard**-`ENTITY-SENSOR-MIB` und die **MikroTik**-Health-MIB ab.
Ein Netzteil, das über eine andere **Hersteller-FRU-MIB** gemeldet wird (Cisco
`CISCO-ENTITY-FRU-CONTROL-MIB`, HP `CPQHLTH`), ist ein geplantes Folge-Inkrement —
es ist herstellerfragmentiert und braucht echte Hardware je Hersteller zur
Abnahme, also bewusst vorerst nicht im Umfang.

## Prüfen

```
snmpwalk -v2c -c <community> <gerät> 1.3.6.1.2.1.99.1.1.1.5
```

Jede Antwort ist der Betriebszustand eines Sensors (`ok(1)`, `unavailable(2)`,
`nonoperational(3)`). Ist der Walk leer, liefert das Gerät keine
`ENTITY-SENSOR-MIB`-Sensoren und diese Vorlage trifft nicht zu.

Ein simuliertes Gerät für den `tools/devnet`-Stack liegt als
`tools/devnet/geraete/lab-hw-sensors-01.snmprec` bei (eine ok-Einlasstemperatur,
eine warme CPU, ein toter Netzteil-Lüfter und eine gesunde 3V3-Schiene).
