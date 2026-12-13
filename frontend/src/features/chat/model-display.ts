/** Display aliases only; never use these strings as service or model identities. */
export function compactModelLabel(name: string): string {
  const leaf = name.slice(name.lastIndexOf("/") + 1) || name;
  // Recognize only unambiguous public family patterns. Keep variant/date suffixes.
  const claude = leaf.match(/^claude-(sonnet|opus|haiku)-(\d+(?:\.\d+)*)(-(?:thinking|preview|latest))?$/i);
  if (claude) return `${claude[1][0].toUpperCase()}${claude[1].slice(1).toLowerCase()} ${claude[2]}${claude[3] ? " " + claude[3].slice(1).toLowerCase() : ""}`;
  const gpt = leaf.match(/^gpt-(\d+(?:\.\d+)*)(-(?:mini|nano|pro|preview|latest|thinking))?$/i);
  if (gpt) return `GPT-${gpt[1]}${gpt[2] ? " " + gpt[2].slice(1).toLowerCase() : ""}`;
  const gemini = leaf.match(/^gemini-(\d+(?:\.\d+)*)(-(?:pro|flash|flash-lite))?(-preview)?$/i);
  if (gemini) return `Gemini ${gemini[1]}${gemini[2] ? " " + gemini[2].slice(1).replace(/\b\w/g, c => c.toUpperCase()) : ""}${gemini[3] ? " preview" : ""}`;
  const deepseek = leaf.match(/^deepseek-(v\d+(?:\.\d+)*|r\d+)(-(?:thinking|preview|latest))?$/i);
  if (deepseek) return `DeepSeek ${deepseek[1].toUpperCase()}${deepseek[2] ? " " + deepseek[2].slice(1).toLowerCase() : ""}`;
  return leaf;
}
