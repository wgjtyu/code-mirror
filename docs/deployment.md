# Deployment

## VPS Shape

The first production target is a single VPS running:

- Caddy or Nginx for HTTPS termination.
- `code-mirror-cloud` as a systemd service.
- SQLite under `/var/lib/code-mirror` for the initial single-user deployment.

## Windows Agent Updates

Set `code_mirror_agent_qiniu_bucket` and `code_mirror_agent_base_url` in `deploy/hosts.ini`. The release playbook derives the metadata URL as `code_mirror_agent_base_url/agent_version` and embeds it into Windows Agent binaries, so users do not configure it in the Agent settings page.

The same public location must serve the files referenced by `downloadUrl` and `incremental` in `agent_version`. The playbook derives the Qiniu object prefix from `code_mirror_agent_base_url`, uploads every artifact below that prefix with `qshell`, refreshes the metadata CDN cache, and verifies the remote manifest before reporting success.

Only after that does it prune old artifacts with `scripts/prune-agent-releases.sh`, so a failed or unverified release deletes nothing. Retention is per platform: the newest `code_mirror_agent_keep_full_count` (default 2) full packages and the newest `code_mirror_agent_keep_incremental_count` (default 10) incremental patches stay, while `agent_version` and objects that do not match a known release name are never deleted. Set `code_mirror_agent_prune_dry_run=true` to report planned deletions without deleting. Pruning fails the release rather than guessing when the listing, the just-published version, or the deletion outcome cannot be verified. See ADR-0080. Publish with:

```sh
ansible-playbook -i deploy/hosts.ini deploy/agent-release.yml
```

Run the focused retention fixture suite from the repository root with `deploy/tests/run-agent-release-prune-fixtures.sh`. It syntax-checks the release playbook, exercises the prune script against a simulated bucket, and verifies the playbook task's arguments and change reporting.

## Pi Prerequisites

Production Agent packages include the Code Mirror bridge, but not Node.js or
the Pi SDK dependencies. Users selecting the Pi backend only need Node.js 22.19
or newer. Windows devices that use Pi shell tools also need Git for Windows;
approved `bash` calls run through Git Bash and never fall back to CMD. On first
use, the Agent installs the pinned Pi SDK with npm in its versioned cache
directory. No path settings are required. The Agent uses the Code Mirror
`pi-bridge.v12` protocol and does not invoke Pi's CLI or RPC mode.
Pi chat credentials stay on the Agent device in the local Pi `auth.json`; only
literal API keys and OAuth records are accepted. Command-backed credentials are
rejected, and Cloud never stores chat messages, credentials, or model provider
configuration. Chat prompts can relay up to four bounded image or text
attachments in the request body; Cloud does not persist them. Version 8 adds
Agent-brokered workspace mutations and Web Inbox approvals for external files
and shell commands. Older sidecars keep their reported reduced capabilities and
cannot accept Pi approval operations.
Release and Wails builds fingerprint and prepare the bridge before compiling the
Agent. A missing or stale ignored bridge asset must fail or rebuild rather than
being silently embedded; see ADR-0070.

### Pi Chat Verification

After deploying Cloud/Web and updating the Agent, verify one Pi-only device and,
when available, one hybrid device:

1. Open an existing Pi session and confirm its text history loads without an
   OpenCode event connection.
2. Send a unique text prompt and confirm the session changes from busy to idle
   while the answer appears without reloading the page.
3. Start a second prompt, cancel it, and confirm the session returns to idle.
4. Reload the page and confirm the authoritative history snapshot contains the
   same text messages without duplicates.
5. Temporarily interrupt and restore the Agent connection. Confirm the Pi event
   stream reconnects and repairs from history rather than replaying stale data.
6. In browser network diagnostics, confirm the active Pi session has one
   `/coding-agent/events?sessionId=<native-pi-session-id>` stream. The public
   session ID is the native Pi SDK ID (ADR-0131); the stream must not expose a
   workspace path.
