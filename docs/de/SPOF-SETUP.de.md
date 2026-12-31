# Engpässe & Redundanz (SPOF) — Network Topology for Zabbix

Wie das Modul zeigt, **wo Ihr Netz keine Redundanz hat** — die einzelnen Geräte
und einzelnen Leitungen, deren Ausfall einen Teil des Netzes abschneiden würde —
direkt aus dem bereits vorhandenen Kabel-Graphen gelesen. Es gibt **nichts
einzurichten**.

*[← Documentation index](README.md)*

> Kein Template, keine Tags, kein Sender nötig. SPOF und Resilience sind reine
> Graphenanalyse der LLDP/CDP-Verkabelung, die die Karte ohnehin schon gemessen
> hat. Einschalten unter **Layers → Analysis overlays**; ausschalten, und sonst
> ändert sich nichts.

---

## Das Denkmodell

Die Karte kennt den **Kabel-Graphen** bereits aus LLDP/CDP. Ringe (siehe
**[STP-SETUP.de.md](STP-SETUP.de.md)**) finden die **Zyklen** darin — das ist
Redundanz. SPOF beantwortet die Gegenfrage: **wo fehlt die Redundanz?** Zwei
Formen der Antwort auf demselben Graphen:

1. **Engstellen-Knoten** — *Articulation Points* (Schnittknoten). Ein Knoten,
   dessen Entfernen den Graphen in Teile zerlegt. Fällt er aus, verlieren die
   Geräte dahinter jeden Pfad zum Rest des Netzes. Der Stern-Switch mit zehn
   Servern daran ist der Klassiker.
2. **Leitungen ohne Ersatz** — *Brücken* (Schnittkanten). Ein Kabel, das auf
   **keinem** Zyklus liegt; schon sein Ausfall trennt den Graphen. (Dieselbe
   Tarjan-Brückensuche, die `rings.js` intern fährt, um Ring-Kanten von
   Nicht-Ring-Kanten zu trennen — hier ist die Brücke selbst das Ergebnis.)

Zwei Toolbar-Overlays stellen das dar: **⚠ SPOF** markiert die Engstellen und
ersatzlosen Leitungen; **🛡 Resilience** fasst dieselbe Analyse je Gerät zu einer
grün/amber/roten Ampel zusammen.

---

## Was markiert wird — und die Ehrlichkeitsregel

In einem reinen **Baum** (gar keine Redundanz) ist *jedes* Kabel eine Brücke und
*jeder* innere Knoten ein Articulation Point. Technisch wahr, aber als Hinweis
nutzlos — es würde einfach die ganze Karte aufleuchten lassen. Deshalb gilt eine
Schwelle:

- Ein Engstellen-Knoten wird nur markiert, wenn sein Ausfall **≥ 2** Hosts vom
  Hauptteil abschneidet. Ein Blatt ist nie ein Articulation Point; die Kette
  A—B—Blatt (wo B nur ein Blatt abschneidet) wird nicht markiert.
- Eine ersatzlose Leitung wird nur markiert, wenn ihr Entfernen **≥ 2** Hosts auf
  der kleineren Seite strandet. Dass ein einfach angebundenes Endgerät genau
  einen Pfad hat, ist erwartbar, keine Erkenntnis — sein Blatt-Kabel bleibt
  unmarkiert.

Der Wert liegt auf Netzen **mit** Redundanz: SPOF zeigt, **wo sie fehlt**. Auf
einem komplett unredundanten Netz ist *„alles ist ein Pfad"* die ehrliche (wenn
auch erwartbare) Antwort — genau dafür gibt es die Schwelle statt einer Flut von
Warnungen.

**Nur gemessene physische Kabel zählen.** Ein Kabel heißt hier eine
LLDP/CDP-Kante (`isLLDP`), was LLDP und CDP abdeckt. FDB-abgeleitete, manuelle,
Hosting-, Geister-, Bündel- und VPN-Kanten zählen **nicht** — eine geschätzte
oder logische Kante als „Redundanz" zu werten wäre unehrlich. Parallele Kanten
zwischen demselben Paar (ein LAG) werden zu **einem** logischen Paar verdichtet:
ein LAG ist gerade *keine* Brücke (es gibt zwei Kabel), und ohne die Verdichtung
hielte die Analyse es fälschlich für einen Ring.

