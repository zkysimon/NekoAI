// Keep the existing localStorage format. Each page tracks only versions it has
// actually seen; reading another tab's records during a save is not an edit.
export function createConversationStore(key, sanitize, storage, locks) {
  let baseline = new Map();

  function read() {
    const records = JSON.parse(storage.getItem(key) ?? '[]');
    if (!Array.isArray(records) || records.some((row) => !row?.id || typeof row.id !== 'string') ||
        new Set(records.map((row) => row.id)).size !== records.length) {
      throw new Error('无效的会话记录');
    }
    return records;
  }

  function load() {
    // Legacy rows may gain timestamps or trace IDs on load. Compare local
    // edits to the normalized copy, but other tabs to the original bytes.
    const records = read();
    const rows = records.map((row) => sanitize(row));
    baseline = new Map(rows.map((row, index) => [row.id, {
      local: JSON.stringify(row),
      stored: JSON.stringify(records[index]),
    }]));
    return rows;
  }

  // The read, comparison and write must all run inside the same cross-tab lock.
  function commit(state, { remove, clear = false } = {}) {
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
      for (const conversation of state.conversations) {
        const row = sanitize(conversation);
        const previous = baseline.get(row.id);
        if (JSON.stringify(row) === previous?.local) continue;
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
      }
      return deleted ? 'deleted' : forked ? 'forked' : 'saved';
    });
  }

  return { load, commit };
}