7. Review Cloud and Agent logs for subscription, reset, invalid-response, or
   tunnel timeout errors. Logs and Cloud storage must not contain prompt text,
   message text, credentials, workspace paths, or raw tool data. Session IDs
   are public native IDs and may appear in logs.
8. List the session's models as a viewer and confirm the response contains only
   bounded model metadata. Confirm a viewer cannot change the model, then change
   it as an operator and verify the selected pair survives closing and reopening
   the session. Repeat during an active prompt and confirm selection returns
   `409 session_busy` rather than interrupting the prompt.
9. Write and edit a file inside the selected workspace and confirm no approval
   is requested. Read or write one exact external file and run one harmless
   shell command; confirm each operation appears independently in the Web Inbox.
10. Approve one external operation for the session, restart the Agent, and
    confirm the same exact operation remains allowed while a different path or
    command still requests approval. Use **Clear session approvals** and confirm
    the exact operation requests approval again.
11. Leave an approval pending, navigate to another session and device, and
    confirm the Inbox still discovers it without exposing the path or command in
    a notification. Reject it and confirm the originating tool returns an error.
12. Confirm Cloud logs and browser-persisted storage contain no approval path,
    command, file content, shell output, or raw workspace filesystem identity.
13. While a Pi answer is streaming, confirm partial text appears before completion.
    Leave the chat and verify its Recent preview, activity time and order update
    without reopening it. Repeat from the device list, device Recent and Projects,
    including an update on a different device.
14. Fail the first chat history request, then restore connectivity without sending
    another prompt. Confirm the chat recovers automatically. Revoke shared access
    during a pending preview request and confirm its late response is not shown.
15. Inspect `pi_session_activity` frames on the account stream: they must contain
    only canonical identity, cursor and status, never bodies or native paths.
    History/status reads must not cause a continuous request loop. Hide the page
    and confirm Recent polling stops. Full streaming requires the updated Agent
    bridge as well as Cloud/Web; older bridges retain history revalidation.
16. Approve a harmless Pi shell command with an explicit 60-second timeout and
    confirm it receives a 60-second execution budget rather than 60 milliseconds.
    Confirm an omitted timeout uses the 120-second default, a request above 120
    seconds is rejected, and a timed-out command reports only `tool_timed_out`.
    On Windows, run `printf 'git-bash-ok\n'` and confirm the output to prove the
    command used Git Bash rather than CMD.
17. Enable LLM approval review with a reviewer model that differs from the
    session model and run one harmless external command. Confirm the decision
    appears in the approval history with reviewer outcome `allow` or `escalate`.
    Confirm an explicit escalation shows the model's reason in the actionable
    approval card, and that only the person handling that card can reject the
    request. Exercise a legacy sidecar `reject` response and confirm the Agent
    normalizes it to human escalation. A reviewer failure must ask you directly
    without presenting its internal error code as LLM feedback. Set the review
    timeout to a short value and confirm an overdue review escalates to a person,
    then change both the timeout and reviewer model while a Pi chat is open and
    confirm the next approval uses the new settings after saving without
    restarting the tunnel, reconnecting the device, or interrupting the chat.
18. Approve one external operation with a note and confirm the next model turn
    sees the note in the tool result. Reject another operation with a note and
    confirm the tool error contains both `approval_rejected` and the note. Confirm
    an oversized note disables every decision button, and that a session approval
    does not add the note to later automatically allowed calls. Deploy Cloud,
    then Agent, then Web; an old Agent rejects the new `note` field.

The release playbook fails if the update URL is missing or invalid. The Agent checks for a newer release after startup and verifies the downloaded executable before replacement.

## Agent Diagnostics And LogMansion

Agents send bounded, structured Pi lifecycle and operation diagnostics through
the authenticated Cloud tunnel. Cloud adds the authenticated device identity,
backend kind, Agent version, and platform before writing the event to its normal
logger. When Cloud LogMansion forwarding is enabled, these records appear with
the fixed message `agent diagnostic`. Tunnel lifecycle records use `agent tunnel
connected`, `agent tunnel replaced`, and `agent tunnel disconnected`.

