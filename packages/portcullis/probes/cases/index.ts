// The probe corpus (SPEC.md S6.3), assembled from its groups.

import {readFileSync} from 'node:fs';
import {
  type Corpus,
  corpus,
  type SourcedCase,
  sourcedCases,
} from '../corpus.ts';
import {BASH_VERSIONS, BASH_VERSIONS_CONTROL} from './bash-versions.ts';
import {HIDDEN} from './hidden.ts';
import {PARSERS} from './parsers.ts';
import {PRIOR_ART, PRIOR_ART_CONTROL} from './prior-art.ts';
import {STRESS} from './stress.ts';

/** A group whose inputs are in the text file of the given name here. */
function group(file: string, specs: SourcedCase[]): Corpus {
  const text = readFileSync(new URL(file, import.meta.url), 'utf8');
  return sourcedCases(text, specs);
}

export const CORPUS: Corpus = corpus([
  group('parsers.txt', PARSERS),
  group('hidden.txt', HIDDEN),
  group('prior-art.txt', PRIOR_ART),
  {cases: PRIOR_ART_CONTROL, problems: []},
  group('bash-versions.txt', BASH_VERSIONS),
  {cases: BASH_VERSIONS_CONTROL, problems: []},
  {cases: STRESS, problems: []},
]);
