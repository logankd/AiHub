const namedEntities: Record<string, string> = { nbsp: '\u00a0', lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };

const largestCodePoint = 0x10ffff;

function fromCodePointOrEntity(codePoint: number, entity: string): string {
  return codePoint >= 0 && codePoint <= largestCodePoint ? String.fromCodePoint(codePoint) : entity;
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (entity, name: string) => {
    if (name.startsWith('#x') || name.startsWith('#X')) {
      return fromCodePointOrEntity(Number.parseInt(name.slice(2), 16), entity);
    }

    if (name.startsWith('#')) {
      return fromCodePointOrEntity(Number.parseInt(name.slice(1), 10), entity);
    }

    return namedEntities[name.toLowerCase()] ?? entity;
  });
}

export function htmlToPlainText(html: string): string {
  const withoutBlocks = html.replace(/<(script|style)[\s\S]*?<\/\1\s*>/gi, '');
  const withBreaks = withoutBlocks.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|ul|ol|h[1-6]|tr)\s*>/gi, '\n');
  const withoutTags = withBreaks.replace(/<[^>]*>/g, '');
  return decodeEntities(withoutTags)
    .split('\n')
    .map(line => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}
