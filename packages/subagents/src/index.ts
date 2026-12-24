// Loads @nicknisi/pi-subagents (the `dispatch` and `fleet` tools) so that
// every subagent runs the guardrails, require-gpg-unlocked and
// pi-automode, plus pi-exa's web tools when the parent has them.
//
// The package starts children with no extensions unless it's given an
// `extensionPaths` list. This extension passes a function, which the package
// calls again for every spawn and every resumed run:
//
// - require-gpg-unlocked is resolved from this workspace's dependencies.
// - pi-automode is found through the file the parent loaded it from, the
//   source of its `automode_inspect` tool, so children run the same version.
//
// - pi-exa is found the same way, through the source of its `deep_search_exa`
//   tool, the one tool it registers whatever its MCP server returns.
//
// The guardrails fail closed. Versions of the package before 0.9.0 ignore
// `extensionPaths`, so if an older one is installed, this extension throws at
// load and `dispatch` doesn't exist, rather than running children without
// guardrails. If either guardrail can't be found when a child starts, that
// child doesn't start. pi-exa isn't a guardrail: if the parent doesn't have
// it, children start without web tools. The package also refuses to start a
// child when any listed extension fails to load, so a broken pi-exa stops
// every child.
//
// A child sees pi-exa's tools only when its `dispatch` tool list names them.
// pi-exa applies its own settings (pi-exa.json, such as `/exa-disable` or
// deep search off) on `session_start`, so children don't follow them, and the
// tool list is the only control. Children are disposed without
// `session_shutdown`, so a child that used Exa doesn't close its MCP client.
//
// automode-router is left out on purpose. Children share the parent's model
// registry, so they already route classifier requests through the parent's
// `automode/same-provider-fast`, and pick the classifier model from the
// parent's provider. A child's own copy would replace the parent's virtual
// model, and once the child ended every classifier request in the parent
// failed on the child's stale context.
//
// Children don't receive `session_start`, so an extension added to the list
// must not depend on it to set itself up.
//
// The package's `dispatch` text describes its own defaults: children run
// "hermetically (no user extensions…)", and a refused write task is told to
// resubmit with `allowTreeMutation`. Models took that to mean children can't
// reach the web, and retried builders in the shared tree instead of a
// worktree. `DISPATCH_TEXT` replaces those passages, in the description, the
// prompt rules and the refusal, with what children get here; it only changes
// text, not how `dispatch` behaves. A passage the package no longer contains
// is left as it is, without an error, so after a package update the
// pi-subagents-maintenance skill's check-dispatch-text.mjs checks every `from`
// against the package.
//
// Children always start from a clean context: clean-context.ts takes away the
// package's `fork` option, which would copy the parent's conversation.
//
// Every `dispatch` call also runs inside runInDispatch() from
// @dotconfig/shared/dispatch-context, which keeps the call's tasks where its children's
// extensions can read them. subagent-telemetry uses them to label each
// child's metrics with the task that started it. Nothing else depends on it:
// without it, children run the same and only lose those labels.
//
// The runtime's files (run records, patch state, child sessions, workflow
// runs and worktrees) go under ~/.local/state/pi-subagents instead of
// ~/.pi/agent, through PI_SUBAGENTS_DIR, unless the environment already sets
// it. pi-automode's `write(~/.pi/*)` and `edit(~/.pi/*)` deny rules come
// before its inside-the-working-directory allow, so a worktree under
// ~/.pi/agent blocks every `write` and `edit` a builder child makes in it.
// pi-shared reads the variable each time it needs a path, so setting it here
// covers every spawn.
//
// Outside ~/.pi those deny rules no longer stop a tool from changing these
// files, so pi-automode's config needs rules of its own for them, except
// worktrees/, which builder children must write to:
//
// - sessions/ goes in `deniedPaths`, which blocks reading as well as
//   changing, like ~/.pi/agent/sessions/: these are full child transcripts,
//   and an interrupted run resumes from its transcript, so a changed one
//   steers the resumed child.
// - runs/, patches/ and workflow-runs/ get `write` and `edit` rules in
//   `permissions.deny`, which block only changes. A changed run record
//   points the startup cleanup at whatever directory it names, and a
//   changed patch lands on the work branch. Reading them stays open: the
//   `fleet` tool already hands any run's output to the model, and patches
//   are worth reading before they're applied.
//
// Neither kind of rule covers `bash`, whose commands go to the classifier.

