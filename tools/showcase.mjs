import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MapStore, renderSvg } from '../lib/index.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const store = new MapStore(join(root, 'maps'));
const listed = await store.listWithStatus();
if (listed.degraded) {
  console.warn(
    `[showcase] map store degraded: ${listed.error?.code ?? 'MAP_STORE_DEGRADED'} ${
      listed.error?.message ?? ''
    }`,
  );
}
const maps = listed.maps;

const escapeHtml = (value) =>
  String(value).replace(/[<>&"']/g, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char]);

const cards = [];
for (const summary of maps) {
  const loaded = await store.load(summary.id);
  const svg = renderSvg(loaded, { scale: 10 });
  await writeFile(join(store.dirFor(summary.id), 'preview.svg'), svg);
  cards.push(`
    <article class="card">
      <header>
        <h2>${escapeHtml(summary.name)}</h2>
        <p class="meta">${escapeHtml(summary.id)} · v${summary.version} · ${summary.status} · ${summary.size[0]}x${summary.size[1]}</p>
      </header>
      <a href="./${encodeURIComponent(summary.id)}/preview.svg" target="_blank">
        <img src="./${encodeURIComponent(summary.id)}/preview.svg" alt="${escapeHtml(summary.name)}">
      </a>
    </article>`);
}

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>dsh-map BASE showcase</title>
  <style>
    :root { color-scheme: dark; --bg:#111418; --panel:#1a1f26; --line:#2b3440; --text:#e6edf3; --muted:#8b98a5; --accent:#4dabf7; }
    * { box-sizing: border-box; }
    body { margin:0; padding:32px; background:var(--bg); color:var(--text); font:14px/1.5 "Segoe UI", system-ui, sans-serif; }
    h1 { margin:0 0 4px; font-size:22px; }
    .lead { color:var(--muted); margin:0 0 24px; }
    .legend { display:flex; flex-wrap:wrap; gap:12px 20px; margin:0 0 24px; color:var(--muted); }
    .legend i { display:inline-block; width:10px; height:10px; border-radius:2px; margin-right:6px; vertical-align:-1px; }
    .grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(280px, 1fr)); gap:18px; }
    .card { background:var(--panel); border:1px solid var(--line); border-radius:10px; overflow:hidden; }
    .card header { padding:14px 16px 10px; }
    .card h2 { margin:0 0 2px; font-size:15px; }
    .card .meta { margin:0; color:var(--muted); font-size:12px; font-family:Consolas, monospace; }
    .card a { display:block; background:#0b0e11; }
    .card img { display:block; width:100%; height:auto; image-rendering:pixelated; }
    footer { margin-top:28px; color:var(--muted); font-size:12px; }
    code { color:var(--accent); }
  </style>
</head>
<body>
  <h1>dsh-map · BASE 地图总览</h1>
  <p class="lead">共 ${maps.length} 张地图 · 点击地图可查看原尺寸 SVG</p>
  <div class="legend">
    <span><i style="background:#e9e9e9"></i>可走</span>
    <span><i style="background:#2b2b2b"></i>墙</span>
    <span><i style="background:#1a9850"></i>出生点</span>
    <span><i style="background:#f08c00"></i>POI</span>
    <span><i style="background:#1c7ed6"></i>目标</span>
    <span><i style="background:#ae3ec9"></i>塔位</span>
    <span><i style="background:#0ca678"></i>资源</span>
    <span><i style="background:#e8b400"></i>交互点</span>
    <span><i style="background:#d6336c"></i>咽喉</span>
  </div>
  <main class="grid">${cards.join('\n')}</main>
  <footer>由 <code>node tools/showcase.mjs</code> 生成 · 数据位于 <code>maps/</code></footer>
</body>
</html>
`;

await writeFile(join(root, 'maps', 'showcase.html'), html);
console.log(`SHOWCASE maps/showcase.html (${maps.length} maps)`);
