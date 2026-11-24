---
name: p4-plan-task-management
description: Manage tasks, status updates, assignments, comments, and attachments in P4 Plan. Use when user mentions tasks, status, updates, assignments, my work, todo list, assign, comments, attachments, or collaboration.
---

# Task Management in P4 Plan

The **To Do List** (get_my_tasks) shows all tasks, items, and bugs assigned to the current user across projects.

## Key Concepts

- **Status values**: notDone, inProgress, completed, blocked
- **Percent complete**: 0-100. Setting to 100 auto-completes. Used mainly for scheduled tasks.
- **Work remaining**: Hours left on a backlog task. Setting to 0 auto-completes.
- **Workflow status**: Some tasks have custom workflow statuses beyond the basic four. Check task.workflow and task.workflowStatus.
- **Task types**: BacklogTask (backlog), ScheduledTask (planning/Gantt), Bug (QA). All share the same status, assignment, and comment tools.
- **Multi-assignment**: Multiple users can be assigned to one task. update_item assignedTo replaces existing assignees — include existing ones to add. Each entry supports optional percentageAllocation (default: 100).
- **Group assignment**: A whole user group can be assigned to a task alongside individuals — see [Individuals vs. groups](#individuals-vs-groups) below.
- **Sprint constraint**: When assigning a task in a sprint, the assignee must already be a sprint member.
- **Links**: Items can link to other items (blocks, duplicates, related) or to external URLs. Use get_tasks to see existing links.
- **Comments are HTML**: `post_comment` and `update_comment` accept sanitized HTML — see the [comment-html-format](../comment-html-format/SKILL.md) skill for the allowed tag/CSS subset, and the [mentions](../mentions/SKILL.md) skill for `@user` references.

## Tool Mapping

| User Intent                   | Tool                | Key Parameters                                               |
|-------------------------------|---------------------|--------------------------------------------------------------|
| See my assigned work          | get_my_tasks        | showCompleted, showOnlyNextFourWeeks, showPipelineTasksThatCannotStart |
| Get full task details & links | get_tasks           | taskIds                                                      |
| Start working on task         | start_task          | taskId                                                       |
| Complete a task               | complete_task       | taskId                                                       |
| Mark task blocked             | update_item         | itemId, status: "blocked"                                    |
| Update progress %             | update_item         | itemId, percentCompleted                                     |
| Update work remaining         | update_item         | itemId, workRemaining                                        |
| Update multiple fields        | update_item         | itemId, name, status, points, priority, etc.                 |
| Assign to user(s)             | update_item         | itemId, assignedTo: [{ userID, percentageAllocation? }]      |
| Assign to group(s)            | update_item         | itemId, assignedGroups: [group name or ID, ...]              |
| Get current user info         | get_current_user    | (none)                                                       |
| List project team members     | list_project_users  | projectId                                                    |
| List project user groups      | list_project_groups | projectId                                                    |
| Post comment                  | post_comment        | taskId, text                                                 |
| Edit a comment                | update_comment      | taskId, commentId, text                                      |
| Delete a comment              | delete_comment      | taskId, commentId                                            |
| Read discussion               | get_comments        | taskId                                                       |
| List attached files           | get_attachments     | taskId                                                       |
| Download/view a file          | download_attachment | taskId, path (from get_attachments)                          |
| Attach a file or text         | upload_attachment   | taskId, filePath (absolute) or content + fileName            |
| Remove an attachment          | delete_attachment   | taskId, path                                                 |
| Set cover image               | set_cover_image     | taskId, imagePath (null to remove)                           |
| Link item to item             | link_items          | fromItemId, toItemId, relation (blocks/duplicates/relatedTo) |
| Link item to URL              | link_items          | fromItemId, url, relation, notes?                            |
| Remove a link                 | unlink_items        | fromItemId, toItemId or url                                  |
| Search for tasks              | search_tasks        | findQuery, projectId                                         |

### File type support for `download_attachment`

| Type        | Returned as        | Examples                                                 |
|-------------|--------------------|----------------------------------------------------------|
| Text & code | Raw text inline    | .txt, .md, .csv, .json, .xml, .js, .ts, .py, .yaml, .svg |
| Images      | MCP image (vision) | .png, .jpg, .gif, .webp                                  |
| Binary docs | Not readable       | .pdf, .docx, .xlsx, .pptx, .zip                          |

### Uploading with `upload_attachment`

- Pass `filePath` for a file on disk (screenshot, log, PDF). It must be inside a folder the server may read: the client's workspace folders or `P4PLAN_UPLOAD_DIRS`. If the tool says the file is outside those folders, tell the user rather than copying the file somewhere yourself.
- Pass `content` + `fileName` for text you write yourself, such as a log excerpt or repro steps.
- The tool returns the new attachment `path`. If the name was taken, the server stores the file as `name (1).ext`; after a timeout, call `get_attachments` before retrying so you don't upload it twice.
- To show an image inside a comment or multiline field, upload it to the same item first, then put the returned `imageHtml` in the HTML (see the comment-html-format skill).
- Uploads run one at a time, at most 20 per minute. If the tool says the limit is reached, wait the time it gives; don't retry in a loop.

## Individuals vs. groups

A task can be assigned to individual **users**, to whole user **groups**, or to any mix of both. They are two distinct fields, not one combined list:

- **`assignedTo`** — individually-assigned users. Each entry takes an optional `percentageAllocation` (default 100).
- **`assignedGroups`** — assigned user groups, by group name or ID. See them with `list_project_groups`. Groups do **not** take a per-group percentage.

**When to use which:** assign a **group** to plan for a team before individual ownership is decided (e.g. "the Audio team"); assign an **individual** when a specific person owns the work. Mix them freely — e.g. one named owner plus a supporting team.

**How groups behave (important for reading results):** the server _materializes_ a group's current members onto the task and keeps that in sync automatically as membership changes — you never add or remove those members yourself. To keep the picture unambiguous:

- `get_tasks` lists in `assignedTo` only the people assigned **individually**. Someone who is on the task only through a group is listed under `assignedGroups[].users`, not in `assignedTo`. Someone assigned individually who is also in an assigned group is in both, and stays assigned if the group is removed.
- Don't try to "remove a group member" via `assignedTo` — they aren't there, and the server would re-materialize them anyway. Change the group's membership instead (that's a group-admin operation, not a task operation).

