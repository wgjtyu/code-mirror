/// <reference types="vite/client" />

interface Window {
  webkitAudioContext?: typeof AudioContext;
  turnstile?: {
    render: (container: HTMLElement, options: Record<string, unknown>) => string;
    reset: (widgetID?: string) => void;
    remove: (widgetID?: string) => void;
  };
}
