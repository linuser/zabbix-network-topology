# Blind-spot-Alarmierung einrichten — Network Topology for Zabbix

Wie die **„Vantage / blind spot"**-Ansicht der Karte zu einem **Alarm** wird:
Zabbix feuert, wenn ein ganzer Standort *vom zentralen Server aus* dunkel wird,
weil der Proxy, der ihn überwacht, offline ist — statt dass jemand die Karte
öffnen muss, um es zu bemerken.

*[← Documentation index](README.md)*

> Das ist neu und opt-in. Ohne das Template und den Cron-Job unten ändert sich
> nichts — die Blind-spot-Ansicht bleibt eine nur auf der Karte vorhandene
> Ebene, die du von Hand öffnest.

---

## Das Denkmodell

Ein Host ist ein **blinder Fleck**, wenn der Zabbix-**Proxy**, der ihn überwacht,
offline ist: vom zentralen Server aus ist der Host unerreichbar, während er
vor Ort vollkommen gesund sein kann. Das Modul zeigt das bereits auf der Karte
(die *Vantage / blind spot*-Ebene färbt jeden Host nach seiner
Überwachungsrichtung und umringt die blinden). Dieser Leitfaden verwandelt genau
dieses Signal in zwei Trapper-Items, die ein Trigger beobachten kann:

| Item | Meaning |
| --- | --- |
| `nt.blind.hosts` | Anzahl der Hosts, deren überwachender Proxy offline ist |
| `nt.blind.sites` | Anzahl der verschiedenen offline Proxies/Richtungen, hinter denen sie sitzen |