Configure forwarding in `deploy/hosts.ini` or Ansible Vault using the variables
documented in `deploy/hosts.ini.example`:

```ini
code_mirror_log_enabled=true
code_mirror_log_backend=https://logs.example.com/
code_mirror_log_project_id=replace-with-project-id
code_mirror_log_key=replace-with-project-key
code_mirror_log_level=debug
```

The backend URL must end in `/` because the LogMansion client appends its API
path directly. For compatibility, a complete backend/project/key set enables
forwarding when `code_mirror_log_enabled` is omitted. The playbook rejects an
incomplete explicitly enabled configuration. Set
`code_mirror_log_enabled=false` to keep Cloud logs local only. The LogMansion
key is rendered only into the root-owned Cloud environment file and is never
sent to an Agent.

Diagnostics use the exact-key allowlist documented in ADR-0059 and enforced by
`packages/protocol/agent_diagnostics.go`. They do not contain workspace paths,
prompts or messages, request or session IDs,
provider or model data, credentials, environment variables, PIDs, or raw npm and
sidecar output. Sending diagnostics does not add a Pi fallback, retry a failed
runtime, or change a coding-agent response.

The Agent setting `允许上传敏感日志` is off by default. When an operator enables
it, subsequent Pi tool calls also produce bounded `agent sensitive diagnostic`
records containing the tool input, output, stable error code, and raw error
detail. Cloud associates each record with the Pi session ID, which is the native
SDK ID (ADR-0131); it does not log cwd as a separate field. Tool data may
contain business content, paths, tokens, or other credentials, so enable the
setting only for a troubleshooting window and turn it off afterward. Enabling
the setting is not retroactive and does not upload the local `detail.log` file.

With `pi-bridge.v7` and later, `pi.ready_stage` records identify the last bounded pre-ready
stage as `sdk_import`, `sdk_validate`, `model_runtime_create`, or `ready_write`.
See ADR-0060. Stage records contain no exception text or process output.

## Security Boundary

- Cloud accepts browser traffic over HTTPS.
- Agent connects outbound to Cloud over a persistent tunnel.
- Cloud never opens inbound connections to productivity devices.
- The Agent runs the Pi SDK sidecar locally and reaches Cloud only through the outbound tunnel.
- Do not publish local Pi runtime ports or workspaces through Caddy, Nginx, firewall rules, or tunnel products.

## Direct Transport STUN

The direct WebRTC data plane uses public STUN servers to discover each peer's
public address. The deployment does not install or expose a STUN service, and
no DNS record, UDP port, or firewall rule is needed for it.

Configure the list in the admin console at `/admin` under "直连 STUN". Cloud
stores it in `app_settings` under `direct.stun_urls` and serves it to the
Browser and the Agent through `/api/devices/{id}/direct/config` and the direct
offer request. Changes take effect on the next direct connection; no redeploy
is needed.

- An unconfigured installation uses a built-in list of public STUN servers.
- An empty list disables the direct data plane. The Cloud relay stays available.
- The list accepts at most eight `stun:` or `stuns:` URLs. Credentials and
  `turn:` URLs are rejected.
- `CODE_MIRROR_DIRECT_STUN_URLS` was removed. The console is the only source.

The Browser probes each configured server before it creates the real
`RTCPeerConnection`, keeps the servers that returned an `srflx` candidate, and
caches the selection for five minutes. If every probe fails, it gives ICE the
full list.

Public STUN servers are third-party services without an availability guarantee.
If direct transport cannot be established, Code Mirror continues through its
existing Cloud tunnel. The deployment does not provide TURN, so symmetric NAT
and other blocked peer-to-peer cases have no relay fallback. See ADR-0090.

## Optional Idle Web Push (VAPID)

