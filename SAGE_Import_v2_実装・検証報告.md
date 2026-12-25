# SAGE Import v2：実装・検証報告

**対象論文:** *Effect of Postless Hip Arthroscopy on Functional Outcomes, Perineal Complications, and Lumbosacral Complications*  
**DOI:** `10.1177/23259671261440203`  
**対象誌:** *Orthopaedic Journal of Sports Medicine*（OJSM）

## 1. 今回のSAGE Import結果の確認

確認できました。今回の初回取り込みでは、article JSON `Gao2026-2.json` とreference JSON `Gao2026-2.json` が生成されていました。reference JSONは**23件**で、23件すべてにPubMed由来のabstractが付与されており、対象DOIのCrossref reference-countとも一致しています。[1]

| 確認項目 | 初回JSONでの結果 | 評価 |
|---|---:|---|
| 題名 | 取得済み | 正常 |
| 著者 | 5名 | 正常 |
| DOI | `10.1177/23259671261440203` | 正常 |
| 本文セクション | 8件 | 正常だが表示改善が必要 |
| 参考文献 | 23件 | 正常。期待値と一致 |
| PubMed abstract補完 | 23 / 23件 | 正常 |
| raw HTML | 約3.2 MBを保存 | 再解析可能 |

抽出自体は主に成功していますが、表示・構造化の三点に原因がありました。abstractは一つの本文配列ではなく6個のsubsectionとして抽出されていたのに、UIが親sectionの空配列だけを表示していました。図は2件抽出されていたものの、画像URLが`/cms/...`という相対URLで保存され、`localhost:5173`のUIからはSAGE画像として解決できませんでした。表はHTMLからMarkdown tableとして取り出せていましたが、表題の後に表が続く形式では通常テキスト扱いとなり、UIの表レンダラーを通りませんでした。

> 初回インポートが「失敗」したのではなく、**JSON内には相当量のデータが入っている一方で、UI表示とHTML依存の構造化に改善余地があった**という診断です。

## 2. 実装したv2

v2はHTMLを必ず保存・送信する従来の安全な経路を残したまま、閲覧ブラウザが同一オリジンで取得できた場合に限り、SAGEの`/doi/full-xml/<DOI>`からJATS XMLを取得して優先解析します。SAGEの当該DOIにはtext-mining用途の全文XMLリンクが登録されています。[1]

| 変更箇所 | 実装内容 | 効果 |
|---|---|---|
| `src/server/sageJatsHarvester.ts` | JATSの`article-meta`、`abstract`、`body/sec`、`fig`、`table-wrap`、`ref-list`を構造解析 | 本文・構造化abstract・表・図説明・文献をHTML装飾から分離 |
| `articleHarvester.ts` | JATSが有効なら本文抽出を優先。HTML時は画像URLを絶対URL化 | 図をSAGEドメインから表示可能にする |
| `referenceHarvester.ts` | JATSの`ref-list`を優先し、取得不能時は既存のSAGE `bibr`抽出へ戻る | 参考文献の構造を安定化 |
| `server.ts` | `/api/import/ors`が`jatsXml`を受信・保存し、抽出元を返す | article/referenceそれぞれの解析元を確認可能にする |
| `App.tsx` | abstractのsubsectionを表示し、表題を含むMarkdown tableを表として描画 | abstractと表のUI表示を修正 |
| `sage-import-bookmarklet-source.js` | XMLを同一オリジンで試行し、JATSでなければHTMLのみ送信 | XML非提供・CAPTCHA時にも確実にHTML処理を継続 |

XML取得時のレスポンスは、`article.extractionSource: "sage-jats"`と`reference.extractionSource: "sage-jats"`で確認できます。XMLが取得できない記事では両方`"html"`となりますが、これはエラーではなく意図したHTMLフォールバックです。ブックマークレットはXMLを返さないHTMLやCAPTCHA画面をJATSとして送らないため、XML失敗によって元のHTML取り込みが止まることはありません。

## 3. 回帰検証

保存済みの実データ `Gao2026-2.source.html` を用いて、新しい`/api/import/ors`のHTMLフォールバック経路を再実行しました。`Gao2026-3.json`として新しいarticle/referenceセットが生成され、referenceは23件のままで、既存のPubMed abstract補完も維持されました。v2により生成したfigure URLは`https://journals.sagepub.com/cms/...`となり、localhost UIからSAGE画像を取得できる形に修正されています。

クライアントのproduction buildと、変更したサーバーTypeScriptファイルの型検証は成功しています。実際のJATS XMLを取得するブラウザ経路は、SAGE側のセッション・CAPTCHA・ライセンスに依存するため、次の一回のv2実行で`extractionSource`を確認します。

