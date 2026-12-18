const stripTrailingCr = (line: string): string =>
  line.endsWith("\r") ? line.slice(0, -1) : line;

export function unifiedDiff(localText: string, remoteText: string): string {
  const a = localText.split("\n").map(stripTrailingCr);
  const b = remoteText.split("\n").map(stripTrailingCr);
  // CRLF-only differences get the explanatory message even over the cap.
  if (a.join("\n") === b.join("\n") && localText !== remoteText) {
    return "[line endings differ (CRLF vs LF); content is otherwise identical]";
  }
  if (a.length > 800 || b.length > 800) {
    return `[unified diff omitted: ${a.length} local lines, ${b.length} remote lines (over the 800-line diff cap)]`;
  }
  // A single trailing newline produces one phantom empty segment; drop it
  // so a trailing-newline-only difference does not render as a deletion.
  if (a.at(-1) === "") {
    a.pop();
  }
  if (b.at(-1) === "") {
    b.pop();
  }
  const n = a.length;
  const m = b.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    Array<number>(m + 1).fill(0)
  );
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] =
        a[i] === b[j]
          ? (dp[i + 1]![j + 1] ?? 0) + 1
          : Math.max(dp[i + 1]![j] ?? 0, dp[i]![j + 1] ?? 0);
    }
  }
  const lines: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      lines.push(` ${a[i]}`);
      i++;
      j++;
    } else if ((dp[i + 1]![j] ?? 0) >= (dp[i]![j + 1] ?? 0)) {
      lines.push(`-${a[i]}`);
      i++;
    } else {
      lines.push(`+${b[j]}`);
      j++;
    }
  }
  while (i < n) {
    lines.push(`-${a[i++]}`);
  }
  while (j < m) {
    lines.push(`+${b[j++]}`);
  }
  return lines.join("\n");
}
