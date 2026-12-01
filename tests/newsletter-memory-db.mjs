// # Small transactional test double, not a substitute for the Firebase emulator.
// # It commits atomically and rejects read-after-write, matching Firestore's API.
export function memoryDatabase(seed = {}) {
  const rows = new Map(Object.entries(structuredClone(seed)));
  let queue = Promise.resolve();

  function snapshot(path) {
    const value = rows.get(path);
    return {
      id: path.split("/").at(-1),
      exists: value !== undefined,
      data: () => (value === undefined ? undefined : structuredClone(value)),
    };
  }

  function query(name, options = {}) {
    return {
      where: (field, operator, value) => {
        if (operator !== "==") throw new Error("Unsupported test query.");
        return query(name, { ...options, field, value });
      },
      limit: (limit) => query(name, { ...options, limit }),
      orderBy: () => query(name, options),
      startAfter: (cursor) => query(name, { ...options, cursor }),
      doc: (id) => ({
        path: `${name}/${id}`,
        get: async () => snapshot(`${name}/${id}`),
      }),
      get: async () => {
        const docs = [...rows.keys()]
          .filter(
            (path) =>
              path.startsWith(name + "/") && path.split("/").length === 2,
          )
          .sort()
          .map(snapshot)
          .filter(
            (doc) =>
              (!options.field || doc.data()[options.field] === options.value) &&
              (!options.cursor || doc.id > options.cursor),
          )
          .slice(0, options.limit || Infinity);
        return { docs, empty: docs.length === 0 };
      },
    };
  }

  async function runTransaction(callback) {
    let unlock;
    const previous = queue;
    queue = new Promise((resolve) => {
      unlock = resolve;
    });
    await previous;
    const writes = [];
    const tx = {
      get: async (ref) => {
        if (writes.length)
          throw new Error(
            "Firestore transactions require reads before writes.",
          );
        return ref.get();
      },
      set: (ref, value) => writes.push({ path: ref.path, value }),
      update: (ref, value) =>
        writes.push({
          path: ref.path,
          value: { ...rows.get(ref.path), ...value },
        }),
      delete: (ref) => writes.push({ path: ref.path }),
    };
    try {
      const result = await callback(tx);
      for (const { path, value } of writes) {
        if (value === undefined) rows.delete(path);
        else rows.set(path, structuredClone(value));
      }
      return result;
    } finally {
      unlock();
    }
  }

  return { collection: query, runTransaction, rows };
}
