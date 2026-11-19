// Copyright (c) 2026, Perforce Software, Inc. All rights reserved.
// Licensed under the MIT License. See LICENSE.txt in the project root.

import { Injectable } from '@nestjs/common';
import { GraphQLClientService } from '../graphql-client/graphql-client.service';
import { McpToolResult } from './tools.service';
import {
  TaskToolsBase,
  ToolRegistration,
  validateRequired,
  isMeaningful,
  resolveNamedId,
  NamedId,
  ProjectSections,
  findProjectByName,
  READ_ONLY_ANNOTATIONS,
  writeAnnotations,
  describeCandidates,
} from './task-helpers';
import {
  GET_WORKFLOWS_QUERY,
  GET_ITEM_PROJECT_QUERY,
  GET_COLUMN_TYPES_QUERY,
  GET_COLUMNS_QUERY,
  GET_ACTIVE_COLUMNS_QUERY,
  GET_CUSTOM_FIELDS_QUERY,
  GET_CUSTOM_FIELDS_SET_QUERY,
  SET_CUSTOM_FIELD_MUTATIONS,
  CREATE_CUSTOM_COLUMN_MUTATIONS,
  UPDATE_CUSTOM_COLUMN_MUTATION,
  GET_COLUMN_NAMES_QUERY,
  GET_ASSIGNABLE_USERS_AND_GROUPS_QUERY,
  LIST_PROJECTS_QUERY,
} from '../graphql';

const CUSTOM_COLUMN_TYPES = Object.keys(CREATE_CUSTOM_COLUMN_MUTATIONS);

const DROP_LIST_COLUMN_TYPES = [
  'singleSelectionDropList',
  'multipleSelectionDropList',
];

const UNCLEARABLE_COLUMN_TYPES = [
  'NumberCustomColumn',
  'DecimalNumberCustomColumn',
  'DateCustomColumn',
  'DateTimeCustomColumn',
];

const DATE_UPDATE_FLAGS = [
  'updateOnNew',
  'updateOnNotDone',
  'updateOnInProgress',
  'updateOnBlocked',
  'updateOnToBeDeleted',
  'updateOnCompleted',
  'updateOnCommitted',
];

const TYPE_SPECIFIC_PARAMETERS: Record<string, string[]> = {
  unitName: ['number', 'decimalNumber'],
  ...Object.fromEntries(
    [...DATE_UPDATE_FLAGS, 'updateOnlyFirstTime'].map((flag) => [
      flag,
      ['date', 'dateTime'],
    ]),
  ),
  useForTimeReporting: ['timeSpent'],
  updateWorkRemaining: ['timeSpent'],
  dropListItems: DROP_LIST_COLUMN_TYPES,
};

const DROP_LIST_UPDATE_PARAMETERS = [
  'addDropListItems',
  'updateDropListItems',
  'removeDropListItems',
  'dropListItemOrder',
];

const UPDATE_TYPE_SPECIFIC_PARAMETERS: Record<string, string[]> = {
  ...Object.fromEntries(
    Object.entries(TYPE_SPECIFIC_PARAMETERS).filter(
      ([parameter]) => parameter !== 'dropListItems',
    ),
  ),
  ...Object.fromEntries(
    DROP_LIST_UPDATE_PARAMETERS.map((parameter) => [
      parameter,
      DROP_LIST_COLUMN_TYPES,
    ]),
  ),
};

const COLUMN_TYPE_ALIASES: Record<string, string> = {
  string: 'text',
  singleLineText: 'text',
  url: 'hyperlink',
  link: 'hyperlink',
  multiline: 'multilineText',
  longText: 'multilineText',
  richText: 'multilineText',
  textArea: 'multilineText',
  users: 'user',
  resource: 'user',
  resources: 'user',
  person: 'user',
  people: 'user',
  integer: 'number',
  int: 'number',
  wholeNumber: 'number',
  decimal: 'decimalNumber',
  float: 'decimalNumber',
  double: 'decimalNumber',
  dateWithTime: 'dateTime',
  dateAndTime: 'dateTime',
  timestamp: 'dateTime',
  accumulatedTime: 'timeSpent',
  timeReporting: 'timeSpent',
  dropList: 'singleSelectionDropList',
  dropdown: 'singleSelectionDropList',
  select: 'singleSelectionDropList',
  singleSelect: 'singleSelectionDropList',
  singleSelection: 'singleSelectionDropList',
  multiDropList: 'multipleSelectionDropList',
  multiSelectionDropList: 'multipleSelectionDropList',
  multiSelect: 'multipleSelectionDropList',
  multipleSelection: 'multipleSelectionDropList',
  multiDropdown: 'multipleSelectionDropList',
  tags: 'multipleSelectionDropList',
  ...Object.fromEntries(
    Object.keys(CREATE_CUSTOM_COLUMN_MUTATIONS).map((columnType) => [
      `${columnType}CustomColumn`,
      columnType,
    ]),
  ),
};

const DROP_LIST_ITEM_ICONS: string[] = [
  'default',
  'whiteBox',
  'greenBox',
  'yellowBox',
  'redBox',
  'blueBox',
  'magentaBox',
  'orangeBox',
  'check',
  'redDot',
  'blueFace',
  'greyFace',
  'orangeFace',
  'goldFace',
  'locked',
  'unlocked',
  'reOpenBug',
  'newBug',
  'assignedBug',
  'fixedBug',
  'verifiedBug',
  'closedBug',
  'group',
  'greyGroup',
  'lightGreyGroup',
  'greenCircle',
  'yellowCircle',
  'redCircle',
  'blueCircle',
  'magentaCircle',
  'orangeCircle',
  'yesBox',
  'noBox',
  'questionBox',
  'project',
  'deletedUser',
  'workflow',
  'progress',
  'step',
  'pipeline',
  'report',
  'veryHighPriorityBox',
  'highPriorityBox',
  'mediumPriorityBox',
  'lowPriorityBox',
  'veryLowPriorityBox',
  'disabledBox',
  'plus',
  'noIcon',
  'warningTriangleRed',
  'warningTriangleYellow',
  'exclamationMark',
  'information',
  'pause',
  'stop',
];

