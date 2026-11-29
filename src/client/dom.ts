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
  readonly checked?: boolean;
  readonly onClick?: (event: MouseEvent) => void;
  readonly onChange?: (event: Event) => void;
  readonly onKeyDown?: (event: KeyboardEvent) => void;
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
  // The freeze confirmation keeps the tick across re-renders, and a re-render happens on every state
  // change, so the checked flag has to be part of the element description rather than something set after
  // the fact.
  if (options.checked !== undefined && 'checked' in node) {
    (node as HTMLInputElement).checked = options.checked;
  }
  if (options.style !== undefined) Object.assign(node.style, options.style);
  if (options.onClick !== undefined) {
    node.addEventListener('click', options.onClick as unknown as EventListener);
  }
  if (options.onChange !== undefined) {
    node.addEventListener('change', options.onChange as unknown as EventListener);
  }
  if (options.onKeyDown !== undefined) {
    node.addEventListener('keydown', options.onKeyDown as unknown as EventListener);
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
/* Every colour comes from the host theme (--dsw-alias-*, --dsw-static-*), which
   ships a light and a dark set and switches on body[data-ds-dark-theme]. Hard
   coding a palette here is what produced unreadable buttons: the fallbacks won
   and painted dark-on-dark.

   The fallbacks below are only for a host with no theme at all (a bare test
   document); they are deliberately neutral greys, never a dark surface. */
.dsh-map-root{
  display:flex;flex-direction:column;gap:14px;font-size:13px;line-height:1.5;
  color:var(--dsw-alias-label-primary,inherit);
}
.dsh-map-tabbar{display:flex;align-items:center;justify-content:space-between;gap:10px;border-bottom:1px solid var(--dsw-alias-border-l2,currentColor);padding-bottom:8px}
.dsh-map-tabs{display:flex;flex-wrap:wrap;gap:6px}
.dsh-map-mode{display:flex;gap:4px}
.dsh-map-host{display:block}

.dsh-map-tab{
  background:transparent;border:1px solid transparent;border-radius:6px;
  padding:4px 10px;cursor:pointer;font:inherit;
  color:var(--dsw-alias-label-secondary,inherit);
}
.dsh-map-tab:hover{background:var(--dsw-alias-bg-layer-3,rgba(0,0,0,.04))}
.dsh-map-tab[aria-selected="true"]{
  background:var(--dsw-alias-bg-layer-3,rgba(0,0,0,.06));
  border-color:var(--dsw-alias-border-l2,currentColor);
  color:var(--dsw-alias-label-primary,inherit);
}

.dsh-map-section{
  display:flex;flex-direction:column;gap:8px;
  border:1px solid var(--dsw-alias-border-l1,currentColor);border-radius:8px;padding:10px 12px;
  background:var(--dsw-alias-bg-layer-1,transparent);
}
.dsh-map-section-title{margin:0;font-size:13px;font-weight:600}
.dsh-map-row{display:flex;gap:10px;justify-content:space-between;border-bottom:1px dashed var(--dsw-alias-border-l1,currentColor);padding:2px 0}
.dsh-map-row-label{color:var(--dsw-alias-label-tertiary,inherit);white-space:nowrap}
.dsh-map-row-value{font-family:var(--ds-font-family-code,ui-monospace,Consolas,monospace);word-break:break-all;text-align:right}

/* Buttons: a light raised surface with a real border, never a dark fill.
   Hover deepens the layer; the disabled state only fades the label. */
.dsh-map-button{
  background:var(--dsw-alias-bg-layer-2,transparent);
  color:var(--dsw-alias-label-primary,inherit);
  border:1px solid var(--dsw-alias-border-l2,currentColor);
  border-radius:6px;padding:4px 10px;cursor:pointer;font:inherit;
}
.dsh-map-button:hover:not(:disabled){
  background:var(--dsw-alias-bg-layer-3,rgba(0,0,0,.05));
  border-color:var(--dsw-alias-border-l3,currentColor);
}
.dsh-map-button:active:not(:disabled){background:var(--dsw-alias-bg-layer-3,rgba(0,0,0,.08))}
.dsh-map-button:disabled{opacity:.45;cursor:not-allowed}

.dsh-map-input{
  background:var(--dsw-alias-bg-layer-1,transparent);
  color:var(--dsw-alias-label-primary,inherit);
  border:1px solid var(--dsw-alias-border-l2,currentColor);
  border-radius:6px;padding:4px 8px;font:inherit;
}
.dsh-map-input::placeholder{color:var(--dsw-alias-label-tertiary,inherit)}

.dsh-map-error{color:var(--dsw-static-red-600,#c92a2a);margin:0}
.dsh-map-notice{color:var(--dsw-static-amber-600,#b8860b);margin:0}

.dsh-map-badge{display:inline-block;border-radius:4px;padding:0 6px;font-size:11px;margin-left:6px}
.dsh-map-badge-ok{background:var(--dsw-static-green-500,#2f9e44);color:#fff}
.dsh-map-badge-warn{background:var(--dsw-static-amber-500,#f08c00);color:#1b1b1c}
.dsh-map-badge-fail{background:var(--dsw-static-red-600,#c92a2a);color:#fff}

/* Validation outcomes. A failure used to be one line of ids; these rows carry the
   measured value next to the requirement so the reader can act on it. */
.dsh-map-issues{display:flex;flex-direction:column;gap:4px;margin-top:4px}
.dsh-map-issues-title{margin:0;font-size:12px;font-weight:600}
.dsh-map-issue{display:flex;flex-wrap:wrap;gap:8px;align-items:baseline;padding:2px 0;border-top:1px dashed var(--dsw-alias-border-l1,currentColor)}
.dsh-map-issue-id{font-family:var(--ds-font-family-code,ui-monospace,monospace);font-weight:600}
.dsh-map-issue-name{color:var(--dsw-alias-label-secondary,inherit)}
.dsh-map-issue-metric{font-family:var(--ds-font-family-code,ui-monospace,monospace)}
.dsh-map-issue-expected{color:var(--dsw-alias-label-tertiary,inherit)}
.dsh-map-issue-details{margin:0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px}
.dsh-map-tone-fail{color:var(--dsw-static-red-600,#c92a2a)}
.dsh-map-tone-warn{color:var(--dsw-alias-label-tertiary,inherit)}

/* A skip is not a defect; it is hidden until asked for, so a panel with no real
   failures does not look broken. */
.dsh-map-skipped{margin-top:4px;color:var(--dsw-alias-label-tertiary,inherit)}
.dsh-map-skipped-summary{cursor:pointer;font-size:12px;list-style:none}
.dsh-map-skipped-summary::-webkit-details-marker{display:none}
.dsh-map-skipped-summary::before{content:"▸ ";display:inline}
.dsh-map-skipped[open] .dsh-map-skipped-summary::before{content:"▾ "}
.dsh-map-check-ok{margin:4px 0 0;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px}

/* The preview keeps the renderer's own background: the SVG paints its own
   opaque rect, and tinting the container made a dark-on-dark empty look. */
.dsh-map-preview{
  width:100%;max-height:360px;overflow:auto;
  border:1px solid var(--dsw-alias-border-l2,currentColor);border-radius:6px;
  background:var(--dsw-alias-bg-layer-1,transparent);
}
.dsh-map-preview svg{display:block;width:100%;height:auto}
.dsh-map-preview-caption{display:flex;gap:10px;flex-wrap:wrap;color:var(--dsw-alias-label-tertiary,inherit);font-size:12px}

.dsh-map-list{display:flex;flex-direction:column;gap:4px;max-height:220px;overflow:auto}
.dsh-map-list-item{display:flex;justify-content:space-between;gap:8px;padding:4px 6px;border-radius:4px;cursor:pointer}
.dsh-map-list-item:hover{background:var(--dsw-alias-bg-layer-3,rgba(0,0,0,.04))}
.dsh-map-list-item[aria-selected="true"]{
  background:var(--dsw-alias-bg-layer-3,rgba(0,0,0,.06));
  box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary,transparent);
}
.dsh-map-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.dsh-map-confirm{
  display:flex;flex-direction:column;gap:8px;align-items:flex-start;
  border:1px solid var(--dsw-alias-border-l3,currentColor);
  background:var(--dsw-alias-bg-layer-2,transparent);
  padding:10px;border-radius:6px;
}
.dsh-map-check{display:flex;gap:6px;align-items:center}
.dsh-map-check input{accent-color:var(--dsw-static-red-600,#c92a2a)}
`;
  document.head.append(style);
}

export function disposeStyle(): void {
  if (typeof document === 'undefined') return;
  document.getElementById(STYLE_ID)?.remove();
}
