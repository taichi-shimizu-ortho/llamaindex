# Corpus RAG

論文ページのHTMLを主論文JSON（＋参考文献JSON）として取り込み、フォルダ／Zoteroコレクションで整理した
**複数の論文（10〜30本を想定）をまとめて段落単位で検索し、ブラウザの LLM に貼り付ける根拠付きプロンプトを作る**ローカルWebアプリ。

単一論文の Q&A はここではやらない。1本なら今の LLM に全文を渡すほうが確実なので、50_article-json 側の全文検索に任せている。
RAG を使うのは、本数が多く全文をそのまま渡せないときだけ、という切り分け。

旧 rxfp1（Python の全論文RAG）の「段落を1検索単位にし、論文メタデータを保持したままベクトル化する」考え方を引き継いでいる。
旧 Python パイプラインは `archive/rxfp1/` にある。

## 想定ワークフロー

**取り込みの入口は article-ingest**（2026-12-21〜）。`../article-ingest` で
`npm run ingest -- <file.xml|file.mhtml> ... -c "<コレクション>"` を実行すると、正本 JSON・図・種別・Zotero への登録・フォルダまでそろい、
このアプリの Documents と RAG にそのまま出る。下の CLI とブックマークレットは、article-ingest が扱えない出版社のために残している。

### 論文の識別と表示名

- 識別は**正本 id（DOI 由来、例 `10-3390-ijms25052851`）**で行う。新しい論文に引用キー（AuthorYear）は付けない。
- 一覧・Preview・RAG の引用ラベルに出る `Xiao2021` は、正本の著者と年から毎回作る表示名（`authorYear`）。保存も、鍵としての利用もしない。
  RAG で同じ名前が並ぶときは、これまでどおりラベル側で区別を付ける。
- 引用キーを `aliases` に持つ既存の論文は、これまでどおりその名前が id になる。埋め込みキャッシュ・`reference_sets/`・選択・保存したノートが
  その名前で残っているので、別名は消さない。
- PDF は要らない（取り込みにも Zotero にも使わない）。

### ブックマークレットでの取り込み

1. 制限付き論文をログイン済みブラウザで開く。
2. Web UIの `ORS Import` ブックマークレットをChromeのブックマークバーに登録する。
3. 論文ページを開いた状態でブックマークレットを実行し、主論文JSONとReference JSONを作る。
4. `Documents` 画面の `Zotero` パネルでコレクション構成をフォルダとして同期する（手動フォルダでもよい）。
5. フォルダを開いて `Ask this folder (N) →` を押すと、そのフォルダ（既定でサブフォルダも含む）の論文全体を対象に `RAG` 画面で質問できる。
   1本ずつ足し引きしたいときは文献カードのチェックで手動選択に切り替える（`Ask N selected →`）。

サーバ側のURL取得も使えますが、ログインCookieは共有されないため、制限付き記事ではHTMLファイル/貼り付けが主経路です。
ブックマークレットはログイン済みChromeの現在DOMを `http://localhost:5174/api/import/ors` に送るため、制限付き記事ではこちらが推奨経路です。

## CLI取り込み（MHTML）

1. 出版社サイトで論文の全文ページを開き、Chrome の「ページを保存」→「ウェブページ、1 つのファイル」で `.mhtml` を Downloads に保存する
   （Dropbox のダウンロード同期を使っている Mac では `~/Library/CloudStorage/Dropbox/Mac (2)/Downloads`。`INGEST_DOWNLOADS_DIR` で変更可）。
2. Zotero 7 を起動しておく（下の「Zotero連携」の準備と同じ）。
3. 取り込む:

```bash
npm run ingest -- -c general --doi 10.1177/03635465261479923
```

| オプション | 意味 |
|---|---|
| `-c <コレクション>` | 登録先の Zotero コレクション名（必須）。同名が複数あるときは `親/子` で指定 |
| `--doi <DOI>` | 省略するとページ内の DOI を使う。指定するとページ内の DOI と照合し、食い違えば止める |
| ファイル指定 | 省略すると Downloads の最新の `.mhtml` 1本。`--all` で Downloads の `.mhtml` を全部 |
| `--dry-run` | 何も書かずに DOI・移動先・Zotero への登録内容だけ表示 |
| `--no-zotero` | Zotero に触れず、移動と JSON 化だけ |

1本ごとに次を行う:

1. MHTML から本体の HTML と元URL・DOI を読む。
2. MHTML を `<Obsidian>/50_coding/llamaindex/mhtml/<DOI>.mhtml` へ**移動**して原本として保持する（主論文JSONの `sourceMhtml` にパスを残す）。
3. Zotero に DOI で登録し、指定コレクションに入れる（doi.org の書誌 → `article-ingest/zoteroAdd`）。
   **同じ DOI が既に Zotero にあれば登録しない**。そのアイテムが指定コレクションに入っていなければ警告だけ出す（既存アイテムのコレクションは Zotero で手で変える）。
