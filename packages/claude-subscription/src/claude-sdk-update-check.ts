/**
 * Says when npm's `latest` tag for `@anthropic-ai/claude-agent-sdk` is newer
 * than the copy `pi-claude-subscription` loads, as a dependency of this
 * package. The extension sets it up alongside the provider, so
 * the check loads, and is removed, with the provider.
 *
 * The SDK bundles the `claude` binary that the `claude-sdk` provider runs.
 * That binary is kept, rather than the `claude` on `$PATH`, so it changes
 * only when package-lock.json does. Updating it is
 * `npm update @anthropic-ai/claude-agent-sdk` at the repository root, with a
 * look at the lockfile diff (see config/pi/patches/README.md). This check is the
 * reminder to do that.
 *
 * It compares with npm's `latest` tag, not with the `claude` on `$PATH`.
 * That `claude` updates itself ahead of `latest`, so a warning based on it
 * would show while `npm update` couldn't change anything.
 *
 * The lookup runs once per pi launch, in the background: the `session_start`
 * handler returns without waiting for it. Any failure (no network, a slow
 * or error response, an unreadable package.json) ends the check without a
 * message. It runs only with a UI, so `pi -p` makes no request.
 */

import {readFileSync} from 'node:fs';
import {createRequire, findPackageJSON} from 'node:module';
import {dirname, join} from 'node:path';
import {isRecord} from '@dotconfig/shared/is-record';
import type {ExtensionAPI} from '@earendil-works/pi-coding-agent';

const SDK = '@anthropic-ai/claude-agent-sdk';
const SUBSCRIPTION = 'pi-claude-subscription';
const DIST_TAGS_URL =
  'https://registry.npmjs.org/-/package/@anthropic-ai%2fclaude-agent-sdk/dist-tags';
/** Bounds how long the background request can stay open. */
const TIMEOUT_MS = 10_000;

interface Installed {
  version: string;
  claudeCodeVersion?: string;
}

/** The SDK copy that pi-claude-subscription resolves, wherever npm put it. */
function installedSdk(): Installed {
  const subscription = findPackageJSON(SUBSCRIPTION, import.meta.url);
  if (subscription === undefined) {
    throw new Error(`${SUBSCRIPTION} isn't installed`);
  }
  const fromSubscription = createRequire(subscription);
  const entry = fromSubscription.resolve(SDK);
  const manifest: unknown = JSON.parse(
    readFileSync(join(dirname(entry), 'package.json'), 'utf8'),
  );
  if (!isRecord(manifest) || typeof manifest.version !== 'string') {
    throw new Error(`${SDK}'s package.json has no version`);
  }
  return {
    version: manifest.version,
    ...(typeof manifest.claudeCodeVersion === 'string'
      ? {claudeCodeVersion: manifest.claudeCodeVersion}
      : {}),
  };
}

/** `x.y.z` only; anything else isn't compared. */
function parse(version: string): number[] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match ? match.slice(1).map(Number) : undefined;
}

function isNewer(candidate: string, current: string): boolean {
  const a = parse(candidate);
  const b = parse(current);
  if (!a || !b) {
    return false;
  }
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) {
      return a[i] > b[i];
    }
  }
  return false;
}

async function latestVersion(signal: AbortSignal): Promise<string> {
  const response = await fetch(DIST_TAGS_URL, {signal});
  if (!response.ok) {
    throw new Error(`npm returned HTTP ${response.status}`);
  }
  const tags: unknown = await response.json();
  if (!isRecord(tags) || typeof tags.latest !== 'string') {
    throw new Error('npm returned no latest tag');
  }
  return tags.latest;
}

export function registerClaudeSdkUpdateCheck(pi: ExtensionAPI): void {
  const controller = new AbortController();

  pi.on('session_start', (event, ctx) => {
    if (event.reason !== 'startup' || !ctx.hasUI) {
      return;
    }
    void (async () => {
      try {
        const latest = await latestVersion(
          AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT_MS)]),
        );
        // Read after the request, so startup only starts the fetch.
        const installed = installedSdk();
        if (controller.signal.aborted || !isNewer(latest, installed.version)) {
          return;
        }
        const bundled = installed.claudeCodeVersion
          ? ` (Claude Code ${installed.claudeCodeVersion})`
          : '';
        ctx.ui.notify(
          `${SDK} ${latest} is on npm's latest tag; claude-subscription has ` +
            `${installed.version}${bundled}. Run ` +
            `\`npm update ${SDK}\` at the repository root and check the ` +
            'lockfile diff.',
          'warning',
        );
      } catch {
        // No network, a bad response or a stale session: say nothing.
      }
    })();
  });

  // A ctx from a replaced session throws, so stop before using it.
  pi.on('session_shutdown', () => controller.abort());
}
