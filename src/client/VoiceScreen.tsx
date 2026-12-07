// 音声の速答画面。選択中の文献（例: postless traction フォルダ）に、日本語の音声で質問して短い答えを素早く返す。
// 厳密さより早さ・音声認識の正確さ・入力タイミングの扱いやすさを優先する。
// - 録音: スペースキーかマイクボタン。長押しなら離すまで、短く押すと次に押すまで録音する（Esc で破棄）
// - 認識した文はいったん欄に入り、直してから Enter で送る（「認識したらすぐ送る」もオン/オフできる）
// - 回答はストリーミングで表示し、新しい質問を送ると前の回答は止める
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage } from "./api.js";
import { MarkdownText, PassageMapContext, type PassageMap } from "./markdown.js";
import { modelLabel } from "../shared/modelLabel.js";
import { CorpusSourceCard } from "./Sources.js";
import { authorYearLabel } from "./documents.js";
import type { ArticleSetSummary, CorpusSource, PreviewTarget } from "./types.js";

// 回答中の [S3] を「(Wininger et al., 2024)」で見せるための、論文 id -> 著者・年の表記。
// 別の論文が同じ表記になったら 2024a / 2024b で分ける。
function authorYearMap(sources: CorpusSource[]): Map<string, string> {
  const byArticle = new Map<string, string>();
  for (const s of sources) {
    if (byArticle.has(s.articleId)) continue;
    byArticle.set(s.articleId, authorYearLabel({ id: s.label, authors: s.authors.split(/,\s*/).filter(Boolean), year: s.year }));
  }
  const groups = new Map<string, string[]>();
  for (const [id, label] of byArticle) groups.set(label, [...(groups.get(label) ?? []), id]);
  for (const [label, articleIds] of groups) {
    if (articleIds.length < 2) continue;
    articleIds.forEach((id, i) => byArticle.set(id, `${label}${String.fromCharCode(97 + i)}`));
  }
  return byArticle;
}

// これより短く押したら「押して離す（トグル）」、長ければ「押している間だけ（長押し）」として扱う。
const HOLD_MS = 350;
// 押しっぱなしの事故で延々と録らないための上限。
const MAX_RECORD_MS = 90_000;
// これより短い録音は誤操作とみなして送らない。
const MIN_RECORD_MS = 400;
const HISTORY_LIMIT = 10;

type RecState = "idle" | "recording" | "transcribing";

interface QuickTurn {
  id: number;
  question: string;
  enQuery: string;
  sources: CorpusSource[];
  answer: string;
  status: "searching" | "answering" | "done" | "error" | "stopped";
  error: string;
  model: string;
  timing: { transcribeMs?: number; rewriteMs?: number; searchMs?: number; firstTokenMs?: number; totalMs?: number };
}

interface VoiceScreenProps {
  papers: ArticleSetSummary[];
  scopeLabel: string;
  active: boolean;
  onPreview: (articleId: string, passage?: PreviewTarget["passage"]) => void;
  onBackToLibrary: () => void;
}

function loadFlag(key: string, fallback: boolean): boolean {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === "1";
  } catch {
    return fallback;
  }
}

function saveSetting(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* プライベートウィンドウ等で保存できなくても動作は続ける */
  }
}