4. 主論文JSON・参考文献JSONを作り（Import 画面と同じパーサ）、PubMed で Original / Review に分類する。

最後に Zotero のコレクション構成をフォルダへ同期する（`Sync collections` → `Apply` と同じ）ので、Web UI ではそのままコレクションのフォルダに入っている。
Zotero に書き込むのは CLI（`ingest` と `ingest:offline`）だけで、Web UI の Zotero 同期は読み取り専用のまま。

### 出版社別オフライン変換（`ingest:offline`）

Wiley・SAGE・ScienceDirect などは、出版社ごとの規則で HTML を読むオフライン変換のほうが表・図・節の構造が正確。
ファイル名（`Habib2018.mhtml` なら `Habib2018`）か `--id` の値は、図と MHTML の保管名に使う（`article_sets/` に書く論文では論文IDにもなる）。出版社は保存元URLで自動判定し、DOI・タイトル・著者はページから読む。

```bash
npm run ingest:offline -- -c "postless traction" --dry-run ~/Downloads/Habib2018.mhtml
npm run ingest:offline -- -c "postless traction" ~/Downloads/Habib2018.mhtml
```

| オプション | 意味 |
|---|---|
| `-c <コレクション>` | 登録先の Zotero コレクション名（`--no-zotero` のときは不要） |
| ファイル／フォルダ | `.mhtml` を1本ずつ、またはフォルダ内の `.mhtml` をすべて |
| `--id <ID>` | ファイル1本を指定し、Chromeの保存名のまま取り込む。 |
| `--copy` | ダウンロード原本を保持し、出版社別フォルダへコピーする。 |
| `--dry-run` | 変換だけ行い、段落・図・表・参考文献の数、警告、書き込み先を表示する（何も書かない） |
| `--replace` | 取り込み済み（同じ DOI）の論文を上書きする（前の JSON は `backups/` に退避） |
| `--figure-dir <dir>` | 手で保存した図の置き場所（既定は Downloads） |
| `--no-zotero` | Zotero に触れない（フォルダは未分類のまま） |

- 対応ホスト: `onlinelibrary.wiley.com`（Arthroscopy 系などサブドメインも）、`journals.sagepub.com`、`sciencedirect.com`、`mdpi.com`、`frontiersin.org`、`academic.oup.com`、`iopscience.iop.org`、`boneandjoint.org.uk`、`dovepress.com`、`pmc.ncbi.nlm.nih.gov`（PMCの公開本文ページ）。
- **これらの出版社は article-ingest 経由で取り込む（2026-11-28〜）。** `../article-ingest/src/tools/importMhtml.py`（標準ライブラリだけの Python）が MHTML を JATS にし、`npm run build` で正本 `<DATA_HOME>/articles/<DOI由来id>.json` を作る。引用キーは付けず（2026-12-21〜）、一覧・Preview・RAG は正本 id で読む。`article_sets/` には書かない（同じ DOI の旧 JSON があっても消さず、読まない）。
- それ以外の出版社と `--legacy` を付けたときは、今までどおり `scripts/convert-local-mhtml.py`（`.venv` の Python。依存は `scripts/offline-mhtml-requirements.txt`）で `article_sets/` に書く。
- MHTML が `mhtml/` の外にあれば `mhtml/<出版社>/<ID>.mhtml` へ保存する。既定は移動で、`--copy` を付けるとコピーする。`mhtml/` 配下であれば元の位置を使う。article-ingest も `<DATA_HOME>/raw/<id>.mhtml` に写しを持つ。
- Wiley の MHTML には図の画像が入っていないことが多い。警告に出る URL をブラウザで開き、`<ID>_fig<N>.jpg` の名前で Downloads に保存して `--replace` で取り込み直す。既存の `raw_html/<ID>_figures/Figure_<N>.*` も再利用する。

### 既存論文の正本への移行（`migrate:canonical`）

`article_sets/` の論文を article-ingest の正本へ移す。まず `--dry-run` で、論文ごとの経路（計画）だけを確かめる。

```bash
npm run migrate:canonical -- --dry-run
npm run migrate:canonical -- --dry-run --only Habib2018,Li2026
ARTICLE_JSON_DATA_HOME=/tmp/box npm run migrate:canonical   # 共有の箱のコピーで試す
npm run migrate:canonical
```

| 経路 | 対象 | 移し方 |
|---|---|---|
| `alias` | 正本に同じ DOI の論文がある | 作り直さず、別名だけを付ける |
| `mhtml` | MHTML があり、上の対応ホストのもの | `importMhtml.py` で作り直す（失敗したら `json` に切り替える） |
| `jats` | `sage-jats` / `pmc-jats` で `raw_html/<ID>.source.xml` がある | `<DATA_HOME>/raw/` に置いて build |
| `json` | それ以外（`rxfp1-legacy-json`・`html`・記録なし・未対応の出版社） | article-ingest の `import-json`（最小限の JATS。図・表も移す） |
| `keep` | PDF・Word・DOI なし | 移さない（`article_sets/` のまま読む）。2026-12-01 に原稿 1 本を除いて正本へ移した（下の PDF 取り込みと同じ経路） |

