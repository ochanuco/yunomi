# Working との記憶の共有

mizuya の Working と共有する記憶、席の出来事、目標、見張り、仕事の依頼を書く。

## 記憶の口と出来事の口

mizuya の Working は `/v1/partners/:partnerId/working/memory` で Talking と同じ記憶を読み書きする。`working` の service token だけが使える。DO の turn を通さず D1 だけを触るので、関係性・状態・興味・意見・直近の会話履歴は動かない。要求と応答の形は [docs/working-memory-api.md](../../../docs/working-memory-api.md) にある。

席の出来事（始めた・判断を仰いだ・終えた・失敗した）は `POST /v1/partners/:partnerId/working/events` で届く。これも `working` の service token だけが使える。D1 の `working_events` に席（`thread_id`）ごとの最新の 1 件を持ち、持っている出来事より古いものは捨てる。オーナーが話し相手のターンだけ「今の仕事」の区画に、動いている席と判断待ちの席、24 時間以内に終わった席を新しい順に 5 件まで出す。届いてもターンは起こさない。日次 cron が、終わってから 7 日を過ぎた行を消す。形は [docs/working-events-api.md](../../../docs/working-events-api.md) にある。

Talking の prompt では、`work_notes` の decided と done の新しい `WORK_NOTE_PROMPT_LIMIT` 件を `仕事で決めたこと` / `仕事で終えたこと` の出来事として、facts の出来事と合わせて新しい順に並べる。出来事と同じく 3 日以上たったものは「前に聞いた話」に回る。

## 目標

オーナーの目標は `work_notes` の `kind = "goal"` に持つ。出来事の枠には混ぜず、オーナーが話し相手のターンだけ「オーナーの目標」の区画に open な目標を全件（id 付き）出すので、一覧を聞かれればその区画で答える。

- 会話からは道具 `goal_add`（`summary`）と `goal_close`（`id`、`status: achieved | dropped`）で足す・閉じる。category は `goal_write`（Yukarin と Akarin の profile で `auto`）。`OWNER_DISCORD_USER_ID` があれば `defaultCapabilities` が登録し、話し手の Discord user id から entity を引いて書く。
- 重複・上限・見つからない（`duplicate` / `limit` / `not_found`）は失敗にせず、結果の `status: "not_done"` と `reason` で返してモデルに言い分けさせる。D1 に届かないときだけ `ExternalServiceUnavailable`。
- Audit の `toolCalls` の要約に目標の文面は入れない。
- mizuya の Working の席は記憶の口で同じ目標を読み書きし、朝会と見回りの材料にする。

## 見張り

オーナーに頼まれた見張りは D1 の `watches` に持つ。1 件は、何を探すか（`query`、条件ごと 1 行）、どこを見るか（`sources`、店の名前か URL の配列。空なら普通の検索）、間隔（`interval_minutes`）か調べる時刻の cron 式（`schedule`、日本時間で読む 5 項目。どちらか一方だけを持ち、もう一方は null）、いつまで（`until_at`。null は期限なし）、前に知らせたもの（`seen`）、前に調べた時刻（`last_checked_at`）を持つ。調べて知らせるのは mizuya の Working で、受付が見張りごとに Dkron のジョブを置いて間隔か cron 式どおりに席を立てる。Worker は持つだけ。

- 会話からは道具 `watch_add`（`query` / `sources` / `interval_hours`（1 〜 168）/ `schedule`（cron 式。発火の間隔が 30 分未満のものは落とす）/ `until`）と `watch_stop`（`id`）で登録・停止する。仕事の席からは Working の記憶の口（`yunomi-memory watch-add` / `watch-stop`）で同じ検証と保存を通して登録・停止する。category は `watch_write`（Yukarin と Akarin の profile で `auto`）。`OWNER_DISCORD_USER_ID` があれば `defaultCapabilities` が登録する。過去の期限は検証で落とす。
- 動いている見張りの数には 1 人あたりの上限（`ACTIVE_WATCH_LIMIT`）がある。同じ `query` の見張りは重ねない。重複・上限・見つからないは目標と同じく `status: "not_done"` と `reason` で返す。
- オーナーが話し相手のターンだけ「見張り」の区画に、動いている見張りを id・場所・間隔か cron 式・期限付きで出す。
- 期限を過ぎた見張りは読み出しから外れるだけで、行は `active` のまま残る。

## 仕事の依頼

オーナーが会話で頼んだ仕事は、道具 `work_request`（`title` 1 行 100 字まで、`request` 2000 字まで）で mizuya の Working に渡す。category は `work_request`（Yukarin と Akarin の profile で `auto`）なので、呼んだその場で `POST ${MIZUYA_URL}/working/requests` を 1 回呼ぶ。

- 送る本文は `request_id`（UUID v7）、`partner`、`title`、`request`、`requested_by`（了承したオーナーの Discord user id）、`context_url`（依頼した発言へのリンク。VC の発話からなら null）。
- 認証は mizuya の Cloudflare Access のサービストークン（`CF-Access-Client-Id` / `CF-Access-Client-Secret`）。2xx を受け付けとし、400 は `ValidationFailed`、401 / 403 は `PermissionDenied`、429 は `RateLimited`、ほかは `ExternalServiceUnavailable`（5xx と接続の失敗だけ retryable）でモデルに返す。
- 結果は会話で待たない。Working が席を開くと、その出来事が「今の仕事」に届く。
- `MIZUYA_URL`、2 つの secret、`OWNER_DISCORD_USER_ID` が揃っているときだけ `defaultCapabilities` が登録する。`ownerOnly` の道具なので、オーナー以外のターンでは道具の一覧にも出さない。
- Audit の `toolCalls` の要約に件名や本文は入れない。
