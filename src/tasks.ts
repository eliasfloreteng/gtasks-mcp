import { google, tasks_v1 } from "googleapis";
import type { OAuth2Client } from "google-auth-library";
import type { GroupedTasks, Task, TaskFilters, TaskListGroup } from "./types.js";

function tasksApi(auth: OAuth2Client): tasks_v1.Tasks {
  return google.tasks({ version: "v1", auth });
}

export async function listTaskLists(auth: OAuth2Client): Promise<TaskListInfo[]> {
  const api = tasksApi(auth);
  const out: TaskListInfo[] = [];
  let pageToken: string | undefined;
  do {
    const res = await api.tasklists.list({ maxResults: 100, pageToken });
    for (const item of res.data.items ?? []) {
      if (!item.id || !item.title) continue;
      out.push({ id: item.id, title: item.title, updated: item.updated ?? undefined });
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return out;
}

async function listAllTasksInList(
  auth: OAuth2Client,
  tasklistId: string,
  filters: TaskFilters = {},
): Promise<tasks_v1.Schema$Task[]> {
  const api = tasksApi(auth);
  // A completion-date window only makes sense over completed tasks. Tasks
  // completed in Google's own apps are also hidden, so both flags are needed.
  const showCompleted = filters.includeCompleted || !!filters.completedMin || !!filters.completedMax;
  const out: tasks_v1.Schema$Task[] = [];
  let pageToken: string | undefined;
  do {
    const res = await api.tasks.list({
      tasklist: tasklistId,
      maxResults: 100,
      showCompleted,
      showHidden: showCompleted,
      showAssigned: filters.includeAssigned ?? false,
      showDeleted: filters.includeDeleted ?? false,
      dueMin: filters.dueMin,
      dueMax: filters.dueMax,
      completedMin: filters.completedMin,
      completedMax: filters.completedMax,
      updatedMin: filters.updatedMin,
      pageToken,
    });
    out.push(...(res.data.items ?? []));
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return out;
}

function toTask(t: tasks_v1.Schema$Task): Task {
  return {
    id: t.id ?? "",
    title: t.title ?? "",
    notes: t.notes ?? undefined,
    due: t.due ?? undefined,
    status: (t.status === "completed" ? "completed" : "needsAction") as Task["status"],
    completed: t.completed ?? undefined,
    parent: t.parent ?? undefined,
    position: t.position ?? "",
    updated: t.updated ?? undefined,
    webViewLink: t.webViewLink ?? undefined,
    deleted: t.deleted ? true : undefined,
    hidden: t.hidden ? true : undefined,
    assignedFrom: t.assignmentInfo?.surfaceType ?? undefined,
    assignedLink: t.assignmentInfo?.linkToTask ?? undefined,
    links: t.links?.length ? t.links : undefined,
    children: [],
  };
}

function buildHierarchy(flat: tasks_v1.Schema$Task[]): Task[] {
  const byId = new Map<string, Task>();
  for (const t of flat) {
    if (!t.id || !t.title) continue;
    byId.set(t.id, toTask(t));
  }
  const roots: Task[] = [];
  for (const task of byId.values()) {
    if (task.parent && byId.has(task.parent)) {
      byId.get(task.parent)!.children.push(task);
    } else {
      roots.push(task);
    }
  }
  const sortRec = (arr: Task[]) => {
    arr.sort((a, b) => a.position.localeCompare(b.position));
    for (const t of arr) sortRec(t.children);
  };
  sortRec(roots);
  return roots;
}

export async function getTasksInList(
  auth: OAuth2Client,
  tasklistId: string,
  filters: TaskFilters = {},
): Promise<Task[]> {
  const flat = await listAllTasksInList(auth, tasklistId, filters);
  return buildHierarchy(flat);
}

export async function getTask(auth: OAuth2Client, tasklistId: string, taskId: string): Promise<Task> {
  const res = await tasksApi(auth).tasks.get({ tasklist: tasklistId, task: taskId });
  return toTask(res.data);
}

export interface SearchOptions extends TaskFilters {
  query?: string;
}

export interface TaskMatch extends Omit<Task, "children"> {
  listId: string;
  listTitle: string;
}

/**
 * Case-insensitive substring search over titles and notes in every list.
 * Date filters are applied server-side by Google; the text match locally,
 * since the API has no text search.
 */
export async function searchTasks(auth: OAuth2Client, opts: SearchOptions): Promise<TaskMatch[]> {
  const { query, ...filters } = opts;
  const needle = query?.trim().toLowerCase();
  const lists = await listTaskLists(auth);
  const perList = await Promise.all(
    lists.map(async (l) => {
      const flat = await listAllTasksInList(auth, l.id, filters);
      return flat
        .filter((t) => t.id && t.title)
        .filter(
          (t) =>
            !needle ||
            t.title!.toLowerCase().includes(needle) ||
            (t.notes ?? "").toLowerCase().includes(needle),
        )
        .map((t): TaskMatch => {
          const { children: _children, ...task } = toTask(t);
          return { ...task, listId: l.id, listTitle: l.title };
        });
    }),
  );
  return perList.flat();
}

export interface NewTaskFields {
  title: string;
  notes?: string;
  due?: string;
  /** Make the new task a subtask of this task. */
  parent?: string;
  /** Place the new task directly after this sibling; omitted means first. */
  previous?: string;
}

/**
 * Creates a task in the given list. With no `previous` sibling specified the
 * Google Tasks API places the new task at the very top of the list (or of the
 * parent's subtasks).
 */
export async function createTask(
  auth: OAuth2Client,
  tasklistId: string,
  fields: NewTaskFields,
): Promise<Task> {
  const res = await tasksApi(auth).tasks.insert({
    tasklist: tasklistId,
    parent: fields.parent,
    previous: fields.previous,
    requestBody: { title: fields.title, notes: fields.notes, due: fields.due },
  });
  return toTask(res.data);
}

export interface TaskPatch {
  title?: string;
  /** `null` clears the notes. */
  notes?: string | null;
  /** `null` clears the due date. */
  due?: string | null;
  status?: Task["status"];
}

export async function updateTask(
  auth: OAuth2Client,
  tasklistId: string,
  taskId: string,
  patch: TaskPatch,
): Promise<Task> {
  const requestBody: tasks_v1.Schema$Task = {};
  if (patch.title !== undefined) requestBody.title = patch.title;
  if (patch.notes !== undefined) requestBody.notes = patch.notes;
  if (patch.due !== undefined) requestBody.due = patch.due;
  if (patch.status !== undefined) {
    requestBody.status = patch.status;
    // Reopening a task requires clearing its completion timestamp.
    if (patch.status === "needsAction") requestBody.completed = null;
  }
  const res = await tasksApi(auth).tasks.patch({ tasklist: tasklistId, task: taskId, requestBody });
  return toTask(res.data);
}

/** Undeletes a task (deleted tasks stay retrievable with includeDeleted). */
export async function restoreTask(auth: OAuth2Client, tasklistId: string, taskId: string): Promise<Task> {
  const res = await tasksApi(auth).tasks.patch({
    tasklist: tasklistId,
    task: taskId,
    requestBody: { deleted: false },
  });
  return toTask(res.data);
}

export async function deleteTask(auth: OAuth2Client, tasklistId: string, taskId: string): Promise<void> {
  await tasksApi(auth).tasks.delete({ tasklist: tasklistId, task: taskId });
}

export interface MoveTarget {
  /** New parent task; omitted moves it to the top level. */
  parent?: string;
  /** Sibling to place it after; omitted places it first. */
  previous?: string;
  /** Move it to another list. */
  destinationTasklist?: string;
}

export async function moveTask(
  auth: OAuth2Client,
  tasklistId: string,
  taskId: string,
  target: MoveTarget,
): Promise<Task> {
  const res = await tasksApi(auth).tasks.move({
    tasklist: tasklistId,
    task: taskId,
    parent: target.parent,
    previous: target.previous,
    destinationTasklist: target.destinationTasklist,
  });
  return toTask(res.data);
}

/** Hides every completed task in the list (Google's "Delete all completed tasks"). */
export async function clearCompletedTasks(auth: OAuth2Client, tasklistId: string): Promise<void> {
  await tasksApi(auth).tasks.clear({ tasklist: tasklistId });
}

export interface TaskListInfo {
  id: string;
  title: string;
  updated?: string;
}

function toTaskList(l: tasks_v1.Schema$TaskList): TaskListInfo {
  return { id: l.id ?? "", title: l.title ?? "", updated: l.updated ?? undefined };
}

export async function createTaskList(auth: OAuth2Client, title: string): Promise<TaskListInfo> {
  const res = await tasksApi(auth).tasklists.insert({ requestBody: { title } });
  return toTaskList(res.data);
}

export async function renameTaskList(auth: OAuth2Client, tasklistId: string, title: string): Promise<TaskListInfo> {
  const res = await tasksApi(auth).tasklists.patch({ tasklist: tasklistId, requestBody: { title } });
  return toTaskList(res.data);
}

export async function deleteTaskList(auth: OAuth2Client, tasklistId: string): Promise<void> {
  await tasksApi(auth).tasklists.delete({ tasklist: tasklistId });
}

export async function getGroupedTasks(
  auth: OAuth2Client,
  filters: TaskFilters = {},
): Promise<GroupedTasks> {
  const lists = await listTaskLists(auth);
  const groups = await Promise.all(
    lists.map(async (l): Promise<TaskListGroup> => {
      const tasks = await getTasksInList(auth, l.id, filters);
      return { id: l.id, title: l.title, updated: l.updated, tasks };
    }),
  );
  return { fetchedAt: new Date().toISOString(), lists: groups };
}

function formatDue(due: string | undefined): string {
  if (!due) return "";
  const d = due.slice(0, 10);
  return ` (due ${d})`;
}

function renderTask(t: Task, depth: number): string {
  const indent = "  ".repeat(depth);
  const box = t.status === "completed" ? "[x]" : "[ ]";
  const deleted = t.deleted ? " _(deleted)_" : "";
  let line = `${indent}- ${box} ${t.title}${formatDue(t.due)}${deleted}`;
  if (t.notes) {
    const noteIndent = "  ".repeat(depth + 1);
    const notes = t.notes
      .split("\n")
      .map((n) => `${noteIndent}_${n}_`)
      .join("\n");
    line += `\n${notes}`;
  }
  for (const c of t.children) line += `\n${renderTask(c, depth + 1)}`;
  return line;
}

export function formatGroupedTasksMarkdown(grouped: GroupedTasks): string {
  if (grouped.lists.length === 0) return "_No task lists found._";
  const sections = grouped.lists.map((list) => {
    const header = `## ${list.title}`;
    if (list.tasks.length === 0) return `${header}\n_(empty)_`;
    const body = list.tasks.map((t) => renderTask(t, 0)).join("\n");
    return `${header}\n${body}`;
  });
  return sections.join("\n\n");
}