- 実行すると、先に `article_sets/` と `reference_sets/` を `backups/canonical-migration-<時刻>/` に丸ごとコピーする（`ARTICLE_JSON_DATA_HOME` を指定したリハーサルではコピーしない）。どちらも書き換えない。
- どの経路でも、論文IDを `aliases` の先頭に入れ（`legacyRxfp1Ids` も別名にする）、PubMed の分類を `classification` に移し、旧データにだけある図の画像を `<DATA_HOME>/figures/` にコピーする。
- 別名が別の論文と衝突したら、そこで止める。
- 終わると、射影と旧 JSON を比べた表を `<日付>_canonical移行レポート.md` に書く（`ARTICLE_JSON_DATA_HOME` を指定したときは「（リハーサル）」付き）。

### ArthroscopyとOJSMの保存ページ

出版社サイトで全文と参考文献が表示された状態をChromeでMHTMLに保存する。
ArthroscopyはWileyの本文領域から節・小節・表を抽出し、OJSMはSAGEの本文と参考文献の領域を使う。
次のコマンドで出版社の自動判定、DOI、本文・図表・参考文献の件数を確認し、`--dry-run` を外して登録する。
引数のIDは論文ごとに変更する。

```bash
npm run ingest:offline -- --no-zotero --copy --dry-run --id Canham2016 "<WileyのMHTML>"
npm run ingest:offline -- --no-zotero --copy --dry-run --id Sogbein2019 "<SAGEのMHTML>"
```

文献をRXFP1のレビューで使う場合はDocumentsで **RXFP1** フォルダへ割り当てる。
図の画像が保存ファイルに含まれない場合は、取り込み警告と照合しながら
`<ID>_fig<N>.jpg` として保存し、同じコマンドに `--replace` を付ける。
Dove Medical Pressの画像として掲載された表は出典画像とキャプションを保持する。

Bryant 1975のスキャンは、ページ範囲を確認済みのプロファイルで処理する。

```bash
npm run ingest:pdf -- --profile scripts/pdf-profiles/bryant1975.json --folder RXFP1 "<BryantのPDF>"
```

PDF 取り込みも正本 `<DATA_HOME>/articles/` に書く（2026-12-01〜）。`convert-local-pdf.py` の出力から、base64 で埋め込まれた図の画像を `<ID>_fig<N>.png` に取り出し、article-ingest の `import-json`（最小限の JATS）→ build で正本を作る。図の画像は `<DATA_HOME>/figures/<正本id>/` に置き、プロファイルの分類（`articleTypeSource: "manual"`）を `classification` に入れる（引用キーは付けない）。DOI の無い論文はプロファイルの ID がそのまま正本の id になる。元の PDF は `pdf/<ID>.pdf` に保管する。

- 同じ論文が正本にあれば止まる。プロファイルを直して取り込み直すときは `--replace` を付ける（別名・分類は引き継ぐ）。
- `--dry-run` は変換と `import-json --dry-run` だけを行い、作るか作り直すか・段落数・文献数・図の画像の数を表示する。
- `ARTICLE_JSON_DATA_HOME=<箱のコピー>` を付けると、共有の箱に書かずに試せる（フォルダの割り当てもコピー側の `library.json` に書く）。

著者受理稿のような1段組・行間の広い原稿は、プロファイルに `paragraphGap`（段落とみなす行間、既定4pt）、`referenceStyle: "hanging"`（著者年方式のぶら下げインデント文献）、`legendRegions`（画像のない図の説明文）を指定する。例は `scripts/pdf-profiles/kim2022.json`。

## ORSブックマークレット

1. `npm run dev` でAPIサーバとWeb UIを起動する。
2. Web UI上部の `ORS Import` をブックマークバーへドラッグする。クリックした場合はJavaScript URLがクリップボードにコピーされる。
3. ORSの論文ページをChromeで開き、登録した `ORS Import` を実行する。
4. 完了後、`Documents` 画面の `Refresh` を押し、作成された主論文JSONをフォルダに振り分ける。

## 画面構成

UIは3画面に分かれている。上部のナビゲーション（`Documents` / `RAG` / `Preview`）で切り替える。

### 1. Documents（ドキュメント選択・取り込み）

