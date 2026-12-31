// sev-filter.js — Severity-Filter-Pills in der Toolbar.
//
// Eigener Toolbar-Bereich rechts mit fünf klickbaren Pills (OK / Info /
// Warn / Avg / High). Pro Pill toggelt einen Severity-Level im Filter.
// Eine "X"-Schaltfläche setzt zurück.
//
// Filter-Zustand ist persistent im user-scoped localStorage (saveSevFilter)
// und überlebt Tab-Wechsel und Reload. Leer = kein Filter, alle sichtbar.

import { loadSevFilter, saveSevFilter } from './storage.js';
import { esc } from './utils.js';
import { t } from './i18n.js';

// "Nicht ueberwacht" als FILTERSCHLUESSEL.
//
// Warum eine Zahl und kein 'ghost': loadSevFilter() wirft beim Lesen alles
// weg, was keine Zahl ist. Eine Zeichenkette haette also jeden Reload nicht
// ueberlebt — und den Speichervertrag zu aendern, um ein Pill zu ergaenzen,
// waere der teurere Weg. -1 kann keine Severity sein (Zabbix kennt 0..5).
export const SEV_GHOST = -1;

// Unter welchem Schluessel steht dieser Knoten im Filter?
//
// EIN GEIST IST KEINE SEVERITY 0. Er traegt sie nur, weil ueber ihn nichts
// BEKANNT ist — nicht, weil alles in Ordnung waere. Bis hierher hing er
// deshalb an der OK-Pille: wer auf Probleme filterte, verlor die
// unueberwachten Geraete mit, und wer sie SUCHTE, hatte gar keinen Schalter.
// Dieselbe Verwechslung stand in der Tabellenzeile, im Zaehler und in der
// CSV; dies ist die vierte Stelle.
// Exportiert, damit ci:frontend die Aussage ohne Browser lesen kann: welcher
// Knoten unter welchem Schluessel steht, ist der ganze Inhalt dieser Regel.
export function filterSchluessel(n) {
    return n.data('_isGhost') ? SEV_GHOST : (n.data('severity') || 0);
}

// Modul-State: Set<number> der aktiven Severity-Levels (plus SEV_GHOST).
const _sevFilter = loadSevFilter();
// Modul-State: Toggle "nur offline-Hosts zeigen". Persistiert NICHT in
// localStorage — das ist eher ein Ad-hoc-Filter ("zeig mir gerade die
// Toten") als eine Dauer-Praeferenz.
let _offlineOnly = false;
// Modul-State: Toggle "nur SLA-relevante Hosts zeigen". Wie _offlineOnly ein
// Ad-hoc-Filter auf einer EIGENEN Achse (nicht Severity): gesetzt vom Klick auf
// die SLA-KPI-Pille. Persistiert NICHT — SLA-Relevanz wechselt mit den
// Problemen, ein gespeicherter Filter zeigte sonst nach dem naechsten Fetch auf
// einen anderen Satz Hosts.
let _slaOnly = false;
// Recovery aus leerer Technical-Ansicht (s. buildSevFilter) darf NUR EINMAL
// beim Start laufen — buildSevFilter wird bei JEDEM Technical-Render neu
// aufgerufen (render-tech.js entfernt die Toolbar, toolbar.js baut sie neu).
// Liefe die Recovery jedesmal, loeschte ein Tab-Wechsel/Wallboard-Zyklus einen
// BEWUSST gesetzten Filter, sobald sein Satz gerade leer ist. Modul-State
// ueberlebt die Re-Renders (das Modul wird einmal importiert).
let _recoveryGeprueft = false;
// Setzt die Pills/Ghost-Pille optisch auf den aktuellen _sevFilter-Zustand.
// Von buildSevFilter belegt (Closure ueber wrap), damit setSevLevels() den
// Filter von aussen (KPI-Kacheln) aendern kann, ohne dass Pills und Karte
// auseinanderlaufen. Vor dem ersten Build ein No-op.
let _syncUI = null;

