// deeplink-core.js — reine URL-Kodierung fuer den teilbaren Diagnose-Link.
//
// Kein DOM, keine Imports: nur das Schema (Fokus + Zeit + Layer) als zwei
// reine Funktionen, damit ci:frontend Encode/Decode ohne Browser pruefen kann.
// Die DOM-Seite (Zustand lesen, Buttons klicken, setFocus/restoreHistoryTs)
// liegt in deeplink.js — gleiche Trennung wie topology/ (rein) gegen actions/
// (Glue) im Backend.
//
// Der Link traegt nur IDs und Filter — niemals Namen oder Messwerte. Das
// Backend schneidet beim Empfaenger ohnehin auf dessen Rechte (groupids/
// hostid gegen die API), ein Link kann also niemanden mehr sehen lassen, als
// er darf. Deshalb ist er gefahrlos weiterzugeben — genau der Reviewer-Fall
// „hier war der Uplink vor dem Umbau, schau dir Port 24 an".

// Welche Layer-Toggles der Link kennt: kurzer Schluessel -> Button-Id.
// Genau die Overlay-Toggles mit dem einheitlichen opacity-An/Aus-Signal in
// toolbar.js. lldp bleibt bewusst draussen: Default-an und selten das, was man
// teilen will; der Empfaenger kann es ohnehin selbst umlegen.
export const LAYER_BTN = {
    wm:       'nt-btn-weathermap',
    lq:       'nt-btn-linkquality',
    rings:    'nt-btn-rings',
    spof:     'nt-btn-spof',
    resil:    'nt-btn-resil',
    fc:       'nt-btn-fc',
    pv:       'nt-btn-pv',
    expected: 'nt-btn-expected',
    fdb:      'nt-btn-fdb',
    ospf:     'nt-btn-ospf',
    bgp:      'nt-btn-bgp',
    ip:       'nt-btn-ip',
    vpn:      'nt-btn-vpn',
    ports:    'nt-btn-portlabels',
    bundle:   'nt-btn-parlinks',
};

// Eigene Parameter-Namen. nt_tab wird NICHT hier gesetzt — das macht die
// DOM-Seite, weil es ein vorhandener, modulweiter Parameter ist.
const PARAM = { focus: 'nt_focus', hops: 'nt_hops', t: 'nt_t', layers: 'nt_layers', svc: 'nt_svc' };

// Baut die Query-Zeichenkette: nimmt die vorhandene search (groupids, nt_tab,
// hostid/hops der Server-Hop-Ansicht) als Grundlage, entfernt die eigenen
// Diagnose-Parameter und setzt sie neu. So bleibt der Gruppen-/Tab-Kontext
// erhalten, und ein Link aus einem bereits geteilten Link bleibt sauber.
export function encodeDeeplink(state, baseSearch) {
    const p = new URLSearchParams(baseSearch || '');
    Object.keys(PARAM).forEach(function(k) { p.delete(PARAM[k]); });

    if (state && state.focusId) {
        p.set(PARAM.focus, String(state.focusId));
        const h = state.hops | 0;
        if (h > 0) p.set(PARAM.hops, String(h));
    } else if (state && state.serviceIds && state.serviceIds.length) {
        // Service-Fokus: die HOST-MENGE, nie der Service-NAME. Nur numerische
        // IDs, gekappt (ein Service hat eine Handvoll Hosts) — der Empfaenger
        // stellt das Banner-Label aus seiner aktuellen Mitgliedschaft wieder her
        // (deeplink.js). Schliesst Einzelhost-Fokus aus (die zwei sind exklusiv).
        //
        // Kappungs-Verhalten (>64 Host-IDs, sehr ungewoehnlich): der Link traegt
        // nur die ersten 64. Der Empfaenger fokussiert dann eine ECHTE Teilmenge,
        // und serviceLabelForIds (exakter Mengen-Match) findet keinen Service mehr
        // -> das Banner zeigt das generische Label statt des Namens. Das ist
        // bewusst ehrlich: ein nur teilweise erfasster Service soll nicht mit
        // vollem Namen auftreten. Groessere Services -> Cap hier anheben.
        const ids = state.serviceIds
            .map(function(s) { return String(s); })
            .filter(function(s) { return /^[0-9]+$/.test(s); })
            .slice(0, 64);
        if (ids.length) p.set(PARAM.svc, ids.join(','));
    }
    if (state && (state.ts | 0) > 0) p.set(PARAM.t, String(state.ts | 0));
    if (state && state.layers && state.layers.length) {
        // nur bekannte Schluessel, stabil sortiert -> deterministischer Link
        const keys = state.layers
            .filter(function(k) { return LAYER_BTN[k]; })
            .slice().sort();
        if (keys.length) p.set(PARAM.layers, keys.join(','));
    }
    return p.toString();
}

// Liest die eigenen Parameter zurueck. Unbekannte Layer-Schluessel werden
// verworfen (ein alter Link gegen eine andere Version bricht nicht; er stellt
// nur her, was beide Seiten kennen).
export function decodeDeeplink(search) {
    const p = new URLSearchParams(search || '');
    const focusId = p.get(PARAM.focus) || null;
    let hops = parseInt(p.get(PARAM.hops) || '0', 10);
    if (!(hops > 0)) hops = 0;
    let ts = parseInt(p.get(PARAM.t) || '0', 10);
    if (!(ts > 0)) ts = 0;
    const layers = (p.get(PARAM.layers) || '')
        .split(',')
        .map(function(s) { return s.trim(); })
        .filter(function(k) { return k && LAYER_BTN[k]; });
    const serviceIds = (p.get(PARAM.svc) || '')
        .split(',')
        .map(function(s) { return s.trim(); })
        .filter(function(s) { return /^[0-9]+$/.test(s); });
    return { focusId: focusId, hops: hops, ts: ts, layers: layers, serviceIds: serviceIds };
}