- **Import**: 論文URLを入力するか、ログイン済みブラウザからコピーしたHTMLを貼り付けて取り込む。`/api/import/ors` を叩き、主論文JSONと参考文献JSONを同時に作る。取り込み先フォルダをその場で指定できる。
- **Folders**: 文献をフォルダに整理する。フォルダは入れ子にでき、`All documents` / `Unfiled` と並んでツリー表示される。
  - `+ Folder` で作成、行の `+` でサブフォルダ作成、`✎` でリネーム、`×` で削除。
  - 削除するとサブフォルダも消えるが、**文献JSONそのものは消えず未分類（Unfiled）に戻る**。
  - 文献カードをフォルダ行へドラッグ＆ドロップで振り分ける（カードの `Folder` セレクトでも可）。フォルダ行を別のフォルダ行へドラッグすると階層を変更できる。`Unfiled` 行へのドロップは、文献なら未分類化、フォルダならトップレベルへの移動。
- **Documents**: フォルダ内の文献一覧。タイトル/IDでの絞り込み、参考文献の件数の確認。
  RAG の対象（corpus）の決め方は2通り:
  - **フォルダ単位（基本）**: フォルダを開いて `Ask this folder (N) →`。`Subfolders` のチェックで子孫フォルダを含めるか決める。
    対象はフォルダに紐づくので、Zotero を同期し直してコレクションの中身が変われば次の検索から追従する。
    30本を超えるフォルダでも検索はできるが、上位段落が一部の論文に偏りやすいので注意を出す。
  - **手動選択**: カードのチェックで付け外しする。フォルダ単位の対象でチェックを触ると、その時点の中身を起点にした手動選択に切り替わる。
  どちらもブラウザに記憶される。

フォルダ構成は `<DATA_HOME>/library.json`（下記「保存先」参照）に保存され、50_article-json と同じファイルを読み書きする。Dropbox同期で他端末とも共有される。文献JSON自体には一切書き込まない。

### Zotero連携（コレクション取り込み）

Documents画面の `Zotero` パネルから、Zoteroのコレクション構成をフォルダとして取り込める。
**Zotero 7 のローカルAPI**（`http://127.0.0.1:23119/api/users/0`）を読むだけで、APIキーもクラウド同期も不要。
Zotero側には一切書き込まない。

同期のコードと `library.json` の形式は article-ingest の共通モジュール（`article-ingest/zotero`・`article-ingest/library`）で、
50_article-json と同じファイル（`<DATA_HOME>/library.json`）を使う。片方で `Apply` すれば、もう片方は再読み込みだけで同じフォルダ構成が見える。
共有ファイルの文献キーは正本 id（例 `10-1016-j-mce-2012-07-006`）で、このアプリの id（`Yang2021` など）とは `src/server/library.ts` が読み書きの境界で変換する。
正本の無い旧 `article_sets/` だけの文献は、このアプリの id がそのままキーになる。

準備:

1. Zotero 7 を起動する。
2. 設定 > 詳細 > 「他のアプリケーションがこのコンピュータ上の Zotero と通信することを許可」を有効にする。

使い方:

1. `Zotero` パネルが `Connected`（コレクション数・アイテム数）になっていることを確認する。
2. `Sync collections` を押すとプレビューが出る。**この時点では何も書き込まれない**。
   新規フォルダ・リネーム・削除・文献の移動先が一覧できる。
3. 内容を確認して `Apply` で確定する。

同期の仕様:

- Zoteroのコレクション木がそのままフォルダ階層になる（`z_<コレクションkey>` というIDで固定。再同期しても同じフォルダを指す）。
- Zotero由来フォルダは `Z` バッジが付き、リネーム・削除・ドラッグ移動ができない（Zotero側が正）。
  手動で作ったフォルダはそのまま残り、これまでどおり編集できる。
- **1文献が複数コレクションに属する場合、置き場所（カードの `Folder`）はコレクションツリーの一番上（各階層を名前順に並べた深さ優先で最初）にするが、
  フォルダの一覧・件数・フォルダ単位の RAG では所属するすべてのコレクションに含める**（Zotero のサイドバーと同じ見え方）。
  所属は `library.json` の `zoteroFolders` に持ち、カードには「Also in …」と出る。レポートの「In several collections」でも確認できる。
  この仕様より前に同期した `library.json` には `zoteroFolders` が無いので、一度 `Sync collections` → `Apply` し直す。
- Zoteroでコレクションを消すと対応フォルダも消える。**文献JSONは消えず、未分類に戻るだけ**。
- Zotero側でどのコレクションにも入っていないアイテムは、こちらの振り分けを壊さずそのまま残す。
- 突き合わせは **DOI → Better BibTeX の citation key → タイトル** の順。対応が付いた文献には `Zotero` バッジが付く。
- Zoteroにあってアプリに取り込んでいない文献は「Not in this app」に出る（取り込みたい場合は上の Import から）。
- Zotero が読めないアイテム（添付の保存先が切れていると HTTP 500 を返す）は飛ばして同期を続け、プレビューに「Zotero could not read …」と key を出す。
  そのアイテムの既存の対応（リンク・登録日・所属・振り分け）はそのまま残る。

