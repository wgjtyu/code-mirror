import React from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <main className="shell">
      <section className="card">
        <p className="eyebrow">Code Mirror</p>
        <h1>Agent is running</h1>
        <p>Configure Cloud URL, Device ID, Device Token, and workspace roots through environment variables for this build.</p>
      </section>
    </main>
  </React.StrictMode>,
);
