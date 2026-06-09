# Production Playbook

This playbook deploys the Cloud service and embedded Web UI to a VPS for personal use.

## Prerequisites

- A VPS reachable over SSH.
- A domain pointed at the VPS.
- Ansible installed locally.
- systemd on the VPS.
- Local Go and Node.js toolchains.

## Deploy

Create an inventory from the example:

```sh
cp deploy/hosts.ini.example deploy/hosts.ini
```

Edit `deploy/hosts.ini` and set the host, domain, public URL, and `code_mirror_cloud_password`. You can also put secrets in Ansible Vault instead of plain inventory.

Run the playbook:

```sh
ansible-playbook -i deploy/hosts.ini deploy/cloud.yml
```

The script performs these steps:

- Builds the Web UI.
- Embeds the Web UI into the Cloud binary.
- Builds `dist/code-mirror-cloud`.
- Uploads the binary to the VPS.
- Renders `/etc/code-mirror/cloud.env` with production settings.
- Renders a systemd service.
- Renders Caddy config.
- Restarts Cloud and reloads Caddy.

## Verify Cloud

```sh
curl https://code-mirror.example.com/healthz
```

Then open `https://code-mirror.example.com` in a browser and log in as `admin` with `CODE_MIRROR_CLOUD_PASSWORD`.

## Register Agent

In the Web UI, register a device and copy the returned token. Run the Agent on your productivity device:

```sh
CODE_MIRROR_CLOUD_URL=https://code-mirror.example.com \
CODE_MIRROR_DEVICE_ID=dev_xxx \
CODE_MIRROR_DEVICE_TOKEN=token_from_web \
CODE_MIRROR_WORKSPACE_ROOTS="$HOME/work:$HOME/src" \
dist/code-mirror-agent
```

## Rollback

The playbook replaces `/opt/code-mirror/code-mirror-cloud`. To roll back, copy a previous binary to that path and restart:

```sh
sudo systemctl restart code-mirror-cloud
```

## Logs

```sh
sudo journalctl -u code-mirror-cloud -f
```
