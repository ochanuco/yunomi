import * as v from "valibot";
import type { ToolDefinition } from "../contract.ts";

// 読む範囲（直近 7 日のできごとと今朝の体調）は決めてあるので、モデルからは何も受け取らない。
const lifelogRecentInput = v.object({});

export type LifelogRecentInput = v.InferOutput<typeof lifelogRecentInput>;

export const lifelogRecent: ToolDefinition<LifelogRecentInput> = {
	name: "lifelog_recent",
	description:
		"オーナーのライフログ（Garmin と Home Assistant の記録）から、直近 7 日のふだんと違った日のできごとと、今朝の体調を読む。events は 1 日 1 種類 1 行で、text はそのまま話に使える 1 文（夜更かし、睡眠が短め、HRV が低め、安静時心拍が高め、歩数が少ない・多い、自転車に乗った）。streak は同じことが続いた日数。何も無い日は行が無い。days_since_ride は最後に自転車に乗った日から今日までの日数。morning は今朝の HRV（ms）・安静時心拍（bpm）・睡眠時間（時間）・入眠と起床の日時と、それぞれのふだん（28 日の平均）。今朝の記録がまだ無ければ null。",
	category: "lifelog_read",
	input: lifelogRecentInput,
};
