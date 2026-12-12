// What a session under test does to its mount process, in order with what
// the stand-in records in `events.jsonl` (a `thread capture stop` adds a
// line there as it finishes). The session is given a `delta` CLI that adds
// each signal it sends a mount to the same file, synchronously, before the
// signal is sent; so the file's order is the order in which things
// happened, whatever the machine's speed. That CLI can also keep chosen
// signals from being sent, as for a mount that ignores them or can't be
// stopped at all.

import {appendFileSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {createDeltaCli, type DeltaCli} from '../cli.ts';
import {type FakeDelta, testConfig} from './helpers.ts';

export interface FakeEvent {
  event: 'capture stop done' | 'mount signalled';
  pid: number;
  toolCallId?: string;
  signal?: string;
}

const file = (fake: FakeDelta) => path.join(fake.dir, 'events.jsonl');

/** Everything recorded so far, in order. */
export function events(fake: FakeDelta): FakeEvent[] {
  try {
    return readFileSync(file(fake), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as FakeEvent);
  } catch {
    return [];
  }
}

/**
 * The CLI a session in `cwd` builds for itself, except that each signal it
 * sends a mount is first recorded, and then sent only if `withheld` doesn't
 * hold it back.
 */
export function signalledCli(
  fake: FakeDelta,
  cwd: string,
  withheld: (signal: string) => boolean = () => false,
): DeltaCli {
  const config = testConfig(fake);
  const cli = createDeltaCli({
    binary: config.deltaBinary,
    source: config.source,
    acknowledge: config.acknowledge,
    participateName: config.participateName,
    cwd,
  });
  return {
    ...cli,
    spawnMount: (reference, directory, handlers) => {
      const child = cli.spawnMount(reference, directory, handlers);
      const sends = (signal: string) => {
        const event: FakeEvent = {
          event: 'mount signalled',
          pid: child.pid as number,
          signal,
        };
        appendFileSync(file(fake), `${JSON.stringify(event)}\n`);
        return !withheld(signal);
      };
      return new Proxy(child, {
        get(target, key) {
          if (key === 'kill') {
            return (signal: NodeJS.Signals = 'SIGTERM') => {
              if (sends(signal)) target.kill(signal);
            };
          }
          if (key === 'killNow') {
            return (signal: NodeJS.Signals) => {
              if (sends(signal)) target.killNow(signal);
            };
          }
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
}
