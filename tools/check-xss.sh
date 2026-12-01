#!/usr/bin/env bash
#
# check-xss.sh — heuristischer XSS-Tripwire fuer das Frontend.
#
# Sucht Zeilen, in denen ein untrusted-aussehender Zabbix-/Netzwerk-Wert
# (Host-/Gruppen-/Proxy-/Trigger-/Item-Name, Notiz, LLDP-Nachbar, IP …)
# in einen HTML-Kontext (innerHTML / HTML-String-Konkatenation) geht, OHNE
# durch esc() zu laufen.
#
# WICHTIG: Das ist eine HEURISTIK, kein Beweis. Mehrzeilige HTML-Strings,
# ueber Aliase umbenannte Variablen und vorab-escapte Werte kann ein Grep
# nicht sauber aufloesen — echte Sicherheit liefert nur Code-Review + die
# Konvention (siehe README, Abschnitt "Escaping-Konvention"). Der Tripwire
# ist dazu da, NEUE offensichtliche Luecken im Review/CI aufzuzeigen.
#
# Verwendung:
#   tools/check-xss.sh            # advisory: listet Verdachtsfaelle, Exit 0
#   tools/check-xss.sh --strict   # Exit 1 wenn Verdachtsfaelle (fuer CI)
#
# Stand: auf dem aktuellen Code 0 Treffer (das Audit war sauber). Ein neuer
# Treffer bedeutet: pruefen, ob dort esc() fehlt.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# ALLE JS-Verzeichnisse des Moduls — inklusive aller Widget-Module. Die
# Widget-Klassen bauen ihr HTML ebenfalls per String-Konkatenation, liefen aber
# bis v4.38.2 durch KEIN Gate (weder hier noch in eslint), weil beide nur
# assets/js kannten. Ihr Escaping heisst dort this._esc() — der 'esc('-Filter
# unten greift dadurch automatisch.
#
# Die Widget-Pakete liegen seit der Ordner-Konsolidierung unter widgets/. Das
# Glob stand vorher auf "$ROOT"/widget*/assets/js und matchte nach dem Move
# NICHTS mehr (nur widgets/ passt auf widget*, und widgets/assets/js gibt es
# nicht) — das Gate lief gruen und scannte null Widgets. Darum jetzt
# ausdruecklich aus widgets/. Faengt der Glob nichts, bleibt JS_DIRS auf
# assets/js; ein versehentlich leerer Satz Widget-Verzeichnisse faellt unten
# ueber die Mindestzahl-Pruefung auf.
JS_DIRS=("$ROOT/assets/js")
for _w in "$ROOT"/widgets/widget*/assets/js; do
    [[ -d "$_w" ]] && JS_DIRS+=("$_w")
done
# Mindestzahl-Pruefung: findet das Glob keine Widget-Verzeichnisse, stimmt der
# Pfad nicht mehr (Ordner-Umbau o. Ae.). Ohne diesen Abbruch liefe das Gate
# gruen und scannte NUR noch das Hauptmodul — genau so blieb der Pfadfehler nach
# der widgets/-Konsolidierung zunaechst unbemerkt. Lieber hart abbrechen als
# still die halbe Abdeckung verlieren. (Die Zahl ist bewusst nur "mehr als
# keins", nicht die exakte Widget-Zahl: eine exakte Zahl waere eine zweite
# Stelle, die bei jedem neuen Widget mitgepflegt werden muesste.)
if (( ${#JS_DIRS[@]} < 2 )); then
    echo "❌ check-xss: keine Widget-JS-Verzeichnisse unter $ROOT/widgets/ gefunden." >&2
    echo "   Hat sich der Widget-Pfad geaendert? Dann muss das Glob hier mit." >&2
    exit 2
fi
STRICT=0
[[ "${1:-}" == "--strict" ]] && STRICT=1

# Untrusted-Property-Heuristik (Werte, die aus Zabbix/vom Netz stammen).
# Hinweis: '.key' bewusst NICHT drin — es tritt fast nur als Objekt-Index
# (h.checks[c.key]) und als STATISCHER Check-/Preset-Identifier auf, nicht als
# in HTML interpolierter Item-Key; Item-Keys sind im Audit ohnehin alle esc()t.
UNTRUSTED='\.(label|host|name|proxy_name|proxy_group_name|note|raw|ip|iftype|desc|message)\b|\b(neighbor|sysName|hostname|srcLabel|tgtLabel)\b'

# Kandidaten: Zeile bringt einen untrusted Wert in einen HTML-String UND wirkt
# HTML-artig (enthaelt '<' oder innerHTML/insertAdjacentHTML/document.write),
# aber KEIN esc( auf derselben Zeile. Zwei Interpolationsformen:
#
#   'x' + d.label + 'y'        — String-Konkatenation per '+'
#   `x${d.label}y`             — Template-Literal ${...}
#
# Die zweite fehlte bis zum Audit: das Hauptmodul zielt auf ES2019 und nutzt
# Template-Literale, aber der Tripwire sah nur '+'. eslint no-unsanitized fing
# es ueber den AST, der Grep-Tripwire nicht. Jetzt beide. Sichere Nicht-HTML-
# Senken (textContent/.style/.title/dataset/…) werden ausgefiltert.
mapfile -t hits < <(
  grep -rnE "(innerHTML|insertAdjacentHTML|document\.write|<[a-zA-Z/]|>['\"])" "${JS_DIRS[@]}" --include='*.js' 2>/dev/null \
    | grep -vE '/(leaflet|cytoscape|cola|dagre|dist)' \
    | grep -E '\+[^+]*('"$UNTRUSTED"')|\$\{[^}]*('"$UNTRUSTED"')[^}]*\}' \
    | grep -v 'esc(' \
    | grep -vE '\.textContent|\.style|\.title *=|\.dataset|\.value\b|createElement|getElementById|querySelector|addEventListener|classList|^\s*[0-9]+:\s*//' \
    || true
)

if [[ ${#hits[@]} -eq 0 ]]; then
    echo "✓ check-xss: keine offensichtlichen unescapten untrusted->HTML-Stellen."
    exit 0
fi

echo "⚠ check-xss: ${#hits[@]} Verdachtsfall/-faelle (untrusted Wert -> HTML ohne esc() auf der Zeile):"
echo "  Bitte pruefen: fehlt esc()? Oder ist es ein Fehlalarm (Wert vorab escaped / textContent)?"
echo
for h in "${hits[@]}"; do
    echo "  $h"
done
echo
[[ $STRICT -eq 1 ]] && exit 1
exit 0
