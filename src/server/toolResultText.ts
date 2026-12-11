export type ToolResultShape = 'string' | 'blocks' | 'object';

export function readToolResultText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    return content.map((block: Record<string, any>) => String(block.text ?? '')).join('');
  }

  return '';
}

export function describeToolResultShape(content: unknown): ToolResultShape {
  if (typeof content === 'string') {
    return 'string';
  }

  if (Array.isArray(content)) {
    return 'blocks';
  }

  return 'object';
}
