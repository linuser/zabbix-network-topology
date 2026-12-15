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
const TAB_DEFS = [
    { id: 'nt-tab-tech',       key: 'tabs.tech',       tab: 'tech'   },
    { id: 'nt-tab-mgmt',       key: 'tabs.mgmt',       tab: 'mgmt'   },
    { id: 'nt-tab-sites',      key: 'tabs.sites',      tab: 'sites'  },
    { id: 'nt-tab-tree',       key: 'tabs.table',      tab: 'tree'   },
    { id: 'nt-tab-geo',        key: 'tabs.geo',        tab: 'geo'    },
    { id: 'nt-tab-plan',       key: 'tabs.plan',       tab: 'plan'   },
    { id: 'nt-tab-health',     key: 'tabs.health',     tab: 'health' },
    { id: 'nt-tab-stats',      key: 'tabs.stats',      tab: 'stats'  },
    { id: 'nt-tab-lldpq',      key: 'tabs.lldpq',      tab: 'lldpq',      dataOptional: true },
    // Compliance zeigt Security-Posture pro Host ("Agent ohne TLS",
    // SNMP-Versionen) — nur fuer Admins.
    { id: 'nt-tab-compliance', key: 'tabs.compliance', tab: 'compliance', dataOptional: true, needs: 'admin' },
    { id: 'nt-tab-diag',       key: 'tabs.diag',       tab: 'diag',       dataOptional: true, needs: 'superadmin' },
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
        return o;
    });
    const isSuperAdmin = !!(window.NT_CONFIG && window.NT_CONFIG.is_super_admin);

    if (!document.getElementById('nt-tab-wrap')) {
        const tw = document.createElement('div');
        tw.id = 'nt-tab-wrap';
        // Zehn+ Tabs: die Leiste darf NICHT umbrechen (sonst rutscht die halbe
        // Toolbar in eine zweite Zeile). Stattdessen scrollt die Tab-Zone bei
        // Platzmangel horizontal (flex-shrink:1 + min-width:0 + overflow-x), die
        // Menues rechts bleiben erreichbar. Der aktive Tab wird unten in Sicht
        // gescrollt.
        // margin-right:auto pinnt die Tab-Zone links und schiebt alles danach
        // (Direktaktionen + Menues) nach rechts — robust gegen justify-content:
        // flex-end + flex-wrap, sodass die Tabs auf KEINEM Tab nach rechts springen.
        tw.style.cssText = 'display:flex;flex-wrap:nowrap;gap:2px;margin-right:auto;'
                         + 'padding-right:8px;border-right:1px solid var(--nt-line,#e2e8f0);'
                         + 'overflow-x:auto;overflow-y:hidden;min-width:0;flex-shrink:1;'
                         + 'scrollbar-width:thin';
        TABS.forEach(function(item) {
            const b = document.createElement('button');
            b.id = item.id; b.textContent = item.lbl;
            b.className = 'btn-alt btn-small';
            b.style.margin = '0';
            b.style.flexShrink = '0';   // Tab-Buttons behalten ihre Breite, Zone scrollt
            b.addEventListener('click', function() {
                const d = window._ntLastData || {};
                // Diag-Tab braucht keine Hosts-Daten (rein Stats)
                if (!item.dataOptional && (!d.nodes || !d.nodes.length)) return;
                if (window.switchTab) window.switchTab(item.tab, wrap, d.nodes || [], d.edges || [], d.url || '');
            });
            tw.appendChild(b);
        });
        bar.insertBefore(tw, bar.firstChild);
    }
    // Falls Diag-Tab nachtraeglich noetig ist (z.B. NT_CONFIG kommt spaeter): ergaenzen
    if (isSuperAdmin && !document.getElementById('nt-tab-diag')) {
        const tw = document.getElementById('nt-tab-wrap');
        const b = document.createElement('button');
        b.id = 'nt-tab-diag'; b.textContent = t('tabs.diag');
        b.className = 'btn-alt btn-small';
        b.style.margin = '0';
        b.style.flexShrink = '0';
        b.addEventListener('click', function() {
            const d = window._ntLastData || {};
            if (window.switchTab) window.switchTab('diag', wrap, d.nodes || [], d.edges || [], d.url || '');
        });
        if (tw) tw.appendChild(b);
    }

    // Aktiven Tab-State immer aktualisieren (auch wenn Tabs schon existieren)
    TABS.forEach(function(item) {
        const b = document.getElementById(item.id);
        if (b) {
            const active = activeTab === item.tab;
            b.style.background = active ? '#3b82f6' : '';
            b.style.color      = active ? '#fff'    : '';
            // Ist die Tab-Zone gescrollt, den aktiven Tab in Sicht holen — aber
            // NUR bei echtem Tab-Wechsel (sonst scrollt ein Snapshot-Klick o.Ae.
            // ungewollt). block:'nearest' vermeidet ein Scrollen der ganzen Seite.
            if (active && tabChanged && b.scrollIntoView) {
                try { b.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) {}
            }
        }
    });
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
        if (!wasOpen) pop.style.display = 'block';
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

