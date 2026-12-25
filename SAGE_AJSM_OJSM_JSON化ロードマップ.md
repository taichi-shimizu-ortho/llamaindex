# SAGE（AJSM／OJSM）論文をワンクリックでJSON化するロードマップ

**作成者:** Manus AI  
**対象プロジェクト:** `C:\Users\a2189\uv-envs\llamaindex\web`  
**対象論文:** *Effect of Postless Hip Arthroscopy on Functional Outcomes, Perineal Complications, and Lumbosacral Complications*  
**DOI:** `10.1177/23259671261440203`  
**対象誌:** *Orthopaedic Journal of Sports Medicine*（OJSM）

## 結論

この論文のJSON化は、**論文閲覧中のブラウザDOMをローカルAPIへ送る経路を主経路**とし、同時に取得できる場合だけSAGEの**全文JATS XMLを高精度な補助入力**として使う二層構成にするのが最も堅実です。現在のアプリには、主論文と参考文献を同時に処理する `POST /api/import/ors`、SAGE/Atyponの参考文献ブロックを抽出する実装、MHTMLをAPI入力に変換する既存スクリプトがすでにあります。したがって全面的な作り直しではなく、**SAGE本文用パーサ、取得状態の記録、検証ゲート、ブラウザ起点の導線**を補うことで、AJSMとOJSMを体系化できます。

対象DOIのCrossrefレコードには、SAGEの本文PDFと `full-xml` をテキストマイニング用途のリンクとして登録しており、参考文献数は **23件** です。[1] このため、実装後の最初の受入基準は「主論文の必須本文セクションを取得でき、reference JSONが23件で確定すること」と置けます。ブラウザ経由では通常HTML・全文XMLの双方から、本文、表、図説明を含むコンテンツが取得可能であることを確認しました。一方、サーバー側の直接アクセスではCAPTCHA／403が発生し得るため、URLだけのサーバーフェッチを主経路にしてはいけません。[2] [3]

> **推奨原則:** 認証・CAPTCHAを回避しようとするのではなく、ユーザーが正当に閲覧しているページのDOMをローカル処理へ渡す。XMLは同一オリジン・同一セッションで取得できた場合だけ利用し、失敗してもHTML経路で完走させる。

## 1. 現状の資産と不足箇所

| 領域 | 既にあるもの | 評価 | 今回補うべきもの |
|---|---|---|---|
| 統合入口 | `POST /api/import/ors` が `harvestArticle` と `harvestReferences` を独立に実行する | **利用可能**。article／referenceを別JSONとして保存できる | SAGE入力の種別、取得元、検証結果を返す |
| 本文抽出 | `articleHarvester.ts` が汎用HTMLを見出し・段落・表・図に分解する | **部分的に利用可能**。SAGE固有のHTMLクラス変更に弱い | JATS XML優先のSAGE本文抽出器とHTMLフォールバック |
| 参考文献抽出 | `referenceHarvester.ts` がSAGE/Atyponの `div#bibrN-*` を優先抽出し、PMID／DOIを補完する | **強い**。SAGE用分岐が既にある | JATSの `ref-list` も読み、HTML件数との照合を追加 |
| 参考文献の読解 | PubMed E-utilitiesでPMID、abstract、MeSH等を補完し、reference JSONをRAG対象にする | **利用可能** | 未解決参照の理由と補完率を検証結果に含める |
| ブラウザ起点の導線 | READMEには `ORS Import` ブックマークレット運用が記載され、MHTML用の `import_mhtml.js` もある | **運用意図は明確** | 現在のReact画面には実際のインポートUIが見当たらず、READMEとの整合が必要 |
| 再現性 | reference側は入力HTMLを `raw_html` に保存する | **一部あり** | articleとreferenceを同じ import ID で束ね、HTML／XML／検証結果を一組として保存 |

実装の中心は `articleHarvester.ts` です。現状は正規表現でHTMLの `h2`～`h4` と段落を推定しており、一般的なページでは機能します。しかしSAGEではサイトの装飾・推奨論文・閲覧UIが混ざりやすく、DOM構造だけに依存すると本文境界が不安定になります。これに対して、全文XMLが得られた場合はJATSの `article-meta`、`abstract`、`body`、`sec`、`ref-list` を意味論的に読むため、本文・表・図・参考文献の境界を明確にできます。

## 2. このOJSM論文の到達目標

