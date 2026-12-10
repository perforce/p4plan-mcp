// Copyright (c) 2026, Perforce Software, Inc. All rights reserved.
// Licensed under the MIT License. See LICENSE.txt in the project root.

import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GraphQLClientService } from '../graphql-client/graphql-client.service';
import { McpToolResult } from './tools.service';
import {
  TaskToolsBase,
  ToolRegistration,
  resolveNamedId,
  validateRequired,
  READ_ONLY_ANNOTATIONS,
  writeAnnotations,
} from './task-helpers';
import {
  CREATE_BACKLOG_TASKS_MUTATION,
  CREATE_SPRINT_TASKS_MUTATION,
  GET_PROJECT_BACKLOG_QUERY,
  SEARCH_TASKS_QUERY,
  GET_PROJECT_QA_QUERY,
  CREATE_BUG_MUTATION,
  CREATE_SCHEDULED_TASK_MUTATION,
  CREATE_SPRINT_MUTATION,
  CREATE_RELEASE_MUTATION,
  UPDATE_SPRINT_MUTATION,
  UPDATE_RELEASE_MUTATION,
  GET_TASKS_QUERY,
  GET_TASKS_WITHOUT_RELEASES_QUERY,
  GET_ITEM_PROJECT_QUERY,
  UPDATE_ITEM_RETURN_FIELDS,
  UPDATE_STATUS_RETURN_FIELDS,
  ASSIGNMENT_RETURN_FIELDS,
} from '../graphql';

/**
 * Task CRUD Tools
 *
 * Handles core task CRUD operations:
 * - get_tasks: Get detailed info for one or more tasks
 * - search_tasks: Search for tasks
 * - create_item: Create any item (backlog_task, bug, scheduled_task, sprint, release, sprint_task)
 * - update_item: Update any item (BacklogTask, Bug, ScheduledTask, Sprint, Release)
 * - complete_task: Mark task completed
 * - start_task: Mark task in progress
 */
interface TaskRelease {
  id: string;
  name: string;
  date?: string;
}

// The "No release" tag isn't a real release, so the date the API returns for it means nothing
function withoutNoReleaseDate(release: TaskRelease): TaskRelease {
  if (release.id !== 'NoRelease') return release;
  return { id: release.id, name: release.name };
}

/**
 * The API reads releaseIDs as: "NoRelease" anywhere = no release (every other
 * ID is ignored), "-1" entries are skipped, and [] = inherit from the parent.
 * A mix of a special value and release IDs would be silently cut down, so it
 * is rejected. Spellings like "No Release" are read as "NoRelease".
 */
function normalizeReleaseIds(value: unknown, toolName: string): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`${toolName}: 'releaseIDs' must be an array of IDs`);
  }
  const ids = value.map((id) => {
    const text = String(id).trim();
    return text.replace(/[\s_-]/g, '').toLowerCase() === 'norelease'
      ? 'NoRelease'
      : text;
  });
  const special = ids.find((id) => id === 'NoRelease' || id === '-1');
  if (special !== undefined && ids.length > 1) {
    throw new Error(
      `${toolName}: "${special}" must be the only entry in releaseIDs — the API ignores it or the other IDs when they are mixed. Pass ["NoRelease"] for no release, ["-1"] (or []) to inherit from the parent, or only release IDs to tag the item to them`,
    );
  }
  return ids;
}

interface Assignee {
  user: { id: string; name: string };
  viaGroup?: boolean;
}

/**
 * Users on an item only through one of its assigned groups are listed under
 * assignedGroups[].users, so assignedTo keeps only the users assigned
 * directly — also the ones who are in an assigned group as well. An agent that
 * sends assignedTo back then keeps exactly the direct assignments.
 */
function withDirectAssigneesOnly<
  T extends {
    assignedTo?: Assignee[] | null;
    assignedGroups?: Array<{
      users?: Array<{ id: string; name: string } | null> | null;
    }> | null;
  },
