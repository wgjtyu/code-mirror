import { render } from "@testing-library/react";
import { MantineProvider } from "@mantine/core";
import { afterEach, describe, expect, it } from "vitest";
import { useColorSchemeThemeColor } from "./useColorSchemeTheme";

function Probe() {
    useColorSchemeThemeColor();
    return null;
}

function themeColorMeta() {
    const meta = document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    document.head.appendChild(meta);
    return meta;
}

describe("useColorSchemeThemeColor", () => {
    afterEach(() => {
        document.querySelector('meta[name="theme-color"]')?.remove();
        window.localStorage.clear();
        document.documentElement.removeAttribute("data-mantine-color-scheme");
    });

    it("uses the dark chrome color for a dark scheme", () => {
        const meta = themeColorMeta();
        render(
            <MantineProvider forceColorScheme="dark">
                <Probe />
            </MantineProvider>,
        );
        expect(meta.getAttribute("content")).toBe("#0d1320");
    });

    it("uses the light chrome color for a light scheme", () => {
        const meta = themeColorMeta();
        render(
            <MantineProvider forceColorScheme="light">
                <Probe />
            </MantineProvider>,
        );
        expect(meta.getAttribute("content")).toBe("#eef6ff");
    });
});
