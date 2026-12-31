#!/usr/bin/env bash
#
# topo-change-sender.sh — Topologie-Aenderungen + Health-Score als
# Zabbix-Items/-Events.
#
# Pollt die network.topology.data-Action und pusht per zabbix_sender:
#
#   nt.topo.changes        Anzahl added+removed Edges seit letztem Poll
#   nt.topo.changes.text   menschenlesbare Liste ("-" wenn nichts)
#   nt.health.score        Topology-Health-Score, Durchschnitt (0-100)
#   nt.health.score.min    Score der schlechtesten Hostgroup (0-100)
#   nt.blind.hosts         Hosts hinter einem offline-Proxy (blinder Fleck)
#   nt.blind.sites         Anzahl betroffener Proxys/Richtungen
#   nt.presence.conflicts  IP-Konflikte je Hostgruppe (eine IP, >=2 MACs)
#   nt.presence.moved      MACs, die Port/Switch wechselten
#   nt.presence.ip_changed MACs, deren IP wechselte
#   nt.presence.new        neu gesehene MACs (nur Messwert)
#   nt.presence.text       Presence-Vorfaelle menschenlesbar ("-" wenn nichts)
#   nt.topo.linkguess      namenlose Link-state-Kandidaten je Lauf (opt-in,
#                          ~stuendlich; erst nach vielen Laeufen bestaetigt)
#
# Dieser EINE Sender (ein Login, ein Cron) bedient alle NT-Trapper-Metriken:
# Blind-Fleck, Snapshot und Presence reiten auf demselben Lauf mit, statt je
# einen eigenen Cron zu bekommen. Jeder opt-in-Block ist mit "|| true"
# abgesichert — fehlt ein Template, reisst es die anderen nicht mit.
#
# Trigger dazu liefern die Templates:
#   templates/nt_topology_change_template.yaml  (changes > 0 → Event)
#   templates/nt_health_score_template.yaml     (score < 70 → Event)
#   templates/nt_presence_template.yaml          (conflicts > 0 → HIGH)
#
# Hintergrund: Zabbix-Frontend-Modul-Actions brauchen eine Frontend-
# Session (kein API-Token-Support fuer zabbix.php) — deshalb macht dieses
# Skript den Login-Dance per curl statt dass ein HTTP-Agent-Item direkt
# pollt. Als Cron alle 1-5 Minuten laufen lassen, mit einem dedizierten
# Monitoring-User (USER-Rolle reicht, braucht Lese-Zugriff auf die
# Hostgroups).
#
# WICHTIG: eigener Monitoring-User! Die APCu-Topo-Baseline ist user-scoped —
# ein geteilter User wuerde sich die Baseline mit UI-Sessions verrollen.
#
# Verwendung (Cron-Beispiel, alle 2 Minuten):
#   */2 * * * * /opt/nt-tools/topo-change-sender.sh >/dev/null 2>&1
#
# Konfiguration ueber Environment oder die Defaults hier anpassen:
set -euo pipefail

ZBX_URL="${ZBX_URL:-https://zabbix.example.com}"          # Frontend-Basis-URL
ZBX_USER="${ZBX_USER:-nt-topo-monitor}"                    # dedizierter User!
ZBX_PASS="${ZBX_PASS:-changeme}"
GROUPIDS="${GROUPIDS:-}"                                   # z.B. "24,25" — leer = Fehler
SENDER_HOST="${SENDER_HOST:-Zabbix server}"                # Host dem die Trapper-Items gehoeren
SENDER_CONF="${SENDER_CONF:-/etc/zabbix/zabbix_agentd.conf}"
ZBX_CACERT="${ZBX_CACERT:-}"                               # CA-Bundle fuer eine interne CA
ZBX_INSECURE="${ZBX_INSECURE:-0}"                          # 1 = TLS-Pruefung AUS (nur Labor!)

