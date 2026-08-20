#!/bin/sh
set -eu

fixture_root=/tmp/code-mirror-caddy-reload-fixture
check_root=/tmp/code-mirror-caddy-reload-check-fixture
confirmation_root=/tmp/code-mirror-caddy-reload-confirmation-fixture
snapshot_guard_root=/tmp/code-mirror-caddy-reload-snapshot-guard-fixture
stun_template_root=/tmp/code-mirror-stun-template-fixture
stun_disable_root=/tmp/code-mirror-stun-disable-fixture
stun_enabled_preflight_root=/tmp/code-mirror-stun-enabled-preflight-fixture
vapid_root=/tmp/code-mirror-vapid-fixture
vapid_inventory_root=/tmp/code-mirror-vapid-inventory-fixture
logging_root=/tmp/code-mirror-logging-fixture

cleanup() {
  rm -rf "$fixture_root" "$check_root" "$confirmation_root" "$snapshot_guard_root" "$stun_template_root" "$stun_disable_root" "$stun_enabled_preflight_root" "$vapid_root" "$vapid_inventory_root" "$logging_root"
}

trap cleanup EXIT HUP INT TERM
cleanup

ansible-playbook -i 'localhost,' --syntax-check deploy/cloud.yml
ansible-playbook -i 'localhost,' deploy/tests/caddy-reload-preflight-fixture.yml
ansible-playbook -i 'localhost,' --check deploy/tests/caddy-reload-check-fixture.yml
ansible-playbook -i 'localhost,' deploy/tests/stun-template-fixture.yml
ansible-playbook -i 'localhost,' deploy/tests/stun-disable-fixture.yml
ansible-playbook -i 'localhost,' deploy/tests/stun-enabled-preflight-fixture.yml
ansible-playbook -i 'localhost,' deploy/tests/vapid-env-template-fixture.yml
ansible-playbook -i deploy/tests/inventory/vapid-precedence.ini deploy/vapid-inventory-precedence-fixture.yml
ansible-playbook -i 'localhost,' deploy/tests/logging-env-template-fixture.yml

if printf 'not confirmed\n' | ansible-playbook -i 'fixture-first,fixture-second,' deploy/tests/caddy-reload-confirmation-fixture.yml; then
  printf '%s\n' 'confirmation fixture unexpectedly succeeded' >&2
  exit 1
fi

test ! -e "$confirmation_root/fixture-first/deployment-write"
test ! -e "$confirmation_root/fixture-second/deployment-write"

if ansible-playbook -i 'fixture-first,fixture-second,' deploy/tests/caddy-reload-snapshot-guard-fixture.yml; then
  printf '%s\n' 'snapshot guard fixture unexpectedly succeeded' >&2
  exit 1
fi

test ! -e "$snapshot_guard_root/fixture-first/deployment-write"
test ! -e "$snapshot_guard_root/fixture-second/deployment-write"
