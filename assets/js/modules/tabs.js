// tabs.js — Basis-Toolbar (Tabs + Dark-Mode-Button + Snapshot) und Dark-Mode-Logic.
//
// Snapshot-Button merkt den aktuellen Daten-Stand in localStorage (siehe
// diff-mode.js). Views koennen dann zeigen was sich veraendert hat —
// nuetzlich z.B. nach einem Schichtwechsel.
//
// ensureBaseToolbar() ist idempotent: wird von jedem render-Pfad aufgerufen,
// baut den Tab-Wrap nur wenn er fehlt, und hält den aktiven
// Tab-Zustand synchron.
//
// DUNKELMODUS: kein eigener Umschalter, das Modul folgt Zabbix.
//
// Es gab hier einmal einen Knopf, der 'nt-dark' auf #nt-root schaltete. Er war
// NIE persistiert — weder localStorage noch Server —, nach jedem Neuladen war
// die Karte wieder hell. Deshalb ist er raus.
//
// Die Abfragen auf 'nt-dark' in den Render-Modulen sind damals absichtlich
// stehen geblieben, weil das Heraustrennen jeden Render-Pfad angefasst haette,
// ohne dass sich am Bild etwas aendert. Das hat sich ausgezahlt: die Klasse
// wird jetzt beim Start aus Zabbix' Theme abgeleitet (initDarkMode unten),
// und sechzehn Module hatten ihre dunklen
// Farbwerte bereits fertig liegen.
//
// Ein zweiter Schalter neben dem von Zabbix kommt nicht zurueck: das waeren
// zwei Quellen fuer dieselbe Frage.
//
// Cross-Module-Glue:
//   - getActiveTab(): liefert den aktiven Tab; wird vom Hauptmodul gesetzt
//   - setMgmtRerenderCallback(): registriert die renderManagement()-Funktion,
//     damit Dark-Mode-Wechsel im Mgmt-Tab funktioniert ohne dass tabs.js direkt
//     von renderManagement() abhängt (zirkuläre Importe vermeiden).

import { saveSnapshot, loadSnapshot, clearSnapshot, formatSnapshotAge } from './diff-mode.js';
import { t } from './i18n.js';
import { nticon } from './nt-icons.js';
import { seiteIstDunkel, resetAdaptiveTheme, paintAdaptive } from './utils.js';
import { anyFilterActive } from './sev-filter.js';
import { setServiceFocus, clearFocus, isServiceFocusActive, getServiceFocusIds } from './focus-mode.js';

// Zabbix links its theme as assets/styles/<theme>.css — dark-theme and
// hc-dark are the dark ones. No more knowledge of the Zabbix page is needed;
// if detection fails (different path, no link) the module stays light.
export function detectZabbixDark() {
    const links = document.querySelectorAll('link[rel="stylesheet"][href]');
    for (let i = 0; i < links.length; i++) {
        if (/\/(dark-theme|hc-dark)\.css(\?|$)/.test(links[i].getAttribute('href') || '')) return true;
    }
    return false;
}

// Before the first render: the module takes its light/dark mode from the
// Zabbix theme — nothing else. There is no toggle any more (f768077 removed
// it: it was never persisted, so a mode that has to be switched on after every
// load was no mode). Deriving it from Zabbix makes it deterministic instead:
// the map matches the frontend around it, and it survives reloads because
// the source of truth is the Zabbix user profile. The 'nt-dark' checks in the
// render modules become meaningful again through this one line.
export function initDarkMode() {
    const root = document.getElementById('nt-root');
    // ZWEI WEGE, und der gemessene gewinnt.
    //
    // detectZabbixDark() erkennt das Theme am DATEINAMEN des eingebundenen
    // Stylesheets. Das stimmt fuer die vier Themes, die Zabbix heute
    // ausliefert, und hat zwei Luecken: Zabbix 8.0 bringt mit ZBXNEXT-10657
    // ein weiteres dunkles Theme ("Dark blue theme"), das dort nicht steht —
    // und wer eigenes Theme-CSS ausliefert, nennt es "corporate" und faehrt
    // trotzdem schwarz. In beiden Faellen stuende die Karte hell in einem
    // dunklen Zabbix.
    //
    // seiteIstDunkel() fragt deshalb die Seite selbst: es misst die
    // tatsaechliche Hintergrundfarbe und rechnet die relative Helligkeit nach
    // WCAG aus. Das kennt keine Namen und irrt sich deshalb auch nicht an
    // ihnen. Nur wenn sich nichts messen laesst — durchsichtiger Hintergrund,
    // oder getComputedStyle wirft — bleibt der Dateiname als Rueckfall.
    if (root) {
        // Einmal je Voll-Render frisch messen, dann Klasse setzen und die
        // adaptiven Token (Zabbix' echte Dunkelfarben) auflegen. Floats nutzen
        // danach den Cache. Ohne Treffer bleibt die statische .nt-dark-Palette.
        resetAdaptiveTheme();
        root.classList.toggle('nt-dark', seiteIstDunkel(detectZabbixDark()));
        paintAdaptive(root);
    }
}

// State-Bridge: Hauptmodul setzt _getActiveTab beim init().
let _getActiveTab = function() { return 'tech'; };
let _onMgmtRerender = null;

// Die Tab-Liste. EINE Quelle fuer drei Verwendungen: die Knoepfe hier, die
// Pruefung des URL-Parameters in network-topology.js, und die Rechte.
//
// Vorher stand dieselbe Liste zweimal — hier mit Rechtepruefung, und in
// network-topology.js als flaches NT_TABS ohne. Damit oeffnete
// "?nt_tab=diag" einem Nutzer ohne Rechte eine Ansicht, fuer die es bei ihm
// keinen Knopf gibt; switchTab schrieb "diag" zusaetzlich in seinen
// localStorage, also landete er bei JEDEM weiteren Besuch wieder dort. Der
// Server verweigert die Daten, kaputt war nur die Bedienung — aber ohne
// Ausweg.
//
// 'needs' spiegelt, was das Backend prueft: compliance >= ZABBIX_ADMIN,
// diag === SUPER_ADMIN.
// overflow:true -> der Tab steht nicht als eigener Button in der Leiste, sondern
// im "More"-Dropdown rechts neben den Kern-Tabs. Kern (ohne Flag) sind die
// taeglichen Sichten: Technical (die Karte), Management, Table, Health. Der Rest
// (Standort-/Analyse-/Diagnose-Sichten) wandert ins Menue — 11 Tabs in einer
// Reihe waren zu wuchtig. Reihenfolge im DEFS bleibt die Reihenfolge im Dropdown.
const TAB_DEFS = [
    { id: 'nt-tab-tech',       key: 'tabs.tech',       tab: 'tech'   },
    { id: 'nt-tab-mgmt',       key: 'tabs.mgmt',       tab: 'mgmt'   },
    { id: 'nt-tab-tree',       key: 'tabs.table',      tab: 'tree'   },
    { id: 'nt-tab-health',     key: 'tabs.health',     tab: 'health' },
    { id: 'nt-tab-sites',      key: 'tabs.sites',      tab: 'sites',  overflow: true },
    { id: 'nt-tab-geo',        key: 'tabs.geo',        tab: 'geo',    overflow: true },
    { id: 'nt-tab-plan',       key: 'tabs.plan',       tab: 'plan',   overflow: true },
    { id: 'nt-tab-stats',      key: 'tabs.stats',      tab: 'stats',  overflow: true },
    { id: 'nt-tab-lldpq',      key: 'tabs.lldpq',      tab: 'lldpq',      overflow: true, dataOptional: true },
    // Compliance zeigt Security-Posture pro Host ("Agent ohne TLS",
    // SNMP-Versionen) — nur fuer Admins.
    { id: 'nt-tab-compliance', key: 'tabs.compliance', tab: 'compliance', overflow: true, dataOptional: true, needs: 'admin' },
    { id: 'nt-tab-diag',       key: 'tabs.diag',       tab: 'diag',       overflow: true, dataOptional: true, needs: 'superadmin' },
];

