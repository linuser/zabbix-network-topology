# Service-Fokus einrichten — Network Topology für Zabbix

Wie das Modul Sie einen **betrieblichen Dienst** („Webshop", „Mailflow") als
Einheit auf der physischen Karte betrachten lässt — die Hosts, auf denen er läuft,
den Switch, der sie zusammenbindet, und die Messpunkte jedes Hosts — und die zwei
Arten von Tag, die Sie dafür setzen.

*[← Documentation index](README.md)*

> Das ist neu und opt-in. Ohne die Tags unten ändert sich nichts: ein Host ohne
> `nt:service`-Tag hat schlicht keinen Dienst zum Fokussieren, und die
> Service-Section des Detailpanels erscheint nicht.

---

## Das Denkmodell

Ein betrieblicher Dienst ist kein Gerät — er ist eine Handvoll Hosts, die
zusammen etwas liefern (ein Web-Frontend, seine Datenbank, ein Load Balancer). Auf
der physischen Karte sind diese Hosts unter dutzenden anderen verstreut. Der
**Service-Fokus** stellt sie — und den Switch, der sie verbindet — allein auf die
Karte, sodass Sie den Dienst so sehen, wie sein Betreiber ihn denkt.

Zwei Tags treiben ihn, und sie beantworten zwei getrennte Fragen:

- **Welche Hosts gehören zum Dienst?** → ein Host-Tag `nt:service=<label>`.
- **Wie steht es um die Gesundheit des Dienstes, Prüfung für Prüfung?** →
  Item-Tags `nt:check`.

Das Modul erfindet nie Mitgliedschaft. Es liest **nicht** den nativen
Zabbix-Service-Baum, um zu entscheiden, welche Hosts dazugehören (dieser Baum
kennt nur Hosts mit einem offenen Problem, ein gesunder Dienst sähe also leer
aus). Mitgliedschaft ist das Tag, das Sie setzen, das Bild ist also dasselbe, ob
der Dienst läuft oder nicht.

### Host-Status und Service-Status werden getrennt gezeigt

