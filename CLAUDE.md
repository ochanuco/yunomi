# yunomi リポジトリ規約

計画の一次情報は `docs/plan/`。実装前に該当する Epic / Issue を確認する。

yunomi の範囲は記憶と人格、Talking（会話・VC・声）。Working（仕事）は `ochanuco/mizuya` にあり、yunomi の記憶を記憶の口（`docs/working-memory-api.md`）で共有し、席の出来事を出来事の口（`docs/working-events-api.md`）で yunomi に知らせ、人格を人格の口（`docs/working-persona-api.md`）で受け取る。記憶の口・出来事の口・人格の口の形を変えるときは mizuya も合わせる。`partners/` の人格は mizuya の Working が image に取り込むので、ファイル名や置き場所を変えるときも mizuya を合わせる。

## コマンド

- `pnpm install`
- `pnpm turbo typecheck lint test build`: PR 前に必ず通す（CI も同じものを回す）
- `pnpm turbo build` / `pnpm turbo eval`
- `pnpm format`: Biome で整形（lint も Biome）
- 個別パッケージ: `pnpm --filter @yunomi/worker <script>`

## 構成

- `apps/worker`: Cloudflare Worker（`cf` CLI + `cloudflare.config.ts`、Wrangler を委譲先に使う。Vite は使わない）
- `packages/core`: `@yunomi/core`。ID、ドメインエラー、Envelope、EventBus。Workers 型に依存しない
- `packages/capabilities`: `@yunomi/capabilities`。道具の契約、道具の定義、policy の判定、adapter。Workers 型に依存せず、`packages/llm` とは互いに import しない
- `packages/admin-contract`: `@yunomi/admin-contract`。Admin 読み取り API（`/admin/api/...`）の応答型と Valibot スキーマ。Worker・`ykm`・Admin Web が共有する
- `apps/cli`: `@yunomi/cli`（bin `ykm`）。Admin API を読む CLI。ビルドせず Node 24 の type stripping で `src/bin.ts` を実行する
- `apps/admin`: `@yunomi/admin`。Admin Web（Vite + plain DOM）。ビルド成果物は `apps/worker/scripts/embed-admin.ts` で Worker に埋め込み、`/admin/` で配信する
- `apps/relay`: `@yunomi/relay`（yunomi-relay）。Worker が持てない Discord Gateway への常時接続を Home で持ち、中継だけをする（discord.js、`tsx` で直接実行）
- `apps/voice`: `@yunomi/voice`（yunomi-voice）。VC の声の会話を持つ器官。yunomi-box で ochoko・kukicha の隣に動き、VC への出入り、再生、持ち主の声の聞き取りを受け持つ（パートナーの bot で Gateway にもう 1 本つなぐ。`tsx` で直接実行）
- `partners/yukarin`: `@yunomi/partner-yukarin`。Yukarin の人格本文とプロファイル。`identity/`・`profile.yaml`・`examples.yaml` は mizuya の Working も読む
- 人格の文面（identity、話し方、価値観・境界、会話例）は Langfuse の Text Prompt `persona/<partner_id>` でも配る（ADR 0002）。main へのマージで `sync-persona` が development の版を作り、本番へは `promote-persona` を手動で実行して、Tier 2 の要約を見て承認する。急ぎの巻き戻しは Langfuse の画面で production を前の版へ移す
- `evals`: `@yunomi/evals`。persona eval（Tier 1 は `pnpm turbo test`、Tier 2 は `pnpm turbo eval`）

## コーディング規約

- Valibot は境界（外部入力、Envelope の検証）でのみ使う。内部の型は TypeScript の型で表す
- ドメインエラーは `type` で判別する discriminated union。例外を投げず `Result<T, E>` で返す
- ID は UUID v7（`newId()`）。時刻を漏らしたくない場合のみ `newOpaqueId()`
- D1 は Drizzle。migration は `drizzle-kit generate` で作り、手書きしない
- 時刻は内部 UTC、表示のみ JST。モデルに渡す時刻は `formatJstForPrompt` と `toModelJson`、モデルが書いた時刻は `modelDateTime()` を通す。境界のファイルでは `biome-plugins/` の lint が `JSON.stringify`・`formatJst`・`toISOString` を禁じる
- コメントは日本語で、コードから読み取れない理由だけを書く
