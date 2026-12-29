export const MAX_FOLDER_DEPTH = 20;

export interface FolderTreeRow {
  id: number;
  parentId: number | null;
}

export function getDescendantFolderIds(rows: FolderTreeRow[], folderId: number): Set<number> {
  const children = new Map<number | null, number[]>();
  for (const row of rows) {
    const list = children.get(row.parentId) ?? [];
    list.push(row.id);
    children.set(row.parentId, list);
  }
  const out = new Set<number>();
  const queue = [...(children.get(folderId) ?? [])];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (out.has(id) || id === folderId) continue;
    out.add(id);
    for (const child of children.get(id) ?? []) queue.push(child);
  }
  return out;
}

export function getFolderDepth(rows: FolderTreeRow[], folderId: number | null): number {
  if (folderId === null) return 0;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const seen = new Set<number>();
  let current: number | null = folderId;
  let depth = 0;
  while (current !== null) {
    if (seen.has(current)) break;
    seen.add(current);
    const row = byId.get(current);
    if (!row) break;
    depth++;
    current = row.parentId;
  }
  return depth;
}

export function getFolderSubtreeHeight(rows: FolderTreeRow[], folderId: number): number {
  const children = new Map<number | null, number[]>();
  for (const row of rows) {
    const list = children.get(row.parentId) ?? [];
    list.push(row.id);
    children.set(row.parentId, list);
  }
  const visit = (id: number, seen: Set<number>): number => {
    if (seen.has(id)) return 1;
    seen.add(id);
    let tallest = 0;
    for (const child of children.get(id) ?? []) {
      tallest = Math.max(tallest, visit(child, seen));
    }
    seen.delete(id);
    return tallest + 1;
  };
  return visit(folderId, new Set());
}

export function validateFolderPlacement(
  rows: FolderTreeRow[],
  options: { folderId: number | null; parentId: number | null },
): { ok: true; depth: number } | { ok: false; error: string } {
  const { folderId, parentId } = options;
  if (parentId !== null) {
    if (!rows.some((r) => r.id === parentId)) {
      return { ok: false, error: "Parent folder not found." };
    }
    if (folderId !== null) {
      if (parentId === folderId) {
        return { ok: false, error: "A folder cannot be moved inside itself." };
      }
      if (getDescendantFolderIds(rows, folderId).has(parentId)) {
        return { ok: false, error: "A folder cannot be moved inside one of its subfolders." };
      }
    }
  }
  const parentDepth = getFolderDepth(rows, parentId);
  const depth = parentDepth + 1;
  const height = folderId === null ? 1 : getFolderSubtreeHeight(rows, folderId);
  const deepest = depth + height - 1;
  if (deepest > MAX_FOLDER_DEPTH) {
    return {
      ok: false,
      error: `Folders can be nested up to ${MAX_FOLDER_DEPTH} levels deep.`,
    };
  }
  return { ok: true, depth };
}
