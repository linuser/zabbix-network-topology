# Präsenz- & IP-Konflikt-Alarmierung einrichten — Network Topology für Zabbix

Die FDB- und ARP-Tabellen der Switches in **Ereignisse** verwandeln: Zabbix
löst aus, wenn ein Gerät an einen anderen Port **wandert**, **umadressiert** wird
oder — die Schlagzeile — wenn **zwei Geräte eine IP beanspruchen** (ein
Adresskonflikt, der für beide die Verbindung bricht), statt dass es jemand von
Hand bemerkt.

*[← Documentation index](README.md)*

> Das ist neu und opt-in. Ohne das Template und den Cron-Job unten ändert sich
> nichts.

---

## Das Denkmodell

Das Modul löst MACs bereits zu Switch-Ports auf (der [MAC/IP-Finder](FDB-SETUP.md))
aus der Forwarding-Datenbank (FDB) und ARP-Tabelle jedes Switches. Dieses Feature
ergänzt die **Zeitachse**: es nimmt dasselbe Bild bei jedem Poll und vergleicht
es mit dem letzten. Vier Signale kommen heraus, als Trapper-Items gepusht, die
ein Trigger beobachten kann:

| Item | Bedeutung |
| --- | --- |
| `nt.presence.conflicts` | IPs, die **genau jetzt** von zwei oder mehr MACs beansprucht werden, **innerhalb einer Hostgruppe** |
| `nt.presence.moved` | MACs, die seit dem letzten Poll Access-Port oder Switch gewechselt haben |
| `nt.presence.ip_changed` | MACs, deren IP sich seit dem letzten Poll geändert hat |
| `nt.presence.new` | seit dem letzten Poll neu gesehene MACs (nur Metrik, siehe unten) |
| `nt.presence.text` | menschenlesbare Liste all dessen |

### Warum der IP-Konflikt auf eine Hostgruppe begrenzt ist

Ein IP-Konflikt bedeutet nur etwas **innerhalb einer Broadcast-Domäne**. Dieselbe
private Adresse (`10.0.0.10`) sitzt an dutzenden Kundenstandorten völlig
legitim — über Standorte hinweg verglichen wäre jeder Standort ein dauerhafter
Fehlalarm. Ein Konflikt wird deshalb nur gemeldet, wenn zwei MACs eine IP
**innerhalb derselben Hostgruppe** beanspruchen. Die Gruppe des
**ARP-meldenden Routers** definiert diese Domäne: das ist die Kiste, die beide
Ansprüche tatsächlich auf einer Leitung gesehen hat.

---

## Kein Super-Admin nötig

Dieses Feature liest nur Host-, Item- und Hostgruppen-Daten — **ein einfaches
read-only Konto vom Typ User mit Leserecht auf die Hostgruppen genügt.** Es
berührt `proxy.get` nicht. (Es braucht damit *weniger* als die
[Blind-Fleck-Alarmierung](BLIND-SPOT-SETUP.md), die einen Super-Admin verlangt;
reitet Präsenz auf dem geteilten Sender unten, erbt es schlicht den Nutzer, unter
dem der läuft.)

> **Ein dedizierter Monitoring-Nutzer wird dennoch verwendet.** Die Diff-Basis
> liegt in APCu und ist **nutzer-skopiert** — ein Nutzer, der mit interaktiven
> UI-Sitzungen geteilt wird, würde seine eigene Basis zwischen den Polls
> durcheinanderbringen, und jeder Poll sähe aus, als hätte sich das ganze Netz
> gerade geändert. Der geteilte Sender läuft bereits als dedizierter Nutzer. MACs
> und IPs sind Kundendaten, und das gepushte `nt.presence.text` landet nur in der
> History dieser Instanz.

---

## Das Template

Importieren und verknüpfen Sie **`NT Presence`**
(`templates/nt_presence_template.yaml`) mit dem Host, der die Trapper-Items des
Senders besitzt (`SENDER_HOST`, z. B. der `Zabbix server`-Host). Es trägt die
fünf Items oben und drei Trigger:

- **HIGH** — `last(/NT Presence/nt.presence.conflicts) > 0` — *„IP conflict
  detected: N address(es)"*.
- **WARNING** — `last(/NT Presence/nt.presence.moved) > 0` — ein Gerät hat
  Port/Switch gewechselt (ein Umstecken oder ein Roam).
- **INFORMATION** — `last(/NT Presence/nt.presence.ip_changed) > 0` — eine MAC
  wird mit einer anderen IP gesehen.

`nt.presence.new` hat per Default **keinen Trigger**: in einem DHCP-Client-Netz
erscheinen neue MACs bei jedem Poll, ein „neues Gerät"-Alarm wäre also Rauschen.
Es bleibt als Metrik zum Graphen erhalten; ergänzen Sie selbst einen Trigger,
wenn Ihr Netz stabil genug für einen ist. Die Trigger feuern nicht fälschlich auf
einem datenlosen Item.

