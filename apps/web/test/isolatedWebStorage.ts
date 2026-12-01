// Browser test files share one origin and often run at once; with shared Web Storage, one file's
// persisted stores and `storage` events reach another. Each file gets in-memory storage instead,
// as `Storage` instances routed through `Storage.prototype`, so prototype spies still apply.
const INSTALLED = Symbol.for("t3code.test.isolatedWebStorage");

// The setup file and a test that shares storage both import this; install once per file.
if (!Reflect.has(window, INSTALLED)) installIsolatedWebStorage();

function installIsolatedWebStorage(): void {
  const contents = new WeakMap<object, Map<string, string>>();
  Reflect.set(window, INSTALLED, true);
  const native = {
    getItem: Storage.prototype.getItem,
    setItem: Storage.prototype.setItem,
    removeItem: Storage.prototype.removeItem,
    clear: Storage.prototype.clear,
    key: Storage.prototype.key,
    length: Object.getOwnPropertyDescriptor(Storage.prototype, "length")!.get!,
  };
  Storage.prototype.getItem = function (this: Storage, key: string) {
    const map = contents.get(this);
    if (!map) return native.getItem.call(this, key);
    return map.get(String(key)) ?? null;
  };
  Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
    const map = contents.get(this);
    if (!map) return native.setItem.call(this, key, value);
    map.set(String(key), String(value));
  };
  Storage.prototype.removeItem = function (this: Storage, key: string) {
    const map = contents.get(this);
    if (!map) return native.removeItem.call(this, key);
    map.delete(String(key));
  };
  Storage.prototype.clear = function (this: Storage) {
    const map = contents.get(this);
    if (!map) return native.clear.call(this);
    map.clear();
  };
  Storage.prototype.key = function (this: Storage, index: number) {
    const map = contents.get(this);
    if (!map) return native.key.call(this, index);
    return [...map.keys()][index] ?? null;
  };
  Object.defineProperty(Storage.prototype, "length", {
    configurable: true,
    enumerable: true,
    get(this: Storage) {
      return contents.get(this)?.size ?? native.length.call(this);
    },
  });
  for (const name of ["localStorage", "sessionStorage"] as const) {
    const storage = Object.create(Storage.prototype) as Storage;
    contents.set(storage, new Map());
    Object.defineProperty(window, name, { configurable: true, value: storage });
  }
}

/** Lets a frame stand in for another window of the app: the two then share this file's storage. */
export function shareWebStorageWith(frame: Window): void {
  for (const name of ["localStorage", "sessionStorage"] as const) {
    Object.defineProperty(frame, name, { configurable: true, value: window[name] });
  }
}