対象論文は2026年6月公開のOJSM原著論文で、著者5名、SAGE Publications、DOI `10.1177/23259671261440203`、reference-count 23として登録されています。[1] 実装の試験データとして十分に適しており、通常の本文だけでなく、構造化abstract、Methods、Results、Discussion、表、図説明、補足表、23件の参考文献を含みます。[2] [3]

| 成果物 | 1件目の受入条件 | 保存先（現在の設定） |
|---|---|---|
| `article JSON` | DOI、題名、5著者、誌名、公開年、abstract、本文セクション、表、図説明を保持する | `~/Dropbox/obsidian/50_coding/llamaindex/article_sets/` |
| `reference JSON` | **23件**の順序を保持し、DOI／PMIDを抽出し、PubMed補完の成否を記録する | `~/Dropbox/obsidian/50_coding/llamaindex/reference_sets/` |
| 取り込み証跡 | 元URL、HTMLまたはMHTML、取得できたXML、SHA-256、抽出器名、検証結果を保存する | `~/Dropbox/obsidian/50_coding/llamaindex/raw_html/` |
| import manifest | article IDとreference IDを同一の安定した `importId` で関連付ける | `~/Dropbox/obsidian/50_coding/llamaindex/import_sets/`（新設） |

`article JSON` と `reference JSON` は統合しません。主論文は段落・表・図説明を検索するためのデータセット、参考文献は書誌情報とPubMed abstractを検索するためのデータセットであり、検索単位と更新頻度が異なるためです。ただし同じ `importId`、`sourceUrl`、正規化DOI、`sourceSha256` を持たせ、UIでは常に対として選択できるようにします。

## 3. 推奨する取得優先順位

次の取得優先順位なら、AJSM／OJSMで公開形態が異なる場合にも一つの操作で完走できます。ブラウザのログインCookieは送信せず、送るのはその閲覧セッションで取得済みのHTML／XML本文だけです。

| 優先度 | 入力 | 取得方法 | 利用場面 | 失敗時 |
|---|---|---|---|---|
| 1 | **JATS XML** | ブックマークレットが同一オリジンで `https://journals.sagepub.com/doi/full-xml/<DOI>` を取得 | OJSMのように全文XMLが提供される論文 | HTML抽出へ移る |
| 2 | **表示中HTML** | `document.documentElement.outerHTML` をローカルAPIへPOST | AJSMの購読記事、CAPTCHA、XMLなし、HTMLのみの論文 | MHTMLへ移る |
| 3 | **MHTML内HTML** | ブラウザ保存済みMHTMLを `mailparser` でHTMLへ復元 | オフライン再処理、パーサ修正後の回帰テスト | 明確な入力エラーにする |
| 4 | URL直接取得 | ローカルAPIがURLをfetch | 公開ページでのみ使う補助経路 | ユーザーにHTML/MHTML経路を案内する |

SAGEの`full-xml`は対象DOIのCrossrefメタデータに `application/xml`、`intended-application: text-mining` として掲載されています。[1] ただし、実際の取得可否は論文のライセンス・購読状況・セッションに依存します。したがって、XMLの存在を前提に固定せず、**取得できた場合にだけ精度を上げるオプション入力**として扱います。利用時には各論文のライセンスとSAGEのテキスト／データマイニング条件に従います。[4]

## 4. ワンクリック処理の具体的な流れ

ユーザーはAJSMまたはOJSMの論文ページをChromeで開き、本文と参考文献が表示された状態で **SAGE Import** を一度クリックします。参考文献が折りたたまれているページでは、ブックマークレット側でReferences領域を展開してからスナップショットを取るか、展開済みDOMを取得するようにします。処理完了後はWeb UIが自動更新され、同じ`importId`のarticle／referenceセットが選択済みになります。

```text
閲覧中のAJSM/OJSMページ
  └─ SAGE Import（1クリック）
       ├─ 表示HTMLを取得
       ├─ DOIをmetaタグまたはURLから正規化
       ├─ 同一オリジンでfull-xml取得を試行（任意）
       └─ POST /api/import/sage
            ├─ source正規化・証跡保存
            ├─ SAGE JATS本文抽出（XMLが有効なら優先）
            ├─ SAGE HTML本文抽出（XML失敗時）
            ├─ JATS ref-list またはHTML bibr抽出
            ├─ PubMed／Crossref補完
            ├─ article JSON と reference JSON を別保存
            └─ schema・件数・重複・必須項目を検証
                 └─ UIへ importId、件数、警告を返す
```

