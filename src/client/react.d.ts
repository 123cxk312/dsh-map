/**
 * Minimal ambient React declarations.
 *
 * DSH's slot renderer is React and hands the platform singleton to bundles
 * through the module table (`require('react')`). This repository does not
 * depend on React: the settings page builds plain DOM and only needs a
 * component wrapper, so these declarations cover exactly the three APIs used
 * here instead of pulling `@types/react` in.
 *
 * Keep this list equal to the imports in `index.ts`; anything wider would
 * claim a React surface this plugin does not actually exercise.
 */
declare module 'react' {
  export interface RefObject<T> {
    current: T | null;
  }

  export function createElement(
    type: string | ((props: Record<string, unknown>) => unknown),
    props?: Record<string, unknown> | null,
    ...children: readonly unknown[]
  ): unknown;

  export function useRef<T>(initial: T | null): RefObject<T>;

  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
}
