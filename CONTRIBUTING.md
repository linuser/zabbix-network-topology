# Contributing

**🇬🇧 [English](#-english) · 🇩🇪 [Deutsch](#-deutsch)**

## 🇬🇧 English

Thanks for your interest. This module is a spare-time project — feedback and
patches are welcome, but sometimes need a little patience.

**Please don't report security issues as an issue** — mail them confidentially
instead, see [SECURITY.md](SECURITY.md).

### Reporting a bug

An [issue](https://github.com/linuser/zabbix-network-topology/issues) with:

- the **module version** (footer of the module page, or `manifest.json`)
- your **Zabbix version** and **PHP version**
- for missing edges: the **SNMP vendor** of the device → check the vendor matrix
  in [LLDP-SETUP.md](docs/LLDP-SETUP.md) first, many "no edges" cases are listed there
- for JS problems: the message from the **browser console** (F12)

### Hardware: what's tested, and testing yours

The module turns SNMP into a map, so what it can draw depends on what your
switches answer. **Which vendors are confirmed to produce edges is kept in one
place** — the vendor matrix in
[LLDP-SETUP.md](docs/LLDP-SETUP.md#vendor-matrix--what-produces-edges). A ✓
there means someone ran it on that line; a gap means nobody has yet, not that
it won't work.

**Help us test your switch.** Any vendor not yet confirmed in the matrix helps —
a **Dell** (PowerConnect, N-series, OS10/OS9), a **Huawei** line beyond the
S5700 (CloudEngine, other VRP), or anything the matrix shows with a gap are just
examples. A **negative** result ("✗ no queryable neighbour table") counts just
as much — it saves the next person an afternoon.

How to send a walk without sending your network:

1. Run the probe for the feature in question — they live in `tools/`:
   `nt-lldp-probe.sh` (neighbours/edges), `nt-stp-probe.sh`, `nt-poe-probe.sh`,
   `nt-vlan-probe.sh`, `nt-fdb-probe.sh`, `nt-arp-probe.sh`. Each prints
   **capability counts** ("LLDP neighbour table: 7 entries") — not host names,
   not IPs, not MACs.
2. **Read the output before you send it.** The probes are built to stay
   generic, but you know your network; redact anything that slipped through.
3. Open a [device report](https://github.com/linuser/zabbix-network-topology/issues/new?template=device_report.yml)
   with the vendor, the model, the firmware line and that output.

Fixing a vendor quirk in code? The LLDP matcher is tested against anonymised
walks in [`tests/fixtures/lldp/`](tests/fixtures/lldp/) — add one for your
device (see the README there). **Every value in a fixture is invented** — the
same rule as the simulated devices below.

### Development setup

```bash
npm install          # only esbuild, no runtime dependencies
npm run build        # -> assets/js/dist/nt-bundle.js
```

To test against a real Zabbix, `./deploy.sh <server>` ships the module over SSH.
For a throwaway instance see
[`tools/clean-install-test/`](tools/clean-install-test/) (Docker, Zabbix 7.4 or
7.0 LTS).

### What the CI enforces

The gates run in two places: on a self-hosted GitLab and — ever since PR #5 sat
for a day without a single signal — as a GitHub Action
(`.github/workflows/gates.yml`) on every pull request here. Both run the same
checks; `npm run ci:pipeline` fails if one side gains a gate and the other
doesn't.

These are the traps. Without knowing them a first patch fails the pipeline
without it being clear why:

1. **The built bundle belongs in the commit.** `assets/js/dist/nt-bundle.js` is
   checked in on purpose, so the module installs without Node (INSTALL.md: "no
   build tools required"). The `bundle-drift` job rebuilds and compares — if you
   touch JS, run `npm run build` **and** commit the result.

2. **No new unescaped DOM sinks.** Anything coming from Zabbix or off the wire —
   host/item/proxy names, notes, IPs, and above all **LLDP/CDP neighbour names,
   which come from foreign devices** — has to pass through `esc()`
   (`assets/js/modules/utils.js`) before it enters the DOM, or be set via
   `textContent`. Two gates check this: `npm run ci:xss` (a grep tripwire) and
   `npm run ci:eslint` (`no-unsanitized`). Both cover the widget modules too.

3. **The ESLint baseline must not grow.** `eslint-suppressions.json` holds the
   ~100 historically grown `innerHTML` sites that escape internally. Adding
   entries there is not an accepted way to silence the gate — new code should do
   without a suppression.

4. **The two deliberate duplicates have to stay in sync.** The widget modules
   cannot import the main module's code — Zabbix' jsLoader knows nothing about ES
   modules. So the same thing exists twice, and `npm run ci:parity` guards both:

   - The **health-score formula** in `assets/js/modules/render-health.js` and
     `widgets/widget_health/`. Weights and thresholds are compared. If they drift, the
     same host group shows different scores on the map and on the dashboard —
     and nobody can tell which one is right.
   - The **shared data access** (`window.NtWidgetData`) across eight widget files.
     Compared byte for byte: if one copy ran with a different TTL or cache key,
     the dashboard's behaviour would depend on load order — a bug you cannot
     reproduce. Since 5.4.0 those eight copies are **generated** from
     `tools/widget-shared.js` by `npm run build`, and the gate compares them
     against that source as well — eight identically wrong copies used to pass.
   - The **JSON fetch helper** (`window.NtFetchJson`), the ES5 counterpart of
     `assets/js/modules/http.js`, in all **ten** widget files including
     `widget_items`. Same source file, same generation, same comparison.
     Edit the source, not the copies; each block carries a marker saying so.

   Change one site, change the other. The gate names the file that stepped out
   of line.

5. **The shipped templates have to stay importable.** Zabbix 7.0 requires a
   `uuid` in `template_groups`; without it the import rejects the file. Two of
   the three templates travelled that way while INSTALL.md recommends importing
   them in step 4 — and a user was the one who noticed. `npm run ci:templates`
   checks:

   - every group entry has a `uuid`
   - the same group name carries the same `uuid` in **all** files
   - the same `uuid` belongs to **exactly one** group name
   - the LLDP template's **logic**: the discovery JavaScript and all six item
     prototype regexes, read from the template file itself, run against real
     walks with and without a TimeMark (issue #15 — TP-Link returned zero
     items, and no test had ever looked inside a template)
   - every `type:` value is a real Zabbix export constant — item/LLD/macro types
     against one enum, preprocessing-step types against another. The STP
     template's new `nt.mac.flap` trapper shipped once as `type: TRAPPER`
     instead of `TRAP`; Zabbix rejects that on import (*unexpected constant
     "TRAPPER"*), but it is clean YAML, so no gate saw it and a user noticed
     first. A self-test proves the check still flags a bogus item **and**
     preprocessing type, rather than silently passing everything after a refactor

   Zabbix matches groups by `uuid`, not by name, and the values are identical on
   every installation. They live in the `hstgrp` table — look there instead of
   guessing or copying from another file:

   | Group | `uuid` |
   |---|---|
   | `Templates` | `79f31eeab03146229b1e019097fad672` |
   | `Templates/Network devices` | `7df96b18c230490a9a0a9e2307226338` |

   The third rule exists because fixing the first one produced exactly that
   mistake: the `uuid` was copied from the working template, assuming it belonged
   to `Templates` — it belongs to `Templates/Network devices`. The two repaired
   files were rejected again, and rule 2 didn't see it, because it only checks
   name → `uuid`.

6. **The simulated devices have to stay readable for snmpsim.** The development
   environment in `tools/devnet/` answers SNMP from `.snmprec` files, one per
   device. snmpsim reads such a file as a sorted index, and for anything it does
   not understand it simply answers `No Such Instance` — no error, no log line.
   Discovery then finds nothing and you go looking for the bug in the module.
   One file wrote its hex values as `4x|0x00112233`, with the `0x` prefix that
   snmpsim cannot parse; the whole CDP subtree disappeared, and finding it cost
   an afternoon. `npm run ci:snmprec` checks the shape, the sort order, the hex
   values and duplicate OIDs.

   Also, and this one is not a gate but a rule: **every value in those files is
   invented.** No walk from anyone's network, not even slightly altered. People
   send us screenshots in confidence.

7. **The UI has to keep saying true things.** `npm run ci:frontend` renders the
   detail panel, the tooltips, the ghost filter and the layout decision without
   a browser and reads what comes out. Three reports in September 2026 lived
   exactly there: a ghost node shown with a green "Normal" pill and empty CPU,
   memory and ping rows; a tooltip that fetched history for it; and an "auto"
   layout reusing a saved arrangement that covered 30 of 157 drawn nodes. Every
   existing test stayed green through all three, because none of them had ever
   looked at the output.

   It is not a browser test. Whether the dashed pill reads well in the dark
   theme is not something this gate knows — it checks *what* is there, which is
   where those bugs were.

   It has grown with 5.4.0 and now also reads the bundle label ("×3 (1 down)"),
   the change notifications ("3 of 4 still up"), the legend and the CSV export
   — including a host named `=cmd|'/C calc'!A0`, which has to come out of the
   export neutralised. **What lands in an exported file is output too**, and
   nobody sees it by looking at the screen.

8. **Nothing may slip into the module ZIP that doesn't belong there.** The module
   directory sits under the web root and is publicly reachable — shell scripts,
   `tools/`, `templates/`, source maps and the repository itself have no business
   there. `npm run ci:package` simulates the package contents and checks them.

   The gate **reads the exclusion patterns from `deploy.sh`** instead of
   repeating them: a second list would be a second place to drift, and then the
   gate checks something other than what the installer builds. That is exactly
   how `nt-uninstall.sh` ended up in the package — the list named only the
   scripts known at the time.

9. **The two-layer logic decides what different users see.** Positions and manual
   links live both shared (`module.config`, only super admins write) and personal
   (`CProfile`, everyone for themselves). On read, **personal wins per node** —
   not as a whole, otherwise a single own save would hide the shared map forever.
   For links, **shared wins**, so the same edge doesn't appear twice.

   `npm run ci:layers` checks this with staged `NT_CONFIG` data, each scenario in
   its own process (`storage.js` reads the configuration at import time; a second
   import would get the old state). The one bug that did occur here is the kind
   you read past: after the migration a super admin could not see his **own**
   shared map, because his old `localStorage` state sat on top of it as the
   personal layer.

   **What the gate does not cover:** the path server → database → permission
   check. That needs two logged-in users in one browser.

10. **No German text may reach the UI.** Comments in this repository are German
   and stay that way — but anything a user reads has to be English.
   `npm run ci:i18n` checks it.

   The gate exists because the hand-kept list of leftover German strings was
   wrong at four places when it was finally checked: two entries were comments,
   three strings were missing entirely, and every line number had drifted. A
   list nobody maintains is not a list.

   Where the string belongs depends on where it is:

   - **Main module JS:** through `t()`, key in `i18n/de.js` **and** `en.js`.
   - **PHP:** `_('English text')` — Zabbix' own translation function, as in
     `NetworkTopologyLinks.php`.
   - **Widgets:** plain English. They have no `t()` — the jsLoader knows nothing
     about the main module's i18n.

   The gate parses string literals with its own scanner rather than grep, and
   that is not over-engineering — both grep approaches fail on real code here:
   a trailing `// Toggle "nur Offline-Hosts zeigen"` is a comment and must be
   ignored, while `url: 'https://…'` contains `//` inside a string. Cutting at
   the first `//` breaks the second; anchoring comments to line starts misses
   the first.

11. **A used class has to be imported.** `npm run ci:php-use` closes the hole
    `ci:lint-php` cannot see: `php -l` checks syntax, and the syntax was fine.
    **Functions fall back to the global namespace, classes do not** — so a
    `CWebUser::$data` without its `use` resolves only at runtime, and then it
    does not. That one whited out a production page with every gate green.

12. **Dependencies with known holes must not ship.** `npm run ci:audit` runs
    `npm audit --audit-level=moderate`. It is the only gate that depends on
    something **outside this repository**: the advisory database is queried
    live, so it can turn red without a line having changed here — and green
    again the same way. It used to run only in the pipeline, which meant the
    result arrived by mail instead of before the push.

Run everything locally:

```bash
npm run build && npm run ci:eslint && npm run ci:xss && npm run ci:parity \
  && npm run ci:templates && npm run ci:snmprec && npm run ci:frontend \
  && npm run ci:package && npm run ci:layers && npm run ci:i18n \
  && npm run ci:pipeline && npm run ci:php-use && npm run ci:audit
```

> Three gates are missing from that chain because they need tools not everyone
> has locally: **`ci:lint-php`** and **`ci:test`** need `php`,
> **`ci:shellcheck`** needs `shellcheck`. They run in the pipeline anyway —
> if you have them, append:
>
> ```bash
> npm run ci:lint-php && npm run ci:test && npm run ci:shellcheck
> ```
>
> **`ci:bundle-drift`** is the exception in the other direction: it rebuilds and
> compares against the checked-in state, so it fails as long as the bundle isn't
> committed. After `npm run build`, `assets/js/dist/nt-bundle.js` belongs in the
> commit.

> **`ci:pipeline` is the only gate without a CI job — deliberately.** It checks
> `.gitlab-ci.yml` itself, and an invalid CI file lets no job run at all; a job
> meant to check exactly that comes too late. So it belongs **before the push**
> and in this chain. How expensive forgetting it is, is written in the file: an
> undeclared stage silenced the pipeline for 32 commits without anything turning
> red anywhere.

### Tests

`tests/*Test.php` is plain PHP — **no database, no Zabbix, no PHPUnit** needed:

```bash
npm run ci:test
```

If you touch logic in `topology/` (metric extraction, LLDP matching, node
building), please add a case. Any existing test works as a template; keep
fixtures **generic** (`example.com`, `192.0.2.x` per RFC 5737) — no real host
names or addresses.

### Code style

- **PHP:** `declare(strict_types = 1)` in new files, the Zabbix API
  (`API::…->get()`) instead of direct DB access, always cut client-supplied IDs
  against the API.
- **JS (main module):** ES modules, ES2019 target. New strings go through `t()`,
  with the keys added to `assets/js/modules/i18n/de.js` **and** `en.js` — both
  files must carry the same keys.
- **JS (widgets, `widgets/widget*/`):** this is Zabbix' jsLoader, so **ES5 style** — no
  template literals, no spread, no arrow functions, `var` instead of
  `const`/`let`.
- Comments explain **why**, not what. **The existing ones are in German** — that
  is the one place where this project is not bilingual. Writing new comments in
  English is fine and welcome; nobody will ask you to translate the rest.

### Pull requests

Branch off `main`, one topic per PR, and let the commit message describe the
effect (not the list of files). If behaviour changes, add an entry to
[CHANGELOG.md](CHANGELOG.md) under a new version.

### Licence

Contributions are **AGPL-3.0-or-later**, like the module itself.

---

## 🇩🇪 Deutsch

Danke fürs Interesse! Dieses Modul ist ein Freizeitprojekt — Rückmeldungen und
Patches sind willkommen, brauchen aber manchmal etwas Geduld.

**Sicherheitslücken bitte nicht als Issue** melden, sondern vertraulich per Mail:
siehe [SECURITY.md](SECURITY.md).

### Bug melden

Ein [Issue](https://github.com/linuser/zabbix-network-topology/issues) mit:

- **Modul-Version** (Footer der Modul-Seite oder `manifest.json`)
- **Zabbix-Version** und **PHP-Version**
- bei fehlenden Kanten: **SNMP-Vendor** des Geräts → vorher die Vendor-Matrix in
  [LLDP-SETUP.md](docs/LLDP-SETUP.md) prüfen, viele „keine Kanten"-Fälle stehen dort
- bei JS-Problemen: die Meldung aus der **Browser-Konsole** (F12)

### Hardware: was getestet ist, und deine testen

Das Modul macht aus SNMP eine Karte — was es zeichnen kann, hängt also davon
ab, was deine Switche beantworten. **Welche Hersteller nachweislich Kanten
liefern, steht an einer Stelle:** die Vendor-Matrix in
[LLDP-SETUP.md](docs/LLDP-SETUP.md#vendor-matrix--what-produces-edges). Ein ✓
dort heißt, jemand hat es auf dieser Linie gefahren; eine Lücke heißt, noch
niemand — nicht, dass es nicht ginge.

**Hilf uns, deinen Switch zu testen.** Jeder Hersteller, der noch nicht in der
Matrix bestätigt ist, hilft — ein **Dell** (PowerConnect, N-Serie, OS10/OS9),
eine **Huawei**-Linie jenseits der S5700 (CloudEngine, andere VRP) oder alles,
was die Matrix als Lücke zeigt, sind nur Beispiele. Ein **negatives** Ergebnis
(„✗ keine abfragbare Nachbartabelle") zählt genauso — es erspart dem Nächsten
einen Nachmittag.

Wie man einen Walk schickt, ohne sein Netz mitzuschicken:

1. Das Probe-Skript zum fraglichen Feature laufen lassen — sie liegen in
   `tools/`: `nt-lldp-probe.sh` (Nachbarn/Kanten), `nt-stp-probe.sh`,
   `nt-poe-probe.sh`, `nt-vlan-probe.sh`, `nt-fdb-probe.sh`, `nt-arp-probe.sh`.
   Jedes gibt **Fähigkeits-Zähler** aus („LLDP-Nachbartabelle: 7 Einträge") —
   keine Hostnamen, keine IPs, keine MACs.
2. **Vor dem Senden die Ausgabe lesen.** Die Skripte sind darauf gebaut,
   generisch zu bleiben, aber du kennst dein Netz; schwärze, was durchgerutscht
   ist.
3. Einen [Geräte-Bericht](https://github.com/linuser/zabbix-network-topology/issues/new?template=device_report.yml)
   mit Hersteller, Modell, Firmware-Linie und dieser Ausgabe öffnen.

Du behebst eine Vendor-Eigenart im Code? Der LLDP-Matcher wird gegen
anonymisierte Walks in [`tests/fixtures/lldp/`](tests/fixtures/lldp/) getestet —
leg einen für dein Gerät an (siehe die README dort). **Jeder Wert in einer
Fixture ist erfunden** — dieselbe Regel wie bei den simulierten Geräten weiter
unten.

### Entwicklungs-Setup

```bash
npm install          # nur esbuild, sonst keine Laufzeit-Abhängigkeiten
npm run build        # -> assets/js/dist/nt-bundle.js
```

Zum Testen gegen ein echtes Zabbix: `./deploy.sh <server>` rollt das Modul per
SSH aus. Für eine Wegwerf-Instanz siehe
[`tools/clean-install-test/`](tools/clean-install-test/) (Docker, Zabbix 7.4 oder
7.0 LTS).

### Was die CI hart erzwingt

Die Gates laufen an zwei Orten: auf einem selbstgehosteten GitLab und — seit
PR #5 einen Tag lang ohne jedes Signal dastand — als GitHub-Action
(`.github/workflows/gates.yml`) auch an jedem Pull Request hier. Beide führen
dieselben Prüfungen aus; `npm run ci:pipeline` fällt, wenn eine Seite ein Gate
bekommt und die andere nicht.

Das sind die Stolperfallen — ein erster Patch fällt sonst durch die Pipeline,
ohne dass klar ist warum:

1. **Das gebaute Bundle gehört mit in den Commit.** `assets/js/dist/nt-bundle.js`
   ist absichtlich eingecheckt, damit das Modul ohne Node installierbar ist
   (INSTALL.md: „Keine Build-Tools nötig"). Der Job `bundle-drift` baut neu und
   vergleicht — wer JS ändert, muss `npm run build` laufen lassen **und** das
   Ergebnis committen.

2. **Keine neuen unescapten DOM-Sinks.** Alles, was aus Zabbix oder vom Netz
   kommt — Host-/Item-/Proxy-Namen, Notizen, IPs und besonders
   **LLDP/CDP-Nachbarnamen, die von fremden Geräten stammen** — muss vor dem
   Einfügen ins DOM durch `esc()` (`assets/js/modules/utils.js`) laufen oder über
   `textContent` gesetzt werden. Zwei Gates prüfen das:
   `npm run ci:xss` (Grep-Tripwire) und `npm run ci:eslint`
   (`no-unsanitized`). Beide decken auch die Widget-Module ab.

3. **Die ESLint-Baseline darf nicht wachsen.** `eslint-suppressions.json`
   enthält die ~100 historisch gewachsenen `innerHTML`-Stellen, die intern
   sauber escapen. Neue Einträge dort sind kein akzeptierter Weg, um das Gate
   ruhigzustellen — neuer Code soll ohne Suppression auskommen.

4. **Die beiden bewussten Duplikate müssen synchron bleiben.** Die
   Widget-Module können den Code des Hauptmoduls nicht importieren — Zabbix'
   jsLoader kennt keine ES-Module. Zweimal steht deshalb dasselbe da, und
   `npm run ci:parity` bewacht beide Stellen:

   - Die **Health-Score-Formel** in `assets/js/modules/render-health.js` und
     `widgets/widget_health/`. Gewichte und Schwellen werden verglichen. Läuft das
     auseinander, zeigt dieselbe Hostgroup auf der Karte und im Dashboard
     verschiedene Scores — und niemand sieht, welcher stimmt.
   - Der **geteilte Datenzugriff** (`window.NtWidgetData`) in acht
     Widget-Dateien. Byte-Vergleich: liefe eine Kopie mit anderem TTL oder
     Cache-Schlüssel, hinge das Verhalten des Dashboards an der
     Ladereihenfolge — ein Fehler, der sich nicht reproduzieren lässt. Seit
     5.4.0 werden diese acht Kopien aus `tools/widget-shared.js` **erzeugt**
     (`npm run build`), und der Gate vergleicht sie zusätzlich gegen die
     Quelle — acht gleich falsche Kopien gingen vorher durch. Bearbeitet wird
     die Quelle; über jedem Block steht eine Marke, die das sagt.
   - Der **JSON-Abruf** (`window.NtFetchJson`), das ES5-Gegenstück zu
     `assets/js/modules/http.js`, in allen **zehn** Widget-Dateien, auch
     `widget_items`. Dieselbe Quelle, dieselbe Erzeugung, derselbe Vergleich.

   Wer eine der Stellen ändert, ändert die andere mit. Das Gate sagt genau,
   welche Datei ausschert.

5. **Die mitgelieferten Templates müssen importierbar bleiben.** Zabbix 7.0
   verlangt in `template_groups` ein `uuid`; fehlt es, weist der Import die
   Datei ab. Zwei der drei Templates waren so unterwegs, obwohl INSTALL.md
   ihren Import als Schritt 4 empfiehlt — gemerkt hat es erst ein Nutzer.
   `npm run ci:templates` prüft:

   - Jeder Gruppeneintrag hat ein `uuid`.
   - Derselbe Gruppenname trägt in **allen** Dateien dasselbe `uuid`.
   - Dasselbe `uuid` hängt an **genau einem** Gruppennamen.
   - Die **Logik** des LLDP-Templates: das Discovery-JavaScript und alle sechs
     Prototyp-Regexe, direkt aus der Template-Datei gelesen, gegen echte Walks
     mit und ohne TimeMark (Issue #15 — TP-Link lieferte null Items, und kein
     Test hatte je in ein Template gesehen).

   Zabbix ordnet Gruppen über das `uuid` zu, nicht über den Namen, und die
   Werte sind auf jeder Installation gleich. Sie stehen in der Tabelle
   `hstgrp` — dort nachsehen statt raten oder aus einer anderen Datei
   abschreiben:

   | Gruppe | `uuid` |
   |---|---|
   | `Templates` | `79f31eeab03146229b1e019097fad672` |
   | `Templates/Network devices` | `7df96b18c230490a9a0a9e2307226338` |

   Die dritte Regel gibt es, weil beim Reparieren der ersten genau das
   passiert ist: die `uuid` wurde aus dem funktionierenden Template kopiert,
   in der Annahme, sie gehöre zu `Templates` — sie gehört aber zu
   `Templates/Network devices`. Die zwei reparierten Dateien wurden daraufhin
   wieder abgewiesen, und Regel 2 sah es nicht, weil sie nur Name → `uuid`
   prüft.

6. **Die simulierten Geräte müssen für snmpsim lesbar bleiben.** Die
   Entwicklungsumgebung in `tools/devnet/` beantwortet SNMP aus
   `.snmprec`-Dateien, je eine pro Gerät. snmpsim liest so eine Datei als
   sortierten Index und meldet für alles, was es nicht versteht, schlicht
   `No Such Instance` — kein Fehler, kein Logeintrag. Die Discovery findet dann
   nichts, und man sucht den Fehler im Modul. Eine Datei schrieb ihre Hex-Werte
   als `4x|0x00112233`, mit dem `0x`-Präfix, das snmpsim nicht lesen kann; der
   gesamte CDP-Zweig fiel aus, und die Suche danach kostete einen Nachmittag.
   `npm run ci:snmprec` prüft Aufbau, Reihenfolge, Hex-Werte und doppelte OIDs.

   Dazu eine Regel, die kein Gate prüfen kann: **jeder Wert in diesen Dateien
   ist erfunden.** Kein Walk aus einem fremden Netz, auch nicht leicht
   verändert. Wer uns Screenshots schickt, tut das im Vertrauen.

7. **Die Oberfläche muss weiter Wahres sagen.** `npm run ci:frontend` baut
   Detail-Panel, Tooltips, Geisterfilter und Layout-Entscheidung ohne Browser
   und liest, was herauskommt. Drei Meldungen im September 2026 lagen genau
   dort: ein Geisterknoten mit grüner Pille „Normal" und leeren Feldern für
   CPU, Speicher und Ping; ein Tooltip, der für ihn den Verlauf nachlud; und
   ein „Auto"-Layout, das eine gespeicherte Anordnung für 30 von 157
   gezeichneten Knoten wiederverwendete. Alle bestehenden Tests blieben dabei
   grün, weil keiner je in die Ausgabe gesehen hat.

   Ein Browser-Test ist es nicht. Ob die gestrichelte Pille im dunklen Theme
   gut aussieht, weiß dieser Gate nicht — er prüft, *was* dasteht, und genau da
   lagen die Fehler.

   Mit 5.4.0 ist er gewachsen und liest zusätzlich das Bündel-Label
   („×3 (1 down)"), die Änderungsmeldungen („3 of 4 still up"), die Legende und
   den CSV-Export — darin ein Host namens `=cmd|'/C calc'!A0`, der entschärft
   aus der Datei kommen muss. **Was in einer exportierten Datei steht, ist
   genauso Ausgabe**, nur sieht es beim Hinsehen niemand.

8. **Nichts darf ins Modul-ZIP rutschen, was nicht hineingehört.** Das
   Modulverzeichnis liegt unter dem Web-Root und ist öffentlich abrufbar —
   Shell-Skripte, `tools/`, `templates/`, Source-Maps und das Repository selbst
   haben dort nichts verloren. `npm run ci:package` simuliert den Paketinhalt
   und prüft ihn.

   Die Ausschlussmuster liest das Gate **aus `deploy.sh`**, statt sie zu
   wiederholen: eine zweite Liste wäre eine zweite Stelle, die ausschert, und
   dann prüft das Gate etwas anderes, als der Installer baut. Genau so ist
   `nt-uninstall.sh` ins Paket gerutscht — die Liste nannte nur die damals
   bekannten Skripte beim Namen.

9. **Die Zwei-Ebenen-Logik entscheidet, was verschiedene Benutzer sehen.**
   Positionen und manuelle Links liegen geteilt (`module.config`, nur
   Super-Admins schreiben) und persönlich (`CProfile`, jeder für sich). Beim
   Lesen gewinnt **persönlich pro Knoten** — nicht als Ganzes, sonst verdeckte
   eine einzige eigene Speicherung die geteilte Karte für immer. Bei den Links
   gewinnt **geteilt**, damit dieselbe Kante nicht doppelt erscheint.

   `npm run ci:layers` prüft das mit gestellten `NT_CONFIG`-Daten, jedes
   Szenario in einem eigenen Prozess (`storage.js` liest die Konfiguration beim
   Import, ein zweiter Import bekäme den alten Stand). Der eine Fehler, der hier
   schon auftrat, ist die Sorte, die man beim Lesen übersieht: ein Super-Admin
   sah nach der Migration seine **eigene** geteilte Karte nicht, weil sein
   alter `localStorage`-Stand als persönliche Ebene darüberlag.

   **Was das Gate nicht abdeckt:** den Weg Server → Datenbank → Rechteprüfung.
   Dafür braucht es zwei angemeldete Benutzer in einem Browser.

10. **Kein deutscher Text darf ins UI.** Die Kommentare in diesem Repository sind
   deutsch und bleiben es — was ein Benutzer liest, muss aber englisch sein.
   `npm run ci:i18n` prüft das.

   Das Gate gibt es, weil die handgepflegte Liste der übrig gebliebenen
   deutschen Strings beim Nachprüfen an vier Stellen falsch war: zwei Einträge
   waren Kommentare, drei Strings fehlten ganz, und sämtliche Zeilennummern
   hatten sich verschoben. Eine Liste, die niemand pflegt, ist keine.

   Wohin der String gehört, hängt davon ab, wo er steht:

   - **Hauptmodul-JS:** über `t()`, Schlüssel in `i18n/de.js` **und** `en.js`.
   - **PHP:** `_('English text')` — Zabbix' eigene Übersetzungsfunktion, wie in
     `NetworkTopologyLinks.php`.
   - **Widgets:** schlicht Englisch. Dort gibt es kein `t()` — der jsLoader weiß
     nichts von der i18n des Hauptmoduls.

   Das Gate liest String-Literale mit einem eigenen Scanner statt mit grep, und
   das ist keine Spielerei — beide grep-Wege scheitern hier an echtem Code: ein
   `// Toggle "nur Offline-Hosts zeigen"` am Zeilenende ist ein Kommentar und
   muss ignoriert werden, während `url: 'https://…'` ein `//` **im** String
   trägt. Wer beim ersten `//` abschneidet, zerlegt das zweite; wer Kommentare
   am Zeilenanfang verankert, übersieht das erste.

11. **Eine benutzte Klasse muss importiert sein.** `npm run ci:php-use`
    schließt die Lücke, die `ci:lint-php` strukturell nicht sieht: `php -l`
    prüft Syntax, und die war einwandfrei. **Funktionen fallen auf den
    globalen Namensraum zurück, Klassen nicht** — ein `CWebUser::$data` ohne
    `use` löst sich also erst zur Laufzeit auf, und dann nicht. Genau das hat
    eine Produktionsseite weiß gemacht, bei vollständig grünen Gates.

12. **Abhängigkeiten mit bekannten Lücken dürfen nicht mit raus.**
    `npm run ci:audit` fährt `npm audit --audit-level=moderate`. Es ist das
    einzige Gate, das von etwas **außerhalb des Repositories** abhängt: die
    Advisory-Datenbank wird live gefragt. Es kann also rot werden, ohne dass
    sich hier eine Zeile geändert hat — und genauso wieder grün. Vorher lief
    es nur in der Pipeline, und das Ergebnis kam per Mail statt vor dem Push.

Alles zusammen lokal prüfen:

```bash
npm run build && npm run ci:eslint && npm run ci:xss && npm run ci:parity \
  && npm run ci:templates && npm run ci:snmprec && npm run ci:frontend \
  && npm run ci:package && npm run ci:layers && npm run ci:i18n \
  && npm run ci:pipeline && npm run ci:php-use && npm run ci:audit
```

> Drei Gates fehlen in dieser Kette, weil sie Werkzeuge brauchen, die nicht
> jeder lokal hat: **`ci:lint-php`** und **`ci:test`** brauchen `php`,
> **`ci:shellcheck`** braucht `shellcheck`. Sie laufen in der Pipeline
> ohnehin — wer sie lokal hat, haengt sie an:
>
> ```bash
> npm run ci:lint-php && npm run ci:test && npm run ci:shellcheck
> ```
>
> **`ci:bundle-drift`** ist die Ausnahme in die andere Richtung: es baut neu
> und vergleicht gegen den eingecheckten Stand, schlaegt also fehl, solange das
> Bundle nicht committet ist. Nach `npm run build` gehoert
> `assets/js/dist/nt-bundle.js` mit in den Commit.

> **`ci:pipeline` ist das einzige Gate ohne CI-Job — mit Absicht.** Es prüft die
> `.gitlab-ci.yml` selbst, und eine ungültige CI-Datei lässt gar keinen Job mehr
> laufen; ein Job, der genau dann prüfen soll, kommt zu spät. Deshalb gehört es
> **vor den Push** und in diese Kette. Wie teuer das Vergessen ist, steht in der
> Datei: eine nicht deklarierte Stage hat die Pipeline 32 Commits lang
> stillgelegt, ohne dass irgendwo etwas rot wurde.

### Tests

`tests/*Test.php` sind reines PHP — **keine Datenbank, kein Zabbix, kein
PHPUnit** nötig:

```bash
npm run ci:test
```

Wer Logik in `topology/` anfasst (Metrik-Extraktion, LLDP-Matching,
Node-Building), sollte einen Fall ergänzen. Als Vorlage dient jeder bestehende
Test; Fixtures bitte **generisch** halten (`example.com`, `192.0.2.x` nach
RFC 5737) — keine echten Hostnamen oder Adressen.

### Code-Stil

- **PHP:** `declare(strict_types = 1)` in neuen Dateien, Zabbix-API (`API::…->get()`)
  statt direkter DB-Zugriffe, IDs vom Client immer gegen die API schneiden.
- **JS (Hauptmodul):** ES-Module, ES2019-Ziel. Neue Strings über `t()` und die
  Keys in `assets/js/modules/i18n/de.js` **und** `en.js` eintragen — beide
  Dateien müssen dieselben Keys haben.
- **JS (Widgets, `widgets/widget*/`):** hier läuft der Zabbix-jsLoader, deshalb
  **ES5-Stil** — keine Template-Literals, kein Spread, keine Arrow-Functions,
  `var` statt `const`/`let`.
- Kommentare erklären **warum**, nicht was. Der Bestand ist auf Deutsch.

### Pull Requests

Branch von `main`, ein Thema pro PR, Commit-Message beschreibt die Wirkung
(nicht die Datei-Liste). Wenn sich das Verhalten ändert: Eintrag in
[CHANGELOG.md](CHANGELOG.md) unter einer neuen Version.

### Lizenz

Beiträge stehen unter **AGPL-3.0-or-later**, wie das Modul selbst.
