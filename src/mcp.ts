import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import type { OAuth2Client } from "google-auth-library";
import { z } from "zod";
import { getAuthedClient, NotAuthenticatedError } from "./auth.js";
import type { TaskFilters } from "./types.js";
import {
  clearCompletedTasks,
  createTask,
  createTaskList,
  deleteTask,
  deleteTaskList,
  formatGroupedTasksMarkdown,
  getGroupedTasks,
  getTask,
  getTasksInList,
  listTaskLists,
  moveTask,
  renameTaskList,
  restoreTask,
  searchTasks,
  updateTask,
} from "./tasks.js";

type ToolContent = { type: "text"; text: string };
type ToolResult = { content: ToolContent[]; isError?: boolean };

function textBlock(text: string): ToolContent {
  return { type: "text", text };
}

function jsonResult(value: unknown): ToolResult {
  return { content: [textBlock(JSON.stringify(value, null, 2))] };
}

function errorResult(err: unknown): ToolResult {
  if (err instanceof NotAuthenticatedError) {
    return {
      isError: true,
      content: [
        textBlock(
          `Server is not linked to Google yet. Open ${err.authUrl} in a browser and complete the one-time consent, then retry.`,
        ),
      ],
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { isError: true, content: [textBlock(`Error: ${message}`)] };
}

/** Runs a tool body with an authenticated Google client, mapping failures to tool errors. */
async function withAuth(fn: (auth: OAuth2Client) => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn(await getAuthedClient());
  } catch (err) {
    return errorResult(err);
  }
}

const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };

/** Every tool that changes the user's data is flagged destructive so clients ask before running it. */
function writeAnnotations(idempotent: boolean): ToolAnnotations {
  return { readOnlyHint: false, destructiveHint: true, idempotentHint: idempotent, openWorldHint: false };
}

/** Prefix for write-tool descriptions: models should only act on an explicit request. */
function onlyWhenAsked(action: string): string {
  return `DESTRUCTIVE: modifies the user's Google Tasks. Only call this when the user explicitly asks you to ${action}; never on your own initiative.`;
}

const listId = z.string().describe("The id of the task list (from list_task_lists).");
const taskId = z.string().describe("The id of the task (from list_tasks, get_tasks_in_list or search_tasks).");
const includeCompleted = z
  .boolean()
  .optional()
  .describe("If true, include completed/hidden tasks. Defaults to false.");
const includeAssigned = z
  .boolean()
  .optional()
  .describe("If true, include tasks assigned to the user from Google Docs or Chat spaces. Defaults to false.");
const dueDate = (what: string) =>
  z
    .string()
    .describe(
      `${what} as an RFC 3339 timestamp, e.g. "2026-05-30T00:00:00.000Z". Google Tasks records only the date portion.`,
    );
const timestamp = (what: string) => z.string().describe(`${what} as an RFC 3339 timestamp.`);

/** Server-side filters shared by get_tasks_in_list and search_tasks. */
const filterShape = {
  include_completed: includeCompleted,
  include_assigned: includeAssigned,
  include_deleted: z
    .boolean()
    .optional()
    .describe("If true, include deleted tasks (marked `deleted: true`); use restore_task to bring one back."),
  due_min: dueDate("Only tasks due on or after this date,").optional(),
  due_max: dueDate("Only tasks due before this date,").optional(),
  completed_min: timestamp("Only tasks completed at or after this time (implies include_completed),").optional(),
  completed_max: timestamp("Only tasks completed before this time (implies include_completed),").optional(),
  updated_min: timestamp("Only tasks modified at or after this time,").optional(),
};

function toFilters(args: {
  include_completed?: boolean;
  include_assigned?: boolean;
  include_deleted?: boolean;
  due_min?: string;
  due_max?: string;
  completed_min?: string;
  completed_max?: string;
  updated_min?: string;
}): TaskFilters {
  return {
    includeCompleted: args.include_completed,
    includeAssigned: args.include_assigned,
    includeDeleted: args.include_deleted,
    dueMin: args.due_min,
    dueMax: args.due_max,
    completedMin: args.completed_min,
    completedMax: args.completed_max,
    updatedMin: args.updated_min,
  };
}

