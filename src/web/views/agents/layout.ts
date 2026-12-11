const narrowLayoutQuery = '(max-width: 900px)';

export function setUpNarrowLayout(): void {
  window.matchMedia(narrowLayoutQuery).addEventListener('change', () => {
    window.dispatchEvent(new Event('resize'));
  });
}