既存の `POST /api/import/ors` は後方互換のため残し、新規の `POST /api/import/sage` を設けるのが安全です。共通処理を `importArticleAndReferences()` に切り出せば、将来他社出版社にも同じ証跡・検証仕様を適用できます。既存APIを変更する場合でも、追加フィールドをoptionalにして既存のMHTMLインポートを壊さないことが重要です。

## 5. 実装設計

### 5.1 入力契約

ブックマークレットとMHTMLインポータは、以下のような同じ入力契約へ揃えます。`renderedHtml`は必須、`jatsXml`は取得成功時のみ付与する設計です。

```json
{
  "sourceUrl": "https://journals.sagepub.com/doi/10.1177/23259671261440203",
  "title": "Effect of Postless Hip Arthroscopy on Functional Outcomes, Perineal Complications, and Lumbosacral Complications",
  "renderedHtml": "<!doctype html>...",
  "jatsXml": "<?xml version=\"1.0\" ...>",
  "sourceKind": "browser-dom",
  "capturedAt": "2026-09-02T00:00:00.000Z"
}
```

`html`という曖昧な名称は互換入力として受け付けつつ、内部では`renderedHtml`に正規化します。本文の選択元は `articleExtractionSource: "sage-jats" | "sage-html" | "generic-html"` としてJSONに残し、後から「どの論文でXMLが使えなかったか」を監査可能にします。

### 5.2 SAGE JATS本文抽出器

`src/server/sageJatsHarvester.ts` を新設し、HTML正規表現ではなくXML DOMパーサで次を抽出します。XML中のインライン要素はテキストへ正規化しつつ、`xref`の文献番号、`sup`／`sub`、italic、表、図説明を失わないようにします。

| JATS領域 | 取得する値 | article JSONでの配置 |
|---|---|---|
| `front/article-meta` | DOI、題名、著者、ジャーナル、巻号、公開日、ライセンス | メタデータ |
| `abstract` と配下の`sec` | Background、Hypothesis、Methods、Results、Conclusionなど | `sections[type="abstract"]` とsubsections |
| `body/sec` | 見出し階層、段落、リスト | `sections` と `subsections` |
| `table-wrap` | 表題、脚注、行列 | Markdown tableまたはtable構造 |
| `fig` | 図番号、caption、graphic URL | `sections[type="figure"]` |
| `back/ack`、`funding-group`等 | 謝辞・利益相反・資金情報 | 保存はするがRAG検索対象から除外 |
| `ref-list/ref` | 文献番号、mixed citation、DOI、PMID | reference JSONの原データ |

本文セクションは`Introduction`、`Methods`、`Results`、`Discussion`、`Conclusion`を優先分類しますが、表示名は原文のまま保持します。対象論文のようにabstractがBackground、Hypothesis、Study Design、Methods、Results、Conclusionに構造化されている場合、abstractの中身まで一つの文字列に潰さずサブセクションとして保存します。[1]

### 5.3 SAGE HTMLフォールバック

全文XMLが得られないAJSM記事では、既存の `articleHarvester.ts` をSAGE専用ルートで改善します。抽出対象をSAGEの本文コンテナへ限定し、ヘッダー、ナビゲーション、Article Metrics、Cited By、Recommended Articles、cookie文言を本文候補から先に除外します。DOM上の`h2`～`h4`、段落、`figure`、`table`を読み、既存のsection分類・表Markdown化・図説明抽出を再利用します。

ここで重要なのは、SAGE用HTML抽出器をJATS抽出器と同じ出力型にすることです。出力型が同じなら、RAG、UI、保存形式は既存のまま利用でき、取得元の違いは`parser`メタデータだけになります。

### 5.4 参考文献の扱い

SAGE HTMLの参考文献については、現在の `extractBibrReferences()` が `div id="bibrN-*" class="citations"` を1文献ずつ読み、PubMed URL、Google Scholarパラメータ、DOI URLからPMID／DOIを取り出す設計です。これはそのまま活かします。JATS XMLがあれば、最初に`ref-list/ref`を読み、各`pub-id[pub-id-type="doi"]`と`pub-id[pub-id-type="pmid"]`を優先して使います。JATS reference数が0または不自然な場合だけ、HTMLの`bibr`抽出に切り替えます。

