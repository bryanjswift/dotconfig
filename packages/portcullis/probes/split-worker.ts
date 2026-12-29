// Run the synchronous splitter where the probe tests can interrupt it.
import {parentPort} from 'node:worker_threads';
import {splitBash} from '../src/split-bash.ts';

parentPort?.on('message', (source: string) => {
  parentPort?.postMessage(splitBash(source));
});
