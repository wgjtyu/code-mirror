# macOS App Distribution

This document describes the signed, notarized macOS Agent build for sharing with
other people. It is separate from the auto-update release pipeline, which ships
bare binaries.

## Why a separate build

`deploy/agent-release.yml` builds the macOS Agent with `-nopackage`. The updater
replaces `Contents/MacOS/code-mirror-agent` at runtime, so that artifact must be
a bare executable.

A shareable app must be a `.app` bundle signed with Developer ID. Replacing the
executable inside a signed bundle invalidates the signature, so the shared build
sets `UpdateURL` to an empty string. The Updates section is hidden when no update
endpoint is embedded.

## Prerequisites

- macOS 13 or later on the build Mac.
- Xcode Command Line Tools and `notarytool`.
- Go, Node.js, pnpm and Wails.
- A `Developer ID Application` certificate in the login Keychain.
- A `notarytool` Keychain profile.

Check the signing identity:

```sh
security find-identity -v -p codesigning
```

Create a notarization profile with an Apple ID and an app-specific password:

```sh
xcrun notarytool store-credentials code-mirror-notary \
  --apple-id "you@example.com" \
  --team-id "TEAMID" \
  --password "app-specific-password"
```

Or use an App Store Connect API key:

```sh
xcrun notarytool store-credentials code-mirror-notary \
  --key "$HOME/private/AuthKey_XXXXXXXXXX.p8" \
  --key-id "XXXXXXXXXX" \
  --issuer "00000000-0000-0000-0000-000000000000"
```

The profile is stored in the Keychain. Do not put credentials in this repository.

The notary credentials must belong to the **same Apple Developer team** as the
Developer ID certificate. A company API key cannot notarize an app signed by a
personal team; the submission can stay `In Progress` and never complete.

## Build and package

```sh
SIGN_IDENTITY="Developer ID Application: Guojie Wang (AZE7644HM2)" \
NOTARY_PROFILE=code-mirror-notary \
scripts/build-agent-macos-app.sh
```

Defaults:

- Architecture: `universal` (Apple Silicon and Intel).
- Minimum macOS: `13.0`.
- Version: `YYYYMMDD_HHMMSS_<git-short-hash>`.
- Output directory: `dist/`.

The script performs these steps:

1. Rebuild and embed the current Pi bridge assets.
2. Install the frontend dependencies with a frozen lockfile and build it.
3. Run `wails build` with the `prod` tag and an empty `UpdateURL`.
4. Sign the `.app` with Developer ID, Hardened Runtime and a secure timestamp.
5. Notarize the app, then staple the ticket.
6. Create a DMG with the app, an Applications link and a README.
7. Sign, notarize and staple the DMG.
8. Write a SHA-256 checksum file.

If `NOTARY_PROFILE` is empty and no API key arguments are given, the script
signs the app and creates the DMG but skips notarization. macOS then shows the
Gatekeeper warning.

To avoid a Keychain profile, pass the App Store Connect API key directly:

```sh
SIGN_IDENTITY="Developer ID Application: Guojie Wang (AZE7644HM2)" \
NOTARY_KEY="$HOME/.appstoreconnect/private_keys/AuthKey_XXXXXXXXXX.p8" \
NOTARY_KEY_ID=XXXXXXXXXX \
NOTARY_ISSUER=00000000-0000-0000-0000-000000000000 \
scripts/build-agent-macos-app.sh
```

You can also use the matching flags: `--notary-key`, `--notary-key-id` and
`--notary-issuer`.

Useful overrides:

```sh
# Apple Silicon only
scripts/build-agent-macos-app.sh --arch arm64

# Custom version and output directory
scripts/build-agent-macos-app.sh --version 1.0.0 --out-dir /tmp/release

# Ad-hoc signing only, no Developer ID
scripts/build-agent-macos-app.sh --sign ""
```

## Output

```text
dist/Code-Mirror-Agent_<version>_macOS_universal.dmg
dist/Code-Mirror-Agent_<version>_macOS_universal.dmg.sha256
```

## Verify before sharing

```sh
codesign --verify --deep --strict --verbose=2 "apps/agent/build/bin/Code Mirror Agent.app"
codesign -dv --verbose=4 "apps/agent/build/bin/Code Mirror Agent.app"
xcrun stapler validate "apps/agent/build/bin/Code Mirror Agent.app"
xcrun stapler validate "dist/Code-Mirror-Agent_<version>_macOS_universal.dmg"
spctl -a -vvv -t exec "apps/agent/build/bin/Code Mirror Agent.app"
```

Test on a clean macOS user account:

1. Download the DMG through a browser so macOS adds the quarantine attribute.
2. Mount the DMG and drag the app to Applications.
3. Open the app and confirm macOS does not block it.
4. Enter a Cloud URL, Device ID and Device Token.
5. Add a workspace root and run one Pi chat.

## Recipient requirements

The app does not bundle Node.js or the Pi SDK.

- Node.js 22.19 or newer with npm. The official installer and Homebrew are
  detected. Node installed only through a shell version manager may not be
  found because Finder launches apps with a minimal `PATH`.
- Pi model credentials in `~/.pi/agent/auth.json`. The Agent has no Pi login
  page. If the recipient has not used Pi, install the Pi CLI once, run `pi` and
  use `/login`.
- Network access on the first Pi use. The Agent runs `npm ci` for the pinned
  `@earendil-works/pi-coding-agent` package in
  `~/Library/Caches/code-mirror-agent/pi-bridge/<hash>/`.

The app shares the Pi agent directory with other Pi installations:

- `~/.pi/agent/auth.json` for model credentials.
- `~/.pi/agent/models.json` for custom providers and models.
- `~/.pi/agent/sessions/` for session history.
- `~/.pi/agent/extensions/` for user extensions. Extensions run with the full
  local authority of the Agent process.

The Agent does not execute the user's `pi` CLI.

## Security notes

- Give each recipient a separate Cloud device record and token.
- Set the narrowest workspace roots that the recipient needs.
- Do not enable auto-update in this build.
- Do not reuse the auto-update release artifacts for the shared app. They are
  bare binaries and cannot replace a signed bundle safely.
