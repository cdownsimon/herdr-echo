import { visibleExec } from "./hig-ui.js";
import { v_flex, Editor } from "gpui-base";
import { appHome, readTextFile } from "herdr";
import { viewerRead } from "./files/viewer-reads.js";
import { viewable } from "./files/model.js";
import { parseNotebook } from "./notebook.js";
import { NotebookPreview } from "./notebook-preview.js";
import { PreviewLoading, PreviewNotice } from "./views/ui.js";

export const notebookFileKey = (file) =>
  JSON.stringify([file?.on ?? null, file?.root ?? null, file?.path ?? null]);

export const canReadNotebook = (file) =>
  Boolean(file && !file.on && /\.(py|ipynb)$/i.test(file.path));

const READER = () => `${appHome()}/mods/echo-files/read_notebook.py`;
const IPYNB = /\.ipynb$/i;
const missingReader = (error) =>
  /cannot start python3|program not found|(?:ENOENT|No such file).*python3/i.test(String(error));

async function readLocal(file, source = false, envelopeVersion = null) {
  let result;
  const args = [READER(), file.path];
  if (source) args.push("--source");
  else if (envelopeVersion !== null) {
    args.push("--envelope");
    if (envelopeVersion) args.push(envelopeVersion);
  }
  try {
    result = await visibleExec("python3", args, { timeout: 10000 });
  } catch (error) {
    if (!missingReader(error)) throw error;
    const text = await readTextFile(file.path, { on: null });
    if (text === null) throw new Error("This file is no longer available.");
    if (!source) return envelopeVersion !== null ? { same: false, version: "", text } : text;
    const shown = viewable(text);
    if (shown.problem) throw new Error(shown.problem);
    return shown.text;
  }
  if (result.code !== 0) throw new Error(result.stderr.trim() || "This notebook cannot be read.");
  if (envelopeVersion !== null) {
    try {
      const parsed = JSON.parse(result.stdout);
      if (parsed && typeof parsed === "object" && ("same" in parsed || "text" in parsed)) {
        return parsed;
      }
    } catch {}
    return { same: false, version: "", text: result.stdout };
  }
  return result.stdout;
}