接続先を変えたい場合（グループライブラリ、別ポート）は環境変数 `ZOTERO_API_BASE` を指定する。

### 2. RAG（複数論文の横断検索）

Documents で選んだフォルダ（または手動で選んだ論文）の本文を段落単位で横断検索し、上位の段落を質問と一緒に md としてコピーする。
回答は、それをブラウザの LLM（Monica など）のテキストボックスに貼り付けて得る。RAG 画面では回答生成の API を呼ばない。
画面上部と保存する md の各回に、対象のスコープ（例 `Folder: Rxfp1 / Clinical (with subfolders)` / `Custom selection`）を出す。

- **索引に入れるもの**: 本文・図の legend・表だけ。abstract と参照文献は入れない（本文が無い論文は検索対象から外れる）。
  構造化 abstract が Purpose / Methods … の節として本文側にも入っている論文は、abstract と同じ文の段落を除く。
  利益相反・著者貢献などの定型節と、図の画像URLも除く。
- **索引の単位**: 1段落 = 1検索単位。各段落に論文メタデータ（引用ラベル・種別・タイトル・著者・年・誌名・DOI）と構造メタデータ
  （節・小見出し・節の種類・段落番号）を持たせる。表は1つの表を1単位にまとめ（1行ずつ取り込まれた表も Markdown の表に戻す）、
  長い表は表題と列見出しを付けたまま行の束に分ける。
- **引用ラベル**: 論文JSONのID（取り込み時の連番 `-2` などを落としたもの。例 `Li2026`）。同名があれば `Li2026a` / `Li2026b`。
- **節の種類**: Intro / Methods / Results / Discussion / Conclusion / Figures / Tables / Other に揃える。
  取り込み元によって type が `body` や `other` のときは見出しから推定する。`Sections` チップで絞り込める。
- **Top-K / Per paper**: LLM に渡す段落数と、1論文から取る上限（0 = 上限なし）。1本の論文が上位を独占しないよう既定は 3。
- **コピー**: `Find passages`（Ctrl/⌘+Enter）で段落を探し、`Copy prompt + passages` で指示・質問・選んだ段落をコピーする。`Passages only` は段落だけ（続けて質問するとき用）。
  指示文では、根拠段落を `[S3]` / `[S2, S7]` で引用し、論文間で結果が違うときは論文ラベルを添えて比べ、総説に拠る記述はそう断るよう求めている。
- **日本語の質問**: `JA→EN` をオンにすると、日本語の質問だけを OpenAI API で英訳してから検索する。本文が英語なので、日本語のままだとキーワード検索（BM25）がほとんど当たらない。
  英語の質問では API を呼ばない。翻訳に失敗したときは、その旨を表示して元の質問で検索する。
- **埋め込みと検索**: 既定はローカルの **EmbeddingGemma for Biomedicine**（`embeddinggemma-biomed-Q8_0`, 768次元）＋ Okapi BM25 の RRF ハイブリッド検索。
  論文ごとにディスクキャッシュする（`embeddings_cache/corpus-embeddinggemma-biomed/<id>.json`、OpenAI 時は `embeddings_cache/corpus/<id>.json` に分離）。
  組み合わせを変えても再埋め込みせず、新規追加・更新された論文だけ差分作成する（RAG 画面を開いた時点の自動作成に加え、`npm run embed:gemma -- --folder "<フォルダ>"` / `--all` で事前追加も可能）。
  `npm run dev` は既定でローカルの `llama-server`（`npm run embed:server`）も自動起動する。OpenAI（`text-embedding-3-small`）へ戻すときは `.env` に `EMBED_PROVIDER=openai` を設定するだけ。
- コピーした時点で、質問とコピーした段落を（回答は含めずに）文献セット（フォルダ）ごとの `<Obsidian>/50_coding/llamaindex/<文献セット名>_corpus_rag.md`（例: `MSC-OXT_corpus_rag.md`）に追記する。同じ検索結果の同じ段落を続けてコピーしても、記録は1回だけ。
- 対象論文一覧の論文ラベルを押すとその論文の Preview を、根拠段落の `Open in paper →` を押すと Preview の該当段落（図なら該当の図）を開く。

### 3. Preview（取り込み済み論文を1本読む）

Documents の文献カードの `Preview`、または RAG の論文ラベル・根拠段落から開く。上部のプルダウンで論文を切り替え、最近開いた論文はチップから戻れる。

- **本文**: Abstract・Figures・Main Text を節・小見出し単位で開閉して読む。本文中の引用番号 `[12]` はホバーで参照文献の情報を出す。
- **References**: 参照文献の一覧（引用文・DOI・PMID）。2026-10-31 以前に取り込んだ論文は PubMed のタイトル・著者・誌名・年・abstract・MeSH も持つ。

