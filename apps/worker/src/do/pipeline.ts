import type { BodyIntent, BodyState } from "@yunomi/core";
import type { LLMCallObserver } from "@yunomi/llm";
import type { GatewayResponse, InboundMessage } from "@yunomi/protocol";
import type { DecisionReason, TurnAuditData } from "../audit.ts";
import type { ResolvedPersona } from "../persona-source.ts";
import type { RecentMessage } from "./store.ts";

export type TurnOutcome = {
	response: GatewayResponse;
	audit: TurnAuditData;
	/** 脳が身体に渡す意図。返事を送ったあと、身体が声にするかを決める。 */
	intent?: BodyIntent;
	/** 返事に添える VC の出入りの意思。 */
	voiceChannel?: "join" | "leave" | "stay";
	/** この返事を考えたときの身体の状態。 */
	bodyState?: BodyState;
	/** 返事の各メッセージを recent messages に積むときの行。response の messages と同じ順。送れた分だけ積む。 */
	partnerMessages?: RecentMessage[];
};

/**
 * onEngaged は、返事に進むと決まった時点で一度だけ呼ばれる。入力中の表示はここから始める。
 * observer はターンの LLM 呼び出しを受け取る（Langfuse の trace）。
 */
export type Pipeline = (
	msg: InboundMessage,
	onEngaged?: () => void,
	observer?: LLMCallObserver,
	/** ターンの初めに決めた人格。trace に載せた版と prompt に入れる版をそろえるため、呼び手が渡す。 */
	persona?: ResolvedPersona,
) => Promise<TurnOutcome>;

export const inboundSummary = (
	msg: InboundMessage,
): TurnAuditData["inbound"] => ({
	eventId: msg.eventId,
	messageId: msg.messageId,
	channelId: msg.channelId,
	authorId: msg.author.id,
	authorName: msg.author.displayName,
	isBot: msg.author.isBot,
	contentLength: msg.content.length,
	content: msg.content,
});

export const ignoreOutcome = (
	msg: InboundMessage,
	reason: DecisionReason,
	extra: Partial<TurnAuditData> = {},
): TurnOutcome => ({
	response: { action: "ignore" },
	audit: {
		inbound: inboundSummary(msg),
		decision: "ignore",
		reason,
		decisionSummary: null,
		model: null,
		fallbackUsed: false,
		degraded: false,
		usage: null,
		latencyMs: null,
		errorType: null,
		toolCalls: [],
		state: null,
		relationship: null,
		memory: null,
		openLoops: null,
		interestOpinion: null,
		face: null,
		degradedTransition: null,
		...extra,
	},
});
