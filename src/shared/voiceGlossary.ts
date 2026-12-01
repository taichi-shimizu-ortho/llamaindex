// 音声認識（OpenAI の文字起こし）に渡す用語のヒント。
// 文字起こしモデルは prompt に書いた語の表記に寄るので、専門用語の誤変換（「ポストレス」→「ポスト レス」、
// 「陰部神経」→「院部神経」など）を減らせる。画面から足した語（ユーザー辞書）はこの後ろに付く。
export const DEFAULT_VOICE_TERMS: string[] = [
  "股関節鏡",
  "股関節鏡視下手術",
  "ポストレス牽引",
  "postless traction",
  "ポストレス",
  "会陰ポスト",
  "perineal post",
  "ポスト関連合併症",
  "陰部神経障害",
  "陰部神経麻痺",
  "pudendal nerve",
  "会陰部",
  "鼠径部合併症",
  "牽引力",
  "牽引時間",
  "牽引台",
  "骨盤のずれ",
  "トレンデレンブルグ位",
  "Trendelenburg",
  "ピンクパッド",
  "Pink Pad",
  "股関節外転角",
  "大腿骨寛骨臼インピンジメント",
  "FAI",
  "関節唇",
  "関節唇修復",
  "カム病変",
  "ピンサー",
  "仙腸関節痛",
  "恥骨結合",
  "骨髄浮腫",
  "クレフトサイン",
  "寛骨臼",
  "coxa profunda",
  "臨床成績",
  "患者立脚型評価",
  "mHHS",
  "iHOT-12",
  "HOS",
  "合併症率",
  "BMI",
  "メタ解析",
  "前向き研究",
  "後ろ向き研究",
];

// 文字起こしの prompt。長すぎると無視されやすいので語数を抑える。
export function voicePrompt(extraTerms: string[] = []): string {
  const terms = [...new Set([...DEFAULT_VOICE_TERMS, ...extraTerms.map((t) => t.trim()).filter(Boolean)])].slice(0, 120);
  return `股関節鏡のポストレス牽引（postless traction）の論文についての、整形外科医の質問です。用語: ${terms.join("、")}。`;
}
