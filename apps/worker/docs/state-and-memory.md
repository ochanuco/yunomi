# 状態と記憶

## State / Relationship

純粋なドメイン関数は `@yunomi/core` の `partner-state.ts`（`applyStateDelta` / `applyRelationshipDelta`、日次上限は `lifestyleDay` の JST 05:00 境界）。現在値は DO SQLite（`partner_state`、`relationships`）、履歴は D1（`state_transitions`、`relationship_events`）。D1 の履歴書き込みは `ctx.waitUntil` に載せて応答を待たせない。作者の entity 解決（`entities` / `external_identities`）は LLM 判定に進んだときに行う（Haiku の判定は既存の entity を読むだけ）。

`mood` と `energy` は時間経過でプロファイルの `initial_state` へ戻る（`applyTimeDecay`、指数減衰。半減期は `partner-state.ts` の定数）。ターンの開始時に適用し、`state_transitions.reason` は `time_decay` になる。Relationship と `systemStress` / `degradedMode` / `presence` は動かさない。

LLM 障害は `degradedMode` / `systemStress` に自動で反映する（`applyLlmFailure` / `applyLlmSuccess`、閾値は `partner-state.ts` の定数）。LLM を呼んで失敗したターンだけが対象で、前段ルールで決まったターンや entity 解決の失敗は数えない。成功を挟まない失敗が続くと `degradedMode=true` になって `systemStress` が上がり、LLM が 1 回成功すると `degradedMode=false` に戻って `systemStress` が下がる。`degradedMode` 中の応答の振る舞いは変えない。遷移は `state_transitions.reason`（`llm_consecutive_failures` / `llm_recovered`。通常のターンは `turn_delta`）付きで残り、`degradedMode` が切り替わったターンの audit `detail_json.degradedTransition` に `entered` / `recovered` が入る。

## Memory

LLM の `memory_candidates` は D1 の `memory_candidates` に保存し、`decidePromotion`（`@yunomi/core`）の決定的な規則で `facts` に昇格する。話者を指す subject（`user` / `speaker` / 表示名 / Discord user id）以外は entity を解決できないため `pending` のまま `subject_text` に原文を残す。候補の `kind`（`lasting` / `episode`）は Fact の `decay_policy`（`standard` / `episodic`）に写す。prompt には話者の現行 Fact のうち、`standard` を importance 降順・observed_at 降順で上位 `PROMPT_FACT_LIMIT` 件、`episodic` を observed_at 降順で上位 `PROMPT_EPISODE_LIMIT` 件入れる。`episodic` は聞いた日を添え、JST の暦日で 3 日以上たったものは「前に聞いた話」に回す。書き込みは次のターンが読めるよう応答前に完了させる。

## 記憶の索引

`facts`・`work_notes`・会話ログを、意味検索（Workers AI の `@cf/baai/bge-m3` と Vectorize の `MEMORY_INDEX`）とキーワード検索（D1 の FTS5、trigram）で引けるようにする。引く関数は `src/memory-index/` の `searchVectors` と `searchKeywords` で、どちらも partner・種類・期間で絞った top-k を返す。

| 対象 | 索引に入れる単位 | 外れるとき |
| --- | --- | --- |
| `facts` | 現行の 1 行（`valid_to` と `superseded_by` が null） | 置き換え、期限、削除 |
| `work_notes` | 1 行 | 削除 |
| `conversation_messages` | `conversation_chunks` の塊 | 塊の元の発言の削除 |

- キーワード検索の文書は `memory_search_docs` で、元の表の trigger が書き、FTS5 の `memory_search_fts` がそれに追従する。書き込みの経路によらず、同じ文の中で索引が変わる。
- Vectorize は `memory_search_docs` を正として合わせる。書き込みの経路が変えた行を `IndexChangeListener` で知らせ、DO は `ctx.waitUntil` の background で、Working の口は Worker の `ctx.waitUntil` で埋め込みと upsert / delete を行う。応答は待たせない。
- Vectorize の id は `<kind>:<行 id>`、metadata は `partner_id`・`kind`・`source_id`・`at`（UTC の epoch ミリ秒）。`at` は facts が `observed_at`、work_notes が `created_at`、塊が anchor の `occurred_at`。
- 塊は、持ち主の発言のうちすぐ後に Partner の返事が続くものを anchor にし、anchor の前 30 分以内の持ち主と Partner の発言（最大 4 件）、anchor、続く返事をまとめる。持ち主以外の人の発言は入れず、その人への返事も塊にしない。持ち主は `OWNER_DISCORD_USER_ID` で決めるので、それを持たない環境では会話ログを索引に入れない。
- 会話ログの削除（`deleteConversationMessages`。日次 cron の保持期間切れ削除と Admin API の削除）は、行を消す前に対象の行を `removeConversationMessagesFromIndex` で索引から外す。anchor が消える塊は消し、それ以外は残りの発言で作り直して、Vectorize も合わせる。索引から外せなければ行を消さず、Admin API は 503 `index_failed` を返す。
- local mode は Vectorize と Workers AI の binding を持たず、FTS5 だけが動く。
- 既存データは `ykm memory-index rebuild`（`POST /admin/api/partners/:id/memory-index`）で入れる。会話ログを塊にしてから `memory_search_docs` を埋め込む。何度実行してもよい。

### 連想

返事に進むと決まったターン（メンション、名前で呼ばれた、継続の窓の中、Haiku の判定が入ると決めた割り込み）でだけ、`src/memory-index/recall.ts` が索引を引いて Prompt の「ふと思い出したこと」に差し込む。返事に進まないターンでは埋め込みを呼ばない。

