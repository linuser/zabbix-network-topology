# UniFi-Einrichtung — Network Topology für Zabbix

Wie das Modul **UniFi-Geräte** zeichnet — Switches, APs und das Gateway — mit ihren
**Ports** und der **Uplink-Topologie**, und was es bewusst nicht zeigen kann.

*[← Documentation index](README.md)*

> Das ist opt-in und nutzt ein bestehendes Template. Ohne UniFi-Hosts in Zabbix
> verhält sich das Modul genau wie zuvor — sonst ändert sich nichts.

---

## Das gedankliche Modell

UniFi-Geräte werden **nicht über SNMP gepollt** wie ein HPE-, Aruba-, Cisco- oder
MikroTik-Switch. Sie werden über die **UniFi Network API** überwacht — ein
Zabbix-HTTP-Agent-Template, das mit Ihrem UniFi-Controller (UDM / Cloud Key /
selbst gehostet) spricht und jedes adoptierte Gerät als eigenen Zabbix-Host
entdeckt.

Das Modul sieht UniFi also durch eine andere Tür. Es erkennt diese Hosts an den
Items, die jenes Template anlegt, **ohne Konfiguration**, und bildet sie auf
dasselbe Bild ab wie die SNMP-Switches.

## Was Sie brauchen

Das Community-Template-Paar **„UniFi Network API"**, verknüpft mit Ihrem
Controller-Host und seinen Geräten:

- **UniFi Network API** — auf dem Controller-/Gateway-Host.
- **UniFi Network API – Device** — auf jedem entdeckten Gerät (Switches, APs).
  Das ist das, worauf es hier ankommt: Es trägt die Per-Port-Items und die
  `uplink.id`, die das Modul liest.

Wenn Ihre Geräte bereits in Zabbix mit Items wie `port.state[1]`, `port.speed[1]`,
`port.poe.state[1]` und `uplink.id` erscheinen, sind Sie fertig — das Modul greift
sie beim nächsten Laden der Karte auf. Die Erkennung erfolgt über das
**Vorhandensein von Items**, nicht über den Template-Namen, ein Umbenennen des
Templates ändert also nichts.

## Was das Modul zeigt

- **Topologie.** Die `uplink.id` jedes Geräts ist die UUID seines Upstream-Geräts,
  und diese UUID ist der Zabbix-Hostname des Upstream-Hosts — das Modul verbindet
  sie also zum echten **Uplink-Baum** (AP → Switch → Gateway), ohne dass LLDP nötig
  ist. Diese Kanten tragen im Kanten-Panel ein **UniFi**-Badge.
- **Ports (Faceplate).** Klicken Sie einen UniFi-Switch an, und die Frontplatte zeigt
  jeden Port mit seinem **State** (up/down), seiner **Speed**, dem Stecker (RJ45/SFP)
  und **PoE** (ein leuchtender Port liefert Strom). Das ist dieselbe Faceplate, die
  die SNMP-Switches bekommen, inline und im **NT Faceplate**-Dashboard-Widget.
- **Health.** Down-Ports zählen zur Interface-Health des Geräts wie bei jedem anderen
  Switch.

## Was es bewusst nicht zeigt (und warum)

- **Per-Port-Traffic.** Die UniFi Network Integration API stellt **keinen**
  Per-Port-Byte-Zähler bereit — das Geräte-JSON trägt Per-Port-State/Speed/PoE, aber
  kein Traffic-Feld (gemessen 2026-10-26). Der einzige Durchsatz, den UniFi meldet,
  ist **auf Geräteebene** (`uplink.rx`/`uplink.tx`), nicht pro Port. UniFi-Port-Zeilen
  zeigen daher keine Traffic-Balken; das ist ehrlich, kein Bug. Per-Port-Traffic zu
  bekommen bräuchte eine andere Datenquelle (die klassische Controller-`/stat/device`-`port_table`
  oder SNMP) — ein separater Aufwand, nicht diese Integration.
- **STP / FDB / LLDP-Port-Paare.** Nicht Teil der UniFi-API, die Loop/Ring-,
  MAC-Finder- und Exakt-Remote-Port-Features gelten also nicht für UniFi-Kanten. Für
  Ihre SNMP-Switches funktionieren sie weiter.

## Access Points: Radios, Client-Zahl und Air-Utilization

