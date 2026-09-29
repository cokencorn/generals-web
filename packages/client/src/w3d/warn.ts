const seen = new Set<string>();

/** console.warn once per distinct feature key (unsupported chunks, mappers, ...). */
export function warnOnce(key: string, message?: string): void {
  if (seen.has(key)) {
    return;
  }
  seen.add(key);
  console.warn(`[w3d] ${message ?? key}`);
}
