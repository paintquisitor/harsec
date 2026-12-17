import { types } from "node:util";

export function copyDataObject(value: unknown): Record<string, unknown> | undefined {
  return copyBoundedDataObject(value, Infinity);
}

export function copyBoundedDataObject(value: unknown, maxKeys: number): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || types.isProxy(value)) return;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return;
    const keys = Reflect.ownKeys(value);
    if (keys.length > maxKeys) return;
    const copy: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (typeof key !== "string" || !property || !Object.hasOwn(property, "value")) return;
      copy[key] = property.value;
    }
    return copy;
  } catch {
    // Exotic objects can fail during descriptor inspection.
  }
}

export function copyDataArray(value: unknown, maxLength: number): unknown[] | undefined {
  if (types.isProxy(value) || !Array.isArray(value) || value.length > maxLength
    || Reflect.ownKeys(value).length !== value.length + 1) return;
  const copy: unknown[] = [];
  for (let index = 0; index < value.length; index++) {
    const property = Object.getOwnPropertyDescriptor(value, String(index));
    if (!property || !Object.hasOwn(property, "value")) return;
    copy.push(property.value);
  }
  return copy;
}
