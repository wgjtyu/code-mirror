import { useWebStore } from "./store";

const EMPTY_TODOS: [] = [];

export function useSelectedSessionTodos(selectedDeviceId: string, selectedSessionId: string) {
  return useWebStore((state) => state.todosBySessionKey[`${selectedDeviceId}:${selectedSessionId}`] || EMPTY_TODOS);
}
