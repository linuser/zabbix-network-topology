// setup-wizard.js — one-click arming of opt-in features (admin).
//
// Jedes Opt-in-Feature (FDB, VLAN, PoE, Optik, OSPF/BGP, STP, Stack, LLDP …)
// wird sonst von Hand scharfgeschaltet: das passende „NT … by SNMP"-Template
// an jeden Switch linken. Dieser Dialog nimmt das ab — er zeigt fuer die in der
// Karte sichtbaren, ueberwachten Hosts je Feature „X von Y scharf" und linkt
// das Template per Klick an alle, die es noch nicht tragen.
//
// Bewusst NUR die selbstgenuegsamen SNMP-Geraetetemplates (Link genuegt, die
// Discovery laeuft). Sender-abhaengige Alarm-Features (Presence, blinder Fleck)
// sind nicht dabei — sie brauchen zusaetzlich den Host-seitigen Cron, den eine
// Frontend-Action nicht einrichtet; der Katalog serverseitig (FeatureCatalog)
// laesst sie deshalb weg, und die Fussnote sagt es.
//
// Es werden KEINE Host-/Templatenamen in den Dialog gezeichnet, nur Zahlen —
// die Feature-Beschriftungen sind eigene Uebersetzungen. Server-Fehlertexte
// gehen ausschliesslich durch toast() (textContent). Damit gibt es hier keinen
// Pfad, auf dem aus Zabbix/Netz stammender Text ungeprueft ins DOM kaeme.

import { t } from './i18n.js';
import { toast } from './toast.js';
import { el } from './utils.js';
import { fetchJson } from './http.js';

// Echte, ueberwachte Hosts aus der Karte: Knoten, deren id eine Host-ID ist
// (reine Ziffern) und die weder Geist noch Internet-Wolke sind. Nur die lassen
// sich ueberhaupt mit einem Template versehen.
function collectHostids(cy) {
    const ids = [];
    if (!cy || !cy.nodes) return ids;
    cy.nodes().forEach(function(n) {
        const d = n.data();
        if (!d || d._isGhost || d.type === 'internet' || d.type === 'ghost') return;
        const id = String(d.id || '');
        if (/^[0-9]+$/.test(id)) ids.push(id);
    });
    return ids;
}

function post(fields) {
    const cfg  = window.NT_CONFIG || {};
    const body = new URLSearchParams();
    Object.keys(fields).forEach(function(k) { body.set(k, fields[k]); });
    body.set('nt_csrf', cfg.setup_csrf || '');
    return fetchJson(cfg.setup_url || 'zabbix.php?action=network.topology.setup', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'X-Requested-With': 'XMLHttpRequest',
                   'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
    })
    .then(function(d) {
        if (!d || d.error) throw new Error((d && d.error) || 'unknown');
        return d;
    });
}

