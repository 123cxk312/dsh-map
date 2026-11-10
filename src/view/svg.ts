import type { FramePolygon, FramePolyline, FramePrimitive, FrameStyle, RenderFrame } from './types.ts';

function escapeXml(value: string): string {
  return value.replace(/[<>&"']/g, (char) => {
    const map: Record<string, string> = {
      '<': '&lt;',
      '>': '&gt;',
      '&': '&amp;',
      '"': '&quot;',
      "'": '&apos;',
    };
    return map[char] ?? char;
  });
}

function fmt(value: number): string {
  const rounded = Math.round(value * 1000) / 1000;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function points(value: FramePolygon | FramePolyline): string {
  return value.points.map((point) => `${fmt(point[0])},${fmt(point[1])}`).join(' ');
}

function style(value: FrameStyle, defaultFill?: string): string {
  const attrs: string[] = [];
  const fill = value.fill ?? defaultFill;
  if (fill !== undefined) attrs.push(`fill="${escapeXml(fill)}"`);
  if (value.stroke !== undefined) attrs.push(`stroke="${escapeXml(value.stroke)}"`);
  if (value.strokeWidth !== undefined) attrs.push(`stroke-width="${fmt(value.strokeWidth)}"`);
  if (value.opacity !== undefined) attrs.push(`opacity="${fmt(value.opacity)}"`);
  if (value.dash !== undefined) attrs.push(`stroke-dasharray="${escapeXml(value.dash)}"`);
  return attrs.length === 0 ? '' : ` ${attrs.join(' ')}`;
}

function primitive(value: FramePrimitive): string {
  const layer = ` data-layer="${value.layer}"`;
  switch (value.kind) {
    case 'rect':
      return `<rect x="${fmt(value.x)}" y="${fmt(value.y)}" width="${fmt(value.width)}" height="${fmt(value.height)}"${layer}${style(value)}/>`;
    case 'polygon':
      return `<polygon points="${points(value)}"${layer}${style(value)}/>`;
    case 'circle':
      return `<circle cx="${fmt(value.cx)}" cy="${fmt(value.cy)}" r="${fmt(value.r)}"${layer}${style(value)}/>`;
    case 'polyline':
      return `<polyline points="${points(value)}"${layer}${style(value, 'none')}/>`;
    case 'text': {
      const anchor = value.anchor === undefined ? '' : ` text-anchor="${value.anchor}"`;
      const stroke =
        value.stroke === undefined
          ? ''
          : ` stroke="${escapeXml(value.stroke)}" stroke-width="${fmt(value.strokeWidth ?? 1)}" paint-order="stroke"`;
      return `<text x="${fmt(value.x)}" y="${fmt(value.y)}" font-size="${fmt(value.size)}" font-family="monospace" fill="${escapeXml(value.fill)}"${stroke}${anchor}${layer}>${escapeXml(value.text)}</text>`;
    }
    default:
      return '';
  }
}

/** Serialize a RenderFrame to deterministic SVG. */
export function frameToSvg(frame: RenderFrame): string {
  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${frame.width}" height="${frame.height}" viewBox="0 0 ${frame.width} ${frame.height}">`,
  );
  parts.push(`<rect width="100%" height="100%" fill="${escapeXml(frame.view.background)}"/>`);
  for (const value of frame.primitives) parts.push(primitive(value));
  parts.push('</svg>');
  return parts.join('\n');
}