### 主論文の種別（Original / Review）

取り込む主論文は原著か総説のどちらか（コメンタリー・エディトリアル等はそもそも取り込まない方針）なので、PubMed の Publication Type で
`Original` / `Review` の2つに分ける（Review / Systematic Review / Meta-Analysis を含めば Review、それ以外は Original）。
DOI で PubMed を引き、DOI が無ければタイトルが一致するときだけ採る。結果は論文JSONに `articleType` / `pmid` / `publicationTypes` として書き込み、
Documents のカード・Preview・RAG の論文一覧と根拠段落にバッジで出す。RAG のコピー用 md にも種別を入れる。

- 種別は **article-ingest が取り込み時に決める**（規則も `article-ingest/classify` にある）。取り込み時に PubMed を引けなかった論文は、サーバ起動時に裏でまとめて分類する（確認済みは飛ばす）。
- Editorial（Editorial Commentary を含む）は入れない。article-ingest 経由の取り込みは書き込む前に止まる。
- PubMed に無い論文（原稿・プレプリントなど）は未分類のまま（バッジなし）。通信エラーなら次の起動で再試行する。
- PubMed にまだ無い論文（accept 直後の原稿など）は、論文JSONに `"articleType": "review"` と `"articleTypeSource": "manual"` を書けば
  その種別で表示し、分類し直さない（例: `Nishimura2026`）。

## 主なファイル

| ファイル | 役割 |
|---|---|
| `src/server/articleHarvester.ts` | 論文ページのHTML/JATSから主論文JSON（節・段落・図表）を作る |
| `src/server/referenceHarvester.ts` | HTML/JATSから参考文献リストを抽出してJSON保存（PubMed 等への abstract 取得はしない） |
| `src/server/articleClassifier.ts` | 種別（Original / Review）が未定の論文を起動時に引き直す。規則は `article-ingest/classify` |
| `src/server/corpusRag.ts` | 複数論文の段落索引（メタデータ付き）、横断検索 |
| `src/server/sessionMarkdown.ts` | 質問と渡した段落を Obsidian に残す md |
| `src/client/copyContext.ts` | ブラウザの LLM に貼り付ける md |
| `src/server/embeddingStore.ts` | 埋め込みのディスクキャッシュとコサイン類似度 |
| `src/server/server.ts` | Express API |
| `src/server/library.ts` | フォルダ構成（共有の library.json）と Zotero 同期のアダプタ。本体は article-ingest の `library` / `zotero` で、ここは id の変換だけ |
| `src/server/migrateLibrary.ts` | 旧 library.json を共有ファイルへマージする（`npm run migrate:library`） |
| `src/server/mhtml.ts` | MHTML から本体の HTML と元URLを取り出す |
| `scripts/ingest-mhtml.ts` | CLI 取り込み（`npm run ingest`）: 移動 → Zotero 登録 → JSON 化（対応出版社は article-ingest の正本）→ フォルダ同期 |
| `scripts/migrate-to-canonical.ts` | 既存の `article_sets/` を正本へ移す（`npm run migrate:canonical`） |
| `scripts/lib/ingest-common.ts` | 取り込み CLI の共通処理。Zotero への登録は `article-ingest/zoteroAdd` を呼ぶ |
| `scripts/lib/article-ingest.ts` | article-ingest の呼び出し（`importMhtml.py`、別名、分類の移し替え、図の対応） |
| `src/client/App.tsx` | 画面シェル（Documents / RAG / Preview の切り替え、データ読み込み） |
| `src/client/LibraryScreen.tsx` | ドキュメント選択・取り込み画面（フォルダツリー、Import、文献カード） |
| `src/client/ZoteroPanel.tsx` | Zotero同期パネル（接続状態、プレビュー、適用） |
| `src/client/RagScreen.tsx` | 複数論文RAG画面（対象論文一覧、検索、根拠段落、コピー） |
| `src/client/PreviewScreen.tsx` | 論文1本の Preview 画面（論文の切り替え、本文、参照文献） |
| `src/client/ArticleBrowser.tsx` | 本文・図の節単位ブラウザ（RAG の段落への位置合わせ）と参照文献の行 |

保存先（gitリポジトリ外。Dropbox同期で他端末と共有する）:

```text
<Obsidian>/50_coding/llamaindex/reference_sets   # 参考文献セット JSON
<Obsidian>/50_coding/llamaindex/article_sets     # 主論文セット JSON
<Obsidian>/50_coding/llamaindex/raw_html         # 取り込み時の入力HTML（再現性確保・パーサ検証用）
<Obsidian>/50_coding/llamaindex/mhtml            # CLI 取り込みの元 MHTML（<DOI>.mhtml）
<DATA_HOME>/library.json                         # フォルダ構成（50_article-json と共有）
<Obsidian>/50_coding/llamaindex/library.json     # 旧フォルダ構成。移行の入力としてだけ読む（消さない）
```

