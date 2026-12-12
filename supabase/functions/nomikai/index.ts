// 飲み会アプリ（nomikai）用 Edge Function
// ・transcribe：数秒ごとに区切った音声を文字にする（OpenAI）
// ・orders    ：直近の会話から「飲み物の注文・おかわり」を拾う（Claude）
// ・minutes   ：飲み会が終わったあとに議事録を作る（Claude）
// ・notion    ：議事録を Notion の「Claude連携」データベースに保存する
// 音声はどこにも保存しない。文字起こしは利用者の端末の中だけに置く（Notion には議事録だけ送る）
//
// 使う Secrets（ほかのアプリと共用・設定済み）:
//   OPENAI_API_KEY    … 文字起こし
//   ANTHROPIC_API_KEY … 注文の聞き取りと議事録
//   NOTION_API_KEY    … 議事録の保存
//   ALLOWED_EMAIL     … このアプリを使えるログイン用メールアドレス
// モデルは共通設定（app_settings: nomikai/transcribe_model, order_model, minutes_model）から読む

const norm = (k: string) => k.toUpperCase().replace(/[^A-Z0-9]/g, "");
function env(name: string, ...aliases: string[]): string {
  const wanted = new Set([name, ...aliases].map(norm));
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    if (wanted.has(norm(k))) return v.trim().replace(/^["']|["']$/g, "").trim();
  }
  return "";
}
const OPENAI_API_KEY = env("OPENAI_API_KEY");
const ANTHROPIC_API_KEY = env("ANTHROPIC_API_KEY", "CLAUDE_API_KEY");
const NOTION_API_KEY = env("NOTION_API_KEY", "NOTION_TOKEN");
const ALLOWED = env("ALLOWED_EMAIL").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const APP = "nomikai";
// 「Claude連携」データベース（秘密情報ではないので直接書いている。NOMIKAI_DATA_SOURCE_ID で上書き可）
const NOTION_DS = () => env("NOMIKAI_DATA_SOURCE_ID") || "3c485790-2406-80d9-8bf5-000b484f19ae";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

// ── 共通設定（app_settings）──
let settingsCache: { at: number; map: Record<string, unknown> } | null = null;
async function settings(): Promise<Record<string, unknown>> {
  if (settingsCache && Date.now() - settingsCache.at < 60_000) return settingsCache.map;
  const map: Record<string, unknown> = {};
  try {
    const q = `select=app,key,value&app=in.${encodeURIComponent(`("global","${APP}")`)}`;
    const r = await fetch(`${SUPABASE_URL}/rest/v1/app_settings?${q}`, { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } });
    if (r.ok) for (const row of await r.json()) map[row.app === "global" ? `global.${row.key}` : row.key] = row.value;
  } catch (e) { console.error("app_settings", e); }
  settingsCache = { at: Date.now(), map };
  return map;
}
async function setting(key: string, fallback: string) {
  const v = (await settings())[key];
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

// ── 料金（USD）──
const PRICE: Record<string, { in: number; out: number; ain?: number }> = {
  "claude-haiku-5-5": { in: 0.1, out: 0.5 },
  "claude-sonnet-5-5": { in: 2, out: 10 },
  "claude-opus-5-5": { in: 4, out: 20 },
};
const PER_MIN: Record<string, number> = { "gpt-transcribe": 0.0045 };
async function loadPrices() {
  const p = (await settings())["global.prices"];
  if (!p || typeof p !== "object") return;
  for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
    if (k.endsWith("_per_min") && typeof v === "number") PER_MIN[k.slice(0, -8)] = v;
    else if (v && typeof v === "object" && typeof (v as { in?: unknown }).in === "number") PRICE[k] = v as { in: number; out: number };
  }
}
// deno-lint-ignore no-explicit-any
function claudeUsd(model: string, u: any) {
  const p = PRICE[model]; if (!p || !u) return null;
  const tin = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) * 1.25 + (u.cache_read_input_tokens ?? 0) * 0.1;
  return (tin * p.in + (u.output_tokens ?? 0) * p.out) / 1e6;
}