# Link-state-Correlation (opt-in, TEUER): erratene Switch-Switch-Kabel aus
# Traffic-Korrelation. Reitet auf diesem einen Cron mit, laeuft aber nur alle
# LINKGUESS_EVERY Sekunden (~stuendlich), nicht jeden Tick — die History-Abfrage
# ueber viele Interface-Items ist teuer. Leer = aus. Siehe docs/LINKGUESS-SETUP.md.
LINKGUESS_ENABLE="${LINKGUESS_ENABLE:-}"                    # nicht leer = an
LINKGUESS_GROUPIDS="${LINKGUESS_GROUPIDS:-$GROUPIDS}"       # Default = GROUPIDS
LINKGUESS_WINDOW="${LINKGUESS_WINDOW:-86400}"              # Messfenster (s), 24 h
LINKGUESS_BUCKET="${LINKGUESS_BUCKET:-300}"               # Raster (s), 5 min
LINKGUESS_EVERY="${LINKGUESS_EVERY:-3600}"                # Mindestabstand (s) zwischen Laeufen
LINKGUESS_STAMP="${LINKGUESS_STAMP:-/tmp/nt-linkguess.last}"

if [[ -z "$GROUPIDS" ]]; then
    echo "GROUPIDS ist leer — kommasepariert setzen (z.B. GROUPIDS=24,25)" >&2
    exit 1
fi

# TLS: standardmaessig VERIFIZIEREN. Ueber diese Verbindung gehen Benutzername,
# Passwort und das Session-Cookie — das fruehere stille "-k" (Zertifikat egal)
# war ein MITM-Risiko (Security-Review). Interne CA per ZBX_CACERT einbinden;
# ZBX_INSECURE=1 schaltet die Pruefung nur fuers Testlabor ab, und laut, nie still.
CURL_TLS=()
if [[ -n "$ZBX_CACERT" ]]; then
    CURL_TLS+=(--cacert "$ZBX_CACERT")
elif [[ "$ZBX_INSECURE" == "1" ]]; then
    CURL_TLS+=(-k)
    echo "WARN: ZBX_INSECURE=1 — TLS-Zertifikat wird NICHT geprueft (nur fuers Labor)." >&2
fi

JAR=$(mktemp /tmp/nt_topo_jar.XXXXXX)
# Passwort NICHT als Prozessargument (es stuende in der curl-Argumentliste und
# damit in /proc fuer andere lokale Prozesse, Security-Review F03). Stattdessen
# in eine 0600-Datei, die curl per "@" liest. Die Antwort landet ebenfalls in
# einer Datei (nicht in einer Shell-Variable, die als Python-Argument ginge und
# bei grossem Graphen ein "Argument list too long" ausloeste, F07). Alles beim
# Exit weg.
PWFILE=$(mktemp /tmp/nt_topo_pw.XXXXXX)
RESPFILE=$(mktemp /tmp/nt_topo_resp.XXXXXX)
# Der Voll-Snapshot kann gross werden. Er geht deshalb NICHT ueber argv an
# zabbix_sender (das waere wieder F07: "Argument list too long"), sondern als
# fertige Eingabezeile in eine Datei, die zabbix_sender per -i liest.
SNAPFILE=$(mktemp /tmp/nt_topo_snap.XXXXXX)
# Presence-Antwort (zweite Action im selben Login) — eigene Datei, gleiche
# Begruendung wie RESPFILE: sie traegt MACs/IPs, bleibt aus argv.
PRESFILE=$(mktemp /tmp/nt_topo_pres.XXXXXX)
# Link-state: Roh-Antwort der linkguess-Action + fertige zabbix_sender-Zeile.
# Gleiche Begruendung wie SNAPFILE/RESPFILE (grosser Wert, aus argv halten).
LGRESP=$(mktemp /tmp/nt_topo_lgresp.XXXXXX)
LGFILE=$(mktemp /tmp/nt_topo_lg.XXXXXX)
chmod 600 "$PWFILE" "$RESPFILE" "$SNAPFILE" "$PRESFILE" "$LGRESP" "$LGFILE"
printf '%s' "$ZBX_PASS" > "$PWFILE"
trap 'rm -f "$JAR" "$PWFILE" "$RESPFILE" "$SNAPFILE" "$PRESFILE" "$LGRESP" "$LGFILE"' EXIT

