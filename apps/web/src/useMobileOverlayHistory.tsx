import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useRef } from "react";

type OverlayEntry = {
  onClose: () => void;
};

type MobileOverlayContextValue = {
  isMobile: boolean;
  register: (id: string, onClose: () => void) => void;
  unregister: (id: string) => void;
  notifyOpened: (id: string) => void;
  notifyClosed: (id: string) => void;
};

const MobileOverlayContext = createContext<MobileOverlayContextValue | null>(null);

const OVERLAY_STATE_KEY = "__cm_mobile_overlay__";

export function MobileOverlayProvider({ children, isMobile }: { children: ReactNode; isMobile: boolean }) {
  const registryRef = useRef<Map<string, OverlayEntry>>(new Map());
  const stackRef = useRef<string[]>([]);
  const closingIdRef = useRef<string | null>(null);
  const handlingPopRef = useRef(false);

  const register = useCallback((id: string, onClose: () => void) => {
    registryRef.current.set(id, { onClose });
  }, []);

  const unregister = useCallback((id: string) => {
    registryRef.current.delete(id);
  }, []);

  const notifyOpened = useCallback((id: string) => {
    if (!isMobile) return;
    if (stackRef.current.includes(id)) return;
    stackRef.current = [...stackRef.current, id];
    window.history.pushState({ [OVERLAY_STATE_KEY]: id }, "");
  }, [isMobile]);

  const notifyClosed = useCallback((id: string) => {
    if (!isMobile) return;
    if (handlingPopRef.current) return;
    const stack = stackRef.current;
    if (!stack.includes(id)) return;
    closingIdRef.current = id;
    window.history.back();
  }, [isMobile]);

  useEffect(() => {
    if (!isMobile) return;

    const onPopState = (event: PopStateEvent) => {
      const stack = stackRef.current;
      if (stack.length === 0) return;

      const topId = stack[stack.length - 1];

      if (closingIdRef.current === topId) {
        stackRef.current = stack.slice(0, -1);
        closingIdRef.current = null;
        return;
      }

      if (closingIdRef.current !== null) {
        stackRef.current = stack.slice(0, -1);
        closingIdRef.current = null;
        return;
      }

      const entry = registryRef.current.get(topId);
      if (!entry) {
        stackRef.current = stack.slice(0, -1);
        return;
      }
      handlingPopRef.current = true;
      stackRef.current = stack.slice(0, -1);
      try {
        entry.onClose();
      } finally {
        handlingPopRef.current = false;
      }
    };

    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [isMobile]);

  const value = useMemo<MobileOverlayContextValue>(
    () => ({ isMobile, register, unregister, notifyOpened, notifyClosed }),
    [isMobile, register, unregister, notifyOpened, notifyClosed]
  );

  return <MobileOverlayContext.Provider value={value}>{children}</MobileOverlayContext.Provider>;
}

export function useMobileOverlay(id: string, opened: boolean, onClose: () => void) {
  const ctx = useContext(MobileOverlayContext);
  const isMobile = Boolean(ctx?.isMobile);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const wasOpenedRef = useRef(false);
  const closingViaHandleRef = useRef(false);

  useEffect(() => {
    if (!ctx) return;
    ctx.register(id, () => onCloseRef.current());
    return () => ctx.unregister(id);
  }, [ctx, id]);

  useEffect(() => {
    if (!ctx) return;
    if (opened) {
      wasOpenedRef.current = true;
      closingViaHandleRef.current = false;
      ctx.notifyOpened(id);
    } else if (wasOpenedRef.current && !closingViaHandleRef.current) {
      wasOpenedRef.current = false;
      ctx.notifyClosed(id);
    }
  }, [ctx, id, opened]);

  const handleClose = useCallback(() => {
    closingViaHandleRef.current = true;
    if (ctx) ctx.notifyClosed(id);
    onClose();
  }, [ctx, id, onClose]);

  return { handleClose, isMobile };
}
