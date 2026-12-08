export type ChangedLines = {
  readonly added: number;
  readonly removed: number;
  readonly approximate?: true;
};

const MAX_EDIT_DISTANCE = 2_000;
const MAX_DIFF_STEPS = 2_000_000;

/** 按实际行比较内容，连同行末换行。预算耗尽时返回带标记的上界。 */
export function countChangedLines(before: string | undefined, after: string): ChangedLines {
  if (before === after) return { added: 0, removed: 0 };
  const oldLines = splitLines(before ?? '');
  const newLines = splitLines(after);
  let start = 0;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (start < oldEnd && start < newEnd && oldLines[start] === newLines[start]) start++;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const oldCount = oldEnd - start;
  const newCount = newEnd - start;
  if (!oldCount || !newCount) return { added: newCount, removed: oldCount };

  const left = oldLines.slice(start, oldEnd);
  const right = newLines.slice(start, newEnd);
  const remaining = new Set(left);
  if (!right.some((line) => remaining.has(line))) return { added: newCount, removed: oldCount };
  const distance = findEditDistance(left, right);
  if (distance === undefined) return { added: newCount, removed: oldCount, approximate: true };
  const added = (distance + newCount - oldCount) / 2;
  return { added, removed: distance - added };
}

function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
}

/** Myers 只保留到达最远位置的对角线，统计行数时无需保留编辑轨迹。 */
function findEditDistance(left: readonly string[], right: readonly string[]): number | undefined {
  const limit = Math.min(MAX_EDIT_DISTANCE, left.length + right.length);
  const center = limit + 1;
  const frontier = new Int32Array(center * 2 + 1);
  let steps = MAX_DIFF_STEPS;
  for (let edits = 0; edits <= limit; edits++) {
    for (let diagonal = -edits; diagonal <= edits; diagonal += 2) {
      if (--steps < 0) return;
      const position = center + diagonal;
      const below = frontier[position + 1];
      const above = frontier[position - 1];
      let x = diagonal === -edits || (diagonal !== edits && above < below) ? below : above + 1;
      let y = x - diagonal;
      while (x < left.length && y < right.length && left[x] === right[y]) {
        if (--steps < 0) return;
        x++;
        y++;
      }
      if (x >= left.length && y >= right.length) return edits;
      frontier[position] = x;
    }
  }
}
