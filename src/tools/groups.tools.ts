// Copyright (c) 2026, Perforce Software, Inc. All rights reserved.
// Licensed under the MIT License. See LICENSE.txt in the project root.

import { Injectable } from '@nestjs/common';
import { GraphQLClientService } from '../graphql-client/graphql-client.service';
import { McpToolResult } from './tools.service';
import {
  READ_ONLY_ANNOTATIONS,
  ToolRegistration,
  validateRequired,
} from './task-helpers';
import { LIST_PROJECT_GROUPS_QUERY } from '../graphql';

/**
 * User Group Tools
 *
 * Treats user groups as a first-class entity parallel to individual users.
 * A user group can be assigned to a task alongside individual users (see the
 * assignedGroups argument on create_item / update_item and the assignedGroups
 * field returned by get_tasks); the server dynamically materializes the group's
 * current members into the task's assignee list.
 */
@Injectable()
export class GroupsTools {
  constructor(private readonly graphqlClient: GraphQLClientService) {}

  public getTools(): Map<string, ToolRegistration> {
    const tools = new Map<string, ToolRegistration>();

    // list_project_groups
    tools.set('list_project_groups', {
      definition: {
        name: 'list_project_groups',
        description:
          'List the user groups available in a project (parallel to list_project_users). Returns each group id, name, scope (project-specific or global), memberCount, and the member user IDs/names. Use a group name or id in the assignedGroups argument of create_item/update_item to assign the whole group to a task — the server materializes the current members into the assignee list and keeps them in sync as membership changes. Note: user groups cannot be @mentioned in comments (P4 Plan has no group-mention concept); mention individual members instead.',
        inputSchema: {
          type: 'object',
          properties: {
            projectId: {
              type: 'string',
              description: 'The unique ID of the project',
            },
          },
          required: ['projectId'],
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      handler: (args, authToken) => this.listProjectGroups(args, authToken),
    });

    return tools;
  }

  private async listProjectGroups(
    args: Record<string, unknown>,
    authToken: string,
  ): Promise<McpToolResult> {
    validateRequired(args, ['projectId'], 'list_project_groups');
    const projectId = args.projectId as string;

    type GroupEntry = {
      __typename: 'UserGroup';
      id: string;
      name: string;
      sortName: string;
      project?: { id: string; name: string } | null;
      users?: Array<{ id: string; name: string } | null> | null;
    };
    const result = await this.graphqlClient.query<{
      // Entries and group members can be null
      projectAvailableUsersAndGroups: Array<
        GroupEntry | { __typename: string } | null
      >;
    }>(LIST_PROJECT_GROUPS_QUERY, { id: projectId }, authToken);

    const groups = result.projectAvailableUsersAndGroups
      .filter((entry): entry is GroupEntry => entry?.__typename === 'UserGroup')
      .map((group) => {
        const members = (group.users ?? []).filter(
          (member): member is { id: string; name: string } => member !== null,
        );
        return {
          id: group.id,
          name: group.name,
          sortName: group.sortName,
          // A group with a non-null project is project-specific; otherwise it is a global group.
          scope: group.project ? 'project' : 'global',
          memberCount: members.length,
          members,
        };
      });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(groups),
        },
      ],
    };
  }
}
