export {};

// Usage:
//   node scripts/check-aihub.ts <port>   prints one word (up, hung, down, foreign <status>, error <message>) and sets the exit code
//   node scripts/check-aihub.ts --hook   SessionStart hook form: port from $AIHUB_PORT (default 4317); prints one
//                                        "AiHub pre-check: <word> (port <port>, <iso time>)" line for the session context; always exits 0
const usage = 'Usage: node scripts/check-aihub.ts <port> | --hook';
const defaultPort = '4317';
const timeoutMilliseconds = 5000;
const isHook = process.argv[2] === '--hook';
const portText = isHook ? (process.env.AIHUB_PORT ?? defaultPort) : process.argv[2];

if (portText === undefined || !/^\d+$/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) {
  console.error(usage);
  process.exit(isHook ? 0 : 2);
}

function report(word: string, exitCode: number): never {
  if (isHook) {
    console.log(`AiHub pre-check: ${word} (port ${portText}, ${new Date().toISOString()})`);
    process.exit(0);
  }

  console.log(word);
  process.exit(exitCode);
}

try {
  const response = await fetch(`http://127.0.0.1:${portText}/api/status`, { signal: AbortSignal.timeout(timeoutMilliseconds) });
  if (response.status === 200) {
    report('up', 0);
  }

  report(`foreign ${response.status}`, 3);
} catch (error) {
  if (error instanceof Error && error.name === 'TimeoutError') {
    report('hung', 28);
  }

  if (error instanceof Error && (error.cause as { code?: string } | undefined)?.code === 'ECONNREFUSED') {
    report('down', 7);
  }

  report(`error ${error instanceof Error ? error.message : String(error)}`, 1);
}