Der Punkt ist, **einen Standort-Ausfall von einem kaputten Pfad dorthin zu
unterscheiden**. Ein offline Proxy mit zwölf Hosts dahinter ist ein Alarm
(„dieser Standort ist blind"), nicht zwölf „host down"-Alarme.

---

## ⚠️ Der Sender muss als **Super admin** laufen

Das ist der eine nicht-offensichtliche Teil, und er unterscheidet sich von jedem
anderen sender-gefütterten Feature.

Der Blind-spot-Zähler wird aus dem Zabbix-**Proxy-State** abgeleitet — ob jeder
Proxy online ist, gelesen über die `proxy.get`-API. **`proxy.get` ist auf den
Benutzertyp Super admin beschränkt.** Es gibt keine Rollenberechtigung, die einem
Konto vom Typ User oder Admin Proxy-Sichtbarkeit gewährt.

Der Monitoring-Benutzer, als der sich der Sender anmeldet, **muss also ein Super
admin sein**. Mit einem geringeren (read-only) Benutzer liefert die Data-Action
keine Proxy-Information und der Blind-spot-Zähler ist **immer 0** — der Login
gelingt, Health und Change-Count pushen weiterhin, aber die Blind-Items bewegen
sich nie. Wenn deine `nt.blind.*`-Items auf null stehen bleiben, während ein
Proxy wirklich unten ist, ist das der Grund.

> **Warum ein Super-Admin-Credential hier akzeptabel ist.** Der Sender *liest*
> nur (er loggt sich ein, fragt eine Action ab, pusht über `zabbix_sender`) — er
> schreibt nie Konfiguration. Halte sein Passwort in einer **root-eigenen
> `0600`-Datei auf dem Zabbix-Server-Host selbst** (unten). Auf dieser Kiste hat
> `root` ohnehin schon volle Kontrolle über Zabbix (Datenbank, Konfiguration),
> ein dort gespeicherter Super-Admin-Login gewährt einem Angreifer also nichts,
> was `root` auf diesem Host nicht ohnehin schon hätte. Ein API-**Token** hilft
> nicht: ein Token erbt den Typ seines Benutzers, und ein
> Nicht-Super-Admin-Token kann Proxies ebenfalls nicht sehen.

Die History-/Health-/Change-Count-Pushes (siehe
[TOPO-HISTORY-SETUP.md](TOPO-HISTORY-SETUP.md)) brauchen das **nicht** — ein
schlichter read-only Benutzer genügt für diese. Nur die Blind-spot-Spalten
brauchen den Super-Admin.

---

## Das Template

Verlinke **`NT Blind Spots`** (`templates/nt_blind_spot_template.yaml`) an den
Host, dem die Trapper-Items des Senders gehören (`SENDER_HOST`, z. B. der
`Zabbix server`-Host). Es trägt:

- die zwei Trapper-Items oben (`UNSIGNED`, 90-Tage-History) und
- einen **HIGH**-Trigger: `last(/NT Blind Spots/nt.blind.sites) > 0`
  — *„Topology blind spot: N proxy direction(s) offline"*.

Die Items empfangen keine Daten, bis der Sender pusht, und der Trigger
false-feuert nicht auf einem datenlosen Item (`last()` auf einem Item ohne Daten
evaluiert nicht zu `> 0`).

---

## Der Sender + Cron

Die Blind-spot-Zähler reiten auf **demselben** `tools/topo-change-sender.sh`
mit, der `nt.topo.changes` und `nt.health.score` füttert. Wenn du es bereits
fährst, gibt es kein neues Skript — nur den Super-Admin-Benutzer und das Template
oben.

Halte den Login aus der Cron-Zeile heraus, in einer root-eigenen `0600`-env-Datei
auf dem Zabbix-Server-Host:

```bash
# /etc/nt-topo-sender.env   (root:root, chmod 600)
export ZBX_URL="https://zabbix.example.com"
export ZBX_USER="nt-topo-admin"          # a Super admin monitoring user — see above
export ZBX_PASS="…"                      # its password; this file is the only place it lives
export GROUPIDS="12,13,14"               # the SITE groups whose hosts sit behind proxies
export SENDER_HOST="Zabbix server"       # the host that owns the nt.blind.* items
export SENDER_CONF="/etc/zabbix/zabbix_agentd.conf"
```

```cron
*/5 * * * * root set -a; . /etc/nt-topo-sender.env; set +a; \
  /opt/nt-tools/topo-change-sender.sh >/dev/null 2>&1
```

Der Push ist best-effort (`|| true`): ein fehlendes Item lässt nur seinen eigenen
Push scheitern und wird geloggt; die anderen Pushes laufen weiter.

### `GROUPIDS` wählen

`GROUPIDS` ist die Hostgruppen-Auswahl, die der Sender abfragt — und sie
entscheidet, **welche Standorte auf Blindheit überwacht werden**. Ein
Proxy-Ausfall kann nur für Hosts einen Blind-spot-Alarm auslösen, die *in den
abgefragten Gruppen* sind. Setze sie auf die **Standort-/Location-Gruppen, deren
Hosts durch einen Proxy überwacht werden** (ein zentraler Standort, der direkt
vom Server überwacht wird, hat keine blinden Flecken zu finden). Lässt du eine
Gruppe weg, bleibt ein Ausfall dort ungesehen; nimmst du eine Gruppe hinein,
deren Proxy absichtlich/langfristig offline ist, bekommst du einen stehenden
HIGH-Alarm dafür — was genau richtig sein kann oder Lärm, den du ausschließen
willst.

---

## Verifizieren

Fahre den Sender einmal von Hand als root und lies seine Summary-Zeile:

```bash
sudo bash -c 'set -a; . /etc/nt-topo-sender.env; set +a; /opt/nt-tools/topo-change-sender.sh'
# topo-changes: 0 (-) · health: 74/55 · blind: 4h/1s · snapshot: -
```

`blind: 4h/1s` bedeutet vier blinde Hosts hinter einer offline
Proxy-Richtung — das Feature funktioniert von Ende zu Ende. `blind: -h/-s`
(Striche) bedeutet, die Data-Action hat keine Proxy-/Blind-Info geliefert: fast
immer ist der Sender-Benutzer **kein** Super admin (siehe die Warnung oben) oder
der Login ist gescheitert (ein falsches Passwort in der env-Datei meldet sich als
unauthentifizierte Session an, und jede Abfrage macht dann 404).

Prüfe dann *Monitoring → Latest data* auf `SENDER_HOST`, filtere `nt.blind` — die
zwei Items sollten einen Wert tragen, und der Trigger spiegelt `nt.blind.sites`.

---

## Grenzen (by design)

- **Auflösung = Cron-Intervall.** Der Zähler ist so frisch wie der letzte
  Sender-Lauf.
- **Super admin erforderlich** für die Blind-Spalten (siehe oben) — der größte
  einzelne Stolperstein. Die anderen Sender-Items brauchen ihn nicht.
- **`GROUPIDS`-Umfang.** Nur die abgefragten Gruppen werden überwacht; ein
  blinder Fleck in einer nicht abgefragten Gruppe wird nicht gezählt.
