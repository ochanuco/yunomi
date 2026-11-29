import {
	type CapabilityGate,
	extractUrls,
	type PendingStore,
	type ToolCallRecord,
	type ToolDefinition,
} from "@yunomi/capabilities";
import { type TurnResponse, turnOutput } from "@yunomi/conversation";
import {
	type DomainError,
	err,
	externalServiceUnavailable,
	ok,
	type Result,
} from "@yunomi/core";
import {
	type ChatMessage,
	HAIKU,
	type ModelId,
	type ModelRouter,
	type RoutedResult,
	SONNET,
	type StepMessage,
	type SystemBlock,
	type ToolResult,
	type ToolSpec,
	toStructuredJsonSchema,
	type Usage,
} from "@yunomi/llm";

/** ターンに道具を持たせるための部品。組み立ては Worker の入口で行う。 */
export type TurnCapabilities = {
	gate: CapabilityGate;
	pending: Pick<PendingStore, "listOpen" | "save">;
	isOwner(speakerId: string): boolean;
};

/**
 * 道具を実行する往復の上限。予定の確認と登録の提案が重なっても 2〜3 往復で済むので、
 * 同じ呼び出しを繰り返す暴走を止められる値にしておく。
 */
export const MAX_TOOL_ROUNDS = 4;
/**
 * ループ全体の待ち時間の上限。チャンネルの処理は直列なので、
 * 遅い道具や繰り返しの呼び出しが、ほかの発言を待たせ続けないようにする。
 */
export const TOOL_LOOP_TIMEOUT_MS = 45_000;
// 上限を過ぎたあとの最後の 1 回にも、返事を組み立てられるだけの待ち時間を残す。
const MIN_STEP_TIMEOUT_MS = 10_000;

const LIMIT_REACHED_CONTENT = JSON.stringify({
	status: "not_executed",
	note: "道具の呼び出しが上限に達したので実行していない。これまでの結果だけで答える。",
});

export type ToolLoopArgs = {
	router: ModelRouter;
	capabilities: TurnCapabilities;
	now: () => Date;
	system: SystemBlock[];
	messages: ChatMessage[];
	maxTokens: number;
	partnerId: string;
	speaker: { id: string; isOwner: boolean };
	guildId: string;
	channelId: string;
	messageId: string;
	/** 新着メッセージの本文。web_fetch に渡せる URL の出所になる。 */
	messageText: string;
	replyToMessageId?: string | null;
};

export type ToolLoopOutcome = {
	/** latencyMs は道具の実行を含む、ループ全体の経過時間。 */
	result: Result<RoutedResult<TurnResponse>, DomainError>;
	/** 失敗したターンにも、それまでに実行した道具の記録を残す。 */
	toolCalls: ToolCallRecord[];
};

export const toToolSpecs = (
	definitions: readonly ToolDefinition[],
): ToolSpec[] =>
	definitions.map((def) => ({
		name: def.name,
		description: def.description,
		inputSchema: toStructuredJsonSchema(def.input),
	}));

type ExecutedCall = { name: string; input: unknown; content: string };

// キーの順を揃える。モデルが同じ引数を違う順で書いても、同じ呼び出しとして扱うため。
const callKey = (name: string, input: unknown): string =>
	`${name}:${JSON.stringify(input, (_, v: unknown) =>
		v && typeof v === "object" && !Array.isArray(v)
			? Object.fromEntries(
					Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
				)
			: v,
	)}`;

const repeatedContent = (previous: string): string =>
	JSON.stringify({
		status: "already_called",
		note: "同じ道具を同じ引数で、このターンにもう呼んでいる。結果は変わらないので実行していない。前の結果で答えるか、引数を変えて呼ぶ。",
		previous_result: previous,
	});

/**
 * 実行した道具の結果を、最後の user の発言の後ろに文字で足す。tool_use を含む履歴は tools なしでは送れないので、
 * 道具を渡さずに最終応答だけを求めるときは、結果を本文に移す。
 */
export const withToolResultsAsText = (
	messages: readonly ChatMessage[],
	executed: readonly ExecutedCall[],
): ChatMessage[] => {
	const results = executed.map(
		(c) => `- ${c.name}(${JSON.stringify(c.input)}): ${c.content}`,
	);
	const appendix = [
		"",
		"<tool_results>",
		...(results.length > 0 ? results : ["（実行した道具は無い）"]),
		"</tool_results>",
		"道具の呼び出しは上限に達し、もう使えない。上の結果だけで、指定のスキーマで最終応答を出す。",
	].join("\n");
	const last = messages.at(-1);
	return last?.role === "user"
		? [
				...messages.slice(0, -1),
				{ role: "user", content: `${last.content}\n${appendix}` },
			]
		: [...messages, { role: "user", content: appendix }];
};

const addUsage = (a: Usage, b: Usage): Usage => ({
	inputTokens: a.inputTokens + b.inputTokens,
	outputTokens: a.outputTokens + b.outputTokens,
	cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
	cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
});

