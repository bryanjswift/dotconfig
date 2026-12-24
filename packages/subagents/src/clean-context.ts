// Keeps every dispatched child starting from a clean context.
//
// Since 0.10.0, a `dispatch` task in @nicknisi/pi-subagents can set `fork` to
// start its child from a copy of the parent's conversation. A task is meant to
// carry everything its child needs, so index.ts takes the option away.
//
// Hiding it from the parameters models see isn't enough: pi passes on
// parameters a tool doesn't declare, so each call drops it too.

import {isRecord} from '@dotconfig/shared/is-record';

const FORK = 'fork';

/**
 * Removes the `fork` option from `dispatch`'s parameter schema. It changes the
 * schema in place, because TypeBox keeps hidden properties on its schemas that
 * a copy would lose; the package builds a new schema for each registration.
 */
export function hideFork(parameters: unknown): void {
  const tasks = property(property(parameters, 'properties'), 'tasks');
  const taskOptions = property(property(tasks, 'items'), 'properties');
  if (isRecord(taskOptions)) Reflect.deleteProperty(taskOptions, FORK);
}

/** A copy of one `dispatch` call's parameters, with `fork` dropped from every task. */
export function withoutFork<T>(params: T): T {
  const copy = structuredClone(params);
  const tasks = property(copy, 'tasks');
  if (Array.isArray(tasks)) {
    for (const task of tasks) {
      if (isRecord(task)) Reflect.deleteProperty(task, FORK);
    }
  }
  return copy;
}

function property(value: unknown, name: string): unknown {
  return isRecord(value) ? value[name] : undefined;
}