---

## Die Karte lesen — ⚠ SPOF

**Layers → Analysis overlays → ⚠ SPOF** einschalten. Nichts wird neu gezeichnet;
die vorhandenen Elemente bekommen nur Styling:

| Was | Dargestellt als |
|---|---|
| Engstellen-Knoten | oranger Halo um den Knoten |
| Ersatzlose Leitung | oranger Halo auf der Kabel-Kante |
| KPI-Zeile | **SPOF nodes** (*Ausfall zerteilt das Netz*) und **SPOF links** (*Verbindung ohne Backup*), mit Zahlen |
| Knoten-Detail-Panel | eine Pille **„SPOF — n hosts cut off"** |
| Kanten-Tooltip | *„Brücke: kein Alternativpfad. Fällt dieser Link aus, verlieren n Hosts ihren Weg zum Rest."* |

Ein Netz aus Baum plus Kern zeigt so typischerweise den **einen** Kern-Switch als
SPOF-Knoten und **0** SPOF-Links (jedes Blatt-Kabel strandet nur einen Host,
unter der Schwelle) — der richtige, ruhige Befund.

---

## Die Resilience-Ampel — 🛡 Resilience

**Layers → Analysis overlays → 🛡 Resilience** einschalten für ein Urteil je Gerät
*„wie gut übersteht es den Ausfall eines Nachbarn oder einer Leitung?"*:

| Farbe | Bedeutung |
|---|---|
| **grün** | redundant — das Gerät liegt auf einem Ring (ein Alternativpfad existiert) |
| **amber** | einfach angebunden — genau ein Pfad, kein Ersatz |
| **rot** | Engpass — sein eigener Ausfall schneidet **≥ 2** Hosts ab (ein SPOF-Knoten) |

Sie fasst **SPOF, Ringe, Uplink-Zahl und Switch-Stack** zu einem Marker zusammen,
rein aus der gemessenen LLDP/CDP-Verkabelung — keine neue Datenquelle. Die
KPI-Zeile ergänzt **Chokepoints** und **Single-homed**, und das Knoten-Detail-Panel
zeigt die passende Pille.

> **Ein Switch-Stack steht in der Begründung, macht ein einfach angebundenes Gerät
> aber nicht grün.** Ein Stack (siehe **[STACK-SETUP.de.md](STACK-SETUP.de.md)**)
> schützt gegen den Ausfall eines einzelnen *Members*, und das erscheint als
> Zusatzzeile in der Begründung — aber er schafft keinen zweiten *Pfad*. Ein Stack
> mit einem Uplink ist auf diesem Uplink weiter single-homed und bleibt amber.

Auf einem Baum-Netz ohne Redundanz ist *„fast alles amber/rot"* die ehrliche
Antwort — dieselbe Ehrlichkeitsregel wie oben, nun je Gerät.

---

## Was es *nicht* ist

- **Keine Live-Erreichbarkeitsprüfung.** SPOF betrifft die **Form** der
  Verkabelung — es markiert, wo ein Ausfall *wehtäte*, allein aus dem Graphen, ganz
  gleich ob gerade etwas aus ist. Um über einen *tatsächlichen* Ausfall
  nachzudenken — welcher Offline-Host die Ursache ist und welche nur Folge, oder um
  „was, wenn ich diesen Switch reboote?" zu simulieren — nehmen Sie **Root cause**
  und die Rechtsklick-Ausfallsimulation (beide unter den Analyse-Werkzeugen), nicht
  dieses Overlay.
- **Keine neue Metrik.** Es liest die Verkabelung, die die Karte ohnehin hat. Ein
  Gerät ohne LLDP/CDP-Nachbarn (eine Insel) ist schlicht kein Teil des
  zusammenhängenden Graphen und wird nie markiert.

Alles hier ist reine, lesende Analyse: Overlays an- oder auszuschalten ändert nur,
was gezeichnet wird, nie die Topologie oder irgendwelche Zabbix-Daten.