| 検証項目 | 結果 |
|---|---|
| Vite production build | 成功 |
| サーバーTypeScript型検証 | 成功 |
| 保存済みHTMLでのv2フォールバック | 成功 |
| reference数 | 23件（期待値と一致） |
| 画像URLの絶対化 | 成功 |
| JATS実データによるブラウザ実行 | 次のv2クリックで確認 |

## 4. 利用手順

1. 現在起動している`npm run dev`はそのままで構いません。再起動している場合は、PowerShellで以下を実行します。

```powershell
cd C:\Users\a2189\uv-envs\llamaindex\web
npm run dev
```

2. Chromeの既存の`SAGE Import`ブックマークを編集し、`web/public/sage-import-bookmarklet-v2.url.txt`の内容全体でURL欄を置き換えます。ファイルの先頭は`javascript:`です。

3. OJSMまたはAJSMの論文ページを開き、本文とReferencesが読み込まれた状態でブックマークをクリックします。右下に`JATS XML + HTML を送信中`と出ればXML取得に成功しています。`HTML を送信中`の場合も、HTMLフォールバックで正常処理を続行します。

4. 実行後はWeb UIを更新して新しいarticle JSONを選びます。abstractはBackground、Hypothesis、Study Design、Methods、Results、Conclusionなどのsubsectionとして表示されます。表は表題の後にHTML tableとして表示され、FiguresはSAGEドメインの画像を開けます。

5. browser consoleには`SAGE Import v2 result`が出ます。`xmlCaptured: true`かつ`extractionSource: "sage-jats"`であればJATS経路が機能しています。`xmlCaptured: false`でも、articleとreferenceが生成されていればHTML経路の成功です。

## 5. 残る確認事項

今回の対象OJSM論文では、SAGEの全文XMLがブラウザの同一セッションで取得できるかが最後の実地確認です。SAGEがCAPTCHAやライセンス条件でXML取得を返さない場合にもHTML版は実用上完走します。AJSMは購読形態やページ構造がさらに異なる可能性があるため、v2をOJSMで一度確認した後、AJSMの代表論文を少なくとも1件取り込んで同じ表示を確認するのが次の検証です。

なお、`fast-xml-parser`を依存関係へ追加しました。`npm install`済みで`package.json`と`package-lock.json`に反映されています。

## References

[1]: https://api.crossref.org/works/10.1177/23259671261440203 "Crossref record for DOI 10.1177/23259671261440203"
[2]: https://journals.sagepub.com/doi/full-xml/10.1177/23259671261440203 "SAGE full XML endpoint for the target article"


## 6. Gao2026-4を用いた追加診断とv2.1修正

Gao2026-4のraw HTMLとarticle JSONを再確認したところ、今回の実行は`extractionSource: "html"`であり、`.source.xml`は保存されていませんでした。すなわち、初回v2ではJATS XMLを取得できず、意図どおりHTMLフォールバックで処理されていました。reference JSONは23件で維持されています。

| 現象 | 実データで確認した原因 | v2.1修正 |
|---|---|---|
| Introductionにabstract／画面文言が混入 | 本文コンテナ探索が`<div class="modal__body">`を誤って最初の本文と判定していた | `section#bodymatter`または`property="articleBody"`等の意味論的な本文マーカーだけを許可 |
| 表がtable表示されない | 表Markdownの先頭がcaptionであり、段落全体を表として判定していなかった | paragraph全体にMarkdown tableのheader separatorがあれば、captionを含めて`MarkdownText`で描画 |
| 表の列幅・行の整合が不安定 | SAGEのcategory行に`colspan`があり、Markdownでは行ごとの列数が不揃いになる | 最大列数まで空セルを補い、HTML tableへ安定して描画 |
| XMLが送信されない | URL内のDOIの`/`を`%2F`へURLエンコードしており、SAGEのパスルーティングに合わない可能性があった | `10.xxxx/<suffix>`の2パス要素を保った`/doi/full-xml/<DOI>` URLへ修正 |

保存済みGao2026-4 HTMLにv2.1本文抽出を直接再適用した結果、Introductionの先頭段落は `Hip arthroscopy has become widely utilized...` となり、abstract混入は解消しました。Methodsに1件、Resultsに2件、合計3件のMarkdown tableも検出しています。クライアントproduction buildとサーバーTypeScriptの型検証も再度成功しました。

v2.1を使うには、`web/public/sage-import-bookmarklet-v2.url.txt`で既存のChromeブックマークのURLを再度置き換え、`npm run dev`を再起動してから同じ論文を処理してください。完了通知に`(sage-jats)`が出る、または`raw_html`に`Gao2026-N.source.xml`が作成されれば、JATS XML経路も確認できます。`(html)`となってもHTMLフォールバックで本文・図・表・参考文献は処理されます。
