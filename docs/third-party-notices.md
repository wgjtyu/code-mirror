# Third-Party Notices

The production Agent embeds the Code Mirror Pi bridge but uses a user-provided
Node.js runtime. Pi SDK packages are installed into the Agent cache on first
use; they are not embedded in the Agent executable.

The authoritative dependency inventory is:

- `apps/pi-bridge/package.json` for direct dependencies.
- `apps/pi-bridge/package-lock.json` for exact transitive versions, integrity
  hashes, and declared license identifiers.
- `apps/pi-bridge/THIRD_PARTY_NOTICES.md` for the notices embedded with the
  bridge resources.

When distributing the bridge or installing its dependencies for users, retain
the Node.js license and npm package license and notice files.