function mayUseTab(def) {
    const cfg = window.NT_CONFIG || {};
    if (def.needs === 'admin')      return !!cfg.can_edit;
    if (def.needs === 'superadmin') return !!cfg.is_super_admin;
    return true;
}

/** Tab-Kennungen, die der aktuelle Benutzer oeffnen darf. */
export function allowedTabs() {
    return TAB_DEFS.filter(mayUseTab).map(function(d) { return d.tab; });
}

export function setActiveTabGetter(fn) { _getActiveTab = fn; }
export function setMgmtRerenderCallback(fn) { _onMgmtRerender = fn; }


// Welcher Tab zuletzt in Sicht gescrollt wurde — ensureBaseToolbar laeuft aus
// vielen Pfaden (Render, Snapshot-Klick, …), der aktive Tab soll aber NUR bei
// echtem Wechsel in Sicht gerueckt werden, sonst ruckelt ein Scroll bei
// unbeteiligten Aktionen.
let _lastScrolledTab = null;

export function ensureBaseToolbar(wrap) {
    const bar = document.querySelector('.nt-topbar__actions');
    if (!bar) return;
    const activeTab = _getActiveTab();
    const tabChanged = activeTab !== _lastScrolledTab;

    // Tab-Wrap (einmal anlegen). Welche Tabs jemand sehen darf, entscheidet
    // TAB_DEFS oben — dieselbe Quelle, aus der allowedTabs() die URL-Pruefung
    // speist. Das Backend prueft ohnehin nochmal.
    const TABS = TAB_DEFS.filter(mayUseTab).map(function(d) {
        const o = { id: d.id, lbl: t(d.key), tab: d.tab };
        if (d.dataOptional) o.dataOptional = true;
        if (d.overflow) o.overflow = true;
        return o;
    });
    const isSuperAdmin = !!(window.NT_CONFIG && window.NT_CONFIG.is_super_admin);

    // Ein Tab-Button (Kern wie Overflow nutzen denselben Klick: no-data-Guard
    // ausser bei dataOptional, dann switchTab).
    // afterSwitch (optional) laeuft NUR nach einem echten Tab-Wechsel. Die
    // Overflow-Buttons geben _closeAllMenuPops mit, damit das More-Dropdown nicht
    // schon bei einem no-data-No-op schliesst: tat es das (frueher ein zweiter,
    // bedingungsloser Close-Listener), sah der Nutzer bei leerem Graphen das Menue
    // zugehen, ohne Wechsel und ohne Grund — der no-data-Guard blieb unsichtbar.
    function _mkTabBtn(item, afterSwitch) {
        const b = document.createElement('button');
        b.id = item.id; b.textContent = item.lbl;
        b.className = 'btn-alt btn-small';
        b.style.margin = '0';
        b.style.flexShrink = '0';
        b.addEventListener('click', function() {
            const d = window._ntLastData || {};
            if (!item.dataOptional && (!d.nodes || !d.nodes.length)) return;
            if (window.switchTab) window.switchTab(item.tab, wrap, d.nodes || [], d.edges || [], d.url || '');
            if (afterSwitch) afterSwitch();
        });
        return b;
    }

    if (!document.getElementById('nt-tab-zone')) {
        // Tab-Zone: Kern-Tabs (koennen bei Platzmangel horizontal scrollen) und
        // das "More"-Dropdown als GESCHWISTER. Der Dropdown-Pop darf NICHT in die
        // scrollende tab-wrap — overflow-x:auto erzwingt overflow-y:auto, das
        // clippt den nach unten aufklappenden Pop. Darum zwei Elemente nebeneinander.
        // margin-right:auto an der Zone pinnt Tabs+More links und schiebt die
        // Menues rechts (robust gegen justify-content:flex-end + flex-wrap).
        const tz = document.createElement('div');
        tz.id = 'nt-tab-zone';
        // flex-shrink:1 + min-width:0 MUESSEN hier stehen (wie frueher am
        // tab-wrap): sonst schrumpft die Zone nicht, die Bar bricht um und die
        // Tabs rutschen nach rechts. Die innere tab-wrap scrollt dann horizontal.
        tz.style.cssText = 'display:flex;align-items:center;margin-right:auto;'
                         + 'padding-right:8px;border-right:1px solid var(--nt-line,#e2e8f0);'
                         + 'min-width:0;flex-shrink:1';

        const tw = document.createElement('div');
        tw.id = 'nt-tab-wrap';
        tw.style.cssText = 'display:flex;flex-wrap:nowrap;gap:2px;'
                         + 'overflow-x:auto;overflow-y:hidden;min-width:0;flex-shrink:1;'
                         + 'scrollbar-width:thin';
        TABS.filter(function(x) { return !x.overflow; })
            .forEach(function(item) { tw.appendChild(_mkTabBtn(item)); });
        tz.appendChild(tw);

        // "More"-Dropdown fuer die Overflow-Tabs (Standort/Analyse/Diagnose).
        // Eigenes position:relative-Wrap + position:absolute-Pop mit
        // data-nt-menu-pop -> von der Menue-Maschinerie gestylt und per
        // Outside-Klick geschlossen (wie Layers/View).
        const overflow = TABS.filter(function(x) { return x.overflow; });
        if (overflow.length) {
            _ensureMenuStyle();
            _ensureMenuOutsideHandler();
            const mw = document.createElement('div');
            mw.id = 'nt-tab-more-wrap';
            mw.style.cssText = 'position:relative;flex-shrink:0;margin-left:2px';
            const mb = document.createElement('button');
            mb.id = 'nt-tab-more';
            mb.className = 'btn-alt btn-small';
            mb.style.margin = '0';
            mb.textContent = t('tabs.more') + ' ';
            mb.insertAdjacentHTML('beforeend', nticon('chevron-down', 14));
            mb.dataset.ntMenuTrigger = '1';
            mb.setAttribute('aria-haspopup', 'true');
            mb.setAttribute('aria-expanded', 'false');
            const mp = document.createElement('div');
            mp.id = 'nt-tab-more-pop';
            mp.dataset.ntMenuPop = '1';
            mp.style.cssText = 'display:none;position:absolute;top:100%;left:0;'
                + 'background:#fff;border:1px solid #cbd5e1;border-radius:6px;'
                + 'box-shadow:0 6px 20px rgba(0,0,0,0.14);padding:6px;min-width:150px;'
                + 'z-index:9000;margin-top:4px';
            overflow.forEach(function(item) {
                const b = _mkTabBtn(item, _closeAllMenuPops);   // nur nach echtem Wechsel schliessen
                b.style.removeProperty('flex-shrink');   // Menue-Zeile, CSS uebernimmt
                mp.appendChild(b);
            });
            mb.addEventListener('click', function(e) {
                e.stopPropagation();
                const wasOpen = mp.style.display !== 'none' && mp.style.display !== '';
                _closeAllMenuPops();
                if (!wasOpen) { mp.style.display = 'block'; mb.setAttribute('aria-expanded', 'true'); }
            });
            mw.appendChild(mb);
            mw.appendChild(mp);
            tz.appendChild(mw);
        }

        bar.insertBefore(tz, bar.firstChild);
    }
    // Falls Diag-Tab nachtraeglich noetig ist (NT_CONFIG kommt spaeter): ins
    // More-Dropdown ergaenzen (Diag ist ein Overflow-Tab).
    if (isSuperAdmin && !document.getElementById('nt-tab-diag')) {
        const mp = document.getElementById('nt-tab-more-pop');
        if (mp) {
            const b = _mkTabBtn({ id: 'nt-tab-diag', lbl: t('tabs.diag'), tab: 'diag', dataOptional: true }, _closeAllMenuPops);
            b.style.removeProperty('flex-shrink');
            mp.appendChild(b);
        }
    }

    // Aktiven Tab-State immer aktualisieren (auch wenn Tabs schon existieren).
    // Overflow-Zeilen brauchen !important (die Menue-CSS erzwingt sonst
    // transparent); der More-Trigger spiegelt, welche Sicht im Dropdown aktiv ist.
    let _activeOverflowLbl = null;
    TABS.forEach(function(item) {
        const b = document.getElementById(item.id);
        if (!b) return;
        const active = activeTab === item.tab;
        if (item.overflow) {
            if (active) {
                b.style.setProperty('background', '#3b82f6', 'important');
                b.style.setProperty('color', '#fff', 'important');
                _activeOverflowLbl = item.lbl;
            }
            else {
                b.style.removeProperty('background');
                b.style.removeProperty('color');
            }
            return;
        }
        b.style.background = active ? '#3b82f6' : '';
        b.style.color      = active ? '#fff'    : '';
        // Ist die Tab-Zone gescrollt, den aktiven Tab in Sicht holen — aber NUR
        // bei echtem Tab-Wechsel (sonst scrollt ein Snapshot-Klick o.Ae.
        // ungewollt). block:'nearest' vermeidet ein Scrollen der ganzen Seite.
        if (active && tabChanged && b.scrollIntoView) {
            try { b.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) {}
        }
    });
    const _moreBtn = document.getElementById('nt-tab-more');
    if (_moreBtn) {
        const on = _activeOverflowLbl !== null;
        _moreBtn.style.background = on ? '#3b82f6' : '';
        _moreBtn.style.color      = on ? '#fff'    : '';
        // Aktive Overflow-Sicht am Trigger zeigen ("More: Geo"), damit der Nutzer
        // sieht, dass sein aktueller Tab im Dropdown steckt. textContent loescht
        // das Chevron-SVG -> danach neu einsetzen (idempotent).
        _moreBtn.textContent = (on ? t('tabs.more') + ': ' + _activeOverflowLbl : t('tabs.more')) + ' ';
        _moreBtn.insertAdjacentHTML('beforeend', nticon('chevron-down', 14));
    }
    _lastScrolledTab = activeTab;

    // Snapshot/Diff-Buttons (einmal anlegen). Snapshot speichert den
    // aktuellen Stand in localStorage; sobald gesetzt zeigt die Tabelle (und
    // perspektivisch andere Views) was sich veraendert hat. Clear-Button
    // erscheint nur wenn ein Snapshot existiert.
    if (!document.getElementById('nt-btn-snap')) {
        const bSnap = document.createElement('button');
        bSnap.id = 'nt-btn-snap';
        bSnap.className = 'btn-alt btn-small';
        bSnap.style.marginLeft = '4px';
        bSnap.addEventListener('click', function() {
            const d = window._ntLastData || {};
            if (!d.nodes || !d.nodes.length) return;
            saveSnapshot(d.nodes);
            ensureBaseToolbar(wrap);     // Button-Label aktualisieren
            if (window.switchTab) window.switchTab(_getActiveTab(), wrap, d.nodes, d.edges || [], d.url || '');
        });
        bar.appendChild(bSnap);

        const bClear = document.createElement('button');
        bClear.id = 'nt-btn-snap-clear';
        bClear.className = 'btn-alt btn-small';
        bClear.style.marginLeft = '2px';
        bClear.textContent = t('toolbar.snapshot.clear');
        bClear.title = t('toolbar.snapshot.del');
        bClear.addEventListener('click', function() {
            clearSnapshot();
            ensureBaseToolbar(wrap);
            const d = window._ntLastData || {};
            if (window.switchTab && d.nodes) window.switchTab(_getActiveTab(), wrap, d.nodes, d.edges || [], d.url || '');
        });
        bar.appendChild(bClear);
    }
    // Label / Visibility der Snap-Buttons gemaess aktuellem Snapshot-State
    const snap = loadSnapshot();
    const bSnapEl  = document.getElementById('nt-btn-snap');
    const bClearEl = document.getElementById('nt-btn-snap-clear');
    if (bSnapEl) {
        bSnapEl.textContent = snap ? t('toolbar.snapshot.diff', { age: formatSnapshotAge(snap) }) : t('toolbar.snapshot');
        bSnapEl.title = snap ? t('toolbar.snapshot.new') : t('toolbar.snapshot.set');
    }
    if (bClearEl) bClearEl.style.display = snap ? '' : 'none';

    // Buttons in 3 Menu-Gruppen (Anzeige/Layout/Tools) sortieren — idempotent,
    // bewegt nur was noch nicht im richtigen Menu ist. Reduziert die Toolbar
    // von ~25 sichtbaren Buttons auf primary + 3 Dropdowns.
    regroupToolbar();
}