// Filter-Logik einmal als Helper, wird beim Build initial und bei jedem
// Pillen-Klick erneut angewendet. Empty Set → alle sichtbar via reset-style.
function applyFilter(cy) {
    // Severity-Filter sitzt seit der Toolbar-Entschlackung in einem kompakten
    // "Severity"-Dropdown; dessen Trigger traegt einen Aktiv-Punkt. Jeder Pfad,
    // der den Filter aendert (Pillen-Klick, KPI-Kachel via setSevLevels,
    // Offline, Reset), landet hier — ein Event an dieser einen Stelle haelt den
    // Punkt synchron, ohne dass sev-filter.js den Trigger kennen muss.
    try { document.dispatchEvent(new Event('nt-sevfilter-change')); } catch (e) { /* kein DOM (Test) */ }
    // SLA-Only ueberschreibt Severity genau wie Offline-Only: nur Hosts, deren
    // Problem an einem Service haengt. Eine Kante bleibt, wenn BEIDE Enden
    // relevant sind — sonst haengt sie ins Leere.
    if (_slaOnly) {
        cy.nodes('[!isGroup]').forEach(function(n) {
            n.style('display', n.data('sla_relevant') ? 'element' : 'none');
        });
        cy.edges().forEach(function(e) {
            const show = e.source().data('sla_relevant') && e.target().data('sla_relevant');
            e.style('display', show ? 'element' : 'none');
        });
        return;
    }
    // Offline-Only ueberschreibt Severity: Sev-Pills sind dann irrelevant.
    if (_offlineOnly) {
        cy.nodes('[!isGroup]').forEach(function(n) {
            n.style('display', n.data('unavailable') ? 'element' : 'none');
        });
        cy.edges().forEach(function(e) {
            const show = e.source().data('unavailable') || e.target().data('unavailable');
            e.style('display', show ? 'element' : 'none');
        });
        return;
    }
    if (_sevFilter.size === 0) {
        cy.elements().style('display', 'element');
        return;
    }
    cy.nodes('[!isGroup]').forEach(function(n) {
        n.style('display', _sevFilter.has(filterSchluessel(n)) ? 'element' : 'none');
    });
    cy.edges().forEach(function(e) {
        const show = _sevFilter.has(filterSchluessel(e.source()))
                  && _sevFilter.has(filterSchluessel(e.target()));
        e.style('display', show ? 'element' : 'none');
    });
}

// Filter von aussen setzen (z.B. Klick auf eine KPI-Kachel): ersetzt die aktive
// Auswahl durch GENAU diese Stufen, zieht Pills + Offline-Zustand optisch nach,
// wendet an und persistiert. `levels`: Array<number> (darf SEV_GHOST enthalten);
// [] = Filter aus, alles sichtbar. Offline-Only wird dabei aufgehoben, weil es
// die Severity-Auswahl sonst ueberschreiben wuerde (siehe applyFilter).
export function setSevLevels(cy, levels) {
    _sevFilter.clear();
    (levels || []).forEach(function(n) { _sevFilter.add(n); });
    _offlineOnly = false;
    _slaOnly = false;   // Severity und SLA sind getrennte Achsen — eine schaltet die andere ab
    if (_syncUI) _syncUI();
    applyFilter(cy);
    saveSevFilter(_sevFilter);
}

// SLA-Only von aussen setzen (Klick auf die SLA-KPI-Pille). Eigene Achse:
// schaltet Severity-Auswahl und Offline-Only ab, damit applyFilter eindeutig
// bleibt. `on` true/false; derselbe Klick nochmal → aus (Toggle im Aufrufer).
export function setSlaOnly(cy, on) {
    _slaOnly = !!on;
    if (_slaOnly) {
        _sevFilter.clear();
        _offlineOnly = false;
    }
    if (_syncUI) _syncUI();
    applyFilter(cy);
    saveSevFilter(_sevFilter);
}

// Ist der SLA-Only-Filter gerade scharf? Fuer die KPI-Pille, um ihre
// Aktiv-Markierung und das Toggle zu entscheiden.
export function activeSlaOnly() {
    return _slaOnly;
}

// Die aktuell aktiven Stufen als Array — fuer den Aufrufer, um Toggle zu
// entscheiden (gleiche Auswahl nochmal geklickt → leeren) und die passende
// Kachel optisch zu markieren.
export function activeSevLevels() {
    return Array.from(_sevFilter);
}