// ── ログイン確認 ──
async function checkUser(req: Request) {
  if (!ALLOWED.length) throw new HttpError(500, "ALLOWED_EMAIL が設定されていません");
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) throw new HttpError(401, "ログインしてください");
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { Authorization: `Bearer ${jwt}`, apikey: SERVICE_KEY } });
  if (!r.ok) throw new HttpError(401, "ログインの期限が切れました。もう一度ログインしてください");
  const u = await r.json();
  if (!ALLOWED.includes(String(u.email ?? "").toLowerCase())) throw new HttpError(403, "このアカウントでは使えません");
}

// ── Claude ──
// deno-lint-ignore no-explicit-any
async function claude(model: string, system: any[], user: string, tool: any, maxTokens: number) {
  if (!ANTHROPIC_API_KEY) throw new HttpError(500, "ANTHROPIC_API_KEY が設定されていません");
  for (let i = 0; i < 3; i++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model, max_tokens: maxTokens, system,
        tools: [tool], tool_choice: { type: "tool", name: tool.name },
        messages: [{ role: "user", content: user }],
      }),
    });
    if (r.ok) {
      const d = await r.json();
      // deno-lint-ignore no-explicit-any
      const t = (d.content ?? []).find((c: any) => c.type === "tool_use");
      if (!t) throw new HttpError(502, "AIの返事を読めませんでした");
      return { input: t.input, usd: claudeUsd(model, d.usage) };
    }
    const txt = await r.text();
    console.error("anthropic", model, r.status, txt.slice(0, 500));
    if (r.status === 429 || r.status >= 500) { await new Promise((s) => setTimeout(s, 800 * 2 ** i)); continue; }
    throw new HttpError(502, `AIエラー (${r.status}): ${txt.slice(0, 200)}`);
  }
  throw new HttpError(502, "AIが混み合っています");
}

// ── 文字起こし ──
async function transcribe(form: FormData) {
  if (!OPENAI_API_KEY) throw new HttpError(500, "OPENAI_API_KEY が設定されていません");
  const file = form.get("file") as File | null;
  if (!file || !file.size) throw new HttpError(400, "音声がありません");
  const model = await setting("transcribe_model", "gpt-transcribe");
  const prev = String(form.get("prev") ?? "").slice(-200);
  const hint = String(form.get("hint") ?? "").slice(0, 400);
  const fd = new FormData();
  fd.append("file", file, file.name || "a.m4a");
  fd.append("model", model);
  fd.append("language", "ja");
  fd.append("response_format", "json");
  const prompt = [
    `居酒屋・飲み会での会話。出てくる可能性がある言葉: 生ビール、生中、ハイボール、レモンサワー、日本酒、一合、熱燗、焼酎、水割り、ロック、お湯割り、ワイン、グラス、ボトル、ウーロン茶、お水、おかわり、すみません${hint ? `、${hint}` : ""}`,
    prev && `直前の会話: ${prev}`,
  ].filter(Boolean).join("\n");
  fd.append("prompt", prompt);
  const r = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST", headers: { Authorization: `Bearer ${OPENAI_API_KEY}` }, body: fd,
  });
  const d = await r.json();
  if (!r.ok) throw new HttpError(502, `文字起こしエラー: ${d.error?.message ?? r.status}`);
  const sec = Number(form.get("seconds") ?? 0) || d.usage?.seconds || 0;
  let usd: number | null = null;
  if (PER_MIN[model] != null) usd = (sec / 60) * PER_MIN[model];
  else if (d.usage?.input_tokens != null && PRICE[model]) {
    const p = PRICE[model];
    usd = ((d.usage.input_token_details?.audio_tokens ?? d.usage.input_tokens) * (p.ain ?? p.in) + (d.usage.output_tokens ?? 0) * p.out) / 1e6;
  }
  let text = String(d.text ?? "").trim();
  // 無音や騒音のときに出がちな決まり文句・プロンプトの写しは捨てる
  if (/^(ご視聴ありがとうございました|ありがとうございました|字幕|おやすみなさい)[。!！]?$/.test(text)) text = "";
  if (text.includes("出てくる可能性がある言葉")) text = "";
  return { text, usd };
}

