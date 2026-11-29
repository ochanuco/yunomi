# 人格の口（Working persona API）

Talking が今使っている人格の版を、yunomi の外のクライアントに渡す HTTP API。今のクライアントは [ochanuco/mizuya](https://github.com/ochanuco/mizuya) の Working だけで、席の前置きに使う。

人格の文面は Langfuse の Text Prompt `persona/<partnerId>` で配っている（ADR 0002）。Working は Langfuse に直接つながず、この口から Partner DO が保持している版を受け取る。そのため Talking と Working は同じ版を使い、Langfuse に届かないときも Partner DO の fallback（DO の storage、同梱の版）がそのまま効く。

## 接続

| 項目 | 値 |
| --- | --- |
| URL | `<Worker の URL>/v1/partners/:partnerId/working/persona` |
| method | `GET` だけ。ほかは 405 `method_not_allowed` |
| `partnerId` | `yukarin` か `akarin`。ほかは 404 `unknown_partner` |
| 認証 | 記憶の口と同じ。Cloudflare Access の service token を付け、`accessCallers` で `working` に引かれた token だけを通す。認証に失敗すると 401、`working` でない呼び手は 403 `forbidden` |

label は Worker の環境で決まる（prod は `production`、dev は `development`）。呼び手からは選べない。

## 応答

```json
{
  "partner_id": "yukarin",
  "text": "## Yunomi 上の人格\n…",
  "examples": [{ "id": "…", "scene": "plain", "turns": [{ "speaker": "other", "text": "…" }] }],
  "prompt": {
    "source": "langfuse",
    "name": "persona/yukarin",
    "version": 1,
    "label": "production",
    "persona_hash": "c900c5ba9607"
  }
}
```

| 項目 | 中身 |
| --- | --- |
| `text` | 人格の本文（identity、話し方、価値観・境界）。「〇〇として会話する」の枠と、Talking の区画や道具を指す文は含まない。枠はクライアントが付ける |
| `examples` | 会話例の一式。形は `partners/<id>/examples.yaml` の 1 件と同じ |
| `prompt.source` | `langfuse`（Langfuse から取れた版）か `bundled`（Worker に同梱の版） |
| `prompt.version`・`prompt.label` | Langfuse の版と label。`bundled` のときは null |
| `prompt.persona_hash` | 本文と会話例の hash。`bundled` でも中身を特定できる。席にはこれと `version` を記録する |

設定値（`profile.yaml` の興味・意見の種、生活リズム、声など）は返さない。Working が値として要るものは、今までどおり image の `partners/` から読む。

## 互換性

項目の名前の変更や削除は、mizuya の Working を先に新旧どちらでも動くようにしてから Worker を変える。項目を足すのは、Working が知らない項目を無視するので先に Worker を変えてよい。