`<Obsidian>` は `OBSIDIAN_DIR`、Dropboxの `info.json`、OS別の既定パスの順に解決する。
`<DATA_HOME>` は `ARTICLE_JSON_DATA_HOME`、なければ Dropbox の `TypeScript_JS/50_article_json_box/data`（article-ingest の `DATA_HOME`）。

### フォルダ構成の共有ファイルへの移行（`migrate:library`）

以前は `<Obsidian>/50_coding/llamaindex/library.json` にフォルダ構成を持っていた。これを 50_article-json と共有する
`<DATA_HOME>/library.json` へ一度だけマージする。両アプリのサーバを止めてから実行する。

```bash
npm run migrate:library -- --dry-run
```

```bash
npm run migrate:library
```

- 旧ファイルの文献キーを正本 id に直してから足す。正本の無い旧 `article_sets/` だけの文献はそのまま（「kept as-is」に出る）。
- `folders` は id で和集合（Zotero 由来の `z_<key>` は同じ id なので重複しない）。`assignments` / `zoteroLinks` / `zoteroDates` / `zoteroFolders` は共有側に無いキーだけ足す。
  同じ id・キーで中身が違えば**共有側を残し**、衝突として一覧に出す。`zoteroSyncedAt` は新しい方。
- 書く前に旧ファイルを同じフォルダの `library.json.premerge-<日時>.bak` に、共有ファイルがあれば `<DATA_HOME>/backups/library-<日時>.json` にコピーする。旧ファイル自体は消さない。
- 足す物が無ければ何も書かない（2 回実行しても結果は同じ）。
- `ARTICLE_JSON_DATA_HOME=<共有箱のコピー> npm run migrate:library` で、本物の共有ファイルに書かずにリハーサルできる。

移行後は Documents 画面で手動フォルダ・Zotero 由来フォルダ・各文献の振り分けと「Also in …」が以前と同じか確かめ、
50_article-json でも同じフォルダ構成が見えることを確かめる。

### 原稿レビュー（Manuscript）

Word 原稿の 1 段落と、その段落が引用している文献の抜粋を、指示文と一緒に md としてコピーする。
判定や下書きは、それをブラウザの LLM（Monica など）に貼り付けて得る。Manuscript 画面では回答生成の API を呼ばない。

1. `article-ingest/docx` の `readDocx` が、Word を論文と同じ形の構造化 JSON（`Article`）にする。**保存はしない**（書きかけの原稿をコーパス検索に混ぜないため）。
2. `src/server/manuscriptDocx.ts` が、そこからレビューに使う節・段落・文ごとの引用番号を取り出す。

見出し・抄録・引用形式（上付き / `[1]` / `(1)`）の判定は `article-ingest/src/tools/importDocx.py` にだけ置く。
読み飛ばした段落、長すぎる抄録、欠けた節、文献リストに無い引用番号、EndNote の未整形の引用は警告になり、画面の抜粋の上に出る。
抄録はレビューの対象に入れない。

1 つの原稿につき、文献を入れた Library のフォルダを 1 つ選ぶ。探すのはそのフォルダ（子フォルダを含む）の論文と、その参考文献の抄録だけ。選んだフォルダは原稿の題名ごとにブラウザが覚える。
引用文献がライブラリにあってもフォルダに無いときは、画面の抜粋の上に出る。Zotero でフォルダに入れて同期する。

照合も Discussion の下書きも 1 段落ずつ行う（貼り付ける量と、読む量を抑えるため）。長い段落は 1 文だけを選んでコピーできる。
抜粋は、その論文自身の Results（図表を含む）と Methods だけから選び、Introduction と Discussion は使わない（他の論文の紹介や著者の解釈なので、主張の根拠にならない）。
引用文献は、Results の本文を約 4,000 字まで入れる（多くの論文では全段落。長いときは文に近い順）。加えて、表・Methods・図の説明から 2 つまで（Methods と図は各 1 つまで。合わせて 4 段落に満たないときは足す）。
関連文献は 1 文につき合わせて 6 段落、1 本 2 段落まで。見出しが内容名だけの原著は Discussion より前の本文、Results の節が無い総説は本文全体、本文の無い文献は Abstract から選ぶ。関連文献も同じ規則で選ぶ。
抜粋からは、その論文自身の引用番号（`[9, 20]` など）を外す（`src/server/refMarkerStrip.ts`。構造化マークの無い表と一部の論文では残る）。
引用文献の段落は、RAG 画面と同じローカルの EmbeddingGemma による意味の近さと、語の一致を合わせて順位を付ける。ベクトルの無い論文はその場で作って保存する（初回だけ 1 本約 10 秒）。埋め込みサーバーが動いていないときと `EMBED_PROVIDER=openai` のときは、語の一致だけで探す。
同じフォルダの関連文献も同じ方法で探すが、ベクトルはその場では作らず、作ってあるものだけを使う。フォルダの全論文分は `npm run embed:gemma -- --folder "<フォルダ名>"` で作る。
読み込んだ文献はメモリに置き、論文や `reference_sets/` のファイルが変わったときだけ読み直す。
プロンプト中の `[E1]` は画面の抜粋の番号と同じなので、回答の根拠をその場で確かめられる。
指示文は `src/shared/manuscriptPrompt.ts` にある。RXFP1 フォルダで関連文献か下書き用の文献を探すときだけ、検索語の埋め込みに OpenAI API を使う。