Das Detailpanel hält **Host-Erreichbarkeit** und **Service-Prüfungen** mit Absicht
auf verschiedenen Zeilen. Ein Host kann ICMP tadellos beantworten, während der
HTTP-Check auf ihm 503 zurückgibt — das ist genau der sehenswerte Fall. Ein
einzelner mehrdeutiger farbiger Punkt würde ihn verbergen; zwei beschriftete
Zeilen („Host status: Reachable" über einem roten Check-Wert) nicht.

---

## Das Host-Tag (je Host im Dienst)

Setzen Sie dieses Tag an **jeden Host**, der Teil des Dienstes ist — direkt am
Host oder in einem Template, das Sie mit ihnen verknüpfen:

| Tag | Wert | Bedeutung |
|---|---|---|
| `nt:service` | `<label>` (Freitext, z. B. `Webshop`) | Dieser Host gehört zum Dienst namens `<label>`. |

- **Der Wert ist das Dienst-Label**, das im Picker und im Banner gezeigt wird.
  Nutzen Sie dieselbe Schreibweise an jedem Mitglieds-Host — der Abgleich ist
  case-insensitiv, aber gezeigt wird das Label, das Sie getippt haben.
- **Ein Host darf mehrere `nt:service`-Tags tragen** (eines je Dienst, dem er
  dient — z. B. eine geteilte Datenbank). Bis zu 16 je Host werden gelesen.
- Hosts mit demselben Label bilden einen Dienst. Die Umkehrabbildung (Label →
  Hosts) wird im Browser aus dem geladenen Graphen gebaut; kein zusätzlicher
  API-Aufruf.

## Die Item-Tags (die Messpunkte)

Taggen Sie jedes Item, dessen letzter Wert ein **Prüfergebnis** für den Dienst
ist, mit:

| Tag | Wert | Bedeutung |
|---|---|---|
| `nt:check` | *(beliebig / leer)* | Dieses Item ist ein Service-Messpunkt — zeige seinen letzten Wert + Alter im Panel. |

- Der **Wert des Tags wird ignoriert** — nur seine Anwesenheit markiert das Item.
  Taggen Sie das HTTP-Status-Item, das Queue-Tiefe-Item, das
  Zertifikats-Alter-Item … was auch immer Ihnen sagt, dass der Dienst seine
  Aufgabe erfüllt.
- Bis zu 12 `nt:check`-Items je Host werden gezeigt, nach Namen sortiert.
- Items werden **read-only über die Zabbix-API** gelesen, rechte-gated: ein
  Nutzer sieht nur die Hosts und Items, die er sehen darf.

---

## Was Sie bekommen

1. **Im Detailpanel eines Hosts** — eine **Service**-Section, die den/die Dienst(e)
   auflistet, zu denen der Host gehört, je mit einem **Show on map**-Button, und
   darunter die **Prüfergebnisse**: die Erreichbarkeit des Hosts in eigener Zeile,
   dann jedes `nt:check`-Item mit letztem Wert und Alter.
2. **Show on map** fokussiert die Karte auf diesen Dienst: seine Mitglieds-Hosts
   **plus den Switch, der sie verbindet** (jeder Knoten, der direkt zu zwei oder
   mehr Mitgliedern benachbart ist). Ein Banner nennt den Dienst und wie viele
   Hosts gezeigt werden.
3. **Clear focus** kehrt zur Gesamtkarte zurück.
4. **Im Faceplate-Dashboard-Widget** — die Fußzeile zeigt eine
   `Service: <labels>`-Zeile für die `nt:service`-Tags des Hosts, sodass ein
   Wallboard auf einen Blick sagt, welchem Dienst ein Switch dient. Ein
   Dashboard-Widget zeigt einen Host und filtert die Karte nicht, das ist also nur
   die Mitgliedschaft — der Fokus selbst (Punkte 2–3) lebt auf der Karte.

Der verbindende Switch wird durch eine reine Regel aufgenommen — ein Knoten, der
zu **zwei oder mehr** Mitgliedern benachbart ist, wird gezeichnet, ein Switch, der
nur ein Mitglied berührt, nicht, und ein unbeteiligter Knoten wird nie
hereingezogen. Zwei Mitglieder ohne gemeinsamen Nachbarn zeigen nur die zwei Hosts.

> **Kein neuer Graph, keine Service-Kante.** Der Service-Fokus nutzt den
> vorhandenen Fokus-Mechanismus auf einer neuen Auswahlquelle. Er zeichnet keinen
> „Service"-Link — eine Linie auf dieser Karte ist immer ein Kabel.

## Einen Dienst aus der Toolbar wählen

Sie müssen nicht erst einen Mitglieds-Host finden. Ein **Service ▾**-Menü in der
Toolbar listet jeden `nt:service` auf der aktuellen Karte mit seiner
Mitgliederzahl; ein Klick fokussiert ihn, und **Clear focus** kehrt zur
Gesamtkarte zurück. Das Menü erscheint nur, wenn die Karte `nt:service`-Tags
trägt.

## Live-Service-Status (optional)

Die Fokus-Mitgliedschaft ist tag-basiert und funktioniert für sich. Wenn Sie
zusätzlich einen **Zabbix-IT-Service** (Services → Services) pflegen, der
**exakt wie der `nt:service`-Tag-Wert heißt** (Groß-/Kleinschreibung egal),
reichert das Modul die Ansicht um den echten Status dieses Dienstes an:

- das **Fokus-Banner** zeigt einen Status-Chip (`Status: OK` / `High` / …),
- jede Service-Zeile im **Detailpanel** eines Hosts zeigt denselben Chip.

Der Status wird live über `service.get` gelesen und ändert nie, welche Hosts
gezeigt werden — die Mitgliedschaft bleibt bei den Tags. Kein passender
IT-Service → **No linked service** (ein gedämpfter Chip), nie ein falsches grünes
„OK". Der Status bildet ab, wie Zabbix ihn meldet: `-1` → OK, `0` → *Not
classified* (ein echtes, nicht klassifiziertes Problem — nicht „Normal"), `1`–`5`
→ die Problem-Severity.

---

## Durchgespieltes Beispiel (erfunden)

Dienst **`Webshop`** über drei Hosts, alle an einen Access-Switch verkabelt:

| Host | `nt:service` | `nt:check`-Items |
|---|---|---|
| `web-frontend-01` | `Webshop` | `web.test.rspcode[storefront]`, `net.tcp.service[https]` |
| `web-frontend-02` | `Webshop` | `web.test.rspcode[storefront]` |
| `shop-db-01` | `Webshop` | `pgsql.queries.slow`, `custom.replication.lag` |

Klicken Sie einen der drei → das Panel zeigt **Service: Webshop** und die Checks
dieses Hosts. **Show on map** lässt die drei Hosts und den Switch, den sie teilen,
auf der Karte; alles andere fällt weg. Ist `web-frontend-01` erreichbar, sein
`web.test.rspcode[storefront]` aber 503, zeigt das Panel **Host status:
Reachable** über einem roten **503** — die zwei Fakten, getrennt gehalten.
