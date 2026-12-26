# 飲み会（nomikai）

飲み会の会話を聞いて、注文の話（「生ふたつ」「ハイボールおかわり」など）から自分の杯数を拾い、
純アルコール量と1時間あたりのペースをグラフで見せるWebアプリです。終わったら議事録を作り、Notionの「Claude連携」に保存します。

- 杯数は「確認カード式」：AIが拾った注文を「自分の1杯／○杯とも／違う」で確定。手で足すボタンもあります
- 純アルコール量 ＝ 量(ml) × 度数(%) ÷ 100 × 0.8。1杯の量と度数は標準の目安で、「飲んだもの」をタップすれば直せます
- 直近1時間の量が目安（設定、標準20g）を超えると黄色、1.5倍で赤
- 音声はどこにも保存しません。文字起こしはこの端末（ブラウザ）の中だけ。Notionには議事録と飲んだものだけ送ります
- 途中でページが閉じても、ホームの「続ける」から再開できます
- 「会話を聞く」をオフにすると、手で記録するだけ（AIを使わない）

## ファイル構成

```
index.html                              アプリ本体（GitHub Pagesに置く）
icon.svg                                アイコン
supabase/functions/nomikai/index.ts     AIを呼び出す関数（Supabaseに設置済み）
```

## 使うSecrets（ほかのアプリと共用・設定済み）
- OPENAI_API_KEY … 文字起こし
- ANTHROPIC_API_KEY … 注文の聞き取りと議事録
- NOTION_API_KEY … 議事録の保存（「Claude連携」データベースにこのインテグレーションの接続が必要）
- ALLOWED_EMAIL … このアプリを使えるログイン用メールアドレス

## モデル（共通設定 app_settings の nomikai）
- transcribe_model：gpt-transcribe
- order_model：claude-haiku-5-5（会話から注文を拾う）
- minutes_model：claude-sonnet-5-5（議事録）

## 動き
全アプリ共通の動き（https://quruquruyuki.github.io/motion/）を読み込んでいます。ボタンの押し心地、読み込み中の文字、一覧の出方などが自動でつきます。止めたいときは `<html data-motion="off">`。
