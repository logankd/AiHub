export type ThemeChoice = 'system' | 'light' | 'dark';

const themeStorageKey = 'aihub.theme';

function isThemeChoice(value: unknown): value is ThemeChoice {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function readCachedTheme(): ThemeChoice {
  const cached = localStorage.getItem(themeStorageKey);
  return isThemeChoice(cached) ? cached : 'system';
}

export function cacheTheme(value: ThemeChoice): void {
  localStorage.setItem(themeStorageKey, value);
}

export function applyTheme(value: ThemeChoice): void {
  const root = document.documentElement;
  if (value === 'system') {
    delete root.dataset.theme;
  } else {
    root.dataset.theme = value;
  }

  const background = getComputedStyle(root).getPropertyValue('--bg').trim();
  if (background !== '') {
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', background);
  }

  watchSystemScheme();
  console.debug('AiHub theme: applied', { value, themeColor: background });
}

let isWatchingSystemScheme = false;

function watchSystemScheme(): void {
  if (isWatchingSystemScheme || typeof window.matchMedia !== 'function') {
    return;
  }

  isWatchingSystemScheme = true;
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    const cached = readCachedTheme();
    if (cached === 'system') {
      console.debug('AiHub theme: the system colour scheme changed, so the theme colour is refreshed');
      applyTheme(cached);
    }
  });
}

export async function loadTheme(): Promise<ThemeChoice> {
  const cached = readCachedTheme();
  try {
    const response = await fetch('/api/ui/theme');
    if (!response.ok) {
      console.warn('AiHub theme: the theme route answered with an error, so the cached theme is kept', { status: response.status, cached });
      return cached;
    }

    const body: unknown = await response.json();
    const theme = typeof body === 'object' && body !== null ? (body as { theme?: unknown }).theme : undefined;
    if (!isThemeChoice(theme)) {
      console.warn('AiHub theme: the theme route answered with an unknown value, so the cached theme is kept', { theme, cached });
      return cached;
    }

    cacheTheme(theme);
    applyTheme(theme);
    return theme;
  } catch (error) {
    console.warn('AiHub theme: the theme could not be loaded, so the cached theme is kept', { failure: String(error), cached });
    return cached;
  }
}
