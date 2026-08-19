# Third-Party Notices

The production Agent embeds a Node.js runtime and the Pi coding-agent bridge.
The distributable runtime includes `apps/pi-bridge/THIRD_PARTY_NOTICES.md`.

The authoritative dependency inventory is:

- `apps/pi-bridge/package.json` for direct dependencies.
- `apps/pi-bridge/package-lock.json` for exact transitive versions, integrity
  hashes, and declared license identifiers.
- `apps/pi-bridge/THIRD_PARTY_NOTICES.md` for the notices shipped with the
  embedded runtime.

Release builds must not remove package license files from the staged runtime.
The Node.js license is staged as `node/LICENSE`; npm package license and notice
files are retained under the copied production `node_modules` tree.
