# Link-Status-Korrelation einrichten — Network Topology für Zabbix

Ein **Switch-zu-Switch-Kabel erraten, das LLDP/CDP nie meldet** — ein dummer
Switch, ein Medienkonverter, ein Hersteller, der schweigt — indem man bemerkt,
dass zwei Ports *denselben Verkehr* tragen: was der eine sendet, empfängt der
andere, in passender Menge, über die Zeit. Die Karte kann dann eine
**gepunktete „Guess"-Kante** anbieten, die Sie bestätigen oder verwerfen.

*[← Documentation index](README.md)*

> Das ist neu, opt-in und bewusst konservativ. Ohne das Item und den Sender-
> Schritt unten ändert sich nichts, und die Karte zeigt keine Guess-Kanten.

---

## Das Denkmodell — und warum es vorsichtig ist

**Der teure Fehler ist das *falsche* Kabel, nicht das übersehene.** Eine geratene
Kante sieht aus wie eine Messung; wer ihr vertraut, sucht am falschen Link. Die
Heuristik ist deshalb streng und geschichtet:

1. **Byte-Erhaltung** ist der starke Beleg. Auf einem Punkt-zu-Punkt-Kabel ist
   jeder Frame, den A sendet, einer, den B empfängt — also `mean(A.out) ≈
   mean(B.in)` **und** `mean(A.in) ≈ mean(B.out)`, in **absoluter** Menge, nicht
   nur in der Form. Dieser eine Test schlägt die größte Falle: zwei unabhängige
   Ports, die beide dem Büro-Tagesgang folgen, korrelieren stark, aber ihre
   *Mengen* passen nicht zusammen.
2. **Kreuzkorrelation** beider Richtungen muss ebenfalls hoch sein (≥ 0,9).
3. **Ein Mengen-Mindestmaß** — zwei nahezu leerlaufende Ports „passen" trivial;
   über sie wird nichts behauptet.
4. **Flap-Koinzidenz** (beide Ports gehen zusammen runter/rauf) *stützt* nur —
   ein Stromausfall flappt dutzende Ports auf einmal; gemeinsame Ursache, kein
   Kabel.

Und die entscheidende Sicherung — **Persistenz**. Eine einzelne Messung ist
grenzwertig: dasselbe echte Paar kippt über und unter die Schwelle, wenn sich das
Zeitfenster verschiebt. Die Karte **zeichnet deshalb nie aus einem Schnappschuss**.
Der Sender hält die Kandidaten jedes Laufs fest, und eine Kante wird erst
angeboten, wenn sie in einer starken Mehrheit der jüngsten Läufe gesehen wurde
(Default: **8 von den letzten 12**).

Alles ist einstellbar; die Defaults wurden an einem Live-Netz gemessen, nicht am
Schreibtisch gewählt.

---

## Was Sie einrichten

| Baustein | Rolle |
| --- | --- |
| Item `nt.topo.linkguess` (Trapper, Text) | speichert die **namenfreie** Kandidatenliste jedes Laufs (gzip+base64, `ntlg1:`-Marke) |
| Sender-Schritt (link-state) | fährt die Messung ~stündlich, reitet auf dem **vorhandenen** `topo-change-sender`-Cron — **kein neuer Cron** |
| Kartenebene (Leseseite) | `network.topology.linkguessedges` liest die jüngsten Läufe, bestätigt die persistenten Paare und zeichnet sie als gepunktete Guess-Kanten |

### Datenschutz

Der gespeicherte Wert trägt **keine Namen** — nur `hostid:ifindex`-Paare und einen
Score. MAC/IP/Hostnamen sind Kundendaten und bleiben aus der History. Namen werden
erst aufgelöst, wenn Sie die Karte öffnen, für *Ihr* Konto, über die Zabbix-API
(Ihre Leserechte gelten), und eine Guess-Kante wird nur gezeigt, wenn **beide**
Endpunkte Hosts sind, die Sie sehen dürfen.

---

## 1. Das Item importieren

`nt.topo.linkguess` liegt im selben Template wie der Topologie-History-Snapshot:
**`templates/nt_topology_change_template.yaml`** (*NT: Link-state guess
candidates (history)*). Importieren Sie es und verknüpfen Sie es mit demselben
Host, der bereits die Trapper-Items des Senders trägt (z. B. der `Zabbix
server`-Host). Die History-Vorhaltung am Item = wie viele Läufe die
Persistenz-Sperre zurückblicken kann; 14 Tage bei stündlichem Takt sind reichlich.

Lassen Sie das Item weg, bleibt das Feature schlafend — der Sender überspringt den
Push und die Karte zeigt nichts.

## 2. Den Sender-Schritt einschalten

Die Link-Status-Messung ist **teuer** (sie liest Interface-History über viele
Items), läuft deshalb **nicht** bei jedem Sender-Tick. Schalten Sie sie ein, läuft
sie höchstens einmal pro Stunde, auf dem Cron, den Sie schon haben:

```sh
# in /etc/nt-topo-sender.env (oder wo die Umgebung des Senders liegt)
LINKGUESS_ENABLE=1
# optionale Overrides (Defaults gezeigt):
# LINKGUESS_GROUPIDS=$GROUPIDS   # welche Gruppen messen (Default: wie GROUPIDS)
# LINKGUESS_WINDOW=86400         # Messfenster in Sekunden (24 h)
# LINKGUESS_BUCKET=300           # Sampling-Bucket in Sekunden (5 min)
# LINKGUESS_EVERY=3600           # Mindestsekunden zwischen Läufen (1 h)
```

Ein read-only Monitoring-Nutzer genügt — das liest Interface-History, nichts
Privilegiertes. Die Summenzeile des Senders gewinnt ein `linkguess:`-Feld (`ok`,
`skip` innerhalb des Intervalls, `empty` wenn nichts korrelierte, `push-fail` wenn
das Item fehlt).

## 3. Beim Aufbauen zusehen

Persistenz braucht mehrere Läufe. Beim stündlichen Default zeigt sich ein stabiles
Kabel nach etwa 8 guten Stunden. Sie können die Kandidaten in *Latest data* auf
`nt.topo.linkguess` anwachsen sehen oder einfach die Karte öffnen, sobald sie Zeit
hatte.

---

## Feinjustierung

| Einstellung | Wo | Default | Höher für… |
| --- | --- | --- | --- |
| `min_r` | Mess-Action / Kern | 0,9 | strengere Korrelation verlangen |
| `vol_tol` | Kern | 0,45 | mehr Mengen-Asymmetrie tolerieren (riskanter) |
| `LINKGUESS_WINDOW` | Sender-Env | 24 h | über einen längeren Zyklus glätten |
| `LINKGUESS_EVERY` | Sender-Env | 1 h | seltener laufen (günstiger) |
| Confirm-Fenster / min-seen | Kern-Konstanten | 12 / 8 | längere Stabilität vor dem Zeichnen fordern |

`vol_tol` wurde **gemessen**: 0,15 wies selbst ein echtes Leaf-Kabel ab, weil die
schwächere (oft asymmetrische) Rückrichtung die Byte-Erhaltung bestimmt; 0,45
ließ das echte Kabel durch, während 11 Standort-Gruppen weiterhin null
standortübergreifende Falsch-Paare erzeugten. Es weiter zu lockern tauscht
Sicherheit gegen Trefferquote — messen Sie, bevor Sie das tun.