export function openSetupWizard(cy, wrap, dark) {
    if (!wrap) return;
    const old = document.getElementById('nt-setup-overlay');
    if (old) {                                      // second click closes
        // ueber den gespeicherten Schliesser, damit der dokumentweite
        // Escape-Listener der alten Instanz mit abgehaengt wird — ein nacktes
        // remove() liesse ihn auf dem entfernten Overlay haengen (Review-Nit).
        if (typeof old._ntClose === 'function') old._ntClose(); else old.remove();
        return;
    }

    const hostids = collectHostids(cy);
    if (!hostids.length) {
        toast(t('setup.none'), 'info', 4000);
        return;
    }

    const bg  = dark ? '#161b22' : '#ffffff';
    const bdr = dark ? '#30363d' : '#dfe4e7';
    const txt = dark ? '#e6edf3' : '#1f2c33';
    const sub = dark ? '#8b949e' : '#64748b';

    function mkBtn(label, fn, primary) {
        const b = el('button', 'padding:3px 9px;border-radius:4px;cursor:pointer;font-size:11.5px;'
            + 'border:1px solid ' + (primary ? '#0275b8' : bdr) + ';'
            + 'background:' + (primary ? '#0275b8' : 'transparent') + ';'
            + 'color:' + (primary ? '#fff' : txt), label);
        b.type = 'button';
        b.addEventListener('click', fn);
        return b;
    }

    const overlay = el('div', 'position:absolute;inset:0;z-index:500;display:flex;'
        + 'align-items:flex-start;justify-content:flex-end;padding:10px;box-sizing:border-box;'
        + 'background:' + (dark ? 'rgba(0,0,0,0.45)' : 'rgba(15,23,42,0.28)'));
    overlay.id = 'nt-setup-overlay';

    const panel = el('div', 'position:relative;display:flex;flex-direction:column;width:380px;'
        + 'max-width:100%;max-height:100%;box-sizing:border-box;'
        + 'background:' + bg + ';color:' + txt + ';border:1px solid ' + bdr + ';border-radius:8px;'
        + 'box-shadow:0 6px 24px rgba(0,0,0,0.25);font-family:sans-serif;font-size:12px');
    panel.id = 'nt-setup-panel';

    const head = el('div', 'padding:10px 12px 0;flex:0 0 auto');
    head.appendChild(el('div', 'font-weight:700;font-size:13px;margin-bottom:2px', t('setup.title')));
    head.appendChild(el('div', 'color:' + sub + ';font-size:10.5px;margin-bottom:8px;line-height:1.35',
        t('setup.hint', { n: hostids.length })));
    panel.appendChild(head);

    const body = el('div', 'padding:0 12px;overflow:auto;flex:1 1 auto;min-height:0');
    panel.appendChild(body);

    const foot = el('div', 'display:flex;gap:6px;justify-content:flex-end;flex:0 0 auto;'
        + 'padding:8px 12px 10px;border-top:1px solid ' + bdr);

    // state
    let catalog = [];     // [{key, template}]
    let hosts = [];       // [{hostid, host, armed:{key:bool}}]
    let busy = false;

    function countArmed(key) {
        let c = 0;
        hosts.forEach(function(h) { if (h.armed && h.armed[key]) c++; });
        return c;
    }

    function render() {
        body.textContent = '';
        const n = hosts.length;
        catalog.forEach(function(f) {
            const armed = countArmed(f.key);
            const row = el('div', 'display:flex;align-items:center;gap:8px;'
                + 'padding:6px 0;border-top:1px solid ' + bdr);
            const left = el('div', 'flex:1 1 auto;min-width:0');
            left.appendChild(el('div', 'font-weight:600', t('setup.features.' + f.key)));
            left.appendChild(el('div', 'color:' + sub + ';font-size:10.5px',
                t('setup.armed_count', { x: armed, n: n })));
            row.appendChild(left);

            if (armed >= n) {
                row.appendChild(el('span', 'color:#2fa84f;font-size:11px;white-space:nowrap',
                    '✓ ' + t('setup.all_armed')));
            } else {
                const b = mkBtn(t('setup.arm', { n: n }), function() { arm(f.key); }, true);
                b.disabled = busy;
                row.appendChild(b);
            }
            body.appendChild(row);
        });
        // Fussnote: warum Presence/Blind hier fehlen.
        body.appendChild(el('div', 'color:' + sub + ';font-size:10px;line-height:1.35;'
            + 'margin:8px 0 2px;padding-top:6px;border-top:1px solid ' + bdr,
            t('setup.footnote')));
    }

    function loadState() {
        return post({ op: 'state', hostids: JSON.stringify(hostids) })
            .then(function(d) {
                catalog = (d && d.catalog) || [];
                hosts = (d && d.hosts) || [];
                render();
            });
    }

    function arm(key) {
        if (busy) return;
        // Nur die lesbaren Hosts anvisieren, aus denen die Zaehler stammen —
        // nicht die volle Karten-Sammlung. Sonst steht „auf allen (n)" fuer n
        // lesbare, der POST schickt aber mehr, und die Differenz kaeme als
        // „failed" zurueck (Review-Nit). editable wird serverseitig ohnehin
        // noch einmal geschnitten.
        const ids = hosts.map(function(h) { return h.hostid; });
        if (!ids.length) return;
        busy = true; render();
        post({ op: 'arm', hostids: JSON.stringify(ids), feature: key })
            .then(function(d) {
                toast(t('setup.result', {
                    a: (d.armed || []).length,
                    b: (d.already || []).length,
                    c: (d.failed || []).length
                }), (d.failed && d.failed.length) ? 'error' : 'success', 5000);
                busy = false;
                return loadState();            // frischer Zustand -> Zaehler neu
            })
            .catch(function(err) {
                busy = false; render();
                toast(t('setup.arm_failed', { err: (err && err.message) || '?' }), 'error', 7000);
            });
    }

    function close() {
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
    }
    function onKey(e) { if (e.key === 'Escape') { e.stopPropagation(); close(); } }

    foot.appendChild(mkBtn(t('setup.close'), close));
    panel.appendChild(foot);

    body.appendChild(el('div', 'color:' + sub + ';padding:10px 0', '…'));

    overlay.addEventListener('click', function(e) { if (e.target === overlay) close(); });
    ['mousedown', 'mouseup', 'wheel', 'touchstart'].forEach(function(evt) {
        panel.addEventListener(evt, function(e) { e.stopPropagation(); }, { passive: true });
    });
    document.addEventListener('keydown', onKey, true);
    overlay._ntClose = close;                       // fuer den Zweitklick-Pfad oben
    overlay.appendChild(panel);
    wrap.appendChild(overlay);

    loadState().catch(function(err) {
        body.textContent = '';
        body.appendChild(el('div', 'color:#e5534b;padding:10px 0',
            t('setup.load_failed', { err: (err && err.message) || '?' })));
    });
}
