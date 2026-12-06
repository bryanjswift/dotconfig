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
// Load it from here only: remove any `npm:pi-claude-subscription` entry from
// `packages` in ~/.pi/agent/settings.json, or two copies register the same
// provider and run separate Claude Code process pools.

export { default } from "../node_modules/pi-claude-subscription/src/index.ts";
