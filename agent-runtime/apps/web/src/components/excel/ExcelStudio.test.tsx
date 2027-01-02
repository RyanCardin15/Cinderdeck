import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  EXCEL_EXTERNAL_APP,
  type BenchmarkReport,
  type DebugSession,
  type DoctorResult,
  type ExcelLiveStatus,
  type MacPermissionsStatus,
  type ProbeEvent,
  type ProbeStatus,
  type WorkbookSnapshotData,
} from "@t3tools/contracts/excel";
import { Fragment, isValidElement, type ReactElement, type ReactNode } from "react";
import type { StateCreator, StoreApi } from "zustand/vanilla";

type SyncComponent = (props: Record<string, unknown>) => ReactNode;
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type RpcRequest = { readonly environmentId: string; readonly input: Record<string, unknown> };

interface HookEffect {
  readonly slot: number;
  readonly fn: () => void | (() => void);
  readonly deps: ReadonlyArray<unknown> | undefined;
}

interface ComponentInstance {
  readonly type: SyncComponent;
  readonly hooks: unknown[];
  readonly memoCache: unknown[];
  readonly cleanups: Map<number, () => void>;
  readonly storeUnsubs: Map<number, () => void>;
  readonly effectDeps: Map<number, ReadonlyArray<unknown> | undefined>;
  pendingEffects: HookEffect[];
}

interface VNode {
  readonly tag: string;
  readonly props: Record<string, unknown>;
  readonly children: ReadonlyArray<VNode | string>;
}

const runtime = vi.hoisted(() => {
  const instances = new Map<string, ComponentInstance>();
  let activeInstance: ComponentInstance | null = null;
  let hookCursor = 0;
  let rerenderCallback: (() => void) | null = null;
  let dirty = false;

  const scheduleRerender = () => {
    dirty = true;
    rerenderCallback?.();
  };

  return {
    instances,
    getActive: () => activeInstance,
    setActive: (inst: ComponentInstance | null) => {
      activeInstance = inst;
      hookCursor = 0;
    },
    nextSlot: () => {
      const idx = hookCursor;
      hookCursor += 1;
      return idx;
    },
    setRerender: (cb: (() => void) | null) => {
      rerenderCallback = cb;
    },
    scheduleRerender,
    consumeDirty: () => {
      const was = dirty;
      dirty = false;
      return was;
    },
  };
});

function depsChanged(
  prev: ReadonlyArray<unknown> | undefined,
  next: ReadonlyArray<unknown> | undefined,
): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock("react/compiler-runtime", () => ({
  c: (size: number) => {
    const inst = runtime.getActive();
    if (!inst) return new Array(size);
    if (inst.memoCache.length < size) {
      inst.memoCache.length = size;
    }
    return inst.memoCache;
  },
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = <T,>(initial: T | (() => T)) => {
    const inst = runtime.getActive();
    if (!inst) {
      const val = typeof initial === "function" ? (initial as () => T)() : initial;
      return [val, () => {}] as const;
    }
    const slot = runtime.nextSlot();
    if (!(slot in inst.hooks)) {
      inst.hooks[slot] = typeof initial === "function" ? (initial as () => T)() : initial;
    }
    const setter = (next: T | ((prev: T) => T)) => {
      const current = inst.hooks[slot] as T;
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(current) : next;
      if (!Object.is(current, resolved)) {
        inst.hooks[slot] = resolved;
        runtime.scheduleRerender();
      }
    };
    return [inst.hooks[slot] as T, setter] as const;
  };
  const useRef = <T,>(initial: T) => {
    const inst = runtime.getActive();
    if (!inst) return { current: initial };
    const slot = runtime.nextSlot();
    if (!(slot in inst.hooks)) {
      inst.hooks[slot] = { current: initial };
    }
    return inst.hooks[slot] as { current: T };
  };
  const useEffect = (fn: () => void | (() => void), deps?: ReadonlyArray<unknown>) => {
    const inst = runtime.getActive();
    if (!inst) return;
    const slot = runtime.nextSlot();
    const prevDeps = inst.effectDeps.get(slot);
    if (!inst.effectDeps.has(slot) || depsChanged(prevDeps, deps)) {
      inst.pendingEffects.push({ slot, fn, deps });
    }
  };
  const useEffectEvent = <T extends (...args: never[]) => unknown>(fn: T): T => {
    const inst = runtime.getActive();
    if (!inst) return fn;
    const slot = runtime.nextSlot();
    const holder = (inst.hooks[slot] as { fn: T } | undefined) ?? { fn };
    holder.fn = fn;
    inst.hooks[slot] = holder;
    const stable =
      (inst.hooks[slot + 10_000] as T | undefined) ??
      (((...args: never[]) => holder.fn(...args)) as T);
    inst.hooks[slot + 10_000] = stable;
    return stable;
  };
  const useSyncExternalStore = <T,>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
  ) => {
    const inst = runtime.getActive();
    const value = getSnapshot();
    if (!inst) return value;
    const slot = runtime.nextSlot();
    if (!inst.storeUnsubs.has(slot)) {
      const unsub = subscribe(() => {
        runtime.scheduleRerender();
      });
      inst.storeUnsubs.set(slot, unsub);
    }
    return value;
  };
  const useCallback = <T extends (...args: never[]) => unknown>(
    fn: T,
    deps?: ReadonlyArray<unknown>,
  ): T => {
    const inst = runtime.getActive();
    if (!inst) return fn;
    const slot = runtime.nextSlot();
    const prev = inst.hooks[slot] as
      | { fn: T; deps: ReadonlyArray<unknown> | undefined }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      inst.hooks[slot] = { fn, deps };
    }
    return (inst.hooks[slot] as { fn: T }).fn;
  };
  const useMemo = <T,>(factory: () => T, deps?: ReadonlyArray<unknown>): T => {
    const inst = runtime.getActive();
    if (!inst) return factory();
    const slot = runtime.nextSlot();
    const prev = inst.hooks[slot] as
      | { value: T; deps: ReadonlyArray<unknown> | undefined }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      inst.hooks[slot] = { value: factory(), deps };
    }
    return (inst.hooks[slot] as { value: T }).value;
  };
  const useId = () => {
    const inst = runtime.getActive();
    if (!inst) return ":r0:";
    const slot = runtime.nextSlot();
    if (!(slot in inst.hooks)) {
      inst.hooks[slot] = `:r${slot}:`;
    }
    return inst.hooks[slot] as string;
  };
  const useDebugValue = () => {};
  const useContext = () => null;
  const use = () => null;
  const mocked = {
    ...actual,
    useState,
    useRef,
    useEffect,
    useLayoutEffect: useEffect,
    useEffectEvent,
    useSyncExternalStore,
    useCallback,
    useMemo,
    useId,
    useDebugValue,
    useContext,
    use,
  };
  return {
    ...mocked,
    default: mocked,
  };
});

vi.mock("react-dom", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-dom")>()),
  createPortal: (node: ReactNode) => node,
}));

vi.mock("zustand", async (importOriginal) => {
  const actual = await importOriginal<typeof import("zustand")>();
  const { createStore } = await import("zustand/vanilla");
  const useStore = <T, U = T>(
    api: StoreApi<T>,
    selector: (state: T) => U = (s) => s as unknown as U,
  ): U => {
    const inst = runtime.getActive();
    const value = selector(api.getState());
    if (!inst) return value;
    const slot = runtime.nextSlot();
    if (!inst.storeUnsubs.has(slot)) {
      const unsub = api.subscribe(() => {
        runtime.scheduleRerender();
      });
      inst.storeUnsubs.set(slot, unsub);
    }
    return value;
  };
  const create = (<T,>(initializer?: StateCreator<T>) => {
    const makeBound = (init: StateCreator<T>) => {
      const api = createStore<T>()(init);
      const useBoundStore = <U = T,>(selector?: (state: T) => U) => useStore(api, selector);
      Object.assign(useBoundStore, api);
      return useBoundStore;
    };
    return initializer ? makeBound(initializer) : makeBound;
  }) as unknown as typeof actual.create;
  return {
    ...actual,
    create,
    useStore,
  };
});

vi.mock("gt-react", () => {
  const formatGt = (strings: TemplateStringsArray, ...values: unknown[]) => {
    let out = "";
    for (let i = 0; i < strings.length; i += 1) {
      out += strings[i] ?? "";
      if (i < values.length) {
        const v = values[i];
        if (typeof v === "object" && v !== null && !Array.isArray(v)) {
          const vals = Object.values(v as Record<string, unknown>);
          out += vals.length > 0 ? String(vals[0]) : "";
        } else {
          out += String(v ?? "");
        }
      }
    }
    return out;
  };
  const msgMock = (first: unknown, ...rest: unknown[]): unknown => {
    if (typeof first === "string") return first;
    if (Array.isArray(first)) return formatGt(first as unknown as TemplateStringsArray, ...rest);
    return (strings: TemplateStringsArray, ...values: unknown[]) => formatGt(strings, ...values);
  };
  const resolveMsg = (text: string, vars?: Record<string, unknown>) => {
    if (!vars) return text;
    let out = text;
    for (const [k, v] of Object.entries(vars)) {
      out = out.replaceAll(`{${k}}`, String(v));
    }
    return out;
  };
  return {
    T: ({ children }: { children?: ReactNode }) => children ?? null,
    Var: ({ children }: { children?: ReactNode }) => children ?? null,
    Plural: ({ n, one, children }: { n: number; one: ReactNode; children?: ReactNode }) =>
      n === 1 ? one : (children ?? null),
    msg: msgMock,
    mSource: resolveMsg,
    useGT: () => formatGt,
    useMessages: () => resolveMsg,
  };
});

vi.mock("~/components/ui/button", () => ({
  Button: ({
    children,
    variant: _variant,
    size: _size,
    render: _render,
    ...props
  }: Record<string, unknown>) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "button",
    key: null,
    props: { type: "button", ...props, children },
  }),
}));

vi.mock("~/components/ui/switch", () => ({
  Switch: ({
    checked,
    disabled,
    onCheckedChange,
    ...props
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    [key: string]: unknown;
  }) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "button",
    key: null,
    props: {
      role: "switch",
      "aria-checked": Boolean(checked),
      disabled: Boolean(disabled),
      onClick: () => {
        if (!disabled) onCheckedChange?.(!checked);
      },
      ...props,
    },
  }),
}));

vi.mock("~/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children?: ReactNode }) => children ?? null,
  TooltipTrigger: ({
    children,
    render,
  }: {
    children?: ReactNode;
    render?: ReactElement<Record<string, unknown>>;
  }) => {
    if (render && isValidElement(render)) {
      return {
        ...render,
        props: { ...(render.props as Record<string, unknown>), children },
      };
    }
    return children ?? null;
  },
  TooltipPopup: ({ children }: { children?: ReactNode }) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "span",
    key: null,
    props: { "data-tooltip-popup": true, children },
  }),
}));

