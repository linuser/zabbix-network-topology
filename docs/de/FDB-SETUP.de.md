# MAC/IP finder einrichten — Network Topology for Zabbix

Wie das Modul die Frage **„An welchem Switch-Port hängt diese MAC?"**
beantwortet, und die vier Zabbix-Items, die du dafür an einem Switch ergänzt.

*[← Documentation index](README.md)*

> Das ist neu und opt-in. Ohne die Items unten hat der Finder für diesen Switch
> schlicht keine Daten und sagt das — sonst ändert sich nichts am Modul.

---

## Das Denkmodell

Eine MAC-Adresse steht in der Forwarding-Datenbank (FDB) **jedes** Switches auf
ihrem Pfad — auf jedem am *Uplink*-Port, der dem Gerät zugewandt ist. Ein roher
FDB-Lookup liefert deshalb mehrere Treffer und keine Antwort. Der nützliche ist
der **Access-Port**: der einzige Port, an dem die MAC lebt und der **kein**
Uplink ist.

Das Modul liest die FDB jedes Switches aus Zabbix, wandelt `MAC → bridge-port`
in `MAC → echter Portname` um und meldet den Access-Port — und ist ehrlich, wenn
es nicht sicher sein kann (mehrere Kandidaten, oder die MAC nur auf Uplinks).

**Es macht nie selbst SNMP.** Es liest die Werte von `walk[]`-Items, die Zabbix
(über seinen Proxy, falls vorhanden) bereits gesammelt hat. Das ist der ganze
Punkt: Es funktioniert für Switches hinter einem Proxy, den das Frontend nicht
direkt erreichen kann.

---

## Die vier Items (je Switch)

> **Am einfachsten:** verlinke das fertige Template **`NT FDB by SNMP`**
> (`templates/nt_fdb_snmp.yaml`) an deine Switches — es trägt genau die vier
> Items unten. Die Tabelle steht hier für den Fall, dass du sie von Hand oder in
> ein eigenes Template ergänzt. (Die Suche nach IP hat ihr eigenes Template,
> `NT ARP by SNMP`, in derselben Datei — verlinke es ans Gateway, siehe unten.)

Ergänze diese am Switch-Host — direkt oder in einem Template, das du an deine
Switches verlinkst. Alle sind **SNMP agent**-Items; der Walk kommt ins Feld
**SNMP OID** (Zabbix 6.0+ `walk[...]`), der **Key ist fest** (das Modul findet
die Items über diese Keys):

| Name (frei) | Key (**exakt**) | SNMP OID | Info type |
|---|---|---|---|
| NT FDB (dot1d) | `nt.fdb.dot1d` | `walk[1.3.6.1.2.1.17.4.3.1.2]` | Text |
| NT FDB (dot1q, per-VLAN) | `nt.fdb.dot1q` | `walk[1.3.6.1.2.1.17.7.1.2.2.1.2]` | Text |
| NT bridge-port → ifIndex | `nt.fdb.baseport` | `walk[1.3.6.1.2.1.17.1.4.1.2]` | Text |
| NT ifName (port names) | `nt.fdb.ifname` | `walk[1.3.6.1.2.1.31.1.1.1.1]` | Text |

- **`nt.fdb.baseport` ist nicht optional.** Die FDB liefert *bridge-port*-Nummern,
  und ein bridge-port ist **kein** ifIndex. Ohne dieses Item löst ein Treffer nur
  auf eine bridge-port-Nummer auf, nicht auf einen Port.
- **`nt.fdb.ifname`** wandelt den ifIndex in einen lesbaren Portnamen. Ohne es
  zeigt der Finder die ifIndex-Nummer statt des Namens.
- **`nt.fdb.dot1q`** genügt für sich allein auf VLAN-fähigen Switches, die nur
  die Q-BRIDGE-FDB füllen; auf klassischen Switches genügt `nt.fdb.dot1d`. Beide
  zu haben ist in Ordnung — der Finder entdoppelt.
