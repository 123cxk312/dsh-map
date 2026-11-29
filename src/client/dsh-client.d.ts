/**
 * Ambient types for the DSH browser plugin surface.
 *
 * The real definitions live in the installed DSH packages, which are not a
 * dependency of this repository (the client bundle is built against the host's
 * runtime table). These declarations cover only what the settings page uses, so
 * the repo typechecks without pulling the whole client stack in.
 *
 * Wire semantics that matter here:
 *
 * - A Remote namespace method resolves to `RemoteResult<T>`, never to a bare
 *   value. Carrier failures land in the error branch, so consumers branch on
 *   `ok` instead of catching.
 * - `ctx.remote.$mount(contribution)` installs the descriptors *this* bundle
 *   declares and resolves with its unmount handle.
 * - A namespace exists only as a child service (`remote.mapAdmin`), so the UI
 *   waits for it with `ctx.inject`.
 */
declare namespace DshClient {
  interface SlotRegistration {
    readonly name: string;
    readonly id?: string;
    readonly order?: number;
    readonly label?: () => string;
    readonly locale?: string;
    readonly inject?: (props: unknown) => Record<string, unknown>;
  }

  interface Slots {
    register(options: SlotRegistration, component: unknown): () => void;
    /**
     * Run the callback once the named slot is declared by its owner, and again
     * if a new owner declares it. Registering before that throws, so every
     * external contributor must wait here instead of calling `register` first.
     */
    inject(key: string, callback: () => (() => void) | void): () => void;
  }

  interface Locale {
    bind(namespace: string): (key: string) => string;
    register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void;
  }
  interface RemoteFailure {
    readonly code: string;
    readonly message: string;
    readonly details?: Record<string, unknown>;
  }

  type RemoteResult<T> =
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly error: RemoteFailure };

  /** The generated namespace: one method per descriptor, no proxy in between. */
  interface MapRemote {
    readonly overview: () => Promise<RemoteResult<import('../host/admin.ts').MapAdminOverview>>;
    readonly maps: () => Promise<RemoteResult<import('../map/types.ts').MapSummary[]>>;
    readonly detail: (mapId: string) => Promise<RemoteResult<import('../host/admin.ts').MapDetailSummary>>;
    readonly card: (mapId: string, scope?: string) => Promise<RemoteResult<string>>;
    readonly preview: (
      mapId: string,
      view?: string,
    ) => Promise<RemoteResult<import('../host/admin.ts').MapPreview>>;
    readonly planImport: (
      request: import('../host/admin.ts').ImportRequest,
    ) => Promise<RemoteResult<import('../host/admin.ts').ImportPlan>>;
    readonly commitImport: (
      planId: string,
    ) => Promise<RemoteResult<import('../host/admin-actions.ts').ImportResult>>;
    readonly rollbackTargets: (
      mapId: string,
    ) => Promise<RemoteResult<import('../host/admin.ts').RollbackTarget[]>>;
    readonly rollback: (
      mapId: string,
      targetHash: string,
    ) => Promise<RemoteResult<import('../host/admin-actions.ts').RollbackResult>>;
    readonly freeze: (
      mapId: string,
    ) => Promise<RemoteResult<{ map_id: string; hash: string; freeze_hash: string; authorization: string }>>;
    readonly selfcheck: () => Promise<RemoteResult<import('../host/admin.ts').SelfCheckReport>>;
  }

  interface RemoteService {
    $mount(contribution: {
      package: string;
      descriptors: readonly unknown[];
    }): Promise<() => Promise<void> | void>;
    $on?(event: string, listener: () => void): () => void;
  }

  interface ClientContext {
    readonly slots: Slots;
    readonly locale: Locale;
    readonly remote: RemoteService & { readonly mapAdmin?: MapRemote };
    /** Start a child fiber once the named services exist; the fiber has `dispose`. */
    inject(
      names: readonly string[],
      callback: (ctx: ClientContext) => void | (() => void),
    ): { dispose(): Promise<void> };
    effect(callback: () => () => void, label?: string): () => void;
    get?(name: string): unknown;
  }
}