vi.mock("~/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? (children ?? null) : null,
  DialogPopup: ({ children }: { children?: ReactNode }) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "div",
    key: null,
    props: { role: "dialog", children },
  }),
  DialogHeader: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogTitle: ({ children }: { children?: ReactNode }) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "h2",
    key: null,
    props: { children },
  }),
  DialogDescription: ({ children }: { children?: ReactNode }) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "p",
    key: null,
    props: { children },
  }),
  DialogPanel: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogFooter: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogClose: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogAction: ({ children, ...props }: Record<string, unknown>) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "button",
    key: null,
    props: { ...props, children },
  }),
}));

vi.mock("~/components/ui/menu", () => ({
  Menu: ({ children }: { children?: ReactNode }) => children ?? null,
  MenuTrigger: ({
    children,
    render,
  }: {
    children?: ReactNode;
    render?: ReactElement<Record<string, unknown>>;
  }) => {
    if (render && isValidElement(render)) {
      return {
        ...render,
        props: { ...(render.props as Record<string, unknown>), children },
      };
    }
    return children ?? null;
  },
  MenuPopup: ({ children }: { children?: ReactNode }) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "div",
    key: null,
    props: { role: "menu", children },
  }),
  MenuItem: ({ children, ...props }: Record<string, unknown>) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "button",
    key: null,
    props: { role: "menuitem", ...props, children },
  }),
}));

vi.mock("~/components/ui/select", () => ({
  Select: ({
    children,
    value,
    onValueChange,
  }: {
    children?: ReactNode;
    value?: unknown;
    onValueChange?: (value: unknown) => void;
  }) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "div",
    key: null,
    props: { "data-select": true, value, onValueChange, children },
  }),
  SelectTrigger: ({ children, ...props }: Record<string, unknown>) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "button",
    key: null,
    props: { ...props, children },
  }),
  SelectValue: ({ children }: { children?: ReactNode }) => children ?? null,
  SelectPopup: ({ children }: { children?: ReactNode }) => children ?? null,
  SelectItem: ({ children }: { children?: ReactNode }) => children ?? null,
}));

vi.mock("~/components/ui/badge", () => ({
  Badge: ({ children, ...props }: Record<string, unknown>) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "span",
    key: null,
    props: { "data-badge": true, ...props, children },
  }),
}));

vi.mock("~/components/ui/alert", () => ({
  Alert: ({ children }: { children?: ReactNode }) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "div",
    key: null,
    props: { role: "alert", children },
  }),
  AlertTitle: ({ children }: { children?: ReactNode }) => children ?? null,
  AlertDescription: ({ children }: { children?: ReactNode }) => children ?? null,
  AlertAction: ({ children }: { children?: ReactNode }) => children ?? null,
}));

vi.mock("~/components/ui/input", () => ({
  Input: ({ size: _size, ...props }: Record<string, unknown>) => ({
    $$typeof: Symbol.for("react.transitional.element"),
    type: "input",
    key: null,
    props,
  }),
}));

const mocks = vi.hoisted(() => ({
  open: vi.fn<(request: RpcRequest) => Promise<unknown>>(),
  discover: vi.fn<(request: RpcRequest) => Promise<unknown>>(),
  attach: vi.fn<(request: RpcRequest) => Promise<unknown>>(),
  conflicts: vi.fn<(request: RpcRequest) => Promise<unknown>>(),
  sessions: vi.fn<(request: RpcRequest) => Promise<unknown>>(),
  detach: vi.fn<(request: RpcRequest) => Promise<unknown>>(),
  read: vi.fn<(request: RpcRequest) => Promise<unknown>>(),
  command: vi.fn<(request: RpcRequest) => Promise<unknown>>(),
  probe: vi.fn<(request: RpcRequest) => Promise<unknown>>(),
  benchmark: vi.fn<(request: RpcRequest) => Promise<unknown>>(),
  permissions: vi.fn<(request: RpcRequest) => Promise<unknown>>(),
  workbook: vi.fn<(request: RpcRequest) => Promise<unknown>>(),
  doctor: vi.fn<(request: RpcRequest) => Promise<unknown>>(),
  live: vi.fn<(request: RpcRequest) => Promise<unknown>>(),
  openSystemSettings: vi.fn<(pane: string) => Promise<void>>(),
  liveStreamCalls: [] as Array<{
    readonly environmentId: string | null;
    readonly threadId: string | null;
    readonly enabled: boolean;
  }>,
  liveStreamData: {
    status: {
      running: true,
      automation: "granted",
      books: [{ name: "Budget.xlsx", path: "/tmp/Budget.xlsx", saved: true, readOnly: false }],
      selection: { book: "Budget.xlsx", sheet: "Model", address: "B2" },
      paused: false,
      changes: [],
      problem: null,
    } as ExcelLiveStatus | null,
    loaded: true,
    error: null as string | null,
    refresh: vi.fn(),
  },
  sessionsStreamData: {
    sessions: [] as ReadonlyArray<DebugSession>,
    permissions: {
      screenRecording: true,
      accessibility: true,
      helperAvailable: true,
      helperError: null,
    } as MacPermissionsStatus | null,
    loaded: true,
    error: null as string | null,
    refresh: vi.fn(),
  },
  probeStreamCalls: [] as Array<{
    readonly environmentId: string | null;
    readonly threadId: string | null;
    readonly enabled: boolean;
  }>,
  probeStreamState: null as {
    readonly status: ProbeStatus;
    readonly events: ReadonlyArray<ProbeEvent>;
  } | null,
  canOperate: true,
  isLocalEnvironment: true,
  externalAppProfiles: null as unknown[] | null,
}));

vi.mock("~/state/excel", () => ({
  excelEnvironment: {
    open: "open",
    discover: "discover",
    attach: "attach",
    conflicts: "conflicts",
    sessions: "sessions",
    detach: "detach",
    read: "read",
    command: "command",
    probe: "probe",
    benchmark: "benchmark",
    permissions: "permissions",
    workbook: "workbook",
    doctor: "doctor",
    live: "live",
  },
  useExcelCanOperate: () => mocks.canOperate,
  useIsLocalExcelEnvironment: () => mocks.isLocalEnvironment,
  useExcelLiveStream: (
    environmentId: string | null,
    threadId: string | null = null,
    enabled = true,
  ) => {
    mocks.liveStreamCalls.push({ environmentId, threadId, enabled });
    if (!enabled) {
      return {
        status: null,
        loaded: false,
        error: null,
        refresh: mocks.liveStreamData.refresh,
      };
    }
    return mocks.liveStreamData;
  },
  useExcelSessionsStream: () => mocks.sessionsStreamData,
  useExcelProbeStream: (
    environmentId: string | null,
    threadId: string | null = null,
    enabled = true,
  ) => {
    mocks.probeStreamCalls.push({ environmentId, threadId, enabled });
    if (!enabled || !mocks.probeStreamState) {
      return {
        state: null,
        status: null,
        events: [],
        diagnostics: null,
        loaded: false,
        error: null,
        refresh: () => {},
      };
    }
    return {
      state: mocks.probeStreamState,
      status: mocks.probeStreamState.status,
      events: mocks.probeStreamState.events,
      diagnostics: null,
      loaded: true,
      error: null,
      refresh: () => {},
    };
  },
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (
    name:
      | "open"
      | "discover"
      | "attach"
      | "conflicts"
      | "sessions"
      | "detach"
      | "read"
      | "command"
      | "probe"
      | "benchmark"
      | "permissions"
      | "workbook"
      | "doctor"
      | "live",
  ) => mocks[name],
}));

vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  squashAtomCommandFailure: (failure: { readonly cause: unknown }) => failure.cause,
}));

vi.mock("~/localApi", () => ({
  readLocalApi: () => ({
    shell: {
      openSystemSettings: mocks.openSystemSettings,
      openExternal: vi.fn(),
    },
  }),
}));

vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: (selector?: (s: { externalAppProfiles: unknown[] }) => unknown) => {
    const state = {
      externalAppProfiles: mocks.externalAppProfiles ?? [{ ...EXCEL_EXTERNAL_APP, enabled: true }],
    };
    return selector ? selector(state) : state;
  },
}));

vi.mock("~/composerHandleContext", () => ({
  useComposerHandleContext: () => ({ current: { focusAtEnd: vi.fn() } }),
}));

vi.mock("~/lib/observeResize", () => ({
  observeResize: () => () => {},
}));

import { useComposerDraftStore } from "~/composerDraftStore";

import { ExcelConsolePanel } from "./ExcelConsolePanel";
import { ExcelDoctorSheet, settingsPaneForUrl, snippetTargetFromSetup } from "./ExcelDoctorSheet";
import { ExcelPanel } from "./ExcelPanel";
import { ExcelPerformanceDashboard } from "./ExcelPerformanceDashboard";
import { ExcelProbeSetupWizard } from "./ExcelProbeSetupWizard";
import { selectThreadExcelUiState, useExcelSessionStore } from "./excelSessionStore";
import { ExcelTelemetryPanel } from "./ExcelTelemetryPanel";
import {
  computeNextPollDelay,
  ExcelWindowViewport,
  isReleaseControlShortcut,
  isSessionMissing,
  resolveViewportShortcutKey,
} from "./ExcelWindowViewport";
import { A1_REFERENCE_RE, ExcelWorkbookPanel } from "./ExcelWorkbookPanel";
import { useExcelStudioStore } from "./useExcelStudioStore";

class FakeEventTarget {
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  scrollLeft = 0;
  scrollTop = 0;
  focus = vi.fn();
  getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100 }) as DOMRect;
  addEventListener(type: string, fn: (event: unknown) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: (event: unknown) => void) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string, event: unknown) {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(event);
    }
  }
}

