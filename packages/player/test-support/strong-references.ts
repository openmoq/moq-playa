// Traverse owned data and strong collections without invoking getters or following weak keys.
export function strongReferences(root: object): Set<object> {
  const seen = new Set<object>(), pending: object[] = [root];
  while (pending.length) {
    const value = pending.pop()!;
    if (seen.has(value)) continue;
    seen.add(value);
    const children: unknown[] = value instanceof Map ? [...value.keys(), ...value.values()]
      : value instanceof Set ? [...value] : [];
    children.push(...Object.values(Object.getOwnPropertyDescriptors(value)).map(property => property.value));
    for (const child of children) {
      if (child !== null && (typeof child === 'object' || typeof child === 'function')) pending.push(child);
    }
  }
  return seen;
}