// ── 注文の聞き取り ──
const CATS = ["beer", "highball", "sour", "sake", "wine", "shochu", "umeshu", "cocktail", "whisky", "other_alc", "soft", "water"];
const ORDER_SYSTEM = `あなたは飲み会のテーブルにいる、注文をよく聞いている店員のような存在です。
居酒屋・飲み会の会話の文字起こし（話者の区別なし・聞き間違いあり・周りの席の声も混ざる）から、飲み物の「注文」「おかわり」「運ばれてきた・受け取った」を拾います。
目的は、利用者（自分）が飲んだお酒の量とペースを記録することです。

ルール：
- 実際に注文した・頼んだ・届いた飲み物だけを拾う。「ビールが好き」「この前ワイン飲んだ」「何にする？」などの話題や迷っているだけの発言は拾わない。
- 同じ注文を、注文時と届いたときで二重に拾わない。【すでに拾った注文】と【手で記録した分】にある注文と同じものは出さない（言い方が違っても同じ注文なら出さない）。
- 「生ふたつ」「ハイボール3つ」の数は qty に入れる。「同じの」「おかわり」は、直前の文脈から飲み物を推定し、わからなければ other_alc にして name に「おかわり（種類不明）」と書く。
- cat は次から選ぶ：beer（ビール）, highball（ハイボール・ウイスキーの炭酸割り）, sour（サワー・チューハイ）, sake（日本酒）, wine（ワイン・スパークリング）, shochu（焼酎の水割り・ロック・お湯割り）, umeshu（梅酒・果実酒）, cocktail（カクテル）, whisky（ウイスキーのストレート・ロック・水割り）, other_alc（その他のお酒）, soft（ソフトドリンク・ノンアル）, water（お水・チェイサー）。
- ml と abv は、量や度数がはっきり言われたとき（「大ジョッキ」「グラスで」「一合」「ボトル」「ストロング」など）だけ入れる。言われていなければ入れない（アプリ側の標準値を使う）。ボトルや徳利など複数人で分けるものは shared を true にする。
- who は、その飲み物が利用者（自分）の分かどうかの見立て：
  - me：自分の分らしい（「俺は〜」「私は〜」「自分も」、自分の呼び名で「〇〇さんは生？」→「うん」など）
  - unsure：誰の分かわからない（多くはこれ）
  - other：ほかの人の分らしい
- quote には、根拠になった発言を短く（全角25字以内）そのまま写す。
- 拾うものがなければ orders は空でよい。`;

const ORDER_TOOL = {
  name: "orders",
  description: "会話から拾った飲み物の注文",
  input_schema: {
    type: "object",
    properties: {
      orders: {
        type: "array", maxItems: 8,
        items: {
          type: "object",
          properties: {
            cat: { type: "string", enum: CATS },
            name: { type: "string", description: "画面に出す飲み物の名前（例：生ビール（中）、レモンサワー、日本酒（獺祭）一合）" },
            qty: { type: "integer", minimum: 1, maximum: 20 },
            ml: { type: "number", description: "1杯の量(ml)。はっきり言われたときだけ" },
            abv: { type: "number", description: "度数(%)。はっきり言われたときだけ" },
            shared: { type: "boolean", description: "ボトル・徳利など複数人で分けるもの" },
            who: { type: "string", enum: ["me", "unsure", "other"] },
            quote: { type: "string" },
          },
          required: ["cat", "name", "qty", "who", "quote"],
        },
      },
    },
    required: ["orders"],
  },
};