function mount(initialElement: ReactElement, refBindings?: ReadonlyMap<string, unknown>) {
  let rootElement = initialElement;
  let tree: VNode | null = null;
  const visitedPaths = new Set<string>();
  const refTargets = new Map<string, unknown>(refBindings);

  function expand(node: ReactNode, path: string): Array<VNode | string> {
    if (node === null || node === undefined || typeof node === "boolean") return [];
    if (typeof node === "string" || typeof node === "number") return [String(node)];
    if (Array.isArray(node)) {
      const out: Array<VNode | string> = [];
      for (let i = 0; i < node.length; i += 1) {
        const child = node[i] as ReactNode;
        const keyPart =
          isValidElement(child) && child.key !== null ? `k:${String(child.key)}` : String(i);
        out.push(...expand(child, `${path}.${keyPart}`));
      }
      return out;
    }
    if (!isValidElement(node)) return [];
    if (node.type === Fragment) {
      return expand((node.props as { children?: ReactNode }).children, `${path}.F`);
    }
    if (typeof node.type === "function") {
      const Component = node.type as SyncComponent;
      const instKey = `${path}:${Component.name || "anon"}`;
      visitedPaths.add(instKey);
      let inst = runtime.instances.get(instKey);
      if (!inst || inst.type !== Component) {
        inst = {
          type: Component,
          hooks: [],
          memoCache: [],
          cleanups: new Map(),
          storeUnsubs: new Map(),
          effectDeps: new Map(),
          pendingEffects: [],
        };
        runtime.instances.set(instKey, inst);
      }
      inst.pendingEffects = [];
      runtime.setActive(inst);
      let rendered: ReactNode;
      try {
        rendered = Component(node.props as Record<string, unknown>);
      } finally {
        runtime.setActive(null);
      }
      return expand(rendered, instKey);
    }
    if (typeof node.type === "string") {
      const props = (node.props ?? {}) as Record<string, unknown>;
      // Attach ref callbacks or ref objects when a fake DOM node is bound for this tag.
      const refProp = props.ref;
      const boundTarget = refTargets.get(node.type);
      if (refProp && boundTarget !== undefined) {
        if (typeof refProp === "function") {
          (refProp as (el: unknown) => void)(boundTarget);
        } else if (typeof refProp === "object" && "current" in refProp) {
          (refProp as { current: unknown }).current = boundTarget;
        }
      }
      const children = expand(props.children as ReactNode, `${path}.${node.type}`);
      return [{ tag: node.type, props, children }];
    }
    return [];
  }

  function renderOnce() {
    visitedPaths.clear();
    const expanded = expand(rootElement, "root");
    tree = { tag: "root", props: {}, children: expanded };

    // Tear down unmounted instances.
    for (const [key, inst] of runtime.instances.entries()) {
      if (!visitedPaths.has(key)) {
        for (const cleanup of inst.cleanups.values()) cleanup();
        for (const unsub of inst.storeUnsubs.values()) unsub();
        runtime.instances.delete(key);
      }
    }

    // Flush effects for mounted instances.
    for (const inst of runtime.instances.values()) {
      const queued = inst.pendingEffects;
      inst.pendingEffects = [];
      for (const eff of queued) {
        inst.cleanups.get(eff.slot)?.();
        inst.cleanups.delete(eff.slot);
        inst.effectDeps.set(eff.slot, eff.deps);
        const cleanup = eff.fn();
        if (typeof cleanup === "function") {
          inst.cleanups.set(eff.slot, cleanup);
        }
      }
    }
  }

  function settleSync() {
    let guard = 0;
    do {
      runtime.consumeDirty();
      renderOnce();
      guard += 1;
    } while (runtime.consumeDirty() && guard < 10);
  }

  async function flush() {
    for (let i = 0; i < 20; i += 1) {
      await Promise.resolve();
      if (runtime.consumeDirty()) {
        settleSync();
      }
    }
  }

  runtime.setRerender(() => {
    // Coalesce state updates triggered during async work; flush() / renderOnce() applies them.
  });

  settleSync();

  const textOf = (node: VNode | string): string =>
    typeof node === "string" ? node : node.children.map(textOf).join("");

  const findAll = (predicate: (n: VNode) => boolean, node: VNode | null = tree): VNode[] => {
    if (!node) return [];
    const results: VNode[] = [];
    if (predicate(node)) results.push(node);
    for (const child of node.children) {
      if (typeof child !== "string") {
        results.push(...findAll(predicate, child));
      }
    }
    return results;
  };

  const findButton = (label: string): VNode => {
    const match = findAll(
      (n) =>
        (n.tag === "button" || n.props.role === "switch") &&
        (textOf(n).trim() === label || n.props["aria-label"] === label),
    )[0];
    if (!match) {
      throw new Error(`Missing button "${label}" in:\n${textOf(tree!)}`);
    }
    return match;
  };

  const click = async (node: VNode) => {
    const handler = node.props.onClick as ((e: Record<string, unknown>) => unknown) | undefined;
    if (!handler) throw new Error(`Node <${node.tag}> has no onClick handler`);
    if (node.props.disabled) return;
    handler({ preventDefault: () => {}, stopPropagation: () => {} });
    settleSync();
    await flush();
    settleSync();
  };

  const unmount = () => {
    for (const inst of runtime.instances.values()) {
      for (const cleanup of inst.cleanups.values()) cleanup();
      for (const unsub of inst.storeUnsubs.values()) unsub();
    }
    runtime.instances.clear();
    runtime.setRerender(null);
  };

  return {
    get text() {
      return tree ? textOf(tree) : "";
    },
    get tree() {
      return tree!;
    },
    textOf,
    findAll,
    findButton,
    click,
    settleSync,
    flush,
    rerender: (next: ReactElement) => {
      rootElement = next;
      settleSync();
    },
    unmount,
  };
}

const ref = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread-studio"));
const success = <T,>(value: T) => ({ _tag: "Success" as const, value });
const failure = (cause: unknown) => ({ _tag: "Failure" as const, cause });

const sampleSnapshot: WorkbookSnapshotData = {
  workbookName: "Q4-Forecast.xlsx",
  host: "Excel",
  platform: "Mac",
  excelApiVersion: "1.18",
  calculationMode: "Automatic",
  activeSheet: "Summary",
  sheets: [
    {
      id: "s1",
      name: "Summary",
      visibility: "Visible",
      usedRangeAddress: "A1:C3",
      rowCount: 3,
      columnCount: 3,
    },
    {
      id: "s2",
      name: "Inputs",
      visibility: "Visible",
      usedRangeAddress: "A1:B2",
      rowCount: 2,
      columnCount: 2,
    },
  ],
  selection: {
    address: "Summary!A1:C2",
    sheetName: "Summary",
    rowCount: 2,
    columnCount: 3,
    values: [
      ["Metric", "Actual", "Ratio"],
      ["Revenue", 1200, "#DIV/0!"],
    ],
    formulas: [
      ["Metric", "Actual", "Ratio"],
      ["Revenue", "1200", "=B2/0"],
    ],
  },
  tables: [{ id: "t1", name: "RevenueTable", sheetName: "Summary", address: "A1:C2", rowCount: 1 }],
  namedItems: [
    { name: "TargetMargin", scope: "Workbook", formula: "=Summary!$B$2", value: "1200" },
    {
      name: "SheetRate",
      scope: "Worksheet",
      sheetName: "Inputs",
      formula: "=Inputs!$B$1",
      value: "0.25",
    },
  ],
  capturedAt: 1700000000000,
};

const sampleDoctor: DoctorResult = {
  checkedAt: "2026-10-05T12:00:00Z",
  excel: {
    installed: true,
    path: "/Applications/Microsoft Excel.app",
    version: "16.90",
    build: "24101387",
    isAppStore: true,
    runningPids: [],
    developerExtras: false,
  },
  permissions: { screenRecording: true, accessibility: true },
  sideloads: [
    {
      fileName: "old-addin.xml",
      path: "/Users/dev/wef/old-addin.xml",
      managedByCinderdeck: true,
      stale: true,
      report: {
        file: "/Users/dev/wef/old-addin.xml",
        kind: "xml",
        valid: true,
        displayName: "Legacy Add-in",
        issues: [],
      },
    },
    {
      fileName: "ext-addin.xml",
      path: "/Users/dev/wef/ext-addin.xml",
      managedByCinderdeck: false,
      report: {
        file: "/Users/dev/wef/ext-addin.xml",
        kind: "xml",
        valid: true,
        displayName: "External Add-in",
        issues: [],
      },
    },
  ],
  projectManifests: [
    {
      file: "/repo/manifest.xml",
      kind: "xml",
      valid: true,
      displayName: "Forecast Studio",
      issues: [],
    },
  ],
  cache: { totalBytes: 2_097_152, fileCount: 42, accessBlocked: false },
  checks: [
    {
      id: "inspector",
      title: "Web Inspector disabled",
      status: "warn",
      summary: "OfficeWebAddinDeveloperExtras is off.",
      commandHint: "defaults write com.microsoft.Excel OfficeWebAddinDeveloperExtras -bool true",
    },
  ],
};

const sampleProbeStatus: ProbeStatus = {
  armed: true,
  listening: true,
  port: 47823,
  unavailable: null,
  clients: [
    {
      id: "c1",
      page: "taskpane.html",
      title: "Forecast Add-in",
      office: "Excel Mac",
      connected: true,
      firstSeen: 1000,
      lastSeen: 2000,
      pendingSyncs: 0,
      pendingRequests: 0,
      loadedAfterMs: 120,
      droppedEvents: 0,
    },
  ],
  nextSequence: 5,
  dropped: 0,
  summary: {
    runs: { count: 2, total: 140, min: 60, p50: 70, p95: 80, p99: 80, max: 80, mean: 70 },
    syncs: { count: 4, total: 120, min: 20, p50: 30, p95: 40, p99: 40, max: 40, mean: 30 },
    syncFailures: 0,
    requests: { count: 1, total: 50, min: 50, p50: 50, p95: 50, p99: 50, max: 50, mean: 50 },
    requestFailures: 0,
    resources: 2,
    transferBytes: 4096,
    errors: 1,
    warnings: 0,
    jank: { count: 1, total: 150, min: 150, p50: 150, p95: 150, p99: 150, max: 150, mean: 150 },
    measures: [],
    process: null,
  },
};

const baseReport: BenchmarkReport = {
  id: "run-base",
  name: "Baseline Run",
  state: "completed",
  createdAt: 1700000000000,
  finishedAt: 1700000010000,
  progress: { iteration: 5, iterations: 5, step: "" },
  target: { app: "Excel", title: "Book1" },
  clients: 1,
  iterations: 5,
  warmup: 1,
  region: null,
  paintMeasured: true,
  processesMeasured: 1,
  steps: [
    {
      label: "Recalc",
      samples: 5,
      timedOut: 0,
      duration: {
        count: 5,
        total: 500,
        min: 90,
        p50: 100,
        p95: 120,
        p99: 130,
        max: 130,
        mean: 100,
      },
      firstPaint: null,
      syncs: { count: 5, total: 5, min: 1, p50: 1, p95: 1, p99: 1, max: 1, mean: 1 },
      syncTime: { count: 5, total: 100, min: 20, p50: 20, p95: 20, p99: 20, max: 20, mean: 20 },
      requests: { count: 5, total: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 },
      requestTime: { count: 5, total: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 },
      transferBytes: { count: 5, total: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 },
      errors: 0,
      jankMax: { count: 0, total: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 },
      cpuAverage: null,
      memoryPeak: null,
      memoryDelta: null,
      measures: [],
    },
  ],
  samples: [],
  warnings: [],
  error: null,
  comparison: null,
};

let activeMount: ReturnType<typeof mount> | null = null;
let fakeWindow: FakeEventTarget;
let fakeDocument: FakeEventTarget & { visibilityState: string };