export function buildMcpServer(): McpServer {
  const server = new McpServer(
    { name: "gtasks-mcp", version: "0.2.0" },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
      instructions:
        "Access to the user's Google Tasks. To read: `list_tasks` for everything grouped by list, `list_task_lists` for list metadata, `get_tasks_in_list` for one list, `get_task` for one task, `search_tasks` to find tasks by text or due date. " +
        "Tools marked destructive (add_task, update_task, complete_task, delete_task, restore_task, move_task, clear_completed_tasks, create_task_list, rename_task_list, delete_task_list) change the user's data: only use them when the user explicitly asks for that change, and never to tidy up or reorganize on your own.",
    },
  );

  // ── Read-only tools ──────────────────────────────────────────────────────

  server.registerTool(
    "list_tasks",
    {
      title: "List all Google Tasks grouped by list",
      description:
        "Returns every task in every Google Tasks list owned by the authenticated user, grouped by list and with subtasks nested under their parent. Returns both a markdown rendering and a JSON payload.",
      inputSchema: { include_completed: includeCompleted, include_assigned: includeAssigned },
      annotations: READ_ONLY,
    },
    ({ include_completed, include_assigned }) =>
      withAuth(async (auth) => {
        const grouped = await getGroupedTasks(auth, {
          includeCompleted: include_completed,
          includeAssigned: include_assigned,
        });
        return {
          content: [textBlock(formatGroupedTasksMarkdown(grouped)), textBlock(JSON.stringify(grouped, null, 2))],
        };
      }),
  );

  server.registerTool(
    "list_task_lists",
    {
      title: "List Google Tasks lists",
      description: "Returns metadata (id, title, updated) for every Google Tasks list.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    () => withAuth(async (auth) => jsonResult(await listTaskLists(auth))),
  );

  server.registerTool(
    "get_tasks_in_list",
    {
      title: "Get tasks in a single Google Tasks list",
      description:
        "Returns the tasks (with subtasks nested) in a single list by id, optionally filtered by due, completion or modification date.",
      inputSchema: { list_id: listId, ...filterShape },
      annotations: READ_ONLY,
    },
    ({ list_id, ...filters }) =>
      withAuth(async (auth) => jsonResult(await getTasksInList(auth, list_id, toFilters(filters)))),
  );

  server.registerTool(
    "get_task",
    {
      title: "Get a single Google Task",
      description: "Returns one task by list id and task id.",
      inputSchema: { list_id: listId, task_id: taskId },
      annotations: READ_ONLY,
    },
    ({ list_id, task_id }) => withAuth(async (auth) => jsonResult(await getTask(auth, list_id, task_id))),
  );

  server.registerTool(
    "search_tasks",
    {
      title: "Search Google Tasks",
      description:
        "Finds tasks across all lists whose title or notes contain `query` (case-insensitive), optionally filtered by due, completion or modification date. Each match includes its list id and title. Omit `query` to filter by date only, e.g. completed_min for \"what did I finish this week\".",
      inputSchema: {
        query: z.string().optional().describe("Text to look for in task titles and notes."),
        ...filterShape,
      },
      annotations: READ_ONLY,
    },
    ({ query, ...filters }) => withAuth(async (auth) => jsonResult(await searchTasks(auth, { query, ...toFilters(filters) }))),
  );

  // ── Write tools (destructive) ────────────────────────────────────────────

  server.registerTool(
    "add_task",
    {
      title: "Add a task to a Google Tasks list",
      description: `${onlyWhenAsked("add a task")} Creates a new task in the given list, at the top unless \`previous\` is given. Pass \`parent\` to create a subtask. Returns the created task as JSON.`,
      inputSchema: {
        list_id: listId,
        title: z.string().min(1).describe("The title of the new task."),
        notes: z.string().optional().describe("Optional free-text notes/description for the task."),
        due: dueDate("Optional due date").optional(),
        parent: z.string().optional().describe("Optional id of a task to nest the new task under as a subtask."),
        previous: z.string().optional().describe("Optional id of a sibling task to place the new task directly after."),
      },
      annotations: writeAnnotations(false),
    },
    ({ list_id, title, notes, due, parent, previous }) =>
      withAuth(async (auth) => jsonResult(await createTask(auth, list_id, { title, notes, due, parent, previous }))),
  );

  server.registerTool(
    "update_task",
    {
      title: "Update a Google Task",
      description: `${onlyWhenAsked("change a task")} Updates only the fields given. Pass an empty string for \`notes\` or \`due\` to clear them. Returns the updated task.`,
      inputSchema: {
        list_id: listId,
        task_id: taskId,
        title: z.string().min(1).optional().describe("New title."),
        notes: z.string().optional().describe('New notes; "" clears them.'),
        due: z
          .string()
          .optional()
          .describe('New due date as an RFC 3339 timestamp, e.g. "2026-05-30T00:00:00.000Z"; "" clears it.'),
        status: z
          .enum(["needsAction", "completed"])
          .optional()
          .describe('"completed" marks it done, "needsAction" reopens it.'),
      },
      annotations: writeAnnotations(true),
    },
    ({ list_id, task_id, title, notes, due, status }) =>
      withAuth(async (auth) =>
        jsonResult(
          await updateTask(auth, list_id, task_id, {
            title,
            notes: notes === "" ? null : notes,
            due: due === "" ? null : due,
            status,
          }),
        ),
      ),
  );

  server.registerTool(
    "complete_task",
    {
      title: "Mark a Google Task as completed",
      description: `${onlyWhenAsked("complete, tick off or check off a task")} Marks the task as completed. Returns the updated task.`,
      inputSchema: { list_id: listId, task_id: taskId },
      annotations: writeAnnotations(true),
    },
    ({ list_id, task_id }) =>
      withAuth(async (auth) => jsonResult(await updateTask(auth, list_id, task_id, { status: "completed" }))),
  );

  server.registerTool(
    "delete_task",
    {
      title: "Delete a Google Task",
      description: `${onlyWhenAsked("delete or remove a task")} Permanently deletes the task and its subtasks. Prefer complete_task when the user says a task is done.`,
      inputSchema: { list_id: listId, task_id: taskId },
      annotations: writeAnnotations(true),
    },
    ({ list_id, task_id }) =>
      withAuth(async (auth) => {
        await deleteTask(auth, list_id, task_id);
        return { content: [textBlock(`Deleted task ${task_id}.`)] };
      }),
  );

  server.registerTool(
    "restore_task",
    {
      title: "Restore a deleted Google Task",
      description: `${onlyWhenAsked("restore or undelete a task")} Brings back a deleted task; find it with include_deleted on get_tasks_in_list or search_tasks. Returns the restored task.`,
      inputSchema: { list_id: listId, task_id: taskId },
      annotations: writeAnnotations(true),
    },
    ({ list_id, task_id }) => withAuth(async (auth) => jsonResult(await restoreTask(auth, list_id, task_id))),
  );

  server.registerTool(
    "move_task",
    {
      title: "Move a Google Task",
      description: `${onlyWhenAsked("move, reorder or nest a task")} Repositions a task within its list, under another task, or into another list. With no \`parent\` it moves to the top level; with no \`previous\` it becomes the first item at that level. Returns the moved task.`,
      inputSchema: {
        list_id: listId,
        task_id: taskId,
        parent: z.string().optional().describe("Id of the task to nest it under; omit for top level."),
        previous: z.string().optional().describe("Id of the sibling to place it after; omit to place it first."),
        destination_list_id: z.string().optional().describe("Id of another list to move it to."),
      },
      annotations: writeAnnotations(true),
    },
    ({ list_id, task_id, parent, previous, destination_list_id }) =>
      withAuth(async (auth) =>
        jsonResult(
          await moveTask(auth, list_id, task_id, { parent, previous, destinationTasklist: destination_list_id }),
        ),
      ),
  );

  server.registerTool(
    "clear_completed_tasks",
    {
      title: "Clear completed tasks from a list",
      description: `${onlyWhenAsked("clear completed tasks from a list")} Hides every completed task in the list, like Google Tasks' "Delete all completed tasks".`,
      inputSchema: { list_id: listId },
      annotations: writeAnnotations(true),
    },
    ({ list_id }) =>
      withAuth(async (auth) => {
        await clearCompletedTasks(auth, list_id);
        return { content: [textBlock(`Cleared completed tasks from list ${list_id}.`)] };
      }),
  );

  server.registerTool(
    "create_task_list",
    {
      title: "Create a Google Tasks list",
      description: `${onlyWhenAsked("create a new task list")} Returns the new list's id and title.`,
      inputSchema: { title: z.string().min(1).describe("Title of the new list.") },
      annotations: writeAnnotations(false),
    },
    ({ title }) => withAuth(async (auth) => jsonResult(await createTaskList(auth, title))),
  );

  server.registerTool(
    "rename_task_list",
    {
      title: "Rename a Google Tasks list",
      description: `${onlyWhenAsked("rename a task list")} Returns the updated list.`,
      inputSchema: { list_id: listId, title: z.string().min(1).describe("New title for the list.") },
      annotations: writeAnnotations(true),
    },
    ({ list_id, title }) => withAuth(async (auth) => jsonResult(await renameTaskList(auth, list_id, title))),
  );

  server.registerTool(
    "delete_task_list",
    {
      title: "Delete a Google Tasks list",
      description: `${onlyWhenAsked("delete a task list")} Permanently deletes the list and every task in it.`,
      inputSchema: { list_id: listId },
      annotations: writeAnnotations(true),
    },
    ({ list_id }) =>
      withAuth(async (auth) => {
        await deleteTaskList(auth, list_id);
        return { content: [textBlock(`Deleted task list ${list_id}.`)] };
      }),
  );

  // ── Resources ────────────────────────────────────────────────────────────

  server.registerResource(
    "task-lists",
    "gtasks://lists",
    { title: "Google Tasks lists", mimeType: "application/json" },
    async (uri) => {
      const auth = await getAuthedClient();
      const lists = await listTaskLists(auth);
      return {
        contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(lists, null, 2) }],
      };
    },
  );

  server.registerResource(
    "tasks-in-list",
    new ResourceTemplate("gtasks://lists/{listId}/tasks", { list: undefined }),
    { title: "Tasks within a single list", mimeType: "application/json" },
    async (uri, variables) => {
      const auth = await getAuthedClient();
      const id = String(variables.listId);
      const tasks = await getTasksInList(auth, id);
      return {
        contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(tasks, null, 2) }],
      };
    },
  );

  return server;
}
