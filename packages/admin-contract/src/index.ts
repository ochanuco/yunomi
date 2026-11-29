import * as v from "valibot";

/**
 * Admin 読み取り API（`/admin/api/partners/:partnerId/...`）の応答。
 * Worker は型に合わせて返し、`ykm` と Admin Web はスキーマで検証する。
 * 時刻は UTC の ISO 8601。表示側で JST に変換する。
 */

export const ADMIN_API_PREFIX = "/admin/api";

export type PartnerStateView = {
	mood: number;
	energy: number;
	presence: string;
	system_stress: number;
	degraded_mode: boolean;
	version: number;
	updated_at: string;
};

export type StatusResponse = {
	partner_id: string;
	env: string;
	profile_schema_version: number;
	/** 初回のターンを処理するまでは null。 */
	state: PartnerStateView | null;
	counts: {
		/** 失効も上書きもされていない現行の Fact。 */
		facts: number;
		/** 昇格・棄却の判断待ちの candidate。 */
		pending_candidates: number;
	};
	last_audit_at: string | null;
};

export type RelationshipView = {
	entity_id: string;
	display_name: string | null;
	familiarity: number;
	trust: number;
	summary: string | null;
	version: number;
	updated_at: string;
};

export type RelationshipsResponse = { items: RelationshipView[] };

export type FactView = {
	id: string;
	subject_entity_id: string;
	predicate: string;
	object_type: string;
	object_value: string;
	object_display: string | null;
	confidence: number;
	importance: number;
	source: string;
	observed_at: string;
	valid_from: string;
	valid_to: string | null;
	superseded_by: string | null;
};

export type CandidateStatus = "pending" | "promoted" | "conflict" | "rejected";

export type CandidateView = {
	id: string;
	subject_entity_id: string | null;
	subject_text: string | null;
	predicate: string;
	object_type: string;
	object_value: string;
	confidence: number;
	importance: number;
	source: string;
	status: CandidateStatus;
	conflict_fact_id: string | null;
	expires_at: string;
	created_at: string;
	source_event_id: string;
};

export type MemoryKind = "facts" | "candidates";

/** `all` は置き換え済み・期限切れの Fact も含める。省略時は現行の Fact だけ。 */
export type MemoryInclude = "all";

export type FactsResponse = {
	kind: "facts";
	items: FactView[];
	next_cursor: string | null;
};

export type CandidatesResponse = {
	kind: "candidates";
	items: CandidateView[];
	next_cursor: string | null;
};

export type MemoryResponse = FactsResponse | CandidatesResponse;

export type OpenLoopStatus = "open" | "resolved" | "dropped";

/** `all` は resolved / dropped も含める。省略時は open だけ。 */
export type OpenLoopsFilter = "open" | "all";

export type OpenLoopView = {
	id: string;
	entity_id: string;
	/** 話し相手の表示名。entity が見つからなければ null。 */
	entity_display_name: string | null;
	channel_id: string;
	summary: string;
	importance: number;
	due_at: string | null;
	due_confidence: number | null;
	follow_up_interval_hours: number | null;
	status: OpenLoopStatus;
	source_message_id: string;
	created_at: string;
	updated_at: string;
	resolved_at: string | null;
	last_followed_up_at: string | null;
};

/** 新しい順。 */
export type OpenLoopsResponse = {
	items: OpenLoopView[];
	next_cursor: string | null;
};

/** `profile` は学習前のプロファイル初期値、`learned` は変化の履歴がある行。 */
export type InterestOpinionSource = "profile" | "learned";

export type InterestView = {
	topic: string;
	label: string;
	score: number;
	baseline: number;
	learned_delta: number;
	summary: string;
	/** 学習前（source が profile）は null。 */
	updated_at: string | null;
	source: InterestOpinionSource;
};

/** score の降順。 */
export type InterestsResponse = { items: InterestView[] };

export type OpinionView = {
	topic: string;
	label: string;
	stance: string;
	confidence: number;
	stability: number;
	reasons: string[];
	source_memory_ids: string[];
	updated_at: string | null;
	source: InterestOpinionSource;
};

/** プロファイルの定義順。 */
export type OpinionsResponse = { items: OpinionView[] };

