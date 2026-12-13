// What records a subagent that loads its extensions before this extension
// has started on its session (S11.14).
//
// The subagents package reads the extensions a subagent loads from its
// registry once, as the subagent starts. It can start one from its own
// `session_start` handler (a run that pi's last exit cut off), and pi runs
// the extensions' `session_start` handlers one at a time, in the order it
// loaded them. Loaded after the package, this extension's handler, where the
// session's recorder registers (`subagents.ts`), can come too late for that
// subagent. So when pi loads the extension, before any `session_start`, a
// stand-in registers a factory of its own, under a key of this load's own.
// It doesn't know the session yet: pi gives an extension no session as it
// loads it.
//
// In a subagent that loads it, the stand-in's handlers keep the subagent's
// events in memory, in order, until this load's `session_start`. Then, in one
// synchronous step, the stand-in takes its key out of the map (the session's
// recorder has put its own in) and hands the events to the recorder's
// factory as if that had been loaded into the subagent, and passes it every
// later event. The first event is handed over with the subagent's session as
// it was then: whether a run resumed without being recorded is judged by
// whether it had messages, and the subagent's own prompt is added later. A
// session that doesn't record subagents gets nothing: the stand-in drops
// what it holds and does nothing from then on. A `tool_call` is never held:
// pi waits for it, and by the time it could be handed over the tool has run.
//
// pi can load the extension and never start the session on it (a failed
// start, or a host that never binds extensions). So that the stand-in
// doesn't then hold every later subagent's events for as long as the process
// runs, it gives up a minute after it first holds an event (L15.21): it
// drops what it holds, takes its key out of the map, and does nothing from
// then on. It sets no timer: it looks at the clock when an event comes and
// at the hand-over. A session that starts after that says once that a
// subagent of its own wasn't recorded.
//
// Nothing here writes a file, starts a process or runs `delta`, and every
// handler is guarded: a subagent that loads the stand-in runs as it would
// without it.

import {randomUUID} from 'node:crypto';
import type {
  ExtensionAPI,
  ExtensionFactory,
} from '@earendil-works/pi-coding-agent';
import {
  CHILD_EVENTS,
  type ChildContext,
  childExtensionRegistry,
  REGISTRY_KEY,
  type SubagentRecorder,
} from './subagents.ts';

/** How long the stand-in holds subagents' events for a session to start. */
export const STANDBY_HOLD_MS = 60_000;

type Handler = (event: unknown, ctx: ChildContext) => unknown;

export interface StandbyOptions {
  /** Defaults to `childExtensionRegistry()`. */
  registry?: Map<string, ExtensionFactory>;
  /** Defaults to `STANDBY_HOLD_MS` (tests). */
  holdMs?: number;
}

/** One subagent that loaded the stand-in's factory. */
interface Child {
  /** Its parent session's file, from its first event. */
  parent: string | undefined;
  /** Its header could be read and names no parent: no session's subagent. */
  orphan: boolean;
  /** It has had an event. */
  seen: boolean;
  /** Its session as it was at its first event, for the first one handed over. */
  firstSight: ChildContext | undefined;
  /** The recorder's handlers for it, once handed over. */
  handlers: Map<string, Handler[]> | undefined;
}

interface Held {
  child: Child;
  name: string;
  event: unknown;
  ctx: ChildContext;
}

/**
 * Registers the stand-in in the subagents package's map, made first if there
 * is none. Returns undefined, having registered nothing, when what stands
 * there isn't a map (the session's recorder reports that as it starts,
 * S11.12) or anything else goes wrong.
 */
export function startSubagentStandby(
  options: StandbyOptions = {},
): SubagentStandby | undefined {
  try {
    const registry = options.registry ?? childExtensionRegistry();
    return new SubagentStandby(registry, options.holdMs ?? STANDBY_HOLD_MS);
  } catch {
    return undefined;
  }
}

export class SubagentStandby {
  readonly key = `${REGISTRY_KEY}:loading:${randomUUID()}`;
  readonly factory: ExtensionFactory;
  private readonly registry: Map<string, ExtensionFactory>;
  private readonly holdMs: number;
  private state: 'holding' | 'handed' | 'released' | 'gave_up' = 'holding';
  private held: Held[] = [];
  /** When the first event was held. */
  private firstHeldAt: number | undefined;
  /** The parents of subagents that weren't recorded because it gave up. */
  private readonly lost = new Set<string>();
  private recorder: SubagentRecorder | undefined;

  constructor(registry: Map<string, ExtensionFactory>, holdMs: number) {
    this.registry = registry;
    this.holdMs = holdMs;
    this.factory = (pi) => this.wire(pi);
    registry.set(this.key, this.factory);
  }

  /** Whether its factory is still in the map (tests). */
  get registered(): boolean {
    return this.registry.get(this.key) === this.factory;
  }

  /**
   * This load's session has started. Called in the same synchronous step as
   * the recorder's start, which put the recorder's own key in the map:
   * between the two, a subagent copying the map would find both factories
   * and be recorded twice, or an event could reach the recorder ahead of
   * those held. With no recorder (a session that doesn't record subagents),
   * the stand-in lets go of everything.
   */
  handOver(recorder: SubagentRecorder | undefined): void {
    try {
      this.checkClock();
      if (this.state === 'gave_up') {
        this.recorder = recorder;
        this.reportLost();
        return;
      }
      if (this.state !== 'holding') return;
      if (!recorder) {
        this.release();
        return;
      }
      this.unregister();
      this.state = 'handed';
      this.recorder = recorder;
      const held = this.held;
      this.held = [];
      for (const each of held) this.forward(each.child, each);
    } catch {
      this.release();
    }
  }

