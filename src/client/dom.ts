/**
 * Minimal DOM helpers for the settings page.
 *
 * The client half runs in the browser bundle where React is a platform
 * singleton (`require('react')`), but this page does not need it: a few dozen
 * elements are cheaper to build directly, and staying DOM-only keeps the bundle
 * free of a JSX toolchain and React type packages.
 */

export type Child = Node | string | null | undefined | false;

export interface ElementOptions {
  readonly className?: string;
  readonly text?: string;
  readonly title?: string;
  readonly id?: string;
  readonly type?: string;
  readonly value?: string;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly onClick?: (event: MouseEvent) => void;
  readonly onChange?: (event: Event) => void;
  readonly style?: Partial<CSSStyleDeclaration>;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options: ElementOptions = {},
  children: readonly Child[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.className !== undefined) node.className = options.className;
  if (options.text !== undefined) node.textContent = options.text;
  if (options.title !== undefined) node.title = options.title;
  if (options.id !== undefined) node.id = options.id;
  if (options.type !== undefined && 'type' in node) {
    (node as HTMLInputElement).type = options.type;
  }
  if (options.value !== undefined && 'value' in node) {
    (node as HTMLInputElement).value = options.value;
  }
  if (options.placeholder !== undefined && 'placeholder' in node) {
    (node as HTMLInputElement).placeholder = options.placeholder;
  }
  if (options.disabled !== undefined && 'disabled' in node) {
    (node as HTMLButtonElement).disabled = options.disabled;
  }
  if (options.style !== undefined) Object.assign(node.style, options.style);
  if (options.onClick !== undefined) {
    node.addEventListener('click', options.onClick as unknown as EventListener);
  }
  if (options.onChange !== undefined) {
    node.addEventListener('change', options.onChange as unknown as EventListener);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

export function clear(node: Element): void {
  while (node.firstChild !== null) node.removeChild(node.firstChild);
}

export function section(title: string, children: readonly Child[]): HTMLElement {
  return el('section', { className: 'dsh-map-section' }, [
    el('h3', { className: 'dsh-map-section-title', text: title }),
    ...children,
  ]);
}

export function row(label: string, value: string | Node): HTMLElement {
  return el('div', { className: 'dsh-map-row' }, [
    el('span', { className: 'dsh-map-row-label', text: label }),
    typeof value === 'string'
      ? el('span', { className: 'dsh-map-row-value', text: value })
      : value,
  ]);
}

export function button(
  label: string,
  onClick: () => void,
  options: { disabled?: boolean; title?: string } = {},
): HTMLButtonElement {
  return el('button', {
    className: 'dsh-map-button',
    text: label,
    ...(options.title === undefined ? {} : { title: options.title }),
    ...(options.disabled === undefined ? {} : { disabled: options.disabled }),
    onClick: () => {
      onClick();
    },
  });
}

export function errorLine(message: string): HTMLElement {
  return el('p', { className: 'dsh-map-error', text: message });
}

export function notice(message: string): HTMLElement {
  return el('p', { className: 'dsh-map-notice', text: message });
}

export function badge(text: string, tone: 'ok' | 'warn' | 'fail'): HTMLElement {
  return el('span', { className: `dsh-map-badge dsh-map-badge-${tone}`, text });
}

export const STYLE_ID = 'dsh-map-settings-style';

export function injectStyle(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ID) !== null) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = `
.dsh-map-root{display:flex;flex-direction:column;gap:14px;font-size:13px;line-height:1.5}
.dsh-map-tabbar{display:flex;align-items:center;justify-content:space-between;gap:10px;border-bottom:1px solid var(--dsh-border,#333);padding-bottom:8px}
.dsh-map-tabs{display:flex;flex-wrap:wrap;gap:6px}
.dsh-map-mode{display:flex;gap:4px}
.dsh-map-host{display:block}
.dsh-map-tab{background:transparent;border:1px solid transparent;border-radius:4px;padding:4px 10px;cursor:pointer;color:inherit;font:inherit}
.dsh-map-tab[aria-selected="true"]{background:var(--dsh-accent,#1c7ed6);border-color:var(--dsh-accent,#1c7ed6);color:#fff}
.dsh-map-section{display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsh-border,#333);border-radius:6px;padding:10px 12px}
.dsh-map-section-title{margin:0;font-size:13px;font-weight:600}
.dsh-map-row{display:flex;gap:10px;justify-content:space-between;border-bottom:1px dashed var(--dsh-border,#2a2a2a);padding:2px 0}
.dsh-map-row-label{color:var(--dsh-muted,#999);white-space:nowrap}
.dsh-map-row-value{font-family:ui-monospace,Consolas,monospace;word-break:break-all;text-align:right}
.dsh-map-button{background:var(--dsh-button,#2a2a2a);color:inherit;border:1px solid var(--dsh-border,#444);border-radius:4px;padding:4px 10px;cursor:pointer;font:inherit}
.dsh-map-button:hover:not(:disabled){border-color:var(--dsh-accent,#1c7ed6)}
.dsh-map-button:disabled{opacity:.5;cursor:not-allowed}
.dsh-map-error{color:#e03131;margin:0}
.dsh-map-notice{color:#f08c00;margin:0}
.dsh-map-badge{display:inline-block;border-radius:3px;padding:0 6px;font-size:11px;margin-left:6px}
.dsh-map-badge-ok{background:#2f9e44;color:#fff}
.dsh-map-badge-warn{background:#f08c00;color:#111}
.dsh-map-badge-fail{background:#c92a2a;color:#fff}
.dsh-map-preview{width:100%;height:320px;overflow:auto;border:1px solid var(--dsh-border,#333);border-radius:4px;background:#111}
.dsh-map-preview svg{display:block;width:100%;height:auto}
.dsh-map-list{display:flex;flex-direction:column;gap:4px;max-height:220px;overflow:auto}
.dsh-map-list-item{display:flex;justify-content:space-between;gap:8px;padding:4px 6px;border-radius:3px;cursor:pointer}
.dsh-map-list-item:hover{background:var(--dsh-hover,#222)}
.dsh-map-list-item[aria-selected="true"]{background:var(--dsh-accent,#1c7ed6);color:#fff}
.dsh-map-actions{display:flex;gap:8px;flex-wrap:wrap}
.dsh-map-input{background:var(--dsh-input,#1b1b1b);color:inherit;border:1px solid var(--dsh-border,#444);border-radius:4px;padding:4px 8px;font:inherit}
`;
  document.head.append(style);
}

export function disposeStyle(): void {
  if (typeof document === 'undefined') return;
  document.getElementById(STYLE_ID)?.remove();
}