// Graph-spezifische Toolbar-Elemente die NUR im Tech-Tab Sinn ergeben.
// Mgmt/Tabelle/Geo brauchen weder Cytoscape-Zoom noch Layout-Switcher noch
// Cluster-Toggle, weil sie kein Cytoscape-Canvas haben.
//
// Universelle Elemente (Tabs, Dark, Fullscreen, Auto-Refresh, Historie,
// Export) bleiben sichtbar — die fetchen Daten bzw. greifen tab-uebergreifend.
//
// WICHTIG: wir steuern die Sichtbarkeit ueber eine Body-Klasse + CSS-Rule,
// NICHT ueber inline el.style.display. Inline-Override wuerde den
// urspruenglichen display-Wert (display:flex am sev-filter-wrap, inline-block
// am layout-wrap etc.) zerstoeren, wenn wir ihn auf '' zurueck setzen — das
// macht z.B. Pills vertikal weil der wrap dann zum Default block faellt.
// Mit CSS-Klasse bleiben die Originalstyles unangetastet.
const _GRAPH_ONLY_SELECTORS = [
    '#nt-btn-labels',     // Hide Labels
    '.nt-zoom-btns',      // +/-/100% Wrapper
    '#nt-btn-reset',      // Fit
    '#nt-layout-wrap',    // Layout-Dropdown
    '#nt-btn-groupview',  // Gruppieren
    '#nt-cluster-wrap',   // Cluster-Mode-Toggle
    '#nt-btn-lldp',       // LLDP an/aus
    '#nt-btn-weathermap', // Weathermap-Modus (Auslastungs-%)
    '#nt-btn-scales',     // color-scales editor (super admin)
    '#nt-btn-perf',       // Performance-Modus (vereinfachte Knoten)
    '#nt-btn-portlabels', // Port-Labels an Edge-Enden
    '#nt-btn-parlinks',   // parallel links: auto / fanned / bundled
    '#nt-btn-rootcause',  // Root-Cause-Analyse
    '#nt-btn-link',       // Link-Mode
    '#nt-btn-unlink',     // Links entfernen
    '#nt-preset-wrap',    // Presets + Save/Erase/Trash
    '#nt-sev-filter',     // Severity-Pills (Tabelle hat eigene)
    '#nt-search-input',   // Host-Suche (Tabelle hat eigene)
    '#nt-taphold-wrap',   // Touch-Long-Press-Picker
];