export type AuditItem = {
	id: string;
	event_id: string;
	dedupe_key: string;
	channel_id: string;
	author_entity_id: string | null;
	kind: "turn";
	decision: "reply" | "ignore";
	reason: string;
	decision_summary: string | null;
	model: string | null;
	fallback_used: boolean;
	degraded: boolean;
	error_type: string | null;
	usage: {
		input_tokens: number;
		output_tokens: number;
		cache_read_tokens: number;
		cache_write_tokens: number;
	};
	latency_ms: number;
	/** 受信本文。保持期間（30 日）を過ぎると行ごと消える。 */
	inbound_content: string;
	/** state / relationship / memory / openLoops / interestOpinion / toolCalls など。形は Worker 側の実装に従う。 */
	detail: Record<string, unknown>;
	occurred_at: string;
	created_at: string;
};

/** 新しい順。 */
export type AuditResponse = {
	items: AuditItem[];
	next_cursor: string | null;
};

/** 確定した生活日（JST 05:00 境界）ごとの集計。audit が消えた後も残る。 */
export type KpiDay = {
	/** 生活日 `YYYY-MM-DD`。 */
	day: string;
	turns: number;
	replies: number;
	ignores: number;
	/** error_type を持つターン。成功率は 1 - errors / turns。 */
	errors: number;
	degraded: number;
	fallback_used: number;
	/** reply ターンの latency。reply が無い日は null。 */
	latency_p50_ms: number | null;
	latency_p95_ms: number | null;
	usage: {
		input_tokens: number;
		output_tokens: number;
		cache_read_tokens: number;
		cache_write_tokens: number;
	};
};

/** 新しい日が先。当日（進行中）は含まない。 */
export type KpisResponse = { items: KpiDay[] };

/** `GET .../state-history?days=N` の既定と上限。 */
export const STATE_HISTORY_DEFAULT_DAYS = 7;
export const STATE_HISTORY_MAX_DAYS = 90;
/** 1 応答あたりの各配列の上限。超えたら新しい側を残し truncated を立てる。 */
export const STATE_HISTORY_MAX_ROWS = 5000;

export type StateValues = {
	mood: number;
	energy: number;
	presence: string;
	system_stress: number;
	degraded_mode: boolean;
};

export type StateTransitionView = {
	id: string;
	occurred_at: string;
	/** `turn_delta` / `llm_consecutive_failures` / `llm_recovered`。 */
	reason: string;
	source_event_id: string;
	before: StateValues;
	after: StateValues;
};

export type RelationshipChangeView = {
	id: string;
	entity_id: string;
	display_name: string | null;
	occurred_at: string;
	reason: string;
	summary: string;
	familiarity_delta: number;
	trust_delta: number;
	/** 適用後の値。D1 は差分しか持たないため、現在値から差分を遡って求める。 */
	familiarity: number;
	trust: number;
};

/** 配列はどちらも古い順。 */
export type StateHistoryResponse = {
	/** 期間の開始時刻。 */
	since: string;
	/**
	 * 期間の開始時点の値。期間内に遷移があれば最古の遷移の before、
	 * 無ければ現在値。初回ターン前は null。
	 */
	state_at_start: StateValues | null;
	transitions: StateTransitionView[];
	relationships: RelationshipChangeView[];
	truncated: boolean;
};

/**
 * 会話ログの削除（`POST /partners/:partnerId/conversation-log/delete`）。
 * 指定した条件をすべて満たす発言を消す。条件を 1 つも指定しない要求は 400 になる。
 * from は含み to は含まない。発言の時刻（occurred_at）で比べる。
 */
export type ConversationLogDeleteRequest = {
	from?: string;
	to?: string;
	channel_id?: string;
	/** Discord のメッセージ ID（Partner の発言は仮 ID でもよい）。 */
	message_ids?: string[];
	/** true なら消さず、消える件数だけを返す。 */
	dry_run?: boolean;
};

export type ConversationLogDeleteResponse = {
	dry_run: boolean;
	/** 消した件数。dry_run では消える件数。 */
	count: number;
};

/** 一度に指定できるメッセージ ID の数。 */
export const CONVERSATION_LOG_DELETE_MAX_MESSAGE_IDS = 40;

export type ApiError = { error: string };

const nullable = <T extends v.GenericSchema>(s: T) => v.nullable(s);
const str = v.string();
const num = v.number();
const bool = v.boolean();

export const PartnerStateViewSchema: v.GenericSchema<PartnerStateView> =
	v.object({
		mood: num,
		energy: num,
		presence: str,
		system_stress: num,
		degraded_mode: bool,
		version: num,
		updated_at: str,
	});

