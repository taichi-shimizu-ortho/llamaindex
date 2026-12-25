// SAGE Import v2 bookmarklet source.
// Copy the one-line bookmarklet generated from this source into a Chrome bookmark URL.
// HTML is always sent. JATS XML is sent only when same-origin retrieval returns an actual XML article.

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

  function showStatus(text, background = "#17324d") {
    let box = document.getElementById("__sage_import_status__");
    if (!box) {
      box = document.createElement("div");
      box.id = "__sage_import_status__";
      Object.assign(box.style, {
        position: "fixed",
        right: "20px",
        bottom: "20px",
        zIndex: "2147483647",
        maxWidth: "420px",
        padding: "12px 16px",
        color: "#fff",
        font: "14px system-ui",
        borderRadius: "8px",
        boxShadow: "0 2px 12px #0008",
      });
      document.body.appendChild(box);
    }
    box.textContent = text;
    box.style.background = background;
    return box;
  }

  async function tryGetJatsXml(doi) {
    if (!doi) return "";
    // SAGE routes the DOI as two URL path components (10.xxxx/<suffix>).
    // Encoding the slash as %2F caused valid full-xml requests to fall back to HTML.
    const doiPath = doi.split("/").map(encodeURIComponent).join("/");
    const xmlUrl = new URL(`/doi/full-xml/${doiPath}`, location.origin).toString();
    try {
      const response = await fetch(xmlUrl, {
        credentials: "same-origin",
        headers: { Accept: "application/xml,text/xml;q=0.9,*/*;q=0.1" },
      });
      if (!response.ok) return "";
      const xml = await response.text();
      // CAPTCHA and HTML error pages can return HTTP 200. Only allow actual JATS.
      return /<(?:\w+:)?article\b/i.test(xml) && /<(?:\w+:)?article-meta\b/i.test(xml) && /<(?:\w+:)?body\b/i.test(xml)
        ? xml
        : "";
    } catch (error) {
      console.info("SAGE full XML unavailable; using HTML fallback", error);
      return "";
    }
  }

  const doi = getDoi();
  const title =
    document.querySelector('meta[name="citation_title"]')?.content ||
    document.querySelector("h1")?.innerText ||
    document.title;
  const html = "<!doctype html>\n" + document.documentElement.outerHTML;
  const box = showStatus("SAGE Import v2: XMLを確認中…");
  const jatsXml = await tryGetJatsXml(doi);

  try {
    box.textContent = jatsXml
      ? "SAGE Import v2: JATS XML + HTML を送信中…"
      : "SAGE Import v2: HTML を送信中…";

    const response = await fetch(API, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceUrl: location.href,
        html,
        title,
        jatsXml: jatsXml || undefined,
        limit: 200,
      }),
    });

    const result = await response.json();
    if (!response.ok || !result.ok) {
      throw new Error(
        result.error || result.articleError || result.referenceError || `HTTP ${response.status}`,
      );
    }
    // A response without extractionSource is the pre-JATS web server. Do not
    // present that run as an XML import, because it creates an HTML-only JSON.
    if (jatsXml && (!result.article || !("extractionSource" in result.article))) {
      throw new Error("JATS XMLは取得できましたが、5174のサーバーが旧版です。webフォルダで npm run dev を再起動してから実行してください。");
    }

    const articleText = result.article
      ? `article ${result.article.chunkCount}段落 (${result.article.extractionSource || "html"})`
      : `article失敗: ${result.articleError || "不明"}`;
    const referenceText = result.reference
      ? `references ${result.reference.totalReferences}件 (${result.reference.extractionSource || "html"})`
      : `reference失敗: ${result.referenceError || "不明"}`;
    const warning = !result.article || !result.reference ? "（一部失敗）" : "";

    showStatus(`完了: ${articleText} / ${referenceText} ${warning}`, "#176b3a");
    console.log("SAGE Import v2 result", { doi, xmlCaptured: Boolean(jatsXml), ...result });
    setTimeout(() => box.remove(), 10000);
  } catch (error) {
    console.error("SAGE Import v2 failed", error);
    showStatus(`失敗: ${error instanceof Error ? error.message : String(error)}`, "#a52a2a");
  }
})();
