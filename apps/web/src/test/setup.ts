import "@testing-library/jest-dom/vitest";
import { vi } from "vitest";

class MockEventSource extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSED = 2;
  readyState = MockEventSource.OPEN;
  url: string;
  withCredentials: boolean;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string | URL, init?: EventSourceInit) {
    super();
    this.url = String(url);
    this.withCredentials = Boolean(init?.withCredentials);
  }

  close() {
    this.readyState = MockEventSource.CLOSED;
  }
}

Object.defineProperty(window, "EventSource", {
  value: MockEventSource,
  configurable: true,
  writable: true,
});

Object.defineProperty(window, "Notification", {
  value: class MockNotification {
    static permission: NotificationPermission = "denied";
    static instances: Array<{ title: string; options?: NotificationOptions }> = [];
    onclick: (() => void) | null = null;
    constructor(readonly title: string, readonly options?: NotificationOptions) {
      MockNotification.instances.push({ title, options });
    }
    static requestPermission = async () => "denied" as NotificationPermission;
    close() {}
  },
  writable: true,
  configurable: true,
});

Object.defineProperty(window, "matchMedia", {
  value: vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })),
  writable: true,
});

class MockResizeObserver {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}

Object.defineProperty(window, "ResizeObserver", {
  value: MockResizeObserver,
  writable: true,
});

Object.defineProperty(globalThis, "ResizeObserver", {
  value: MockResizeObserver,
  writable: true,
});

// Mantine Autosize listens to document.fonts, which jsdom does not implement.
if (!document.fonts) {
  Object.defineProperty(document, "fonts", {
    value: {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      ready: Promise.resolve(),
    },
    writable: true,
    configurable: true,
  });
}

class MockAudioContext {
  currentTime = 0;
  destination = {};
  createOscillator() {
    return {
      frequency: { value: 0 },
      type: "sine",
      connect: vi.fn(),
      start: vi.fn(),
      stop: vi.fn(),
    };
  }
  createGain() {
    return {
      gain: {
        setValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
    };
  }
}

Object.defineProperty(window, "AudioContext", {
  value: MockAudioContext,
  writable: true,
});

Object.defineProperty(window, "turnstile", {
  value: {
    render: vi.fn((container: HTMLElement, options: Record<string, unknown>) => {
      const callback = options.callback;
      if (typeof callback === "function") setTimeout(() => callback("turnstile-token"), 0);
      return "test-widget";
    }),
    reset: vi.fn(),
    remove: vi.fn(),
  },
  writable: true,
});
