// Copyright (c) 2026, Perforce Software, Inc. All rights reserved.
// Licensed under the MIT License. See LICENSE.txt in the project root.

/**
 * GraphQL Queries for User Groups
 */

export const LIST_PROJECT_GROUPS_QUERY = /* GraphQL */ `
  query ListProjectGroups($id: ID!) {
    project(id: $id) {
      id
      name
      userGroups {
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