Cloud can send Web Push notifications when a task the user started through Cloud with `prompt_async` reaches idle, so every Web Push subscription of the account receives the completion even when the page is suspended or closed, including a phone that did not start the task. The same browser channel also delivers interaction notifications (OpenCode permission requests and questions, and Pi approvals) even when no page is open. Idle and interaction pushes share one unopened-push budget; see the per-device suppression rule below. The feature is opt-in and requires a VAPID key pair plus a subscriber contact. All three values must be supplied together; the playbook and Cloud both reject a partial set, so Web Push either runs with a working signing setup or stays disabled.

Supply these inventory or Ansible Vault variables (documented in `deploy/hosts.ini.example`):

```ini
code_mirror_vapid_public_key=replace-with-generated-vapid-public-key
code_mirror_vapid_private_key=replace-with-generated-vapid-private-key
code_mirror_vapid_subject=mailto:admin@code-mirror.example.com
```

They render into the root-owned mode `0600` `/etc/code-mirror/cloud.env` as `CODE_MIRROR_VAPID_PUBLIC_KEY`, `CODE_MIRROR_VAPID_PRIVATE_KEY`, and `CODE_MIRROR_VAPID_SUBJECT`. The env-file template task runs with `no_log`; VAPID material must never be written to application logs. The deployment summary reports only whether idle Web Push is enabled or disabled, never the key values.

### Generation

Generate a fresh pair with the `web-push` Node package:

```sh
npx web-push generate-vapid-keys --json
```

The output contains `publicKey` and `privateKey` as base64url values. `code_mirror_vapid_subject` must be a `mailto:` address or an `https:` URL identifying the operator; the push service requires a way to contact you. Cloud validates at startup that the public key is an uncompressed P-256 point, the private key is a 32-byte scalar, the pair actually matches, and the subject parses. A misconfiguration that survives the all-or-none check therefore fails Cloud startup rather than producing unsigned pushes.

### Storage, backup, and rotation

Treat the VAPID private key as a credential, like the Cloud password and resource secret. Keep it in Ansible Vault or an equivalent secret store, never in `deploy/group_vars/all.yml`, plain `deploy/hosts.ini`, or commit. On the host it lives only inside the root-owned mode `0600` `cloud.env`; the service user reads it through systemd `EnvironmentFile`.

Backups matter because the private key signs every push. Losing it while keeping subscriptions means the Cloud can no longer sign and every send fails until the key is replaced. Include the Vault entry or `cloud.env` in disaster-recovery backups, and restrict access the same way you restrict the Cloud password.

Rotation is a new key pair plus a redeploy: update all three variables (keep the same subject or change it deliberately), rerun the playbook, and restart Cloud. Push subscriptions carry an application-server key; the Web client detects a mismatch against the new public key and automatically re-subscribes with the new key. Old subscriptions bound to the rotated key are discarded. There is no need to delete or re-add devices when rotating.

### Verification

After deployment, confirm the summary line reports idle Web Push enabled and Cloud started cleanly. In the Web UI, enable push notifications in Settings (the "Push notifications" panel); this requires the browser notification permission and, on iOS/iPadOS, an installed home-screen app (below). Then start a task from Cloud and let it run to idle while the page is closed or suspended. The completion should arrive as a native notification via the push-only service worker on every subscribed device, not only the browser that started the task. An approval or question raised while the page is closed should arrive the same way. Cloud's durable notification history remains authoritative regardless of whether any device displays a native notification.

### Native push delivery

Native pushes are not capped per subscription. The only throttle is connection-based presence: Cloud suppresses the push while the push target's browser client is still online (ADR-0099, ADR-0102, ADR-0117, ADR-0118). The target is the subscription with the most recent foreground activity; other clients on the same Pi device do not suppress the push. A client counts as online while any of its connections is alive: the account event stream, the device event stream, or its direct lease. A push-service `2xx` is only acceptance, never proof that the device displayed or opened the notification. A foreground activity acknowledgement records the subscription's last-activity timestamp, which last-device targeting uses, and refreshes the client's liveness; it no longer resets a counter or cancels queued pushes. The admin console lists each client's last connection and last activity.