function loadText(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function seconds(ms?: number): string {
  return ms === undefined ? "–" : `${(ms / 1000).toFixed(1)}s`;
}

function isTextField(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
}

function recorderMime(): string {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
  return candidates.find((type) => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(type)) ?? "";
}

export function VoiceScreen({ papers, scopeLabel, active, onPreview, onBackToLibrary }: VoiceScreenProps) {
  const [recState, setRecState] = useState<RecState>("idle");
  const [toggleMode, setToggleMode] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState(0);
  const [draft, setDraft] = useState("");
  const [autoSend, setAutoSend] = useState(() => loadFlag("voiceAutoSend", false));
  const [appendMode, setAppendMode] = useState(() => loadFlag("voiceAppend", false));
  const [termsText, setTermsText] = useState(() => loadText("voiceTerms"));
  const [prepared, setPrepared] = useState<"idle" | "preparing" | "ready" | "error">("idle");
  const [error, setError] = useState("");
  const [current, setCurrent] = useState<QuickTurn | null>(null);
  const [history, setHistory] = useState<QuickTurn[]>([]);
  const [flash, setFlash] = useState(0);
  const [lastTranscribeMs, setLastTranscribeMs] = useState<number | undefined>(undefined);

  const ids = useMemo(() => papers.map((p) => p.id), [papers]);
  const idsKey = ids.join("|");
  // 録音終了のコールバックは録音開始時の描画のものなので、送信先の論文は ref から読む。
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const currentRef = useRef<QuickTurn | null>(null);
  currentRef.current = current;

  // 録音まわりは再描画をまたいで持つ（イベントハンドラから同期的に触るため ref にする）。
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const startedAtRef = useRef(0);
  const pressAtRef = useRef(0);
  const cancelRef = useRef(false);
  const recStateRef = useRef<RecState>("idle");
  const toggleRef = useRef(false);
  const timerRef = useRef<number | undefined>(undefined);
  const meterRef = useRef<{ ctx: AudioContext; raf: number } | null>(null);
  const answerAbortRef = useRef<AbortController | null>(null);
  const transcribeAbortRef = useRef<AbortController | null>(null);
  const turnIdRef = useRef(0);
  const flashTimer = useRef<number | undefined>(undefined);
  const draftRef = useRef("");
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  draftRef.current = draft;
  recStateRef.current = recState;
  toggleRef.current = toggleMode;

  const terms = useMemo(
    () => termsText.split(/[\n,、]+/).map((t) => t.trim()).filter(Boolean),
    [termsText],
  );
  const termsRef = useRef(terms);
  termsRef.current = terms;
  const autoSendRef = useRef(autoSend);
  autoSendRef.current = autoSend;
  const appendRef = useRef(appendMode);
  appendRef.current = appendMode;

  useEffect(() => saveSetting("voiceAutoSend", autoSend ? "1" : "0"), [autoSend]);
  useEffect(() => saveSetting("voiceAppend", appendMode ? "1" : "0"), [appendMode]);
  useEffect(() => saveSetting("voiceTerms", termsText), [termsText]);

  // 画面を開いたら埋め込みを用意しておく（キャッシュ済みならすぐ終わる）。
  useEffect(() => {
    if (!active || !ids.length) return;
    let cancelled = false;
    setPrepared("preparing");
    api
      .corpusPrepare(ids)
      .then(() => !cancelled && setPrepared("ready"))
      .catch((e) => {
        if (cancelled) return;
        setPrepared("error");
        setError(errorMessage(e));
      });
    return () => {
      cancelled = true;
    };
  }, [active, idsKey]);

  // 画面を離れたらマイクを閉じる（開いている間は録音開始の遅れを避けるため開けたままにする）。
  useEffect(() => {
    if (active) return;
    stopMeter();
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  }, [active]);

  useEffect(
    () => () => {
      stopMeter();
      streamRef.current?.getTracks().forEach((t) => t.stop());
      answerAbortRef.current?.abort();
      transcribeAbortRef.current?.abort();
    },
    [],
  );

  function stopMeter() {
    if (!meterRef.current) return;
    cancelAnimationFrame(meterRef.current.raf);
    meterRef.current.ctx.close().catch(() => undefined);
    meterRef.current = null;
    setLevel(0);
  }

  function startMeter(stream: MediaStream) {
    stopMeter();
    const ctx = new AudioContext();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    ctx.createMediaStreamSource(stream).connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    const tick = () => {
      analyser.getByteTimeDomainData(data);
      let peak = 0;
      for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
      setLevel(Math.min(1, peak / 64));
      if (meterRef.current) meterRef.current.raf = requestAnimationFrame(tick);
    };
    meterRef.current = { ctx, raf: requestAnimationFrame(tick) };
  }

  async function micStream(): Promise<MediaStream> {
    const live = streamRef.current?.getAudioTracks().some((t) => t.readyState === "live");
    if (streamRef.current && live) return streamRef.current;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    streamRef.current = stream;
    return stream;
  }

  const startRecording = useCallback(async () => {
    if (recStateRef.current !== "idle") return;
    setError("");
    recStateRef.current = "recording";
    setRecState("recording");
    try {
      const stream = await micStream();
      const mimeType = recorderMime();
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      chunksRef.current = [];
      cancelRef.current = false;
      recorder.ondataavailable = (e) => e.data.size && chunksRef.current.push(e.data);
      recorder.onstop = () => finishRecording(recorder.mimeType || mimeType || "audio/webm");
      recorder.start();
      recorderRef.current = recorder;
      startedAtRef.current = Date.now();
      setElapsed(0);
      window.clearInterval(timerRef.current);
      timerRef.current = window.setInterval(() => {
        const ms = Date.now() - startedAtRef.current;
        setElapsed(ms);
        if (ms >= MAX_RECORD_MS) stopRecording(false);
      }, 100);
      startMeter(stream);
    } catch (e) {
      recStateRef.current = "idle";
      setRecState("idle");
      setToggleMode(false);
      setError(`マイクを使えません: ${errorMessage(e)}`);
    }
  }, []);

  // cancel = true なら録音を捨てる。
  const stopRecording = useCallback((cancel: boolean) => {
    const recorder = recorderRef.current;
    window.clearInterval(timerRef.current);
    stopMeter();
    setToggleMode(false);
    if (!recorder || recorder.state === "inactive") {
      recStateRef.current = "idle";
      setRecState("idle");
      return;
    }
    cancelRef.current = cancel;
    recorder.stop();
    recorderRef.current = null;
  }, []);

  async function finishRecording(mimeType: string) {
    const duration = Date.now() - startedAtRef.current;
    const blob = new Blob(chunksRef.current, { type: mimeType });
    chunksRef.current = [];
    if (cancelRef.current || duration < MIN_RECORD_MS || !blob.size) {
      recStateRef.current = "idle";
      setRecState("idle");
      return;
    }
    recStateRef.current = "transcribing";
    setRecState("transcribing");
    transcribeAbortRef.current?.abort();
    const controller = new AbortController();
    transcribeAbortRef.current = controller;
    try {
      const { text, ms } = await api.transcribe(blob, termsRef.current, controller.signal);
      setLastTranscribeMs(ms);
      const heard = text.trim();
      if (!heard) {
        setError("音声を認識できませんでした。もう一度話してください。");
        return;
      }
      const next = appendRef.current && draftRef.current.trim() ? `${draftRef.current.trim()} ${heard}` : heard;
      setDraft(next);
      draftRef.current = next;
      if (autoSendRef.current) send(next, ms);
    } catch (e) {
      if (!controller.signal.aborted) setError(`音声認識に失敗しました: ${errorMessage(e)}`);
    } finally {
      if (transcribeAbortRef.current === controller) transcribeAbortRef.current = null;
      recStateRef.current = "idle";
      setRecState("idle");
    }
  }

  // 押した（スペースキーの keydown / ボタンの pointerdown）
  const press = useCallback(() => {
    if (recStateRef.current === "recording") {
      // トグル録音中にもう一度押したら止める
      if (toggleRef.current) stopRecording(false);
      return;
    }
    if (recStateRef.current !== "idle") return;
    pressAtRef.current = Date.now();
    startRecording();
  }, [startRecording, stopRecording]);

  // 離した。長押しなら止め、短く押しただけならトグル録音として続ける。
  const release = useCallback(() => {
    if (recStateRef.current !== "recording" || toggleRef.current) return;
    if (Date.now() - pressAtRef.current >= HOLD_MS) stopRecording(false);
    else setToggleMode(true);
  }, [stopRecording]);

  function stopAnswer() {
    if (!answerAbortRef.current) return;
    answerAbortRef.current.abort();
    answerAbortRef.current = null;
    setCurrent((turn) => (turn && (turn.status === "searching" || turn.status === "answering") ? { ...turn, status: "stopped" } : turn));
  }

  async function send(text = draftRef.current, transcribeMs?: number) {
    const question = text.trim();
    const articleIds = idsRef.current;
    if (!question || !articleIds.length) return;
    answerAbortRef.current?.abort();
    const controller = new AbortController();
    answerAbortRef.current = controller;
    const id = ++turnIdRef.current;
    const turn: QuickTurn = {
      id,
      question,
      enQuery: "",
      sources: [],
      answer: "",
      status: "searching",
      error: "",
      model: "",
      timing: { transcribeMs },
    };
    const prev = currentRef.current;
    if (prev?.answer) setHistory((h) => [prev, ...h].slice(0, HISTORY_LIMIT));
    currentRef.current = turn;
    setCurrent(turn);
    setDraft("");
    draftRef.current = "";
    setError("");
    const update = (fn: (t: QuickTurn) => QuickTurn) => setCurrent((t) => (t && t.id === id ? fn(t) : t));
    try {
      await api.corpusQuick({ articleIds, query: question }, (event) => {
        switch (event.type) {
          case "query":
            update((t) => ({ ...t, enQuery: event.enQuery, timing: { ...t.timing, rewriteMs: event.rewriteMs } }));
            break;
          case "sources":
            update((t) => ({ ...t, sources: event.sources, status: "answering", timing: { ...t.timing, searchMs: event.searchMs } }));
            break;
          case "delta":
            update((t) => ({ ...t, answer: t.answer + event.text }));
            break;
          case "done": {
            const cited = new Set(event.cited);
            update((t) => ({
              ...t,
              status: "done",
              model: event.model,
              sources: t.sources.map((s) => ({ ...s, cited: cited.has(s.n) })),
              timing: { ...t.timing, firstTokenMs: event.firstTokenMs, totalMs: event.totalMs },
            }));
            break;
          }
          case "error":
            update((t) => ({ ...t, status: "error", error: event.error }));
            break;
        }
      }, controller.signal);
    } catch (e) {
      if (!controller.signal.aborted) update((t) => ({ ...t, status: "error", error: errorMessage(e) }));
    } finally {
      if (answerAbortRef.current === controller) answerAbortRef.current = null;
    }
  }

  // キーボード操作。文字入力欄の中では Esc（欄から出る）以外は奪わない。
  useEffect(() => {
    if (!active) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.isComposing) return;
      const inField = isTextField(e.target);
      if (e.key === "Escape") {
        if (recStateRef.current === "recording") {
          e.preventDefault();
          stopRecording(true);
        } else if (inField) {
          (e.target as HTMLElement).blur();
        } else {
          stopAnswer();
        }
        return;
      }
      if (inField || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.code === "Space") {
        e.preventDefault();
        if (!e.repeat) press();
      } else if (e.key === "Enter" && recStateRef.current === "idle") {
        e.preventDefault();
        send();
      } else if (e.key === "Backspace" && recStateRef.current === "idle" && draftRef.current) {
        e.preventDefault();
        setDraft("");
      }
    }
    function onKeyUp(e: KeyboardEvent) {
      if (e.code === "Space" && !isTextField(e.target)) {
        e.preventDefault();
        release();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
    };
  }, [active, press, release, stopRecording, idsKey]);

  const passageMap = useMemo<PassageMap>(
    () => ({
      sources: new Map(current?.sources.map((s) => [s.n, s]) ?? []),
      authorYear: authorYearMap(current?.sources ?? []),
      onOpen: (n) => {
        document.getElementById(`passage-${n}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
        setFlash(n);
        window.clearTimeout(flashTimer.current);
        flashTimer.current = window.setTimeout(() => setFlash(0), 1600);
      },
    }),
    [current?.sources],
  );

  if (!papers.length) {
    return (
      <section className="voice-screen">
        <div className="empty-state">
          <p>文献が選ばれていません。Documents で「postless traction」などのフォルダを選んでから使ってください。</p>
          <button className="primary" onClick={onBackToLibrary}>Documents へ</button>
        </div>
      </section>
    );
  }

  const recording = recState === "recording";
  const busy = current?.status === "searching" || current?.status === "answering";
  const micLabel = recording
    ? toggleMode
      ? "録音中 — もう一度押すと止まる"
      : "録音中 — 離すと止まる"
    : recState === "transcribing"
      ? "認識中…"
      : "押して話す";

  return (
    <section className="voice-screen">
      <div className="voice-top">
        <div className="voice-scope">
          <span className="voice-scope-label">{scopeLabel}</span>
          <span className="trans">{papers.length} 本</span>
          {prepared === "preparing" && <span className="trans">索引を準備中…</span>}
          {prepared === "ready" && <span className="pill ok">準備完了</span>}
        </div>
        <div className="voice-options">
          <label title="認識した文をそのまま送ります。オフなら欄で直してから Enter で送ります。">
            <input type="checkbox" checked={autoSend} onChange={(e) => setAutoSend(e.target.checked)} />
            認識したらすぐ送る
          </label>
          <label title="続けて話した内容を、今の欄の後ろに付け足します。オフなら置き換えます。">
            <input type="checkbox" checked={appendMode} onChange={(e) => setAppendMode(e.target.checked)} />
            続けて話すと付け足す
          </label>
        </div>
      </div>

      <div className={`voice-input${recording ? " recording" : ""}`}>
        <button
          className={`mic-btn${recording ? " on" : ""}${recState === "transcribing" ? " busy" : ""}`}
          onPointerDown={(e) => {
            e.preventDefault();
            (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
            press();
          }}
          onPointerUp={release}
          onPointerCancel={release}
          onContextMenu={(e) => e.preventDefault()}
          disabled={recState === "transcribing"}
          aria-label={micLabel}
        >
          <span className="mic-icon" aria-hidden>
            <svg viewBox="0 0 24 24" width="34" height="34" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="9" y="2" width="6" height="12" rx="3" />
              <path d="M5 10a7 7 0 0 0 14 0" />
              <path d="M12 17v4" />
            </svg>
          </span>
        </button>
        <div className="voice-status">
          <div className="voice-status-line">
            <strong>{micLabel}</strong>
            {recording && <span className="trans">{seconds(elapsed)}</span>}
            {!recording && lastTranscribeMs !== undefined && recState === "idle" && (
              <span className="trans">前回の認識 {seconds(lastTranscribeMs)}</span>
            )}
          </div>
          <div className="level-meter" aria-hidden>
            <div className="level-fill" style={{ width: `${Math.round(level * 100)}%` }} />
          </div>
          <div className="voice-keys">
            <kbd>Space</kbd> 長押しで話す／短く押すと次に押すまで録音 · <kbd>Enter</kbd> 送信 · <kbd>Esc</kbd> 録音を破棄・回答を止める · <kbd>Backspace</kbd> 欄を消す
          </div>
        </div>
      </div>

      <div className="voice-draft">
        <textarea
          ref={textareaRef}
          className="query-input"
          value={draft}
          rows={2}
          placeholder="話した質問がここに入ります。直してから Enter で送信（Shift+Enter で改行）"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
              textareaRef.current?.blur();
            }
          }}
        />
        <div className="voice-draft-actions">
          <button className="primary" onClick={() => send()} disabled={!draft.trim()}>
            送信
          </button>
          {busy && (
            <button className="ghost" onClick={stopAnswer}>
              止める
            </button>
          )}
        </div>
      </div>

      {error && <div className="error">{error}</div>}

      {current && (
        <PassageMapContext.Provider value={passageMap}>
          <section className="result voice-result">
            <div className="answer-card">
              <div className="answer-head">
                <h2>{current.question}</h2>
              </div>
              <div className="voice-timing">
                {current.timing.transcribeMs !== undefined && <span className="trans">認識 {seconds(current.timing.transcribeMs)}</span>}
                <span className="trans">検索語 {seconds(current.timing.rewriteMs)}</span>
                <span className="trans">検索 {seconds(current.timing.searchMs)}</span>
                <span className="trans">最初の文字 {seconds(current.timing.firstTokenMs)}</span>
                <span className="trans">合計 {seconds(current.timing.totalMs)}</span>
                {current.model && <span className="trans" title={current.model}>{modelLabel(current.model)}</span>}
                {current.enQuery && current.enQuery !== current.question && (
                  <span className="trans" title="段落の検索に使った英語の検索語">EN: {current.enQuery}</span>
                )}
              </div>
              {current.status === "searching" && <div className="voice-wait">文献を検索中…</div>}
              {current.answer && <MarkdownText className="answer-text" text={current.answer} cite />}
              {current.status === "answering" && !current.answer && <div className="voice-wait">回答を作成中…</div>}
              {current.status === "stopped" && <div className="saved-note">止めました</div>}
              {current.status === "error" && <div className="error">{current.error}</div>}
            </div>
            {current.sources.length > 0 && (
              <details className="voice-sources" open={false}>
                <summary>
                  根拠の段落 {current.sources.length} 件
                  {current.status === "done" ? ` · 引用 ${current.sources.filter((s) => s.cited).length} 件` : ""}
                </summary>
                <div className="sources">
                  {current.sources.map((source) => (
                    <CorpusSourceCard
                      key={source.n}
                      source={source}
                      flash={flash === source.n}
                      onPreview={() =>
                        onPreview(source.articleId, {
                          section: source.section,
                          subsection: source.subsection,
                          paragraphIndex: source.paragraphIndex,
                          text: source.text,
                        })
                      }
                    />
                  ))}
                </div>
              </details>
            )}
          </section>
        </PassageMapContext.Provider>
      )}

      {history.length > 0 && (
        <section className="voice-history">
          <h3>これまでの質問</h3>
          {history.map((turn) => (
            <details key={turn.id} className="voice-history-item">
              <summary>
                {turn.question}
                <span className="trans">{seconds(turn.timing.totalMs)}</span>
              </summary>
              <PassageMapContext.Provider
                value={{ sources: new Map(turn.sources.map((s) => [s.n, s])), authorYear: authorYearMap(turn.sources) }}
              >
                <MarkdownText className="answer-text" text={turn.answer} cite />
              </PassageMapContext.Provider>
            </details>
          ))}
        </section>
      )}

      <details className="voice-terms">
        <summary>音声認識の用語辞書（{terms.length} 語を追加中）</summary>
        <p className="trans">
          誤認識しやすい語を 1 行に 1 つ（または読点区切り）で足すと、認識がその表記に寄ります。ポストレス牽引の基本用語は最初から入っています。
        </p>
        <textarea value={termsText} rows={4} onChange={(e) => setTermsText(e.target.value)} placeholder={"例:\nキャプスロトミー\nHAGL 病変"} />
      </details>
    </section>
  );
}