export const StatusResponseSchema: v.GenericSchema<StatusResponse> = v.object({
	partner_id: str,
	env: str,
	profile_schema_version: num,
	state: nullable(PartnerStateViewSchema),
	counts: v.object({ facts: num, pending_candidates: num }),
	last_audit_at: nullable(str),
});

export const RelationshipViewSchema: v.GenericSchema<RelationshipView> =
	v.object({
		entity_id: str,
		display_name: nullable(str),
		familiarity: num,
		trust: num,
		summary: nullable(str),
		version: num,
		updated_at: str,
	});

export const RelationshipsResponseSchema: v.GenericSchema<RelationshipsResponse> =
	v.object({ items: v.array(RelationshipViewSchema) });

export const FactViewSchema: v.GenericSchema<FactView> = v.object({
	id: str,
	subject_entity_id: str,
	predicate: str,
	object_type: str,
	object_value: str,
	object_display: nullable(str),
	confidence: num,
	importance: num,
	source: str,
	observed_at: str,
	valid_from: str,
	valid_to: nullable(str),
	superseded_by: nullable(str),
});

export const CandidateViewSchema: v.GenericSchema<CandidateView> = v.object({
	id: str,
	subject_entity_id: nullable(str),
	subject_text: nullable(str),
	predicate: str,
	object_type: str,
	object_value: str,
	confidence: num,
	importance: num,
	source: str,
	status: v.picklist(["pending", "promoted", "conflict", "rejected"]),
	conflict_fact_id: nullable(str),
	expires_at: str,
	created_at: str,
	source_event_id: str,
});

export const MemoryResponseSchema: v.GenericSchema<MemoryResponse> = v.variant(
	"kind",
	[
		v.object({
			kind: v.literal("facts"),
			items: v.array(FactViewSchema),
			next_cursor: nullable(str),
		}),
		v.object({
			kind: v.literal("candidates"),
			items: v.array(CandidateViewSchema),
			next_cursor: nullable(str),
		}),
	],
);

export const OpenLoopViewSchema: v.GenericSchema<OpenLoopView> = v.object({
	id: str,
	entity_id: str,
	entity_display_name: nullable(str),
	channel_id: str,
	summary: str,
	importance: num,
	due_at: nullable(str),
	due_confidence: nullable(num),
	follow_up_interval_hours: nullable(num),
	status: v.picklist(["open", "resolved", "dropped"]),
	source_message_id: str,
	created_at: str,
	updated_at: str,
	resolved_at: nullable(str),
	last_followed_up_at: nullable(str),
});

export const OpenLoopsResponseSchema: v.GenericSchema<OpenLoopsResponse> =
	v.object({
		items: v.array(OpenLoopViewSchema),
		next_cursor: nullable(str),
	});

const interestOpinionSource = v.picklist(["profile", "learned"]);

export const InterestViewSchema: v.GenericSchema<InterestView> = v.object({
	topic: str,
	label: str,
	score: num,
	baseline: num,
	learned_delta: num,
	summary: str,
	updated_at: nullable(str),
	source: interestOpinionSource,
});

export const InterestsResponseSchema: v.GenericSchema<InterestsResponse> =
	v.object({ items: v.array(InterestViewSchema) });

export const OpinionViewSchema: v.GenericSchema<OpinionView> = v.object({
	topic: str,
	label: str,
	stance: str,
	confidence: num,
	stability: num,
	reasons: v.array(str),
	source_memory_ids: v.array(str),
	updated_at: nullable(str),
	source: interestOpinionSource,
});

export const OpinionsResponseSchema: v.GenericSchema<OpinionsResponse> =
	v.object({ items: v.array(OpinionViewSchema) });

export const AuditItemSchema: v.GenericSchema<AuditItem> = v.object({
	id: str,
	event_id: str,
	dedupe_key: str,
	channel_id: str,
	author_entity_id: nullable(str),
	kind: v.literal("turn"),
	decision: v.picklist(["reply", "ignore"]),
	reason: str,
	decision_summary: nullable(str),
	model: nullable(str),
	fallback_used: bool,
	degraded: bool,
	error_type: nullable(str),
	usage: v.object({
		input_tokens: num,
		output_tokens: num,
		cache_read_tokens: num,
		cache_write_tokens: num,
	}),
	latency_ms: num,
	inbound_content: str,
	detail: v.record(str, v.unknown()),
	occurred_at: str,
	created_at: str,
});

