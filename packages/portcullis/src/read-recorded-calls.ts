import {isUtf8} from 'node:buffer';
import {
  type Dirent,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import {homedir} from 'node:os';
import {isAbsolute, join, resolve, sep} from 'node:path';
import {isRecord} from '@dotconfig/shared/is-record';

/** Which process owns a session. */
export type SessionType = 'pi' | 'subagent';

/** A selected session file, its type and how that type was established. */
type Session = {
  /** Absolute session file name. */
  file: string;
  /** The session's owner. */
  sessionType: SessionType;
  /** Whether the storage location establishes the type. */
  source: 'storage' | 'assumed';
};

/** Which array the reference indexes: assistant content or nestedCalls.calls. */
type CallOrigin =
  | {origin: 'assistant'}
  | {
      origin: 'nested';
      /** ID on the enclosing result, absent when missing or unreadable. */
      outerToolCallId?: string;
    };

/** Missing context or visibility specific to one recorded call. */
export type CallGap =
  | 'missing-tool-call-id'
  | 'missing-name'
  | 'missing-input'
  | 'inner-calls-not-visible'
  | 'inner-calls-incomplete'
  | DirectoryGap;

/** One occurrence, with evaluator-only data separate from the report reference. */
export type RecordedCall = {
  /** Identifies a request without copying its input. */
  reference: Session &
    CallOrigin & {
      /** One-based JSONL line number. */
      line: number;
      /** Zero-based position in the array indicated by origin. */
      index: number;
      /** The request ID, absent if unreadable and not necessarily unique. */
      toolCallId?: string;
    };
  /** Report-safe reasons for missing context or limited inner-call visibility. */
  gaps: CallGap[];
  /** Never include these values in a report. */
  evaluation: {
    /** Requested tool, absent if unreadable. */
    name?: string;
    /** Arguments, absent when not recorded as an object. */
    input?: Record<string, unknown>;
    /** Recorded working directory, absent when not reliable. */
    cwd?: string;
  };
};

/** Absolute session directory prefixes, including the trailing separator. */
type StorageRoots = Record<SessionType, string>;

/**
 * Before 0b140d5, pi-shared also wrote children under pi's sessions root.
 * Both children and forks have parentSession, so only a readable header
 * without that link rules out a child there.
 */
function sessionAt(
  file: string,
  expected: SessionType,
  roots: StorageRoots,
  first?: Record<string, unknown>,
): Session {
  const piMatch = file.startsWith(roots.pi) ? roots.pi.length : 0;
  const childMatch = file.startsWith(roots.subagent)
    ? roots.subagent.length
    : 0;
  if (
    piMatch > childMatch &&
    first?.type === 'session' &&
    !('parentSession' in first)
  ) {
    return {file, sessionType: 'pi', source: 'storage'};
  } else if (childMatch > piMatch) {
    return {file, sessionType: 'subagent', source: 'storage'};
  } else {
    return {file, sessionType: expected, source: 'assumed'};
  }
}

/** Why a recorded call has no trustworthy base for relative paths. */
type DirectoryGap = 'missing-cwd' | 'invalid-cwd' | 'missing-parent';

/** A problem in a session that cannot be attributed to a recorded call. */
export type SessionGap = {
  /** One-based JSONL line within the containing session. */
  line: number;
} & (
  | {
      /** A line or container failure has no item to locate. */
      index?: never;
      /** No array is identified for a line or container failure. */
      origin?: never;
      reason:
        | 'invalid-json'
        | 'invalid-entry'
        | 'unmatched-result'
        | 'invalid-nested-record'
        | 'incomplete-nested-record';
    }
  | {
      reason: 'invalid-entry';
      /** Assistant content or the result's nestedCalls.calls array. */
      origin: CallOrigin['origin'];
      /** Zero-based position of the unreadable item in that array. */
      index: number;
    }
);

/** The records decoded from one file, even if none are usable. */
type SessionRecords = {
  /** Occurrences to evaluate in record order. */
  calls: RecordedCall[];
  /** Problems not associated with a recorded call. */
  gaps: SessionGap[];
};

/** A readable session and the records attributed to it. */
export type RecordedSession = Session & SessionRecords;

/** A path that could not be read as a session or traversed as a directory. */
export type SelectionGap = {
  /** Unreadable selection or child. */
  file: string;
  /** Failure before session decoding. */
  reason: 'cannot-read';
  /** Filesystem error code or `not-regular-file`, never error text. */
  cause: string;
};

/** All readable sessions and separate selection failures. */
export type Recording = {
  /** One group per file, including sessions with no recorded calls. */
  sessions: RecordedSession[];
  /** Failures without a decoded session. */
  gaps: SelectionGap[];
};

/**
 * Historical storage locations used for classification, not selection.
 * A more specific root takes precedence. Ties leave the type assumed.
 */
export type SessionStorage = {
  /** Base for conventional locations, defaulting to the user's home. */
  home?: string;
  /** pi session root, defaulting to ~/.pi/agent/sessions. */
  piSessionsDir?: string;
  /** Child session root, defaulting to ~/.local/state/pi-subagents/sessions. */
  subagentSessionsDir?: string;
};

/** Reads recorded calls for offline replay without running them. */
export function readRecordedCalls(
  path: string,
  expected: SessionType,
  {
    home = homedir(),
    piSessionsDir = join(home, '.pi/agent/sessions'),
    subagentSessionsDir = join(home, '.local/state/pi-subagents/sessions'),
  }: SessionStorage = {},
): Recording {
  const roots = {
    pi: join(resolve(piSessionsDir), sep),
    subagent: join(resolve(subagentSessionsDir), sep),
  };
  const recording: Recording = {sessions: [], gaps: []};
  const file = resolve(path);
  if (!isDecisionLog(file)) readSelection(file, expected, roots, recording);
  return recording;
}

function isDecisionLog(path: string): boolean {
  return path.endsWith('-pi-automode.jsonl');
}

/** Select session files and subdirectories without inheriting filesystem order. */
function selectedChildren(directory: string, entries: Dirent[]): string[] {
  return entries
    .filter(
      (entry) =>
        !isDecisionLog(entry.name) &&
        (entry.isDirectory() ||
          (entry.isFile() && entry.name.endsWith('.jsonl'))),
    )
    .map((entry) => resolve(directory, entry.name))
    .sort();
}

/** What was read from one selected path, before decoding or traversal. */
type Selection =
  | {
      type: 'file';
      /** Raw session bytes, decoded one record at a time. */
      bytes: Buffer;
    }
  | {
      type: 'directory';
      /** Children to consider for replay. */
      entries: Dirent[];
    };

/**
 * Follow links in the supplied path. Within directories, skip symlinks and
 * visit regular JSONL files in stable order.
 */
function readSelection(
  file: string,
  expected: SessionType,
  roots: StorageRoots,
  recording: Recording,
): void {
  let selection: Selection;
  try {
    // Check the target before reading, but keep the selected path for references.
    const target = realpathSync.native(file);
    if (isDecisionLog(target)) return;
    const stats = statSync(target);
    if (stats.isDirectory()) {
      selection = {
        type: 'directory',
        entries: readdirSync(target, {withFileTypes: true}),
      };
    } else if (stats.isFile()) {
      selection = {type: 'file', bytes: readFileSync(target)};
    } else {
      recording.gaps.push({
        file,
        reason: 'cannot-read',
        cause: 'not-regular-file',
      });
      return;
    }
  } catch (reason) {
    if (
      !(reason instanceof Error) ||
      !('code' in reason) ||
      typeof reason.code !== 'string'
    ) {
      throw reason;
    }
    recording.gaps.push({file, reason: 'cannot-read', cause: reason.code});
    return;
  }
  if (selection.type === 'file') {
    recording.sessions.push(
      decodeSession(file, expected, roots, selection.bytes),
    );
  } else {
    for (const child of selectedChildren(file, selection.entries)) {
      readSelection(child, expected, roots, recording);
    }
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Keep even a damaged request, accounting for each missing field at its position. */
function recordRequest(
  records: SessionRecords,
  reference: RecordedCall['reference'],
  request: Record<string, unknown>,
  cwd: Directory,
): RecordedCall {
  const gaps: CallGap[] = [];
  const evaluation: RecordedCall['evaluation'] = {};
  if (isNonEmptyString(request.id)) reference.toolCallId = request.id;
  else gaps.push('missing-tool-call-id');
  if (isNonEmptyString(request.name)) evaluation.name = request.name;
  else gaps.push('missing-name');
  if (isRecord(request.arguments)) evaluation.input = request.arguments;
  else gaps.push('missing-input');
  if ('path' in cwd) evaluation.cwd = cwd.path;
  else gaps.push(cwd.reason);
  const call = {reference, evaluation, gaps};
  records.calls.push(call);
  return call;
}

/** A historical base path, or the gap preventing its use. */
type Directory =
  | {
      /** Absolute path as recorded, without resolving symlinks. */
      path: string;
    }
  | {
      /** Why the directory cannot be supplied. */
      reason: DirectoryGap;
    };

/** One session entry's directory, ancestry and contribution to result matching. */
type EntryState = {
  /** Last directory on this path. */
  cwd: Directory;
  /** Previous entry on the path, absent at the root or after a broken link. */
  parent?: EntryState;
  /** Requests in this entry, in content order. */
  requests: RecordedCall[];
  /** Request this entry answers, absent unless a result matches. */
  answered?: RecordedCall;
};

/** Match an unanswered request on this path, preferring an exact ID and name. */
function matchResult(
  parent: EntryState | undefined,
  result: Record<string, unknown>,
): RecordedCall | undefined {
  const {toolCallId: id, toolName} = result;
  if (!isNonEmptyString(id)) return undefined;
  let unnamed: RecordedCall | undefined;
  const answered = new Set<RecordedCall>();
  for (let entry = parent; entry; entry = entry.parent) {
    if (entry.answered) answered.add(entry.answered);
    for (const call of entry.requests) {
      if (call.reference.toolCallId !== id || answered.has(call)) continue;
      if (!isNonEmptyString(toolName)) {
        // Without a result name, the first eligible ID match is the best we have.
        return call;
      } else if (call.evaluation.name === toolName) {
        return call;
      } else if (!call.evaluation.name) {
        // Keep the first unnamed request only if no exact match turns up.
        unnamed ??= call;
      } else {
        // Conflicting names rule out a match even when the ID repeats.
      }
    }
  }
  return unnamed;
}

/** Accept only absolute paths, never relative to the replay process. */
function recordedDirectory(value: unknown): Directory {
  if (value == null) {
    return {reason: 'missing-cwd'};
  } else if (
    typeof value === 'string' &&
    isAbsolute(value) &&
    !value.includes('\0')
  ) {
    return {path: value};
  } else {
    return {reason: 'invalid-cwd'};
  }
}

/** pi's prompt writer wraps cwd in tags; session-format.md shows a bare path. */
function directorySection(value: unknown): Directory {
  if (typeof value !== 'string') return recordedDirectory(value);
  const tagged = /^<cwd>\n(.*)\n<\/cwd>$/s.exec(value);
  return recordedDirectory(tagged ? tagged[1] : value);
}

/** Recognize pi's NestedCallRecorder shape even after both identity fields are lost. */
function hasNestedRequestEvidence(request: Record<string, unknown>): boolean {
  const {id, name} = request;
  if (isNonEmptyString(id) || isNonEmptyString(name)) return true;
  const {status, argumentsBytes} = request;
  const omitted =
    typeof argumentsBytes === 'number' &&
    Number.isSafeInteger(argumentsBytes) &&
    argumentsBytes > 0;
  return (
    (status === 'ok' || status === 'error' || status === 'unfinished') &&
    (isRecord(request.arguments) || omitted)
  );
}

/**
 * Return whether a nested record is visible, even if incomplete. pi's
 * NestedCallRecorder flattens all depths onto the outer tool result.
 */
function recordNestedCalls(
  records: SessionRecords,
  session: Session,
  line: number,
  message: Record<string, unknown>,
  {cwd, answered}: EntryState,
): boolean {
  const nested = message.nestedCalls;
  if (nested === undefined) return false;
  if (!isRecord(nested) || !Array.isArray(nested.calls)) {
    records.gaps.push({line, reason: 'invalid-nested-record'});
    return false;
  }
  if (nested.complete !== true) {
    if (answered) {
      // Sibling results can answer the same request occurrence.
      if (!answered.gaps.includes('inner-calls-incomplete')) {
        answered.gaps.push('inner-calls-incomplete');
      }
    } else {
      records.gaps.push({line, reason: 'incomplete-nested-record'});
    }
  }
  for (const [index, request] of nested.calls.entries()) {
    if (!isRecord(request) || !hasNestedRequestEvidence(request)) {
      records.gaps.push({
        line,
        origin: 'nested',
        index,
        reason: 'invalid-entry',
      });
      continue;
    }
    const reference: RecordedCall['reference'] = {
      ...session,
      origin: 'nested',
      line,
      index,
    };
    if (isNonEmptyString(message.toolCallId)) {
      reference.outerToolCallId = message.toolCallId;
    }
    recordRequest(records, reference, request, cwd);
  }
  return true;
}

/** Decode a session without consulting the filesystem, even for historical paths. */
function decodeSession(
  file: string,
  expected: SessionType,
  roots: StorageRoots,
  contents: Buffer,
): RecordedSession {
  const records: SessionRecords = {calls: [], gaps: []};
  let session: Session | undefined;
  const {gaps} = records;
  let root: EntryState = {cwd: {reason: 'missing-cwd'}, requests: []};
  const entries = new Map<string, EntryState>();
  const unseen = new Set<RecordedCall>();
  let previous = root;
  let linear = false;
  let start = 0;
  for (let line = 1; start < contents.length; line++) {
    const newline = contents.indexOf(0x0a, start);
    const end = newline === -1 ? contents.length : newline;
    const bytes = contents.subarray(start, end);
    start = end + 1;
    // Lossy decoding could silently change a valid-looking argument or path.
    if (!isUtf8(bytes)) {
      gaps.push({line, reason: 'invalid-json'});
      continue;
    }
    const text = bytes.toString('utf8');
    if (!text.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(text);
    } catch (reason) {
      if (!(reason instanceof SyntaxError)) throw reason;
      gaps.push({line, reason: 'invalid-json'});
      continue;
    }
    if (!isRecord(entry) || typeof entry.type !== 'string') {
      gaps.push({line, reason: 'invalid-entry'});
      continue;
    }
    session ??= sessionAt(file, expected, roots, entry);
    if (entry.type === 'session') {
      root = {cwd: recordedDirectory(entry.cwd), requests: []};
      previous = root;
      // SessionManager migrates unversioned and v1 sessions in file order.
      linear = entry.version === undefined || entry.version === 1;
      continue;
    }
    let parent: EntryState | undefined;
    if (entry.parentId === null) {
      parent = root;
    } else if (typeof entry.parentId === 'string') {
      parent = entries.get(entry.parentId);
    } else if (linear && entry.parentId === undefined) {
      parent = previous;
    } else {
      parent = undefined;
    }
    const state: EntryState = {
      parent,
      cwd: parent?.cwd ?? {reason: 'missing-parent'},
      requests: [],
    };
    previous = state;
    if (typeof entry.id === 'string') entries.set(entry.id, state);
    const system =
      entry.type === 'compaction' ? entry.systemMessage : entry.message;
    if (
      (entry.type === 'message' || entry.type === 'compaction') &&
      isRecord(system) &&
      system.role === 'system' &&
      isRecord(system.sections) &&
      'cwd' in system.sections
    ) {
      state.cwd = directorySection(system.sections.cwd);
    }
    if (entry.type !== 'message') continue;
    const message = entry.message;
    if (!isRecord(message) || typeof message.role !== 'string') {
      gaps.push({line, reason: 'invalid-entry'});
      continue;
    }
    switch (message.role) {
      case 'toolResult': {
        state.answered = matchResult(parent, message);
        if (!state.answered) gaps.push({line, reason: 'unmatched-result'});
        const visible = recordNestedCalls(
          records,
          session,
          line,
          message,
          state,
        );
        if (visible && state.answered) unseen.delete(state.answered);
        break;
      }
      case 'assistant':
        if (!Array.isArray(message.content)) {
          gaps.push({line, reason: 'invalid-entry'});
          break;
        }
        for (const [index, request] of message.content.entries()) {
          if (!isRecord(request) || typeof request.type !== 'string') {
            gaps.push({
              line,
              origin: 'assistant',
              index,
              reason: 'invalid-entry',
            });
          } else if (request.type === 'toolCall') {
            const call = recordRequest(
              records,
              {...session, origin: 'assistant', line, index},
              request,
              state.cwd,
            );
            state.requests.push(call);
            if (call.evaluation.name === 'codemode') unseen.add(call);
          } else {
            // Text, thinking and other content blocks are not requests.
          }
        }
        break;
      default:
        break;
    }
  }
  // An absent result tells us no more about inner calls than an older result
  // without nestedCalls. Neither establishes a count.
  for (const call of unseen) call.gaps.push('inner-calls-not-visible');
  return {...(session ?? sessionAt(file, expected, roots)), ...records};
}
