# SAGE Importブックマークレット：具体コードと組み込み方

## 先に結論

**はい。ただし、ブックマークレットはJSON化処理そのものではありません。** ブックマークレットの役割は、AJSM／OJSMの論文をユーザーが正当に閲覧中のChromeから、表示済みのHTMLをローカルのwebアプリへ一回送ることだけです。JSON化、SAGEの参考文献抽出、PubMedによるabstract補完、保存は、既存のNode/Expressサーバーが行います。

```text
閲覧中のSAGEページ
  └─ SAGE Import ブックマークレット
       └─ HTML + URL + title を localhost:5174 に送信
            └─ /api/import/ors
                 ├─ harvestArticle()     → article JSON
                 └─ harvestReferences()  → reference JSON
```

現在のコードでは、`/api/import/ors` がすでに `{ sourceUrl, html, title, limit }` を受け取り、articleとreferenceを別々に作成します。したがって、**最初の実用版はサーバー改修なし**でブックマークレットを登録するだけです。

## 1. すぐ使える最小版

以下を**一行のまま**Chromeブックマークの「URL」欄へ貼り、名前を `SAGE Import` にします。`web` を起動してから、AJSMまたはOJSMの本文ページでクリックしてください。

```javascript
javascript:(async()=>{const API="http://localhost:5174/api/import/ors";const doi=(()=>{const m=document.querySelector('meta[name="citation_doi"]')?.content||location.href.match(/10\.\d{4,9}\/[\w.()/:;-]+/i)?.[0]||"";return m.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i,"").trim()})();const title=document.querySelector('meta[name="citation_title"]')?.content||document.querySelector("h1")?.innerText||document.title;const html="<!doctype html>\n"+document.documentElement.outerHTML;const label="SAGE Import: 送信中…";const old=document.getElementById("__sage_import_status__");old?.remove();const box=document.createElement("div");box.id="__sage_import_status__";box.textContent=label;Object.assign(box.style,{position:"fixed",right:"20px",bottom:"20px",zIndex:"2147483647",padding:"12px 16px",background:"#17324d",color:"#fff",font:"14px system-ui",borderRadius:"8px",boxShadow:"0 2px 12px #0008"});document.body.appendChild(box);try{const res=await fetch(API,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({sourceUrl:location.href,html,title,limit:200})});const data=await res.json();if(!res.ok||!data.ok)throw new Error(data.error||data.articleError||data.referenceError||`HTTP ${res.status}`);box.textContent=`完了: article ${data.article?.chunkCount??0}段落 / references ${data.reference?.totalReferences??0}件`;box.style.background="#176b3a";setTimeout(()=>box.remove(),7000);console.log("SAGE Import result",{doi,...data});}catch(error){console.error("SAGE Import failed",error);box.textContent=`失敗: ${error instanceof Error?error.message:String(error)}`;box.style.background="#a52a2a";}})();
```

実行成功時は右下に `完了: article …段落 / references …件` と表示されます。対象のOJSM論文なら、referenceは **23件** が期待値です。Web UI（`http://localhost:5173`）に戻って **Refresh list** をクリックすると、新しいarticle JSONが選択肢に現れます。article JSONを選ぶと、既存UIが対応reference JSONを読み込みます。

この版は、現在の `server.ts` の既存エンドポイントだけを使います。サーバー側はすでにCORSと`OPTIONS`、`Access-Control-Allow-Private-Network: true`を設定しているため、`https://journals.sagepub.com`からローカルの`http://localhost:5174`へPOSTする設計に対応しています。

## 2. 読みやすい版

上の一行は登録用です。中身は次のコードです。仕様確認・改修はこの形で行い、最後に圧縮してブックマークURLへ貼ります。

