// Copyright (c) 2026, Perforce Software, Inc. All rights reserved.
// Licensed under the MIT License. See LICENSE.txt in the project root.

/**
 * GraphQL Queries and Mutations for Task CRUD Operations
 */

export const GET_PROJECT_SECTIONS_QUERY = /* GraphQL */ `
  query GetProjectSections($id: ID!) {
    project(id: $id) {
      id
      name
      backlog {
        id
      }
      qa {
        id
      }
    }
  }
`;

export const GET_TASK_TYPE_QUERY = /* GraphQL */ `
  query GetTaskType($id: ID!) {
    item(id: $id) {
      __typename
    }
  }
`;

export const GET_TASKS_QUERY = /* GraphQL */ `
  query GetTasks($ids: [ID!]!) {
    itemsByIDs(ids: $ids) {
      id
      localID
      name
      projectID
      createdOn
      lastUpdatedOn
      links {
        relation
        notes
        ... on InternalLink {
          fromItem {
            id
            name
          }
          toItem {
            id
            name
          }
        }
        ... on ExternalLink {
          fromItem {
            id
            name
          }
          url
        }
      }
      ... on Task {
        committedToProjectID
        status
        confidence
        risk
        workflow {
          id
          name
        }
        workflowStatus {
          id
          name
        }
        assignedTo {
          user {
            id
            name
          }
          viaGroup
        }
        assignedGroups {
          id
          name
          users {
            id
            name
          }
        }
        releases {
          id
          name
          date
        }
      }
      ... on BacklogTask {
        backlogPriority
        sprintPriority
        estimatedDays
        points
        workRemaining
        isUserStory
        userStory
        createdFromWorkflow
        canBeBrokenDown
        canHaveWorkflowType
        linkedToPipelineTask {
          id
          name
        }
      }
      ... on Bug {
        severity
        bugPriority
        sprintPriority
        detailedDescription
        stepsToReproduce
        workRemaining
      }
      ... on ScheduledTask {
        duration
        estimatedDays
        percentCompleted
        isUserStory
        userStory
        createdFromWorkflow
        canBeBrokenDown
        canHaveWorkflowType
        linkedToPipelineTask {
          id
          name
        }
      }
      ... on Sprint {
        start
        finish
        duration
        allocations {
          user {
            id
            name
          }
          percentageAllocation
        }
        releases {
          id
          name
          date
        }
      }
      ... on Release {
        date
      }
    }
  }
`;

/**
 * GET_TASKS_QUERY without the release tags of tasks and sprints, for when
 * reading one item's tags fails the whole query.
 */
export const GET_TASKS_WITHOUT_RELEASES_QUERY = GET_TASKS_QUERY.replace(
  /\n\s*releases \{\s*id\s*name\s*date\s*\}/g,
  '',
);

export const CREATE_BACKLOG_TASKS_MUTATION = /* GraphQL */ `
  mutation CreateBacklogTasks(
    $projectID: ID!
    $createBacklogTasksInput: [CreateBacklogTaskInput]!
    $previousItemID: ID
  ) {
    createBacklogTasks(
      projectID: $projectID
      createBacklogTasksInput: $createBacklogTasksInput
      previousItemID: $previousItemID
    ) {
      id
      projectID
      localID
      name
      status
      backlogPriority
    }
  }
`;

export const CREATE_SPRINT_TASKS_MUTATION = /* GraphQL */ `
  mutation CreateSprintTasks(
    $sprintID: ID!
    $createSprintTasksInput: [CreateSprintTaskInput]!
    $previousItemID: ID
  ) {
    createSprintTasks(
      sprintID: $sprintID
      createSprintTasksInput: $createSprintTasksInput
      previousItemID: $previousItemID
    ) {
      id
      projectID
      localID
      name
      status
      backlogPriority
    }
  }
`;

export const SEARCH_TASKS_QUERY = /* GraphQL */ `
  query SearchTasks($id: ID!, $findQuery: String!, $limit: Int) {
    items(id: $id, findQuery: $findQuery, limit: $limit) {
      __typename
      id
      localID
      name
      subprojectPath
      projectID
      ... on Task {
        committedToProjectID
      }
      ... on BacklogTask {
        status
      }
      ... on ScheduledTask {
        status
      }
      ... on Bug {
        status
      }
    }
  }
`;

// Note: Update mutations are built dynamically by buildUpdateMutation helper
// based on task type (BacklogTask, Bug, ScheduledTask)

/**
 * Assignees of a task: users (viaGroup marks the ones only there through an
 * assigned group) and the assigned groups with their members. Servers before
 * group assignment reject the group fields.
 */
export const ASSIGNMENT_RETURN_FIELDS = `assignedTo {
          user {
            id
            name
          }
          viaGroup
        }
        assignedGroups {
          id
          name
          users {
            id
            name
          }
        }`;

export const UPDATE_ITEM_RETURN_FIELDS: Record<string, string> = {
  Bug: `id
        projectID
        localID
        name
        status
        bugPriority
        sprintPriority
        severity
        workRemaining
        detailedDescription
        stepsToReproduce
        ${ASSIGNMENT_RETURN_FIELDS}
        workflowStatus {
          id
          name
        }`,
  ScheduledTask: `id
        projectID
        localID
        name
        status
        backlogPriority
        points
        estimatedDays
        percentCompleted
        isUserStory
        userStory
        ${ASSIGNMENT_RETURN_FIELDS}
        workflowStatus {
          id
          name
        }`,
  BacklogTask: `id
        projectID
        localID
        name
        status
        backlogPriority
        sprintPriority
        points
        estimatedDays
        workRemaining
        isUserStory
        userStory
        ${ASSIGNMENT_RETURN_FIELDS}
        workflowStatus {
          id
          name
        }`,
};

export const UPDATE_STATUS_RETURN_FIELDS = `id
        projectID
        localID
        name
        status`;
