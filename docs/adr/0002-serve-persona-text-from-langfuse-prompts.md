---
status: accepted
date: 2026-11-29
decision-makers:
  - ochanuco
---

# 人格の文面だけを、Git を正本にしたまま Langfuse の Text Prompt で配る

## 要約

人格の版を deploy と切り離して出し入れし、trace から使った版を辿りたい課題に対して、キャラモデル全体の正本を `partners/` に残し、prompt の文面になる部分だけを Langfuse の Text Prompt として配って label で選ぶ形を選んだ。Langfuse を正本にする案、Chat Prompt で持つ案、全 Partner 共通の指示文も Langfuse に置く案を退けた。設定値と指示文を型とテストの守りの内側に残すためで、Git と Langfuse の両方に版が並ぶことと、label の付け替えが保持の時間だけ遅れて効くことは受け入れる。

## 背景と課題

人格は `partners/<id>/` の identity、`profile.yaml`、`examples.yaml` で定義し、build で検証して Worker に焼き込んでいた。人格を変えるたびに deploy が要り、trace にはどの版で話したかが載らなかった。

一方、`profile.yaml` の大半は prompt の文面ではない。興味・意見の種、初期状態、親しさの段階、生活リズム、声、道具の既定値は、コードが値として読む。prompt の中にも、道具の名前、出力スキーマ、記憶の区画の組み立てを指す、全 Partner 共通の指示文がある。

決める範囲は、人格のどの部分をどこに置き、Worker がどう選ぶか。

## 判断の決め手

- 本番に出す版を、deploy なしで付け替えて戻せる
- trace の generation から、使った prompt の版が分かる
- コードが読む設定値と、コードと組みになった指示文は、型とテストが食い違いを止められる場所に置く
- Langfuse に届かないときも会話が止まらない

## 検討した選択肢

1. Git を正本にし、文面だけを Langfuse の Text Prompt で配る
2. Langfuse を正本にし、画面で編集する
3. 文面を Chat Prompt（role 付きの発言の並び）で持つ
4. 全 Partner 共通の指示文も Langfuse に置き、prompt の参照で合成する

## 決定

選択肢 1 を選ぶ。

- Langfuse には Partner ごとに Text Prompt `persona/<partner_id>` を 1 本置く。本文は identity、話し方、価値観・境界を描画したもの（`renderPersona`）で、「〇〇として会話する」の枠と、コード側の区画や道具を指す文は含めない。会話例はターンごとに選ぶので、本文ではなく付属データ（config）に置く
- 枠の文、持ちネタ、道具の使い方、このターンの指示、記憶の区画の見出しと説明文はコードに残す
- Worker は Partner DO が人格を保持する。メモリ、DO の storage（最後に取れた正しい版）、同梱の版の順に使い、ターンは Langfuse を待たない。保持の時間が切れていれば裏で取り直し、取れない版や形の違う版は採用しない
- prod の Worker は `production`、dev の Worker は `development` の label を読む
- trace は、返事の generation に prompt の名前と版を付け、trace の metadata に出どころ（Langfuse か同梱か）と人格の hash を載せる

### 結果

- 良い点: 人格の文面の版を、deploy と切り離して出し入れできる
- 良い点: 振る舞いが変わったとき、trace から人格の版と、そのターンに入れた記憶を並べて見られる
- 良い点: 設定値と共通の指示文は今までどおり型とテストが守り、Langfuse の版がコードと食い違わない
- 悪い点: 文面の版が Git の commit と Langfuse の版の 2 か所に並ぶ。同期の手順を外れて Langfuse で直接書き換えると、Git と食い違う
- 悪い点: label の付け替えは、保持の時間が切れたあとの次のターンから効く。付け替え直後の 1 ターンは前の版で話す
- 悪い点: 一度も取れていない DO は同梱の版で話す。prod の同梱の版は main の最新で、production の label の版より新しいことがある

## 選択肢ごとの良い点と悪い点

- Langfuse を正本にする: 画面で直してすぐ試せる。fallback 用の版を Git に書き戻す流れが別に要り、PR と Tier 1 の eval を通らずに本番の label まで行ける。人格の履歴の置き場が Langfuse だけになる
- Chat Prompt で持つ: Langfuse の Playground で会話の形のまま試せる。prompt は system のブロックの並びと user のターン 1 つで組み立てていて、role の交互の並びを使わないので、system の 1 件以外が空のまま残る
- 共通の指示文も Langfuse に置く: 指示文も deploy なしで変えられる。道具の定義や出力スキーマより先に文だけが変わりうり、実行時の食い違いを型もテストも止められない。trace に載る prompt が組で 2 本になる
