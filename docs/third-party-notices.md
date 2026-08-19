# Third-Party Notices

The production Agent uses a user-provided Node.js runtime and the Pi
coding-agent bridge. Code Mirror does not embed Node.js, Pi SDK packages, or
their dependencies in the Agent executable.

The authoritative dependency inventory is:

- `apps/pi-bridge/package.json` for direct dependencies.
- `apps/pi-bridge/package-lock.json` for exact transitive versions, integrity
  hashes, and declared license identifiers.
- `apps/pi-bridge/THIRD_PARTY_NOTICES.md` for the notices that accompany a
  separately distributed bridge installation.

When distributing the bridge or installing its dependencies for users, retain
the Node.js license and npm package license and notice files.
