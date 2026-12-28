/**
 * Notes what the app is doing, so that if Safari ends the page for using too much memory (no error is raised),
 * the next visit can say where it stopped and does not walk straight into the same crash.
 */
const KEY = 'censor-stage';

export function stage(text: string | null): void {
  try {
    if (text) localStorage.setItem(KEY, text);
    else localStorage.removeItem(KEY);
  } catch {
    /* Private browsing: no crash notes. */
  }
}

/** Where the last visit crashed, or null. Reading clears it. */
export function lastCrash(): string | null {
  try {
    const text = localStorage.getItem(KEY);
    localStorage.removeItem(KEY);
    return text;
  } catch {
    return null;
  }
}

// Leaving or reloading normally is not a crash; a killed page never gets this event.
addEventListener('pagehide', () => stage(null));
