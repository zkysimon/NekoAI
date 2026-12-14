// Keep the existing localStorage format. Each page tracks only versions it has
// actually seen; reading another tab's records during a save is not an edit.
export function createConversationStore(key, sanitize, storage, locks) {
  let baseline = new Map();
  let readOnly = false;

  const hasId = ({ id }) => typeof id === 'string' && id.trim() !== '';

  function parseRecords() {
    const records = JSON.parse(storage.getItem(key) ?? '[]');
    if (!Array.isArray(records) ||
        records.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) {
      throw new Error('无效的会话记录');
    }
    return records;
  }

  function needsMigration(records) {
    return records.some((row) => !hasId(row)) ||
      new Set(records.map(({ id }) => id)).size !== records.length;
  }

  function read() {
    const records = parseRecords();
    if (needsMigration(records)) throw new Error('会话记录需要迁移');
    return records;
  }

  function repairIds(records) {
    const reserved = new Set(records.filter(hasId).map(({ id }) => id));
    const seen = new Set();
    return records.map((row) => {
      if (hasId(row) && !seen.has(row.id)) {
        seen.add(row.id);
        return row;
      }
      let id;
      do { id = crypto.randomUUID(); } while (reserved.has(id));
      reserved.add(id);
      return { ...row, id };
    });
  }

  function remember(records, rows) {
    // Compare local edits against normalized rows, and remote edits against
    // the original stored fields, including fields unknown to this version.
    baseline = new Map(rows.map((row, index) => [row.id, {
      local: JSON.stringify(row),
      stored: JSON.stringify(records[index]),
    }]));
    return rows;
  }

  async function load() {
    const initial = parseRecords();
    if (!needsMigration(initial)) return remember(initial, initial.map((row) => sanitize(row)));
    const viewOnly = (rows) => {
      readOnly = true;
      return rows;
    };
    if (!locks) return viewOnly(repairIds(initial).map((row) => sanitize(row)));

    try {
      return await locks.request(key, () => {
        // A different tab may already have migrated or edited the records.
        const current = parseRecords();
        const migrating = needsMigration(current);
        const records = migrating ? repairIds(current) : current;
        const rows = records.map((row) => sanitize(row));
        if (migrating) {
          try {
            // Only IDs change. A single atomic write keeps the old bytes
            // intact if storage rejects the replacement.
            storage.setItem(key, JSON.stringify(records));
          } catch {
            return viewOnly(rows);
          }
        }
        return remember(records, rows);
      });
    } catch {
      // If the lock could not be acquired, never write without it.
      // Reread so we do not present a snapshot made obsolete while waiting.
      return viewOnly(repairIds(parseRecords()).map((row) => sanitize(row)));
    }
  }

  // The read, comparison and write must all run inside the same cross-tab lock.
  function commit(state, { remove, clear = false, only, verify = false } = {}) {
    if (readOnly) throw new Error('旧会话当前为只读，请刷新后重试');
    if (!locks) throw new Error('当前环境不支持跨标签页锁');
    return locks.request(key, () => {
      const records = read();
      const latest = new Map(records.map((row) => [row.id, row]));
      const changed = (id) => latest.has(id) &&
        JSON.stringify(latest.get(id)) !== baseline.get(id)?.stored;

      // Only delete the exact versions included in the confirmation.
      if (remove) {
        if (remove.some(changed) || (clear && records.some(({ id }) => !remove.includes(id)))) {
          return 'stale-delete';
        }
        for (const id of remove) latest.delete(id);
        storage.setItem(key, JSON.stringify([...latest.values()]));
        for (const id of remove) baseline.delete(id);
        state.conversations = state.conversations.filter(({ id }) => !remove.includes(id));
        return 'saved';
      }

      const updates = [];
      let deleted = false;
      let forked = false;
      if (only && !state.conversations.includes(only)) return 'deleted';
      for (const conversation of only ? [only] : state.conversations) {
        const row = sanitize(conversation);
        const previous = baseline.get(row.id);
        if (verify && previous && !latest.has(row.id)) return 'deleted';
        if (JSON.stringify(row) === previous?.local && !(verify && changed(row.id))) continue;
        if (previous && !latest.has(row.id)) {
          // Keep the unsaved reply available for export, never revive a deletion.
          deleted = true;
          continue;
        }
        if (changed(row.id)) {
          row.id = crypto.randomUUID();
          row.title += '（冲突副本）';
          forked = true;
        }
        updates.push([conversation, row]);
        latest.set(row.id, row);
      }

      if (updates.length) {
        const merged = [...latest.values()].sort((a, b) => b.updatedAt - a.updatedAt);
        storage.setItem(key, JSON.stringify(merged));
        // Advance only after a successful write. Keep live message references
        // intact: streaming may still be filling in the assistant's response.
        for (const [conversation, row] of updates) {
          if (conversation.id !== row.id) {
            if (state.activeId === conversation.id) state.activeId = row.id;
            baseline.delete(conversation.id);
            conversation.id = row.id;
            conversation.title = row.title;
          }
          const serialized = JSON.stringify(row);
          baseline.set(row.id, { local: serialized, stored: serialized });
        }
      } else if (verify) {
        // Regeneration keeps the previous reply until a new one exists.
        // Still exercise the write and require success before requesting the model.
        storage.setItem(key, storage.getItem(key) ?? JSON.stringify(records));
      }
      return deleted ? 'deleted' : forked ? 'forked' : 'saved';
    });
  }

  return { load, commit, get readOnly() { return readOnly; } };
}
