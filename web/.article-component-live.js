function ArticleContentBrowser({ article }) {
  const abstractSections = article.sections.filter((section) => section.type === "abstract");
  const figures = collectFigures(article);
  const mainSections = article.sections.filter((section) => section.type !== "abstract" && !isFigureLike(section));
  return /* @__PURE__ */ jsxDEV("section", { className: "article-browser", children: [
    /* @__PURE__ */ jsxDEV("div", { className: "sources-head article-browser-head", children: [
      /* @__PURE__ */ jsxDEV("h2", { children: "Article Content" }, void 0, false, {
        fileName: "C:/Users/a2189/uv-envs/llamaindex/web/src/client/App.tsx",
        lineNumber: 723,
        columnNumber: 9
      }, this),
      /* @__PURE__ */ jsxDEV("span", { className: "panel-note", children: "Abstract and main text preview" }, void 0, false, {
        fileName: "C:/Users/a2189/uv-envs/llamaindex/web/src/client/App.tsx",
        lineNumber: 724,
        columnNumber: 9
      }, this)
    ] }, void 0, true, {
      fileName: "C:/Users/a2189/uv-envs/llamaindex/web/src/client/App.tsx",
      lineNumber: 722,
      columnNumber: 7
    }, this),
    abstractSections.map(
      (section) => /* @__PURE__ */ jsxDEV("section", { className: "article-details article-details-abstract abstract-expanded", children: [
        /* @__PURE__ */ jsxDEV("div", { className: "article-summary-static", children: [
          /* @__PURE__ */ jsxDEV("span", { className: "article-summary-main", children: "Abstract" }, void 0, false, {
            fileName: "C:/Users/a2189/uv-envs/llamaindex/web/src/client/App.tsx",
            lineNumber: 730,
            columnNumber: 13
          }, this),
          /* @__PURE__ */ jsxDEV("span", { className: "article-summary-meta", children: [
            sectionParagraphCount(section),
            " paragraphs"
          ] }, void 0, true, {
            fileName: "C:/Users/a2189/uv-envs/llamaindex/web/src/client/App.tsx",
            lineNumber: 731,
            columnNumber: 13
          }, this)
        ] }, void 0, true, {
          fileName: "C:/Users/a2189/uv-envs/llamaindex/web/src/client/App.tsx",
          lineNumber: 729,
          columnNumber: 11
        }, this),
        /* @__PURE__ */ jsxDEV("div", { className: "article-section-body", children: [
          section.paragraphs.length > 0 && /* @__PURE__ */ jsxDEV(ParagraphList, { paragraphs: section.paragraphs }, void 0, false, {
            fileName: "C:/Users/a2189/uv-envs/llamaindex/web/src/client/App.tsx",
            lineNumber: 734,
            columnNumber: 47
          }, this),
          section.subsections.map(
            (subsection) => /* @__PURE__ */ jsxDEV("section", { className: "abstract-subsection", children: [
              /* @__PURE__ */ jsxDEV("h4", { children: subsection.title }, void 0, false, {
                fileName: "C:/Users/a2189/uv-envs/llamaindex/web/src/client/App.tsx",
                lineNumber: 737,
                columnNumber: 17
              }, this),
              /* @__PURE__ */ jsxDEV(ParagraphList, { paragraphs: subsection.paragraphs }, void 0, false, {
                fileName: "C:/Users/a2189/uv-envs/llamaindex/web/src/client/App.tsx",
                lineNumber: 738,
                columnNumber: 17
              }, this)
            ] }, subsection.title, true, {
              fileName: "C:/Users/a2189/uv-envs/llamaindex/web/src/client/App.tsx",
              lineNumber: 736,
              columnNumber: 11
            }, this)
          )
        ] }, void 0, true, {
          fileName: "C:/Users/a2189/uv-envs/llamaindex/web/src/client/App.tsx",
          lineNumber: 733,
          columnNumber: 11
        }, this)
      ] }, section.title, true, {
        fileName: "C:/Users/a2189/uv-envs/llamaindex/web/src/client/App.tsx",
        lineNumber: 728,
        columnNumber: 7
      }, this)
    ),
    /* @__PURE__ */ jsxDEV(FigureBrowser, { figures }, void 0, false, {
      fileName: "C:/Users/a2189/uv-envs/llamaindex/web/src/client/App.tsx",
      lineNumber: 745,
      columnNumber: 7
    }, this),
    /* @__PURE__ */ jsxDEV("div", { className: "main-text-browser", children: [
      /* @__PURE__ */ jsxDEV("div", { className
