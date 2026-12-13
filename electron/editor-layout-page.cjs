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
  // Hidden panel is the editor's own default; the panel opens on its default
  // container, which is the Terminal.
  const panel = 'workbench.panel.hidden';
  const pins = 'workbench.panel.pinnedPanels';
  const targets = '__$__targetStorageMarker';
  // Per-profile extension disables. ah3 keeps them in this origin-bound
  // database and removes the key when the list empties, so an absent key on an
  // owned database is reported as an empty list: re-enabling is a choice too.
  const disabled = 'extensionsIdentifiers/disabled';
  const profileKeys = [pins, marker, disabled];
  const workspaceKeys = [sidebar, panel, marker];
  const defaults = [
    ['terminal', true],
    ['workbench.panel.markers', true],
    ['workbench.view.extension.agentHubCI', true],
    ['workbench.panel.output', false],
    ['workbench.panel.repl', false],
    ['~remote.forwardedPortsContainer', false],
  ].map(([id, pinned], order) => ({ id, pinned, visible: true, order }));
  /** Throws on any layout record this adapter does not recognize. */
  const valid = (state, allowed) => {
    for (const [k, v] of Object.entries(state)) {
      if (!allowed.includes(k) || typeof v !== 'string') throw new Error('unknown layout record');
      if (k === marker && v !== '1') throw new Error('unknown initializer version');
      if (k === sidebar && v !== 'true' && v !== 'false') throw new Error('invalid sidebar state');
      if (k === panel && v !== 'true' && v !== 'false') throw new Error('invalid panel visibility');
      if (k === disabled) {
        const list = JSON.parse(v);
        if (
          !Array.isArray(list) ||
          list.some(
            (e) =>
              !e ||
              typeof e !== 'object' ||
              typeof e.id !== 'string' ||
              Object.keys(e).some((x) => x !== 'id' && x !== 'uuid') ||
              (e.uuid !== undefined && typeof e.uuid !== 'string'),
          )
        )
          throw new Error('invalid extension enablement state');
      }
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
  const workspaceUri = 'vscode-remote://' + url.host + uriPath;
  const workspaceDb = prefix + hash(workspaceUri) + '-' + hash(url.pathname.replace(/\/$/, ''));
  const result = {};
  const diagnostics = [];
  const named = await namedProfiles();
  const databases = await indexedDB.databases();
  const profiles = [
    prefix + 'global',
    ...Object.keys(input.saved || {})
      .filter((k) => k.startsWith('global-') && k !== 'global-shared')
      .map((k) => prefix + k),
    ...databases
      .map((d) => d.name)
      .filter((n) => n?.startsWith(prefix + 'global-') && n !== prefix + 'global-shared'),
    // Every defined profile gets its pin database claimed before first use.
    ...(named?.ids ?? []).map((id) => prefix + 'global-' + id),
  ];

  /**
   * Named profile definitions (`userDataProfiles`) and workspace selections
   * (`profileAssociations`, keyed by the origin-bearing workspace URI) live in
   * this origin's localStorage. Profile ids and file locations do not depend
   * on the origin, so a fresh origin can be given its identity's saved list and
   * this workspace's saved selection before the editor reads them.
   */
  async function namedProfiles() {
    const lsOwner = 'agentHub.profiles.owner.v1';
    const definitionsKey = 'userDataProfiles';
    const associationsKey = 'profileAssociations';
    const defaultId = '__default__profile__';
    const owner = input.profileOwner;
    const current = {
      owner: localStorage.getItem(lsOwner),
      definitions: localStorage.getItem(definitionsKey),
      associations: localStorage.getItem(associationsKey),
    };
    const owned = typeof owner === 'string' && current.owner === owner;
    const unclaimed =
      current.owner === null && current.definitions === null && current.associations === null;
    const writable = input.op === 'initialize' && input.profileWritable;
    if (!owned && !(writable && unclaimed && typeof owner === 'string')) {
      if (
        input.op === 'initialize' &&
        typeof owner === 'string' &&
        /^[a-f0-9]{64}$/.test(current.owner ?? '')
      ) {
        localStorage.setItem(lsOwner, 'ambiguous');
      }
      if (!unclaimed)
        diagnostics.push(
          'profiles: named profiles on this origin have no proven Agent Hub owner (saved before profile persistence, or by another folder); unchanged and not checkpointed. Their settings and extensions remain in the editor user-data profiles folder. Close Code views and restart Agent Hub to open on a fresh origin with the saved profiles.',
        );
      return null;
    }
    const ids = (text) => {
      const list = JSON.parse(text);
      if (!Array.isArray(list)) throw new Error('profile list is not an array');
      const found = list.map((p) => {
        const loc = p?.location;
        if (
          !p ||
          typeof p !== 'object' ||
          Object.keys(p).some(
            (k) => !['location', 'name', 'icon', 'useDefaultFlags'].includes(k),
          ) ||
          typeof p.name !== 'string' ||
          !p.name.trim() ||
          (p.icon !== undefined && typeof p.icon !== 'string') ||
          (p.useDefaultFlags !== undefined &&
            (!p.useDefaultFlags ||
              typeof p.useDefaultFlags !== 'object' ||
              Object.values(p.useDefaultFlags).some((v) => typeof v !== 'boolean'))) ||
          !loc ||
          typeof loc !== 'object' ||
          Object.keys(loc).some(
            (k) => !['$mid', 'fsPath', '_sep', 'external', 'path', 'scheme'].includes(k),
          ) ||
          loc.$mid !== 1 ||
          loc.scheme !== 'vscode-remote' ||
          typeof loc.path !== 'string' ||
          !/\/User\/profiles\/[\w-]+$/.test(loc.path)
        )
          throw new Error('unknown profile definition');
        return loc.path.split('/').pop();
      });
      if (new Set(found).size !== found.length) throw new Error('duplicate profile id');
      return found;
    };
    const parseAssociations = (text) => {
      const value = JSON.parse(text);
      const map = (m) =>
        m === undefined ||
        (m &&
          typeof m === 'object' &&
          !Array.isArray(m) &&
          Object.values(m).every((v) => typeof v === 'string'));
      if (
        !value ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        !map(value.workspaces) ||
        !map(value.emptyWindows)
      )
        throw new Error('unknown profile associations');
      return value;
    };
    let definitions = current.definitions;
    let associations;
    let known;
    try {
      known = definitions === null ? [] : ids(definitions);
      associations =
        current.associations === null ? undefined : parseAssociations(current.associations);
      if (input.savedDefinitions !== undefined) ids(input.savedDefinitions);
    } catch (err) {
      diagnostics.push(
        `profiles: ${err.message}; unchanged and not checkpointed. Close Code views, repair the saved state and retry.`,
      );
      return null;
    }
    let selected = associations?.workspaces?.[workspaceUri];
    const saved = input.savedSelection;
    let selectionSkipped = false;
    if (writable) {
      // Existing records on a proven origin win; only absent state is restored.
      if (!owned) localStorage.setItem(lsOwner, owner);
      if (definitions === null && input.savedDefinitions !== undefined) {
        definitions = input.savedDefinitions;
        known = ids(definitions);
        localStorage.setItem(definitionsKey, definitions);
      }
      if (selected === undefined && typeof saved === 'string') {
        if (saved === defaultId || known.includes(saved)) {
          associations ??= { workspaces: {}, emptyWindows: {} };
          associations.workspaces = { ...associations.workspaces, [workspaceUri]: saved };
          localStorage.setItem(associationsKey, JSON.stringify(associations));
          selected = saved;
        } else {
          diagnostics.push(
            'profiles: the saved profile for this workspace is no longer defined; the editor opens with its default profile.',
          );
        }
      }
    } else if (input.op === 'initialize' && selected === undefined && typeof saved === 'string') {
      // A live editor on this origin caches the list and associations and
      // writes its cached copy back on its next profile change. ah3 keeps
      // same-origin tabs consistent by posting on this channel; an empty change
      // makes each live editor drop its cache and re-read storage. Only this
      // workspace's own entry is added, and it is confirmed after the notice.
      if (saved !== defaultId && !known.includes(saved)) {
        diagnostics.push(
          'profiles: the saved profile for this workspace is no longer defined; the editor opens with its default profile.',
        );
      } else {
        for (let attempt = 0; attempt < 3 && selected === undefined; attempt++) {
          const text = localStorage.getItem(associationsKey);
          let latest;
          try {
            latest = text === null ? { workspaces: {}, emptyWindows: {} } : parseAssociations(text);
          } catch {
            break;
          }
          latest.workspaces = { ...latest.workspaces, [workspaceUri]: saved };
          localStorage.setItem(associationsKey, JSON.stringify(latest));
          if (typeof BroadcastChannel === 'function') {
            const channel = new BroadcastChannel('userDataProfiles.changes');
            channel.postMessage({ added: [], removed: [], updated: [] });
            channel.close();
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
          try {
            const now = parseAssociations(localStorage.getItem(associationsKey) ?? '{}');
            if (now.workspaces?.[workspaceUri] === saved) selected = saved;
          } catch {
            break;
          }
        }
        if (selected === undefined) {
          selectionSkipped = true;
          diagnostics.push(
            'profiles: another editor on this folder kept replacing the profile list, so this workspace opens with the default profile; its saved profile is kept and restored when it reopens.',
          );
        }
      }
    }
    if (definitions !== null) result.definitions = { [definitionsKey]: definitions };
    // A missing association is unknown, not a choice: a sibling editor's cached
    // write can drop it. Only a present association is checkpointed.
    if (typeof selected === 'string' && (selected === defaultId || /^[\w-]+$/.test(selected)))
      result.selection = { profile: selected };
    return { ids: known, owned: true, selectionSkipped };
  }
  /**
   * Layout for a named profile's database that does not exist yet. Only an
   * open that creates the database applies it, inside the upgrade transaction:
   * no editor has used the profile on this origin then, and none can read or
   * write it until that transaction commits. A profile created empty in a
   * running editor gets its database on first use, so this runs when the
   * editor announces the new profile (see below) and on each sample. A copied
   * profile gets its database, with the copied state, from the editor; that
   * database is never seeded. A writable bootstrap initializes every profile
   * database itself before the editor loads.
   */
  const seedFor = (name, key) => {
    const id = name.slice((prefix + 'global-').length);
    if (
      named?.owned !== true ||
      (input.op === 'initialize' && input.profileWritable) ||
      !name.startsWith(prefix + 'global-') ||
      !named.ids.includes(id)
    )
      return null;
    const saved = input.saved?.[key];
    try {
      if (saved) valid(saved, profileKeys);
    } catch (err) {
      diagnostics.push(
        `${key}: saved layout ${err.message}; the profile keeps the editor's defaults. Close Code views, repair editor-layout.json and retry.`,
      );
      return null;
    }
    const values = {};
    for (const [k, v] of Object.entries(saved ?? {}))
      if (!(k === disabled && v === '[]')) values[k] = v;
    values[pins] ??= JSON.stringify(defaults);
    values[marker] = '1';
    values[ownerKey] = input.profileOwner;
    values[targets] = JSON.stringify(
      Object.fromEntries(Object.keys(values).map((k) => [k, k === pins ? 0 : 1])),
    );
    return values;
  };
  for (const name of [...new Set([...profiles, workspaceDb])]) {
    const isWorkspace = name === workspaceDb;
    const key = isWorkspace ? 'workspace' : name.slice(prefix.length);
    const allowed = isWorkspace ? workspaceKeys : profileKeys;
    const exists = databases.some((d) => d.name === name);
    const seed = isWorkspace || exists ? null : seedFor(name, key);
    if (input.op === 'read' && !exists && !seed) continue;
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
        if (cancelled) return req.transaction.abort();
        const store = req.result.createObjectStore('ItemTable');
        if (seed) for (const [k, v] of Object.entries(seed)) store.put(v, k);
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
        // A profile database created during this origin's lease, on an origin
        // whose profile list (which defines the profile) this identity owns, was
        // created by an editor on that list. Claiming writes only app-owned
        // metadata, so it is safe while sibling editors are live.
        const claimable =
          input.op === 'read' &&
          !isWorkspace &&
          named?.owned === true &&
          Array.isArray(input.bootstrapDbs) &&
          !input.bootstrapDbs.includes(name);
        // Initialization may revoke only our ownership metadata even while a
        // sibling editor is live. Actual layout writes still require writable.
        const tx = db.transaction(
          'ItemTable',
          input.op === 'initialize' || claimable ? 'readwrite' : 'readonly',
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
          let owned = typeof owner === 'string' && values[ownerKey] === owner;
          if (
            !owned &&
            claimable &&
            typeof owner === 'string' &&
            !Object.hasOwn(values, ownerKey)
          ) {
            // Only app-owned metadata: the editor's own layout keys stay as written.
            store.put(owner, ownerKey);
            owned = true;
          }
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
            valid(selected, allowed);
            if (selected[marker]) return;
            const saved = input.saved?.[key];
            if (saved) valid(saved, allowed);
            // Existing state always wins. A saved false / default-looking pin list
            // has no provenance: it might be an explicit choice. Do not guess.
            const changes = {};
            if (saved)
              for (const [k, v] of Object.entries(saved))
                if (!Object.hasOwn(values, k) && !(k === disabled && v === '[]')) changes[k] = v;
            const combined = { ...changes, ...selected };
            if (isWorkspace) {
              if (!Object.hasOwn(combined, sidebar)) changes[sidebar] = 'true';
              // A checkpoint saved before panel visibility was tracked restores
              // a workspace the user already arranged: leave its panel alone.
              if (!saved && !Object.hasOwn(combined, panel)) changes[panel] = 'false';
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
        tx.oncomplete = () =>
          resolve(
            selected && !isWorkspace && !Object.hasOwn(selected, disabled)
              ? { ...selected, [disabled]: '[]' }
              : selected,
          );
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Layout transaction aborted'));
      });
      if (result[key] === null) delete result[key];
    } finally {
      db.close();
    }
  }
  // ah3 announces a created profile on this channel, which every BroadcastChannel
  // of that name in the origin receives, including one in the editor's own
  // document. Listening there seeds the new profile's database before the
  // user can switch to it, instead of up to one sample later. The listener only
  // runs this read; the next sample checkpoints what it seeded.
  if (input.op === 'read' && named?.owned === true && typeof BroadcastChannel === 'function') {
    const slot = Symbol.for('agentHub.layout.profileSeeder');
    const seeder = (globalThis[slot] ??= { pending: Promise.resolve() });
    seeder.input = input;
    if (!seeder.channel) {
      seeder.channel = new BroadcastChannel('userDataProfiles.changes');
      seeder.channel.onmessage = (event) => {
        if (!Array.isArray(event.data?.added) || event.data.added.length === 0) return;
        seeder.pending = seeder.pending.then(() => editorLayoutPage(seeder.input)).catch(() => {});
      };
    }
  }
  const present = (await indexedDB.databases()).map((d) => d.name);
  return {
    records: result,
    diagnostics,
    workspaceDb,
    databases: present,
    selectionSkipped: named?.selectionSkipped === true,
  };
}
module.exports = { editorLayoutPage };