---

## Der Sender — kein neuer Cron

Präsenz fügt **keinen** eigenen Sender und keinen eigenen Cron hinzu. Es reitet
auf dem vorhandenen `tools/topo-change-sender.sh` — demselben, der bereits
`nt.topo.changes`, `nt.health.score`, `nt.blind.*` und `nt.topo.snapshot`
speist. Dieser eine Cron-Job meldet sich einmal an und pollt in derselben Sitzung
auch die Präsenz-Action und pusht `nt.presence.*`. Ein Login, ein Cron, eine
Env-Datei für alle NT-Trapper-Metriken — mit Absicht, um einen separaten Cron je
Feature zu vermeiden.

Wenn Sie den Change-Sender also schon betreiben (siehe
[TOPO-HISTORY-SETUP.md](TOPO-HISTORY-SETUP.md) /
[BLIND-SPOT-SETUP.md](BLIND-SPOT-SETUP.md)), gibt es **für den Sender nichts Neues
zu installieren** — importieren und verknüpfen Sie nur das `NT Presence`-Template
oben, und der nächste Lauf beginnt zu pushen. Der Präsenz-Push ist best-effort
(`|| true`): ist das Template nicht verknüpft, wird nur sein eigener Push
übersprungen, der Rest läuft weiter.

Wenn Sie den Change-Sender noch **nicht** betreiben, richten Sie ihn einmal nach
jenen Anleitungen ein (root-eigene `0600`-Env-Datei mit
`ZBX_URL`/`ZBX_USER`/`ZBX_PASS`/`GROUPIDS`/`SENDER_HOST`, eine `*/5 * * * *`-
Cron-Zeile). Präsenz kommt dann gratis mit.

### `GROUPIDS`

Präsenz nutzt **dieselben** `GROUPIDS` wie der geteilte Sender — die Gruppen,
deren Switches/Router die FDB/ARP-Items tragen. Weil der Konflikt gruppen-lokal
ist, definiert diese Auswahl zugleich die verglichenen Broadcast-Domänen. Es gibt
keinen separaten Präsenz-Scope zu konfigurieren.

---

## Prüfen

Fahren Sie den geteilten Sender einmal von Hand als root und lesen Sie den
`presence:`-Teil seiner Summenzeile:

```bash
sudo bash -c 'set -a; . /etc/nt-topo-sender.env; set +a; /opt/nt-tools/topo-change-sender.sh'
# topo-changes: 0 (-) · health: 74/55 · blind: 4h/1s · snapshot: ok · presence: 1c/0m/0i/3n
```

`presence: 1c/0m/0i/3n` = ein Konflikt, null gewandert, null IP-geändert, drei
neu.

Der **erste Lauf meldet keine** Moves/Neu/IP-Änderungen (es gibt keinen
vorherigen Poll zum Vergleichen) **meldet aber Konflikte** — ein Konflikt ist ein
Ist-Zustand, kein Diff. Prüfen Sie dann *Monitoring → Latest data* auf
`SENDER_HOST`, Filter `nt.presence` — die Items sollten einen Wert tragen und
`nt.presence.text` das Detail.

---

## Grenzen (bewusst)

- **Auflösung = Cron-Intervall.** Ein Move/Konflikt wird beim nächsten Poll
  gesehen.
- **`new` ist in Client-Netzen laut** und trägt per Default keinen Trigger.
- **Konflikt braucht beide MACs ortbar.** Beide Adressen müssen in der
  ARP-Tabelle eines gepollten Routers auftauchen, damit der Konflikt gesehen
  wird.
- **Eine IP pro MAC in v1.** Eine MAC mit mehreren IPs behält für den Diff die
  jüngste; multi-homed Hosts werden noch nicht vollständig verfolgt.
- **Split-Group-Geräte und `new`.** Wenn der Access-Switch eines Geräts und sein
  ARP-meldender Router in verschiedenen Hostgruppen sitzen, wird es einmal pro
  Gruppe verfolgt (sein Konflikt-Scope bleibt korrekt — nur die Gruppe des
  Routers hat die IP). Lässt ARP diese IP für einen einzelnen Poll fallen, kann
  das Gerät einmal in `nt.presence.new` auftauchen. In der Praxis harmlos: `new`
  trägt per Default keinen Trigger.
- **Gruppe, nicht VLAN.** Die Konflikt-Domäne ist die Hostgruppe, nicht das
  802.1Q-VLAN — das FDB-VLAN-Tag ist zu lückenhaft, um sich darauf zu verlassen.
  Die Hostgruppe ist die verlässliche Grenze.