// deno-lint-ignore no-explicit-any
async function orders(body: any) {
  const recent = String(body.recent ?? "").slice(-4000);
  if (!recent.trim()) return { orders: [], usd: 0 };
  const model = await setting("order_model", "claude-haiku-5-5");
  const me = String(body.me ?? "").slice(0, 100);
  const system = [{ type: "text", text: ORDER_SYSTEM + (me ? `\n\n利用者（自分）の呼ばれ方：${me}` : ""), cache_control: { type: "ephemeral" } }];
  const list = (a: unknown) => (Array.isArray(a) ? a : []).slice(-25).map((x) => `- ${String(x).slice(0, 80)}`).join("\n");
  const prior = list(body.prior), manual = list(body.manual);
  const user = [
    `経過時間：約${Math.round(Number(body.elapsed_min) || 0)}分`,
    body.context ? `【少し前の会話（参考。ここにある注文はすでに処理済み）】\n${String(body.context).slice(-800)}` : "",
    `【新しい会話（ここから注文を拾う）】\n${recent}`,
    prior ? `【すでに拾った注文】\n${prior}` : "",
    manual ? `【手で記録した分（自分の分として記録済み）】\n${manual}` : "",
  ].filter(Boolean).join("\n\n");
  const { input, usd } = await claude(model, system, user, ORDER_TOOL, 800);
  const cats = new Set(CATS);
  // deno-lint-ignore no-explicit-any
  const out = (Array.isArray(input.orders) ? input.orders : []).filter((o: any) => cats.has(o?.cat) && o?.name)
    // deno-lint-ignore no-explicit-any
    .slice(0, 8).map((o: any) => ({
      cat: o.cat, name: String(o.name).slice(0, 40), qty: Math.max(1, Math.min(20, Math.round(Number(o.qty) || 1))),
      ml: Number(o.ml) > 0 && Number(o.ml) <= 2000 ? Number(o.ml) : null,
      abv: Number(o.abv) >= 0 && Number(o.abv) <= 70 ? Number(o.abv) : null,
      shared: !!o.shared, who: ["me", "unsure", "other"].includes(o.who) ? o.who : "unsure",
      quote: String(o.quote ?? "").slice(0, 60),
    }));
  return { orders: out, usd };
}

// ── 議事録 ──
const MINUTES_TOOL = {
  name: "minutes",
  description: "飲み会の議事録",
  input_schema: {
    type: "object",
    properties: {
      title: { type: "string", description: "一覧で見分けられる短いタイトル（例：〇〇さん送別会、同期と新年会）。わからなければ「飲み会」＋話題" },
      genre: { type: "string", description: "ジャンル（例：飲み会・仕事関係／飲み会・友人／飲み会・家族）" },
      summary: { type: "string", description: "2〜4文の要約（どんな会で、何の話が中心だったか）" },
      topics: { type: "array", items: { type: "string" }, description: "主な話題（盛り上がった順、各1〜2文）" },
      decided: { type: "array", items: { type: "string" }, description: "決まったこと" },
      promises: { type: "array", items: { type: "string" }, description: "次の約束・また会う予定・誘われたこと（日時・場所・誰と、がわかれば添える）" },
      todo: { type: "array", items: { type: "string" }, description: "自分があとでやること（連絡する・送る・調べる・お礼など）" },
      people: { type: "array", items: { type: "string" }, description: "話に出た人と、その人について覚えておきたいこと（近況・好み・家族のことなど。本人が話した範囲だけ）" },
      memo: { type: "array", items: { type: "string" }, description: "印象に残った言葉・おすすめされたお店や本など" },
    },
    required: ["title", "genre", "summary", "topics", "promises", "todo"],
  },
};
// deno-lint-ignore no-explicit-any
async function minutes(body: any) {
  const transcript = String(body.transcript ?? "").slice(-80000);
  if (!transcript.trim()) throw new HttpError(400, "会話の文字起こしがありません");
  const model = await setting("minutes_model", "claude-sonnet-5-5");
  const system = [{ type: "text", text: `あなたは飲み会の議事録を作るのが上手な幹事です。
文字起こしは居酒屋の騒がしい場所で録ったもので、聞き間違いや周りの席の声が混ざり、話者の区別もありません。文脈から読み替え、関係のない周りの声は無視してください。
- 話していないことは書かない。推測で人の気持ちや事情を決めつけない
- 飲み会らしく、軽い話題も「主な話題」に入れてよい
- 人の悪口や、本人がいない場での内密そうな話は、要点を控えめに書く
- 項目が無いものは空の配列にする
- 出力はすべて日本語${body.me ? `\n利用者（自分）の呼ばれ方：${String(body.me).slice(0, 100)}` : ""}` }];
  const user = [
    body.when ? `日時：${String(body.when).slice(0, 60)}` : "",
    body.drinks ? `自分が飲んだもの（参考）：${String(body.drinks).slice(0, 500)}` : "",
    `【会話の文字起こし】\n${transcript}`,
  ].filter(Boolean).join("\n\n");
  const { input, usd } = await claude(model, system, user, MINUTES_TOOL, 4000);
  return { result: input, usd };
}