import {existsSync, mkdirSync, readFileSync} from 'node:fs';
import {createRequire, findPackageJSON} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {runInDispatch} from '@dotconfig/shared/dispatch-context';
import {isRecord} from '@dotconfig/shared/is-record';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import piSubagents from '@nicknisi/pi-subagents';
import {hideFork, withoutFork} from './clean-context.ts';

const gpgCheck = createRequire(import.meta.url).resolve(
  '@dotconfig/require-gpg-unlocked',
);
const PI_SUBAGENTS = '@nicknisi/pi-subagents';
// The first version of the package with the `extensionPaths` option.
const EXTENSION_PATHS_VERSION = [0, 9, 0];
const AUTOMODE_TOOL = 'automode_inspect';
const EXA_TOOL = 'deep_search_exa';

/**
 * The version of the copy of the package that the import above resolves to.
 * The package's `exports` doesn't list its package.json, so Node finds it
 * through the package's entry. It's `unknown` when Node finds no package.json
 * or the one it finds has no version.
 */
function installedVersion(): string {
  const packageJson = findPackageJSON(PI_SUBAGENTS, import.meta.url);
  if (packageJson === undefined) {
    return 'unknown';
  }
  const manifest: unknown = JSON.parse(readFileSync(packageJson, 'utf8'));
  return isRecord(manifest) && typeof manifest.version === 'string'
    ? manifest.version
    : 'unknown';
}

// Compares major.minor.patch. A version that doesn't parse fails, so an
// unreadable version keeps `dispatch` off.
function atLeast(version: string, minimum: number[]): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return false;
  for (let i = 0; i < minimum.length; i++) {
    const part = Number(match[i + 1]);
    if (part !== minimum[i]) return part > minimum[i];
  }
  return true;
}

function toolSource(pi: ExtensionAPI, name: string): string | undefined {
  const source = pi.getAllTools().find((tool) => tool.name === name)
    ?.sourceInfo?.path;
  return source && path.isAbsolute(source) && existsSync(source)
    ? source
    : undefined;
}

function guardrailExtensions(pi: ExtensionAPI): string[] {
  if (!existsSync(gpgCheck)) {
    throw new Error(
      `Subagents not started: the GPG check is missing at ${gpgCheck}.`,
    );
  }
  const automode = toolSource(pi, AUTOMODE_TOOL);
  if (!automode) {
    throw new Error(
      `Subagents not started: pi-automode isn't loaded in this session (no \`${AUTOMODE_TOOL}\` tool from a file).`,
    );
  }
  return [gpgCheck, automode];
}

function childExtensions(pi: ExtensionAPI): string[] {
  const exa = toolSource(pi, EXA_TOOL);
  return [...guardrailExtensions(pi), ...(exa ? [exa] : [])];
}

type Rewrite = {from: string; to: string};