- **Update-Intervall:** die FDB altert (~300 s standardmäßig). 2–5 min sind ein
  sinnvolles Intervall. **History:** kurz (ein Tag reicht reichlich) — das ist
  eine Live-Momentaufnahme, kein Trend.

Prüfe mit `tools/nt-fdb-probe.sh <ip>`, ob ein Switch diese Daten überhaupt
liefert, bevor du die Items verdrahtest (es zählt Einträge, gibt nie MACs aus).

---

## Optional: Suche per IP-Adresse (ARP)

Der Finder nimmt auch eine **IP-Adresse** an (IPv4 oder IPv6). Er löst sie über
die **ARP/ND-Tabelle** eines Routers oder L3-Switches zu einer MAC auf und fährt
dann den normalen FDB-Lookup — so bekommst du den Access-Port direkt aus einer
IP. Ergänze diese Items am Gerät, das jene Tabellen hält (dem Gateway dieser
Hosts):

| Name (frei) | Key (**exakt**) | SNMP OID | Info type |
|---|---|---|---|
| NT ARP (IPv4 → MAC) | `nt.arp` | `walk[1.3.6.1.2.1.4.22.1.2]` | Text |
| NT ND (IPv6 → MAC) | `nt.nd` | `walk[1.3.6.1.2.1.4.35.1.4]` | Text |

- Dieselbe Art Item wie die vier oben: **SNMP agent**, Walk im Feld **SNMP OID**,
  **fester Key**. Lege sie auf den **Router / L3-Switch**, nicht auf die
  Access-Switches.
- `nt.arp` = `ipNetToMediaPhysAddress` — die klassische **IPv4**-ARP-Tabelle.
- `nt.nd` = `ipNetToPhysicalPhysAddress` — die **IPv6**-Nachbar-Tabelle (ND).
- Mehrere Router können die Items jeweils tragen; der Finder nimmt den
  **neuesten** Eintrag über sie hinweg. Intervall/History wie bei den FDB-Items
  (beide Tabellen altern).
- Prüfe ein Gerät zuerst mit `tools/nt-arp-probe.sh <ip>` — es zählt beide
  Tabellen und zeigt eine **maskierte** Beispielzeile (nie eine echte MAC oder
  IP).

**IPv6-Abkürzung:** eine Link-Local- oder SLAAC-Adresse trägt die MAC in sich
(EUI-64), der Finder löst diese also **ganz ohne Item** auf — `nt.nd` wird nur
für Privacy-Extension-/DHCPv6-Adressen gebraucht. Ohne diese Items funktioniert
die MAC-Suche unverändert; nur die IP-Suche hat keine Daten.

---

## Was es dir sagen kann und was nicht (Ehrlichkeit)

- **Access vs Uplink** wird aus **LLDP** entschieden, wo der Switch es hat: ein
  lokaler Port, dessen LLDP-Nachbar Bridge/Router-Capability ankündigt, ist ein
  Uplink, alles andere ist Access. Switches ohne LLDP fallen auf eine
  **Heuristik** zurück (ein Port, der viele MACs trägt, wird als Uplink
  behandelt) — schwächer, weil ein Access-Port zu einem **Hypervisor** (viele
  VMs) oder einem **nachgelagerten unmanaged Switch** wie ein Uplink aussieht.
  Das Panel sagt, welche Methode hinter der Antwort stand. Wenn mehrere
  Access-Ports passen, sagt der Finder **ambiguous** und zeigt sie alle, statt
  einen zu raten.
- **Jeder Treffer trägt einen Zeitstempel.** „An Port 18" ist immer eine
  Momentaufnahme; der Finder zeigt, wie alt sie ist.
- **Keine Daten für einen Switch** (Items fehlen, oder der Switch legt die FDB
  nicht offen) wird als solche gemeldet — sie wird nicht stillschweigend
  verworfen.
