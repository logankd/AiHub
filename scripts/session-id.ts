// A48: prints a Claude session id, so a hand-off or cross-session notice can name the exact session to reply to or resume.
// Prints one JSON line { query, matches } on stdout. Exit 0: at least one match; 1: no match or bad usage; 2: AiHub did not answer.

export {};

const usage ='Usage: node scripts/session-id.ts [--self | --story <id> | --name <text> | --id <sessionId>] [--port <n>]';
const requestTimeoutMilliseconds = 5000;
const defaultPort = 4317;
const queryFlags = ['--story', '--name', '--id'] as const;

interface ResolveAnswer {
  query: { kind: string; value: string };
  matches: unknown[];
}

function takeFlagValue(argumentList: string[], flag: string): string | undefined {
  const flagIndex = argumentList.indexOf(flag);
  if (flagIndex === -1) {
    return undefined;
  }

  const value = argumentList[flagIndex + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${flag} needs a value. ${usage}`);
  }

  argumentList.splice(flagIndex, 2);
  return value;
}

// --self (or no flag) asks about the calling session: Claude Code sets CLAUDE_CODE_SESSION_ID in every chat it runs.
function readQuery(argumentList: string[]): { kind: string; value: string; isSelf: boolean } {
  const isSelf = argumentList.includes('--self');
  const given = queryFlags
    .map(flag => ({ kind: flag.slice(2), value: takeFlagValue(argumentList, flag) }))
    .filter((entry): entry is { kind: string; value: string } => entry.value !== undefined);
  if (given.length > 1 || (given.length === 1 && isSelf)) {
    throw new Error(`Give one of --self, --story, --name or --id. ${usage}`);
  }

  if (given.length === 1) {
    if (given[0].value.trim() === '') {
      throw new Error(`--${given[0].kind} is blank; give some text. ${usage}`);
    }

    return { ...given[0], isSelf: false };
  }

  const ownSessionId = process.env.CLAUDE_CODE_SESSION_ID;
  if (ownSessionId === undefined || ownSessionId === '') {
    throw new Error('CLAUDE_CODE_SESSION_ID is not set, so this is not running inside a Claude Code chat. Pass --story, --name or --id.');
  }

  return { kind: 'id', value: ownSessionId, isSelf: true };
}

async function resolve(kind: string, value: string, port: number): Promise<ResolveAnswer | string> {
  let response: Response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/api/sessions/resolve?${kind}=${encodeURIComponent(value)}`, { signal: AbortSignal.timeout(requestTimeoutMilliseconds) });
  } catch (error) {
    const reason = error instanceof Error && error.cause instanceof Error ? error.cause.message : String(error);
    return `AiHub did not answer on port ${port}: ${reason}`;
  }

  if (!(response.headers.get('content-type') ?? '').includes('application/json')) {
    return `AiHub on port ${port} answered HTTP ${response.status} without JSON, so the resolve route is missing until AiHub is restarted`;
  }

  const body = await response.json() as ResolveAnswer & { error?: string };
  if (response.status === 404) {
    return `AiHub on port ${port} has no resolve route yet (HTTP 404); it appears after AiHub is restarted`;
  }

  if (response.status !== 200) {
    return `AiHub refused the lookup (HTTP ${response.status}): ${body.error ?? 'no reason given'}`;
  }

  return body;
}

try {
  const argumentList = process.argv.slice(2);
  const portText = takeFlagValue(argumentList, '--port');
  const port = Number(portText ?? process.env.AIHUB_PORT ?? defaultPort);
  const query = readQuery(argumentList);
  const leftover = argumentList.filter(argument => argument !== '--self');
  if (leftover.length > 0) {
    throw new Error(`Unknown argument ${leftover[0]}. ${usage}`);
  }

  const answer = await resolve(query.kind, query.value, port);
  if (typeof answer === 'string') {
    if (query.isSelf) {
      // The own id does not need AiHub; print it without the peer name and story AiHub would add.
      console.log(JSON.stringify({ query: { kind: 'self', value: query.value }, matches: [{ sessionId: query.value, matchedBy: 'env' }], warning: answer }));
      process.exit(0);
    }

    console.error(answer);
    process.exit(2);
  }

  if (query.isSelf && answer.matches.length === 0) {
    console.log(JSON.stringify({ query: { kind: 'self', value: query.value }, matches: [{ sessionId: query.value, matchedBy: 'env' }], warning: 'AiHub does not know this session yet' }));
    process.exit(0);
  }

  console.log(JSON.stringify(query.isSelf ? { ...answer, query: { kind: 'self', value: query.value } } : answer));
  process.exit(answer.matches.length > 0 ? 0 : 1);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
