/**
 * A space's name as a folder name, shared by the bridge (its default folder)
 * and adapters that ask for a name (the Telegram wizard): letters, digits and
 * `._-`, anything else a `-`; never leading dots or dashes.
 */
export const folderName = (name: string) =>
  name.trim().replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[-.]+|-+$/g, "")