// Stellt sicher dass die CSS-Rule fuer das Hide-Verhalten existiert.
// Einmal pro Page-Load via Style-Element angehaengt — keine externe CSS noetig.
function _ensureGraphHideStyle() {
    if (document.getElementById('nt-graph-hide-style')) return;
    const st = document.createElement('style');
    st.id = 'nt-graph-hide-style';
    st.textContent = 'body.nt-graph-hidden ' + _GRAPH_ONLY_SELECTORS.join(',body.nt-graph-hidden ')
        + ' { display: none !important; }';
    document.head.appendChild(st);
}

// Blendet Graph-Toolbar-Elemente aus (false) oder ein (true).
// Wird von switchTab im Hauptmodul aufgerufen — je nach aktivem Tab.
export function setGraphToolbarVisible(visible) {
    _ensureGraphHideStyle();
    document.body.classList.toggle('nt-graph-hidden', !visible);
}

// ── Toolbar-Menus ──────────────────────────────────────────────────────────
// Reduziert die ueberladene Toolbar (~25 Buttons) auf 3 Dropdown-Gruppen
// (Anzeige / Layout / Tools) plus die wirklich oft genutzten Primary-Buttons.
//
// Strategie: alle Buttons werden weiter von ihren Modulen (toolbar.js,
// presets-ui.js, history-mode.js) gebaut wie bisher. Nach dem Bauen ruft
// ensureBaseToolbar regroupToolbar(), die per ID die Buttons in die Menu-
// Pops verschiebt. Idempotent — schon bewegte Buttons werden nicht erneut
// angefasst.

function _closeAllMenuPops() {
    document.querySelectorAll('[data-nt-menu-pop]').forEach(function(p) {
        p.style.display = 'none';
    });
    // aria-expanded der Trigger zentral synchron halten — Schliessen kommt aus
    // mehreren Pfaden (Outside-Klick, anderes Menue oeffnen, Item waehlen).
    document.querySelectorAll('[data-nt-menu-trigger]').forEach(function(tr) {
        tr.setAttribute('aria-expanded', 'false');
    });
}

// Outside-Click schliesst offene Menus (einmal pro Page-Load installieren).
function _ensureMenuOutsideHandler() {
    if (window._ntMenuHandlerDone) return;
    window._ntMenuHandlerDone = true;
    document.addEventListener('click', function(e) {
        const t = e.target;
        if (t && t.closest && t.closest('[data-nt-menu-pop],[data-nt-menu-trigger]')) return;
        _closeAllMenuPops();
    });
}