export const notebookMethods = {
  resetNotebook() {
    this.notebookGeneration = (this.notebookGeneration ?? 0) + 1;
    this.invalidateNotebookSource();
    this.reading = false;
    this.diffing = false;
    this.clearPreviewSelections?.();
    this.notebookPreview?.close();
    this.notebookPreview = null;
    this.notebookCandidate = Boolean(this.file && !this.file.on && IPYNB.test(this.file.path));
    this.notebookTransport = undefined;
    this.notebookPollVersion = null;
    this.notebookProblem = null;
  },

  invalidateNotebookSource() {
    this.notebookSourceGeneration = (this.notebookSourceGeneration ?? 0) + 1;
    this.notebookSourceReading = false;
    this.notebookSourceCode?.release();
    this.notebookSourceCode = null;
    this.notebookSourceText = null;
    this.notebookSourceFor = undefined;
    this.notebookSourceError = null;
  },

  readNotebook(cx, options = {}) {
    const file = this.file;
    if (!file || this.reading || this.notebookClosed) return;
    if (this.isUnverifiedLocalLink?.()) return this.readFile?.(cx, options);
    const useEnvelope = Boolean(options?.poll) && this.notebookTransport !== undefined && !this.notebookProblem && !this.problem;
    const knownVersion = useEnvelope ? (this.notebookPollVersion ?? "") : null;
    const generation = this.notebookGeneration;
    const key = notebookFileKey(file);
    const token = {};
    const current = () =>
      this.notebookGeneration === generation &&
      notebookFileKey(this.file) === key &&
      !this.notebookClosed;
    this.reading = token;
    cx.spawn(async (cx) => {
      try {
        const raw = await viewerRead(this, file, "notebook", () => readLocal(file, false, knownVersion));
        if (!current()) return;
        if (useEnvelope && raw && typeof raw === "object") {
          if (raw.version) this.notebookPollVersion = raw.version;
          if (raw.same === true) {
            // File mtime/size/inode are byte-identical on disk: skip JSON parsing & source re-read!
            return;
          }
        }
        const text = useEnvelope && raw && typeof raw === "object" ? raw.text : raw;
        if (!useEnvelope) this.notebookPollVersion = null;
        if (text === this.notebookTransport && !this.notebookProblem && !this.problem) {
          if (this.notebookCandidate && this.notebookView() === "source") this.readNotebookSource(cx, true);
          return;
        }
        const notebook = parseNotebook(text, file.path);
        if (notebook.format === "Python source") {
          this.notebookCandidate = false;
          this.notebookProblem = null;
          this.notebookPreview?.close();
          this.notebookPreview = null;
          const shown = viewable(text);
          if (shown.problem) {
            this.problem = shown.problem;
            this.text = undefined;
            this.code?.release();
            this.code = null;
          } else if (shown.text !== this.text) {
            this.problem = null;
            this.text = shown.text;
            if (!this.gutterOn) {
              if (this.code) this.code.set_value(shown.text);
              else this.code = this.newCode(file, shown.text);
            }
          }
        } else {
          const preview = new NotebookPreview(notebook, {
            onSelectionChange: (key, sel, nextCx) => this.handlePreviewSelection?.(key, sel, nextCx),
          });
          try {
            preview.init(cx);
          } catch (error) {
            preview.close();
            throw error;
          }
          this.notebookCandidate = true;
          this.notebookProblem = null;
          this.clearPreviewSelections?.();
          this.notebookPreview?.close();
          this.notebookPreview = preview;
          this.problem = null;
          this.text = undefined;
          this.code?.release();
          this.code = null;
          this.hunks = [];
          this.openHunks = new Set();
          this.openHunksVersion = (this.openHunksVersion ?? 0) + 1;
        }
        this.notebookTransport = text;
        this.invalidateNotebookSource();
        if (!IPYNB.test(file.path)) {
          const shown = viewable(text);
          this.notebookSourceText = shown.text ?? null;
          this.notebookSourceFor = text;
        }
        if (this.notebookCandidate && this.notebookView() === "source") this.readNotebookSource(cx);
        cx.notify();
      } catch (error) {
        if (!current()) return;
        this.notebookPreview?.close();
        this.notebookPreview = null;
        this.notebookTransport = undefined;
        this.notebookPollVersion = null;
        this.invalidateNotebookSource();
        this.notebookCandidate = IPYNB.test(file.path) || this.notebookCandidate;
        const message = String(error.message ?? error);
        this.notebookProblem = this.notebookCandidate ? message : null;
        this.problem = this.notebookCandidate ? null : message;
        this.text = undefined;
        this.code?.release();
        this.code = null;
        if (this.notebookCandidate && this.notebookView() === "source") this.readNotebookSource(cx, true);
        cx.notify();
      } finally {
        if (this.reading === token) this.reading = false;
      }
    });
  },

  readNotebookSource(cx, force = false) {
    const file = this.file;
    if (!file || !this.notebookCandidate || this.notebookClosed) return;
    if (this.isUnverifiedLocalLink?.()) return;
    const cached =
      typeof this.notebookSourceText === "string" &&
      this.notebookSourceFor === this.notebookTransport;
    if (cached && (!IPYNB.test(file.path) || !force)) {
      if (!this.notebookSourceCode)
        this.notebookSourceCode = this.newCode(file, this.notebookSourceText, IPYNB.test(file.path) ? "json" : "py");
      return;
    }
    if (this.notebookSourceReading) return;
    const generation = this.notebookGeneration;
    const sourceGeneration = this.notebookSourceGeneration;
    const key = notebookFileKey(file);
    const token = {};
    const current = () =>
      this.notebookGeneration === generation &&
      this.notebookSourceGeneration === sourceGeneration &&
      this.notebookSourceReading === token &&
      notebookFileKey(this.file) === key &&
      !this.notebookClosed;
    this.notebookSourceReading = token;
    cx.spawn(async (cx) => {
      try {
        const text = await viewerRead(this, file, "notebook-source", () => readLocal(file, true));
        if (!current()) return;
        const changed = this.notebookSourceText !== text || !this.notebookSourceCode;
        const hadError = Boolean(this.notebookSourceError);
        if (changed) {
          const next = this.newCode(file, text, IPYNB.test(file.path) ? "json" : "py");
          this.notebookSourceCode?.release();
          this.notebookSourceCode = next;
        }
        this.notebookSourceText = text;
        this.notebookSourceFor = this.notebookTransport;
        this.notebookSourceError = null;
        if (hadError || changed) cx.notify();
      } catch (error) {
        if (!current()) return;
        this.notebookSourceError = String(error.message ?? error);
        cx.notify();
      } finally {
        if (this.notebookSourceReading === token) this.notebookSourceReading = false;
      }
    });
  },

  notebookView() {
    return this.viewerEntry()?.notebookView ?? "notebook";
  },

  setNotebookView(view, cx) {
    if (this.isClosed || this.notebookClosed || this.isUnverifiedLocalLink?.()) return;
    this.clearPreviewSelections?.();
    this.setViewer(this.viewerId, { notebookView: view });
    if (view === "source") this.readNotebookSource(cx, true);
    cx.notify();
  },

  notebookBody(cx) {
    if (this.notebookView() === "source") {
      if (this.notebookSourceError) {
        return PreviewNotice({
          id: "notebook-source-error",
          tone: "error",
          title: "Unable to Read Notebook Source",
          body: this.notebookSourceError,
        });
      }
      if (this.notebookSourceCode)
        return v_flex().flex_1().min_h(0).min_w(0).child(Editor.new(this.notebookSourceCode).flex_1().min_h(0).min_w(0));
      return PreviewLoading("Loading…");
    }
    if (this.notebookProblem) {
      return PreviewNotice({
        id: "notebook-error",
        tone: "error",
        title: "Unable to Preview Notebook",
        body: this.notebookProblem,
        actions: [
          {
            id: "notebook-view-source",
            label: "View Source",
            primary: true,
            onClick: (nextCx) => this.setNotebookView("source", nextCx),
          },
        ],
      });
    }
    if (this.notebookPreview) return v_flex().flex_1().min_h(0).min_w(0).child(this.notebookPreview.root);
    return PreviewLoading("Loading…");
  },
};
