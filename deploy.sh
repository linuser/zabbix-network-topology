#!/usr/bin/env bash
#
# deploy.sh — Deploy Zabbix Network Topology auf einen Ziel-Server.
#
# Verwendung:
#   ./deploy.sh <server>              # nur Hauptmodul
#   ./deploy.sh <server> all          # Hauptmodul + alle Widgets
#   ./deploy.sh <server> widgets      # nur die Widgets (Hauptmodul schon da)
#   ./deploy.sh package <dir>         # nur die Release-ZIPs bauen, kein SSH
#                                     # (nutzt der GitHub-Release-Workflow)
#
# Voraussetzungen auf dem Ziel:
#   - Zabbix 7.4+
#   - PHP 8.x + php-fpm
#   - unzip, sudo (fuer den SSH-User)
#   - SSH-Zugang mit Public-Key
#
# Fuehrt aus:
#   1. Build der Zips im lokalen /tmp
#   2. SCP zum Ziel-Server nach /tmp
#   3. Autodetect: PHP-FPM-Service + Zabbix-UI-Pfad
#   4. Entpacken nach <ui>/modules/
#   5. chown root:root
#   6. Reload php-fpm
#
# Nach dem Deploy in der Zabbix-UI:
#   Administration → General → Modules → Scan directory
#
# Das ist noetig fuer ein Modul, das Zabbix noch NIE gesehen hat — bei der
# Erstinstallation also, und fuer jedes der fuenf Widgets, die eigene Module
# sind. Fuer neue ACTIONS in einem schon registrierten Modul ist es NICHT
# noetig: CModuleManager::loadManifest() liest manifest.json bei jeder
# Anfrage von der Platte, in der Tabelle 'module' stehen nur Pfad, Status und
# Konfiguration. Hier stand jahrelang "MUSS ... damit Zabbix die neuen
# Actions erkennt"; am 2026-09-02 auf 7.4 gemessen und am 2026-09-25 im
# Quelltext von 7.0.30 nachgelesen, stimmt das so nicht. Schaden tut der
# Klick trotzdem keinen, deshalb steht er weiter als Schritt 1.

set -euo pipefail

# ── Config ─────────────────────────────────────────────────────────────────
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
readonly SCRIPT_DIR

