const whatPrefixPattern = /^what:\s*/;
const whySeparator = '\nwhy: ';
const optionLinePattern = /^\s*(\d+)[.)]\s+(.+)$/;
const questionPrefixPattern = /^question:/i;
const blockerLinePattern = /^(?:blocked(?:\s*:|\s+(?:by|on|in)\b)|blocker\s*:)/i;

export function readWhatLine(text: string): string {
  return text.split('\n')[0].replace(whatPrefixPattern, '');
}

export function readWhatBlock(text: string): string {
  const afterWhat = text.replace(whatPrefixPattern, '');
  const whyIndex = afterWhat.indexOf(whySeparator);
  return whyIndex === -1 ? afterWhat : afterWhat.slice(0, whyIndex);
}

export function parseOptions(text: string, mode: 'request' | 'question'): string[] {
  const scannedText = mode === 'request' ? readWhatBlock(text) : text;
  const options: string[] = [];
  for (const line of scannedText.split('\n')) {
    const match = optionLinePattern.exec(line);
    if (match === null) {
      continue;
    }

    if (Number(match[1]) !== options.length + 1) {
      return [];
    }

    options.push(match[2].trim());
  }

  return options;
}

export function isQuestionText(text: string): boolean {
  return text.split('\n').some(line => {
    const trimmedLine = line.trim();
    return questionPrefixPattern.test(trimmedLine) || trimmedLine.endsWith('?');
  });
}

export function isBlockerText(text: string): boolean {
  return text.split('\n').some(line => blockerLinePattern.test(line.trim()));
}