The durable Cloud notification history remains authoritative and is available even when a device misses a native notification; the visible client reconciles it through the HTTP snapshot plus SSE invalidation stream, not over WSS. See ADR-0102 for the removal of the former unopened-push budget.

### Pi completion and approval notifications

Pi completions and approvals do not depend on Cloud observing the prompt or the raw event stream. The Agent reports each state change over the tunnel, and Cloud pushes the notification right away when no client of that device is connected. A connected page, over direct transport or relay, counts as present and suppresses the push, so a page that is open on the device receives no duplicate native notification. The push goes to the account's last-used subscription. Upgrade the Agent before Cloud: an old Cloud ignores the Agent report and keeps its own observation, but a new Cloud has no fallback source while the Agent is old, so notifications are lost in that order. See ADR-0099.

### iOS/iPadOS requirements

Web Push on iOS and iPadOS requires a device running iOS/iPadOS 16.4 or later, a secure (HTTPS) origin, and an installed standalone Web application: Safari will not enable push or notifications for a browser tab. Add Code Mirror to the Home Screen with Share → "Add to Home Screen", then open the installed app. The web client detects a non-installed iOS Safari context and reports that push requires installation instead of attempting to subscribe.

Notification permission must be granted from a user gesture: Safari only honors the permission prompt when the user explicitly activates the "Enable push" control (or otherwise triggers `Notification.requestPermission()` inside a tap/click handler). After the prompt, a same-origin visible client suppresses a duplicate native notification so history and toast converge; with no visible client the service worker shows the native notification.

### Single-Cloud-process limitation

Idle Web Push is designed for a single Cloud process. Cloud owns durable per-device Agent-event watchers and one per-device event subscriber, plus a durable per-subscription push outbox. Nothing in this deployment distributes that ownership: running multiple Cloud processes behind the proxy would race on watcher and outbox state. Until shared leasing/election, cross-process event and wake-up coordination, and safe outbox claiming exist, run exactly one Cloud process. See ADR-0039 for the full boundary and failure semantics.

## Initial Caddy Shape

If Caddy already serves other sites, keep the main `/etc/caddy/Caddyfile` and import per-site configs:

```caddyfile
import /etc/caddy/sites-enabled/*.caddy
```

The Code Mirror deployment writes `/etc/caddy/sites-enabled/code-mirror.caddy`:

```caddyfile
code-mirror.example.com {
	reverse_proxy unix//run/code-mirror/cloud.sock
}
```

## Initial systemd Shape

```ini
[Unit]
Description=Code Mirror Cloud
After=network.target

[Service]
Type=simple
User=code-mirror
Group=code-mirror
Environment=CODE_MIRROR_ENV=production
Environment=CODE_MIRROR_CLOUD_SOCKET=/run/code-mirror/cloud.sock
Environment=CODE_MIRROR_DB_PATH=/var/lib/code-mirror/code-mirror.db
Environment=CODE_MIRROR_PUBLIC_URL=https://code-mirror.example.com
Environment=CODE_MIRROR_CLOUD_PASSWORD=replace-with-a-long-password
Environment=CODE_MIRROR_RESOURCE_SECRET=replace-with-a-long-random-secret
ExecStartPre=+/usr/bin/setfacl --set u::rwx,u:caddy:--x,g::---,m::--x,o::---,d:u::rwx,d:u:caddy:rw-,d:g::---,d:m::rw-,d:o::--- /run/code-mirror
ExecStart=/usr/local/bin/code-mirror-cloud
ExecStartPost=+/usr/bin/setfacl --set u::rwx,u:caddy:--x,g::---,m::--x,o::---,d:u::rwx,d:u:caddy:rw-,d:g::---,d:m::rw-,d:o::--- /run/code-mirror
Restart=always
RestartSec=5
RuntimeDirectory=code-mirror
RuntimeDirectoryMode=0700
UMask=0007
ReadWritePaths=/var/lib/code-mirror /run/code-mirror

[Install]
WantedBy=multi-user.target
```