// CSS fuer Menu-Items im Pop — flach, einheitliche Hoehe, Hover-Highlight.
// Wird einmalig per Style-Tag eingehaengt damit wir die Original-btn-alt-
// Styles ueberschreiben koennen (mit !important wegen Inline-Style-Konflikten).
function _ensureMenuStyle() {
    if (document.getElementById('nt-menu-style')) return;
    const st = document.createElement('style');
    st.id = 'nt-menu-style';
    st.textContent = ''
        + '[data-nt-menu-pop] > button,'
        + '[data-nt-menu-pop] > div {'
        + '  display: block !important;'
        + '  width: 100% !important;'
        + '  text-align: left !important;'
        + '  margin: 0 0 1px 0 !important;'
        + '  padding: 6px 10px !important;'
        + '  border: 1px solid transparent !important;'
        + '  border-radius: 4px !important;'
        + '  background: transparent !important;'
        + '  color: #334155 !important;'
        + '  font-size: 12px !important;'
        + '  font-weight: 500 !important;'
        + '  cursor: pointer !important;'
        + '  box-shadow: none !important;'
        + '  white-space: nowrap !important;'
        + '  position: static !important;'
        + '}'
        + '[data-nt-menu-pop] > button:hover,'
        + '[data-nt-menu-pop] > div:hover {'
        + '  background: #f1f5f9 !important;'
        + '}'
        // Inner-Buttons (Layout-Wrap / Cluster-Wrap / Preset-Wrap haben einen
        // primary Button als Trigger + ein eigenes Sub-Menu). Den Trigger so
        // stylen dass er als Menu-Item wirkt.
        + '[data-nt-menu-pop] > div > button:first-child {'
        + '  display: block !important;'
        + '  width: 100% !important;'
        + '  text-align: left !important;'
        + '  margin: 0 !important;'
        + '  padding: 0 !important;'
        + '  border: none !important;'
        + '  background: transparent !important;'
        + '  color: inherit !important;'
        + '  box-shadow: none !important;'
        + '  font-size: 12px !important;'
        + '  font-weight: 500 !important;'
        + '}'
        // Inneres Submenu (z.B. Layout-Optionen) positioniert relativ zur
        // Pop-Wand statt absolute — damit es nicht weit ausserhalb schwebt.
        + '[data-nt-menu-pop] > div > div {'
        + '  position: static !important;'
        + '  background: #f8fafc !important;'
        + '  border: 1px solid #e2e8f0 !important;'
        + '  border-radius: 4px !important;'
        + '  margin-top: 4px !important;'
        + '  padding: 2px !important;'
        + '  box-shadow: none !important;'
        + '}'
        // Sub-Menu Items (Layout-Optionen)
        + '[data-nt-menu-pop] > div > div > button {'
        + '  display: block !important;'
        + '  width: 100% !important;'
        + '  text-align: left !important;'
        + '  margin: 0 !important;'
        + '  padding: 4px 8px !important;'
        + '  border: none !important;'
        + '  background: transparent !important;'
        + '  font-size: 11px !important;'
        + '  border-radius: 3px !important;'
        + '  cursor: pointer !important;'
        + '}'
        + '[data-nt-menu-pop] > div > div > button:hover {'
        + '  background: #e2e8f0 !important;'
        + '}'
        // Dark mode — tokens from network-topology.css so that menu, sub-menu
        // (layout/cluster options) and tooltip share one palette. The sub-menu
        // used to be forced light (#f8fafc) even in dark mode.
        + '#nt-root.nt-dark [data-nt-menu-pop] {'
        + '  background: var(--nt-surface) !important;'
        + '  border-color: var(--nt-line) !important;'
        + '}'
        + '#nt-root.nt-dark [data-nt-menu-pop] > button,'
        + '#nt-root.nt-dark [data-nt-menu-pop] > div {'
        + '  color: var(--nt-text-2) !important;'
        + '}'
        + '#nt-root.nt-dark [data-nt-menu-pop] > button:hover,'
        + '#nt-root.nt-dark [data-nt-menu-pop] > div:hover {'
        + '  background: var(--nt-surface-3) !important;'
        + '}'
        + '#nt-root.nt-dark [data-nt-menu-pop] > div > div {'
        + '  background: var(--nt-surface-2) !important;'
        + '  border-color: var(--nt-line) !important;'
        + '}'
        + '#nt-root.nt-dark [data-nt-menu-pop] > div > div > button {'
        + '  color: var(--nt-text-2) !important;'
        + '}'
        + '#nt-root.nt-dark [data-nt-menu-pop] > div > div > button:hover {'
        + '  background: var(--nt-surface-3) !important;'
        + '}'
        // Abschnitts-Ueberschrift: nicht klickbar, gedaempft, Trennlinie oben.
        // pointer-events:none haelt sie aus dem generischen :hover der Eintraege.
        + '[data-nt-menu-pop] > .nt-menu-section {'
        + '  cursor: default !important;'
        + '  pointer-events: none !important;'
        + '  color: #64748b !important;'
        + '  font-size: 10px !important;'
        + '  font-weight: 700 !important;'
        + '  letter-spacing: 0.04em !important;'
        + '  text-transform: uppercase !important;'
        + '  padding: 6px 10px 2px 10px !important;'
        + '  margin-top: 4px !important;'
        + '  border: none !important;'
        + '  border-top: 1px solid #e2e8f0 !important;'
        + '  border-radius: 0 !important;'
        + '  background: transparent !important;'
        + '}'
        + '[data-nt-menu-pop] > .nt-menu-section--first {'
        + '  border-top: none !important;'
        + '  margin-top: 0 !important;'
        + '}'
        + '#nt-root.nt-dark [data-nt-menu-pop] > .nt-menu-section {'
        + '  color: var(--nt-sub) !important;'
        + '  border-top-color: var(--nt-line) !important;'
        + '}';
    document.head.appendChild(st);
}

function _mkMenuShell(id, label) {
    let wrap = document.getElementById(id + '-wrap');
    if (wrap) return wrap;
    wrap = document.createElement('div');
    wrap.id = id + '-wrap';
    wrap.style.cssText = 'position:relative;display:inline-block;margin-left:4px';
    const btn = document.createElement('button');
    btn.id = id;
    btn.className = 'btn-alt btn-small';
    btn.style.margin = '0';
    // Label als Text + Tabler-Chevron als inline-SVG statt des Unicode-Pfeils ▾
    // (crisp, folgt der Textfarbe). nticon() liefert statisches SVG aus der
    // erzeugten Map — als no-unsanitized-Escape-Methode gewertet.
    btn.textContent = label + ' ';
    btn.insertAdjacentHTML('beforeend', nticon('chevron-down', 14));
    btn.dataset.ntMenuTrigger = '1';
    btn.setAttribute('aria-haspopup', 'true');
    btn.setAttribute('aria-expanded', 'false');
    wrap.appendChild(btn);
    const pop = document.createElement('div');
    pop.id = id + '-pop';
    pop.dataset.ntMenuPop = '1';
    pop.style.cssText = 'display:none;position:absolute;top:100%;right:0;'
        + 'background:#fff;border:1px solid #cbd5e1;border-radius:6px;'
        + 'box-shadow:0 6px 20px rgba(0,0,0,0.14);padding:6px;min-width:170px;'
        + 'z-index:9000;margin-top:4px';
    wrap.appendChild(pop);
    btn.addEventListener('click', function(e) {
        e.stopPropagation();
        const wasOpen = pop.style.display !== 'none' && pop.style.display !== '';
        _closeAllMenuPops();
        if (!wasOpen) { pop.style.display = 'block'; btn.setAttribute('aria-expanded', 'true'); }
    });
    return wrap;
}

