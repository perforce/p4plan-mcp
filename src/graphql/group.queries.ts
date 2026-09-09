// Copyright (c) 2026, Perforce Software, Inc. All rights reserved.
// Licensed under the MIT License. See LICENSE.txt in the project root.

/**
 * GraphQL Queries for User Groups
 */

// Uses projectAvailableUsersAndGroups (the same source the allocation picker
// uses) rather than project.userGroups: the latter only returns groups
// explicitly *added* to a project and misses project-specific groups, whereas
// this returns every group assignable in the project (project-specific and
// available global groups). We filter the UserOrGroup union to groups.
export const LIST_PROJECT_GROUPS_QUERY = /* GraphQL */ `
  query ListProjectGroups($id: ID!) {
    projectAvailableUsersAndGroups(projectID: $id) {
      __typename
      ... on UserGroup {
        id
        name
        sortName
        project {
          id
          name
        }
        users {
          id
          name
        }
      }
    }
  }
`;
