const writeMethods = ['POST', 'PUT', 'PATCH', 'DELETE'];

function readRequestMethod(input: RequestInfo | URL, init: RequestInit | undefined): string {
  return (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
}

function readRequestUrl(input: RequestInfo | URL): URL {
  const text = input instanceof Request ? input.url : String(input);
  return new URL(text, window.location.href);
}

async function isNotPairedAnswer(response: Response): Promise<boolean> {
  if (response.status !== 401) {
    return false;
  }

  try {
    const body = await response.clone().json() as { error?: string };
    return body.error === 'not_paired';
  } catch {
    return false;
  }
}

export function installRemoteFetch(onNotPaired: () => void): void {
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = readRequestUrl(input);
    const isApiCall = url.origin === window.location.origin && url.pathname.startsWith('/api/');
    let nextInit = init;
    if (isApiCall && writeMethods.includes(readRequestMethod(input, init))) {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      headers.set('X-AiHub', '1');
      nextInit = { ...init, headers };
    }

    const response = await originalFetch(input, nextInit);
    if (isApiCall && await isNotPairedAnswer(response)) {
      console.warn(`AiHub phone: ${url.pathname} answered not_paired, so the pair page is shown.`);
      onNotPaired();
    }

    return response;
  };
}