const DROP_LIST_ITEM_ICON_SCHEMA = {
  type: 'string',
  enum: DROP_LIST_ITEM_ICONS,
  enumAliases: { none: 'noIcon' },
  description:
    'Optional icon. Colours: greenCircle/greenBox, yellowCircle/yellowBox, redCircle/redBox, blueCircle/blueBox, orangeCircle/orangeBox, magentaCircle/magentaBox (purple/pink), whiteBox. Also check, noBox, yesBox, questionBox, warningTriangleRed, warningTriangleYellow, information, locked, highPriorityBox…',
};

const AUTO_ASSIGN_USERS_SCHEMA = {
  type: 'array',
  items: { type: 'string' },
  description:
    'singleSelectionDropList only: users (IDs or names from list_project_users) auto-assigned when this option is chosen. Multi-select columns store it but never auto-assign — tell the user',
};

const AUTO_ASSIGN_USER_GROUPS_SCHEMA = {
  type: 'array',
  items: { type: 'string' },
  description:
    'singleSelectionDropList only: user groups (IDs or names) auto-assigned when this option is chosen',
};

const DROP_LIST_ITEM_SCHEMA = {
  anyOf: [
    {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'The option label',
        },
        icon: DROP_LIST_ITEM_ICON_SCHEMA,
        autoAssignToUsers: AUTO_ASSIGN_USERS_SCHEMA,
        autoAssignToUserGroups: AUTO_ASSIGN_USER_GROUPS_SCHEMA,
      },
      required: ['name'],
    },
    { type: 'string', description: 'The option label' },
  ],
};

interface CustomColumnDefinition {
  id: string;
  name: string;
  __typename: string;
  items?: NamedId[];
}

interface DropListItemUpdateArgs {
  option?: string;
  name?: string;
  icon?: string;
  autoAssignToUsers?: string[];
  autoAssignToUserGroups?: string[];
}

function columnTypeFromTypename(typename: string): string {
  const typeName = typename.replace(/CustomColumn$/, '');
  return typeName.charAt(0).toLowerCase() + typeName.slice(1);
}

/**
 * Find a drop-list option by name or ID. Option IDs are 1..N, so a label such
 * as "5" can also be another option's ID: names win, and a clash is an error
 * resolved with a "name:" or "id:" prefix. renamedOptions (new names from the
 * same call) are only tried when nothing else matches.
 */
function findDropListOption(
  toolName: string,
  value: string,
  options: NamedId[],
  columnName: string,
  renamedOptions: NamedId[] = [],
): string | undefined {
  const text = value.trim();
  const byName = (candidates: NamedId[], name: string) =>
    candidates.filter(
      (option) => option.name.toLowerCase() === name.toLowerCase(),
    );
  const unique = (matches: NamedId[], shown: string): string | undefined => {
    if (matches.length > 1) {
      throw new Error(
        `${toolName}: drop-list option name "${shown}" of "${columnName}" is ambiguous: ${matches.map((option) => `${option.name} (ID ${option.id})`).join(', ')}. Pass "id:<option ID>" instead`,
      );
    }
    return matches[0]?.id;
  };

  const nameMatches = byName(options, text);
  const idMatch = options.find((option) => option.id === text);
  if (
    nameMatches.length === 1 &&
    idMatch !== undefined &&
    idMatch !== nameMatches[0]
  ) {
    throw new Error(
      `${toolName}: "${text}" is both the label of option ID ${nameMatches[0].id} and the ID of option "${idMatch.name}" in "${columnName}". Pass "name:${text}" for the option labelled ${text}, or "id:${text}" for option "${idMatch.name}"`,
    );
  }
  if (nameMatches.length > 0) return unique(nameMatches, text);
  if (idMatch) return idMatch.id;

  const renamedMatch = unique(byName(renamedOptions, text), text);
  if (renamedMatch) return renamedMatch;

  const prefixed = /^(id|name)\s*:\s*(.+)$/i.exec(text);
  if (prefixed) {
    const key = prefixed[2].trim();
    return prefixed[1].toLowerCase() === 'id'
      ? options.find((option) => option.id === key)?.id
      : unique(byName(options, key), key);
  }
  return undefined;
}

function resolveDropListOption(
  toolName: string,
  value: string,
  options: NamedId[],
  columnName: string,
  renamedOptions: NamedId[] = [],
): string {
  const id = findDropListOption(
    toolName,
    value,
    options,
    columnName,
    renamedOptions,
  );
  if (id !== undefined) return id;
  throw new Error(
    `${toolName}: unknown drop-list option of "${columnName}" "${value.trim()}" — see get_custom_columns. ${describeCandidates(options)}`,
  );
}

/**
 * Resolve a list of options. An entry is first read whole, since labels may
 * contain commas; only if that fails is "Low, High" split into two options.
 */
function resolveDropListOptions(
  toolName: string,
  values: unknown[],
  options: NamedId[],
  columnName: string,
  renamedOptions: NamedId[] = [],
): string[] {
  return values.flatMap((value) => {
    const text = String(value);
    const id = findDropListOption(
      toolName,
      text,
      options,
      columnName,
      renamedOptions,
    );
    if (id !== undefined) return [id];
    const parts = text
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    if (parts.length < 2) {
      return [resolveDropListOption(toolName, text, options, columnName)];
    }
    return parts.map((part) =>
      resolveDropListOption(
        toolName,
        part,
        options,
        columnName,
        renamedOptions,
      ),
    );
  });
}

/**
 * Removed options whose IDs a later update can hand out again: new option IDs
 * continue after the highest ID the column has, so removing the options with
 * the highest IDs (without adding any in the same call) frees their IDs.
 */
function findReusableOptions(
  column: CustomColumnDefinition,
  input: Record<string, unknown>,
): NamedId[] {
  const removedIds =
    (input.removeDropListItemIDs as string[] | undefined) ?? [];
  const added = (input.addDropListItems as unknown[] | undefined) ?? [];
  if (removedIds.length === 0 || added.length > 0) return [];
  const options = column.items ?? [];
  const highestRemaining = Math.max(
    0,
    ...options
      .filter((option) => !removedIds.includes(option.id))
      .map((option) => Number(option.id)),
  );
  return options.filter(
    (option) =>
      removedIds.includes(option.id) && Number(option.id) > highestRemaining,
  );
}

interface DropListItemArgs {
  name: string;
  icon?: string;
  autoAssignToUsers?: string[];
  autoAssignToUserGroups?: string[];
}

function isJsonObjectOrArray(value: string): boolean {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'object' && parsed !== null;
  } catch {
    return false;
  }
}

