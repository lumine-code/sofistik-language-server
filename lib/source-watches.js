const { DidChangeWatchedFilesNotification } = require("vscode-languageserver/node");
const { fileIdentity, uriPath } = require("./source-resolver");

const WORKSPACE = Symbol("workspace watch");

function literalGlobPath(filePath) {
  return filePath.replaceAll("\\", "/").replace(/[?*{}[\]]/g, "\\$&");
}

/** Owns LSP registrations for the workspace and every live analysis dependency. */
class SourceWatches {
  constructor(connection) {
    this.connection = connection;
    this.byRoot = new Map();
    this.watches = new Map();
    this.stopped = false;
  }

  watchWorkspace(pattern) {
    if (!this.stopped) this.watch(WORKSPACE, pattern);
  }

  get workspaceReadyAt() {
    return this.watches.get(WORKSPACE)?.readyAt;
  }

  readyAt(uri) {
    return this.watches.get(fileIdentity(uri))?.readyAt;
  }

  add(root, uri) {
    if (this.stopped) return null;
    const filePath = uriPath(uri);
    if (!filePath) return null;
    const rootKey = fileIdentity(root);
    const key = fileIdentity(uri);
    const dependencies = this.byRoot.get(rootKey) || new Set();
    this.byRoot.set(rootKey, dependencies);
    const watch = this.watch(key, literalGlobPath(filePath));
    if (!dependencies.has(key)) {
      dependencies.add(key);
      watch.references++;
    }
    return key;
  }

  replace(root, uris) {
    if (this.stopped) return;
    const rootKey = fileIdentity(root);
    const previous = this.byRoot.get(rootKey);
    const next = new Set();
    for (const uri of uris) {
      const key = this.add(root, uri);
      if (key !== null) next.add(key);
    }
    for (const key of previous || []) {
      if (next.has(key)) continue;
      const watch = this.watches.get(key);
      if (--watch.references === 0) this.unwatch(key);
    }
    if (next.size) this.byRoot.set(rootKey, next);
    else this.byRoot.delete(rootKey);
  }

  watch(key, pattern) {
    let watch = this.watches.get(key);
    if (!watch) {
      watch = { references: 0, pending: false, registration: null, readyAt: undefined };
      this.watches.set(key, watch);
    }
    if (!watch.registration && !watch.pending) {
      watch.pending = true;
      void this.register(key, watch, pattern);
    }
    return watch;
  }

  async register(key, watch, pattern) {
    try {
      const registration = await this.connection.client.register(
        DidChangeWatchedFilesNotification.type,
        { watchers: [{ globPattern: pattern, kind: 7 }] },
      );
      if (this.watches.get(key) !== watch) {
        registration.dispose();
        return;
      }
      watch.registration = registration;
      watch.readyAt = performance.now();
    } catch (error) {
      if (this.watches.get(key) === watch)
        this.connection.console.error(error.stack || error.message);
    } finally {
      watch.pending = false;
    }
  }

  unwatch(key) {
    const watch = this.watches.get(key);
    this.watches.delete(key);
    watch.registration?.dispose();
  }

  dispose() {
    this.stopped = true;
    for (const key of this.watches.keys()) this.unwatch(key);
    this.byRoot.clear();
  }
}

module.exports = { SourceWatches, literalGlobPath };
