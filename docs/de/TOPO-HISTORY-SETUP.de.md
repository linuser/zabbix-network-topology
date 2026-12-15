# Topologie-Historie einrichten — Network Topology for Zabbix

Wie das Modul die Frage **„Wie war das Netz gestern um 14:00 verkabelt — und was
hat sich seither geändert?"** beantwortet, und das eine Zabbix-Item plus den
Cron-Job, die das möglich machen.

*[← Documentation index](README.md)*

> Das ist neu und opt-in. Ohne das Item und den Cron-Job unten hat der
> History-Slider schlicht keine Topologie-Ebene und sagt das — sonst ändert sich
> nichts am Modul.

---

## Das Denkmodell

Das Modul diffte die Live-Topologie bereits gegen die letzte Abfrage und toastet
„Link A ↔ B erschienen / verschwunden". Diese Baseline lebt im PHP-Cache (APCu)
und ist **flüchtig** — ein php-fpm-Neustart wischt sie weg, und sie hält immer
nur den *letzten* Zustand. Eine Frage nach der Vergangenheit kann sie nicht
beantworten.

Die Lösung ist, einen **vollständigen Snapshot** der Kanten planmäßig zu
persistieren, an einem Ort, der für Zeitreihen gebaut ist: einem Zabbix-**Trapper-Item**.
Ein kleiner Cron-Job fragt das Modul als Monitoring-Benutzer ab, bittet um einen
kompakten Snapshot und pusht ihn. Die **History-Aufbewahrung** des Items
entscheidet dann, wie weit zurück du reisen kannst.

Beim Zurücklesen dekodiert das Modul den Snapshot, der deiner gewählten Zeit
**T** am nächsten liegt, und den jüngsten, diffte sie und hebt auf der Karte
hervor, was seit T weg ist (als Geisterknoten) und was neu ist (hervorgehoben).
Das Diff selbst ist derselbe getestete Code, der die Live-Änderungs-Toasts
treibt.

**Der Snapshot speichert Host-*Labels*.** Wenn du reist, prüft das Modul jeden
Host erneut gegen *deine* Rechte und verwirft alles, was du vielleicht nicht
mehr sehen darfst — so kann die Historie nie einen Namen leaken, den die
Live-Karte verbergen würde.

---

## Das eine Item

> **Am einfachsten:** verlinke das Template **`NT Topology Change`**
> (`templates/nt_topology_change_template.yaml`) an den Host, dem die
> Trapper-Items des Senders gehören. Es trägt bereits die
> Change-Count- und Change-Text-Items; dieses Release ergänzt das Snapshot-Item.
> Die Tabelle steht hier für den Fall, dass du es von Hand ergänzt.

Ergänze dieses Trapper-Item am Host, zu dem der Sender pusht (`SENDER_HOST`):

| Field | Value |
| --- | --- |
| Type | Zabbix trapper |
| Key | `nt.topo.snapshot` |
| Type of information | Text |
| History | `30d` *(= wie weit zurück der Slider reisen kann; nach Geschmack justieren)* |
| Trends | `0` *(Text hat keine Trends)* |

Der Wert ist ein kompakter Kanten-Snapshot, gzip-komprimiert und base64-kodiert,
mit einer `ntsnap1:`-Versionsmarke. Du liest ihn nie von Hand.

---

## Der Cron-Job

Derselbe Sender, der `nt.topo.changes` schon füttert, pusht jetzt auch den
Snapshot — ein `&snapshot=1` an der Abfrage. Wenn du
`tools/topo-change-sender.sh` bereits fährst, **gibt es nichts Neues zu
installieren**: ziehe dieses Release und der nächste Lauf beginnt, das Item zu
füllen.

Ein frisches Setup, alle zwei Minuten, als dedizierter Monitoring-Benutzer (eine
schlichte **User**-Rolle mit Lesezugriff auf die Hostgruppen genügt):

```cron
*/2 * * * * ZBX_URL=https://zabbix.example.com ZBX_USER=nt-topo-monitor \
  ZBX_PASS=... GROUPIDS=24,25 SENDER_HOST='Zabbix server' \
  /opt/nt-tools/topo-change-sender.sh >/dev/null 2>&1
```

> **Nimm einen dedizierten Monitoring-Benutzer.** Die Live-Änderungs-Baseline ist
> benutzerbezogen; ein geteiltes Konto würde sie gegen UI-Sessions
> durcheinanderbringen. Siehe die Kommentare am Kopf von
> `tools/topo-change-sender.sh`.
>
> Eine schlichte **User**-Rolle genügt für die History-, Change-Count- und
> Health-Pushes. Die **blind-spot**-KPI ist die eine Ausnahme — sie liest
> Proxy-State, den Zabbix auf Super admins beschränkt, dieses eine Feature
> braucht also einen Super-Admin-Sender. Siehe
> [BLIND-SPOT-SETUP.md](BLIND-SPOT-SETUP.md).

Der Snapshot-Push ist best-effort: fehlt das Item, scheitert dieser eine Push und
wird geloggt, und die Change-Count-/Health-Pushes laufen trotzdem weiter.

---

## Benutzung

Öffne den History-Slider (der Uhren-Toggle in der Toolbar) mit einer
Hostgruppen-Auswahl. Wo Snapshots im Fenster existieren, zeigt der Slider
Marker. Zieh auf einen Marker: die Karte hebt Links hervor, die damals
existierten und jetzt weg sind, und Links, die seither neu sind, mit einer kurzen
„changes at T"-Zusammenfassung.

---

## Grenzen (by design)

- **Auflösung = Cron-Intervall.** „Now" am Slider ist der jüngste Snapshot, nicht
  der Live-Graph — ein paar Minuten Verzug, was für eine History-Ansicht in
  Ordnung ist.
- **Nur Gruppen-Auswahl.** Zeitreise paart sich mit einer Hostgruppen-Auswahl,
  wie der Severity-Slider. Der Host-+-Hops-Fokusmodus hat noch keine
  Topologie-Historie.
- **Sehr große Netze.** Ein Snapshot ist gedeckelt (4000 Kanten) mit einem
  `truncated`-Flag statt stillschweigend abzuschneiden. gzip hält ein
  2000-Kanten-Netz auf ein paar KB; wenn du größer fährst, miss die History-Größe
  des Items, bevor du die Aufbewahrung erhöhst.
