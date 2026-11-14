/**
 * Wire descriptors for the settings-page Remote.
 *
 * This module is deliberately dependency-free: the Host registers these
 * descriptors on `ctx.typert`, and the browser bundle imports the very same
 * objects through `./client`. Keeping one declaration means the two halves
 * cannot drift in endpoint names, parameter order, or result codecs.
 *
 * DSH's strict registration path needs, per method:
 *
 * - `id` — `<package>#<namespace>/<method>`, unique per registry
 * - `service` — Cordis key the Gateway resolves the receiver from
 * - `namespace`/`method` — wire endpoint
 * - `parameters` — ordered, each a JSON field with a boundary codec
 * - `result` — boundary codec for the answer
 *
 * Codecs only need a `create()` factory returning `{ parse }`: results are
 * produced by `MapAdmin` itself, so a shape check is enough to catch drift
 * without duplicating the store's typing.
 */

/** npm package owning the Remote methods. */
export const MAP_ADMIN_PACKAGE = 'dsh-map';
/** The Cordis service key the Gateway resolves the receiver from. */
export const MAP_ADMIN_SERVICE_KEY = 'mapAdmin';
/** The wire namespace every endpoint shares. */
export const MAP_ADMIN_NAMESPACE = 'mapAdmin';

/** Method names exposed to the browser, in declaration order. */
export const REMOTE_METHODS = [
  'overview',
  'maps',
  'detail',
  'card',
  'preview',
  'planImport',
  'commitImport',
  'rollbackTargets',
  'rollback',
  'freeze',
  'selfcheck',
] as const;

export type RemoteMethodName = (typeof REMOTE_METHODS)[number];

export interface StrictCodec {
  readonly mode: 'strict';
  readonly typeSymbol: string;
  readonly create: () => { parse(value: unknown): unknown };
}

export function codec(typeSymbol: string, parse: (value: unknown) => unknown): StrictCodec {
  return {
    mode: 'strict',
    typeSymbol: `${MAP_ADMIN_PACKAGE}#${typeSymbol}`,
    create: () => ({ parse }),
  };
}

export function asString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new TypeError(`dsh-map ${field}: expected a string`);
  return value;
}

/** One JSON parameter; `optional` maps onto `acceptsUndefined`. */
export interface JsonParameter {
  readonly name: string;
  readonly wire: string;
  readonly source: 'json';
  readonly codec: StrictCodec;
  readonly acceptsUndefined?: true;
}

export function param(name: string, optional = false): JsonParameter {
  return {
    name,
    wire: name,
    source: 'json',
    codec: codec('JsonValue', (value) => value),
    ...(optional ? { acceptsUndefined: true as const } : {}),
  };
}

export interface RemoteDescriptor {
  readonly id: string;
  readonly service: string;
  readonly namespace: string;
  readonly method: string;
  readonly invocation: { readonly kind: 'direct' };
  readonly parameters: readonly JsonParameter[];
  readonly result: StrictCodec;
}

function descriptor(
  method: RemoteMethodName,
  parameters: readonly JsonParameter[],
  result: StrictCodec,
): RemoteDescriptor {
  return {
    id: `${MAP_ADMIN_PACKAGE}#${MAP_ADMIN_NAMESPACE}/${method}`,
    service: MAP_ADMIN_SERVICE_KEY,
    namespace: MAP_ADMIN_NAMESPACE,
    method,
    invocation: { kind: 'direct' },
    parameters,
    result,
  };
}

/**
 * Every endpoint the settings page calls.
 *
 * The results are store-authored JSON; the codecs accept any JSON value except
 * where the shape is part of the contract in an obvious way (`maps` is a list,
 * `card` is text). Structural validation beyond that belongs to `MapAdmin`.
 */
export const REMOTE_DESCRIPTORS: readonly RemoteDescriptor[] = [
  descriptor('overview', [], codec('Overview', (value) => value)),
  descriptor('maps', [], codec('MapList', (value) => value)),
  descriptor('detail', [param('mapId')], codec('MapDetail', (value) => value)),
  descriptor('card', [param('mapId'), param('scope', true)], codec('MapCard', (value) => asString(value, 'card'))),
  descriptor('preview', [param('mapId'), param('view', true)], codec('MapPreview', (value) => value)),
  descriptor('planImport', [param('request')], codec('ImportPlan', (value) => value)),
  descriptor('commitImport', [param('planId')], codec('ImportResult', (value) => value)),
  descriptor('rollbackTargets', [param('mapId')], codec('RollbackTargetList', (value) => value)),
  descriptor('rollback', [param('mapId'), param('targetHash')], codec('RollbackResult', (value) => value)),
  descriptor('freeze', [param('mapId'), param('by', true)], codec('FreezeResult', (value) => value)),
  descriptor('selfcheck', [], codec('SelfCheckReport', (value) => value)),
];

export interface HostContribution {
  readonly package: string;
  readonly face: 'host';
  readonly schemas: readonly unknown[];
  readonly model: {
    readonly services: readonly unknown[];
    readonly events: readonly unknown[];
    readonly objects: readonly unknown[];
  };
  readonly invocations: readonly RemoteDescriptor[];
}

/** The payload registered on the Host `ctx.typert`. */
export function buildContribution(): HostContribution {
  return {
    package: MAP_ADMIN_PACKAGE,
    face: 'host',
    schemas: [],
    model: { services: [], events: [], objects: [] },
    invocations: REMOTE_DESCRIPTORS,
  };
}

export interface ClientContribution {
  readonly package: string;
  readonly descriptors: readonly RemoteDescriptor[];
}

/** The payload the browser mounts with `ctx.remote.$mount`. */
export function buildClientContribution(): ClientContribution {
  return { package: MAP_ADMIN_PACKAGE, descriptors: REMOTE_DESCRIPTORS };
}
