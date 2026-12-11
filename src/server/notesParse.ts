const headingPattern = new RegExp('^(#{1,6}) (.*)$');
const bulletPattern = new RegExp('^\\s*[-*] (.*)$');
const decorationPattern = new RegExp('[*]|\\p{Extended_Pictographic}|\\uFE0F|\\u200D', 'gu');
const boldPattern = new RegExp('\\*\\*', 'g');
const fullNotesHeadingPattern = new RegExp('(^|\\s)full notes$');
const summaryHeading = 'summary';
const nextStepsHeading = 'next steps';
const sectionNames = [summaryHeading, 'decisions', nextStepsHeading, 'details'];
const maximumSummaryCharacters = 2000;
const maximumNextSteps = 30;
const maximumNextStepCharacters = 300;

interface ParsedNotes {
  summary: string | null;
  nextSteps: string[];
}

interface HeadingLine {
  lineIndex: number;
  level: number;
  text: string;
}

export function parseGeminiNotes(markdown: string): ParsedNotes {
  const lines = markdown.split(/\r?\n/);
  const headings: HeadingLine[] = [];
  lines.forEach((line, lineIndex) => {
    const headingParts = headingPattern.exec(line);
    if (headingParts !== null) {
      headings.push({ lineIndex, level: headingParts[1].length, text: headingParts[2].replace(decorationPattern, '').trim().toLowerCase() });
    }
  });

  const fullNotesPosition = headings.findIndex(heading => heading.level === 1 && fullNotesHeadingPattern.test(heading.text));
  if (fullNotesPosition === -1) {
    return { summary: null, nextSteps: [] };
  }

  const nextTopLevelPosition = headings.findIndex((heading, position) => position > fullNotesPosition && heading.level === 1);
  const sectionHeadings = headings.slice(fullNotesPosition + 1, nextTopLevelPosition === -1 ? headings.length : nextTopLevelPosition);
  const sectionEndLine = nextTopLevelPosition === -1 ? lines.length : headings[nextTopLevelPosition].lineIndex;

  function readBodyLines(headingText: string): string[] | undefined {
    const position = sectionHeadings.findIndex(heading => heading.text === headingText);
    if (position === -1) {
      return undefined;
    }

    const nextSection = sectionHeadings.find((heading, candidatePosition) => candidatePosition > position && sectionNames.includes(heading.text));
    const endLine = nextSection === undefined ? sectionEndLine : nextSection.lineIndex;
    return lines.slice(sectionHeadings[position].lineIndex + 1, endLine);
  }

  const summaryLines = readBodyLines(summaryHeading);
  const summaryText = summaryLines === undefined ? '' : summaryLines.map(line => line.replace(boldPattern, '').trimEnd()).join('\n').trim().slice(0, maximumSummaryCharacters);
  const nextStepLines = readBodyLines(nextStepsHeading) ?? [];
  const nextSteps = nextStepLines
    .map(line => bulletPattern.exec(line))
    .filter(bulletParts => bulletParts !== null)
    .map(bulletParts => bulletParts[1].replace(boldPattern, '').replace(/\\([[\]])/g, '$1').trim().slice(0, maximumNextStepCharacters))
    .slice(0, maximumNextSteps);
  return { summary: summaryText === '' ? null : summaryText, nextSteps };
}