reference JSONは現状どおり、書誌テキスト、DOI、PMID、解決URL、PubMed取得成否、および取得できたabstract、著者、誌名、年、publication type、MeSHを保持します。NCBI E-utilitiesはPubMedデータのプログラム取得を提供しており、既存の補完処理を継続利用できます。[5]

### 5.5 永続化と結び付け

現在、articleとreferenceは別ディレクトリへ保存されるため、別々に生成するとIDの対応が偶然に依存します。これを解消するため、API入口でUUIDまたは`normalizedDoi + capturedAt`から`importId`を一度だけ生成し、全成果物に同じ値を入れます。元HTML／XMLは上書きしないファイル名で保存し、manifestがarticle ID、reference ID、hash、parser version、検証結果を指します。

```json
{
  "importId": "sage-10.1177-23259671261440203-20260902T...",
  "doi": "10.1177/23259671261440203",
  "articleId": "...",
  "referenceSetId": "...",
  "inputs": {
    "renderedHtmlSha256": "...",
    "jatsXmlSha256": "..."
  },
  "parsers": {
    "article": "sage-jats@1.0.0",
    "references": "sage-jats-ref-list@1.0.0"
  },
  "validation": {
    "status": "passed",
    "referenceCount": 23,
    "warnings": []
  }
}
```

## 6. 対象論文で行う段階的な実装・検証手順

最初からAJSM／OJSM全件への適用を目指さず、対象OJSM論文を**ゴールデンファイル**として固定します。初回の正解データを承認後に保存し、パーサ変更のたびに同一結果が出るかを確認します。

| 段階 | 作業 | この論文で確認する項目 | 完了条件 |
|---|---|---|---|
| A. 入力固定 | 閲覧中ページからHTMLを取得し、可能ならfull XMLも保存 | URL、DOI、HTMLサイズ、XML有無、SHA-256 | 再実行できる入力ファイルがある |
| B. 参考文献先行 | 既存SAGE reference extractorをHTMLに実行し、JATS参照とも比較 | 23件、1〜23の連番、重複なし、自己引用混入なし | `referenceCount = 23` |
| C. 本文抽出 | JATS抽出器を実装し、HTMLフォールバックとの差を出す | 題名、著者5名、abstract、Methods、Results、Discussion、Conclusion、表、図説明 | 必須情報が欠落しない |
| D. JSON契約 | importId・parser・入力hash・validationを追加 | article／referenceが一対一で紐付く | UIが自動で組を選べる |
| E. 回帰テスト | HTML、XML、MHTMLの3入力で比較 | XMLあり／なしで本文の主要段落・参照件数が安定 | 自動テストが成功する |
| F. 横展開 | OJSM 5件、AJSM 5件を追加 | open access、購読、図表多め、文献多めを含む | 成功率と警告率を可視化する |

検証は「HTTPが200であるか」ではなく、**内容が論文として正しいか**で判断します。最低限のゲートは、正規化DOI一致、題名非空、著者1名以上、本文セクション3個以上、abstract非空、reference数の事前期待値との一致、文献番号の単調増加、DOI／PMID重複の除外です。対象論文ではCrossrefのreference-countが23であるため、これを明確な検証値にできます。[1]

## 7. ブックマークレットとUIの最小変更

現在のREADMEには`ORS Import`ブックマークレットをWeb UIへドラッグする流れが書かれていますが、確認した`App.tsx`にはデータセット選択・検索UIはある一方、インポート用の操作部が実装されていません。この不整合を先に解消する必要があります。

UIは論文ページURLを手入力させるより、次の二つを提供するだけでよいです。第一に、ブックマークバーへ登録する **SAGE Import** リンクを表示します。第二に、MHTMLを選択してローカルへ送る「MHTML再処理」ボタンを提供します。インポート後は応答に含まれる`articleId`と`referenceSetId`をそのまま選択状態へ設定し、成功件数、abstract補完率、警告を表示します。

ブックマークレットは、現在のページのURL、`document.title`、`document.documentElement.outerHTML`を取得し、DOIをURLまたは`meta[name="citation_doi"]`から正規化します。続いて同一オリジンの`/doi/full-xml/<DOI>`を短時間で試し、成功した本文だけ`jatsXml`に載せます。最後にローカルの`/api/import/sage`へPOSTします。XML取得に失敗しても例外として止めず、HTMLだけでAPIを呼ぶことがワンクリック化の鍵です。

