// Loads pi-claude-subscription (the `claude-sdk` provider: Claude models through
// the Claude Agent SDK on the Claude subscription login) from this package's
// node_modules, so a local patch can change it. See ../patches/README.md.
//
// The published package registers its models from a snapshot of pi's Anthropic
// catalog bundled with each release, and adds newer models only on
// `session_start`. pi builds the scoped model list (`enabledModels`) before
// that, so a model newer than the snapshot is missing from it until the package
// ships a new snapshot. The patch registers from pi's own catalog at load
// instead, which stays current with each pi upgrade.
//
// The patch also closes the `claude` process of each pi-automode classifier
// call once the call returns, instead of leaving it waiting on the
// classifier_decision tool call until the session pool pushes it out.
//
// It also sets up lib/claude-sdk-update-check.ts, which warns when npm has a
// newer Agent SDK, and with it a newer bundled `claude` binary, than the one
// the provider runs. The package's factory runs first, and its result is
// returned as-is, so pi still waits for it if a later release makes it async.
//
// Load it from here only: remove any `npm:pi-claude-subscription` entry from
// `packages` in ~/.pi/agent/settings.json, or two copies register the same
// provider and run separate Claude Code process pools.

import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';
import subscription from '../node_modules/pi-claude-subscription/src/index.ts';
import {registerClaudeSdkUpdateCheck} from './lib/claude-sdk-update-check.ts';

export default function (pi: ExtensionAPI): ReturnType<typeof subscription> {
  const result = subscription(pi);
  registerClaudeSdkUpdateCheck(pi);
  return result;
}
