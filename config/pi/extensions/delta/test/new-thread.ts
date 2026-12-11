// Moving a session to a new thread (SPEC.md S6.7) while a command waits on
// Delta, for the tests of what then happens to that command's answers.

import type {DeltaSession} from '../session.ts';
import {inside, waitFor} from './helpers.ts';

/** The calls `holdCli` saw, and the way to let held answers through. */
export interface Held {
  calls: unknown[][];
  /** Whether a call is being held now. */
  holding: boolean;
  release(): void;
}

/**
 * Replaces the session's `delta` command `name`: the calls `when` picks get
 * their answer (the real one, or `answer`'s) only after `release()`.
 */
export function holdCli(
  session: DeltaSession,
  name: string,
  when: (args: unknown[], n: number) => boolean,
  answer?: (real: () => Promise<unknown>) => Promise<unknown>,
): Held {
  const cli = inside(session).cli;
  const real = cli[name].bind(cli);
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held: Held = {calls: [], holding: false, release: () => release()};
  cli[name] = async (...args: unknown[]) => {
    held.calls.push(args);
    const pick = when(args, held.calls.length);
    const result = await (answer ? answer(() => real(...args)) : real(...args));
    if (pick) {
      held.holding = true;
      await released;
    }
    return result;
  };
  return held;
}

/**
 * Moves the session to a new thread (S6.7), as when its state and Delta
 * can't be made to agree, and waits until it records into that thread.
 */
export async function moveToNewThread(session: DeltaSession): Promise<string> {
  const before = session.status();
  inside(session).restartInNewGeneration('a test moved it');
  await waitFor(() => {
    const now = session.status();
    return (
      now.generation === before.generation + 1 &&
      now.connection === 'connected' &&
      !!now.threadId
    );
  }, 'the new thread');
  return session.status().threadId ?? '';
}