# 1. Frontend-Login (Session-Cookie in die Jar)
curl -sf "${CURL_TLS[@]}" -c "$JAR" -o /dev/null \
    --data-urlencode "name=$ZBX_USER" \
    --data-urlencode "password@$PWFILE" \
    --data-urlencode "enter=Sign in" \
    "$ZBX_URL/index.php"

# 2. Data-Action pollen (rollt die Topo-Baseline serverseitig weiter).
#    snapshot=1 fordert zusaetzlich den kompakten Voll-Snapshot an (Historie).
QS="action=network.topology.data&snapshot=1"
IFS=',' read -ra GIDS <<< "$GROUPIDS"
for g in "${GIDS[@]}"; do
    QS="$QS&groupids%5B%5D=$g"
done
curl -sf "${CURL_TLS[@]}" -b "$JAR" -H "X-Requested-With: XMLHttpRequest" \
    -o "$RESPFILE" "$ZBX_URL/zabbix.php?$QS"

# 3. topo_changes + health extrahieren (python3 statt jq — praktisch immer
#    da). Ausgabe zeilenweise: count / text / health_avg / health_min —
#    text enthaelt Leerzeichen, deshalb kein wortbasiertes read. Die Antwort
#    kommt aus der Datei (argv traegt nur den kurzen Dateinamen, F07).
OUT="$(python3 - "$RESPFILE" "$SNAPFILE" <<'PYEOF'
import json, sys, gzip, base64
try:
    with open(sys.argv[1], encoding='utf-8') as _f:
        d = json.loads(_f.read())
except Exception:
    print(0); print('parse-error'); print(''); print('')
    raise SystemExit
tc = d.get('topo_changes') or {}
added   = tc.get('added')   or []
removed = tc.get('removed') or []
parts  = ['+ %s <-> %s' % (x.get('a','?'), x.get('b','?')) for x in added]
parts += ['- %s <-> %s' % (x.get('a','?'), x.get('b','?')) for x in removed]
text = '; '.join(parts).replace('\n', ' ') or '-'
h = d.get('health') or {}
avg = h.get('avg'); mn = h.get('min')
kpi = d.get('kpi') or {}
bh = kpi.get('blind_hosts'); bs = kpi.get('blind_sites')
# Blind-Detail (Modul mit StructuralKpi.blind_detail): WELCHE Richtungen blind
# sind, je mit der Zahl dahinter unsichtbarer Hosts — sonst sagt der Alarm nur
# "N Richtungen blind". "-" wenn keine (oder altes Backend ohne Detail).
bd = kpi.get('blind_detail') or []
btext = '; '.join('%s (%d)' % (x.get('site','?'), int(x.get('hosts') or 0)) for x in bd[:12]).replace('\n', ' ') or '-'
print(len(added) + len(removed))
print(text)
print('' if avg is None else avg)
print('' if mn is None else mn)
print('' if bh is None else bh)
print('' if bs is None else bs)
print(btext)
# Voll-Snapshot (nur wenn das Backend ihn liefert, Modul >= 5.6.40): gzip +
# base64, mit Versionsmarke. Als fertige zabbix_sender-Eingabezeile in die
# SNAPFILE schreiben — "-" als Host heisst "nimm den Host aus -s", so braucht
# der Hostname mit Leerzeichen keine Quotierung im Dateiformat. Kein Snapshot ->
# Datei bleibt leer, und der Push unten entfaellt.
snap = d.get('topo_snapshot')
if snap and len(sys.argv) > 2:
    raw = json.dumps(snap, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
    enc = base64.b64encode(gzip.compress(raw, 6)).decode('ascii')
    with open(sys.argv[2], 'w', encoding='utf-8') as _sf:
        _sf.write('- nt.topo.snapshot ntsnap1:%s\n' % enc)
PYEOF
)"
COUNT=$( sed -n 1p <<< "$OUT")
TEXT=$(  sed -n 2p <<< "$OUT")
AVG=$(   sed -n 3p <<< "$OUT")
MIN=$(   sed -n 4p <<< "$OUT")
BLINDH=$(sed -n 5p <<< "$OUT")
BLINDS=$(sed -n 6p <<< "$OUT")
BLINDT=$(sed -n 7p <<< "$OUT")