const pinnedModel = (model: string): ModelId | undefined =>
	model === SONNET || model === HAIKU ? model : undefined;

/**
 * LLM の tool use を、final の出力が返るまで回す。
 * tool_use の呼び出しは並べ替えず 1 つずつ gate に渡す。同じ往復での保留の作成と取り消しの順序を保つため。
 */
export const runToolLoop = async (
	args: ToolLoopArgs,
): Promise<ToolLoopOutcome> => {
	const { router, capabilities, now } = args;
	const tools = toToolSpecs(
		args.speaker.isOwner
			? capabilities.gate.definitions
			: capabilities.gate.definitions.filter((d) => !d.ownerOnly),
	);
	const messages: StepMessage[] = [...args.messages];
	const toolCalls: ToolCallRecord[] = [];
	const executed: ExecutedCall[] = [];
	// 同じ呼び出しの繰り返しで往復の上限を使い切らないよう、ターンの中では一度だけ実行する。
	const seen = new Map<string, string>();
	const wallStarted = Date.now();
	const deadline = now().getTime() + TOOL_LOOP_TIMEOUT_MS;
	let usage: Usage = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
	};
	let fallbackUsed = false;
	// thinking を含む assistant の応答を次の step に戻すので、ターンの間は同じモデルを使い続ける。
	let model: ModelId | undefined;
	let rounds = 0;
	let closing = false;
	const sourceUrls = new Set(extractUrls(args.messageText));

	try {
		for (;;) {
			const res = await router.step({
				system: args.system,
				messages,
				tools,
				output: turnOutput,
				maxTokens: args.maxTokens,
				timeoutMs: Math.max(MIN_STEP_TIMEOUT_MS, deadline - now().getTime()),
				...(model === undefined ? {} : { model }),
			});
			if (!res.ok) return { result: err(res.error), toolCalls };
			const step = res.value;
			usage = addUsage(usage, step.usage);
			fallbackUsed ||= step.fallbackUsed;
			model ??= pinnedModel(step.model);

			if (step.kind === "final") {
				return {
					result: ok({
						output: step.output,
						model: step.model,
						usage,
						latencyMs: Date.now() - wallStarted,
						stopReason: step.stopReason,
						fallbackUsed,
					}),
					toolCalls,
				};
			}
			// 上限を過ぎたあとの最後の 1 回でも道具を呼ぶなら、道具を渡さずに最終応答だけを求める。
			// 失敗にすると、道具の結果がそろっていても返事が出ない。
			if (closing) {
				const res = await router.generate({
					system: args.system,
					messages: withToolResultsAsText(args.messages, executed),
					output: turnOutput,
					maxTokens: args.maxTokens,
					timeoutMs: MIN_STEP_TIMEOUT_MS,
					...(model === undefined ? {} : { model }),
				});
				if (!res.ok) return { result: err(res.error), toolCalls };
				return {
					result: ok({
						...res.value,
						usage: addUsage(usage, res.value.usage),
						latencyMs: Date.now() - wallStarted,
						fallbackUsed: fallbackUsed || res.value.fallbackUsed,
					}),
					toolCalls,
				};
			}

			const overLimit =
				rounds >= MAX_TOOL_ROUNDS || now().getTime() >= deadline;
			const results: ToolResult[] = [];
			for (const call of step.toolCalls) {
				if (overLimit) {
					results.push({
						toolCallId: call.id,
						content: LIMIT_REACHED_CONTENT,
						isError: true,
					});
					continue;
				}
				const key = callKey(call.name, call.input);
				const previous = seen.get(key);
				if (previous !== undefined) {
					results.push({
						toolCallId: call.id,
						content: repeatedContent(previous),
						isError: false,
					});
					continue;
				}
				const handled = await capabilities.gate.handle(
					{ name: call.name, input: call.input },
					{
						partnerId: args.partnerId,
						speakerId: args.speaker.id,
						isOwner: args.speaker.isOwner,
						guildId: args.guildId,
						channelId: args.channelId,
						sourceMessageId: args.messageId,
						replyToMessageId: args.replyToMessageId ?? null,
						sourceUrls: [...sourceUrls],
						now: now(),
					},
				);
				for (const url of extractUrls(handled.content)) sourceUrls.add(url);
				toolCalls.push(handled.record);
				executed.push({
					name: call.name,
					input: call.input,
					content: handled.content,
				});
				seen.set(key, handled.content);
				results.push({
					toolCallId: call.id,
					content: handled.content,
					...(handled.images ? { images: handled.images } : {}),
					isError: handled.isError,
				});
			}
			messages.push(
				{ role: "assistant", continuation: step.continuation },
				{ role: "tool_results", results },
			);
			if (overLimit) closing = true;
			else rounds += 1;
		}
	} catch {
		return {
			result: err(externalServiceUnavailable({ service: "llm:unexpected" })),
			toolCalls,
		};
	}
};