>(item: T): T {
  if (!item) return item;
  const cleaned: T = { ...item };
  if (Array.isArray(item.assignedTo)) {
    cleaned.assignedTo = item.assignedTo
      .filter((entry) => !entry.viaGroup)
      .map((entry) => ({ user: entry.user }));
  }
  // A group's member list can hold nulls
  if (Array.isArray(item.assignedGroups)) {
    cleaned.assignedGroups = item.assignedGroups.map((group) => ({
      ...group,
      users: (group.users ?? []).filter((member) => member !== null),
    }));
  }
  return cleaned;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A query or mutation without the user-group assignment fields
 * (assignedGroups, AssignedUser.viaGroup), for P4 Plan servers that predate
 * group assignment and reject them.
 */
function withoutGroupFields(query: string): string {
  return query
    .replace(
      /\n\s*assignedGroups \{\s*id\s*name\s*users \{\s*id\s*name\s*\}\s*\}/g,
      '',
    )
    .replace(/\n\s*viaGroup\b/g, '');
}

// Servers before group assignment have no assignedGroups or AssignedUser.viaGroup
function isGroupFieldUnsupported(error: unknown): boolean {
  return /Cannot query field "(assignedGroups|viaGroup)"/.test(
    errorMessage(error),
  );
}

@Injectable()
export class TaskCrudTools extends TaskToolsBase {
  private readonly searchLimit: number;

  constructor(
    graphqlClient: GraphQLClientService,
    configService: ConfigService,
  ) {
    super(graphqlClient);
    this.searchLimit = configService.get<number>('searchLimit') ?? 400;
  }

  public getTools(): Map<string, ToolRegistration> {
    const tools = new Map<string, ToolRegistration>();

    tools.set('get_tasks', {
      definition: {
        name: 'get_tasks',
        description:
          'Get full details of one or more items by ID (max 20). Works for BacklogTask, ScheduledTask, Bug, Sprint, and Release. Returns status, assignments, workflow state, and all type-specific fields. Assignments: assignedTo = users assigned directly; assignedGroups = assigned user groups with their members (users who are on the item only through a group are listed there, not in assignedTo). A Release returns its date. Tasks and sprints return releases: the releases the item is effectively tagged with — its own tags, or tags inherited from its parent or, for a committed item, from its backlog item (which of these is not shown), leaving out releases you cannot access. [{"id":"NoRelease","name":"No Release"}] = set to no release; [] = nothing tagged or inherited, or only releases you cannot access. Do not send releases back as update_item releaseIDs to keep the tags: that turns inherited tags into the item own tags and drops the ones left out. Each item also returns localID — the number shown in the P4 Plan UI\'s "ID" column — alongside the database id. If the user quotes a UI number rather than a database id, resolve it with search_tasks using ID=<number> instead of guessing.',
        inputSchema: {
          type: 'object',
          properties: {
            taskIds: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Array of database item IDs to retrieve (max 20) — the `id` field from other tool responses, not the UI "ID" column. For a single task, pass a one-element array.',
            },
          },
          required: ['taskIds'],
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      handler: (args, authToken) => this.getTasks(args, authToken),
    });

    tools.set('search_tasks', {
      definition: {
        name: 'search_tasks',
        description:
          'Search for items in a project section using the P4 Plan Find query. Before composing `findQuery`, always call the `read_skill` tool with skillName="search-queries" for exact query syntax. Each project has three sections with different IDs — Backlog, QA, and Planning — ask the user which section to search before calling this tool. Items with a committedToProjectID are already committed to a sprint — confirm with the user before modifying committed items. IMPORTANT: if this tool returns an error or zero results 3 times in a row, STOP retrying and ask the user for help — describe what you tried, show the exact findQuery values you used, and ask the user to clarify the column names, values, or section ID.',
        inputSchema: {
          type: 'object',
          properties: {
            findQuery: {
              type: 'string',
              description:
                'P4 Plan Find query. Values use human-readable text, NOT enum values. Examples: Itemname:Text("login"), Itemtype="Bug" AND Status="Not done", Severity="Critical", Bugpriority="Very high priority", Assignedto:Resource("john"), GeneralconditionIncurrentsprint=true. For simple name search use Itemname:Text("text"). To resolve an ID: ID=<n> matches the UI "ID" column (local ID, unique per section) and Databaseid=<n> matches the database id — never binary-search for either. See search-queries skill for full syntax.',
            },
            projectId: {
              type: 'string',
              description:
                'The project section ID to search in. A project has three sections with different IDs: Planning (project ID), Backlog (backlog ID), and QA (QA ID). Ask the user which section to search if unclear. Use get_project to retrieve the section IDs.',
            },
          },
          required: ['findQuery', 'projectId'],
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      handler: (args, authToken) => this.searchTasks(args, authToken),
    });

    tools.set('create_item', {
      definition: {
        name: 'create_item',
        description:
          'Create a new item in P4 Plan. Supports creating BacklogTask, Bug, ScheduledTask, Sprint, Release, or SprintTask. The "type" parameter determines which item is created and which optional fields apply. When parentItemId is provided, first call get_tasks on that parent — if it has a committedToProjectID, ask the user whether they want the sub-items created in the sprint or in the backlog before proceeding.',
        inputSchema: {
          type: 'object',
          properties: {
            type: {
              type: 'string',
              enum: [
                'backlog_task',
                'bug',
                'scheduled_task',
                'sprint',
                'release',
                'sprint_task',
              ],
              description:
                'The type of item to create. backlog_task: task in backlog. bug: bug in QA section. scheduled_task: Gantt/planning task. sprint: new sprint. release: release milestone. sprint_task: task directly inside a sprint.',
            },
            projectId: {
              type: 'string',
              description:
                'The project ID (required for all types except sprint_task)',
            },
            sprintId: {
              type: 'string',
              description: 'The sprint ID (required for sprint_task only)',
            },
            name: {
              type: 'string',
              description: 'The name/title or description of the item',
            },
            priority: {
              type: 'string',
              enum: ['veryHigh', 'high', 'medium', 'low', 'veryLow', 'none'],
              description: 'Priority level (backlog_task, bug, sprint_task)',
            },
            severity: {
              type: 'string',
              enum: ['A', 'B', 'C', 'D', 'none'],
              description:
                'Bug severity: A=Critical, B=High, C=Medium, D=Low (bug only)',
            },
            detailedDescription: {
              type: 'string',
              description:
                'Detailed description in sanitized HTML format (bug only). See the comment-html-format skill for the allowed tag/CSS subset, and the mentions skill if including @user references.',
            },
            stepsToReproduce: {
              type: 'string',
              description:
                'Steps to reproduce in sanitized HTML format (bug only). See the comment-html-format skill for the allowed tag/CSS subset, and the mentions skill if including @user references.',
            },
            estimatedDays: {
              type: 'number',
              description: 'Estimated days to complete (scheduled_task only)',
            },
            start: {
              type: 'string',
              description: 'Start date YYYY-MM-DD (scheduled_task, sprint)',
            },
            finish: {
              type: 'string',
              description: 'End date YYYY-MM-DD (scheduled_task, sprint)',
            },
            date: {
              type: 'string',
              description: 'Release date YYYY-MM-DD (release only)',
            },
            previousItemId: {
              type: 'string',
              description:
                'ID of the item after which to insert the new item in the tree list. If omitted the item is created at the top. Not supported for bug type. (backlog_task, scheduled_task, sprint, release, sprint_task)',
            },
            parentItemId: {
              type: 'string',
              description:
                'ID of the parent item — the new item will be created as a child of this item. Convenience shortcut: sets previousItemId to this value and indentation to child level. Not supported for bug type. (backlog_task, scheduled_task, sprint_task, sprint, release)',
            },
            assignedTo: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  userID: {
                    type: 'string',
                    description: 'The user ID to assign',
                  },
                  percentageAllocation: {
                    type: 'number',
                    description: 'Allocation percentage 0–32000 (default: 100)',
                  },
                },
                required: ['userID'],
              },
              description:
                'Users to assign to the new item, optionally combined with assignedGroups. Applied right after creation: if that fails, the result has the created item and assignmentError — fix it with update_item, do not create the item again. (backlog_task, bug, scheduled_task, sprint_task)',
            },
            assignedGroups: {
              type: 'array',
              items: { type: 'string' },
              description:
                "User groups to assign to the new item, by group name or ID (see list_project_groups), optionally combined with assignedTo users. The group's members are handled automatically (reported under assignedGroups, not assignedTo). Groups do not take a per-group percentage. Applied right after creation: if that fails, the result has the created item and assignmentError — fix it with update_item, do not create the item again. (backlog_task, bug, scheduled_task, sprint_task)",
            },
          },
          required: ['type', 'name'],
        },
        annotations: writeAnnotations({
          destructive: false,
          idempotent: false,
        }),
      },
      handler: (args, authToken) => this.createItem(args, authToken),
    });

    // complete_task - convenience method
    tools.set('complete_task', {
      definition: {
        name: 'complete_task',
        description:
          'Mark a task as completed. Works for any task type (BacklogTask, ScheduledTask, Bug).',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: {
              type: 'string',
              description: 'The unique ID of the task to complete',
            },
          },
          required: ['taskId'],
        },
        annotations: writeAnnotations({
          destructive: true,
          idempotent: true,
        }),
      },
      handler: (args, authToken) => this.completeTask(args, authToken),
    });

    // start_task - convenience method
    tools.set('start_task', {
      definition: {
        name: 'start_task',
        description:
          'Mark a task as in-progress. Works for any task type (BacklogTask, ScheduledTask, Bug).',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: {
              type: 'string',
              description: 'The unique ID of the task to start',
            },
          },
          required: ['taskId'],
        },
        annotations: writeAnnotations({
          destructive: true,
          idempotent: true,
        }),
      },
      handler: (args, authToken) => this.startTask(args, authToken),
    });

    // update_item - general update for any item type
    tools.set('update_item', {
      definition: {
        name: 'update_item',
        description:
          'Update one or more properties on any P4 Plan item: BacklogTask, Bug, ScheduledTask, Sprint, or Release. Automatically detects the item type and applies the correct mutation. The "itemId" parameter is always required. Some fields are type-specific — see parameter descriptions for which item types support each field.',
        inputSchema: {
          type: 'object',
          properties: {
            // -- Universal --
            itemId: {
              type: 'string',
              description: 'The unique ID of the item to update (required)',
            },
            name: {
              type: 'string',
              description: 'New name/title or description (all types)',
            },
            hidden: {
              type: 'boolean',
              description: 'Whether the item should be hidden (all types)',
            },
            color: {
              type: 'string',
              enum: [
                'notSet',
                'red',
                'orange',
                'yellow',
                'green',
                'cyan',
                'blue',
                'magenta',
                'pink',
                'brown',
                'white',
                'black',
              ],
              description: 'Item color (all types)',
            },
            hyperlink: {
              type: 'string',
              description: 'Hyperlink URL to attach to the item (all types)',
            },

            // -- Task types: BacklogTask, Bug, ScheduledTask --
            status: {
              type: 'string',
              enum: ['notDone', 'inProgress', 'completed', 'blocked'],
              description: 'Item status (BacklogTask, Bug, ScheduledTask)',
            },
            assignedTo: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  userID: {
                    type: 'string',
                    description: 'The user ID to assign',
                  },
                  percentageAllocation: {
                    type: 'number',
                    description: 'Allocation percentage 0–32000 (default: 100)',
                  },
                },
                required: ['userID'],
              },
              description:
                'Assign users to this item. Replaces all current assignees — include existing users to keep them. For sprint tasks, users must be sprint members first (use allocations on the Sprint). (BacklogTask, Bug, ScheduledTask)',
            },
            assignedGroups: {
              type: 'array',
              items: { type: 'string' },
              description:
                "Assign user groups to this item, by group name or ID (see list_project_groups). Groups may be combined freely with assignedTo users. The group's members are handled automatically and kept in sync as membership changes — you do not add them to assignedTo yourself; get_tasks lists users who are there only through a group under assignedGroups, not assignedTo. Replaces all currently assigned groups — include the existing groups to keep them; pass [] to clear. Groups do not take a per-group percentage. (BacklogTask, Bug, ScheduledTask)",
            },
            confidence: {
              type: 'string',
              enum: ['none', 'low', 'medium', 'high'],
              description:
                'Confidence level (BacklogTask, Bug, ScheduledTask, Sprint)',
            },
            risk: {
              type: 'string',
              enum: ['none', 'low', 'medium', 'high'],
              description:
                'Risk level (BacklogTask, Bug, ScheduledTask, Sprint)',
            },
            points: {
              type: 'number',
              description: 'Story points (BacklogTask, Bug, ScheduledTask)',
            },
            estimatedDays: {
              type: 'number',
              description:
                'Estimated days to complete; cannot be negative (BacklogTask, Bug, ScheduledTask)',
            },
            workflowID: {
              type: 'string',
              description:
                'Workflow ID to set on the item; pass "-1" to remove existing workflow (BacklogTask, Bug, ScheduledTask)',
            },
            workflowStatusId: {
              type: 'string',
              description:
                'Workflow status ID — get IDs from get_workflows (BacklogTask, Bug, ScheduledTask)',
            },
            releaseIDs: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Release IDs to tag the item to (BacklogTask, Bug, ScheduledTask, Sprint). Replaces all of the item own tags. ["NoRelease"] = no release, overriding inherited ones; ["-1"] or [] = inherit from the parent again. "NoRelease" and "-1" must be the only entry. get_tasks releases shows the effective tags, including inherited ones and without releases you cannot access, so adding to that list can pin inherited tags and drop hidden ones — tell the user when you do',
            },

            // -- BacklogTask & Bug --
            priority: {
              type: 'string',
              enum: ['none', 'veryLow', 'low', 'medium', 'high', 'veryHigh'],
              description:
                'Backlog priority (BacklogTask, ScheduledTask) or bug priority (Bug)',
            },
            sprintPriority: {
              type: 'string',
              enum: ['none', 'veryLow', 'low', 'medium', 'high', 'veryHigh'],
              description:
                'Sprint priority; item must be committed to a sprint (BacklogTask, Bug)',
            },
            workRemaining: {
              type: 'number',
              description:
                'Work remaining in hours; setting to 0 auto-completes. Item must be in a sprint (BacklogTask, Bug)',
            },
            sprintID: {
              type: 'string',
              description: 'Sprint ID to commit the item to (BacklogTask, Bug)',
            },

            // -- BacklogTask only --
            category: {
              type: 'string',
              enum: [
                'none',
                'requirement',
                'enhancement',
                'technologyUpgrade',
                'bugA',
                'bugB',
                'bugC',
                'bugD',
              ],
              description: 'Backlog category (BacklogTask only)',
            },
            epic: {
              type: 'boolean',
              description: 'Mark as epic (BacklogTask only)',
            },

            // -- BacklogTask & ScheduledTask --
            isUserStory: {
              type: 'boolean',
              description: 'Mark as user story (BacklogTask, ScheduledTask)',
            },
            userStory: {
              type: 'string',
              description:
                'User story text; isUserStory must be true or set in same call (BacklogTask, ScheduledTask)',
            },

            // -- Bug only --
            severity: {
              type: 'string',
              enum: ['A', 'B', 'C', 'D', 'none'],
              description:
                'Bug severity: A=Critical, B=High, C=Medium, D=Low (Bug only)',
            },
            detailedDescription: {
              type: 'string',
              description:
                'Detailed description in sanitized HTML format (Bug only). See the comment-html-format skill for the allowed tag/CSS subset, and the mentions skill if including @user references.',
            },
            stepsToReproduce: {
              type: 'string',
              description:
                'Steps to reproduce in sanitized HTML format (Bug only). See the comment-html-format skill for the allowed tag/CSS subset, and the mentions skill if including @user references.',
            },

            // -- ScheduledTask only --
            percentCompleted: {
              type: 'number',
              description:
                'Percent completed 0-100; setting to 100 auto-completes (ScheduledTask only)',
            },
            start: {
              type: 'string',
              description: 'Start date YYYY-MM-DD (ScheduledTask, Sprint)',
            },
            finish: {
              type: 'string',
              description: 'End date YYYY-MM-DD (ScheduledTask, Sprint)',
            },
            subproject: {
              type: 'boolean',
              description:
                'Mark as subproject placeholder (ScheduledTask only)',
            },
            outOfOfficeStatus: {
              type: 'boolean',
              description:
                'Mark as out-of-office; affects availability of assigned users across all projects (ScheduledTask only)',
            },

            // -- Sprint only --
            allocations: {
              type: 'object',
              description: 'Sprint member allocations (Sprint only)',
              properties: {
                users: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      userID: { type: 'string' },
                      percentageAllocation: {
                        type: 'number',
                        description: '1-125%, defaults to 100',
                      },
                    },
                    required: ['userID'],
                  },
                  description: 'Users to allocate to the sprint',
                },
                allProjectMembers: {
                  type: 'boolean',
                  description: 'If true, add all project members to the sprint',
                },
              },
            },

            // -- Release only --
            date: {
              type: 'string',
              description: 'Release date YYYY-MM-DD (Release only)',
            },
          },
          required: ['itemId'],
        },
        annotations: writeAnnotations({
          destructive: true,
          idempotent: true,
        }),
      },
      handler: (args, authToken) => this.updateItem(args, authToken),
    });

    return tools;
  }

  private async getTasks(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['taskIds'], 'get_tasks');
    const taskIds = args.taskIds as string[];

    if (!Array.isArray(taskIds) || taskIds.length === 0) {
      throw new Error("get_tasks: 'taskIds' must be a non-empty array");
    }

    const MAX_IDS = 20;
    const ids = taskIds.slice(0, MAX_IDS);

    type GetTasksResult = {
      itemsByIDs: Array<{
        id: string;
        localID: string;
        name: string;
        createdFromWorkflow?: boolean;
        canBeBrokenDown?: boolean;
        canHaveWorkflowType?: string;
        linkedToPipelineTask?: { id: string; name: string } | null;
        projectID: string;
        createdOn: string;
        lastUpdatedOn: string;
        isUserStory?: boolean;
        userStory?: string;
        status?: string;
        backlogPriority?: string;
        sprintPriority?: string;
        bugPriority?: string;
        severity?: string;
        detailedDescription?: string;
        stepsToReproduce?: string;
        confidence?: string;
        risk?: string;
        estimatedDays?: number;
        points?: number;
        duration?: number;
        percentCompleted?: number;
        workRemaining?: number;
        workflow?: { id: string; name: string };
        workflowStatus?: { id: string; name: string };
        assignedTo?: Assignee[];
        assignedGroups?: Array<{
          id: string;
          name: string;
          users: Array<{ id: string; name: string } | null>;
        }>;
        date?: string;
        releases?: TaskRelease[];
      }>;
    };

    // Release tags are read per item, and one failure fails the whole query.
    // Rather than lose every item, retry once without them.
    let result: GetTasksResult;
    let releasesError: string | undefined;
    try {
      result = await this.queryWithGroupFallback<GetTasksResult>(
        GET_TASKS_QUERY,
        { ids },
        authToken,
      );
    } catch (error) {
      try {
        result = await this.queryWithGroupFallback<GetTasksResult>(
          GET_TASKS_WITHOUT_RELEASES_QUERY,
          { ids },
          authToken,
        );
      } catch {
        throw error;
      }
      releasesError = errorMessage(error);
    }

    const items = result.itemsByIDs.map((item) =>
      withDirectAssigneesOnly(
        item.releases
          ? { ...item, releases: item.releases.map(withoutNoReleaseDate) }
          : item,
      ),
    );
    const response: Record<string, unknown> = { items };
    if (taskIds.length > MAX_IDS) {
      response.warning = `Only the first ${MAX_IDS} of ${taskIds.length} requested IDs were fetched. Pass fewer IDs or make multiple calls.`;
    }
    if (releasesError !== undefined) {
      response.releasesWarning = `Release tags could not be read for these items (${releasesError}), so they have no releases field. Call get_tasks on fewer IDs to find the item that fails.`;
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(response),
        },
      ],
    };
  }

  private async searchTasks(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['findQuery', 'projectId'], 'search_tasks');
    const findQuery = args.findQuery as string;
    const projectId = args.projectId as string;
    const limit = this.searchLimit;

    const result = await this.graphqlClient.query<{
      items: Array<{
        id: string;
        localID: string;
        name: string;
        subprojectPath: string;
        projectID: string;
        committedToProjectID?: string;
        status?: string;
        __typename: string;
      }>;
    }>(SEARCH_TASKS_QUERY, { id: projectId, findQuery, limit }, authToken);

    if (result.items.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              count: 0,
              matches: [],
              message:
                'No items found. Check your findQuery syntax or try a broader query.',
            }),
          },
        ],
      };
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            count: result.items.length,
            matches: result.items,
          }),
        },
      ],
    };
  }

  private async createItem(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['type', 'name'], 'create_item');
    const type = args.type as string;

    switch (type) {
      case 'backlog_task':
        return this.createBacklogTask(args, authToken);
      case 'bug':
        return this.createBug(args, authToken);
      case 'scheduled_task':
        return this.createScheduledTask(args, authToken);
      case 'sprint':
        return this.createSprint(args, authToken);
      case 'release':
        return this.createRelease(args, authToken);
      case 'sprint_task':
        return this.createSprintTask(args, authToken);
      default:
        throw new Error(
          `create_item: unknown type '${type}'. Use one of: backlog_task, bug, scheduled_task, sprint, release, sprint_task`,
        );
    }
  }

  // -- Type-specific create handlers -----------------------------------------

  private async createBacklogTask(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['projectId'], 'create_item(backlog_task)');
    const projectId = args.projectId as string;

    const projectResult = await this.graphqlClient.query<{
      project: { id: string; name: string; backlog: { id: string } };
    }>(GET_PROJECT_BACKLOG_QUERY, { id: projectId }, authToken);

    const taskInput: Record<string, unknown> = { name: args.name };
    if (args.priority) taskInput.backlogPriority = args.priority;
    if (args.parentItemId) taskInput.indentationLevel = 1;

    const vars: Record<string, unknown> = {
      projectID: projectResult.project.backlog.id,
      createBacklogTasksInput: [taskInput],
    };
    if (args.parentItemId) vars.previousItemID = args.parentItemId;
    else if (args.previousItemId) vars.previousItemID = args.previousItemId;

    const result = await this.graphqlClient.query<{
      createBacklogTasks: Array<{
        id: string;
        projectID: string;
        localID: string;
        name: string;
        status: string;
        backlogPriority?: string;
      }>;
    }>(CREATE_BACKLOG_TASKS_MUTATION, vars, authToken);

    const task = result.createBacklogTasks[0];
    const assignment = await this.applyPostCreateAssignments(
      task,
      'BacklogTask',
      args,
      authToken,
    );

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            message: 'Backlog task created successfully',
            task,
            ...assignment,
          }),
        },
      ],
    };
  }

  private async createBug(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['projectId'], 'create_item(bug)');
    const projectId = args.projectId as string;

    const projectResult = await this.graphqlClient.query<{
      project: { id: string; name: string; qa: { id: string } };
    }>(GET_PROJECT_QA_QUERY, { id: projectId }, authToken);

    const bugInput: Record<string, unknown> = { name: args.name };
    if (args.detailedDescription)
      bugInput.detailedDescription = args.detailedDescription;
    if (args.stepsToReproduce)
      bugInput.stepsToReproduce = args.stepsToReproduce;
    if (args.severity) bugInput.severity = args.severity;
    if (args.priority) bugInput.bugPriority = args.priority;

    const result = await this.graphqlClient.query<{
      createBugs: Array<{
        id: string;
        projectID: string;
        localID: string;
        name: string;
        status: string;
        severity: string;
        bugPriority: string;
        detailedDescription: string;
        stepsToReproduce: string;
        createdBy: { id: string; name: string };
        createdOn: string;
      }>;
    }>(
      CREATE_BUG_MUTATION,
      { projectID: projectResult.project.qa.id, createBugsInput: [bugInput] },
      authToken,
    );

    const bug = result.createBugs[0];
    const assignment = await this.applyPostCreateAssignments(
      bug,
      'Bug',
      args,
      authToken,
    );

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            message: `Bug created successfully in project "${projectResult.project.name}"`,
            bug,
            ...assignment,
          }),
        },
      ],
    };
  }

  private async createScheduledTask(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['projectId'], 'create_item(scheduled_task)');
    const projectId = args.projectId as string;

    const taskInput: Record<string, unknown> = { name: args.name };
    if (args.estimatedDays !== undefined)
      taskInput.estimatedDays = args.estimatedDays;
    if (args.start) taskInput.start = args.start;
    if (args.finish) taskInput.finish = args.finish;
    if (args.parentItemId) taskInput.indentationLevel = 1;

    const vars: Record<string, unknown> = {
      projectID: projectId,
      createScheduledTasksInput: [taskInput],
    };
    if (args.parentItemId) vars.previousItemID = args.parentItemId;
    else if (args.previousItemId) vars.previousItemID = args.previousItemId;

    const result = await this.graphqlClient.query<{
      createScheduledTasks: Array<{
        id: string;
        projectID: string;
        localID: string;
        name: string;
        status: string;
        estimatedDays: number;
        percentCompleted: number;
        createdBy: { id: string; name: string };
        createdOn: string;
      }>;
    }>(CREATE_SCHEDULED_TASK_MUTATION, vars, authToken);

    const task = result.createScheduledTasks[0];
    const assignment = await this.applyPostCreateAssignments(
      task,
      'ScheduledTask',
      args,
      authToken,
    );

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            message: 'Scheduled task created successfully',
            task,
            ...assignment,
          }),
        },
      ],
    };
  }

  private async createSprint(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['projectId'], 'create_item(sprint)');
    const projectId = args.projectId as string;

    const sprintInput: Record<string, unknown> = { name: args.name };
    if (args.start) sprintInput.start = args.start;
    if (args.finish) sprintInput.finish = args.finish;

    const vars: Record<string, unknown> = {
      projectID: projectId,
      createSprintInput: sprintInput,
    };
    if (args.parentItemId) {
      vars.previousItemID = args.parentItemId;
      sprintInput.indentationLevel = 1;
    } else if (args.previousItemId) {
      vars.previousItemID = args.previousItemId;
    }

    const result = await this.graphqlClient.query<{
      createSprint: {
        id: string;
        name: string;
        start: string;
        finish: string;
        duration: number;
        status: string;
        allocations: Array<{
          user: { id: string; name: string };
          percentageAllocation: number;
        }>;
      };
    }>(CREATE_SPRINT_MUTATION, vars, authToken);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            message: 'Sprint created successfully',
            sprint: result.createSprint,
          }),
        },
      ],
    };
  }

  private async createRelease(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['projectId'], 'create_item(release)');
    const projectId = args.projectId as string;

    const releaseInput: Record<string, unknown> = { name: args.name };
    if (args.date) releaseInput.date = args.date;

    const vars: Record<string, unknown> = {
      projectID: projectId,
      createReleaseInput: releaseInput,
    };
    if (args.parentItemId) {
      vars.previousItemID = args.parentItemId;
      releaseInput.indentationLevel = 1;
    } else if (args.previousItemId) {
      vars.previousItemID = args.previousItemId;
    }

    const result = await this.graphqlClient.query<{
      createRelease: {
        id: string;
        name: string;
        date?: string;
        status?: string;
      };
    }>(CREATE_RELEASE_MUTATION, vars, authToken);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            message: 'Release created successfully',
            release: result.createRelease,
          }),
        },
      ],
    };
  }

  private async createSprintTask(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['sprintId'], 'create_item(sprint_task)');
    const sprintId = args.sprintId as string;

    const taskInput: Record<string, unknown> = { name: args.name };
    if (args.priority) taskInput.backlogPriority = args.priority;
    if (args.parentItemId) taskInput.indentationLevel = 1;

    const vars: Record<string, unknown> = {
      sprintID: sprintId,
      createSprintTasksInput: [taskInput],
    };
    if (args.parentItemId) vars.previousItemID = args.parentItemId;
    else if (args.previousItemId) vars.previousItemID = args.previousItemId;

    const result = await this.graphqlClient.query<{
      createSprintTasks: Array<{
        id: string;
        projectID: string;
        localID: string;
        name: string;
        status: string;
        backlogPriority?: string;
      }>;
    }>(CREATE_SPRINT_TASKS_MUTATION, vars, authToken);

    const task = result.createSprintTasks[0];
    // Sprint tasks are BacklogTask items committed to the sprint. Assignment
    // requires the users to be sprint members first (set allocations on the
    // Sprint); the server errors otherwise.
    const assignment = await this.applyPostCreateAssignments(
      task,
      'BacklogTask',
      args,
      authToken,
    );

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            message: 'Sprint task created successfully',
            task,
            ...assignment,
          }),
        },
      ],
    };
  }

  /**
   * Run a query or mutation that selects the group assignment fields, and on
   * a server from before group assignment run it again without them. The
   * server rejects the unknown fields before running anything, so a mutation
   * is not applied twice.
   */
  private async queryWithGroupFallback<T>(
    query: string,
    variables: Record<string, unknown>,
    authToken: string,
  ): Promise<T> {
    try {
      return await this.graphqlClient.query<T>(query, variables, authToken);
    } catch (error) {
      if (!isGroupFieldUnsupported(error)) throw error;
    }
    try {
      return await this.graphqlClient.query<T>(
        withoutGroupFields(query),
        variables,
        authToken,
      );
    } catch (error) {
      if (/"assignedGroups" is not defined/.test(errorMessage(error))) {
        throw new Error(
          'This P4 Plan server does not support assigning user groups (assignedGroups); it needs a newer P4 Plan version. Assign the group members individually with assignedTo instead',
          { cause: error },
        );
      }
      throw error;
    }
  }

  /**
   * Group names or IDs to group IDs, checked against the groups assignable in
   * the project. [] (or null) removes all groups.
   */
  private async resolveAssignedGroups(
    value: unknown,
    projectId: string,
    toolName: string,
    authToken: string,
  ): Promise<string[]> {
    if (value === null) return [];
    if (!Array.isArray(value)) {
      throw new Error(
        `${toolName}: 'assignedGroups' must be an array of group names or IDs (see list_project_groups); [] removes all groups`,
      );
    }
    const entries = value
      .map((entry: unknown) =>
        typeof entry === 'string' || typeof entry === 'number'
          ? String(entry).trim()
          : '',
      )
      .filter((entry) => entry !== '');
    if (entries.length === 0) return [];

    const { groups } = await this.getAssignableUsersAndGroups(
      projectId,
      authToken,
    );
    return [
      ...new Set(
        entries.map((entry) =>
          resolveNamedId(
            toolName,
            entry,
            groups,
            'user group',
            'list_project_groups',
          ),
        ),
      ),
    ];
  }

  /**
   * Apply user/group assignments to a freshly created task.
   *
   * The create mutations do not accept assignees, so create_item assigns in a
   * second step via the type's update mutation. Returns { assignment } with
   * the resulting assignees, { assignmentError } when that step fails (the
   * item exists by then, so the caller must not create it again), or {} when
   * nothing was requested.
   */
  private async applyPostCreateAssignments(
    task: { id: string; projectID: string },
    taskType: string,
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<Record<string, unknown>> {
    const assignedTo = args.assignedTo as
      | Array<{ userID: string; percentageAllocation?: number }>
      | undefined;
    const hasUsers = Array.isArray(assignedTo) && assignedTo.length > 0;
    const hasGroups =
      Array.isArray(args.assignedGroups) && args.assignedGroups.length > 0;
    if (!hasUsers && !hasGroups) return {};

    try {
      const input: Record<string, unknown> = { id: task.id };
      if (hasUsers) {
        input.assignedTo = assignedTo.map((entry) => ({
          userID: entry.userID,
          percentageAllocation: entry.percentageAllocation ?? 100,
        }));
      }
      if (hasGroups) {
        input.assignedGroups = await this.resolveAssignedGroups(
          args.assignedGroups,
          task.projectID,
          'create_item',
          authToken,
        );
      }

      const { mutation, resultKey } = this.buildUpdateMutation(
        taskType,
        `id\n        ${ASSIGNMENT_RETURN_FIELDS}`,
      );
      const result = await this.queryWithGroupFallback<Record<string, unknown>>(
        mutation,
        { input },
        authToken,
      );
      return {
        assignment: withDirectAssigneesOnly(
          result[resultKey] as Record<string, unknown> & {
            assignedTo?: Assignee[];
          },
        ),
      };
    } catch (error) {
      return {
        assignmentError: `The item was created, but assigning it failed: ${errorMessage(error)}. Do not create it again: fix the assignment with update_item on item ${task.id}`,
      };
    }
  }

  private async updateTaskStatus(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['taskId', 'status'], 'update_task_status');
    const taskId = args.taskId as string;
    const status = args.status as string;

    // Get the task type first
    const taskType = await this.getTaskType(taskId, authToken);
    const input = { id: taskId, status };

    const { mutation, resultKey } = this.buildUpdateMutation(
      taskType,
      UPDATE_STATUS_RETURN_FIELDS,
    );

    const result = await this.graphqlClient.query<
      Record<
        string,
        {
          id: string;
          projectID: string;
          localID: string;
          name: string;
          status: string;
        }
      >
    >(mutation, { input }, authToken);

    return {
      content: [
        {
          type: 'text',
          text: `Updated ${taskType} status: ${JSON.stringify(result[resultKey])}`,
        },
      ],
    };
  }

  private async completeTask(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    return this.updateTaskStatus(
      { taskId: args.taskId, status: 'completed' },
      authToken,
    );
  }

  private async startTask(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    return this.updateTaskStatus(
      { taskId: args.taskId, status: 'inProgress' },
      authToken,
    );
  }

  private async updateItem(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['itemId'], 'update_item');
    const itemId = args.itemId as string;

    // Detect the item type
    const itemType = await this.getTaskType(itemId, authToken);

    switch (itemType) {
      case 'Sprint':
        return this.updateSprint(args, itemId, authToken);
      case 'Release':
        return this.updateRelease(args, itemId, authToken);
      default:
        return this.updateTask(args, itemId, itemType, authToken);
    }
  }

  // -- update_item: Sprint ---------------------------------------------------

  private async updateSprint(
    args: Record<string, unknown>,
    sprintId: string,
    authToken: string,
  ): Promise<McpToolResult> {
    const updateInput: Record<string, unknown> = { id: sprintId };

    if (args.name !== undefined) updateInput.name = args.name;
    if (args.start !== undefined) updateInput.start = args.start;
    if (args.finish !== undefined) updateInput.finish = args.finish;
    if (args.hidden !== undefined) updateInput.hidden = args.hidden;
    if (args.color !== undefined) updateInput.color = args.color;
    if (args.hyperlink !== undefined) updateInput.hyperlink = args.hyperlink;
    if (args.confidence !== undefined) updateInput.confidence = args.confidence;
    if (args.risk !== undefined) updateInput.risk = args.risk;
    if (args.releaseIDs !== undefined)
      updateInput.releaseIDs = normalizeReleaseIds(
        args.releaseIDs,
        'update_item',
      );

    const allocations = args.allocations as
      | {
          users?: Array<{ userID: string; percentageAllocation?: number }>;
          allProjectMembers?: boolean;
        }
      | undefined;

    if (allocations) {
      const allocInput: Record<string, unknown> = {};
      if (allocations.users) {
        allocInput.users = allocations.users.map((user) => ({
          userID: user.userID,
          percentageAllocation: user.percentageAllocation ?? 100,
        }));
      } else {
        allocInput.users = [];
      }
      allocInput.groups = [];
      if (allocations.allProjectMembers !== undefined) {
        allocInput.allProjectMembers = allocations.allProjectMembers;
      }
      updateInput.allocations = allocInput;
    }

    const result = await this.graphqlClient.query<{
      updateSprint: {
        id: string;
        name: string;
        start: string;
        finish: string;
        duration: number;
        status: string;
        allocations: Array<{
          user: { id: string; name: string };
          percentageAllocation: number;
        }>;
      };
    }>(UPDATE_SPRINT_MUTATION, { updateSprintInput: updateInput }, authToken);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            message: 'Sprint updated successfully',
            sprint: result.updateSprint,
          }),
        },
      ],
    };
  }

  // -- update_item: Release --------------------------------------------------

  private async updateRelease(
    args: Record<string, unknown>,
    releaseId: string,
    authToken: string,
  ): Promise<McpToolResult> {
    const updateInput: Record<string, unknown> = { id: releaseId };

    if (args.name !== undefined) updateInput.name = args.name;
    if (args.date !== undefined) updateInput.date = args.date;
    if (args.hidden !== undefined) updateInput.hidden = args.hidden;
    if (args.color !== undefined) updateInput.color = args.color;
    if (args.hyperlink !== undefined) updateInput.hyperlink = args.hyperlink;

    const result = await this.graphqlClient.query<{
      updateRelease: {
        id: string;
        name: string;
        date?: string;
        hidden?: boolean;
      };
    }>(UPDATE_RELEASE_MUTATION, { updateReleaseInput: updateInput }, authToken);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            message: 'Release updated successfully',
            release: result.updateRelease,
          }),
        },
      ],
    };
  }

  // -- update_item: BacklogTask / Bug / ScheduledTask ------------------------

  private async updateTask(
    args: Record<string, unknown>,
    taskId: string,
    taskType: string,
    authToken: string,
  ): Promise<McpToolResult> {
    const input: Record<string, unknown> = { id: taskId };

    // -- Fields common to all task types --
    if (args.name !== undefined) input.name = args.name;
    if (args.status !== undefined) input.status = args.status;
    if (args.points !== undefined) input.points = args.points;
    if (args.estimatedDays !== undefined)
      input.estimatedDays = args.estimatedDays;
    if (args.hidden !== undefined) input.hidden = args.hidden;
    if (args.color !== undefined) input.color = args.color;
    if (args.hyperlink !== undefined) input.hyperlink = args.hyperlink;
    if (args.confidence !== undefined) input.confidence = args.confidence;
    if (args.risk !== undefined) input.risk = args.risk;
    if (args.workflowStatusId !== undefined)
      input.workflowStatusID = args.workflowStatusId;
    if (args.workflowID !== undefined) input.workflowID = args.workflowID;
    if (args.releaseIDs !== undefined)
      input.releaseIDs = normalizeReleaseIds(args.releaseIDs, 'update_item');

    // Assignment: pass through assignedTo, defaulting percentageAllocation to 100
    if (args.assignedTo !== undefined) {
      const assignedTo = args.assignedTo as Array<{
        userID: string;
        percentageAllocation?: number;
      }>;
      input.assignedTo = assignedTo.map((entry) => ({
        userID: entry.userID,
        percentageAllocation: entry.percentageAllocation ?? 100,
      }));
    }

    // Group assignment: group names or IDs, resolved in the item's project
    if (args.assignedGroups !== undefined) {
      const { item } = await this.graphqlClient.query<{
        item: { projectID: string };
      }>(GET_ITEM_PROJECT_QUERY, { id: taskId }, authToken);
      input.assignedGroups = await this.resolveAssignedGroups(
        args.assignedGroups,
        item.projectID,
        'update_item',
        authToken,
      );
    }

    // Priority field name differs by type
    if (args.priority !== undefined) {
      if (taskType === 'Bug') {
        input.bugPriority = args.priority;
      } else {
        input.backlogPriority = args.priority;
      }
    }

    // Percent completed is available on ScheduledTask only
    if (args.percentCompleted !== undefined) {
      if (taskType !== 'ScheduledTask') {
        throw new Error(
          'Only ScheduledTask supports percentCompleted (use workRemaining for BacklogTask/Bug)',
        );
      }
      input.percentCompleted = args.percentCompleted;
    }

    // Sprint priority is available on BacklogTask and Bug (when committed to sprint)
    if (args.sprintPriority !== undefined) {
      if (taskType === 'ScheduledTask') {
        throw new Error('ScheduledTask does not support sprintPriority');
      }
      input.sprintPriority = args.sprintPriority;
    }

    // Work remaining is available on BacklogTask and Bug
    if (args.workRemaining !== undefined) {
      if (taskType === 'ScheduledTask') {
        throw new Error(
          'ScheduledTask does not support workRemaining (use percentCompleted instead)',
        );
      }
      input.workRemaining = args.workRemaining;
    }

    // User story fields are available on BacklogTask and ScheduledTask
    if (args.isUserStory !== undefined) {
      if (taskType === 'Bug') {
        throw new Error('Bug does not support isUserStory');
      }
      input.isUserStory = args.isUserStory;
    }

    if (args.userStory !== undefined) {
      if (taskType === 'Bug') {
        throw new Error('Bug does not support userStory');
      }
      input.userStory = args.userStory;
    }

    // Bug-only fields
    if (args.detailedDescription !== undefined) {
      if (taskType !== 'Bug') {
        throw new Error('Only Bug supports detailedDescription');
      }
      input.detailedDescription = args.detailedDescription;
    }

    if (args.stepsToReproduce !== undefined) {
      if (taskType !== 'Bug') {
        throw new Error('Only Bug supports stepsToReproduce');
      }
      input.stepsToReproduce = args.stepsToReproduce;
    }

    if (args.severity !== undefined) {
      if (taskType !== 'Bug') {
        throw new Error('Only Bug supports severity');
      }
      input.severity = args.severity;
    }

    // BacklogTask & Bug: sprintID
    if (args.sprintID !== undefined) {
      if (taskType === 'ScheduledTask') {
        throw new Error('ScheduledTask does not support sprintID');
      }
      input.sprintID = args.sprintID;
    }

    // BacklogTask only: category, epic
    if (args.category !== undefined) {
      if (taskType !== 'BacklogTask') {
        throw new Error('Only BacklogTask supports category');
      }
      input.category = args.category;
    }

    if (args.epic !== undefined) {
      if (taskType !== 'BacklogTask') {
        throw new Error('Only BacklogTask supports epic');
      }
      input.epic = args.epic;
    }

    // ScheduledTask only: start, finish, subproject, outOfOfficeStatus
    if (args.start !== undefined) {
      if (taskType !== 'ScheduledTask') {
        throw new Error(
          'Only ScheduledTask supports start (for sprints use update_item on the Sprint directly)',
        );
      }
      input.start = args.start;
    }

    if (args.finish !== undefined) {
      if (taskType !== 'ScheduledTask') {
        throw new Error(
          'Only ScheduledTask supports finish (for sprints use update_item on the Sprint directly)',
        );
      }
      input.finish = args.finish;
    }

    if (args.subproject !== undefined) {
      if (taskType !== 'ScheduledTask') {
        throw new Error('Only ScheduledTask supports subproject');
      }
      input.subproject = args.subproject;
    }

    if (args.outOfOfficeStatus !== undefined) {
      if (taskType !== 'ScheduledTask') {
        throw new Error('Only ScheduledTask supports outOfOfficeStatus');
      }
      input.outOfOfficeStatus = args.outOfOfficeStatus;
    }

    const returnFields =
      UPDATE_ITEM_RETURN_FIELDS[taskType] ||
      UPDATE_ITEM_RETURN_FIELDS.BacklogTask;
    const { mutation, resultKey } = this.buildUpdateMutation(
      taskType,
      returnFields,
    );

    const result = await this.queryWithGroupFallback<Record<string, unknown>>(
      mutation,
      { input },
      authToken,
    );
    const updated = withDirectAssigneesOnly(
      result[resultKey] as Record<string, unknown> & {
        assignedTo?: Assignee[];
      },
    );

    return {
      content: [
        {
          type: 'text',
          text: `Updated ${taskType}: ${JSON.stringify(updated)}`,
        },
      ],
    };
  }
}
