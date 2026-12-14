export interface InlineToken {
  kind: 'text' | 'code' | 'strong' | 'ref';
  text: string;
}

const inlinePattern = /\*\*(.+?)\*\*|\b([A-GOV]\d{1,2}a?)\b/g;

export function tokenizeInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  text.split('`').forEach((part, partIndex) => {
    if (partIndex % 2 === 1) {
      tokens.push({ kind: 'code', text: part });
      return;
    }

    let textStart = 0;
    for (const match of part.matchAll(inlinePattern)) {
      if (match.index > textStart) {
        tokens.push({ kind: 'text', text: part.slice(textStart, match.index) });
      }

      if (match[1] === undefined) {
        tokens.push({ kind: 'ref', text: match[2] });
      } else {
        tokens.push({ kind: 'strong', text: match[1] });
      }

      textStart = match.index + match[0].length;
    }

    if (textStart < part.length) {
      tokens.push({ kind: 'text', text: part.slice(textStart) });
    }
  });
  return tokens;
}
