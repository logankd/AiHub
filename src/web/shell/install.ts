interface InstallPromptEvent extends Event {
  prompt(): Promise<void>;
}

export function setUpInstallButton(): void {
  const installButtonElement = document.querySelector<HTMLButtonElement>('#install-app')!;
  let installPrompt: InstallPromptEvent | undefined;

  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    installPrompt = event as InstallPromptEvent;
    installButtonElement.hidden = false;
  });

  window.addEventListener('appinstalled', () => {
    installButtonElement.hidden = true;
  });

  installButtonElement.addEventListener('click', () => void installPrompt!.prompt());
}