export const AuditResponseSchema: v.GenericSchema<AuditResponse> = v.object({
	items: v.array(AuditItemSchema),
	next_cursor: nullable(str),
});

export const KpiDaySchema: v.GenericSchema<KpiDay> = v.object({
	day: str,
	turns: num,
	replies: num,
	ignores: num,
	errors: num,
	degraded: num,
	fallback_used: num,
	latency_p50_ms: nullable(num),
	latency_p95_ms: nullable(num),
	usage: v.object({
		input_tokens: num,
		output_tokens: num,
		cache_read_tokens: num,
		cache_write_tokens: num,
	}),
});

export const KpisResponseSchema: v.GenericSchema<KpisResponse> = v.object({
	items: v.array(KpiDaySchema),
});

export const StateValuesSchema: v.GenericSchema<StateValues> = v.object({
	mood: num,
	energy: num,
	presence: str,
	system_stress: num,
	degraded_mode: bool,
});

export const StateTransitionViewSchema: v.GenericSchema<StateTransitionView> =
	v.object({
		id: str,
		occurred_at: str,
		reason: str,
		source_event_id: str,
		before: StateValuesSchema,
		after: StateValuesSchema,
	});

export const RelationshipChangeViewSchema: v.GenericSchema<RelationshipChangeView> =
	v.object({
		id: str,
		entity_id: str,
		display_name: nullable(str),
		occurred_at: str,
		reason: str,
		summary: str,
		familiarity_delta: num,
		trust_delta: num,
		familiarity: num,
		trust: num,
	});

export const StateHistoryResponseSchema: v.GenericSchema<StateHistoryResponse> =
	v.object({
		since: str,
		state_at_start: nullable(StateValuesSchema),
		transitions: v.array(StateTransitionViewSchema),
		relationships: v.array(RelationshipChangeViewSchema),
		truncated: bool,
	});

export const ApiErrorSchema: v.GenericSchema<ApiError> = v.object({
	error: str,
});

const timestamp = v.pipe(v.string(), v.isoTimestamp());

export const ConversationLogDeleteRequestSchema: v.GenericSchema<ConversationLogDeleteRequest> =
	v.strictObject({
		from: v.optional(timestamp),
		to: v.optional(timestamp),
		channel_id: v.optional(v.pipe(v.string(), v.minLength(1))),
		message_ids: v.optional(
			v.pipe(
				v.array(v.pipe(v.string(), v.minLength(1))),
				v.minLength(1),
				v.maxLength(CONVERSATION_LOG_DELETE_MAX_MESSAGE_IDS),
			),
		),
		dry_run: v.optional(bool),
	});

export const ConversationLogDeleteResponseSchema: v.GenericSchema<ConversationLogDeleteResponse> =
	v.object({ dry_run: bool, count: num });

/**
 * Partner Snapshot。D1 の長期記憶と DO の現在値の時点コピー。
 * 会話本文（recent_messages）、audit、KPI、履歴テーブル、secret は含めない。
 * 行は partner_id を持たない（Snapshot 全体の partner_id に従う）。
 */
export const SNAPSHOT_SCHEMA_VERSION = 8;

/** R2 の customMetadata。一覧はこの値から組み立てる。 */
export type SnapshotSummary = {
	id: string;
	created_at: string;
	size: number;
	schema_version: number;
	env: string;
};

export type SnapshotsResponse = { items: SnapshotSummary[] };

export type SnapshotRestoreCounts = {
	entities: number;
	external_identities: number;
	facts: number;
	memory_candidates: number;
	open_loops: number;
	interest_states: number;
	opinion_states: number;
	work_notes: number;
	watches: number;
	relationships: number;
};

export type SnapshotRestoreResponse = {
	snapshot_id: string;
	source_env: string;
	counts: SnapshotRestoreCounts;
};

const int = v.pipe(v.number(), v.integer());

const factV1 = {
	id: str,
	subject_entity_id: str,
	predicate: str,
	object_type: str,
	object_value: str,
	object_display: nullable(str),
	confidence: num,
	importance: num,
	source: str,
	observed_at: str,
	valid_from: str,
	valid_to: nullable(str),
	decay_policy: str,
	superseded_by: nullable(str),
};

