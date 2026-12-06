/**
 * ah3 browser storage adapter, run only in an app-owned, same-origin bootstrap
 * document before the editor loads. No workbench internals or prototypes change.
 * Keep this function self-contained: Electron sends its source to Chromium.
 */
async function editorLayoutPage(input) {
  const prefix = 'vscode-web-state-db-';
  const marker = 'agentHub.layout.v1';
  const ownerKey = 'agentHub.layout.owner.v1';
  const sidebar = 'workbench.sideBar.hidden';
  const pins = 'workbench.panel.pinnedPanels';
  const targets = '__$__targetStorageMarker';
  const profileKeys = [pins, marker];
  const workspaceKeys = [sidebar, marker];
  const defaults = [
    ['terminal', true],
    ['workbench.panel.markers', true],
    ['workbench.view.extension.agentHubCI', true],
    ['workbench.panel.output', false],
    ['workbench.panel.repl', false],
    ['~remote.forwardedPortsContainer', false],
  ].map(([id, pinned], order) => ({ id, pinned, visible: true, order }));
  const hash = (s) => {
    let h = 149417;
    for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
    return h.toString(16);
  };
  const url = new URL(input.url);
  const workspace = url.searchParams.get('workspace');
  if (url.origin !== location.origin || !workspace?.startsWith('/')) {
    throw new Error('Unrecognized editor workspace URL; layout left unchanged.');
  }
  // URI.toString() encoding used by ah3's WorkspaceProvider and workspaceIdentifier.
  const uriPath = workspace
    .replace(/^\/([A-Z]):/, (_, drive) => '/' + drive.toLowerCase() + ':')
    .split('/')
    .map((part) =>
      encodeURIComponent(part).replace(
        /[!'()*]/g,
        (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
      ),
    )
    .join('/');
  const workspaceDb =
    prefix +
    hash('vscode-remote://' + url.host + uriPath) +
    '-' +
    hash(url.pathname.replace(/\/$/, ''));
  const databases = await indexedDB.databases();
  const profiles = [
    prefix + 'global',
    ...Object.keys(input.saved || {})
      .filter((k) => k.startsWith('global-') && k !== 'global-shared')
      .map((k) => prefix + k),
    ...databases
      .map((d) => d.name)
      .filter((n) => n?.startsWith(prefix + 'global-') && n !== prefix + 'global-shared'),
  ];
  const result = {};
  const diagnostics = [];
  for (const name of [...new Set([...profiles, workspaceDb])]) {
    const isWorkspace = name === workspaceDb;
    const key = isWorkspace ? 'workspace' : name.slice(prefix.length);
    const allowed = isWorkspace ? workspaceKeys : profileKeys;
    if (input.op === 'read' && !databases.some((d) => d.name === name)) continue;
    const db = await new Promise((resolve, reject) => {
      let cancelled = false;
      const fail = (error) => {
        cancelled = true;
        clearTimeout(timeout);
        reject(error);
      };
      const timeout = setTimeout(
        () => fail(new Error('Editor layout database timed out. Close Code views and retry.')),
        5000,
      );
      const req = indexedDB.open(name);
      req.onupgradeneeded = () => {
        if (cancelled) req.transaction.abort();
        else req.result.createObjectStore('ItemTable');
      };
      req.onsuccess = () => {
        clearTimeout(timeout);
        if (cancelled) req.result.close();
        else resolve(req.result);
      };
      req.onerror = () => fail(req.error);
      req.onblocked = () =>
        fail(new Error('Editor layout database is busy. Close Code views and retry.'));
    });
    try {
      if (!db.objectStoreNames.contains('ItemTable') || db.version !== 1) {
        diagnostics.push(`${key}: unknown storage schema; unchanged`);
        continue;
      }
      result[key] = await new Promise((resolve, reject) => {
        const writable = input.op === 'initialize' && (isWorkspace || input.profileWritable);
        // Initialization may revoke only our ownership metadata even while a
        // sibling editor is live. Actual layout writes still require writable.
        const tx = db.transaction(
          'ItemTable',
          input.op === 'initialize' ? 'readwrite' : 'readonly',
        );
        const store = tx.objectStore('ItemTable');
        const requests = [...allowed, ownerKey, ...(writable ? [targets] : [])].map((key) => ({
          key,
          value: store.get(key),
          exists: store.getKey(key),
        }));
        let selected = {};
        requests[requests.length - 1].exists.onsuccess = () => {
          const values = Object.fromEntries(
            requests
              .filter((r) => r.exists.result !== undefined)
              .map((r) => [r.key, r.value.result]),
          );
          selected = Object.fromEntries(
            allowed.filter((k) => Object.hasOwn(values, k)).map((k) => [k, values[k]]),
          );
          // An initializer marker proves a version, never which Hub/folder owned
          // this dynamically allocated origin. Claim only absent layout state.
          const owner = isWorkspace ? input.workspaceOwner : input.profileOwner;
          const owned = typeof owner === 'string' && values[ownerKey] === owner;
          const unclaimed = !Object.hasOwn(values, ownerKey) && Object.keys(selected).length === 0;
          if (!owned && !(writable && unclaimed && typeof owner === 'string')) {
            // Once another identity can write this origin, the old owner is no
            // longer proven either. Persist that ambiguity across A -> B -> A.
            if (
              input.op === 'initialize' &&
              typeof owner === 'string' &&
              /^[a-f0-9]{64}$/.test(values[ownerKey] ?? '') &&
              !owned
            ) {
              store.put('ambiguous', ownerKey);
            }
            diagnostics.push(
              `${key}: layout ownership is unknown or belongs to another identity; unchanged and not checkpointed. Reopen on a fresh origin to restore this identity's checkpoint.`,
            );
            selected = null;
            return;
          }
          if (!writable) return;
          try {
            const valid = (state) => {
              for (const [k, v] of Object.entries(state)) {
                if (!allowed.includes(k) || typeof v !== 'string')
                  throw new Error('unknown layout record');
                if (k === marker && v !== '1') throw new Error('unknown initializer version');
                if (k === sidebar && v !== 'true' && v !== 'false')
                  throw new Error('invalid sidebar state');
                if (k === pins) {
                  const list = JSON.parse(v);
                  if (
                    !Array.isArray(list) ||
                    list.some(
                      (p) =>
                        !p ||
                        typeof p.id !== 'string' ||
                        typeof p.pinned !== 'boolean' ||
                        typeof p.visible !== 'boolean' ||
                        (p.order !== undefined && !Number.isFinite(p.order)),
                    ) ||
                    new Set(list.map((p) => p.id)).size !== list.length
                  )
                    throw new Error('invalid panel state');
                }
              }
            };
            valid(selected);
            if (selected[marker]) return;
            const saved = input.saved?.[key];
            if (saved) valid(saved);
            // Existing state always wins. A saved false / default-looking pin list
            // has no provenance: it might be an explicit choice. Do not guess.
            const changes = {};
            if (saved)
              for (const [k, v] of Object.entries(saved))
                if (!Object.hasOwn(values, k)) changes[k] = v;
            const combined = { ...changes, ...selected };
            if (isWorkspace) {
              if (!Object.hasOwn(combined, sidebar)) changes[sidebar] = 'true';
            } else if (!Object.hasOwn(combined, pins)) {
              changes[pins] = JSON.stringify(defaults);
            }
            changes[marker] = '1';
            if (!owned) changes[ownerKey] = owner;
            const targetMap = values[targets] === undefined ? {} : JSON.parse(values[targets]);
            if (
              !targetMap ||
              typeof targetMap !== 'object' ||
              Array.isArray(targetMap) ||
              Object.values(targetMap).some((v) => v !== 0 && v !== 1)
            )
              throw new Error('invalid storage targets');
            for (const [k, v] of Object.entries(changes)) {
              store.put(v, k);
              targetMap[k] = k === pins ? 0 : 1;
            }
            store.put(JSON.stringify(targetMap), targets);
            selected = Object.fromEntries(
              allowed
                .filter((k) => Object.hasOwn(changes, k) || Object.hasOwn(selected, k))
                .map((k) => [k, changes[k] ?? selected[k]]),
            );
          } catch (err) {
            selected = null;
            diagnostics.push(
              `${key}: ${err.message}; unchanged. Close Code views, repair the saved state and retry.`,
            );
          }
        };
        tx.oncomplete = () => resolve(selected);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Layout transaction aborted'));
      });
      if (result[key] === null) delete result[key];
    } finally {
      db.close();
    }
  }
  return { records: result, diagnostics, workspaceDb };
}
module.exports = { editorLayoutPage };
