import { frameToSvg } from './svg.ts';
import type { RenderFrame, RenderViewId } from './types.ts';

export interface ViewerOptions {
  readonly title?: string;
  readonly initial?: RenderViewId;
}

const LAYERS = ['terrain', 'regions', 'entities', 'route', 'dyn', 'labels', 'hud'] as const;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    const map: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return map[char] ?? char;
  });
}

/**
 * Build a self-contained HTML viewer: embedded SVG frames plus pan/zoom and layer toggles.
 * No network requests and no external assets.
 */
export function renderViewerHtml(
  frames: readonly RenderFrame[],
  options: ViewerOptions = {},
): string {
  const unique = new Map<RenderViewId, RenderFrame>();
  for (const frame of frames) {
    if (!unique.has(frame.view.id)) unique.set(frame.view.id, frame);
  }
  const views = [...unique.values()];
  if (views.length === 0) throw new Error('viewer needs at least one frame');
  const initial =
    options.initial !== undefined && unique.has(options.initial)
      ? options.initial
      : views[0]!.view.id;
  const title = escapeHtml(options.title ?? views[0]!.map_id);

  const tabs = views
    .map(
      (frame) =>
        `<button type="button" data-view-tab="${frame.view.id}"${frame.view.id === initial ? ' class="active"' : ''}>${frame.view.id} <small>${frame.width}x${frame.height}</small></button>`,
    )
    .join('\n');

  const layers = LAYERS.map(
    (layer) =>
      `<label><input type="checkbox" data-layer-toggle="${layer}" checked> ${layer}</label>`,
  ).join('\n');

  const sections = views
    .map(
      (frame) =>
        `<section class="frame${frame.view.id === initial ? ' active' : ''}" data-view="${frame.view.id}" aria-label="${frame.view.id}">\n${frameToSvg(frame)}\n</section>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
:root{color-scheme:dark}
*{box-sizing:border-box}
html,body{height:100%}
body{margin:0;background:#111;color:#eee;font:13px/1.4 ui-monospace,SFMono-Regular,Consolas,monospace;display:flex;flex-direction:column;overflow:hidden}
header{display:flex;flex-wrap:wrap;gap:10px 14px;align-items:center;padding:10px 14px;background:#1b1b1b;border-bottom:1px solid #333}
h1{font-size:14px;margin:0 10px 0 0;font-weight:600;white-space:nowrap}
nav{display:flex;gap:6px;flex-wrap:wrap}
button{background:#2a2a2a;color:#eee;border:1px solid #444;border-radius:4px;padding:4px 9px;cursor:pointer;font:inherit}
button:hover{border-color:#666}
button.active{background:#1c7ed6;border-color:#1c7ed6}
button small{color:#cfe3ff;font-size:10px;margin-left:3px}
.layers{display:flex;gap:10px;flex-wrap:wrap;font-size:12px;color:#bbb}
label{display:flex;gap:4px;align-items:center;cursor:pointer;white-space:nowrap}
#stage{position:relative;flex:1;overflow:hidden;touch-action:none;cursor:grab;user-select:none}
#stage.dragging{cursor:grabbing}
#pan{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform}
.frame{display:none}
.frame.active{display:block}
.frame svg{display:block;max-width:none;height:auto;background:#000;box-shadow:0 0 0 1px #333}
footer{padding:4px 14px;background:#1b1b1b;border-top:1px solid #333;color:#888;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
</style>
</head>
<body>
<header>
  <h1>${title}</h1>
  <nav aria-label="Views">${tabs}</nav>
  <div class="layers" aria-label="Layers">${layers}</div>
  <button type="button" id="fit">fit</button>
  <button type="button" id="reset">100%</button>
</header>
<div id="stage"><div id="pan">
${sections}
</div></div>
<footer>drag to pan · wheel to zoom · layer toggles affect all views · rendered from BASE+VAR+DYN; canonical coordinates unchanged</footer>
<script>
(function () {
  var stage = document.getElementById('stage');
  var pan = document.getElementById('pan');
  var frames = Array.prototype.slice.call(document.querySelectorAll('.frame'));
  var tabs = Array.prototype.slice.call(document.querySelectorAll('[data-view-tab]'));
  var scale = 1, tx = 0, ty = 0, dragging = false, startX = 0, startY = 0;

  function activeFrame() {
    return document.querySelector('.frame.active');
  }

  function apply() {
    pan.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')';
  }

  function fit() {
    var frame = activeFrame();
    if (!frame) return;
    var svg = frame.querySelector('svg');
    if (!svg) return;
    var width = Number(svg.getAttribute('width')) || 1;
    var height = Number(svg.getAttribute('height')) || 1;
    var availableWidth = Math.max(1, stage.clientWidth - 32);
    var availableHeight = Math.max(1, stage.clientHeight - 32);
    scale = Math.max(0.05, Math.min(availableWidth / width, availableHeight / height, 1));
    tx = (stage.clientWidth - width * scale) / 2;
    ty = (stage.clientHeight - height * scale) / 2;
    apply();
  }

  function select(view) {
    frames.forEach(function (frame) {
      frame.classList.toggle('active', frame.getAttribute('data-view') === view);
    });
    tabs.forEach(function (tab) {
      tab.classList.toggle('active', tab.getAttribute('data-view-tab') === view);
    });
    fit();
  }

  tabs.forEach(function (tab) {
    tab.addEventListener('click', function () {
      select(tab.getAttribute('data-view-tab'));
    });
  });

  document.querySelectorAll('[data-layer-toggle]').forEach(function (box) {
    box.addEventListener('change', function () {
      var layer = box.getAttribute('data-layer-toggle');
      document.querySelectorAll('[data-layer="' + layer + '"]').forEach(function (element) {
        element.style.display = box.checked ? '' : 'none';
      });
    });
  });

  document.getElementById('fit').addEventListener('click', fit);
  document.getElementById('reset').addEventListener('click', function () {
    scale = 1;
    tx = 0;
    ty = 0;
    apply();
  });

  stage.addEventListener('wheel', function (event) {
    event.preventDefault();
    var rect = stage.getBoundingClientRect();
    var px = event.clientX - rect.left;
    var py = event.clientY - rect.top;
    var next = Math.max(0.05, Math.min(8, scale * (event.deltaY < 0 ? 1.15 : 1 / 1.15)));
    tx = px - (px - tx) * (next / scale);
    ty = py - (py - ty) * (next / scale);
    scale = next;
    apply();
  }, { passive: false });

  stage.addEventListener('pointerdown', function (event) {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    dragging = true;
    startX = event.clientX - tx;
    startY = event.clientY - ty;
    stage.classList.add('dragging');
    if (stage.setPointerCapture !== undefined) stage.setPointerCapture(event.pointerId);
  });

  stage.addEventListener('pointermove', function (event) {
    if (!dragging) return;
    tx = event.clientX - startX;
    ty = event.clientY - startY;
    apply();
  });

  function endDrag() {
    dragging = false;
    stage.classList.remove('dragging');
  }

  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  window.addEventListener('resize', fit);
  fit();
})();
</script>
</body>
</html>
`;
}
