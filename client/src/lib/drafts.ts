import { useCallback, useSyncExternalStore } from 'react';

// Unsent text, kept outside the forms so it survives the login form replacing
// them. Memory only: private messages must not stay on a shared computer.
const drafts = new Map<string, string>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify() {
  listeners.forEach((listener) => listener());
}

export function clearDrafts() {
  drafts.clear();
  notify();
}

// Works like useState(''), but keeps the text per user and target. The setter
// also works after the form is gone, so a late successful send discards the text.
export function useDraft(userId: string | undefined, target: string) {
  const key = JSON.stringify([userId, target]);
  const text = useSyncExternalStore(subscribe, () => drafts.get(key) ?? '');
  const setText = useCallback((value: string) => {
    if (value) drafts.set(key, value);
    else drafts.delete(key);
    notify();
  }, [key]);
  return [text, setText] as const;
}
