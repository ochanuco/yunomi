---
status: accepted
date: 2026-11-29
decision-makers:
  - ochanuco
---

# Working には人格を Worker の人格の口で渡し、Langfuse の鍵を渡さない

## 要約

Working の席にも Talking と同じ版の人格を使わせたい課題に対して、Worker に人格の口を足し、Partner DO が保持している版を Working に返す形を選んだ。Working が Langfuse から直接取る案と、今までどおり image の `partners/` を読む案を退けた。版をそろえ、取得と fallback を 1 か所に保つためで、Worker に口が 1 つ増え、形を変えるときに Working も合わせる必要があることは受け入れる。

## 背景と課題

人格の文面は Langfuse の Text Prompt で配り、label で本番の版を選ぶ（ADR 0002）。Talking は Partner DO が版を取り、保持し、届かないときは storage や同梱の版に落ちる。

Working は yunomi の `partners/` を image に取り込み、identity・`profile.yaml`・`examples.yaml` を生のまま連結して席の前置きにしていた。このままでは、label で出した版と image の版がずれる。

決める範囲は、Working が人格の版をどこから受け取るか。

## 判断の決め手

- Talking と Working が、その時点で同じ版を使う
- 取得・保持・fallback を 1 か所に置く
- 外部のクライアントに配る鍵を増やさない

## 検討した選択肢

1. Worker に人格の口を足し、Partner DO が保持している版を返す
2. Working が Langfuse の Prompt API から直接取る
3. 今までどおり image の `partners/` を読む

## 決定

選択肢 1 を選ぶ。

- `GET /v1/partners/:partnerId/working/persona` は、記憶の口と同じ Access の service token と `working` の呼び手の判定で通す（`docs/working-persona-api.md`）
- 口は Partner DO の今の版を、枠の文を付けずに返す。本文、会話例、出どころ、prompt の名前と版、人格の hash を含む
- label は Worker の環境で決まり、呼び手からは選べない
- 設定値は返さない。Working が値として要るものは image の `partners/` から読む

### 結果

- 良い点: Talking と Working が同じ版を使い、Working の席にも版を記録できる
- 良い点: Langfuse の鍵は Worker と CI だけが持ち、Working に配らない
- 良い点: Langfuse に届かないときも、Partner DO の fallback がそのまま Working に効く
- 悪い点: Worker に口が 1 つ増え、形を変えるときは Working も合わせる必要がある
- 悪い点: Working が人格を取るたびに Worker と Partner DO を起こす。Worker が落ちているときは Working 側の fallback（image の版）に頼る

## 選択肢ごとの良い点と悪い点

- Working が Langfuse から直接取る: Worker を通らない。取得・保持・fallback を Working にも作ることになり、Talking と版がずれうる。prompt を読む鍵を Working にも配る
- image の `partners/` を読む: 何も足さない。label で出した版と image の版がずれ、Working の席がどの版で動いたかも分からない
