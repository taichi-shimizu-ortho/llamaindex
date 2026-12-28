uvの環境は"~/uv-envs/llamaindex/.venv"の中にあるものを使ってください
作成したmdは Dropbox の "obsidian/50_coding/llamaindex" に保存してください（Mac: "~/Library/CloudStorage/Dropbox-A218954/清水太一/obsidian/50_coding/llamaindex"、Windows: "~/A218954 Dropbox/清水太一/obsidian/50_coding/llamaindex"）
2026-10-30 に旧 web をリポジトリ直下へ移した。アプリ（Node/TS: src/, scripts/）はルートにだけある。
Q&A は複数論文（10〜30本）を段落単位＋メタデータでベクトル化する corpus RAG。単一論文の Q&A は 50_article-json 側の全文検索に任せる。
旧 rxfp1 の Python パイプラインは archive/rxfp1/、web-kimi は archive/web-kimi/（タグ archive/web-kimi）にアーカイブ済み。変更はルートのアプリにだけ入れる。
文献の取り込みの入口は article-ingest の `npm run ingest` 1つ（正本・図・種別・Zotero への登録・library.json まで行う）。ここの `ingest` / `ingest:offline` / `ingest:pdf` は、article-ingest が扱えない出版社と PDF のためだけに残している。新しい取り込み経路をここに作らない。
Zotero への書き込みは `article-ingest/zoteroAdd` だけを使う。
論文の識別は正本 id（DOI 由来）で行い、引用キーを新しく付けない。AuthorYear は表示用で、正本の著者と年から作られる `authorYear` を使う（保存しない・鍵にしない）。既存の別名（aliases）は、埋め込みキャッシュ・reference_sets・選択・ノートが参照しているので消さない。
種別（Original / Review）は article-ingest が取り込み時に決める。規則は `article-ingest/classify` にだけ置く。
Editorial（Editorial Commentary を含む）はこのデータベースに入れない。
PDF は要らない（取り込みにも Zotero にも使わない）。

## 文献の全文検索・レビュー（corpus-qa）
このリポジトリの役割は「取り込み・整理・複数論文の意味検索（Web RAG UI）」まで。論文の全文検索と根拠付きレビューは、別フォルダ `~/uv-envs/corpus-qa` とそのスキル `corpus-fulltext-qa` で行う。ここに別の検索スクリプトを作らない。

- 使い方：スキル `corpus-fulltext-qa`（SKILL.md）を読み、手順は `~/uv-envs/corpus-qa/RULES.md` に従う。CLI は `corpus.py folders | list | search | grep | show`。
- 検索範囲はまずフォルダに絞る：`corpus.py folders` で一覧を見て `--folder "<名前>"`（既定でサブフォルダ込み、`--no-sub` で除外、`unassigned` は未所属）。全体検索はフォルダが合わないとき・0件のときだけ。
- 読み取り専用：corpus-qa は `data/articles` と `data/library.json` を読むだけ。フォルダの移動・割当や JSON の修正は article-ingest / UI 側から行う。
- python は `py -3 corpus.py …` または `C:\Python315\python.exe corpus.py …` で動く（venv の python はこの環境で Access denied になることがある）。corpus-qa は標準ライブラリのみ。
