Code Mirror Agent
=================

Install
-------
1. Drag "Code Mirror Agent.app" to the Applications folder.
2. Open Code Mirror Agent from Applications.

Requirements
------------
- macOS 13 or later.
- Node.js 22.19 or later with npm.
  Install it from https://nodejs.org/ or with Homebrew: brew install node@22
- Pi model credentials in ~/.pi/agent/auth.json.
  If you have not used Pi before, install the Pi CLI once and run:
    pi
    /login
- Internet access on the first Pi use. The Agent downloads the pinned Pi SDK
  into its own cache at that time.

Connect
-------
1. Open Settings.
2. Enter the Cloud URL, Device ID and Device Token.
3. Add one workspace root per line.
4. Choose Save & Apply.

The Agent starts an outbound tunnel. No inbound port is opened.

Updates
-------
This build has no auto-update endpoint. To update, replace the app with a newer
DMG. Do not replace files inside the app bundle manually.

Local data
----------
- Agent configuration:
  ~/Library/Application Support/code-mirror-agent/config.json
- Pi configuration, credentials and sessions:
  ~/.pi/agent/
- Agent logs:
  ~/Library/Caches/code-mirror-agent/logs/detail.log

If macOS blocks the app
-----------------------
This build is signed and notarized. If macOS still blocks it, open
System Settings > Privacy & Security and choose Open Anyway.