  /**
   * Lets go of everything: the session doesn't record subagents, or it shut
   * down without having started.
   */
  release(): void {
    if (this.state === 'holding') this.state = 'released';
    this.held = [];
    this.unregister();
  }

  private unregister(): void {
    try {
      if (this.registry.get(this.key) === this.factory) {
        this.registry.delete(this.key);
      }
    } catch {
      // not ours to repair
    }
  }

  /** Gives up when the session hasn't started within `holdMs` (L15.21). */
  private checkClock(): void {
    if (this.state !== 'holding' || this.firstHeldAt === undefined) return;
    if (Date.now() - this.firstHeldAt < this.holdMs) return;
    this.state = 'gave_up';
    for (const each of this.held) {
      if (each.child.parent) this.lost.add(each.child.parent);
    }
    this.held = [];
    this.unregister();
  }

  /** Says once, through the recorder, that a subagent of its own was lost. */
  private reportLost(): void {
    const recorder = this.recorder;
    if (!recorder) return;
    for (const parent of this.lost) {
      if (!recorder.isOwnParent(parent)) continue;
      recorder.noticeOnce(
        `Delta: a subagent that started before recording began in this session isn't recorded: the session took more than ${Math.round(this.holdMs / 1000)} seconds to start. Further problems with subagents' threads in this session are not shown.`,
      );
      return;
    }
  }

  private wire(pi: ExtensionAPI): void {
    const child: Child = {
      parent: undefined,
      orphan: false,
      seen: false,
      firstSight: undefined,
      handlers: undefined,
    };
    for (const name of CHILD_EVENTS) {
      const on = pi.on as (name: string, handler: Handler) => unknown;
      on.call(pi, name, (event, ctx) => this.event(child, name, event, ctx));
    }
  }

  private event(
    child: Child,
    name: string,
    event: unknown,
    ctx: ChildContext,
  ): unknown {
    try {
      this.checkClock();
      if (!child.seen) {
        child.seen = true;
        child.firstSight = sighting(ctx);
        child.parent = parentOf(child.firstSight);
        child.orphan = !child.parent && headerReadable(child.firstSight);
      }
      switch (this.state) {
        case 'handed':
          return this.forward(child, {child, name, event, ctx});
        case 'gave_up':
          if (child.parent) this.lost.add(child.parent);
          this.reportLost();
          return undefined;
        case 'released':
          return undefined;
      }
      // Holding. One that names no parent session is no session's.
      if (child.orphan || name === 'tool_call') return undefined;
      this.firstHeldAt ??= Date.now();
      this.held.push({child, name, event, ctx});
      return undefined;
    } catch {
      return undefined;
    }
  }

  /** Runs the recorder's handlers for the child, wiring them first. */
  private forward(child: Child, held: Held): unknown {
    const recorder = this.recorder;
    if (!recorder) return undefined;
    if (!child.handlers) {
      const handlers = new Map<string, Handler[]>();
      const collector = {
        on(name: string, handler: Handler) {
          const list = handlers.get(name) ?? [];
          list.push(handler);
          handlers.set(name, list);
          return () => {};
        },
      };
      recorder.factory(collector as unknown as ExtensionAPI);
      child.handlers = handlers;
    }
    // The first event the recorder sees of the child shows its session as
    // it was when the child first did something.
    const ctx = child.firstSight ?? held.ctx;
    child.firstSight = undefined;
    let result: unknown;
    for (const handler of child.handlers.get(held.name) ?? []) {
      result = handler(held.event, ctx);
    }
    return result;
  }
}

/**
 * A copy of what is read of the subagent's session, taken now: what pi adds
 * to it later isn't seen. Whatever can't be read throws again when it is
 * read, so the recorder handles that as it would have.
 */
function sighting(ctx: ChildContext): ChildContext {
  const manager = ctx.sessionManager;
  const read = <T>(get: () => T): (() => T) => {
    try {
      const value = get();
      return () => value;
    } catch (err) {
      return () => {
        throw err;
      };
    }
  };
  const header = read(() => manager.getHeader());
  const sessionId = read(() => manager.getSessionId());
  const sessionFile = read(() => manager.getSessionFile());
  const entries = read(() => [...manager.getEntries()]);
  return {
    cwd: ctx.cwd,
    isIdle: () => ctx.isIdle(),
    abort: () => ctx.abort(),
    sessionManager: {
      getHeader: header,
      getSessionId: sessionId,
      getSessionFile: sessionFile,
      getEntries: entries,
    } as unknown as ChildContext['sessionManager'],
  };
}

/** The parent session the subagent's header names, if it can be read. */
function parentOf(ctx: ChildContext): string | undefined {
  try {
    const parent = ctx.sessionManager.getHeader()?.parentSession;
    return typeof parent === 'string' && parent ? parent : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the subagent's header can be read. */
function headerReadable(ctx: ChildContext): boolean {
  try {
    ctx.sessionManager.getHeader();
    return true;
  } catch {
    return false;
  }
}