function regroupToolbar() {
    _ensureMenuOutsideHandler();
    _ensureMenuStyle();
    const bar = document.querySelector('.nt-topbar__actions');
    if (!bar) return;

    // Menu-Shells anlegen (idempotent). Reihenfolge im DOM: Ebenen, Anzeige,
    // Layout, Werkzeuge.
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
    [mLayers, mView, mLayout, mTools].forEach(function(m) { bar.appendChild(m); });

    // Karten-Overlays gebuendelt in "Ebenen" (Layers) statt lose auf der Bar —
    // sie sind alle "was wird ueber die Karte gelegt". _moveIntoMenu no-op't,
    // wenn ein (bedingter) Toggle noch nicht existiert.
    // Zwei Abschnitte statt einer flachen Liste von 12 Toggles: WELCHE Kanten
    // es gibt (Link-Quellen) getrennt von den ANALYSE-Overlays, die die Karte
    // umfaerben/hervorheben. Reihenfolge und Ueberschriften geben die Trennung.
    _menuSection('nt-menu-layers', 'nt-sec-layers-sources', t('toolbar.menu.sources'), true);
    _menuSection('nt-menu-layers', 'nt-sec-layers-analysis', t('toolbar.menu.analysis'), false);
    [ 'nt-btn-lldp', 'nt-btn-expected', 'nt-btn-bundle', 'nt-btn-fdb', 'nt-btn-ospf',
      'nt-btn-bgp', 'nt-btn-ip', 'nt-vlan-wrap', 'nt-btn-rings', 'nt-btn-spof', 'nt-btn-resil',
      'nt-btn-fc', 'nt-btn-pv', 'nt-btn-linkquality'
    ].forEach(function(id) { _moveIntoMenu(id, 'nt-menu-layers'); });
    // Soll-Reihenfolge erzwingen (Ueberschrift vor ihrer Gruppe), unabhaengig
    // davon, wann welcher Button entstand.
    _orderMenu('nt-menu-layers', [
        'nt-sec-layers-sources', 'nt-btn-lldp', 'nt-btn-expected', 'nt-btn-bundle',
        'nt-btn-fdb', 'nt-btn-ospf', 'nt-btn-bgp', 'nt-btn-ip',
        'nt-sec-layers-analysis', 'nt-vlan-wrap', 'nt-btn-rings', 'nt-btn-spof',
        'nt-btn-resil', 'nt-btn-fc', 'nt-btn-pv', 'nt-btn-linkquality',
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

    // Layout- UND Ebenen-Menu werden in Mgmt/Tabelle/Geo komplett ausgeblendet
    // (alle Inhalte sind Tech-Karten-spezifisch). Tools/Anzeige bleiben sichtbar,
    // weil sie auch tab-uebergreifende Items tragen (Dark, Snapshot).
    let _graphHideAdded = false;
    ['#nt-menu-layout-wrap', '#nt-menu-layers-wrap'].forEach(function(sel) {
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