# 4. per zabbix_sender an die Trapper-Items
zabbix_sender -c "$SENDER_CONF" -s "$SENDER_HOST" -k nt.topo.changes      -o "$COUNT" >/dev/null
zabbix_sender -c "$SENDER_CONF" -s "$SENDER_HOST" -k nt.topo.changes.text -o "$TEXT"  >/dev/null
# Health-Score nur wenn das Backend ihn liefert (Modul >= 4.27) UND die
# Items existieren — zabbix_sender-Fehler (Template nicht importiert)
# sollen den Topo-Teil nicht mit runterreissen.
if [[ -n "$AVG" ]]; then
    zabbix_sender -c "$SENDER_CONF" -s "$SENDER_HOST" -k nt.health.score     -o "$AVG" >/dev/null || true
fi
if [[ -n "$MIN" ]]; then
    zabbix_sender -c "$SENDER_CONF" -s "$SENDER_HOST" -k nt.health.score.min -o "$MIN" >/dev/null || true
fi
# Struktur-KPIs (Modul >= 5.6.41): blinde Flecken der Proxy-Perspektive —
# Hosts hinter einem offline-Proxy (aus Sicht der Zentrale unerreichbar) und
# die Anzahl betroffener Richtungen. Opt-in wie oben: fehlt das Trapper-Item,
# darf der Fehler den Rest nicht mitreissen (|| true). So kann Zabbix selbst
# triggern ("ein Standort ist blind"), ohne dass ein Mensch die Karte oeffnet.
if [[ -n "$BLINDH" ]]; then
    zabbix_sender -c "$SENDER_CONF" -s "$SENDER_HOST" -k nt.blind.hosts -o "$BLINDH" >/dev/null || true
fi
if [[ -n "$BLINDS" ]]; then
    zabbix_sender -c "$SENDER_CONF" -s "$SENDER_HOST" -k nt.blind.sites -o "$BLINDS" >/dev/null || true
fi
# Blind-Detail-Text (welche Richtungen blind, je mit Host-Zahl) — treibt
# event_name/opdata des Blind-Trigger. Opt-in wie oben (|| true).
if [[ -n "$BLINDT" ]]; then
    zabbix_sender -c "$SENDER_CONF" -s "$SENDER_HOST" -k nt.blind.text -o "$BLINDT" >/dev/null || true
fi
# Voll-Snapshot fuer die Historie. Opt-in: fehlt das Trapper-Item
# nt.topo.snapshot, scheitert zabbix_sender — das darf den Topo-Teil nicht mit
# runterreissen (|| true). -i liest die Host-/Key-/Value-Zeile aus der Datei,
# der grosse base64-Wert bleibt damit aus argv.
SNAP_PUSHED="-"
if [[ -s "$SNAPFILE" ]]; then
    if zabbix_sender -c "$SENDER_CONF" -s "$SENDER_HOST" -i "$SNAPFILE" >/dev/null 2>&1; then
        SNAP_PUSHED="ok"
    else
        SNAP_PUSHED="fail"
    fi
fi

# 5. Presence/IP-Konflikt — zweite Action im SELBEN Login (kein eigener Cron).
#    Opt-in wie Blind-Fleck: fehlt das Template, scheitert nur der Push (|| true).
#    Dieselben GROUPIDS; der IP-Konflikt ist serverseitig ohnehin je Hostgruppe
#    gewertet. Rollt die (user-scoped) Presence-Baseline serverseitig weiter.
PQS="action=network.topology.presence"
for g in "${GIDS[@]}"; do
    PQS="$PQS&groupids%5B%5D=$g"
done
PNEW=""; PMOVED=""; PIPCHG=""; PCONFL=""; PTEXT="-"
if curl -sf "${CURL_TLS[@]}" -b "$JAR" -H "X-Requested-With: XMLHttpRequest" \
       -o "$PRESFILE" "$ZBX_URL/zabbix.php?$PQS"; then
    POUT="$(python3 - "$PRESFILE" <<'PYEOF'
