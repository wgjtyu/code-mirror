import { useState } from "react";
import { Device, deleteDevice, rotateDeviceCredentials } from "./api";
import { errorMessage } from "./appHelpers";

export type DeviceLifecycleAction = "rotate" | "delete";

type Options = {
  addNotificationHistory: (item: {
    title: string;
    message: string;
    color?: string;
  }) => void;
  navigateHome: () => void;
  purgeDeviceData: (deviceId: string) => Promise<void>;
  refreshDevices: () => Promise<void>;
  refreshMyShares: () => Promise<void>;
  refreshProjectResources: () => Promise<unknown>;
  refreshSessionResources: () => Promise<void>;
};

export function useDeviceLifecycleActions({
  addNotificationHistory,
  navigateHome,
  purgeDeviceData,
  refreshDevices,
  refreshMyShares,
  refreshProjectResources,
  refreshSessionResources,
}: Options) {
  const [action, setAction] = useState<DeviceLifecycleAction | null>(null);
  const [target, setTarget] = useState<Device | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [newToken, setNewToken] = useState("");

  function open(nextAction: DeviceLifecycleAction, device: Device) {
    setAction(nextAction);
    setTarget(device);
    setError("");
    setNewToken("");
  }

  function close() {
    if (busy) return;
    setAction(null);
    setTarget(null);
    setError("");
    setNewToken("");
  }

  async function rotate() {
    if (!target || busy) return;
    setBusy(true);
    setError("");
    let result: Awaited<ReturnType<typeof rotateDeviceCredentials>>;
    try {
      result = await rotateDeviceCredentials(target.id);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
      return;
    }
    setTarget(result.device);
    setNewToken(result.token);
    addNotificationHistory({
      title: "Device credentials re-associated",
      message: `${result.device.name} received a new Agent token.`,
      color: "cyan",
    });
    await refreshDevices().catch(() => undefined);
    setBusy(false);
  }

  async function remove() {
    if (!target || busy) return;
    setBusy(true);
    setError("");
    try {
      await deleteDevice(target.id);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
      return;
    }
    const deleted = target;
    navigateHome();
    // Server deletion is irreversible at this point; never leave a modal retry
    // that would repeat DELETE and turn a successful action into a 404.
    setAction(null);
    setTarget(null);
    setError("");
    setNewToken("");
    setBusy(false);
    let cleanupFailed = false;
    try {
      await purgeDeviceData(deleted.id);
    } catch {
      cleanupFailed = true;
    }
    await Promise.allSettled([
      refreshDevices(),
      refreshProjectResources(),
      refreshSessionResources(),
      refreshMyShares(),
    ]);
    if (cleanupFailed) {
      addNotificationHistory({
        title: "Device deleted, local cleanup incomplete",
        message: `${deleted.name} was deleted from Cloud. Local cached data will be retried during the next device refresh.`,
        color: "yellow",
      });
      return;
    }
    addNotificationHistory({
      title: "Device deleted",
      message: `${deleted.name} and its Cloud resources were permanently deleted.`,
      color: "red",
    });
  }

  return {
    action,
    busy,
    close,
    error,
    newToken,
    openDelete: (device: Device) => open("delete", device),
    openRotate: (device: Device) => open("rotate", device),
    remove,
    rotate,
    target,
  };
}