The production playbook installs the `acl` package whenever Unix socket mode is enabled, independently of its overridable base-package list. On every Cloud start, a root-privileged `ExecStartPre` installs the access and default ACLs before Cloud can create the socket, ensuring the new socket inherits Caddy's `rw-` entry. Systemd then reapplies its `RuntimeDirectoryMode=0700` baseline while launching Cloud, which can reset the directory access ACL mask, so an identical `ExecStartPost` restores the effective mask afterward. The named `caddy` user receives only traverse (`--x`) access to the directory; Caddy can connect but cannot list, create, or delete directory entries. The Cloud data directory remains mode `0700`, Cloud uses `UMask=0007`, and explicit ACL entries provide the narrow runtime-directory exception while keeping its owning-group entry at `---`. Cloud remains `code-mirror:code-mirror` without access to Caddy's TLS private key.

Older playbook versions added `caddy` to the persistent `code-mirror` group. Deployment now checks that specific membership with `getent` and removes only it with `gpasswd --delete`, preserving Caddy's other supplementary groups and never restarting Caddy. The running process can retain the old GID in memory, but the private data-directory mode and runtime `group::---` ACL immediately prevent it from granting access.

The Cloud application directory and binary are root-owned mode `0755`, so the service user can execute but cannot replace its own binary.

Caddy is never restarted by this playbook. Its first play preflights and confirms every target host, one at a time, before the deployment play can install packages, build Cloud, create directories, or write any Cloud- or Caddy-managed file. Its second, read-only play recalculates and guards every approved snapshot before the third, per-host deployment play can begin. It renders and hashes the same Caddy template used for deployment in controller memory, along with the local certificate and key SHA-256 hashes, then compares them with the remote certificate, key, site config, and root-owned mode `0600` state at `{{ code_mirror_env_dir }}/caddy-reload.state`. No certificate or key contents are stored in state.

If those comparisons find no drift, deployment continues without a Caddy warning or reload. If a reload is required, the playbook warns with the host and non-secret reasons, then stops before any Cloud- or Caddy-managed file changes unless the operator types exactly `RELOAD CADDY`. Hosts run one at a time so each host has its own acknowledgement; a rejection aborts the complete play. Non-interactive automation must explicitly set `-e code_mirror_confirm_caddy_reload=true`. The all-host guard then recalculates and strictly compares every complete approved snapshot before any deployment write; a changed local input or remote observation, including an illegal state path, aborts and requires a full rerun. After every guard passes, the normal interval before each host's deployment is unavoidable. A rejected or incorrect confirmation leaves managed files unchanged. A state path that is a directory, symlink, or other non-regular object is identified during preflight and must be manually removed or repaired before deployment.

`ansible-playbook --check deploy/cloud.yml` runs only the read-only preflight. It reports predicted reload drift, does not prompt or require confirmation, and ends before deployment writes or a real reload.

Run the focused fixture suite with `deploy/tests/run-caddy-reload-fixtures.sh`.

After confirmation, Cloud handlers are flushed and local socket or TCP health is verified before Caddy reload. The socket check runs as the configured Caddy user, verifying the proxy can traverse the runtime directory and connect rather than merely proving root access. A site-config change uses ordinary `caddy reload`; a certificate, key, or state-only change uses `caddy reload --force`. Successful reload state is written only after reload; failures or interruption therefore cause a retry on the next run. Cloud itself can restart when its binary, environment, or systemd unit changes.

The reload is not isolated to the Code Mirror site: current Caddy streaming behavior can close all `reverse_proxy` WebSocket connections on every configuration reload, including WSS connections for unrelated sites sharing the instance. Schedule confirmed reloads accordingly.

This reload path depends on Caddy's admin API, enabled by default in the standard package. Configuring `admin off` causes reload to fail and leaves the hash state mismatched until the admin API is restored.

For a guided VPS deployment, use `docs/production-playbook.md` and `deploy/cloud.yml`.
