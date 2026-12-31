// toast.js — kleine Toast-Notifications statt blockierender alert()-Dialoge.
//
// Nicht-modal: stack-bottom-right, auto-dismiss nach Timeout, Klick = sofort weg.
// Vier Typen mit eigenen Farben: info / success / warn / error.
//
// API: toast(message, type='info', durationMs=3500)

const TOAST_COLORS = {
    info:    { bg: '#0891b2', fg: '#ffffff' },   // cyan
    success: { bg: '#16a34a', fg: '#ffffff' },   // grün
    warn:    { bg: '#d97706', fg: '#ffffff' },   // orange
    error:   { bg: '#dc2626', fg: '#ffffff' },   // rot
};

let _stack = null;

// Der Toast-Stack und die Minimap teilten sich die Ecke unten rechts (beide
// ~20/16px vom Rand) — ein Toast ueberdeckte die Minimap. Steht eine Minimap
// (180x120 @ bottom:16) im DOM, hebt der Stack sich darueber (16+120+8). Sonst
// (Tabelle/Mgmt oder kleine Graphen ohne Minimap) bleibt er unten. Per DOM-
// Abfrage statt Import, damit toast.js abhaengigkeitsfrei bleibt; bei jedem
// Toast neu bewertet, weil die Minimap nur im Technical-Tab existiert.
function _positionStack() {
    if (!_stack) return;
    _stack.style.bottom = document.getElementById('nt-minimap') ? '144px' : '20px';
}

// Von aussen aufrufbar (minimap.js), wenn die Minimap angelegt wird: ein Toast
// kann VOR der Minimap gefeuert haben (z.B. der Ghost-Filter-Hinweis bei Render),
// dann stand der Stack noch unten und ueberdeckt die spaeter erscheinende Minimap.
export function repositionToasts() { _positionStack(); }

function _ensureStack() {
    if (_stack && document.body.contains(_stack)) { _positionStack(); return _stack; }
    _stack = document.createElement('div');
    _stack.id = 'nt-toast-stack';
    _stack.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:10000;'
        + 'display:flex;flex-direction:column;gap:8px;pointer-events:none;'
        + 'max-width:380px';
    document.body.appendChild(_stack);
    _positionStack();
    return _stack;
}

// Backend-Truncation sichtbar machen: mehrere Endpunkte kappen zu lange
// Eingabelisten (MAX_GROUPS/MAX_HOSTS) und melden das jetzt via
// truncated/requested_count/processed_count. Ohne Hinweis haelt der User ein
// unvollstaendiges Ergebnis fuer vollstaendig.
//
// Warnt pro Signatur nur EINMAL — der Auto-Refresh (30s) wuerde sonst
// endlos denselben Toast nachlegen. Die Nachricht kommt fertig uebersetzt
// rein, weil dieses Modul bewusst kein i18n zieht.
const _truncSeen = new Set();

export function toastTruncatedOnce(signature, message) {
    if (_truncSeen.has(signature)) return;
    _truncSeen.add(signature);
    toast(message, 'warn', 8000);
}

export function toast(message, type, durationMs) {
    const t = TOAST_COLORS[type] || TOAST_COLORS.info;
    const ms = (typeof durationMs === 'number') ? durationMs : 3500;
    const stack = _ensureStack();

    const el = document.createElement('div');
    el.style.cssText = 'pointer-events:auto;background:' + t.bg + ';color:' + t.fg + ';'
        + 'padding:10px 14px;border-radius:6px;font-size:13px;font-weight:500;'
        + 'box-shadow:0 4px 16px rgba(0,0,0,0.25);cursor:pointer;'
        + 'opacity:0;transform:translateX(20px);transition:opacity 0.18s,transform 0.18s;'
        + 'max-width:100%;word-wrap:break-word';
    el.textContent = String(message);

    // Klick zum Schliessen
    let timer = null;
    const remove = function() {
        if (timer) { clearTimeout(timer); timer = null; }
        el.style.opacity = '0';
        el.style.transform = 'translateX(20px)';
        setTimeout(function() { if (el.parentNode) el.parentNode.removeChild(el); }, 200);
    };
    el.addEventListener('click', remove);

    stack.appendChild(el);
    // Einblendung im naechsten Frame anstossen (CSS-Transition greift)
    requestAnimationFrame(function() {
        el.style.opacity = '1';
        el.style.transform = 'translateX(0)';
    });
    timer = setTimeout(remove, ms);
}