function parseDropListItems(
  rawItems: unknown,
  columnType: string,
  toolName = 'create_custom_column',
  parameter = 'dropListItems',
): DropListItemArgs[] {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new Error(
      `${toolName}: '${parameter}' with at least one option is required for ${columnType}, e.g. ["Frontend","Backend"]`,
    );
  }

  const items = rawItems.map((rawItem: unknown, index) => {
    if (typeof rawItem === 'string' && isJsonObjectOrArray(rawItem)) {
      throw new Error(
        `${toolName}: ${parameter}[${index}] is not a valid option: ${rawItem}. Use a plain label or an object with name and optional icon, autoAssignToUsers, autoAssignToUserGroups (not label/color); icon must be a listed value, e.g. purple = magentaCircle`,
      );
    }
    const item = (
      typeof rawItem === 'string' ? { name: rawItem } : rawItem
    ) as Partial<DropListItemArgs> | null;
    const itemName = typeof item?.name === 'string' ? item.name.trim() : '';
    if (!itemName) {
      throw new Error(`${toolName}: ${parameter}[${index}] is missing 'name'`);
    }
    return { ...item, name: itemName };
  });

  const duplicate = items.find(
    (item, index) =>
      items.findIndex(
        (other) => other.name.toLowerCase() === item.name.toLowerCase(),
      ) !== index,
  );
  if (duplicate) {
    throw new Error(
      `${toolName}: ${parameter} contains "${duplicate.name}" more than once`,
    );
  }
  return items;
}

function explainColumnError(
  error: unknown,
  projectId: string,
  fromMutation: boolean,
  action = 'Creating',
): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (fromMutation && /access forbidden/i.test(message)) {
    return new Error(
      `${message}. ${action} custom columns requires main project manager rights in project ${projectId}`,
      { cause: error },
    );
  }
  if (/invalid project id/i.test(message)) {
    return new Error(
      `${message}. Use a planning project ID, backlogID or qaID from list_projects`,
      { cause: error },
    );
  }
  return error instanceof Error ? error : new Error(message);
}

/**
 * Task Custom Fields & Workflows Tools
 *
 * Handles custom fields and workflows:
 * - get_custom_columns: Get custom column definitions
 * - create_custom_column: Create a custom column in a project section
 * - get_custom_fields: Get custom field values on a task
 * - set_custom_field: Set a custom field value
 * - get_workflows: Get workflow definitions
 */
@Injectable()
export class TaskCustomFieldsTools extends TaskToolsBase {
  constructor(graphqlClient: GraphQLClientService) {
    super(graphqlClient);
  }

