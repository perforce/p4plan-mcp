// Copyright (c) 2026, Perforce Software, Inc. All rights reserved.
// Licensed under the MIT License. See LICENSE.txt in the project root.

import { GroupsTools } from './groups.tools';
import { McpToolResult } from './tools.service';
import {
  parseToolResult,
  getQueryCall,
  MockGraphQLClient,
} from '../test-utils';
import { GraphQLClientService } from '../graphql-client/graphql-client.service';

describe('GroupsTools', () => {
  let tools: GroupsTools;
  let mockGraphqlClient: MockGraphQLClient;

  beforeEach(() => {
    mockGraphqlClient = {
      query: jest.fn(),
      login: jest.fn(),
      getCurrentUser: jest.fn(),
      downloadAttachment: jest.fn(),
    };

    tools = new GroupsTools(
      mockGraphqlClient as unknown as GraphQLClientService,
    );
  });

  function callTool(
    name: string,
    args: Record<string, unknown>,
    authToken = 'test-token',
  ): Promise<McpToolResult> | McpToolResult {
    const toolMap = tools.getTools();
    const tool = toolMap.get(name);
    if (!tool) throw new Error(`Tool ${name} not found`);
    return tool.handler(args, authToken);
  }

  describe('tool registration', () => {
    it('should register the list_project_groups tool', () => {
      const names = Array.from(tools.getTools().keys());
      expect(names).toContain('list_project_groups');
      expect(names).toHaveLength(1);
    });

    it('should be read-only, so read-only mode keeps it', () => {
      const listProjectGroups = tools.getTools().get('list_project_groups')!;
      expect(listProjectGroups.definition.annotations.readOnlyHint).toBe(true);
    });

    it('should require projectId', () => {
      const listProjectGroups = tools.getTools().get('list_project_groups')!;
      expect(listProjectGroups.definition.inputSchema.required).toEqual([
        'projectId',
      ]);
    });
  });

  describe('list_project_groups', () => {
    // projectAvailableUsersAndGroups returns a UserOrGroup union — users and
    // groups mixed; the tool filters to __typename === 'UserGroup'.
    const mockEntries = [
      {
        __typename: 'NormalUser',
        id: 'u-9',
        name: 'Dave',
      },
      {
        __typename: 'UserGroup',
        id: 'g-1',
        name: 'Audio',
        sortName: 'Audio',
        project: null,
        users: [
          { id: 'u-1', name: 'Alice' },
          { id: 'u-2', name: 'Bob' },
        ],
      },
      {
        __typename: 'UserGroup',
        id: 'g-2',
        name: 'Project Team',
        sortName: 'Project Team',
        project: { id: 'p-1', name: 'Project Alpha' },
        users: [{ id: 'u-3', name: 'Carol' }],
      },
    ];

    it('should return groups with scope, member count and members', async () => {
      mockGraphqlClient.query.mockResolvedValue({
        projectAvailableUsersAndGroups: mockEntries,
      });

      const result = await callTool('list_project_groups', {
        projectId: 'p-1',
      });
      const data = parseToolResult<
        {
          id: string;
          name: string;
          scope: string;
          memberCount: number;
          members: { id: string; name: string }[];
        }[]
      >(result);

      expect(data).toHaveLength(2);
      expect(data[0].id).toBe('g-1');
      expect(data[0].scope).toBe('global');
      expect(data[0].memberCount).toBe(2);
      expect(data[0].members).toHaveLength(2);
      expect(data[1].scope).toBe('project');
      expect(data[1].memberCount).toBe(1);

      const [, variables, token] = getQueryCall(mockGraphqlClient.query, 0);
      expect(variables).toEqual({ id: 'p-1' });
      expect(token).toBe('test-token');
    });

    it('should skip null entries and null members', async () => {
      mockGraphqlClient.query.mockResolvedValue({
        projectAvailableUsersAndGroups: [
          null,
          {
            __typename: 'UserGroup',
            id: 'g-4',
            name: 'Partly hidden',
            sortName: 'Partly hidden',
            project: null,
            users: [{ id: 'u-1', name: 'Alice' }, null],
          },
        ],
      });

      const result = await callTool('list_project_groups', {
        projectId: 'p-1',
      });
      const data =
        parseToolResult<
          { id: string; memberCount: number; members: unknown[] }[]
        >(result);

      expect(data).toHaveLength(1);
      expect(data[0].memberCount).toBe(1);
      expect(data[0].members).toEqual([{ id: 'u-1', name: 'Alice' }]);
    });

    it('should handle a group with no members', async () => {
      mockGraphqlClient.query.mockResolvedValue({
        projectAvailableUsersAndGroups: [
          {
            __typename: 'UserGroup',
            id: 'g-3',
            name: 'Empty',
            sortName: 'Empty',
            project: null,
            users: [],
          },
        ],
      });

      const result = await callTool('list_project_groups', {
        projectId: 'p-1',
      });
      const data = parseToolResult<{ memberCount: number }[]>(result);

      expect(data[0].memberCount).toBe(0);
    });

    it('should return an empty list for a project with no groups', async () => {
      mockGraphqlClient.query.mockResolvedValue({
        // Only individual users available — no UserGroup entries.
        projectAvailableUsersAndGroups: [
          { __typename: 'NormalUser', id: 'u-9', name: 'Dave' },
        ],
      });

      const result = await callTool('list_project_groups', {
        projectId: 'p-2',
      });
      const data = parseToolResult<unknown[]>(result);

      expect(data).toHaveLength(0);
    });

    it('should throw when projectId is missing', async () => {
      await expect(callTool('list_project_groups', {})).rejects.toThrow(
        'projectId',
      );
    });
  });
});