const recallV6 = { recall_count: int, last_recalled_at: nullable(str) };

const snapshotD1V1 = {
	entities: v.array(
		v.strictObject({
			id: str,
			kind: str,
			display_name: str,
			created_at: str,
		}),
	),
	external_identities: v.array(
		v.strictObject({ provider: str, external_id: str, entity_id: str }),
	),
	facts: v.array(v.strictObject(factV1)),
	memory_candidates: v.array(
		v.strictObject({
			id: str,
			subject_entity_id: nullable(str),
			subject_text: nullable(str),
			predicate: str,
			object_type: str,
			object_value: str,
			confidence: num,
			importance: num,
			source: str,
			status: v.picklist(["pending", "promoted", "conflict", "rejected"]),
			conflict_fact_id: nullable(str),
			expires_at: str,
			created_at: str,
			source_event_id: str,
		}),
	),
	open_loops: v.array(
		v.strictObject({
			id: str,
			entity_id: str,
			channel_id: str,
			summary: str,
			importance: num,
			due_at: nullable(str),
			due_confidence: nullable(num),
			follow_up_interval_hours: nullable(num),
			status: v.picklist(["open", "resolved", "dropped"]),
			source_message_id: str,
			created_at: str,
			updated_at: str,
			resolved_at: nullable(str),
			last_followed_up_at: nullable(str),
		}),
	),
	interest_states: v.array(
		v.strictObject({
			topic: str,
			score: num,
			baseline: num,
			learned_delta: num,
			summary: str,
			updated_at: str,
			source: interestOpinionSource,
		}),
	),
	opinion_states: v.array(
		v.strictObject({
			topic: str,
			stance: str,
			confidence: num,
			stability: num,
			reasons: str,
			source_memory_ids: str,
			updated_at: str,
		}),
	),
};

const snapshotHeader = {
	snapshot_id: str,
	partner_id: str,
	env: str,
	created_at: str,
	do: v.strictObject({
		state: nullable(PartnerStateViewSchema),
		relationships: v.array(
			v.strictObject({
				entity_id: str,
				familiarity: num,
				trust: num,
				summary: nullable(str),
				version: int,
				updated_at: str,
				acc_day: str,
				acc_familiarity: num,
				acc_trust: num,
			}),
		),
	}),
};

const workNoteV2 = {
	id: str,
	entity_id: str,
	kind: v.picklist(["decided", "done"]),
	summary: str,
	created_at: str,
};

const workNoteV3 = {
	...workNoteV2,
	kind: v.picklist(["decided", "done", "goal"]),
	status: nullable(v.picklist(["open", "achieved", "dropped"])),
	closed_at: nullable(str),
};

const workNotesV3 = v.array(v.strictObject(workNoteV3));

const watchV4 = {
	id: str,
	entity_id: str,
	query: str,
	sources: str,
	interval_minutes: int,
	until_at: nullable(str),
	status: v.picklist(["active", "stopped"]),
	seen: str,
	last_checked_at: nullable(str),
	created_at: str,
	stopped_at: nullable(str),
};

/**
 * 古い schema_version も復元できるよう、版ごとの形を受け付ける。
 * v1 は work_notes を持たない。v2 の work_notes は目標（goal と status、closed_at）を持たない。
 * v3 は watches を持たない。v4 の watches は新着を書く投稿（notify_thread_id）を持たない。
 * v5 の facts と work_notes は想起の記録（recall_count、last_recalled_at）を持たない。
 * v6 の facts は同じ話を再び出した回数（restate_count）を持たない。
 * v7 の watches は cron 式（schedule）を持たず、interval_minutes は必ず数。
 */