// Each `from` is exact text from the package's `dispatch` tool, with the
// description's source lines joined by single spaces.
// Exported for the pi-subagents-maintenance skill's check-dispatch-text.mjs.
export const DISPATCH_TEXT: {
  description: Rewrite[];
  promptGuidelines: Rewrite[];
  result: Rewrite[];
} = {
  description: [
    {
      from:
        'Each child runs hermetically (no user extensions/skills/context files) with a read-only tool ' +
        'allowlist unless overridden, and returns its final answer.',
      to:
        'Each child runs without this conversation, context files or user skills (a profile can attach ' +
        'skills), so put everything it needs from this conversation in its task. It loads ' +
        'only the extensions this setup gives every child: pi-automode, a GPG check before bash, and ' +
        'pi-exa when this session has it. Its tools are exactly its `tools` list, read-only by ' +
        'default, and it returns its final answer.',
    },
  ],
  promptGuidelines: [
    {
      from: 'prefer worktree: true for builders and profile: "<name>" when a profile matches.',
      to:
        'prefer profile: "<name>" when a profile matches. ' +
        "A dispatch task's tools list replaces the default read-only list (read, grep, find, ls), so list " +
        'every tool the child needs. For web access, add web_search_exa and web_fetch_exa to tools ' +
        '(when this session has them) or use profile: "researcher". ' +
        'A dispatch task that writes files or runs commands needs edit, write or bash in tools, and ' +
        'worktree: true: it runs in parallel in a new git worktree checked out from HEAD, without ' +
        'uncommitted changes, and its changes come back as a patch to apply with /patches. A child ' +
        'that only needs to inspect uncommitted work can get the diff in its task. Use ' +
        'allowTreeMutation: true instead only when the child must work in this working tree, such as ' +
        'running commands against uncommitted changes or changing it directly; it then runs alone ' +
        'after the parallel batch.',
    },
  ],
  result: [
    {
      from: 'Resubmit with allowTreeMutation: true (the task will run sequentially, after the parallel batch).',
      to:
        'Resubmit with worktree: true to run it in parallel in a new git worktree checked out from ' +
        'HEAD, without uncommitted changes, and get its changes back as a patch (apply with ' +
        '/patches). If it only needs to inspect uncommitted work, include the diff in its task ' +
        'instead. Use allowTreeMutation: true only if it must work in this working tree, such as ' +
        'running commands against uncommitted changes or changing it directly; it then runs alone ' +
        'after the parallel batch.',
    },
    {
      from: 'refused: edit/write/bash require allowTreeMutation',
      to: 'refused: edit/write/bash require worktree: true or allowTreeMutation: true',
    },
  ],
};

function rewrite(text: string, rewrites: Rewrite[]): string {
  return rewrites.reduce((out, {from, to}) => out.replaceAll(from, to), text);
}

// Rewrites every string in a tool result: the model reads `content`, and the
// TUI renders each task's error from `details`. It returns a copy of the same
// shape with only strings changed, which TypeScript can't express, so each
// branch asserts the type it was given.
function rewriteDeep<T>(value: T): T {
  if (typeof value === 'string') {
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: a string rewritten is still a string
    return rewrite(value, DISPATCH_TEXT.result) as T;
  } else if (Array.isArray(value)) {
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: the same array, each item rewritten in kind
    return value.map(rewriteDeep) as T;
  } else if (value && typeof value === 'object') {
    const copy = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, rewriteDeep(item)]),
    );
    // biome-ignore lint/nursery/noUnsafeTypeAssertion: the same keys, each value rewritten in kind
    return copy as T;
  } else {
    return value;
  }
}

// The package registers `dispatch` at load and again on `session_start`, so
// every registration passes through here. Each call also loses any `fork`
// option, and runs inside runInDispatch(), so its children can tell which task
// started them.
function withDispatchText(pi: ExtensionAPI): ExtensionAPI {
  const registerTool: ExtensionAPI['registerTool'] = (tool) => {
    if (tool.name !== 'dispatch') return pi.registerTool(tool);
    const execute = tool.execute;
    hideFork(tool.parameters);
    return pi.registerTool({
      ...tool,
      description: rewrite(tool.description, DISPATCH_TEXT.description),
      promptGuidelines: tool.promptGuidelines?.map((line) =>
        rewrite(line, DISPATCH_TEXT.promptGuidelines),
      ),
      execute: async (toolCallId, params, ...rest) => {
        const cleanParams = withoutFork(params);
        return rewriteDeep(
          await runInDispatch(cleanParams, () =>
            execute.call(tool, toolCallId, cleanParams, ...rest),
          ),
        );
      },
    });
  };
  return new Proxy(pi, {
    get(target, prop) {
      if (prop === 'registerTool') return registerTool;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export default function (pi: ExtensionAPI) {
  const version = installedVersion();
  if (!atLeast(version, EXTENSION_PATHS_VERSION)) {
    throw new Error(
      `@nicknisi/pi-subagents ${version} ignores extensionPaths, so its subagents would run ` +
        `without guardrails. It needs ${EXTENSION_PATHS_VERSION.join('.')} or later: run \`npm ci\` at the repository root.`,
    );
  }
  process.env.PI_SUBAGENTS_DIR ??= path.join(
    os.homedir(),
    '.local',
    'state',
    'pi-subagents',
  );
  mkdirSync(process.env.PI_SUBAGENTS_DIR, {recursive: true, mode: 0o700});
  piSubagents(withDispatchText(pi), {
    extensionPaths: () => childExtensions(pi),
  });
}