import json, sys
try:
    with open(sys.argv[1], encoding='utf-8') as _f:
        d = json.loads(_f.read())
except Exception:
    print(''); print(''); print(''); print(''); print('parse-error')
    raise SystemExit
# Fehler-Antwort (Throttle "Too many requests", Invalid input) oder eine ohne
# counts: NICHT als "alles 0" behandeln. Sonst pusht der Shell-Teil 0 und
# schliesst einen offenen Konflikt-Event, bis der naechste gute Poll die echte
# Zahl wieder schickt — Event-Flattern. Leere Zeile 4 (conflicts) -> der Guard
# unten ueberspringt den Push ganz.
if not isinstance(d, dict) or 'error' in d or 'counts' not in d:
    print(''); print(''); print(''); print(''); print('-')
    raise SystemExit
c  = d.get('counts') or {}
hn = d.get('host_names') or {}
gn = d.get('group_names') or {}
def host(h):
    return hn.get(str(h), str(h)) if h else '?'
def grp(x):
    # "wo" = Hostgruppe des Vorfalls. ip_conflicts tragen 'groupid', alle
    # anderen Zeilen 'g' (vom Backend gesetzt). Kein Name -> kein Praefix.
    g = x.get('groupid') or x.get('g')
    name = gn.get(str(g)) if g else None
    return ('[%s] ' % name) if name else ''
parts = []
for x in (d.get('ip_conflicts') or [])[:10]:
    parts.append('! %sIP %s: %s' % (grp(x), x.get('ip','?'), ' / '.join(x.get('macs') or [])))
for x in (d.get('impersonations') or [])[:10]:
    # fremde MAC antwortet auf die IP eines ueberwachten Hosts
    parts.append('! %s%s IP %s answered by %s (not %s)' % (
        grp(x), host(x.get('victim')), x.get('ip','?'),
        ' / '.join(x.get('by') or []), x.get('expected','?')))
for x in (d.get('moved') or [])[:10]:
    fr, to = x.get('from') or {}, x.get('to') or {}
    parts.append('~ %s%s: %s %s -> %s %s' % (grp(x), x.get('mac','?'),
        host(fr.get('h')), fr.get('p',''), host(to.get('h')), to.get('p','')))
for x in (d.get('ip_changed') or [])[:10]:
    parts.append('@ %s%s: %s -> %s' % (grp(x), x.get('mac','?'), x.get('from','?'), x.get('to','?')))
nnew = int(c.get('new') or 0)
if nnew:
    parts.append('+ %d new' % nnew)
text = ('; '.join(parts) or '-').replace('\n', ' ')
if d.get('truncated'):
    text = '[truncated] ' + text
print(nnew)
print(int(c.get('moved') or 0))
print(int(c.get('ip_changed') or 0))
print(int(c.get('ip_conflicts') or 0))
print(text)
PYEOF
)"
    PNEW=$(  sed -n 1p <<< "$POUT")
    PMOVED=$(sed -n 2p <<< "$POUT")
    PIPCHG=$(sed -n 3p <<< "$POUT")
    PCONFL=$(sed -n 4p <<< "$POUT")
    PTEXT=$( sed -n 5p <<< "$POUT")
    if [[ -n "$PCONFL" ]]; then
        zabbix_sender -c "$SENDER_CONF" -s "$SENDER_HOST" -k nt.presence.conflicts  -o "$PCONFL" >/dev/null || true
        zabbix_sender -c "$SENDER_CONF" -s "$SENDER_HOST" -k nt.presence.moved      -o "$PMOVED" >/dev/null || true
        zabbix_sender -c "$SENDER_CONF" -s "$SENDER_HOST" -k nt.presence.ip_changed -o "$PIPCHG" >/dev/null || true
        zabbix_sender -c "$SENDER_CONF" -s "$SENDER_HOST" -k nt.presence.new        -o "$PNEW"   >/dev/null || true
        zabbix_sender -c "$SENDER_CONF" -s "$SENDER_HOST" -k nt.presence.text       -o "$PTEXT"  >/dev/null || true
    fi
fi

