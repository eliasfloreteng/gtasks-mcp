export interface Task {
  id: string;
  title: string;
  notes?: string;
  due?: string;
  status: "needsAction" | "completed";
  completed?: string;
  parent?: string;
  position: string;
  updated?: string;
  /** Link to the task in the Google Tasks web UI. */
  webViewLink?: string;
  /** Present only when true (i.e. returned because include_deleted was set). */
  deleted?: true;
  /** Present only when true: completed and cleared from its list. */
  hidden?: true;
  /** Where the task was assigned to the user from, e.g. "DOCUMENT" or "SPACE". */
  assignedFrom?: string;
  /** Link to the originating Doc or Chat space for assigned tasks. */
  assignedLink?: string;
  /** Read-only links Google attached, e.g. the Gmail message a task was created from. */
  links?: { type?: string; description?: string; link?: string }[];
  children: Task[];
}

export interface TaskFilters {
  /** Include completed and hidden (cleared) tasks. */
  includeCompleted?: boolean;
  /** Include tasks assigned to the user from Docs or Chat spaces. */
  includeAssigned?: boolean;
  /** Include deleted tasks. */
  includeDeleted?: boolean;
  /** RFC 3339 bounds; min is inclusive, max exclusive. */
  dueMin?: string;
  dueMax?: string;
  /** Setting either implies includeCompleted. */
  completedMin?: string;
  completedMax?: string;
  updatedMin?: string;
}

export interface TaskListGroup {
  id: string;
  title: string;
  updated?: string;
  tasks: Task[];
}

export interface GroupedTasks {
  fetchedAt: string;
  lists: TaskListGroup[];
}