  public getTools(): Map<string, ToolRegistration> {
    const tools = new Map<string, ToolRegistration>();

    // get_custom_columns
    tools.set('get_custom_columns', {
      definition: {
        name: 'get_custom_columns',
        description:
          'Get custom column definitions for a project. Returns column IDs, names, types, and drop-list options. Call this before set_custom_field to discover available column IDs and valid option values.',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: {
              type: 'string',
              description: 'The project ID to get custom columns from',
            },
            activeOnly: {
              type: 'boolean',
              description:
                'If true, only return activated custom columns (default: false)',
            },
          },
          required: ['projectId'],
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      handler: (args, authToken) => this.getCustomColumns(args, authToken),
    });

    // create_custom_column
    tools.set('create_custom_column', {
      definition: {
        name: 'create_custom_column',
        description:
          'Create a custom column in a project section. For vague requests, read_skill skillName="custom-fields" first. SECTION: call list_projects, then pass one ID per call: planning/sprints/schedule = project id, backlog/product backlog = backlogID, QA/bugs = qaID. "Everywhere"/"all sections" = call 3 times with identical settings. Ask if the section is unclear. TYPE: free text = text; notes/long text = multilineText; link/URL = hyperlink; people/owner/reviewer = user; whole number/points = number; money/decimal = decimalNumber (+unitName); date = date; date and time = dateTime; log hours = timeSpent; pick one/dropdown/status = singleSelectionDropList; pick several/tags/multi-select = multipleSelectionDropList. Only the listed parameters exist — others are silently ignored: hidden → activated:false, read-only → readOnly:true, options/choices → dropListItems. Requires main project manager rights. Names are unique per section (case-insensitive). Function/formula columns cannot be created; columns cannot be deleted. To change a column (rename, options, settings), use update_custom_column. Examples: {"projectId":"123","name":"Time Spent","columnType":"timeSpent","useForTimeReporting":true} · {"projectId":"124","name":"Tags","columnType":"multipleSelectionDropList","dropListItems":["urgent","customer"]} · {"projectId":"123","name":"Risk","columnType":"singleSelectionDropList","dropListItems":[{"name":"Low","icon":"greenCircle"},{"name":"High","icon":"redCircle"}]}',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: {
              type: 'string',
              description:
                'One section ID from list_projects: planning project id, backlogID or qaID (QA/bugs). Not a project name',
            },
            name: {
              type: 'string',
              description:
                'The column name as the user said it, unique within the section (case-insensitive)',
            },
            columnType: {
              type: 'string',
              enum: CUSTOM_COLUMN_TYPES,
              enumAliases: COLUMN_TYPE_ALIASES,
              description:
                'The column type. number = integer, decimalNumber = float, timeSpent = accumulated time spent, user = users/groups',
            },
            activated: {
              type: 'boolean',
              description:
                'Visible in the project (default: true). Use false when the user wants the column hidden',
            },
            readOnly: {
              type: 'boolean',
              description:
                'Read-only for project members (default: false). Use true for "read-only"/"locked"',
            },
            unitName: {
              type: 'string',
              description:
                'number/decimalNumber only: unit shown with the value, e.g. "EUR", "pts". Use the same unit in every section so it stays one column',
            },
            updateOnNew: {
              type: 'boolean',
              description:
                'date/dateTime only: set the date when an item is created',
            },
            updateOnNotDone: {
              type: 'boolean',
              description:
                'date/dateTime only: set the date when status becomes Not done',
            },
            updateOnInProgress: {
              type: 'boolean',
              description:
                'date/dateTime only: set the date when status becomes In progress',
            },
            updateOnBlocked: {
              type: 'boolean',
              description:
                'date/dateTime only: set the date when status becomes Blocked',
            },
            updateOnToBeDeleted: {
              type: 'boolean',
              description:
                'date/dateTime only: set the date when status becomes To be deleted',
            },
            updateOnCompleted: {
              type: 'boolean',
              description:
                'date/dateTime only: set the date when status becomes Completed',
            },
            updateOnCommitted: {
              type: 'boolean',
              description:
                'date/dateTime only: set the date when an item is committed to the planning section',
            },
            updateOnlyFirstTime: {
              type: 'boolean',
              description:
                'date/dateTime only: REQUIRED whenever any updateOn* flag is set. true = only the first time ("when first completed"), false = every time ("each time it is completed")',
            },
            useForTimeReporting: {
              type: 'boolean',
              description:
                'timeSpent only: make this the column people log hours in from their to-do list. Set it only when the user asks for time logging/reporting: a project has one such column for planning+backlog and one for QA, and this replaces the current one — tell the user',
            },
            updateWorkRemaining: {
              type: 'boolean',
              description:
                'timeSpent only: automatically reduce work remaining when time spent is reported',
            },
            dropListItems: {
              type: 'array',
              description:
                'Drop lists only (required): an array of the options in order. Plain labels ["Low","High"] are enough (labels may contain commas; a single comma-separated string is rejected); use objects only for icon or auto-assignment. Object keys are exactly name, icon, autoAssignToUsers, autoAssignToUserGroups (not label/color)',
              items: DROP_LIST_ITEM_SCHEMA,
            },
          },
          required: ['projectId', 'name', 'columnType'],
        },
        // Destructive: with useForTimeReporting it replaces the project's
        // current time-reporting column.
        annotations: writeAnnotations({
          destructive: true,
          idempotent: false,
        }),
      },
      handler: (args, authToken) => this.createCustomColumn(args, authToken),
    });

    // update_custom_column
    tools.set('update_custom_column', {
      definition: {
        name: 'update_custom_column',
        description:
          'Change an existing custom column in a project section: rename it, make it read-only, hide or show it, change type-specific settings, and add, rename, remove or reorder drop-list options. Only the parameters you pass change. The column type cannot be changed and columns cannot be deleted. Requires main project manager rights. The column ID is derived from its name (case-insensitive), unit and options, so renaming the column or changing its options can give it a NEW ID: check columnIdChanged, and if true use columnId (new) instead of previousColumnId from then on. Values set on items move with the column. Options are referred to by current name or option ID (get_custom_columns); when a label is also the ID of another option (labels like "1","2","5"), prefix it: "name:5" or "id:5". Removing an option: items that had it keep its ID as their value but no option matches it any more, and an option added in a LATER call can get that ID and then shows on those items — confirm with the user first. Examples: {"projectId":"124","columnId":"Component","addDropListItems":["zlib","libcurl"]} · {"projectId":"124","columnId":"Risk","updateDropListItems":[{"option":"High","name":"Critical","icon":"redCircle"}]} · {"projectId":"123","columnId":"987654","name":"Effort (pts)","readOnly":true}',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: {
              type: 'string',
              description:
                'The section the column is in, from list_projects: planning project id, backlogID or qaID. Not a project name',
            },
            columnId: {
              type: 'string',
              description:
                'The custom column ID from get_custom_columns, or its name',
            },
            name: {
              type: 'string',
              description:
                'New column name, unique within the section (case-insensitive). Can give the column a new ID (a change of case only keeps it)',
            },
            activated: {
              type: 'boolean',
              description: 'true to show the column, false to hide it',
            },
            readOnly: {
              type: 'boolean',
              description:
                'true to make the column read-only, false to make it editable',
            },
            unitName: {
              type: 'string',
              description:
                'number/decimalNumber only: new unit, "" removes it. Gives the column a new ID',
            },
            updateOnNew: {
              type: 'boolean',
              description:
                'date/dateTime only: set the date when an item is created (true) or stop doing so (false)',
            },
            updateOnNotDone: {
              type: 'boolean',
              description:
                'date/dateTime only: set the date when status becomes Not done',
            },
            updateOnInProgress: {
              type: 'boolean',
              description:
                'date/dateTime only: set the date when status becomes In progress',
            },
            updateOnBlocked: {
              type: 'boolean',
              description:
                'date/dateTime only: set the date when status becomes Blocked',
            },
            updateOnToBeDeleted: {
              type: 'boolean',
              description:
                'date/dateTime only: set the date when status becomes To be deleted',
            },
            updateOnCompleted: {
              type: 'boolean',
              description:
                'date/dateTime only: set the date when status becomes Completed',
            },
            updateOnCommitted: {
              type: 'boolean',
              description:
                'date/dateTime only: set the date when an item is committed to the planning section',
            },
            updateOnlyFirstTime: {
              type: 'boolean',
              description:
                'date/dateTime only: true = set the date only the first time a condition is met, false = every time',
            },
            useForTimeReporting: {
              type: 'boolean',
              description:
                'timeSpent only: true makes this the column people log hours in from their to-do list (replaces the current one — tell the user), false stops using it',
            },
            updateWorkRemaining: {
              type: 'boolean',
              description:
                'timeSpent only: automatically reduce work remaining when time spent is reported. A project has one such column for planning, backlog and QA together: true moves the setting here from the current one — tell the user',
            },
            addDropListItems: {
              type: 'array',
              description:
                'Drop lists only: options to add after the existing ones, as labels ["zlib","libcurl"] or objects with name, icon, autoAssignToUsers, autoAssignToUserGroups. Gives the column a new ID',
              items: DROP_LIST_ITEM_SCHEMA,
            },
            updateDropListItems: {
              type: 'array',
              description:
                'Drop lists only: existing options to change. Each object has option (option ID or current name) and any of name, icon, autoAssignToUsers, autoAssignToUserGroups (an assignee list replaces the current one, [] removes them). Gives the column a new ID',
              items: {
                type: 'object',
                properties: {
                  option: {
                    type: 'string',
                    description: 'The option ID or current name',
                  },
                  name: { type: 'string', description: 'The new label' },
                  icon: DROP_LIST_ITEM_ICON_SCHEMA,
                  autoAssignToUsers: AUTO_ASSIGN_USERS_SCHEMA,
                  autoAssignToUserGroups: AUTO_ASSIGN_USER_GROUPS_SCHEMA,
                },
                // 'option' is checked by the handler, which explains how to fix it.
              },
            },
            removeDropListItems: {
              type: 'array',
              items: { type: 'string' },
              keepCommas: true,
              description:
                'Drop lists only: options to remove (names or option IDs). Items that had one keep its ID as their value with no matching option, and an option added in a later call can get that ID and show on those items — confirm with the user first. Gives the column a new ID',
            },
            dropListItemOrder: {
              type: 'array',
              items: { type: 'string' },
              keepCommas: true,
              description:
                'Drop lists only: every option that remains after removing, in the new order (current names, new names from updateDropListItems, or option IDs). Added options go after them. Gives the column a new ID',
            },
          },
          required: ['projectId', 'columnId'],
        },
        // Destructive: removing options and moving the project's time-reporting
        // or work-remaining column change what items show.
        annotations: writeAnnotations({
          destructive: true,
          idempotent: false,
        }),
      },
      handler: (args, authToken) => this.updateCustomColumn(args, authToken),
    });

    // get_custom_fields
    tools.set('get_custom_fields', {
      definition: {
        name: 'get_custom_fields',
        description:
          'Get custom field values set on a task. Returns all custom fields with their current values.',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: {
              type: 'string',
              description: 'The task ID to get custom field values from',
            },
            onlySet: {
              type: 'boolean',
              description:
                'If true, only return custom fields that have values set (default: false)',
            },
          },
          required: ['taskId'],
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      handler: (args, authToken) => this.getCustomFields(args, authToken),
    });

    // set_custom_field
    tools.set('set_custom_field', {
      definition: {
        name: 'set_custom_field',
        description:
          'Set a custom field value on a task. Get column IDs from get_custom_columns first. For drop lists, pass the option ID (not the display label). Time Spent values are hours to ADD to the current total (negative subtracts). Pass "" to clear text, link, drop-list, user and time spent fields; numbers and dates cannot be cleared. For Multiline Text columns, the value is sanitized HTML — call read_skill with skillName="comment-html-format" before composing it.',
        inputSchema: {
          type: 'object',
          properties: {
            taskId: {
              type: 'string',
              description: 'The task ID to set the custom field on',
            },
            customFieldId: {
              type: 'string',
              description:
                'The custom field/column ID (get IDs from get_custom_columns)',
            },
            value: {
              type: 'string',
              description:
                'The value to set. For numbers use numeric string, for time spent the hours to add (negative subtracts), for dates use ISO format (YYYY-MM-DD), for drop lists use the option ID, for user fields use comma-separated user IDs. For Multiline Text columns, use sanitized HTML — see the comment-html-format skill.',
            },
          },
          required: ['taskId', 'customFieldId', 'value'],
        },
        annotations: writeAnnotations({
          destructive: true,
          idempotent: false,
        }),
      },
      handler: (args, authToken) => this.setCustomField(args, authToken),
    });

    // get_workflows
    tools.set('get_workflows', {
      definition: {
        name: 'get_workflows',
        description:
          'Get all workflows defined in a project, including their statuses. Use this to find workflow status IDs for setting workflowStatusId on tasks.',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: {
              type: 'string',
              description: 'The project ID to get workflows from',
            },
          },
          required: ['projectId'],
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      handler: (args, authToken) => this.getWorkflows(args, authToken),
    });

    return tools;
  }

  private async getCustomColumns(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['projectId'], 'get_custom_columns');
    const projectId = args.projectId as string;
    const activeOnly = args.activeOnly as boolean | undefined;

    const query = activeOnly ? GET_ACTIVE_COLUMNS_QUERY : GET_COLUMNS_QUERY;

    const result = await this.graphqlClient.query<{
      columns?: Array<{
        id: string;
        projectID: string;
        name: string;
        readOnly: boolean;
        __typename: string;
        activated?: boolean;
        items?: Array<{ id: string; name: string }>;
      }>;
      activeColumns?: Array<{
        id: string;
        projectID: string;
        name: string;
        readOnly: boolean;
        __typename: string;
        activated?: boolean;
        items?: Array<{ id: string; name: string }>;
      }>;
    }>(query, { id: projectId }, authToken);

    const columns = result.columns || result.activeColumns || [];

    // Filter to only custom columns (exclude DefaultColumn)
    const customColumns = columns.filter(
      (column) => column.__typename !== 'DefaultColumn',
    );

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            projectId,
            activeOnly: activeOnly || false,
            count: customColumns.length,
            columns: customColumns,
          }),
        },
      ],
    };
  }

  private async createCustomColumn(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(
      args,
      ['projectId', 'name', 'columnType'],
      'create_custom_column',
    );
    const projectId = String(args.projectId).trim();
    const name = String(args.name).trim();
    const columnType = String(args.columnType);

    const mutation = CREATE_CUSTOM_COLUMN_MUTATIONS[columnType];
    if (!mutation) {
      throw new Error(
        `create_custom_column: unsupported columnType "${columnType}". Use one of: ${CUSTOM_COLUMN_TYPES.join(', ')} (Function columns cannot be created)`,
      );
    }
    if (!name) {
      throw new Error("create_custom_column: 'name' must not be empty");
    }

    const input: Record<string, unknown> = {
      name,
      readOnly: (args.readOnly as boolean | undefined) ?? false,
      activated: (args.activated as boolean | undefined) ?? true,
    };
    for (const [parameter, columnTypes] of Object.entries(
      TYPE_SPECIFIC_PARAMETERS,
    )) {
      const value = args[parameter];
      if (value === undefined) continue;
      if (!columnTypes.includes(columnType)) {
        if (isMeaningful(value)) {
          throw new Error(
            `create_custom_column: '${parameter}' only applies to columnType ${columnTypes.join(' or ')}, not ${columnType}`,
          );
        }
        continue;
      }
      if (parameter !== 'dropListItems') input[parameter] = value;
    }

    const dateFlagsSet = DATE_UPDATE_FLAGS.filter(
      (flag) => args[flag] === true,
    );
    if (dateFlagsSet.length > 0 && args.updateOnlyFirstTime === undefined) {
      throw new Error(
        `create_custom_column: 'updateOnlyFirstTime' is required when setting ${dateFlagsSet.join(', ')}`,
      );
    }

    const dropListItems = DROP_LIST_COLUMN_TYPES.includes(columnType)
      ? parseDropListItems(args.dropListItems, columnType)
      : undefined;

    if (!/^\d+$/.test(projectId)) {
      await this.throwProjectIdHint(projectId, authToken);
    }

    try {
      await this.assertColumnNameAvailable(projectId, name, authToken);
      if (dropListItems) {
        input.dropListItems = await this.resolveDropListItems(
          dropListItems,
          projectId,
          authToken,
        );
      }
    } catch (error) {
      throw explainColumnError(error, projectId, false);
    }

    let result: Record<string, Record<string, unknown>>;
    try {
      result = await this.graphqlClient.query<
        Record<string, Record<string, unknown>>
      >(mutation, { projectID: projectId, input }, authToken);
    } catch (error) {
      throw explainColumnError(error, projectId, true);
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: true,
            column: Object.values(result)[0],
          }),
        },
      ],
    };
  }

  private async updateCustomColumn(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    const toolName = 'update_custom_column';
    validateRequired(args, ['projectId', 'columnId'], toolName);
    const projectId = String(args.projectId).trim();
    if (!/^\d+$/.test(projectId)) {
      await this.throwProjectIdHint(projectId, authToken, toolName);
    }

    let column: CustomColumnDefinition;
    let customColumns: CustomColumnDefinition[];
    try {
      ({ column, customColumns } = await this.findCustomColumn(
        projectId,
        String(args.columnId),
        authToken,
      ));
    } catch (error) {
      throw explainColumnError(error, projectId, false, 'Changing');
    }
    const columnType = columnTypeFromTypename(column.__typename);

    const input: Record<string, unknown> = {};
    if (args.name !== undefined) {
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      if (!name) {
        throw new Error(`${toolName}: 'name' must be a non-empty string`);
      }
      // The API only rejects a rename whose whole column (name, unit and
      // options) matches another one, so check the name like create does.
      const takenBy = customColumns.find(
        (other) =>
          other.id !== column.id &&
          other.name.toLowerCase() === name.toLowerCase(),
      );
      if (takenBy) {
        throw new Error(
          `${toolName}: column "${takenBy.name}" already exists in project ${projectId} (column ID ${takenBy.id}, ${takenBy.__typename}). Column names are unique within a section (case-insensitive) — choose another name`,
        );
      }
      input.name = name;
    }
    for (const parameter of ['readOnly', 'activated']) {
      if (args[parameter] !== undefined) input[parameter] = args[parameter];
    }
    for (const [parameter, columnTypes] of Object.entries(
      UPDATE_TYPE_SPECIFIC_PARAMETERS,
    )) {
      const value = args[parameter];
      if (value === undefined) continue;
      if (!columnTypes.includes(columnType)) {
        if (isMeaningful(value)) {
          throw new Error(
            `${toolName}: '${parameter}' only applies to columnType ${columnTypes.join(' or ')}, not ${columnType} (column "${column.name}")`,
          );
        }
        continue;
      }
      if (!DROP_LIST_UPDATE_PARAMETERS.includes(parameter)) {
        input[parameter] = value;
      }
    }

    if (DROP_LIST_COLUMN_TYPES.includes(columnType)) {
      Object.assign(
        input,
        await this.resolveDropListChanges(args, column, projectId, authToken),
      );
    }
    const reusableOptions = findReusableOptions(column, input);

    if (Object.keys(input).length === 0) {
      throw new Error(
        `${toolName}: nothing to change. Pass at least one of name, readOnly, activated or a setting for the column type`,
      );
    }

    let result: {
      updateCustomColumn: Record<string, unknown> & { id: string };
    };
    try {
      result = await this.graphqlClient.query(
        UPDATE_CUSTOM_COLUMN_MUTATION,
        { projectID: projectId, columnID: column.id, input },
        authToken,
      );
    } catch (error) {
      throw explainColumnError(error, projectId, true, 'Changing');
    }

    const updatedColumn = result.updateCustomColumn;
    const columnIdChanged = updatedColumn.id !== column.id;
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: true,
            columnId: updatedColumn.id,
            previousColumnId: column.id,
            columnIdChanged,
            ...(columnIdChanged
              ? {
                  note: `The column now has ID ${updatedColumn.id} (was ${column.id}). Use the new ID from now on; values on items moved with it`,
                }
              : {}),
            ...(reusableOptions.length > 0
              ? {
                  warning: `Removed ${reusableOptions.map((option) => `"${option.name}" (ID ${option.id})`).join(', ')} had the highest option ID${reusableOptions.length > 1 ? 's' : ''}. Items that had ${reusableOptions.length > 1 ? 'them' : 'it'} keep that ID, so the next option added to this column will get it and show on those items — tell the user`,
                }
              : {}),
            column: updatedColumn,
          }),
        },
      ],
    };
  }

  private async findCustomColumn(
    projectId: string,
    columnId: string,
    authToken: string,
  ): Promise<{
    column: CustomColumnDefinition;
    customColumns: CustomColumnDefinition[];
  }> {
    const { columns } = await this.graphqlClient.query<{
      columns: Array<CustomColumnDefinition | null> | null;
    }>(GET_COLUMNS_QUERY, { id: projectId }, authToken);
    const customColumns = (columns ?? []).filter(
      (column): column is CustomColumnDefinition =>
        column !== null && column.__typename !== 'DefaultColumn',
    );
    const id = resolveNamedId(
      'update_custom_column',
      columnId,
      customColumns,
      'custom column',
      'get_custom_columns',
    );
    return {
      column: customColumns.find((column) => column.id === id)!,
      customColumns,
    };
  }

  private async resolveDropListChanges(
    args: Record<string, unknown>,
    column: CustomColumnDefinition,
    projectId: string,
    authToken: string,
  ): Promise<Record<string, unknown>> {
    const toolName = 'update_custom_column';
    const options = column.items ?? [];
    const resolveOption = (option: unknown): string =>
      resolveDropListOption(toolName, String(option), options, column.name);
    const asArray = (parameter: string): unknown[] => {
      const value = args[parameter];
      if (value === undefined) return [];
      if (!Array.isArray(value)) {
        throw new Error(`${toolName}: '${parameter}' must be an array`);
      }
      return value;
    };
    const changes: Record<string, unknown> = {};

    const added = asArray('addDropListItems');
    if (added.length > 0) {
      changes.addDropListItems = await this.resolveDropListItems(
        parseDropListItems(
          added,
          columnTypeFromTypename(column.__typename),
          toolName,
          'addDropListItems',
        ),
        projectId,
        authToken,
        toolName,
      );
    }

    const updates = asArray('updateDropListItems');
    if (updates.length > 0) {
      const needsAssignees = updates.some(
        (update) =>
          (update as DropListItemUpdateArgs | null)?.autoAssignToUsers ||
          (update as DropListItemUpdateArgs | null)?.autoAssignToUserGroups,
      );
      const { users, groups } = needsAssignees
        ? await this.getAssignableUsersAndGroups(projectId, authToken)
        : { users: [], groups: [] };

      changes.updateDropListItems = updates.map((rawUpdate, index) => {
        const update = rawUpdate as DropListItemUpdateArgs | null;
        if (typeof update !== 'object' || update === null || !update.option) {
          throw new Error(
            `${toolName}: updateDropListItems[${index}] needs 'option' (the option ID or current name) and the fields to change`,
          );
        }
        const dropListItem: Record<string, unknown> = {
          id: resolveOption(update.option),
        };
        if (update.name !== undefined) {
          const name = String(update.name).trim();
          if (!name) {
            throw new Error(
              `${toolName}: updateDropListItems[${index}].name must not be empty`,
            );
          }
          dropListItem.name = name;
        }
        if (update.icon !== undefined) dropListItem.icon = update.icon;
        if (update.autoAssignToUsers !== undefined) {
          dropListItem.autoAssignToUsers = update.autoAssignToUsers.map(
            (user) =>
              resolveNamedId(
                toolName,
                user,
                users,
                'user',
                'list_project_users',
              ),
          );
        }
        if (update.autoAssignToUserGroups !== undefined) {
          dropListItem.autoAssignToUserGroups =
            update.autoAssignToUserGroups.map((group) =>
              resolveNamedId(toolName, group, groups, 'user group'),
            );
        }
        return dropListItem;
      });
    }

    const removed = asArray('removeDropListItems');
    if (removed.length > 0) {
      changes.removeDropListItemIDs = resolveDropListOptions(
        toolName,
        removed,
        options,
        column.name,
      );
    }

    // An empty order is skipped like the other empty lists: the API rejects an
    // order that does not list every remaining option.
    const order = asArray('dropListItemOrder');
    if (order.length > 0) {
      // Options can be named by the new names given in updateDropListItems.
      const renamedOptions = options.map((option) => {
        const update = (
          changes.updateDropListItems as
            | Array<{ id: string; name?: string }>
            | undefined
        )?.find((dropListItem) => dropListItem.id === option.id);
        return update?.name ? { id: option.id, name: update.name } : option;
      });
      changes.dropListItemOrder = resolveDropListOptions(
        toolName,
        order,
        options,
        column.name,
        renamedOptions,
      );
    }

    return changes;
  }

  private async assertColumnNameAvailable(
    projectId: string,
    name: string,
    authToken: string,
  ): Promise<void> {
    const { columns } = await this.graphqlClient.query<{
      columns: Array<{
        id: string;
        name: string;
        __typename: string;
      } | null> | null;
    }>(GET_COLUMN_NAMES_QUERY, { id: projectId }, authToken);
    const existingColumn = (columns ?? []).find(
      (column) =>
        column !== null &&
        column.__typename !== 'DefaultColumn' &&
        column.name.toLowerCase() === name.toLowerCase(),
    );
    if (existingColumn) {
      throw new Error(
        `Column "${existingColumn.name}" already exists in project ${projectId} (column ID ${existingColumn.id}, ${existingColumn.__typename})`,
      );
    }
  }

  private async throwProjectIdHint(
    projectId: string,
    authToken: string,
    toolName = 'create_custom_column',
  ): Promise<never> {
    const { userProjects } = await this.graphqlClient.query<{
      userProjects: ProjectSections[];
    }>(LIST_PROJECTS_QUERY, {}, authToken);
    const project = findProjectByName(userProjects, projectId);
    if (project) {
      throw new Error(
        `${toolName}: 'projectId' must be an ID, not a name. Project "${project.name}" has planning ID ${project.id}, backlogID ${project.backlog.id} and qaID ${project.qa.id} — call again with the section's ID`,
      );
    }
    throw new Error(
      `${toolName}: 'projectId' "${projectId}" is not a project ID. Call list_projects to get the planning project ID, backlogID or qaID`,
    );
  }

  private async resolveDropListItems(
    items: DropListItemArgs[],
    projectId: string,
    authToken: string,
    toolName = 'create_custom_column',
  ): Promise<Array<Record<string, unknown>>> {
    const needsAssignees = items.some(
      (item) =>
        item.autoAssignToUsers?.length || item.autoAssignToUserGroups?.length,
    );
    const { users, groups } = needsAssignees
      ? await this.getAssignableUsersAndGroups(projectId, authToken)
      : { users: [], groups: [] };

    return items.map((item) => {
      const dropListItem: Record<string, unknown> = {
        name: item.name,
        icon: item.icon ?? 'default',
      };
      if (item.autoAssignToUsers?.length) {
        dropListItem.autoAssignToUsers = item.autoAssignToUsers.map((user) =>
          resolveNamedId(toolName, user, users, 'user', 'list_project_users'),
        );
      }
      if (item.autoAssignToUserGroups?.length) {
        dropListItem.autoAssignToUserGroups = item.autoAssignToUserGroups.map(
          (group) => resolveNamedId(toolName, group, groups, 'user group'),
        );
      }
      return dropListItem;
    });
  }

  private async getAssignableUsersAndGroups(
    projectId: string,
    authToken: string,
  ): Promise<{ users: NamedId[]; groups: NamedId[] }> {
    const { projectAvailableUsersAndGroups } = await this.graphqlClient.query<{
      projectAvailableUsersAndGroups: Array<
        (NamedId & { __typename: string }) | null
      >;
    }>(GET_ASSIGNABLE_USERS_AND_GROUPS_QUERY, { id: projectId }, authToken);
    const candidates = projectAvailableUsersAndGroups.filter(
      (candidate): candidate is NamedId & { __typename: string } =>
        candidate !== null,
    );
    return {
      users: candidates.filter(
        (candidate) => candidate.__typename !== 'UserGroup',
      ),
      groups: candidates.filter(
        (candidate) => candidate.__typename === 'UserGroup',
      ),
    };
  }

  private async getCustomFields(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['taskId'], 'get_custom_fields');
    const taskId = args.taskId as string;
    const onlySet = args.onlySet as boolean | undefined;

    const query = onlySet
      ? GET_CUSTOM_FIELDS_SET_QUERY
      : GET_CUSTOM_FIELDS_QUERY;

    const result = await this.graphqlClient.query<{
      customFields?: Array<Record<string, unknown>>;
      customFieldsSet?: Array<Record<string, unknown>>;
    }>(query, { id: taskId }, authToken);

    const fields = result.customFields || result.customFieldsSet || [];

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            taskId,
            onlySet: onlySet || false,
            count: fields.length,
            fields,
          }),
        },
      ],
    };
  }

  private async setCustomField(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['taskId', 'customFieldId'], 'set_custom_field');
    if (args.value === undefined || args.value === null) {
      throw new Error(
        'set_custom_field: \'value\' is required (pass "" to clear the field)',
      );
    }
    const taskId = args.taskId as string;
    const customFieldId = args.customFieldId as string;
    const value = args.value as string;
    const clearing = value.trim() === '';

    // First, get the column type to determine which mutation to use
    // We need to get the task's project first, then query the column
    const taskResult = await this.graphqlClient.query<{
      item: { id: string; projectID: string };
    }>(GET_ITEM_PROJECT_QUERY, { id: taskId }, authToken);

    const projectId = taskResult.item.projectID;

    // Get the column definition to determine its type
    const columnsResult = await this.graphqlClient.query<{
      columns: Array<{ id: string; __typename: string }>;
    }>(GET_COLUMN_TYPES_QUERY, { id: projectId }, authToken);

    const column = columnsResult.columns.find(
      (columnResult) => columnResult.id === customFieldId,
    );
    if (!column) {
      throw new Error(
        `Custom field with ID ${customFieldId} not found in project ${projectId}`,
      );
    }

    // Determine the mutation based on column type
    const mutation = SET_CUSTOM_FIELD_MUTATIONS[column.__typename];
    if (!mutation) {
      throw new Error(`Unsupported custom field type: ${column.__typename}`);
    }

    if (clearing && UNCLEARABLE_COLUMN_TYPES.includes(column.__typename)) {
      throw new Error(
        `set_custom_field: ${column.__typename.replace('CustomColumn', '')} fields cannot be cleared through the API; set a value instead`,
      );
    }

    // Build variables with type-appropriate value coercion
    let variables: Record<string, unknown>;

    switch (column.__typename) {
      case 'TimeSpentCustomColumn':
        if (clearing) {
          variables = {
            taskID: taskId,
            customFieldID: customFieldId,
            value: -(await this.getTimeSpent(taskId, customFieldId, authToken)),
          };
          break;
        }
      // falls through
      case 'NumberCustomColumn':
      case 'DecimalNumberCustomColumn': {
        const number =
          column.__typename === 'NumberCustomColumn'
            ? parseInt(value, 10)
            : parseFloat(value);
        if (Number.isNaN(number)) {
          throw new Error(
            `set_custom_field: "${value}" is not a number, which ${column.__typename.replace('CustomColumn', '')} fields need`,
          );
        }
        variables = {
          taskID: taskId,
          customFieldID: customFieldId,
          value: number,
        };
        break;
      }

      case 'MultipleSelectionDropListCustomColumn': {
        const ids = value
          .split(',')
          .map((id) => id.trim())
          .filter((id) => id.length > 0);
        variables = {
          taskID: taskId,
          customFieldID: customFieldId,
          value: ids,
        };
        break;
      }

      case 'UserCustomColumn': {
        const userIds = value
          .split(',')
          .map((id) => id.trim())
          .filter((id) => id.length > 0);
        variables = {
          taskID: taskId,
          customFieldID: customFieldId,
          usersAndGroups: { users: userIds, groups: [] },
        };
        break;
      }

      default:
        // String-like types: Text, MultilineText, Hyperlink, Date, DateTime,
        // SingleSelectionDropList — all pass value as-is
        variables = {
          taskID: taskId,
          customFieldID: customFieldId,
          value: clearing ? '' : value,
        };
        break;
    }

    await this.graphqlClient.query(mutation, variables, authToken);

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: true,
            taskId,
            customFieldId,
            columnType: column.__typename,
            value,
            ...(clearing ? { cleared: true } : {}),
          }),
        },
      ],
    };
  }

  private async getTimeSpent(
    taskId: string,
    customFieldId: string,
    authToken: string,
  ): Promise<number> {
    const { customFields } = await this.graphqlClient.query<{
      customFields: Array<{ id: string; timeSpentValue?: number } | null>;
    }>(GET_CUSTOM_FIELDS_QUERY, { id: taskId }, authToken);
    const field = customFields.find(
      (candidate) => candidate?.id === customFieldId,
    );
    return field?.timeSpentValue ?? 0;
  }

  private async getWorkflows(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['projectId'], 'get_workflows');
    const projectId = args.projectId as string;

    const result = await this.graphqlClient.query<{
      workflows: Array<{
        id: string;
        projectID: string;
        name: string;
        icon?: string;
        canSetWorkflowOnItems: boolean;
        hideItemStatus?: boolean;
        showInQA?: boolean;
        showInPlanning?: boolean;
        statuses?: Array<{
          id: string;
          workflowID: string;
          name: string;
          icon?: string;
          connectedStatuses?: Array<{
            connectedTo: { id: string; name: string };
          }>;
        }>;
        __typename: string;
      }>;
    }>(GET_WORKFLOWS_QUERY, { id: projectId }, authToken);

    // Format workflows for readability
    const workflows = result.workflows.map((workflow) => ({
      id: workflow.id,
      name: workflow.name,
      type: workflow.__typename,
      canSetWorkflowOnItems: workflow.canSetWorkflowOnItems,
      showInQA: workflow.showInQA,
      showInPlanning: workflow.showInPlanning,
      statuses: workflow.statuses?.map((status) => ({
        id: status.id,
        name: status.name,
        icon: status.icon,
        canTransitionTo: status.connectedStatuses?.map((connectedStatus) => ({
          id: connectedStatus.connectedTo.id,
          name: connectedStatus.connectedTo.name,
        })),
      })),
    }));

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            projectId,
            count: workflows.length,
            workflows,
          }),
        },
      ],
    };
  }
}