- 手がかりは直近の発言 2 件（bot を除く）と受信した発言。意味検索にはそれをつないだ文を、キーワード検索には漢字・カタカナ・ASCII の英数字が 3 文字以上続く語を渡す。
- 発言にある期間の表現（「去年の春」「先月」「3 日前」「GW」「この前の連休」など）は `src/memory-index/period.ts` の規則で JST の期間に直し、両方の検索の絞り込みにする。新しい発言から読み、最初に見つかった期間を使う。LLM は呼ばない。連休は土日・国民の祝日（振替休日と国民の休日を含む）・12/29〜1/3 が 3 日以上続く期間とする。
- 意味検索は類似度が下限に届いたものだけを数え、キーワード検索の結果と RRF でまとめる。
- 固定の枠（`topFacts`）にある記憶は除いて数件を出す。facts と work_notes は話し相手のものに限る。会話の塊は、持ち主が話し相手のターンで、直近ログより前のものに限る。塊は頭の部分を渡す。
- 差し込んだ記憶は、元の行（`facts`・`work_notes`・`conversation_chunks`）の `recall_count` を 1 増やし、`last_recalled_at` に時刻を入れる。応答は待たせない。
- 埋め込み・Vectorize・D1 が失敗するか時間を超えたら、連想なしで返事を作る。audit の `recall` に差し込んだ記憶の `<kind>:<行 id>` と、失敗の種類を残す。
- Vectorize を持たない環境（local、テスト）はキーワード検索だけで引く。

## Open Loop

会話中の未解決の話題・あとで聞き返したい続き（結果待ち、相手自身の予定、困りごとの続き）。タスクやリマインダーではなく、今回は抽出・保存・解決の記録までで、フォローアップ発話や期限の評価はしない（`follow_up_interval_hours` と `last_followed_up_at` は常に null）。

LLM の応答は `open_loops`（`summary` / `importance` / `due_at` / `due_confidence`、不在は空配列か null）と `resolved_open_loop_ids` を返す。D1 の `open_loops` に保存し、`reply` で終わったターンだけが対象になる。前段ルールで決まったターン、LLM の `ignore`、LLM 障害（degraded）では追加も解決もしない。書き込みは次のターンの prompt に載るよう memory と同じく応答前に完了させ、失敗しても返信は止めず audit の `error` に残す。

- 検証と重複排除は `@yunomi/core` の `open-loop.ts`。数値は clamp せず範囲外の候補を捨てる。`summary` は NFKC・小文字化・空白圧縮した値が、同じ partner・entity の open な行と同じなら追加しない。1 ターンの追加数と entity あたりの open の数には上限がある（`open-loop.ts` の定数）。
- prompt には話し相手の open な行を importance 降順（同点は新しい順）で `OPEN_LOOP_PROMPT_LIMIT` 件まで、id 付きで入れる。LLM が返した `resolved_open_loop_ids` のうち、その entity の open な行だけを `resolved`（`resolved_at` 付き）にする。他人の行、open でない行、存在しない id は無視する。
- 解決を先に適用するので、同じターンで片づいた分の枠は追加の上限判定に使える。同時に走る別チャンネルのターンが同じ summary を同時に追加した場合の二重登録は防がない。

## Interest / Opinion

Yukarin の興味（Interest）と意見（Opinion）。初期値は `partners/yukarin/profile.yaml` の `interests` / `opinions` で、D1 の `interest_states` / `opinion_states`（PK は partner_id + topic）に行が無い topic はその初期値として扱う。読み出し時に初期値で補い、初回の変化で行を作る。変化の履歴は `interest_changes` / `opinion_changes`（before / after、reason、`source_message_id`、生活日）に残す。

LLM の応答は `interest_signals`（最大 2 件。`topic` / `direction` が `up` か `down` / `reason`）と `opinion_signals`（最大 1 件。`topic` / `direction` が `strengthen` / `weaken` / `shift` / `new_stance`（`shift` のときだけ、他は null）/ `reason`）を返す。LLM が返すのは向きだけで、大きさは `@yunomi/core` の `interest-opinion.ts` の定数で決める。`topic` はプロファイルにあるキーだけ有効で、未知の topic は捨てる。`reply` で終わったターンだけが対象で、前段ルールで決まったターン、LLM の `ignore`、LLM 障害（degraded）では何もしない。書き込みは次のターンの prompt に載るよう応答前に完了させ、失敗しても返信は止めず audit の `interestOpinion.error` に残す。

- Interest は score（0〜1）を動かし、同じ topic の生活日あたりの純変化と baseline からの乖離に上限がある。
- Opinion の `strengthen` / `weaken` は confidence を動かし、stability が高いほど動きが小さい。`shift` は confidence を下げ、それが閾値を下回り、かつ `new_stance` があるときだけ stance を置き換える。同じ topic は生活日に変えられる回数に上限がある。
- 1 シグナルあたりの大きさと各上限は `interest-opinion.ts` の定数で決まる。
- 適用しなかったシグナルは audit の `interestOpinion.{interests,opinions}.rejected` に `unknown_topic` / `limit` / `daily_cap` / `learned_cap` / `no_change` で残す。適用したものは `applied` に before / after が入る。日次の集計は履歴テーブルから読むため、同時に走る別チャンネルのターンが同じ topic を同時に更新すると、上限をわずかに超えることがある。
- prompt には現在の Interest（score の降順、全件）と Opinion（全件。confidence を「強く思う（0.7 以上）/ そう思う（0.4 以上）/ 迷っている」で示す）を、topic のキー付きで state・relationship の後ろに入れる。persona と静的ルールだけが cache 対象で、この 2 ブロックは cache の外に置く。