### RXFP1フォルダと旧データの移行

RXFP1の本文は `article_sets/` の論文別JSONで管理する。Documentsの **Ask RXFP1** と、
Manuscriptで選ぶRXFP1フォルダは同じ現行フォルダを参照する。

未移行のデータセットでは、アプリを停止して次を実行する。

```bash
node --import tsx scripts/migrate-rxfp1.ts --dry-run
node --import tsx scripts/migrate-rxfp1.ts --apply
```

移行コマンドは `articles_all3.json` と補足Markdownから論文別JSONを作り、置き換える現行JSONとフォルダ情報を `backups/` に保存する。
DOI・PMIDなどが一致する既存論文はそのIDに対応付ける。既存の本文と別フォルダへの割り当てを優先する。
旧本文の入力先は `RXFP1_ARTICLES_JSON` と `RXFP1_MD_SOURCE_DIR` で指定できる。

RXFP1 の論文を取り込んだ後は、次のコマンドで本文と図表キャプションを段落単位でベクトル化する。

```bash
npm run embed:rxfp1 -- --dry-run
op run --env-file=.env.1password -- npm run embed:rxfp1
```

ベクトルは `embeddings_cache/rxfp1/` に論文別で保存する。本文・節・小節が一致するベクトルは再利用し、不足分のテキストを OpenAI の `text-embedding-3-large` に送る。検索時は論文別キャッシュを優先し、再利用可能なベクトルを旧 `storage_all_ts` または `storage_all` で補う。旧ストアの場所は `RXFP1_STORAGE_ALL_DIR` と `RXFP1_PYTHON_STORAGE_DIR` で指定できる。

## 実行

`llamaindex` と同じ親ディレクトリに `article-ingest` が必要です。初回は `llamaindex` のルートで次を実行します。すでにクローン済みの場合は1行目を省略できます。

```bash
git clone https://github.com/taichi-shimizu-ortho/article-ingest.git ../article-ingest
npm ci --prefix ../article-ingest
```

```bash
npm ci
npm run dev
```

UI:

```text
http://localhost:5175
```

50_article-json の viewer（5173）と同時に起動できるよう、UI は 5175 にしてある。

API:

```text
http://localhost:5174
```

`OPENAI_API_KEY` と `ANTHROPIC_API_KEY` は 1Password に置き、起動時に 1Password CLI（`op`）で読み込みます。

- 参照先はリポジトリ直下の `.env.1password`（OpenAI は `op://Personal/OpenAI API/credential`、Claude は Personal 保管庫の API認証情報アイテム「Claude」。同名のログインアイテムがあるのでアイテム ID で指している）。鍵の値はファイルに書きません。
- `npm run server` / `npm run dev` / `npm start` は `op run --env-file=.env.1password -- …` で起動するので、1Password デスクトップアプリのロック解除（Touch ID）を求められます。
- 1Password 側は「API認証情報」カテゴリのアイテムで、鍵は `credential` フィールド。名前を変えたら `.env.1password` も直す。
- 取り込みスクリプト（`ingest*`, `import:structured`）は API を使わないので `op` を通しません。

- RAG 画面と Manuscript 画面は回答を生成しない。Claude の API（`ANTHROPIC_API_KEY`）を使うのは、音声の速答（Voice、`claude-haiku-5-5`）だけ。
- 本文の埋め込みは、既定ではローカルの EmbeddingGemma for Biomedicine（鍵は不要）。`EMBED_PROVIDER=openai` のときだけ OpenAI の `text-embedding-3-small` を使う。JA→EN 翻訳は OpenAI（`OPENAI_API_KEY`）。
- 使っている埋め込みモデルは画面右上に表示します。

## アーカイブ

- `archive/rxfp1/` — 旧 rxfp1 の Python パイプライン（Entrez メタデータ取得 → MD → JSON → 全論文インデックス → GUI）。
- `archive/web-kimi/` — 旧 web-kimi（タグ `archive/web-kimi`）。
- 単一論文の RAG（本文／参考文献abstract／統合）は 2026-10-30 に外した。コードはその直前のコミット（`git show e14fe5a:src/server/articleRag.ts` など）に残っている。
