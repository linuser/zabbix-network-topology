// minimap.js — SVG-Übersichtskarte unten rechts.
//
// Zeigt alle sichtbaren Nodes als Severity-farbige Punkte plus ein Viewport-Rechteck.
// Klick auf die Minimap pannt Cytoscape zu der Position. Aktualisiert sich
// auf zoom/pan-Events (debounced 80ms) und alle 5 Sekunden im Hintergrund.
//
// State:
//   _el   — das DOM-Element (einmal angelegt, danach wiederverwendet)
//   _timer — Debounce-Timer für zoom/pan-Updates
// Beim renderManagement() wird die Minimap versteckt — dafür hideMinimap().

import { t } from './i18n.js';
import { repositionToasts } from './toast.js';

let _el = null;
let _timer = null;

const MM_W = 180, MM_H = 120, PAD = 8;
const SEV_COLORS = ['#22c55e', '#06b6d4', '#f59e0b', '#f97316', '#ef4444', '#991b1b'];

export function setupMinimap(cy, wrap) {
    // First-time init: DOM + Click-Handler nur EINMAL anlegen. Sonst
    // akkumulieren bei jedem render() neue click-Listener am gleichen Element.
    const isFirstInit = !_el;
    if (isFirstInit) {
        _el = document.createElement('div');
        _el.id = 'nt-minimap';
        _el.style.cssText = [
            'position:absolute;bottom:16px;right:16px',
            'width:' + MM_W + 'px;height:' + MM_H + 'px',
            'background:rgba(255,255,255,0.92)',
            'border:1px solid var(--nt-line,#e2e8f0)',
            'border-radius:8px',
            'box-shadow:0 2px 8px rgba(0,0,0,0.12)',
            'overflow:hidden;cursor:pointer',
            'z-index:40',
            'backdrop-filter:blur(4px)'
        ].join(';');
        _el.title = t('minimap.tip');
        wrap.appendChild(_el);
    } else if (_el.parentNode !== wrap) {
        // Wrap koennte sich beim Tab-Wechsel geaendert haben \u2014 Element umhaengen
        wrap.appendChild(_el);
    }

    // Die Minimap steht jetzt im DOM: einen eventuell schon offenen Toast (der
    // VOR der Minimap feuerte und die Ecke belegt) ueber die Minimap heben.
    repositionToasts();

    function drawMinimap() {
        // window._ntCy on-demand lesen (nicht die Closure-cy): nach einem
        // Re-Render zeigt der Closure-Parameter auf die zerstoerte alte Instanz,
        // ein noch offener Timer wuerde sonst darauf derefen.
        const cy = window._ntCy;
        if (!cy || !_el) return;

        // Sichtbare Nodes sammeln. Knoten ohne valide Position überspringen
        // — kommt vor wenn das Layout noch nicht fertig ist und ein
        // pan/zoom-Event die Minimap schon triggert.
        const visNodes = [];
        cy.nodes('[!isGroup]').forEach(function(n) {
            if (n.style('display') === 'none') return;
            const p = n.position();
            if (!p || !isFinite(p.x) || !isFinite(p.y)) return;
            visNodes.push({ x: p.x, y: p.y, sev: n.data('severity') || 0 });
        });
        if (!visNodes.length) return;

        // Bounding box
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        visNodes.forEach(function(n) {
            if (n.x < minX) minX = n.x; if (n.x > maxX) maxX = n.x;
            if (n.y < minY) minY = n.y; if (n.y > maxY) maxY = n.y;
        });
        const rangeX = Math.max(maxX - minX, 1);
        const rangeY = Math.max(maxY - minY, 1);
        const scale  = Math.min((MM_W - PAD * 2) / rangeX, (MM_H - PAD * 2) / rangeY);

        function tx(x) { return PAD + (x - minX) * scale; }
        function ty(y) { return PAD + (y - minY) * scale; }

        // Viewport-Rechteck
        const ext = cy.extent();
        let vpX1 = isFinite(ext.x1) ? tx(ext.x1) : 0;
        let vpY1 = isFinite(ext.y1) ? ty(ext.y1) : 0;
        let vpX2 = isFinite(ext.x2) ? tx(ext.x2) : MM_W;
        let vpY2 = isFinite(ext.y2) ? ty(ext.y2) : MM_H;
        vpX1 = Math.max(0, Math.min(MM_W, vpX1));
        vpY1 = Math.max(0, Math.min(MM_H, vpY1));
        vpX2 = Math.max(vpX1 + 4, Math.min(MM_W, vpX2));
        vpY2 = Math.max(vpY1 + 4, Math.min(MM_H, vpY2));

        // SVG aus Elementen statt aus einer Zeichenkette.
        //
        // Hier standen nur Zahlen im Markup, die Zuweisung an innerHTML war
        // also harmlos — nur konnte das kein Werkzeug sehen, und sie stand
        // deshalb in eslint-suppressions.json. Ein Eintrag dort ist eine
        // Ausnahme, die jemand beim naechsten Mal als Vorbild nimmt; eine
        // Datei weniger auf der Liste ist eine Ausnahme weniger.
        const SVGNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(SVGNS, 'svg');
        svg.setAttribute('width', String(MM_W));
        svg.setAttribute('height', String(MM_H));

        visNodes.forEach(function(n) {
            const c = document.createElementNS(SVGNS, 'circle');
            c.setAttribute('cx', tx(n.x).toFixed(1));
            c.setAttribute('cy', ty(n.y).toFixed(1));
            c.setAttribute('r', '3');
            c.setAttribute('fill', SEV_COLORS[Math.min(n.sev, SEV_COLORS.length - 1)]);
            c.setAttribute('opacity', '0.85');
            svg.appendChild(c);
        });

        const vp = document.createElementNS(SVGNS, 'rect');
        vp.setAttribute('x', vpX1.toFixed(1));
        vp.setAttribute('y', vpY1.toFixed(1));
        vp.setAttribute('width',  (vpX2 - vpX1).toFixed(1));
        vp.setAttribute('height', (vpY2 - vpY1).toFixed(1));
        vp.setAttribute('fill', 'rgba(59,130,246,0.08)');
        vp.setAttribute('stroke', '#3b82f6');
        vp.setAttribute('stroke-width', '1.5');
        vp.setAttribute('rx', '2');
        svg.appendChild(vp);

        const dark = document.getElementById('nt-root')
                  && document.getElementById('nt-root').classList.contains('nt-dark');
        _el.style.background = dark ? 'rgba(22,27,34,0.95)' : 'rgba(255,255,255,0.95)';
        while (_el.firstChild) _el.removeChild(_el.firstChild);
        _el.appendChild(svg);
    }

    // Klick → Pan zu dieser Position. Handler nur beim ersten Init anlegen,
    // sonst akkumulieren sie sich. Closure liest window._ntCy on-demand
    // damit ein Tab-Wechsel die richtige Instance trifft.
    if (isFirstInit) {
        _el.addEventListener('click', function(e) {
            const cyRef = window._ntCy;
            if (!cyRef || cyRef.destroyed && cyRef.destroyed()) return;
            const rect = _el.getBoundingClientRect();
            const relX = e.clientX - rect.left;
            const relY = e.clientY - rect.top;

            const visNodes = [];
            cyRef.nodes('[!isGroup]').forEach(function(n) {
                if (n.style('display') !== 'none') visNodes.push(n.position());
            });
            if (!visNodes.length) return;

            let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
            visNodes.forEach(function(p) {
                if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
                if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
            });
            const scale = Math.min(
                (MM_W - PAD * 2) / Math.max(maxX - minX, 1),
                (MM_H - PAD * 2) / Math.max(maxY - minY, 1)
            );

            const worldX = minX + (relX - PAD) / scale;
            const worldY = minY + (relY - PAD) / scale;
            const w = _el.parentNode || wrap;
            cyRef.animate(
                { pan: { x: w.clientWidth / 2 - worldX * cyRef.zoom(), y: w.clientHeight / 2 - worldY * cyRef.zoom() } },
                { duration: 200 }
            );
        });
    }

    cy.on('zoom pan', function() {
        clearTimeout(_timer);
        _timer = setTimeout(drawMinimap, 80);
    });

    if (window._ntMinimapBoot) clearTimeout(window._ntMinimapBoot);
    window._ntMinimapBoot = setTimeout(drawMinimap, 1000);

    // Hintergrund-Refresh — Reference auf window damit Tab-Wechsel sie clearen kann
    if (window._ntMinimapTimer) clearInterval(window._ntMinimapTimer);
    window._ntMinimapTimer = setInterval(drawMinimap, 5000);
}

export function showMinimap() {
    if (_el) _el.style.display = '';
}

export function hideMinimap() {
    if (_el) _el.style.display = 'none';
    // Debounce-Timer beim Verstecken cancelen — sonst feuert er noch einmal
    // gegen ein nicht-mehr-passendes cy.
    if (_timer) { clearTimeout(_timer); _timer = null; }
}
