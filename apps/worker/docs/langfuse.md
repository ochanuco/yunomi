# LLM の trace（Langfuse）

会話のターン 1 回を Langfuse の trace 1 つにして、oci01 の Langfuse（project `main`）へ送る。`src/langfuse.ts` が OTLP/HTTP の JSON を組み立てて `POST ${LANGFUSE_URL}/api/public/otel/v1/traces` に fetch で送る。OpenTelemetry の SDK は使わず、依存を増やさない。

- root の観測（`turn`、`langfuse.observation.type` は `span`）の input は受けた発言、output は判定（`decision`・`reason`）と返事の本文。
- LLM の呼び出しは root の下の generation になる。`ModelRouter.withObserver` が provider の呼び出しごとに記録するので、入口の Haiku の判定（`gate_decision`）、返事（`turn_response`）、道具のループの往復（`turn_response.step`）、fallback した呼び出しがそれぞれ 1 つになる。model、入力（system・messages・道具の名前）、出力、token usage（`input`・`output`・`cache_read_input_tokens`・`cache_creation_input_tokens`）、開始と終了の時刻を持つ。失敗した呼び出しは level `ERROR` で、status message にエラーの type を書く。
- 全 span に `langfuse.environment`（`YUNOMI_ENV`。`development` / `production`）、trace name（`<partner_id>.turn`）、session（`<partner_id>:<channel_id>`）、user（発言者の Discord user id）を付ける。
- 画像の base64 と thinking の署名は中身を落とし、長い文字列は切り詰める。
- 返事を送り終えてから `ctx.waitUntil` で送る。送信の失敗はターンの結果を変えない。LLM を呼ばなかったターン（自己発言、bot、まとめて捨てた発言）は送らない。
- 下の 4 つの secret のどれかが欠けていれば送らない（local とテストは送らない）。

| 設定 | 種類 | 値 |
| --- | --- | --- |
| `LANGFUSE_URL` | text | `https://langfuse.chanu.co`（`resources.ts`） |
| `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` | secret | Langfuse の project `main` の API キー（Basic 認証）。1Password の `yunomi-worker` / `yunomi-dev-worker` の `langfuse_public_key`・`langfuse_secret_key` |
| `LANGFUSE_ACCESS_CLIENT_ID` / `LANGFUSE_ACCESS_CLIENT_SECRET` | secret | Langfuse の前に立つ Cloudflare Access の Service Token。ochoko のものとは別。1Password の `cf_access_langfuse_client_id`・`cf_access_langfuse_client_secret` |

4 つの secret は dev・prod とも宣言するので、deploy が必須として検査する。参照は `.github/deploy/*.env.op` に置き、`scripts/deploy.sh` が `--secrets-file` で反映する。
