/** Encode JSON values without trusting property insertion order (including numeric-looking keys). */
export function canonicalJsonStringify(value: unknown): string {
  const ancestors = new Set<object>();
  function encode(item: unknown): string {
    if (item === null) return "null";
    switch (typeof item) {
      case "string":
      case "boolean": return JSON.stringify(item);
      case "number":
        if (!Number.isFinite(item) || (Number.isInteger(item) && !Number.isSafeInteger(item))) {
          throw new TypeError("Non-finite or unsafe JSON number; encode int64 values as decimal strings");
        }
        return JSON.stringify(item);
      case "object": {
        if (ancestors.has(item)) throw new TypeError("Circular JSON value");
        ancestors.add(item);
        try {
          if (Array.isArray(item)) {
            return `[${Array.from(item, entry => entry === undefined ? "null" : encode(entry)).join(",")}]`;
          }
          const proto = Object.getPrototypeOf(item);
          if (proto !== Object.prototype && proto !== null) throw new TypeError("Expected a plain JSON object");
          const record = item as Record<string, unknown>;
          return `{${Object.keys(record).sort().flatMap(key => {
            const entry = record[key];
            return entry === undefined ? [] : [`${JSON.stringify(key)}:${encode(entry)}`];
          }).join(",")}}`;
        } finally {
          ancestors.delete(item);
        }
      }
      default: throw new TypeError("Unsupported JSON value");
    }
  }
  return encode(value);
}
