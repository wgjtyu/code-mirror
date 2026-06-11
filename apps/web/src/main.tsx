import React from "react";
import { createRoot } from "react-dom/client";
import { MantineProvider, createTheme } from "@mantine/core";
import { Notifications } from "@mantine/notifications";
import { Root } from "./App";
import "@mantine/core/styles.css";
import "@mantine/notifications/styles.css";
import "./styles.scss";

const theme = createTheme({
  primaryColor: "blue",
  fontFamily: '"IBM Plex Sans", ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif',
  fontFamilyMonospace: '"JetBrains Mono", ui-monospace, SFMono-Regular, Consolas, monospace',
  defaultRadius: "lg",
  headings: {
    fontWeight: "700",
    textWrap: "balance",
  },
});

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <MantineProvider theme={theme} defaultColorScheme="light">
      <Notifications position="top-right" />
      <Root />
    </MantineProvider>
  </React.StrictMode>,
);
