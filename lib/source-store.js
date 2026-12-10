const fs = require("node:fs/promises");
const path = require("node:path");
const { createIndex, createNavigationIndex, applyTextChanges } = require("./finder");
const { scanSourceLines } = require("./lexer");
const { canonicalUri, uriPath, fileIdentity } = require("./source-resolver");

const INPUT_EXTENSIONS = new Set([".dat", ".gra", ".grb", ".results"]);
const MAX_INPUT_BYTES = 32 * 1024 * 1024;

function nulBytesAreQuoted(text) {
  let nul = text.indexOf("\0");
  if (nul === -1) return true;

  // CADINP quoted fields can contain NULs, for example in generated SPTP TYPE records.
  for (const { start, end, tokens } of scanSourceLines(text, text.lastIndexOf("\0"))) {
    if (nul >= end) continue;
    for (const { type, incomplete, literalStart, literalEnd } of tokens) {
      if (type !== "string" || incomplete !== false) continue;
      while (nul >= start + literalStart && nul < start + literalEnd)
        nul = text.indexOf("\0", nul + 1);
    }
    if (nul !== -1 && nul < end) return false;
  }
  return true;
}

// Lookup uses file identity while each entry keeps the URI used in LSP responses.
class FileIdentityMap extends Map {
  get(uri) {
    return super.get(fileIdentity(uri));
  }

  has(uri) {
    return super.has(fileIdentity(uri));
  }

  set(uri, value) {
    return super.set(fileIdentity(uri), value);
  }

  delete(uri) {
    return super.delete(fileIdentity(uri));
  }
}

/** Owns source generations, bounded disk decoding and open-buffer indexes. */
class SourceStore {
  constructor(project, options = {}) {
    this.project = project;
    this.documents = new FileIdentityMap();
    this.documentEpochs = new Map();
    this.skippedInputs = new FileIdentityMap();
    this.onSkippedInput = options.onSkippedInput || (() => {});
    this.onIndexedInput = options.onIndexedInput || (() => {});
    this.indexedInputs = 0;
    this.stopped = false;
  }

  epoch(uri) {
    return this.documentEpochs.get(fileIdentity(uri)) || 0;
  }

  touchDocument(uri) {
    const key = fileIdentity(uri);
    const next = this.epoch(uri) + 1;
    this.documentEpochs.set(key, next);
  }

  snapshot(entry) {
    return Object.freeze({
      uri: entry.uri,
      text: entry.text,
      version: entry.version,
      epoch: this.epoch(entry.uri),
    });
  }

  snapshots() {
    return new Map([...this.documents].map(([key, entry]) => [key, this.snapshot(entry)]));
  }

  makeDocument(uri, text, version = 0, open = false) {
    if (this.stopped) return null;
    const filePath = uriPath(uri);
    if (filePath && path.extname(filePath).toLowerCase() === ".def") return null;
    const target = this.project.targetFor(uri, { scopePrefix: uri });
    const entry = {
      uri,
      text,
      version,
      open,
      target,
    };
    entry.index = this.indexDocument(entry);
    this.documents.set(uri, entry);
    this.touchDocument(uri);
    this.project.invalidate(entry.uri);
    return entry;
  }

  skipInput(uri) {
    if (this.stopped) return;
    const reason = `Language services are disabled for inputs larger than ${MAX_INPUT_BYTES / (1024 * 1024)} MiB.`;
    if (!this.skippedInputs.has(uri)) this.onSkippedInput(uri, reason);
    this.skippedInputs.set(uri, reason);
  }

  indexDocument(document) {
    if (Buffer.byteLength(document.text, "utf8") > MAX_INPUT_BYTES) {
      this.skipInput(document.uri);
      const index = createIndex("", document.target);
      index.contextAt = () => null;
      return index;
    }
    this.skippedInputs.delete(document.uri);
    return document.open
      ? createIndex(document.text, document.target)
      : createNavigationIndex(document.text, document.target);
  }

  async readInput(uri) {
    const filePath = uriPath(uri);
    if (!filePath || path.extname(filePath).toLowerCase() === ".def") return null;
    try {
      const file = await fs.open(filePath, "r");
      try {
        const stats = await file.stat();
        if (this.stopped) return null;
        if (stats.size > MAX_INPUT_BYTES) {
          if (!this.documents.get(uri)?.open) this.skipInput(uri);
          return null;
        }
        const decoder = new TextDecoder(this.project.settings.encoding, { fatal: true });
        const buffer = Buffer.alloc(64 * 1024);
        const chunks = [];
        let size = 0;
        while (true) {
          const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
          if (this.stopped) return null;
          if (!bytesRead) break;
          size += bytesRead;
          if (size > MAX_INPUT_BYTES) {
            if (!this.documents.get(uri)?.open) this.skipInput(uri);
            return null;
          }
          const bytes = buffer.subarray(0, bytesRead);
          chunks.push(decoder.decode(bytes, { stream: true }));
        }
        chunks.push(decoder.decode());
        const text = chunks.join("");
        if (!nulBytesAreQuoted(text)) return null;
        if (!this.documents.get(uri)?.open) this.skippedInputs.delete(uri);
        return text;
      } finally {
        await file.close();
      }
    } catch (error) {
      if (
        [
          "ENOENT",
          "ENOTDIR",
          "EACCES",
          "EPERM",
          "EISDIR",
          "ERR_ENCODING_INVALID_ENCODED_DATA",
        ].includes(error.code)
      )
        return null;
      throw error;
    }
  }

  async loadDocument(uri) {
    while (!this.stopped) {
      const existing = this.documents.get(uri);
      if (existing) return existing;
      const epoch = this.epoch(uri);
      const text = await this.project.readInput(uri);
      if (this.stopped) return null;
      // A client buffer opened during the disk read always wins. A watched
      // change or close invalidates the older read even if no entry exists.
      const current = this.documents.get(uri);
      if (current) return current;
      if (epoch !== this.epoch(uri)) continue;
      return text === null ? null : this.makeDocument(uri, text);
    }
    return null;
  }

  async scanDirectory(directory) {
    if (this.stopped) return;
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) return;
      throw error;
    }
    for (const entry of entries) {
      if (this.stopped) return;
      if (!entry.isFile() || !INPUT_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
        continue;
      const document = await this.loadDocument(canonicalUri(path.join(directory, entry.name)));
      if (document && !this.stopped) this.onIndexedInput(++this.indexedInputs);
    }
  }

  open(document) {
    return this.makeDocument(document.uri, document.text, document.version, true);
  }

  change(uri, changes, version) {
    const document = this.documents.get(uri);
    if (!document?.open || version <= document.version) return;
    const text = applyTextChanges(document.text, changes);
    if (this.skippedInputs.has(uri) || Buffer.byteLength(text, "utf8") > MAX_INPUT_BYTES) {
      // Apply LSP ranges to the real buffer even while its full index is disabled.
      document.text = text;
      document.index = this.indexDocument(document);
    } else {
      // The size guard already applied the ordered ranges; index that snapshot.
      document.index.applyChanges(changes, version, text);
      document.text = document.index.text;
    }
    document.version = version;
    this.project.invalidate(uri);
  }

  async close(uri) {
    this.touchDocument(uri);
    this.documents.delete(uri);
    this.project.invalidate(uri);
    return this.loadDocument(uri);
  }

  dispose() {
    this.stopped = true;
    this.documents.clear();
    this.documentEpochs.clear();
    this.skippedInputs.clear();
  }
}

module.exports = { SourceStore, MAX_INPUT_BYTES };