// ── Notion ──
async function notionReq(path: string, method: string, body?: unknown) {
  if (!NOTION_API_KEY) throw new HttpError(500, "NOTION_API_KEY が設定されていません");
  const r = await fetch(`https://api.notion.com/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${NOTION_API_KEY}`, "Notion-Version": "2025-09-03", "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const d = await r.json();
  if (!r.ok) {
    const msg = d.message ?? String(r.status);
    if (r.status === 404 || /Could not find/i.test(msg)) {
      throw new HttpError(502, "Notionの「Claude連携」が見えません。データベースの「…」→「接続」から、ほかのアプリで使っているインテグレーションを追加してください");
    }
    throw new HttpError(502, `Notion: ${msg}`);
  }
  return d;
}
const rt = (s: string) => [{ type: "text", text: { content: String(s).slice(0, 1900) } }];
const h2 = (s: string) => ({ object: "block", type: "heading_2", heading_2: { rich_text: rt(s) } });
const p = (s: string) => ({ object: "block", type: "paragraph", paragraph: { rich_text: rt(s) } });
const li = (s: string) => ({ object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: rt(s) } });
const todo = (s: string) => ({ object: "block", type: "to_do", to_do: { rich_text: rt(s), checked: false } });

// deno-lint-ignore no-explicit-any
async function toNotion(body: any) {
  const m = body.minutes ?? {};
  const title = String(m.title || "飲み会").slice(0, 200);
  const date = String(body.date || "").slice(0, 40);
  // deno-lint-ignore no-explicit-any
  const blocks: any[] = [];
  const arr = (a: unknown) => (Array.isArray(a) ? a : []).map(String).filter((x) => x.trim());
  if (m.summary) blocks.push(p(m.summary));
  const sec = (head: string, a: unknown, mk = li) => { const x = arr(a); if (x.length) blocks.push(h2(head), ...x.slice(0, 40).map(mk)); };
  sec("次の約束", m.promises);
  sec("あとでやること", m.todo, todo);
  sec("決まったこと", m.decided);
  sec("主な話題", m.topics);
  sec("人のこと", m.people);
  sec("メモ", m.memo);
  const dr = arr(body.drinkLines);
  if (dr.length) blocks.push(h2("飲んだもの"), ...dr.slice(0, 40).map(li));
  const props = {
    "名前": { title: rt(title) },
    "ジャンル": { rich_text: rt(String(m.genre || "飲み会").slice(0, 100)) },
    "要約": { rich_text: rt(String(m.summary || "").slice(0, 1900)) },
    ...(date ? { "日付": { date: { start: date } } } : {}),
  };
  const page = await notionReq("pages", "POST", {
    parent: { type: "data_source_id", data_source_id: NOTION_DS() },
    properties: props,
    children: blocks.slice(0, 100),
  });
  return { ok: true, url: page.url };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    await checkUser(req);
    await loadPrices();
    if ((req.headers.get("content-type") ?? "").includes("multipart/form-data")) {
      return json(await transcribe(await req.formData()));
    }
    // deno-lint-ignore no-explicit-any
    const body: any = await req.json().catch(() => ({}));
    if (body.action === "orders") return json(await orders(body));
    if (body.action === "minutes") return json(await minutes(body));
    if (body.action === "notion") return json(await toNotion(body));
    if (body.action === "ping") return json({ ok: true, rate: Number((await settings())["global.usd_jpy"]) || 150 });
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