```javascript
(async () => {
  const API = "http://localhost:5174/api/import/ors";

  function getDoi() {
    const metaDoi = document.querySelector('meta[name="citation_doi"]')?.content;
    const urlDoi = location.href.match(/10\.\d{4,9}\/[\w.()/:;-]+/i)?.[0];
    return (metaDoi || urlDoi || "")
      .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
      .trim()
      .toLowerCase();
  }

  function status(text, color = "#17324d") {
    let box = document.getElementById("__sage_import_status__");
    if (!box) {
      box = document.createElement("div");
      box.id = "__sage_import_status__";
      Object.assign(box.style, {
        position: "fixed",
        right: "20px",
        bottom: "20px",
        zIndex: "2147483647",
        padding: "12px 16px",
        color: "#fff",
        font: "14px system-ui",
        borderRadius: "8px",
        boxShadow: "0 2px 12px #0008",
      });
      document.body.appendChild(box);
    }
    box.textContent = text;
    box.style.background = color;
    return box;
  }

  const doi = getDoi();
  const title =
    document.querySelector('meta[name="citation_title"]')?.content ||
    document.querySelector("h1")?.innerText ||
    document.title;

  // このHTMLはログイン済み／CAPTCHA通過済みの閲覧ページから取得する。
  // Cookieやパスワードを送信する処理はない。
  const html = "<!doctype html>\n" + document.documentElement.outerHTML;
  const box = status("SAGE Import: 送信中…");

  try {
    const response = await fetch(API, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceUrl: location.href,
        html,
        title,
        limit: 200,
      }),
    });

    const result = await response.json();
    if (!response.ok || !result.ok) {
      throw new Error(
        result.error || result.articleError || result.referenceError || `HTTP ${response.status}`,
      );
    }

    status(
      `完了: ${result.article?.chunkCount ?? 0}段落 / ${result.reference?.totalReferences ?? 0}参考文献`,
      "#176b3a",
    );
    console.log("SAGE Import result", { doi, ...result });
    setTimeout(() => box.remove(), 7000);
  } catch (error) {
    console.error("SAGE Import failed", error);
    status(`失敗: ${error instanceof Error ? error.message : String(error)}`, "#a52a2a");
  }
})();
```

## 3. このコードが既存アプリへ渡すデータ

| フィールド | 値 | 既存の受け取り側 |
|---|---|---|
| `sourceUrl` | 閲覧中の論文URL | `harvestArticle()` と `harvestReferences()` の出典URL |
| `html` | 現在のページの完全DOM HTML | 本文・図表・SAGEの`bibr`参考文献抽出の入力 |
| `title` | `citation_title`、`h1`、`document.title`の順 | 保存するarticle/reference setの題名 |
| `limit` | `200` | reference抽出の安全上限 |

`referenceHarvester.ts` はSAGEページを検出すると、`div#bibrN-*`を一文献として優先的に読みます。したがって、この最小版だけでSAGEのreference JSON作成は試せます。一方、本文については現時点で汎用HTML抽出器が動くため、まずこのコードで対象OJSM論文を取り込み、section数と本文プレビューを確認します。

## 4. 実行前の準備

PowerShellで次を実行してローカルアプリを立ち上げます。

```powershell
cd C:\Users\a2189\uv-envs\llamaindex\web
npm run dev
```

ブラウザで `http://localhost:5173` を開きます。次に、Chromeのブックマークマネージャーで新しいブックマークを作り、URL欄に「すぐ使える最小版」の**一行コード全体**を貼ります。SAGE論文のページを開き、必要ならReferencesを展開してから、そのブックマークをクリックします。

## 5. よくある失敗と判断

| 表示・症状 | 原因 | 対処 |
|---|---|---|
| `Failed to fetch` | `npm run dev`が未起動、またはポート5174が使えない | `http://localhost:5174/api/status`を開き、JSONが返るか確認する |
| `CORS` または private network関連エラー | ブラウザがlocalhostへの接続を許可していない | Chromeでlocalhostを許可後に再試行し、`server.ts`のCORS設定を確認する |
| referenceが0件または少ない | ReferencesがDOMに未展開／遅延読込 | SAGEページでReferencesを開いて数秒待ってから再実行する |
| 本文が不完全 | SAGE側HTMLの構造差、本文が動的読込 | MHTMLを保存して再現データにし、SAGE HTML/JATS抽出器を追加する |
| 403／CAPTCHA | サーバー側URL fetchを使っている | URL fetchではなく、このブックマークレット経由でHTMLを送る |

## 6. XML対応は次の段階

この最小版は、**現在の既存APIで動くコード**です。JATS XMLも同時に使う`SAGE Import v2`は、ブックマークレットだけでは完結しません。`/api/import/sage`と`SageJatsHarvester`を追加し、XMLを受け取って`articleHarvester`より先に実行するサーバー改修が必要です。

そのv2では、ブックマークレットが同一オリジンの `https://journals.sagepub.com/doi/full-xml/<DOI>` を試行し、成功したときだけ`jatsXml`として送ります。しかし、XMLがCAPTCHA、購読条件、ライセンス、提供有無で取れなければHTMLだけで正常に完走させます。したがって、**最初に作るべきものは上記のHTML版ブックマークレット**です。

> ブックマークレットは、現在閲覧している正規のページ内容をローカルの自分のアプリへ送るだけです。パスワードやCookieを送信せず、CAPTCHAの回避も試みません。
