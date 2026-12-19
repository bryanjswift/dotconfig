// Assembles the probe corpus from its groups and checks that the cases hang
// together. Most inputs live in text files next to their group, written
// exactly as bash reads them; the group's TypeScript file gives each one's
// expected result and marks.

import {isConfirmable} from './check/observe.ts';
import type {ExpectedPart, ProbeCase} from './probe-case.ts';

/** The cases of the corpus and anything that keeps them from fitting together. */
export type Corpus = {
  /** The cases, in the order their groups list them. */
  cases: ProbeCase[];
  /** What keeps the cases from fitting together; empty when they do. */
  problems: CorpusProblem[];
};

/** One way the corpus doesn't fit together. */
export type CorpusProblem =
  | {
      /** Two cases have the same id. */
      type: 'duplicate-id';
      /** The case's id. */
      id: string;
    }
  | {
      /** A case names an input its group's text file doesn't hold. */
      type: 'missing-source';
      /** The case's id. */
      id: string;
    }
  | {
      /** The text file holds an input no case gives a result for. */
      type: 'unused-source';
      /** The id the text file gives the input. */
      id: string;
    }
  | {
      /** A case's input is empty or only whitespace. */
      type: 'empty-source';
      /** The case's id. */
      id: string;
    }
  | {
      /** A case bash only parses has a part marked as confirmed by bash. */
      type: 'parse-only-part-seen-by-bash';
      /** The case's id. */
      id: string;
      /** The part's position in the expected result, such as `[0].parts[1]`. */
      path: string;
    }
  | {
      /** A part marked as worked out by hand encloses one bash confirms. */
      type: 'bash-part-inside-hand-part';
      /** The case's id. */
      id: string;
      /** The part's position in the expected result, such as `[0].parts[1]`. */
      path: string;
    }
  | {
      /**
       * A part bash confirms runs no program and creates no named file, so
       * nothing bash does could confirm it.
       */
      type: 'unobservable-part';
      /** The case's id. */
      id: string;
      /** The part's position in the expected result, such as `[0].parts[1]`. */
      path: string;
    };

/** A case whose input comes from its group's text file. */
export type SourcedCase = Omit<ProbeCase, 'source'>;

/**
 * The inputs in a group's text file, by id. Each input starts after a line
 * `### <id>` and runs to the next such line; the newline before that line,
 * or at the end of the file, isn't part of it. Lines before the first
 * header are a preamble.
 */
export function parseSources(text: string): {
  sources: Map<string, string>;
  duplicates: string[];
} {
  const sources = new Map<string, string>();
  const duplicates: string[] = [];
  let current: {id: string; lines: string[]} | undefined;
  const finish = () => {
    if (current === undefined) {
      return;
    } else if (sources.has(current.id)) {
      duplicates.push(current.id);
    } else {
      sources.set(current.id, current.lines.join('\n'));
    }
  };
  const lines = text.endsWith('\n')
    ? text.slice(0, -1).split('\n')
    : text.split('\n');
  for (const line of lines) {
    const header = SOURCE_HEADER.exec(line);
    if (header?.[1] !== undefined) {
      finish();
      current = {id: header[1], lines: []};
    } else {
      current?.lines.push(line);
    }
  }
  finish();
  return {sources, duplicates};
}

const SOURCE_HEADER = /^### (\S+)$/;

/** A group's cases with their inputs filled in from its text file. */
export function sourcedCases(text: string, specs: SourcedCase[]): Corpus {
  const {sources, duplicates} = parseSources(text);
  const problems: CorpusProblem[] = duplicates.map((id) => ({
    type: 'duplicate-id',
    id,
  }));
  const cases: ProbeCase[] = [];
  const used = new Set<string>();
  for (const spec of specs) {
    const source = sources.get(spec.id);
    if (source === undefined) {
      problems.push({type: 'missing-source', id: spec.id});
    } else {
      used.add(spec.id);
      cases.push({...spec, source});
    }
  }
  for (const id of sources.keys()) {
    if (!used.has(id)) {
      problems.push({type: 'unused-source', id});
    }
  }
  return {cases, problems};
}

/** The corpus made of the given groups, with every case checked. */
export function corpus(groups: Corpus[]): Corpus {
  const cases = groups.flatMap((group) => group.cases);
  const problems = groups.flatMap((group) => group.problems);
  const seen = new Set<string>();
  for (const probeCase of cases) {
    if (seen.has(probeCase.id)) {
      problems.push({type: 'duplicate-id', id: probeCase.id});
    }
    seen.add(probeCase.id);
    problems.push(...caseProblems(probeCase));
  }
  return {cases, problems};
}

/** What's inconsistent about one case's marks. */
function caseProblems(probeCase: ProbeCase): CorpusProblem[] {
  const {id, expected} = probeCase;
  const problems: CorpusProblem[] = [];
  if (probeCase.source.trim() === '') {
    problems.push({type: 'empty-source', id});
  }
  if (expected.type === 'error') {
    return problems;
  }
  const visit = (parts: ExpectedPart[], prefix: string, inHand: boolean) => {
    parts.forEach((part, index) => {
      const path = `${prefix}[${index}]`;
      const byBash = part.seenBy !== 'hand';
      if (byBash && probeCase.probe === 'parse-only') {
        problems.push({type: 'parse-only-part-seen-by-bash', id, path});
      } else if (byBash && inHand) {
        problems.push({type: 'bash-part-inside-hand-part', id, path});
      } else if (byBash && !isConfirmable(part, probeCase.seed)) {
        problems.push({type: 'unobservable-part', id, path});
      }
      if (part.type === 'construct') {
        visit(part.parts, `${path}.parts`, inHand || part.seenBy === 'hand');
      }
    });
  };
  visit(expected.parts, '', false);
  return problems;
}
