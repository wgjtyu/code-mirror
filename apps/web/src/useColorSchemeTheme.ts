import { useComputedColorScheme } from "@mantine/core";
import { useEffect } from "react";

const themeColorByScheme: Record<"light" | "dark", string> = {
    light: "#eef6ff",
    dark: "#0d1320",
};

/**
 * Keeps the browser/PWA chrome color in sync with the resolved Mantine color
 * scheme. The initial value is applied by the pre-paint script in index.html;
 * this only covers later auto-detection or manual switches.
 */
export function useColorSchemeThemeColor() {
    const computedColorScheme = useComputedColorScheme("light");
    useEffect(() => {
        const meta = document.querySelector('meta[name="theme-color"]');
        if (!meta) return;
        meta.setAttribute("content", themeColorByScheme[computedColorScheme]);
    }, [computedColorScheme]);
}
