# Optische Messwerte (SFP DDM) einrichten — Network Topology für Zabbix

Wie das Modul die **optische SFP/SFP+-Diagnose** (DDM/DOM) auf dem Switch-
Faceplate zeigt — die **Empfangs-** und **Sendeleistung** sowie die
**Modultemperatur** jedes optischen Ports — und das eine Template, das Sie dafür
hinzufügen.

*[← Documentation index](README.md)*

> Das ist opt-in und additiv. Ohne das untenstehende Template zeichnet das
> Faceplate die SFP-Käfige genau wie zuvor; es zeigt nur keinen optischen Messwert
> an ihnen.

---

## Was es zeigt

Auf dem Faceplate (Host-Detailpanel und NT-Faceplate-Widget) bekommt ein
SFP-Port, in dem ein Modul steckt, zwei Tooltip-Zeilen:

- **Optical:** *Rx −3.70 dBm, Tx −2.50 dBm* — die Empfangs- und Sendeleistung.
- **SFP temp:** *41 C* — die Transceiver-Temperatur.

Ein **leerer Käfig** zeigt nichts zusätzlich: MikroTik meldet die optische Zeile
mit Null-Werten, ob ein Modul steckt oder nicht, und das Modul behandelt eine
Komplett-Null-Messung (keine Temperatur, keine Leistung) als „kein Modul".

Ein gestecktes Modul kann zusätzlich einen **Status-Punkt** an seinem Käfig
tragen (amber = Warnung, rot = kritisch), wenn ein Messwert eine Schwelle reißt,
die **Sie** setzen — siehe *Einfärben per Schwelle* unten. Ohne diese Makros wird
nichts eingefärbt: SFP-Pegel sind optik-typabhängig, ein geratener Default würde
gesunde Module falsch markieren.

## Was es vom Switch braucht

Dieses erste Template ist **MikroTik-spezifisch** (RouterOS). Es liest die
`mtxrOptical`-Tabelle aus der MIKROTIK-MIB (`1.3.6.1.4.1.14988.1.1.19.1.1`),
indexiert per `ifIndex`:

| Spalte | OID-Suffix | Einheit |
|---|---|---|
| `mtxrOpticalTemperature` | `.6` | °C |
| `mtxrOpticalTxPower` | `.9` | 0.001 dBm → dBm |
| `mtxrOpticalRxPower` | `.10` | 0.001 dBm → dBm |

Nur SFP-fähige Interfaces erscheinen in `mtxrOptical`, die Discovery liefert also
genau die optischen Käfige — kein RJ45-Rauschen.

Andere Hersteller legen die optische DDM woanders ab (die standardisierte
`ENTITY-SENSOR-MIB` `entPhySensorValue` sowie herstellereigene MIBs), und die
Sensor-zu-Port-Zuordnung unterscheidet sich je Hersteller. Ein Cross-Vendor-
Template ist ein späterer Schritt; dieses Template deckt MikroTik ab.

## Einfärben per Schwelle (optional)

Ein gestecktes SFP kann einen kleinen **Status-Punkt** oben links an seinem Käfig
tragen, und die gerissene Grenze im Port-Tooltip, wenn ein Messwert ein vom
Betreiber gesetztes Band verlässt:

- **amber** — eine Warnschwelle ist gerissen,
- **rot** — eine kritische Schwelle ist gerissen.

Die Schwellen sind Host-/Template-Makros; **setzen Sie keine, wird nichts
eingefärbt** (der Messwert wird weiter gezeigt). RX/TX in dBm, Temperatur in °C:

| Makro | Bedeutung |
|---|---|
| `{$NT.OPTICAL.RX.WARN.LOW}` / `.WARN.HIGH` | RX-Leistung Warnband (dBm) |
| `{$NT.OPTICAL.RX.CRIT.LOW}` / `.CRIT.HIGH` | RX-Leistung kritisches Band (dBm) |
| `{$NT.OPTICAL.TX.WARN.LOW}` / `.WARN.HIGH` | TX-Leistung Warnband (dBm) |
| `{$NT.OPTICAL.TX.CRIT.LOW}` / `.CRIT.HIGH` | TX-Leistung kritisches Band (dBm) |
| `{$NT.OPTICAL.TEMP.WARN}` / `{$NT.OPTICAL.TEMP.CRIT}` | Temperatur Warnung / kritisch (°C) |

Setzen Sie sie am Host (oder einem Template) passend zum Datenblatt der Optik.
Die Einstufung macht `FaceplateBuilder::opticalState` (rein, getestet); ein
Messwert innerhalb aller Bänder bleibt ungefärbt.

## Das Template

Importieren Sie **`templates/nt_optical_snmp.yaml`** (*NT Optical by SNMP
(MikroTik)*) und verknüpfen Sie es mit einem MikroTik-Switch/-Router, der
SFP-Käfige trägt, neben dessen SNMP-Interface-Template. Es ergänzt:

- `nt.optical.walk` — einen Bulk-SNMP-Walk über die drei Spalten oben.
- eine **Optical-Port-Discovery**-Regel, die je optischem `ifIndex` anlegt:
  - `nt.optical.rx[{#SNMPINDEX}]` (dBm, Float)
  - `nt.optical.tx[{#SNMPINDEX}]` (dBm, Float)
  - `nt.optical.temp[{#SNMPINDEX}]` (°C)

Das Polling-Intervall ist `{$NT.OPTICAL.INTERVAL}` (Default 5m — optische Pegel
driften langsam). RX/TX werden aus dem rohen 0.001 dBm per Multiplikator
umgerechnet, die Items lesen also direkt in dBm.

## Prüfen

```
snmpwalk -v2c -c <community> <switch> 1.3.6.1.4.1.14988.1.1.19.1.1.10
```

Ein bestückter Käfig antwortet mit einer negativen Ganzzahl (z. B. `-3700` =
−3.70 dBm); ein leerer Käfig antwortet `0`. Ist der Walk leer, ist das Gerät kein
MikroTik oder hat keine SFP-Optik, und dieses Template trifft nicht zu.

Ein simuliertes Gerät für den `tools/devnet`-Stack liegt als
`tools/devnet/geraete/lab-sfp-optics.snmprec` bei (ein bestückter SFP+-Käfig,
einer leer).
