# Third-Party Notices

Code Mirror distributes this bridge together with the third-party components
listed below. Install this file alongside the bridge and its npm dependencies.

## Pi Coding Agent

`@earendil-works/pi-coding-agent` version `0.84.1` and its Pi workspace
packages are released under the MIT License. The source repository is:

<https://github.com/earendil-works/pi>

Copyright (c) Mario Zechner and contributors.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

The Pi package's transitive dependency versions and declared licenses are
recorded in `apps/pi-bridge/package-lock.json`. At the pinned lockfile
revision, the runtime dependency tree declares 72 MIT, 48 Apache-2.0, 13
BSD-3-Clause, 5 BlueOak-1.0.0, 8 ISC, and 1 0BSD package licenses. Their
package license files remain in the staged `node_modules` tree where supplied
by npm.

## Node.js

The embedded Node.js runtime is Node `22.23.1`, downloaded from the official
Node.js distribution with a pinned SHA-256 checksum. Node.js is distributed
under the license included at `node/LICENSE` in the runtime. Node.js also
publishes its third-party notices at:

<https://github.com/nodejs/node/blob/v22.23.1/LICENSE>

## Other Runtime Dependencies

The bridge includes runtime dependencies from the npm lockfile, including
`@silvia-odwyer/photon-node`, `@mariozechner/clipboard`, AWS SDK packages,
Anthropic SDK, `chalk`, `cross-spawn`, `diff`, `glob`, `grok-mermaid`,
`highlight.js`, `ignore`, `jiti`, `minimatch`, `proper-lockfile`, `semver`,
`typebox`, `undici`, and `yaml`, plus their transitive dependencies. Exact
versions, integrity hashes, and declared license identifiers are maintained in
`apps/pi-bridge/package-lock.json`.

This notice is informational and does not replace the license text or notice
files shipped inside individual npm packages.