# ── Release-ZIPs bauen — EINE Quelle fuer Deploy UND GitHub-Release ─────────
# Baut die neun ZIPs in das uebergebene Verzeichnis. Zwei Aufrufer teilen sich
# diese eine Funktion: der normale Deploy (out = $LOCAL_TMP, Versand per scp)
# und der 'package'-Modus, den der GitHub-Release-Workflow fuer die Release-
# Assets aufruft. EINE Exclude-Liste, EIN zip-Aufruf — sonst laufen das
# ausgelieferte und das zum Download angebotene Paket auseinander. Genau das
# war die Luecke hinter Issue #28: deploy.sh baute die Pakete laengst, nur lud
# sie beim Release niemand hoch, und ein zweiter, von Hand gepflegter Bau-Block
# haette dieselbe Falle nur verschoben.
#
# $1 = Zielverzeichnis, $2 = main|widgets|all
build_release_zips() {
    local out="$1" bmode="$2"
    # Ausgabe-Verzeichnis ABSOLUT machen. Die zip-Aufrufe unten laufen in
    # Subshells, die vorher nach $STAGE bzw. in die Widget-Ordner cd'en — ein
    # RELATIVER $out (z.B. 'dist-release', wie es der Release-Workflow uebergibt)
    # zeigte dort ins Leere: »zip: Could not create output file«, Abbruch unter
    # set -e, und die Release-Automation baute LAUTLOS keine Assets. Der normale
    # Deploy fiel nicht auf, weil $LOCAL_TMP schon absolut ist; erst der
    # package-Modus mit relativem Ziel brachte den Bug. Das Verzeichnis existiert
    # hier bereits (deploy legt $LOCAL_TMP an, package macht mkdir -p).
    out="$(cd "$out" && pwd)"
    # Liegt das Ausgabe-Verzeichnis INNERHALB des Repos (der Release-Workflow
    # legt 'dist-release' im Checkout an), muss es aus dem Modul-rsync heraus:
    # sonst kopiert »rsync "$SCRIPT_DIR/"« das eben angelegte Verzeichnis als
    # leeres network_topology/<dir>/ ins Paket, und das Asset weicht vom Deploy
    # ab. Beim normalen Deploy ist $LOCAL_TMP ausserhalb des Repos, deshalb fiel
    # es nie auf. Ein Sentinel-Pfad, der nie existiert, haelt den Ausschluss
    # harmlos, wenn das Ziel ausserhalb liegt (kein Bash-Array wegen 3.2).
    local out_excl="/.__nt_pkg_out_sentinel__"
    case "$out" in
        "$SCRIPT_DIR"/*) out_excl="/${out#"$SCRIPT_DIR"/}" ;;
    esac
    local z_main="$out/network_topology.zip"
    local z_widget="$out/network_topology_widget.zip"
    local z_health="$out/network_topology_health_widget.zip"
    local z_table="$out/network_topology_table_widget.zip"
    local z_kpi="$out/network_topology_kpi_widget.zip"
    local z_items="$out/network_topology_items_widget.zip"
    local z_face="$out/network_topology_faceplate_widget.zip"
    local z_plan="$out/network_topology_plan_widget.zip"
    local z_wlan="$out/network_topology_wlan_widget.zip"
    local z_neigh="$out/network_topology_neighbours_widget.zip"
    local z_ins="$out/network_topology_insights_widget.zip"

    # ── JS-Bundle bauen (esbuild) ──────────────────────────────────────────
    # Das Frontend laedt EIN gebundeltes assets/js/dist/nt-bundle.js (kein Blob-
    # Loader mehr). Vor dem Packen frisch aus den Quellmodulen bauen, damit das
    # deployte Bundle garantiert dem Source entspricht. Braucht node + esbuild
    # (npm install). Fehlt die Toolchain, brechen wir mit klarer Meldung ab —
    # ein veraltetes/fehlendes Bundle wuerde sonst still ausgeliefert.
    #
    # "npm run build" erzeugt bewusst KEINE Source-Map (Release-Build) — vorher
    # landete eine ~1 MB grosse nt-bundle.js.map oeffentlich abrufbar auf den
    # Servern. Wer sie zum Debuggen braucht: "npm run build:debug" (die .map ist
    # gitignored). Der '*.map'-rsync-Ausschluss unten faengt zusaetzlich eine
    # stehengebliebene Debug-Map ab, damit sie nie ins Zip rutscht.
    if [[ "$bmode" == "main" || "$bmode" == "all" ]]; then
        echo "→ Baue JS-Bundle (esbuild)"
        if [[ ! -x "$SCRIPT_DIR/node_modules/.bin/esbuild" ]]; then
            echo "❌ esbuild fehlt — einmalig 'npm install' im Projekt ausführen." >&2
            exit 1
        fi
        ( cd "$SCRIPT_DIR" && npm run build ) || { echo "❌ Bundle-Build fehlgeschlagen." >&2; exit 1; }
    fi

    # ── Zips bauen ─────────────────────────────────────────────────────────
    echo "→ Baue Zips"
    if [[ "$bmode" == "main" || "$bmode" == "all" ]]; then
        local STAGE
        STAGE=$(mktemp -d)
        # 'nt-*.sh' steht als Muster da, nicht namentlich: nt-uninstall.sh kam
        # spaeter dazu und rutschte prompt ins Paket, weil die Liste nur
        # nt-install.sh kannte. Ein Shell-Skript unter dem Web-Root gehoert da
        # nicht hin — gleiche Begruendung wie bei 'tools' unten.
        #
        # 'tools' und 'templates' bleiben absichtlich draussen. Das Zielverzeichnis
        # liegt unter dem Web-Root und ist oeffentlich abrufbar — siehe die
        # Source-Map-Notiz oben. Sender-Skript und Template-YAMLs werden zur
        # Laufzeit nicht gebraucht, also gehoeren sie da nicht hin. docs/INSTALL.md
        # Schritt 4 verweist dafuer auf das Repository; wer hier einen Ausschluss
        # loest, muss dort nachziehen.
        rsync -a \
            --exclude '.git' --exclude '.claude' --exclude '.vscode' --exclude '.idea' \
            --exclude 'widgets' \
            --exclude '.github' --exclude 'screenshots' --exclude 'dashboards' \
            --exclude 'tools' --exclude 'templates' --exclude 'build' \
            --exclude 'node_modules' --exclude 'package.json' --exclude 'package-lock.json' \
            --exclude '.DS_Store' --exclude '*.zip' --exclude '*.map' \
            --exclude 'nt_smtp_password' --exclude '.gitignore' --exclude 'deploy.sh' --exclude 'nt-*.sh' \
            --exclude 'tests' --exclude '.gitlab-ci.yml' \
            --exclude 'CLAUDE.md' --exclude 'ROADMAP.md' \
            --exclude 'eslint.config.mjs' --exclude 'eslint-suppressions.json' \
            --exclude "$out_excl" \
            "$SCRIPT_DIR/" "$STAGE/network_topology/" || { rm -rf "$STAGE"; exit 1; }
        rm -f "$z_main"
        # STAGE bei Fehler selbst wegraeumen: im package-Modus laeuft diese
        # Funktion VOR dem EXIT-Trap, und der raeumt ohnehin nur $LOCAL_TMP, nicht
        # dieses separate mktemp -d. Ohne das || bliebe bei jedem fehlgeschlagenen
        # (Re-)Lauf ein Stage-Verzeichnis liegen.
        (cd "$STAGE" && zip -rq "$z_main" network_topology) || { rm -rf "$STAGE"; exit 1; }
        rm -rf "$STAGE"
        echo "  → $z_main ($(du -h "$z_main" | cut -f1))"
    fi
    if [[ "$bmode" == "widgets" || "$bmode" == "all" ]]; then
        rm -f "$z_widget" "$z_health" "$z_table" "$z_kpi" "$z_items" "$z_face" "$z_plan" "$z_wlan" "$z_neigh" "$z_ins"
        (cd "$SCRIPT_DIR/widgets/widget"        && zip -rq "$z_widget" .)
        (cd "$SCRIPT_DIR/widgets/widget_health" && zip -rq "$z_health" .)
        (cd "$SCRIPT_DIR/widgets/widget_table"  && zip -rq "$z_table" .)
        (cd "$SCRIPT_DIR/widgets/widget_kpi"    && zip -rq "$z_kpi" .)
        (cd "$SCRIPT_DIR/widgets/widget_items"  && zip -rq "$z_items" .)
        (cd "$SCRIPT_DIR/widgets/widget_faceplate" && zip -rq "$z_face" .)
        (cd "$SCRIPT_DIR/widgets/widget_plan"   && zip -rq "$z_plan" .)
        (cd "$SCRIPT_DIR/widgets/widget_wlan"   && zip -rq "$z_wlan" .)
        (cd "$SCRIPT_DIR/widgets/widget_neighbours" && zip -rq "$z_neigh" .)
        (cd "$SCRIPT_DIR/widgets/widget_insights"   && zip -rq "$z_ins" .)
        echo "  → $z_widget ($(du -h "$z_widget" | cut -f1))"
        echo "  → $z_health ($(du -h "$z_health" | cut -f1))"
        echo "  → $z_table ($(du -h "$z_table" | cut -f1))"
        echo "  → $z_kpi ($(du -h "$z_kpi" | cut -f1))"
        echo "  → $z_items ($(du -h "$z_items" | cut -f1))"
        echo "  → $z_face ($(du -h "$z_face" | cut -f1))"
        echo "  → $z_plan ($(du -h "$z_plan" | cut -f1))"
        echo "  → $z_wlan ($(du -h "$z_wlan" | cut -f1))"
        echo "  → $z_neigh ($(du -h "$z_neigh" | cut -f1))"
        echo "  → $z_ins ($(du -h "$z_ins" | cut -f1))"
    fi
}

# ── 'package'-Modus: nur die Release-ZIPs bauen, kein SSH ───────────────────
# Baut alle neun ZIPs in ein Zielverzeichnis und beendet sich. Fuer den
# GitHub-Release-Workflow (.github/workflows/release.yml), der die Assets an
# einen veroeffentlichten Release haengt, und fuer den lokalen Gebrauch vor
# 'gh release create ... <dir>/*.zip'. Bewusst VOR der SSH-Maschinerie unten,
# damit hier weder ein Server-Argument noch eine Verbindung noetig ist.
# (Ein Zielserver mit dem Namen "package" liesse sich so nicht ansprechen —
# den gibt es nicht, und die Alternative waere ein '-'-Flag, das der
# Argument-Guard unten ohnehin ablehnt.)
if [[ "${1:-}" == "package" ]]; then
    PKG_DIR="${2:-}"
    if [[ -z "$PKG_DIR" ]]; then
        echo "Usage: $0 package <out-dir>" >&2
        exit 1
    fi
    mkdir -p "$PKG_DIR"
    build_release_zips "$PKG_DIR" all
    echo "✓ Release-ZIPs in $PKG_DIR"
    exit 0
fi

# Arbeitsverzeichnisse: mktemp -d (0700) statt fester /tmp-Pfade.
#
# Feste Namen in einem world-writable /tmp sind angreifbar: ein beliebiger
# unprivilegierter User auf dem ZIELSERVER kann /tmp/network_topology.zip
# vorab als Symlink anlegen. scp oeffnet mit O_CREAT|O_TRUNC und folgt dem
# Symlink — der Angreifer kontrolliert die Datei, die Sekunden spaeter von
# "sudo unzip" als ROOT entpackt wird. Ein 0700-Verzeichnis mit zufaelligem
# Namen schliesst das Zeitfenster komplett. Beide Verzeichnisse raeumt der
# EXIT-Trap ab (vorher blieben die Remote-Zips dauerhaft liegen).
LOCAL_TMP="$(mktemp -d "${TMPDIR:-/tmp}/nt-deploy.XXXXXXXX")"
readonly LOCAL_TMP
readonly TMP_MAIN="$LOCAL_TMP/network_topology.zip"
readonly TMP_WIDGET="$LOCAL_TMP/network_topology_widget.zip"
readonly TMP_HEALTH="$LOCAL_TMP/network_topology_health_widget.zip"
readonly TMP_TABLE="$LOCAL_TMP/network_topology_table_widget.zip"
readonly TMP_KPI="$LOCAL_TMP/network_topology_kpi_widget.zip"
readonly TMP_ITEMS="$LOCAL_TMP/network_topology_items_widget.zip"
readonly TMP_FACE="$LOCAL_TMP/network_topology_faceplate_widget.zip"
readonly TMP_PLAN="$LOCAL_TMP/network_topology_plan_widget.zip"
readonly TMP_WLAN="$LOCAL_TMP/network_topology_wlan_widget.zip"
readonly TMP_NEIGH="$LOCAL_TMP/network_topology_neighbours_widget.zip"
readonly TMP_INS="$LOCAL_TMP/network_topology_insights_widget.zip"
# Remote-Pfade stehen erst fest, wenn die SSH-Verbindung steht (s.u.).
REMOTE_DIR=""

# ── Arg-Parsing ────────────────────────────────────────────────────────────
if [[ $# -lt 1 ]]; then
    cat >&2 <<EOF
Usage: $0 <server> [main|widgets|all]   |   $0 package <out-dir>
  main    (Default) — nur das Hauptmodul
  widgets           — nur die Widget-Module
  all               — Hauptmodul + Widgets
  package <dir>     — nur die Release-ZIPs in <dir> bauen (kein SSH)
EOF
    exit 1
fi
readonly SERVER="$1"
readonly MODE="${2:-main}"

# Argument-Injection-Guard: ein SERVER-Argument das mit "-" beginnt wuerde
# ssh/scp als Option interpretieren (-oProxyCommand=... → lokale Command-
# Execution). Zusaetzlich nutzen alle ssh/scp-Aufrufe unten "--".
if [[ "$SERVER" == -* ]]; then
    echo "❌ Ungueltiger Server-Name: $SERVER" >&2
    exit 1
fi

case "$MODE" in
    main|widgets|all) ;;
    *) echo "❌ Ungueltiger Modus: $MODE (main|widgets|all)" >&2; exit 1 ;;
esac

# ── SSH-Connection-Multiplexing ────────────────────────────────────────────
# Alle ssh/scp-Aufrufe teilen sich EINE Verbindung (ControlMaster). Auf
# flakigen Links (Paketverlust, kurze stabile Fenster) ueberlebt so der
# ganze Deploy ueber eine schon offene Verbindung, statt bei jedem der ~10
# Round-Trips (Reachability, Autodetect, 1-3x scp, Install, Reload) neu zu
# verbinden — wo jeder einzelne Verbindungsaufbau mittendrin scheitern kann.
# ServerAlive haelt die Verbindung wach und erkennt echte Abbrueche schnell.
# ControlMaster degradiert sauber: faellt der Master aus, verbindet ssh
# normal. Socket-Name aus dem (bereits validierten) Servernamen abgeleitet.
# Der Control-Socket liegt im eigenen 0700-Tempdir statt unter einem aus dem
# Servernamen ableitbaren /tmp-Pfad.
readonly SSH_CTL="$LOCAL_TMP/ssh.ctl"
readonly SSH_OPTS=(-o ControlMaster=auto -o "ControlPath=$SSH_CTL"
                   -o ControlPersist=60 -o ServerAliveInterval=5 -o ServerAliveCountMax=3)
# Reihenfolge im Cleanup: erst das Remote-Tempdir loeschen (braucht die
# Verbindung), dann den Master beenden, dann lokal aufraeumen (enthaelt den
# Socket).
cleanup() {
    if [[ -n "$REMOTE_DIR" ]]; then
        ssh "${SSH_OPTS[@]}" -- "$SERVER" "rm -rf -- '$REMOTE_DIR'" 2>/dev/null || true
    fi
    ssh "${SSH_OPTS[@]}" -O exit -- "$SERVER" 2>/dev/null || true
    rm -rf -- "$LOCAL_TMP"
}
trap cleanup EXIT

# ── SSH-Reachability testen (etabliert zugleich die Master-Verbindung) ──────
echo "→ Test SSH-Zugang: $SERVER"
if ! ssh "${SSH_OPTS[@]}" -o ConnectTimeout=8 -o BatchMode=yes -- "$SERVER" "true" 2>/dev/null; then
    echo "❌ SSH zu $SERVER fehlgeschlagen. Public-Key im ~/.ssh/authorized_keys?" >&2
    exit 1
fi

# ── Remote-Arbeitsverzeichnis (0700, zufaelliger Name) ─────────────────────
REMOTE_DIR="$(ssh "${SSH_OPTS[@]}" -- "$SERVER" 'umask 077; mktemp -d /tmp/nt-deploy.XXXXXXXX')"
if [[ -z "$REMOTE_DIR" || "$REMOTE_DIR" != /tmp/nt-deploy.* ]]; then
    echo "❌ Konnte auf $SERVER kein Temp-Verzeichnis anlegen." >&2
    exit 1
fi
readonly REMOTE_MAIN="$REMOTE_DIR/network_topology.zip"
readonly REMOTE_WIDGET="$REMOTE_DIR/network_topology_widget.zip"
readonly REMOTE_HEALTH="$REMOTE_DIR/network_topology_health_widget.zip"
readonly REMOTE_TABLE="$REMOTE_DIR/network_topology_table_widget.zip"
readonly REMOTE_KPI="$REMOTE_DIR/network_topology_kpi_widget.zip"
readonly REMOTE_ITEMS="$REMOTE_DIR/network_topology_items_widget.zip"
readonly REMOTE_FACE="$REMOTE_DIR/network_topology_faceplate_widget.zip"
readonly REMOTE_PLAN="$REMOTE_DIR/network_topology_plan_widget.zip"
readonly REMOTE_WLAN="$REMOTE_DIR/network_topology_wlan_widget.zip"
readonly REMOTE_NEIGH="$REMOTE_DIR/network_topology_neighbours_widget.zip"
readonly REMOTE_INS="$REMOTE_DIR/network_topology_insights_widget.zip"

# ── Remote-Umgebung autodetecten ───────────────────────────────────────────
echo "→ Autodetect PHP-FPM-Service + Zabbix-UI-Pfad auf $SERVER"
REMOTE_ENV=$(ssh "${SSH_OPTS[@]}" -- "$SERVER" bash <<'REMOTE_EOF'
set -e
# PHP-FPM-Service: die genaue Version finden (php8.2-fpm, php8.3-fpm, ...)
# PHP-FPM-Service finden.
#
# Frueher stand hier ein awk-Muster mit '\s' — das ist eine GNU-awk-Erweiterung.
# Debian nutzt per Default mawk, wo '\s' NICHT als Whitespace gilt: die Erkennung
# schlug dort still fehl, obwohl php8.2-fpm.service lief. Deshalb jetzt:
#   --plain --no-legend  entfernt Markierungsspalte (●) und Kopf-/Fusszeilen
#   $1 ~ /.../           Feldvergleich statt Zeilenanker (kein Whitespace noetig)
#   $2 == "loaded"       ueberspringt not-found-Reste (z.B. ein altes
#                        php8.3-fpm.service nach einem PHP-Upgrade)
# Das Muster deckt "php8.2-fpm" und "php-fpm" (RedHat) gleichermassen ab.
# Ueberschreibbar per NT_FPM_SERVICE, falls das Frontend anders neu geladen wird
# (mod_php -> apache2, Container-Setups, ...).
fpm="${NT_FPM_SERVICE:-}"
if [[ -z "$fpm" ]]; then
    fpm=$(systemctl list-units --type=service --all --plain --no-legend 2>/dev/null \
          | awk '$1 ~ /^php[0-9.]*-fpm\.service$/ && $2 == "loaded" {
                     sub(/\.service$/, "", $1); print $1; exit }')
fi
# Kein FPM? Dann laeuft PHP vermutlich als Webserver-Modul (mod_php) — in dem
# Fall den Webserver neu laden statt hart abzubrechen.
if [[ -z "$fpm" ]]; then
    for svc in apache2 httpd nginx; do
        if systemctl is-active --quiet "$svc" 2>/dev/null; then fpm="$svc"; break; fi
    done
fi

# Zabbix-UI-Pfad: der Ordner in dem /modules/ liegt
for candidate in /usr/share/zabbix/ui /var/www/html/zabbix/ui /var/www/zabbix/ui /usr/share/zabbix; do
    if [[ -d "$candidate/modules" ]] || [[ -d "$candidate/local/frontends/php/include/classes" ]]; then
        ui="$candidate"
        break
    fi
done

echo "FPM=${fpm:-NONE}"
echo "UI=${ui:-NONE}"
REMOTE_EOF
)

# "|| true": unter set -euo pipefail wuerde ein fehlender Treffer (partieller
# SSH-Output) das Skript stumm killen — die freundlichen ❌-Checks darunter
# waeren sonst unerreichbar.
FPM_SERVICE=$(echo "$REMOTE_ENV" | grep '^FPM=' | cut -d= -f2 || true)
UI_PATH=$(echo "$REMOTE_ENV" | grep '^UI=' | cut -d= -f2 || true)

if [[ "$FPM_SERVICE" == "NONE" || -z "$FPM_SERVICE" ]]; then
    cat >&2 <<EOF
❌ Kein php-fpm- oder Webserver-Dienst auf $SERVER gefunden.

   Nachsehen, was dort laeuft:
     ssh $SERVER "systemctl list-units --type=service --all | grep -iE 'php|apache|httpd|nginx'"

   Dann den passenden Dienst vorgeben, z.B.:
     NT_FPM_SERVICE=php8.2-fpm ./deploy.sh $SERVER $MODE
EOF
    exit 1
fi
if [[ "$UI_PATH" == "NONE" || -z "$UI_PATH" ]]; then
    echo "❌ Zabbix-UI-Pfad auf $SERVER nicht gefunden. Manuell setzen:" >&2
    echo "   export ZBX_UI_PATH=/pfad/zu/zabbix/ui" >&2
    exit 1
fi

readonly REMOTE_MODULES="$UI_PATH/modules"
echo "  php-fpm:    $FPM_SERVICE"
echo "  UI-Pfad:    $UI_PATH"
echo "  Modules:    $REMOTE_MODULES"

# ── JS-Bundle + Zips lokal bauen ───────────────────────────────────────────
# Dieselbe Funktion, die auch der 'package'-Modus (und darueber der GitHub-
# Release-Workflow) nutzt — Ausgabe hier nach $LOCAL_TMP, von wo aus die
# $TMP_*-Pfade weiter unten per scp verschickt werden.
build_release_zips "$LOCAL_TMP" "$MODE"

# ── SCP zum Server ─────────────────────────────────────────────────────────
echo "→ SCP zum Server"
if [[ "$MODE" == "main"    || "$MODE" == "all" ]]; then scp -q "${SSH_OPTS[@]}" -- "$TMP_MAIN"   "$SERVER:$REMOTE_MAIN"; fi
if [[ "$MODE" == "widgets" || "$MODE" == "all" ]]; then
    scp -q "${SSH_OPTS[@]}" -- "$TMP_WIDGET" "$SERVER:$REMOTE_WIDGET"
    scp -q "${SSH_OPTS[@]}" -- "$TMP_HEALTH" "$SERVER:$REMOTE_HEALTH"
    scp -q "${SSH_OPTS[@]}" -- "$TMP_TABLE"  "$SERVER:$REMOTE_TABLE"
    scp -q "${SSH_OPTS[@]}" -- "$TMP_KPI"    "$SERVER:$REMOTE_KPI"
    scp -q "${SSH_OPTS[@]}" -- "$TMP_ITEMS"  "$SERVER:$REMOTE_ITEMS"
    scp -q "${SSH_OPTS[@]}" -- "$TMP_FACE"   "$SERVER:$REMOTE_FACE"
    scp -q "${SSH_OPTS[@]}" -- "$TMP_PLAN"   "$SERVER:$REMOTE_PLAN"
    scp -q "${SSH_OPTS[@]}" -- "$TMP_WLAN"   "$SERVER:$REMOTE_WLAN"
    scp -q "${SSH_OPTS[@]}" -- "$TMP_NEIGH"  "$SERVER:$REMOTE_NEIGH"
    scp -q "${SSH_OPTS[@]}" -- "$TMP_INS"    "$SERVER:$REMOTE_INS"
fi

# ── Installieren auf dem Server ────────────────────────────────────────────
echo "→ Installiere auf $SERVER"
# SC2087 bewusst aus: der Heredoc ist ABSICHTLICH unquoted. Die Variablen unten
# (REMOTE_MODULES, MODE, FPM_SERVICE, R_*) werden LOKAL expandiert und als
# Literale zum Server geschickt. Quoten wuerde sie remote undefined lassen —
# genau das war frueher der Bug (unzip "" statt unzip "$REMOTE_MAIN").
# shellcheck disable=SC2087
ssh "${SSH_OPTS[@]}" -- "$SERVER" bash -s <<REMOTE_INSTALL
set -e
# Variablen hier lokal expandiert (unquoted Heredoc) — die inneren Bloecke
# nutzen sie remote als Shell-Variablen. Vorher waren die inneren Heredocs
# gequotet und \$REMOTE_MAIN blieb literal → remote undefined → unzip "".
R_MAIN="$REMOTE_MAIN"
R_WIDGET="$REMOTE_WIDGET"
R_HEALTH="$REMOTE_HEALTH"
R_TABLE="$REMOTE_TABLE"
R_KPI="$REMOTE_KPI"
R_ITEMS="$REMOTE_ITEMS"
R_FACE="$REMOTE_FACE"
R_PLAN="$REMOTE_PLAN"
R_WLAN="$REMOTE_WLAN"
R_NEIGH="$REMOTE_NEIGH"
R_INS="$REMOTE_INS"
cd "$REMOTE_MODULES"

# SELinux-Kontext wiederherstellen (RHEL/Rocky/Alma, Fedora).
#
# Wir entpacken nach /tmp und schieben das Ergebnis per "mv" an seinen Platz —
# mv ERHAELT den Kontext. Dateien aus /tmp tragen user_tmp_t, php-fpm laeuft
# als httpd_t und darf das nicht lesen. Das Modul liegt dann mit korrekten
# Rechten und Owner da und erscheint trotzdem nicht in der UI.
# Escaping: der aeussere Heredoc ist unquoted, deshalb \$ fuer alles, was erst
# auf dem Zielserver expandieren soll.
nt_restorecon() {
    command -v restorecon >/dev/null 2>&1 || return 0
    if command -v selinuxenabled >/dev/null 2>&1 && ! selinuxenabled 2>/dev/null; then
        return 0
    fi
    if sudo restorecon -R "\$@" 2>/dev/null; then
        echo "  SELinux-Kontext gesetzt: \$*"
    else
        echo "  ! restorecon fehlgeschlagen — bei aktivem SELinux von Hand nachziehen:"
        echo "      sudo restorecon -R \$*"
    fi
}

# Staging-Pattern: erst nach TEMP entpacken, dann atomar tauschen. Vorher
# lief "rm -rf" VOR unzip — schlug unzip fehl (kaputtes/fehlendes Zip),
# war das laufende Modul geloescht, kein Rollback.
$([[ "$MODE" == "main" || "$MODE" == "all" ]] && cat <<'MAIN'
STAGE=$(mktemp -d /tmp/nt_stage.XXXXXX)
sudo unzip -q "$R_MAIN" -d "$STAGE"
# Tausch MIT Rollback: das alte Modul erst beiseitelegen (mv, kein rm), dann das
# neue einsetzen. Scheitert das Einsetzen, kommt das alte zurueck — nie steht der
# Web-Root ohne Modul da (Security-Review). mv im selben Verzeichnis ist ein
# Rename, praktisch unteilbar. Kein "x && y" als Statement: set -e wuerde bei
# falscher Bedingung das Skript beenden.
BACKUP="network_topology.bak.$$"
if [ -e network_topology ]; then
    sudo rm -rf "$BACKUP"
    sudo mv network_topology "$BACKUP"
fi
if sudo mv "$STAGE/network_topology" network_topology; then
    if [ -e "$BACKUP" ]; then sudo rm -rf "$BACKUP"; fi
else
    echo "  ! network_topology: Einspielen fehlgeschlagen — Rollback auf die vorige Version" >&2
    if [ -e "$BACKUP" ]; then sudo rm -rf network_topology; sudo mv "$BACKUP" network_topology; fi
    sudo rm -rf "$STAGE"
    exit 1
fi
sudo rm -rf "$STAGE"
sudo chown -R root:root network_topology
nt_restorecon network_topology
# Migration 4.x -> 5.0: das Verzeichnis hiess frueher network_topology_v6.
# Bleibt es liegen, registriert Zabbix beide Module und der Menueintrag
# erscheint doppelt.
if [ -d network_topology_v6 ]; then
    sudo rm -rf network_topology_v6
    echo "  entfernt: network_topology_v6 (Altbestand vor 5.0)"
fi
MAIN
)
$([[ "$MODE" == "widgets" || "$MODE" == "all" ]] && cat <<'WIDGETS'
STAGE_W=$(mktemp -d /tmp/nt_stage_w.XXXXXX)
sudo unzip -q "$R_WIDGET" -d "$STAGE_W/network_topology_widget"
sudo unzip -q "$R_HEALTH" -d "$STAGE_W/network_topology_health_widget"
sudo unzip -q "$R_TABLE"  -d "$STAGE_W/network_topology_table_widget"
sudo unzip -q "$R_KPI"    -d "$STAGE_W/network_topology_kpi_widget"
sudo unzip -q "$R_ITEMS"  -d "$STAGE_W/network_topology_items_widget"
sudo unzip -q "$R_FACE"   -d "$STAGE_W/network_topology_faceplate_widget"
sudo unzip -q "$R_PLAN"   -d "$STAGE_W/network_topology_plan_widget"
sudo unzip -q "$R_WLAN"   -d "$STAGE_W/network_topology_wlan_widget"
sudo unzip -q "$R_NEIGH"  -d "$STAGE_W/network_topology_neighbours_widget"
sudo unzip -q "$R_INS"    -d "$STAGE_W/network_topology_insights_widget"
NT_WIDGETS=(network_topology_widget network_topology_health_widget network_topology_table_widget network_topology_kpi_widget network_topology_items_widget network_topology_faceplate_widget network_topology_plan_widget network_topology_wlan_widget network_topology_neighbours_widget network_topology_insights_widget)
# Alte Widgets beiseitelegen (mv, kein rm), dann die neuen einsetzen. Scheitert
# ein mv, werden ALLE auf die vorige Version zurueckgerollt — nie bleibt eine
# halb getauschte Widget-Reihe stehen (Security-Review).
for w in "${NT_WIDGETS[@]}"; do
    if [ -e "$w" ]; then sudo rm -rf "$w.bak.$$"; sudo mv "$w" "$w.bak.$$"; fi
done
w_ok=1
for w in "${NT_WIDGETS[@]}"; do
    if ! sudo mv "$STAGE_W/$w" "$w"; then
        echo "  ! $w: Einspielen fehlgeschlagen" >&2
        w_ok=0
        break
    fi
done
if [ "$w_ok" = "1" ]; then
    for w in "${NT_WIDGETS[@]}"; do if [ -e "$w.bak.$$" ]; then sudo rm -rf "$w.bak.$$"; fi; done
else
    echo "  ! Rollback der Widgets auf die vorige Version" >&2
    for w in "${NT_WIDGETS[@]}"; do
        if [ -e "$w.bak.$$" ]; then sudo rm -rf "$w"; sudo mv "$w.bak.$$" "$w"; fi
    done
    sudo rm -rf "$STAGE_W"
    exit 1
fi
sudo rm -rf "$STAGE_W"
sudo chown -R root:root network_topology_widget network_topology_health_widget network_topology_table_widget network_topology_kpi_widget network_topology_items_widget network_topology_faceplate_widget network_topology_plan_widget network_topology_wlan_widget network_topology_neighbours_widget network_topology_insights_widget
nt_restorecon network_topology_widget network_topology_health_widget network_topology_table_widget network_topology_kpi_widget network_topology_items_widget network_topology_faceplate_widget network_topology_plan_widget network_topology_wlan_widget network_topology_neighbours_widget network_topology_insights_widget
# Migration 4.x -> 5.0: siehe oben, gilt genauso fuer die drei Widgets.
for legacy in network_topology_v6_widget network_topology_v6_health_widget network_topology_v6_table_widget; do
    if [ -d "$legacy" ]; then
        sudo rm -rf "$legacy"
        echo "  entfernt: $legacy (Altbestand vor 5.0)"
    fi
done
WIDGETS
)
sudo systemctl reload "$FPM_SERVICE"
echo "  deployed: \$(date)"
REMOTE_INSTALL

# ── Fertig ─────────────────────────────────────────────────────────────────
cat <<EOF

✓ Deploy fertig auf $SERVER

Naechste Schritte in der Zabbix-UI:
  1. Administration → General → Modules → Scan directory
  2. Module aktivieren (im Widget-Menue heissen sie NT ...):
       Network Topology for Zabbix                     (Hauptmodul)
       Network Topology for Zabbix — Topology Widget   NT Topology
       Network Topology for Zabbix — Health Widget     NT Health Score
       Network Topology for Zabbix — Table Widget      NT Table
       Network Topology for Zabbix — KPI Widget        NT KPI
       Network Topology for Zabbix — Items Widget      NT Items
       Network Topology for Zabbix — Faceplate Widget  NT Faceplate
       Network Topology for Zabbix — Plan Widget        NT Plan
       Network Topology for Zabbix — WLAN Widget        NT WLAN
       Network Topology for Zabbix — Neighbours Widget  NT Neighbours
       Network Topology for Zabbix — Insights Widget    NT Insights
  3. Aufruf via Monitoring → Network Topology for Zabbix

Kam der Server von 4.x, hat dieses Skript die alten network_topology_v6*-
Verzeichnisse bereits entfernt. Die Modul-Registrierung in der Datenbank zeigt
aber noch auf die alten Namen: die vier Module erscheinen nach "Scan directory"
als NEU und muessen aktiviert werden, und Dashboard-Kacheln, die die Widgets
nutzen, verschwinden.

Wer die Kacheln behalten will, findet im CHANGELOG unter "Optional: Dashboards
per SQL erhalten" ein UPDATE-Skript. Es benennt die Bezeichner direkt in der
Datenbank um; die Module bleiben dabei aktiviert, und Schritt 2 entfaellt
fuer die vier bestehenden — nur NT KPI und NT Items sind dann noch zu
aktivieren.

Optional: Integration-Links via Global-Macros
  Administration → General → Macros
    {\$NT.INT.NETBOX.LABEL} = NetBox
    {\$NT.INT.NETBOX.URL}   = https://netbox.example.com/dcim/devices/?q={host}
EOF
