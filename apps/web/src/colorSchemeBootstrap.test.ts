import { describe, expect, it } from "vitest";
import indexSource from "../index.html?raw";

describe("apps/web/index.html color scheme bootstrap", () => {
    it("resolves the stored Mantine scheme before the first paint", () => {
        expect(indexSource).toContain('name="color-scheme" content="light dark"');
        expect(indexSource).toContain('localStorage.getItem("mantine-color-scheme-value")');
        expect(indexSource).toContain('setAttribute("data-mantine-color-scheme", scheme)');
        expect(indexSource).toContain('window.matchMedia("(prefers-color-scheme: dark)")');
    });

    it("keeps the browser chrome color in sync with the resolved scheme", () => {
        expect(indexSource).toContain('var lightThemeColor = "#eef6ff";');
        expect(indexSource).toContain('var darkThemeColor = "#0d1320";');
    });
});