// Ist IRGENDEIN Filter dieser Achse scharf (Severity-Stufe, Offline-Only oder
// SLA-Only)? Fuer den Aktiv-Punkt am "Severity"-Dropdown-Trigger, damit man im
// eingeklappten Zustand sieht, dass die Karte gefiltert ist.
export function anyFilterActive() {
    return _sevFilter.size > 0 || _offlineOnly || _slaOnly;
}

export function buildSevFilter(bar, cy) {
    if (document.getElementById('nt-sev-filter')) return;
    const wrap = document.createElement('div');
    wrap.id = 'nt-sev-filter';
    wrap.style.cssText = 'display:flex;align-items:center;gap:5px;margin-left:10px;'
        + 'padding-left:8px;border-left:1px solid var(--nt-line);flex-shrink:0';

    // Eine Pille je Zabbix-Severity 0..5 — Farben aus SEV_COL (severity.js),
    // damit die Pille dieselbe Farbe traegt wie der Ring am Knoten. Vorher
    // standen hier nur fuenf Pillen mit den Werten 0,2,3,4,5: Severity 1
    // (Information) hatte gar keine, und Severity 5 (Disaster) war faelschlich
    // als "High" beschriftet — es gab also keinen Weg, gezielt NUR Disaster
    // oder NUR High zu zeigen. Jetzt ist jede Stufe einzeln waehlbar; ein
    // Klick aus leerem Filter zeigt genau diese eine Stufe.
    [{ sev: 0, col: '#22c55e', lbl: t('sev.ok') },
     { sev: 1, col: '#06b6d4', lbl: t('sev.info') },
     { sev: 2, col: '#f59e0b', lbl: t('sev.warn') },
     { sev: 3, col: '#f97316', lbl: t('sev.avg') },
     { sev: 4, col: '#ef4444', lbl: t('sev.high') },
     { sev: 5, col: '#991b1b', lbl: t('sev.crit') }].forEach(function(sd) {
        const pill = document.createElement('button');
        pill.dataset.sev = sd.sev;
        pill.dataset.col = sd.col;   // fuer _syncUI(): Restyle ohne SEV_COL-Lookup
        pill.style.cssText = 'display:flex;align-items:center;gap:3px;padding:2px 7px;'
            + 'border-radius:12px;border:1.5px solid ' + sd.col
            + ';background:transparent;cursor:pointer;font-size:11px;color:' + sd.col
            + ';font-weight:600';
        // Punkt als Element, Text als textContent. Mit esc() in einen
        // HTML-String war es richtig, aber nur solange jemand daran denkt;
        // so kann die Beschriftung gar kein Markup mehr sein.
        const punkt = document.createElement('span');
        punkt.style.cssText = 'width:7px;height:7px;border-radius:50%;'
            + 'display:inline-block;background:' + sd.col;
        pill.appendChild(punkt);
        pill.appendChild(document.createTextNode(sd.lbl));

        // Wenn aus localStorage geladen schon aktiv → optisch markieren
        if (_sevFilter.has(sd.sev)) {
            pill.style.background = sd.col + '33';
            pill.style.boxShadow  = '0 0 0 2px ' + sd.col + '44';
        }

        pill.addEventListener('click', function() {
            const s = parseInt(this.dataset.sev);
            if (_sevFilter.has(s)) {
                _sevFilter.delete(s);
                this.style.background = 'transparent';
                this.style.boxShadow = 'none';
            } else {
                _sevFilter.add(s);
                this.style.background = sd.col + '33';
                this.style.boxShadow = '0 0 0 2px ' + sd.col + '44';
            }
            applyFilter(cy);
            saveSevFilter(_sevFilter);
        });
        wrap.appendChild(pill);
    });

    // "Nicht ueberwacht" — NUR wenn die Karte ueberhaupt Geister traegt.
    //
    // Ein Schalter, der nichts schalten kann, ist schlimmer als keiner: er
    // sieht aus wie ein kaputter. Der Geister-Umschalter steht gleich daneben
    // und ist die Stelle, an der man sie erst einschaltet. Die Toolbar wird
    // bei jedem Render neu gebaut, die Pille kommt also von selbst dazu.
    //
    // Gestrichelt und gedaempft wie die Statuspille im Detail-Panel und in
    // der Tabelle — dieselbe Aussage soll ueberall gleich aussehen.
    if (cy.nodes().some(function(n) { return n.data('_isGhost'); })) {
        const geistCol = '#94a3b8';
        const gPill = document.createElement('button');
        gPill.id = 'nt-sev-ghost';
        gPill.title = t('sev.ghost.tip');
        const gStil = function() {
            const a = _sevFilter.has(SEV_GHOST);
            gPill.style.cssText = 'display:flex;align-items:center;gap:3px;padding:2px 7px;'
                + 'border-radius:12px;border:1.5px dashed ' + geistCol
                + ';background:' + (a ? geistCol + '33' : 'transparent')
                + ';cursor:pointer;font-size:11px;color:' + geistCol + ';font-weight:600'
                + (a ? ';box-shadow:0 0 0 2px ' + geistCol + '44' : '');
        };
        gStil();
        gPill.appendChild(document.createTextNode('\u{1F47B} ' + t('sev.ghost')));
        gPill.addEventListener('click', function() {
            if (_sevFilter.has(SEV_GHOST)) {
                _sevFilter.delete(SEV_GHOST);
            } else {
                _sevFilter.add(SEV_GHOST);
            }
            gStil();
            applyFilter(cy);
            saveSevFilter(_sevFilter);
        });
        wrap.appendChild(gPill);
    }

    // Offline-Only Toggle \u2014 separate Pille rechts. Aktiver Zustand mit
    // rotem Akzent damit man sofort sieht "Filter ist scharf, andere Hosts
    // sind ausgeblendet" \u2014 das ist ein recht aggressiver Filter.
    const offBtn = document.createElement('button');
    offBtn.id = 'nt-offline-only';
    offBtn.title = t('sev.offline.tip');
    offBtn.innerHTML = '<span style="width:7px;height:7px;border-radius:50%;'
        + 'background:#9ca3af;display:inline-block;margin-right:3px"></span>' + esc(t('sev.offline'));
    const _setOffStyle = function() {
        const a = _offlineOnly;
        offBtn.style.cssText = 'display:flex;align-items:center;padding:2px 7px;'
            + 'border-radius:12px;border:1.5px solid '
            + (a ? '#e53742' : '#cbd5e1')
            + ';background:' + (a ? 'rgba(229,55,66,0.13)' : 'transparent')
            + ';cursor:pointer;font-size:11px;font-weight:600;'
            + 'color:' + (a ? '#e53742' : '#94a3b8');
    };
    _setOffStyle();
    offBtn.addEventListener('click', function() {
        _offlineOnly = !_offlineOnly;
        if (_offlineOnly) _slaOnly = false;   // getrennte Achsen, nur eine scharf
        _setOffStyle();
        // Wenn Offline-Only aktiviert wird, dimmen wir die Sev-Pills optisch
        // (sie haben aktuell keinen Effekt) \u2014 beim Deaktivieren wieder normal.
        wrap.querySelectorAll('button[data-sev]').forEach(function(b) {
            b.style.opacity = _offlineOnly ? '0.4' : '';
            b.style.pointerEvents = _offlineOnly ? 'none' : '';
        });
        if (_syncUI) _syncUI();
        applyFilter(cy);
    });
    wrap.appendChild(offBtn);

    // Pills/Ghost/Offline optisch auf _sevFilter + _offlineOnly ziehen. Wird
    // von setSevLevels() aufgerufen, wenn der Filter von aussen gesetzt wird
    // (KPI-Kachel-Klick) — sonst saehe man die Karte gefiltert, die Pills aber
    // unberuehrt. Die Sev-Pills restylen ueber ihr dataset.col; die Ghost-Pille
    // inline, weil ihr gStil()-Closure hier nicht im Scope ist.
    _syncUI = function() {
        // Severity ist stillgelegt, solange eine andere Achse (Offline ODER
        // SLA) scharf ist — dann sind die Sev-Pills gedimmt und klicktot.
        const otherAxis = _offlineOnly || _slaOnly;
        wrap.querySelectorAll('button[data-sev]').forEach(function(b) {
            const a = _sevFilter.has(parseInt(b.dataset.sev, 10));
            const c = b.dataset.col;
            b.style.background    = a ? c + '33' : 'transparent';
            b.style.boxShadow     = a ? '0 0 0 2px ' + c + '44' : 'none';
            b.style.opacity       = otherAxis ? '0.4' : '';
            b.style.pointerEvents = otherAxis ? 'none' : '';
        });
        const gp = document.getElementById('nt-sev-ghost');
        if (gp) {
            const a = _sevFilter.has(SEV_GHOST);
            gp.style.background = a ? '#94a3b833' : 'transparent';
            gp.style.boxShadow  = a ? '0 0 0 2px #94a3b844' : 'none';
        }
        _setOffStyle();
    };

    const clr = document.createElement('button');
    clr.textContent = '\u2715';
    clr.title = t('sev.reset.tip');
    clr.style.cssText = 'padding:2px 5px;border-radius:10px;border:0.5px solid var(--nt-line);'
        + 'background:transparent;cursor:pointer;font-size:11px;color:#94a3b8';
    clr.addEventListener('click', function() {
        _sevFilter.clear();
        _offlineOnly = false;
        _slaOnly = false;
        _setOffStyle();
        wrap.querySelectorAll('button[data-sev]').forEach(function(b) {
            b.style.background = 'transparent';
            b.style.boxShadow  = 'none';
            b.style.opacity = '';
            b.style.pointerEvents = '';
        });
        applyFilter(cy);
        saveSevFilter(_sevFilter);
    });
    wrap.appendChild(clr);

    bar.appendChild(wrap);

    // Initial-Apply: gespeicherter Filter muss auf das frisch gerenderte
    // Cytoscape angewendet werden, sonst sieht man die markierten Pillen
    // ohne entsprechenden Effekt auf der Karte.
    //
    // Recovery: ein aus einer FRUEHEREN Sitzung gespeicherter Filter kann auf
    // die jetzt gezeigten Knoten gar nicht mehr passen (andere Hostgruppe, das
    // Problem ist weg). Die Karte waere dann beim Start LEER — und das sieht aus
    // wie ein Defekt, nicht wie ein Filter. Passt kein einziger sichtbarer Knoten,
    // den gespeicherten Filter verwerfen und die volle Karte zeigen. Nur hier
    // beim Erst-Apply; ein bewusster Pillen-Klick, der alles ausblendet, bleibt
    // die Entscheidung des Nutzers. Hat die Karte ueberhaupt keine Knoten, bleibt
    // der Filter stehen (nichts zu heilen, er kann spaeter wieder passen).
    if (_sevFilter.size > 0) {
        // Recovery NUR beim ersten Aufbau MIT Knoten (Startup), dann nie wieder:
        // ein spaeterer bewusster Pillen-Klick, der alles ausblendet, bleibt die
        // Entscheidung des Nutzers. Die Pruefung erst, wenn ueberhaupt Knoten da
        // sind — sonst verpufft sie auf einem noch leeren Erst-Render.
        if (!_recoveryGeprueft) {
            const _keys = cy.nodes('[!isGroup]').map(filterSchluessel);
            if (_keys.length > 0) {
                _recoveryGeprueft = true;
                if (filterVerstecktAlles(_sevFilter, _keys)) {
                    _sevFilter.clear();
                    saveSevFilter(_sevFilter);
                    if (_syncUI) _syncUI();
                }
            }
        }
        applyFilter(cy);
    }
}

// Wuerde ein gespeicherter Filter beim Start ALLE sichtbaren Knoten ausblenden?
// Ja nur, wenn es ueberhaupt Knoten gibt und KEINER in den Filter passt — dann
// ist die Karte leer und sieht wie ein Defekt aus, nicht wie ein Filter, und der
// Aufrufer verwirft den gespeicherten Filter. Keine Knoten → false (nichts zu
// heilen, der Filter kann spaeter wieder passen). Rein + exportiert, damit
// ci:frontend die Regel ohne Browser prueft.
//
// @param {Set<number>} sevFilter  aktive Filterstufen (inkl. SEV_GHOST)
// @param {number[]} nodeKeys      filterSchluessel je sichtbarem Nicht-Gruppen-Knoten
export function filterVerstecktAlles(sevFilter, nodeKeys) {
    if (!sevFilter || sevFilter.size === 0 || !nodeKeys || nodeKeys.length === 0) {
        return false;
    }
    return !nodeKeys.some(function(k) { return sevFilter.has(k); });
}
