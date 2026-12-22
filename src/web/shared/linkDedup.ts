interface DedupableLink {
  targetKind: string;
  targetId: string;
  status: string;
}

export interface LinkGroup<T> {
  link: T;
  duplicates: T[];
}

export function normaliseLinkTarget(raw: string): string {
  let target = raw.trim();
  if (target.startsWith('<')) {
    target = target.slice(1);
    const pipeIndex = target.indexOf('|');
    if (pipeIndex >= 0) {
      target = target.slice(0, pipeIndex);
    }

    if (target.endsWith('>')) {
      target = target.slice(0, -1);
    }
  }

  const lowerTarget = target.toLowerCase();
  if (!lowerTarget.startsWith('http://') && !lowerTarget.startsWith('https://')) {
    return target;
  }

  try {
    const parsedUrl = new URL(target);
    const path = parsedUrl.pathname.replace(/\/+$/, '');
    return `${parsedUrl.protocol}//${parsedUrl.host}${path}${parsedUrl.search}${parsedUrl.hash}`;
  } catch {
    return target;
  }
}

export function dedupeLinks<T extends DedupableLink>(links: T[]): Array<LinkGroup<T>> {
  const groups = new Map<string, T[]>();
  for (const link of links) {
    if (link.status !== 'confirmed' && link.status !== 'suggested') {
      continue;
    }

    const key = `${link.targetKind}\n${normaliseLinkTarget(link.targetId)}`;
    const group = groups.get(key) ?? [];
    group.push(link);
    groups.set(key, group);
  }

  return [...groups.values()].map(group => {
    const shown = group.find(link => link.status === 'confirmed') ?? group[0];
    return { link: shown, duplicates: group.filter(link => link !== shown) };
  });
}
