function isJsonResponse(response: Response): boolean {
  return (response.headers.get('content-type') ?? '').includes('application/json');
}

export async function fetchJson<TResult>(url: string): Promise<TResult> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}`);
  }

  if (!isJsonResponse(response)) {
    throw new Error(`${url} did not return JSON, so the route is missing (an AiHub that was started before this version?)`);
  }

  return await response.json() as TResult;
}

export async function fetchJsonIfAvailable<TResult>(url: string): Promise<TResult | undefined> {
  try {
    const response = await fetch(url);
    if (!response.ok || !isJsonResponse(response)) {
      return undefined;
    }

    return await response.json() as TResult;
  } catch (error) {
    console.warn(`AiHub could not read ${url}: ${String(error)}. Treating the route as missing for now.`);
    return undefined;
  }
}

export async function postJson(url: string, body: object): Promise<Response> {
  return await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

export async function patchJson(url: string, body: object): Promise<Response> {
  return await fetch(url, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

export async function readErrorMessage(response: Response): Promise<string> {
  try {
    return (await response.json()).error;
  } catch {
    return response.statusText;
  }
}
