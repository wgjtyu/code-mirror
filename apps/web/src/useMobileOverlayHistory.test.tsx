import { act, renderHook } from "@testing-library/react";
import { ReactNode, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { MobileOverlayProvider, useMobileOverlay } from "./useMobileOverlayHistory";

function wrapper(isMobile: boolean) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <MobileOverlayProvider isMobile={isMobile}>{children}</MobileOverlayProvider>;
  };
}

function useTestOverlay(id: string, initialOpened: boolean) {
  const [opened, setOpened] = useState(initialOpened);
  const onClose = () => setOpened(false);
  const { handleClose } = useMobileOverlay(id, opened, onClose);
  return { opened, setOpened, handleClose };
}

describe("useMobileOverlayHistory", () => {
  it("desktop: opening overlay does not push history state", () => {
    const initialLength = window.history.length;
    const { result } = renderHook(() => useTestOverlay("test-modal", false), { wrapper: wrapper(false) });

    act(() => result.current.setOpened(true));

    expect(window.history.length).toBe(initialLength);
  });

  it("mobile: opening overlay pushes history state", () => {
    const initialLength = window.history.length;
    const { result } = renderHook(() => useTestOverlay("test-modal", false), { wrapper: wrapper(true) });

    act(() => result.current.setOpened(true));

    expect(window.history.length).toBe(initialLength + 1);
  });

  it("mobile: popstate closes the overlay", () => {
    const { result } = renderHook(() => useTestOverlay("test-modal", false), { wrapper: wrapper(true) });

    act(() => result.current.setOpened(true));
    expect(result.current.opened).toBe(true);

    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    expect(result.current.opened).toBe(false);
  });

  it("mobile: handleClose (close button) closes overlay and history stack stays balanced", () => {
    const { result } = renderHook(() => useTestOverlay("test-modal", false), { wrapper: wrapper(true) });

    act(() => result.current.setOpened(true));
    expect(result.current.opened).toBe(true);

    const historyBackSpy = vi.spyOn(window.history, "back").mockImplementation(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    act(() => result.current.handleClose());

    expect(result.current.opened).toBe(false);
    expect(historyBackSpy).toHaveBeenCalled();

    historyBackSpy.mockRestore();
  });

  it("mobile: closing via external state change consumes history entry", () => {
    const { result } = renderHook(() => useTestOverlay("test-modal", false), { wrapper: wrapper(true) });

    act(() => result.current.setOpened(true));
    expect(result.current.opened).toBe(true);

    const historyBackSpy = vi.spyOn(window.history, "back").mockImplementation(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    act(() => result.current.setOpened(false));

    expect(result.current.opened).toBe(false);
    expect(historyBackSpy).toHaveBeenCalled();

    historyBackSpy.mockRestore();
  });

  it("mobile: nested overlays close topmost on back", () => {
    function useTwoOverlays() {
      const [firstOpen, setFirstOpen] = useState(false);
      const [secondOpen, setSecondOpen] = useState(false);
      const first = useMobileOverlay("first", firstOpen, () => setFirstOpen(false));
      const second = useMobileOverlay("second", secondOpen, () => setSecondOpen(false));
      return { firstOpen, secondOpen, setFirstOpen, setSecondOpen, firstHandleClose: first.handleClose, secondHandleClose: second.handleClose };
    }

    const { result } = renderHook(() => useTwoOverlays(), { wrapper: wrapper(true) });

    act(() => result.current.setFirstOpen(true));
    act(() => result.current.setSecondOpen(true));
    expect(result.current.firstOpen).toBe(true);
    expect(result.current.secondOpen).toBe(true);

    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    expect(result.current.secondOpen).toBe(false);
    expect(result.current.firstOpen).toBe(true);

    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    expect(result.current.firstOpen).toBe(false);
  });
});