Ein UniFi-AP-Knoten auf der Karte zeigt sein **WLAN** im Knoten-Detail-Panel
(anklicken): die Radios pro Band (Kanal, Breite, Standard, z. B.
`2.4 GHz → Ch 6 · 20 MHz · 802.11n`), direkt aus der Integration API gelesen
(`radio.*`). Ein blaues Badge am Knoten trägt die **Client-Zahl**, und das
Detail-Panel sowie das **NT WLAN**-Widget ergänzen die **Air-Utilization** pro Band
(die `Air`-Spalte / `Util`-Zeile, in Prozent).

Client-Zahl und Air-Utilization sind **nicht** in der Integration API. Seit 5.5.83
kommen sie aus der **klassischen Controller-API**
(`/proxy/network/api/s/<site>/stat/device`, die `num_sta` und
`radio_table_stats[].cu_total` trägt) als **Items auf dem UniFi-AP-Host selbst**,
mit demselben **API-Key** — kein zweiter SNMP-Host und kein IP-Join. Fügen Sie diese
Items pro AP-Host hinzu (ein Master-Call, drei abhängige Items):

- **Master** — HTTP agent, Key `unifi.classic.device`, Typ *Text*, URL
  `https://<controller>/proxy/network/api/s/<site>/stat/device`, Header
  `X-API-KEY: {$UNIFI_NETWORK_API_KEY}`, *SSL verify peer/host: No*. Ein
  JavaScript-Preprocessing-Schritt reduziert das Array auf dieses Gerät (gleicht
  `_id`/`mac` gegen `{HOST.HOST}` ab) und gibt `JSON.stringify(dev)` zurück.
- **`wlan.clients`** (unsigned) — abhängig vom Master, JSONPath `$.num_sta`.
- **`wlan.cu[2.4]`** / **`wlan.cu[5]`** (float, `%`) — abhängig, wähle das Radio mit
  `radio == "ng"` (2.4 GHz) bzw. `"na"` (5 GHz) und gib dessen `cu_total` zurück.
- **`wlan.ssids`** (text) — abhängig vom Master; falte `vap_table` nach `essid`
  (summiere `num_sta` über die Bänder, behalte `is_guest`) zu einer kompakten
  JSON-Liste `[{ssid,clients,guest},…]`. Das Detail-Panel listet die SSIDs mit ihrer
  Client-Zahl (Gast-SSIDs markiert), und das NT WLAN-Widget zeigt sie in einer
  `SSIDs`-Spalte.
- **`wlan.satisfaction`** (unsigned) — abhängig vom Master. Der 0–100-Erfahrungswert
  des APs, gezeigt als farbiger `Sat`-Wert. **Kein schlichter JSONPath:** Ein AP ohne
  Clients meldet `satisfaction: -1` (ein Sentinel), und ein unsigned-Item lehnt den
  negativen Wert ab. Nutze einen **JavaScript**-Schritt, der einen fehlenden oder
  negativen Wert auf 100 abbildet (idle = nichts zu beklagen) und sonst den Score
  zurückgibt:

  ```javascript
  var d = JSON.parse(value), s = d.satisfaction;
  return (s == null || s < 0) ? 100 : s;
  ```

  Setze einen **Trigger** darauf (z. B. `min(/host/wlan.satisfaction,5m) < {$WLAN.SAT.WARN}`
  warning, `< {$WLAN.SAT.HIGH}` high), sodass ein degradierter AP auf der Karte
  orange/rot wird — das Modul spiegelt den Trigger, es alarmiert nicht selbst.

Der 802.11-Standard bleibt aus der Integration API (die klassischen Radio-Stats
tragen ihn nicht); Kanal, Clients und Utilization kommen aus der klassischen API.
Hat ein AP keine solchen Items, zeigen sich die Radios trotzdem — nur ohne Badge und
ohne Utilization.

## Gemischte Umgebungen

Ein Standort mit sowohl UniFi (API) als auch SNMP-Switches (HPE, Cisco, MikroTik …)
zeichnet beide auf einer Karte. Die `uplink.id` eines UniFi-Geräts zeigt nur auf
andere UniFi-Geräte, ein Kabel **zwischen** einem UniFi-Switch und einem
Nicht-UniFi-Switch wird also nur dann gezeichnet, wenn die Nicht-UniFi-Seite es über
LLDP/CDP meldet.
