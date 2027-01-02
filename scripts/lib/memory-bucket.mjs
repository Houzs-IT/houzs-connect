// The Worker's file store, in memory, for tests: the calls Connect uses, with the store's own
// conditional writes. `fail(op, key)` may throw in the place of one call.
export function memoryBucket() {
  const files = new Map();
  let tag = 0;
  const bytes = (v) => (typeof v === "string" ? new TextEncoder().encode(v) : new Uint8Array(v));
  const bucket = {
    files,
    calls: [],
    fail: null,
    async step(op, key) {
      bucket.calls.push(`${op} ${key}`);
      await null;
      await bucket.fail?.(op, key);
    },
    async get(key) {
      await bucket.step("get", key);
      const f = files.get(key);
      return f ? { key, etag: f.etag, size: f.data.length, customMetadata: f.meta, body: new Blob([f.data]).stream(), arrayBuffer: async () => f.data.slice().buffer } : null;
    },
    async put(key, value, options = {}) {
      await bucket.step("put", key);
      const had = files.get(key);
      const { etagMatches, etagDoesNotMatch } = options.onlyIf ?? {};
      if (etagMatches !== undefined && had?.etag !== etagMatches) return null;
      if (etagDoesNotMatch === "*" && had) return null;
      const f = { data: bytes(value), etag: `e${++tag}`, meta: options.customMetadata };
      files.set(key, f);
      return { key, etag: f.etag, size: f.data.length };
    },
    async delete(keys) {
      for (const key of [keys].flat()) {
        await bucket.step("delete", key);
        files.delete(key);
      }
    },
    async list({ prefix, limit = 1000, cursor }) {
      await bucket.step("list", prefix);
      const all = [...files.keys()].filter((k) => k.startsWith(prefix) && (!cursor || k > cursor)).sort();
      const page = all.slice(0, limit);
      return { objects: page.map((key) => ({ key, etag: files.get(key).etag, size: files.get(key).data.length })), truncated: all.length > limit, cursor: page.at(-1) };
    },
  };
  return bucket;
}
