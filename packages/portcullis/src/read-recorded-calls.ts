import {isUtf8} from 'node:buffer';
import {
  type Dirent,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import {homedir} from 'node:os';
import {isAbsolute, resolve, sep} from 'node:path';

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

/** One occurrence, with evaluator-only data separate from the report reference. */
export type RecordedCall = {
  /** Identifies a request without copying its input. */
  reference: Session & {
    /** One-based JSONL line number. */
    line: number;
    /** Zero-based position in the message's content. */
    index: number;
    /** The request ID, absent if unreadable and not necessarily unique. */
    toolCallId?: string;
  };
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

/**
 * Before 0b140d5, pi-shared also wrote children under pi's sessions root.
 * Both children and forks have parentSession, so only a readable header
 * without that link rules out a child there.
 */
function sessionAt(
  file: string,
  expected: SessionType,
  home: string,
  first: Record<string, unknown>,
): Session {
  if (
    file.startsWith(resolve(home, '.pi/agent/sessions') + sep) &&
    first.type === 'session' &&
    !('parentSession' in first)
  ) {
    return {file, sessionType: 'pi', source: 'storage'};
  } else if (
    file.startsWith(resolve(home, '.local/state/pi-subagents/sessions') + sep)
  ) {
    return {file, sessionType: 'subagent', source: 'storage'};
  } else {
    return {file, sessionType: expected, source: 'assumed'};
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Location within one session, independent of the decoded data. */
type Location = {
  /** Absolute session file name. */
  file: string;
  /** One-based JSONL line. */
  line: number;
};

/** Why a recorded call has no trustworthy base for relative paths. */
type DirectoryGap = 'missing-cwd' | 'invalid-cwd' | 'missing-parent';

/** A report-safe explanation for missing or unreadable data. */
export type SessionGap =
  | {
      /** Unreadable selection or child. */
      file: string;
      reason: 'cannot-read';
      /** Filesystem error code or `not-regular-file`, never error text. */
      cause: string;
    }
  | (Location & {
      /** Position within the message, absent for a whole-line gap. */
      index?: number;
      /** Fixed category, never parse errors that could quote the input. */
      reason:
        | 'invalid-json'
        | 'invalid-entry'
        | 'missing-tool-call-id'
        | 'missing-name'
        | 'missing-input'
        | 'unmatched-result'
        | DirectoryGap;
    });

/** All requests and gaps in the selection, in file and record order. */
export type Recording = {
  /** Occurrences to evaluate. */
  calls: RecordedCall[];
  /** Problems to account for alongside the calls. */
  gaps: SessionGap[];
};

/** Reads recorded calls for offline replay without running them. */
export function readRecordedCalls(
  path: string,
  expected: SessionType,
  home = homedir(),
): Recording {
  const recording: Recording = {calls: [], gaps: []};
  const file = resolve(path);
  if (!isDecisionLog(file)) readSelection(file, expected, home, recording);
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
  home: string,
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
    decodeSession(file, expected, home, selection.bytes, recording);
  } else {
    for (const child of selectedChildren(file, selection.entries)) {
      readSelection(child, expected, home, recording);
    }
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Keep even a damaged request, accounting for each missing field at its position. */
function recordRequest(
  recording: Recording,
  session: Session,
  line: number,
  index: number,
  request: Record<string, unknown>,
  cwd: Directory,
): RecordedCall {
  const at = {file: session.file, line, index};
  const reference: RecordedCall['reference'] = {...session, line, index};
  const evaluation: RecordedCall['evaluation'] = {};
  if (isNonEmptyString(request.id)) reference.toolCallId = request.id;
  else recording.gaps.push({...at, reason: 'missing-tool-call-id'});
  if (isNonEmptyString(request.name)) evaluation.name = request.name;
  else recording.gaps.push({...at, reason: 'missing-name'});
  if (isObject(request.arguments)) evaluation.input = request.arguments;
  else recording.gaps.push({...at, reason: 'missing-input'});
  if ('path' in cwd) evaluation.cwd = cwd.path;
  else recording.gaps.push({...at, reason: cwd.reason});
  const call = {reference, evaluation};
  recording.calls.push(call);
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

/** Append requests from a single session without consulting the filesystem. */
function decodeSession(
  file: string,
  expected: SessionType,
  home: string,
  contents: Buffer,
  recording: Recording,
): void {
  let session: Session | undefined;
  const {gaps} = recording;
  let root: EntryState = {cwd: {reason: 'missing-cwd'}, requests: []};
  const entries = new Map<string, EntryState>();
  let previous = root;
  let linear = false;
  let start = 0;
  for (let line = 1; start < contents.length; line++) {
    const newline = contents.indexOf(0x0a, start);
    const end = newline === -1 ? contents.length : newline;
    const bytes = contents.subarray(start, end);
    start = end + 1;
    const at = {file, line};
    // Lossy decoding could silently change a valid-looking argument or path.
    if (!isUtf8(bytes)) {
      gaps.push({...at, reason: 'invalid-json'});
      continue;
    }
    const text = bytes.toString('utf8');
    if (!text.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(text);
    } catch (reason) {
      if (!(reason instanceof SyntaxError)) throw reason;
      gaps.push({...at, reason: 'invalid-json'});
      continue;
    }
    if (!isObject(entry) || typeof entry.type !== 'string') {
      gaps.push({...at, reason: 'invalid-entry'});
      continue;
    }
    session ??= sessionAt(file, expected, home, entry);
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
    const branch: EntryState = {
      parent,
      cwd: parent?.cwd ?? {reason: 'missing-parent'},
      requests: [],
    };
    previous = branch;
    if (typeof entry.id === 'string') entries.set(entry.id, branch);
    const system =
      entry.type === 'compaction' ? entry.systemMessage : entry.message;
    if (
      (entry.type === 'message' || entry.type === 'compaction') &&
      isObject(system) &&
      system.role === 'system' &&
      isObject(system.sections) &&
      'cwd' in system.sections
    ) {
      branch.cwd = directorySection(system.sections.cwd);
    }
    if (entry.type !== 'message') continue;
    const message = entry.message;
    if (!isObject(message) || typeof message.role !== 'string') {
      gaps.push({...at, reason: 'invalid-entry'});
      continue;
    }
    if (message.role === 'toolResult') {
      branch.answered = matchResult(parent, message);
      if (!branch.answered) gaps.push({...at, reason: 'unmatched-result'});
    }
    if (message.role !== 'assistant') continue;
    if (!Array.isArray(message.content)) {
      gaps.push({...at, reason: 'invalid-entry'});
      continue;
    }
    for (const [index, request] of message.content.entries()) {
      if (!isObject(request) || typeof request.type !== 'string') {
        gaps.push({...at, index, reason: 'invalid-entry'});
      } else if (request.type === 'toolCall') {
        const call = recordRequest(
          recording,
          session,
          at.line,
          index,
          request,
          branch.cwd,
        );
        branch.requests.push(call);
      }
    }
  }
}