beforeEach(() => {
  fakeWindow = new FakeEventTarget();
  fakeDocument = Object.assign(new FakeEventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("document", fakeDocument);
  vi.stubGlobal("navigator", {
    clipboard: {
      writeText: vi.fn().mockResolvedValue(undefined),
    },
  });

  useExcelStudioStore.setState({ byThread: {} });
  useExcelSessionStore.setState({ byThreadKey: {} });
  useComposerDraftStore.getState().setPrompt(ref, "");

  mocks.open.mockReset();
  mocks.discover.mockReset();
  mocks.attach.mockReset();
  mocks.conflicts.mockReset();
  mocks.sessions.mockReset().mockResolvedValue(success([]));
  mocks.detach.mockReset();
  mocks.permissions.mockReset().mockResolvedValue(
    success({
      screenRecording: true,
      accessibility: true,
      helperAvailable: true,
      helperError: null,
    }),
  );
  mocks.probe
    .mockReset()
    .mockResolvedValue(success({ status: sampleProbeStatus, events: [], setup: null }));
  mocks.benchmark.mockReset().mockResolvedValue(success({ report: null, reports: [] }));
  mocks.workbook
    .mockReset()
    .mockResolvedValue(success({ ok: true, clientId: "c1", durationMs: 12, clients: [] }));
  mocks.doctor.mockReset().mockResolvedValue(success(sampleDoctor));
  mocks.live.mockReset().mockImplementation(async ({ input }) => {
    if (input.action === "sheets") {
      return success({
        sheets: [
          { name: "Model", used: "A1:D10", visible: true, protected: false },
          { name: "Assumptions", used: "A1:C5", visible: true, protected: false },
        ],
      });
    }
    if (input.action === "range") {
      return success({
        range: {
          book: String(input.book ?? "Budget.xlsx"),
          sheet: String(input.sheet ?? "Model"),
          address: "A1:D10",
          row: Number(input.row ?? 1),
          column: Number(input.column ?? 1),
          cells: [
            ["Metric", "FY26", "FY27"],
            ["Revenue", "=C2*0.9", 1000],
            ["Costs", 400, 450],
          ],
          values: [
            ["Metric", "FY26", "FY27"],
            ["Revenue", 900, 1000],
            ["Costs", 400, 450],
          ],
          text: [
            ["Metric", "FY26", "FY27"],
            ["Revenue", "$900", "$1,000"],
            ["Costs", "$400", "$450"],
          ],
        },
      });
    }
    return success({});
  });
  mocks.command.mockReset().mockResolvedValue(success({ ok: true, text: "[e1] Button Recalc" }));
  mocks.openSystemSettings.mockReset().mockResolvedValue(undefined);
  mocks.liveStreamCalls.length = 0;
  mocks.liveStreamData.status = {
    running: true,
    automation: "granted",
    books: [{ name: "Budget.xlsx", path: "/tmp/Budget.xlsx", saved: true, readOnly: false }],
    selection: { book: "Budget.xlsx", sheet: "Model", address: "B2" },
    paused: false,
    changes: [],
    problem: null,
  };
  mocks.liveStreamData.loaded = true;
  mocks.liveStreamData.error = null;
  mocks.liveStreamData.refresh.mockReset();
  mocks.read.mockReset().mockResolvedValue(
    success({
      session: {
        sessionId: "s-app",
        endpoint: "mac://local",
        target: {
          id: "mac:1:1",
          app: "Microsoft Excel",
          bundleId: "com.microsoft.Excel",
          title: "Book1.xlsx",
          url: "com.microsoft.Excel",
          type: "mac-window",
        },
        state: "connected",
        paused: false,
      },
      events: [],
      nextSequence: 0,
      dropped: 0,
      image: "aGVsbG8=",
      imageUnavailable: false,
      imageSequence: 1,
      callFrames: [],
    }),
  );
  mocks.sessionsStreamData.sessions = [];
  mocks.sessionsStreamData.permissions = {
    screenRecording: true,
    accessibility: true,
    helperAvailable: true,
    helperError: null,
  };
  mocks.sessionsStreamData.error = null;
  mocks.probeStreamCalls.length = 0;
  mocks.probeStreamState = null;
  mocks.canOperate = true;
  mocks.isLocalEnvironment = true;
  mocks.externalAppProfiles = null;
});

afterEach(() => {
  activeMount?.unmount();
  activeMount = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Excel Studio panels", () => {
  it("ExcelWorkbookPanel inspects snapshot, toggles formulas, highlights errors, reads worksheet-scoped named items, honors Auto client, and stages range prompts", async () => {
    const twoClients = [
      sampleProbeStatus.clients[0]!,
      { ...sampleProbeStatus.clients[0]!, id: "c2", title: "Secondary Pane" },
    ];
    mocks.workbook.mockImplementation(async ({ input }) => {
      if (input.action === "snapshot") {
        return success({
          ok: true,
          clientId: (input.clientId as string | undefined) ?? "c1",
          durationMs: 18,
          clients: twoClients,
          snapshot: sampleSnapshot,
        });
      }
      if (input.action === "readRange") {
        return success({
          ok: true,
          clientId: "c1",
          durationMs: 11,
          clients: twoClients,
          range: {
            address: input.name ? "Inputs!B1" : "Inputs!A1:B2",
            rowCount: 1,
            columnCount: 1,
            values: [[1200]],
            formulas: [["=1200"]],
          },
        });
      }
      return success({ ok: true, clientId: "c1", durationMs: 5, clients: twoClients });
    });

    activeMount = mount(<ExcelWorkbookPanel threadRef={ref} visible onOpenDoctor={() => {}} />);
    await activeMount.flush();

    expect(activeMount.text).toContain("Q4-Forecast.xlsx");
    expect(activeMount.text).toContain("#DIV/0!");
    expect(activeMount.text).toContain("RevenueTable");

    // Toggle to Formulas view
    await activeMount.click(activeMount.findButton("Formulas"));
    expect(activeMount.text).toContain("=B2/0");

    // Send range to agent stages prompt in composer
    await activeMount.click(activeMount.findButton("Send to agent"));
    expect(useComposerDraftStore.getState().getComposerDraft(ref)?.prompt).toContain(
      "Summary!A1:C2",
    );

    // Click second sheet tab -> calls readRange
    const inputsTab = activeMount.findAll(
      (n) =>
        n.tag === "button" && n.props.role === "tab" && activeMount!.textOf(n).includes("Inputs"),
    )[0]!;
    await activeMount.click(inputsTab);
    expect(mocks.workbook).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ action: "readRange", sheetName: "Inputs" }),
      }),
    );

    // Open Named Ranges and click worksheet-scoped item -> passes sheetName
    const namesToggle = activeMount.findAll(
      (n) => n.tag === "button" && activeMount!.textOf(n).includes("Named Ranges"),
    )[0]!;
    await activeMount.click(namesToggle);
    const sheetRateBtn = activeMount.findAll(
      (n) => n.tag === "button" && activeMount!.textOf(n).includes("SheetRate"),
    )[0]!;
    await activeMount.click(sheetRateBtn);
    expect(mocks.workbook).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          action: "readRange",
          name: "SheetRate",
          sheetName: "Inputs",
        }),
      }),
    );

    // Client switcher selects c2 then reverts to Auto client ("") -> null without clientId
    const clientSelect = activeMount.findAll(
      (n) =>
        n.props["data-select"] === true &&
        activeMount!.findAll((c) => c.props["aria-label"] === "Add-in client", n).length > 0,
    )[0]!;
    const onValueChange = clientSelect.props.onValueChange as (value: string) => void;
    onValueChange("c2");
    await activeMount.flush();
    expect(mocks.workbook.mock.calls.at(-1)?.[0].input.clientId).toBe("c2");

    onValueChange("");
    await activeMount.flush();
    expect(mocks.workbook.mock.calls.at(-1)?.[0].input).not.toHaveProperty("clientId");

    // Verify A1 regex matches server notation including quoted sheets, whole columns/rows
    expect(A1_REFERENCE_RE.test("Sheet1!A1:C10")).toBe(true);
    expect(A1_REFERENCE_RE.test("'Q4 Forecast'!$B$2:$D$9")).toBe(true);
    expect(A1_REFERENCE_RE.test("A:C")).toBe(true);
    expect(A1_REFERENCE_RE.test("1:20")).toBe(true);
    expect(A1_REFERENCE_RE.test("TargetMargin")).toBe(false);
  });

  it("ExcelConsolePanel filters logs, resets clear cursor across resetEpoch, stages error fixes, and executes REPL with history", async () => {
    const events: ProbeEvent[] = [
      {
        sequence: 1,
        client: "c1",
        kind: "console",
        level: "info",
        start: 1700000001000,
        detail: "Add-in ready",
      },
      {
        sequence: 2,
        client: "c1",
        kind: "error",
        level: "error",
        start: 1700000002000,
        site: "calc.ts:91",
        detail: "Range not found",
        debug: {
          code: "ItemNotFound",
          message: "Worksheet missing",
          statement: "sheets.getItem('Bad')",
        },
      },
    ];
    useExcelStudioStore.getState().appendProbeEvents(ref, events, 2, true);

    mocks.workbook.mockResolvedValue(
      success({
        ok: true,
        clientId: "c1",
        durationMs: 14,
        clients: [],
        evalResult: {
          resultType: "object",
          preview: '{"sheet":"Summary"}',
          value: { sheet: "Summary" },
          durationMs: 14,
        },
      }),
    );

    activeMount = mount(<ExcelConsolePanel threadRef={ref} visible onOpenDoctor={() => {}} />);
    await activeMount.flush();

    expect(
      useExcelStudioStore.getState().byThread[`${ref.environmentId}:${ref.threadId}`]?.unreadErrors,
    ).toBe(0);
    expect(activeMount.text).toContain("Add-in ready");
    expect(activeMount.text).toContain("ItemNotFound");

    // Filter to Errors only
    await activeMount.click(activeMount.findButton("Errors"));
    expect(activeMount.text).not.toContain("Add-in ready");
    expect(activeMount.text).toContain("ItemNotFound");

    // Stage error fix prompt
    await activeMount.click(activeMount.findButton("Ask agent to fix"));
    expect(useComposerDraftStore.getState().getComposerDraft(ref)?.prompt).toContain(
      "ItemNotFound",
    );

    // Execute REPL expression
    const textarea = activeMount.findAll(
      (n) => n.tag === "textarea" && n.props["aria-label"] === "REPL expression",
    )[0]!;
    (textarea.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "return { sheet: 'Summary' };" },
    });
    activeMount.settleSync();
    await activeMount.click(activeMount.findButton("Run REPL code"));
    expect(mocks.workbook).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          action: "eval",
          mode: "excel",
          code: "return { sheet: 'Summary' };",
        }),
      }),
    );
    expect(activeMount.text).toContain('"Summary"');

    // Clear console view, then simulate collector reset -> new seq 1 event must appear
    await activeMount.click(activeMount.findButton("All"));
    await activeMount.click(activeMount.findButton("Clear console view"));
    expect(activeMount.text).not.toContain("Add-in ready");

    useExcelStudioStore.getState().appendProbeEvents(
      ref,
      [
        {
          sequence: 1,
          client: "c2",
          kind: "console",
          level: "info",
          start: 1700000009000,
          detail: "Post-reset log",
        },
      ],
      1,
      false,
    );
    activeMount.settleSync();
    expect(activeMount.text).toContain("Post-reset log");
  });

  it("ExcelTelemetryPanel renders Office.js batching health, waterfalls, and network filters", async () => {
    const events: ProbeEvent[] = [
      {
        sequence: 1,
        client: "c1",
        kind: "run",
        run: 1,
        start: 1000,
        end: 1400,
        site: "sync.ts:10",
      },
      {
        sequence: 2,
        client: "c1",
        kind: "sync",
        run: 1,
        start: 1010,
        end: 1110,
        actions: { total: 1, reads: 1, writes: 0, methods: 0, loadAll: 1, top: [] },
      },
      {
        sequence: 3,
        client: "c1",
        kind: "sync",
        run: 1,
        start: 1120,
        end: 1220,
        actions: { total: 1, reads: 1, writes: 0, methods: 0, loadAll: 0, top: [] },
      },
      {
        sequence: 4,
        client: "c1",
        kind: "sync",
        run: 1,
        start: 1230,
        end: 1380,
        actions: { total: 1, reads: 1, writes: 0, methods: 0, loadAll: 0, top: [] },
      },
      {
        sequence: 5,
        client: "c1",
        kind: "fetch",
        start: 1500,
        end: 1620,
        name: "POST /api/model",
        status: 200,
        bytes: 1024,
      },
      {
        sequence: 6,
        client: "c1",
        kind: "fetch",
        start: 1650,
        end: 1700,
        name: "GET /api/broken",
        status: 500,
        ok: false,
      },
    ];
    useExcelStudioStore.getState().appendProbeEvents(ref, events, 6, false);

    activeMount = mount(<ExcelTelemetryPanel threadRef={ref} visible onOpenDoctor={() => {}} />);
    await activeMount.flush();

    expect(activeMount.text).toContain("Office.js Batching Health");
    expect(activeMount.text).toContain("Multiple context.sync() calls inside one Excel.run");
    expect(activeMount.text).toContain("/api/model");
    expect(activeMount.text).toContain("/api/broken");

    await activeMount.click(activeMount.findButton("Failed"));
    expect(activeMount.text).not.toContain("/api/model");
    expect(activeMount.text).toContain("/api/broken");

    await activeMount.click(activeMount.findButton("Ask agent to optimize"));
    expect(useComposerDraftStore.getState().getComposerDraft(ref)?.prompt).toContain(
      "sync-in-loop",
    );
  });

  it("ExcelDoctorSheet handles MAS guard, System Settings IPC, two-step sideload overwrite, cache clear, External tooltip, and probe patch warnings", async () => {
    mocks.doctor.mockResolvedValue(
      success({
        ...sampleDoctor,
        checks: [
          {
            id: "screen-recording",
            title: "Screen Recording needed",
            status: "error",
            summary: "Enable Screen Recording for Cinderdeck.",
            settingsUrl:
              "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
          },
        ],
      }),
    );
    mocks.probe.mockImplementation(async ({ input }) => {
      if (input.action === "setup") {
        return success({
          status: sampleProbeStatus,
          events: [],
          setup: {
            projectRoot: "/repo",
            bundler: "unknown",
            framework: "next",
            configFile: "/repo/next.config.js",
            entryFiles: ["/repo/pages/_app.tsx"],
            manifests: ["/repo/manifest.xml"],
            proxyConfigured: false,
            loaderInstalled: false,
            proxySnippet: "proxy",
            loaderSnippet: "loader",
            instructions: "Apply patches",
            warnings: ["next.config.js was modified since inspection"],
            patches: [
              {
                id: "patch-proxy",
                file: "/repo/next.config.js",
                kind: "proxy",
                diff: "+ rewrites",
                beforeSha256: "abc123",
              },
            ],
          },
        });
      }
      if (input.action === "applySetup") {
        return success({
          status: sampleProbeStatus,
          events: [],
          setup: {
            projectRoot: "/repo",
            bundler: "unknown",
            framework: "next",
            configFile: "/repo/next.config.js",
            entryFiles: ["/repo/pages/_app.tsx"],
            manifests: [],
            proxyConfigured: false,
            loaderInstalled: false,
            proxySnippet: "proxy",
            loaderSnippet: "loader",
            instructions: "Apply patches",
            warnings: ["Refused stale patch for next.config.js"],
            patches: [],
          },
          applied: [
            {
              id: "patch-proxy",
              file: "/repo/next.config.js",
              kind: "proxy",
              diff: "+ rewrites",
              beforeSha256: "abc123",
              applied: false,
            },
          ],
        });
      }
      return success({ status: sampleProbeStatus, events: [], setup: null });
    });

    activeMount = mount(
      <ExcelDoctorSheet open onOpenChange={() => {}} threadRef={ref} workspaceRoot="/repo" />,
    );
    await activeMount.flush();

    // MAS Excel banner + disabled Web Inspector switch + External tooltip (no native title)
    expect(activeMount.text).toContain("Mac App Store Excel detected");
    expect(activeMount.text).toContain("Forecast Studio");
    expect(activeMount.text).toContain("Added outside Cinderdeck");
    const masSwitch = activeMount.findButton("Enable Web Inspector for Excel");
    expect(masSwitch.props.disabled).toBe(true);

    // No raw x-apple.systempreferences anchor; clicking Settings calls localApi.shell.openSystemSettings
    expect(activeMount.findAll((n) => n.tag === "a")).toHaveLength(0);
    await activeMount.click(activeMount.findButton("Settings"));
    expect(mocks.openSystemSettings).toHaveBeenCalledWith("screen-recording");

    // Switch to standalone Office build -> toggle Web Inspector enables inspector.enable
    const standaloneDoctor: DoctorResult = {
      ...sampleDoctor,
      excel: { ...sampleDoctor.excel, isAppStore: false },
    };
    mocks.doctor.mockResolvedValue(success(standaloneDoctor));
    await activeMount.click(activeMount.findButton("Re-check"));
    await activeMount.click(activeMount.findButton("Enable Web Inspector for Excel"));
    expect(mocks.doctor).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ action: "fix", fixId: "inspector.enable" }),
      }),
    );

    // Two-step sideload overwrite: first Sideload omits replace, blocked="exists" prompts Overwrite existing
    await activeMount.click(activeMount.findButton("Sideload"));
    expect(mocks.doctor.mock.calls.at(-1)?.[0].input).toMatchObject({
      action: "fix",
      fixId: "sideload.add",
      manifestPath: "/repo/manifest.xml",
    });
    expect(mocks.doctor.mock.calls.at(-1)?.[0].input).not.toHaveProperty("replace");

    mocks.doctor.mockResolvedValueOnce(
      success({
        ...standaloneDoctor,
        fixResult: {
          ok: false,
          fixId: "sideload.add",
          message: "manifest.xml already exists in Excel wef folder.",
          blocked: "exists",
          restartRequired: false,
        },
      }),
    );
    await activeMount.click(activeMount.findButton("Sideload"));
    expect(activeMount.text).toContain("Overwrite existing");
    await activeMount.click(activeMount.findButton("Overwrite existing"));
    expect(mocks.doctor).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          action: "fix",
          fixId: "sideload.add",
          manifestPath: "/repo/manifest.xml",
          replace: true,
        }),
      }),
    );

    // Two-step WebKit cache clear
    await activeMount.click(activeMount.findButton("Clear cache"));
    await activeMount.click(activeMount.findButton("Confirm clear cache"));
    expect(mocks.doctor).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ action: "fix", fixId: "cache.clear" }),
      }),
    );

    // Probe auto-patcher surfaces setup.warnings and refused-patch warning as error
    await activeMount.click(activeMount.findButton("Inspect project"));
    expect(activeMount.text).toContain("next.config.js was modified since inspection");
    expect(activeMount.text).toContain("Apply patches (1)");
    await activeMount.click(activeMount.findButton("Apply patches (1)"));
    expect(mocks.probe).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          action: "applySetup",
          patchIds: ["patch-proxy"],
          expect: [{ id: "patch-proxy", sha256: "abc123" }],
        }),
      }),
    );
    expect(activeMount.text).toContain("Refused stale patch for next.config.js");

    // Helper coverage
    expect(settingsPaneForUrl("x-apple.systempreferences:x?Privacy_Accessibility")).toBe(
      "accessibility",
    );
    expect(settingsPaneForUrl("x-apple.systempreferences:x?Privacy_AllFiles")).toBe(
      "full-disk-access",
    );
    expect(
      snippetTargetFromSetup({
        projectRoot: "/repo",
        bundler: "unknown",
        framework: "rspack",
        configFile: null,
        entryFiles: [],
        manifests: [],
        proxyConfigured: false,
        loaderInstalled: false,
        proxySnippet: "",
        loaderSnippet: "",
        instructions: "",
      }),
    ).toBe("webpack");
  });

  it("ExcelPerformanceDashboard disables runner without sessionId, launches benchmark, pins baseline, disables Tag/Delete while running, and expands bundlers", async () => {
    const runningReport: BenchmarkReport = { ...baseReport, id: "run-live", state: "running" };
    mocks.benchmark.mockImplementation(async ({ input }) => {
      if (input.action === "list") {
        return success({
          report: null,
          reports: [
            {
              id: "run-base",
              name: "Baseline Run",
              state: "completed",
              createdAt: 1700000000000,
              iterations: 5,
              steps: [{ label: "Recalc", p50: 100, p95: 120, p99: 130 }],
              regressions: 0,
              improvements: 0,
            },
            {
              id: "run-live",
              name: "Live Run",
              state: "running",
              createdAt: 1700000005000,
              iterations: 5,
              steps: [],
              regressions: 0,
              improvements: 0,
            },
          ],
        });
      }
      if (input.action === "start") {
        return success({ report: baseReport, reports: [] });
      }
      if (input.action === "get") {
        return success({
          report: input.runId === "run-live" ? runningReport : baseReport,
          reports: [],
        });
      }
      return success({ report: null, reports: [] });
    });

    // Without sessionId, Run benchmark is disabled
    activeMount = mount(
      <ExcelPerformanceDashboard threadRef={ref} visible onOpenSetup={() => {}} />,
    );
    await activeMount.flush();
    await activeMount.click(activeMount.findButton("New benchmark"));
    expect(activeMount.findButton("Run benchmark").props.disabled).toBe(true);

    // Rerender with sessionId -> Run benchmark submits start command
    activeMount.rerender(
      <ExcelPerformanceDashboard
        threadRef={ref}
        visible
        sessionId="s-app"
        onOpenSetup={() => {}}
      />,
    );
    await activeMount.flush();
    expect(activeMount.findButton("Run benchmark").props.disabled).toBe(false);
    const form = activeMount.findAll((n) => n.tag === "form")[0]!;
    (form.props.onSubmit as (e: { preventDefault: () => void }) => void)({
      preventDefault: () => {},
    });
    await activeMount.flush();
    expect(mocks.benchmark).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ action: "start", sessionId: "s-app" }),
      }),
    );

    // Pin as baseline
    await activeMount.click(activeMount.findButton("Pin as baseline"));
    expect(
      useExcelStudioStore.getState().byThread[`${ref.environmentId}:${ref.threadId}`]
        ?.pinnedBaselineId,
    ).toBe("run-base");

    // Select running benchmark -> Cancel enabled, Tag & Delete disabled
    const liveRow = activeMount.findAll(
      (n) => n.tag === "button" && activeMount!.textOf(n).includes("Live Run"),
    )[0]!;
    await activeMount.click(liveRow);
    expect(activeMount.findButton("Tag").props.disabled).toBe(true);
    expect(activeMount.findButton("Delete Baseline Run").props.disabled).toBe(true);

    // Expand inline probe setup and switch to Next.js & Parcel bundlers
    await activeMount.click(activeMount.findButton("Probe setup"));
    await activeMount.click(activeMount.findButton("Next.js"));
    expect(activeMount.text).toContain("async rewrites()");
    await activeMount.click(activeMount.findButton("Parcel"));
    expect(activeMount.text).toContain(".proxyrc.json");
  });

  it("ExcelPanel defaults to live Sheet, reveals Add-in when manifest is present, supports Screen QuickStrip & Split separator, and opens Doctor sheet", async () => {
    // 1. Live workbook with no manifest: Add-in tab is hidden (reachable in overflow menu), zero eager excelProbe calls!
    mocks.doctor.mockResolvedValueOnce(success({ ...sampleDoctor, projectManifests: [] }));
    activeMount = mount(
      <ExcelPanel threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" visible />,
    );
    await activeMount.flush();

    expect(mocks.probe).not.toHaveBeenCalled();
    // Opening the panel never runs a full Doctor check, which would make macOS ask for access.
    expect(mocks.doctor.mock.calls.map(([request]) => request.input)).toEqual([
      expect.objectContaining({ action: "check", projectOnly: true }),
    ]);
    expect(mocks.probeStreamCalls.every((c) => c.enabled === false)).toBe(true);
    expect(
      activeMount.findAll(
        (n) =>
          n.tag === "button" && n.props.role === "tab" && activeMount!.textOf(n).includes("Add-in"),
      ),
    ).toHaveLength(0);
    // Formula bar shows stored formula for followed cell Model!B2
    expect(activeMount.text).toContain("=C2*0.9");
    expect(activeMount.text).toContain("Following Excel");

    // 2. When workspace has an Office manifest, Add-in tab shows automatically
    activeMount.unmount();
    activeMount = null;
    useExcelStudioStore.setState({ byThread: {} });
    mocks.doctor.mockResolvedValueOnce(success(sampleDoctor));

    const appSession: DebugSession = {
      sessionId: "s-app",
      endpoint: "mac://local",
      target: {
        id: "mac:1:1",
        app: "Microsoft Excel",
        bundleId: "com.microsoft.Excel",
        title: "Book1.xlsx",
        url: "com.microsoft.Excel",
        type: "mac-window",
      },
      state: "connected",
      paused: false,
    };
    const inspSession: DebugSession = {
      sessionId: "s-insp",
      endpoint: "mac://local",
      target: {
        id: "mac:1:2",
        app: "Microsoft Excel",
        bundleId: "com.microsoft.Excel",
        title: "Web Inspector",
        url: "com.microsoft.Excel",
        type: "mac-window",
      },
      state: "connected",
      paused: false,
    };
    mocks.sessionsStreamData.sessions = [appSession, inspSession];

    activeMount = mount(
      <ExcelPanel threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" visible />,
    );
    await activeMount.flush();

    expect(
      activeMount.findAll(
        (n) =>
          n.tag === "button" && n.props.role === "tab" && activeMount!.textOf(n).includes("Add-in"),
      ),
    ).toHaveLength(1);

    // Switch to Screen tab -> QuickStrip & Split layout
    const screenTab = activeMount.findAll(
      (n) =>
        n.tag === "button" && n.props.role === "tab" && activeMount!.textOf(n).includes("Screen"),
    )[0]!;
    await activeMount.click(screenTab);

    expect(activeMount.text).toContain("Recalc");
    expect(activeMount.text).toContain("Reload Taskpane");
    const recalcBtn = activeMount.findAll(
      (n) => n.tag === "button" && activeMount!.textOf(n).includes("Recalc"),
    )[0]!;
    await activeMount.click(recalcBtn);
    expect(mocks.command).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ action: "key", key: "F9", sessionId: "s-app" }),
      }),
    );

    const splitBtn = activeMount.findAll(
      (n) => n.tag === "button" && activeMount!.textOf(n).includes("Split"),
    )[0]!;
    await activeMount.click(splitBtn);
    const separator = activeMount.findAll((n) => n.props.role === "separator")[0];
    expect(separator).toBeDefined();
    expect(separator?.props["aria-valuenow"]).toBe(60);

    // Open Setup Doctor from overflow menu
    await activeMount.click(activeMount.findButton("Setup Doctor"));
    expect(activeMount.text).toContain("Excel Setup & Doctor");
  });

  it("useExcelStudioStore keeps exact event cursor, resets on disarm/re-arm, and reconciles dead client selection", () => {
    const store = useExcelStudioStore.getState();
    const key = `${ref.environmentId}:${ref.threadId}`;
    store.appendProbeEvents(
      ref,
      [
        { sequence: 1, client: "c1", kind: "console", start: 1000, detail: "one" },
        { sequence: 2, client: "c1", kind: "console", start: 1001, detail: "two" },
      ],
      2,
      false,
    );
    // Must NOT advance to sequence + 1 (would skip event 3 on next poll)
    expect(useExcelStudioStore.getState().byThread[key]?.eventCursor).toBe(2);

    // Collector re-armed: cursor drops below current eventCursor -> replaces buffer cleanly
    const epochBefore = useExcelStudioStore.getState().byThread[key]?.resetEpoch ?? 0;
    store.appendProbeEvents(
      ref,
      [{ sequence: 1, client: "c2", kind: "console", start: 2000, detail: "fresh" }],
      1,
      false,
    );
    expect(useExcelStudioStore.getState().byThread[key]?.eventCursor).toBe(1);
    expect(useExcelStudioStore.getState().byThread[key]?.events.map((e) => e.detail)).toEqual([
      "fresh",
    ]);
    expect(useExcelStudioStore.getState().byThread[key]?.resetEpoch).toBe(epochBefore + 1);

    // Dead selectedClientId is cleared when client list updates
    store.setSelectedClientId(ref, "c-old");
    store.setWorkbookClients(ref, sampleProbeStatus.clients);
    expect(useExcelStudioStore.getState().byThread[key]?.selectedClientId).toBeNull();
  });

  it("ExcelWindowViewport handles adaptive polling burst/backoff, wheel coalescing, Cmd+wheel zoom, ordered typing, Cmd+Shift+Esc release, and session_missing stop", async () => {
    vi.useFakeTimers();

    // Pure cadence & shortcut unit checks
    expect(computeNextPollDelay(true, 1000, 0, false, 0)).toBe(1200);
    expect(computeNextPollDelay(false, 1000, 2000, false, 5)).toBe(80);
    expect(computeNextPollDelay(false, 3000, 2000, true, 0)).toBe(120);
    expect(computeNextPollDelay(false, 3000, 2000, false, 1)).toBe(250);
    expect(computeNextPollDelay(false, 3000, 2000, false, 4)).toBe(500);
    expect(computeNextPollDelay(false, 3000, 2000, false, 8)).toBe(900);
    expect(isSessionMissing({ reason: "session_missing", message: "closed" })).toBe(true);
    expect(
      isReleaseControlShortcut({
        key: "Escape",
        metaKey: true,
        shiftKey: true,
        altKey: false,
        ctrlKey: false,
      }),
    ).toBe(true);
    expect(
      isReleaseControlShortcut({
        key: "Escape",
        metaKey: false,
        shiftKey: true,
        altKey: false,
        ctrlKey: true,
      }),
    ).toBe(true);
    expect(
      isReleaseControlShortcut({
        key: "Escape",
        metaKey: false,
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
      }),
    ).toBe(false);
    expect(
      resolveViewportShortcutKey({
        key: "v",
        metaKey: true,
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
      }),
    ).toBeUndefined();

    const session: DebugSession = {
      sessionId: "sess-vp",
      endpoint: "mac://local",
      target: {
        id: "mac:42:1",
        app: "Microsoft Excel",
        title: "Budget.xlsx",
        url: "com.microsoft.Excel",
        type: "mac-window",
      },
      state: "connected",
      paused: false,
    };

    let callNum = 0;
    mocks.read.mockImplementation(async () => {
      callNum += 1;
      if (callNum === 1) {
        return success({
          session,
          events: [],
          nextSequence: 0,
          dropped: 0,
          image: "Zmlyc3Q=",
          imageUnavailable: false,
          imageSequence: 1,
          callFrames: [],
        });
      }
      return success({
        session,
        events: [],
        nextSequence: 0,
        dropped: 0,
        image: null,
        imageUnavailable: false,
        imageSequence: 1,
        callFrames: [],
      });
    });

    const imageRef = { current: null as string | null };
    const canvasNode = new FakeEventTarget();
    const imgNode = new FakeEventTarget();
    let currentZoom: "fit" | "width" | "100" | "150" | "200" | "300" = "fit";
    const onZoomModeChange = vi.fn((next: typeof currentZoom) => {
      currentZoom = next;
    });

    const renderViewport = () => (
      <ExcelWindowViewport
        threadRef={ref}
        session={session}
        visible
        capturePaused={false}
        zoomMode={currentZoom}
        onZoomModeChange={onZoomModeChange}
        onDetach={() => {}}
        latestImageRef={imageRef}
        quickActions={<div>Quick Slot</div>}
      />
    );

    activeMount = mount(
      renderViewport(),
      new Map<string, unknown>([
        ["div", canvasNode],
        ["img", imgNode],
      ]),
    );
    await activeMount.flush();

    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(activeMount.text).toContain("Quick Slot");
    expect(imageRef.current).toBe("Zmlyc3Q=");
    const imgEl = activeMount.findAll((n) => n.tag === "img")[0]!;
    expect(imgEl.props.decoding).toBe("async");

    // 120ms active poll after changed first frame
    await vi.advanceTimersByTimeAsync(119);
    expect(mocks.read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await activeMount.flush();
    expect(mocks.read).toHaveBeenCalledTimes(2);
    expect(mocks.read.mock.calls[1]?.[0].input).toMatchObject({
      afterImage: 1,
      interactive: false,
      waitMs: 350,
    });

    // Unchanged streak 1 -> 250ms backoff
    await vi.advanceTimersByTimeAsync(249);
    expect(mocks.read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await activeMount.flush();
    expect(mocks.read).toHaveBeenCalledTimes(3);

    // Non-passive Cmd+wheel zooms from fit -> width
    canvasNode.dispatch("wheel", {
      metaKey: true,
      ctrlKey: false,
      deltaY: -100,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
    });
    expect(onZoomModeChange).toHaveBeenCalledWith("width");

    // Enable Control Window
    await activeMount.click(activeMount.findButton("Control Window"));
    expect(activeMount.text).toContain("⌘⇧Esc or Ctrl+Shift+Esc to release");

    // Rapid armed wheel events go through the non-passive native listener, call preventDefault,
    // and coalesce into ONE scroll command after 50ms.
    const canvasEl = activeMount.findAll(
      (n) => n.tag === "div" && typeof n.props.onKeyDown === "function",
    )[0]!;
    const wheelPrevent1 = vi.fn();
    const wheelPrevent2 = vi.fn();
    canvasNode.dispatch("wheel", {
      metaKey: false,
      ctrlKey: false,
      clientX: 100,
      clientY: 50,
      deltaX: 10,
      deltaY: 40,
      preventDefault: wheelPrevent1,
      stopPropagation: vi.fn(),
    });
    canvasNode.dispatch("wheel", {
      metaKey: false,
      ctrlKey: false,
      clientX: 100,
      clientY: 50,
      deltaX: 5,
      deltaY: 60,
      preventDefault: wheelPrevent2,
      stopPropagation: vi.fn(),
    });
    expect(wheelPrevent1).toHaveBeenCalledTimes(1);
    expect(wheelPrevent2).toHaveBeenCalledTimes(1);
    expect(mocks.command).not.toHaveBeenCalled();

    const readsBeforeWake = mocks.read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(50);
    await activeMount.flush();
    expect(mocks.command).toHaveBeenCalledTimes(1);
    expect(mocks.command.mock.calls[0]?.[0].input).toMatchObject({
      action: "scroll",
      deltaX: 15,
      deltaY: 100,
      x: 0.5,
      y: 0.5,
    });
    // Instant post-input wake triggered with interactive: true
    expect(mocks.read.mock.calls.length).toBeGreaterThan(readsBeforeWake);
    expect(mocks.read.mock.calls.at(-1)?.[0].input.interactive).toBe(true);

    // Plain Escape passes through to Excel and keeps Control armed
    const prevHtmlElement = globalThis.HTMLElement;
    const FakeHTMLElement = function FakeHTMLElement() {};
    (globalThis as Record<string, unknown>).HTMLElement = FakeHTMLElement;
    try {
      const onKeyDown = canvasEl.props.onKeyDown as (e: Record<string, unknown>) => void;
      onKeyDown({
        key: "Escape",
        metaKey: false,
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        target: null,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
      await activeMount.flush();
      expect(mocks.command.mock.calls.at(-1)?.[0].input).toMatchObject({
        action: "key",
        key: "Escape",
      });
      expect(activeMount.findButton("Control Window").props["aria-checked"]).toBe(true);

      // Ordered text coalescing: rapid character keys (including Space, NOT hijacked for pan!)
      // coalesce into one "type" command in order before the subsequent "Return" key command.
      const beforeTyping = mocks.command.mock.calls.length;
      for (const ch of ["a", " ", "b"]) {
        onKeyDown({
          key: ch,
          metaKey: false,
          shiftKey: false,
          altKey: false,
          ctrlKey: false,
          target: null,
          preventDefault: vi.fn(),
          stopPropagation: vi.fn(),
        });
      }
      onKeyDown({
        key: "Enter",
        metaKey: false,
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        target: null,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
      await activeMount.flush();
      const typingCommands = mocks.command.mock.calls.slice(beforeTyping).map((c) => c[0].input);
      expect(typingCommands.map((c) => ({ action: c.action, text: c.text, key: c.key }))).toEqual([
        { action: "type", text: "a b", key: undefined },
        { action: "key", text: undefined, key: "Enter" },
      ]);

      // Cmd+Shift+Esc releases Control without forwarding Escape to Excel
      const cmdCountBeforeRelease = mocks.command.mock.calls.length;
      onKeyDown({
        key: "Escape",
        metaKey: true,
        shiftKey: true,
        altKey: false,
        ctrlKey: false,
        target: null,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      });
      activeMount.settleSync();
      expect(activeMount.findButton("Control Window").props["aria-checked"]).toBe(false);
      expect(mocks.command).toHaveBeenCalledTimes(cmdCountBeforeRelease);
    } finally {
      (globalThis as Record<string, unknown>).HTMLElement = prevHtmlElement;
    }

    // session_missing permanently stops polling
    mocks.read.mockResolvedValue(
      failure({ reason: "session_missing", message: "Debug session is closed" }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    await activeMount.flush();
    const callsAfterMissing = mocks.read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.read.mock.calls.length).toBe(callsAfterMissing);
  });

  it("keeps one probe stream owner, switches to Window picker from Performance, respects disabled settings/read-only/remote environment, preserves drafts, and recovers from failed report load", async () => {
    // 1. ExcelProbeSetupWizard preserves an existing chat draft instead of overwriting it
    useComposerDraftStore.getState().setPrompt(ref, "Keep my existing note");
    activeMount = mount(
      <ExcelProbeSetupWizard threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" />,
    );
    await activeMount.flush();
    await activeMount.click(activeMount.findButton("Ask agent to set up probe"));
    const stagedPrompt = useComposerDraftStore.getState().getComposerDraft(ref)?.prompt ?? "";
    expect(stagedPrompt).toContain("Keep my existing note");
    expect(stagedPrompt).toContain("Cinderdeck Excel telemetry probe");
    activeMount.unmount();
    activeMount = null;

    // 2. ExcelConsolePanel preserves unsaved REPL draft across ArrowUp/ArrowDown history navigation
    mocks.workbook.mockResolvedValue(
      success({
        ok: true,
        clientId: "c1",
        durationMs: 10,
        clients: [],
        evalResult: { resultType: "number", preview: "42", value: 42, durationMs: 10 },
      }),
    );
    activeMount = mount(<ExcelConsolePanel threadRef={ref} visible onOpenDoctor={() => {}} />);
    await activeMount.flush();
    const getRepl = () =>
      activeMount!.findAll(
        (n) => n.tag === "textarea" && n.props["aria-label"] === "REPL expression",
      )[0]!;
    (getRepl().props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "return 42;" },
    });
    activeMount.settleSync();
    await activeMount.click(activeMount.findButton("Run REPL code"));
    (getRepl().props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "draft in progress" },
    });
    activeMount.settleSync();
    (getRepl().props.onKeyDown as (e: Record<string, unknown>) => void)({
      key: "ArrowUp",
      metaKey: false,
      ctrlKey: false,
      currentTarget: { value: "draft in progress", selectionStart: 0 },
      preventDefault: vi.fn(),
    });
    activeMount.settleSync();
    expect(getRepl().props.value).toBe("return 42;");
    (getRepl().props.onKeyDown as (e: Record<string, unknown>) => void)({
      key: "ArrowDown",
      metaKey: false,
      ctrlKey: false,
      currentTarget: { value: "return 42;", selectionStart: 10 },
      preventDefault: vi.fn(),
    });
    activeMount.settleSync();
    expect(getRepl().props.value).toBe("draft in progress");
    activeMount.unmount();
    activeMount = null;

    // 3. ExcelPerformanceDashboard surfaces failed benchmark report load with Retry instead of hanging
    let failGet = true;
    mocks.benchmark.mockImplementation(async ({ input }) => {
      if (input.action === "list") {
        return success({
          report: null,
          reports: [
            {
              id: "run-base",
              name: "Baseline Run",
              state: "completed",
              createdAt: 1700000000000,
              iterations: 5,
              steps: [{ label: "Recalc", p50: 100, p95: 120, p99: 130 }],
              regressions: 0,
              improvements: 0,
            },
          ],
        });
      }
      if (input.action === "get") {
        if (failGet) return failure(new Error("Report file corrupted"));
        return success({ report: baseReport, reports: [] });
      }
      return success({ report: null, reports: [] });
    });
    activeMount = mount(
      <ExcelPerformanceDashboard threadRef={ref} visible onOpenSetup={() => {}} />,
    );
    await activeMount.flush();
    const baseRow = activeMount.findAll(
      (n) => n.tag === "button" && activeMount!.textOf(n).includes("Baseline Run"),
    )[0]!;
    await activeMount.click(baseRow);
    expect(activeMount.text).toContain("Report file corrupted");
    expect(activeMount.text).not.toContain("Loading benchmark report...");
    failGet = false;
    await activeMount.click(activeMount.findButton("Retry"));
    expect(activeMount.text).not.toContain("Report file corrupted");
    expect(activeMount.text).toContain("Recalc");
    activeMount.unmount();
    activeMount = null;

    // 4. ExcelPanel: Add-in tab keeps ONE probe stream owner, Screen Windows picker works
    mocks.discover.mockResolvedValue(
      success([
        {
          id: "mac:1:1",
          app: "Microsoft Excel",
          bundleId: "com.microsoft.Excel",
          title: "Model.xlsx",
          url: "com.microsoft.Excel",
          type: "mac-window",
        },
      ]),
    );
    mocks.probeStreamCalls.length = 0;
    activeMount = mount(
      <ExcelPanel threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" visible />,
    );
    await activeMount.flush();
    await activeMount.click(activeMount.findButton("Add-in tools"));
    const perfSubTab = activeMount.findAll(
      (n) =>
        n.tag === "button" &&
        n.props.role === "tab" &&
        activeMount!.textOf(n).includes("Performance"),
    )[0]!;
    await activeMount.click(perfSubTab);
    mocks.probeStreamCalls.length = 0;
    activeMount.rerender(
      <ExcelPanel threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" visible />,
    );
    expect(mocks.probeStreamCalls.filter((c) => c.enabled)).toHaveLength(1);

    const screenTab = activeMount.findAll(
      (n) =>
        n.tag === "button" && n.props.role === "tab" && activeMount!.textOf(n).includes("Screen"),
    )[0]!;
    await activeMount.click(screenTab);
    await activeMount.click(activeMount.findButton("Pick or switch Mac window"));
    expect(activeMount.text).toContain("Select Mac Window");
    expect(activeMount.text).toContain("Model.xlsx");
    activeMount.unmount();
    activeMount = null;

    // 5. Remote environment does not call local openSystemSettings; canOperate=false disables Connect
    mocks.canOperate = false;
    mocks.isLocalEnvironment = false;
    mocks.sessionsStreamData.permissions = {
      screenRecording: false,
      accessibility: true,
      helperAvailable: true,
      helperError: null,
    };
    activeMount = mount(
      <ExcelPanel threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" visible />,
    );
    await activeMount.flush();
    const screenTab2 = activeMount.findAll(
      (n) =>
        n.tag === "button" && n.props.role === "tab" && activeMount!.textOf(n).includes("Screen"),
    )[0]!;
    await activeMount.click(screenTab2);
    const connectBtn = activeMount.findAll(
      (n) => n.tag === "button" && activeMount!.textOf(n).includes("Connect Excel"),
    )[0]!;
    expect(connectBtn.props.disabled).toBe(true);
    await activeMount.click(activeMount.findButton("Open Screen Recording Settings"));
    expect(mocks.openSystemSettings).not.toHaveBeenCalled();
    expect(activeMount.text).toContain("remote Mac");
    activeMount.unmount();
    activeMount = null;

    // 6. Disabling all external app profiles renders the disabled notice instead of Connect
    mocks.externalAppProfiles = [{ ...EXCEL_EXTERNAL_APP, enabled: false }];
    activeMount = mount(
      <ExcelPanel threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" visible />,
    );
    await activeMount.flush();
    expect(activeMount.text).toContain("Excel integration is disabled");
  });

  it("handles live permission states, hidden subscription gating, follow/unfollow, composer range ref, trace jump, revert Not reverted notes, and Issues scan", async () => {
    // 1. Hidden panel must NOT subscribe to liveStream (prevents server polling Excel)
    mocks.liveStreamCalls.length = 0;
    activeMount = mount(
      <ExcelPanel
        threadRef={ref}
        composerDraftTarget={ref}
        workspaceRoot="/repo"
        visible={false}
      />,
    );
    await activeMount.flush();
    expect(mocks.liveStreamCalls.every((c) => c.enabled === false)).toBe(true);
    activeMount.unmount();
    activeMount = null;

    // 2. Automation undetermined -> one Allow button calls live({ action: "allow" })
    mocks.liveStreamData.status = {
      running: true,
      automation: "undetermined",
      books: [],
      selection: null,
      paused: false,
      changes: [],
      problem: null,
    };
    activeMount = mount(
      <ExcelPanel threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" visible />,
    );
    await activeMount.flush();
    expect(activeMount.text).toContain("Allow Excel Automation");
    await activeMount.click(activeMount.findButton("Allow"));
    expect(mocks.live).toHaveBeenCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ action: "allow" }) }),
      expect.anything(),
    );

    // 3. Automation denied -> Open Automation Settings calls openSystemSettings("automation") locally,
    //    and warns without calling local IPC on a remote Mac
    mocks.liveStreamData.status = {
      ...mocks.liveStreamData.status,
      automation: "denied",
    };
    activeMount.rerender(
      <ExcelPanel threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" visible />,
    );
    await activeMount.flush();
    await activeMount.click(activeMount.findButton("Open Automation Settings"));
    expect(mocks.openSystemSettings).toHaveBeenCalledWith("automation");

    mocks.openSystemSettings.mockClear();
    mocks.isLocalEnvironment = false;
    activeMount.rerender(
      <ExcelPanel threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" visible />,
    );
    await activeMount.flush();
    await activeMount.click(activeMount.findButton("Open Automation Settings"));
    expect(mocks.openSystemSettings).not.toHaveBeenCalled();
    expect(activeMount.text).toContain("remote Mac");
    mocks.isLocalEnvironment = true;

    // 4. Excel not running & No workbook open states
    mocks.liveStreamData.status = {
      running: false,
      automation: "granted",
      books: [],
      selection: null,
      paused: false,
      changes: [],
      problem: null,
    };
    activeMount.rerender(
      <ExcelPanel threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" visible />,
    );
    await activeMount.flush();
    expect(activeMount.text).toContain("Microsoft Excel is not running");

    mocks.liveStreamData.status = {
      running: true,
      automation: "granted",
      books: [],
      selection: null,
      paused: false,
      changes: [],
      problem: null,
    };
    activeMount.rerender(
      <ExcelPanel threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" visible />,
    );
    await activeMount.flush();
    expect(activeMount.text).toContain("No workbook open");

    // 5. Read-only viewer (canOperate = false): live status still streams, commands do not fire
    mocks.live.mockClear();
    mocks.canOperate = false;
    mocks.liveStreamData.status = {
      running: true,
      automation: "granted",
      books: [{ name: "Budget.xlsx", path: "/tmp/Budget.xlsx", saved: true, readOnly: false }],
      selection: { book: "Budget.xlsx", sheet: "Model", address: "B2" },
      paused: false,
      changes: [],
      problem: null,
    };
    activeMount.rerender(
      <ExcelPanel threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" visible />,
    );
    await activeMount.flush();
    expect(mocks.live).not.toHaveBeenCalled();
    expect(activeMount.findButton("Pause agent edits").props.disabled).toBe(true);
    expect(activeMount.text).toContain("Read-only access");
    activeMount.unmount();
    activeMount = null;

    // 6. Full interactive live Sheet: follow -> click unfollows -> Follow Excel -> Add to chat ->
    //    Show in Excel -> Trace -> Problem keeps last content -> Changes revert + Not reverted -> Issues
    mocks.canOperate = true;
    mocks.live.mockClear();
    useComposerDraftStore.getState().setPrompt(ref, "Inspect");
    const changeEntry = {
      id: "x12345678",
      at: 1700000005000,
      threadId: ref.threadId,
      book: "Budget.xlsx",
      label: "Update revenue forecast",
      state: "applied" as const,
      places: ["Model!B2:C2"],
      cells: 2,
      formulas: 1,
      replacedFormulas: 1,
      newErrors: 1,
      notes: ["Updated FY26"],
    };
    mocks.live.mockImplementation(async ({ input }) => {
      if (input.action === "sheets") {
        return success({
          sheets: [
            { name: "Model", used: "A1:D10", visible: true, protected: false },
            { name: "Assumptions", used: "A1:C5", visible: true, protected: false },
          ],
        });
      }
      if (input.action === "range") {
        return success({
          range: {
            book: "Budget.xlsx",
            sheet: String(input.sheet),
            address: "A1:AD40",
            row: Number(input.row),
            column: Number(input.column),
            cells: [
              ["Metric", "FY26", "FY27"],
              ["Revenue", "=C2*0.9", 1000],
              ["Costs", 400, 450],
            ],
            values: [
              ["Metric", "FY26", "FY27"],
              ["Revenue", 900, 1000],
              ["Costs", 400, 450],
            ],
            text: [
              ["Metric", "FY26", "FY27"],
              ["Revenue", "$900", "$1,000"],
              ["Costs", "$400", "$450"],
            ],
          },
        });
      }
      if (input.action === "trace") {
        return success({
          trace: [{ sheet: "Assumptions", address: "C2", depth: 1, value: 1000 }],
          truncated: false,
          unchecked: [],
        });
      }
      if (input.action === "change") {
        return success({
          change: changeEntry,
          blocks: [
            {
              sheet: "Model",
              row: 2,
              column: 2,
              before: [["=SUM(B1:B1)", 900]],
              after: [[900, "#DIV/0!"]],
              clipped: false,
            },
          ],
        });
      }
      if (input.action === "revert") {
        return success({
          change: {
            ...changeEntry,
            state: "reverted",
            notes: [...changeEntry.notes, "Not reverted: cell B2 was edited after this change."],
          },
        });
      }
      if (input.action === "issues") {
        return success({
          issues: [
            {
              kind: "error",
              severity: "high",
              sheet: "Model",
              address: "C2",
              detail: "#DIV/0! in growth ratio",
              count: 1,
            },
          ],
          truncated: false,
          unchecked: [],
        });
      }
      return success({});
    });

    mocks.liveStreamData.status = {
      running: true,
      automation: "granted",
      books: [{ name: "Budget.xlsx", path: "/tmp/Budget.xlsx", saved: false, readOnly: false }],
      selection: { book: "Budget.xlsx", sheet: "Model", address: "B2" },
      paused: false,
      changes: [changeEntry],
      problem: null,
    };

    activeMount = mount(
      <ExcelPanel threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" visible />,
    );
    await activeMount.flush();

    expect(activeMount.text).toContain("Following Excel");
    expect(activeMount.text).toContain("=C2*0.9");

    // Click cell C3 -> unfollows Excel, shows Follow Excel button, updates selection
    const cellC3 = activeMount.findAll(
      (n) => n.props.role === "gridcell" && n.props["data-row"] === 3 && n.props["data-col"] === 3,
    )[0]!;
    (cellC3.props.onMouseDown as (e: Record<string, unknown>) => void)({
      button: 0,
      shiftKey: false,
    });
    activeMount.settleSync();
    expect(activeMount.text).toContain("Follow Excel");
    expect(activeMount.text).toContain("450");

    // Send range to chat inserts short reference without cell data
    await activeMount.click(activeMount.findButton("Add to chat"));
    expect(useComposerDraftStore.getState().getComposerDraft(ref)?.prompt).toBe(
      "Inspect Model!C3 in Budget.xlsx",
    );

    // Show in Excel calls show
    await activeMount.click(activeMount.findButton("Show in Excel"));
    expect(mocks.live).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          action: "show",
          book: "Budget.xlsx",
          sheet: "Model",
          address: "C3",
        }),
      }),
      expect.anything(),
    );

    // Follow Excel returns to live selection Model!B2
    await activeMount.click(activeMount.findButton("Follow Excel"));
    expect(activeMount.text).toContain("Following Excel");
    expect(activeMount.text).toContain("=C2*0.9");

    // Trace precedents and click node -> jumps to Assumptions!C2
    await activeMount.click(activeMount.findButton("Precedents"));
    expect(activeMount.text).toContain("Assumptions!C2");
    const traceNodeBtn = activeMount.findAll(
      (n) => n.tag === "button" && activeMount!.textOf(n).includes("Assumptions!C2"),
    )[0]!;
    await activeMount.click(traceNodeBtn);
    expect(activeMount.text).toContain("Follow Excel");

    // Problem set (e.g. modal dialog in Excel): keeps last sheet content visible + quiet banner
    mocks.liveStreamData.status = {
      ...mocks.liveStreamData.status,
      selection: null,
      problem: "Excel is showing a dialog.",
    };
    activeMount.rerender(
      <ExcelPanel threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" visible />,
    );
    await activeMount.flush();
    expect(activeMount.text).toContain("Excel is showing a dialog.");
    expect(activeMount.text).toContain("$900");

    // Pause switch toggles live pause command
    mocks.liveStreamData.status = { ...mocks.liveStreamData.status, problem: null };
    activeMount.rerender(
      <ExcelPanel threadRef={ref} composerDraftTarget={ref} workspaceRoot="/repo" visible />,
    );
    await activeMount.flush();
    await activeMount.click(activeMount.findButton("Pause agent edits"));
    expect(mocks.live).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({ action: "pause", paused: true }),
      }),
      expect.anything(),
    );

    // Changes tab: shows prominent replaced formulas & new errors, expands diff, reverts & shows Not reverted notes
    const changesTab = activeMount.findAll(
      (n) =>
        n.tag === "button" && n.props.role === "tab" && activeMount!.textOf(n).includes("Changes"),
    )[0]!;
    await activeMount.click(changesTab);
    expect(activeMount.text).toContain("Update revenue forecast");
    expect(activeMount.text).toContain("1 formula replaced by values");
    expect(activeMount.text).toContain("1 new error");

    const expandChangeBtn = activeMount.findAll(
      (n) => n.tag === "button" && activeMount!.textOf(n).includes("Update revenue forecast"),
    )[0]!;
    await activeMount.click(expandChangeBtn);
    expect(activeMount.text).toContain("=SUM(B1:B1)");
    expect(activeMount.text).toContain("#DIV/0!");

    await activeMount.click(activeMount.findButton("Revert"));
    expect(activeMount.text).toContain("Not reverted: cell B2 was edited after this change.");

    // Issues tab: auto-scans on open, groups by severity, Ask agent to fix stages prompt, clicking jumps to Sheet
    const issuesTab = activeMount.findAll(
      (n) =>
        n.tag === "button" && n.props.role === "tab" && activeMount!.textOf(n).includes("Issues"),
    )[0]!;
    await activeMount.click(issuesTab);
    expect(activeMount.text).toContain("High");
    expect(activeMount.text).toContain("Model!C2");
    await activeMount.click(activeMount.findButton("Ask agent to fix"));
    expect(useComposerDraftStore.getState().getComposerDraft(ref)?.prompt).toContain(
      "Fix the error issue at Model!C2 in Budget.xlsx",
    );
    const issueRowBtn = activeMount.findAll(
      (n) => n.tag === "button" && activeMount!.textOf(n).includes("#DIV/0! in growth ratio"),
    )[0]!;
    await activeMount.click(issueRowBtn);
    expect(
      selectThreadExcelUiState(useExcelSessionStore.getState().byThreadKey, ref).activeTab,
    ).toBe("sheet");
  });
});
