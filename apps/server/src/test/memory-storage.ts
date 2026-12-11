import { Readable } from "node:stream";
import { type Clock, systemClock } from "../clock";
import type { ObjectStorage } from "../storage/r2";

export function memoryStorage(clock: Clock = systemClock) {
  const modified = new Map<string, Date>();
  const objects = new (class extends Map<string, Buffer> {
    override set(key: string, body: Buffer) {
      modified.set(key, clock.now());
      return super.set(key, body);
    }
  })();
  const state = { failUploads: false, failDeletes: false, failDeletesFor: new Set<string>() };

  const storage: ObjectStorage = {
    async presignPut(key) {
      return `https://storage.test/${key}?op=put`;
    },
    async presignGet(key) {
      return `https://storage.test/${key}?op=get`;
    },
    async head(key) {
      const object = objects.get(key);
      return object ? { size: object.length } : null;
    },
    async list(prefix) {
      return [...objects.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, body]) => ({
          key,
          size: body.length,
          lastModified: modified.get(key) ?? clock.now(),
        }));
    },
    async getStream(key) {
      const object = objects.get(key);
      if (!object) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
      return Readable.from([object]);
    },
    async delete(key) {
      if (state.failDeletes || state.failDeletesFor.has(key)) throw new Error("delete denied");
      objects.delete(key);
    },
    async uploadStream(key, body: Readable) {
      const chunks: Buffer[] = [];
      for await (const chunk of body) chunks.push(Buffer.from(chunk));
      if (state.failUploads) throw new Error("upload denied for fake-r2-secret-access-key");
      objects.set(key, Buffer.concat(chunks));
    },
  };

  return { storage, objects, state };
}
