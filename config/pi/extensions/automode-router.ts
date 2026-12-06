/**
 * Virtual-model router for `@czottmann/pi-automode` classifier requests.
 *
 * Registers `automode/same-provider-fast`, which routes each classifier
 * request to a fast, lower-cost model picked from the active session's
 * provider: `ctx.model`, or the previous request's model when `ctx.model` is
 * virtual. FAST_MODEL_CANDIDATES lists the candidates for each provider, and
 * the first one with configured auth wins. When none has auth, the request
 * uses the session model itself and the footer shows "⚠ classifier".
 *
 * Classifier requests carry tool inputs and recent conversation, and they
 * leave the session's provider in three cases:
 *
 * - `claude-sdk` sessions go to `anthropic/*` Haiku when the `anthropic`
 *   provider has auth. That's a separate, usage-billed API account rather
 *   than the Claude subscription, chosen so a classification doesn't start
 *   a Claude Code process.
 * - `openrouter` sessions can end on `openrouter/auto-code` or
 *   `openrouter/auto`, which pick the upstream vendor themselves.
 * - With no physical session model (`ctx.model` virtual or unset, and no
 *   previous request), EDGE_CASE_DEFAULTS picks `openai-codex`, then
 *   `anthropic`, then `google`, whichever is available first.
 *
 * The thinking level is the one the request asks for, `"low"` when it asks
 * for none; `"off"` stays off.
 *
 * IMPORTANT: `"classifierReasoningLevel"` in `pi-automode/config.json` must
 * remain explicitly set (e.g. `"low"`, not omitted/undefined). When it is
 * `undefined`, `pi-automode` uses raw `complete()` instead of `streamSimple()`,
 * and `pi`'s `ModelRuntime` only resolves virtual models inside `streamSimple()`.
 * Similarly, `thinkingLevels` (including `"low"`), `contextWindow: 200_000`,
 * and `maxTokens: 32_768` must be non-zero on the virtual model so `pi-automode`'s
 * `classifierRequestLimitReason` and `clampThinkingLevel` checks succeed.
 */

import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	ModelRoute,
	ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";

const VIRTUAL_PROVIDER = "automode";
const VIRTUAL_MODEL_ID = "same-provider-fast";
const VIRTUAL_MODEL_APIS = new Set(["pi-virtual", "virtual"]);

type CandidateSpec = readonly [provider: string, id: string];

/**
 * Ordered fast classifier model candidates per active session provider.
 * `claude-sdk` (Claude subscription via Agent SDK) stays within Anthropic by
 * preferring direct `anthropic/*` API Haiku when an Anthropic API key is
 * configured (avoiding CLI subprocess spawn overhead), falling back to
 * `claude-sdk/*` if no direct API key is present.
 */
const FAST_MODEL_CANDIDATES: Record<string, readonly CandidateSpec[]> = {
	"openai-codex": [
		["openai-codex", "gpt-6-luna"],
		["openai-codex", "gpt-6.1-terra"],
		["openai-codex", "gpt-5.6-luna"],
	],
	anthropic: [
		["anthropic", "claude-haiku-5-5"],
		["anthropic", "claude-haiku-4-5"],
		["anthropic", "claude-sonnet-5-5"],
	],
	"claude-sdk": [
		["anthropic", "claude-haiku-5-5"],
		["anthropic", "claude-haiku-4-5"],
		["claude-sdk", "claude-haiku-5-5"],
		["claude-sdk", "claude-haiku-4-5"],
		["claude-sdk", "claude-sonnet-5-5"],
	],
	google: [
		["google", "gemini-4-hydrogen"],
		["google", "gemini-4-argon"],
		["google", "gemini-3.8-flash"],
	],
	openrouter: [
		["openrouter", "~anthropic/claude-haiku-latest"],
		["openrouter", "~openai/gpt-luna-latest"],
		["openrouter", "openrouter/auto-code"],
		["openrouter", "openrouter/auto"],
	],
};

/** Preferred fallback models only when no active or previous physical model exists. */
const EDGE_CASE_DEFAULTS: readonly CandidateSpec[] = [
	["openai-codex", "gpt-6-luna"],
	["anthropic", "claude-haiku-5-5"],
	["google", "gemini-4-hydrogen"],
];

function isVirtual(model: Model<Api> | undefined): boolean {
	return (
		model !== undefined &&
		(model.provider === VIRTUAL_PROVIDER ||
			VIRTUAL_MODEL_APIS.has(model.api))
	);
}

function resolvePhysicalSessionModel(
	request: ModelRouteRequest,
	ctx: ExtensionContext,
): Model<Api> | undefined {
	if (ctx.model && !isVirtual(ctx.model)) {
		return ctx.model;
	}
	const previousModel = request.previous?.model;
	if (previousModel && !isVirtual(previousModel)) {
		return previousModel;
	}
	return undefined;
}

function selectTargetModel(
	request: ModelRouteRequest,
	ctx: ExtensionContext,
): Model<Api> {
	const activeModel = resolvePhysicalSessionModel(request, ctx);

	if (activeModel) {
		const candidates =
			FAST_MODEL_CANDIDATES[activeModel.provider] ?? [];

		for (const [candidateProvider, candidateId] of candidates) {
			const candidate = ctx.modelRegistry.find(
				candidateProvider,
				candidateId,
			);
			if (
				candidate &&
				!isVirtual(candidate) &&
				ctx.modelRegistry.hasConfiguredAuth(candidate)
			) {
				return candidate;
			}
		}

		// Stay strictly within activeModel's provider if no mapped fast model is available.
		return activeModel;
	}

	const available = ctx.modelRegistry
		.getAvailable()
		.filter((model) => !isVirtual(model));
	for (const [provider, id] of EDGE_CASE_DEFAULTS) {
		const match = available.find(
			(model) =>
				model.provider === provider && model.id === id,
		);
		if (match) {
			return match;
		}
	}

	throw new Error(
		`${VIRTUAL_PROVIDER}/${VIRTUAL_MODEL_ID} cannot route: no active physical session model and no preferred default classifier model is available.`,
	);
}

export default function (pi: ExtensionAPI): void {
	const statusKey = "automode-router";
	pi.on("model_select", (_, ctx) => {
		ctx.ui.setStatus(statusKey, undefined);
	});
	pi.registerVirtualModel({
		provider: VIRTUAL_PROVIDER,
		id: VIRTUAL_MODEL_ID,
		name: "Auto-Mode Same-Provider Fast Classifier",
		thinkingLevels: ["off", "low", "medium", "high"],
		contextWindow: 200_000,
		maxTokens: 32_768,
		input: ["text", "image"],
		route(
			request: ModelRouteRequest,
			ctx: ExtensionContext,
		): ModelRoute {
			const model = selectTargetModel(request, ctx);
			const sessionModel = resolvePhysicalSessionModel(
				request,
				ctx,
			);
			const usesSessionModel =
				model.provider === sessionModel?.provider &&
				model.id === sessionModel?.id;
			const thinkingLevel: ModelThinkingLevel =
				request.thinkingLevel === "off"
					? "off"
					: (request.thinkingLevel ?? "low");
			ctx.ui.setStatus(
				statusKey,
				usesSessionModel
					? ctx.ui.theme.fg(
							"error",
							"⚠ classifier",
						)
					: undefined,
			);
			return { model, thinkingLevel };
		},
	});
}