// Verschiebt ein bestehendes Element in einen Menu-Pop. Idempotent.
// Inline-Styles werden geloescht — das Item-Styling kommt aus _ensureMenuStyle().
function _moveIntoMenu(srcId, menuId) {
    const el = document.getElementById(srcId);
    const pop = document.getElementById(menuId + '-pop');
    if (!el || !pop) return;
    if (el.parentNode === pop) return;
    // Inline-Margins/Display zurueck — CSS uebernimmt
    el.style.removeProperty('margin');
    el.style.removeProperty('margin-left');
    el.style.removeProperty('margin-right');
    el.style.removeProperty('margin-top');
    el.style.removeProperty('margin-bottom');
    el.style.removeProperty('display');
    el.style.removeProperty('position');
    pop.appendChild(el);
}

// Eine Abschnitts-Ueberschrift ins Menue haengen (nicht klickbar, gedaempft,
// mit Trennlinie ausser beim ersten). Idempotent: stabile id, beim Re-Render
// nicht verdoppeln. label ueber textContent (keine XSS-Flaeche).
function _menuSection(menuId, sectionId, label, first) {
    const pop = document.getElementById(menuId + '-pop');
    if (!pop) return;
    // Schon da (Re-Render): nur den Text auffrischen, NICHT neu anhaengen —
    // appendChild wuerde den Header ans Ende verschieben, waehrend die Buttons
    // (per _moveIntoMenu) an ihrer Stelle bleiben, und die Ueberschriften
    // rutschten beim zweiten regroupToolbar-Lauf aus ihren Gruppen.
    const existing = document.getElementById(sectionId);
    if (existing) { existing.textContent = label; return; }
    const h = document.createElement('div');
    h.id = sectionId;
    h.className = 'nt-menu-section' + (first ? ' nt-menu-section--first' : '');
    h.textContent = label;
    pop.appendChild(h);
}

// Die Kinder eines Menues in eine feste Soll-Reihenfolge bringen. Noetig, weil
// regroupToolbar laeuft, BEVOR alle Buttons existieren (manche, wie der
// VLAN-Wrap, entstehen asynchron): die reine Append-Reihenfolge ueber mehrere
// Laeufe ist deshalb nicht verlaesslich. appendChild verschiebt ein schon
// vorhandenes Kind — fehlt eines noch, wird es uebersprungen und beim naechsten
// Lauf einsortiert. So stehen die Abschnitts-Ueberschriften stabil bei ihrer
// Gruppe, egal in welcher Reihenfolge die Buttons auftauchen.
function _orderMenu(menuId, ids) {
    const pop = document.getElementById(menuId + '-pop');
    if (!pop) return;
    ids.forEach(function(id) {
        const el = document.getElementById(id);
        if (el && el.parentNode === pop) pop.appendChild(el);
    });
}

// Aktiv-Punkt am "Severity"-Trigger: sichtbar, sobald ein Severity-/Offline-/
// SLA-Filter scharf ist. Der Punkt ist ein fixes Kind des Trigger-Buttons;
// hier wird nur seine Sichtbarkeit umgeschaltet. Farbe fest (kein Theme-Token):
// der Trigger-Button selbst traegt bereits feste Farben wie die anderen Menues.
function _syncSevTrigger() {
    const dot = document.getElementById('nt-sev-active-dot');
    if (!dot) return;
    dot.style.display = anyFilterActive() ? 'inline-block' : 'none';
}

// Service-Picker: Label → Host-Ids aus window._ntLastData.nodes (dieselbe
// Quelle wie das Detailpanel — eine Wahrheit, kein Extra-API-Call). So kann man
// einen Dienst direkt aus der Toolbar fokussieren, ohne erst einen Mitglieds-
// Host suchen und anklicken zu muessen (die bisher einzige Einstiegsstelle).
function _serviceMembership() {
    const nodes = (window._ntLastData && window._ntLastData.nodes) || [];
    const map = {};   // key(lower) -> { label, ids:[] }
    nodes.forEach(function(n) {
        const svs = n.services || [];
        for (let i = 0; i < svs.length; i++) {
            const label = String(svs[i]);
            const key = label.toLowerCase();
            if (!map[key]) map[key] = { label: label, ids: [] };
            map[key].ids.push(String(n.id));
        }
    });
    return map;
}

// Die Dienst-Zeilen im Popup neu bauen. Dynamisch (Dienste wechseln je Karte),
// deshalb bei jedem regroupToolbar-Lauf frisch; der Pop traegt nichts anderes,
// also darf er ganz geleert werden. Kein Dienst in der Karte -> Menue versteckt.
function _populateServiceMenu() {
    const wrap = document.getElementById('nt-menu-service-wrap');
    const pop  = document.getElementById('nt-menu-service-pop');
    const btn  = document.getElementById('nt-menu-service');
    if (!wrap || !pop || !btn) return;

    const map = _serviceMembership();
    const keys = Object.keys(map).sort(function(a, b) {
        return map[a].label.localeCompare(map[b].label);
    });

    wrap.style.display = keys.length ? 'inline-block' : 'none';

    // Aktiv-Punkt am Trigger (einmalig einhaengen, wie beim Severity-Menue).
    if (!document.getElementById('nt-service-active-dot')) {
        const d = document.createElement('span');
        d.id = 'nt-service-active-dot';
        d.style.cssText = 'width:7px;height:7px;border-radius:50%;'
            + 'background:#f97316;display:none;margin-right:5px;flex-shrink:0';
        btn.style.display = 'inline-flex';
        btn.style.alignItems = 'center';
        btn.insertBefore(d, btn.firstChild);
    }
    const dot = document.getElementById('nt-service-active-dot');
    const active = isServiceFocusActive();
    if (dot) dot.style.display = active ? 'inline-block' : 'none';

    pop.textContent = '';
    if (!keys.length) return;

    const activeIds = getServiceFocusIds();
    const activeKey = activeIds ? activeIds.slice().sort().join(',') : null;

    // "Clear focus" nur wenn ein Dienst fokussiert ist — raeumt zur Gesamtkarte.
    if (active) {
        const clr = document.createElement('button');
        clr.textContent = t('focus.clear');
        clr.addEventListener('click', function(e) {
            e.stopPropagation();
            _closeAllMenuPops();
            clearFocus();
        });
        pop.appendChild(clr);
    }

    keys.forEach(function(k) {
        const svc = map[k];
        const isActive = activeKey !== null
            && svc.ids.slice().sort().join(',') === activeKey;
        const row = document.createElement('button');
        // Label + Mitgliederzahl; aktive Zeile mit Haken. Label via textContent
        // (nt:service-Wert kommt aus Zabbix -> keine XSS-Flaeche).
        row.textContent = (isActive ? '\u2713 ' : '') + svc.label + '  (' + svc.ids.length + ')';
        row.addEventListener('click', function(e) {
            e.stopPropagation();
            _closeAllMenuPops();
            setServiceFocus(svc.ids, svc.label);
        });
        pop.appendChild(row);
    });
}

