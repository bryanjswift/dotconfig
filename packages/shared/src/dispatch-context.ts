// Tells a subagent which `dispatch` task started it.
//
// The subagents extension runs every `dispatch` call inside runInDispatch(). pi-shared
// loads a child's extensions inside that call, so an extension factory that
// pi-shared gives every child (see the subagent-telemetry extension) can read the call
// with currentDispatch() when it's created, and later claim the task whose
// text matches the child's first prompt.
//
// The storage lives on globalThis under Symbol.for, not in a module variable:
// pi loads each extension with its own copy of this module, so a module
// variable would not be shared between subagents and its readers.
//
// pi expands a prompt such as `/skill:name args` before `before_agent_start`,
// so a child has to match against the text its `input` event gets, which
// comes before expansion.

import {AsyncLocalStorage} from 'node:async_hooks';
import {isRecord} from './is-record.ts';

/** The fields of one `dispatch` task that its child reads. */
export interface DispatchTask {
  readonly task: string;
  readonly profile?: string;
  readonly background?: boolean;
}

/** One `dispatch` call: its tasks, and which of them a child has claimed. */
export interface DispatchCall {
  readonly tasks: readonly DispatchTask[];
  readonly claimed: Set<number>;
}

const STORAGE = Symbol.for('dotconfig/pi/dispatch-context');

function storage(): AsyncLocalStorage<DispatchCall> {
  const existing: unknown = Reflect.get(globalThis, STORAGE);
  if (existing instanceof AsyncLocalStorage) return existing;
  const created = new AsyncLocalStorage<DispatchCall>();
  Reflect.set(globalThis, STORAGE, created);
  return created;
}

function toTask(value: unknown): DispatchTask {
  if (!isRecord(value)) return {task: ''};
  return {
    task: typeof value.task === 'string' ? value.task : '',
    ...(typeof value.profile === 'string' ? {profile: value.profile} : {}),
    ...(typeof value.background === 'boolean'
      ? {background: value.background}
      : {}),
  };
}

/** Runs `fn`, one `dispatch` call's execution, with `params` as its call. */
export function runInDispatch<T>(params: unknown, fn: () => T): T {
  const tasks = isRecord(params) ? params.tasks : undefined;
  const call: DispatchCall = {
    tasks: Array.isArray(tasks) ? tasks.map(toTask) : [],
    claimed: new Set(),
  };
  return storage().run(call, fn);
}

/** The `dispatch` call the current code runs inside, if any. */
export function currentDispatch(): DispatchCall | undefined {
  return storage().getStore();
}

/**
 * Claims the first unclaimed task of `call` whose text is `prompt`. Two tasks
 * with the same text in one call go to their children in the order the
 * children claim them.
 */
export function claimDispatchTask(
  call: DispatchCall | undefined,
  prompt: string,
): DispatchTask | undefined {
  if (!call) return undefined;
  const index = call.tasks.findIndex(
    (task, i) => !call.claimed.has(i) && task.task === prompt,
  );
  if (index === -1) return undefined;
  call.claimed.add(index);
  return call.tasks[index];
}
