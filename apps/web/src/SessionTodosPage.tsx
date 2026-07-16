import { Badge, Box, Card, Group, Stack, Text } from "@mantine/core";
import { useParams } from "react-router";
import { StandalonePage } from "./StandalonePage";
import { useWebStore } from "./store";
import { sessionMessagesKey } from "./messagePartLookup";
import { Todo } from "./api";

export function SessionTodosPage() {
  const { sessionId = "" } = useParams();
  const selectedDeviceId = useWebStore((s) => s.selectedDeviceId);
  const todosBySessionKey = useWebStore((s) => s.todosBySessionKey);
  const sessions = useWebStore((s) => s.sessions);

  const directKey = sessionMessagesKey(selectedDeviceId, sessionId);
  let todos: Todo[] = todosBySessionKey[directKey] || [];
  if (todos.length === 0) {
    for (const [key, value] of Object.entries(todosBySessionKey)) {
      if (key.endsWith(`:${sessionId}`) && value?.length) {
        todos = value;
        break;
      }
    }
  }

  const session = sessions.find((s) => s.id === sessionId);
  const title = session?.title ? `Todos · ${session.title}` : "Todos";

  return (
    <StandalonePage title={title}>
      {todos.length === 0 ? (
        <Box className="empty-state">
          <strong>No todos available</strong>
          <span>This session has no todo list, or the list has not loaded yet.</span>
        </Box>
      ) : (
        <TodoList todos={todos} />
      )}
    </StandalonePage>
  );
}

function TodoList({ todos }: { todos: Todo[] }) {
  const completed = todos.filter((todo) => todo.status === "completed").length;
  return (
    <Stack gap="sm">
      <Group justify="space-between" mb={4}>
        <Text size="sm" c="dimmed">{todos.length} todo{todos.length === 1 ? "" : "s"}</Text>
        <Badge color={completed === todos.length ? "green" : "blue"} variant="light">{completed}/{todos.length} completed</Badge>
      </Group>
      {todos.map((todo) => (
        <Card key={todo.id} className={`todo-detail-card ${todo.status === "in_progress" ? "active" : ""}`} withBorder>
          <Group gap="xs" mb={6} wrap="nowrap">
            <Badge color={todoStatusColor(todo.status)} size="sm" variant={todo.status === "in_progress" ? "filled" : "light"}>{todo.status}</Badge>
            <Badge color={todoPriorityColor(todo.priority)} size="sm" variant="light">{todo.priority}</Badge>
          </Group>
          <Text size="sm">{todo.content || "Untitled todo"}</Text>
        </Card>
      ))}
    </Stack>
  );
}

function todoStatusColor(status: string) {
  if (status === "completed") return "green";
  if (status === "in_progress") return "blue";
  if (status === "cancelled") return "red";
  return "gray";
}

function todoPriorityColor(priority: string) {
  if (priority === "high") return "red";
  if (priority === "medium") return "yellow";
  return "gray";
}
