/**
 * The WhatsApp Web version negotiated at runtime.
 *
 * Kept in its own module so the health endpoint can report it without importing the WhatsApp
 * connector (which pulls in the multi-megabyte Baileys chunk and must stay lazy).
 */
let current: [number, number, number] | null = null;

export function setCurrentWaVersion(version: [number, number, number] | null): void {
  current = version;
}

/**
 * `null` means the runtime lookup never succeeded and Baileys' bundled default is being used,
 * which is one of the two things that makes WhatsApp answer `<failure reason="405">`.
 */
export function currentWaVersion(): [number, number, number] | null {
  return current;
}