# 6. Link-state-Correlation (opt-in, ~stuendlich). Teuer: History ueber viele
#    Items. Deshalb NICHT jeden Tick, sondern nur wenn seit dem letzten Lauf
#    LINKGUESS_EVERY Sekunden vergangen sind (Stempeldatei). Gepusht wird die
#    namenlose Kandidatenliste je Lauf; network.topology.linkguessedges
#    bestaetigt erst ueber viele Laeufe, bevor die Karte eine Kante zeigt.
#    Leere Laeufe werden MITGESCHICKT (zaehlen im Persistenz-Nenner).
LG_PUSHED="off"
if [[ -n "$LINKGUESS_ENABLE" ]]; then
    LG_PUSHED="skip"                       # innerhalb des Intervalls -> diesmal nicht
    _now=$(date +%s)
    _last=$(cat "$LINKGUESS_STAMP" 2>/dev/null || echo 0)
    [[ "$_last" =~ ^[0-9]+$ ]] || _last=0
    if (( _now - _last >= LINKGUESS_EVERY )); then
        LGQS="action=network.topology.linkguess&window=$LINKGUESS_WINDOW&bucket=$LINKGUESS_BUCKET"
        IFS=',' read -ra LGIDS <<< "$LINKGUESS_GROUPIDS"
        for g in "${LGIDS[@]}"; do
            LGQS="$LGQS&groupids%5B%5D=$g"
        done
        LG_PUSHED="fail"
        if curl -sf "${CURL_TLS[@]}" -b "$JAR" -H "X-Requested-With: XMLHttpRequest" \
               -o "$LGRESP" "$ZBX_URL/zabbix.php?$LGQS"; then
            python3 - "$LGRESP" "$LGFILE" <<'PYEOF'
import json, sys, gzip, base64, time
try:
    with open(sys.argv[1], encoding='utf-8') as _f:
        d = json.loads(_f.read())
except Exception:
    raise SystemExit
# Fehler-Antwort (Throttle/Invalid/zu wenig Ports): nichts schreiben, der Push
# unten entfaellt dann. KEINE leere Zeile, die ein Format-Problem vortaeuschte.
if not isinstance(d, dict) or 'error' in d:
    raise SystemExit
pairs = []
for t in (d.get('top') or []):
    a, ai, b, bi = t.get('a'), t.get('ai'), t.get('b'), t.get('bi')
    if a is None or ai is None or b is None or bi is None:
        continue
    pairs.append([str(a), str(ai), str(b), str(bi), t.get('r_cross')])
# Auch ein leerer Lauf ist ein Datenpunkt: er zaehlt im Persistenz-Nenner, damit
# ein nur gelegentlich korrelierendes Paar NICHT bestaetigt wird. Immer schreiben.
blob = {'t': int(time.time()), 'p': pairs}
raw = json.dumps(blob, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
enc = base64.b64encode(gzip.compress(raw, 6)).decode('ascii')
with open(sys.argv[2], 'w', encoding='utf-8') as _lf:
    _lf.write('- nt.topo.linkguess ntlg1:%s\n' % enc)
PYEOF
            if [[ -s "$LGFILE" ]]; then
                if zabbix_sender -c "$SENDER_CONF" -s "$SENDER_HOST" -i "$LGFILE" >/dev/null 2>&1; then
                    LG_PUSHED="ok"
                    # Stempel nur bei Erfolg -> ein Fehlschlag wird beim naechsten
                    # Tick erneut versucht, nicht eine Stunde ausgesessen.
                    date +%s > "$LINKGUESS_STAMP" 2>/dev/null || true
                else
                    LG_PUSHED="push-fail"     # Item fehlt (Template nicht importiert)
                fi
            else
                LG_PUSHED="empty"            # Fehler-Antwort / zu wenig Ports
            fi
        fi
    fi
fi

echo "topo-changes: $COUNT ($TEXT) · health: ${AVG:--}/${MIN:--} · blind: ${BLINDH:--}h/${BLINDS:--}s · snapshot: $SNAP_PUSHED · presence: ${PCONFL:--}c/${PMOVED:--}m/${PIPCHG:--}i/${PNEW:--}n · linkguess: $LG_PUSHED"