export const SnapshotSchema = v.variant("schema_version", [
	v.strictObject({
		schema_version: v.literal(1),
		...snapshotHeader,
		d1: v.strictObject(snapshotD1V1),
	}),
	v.strictObject({
		schema_version: v.literal(2),
		...snapshotHeader,
		d1: v.strictObject({
			...snapshotD1V1,
			work_notes: v.array(v.strictObject(workNoteV2)),
		}),
	}),
	v.strictObject({
		schema_version: v.literal(3),
		...snapshotHeader,
		d1: v.strictObject({ ...snapshotD1V1, work_notes: workNotesV3 }),
	}),
	v.strictObject({
		schema_version: v.literal(4),
		...snapshotHeader,
		d1: v.strictObject({
			...snapshotD1V1,
			work_notes: workNotesV3,
			watches: v.array(v.strictObject(watchV4)),
		}),
	}),
	v.strictObject({
		schema_version: v.literal(5),
		...snapshotHeader,
		d1: v.strictObject({
			...snapshotD1V1,
			work_notes: workNotesV3,
			watches: v.array(
				v.strictObject({ ...watchV4, notify_thread_id: nullable(str) }),
			),
		}),
	}),
	v.strictObject({
		schema_version: v.literal(6),
		...snapshotHeader,
		d1: v.strictObject({
			...snapshotD1V1,
			facts: v.array(v.strictObject({ ...factV1, ...recallV6 })),
			work_notes: v.array(v.strictObject({ ...workNoteV3, ...recallV6 })),
			watches: v.array(
				v.strictObject({ ...watchV4, notify_thread_id: nullable(str) }),
			),
		}),
	}),
	v.strictObject({
		schema_version: v.literal(7),
		...snapshotHeader,
		d1: v.strictObject({
			...snapshotD1V1,
			facts: v.array(
				v.strictObject({ ...factV1, ...recallV6, restate_count: int }),
			),
			work_notes: v.array(v.strictObject({ ...workNoteV3, ...recallV6 })),
			watches: v.array(
				v.strictObject({ ...watchV4, notify_thread_id: nullable(str) }),
			),
		}),
	}),
	v.strictObject({
		schema_version: v.literal(SNAPSHOT_SCHEMA_VERSION),
		...snapshotHeader,
		d1: v.strictObject({
			...snapshotD1V1,
			facts: v.array(
				v.strictObject({ ...factV1, ...recallV6, restate_count: int }),
			),
			work_notes: v.array(v.strictObject({ ...workNoteV3, ...recallV6 })),
			watches: v.array(
				v.strictObject({
					...watchV4,
					notify_thread_id: nullable(str),
					interval_minutes: nullable(int),
					schedule: nullable(str),
				}),
			),
		}),
	}),
]);

export type Snapshot = v.InferOutput<typeof SnapshotSchema>;
/** 新しく作る Snapshot の形。復元は Snapshot（古い版を含む）を受け付ける。 */
export type CurrentSnapshot = Extract<
	Snapshot,
	{ schema_version: typeof SNAPSHOT_SCHEMA_VERSION }
>;

export const SnapshotSummarySchema: v.GenericSchema<SnapshotSummary> = v.object(
	{ id: str, created_at: str, size: num, schema_version: num, env: str },
);

export const SnapshotsResponseSchema: v.GenericSchema<SnapshotsResponse> =
	v.object({ items: v.array(SnapshotSummarySchema) });

export const SnapshotRestoreResponseSchema: v.GenericSchema<SnapshotRestoreResponse> =
	v.object({
		snapshot_id: str,
		source_env: str,
		counts: v.object({
			entities: num,
			external_identities: num,
			facts: num,
			memory_candidates: num,
			open_loops: num,
			interest_states: num,
			opinion_states: num,
			work_notes: num,
			watches: num,
			relationships: num,
		}),
	});

/** 記憶の索引の一括投入。chunks で会話ログから塊を作り、vectors で全文書を埋め込み直す。 */
export type MemoryIndexRebuildStep = "chunks" | "vectors";

export type MemoryIndexRebuildRequest = {
	step: MemoryIndexRebuildStep;
	/** 前回の応答の next_cursor。最初は null。 */
	cursor: string | null;
};

export type MemoryIndexRebuildResponse = {
	step: MemoryIndexRebuildStep;
	processed: number;
	/** null なら、この step は終わり。 */
	next_cursor: string | null;
	/** owner_unknown: 持ち主の Discord user id が無い環境なので、会話ログを塊にしない。 */
	skipped: "owner_unknown" | null;
};

const rebuildStep = v.picklist(["chunks", "vectors"]);

export const MemoryIndexRebuildRequestSchema: v.GenericSchema<MemoryIndexRebuildRequest> =
	v.object({ step: rebuildStep, cursor: v.nullable(str) });

export const MemoryIndexRebuildResponseSchema: v.GenericSchema<MemoryIndexRebuildResponse> =
	v.object({
		step: rebuildStep,
		processed: num,
		next_cursor: v.nullable(str),
		skipped: v.nullable(v.literal("owner_unknown")),
	});
