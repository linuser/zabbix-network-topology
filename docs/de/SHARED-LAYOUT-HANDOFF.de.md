# Ein Layout teilen — wer die Karte, die alle sehen, bearbeiten darf

Wie ein Layout, das eine Person angeordnet hat, zur **geteilten** Karte wird, und
warum diese Übergabe über eine Datei läuft statt über eine Rollen-Berechtigung im
Modul.

*[← Documentation index](README.md)*

> Hier ist nichts opt-in zum Einschalten — die Export-/Import-Buttons sind
> bereits in der Toolbar. Dieser Leitfaden erklärt den **Workflow** und die
> Rechtegrenze dahinter.

---

## Zwei Ebenen, zwei Schreiber

Die Karte speichert Positionen, manuelle Links, Link-Farbskalen und den
Plan-view-Hintergrund auf **zwei** Ebenen:

- **Personal** — deine eigene Anordnung, gehalten in deinem Zabbix-Profil
  (`CProfile`). **Jeder, der die Karte bearbeiten darf (Zabbix *Admin* und
  höher), kann seine eigene schreiben.**
- **Shared** — *die* Karte, die, die jeder Benutzer sieht, gehalten in der
  Konfiguration des Moduls (`module.config`). **Nur ein Super Admin kann sie
  schreiben.**

Diese Super-Admin-only-Regel auf der geteilten Ebene ist **keine** Wahl, die das
Modul trifft — sie ist Zabbix' eigene. `module.config` zu schreiben geht über die
`module.update`-API, und Zabbix beschränkt diese API am Server auf Super Admin.
Das Modul verlässt sich darauf, statt es nachzuprüfen (siehe
`NodePositions.php`).

## Die Frage, die das aufwirft

> „Wir haben einen Netzwerk-Admin, der *kein* Super Admin ist, aber die
> Topologie am besten kennt. Kann er die geteilte Karte pflegen?"

Direkt nein — die `module.update`-API würde seinen Schreibvorgang ablehnen, egal
was das Modul täte. Aber das **Ding, das du eigentlich willst** — dass sein gutes
Layout zur geteilten Karte wird — hat einen sauberen Weg, der keine Rechtegrenze
überschreitet.

## Die Übergabe

1. **Der Admin ordnet die Karte an** in seiner **personal**-Ebene (Knoten
   ziehen, manuelle Links ergänzen, pinnen, annotieren). Das darf er heute schon
   — ein persönlicher Schreibvorgang berührt nur sein eigenes Profil.
2. **Er exportiert es.** Der **⬇ „Save layout to a file"**-Button in der
   Layout-Toolbar lädt eine JSON-Datei herunter (Positionen, Pins, Notizen,
   Links). Der Export liest nur seine eigene Ebene — er ändert nichts Geteiltes.
3. **Er übergibt die Datei einem Super Admin** (beliebiger Kanal — es ist nur
   eine Datei).
4. **Der Super Admin importiert sie.** Der **⬆ „Import layout from a file"**-Button
   liest die Datei und bietet, weil er *ein* Super Admin ist, an, sie auf die
   **shared**-Karte anzuwenden, nach einem expliziten Bestätigen („…will then
   apply to ALL users"). Für jeden anderen importiert derselbe Button in seine
   personal-Ebene.

Der Import **merged, er ersetzt nie** — Positionen überlagern sich pro Knoten,
Links werden vereinigt, Pins und Notizen werden gemerged. Eine partielle Datei
kann daher nie die bestehende Arbeit von jemandem löschen; der Merge ist der
ganze Grund, warum der alte replace-basierte Import entfernt wurde. (Ein
Nicht-Super-Admin kann den Import weiterhin frei nutzen — er landet nur in seiner
personal-Ebene.)

## Warum keine Rolle/Allowlist im Modul

Es ist verlockend, eine Modul-Einstellung zu ergänzen — „diese Benutzergruppen
dürfen auch die geteilte Karte schreiben" — und den Save daran zu gaten. Es kann
nicht funktionieren, und der Grund ist es wert, aufgeschrieben zu werden, damit er
nicht wieder vorgeschlagen wird:

- Die geteilte Ebene lebt in `module.config`. Der einzige Weg, sie zu schreiben,
  ist die `module.update`-API, die **Zabbix nur Super Admin erlaubt**. Eine
  Allowlist vor diesem Schreibvorgang ist Security-Theater: die API lehnt einen
  Nicht-Super-Admin ab, egal was das Modul entschieden hat.
- Es wirklich funktionieren zu lassen hieße, **den geteilten Speicher
  umzusiedeln** aus `module.config` in etwas, das ein delegierter Admin schreiben
  darf (etwa die Daten eines dedizierten Hosts mit normalen
  Hostgruppen-Rechten) — was den Lese- *und* Schreibpfad aller vier geteilten
  Keys ändert und die Zwei-Ebenen-Regel, die `ci:layers` bewacht — oder
  **Privilegien zu erhöhen**, um `module.config` im Auftrag eines
  Nicht-Super-Admins zu schreiben, was eine Privilegiengrenze überschreitet, die
  das Projekt nicht überschreitet.
- Die Datei-Übergabe oben liefert dasselbe Ergebnis innerhalb jeder bestehenden
  Grenze: der Admin schreibt nur sein eigenes Profil, der Super Admin schreibt
  nur, was Super Admins schreiben dürfen.

Das Delegationsmodell ist also **„anordnen und exportieren; ein Super Admin prüft
und importiert"** — ein menschlicher Freigabeschritt genau dort, wo Zabbix die
Vertrauensgrenze ohnehin setzt.

---

*Siehe auch: [../ROADMAP.md](../ROADMAP.md) → „Erledigt" für die Geschichte
dieser Entscheidung.*