## 8. MHTMLはどこに位置付けるか

MHTMLは本番の主経路ではなく、**失敗再現とパーサ開発の標準入力**に位置付けます。既存の`import_mhtml.js`はMHTMLからHTMLを取り出し、`/api/import/ors`へ`sourceUrl`、`html`、`title`を渡すため、SAGE用にも同じ契約を使えます。改修後は`--source-url`、`--journal sage`、`--xml <path>`を引数で受けられる小さなCLIへ置き換え、ゴールデンHTML／XML／MHTMLを同じテストデータとして扱うとよいです。

MHTMLを保存しておけば、SAGE側のDOM変更後に過去の不具合を確実に再現できます。CAPTCHAが出たときやサーバーfetchが403になったときも、ユーザーには「閲覧中ページでSAGE Importをクリック」または「MHTMLを保存して再処理」という正しい代替手段を示せます。

## 9. 推奨する実装順序と完了定義

最初の実装単位は、本文抽出器を作ることではなく、**対象論文のHTML／XMLを固定してreference JSONが23件になることを自動化すること**です。参考文献側には既にSAGE専用ロジックがあり、短期間で客観的な成功基準を作れます。その後、JATS本文抽出、HTMLフォールバック、manifest、UIの順に進めます。

| 優先度 | 実装単位 | 変更候補 | 完了定義 |
|---|---|---|---|
| P0 | ゴールデン入力と回帰テスト | `web/testdata/sage/`、テストスクリプト | OJSM対象論文でreference 23件を保証 |
| P1 | SAGE JATS抽出器 | `src/server/sageJatsHarvester.ts` | 本文の必須セクションと表・図説明を取得 |
| P2 | SAGE統合API | `server.ts`、共通import service | HTMLだけでも、XML併用でも別JSONを作成 |
| P3 | 証跡・検証 | manifest、raw input、validation | 失敗理由と再現入力が残る |
| P4 | UI・ブックマークレット | `App.tsx`、bookmarklet生成部 | 一回のクリックで作成後のデータセットが選ばれる |
| P5 | AJSM/OJSMテスト群 | 回帰ケース10件以上 | 出版形態別の失敗を分類し、警告付きで処理できる |

「AJSM／OJSMをワンクリックで処理できる」とする完了定義は、10件程度の代表記事で記事JSONとreference JSONが同時に作られ、本文・参考文献の検証ゲートを通過し、XMLがない／HTMLだけのケースでも停止せず、失敗時には再処理に必要なMHTML／入力HTMLと理由が残ることです。単にJSONファイルが作られることではなく、**内容検証済みのJSONが二つ対で作られること**を成功と定義します。

## 10. この論文を今すぐ処理する場合の実務手順

対象論文を開いたChromeで、Referencesまで一度表示した後にSAGE Importを実行します。初回はHTMLのみを保存してreference抽出を走らせ、23件であることを先に確認します。次に同じ操作で取得できたfull XMLがあれば、JATS抽出器へ渡してarticle JSONを作成します。XMLが取れない場合には、そのHTMLからSAGE HTMLフォールバックを実行します。両方の結果に同じDOIと`importId`が入り、UI上で自動選択されれば、論文の統合読解に直ちに利用できます。

サーバー側がCAPTCHAや403を受けた場合は、URL fetchを再試行し続けません。ユーザー閲覧ブラウザのDOMまたはMHTMLを入力にする設計へ必ず戻します。これがアクセス制限に依存せず、AJSMとOJSMをともに安定して扱うための運用上の要点です。

## References

[1]: https://api.crossref.org/works/10.1177/23259671261440203 "Crossref API: DOI 10.1177/23259671261440203"
[2]: https://journals.sagepub.com/doi/10.1177/23259671261440203 "SAGE Journals: target OJSM article"
[3]: https://journals.sagepub.com/doi/full-xml/10.1177/23259671261440203 "SAGE Journals: full XML endpoint for target article"
[4]: https://journals.sagepub.com/page/policies/text-and-data-mining-license "SAGE Journals: Text and Data Mining License"
[5]: https://www.ncbi.nlm.nih.gov/books/NBK25501/ "NCBI: Entrez Programming Utilities Help"
