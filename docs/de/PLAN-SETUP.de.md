# Plan view — Network Topology für Zabbix

Legen Sie ein **Hintergrundbild** — ein Luftbild, einen Standortplan, einen
Grundriss — hinter die Karte und ziehen Sie Ihre Geräte auf ihren **echten
physischen Platz**. Die klassische WLAN-Planungsansicht (UniFi/Ekahau), aber mit
dem Live-Zabbix-Status auf jedem Marker. Funktioniert auch drinnen, wo eine
Satellitenkarte nutzlos ist.

*[← Documentation index](README.md)*

**🇬🇧 English**

> Opt-in und nicht-destruktiv. Ohne Hintergrundbild zeigt der Plan-Tab nur einen
> leeren Zustand mit einer Aufforderung; sonst ändert sich nichts.

---

## Was es ist

Ein neuer **Plan**-Tab neben Geo. Anders als Geo (das Hosts nach ihren echten
`location_lat`/`location_lon` auf Kartenkacheln platziert) zeichnet Plan ein
**statisches Bild** und lässt Sie Marker darauf in **Bildpixeln** setzen —
Positionen, die das Modul besitzt und speichert. Kanten (LLDP/CDP) werden zwischen
platzierten Markern gezeichnet; nicht platzierte Geräte warten in einer Seitenliste,
bis Sie sie auf das Bild ziehen.

---

## Das Hintergrundbild liegt in Zabbix

Das Bild selbst wird im **eigenen Image-Store von Zabbix** gespeichert — demselben,
den die eingebauten Network Maps für ihre Hintergründe nutzen:

- **Ein bestehendes wählen.** *Administration → General → Images* hält Bilder vom Typ
  **Background**. Jedes davon erscheint im Picker des Plan-Tabs (oben rechts).
- **Ein neues hochladen** direkt aus dem Plan-Tab (**nur Super admins** — das ist
  Zabbix' Grenze bei `image.create`, nicht unsere). Zabbix erzwingt das Format
  (PNG/JPEG/GIF, WebP auf neueren Versionen) und eine Obergrenze von **1 MB**; das
  Modul skaliert eine große Datei zuerst im Browser herunter, damit sie passt.
- **Oder eine URL referenzieren** stattdessen — das Modul speichert dann nur die URL,
  und der Browser lädt das Bild direkt. Nutzen Sie das für ein großes Bild, das Sie
  nicht in Zabbix' Store haben wollen.

Das Modul selbst speichert nur eine winzige **Referenz** (eine `imageid` oder eine
URL) pro View — nie die Bild-Bytes und nie im Page-Bootstrap. Das Bild wird lazy
geholt, nur wenn Sie den Plan-Tab öffnen.

> **Keine Google-Earth- / Maps-Kacheln.** Die sind lizenzgebunden und können nicht
> als Produkt-Hintergrund verwendet werden. Bringen Sie Ihr eigenes lizenziertes Bild
> mit (ein Google-Earth-**Pro**-Export ist in Ordnung, wenn Sie dazu berechtigt sind).

---

## Geräte platzieren

- Öffnen Sie **Plan**, wählen oder laden Sie einen Hintergrund hoch.
- Klicken Sie ein Gerät in der **Unplaced**-Liste (oben links) an, um es auf das Bild
  zu setzen, und **ziehen** Sie es dann an die genaue Stelle.
- Positionen werden automatisch gespeichert, auf dieselbe zweistufige Weise wie das
  Graph-Layout: Ein **Super admin** schreibt den **geteilten** Plan, den alle sehen;
  alle anderen speichern ihre **eigene** Platzierung darüber. Eine Platzierung folgt
  dem geteilten Plan, bis Sie sie verschieben.

Positionen sind an die aktuelle **Host-Group-Auswahl** gebunden (wie das
Graph-Layout), eine andere Auswahl kann also ihren eigenen Plan haben.

---

## Auf einem Dashboard — das NT Plan-Widget

Das **NT Plan**-Widget zeigt dasselbe als **read-only Dashboard-Kachel**: das
Hintergrundbild mit jedem platzierten Gerät, gefärbt nach Severity/Status. Fügen Sie
es einem Dashboard hinzu und setzen Sie seine **Host groups** auf dieselbe Auswahl,
mit der Sie den Plan im Modul eingerichtet haben — das Widget zeigt dann den geteilten
Hintergrund und die Platzierung dieser Auswahl. Schalten Sie *Show device labels* um,
um die Marker zu benennen; hovern Sie über einen beliebigen Marker für Host, Status
und Zahl offener Probleme. Die Platzierung bleibt im Plan-Tab des Moduls; das Widget
zeigt sie nur an. (Es braucht das installierte und aktivierte Hauptmodul.)

## Zusammenfassung

| Sie tun | Sie bekommen |
|---|---|
| nichts | einen leeren Plan-Tab mit einer Aufforderung |
| ein Background-Bild wählen/hochladen (oder eine URL setzen) | das Bild hinter der Karte |
| Geräte darauf ziehen | jedes Gerät an seinem echten Platz, mit Live-Status |

Alles hier ist opt-in: Die anderen Ansichten bleiben unangetastet, und der Plan wird
neben (nicht statt) dem Graph-Layout gespeichert.
