# SAGE全文XMLのブラウザ確認

2026-09-05にMy Browserで、次のURLを直接開いた。

`https://journals.sagepub.com/doi/full-xml/10.1177/23259671261440203`

ブラウザには「This XML file does not appear to have any style information associated with it. The document tree is shown below.」と表示され、XMLドキュメントツリーを確認できた。ルートは`<article>`であり、`journal-meta`、`article-meta`、DOI、article title、author contrib、さらに本文・参考文献を含むJATS XMLが実際に提供されている。

したがって、対象論文のSAGE全文XMLはブラウザセッションから正しく取得可能である。Gao2026-6に`.source.xml`が残っておらず`extractionSource`も未記録だったのは、ユーザーが実行したローカルAPIが今回修正した`web`フォルダのサーバーではなかった、またはブックマークレットが旧版のままであった可能性が高い。次の調査では、サーバー起動元と登録済みブックマークレットの実体を確認する。