// Einmaliger Listener: sev-filter.js feuert 'nt-sevfilter-change' bei JEDER
// Filteraenderung (auch via KPI-Kachel, die nicht im Dropdown sitzt), damit der
// Aktiv-Punkt auch dann nachzieht, wenn der Trigger gar nicht geklickt wurde.
let _sevChangeBound = false;
function _ensureSevChangeHandler() {
    if (_sevChangeBound) return;
    _sevChangeBound = true;
    document.addEventListener('nt-sevfilter-change', _syncSevTrigger);
}

function regroupToolbar() {
    _ensureMenuOutsideHandler();
    _ensureMenuStyle();
    const bar = document.querySelector('.nt-topbar__actions');
    if (!bar) return;

    // Menu-Shells anlegen (idempotent). Reihenfolge im DOM: Ebenen, Anzeige,
    // Layout, Werkzeuge.
    const mService = _mkMenuShell('nt-menu-service', t('toolbar.menu.service'));
    const mLayers = _mkMenuShell('nt-menu-layers', t('toolbar.menu.layers'));
    const mView   = _mkMenuShell('nt-menu-view',   t('toolbar.menu.view'));
    const mLayout = _mkMenuShell('nt-menu-layout', t('toolbar.menu.layout'));
    const mTools  = _mkMenuShell('nt-menu-tools',  t('toolbar.menu.tools'));
    // Reihenfolge der Menues erzwingen (appendChild verschiebt Vorhandene ans
    // Ende). Die Zonentrennung macht NICHT ein Element hier, sondern ein
    // margin-right:auto am Tab-Wrap (bei dessen Anlage gesetzt): der ist immer
    // sichtbar und pinnt die Tabs links, egal ob die Leiste umbricht oder — bei
    // vielen graph-only ausgeblendeten Items (Table/Mgmt/Geo) — freien Platz hat
    // und per justify-content:flex-end sonst alles nach rechts packen wuerde.
    // Die vier Menues (Ebenen/Anzeige/Layout/Werkzeuge) als EINE Gruppe, die
    // zusammen umbricht statt einzeln. Ohne das wandert bei voll belegter Leiste
    // (vor allem die ~550px breite Severity-Legende) nur das letzte Menue
    // (Werkzeuge) allein in eine zweite Zeile — das sah aus wie ein
    // Umbruch-Unfall, eine ganze Reihe fuer einen Button. inline-flex + nowrap
    // haelt die vier beisammen: entweder passen alle in Zeile 1, oder sie bilden
    // gemeinsam eine saubere Menue-Reihe. Die Popups sitzen weiter an ihren
    // -wrap-Shells (position:relative je Shell), das Gruppieren verschiebt sie
    // nicht; die Graph-Hide-Selektoren greifen per id, unabhaengig vom Elternteil.
    let mGroup = document.getElementById('nt-menu-group');
    if (!mGroup) {
        mGroup = document.createElement('div');
        mGroup.id = 'nt-menu-group';
        mGroup.style.cssText = 'display:inline-flex;align-items:center;flex-wrap:nowrap';
    }
    bar.appendChild(mGroup);
    // Service-Picker links in der Gruppe (ein Fokus-Einstieg, thematisch bei
    // Layers). Baut seine Zeilen dynamisch und blendet sich aus, wenn die Karte
    // keine nt:service-Dienste traegt.
    [mService, mLayers, mView, mLayout, mTools].forEach(function(m) { mGroup.appendChild(m); });
    _populateServiceMenu();

    // Karten-Overlays gebuendelt in "Ebenen" (Layers) statt lose auf der Bar —
    // sie sind alle "was wird ueber die Karte gelegt". _moveIntoMenu no-op't,
    // wenn ein (bedingter) Toggle noch nicht existiert.
    // Zwei Abschnitte statt einer flachen Liste von 12 Toggles: WELCHE Kanten
    // es gibt (Link-Quellen) getrennt von den ANALYSE-Overlays, die die Karte
    // umfaerben/hervorheben. Reihenfolge und Ueberschriften geben die Trennung.
    _menuSection('nt-menu-layers', 'nt-sec-layers-sources', t('toolbar.menu.sources'), true);
    _menuSection('nt-menu-layers', 'nt-sec-layers-analysis', t('toolbar.menu.analysis'), false);
    // nt-btn-vpn + nt-btn-guess sind Kanten-QUELLEN (zeichnen Tunnel bzw.
    // geratene Kabel) -> sources; nt-btn-conflicts + nt-btn-shadow sind
    // Hervorhebungs-/Daempfungs-Overlays -> analysis. Sie schwebten bis hier
    // lose auf der Bar, weil sie je Feature neu dazukamen und nie eingruppiert
    // wurden (dieselbe Lose-Chip-Drift wie bei fruheren Toggles).
    [ 'nt-btn-lldp', 'nt-btn-expected', 'nt-btn-bundle', 'nt-btn-fdb', 'nt-btn-ospf',
      'nt-btn-bgp', 'nt-btn-ip', 'nt-btn-vpn', 'nt-btn-guess',
      'nt-vlan-wrap', 'nt-btn-rings', 'nt-btn-spof', 'nt-btn-resil',
      'nt-btn-fc', 'nt-btn-pv', 'nt-btn-linkquality', 'nt-btn-conflicts', 'nt-btn-shadow'
    ].forEach(function(id) { _moveIntoMenu(id, 'nt-menu-layers'); });
    // Soll-Reihenfolge erzwingen (Ueberschrift vor ihrer Gruppe), unabhaengig
    // davon, wann welcher Button entstand.
    _orderMenu('nt-menu-layers', [
        'nt-sec-layers-sources', 'nt-btn-lldp', 'nt-btn-expected', 'nt-btn-bundle',
        'nt-btn-fdb', 'nt-btn-ospf', 'nt-btn-bgp', 'nt-btn-ip', 'nt-btn-vpn', 'nt-btn-guess',
        'nt-sec-layers-analysis', 'nt-vlan-wrap', 'nt-btn-rings', 'nt-btn-spof',
        'nt-btn-resil', 'nt-btn-fc', 'nt-btn-pv', 'nt-btn-linkquality',
        'nt-btn-conflicts', 'nt-btn-shadow',
    ]);
    // GHOSTS NICHT in Layers: der Ghost-Filter wirkt auch auf die TABELLE
    // (render-table liest loadGhostMode und blendet Geister-Zeilen ein/aus), und
    // Layers ist graph-only (unten versteckt auf Table/Mgmt/Geo). Im tab-
    // uebergreifenden View-Menue bleibt er ueberall erreichbar. (Die uebrigen
    // Overlays sind reine Karten-Sachen und duerfen graph-only sein.)
    _moveIntoMenu('nt-btn-ghosts',      'nt-menu-view');

    // Buttons in Menus einsortieren
    _moveIntoMenu('nt-btn-fullscreen', 'nt-menu-view');
    _moveIntoMenu('nt-btn-labels',     'nt-menu-view');   // Tech-only, im Mgmt/Tabelle leer
    _moveIntoMenu('nt-btn-reset',      'nt-menu-view');
    _moveIntoMenu('nt-btn-weathermap', 'nt-menu-view');
    _moveIntoMenu('nt-btn-scales',     'nt-menu-view');
    _moveIntoMenu('nt-btn-perf',       'nt-menu-view');
    _moveIntoMenu('nt-btn-portlabels', 'nt-menu-view');
    _moveIntoMenu('nt-btn-parlinks',   'nt-menu-view');
    _moveIntoMenu('nt-btn-statsbar',   'nt-menu-view');   // Stats-Band ein/aus
    _moveIntoMenu('nt-btn-unlinked',   'nt-menu-view');   // kantenlose Hosts ein/aus

    _moveIntoMenu('nt-layout-wrap',    'nt-menu-layout');
    _moveIntoMenu('nt-btn-groupview',  'nt-menu-layout');
    _moveIntoMenu('nt-cluster-wrap',   'nt-menu-layout');
    // Fold-Groups / Collapse-Leaves / Node-Size waren lose und wirken NUR auf die
    // Karte — ins (graph-only) Layout-Menue. Nebeneffekt: auf Table/Mgmt/Geo
    // verschwinden sie, wo sie ohnehin nichts taten.
    _moveIntoMenu('nt-btn-groupfold',  'nt-menu-layout');
    _moveIntoMenu('nt-btn-collapse',   'nt-menu-layout');
    _moveIntoMenu('nt-btn-nodesize',   'nt-menu-layout');

    _moveIntoMenu('nt-btn-snap',       'nt-menu-tools');
    _moveIntoMenu('nt-btn-snap-clear', 'nt-menu-tools');
    _moveIntoMenu('nt-btn-link',       'nt-menu-tools');
    _moveIntoMenu('nt-btn-unlink',     'nt-menu-tools');
    _moveIntoMenu('nt-btn-history',    'nt-menu-tools');
    _moveIntoMenu('nt-btn-rootcause',  'nt-menu-tools');
    _moveIntoMenu('nt-preset-wrap',    'nt-menu-tools');
    // Export + Auto-Refresh sind tab-uebergreifend -> Tools (nicht graph-only,
    // bleibt ueberall erreichbar). MAC-Suche, Zoom und Undo/Redo bleiben bewusst
    // lose als primaere Schnellzugriffe.
    _moveIntoMenu('nt-export-wrap',    'nt-menu-tools');
    _moveIntoMenu('nt-btn-auto',       'nt-menu-tools');

    // Severity-Filter in ein kompaktes "Severity"-Dropdown legen. Die Pillen-
    // Leiste (#nt-sev-filter) war ~550px breit und drueckte als groesster
    // Einzelposten die Menue-Gruppe in eine zweite Zeile. Als Dropdown (wie
    // Layers/View/…) ist der Trigger ~90px, die Leiste lebt im Popup und behaelt
    // ihre volle Granularitaet (sechs Stufen + Geister + Offline). Der Trigger
    // steht bei der Suche, weil es ein FILTER ist, kein Ansicht-Menue. Nur wenn
    // die Leiste existiert (sie wird nur im Technical-Tab gebaut).
    const sevStrip = document.getElementById('nt-sev-filter');
    if (sevStrip) {
        const sevShell = _mkMenuShell('nt-menu-sev', t('toolbar.menu.sev'));
        // Aktiv-Punkt einmalig in den Trigger haengen (vor Label + Chevron).
        const sevBtn = document.getElementById('nt-menu-sev');
        if (sevBtn && !document.getElementById('nt-sev-active-dot')) {
            const dot = document.createElement('span');
            dot.id = 'nt-sev-active-dot';
            dot.style.cssText = 'width:7px;height:7px;border-radius:50%;'
                + 'background:#f97316;display:none;margin-right:5px;flex-shrink:0';
            sevBtn.style.display = 'inline-flex';
            sevBtn.style.alignItems = 'center';
            sevBtn.insertBefore(dot, sevBtn.firstChild);
        }
        // Trigger an die alte Filter-Stelle setzen: direkt vor das Suchfeld.
        const search = document.getElementById('nt-search-input');
        if (search && search.parentNode === bar && sevShell.nextSibling !== search) {
            bar.insertBefore(sevShell, search);
        }
        // Leiste ins Popup ziehen + popup-tauglich stylen (Rahmen/Margin weg,
        // umbrechen). buildSevFilter baut die Leiste bei jedem Render neu mit
        // ihrem Inline-Stil, deshalb wird der Stil hier jedes Mal nachgezogen.
        const sevPop = document.getElementById('nt-menu-sev-pop');
        if (sevPop) {
            sevStrip.style.cssText = 'display:flex;align-items:center;gap:5px;'
                + 'flex-wrap:wrap;max-width:320px';
            if (sevStrip.parentNode !== sevPop) sevPop.appendChild(sevStrip);
        }
        _ensureSevChangeHandler();
        _syncSevTrigger();
    }

    // Layout-, Ebenen- UND Severity-Menu werden in Mgmt/Tabelle/Geo komplett
    // ausgeblendet (alle Inhalte sind Tech-Karten-spezifisch). Tools/Anzeige
    // bleiben sichtbar, weil sie auch tab-uebergreifende Items tragen (Dark,
    // Snapshot). Severity-Dropdown gehoert dazu: der Filter wirkt nur auf die
    // Karte, und die persistente Shell bliebe auf anderen Tabs sonst leer stehen.
    let _graphHideAdded = false;
    ['#nt-menu-layout-wrap', '#nt-menu-layers-wrap', '#nt-menu-sev-wrap',
     '#nt-menu-service-wrap'].forEach(function(sel) {
        if (document.querySelector(sel) && _GRAPH_ONLY_SELECTORS.indexOf(sel) < 0) {
            _GRAPH_ONLY_SELECTORS.push(sel);
            _graphHideAdded = true;
        }
    });
    if (_graphHideAdded) {
        // Style refreshen damit die neuen Selektoren greifen
        const oldStyle = document.getElementById('nt-graph-hide-style');
        if (oldStyle) oldStyle.remove();
        _ensureGraphHideStyle();
        // Body-Klasse re-toggle damit die neue Rule sofort wirkt
        if (document.body.classList.contains('nt-graph-hidden')) {
            document.body.classList.remove('nt-graph-hidden');
            document.body.classList.add('nt-graph-hidden');
        }
    }
}