**Setting assignments:**

- `update_item` with `assignedGroups: [name or id, ...]` replaces all currently assigned groups — include the existing groups to keep them, pass `[]` to clear. Combine with `assignedTo` in the same call to set both.
- `create_item` also accepts `assignedTo` and/or `assignedGroups`; they are applied immediately after the item is created. If that step fails, the item still exists: the result has the item and an `assignmentError` — fix the assignment with `update_item` on that item, don't create it again.
- Group assignment needs a P4 Plan server that supports it; older servers reject `assignedGroups`.

**Note:** user groups cannot be `@mentioned` in comments — P4 Plan has no group-mention concept. Mention the individual members instead (see the [mentions](../mentions/SKILL.md) skill).

## Committed Items

Items with a `committedToProjectID` are already committed to a sprint. Before modifying, moving, or breaking down committed items, always confirm with the user first. When creating sub-tasks under a committed parent (`parentItemId`), call `get_tasks` on the parent first — if it has `committedToProjectID`, ask the user whether the sub-items should be created in the sprint or in the backlog.

## Related Skills

- [Bug Tracking](../bug-tracking/SKILL.md) -- bug-specific fields and workflows
- [Planning](../planning/SKILL.md) -- sprints and releases
- [Workflows](../workflows/SKILL.md) -- custom workflow statuses
- [Comment HTML Format](../comment-html-format/SKILL.md) -- HTML format for comments and multiline fields
- [Mentions](../mentions/SKILL.md) -- @user references inside comments
