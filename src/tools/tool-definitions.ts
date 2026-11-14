import { applyCommitTrailer } from "./commit-trailer";
import { defineTool, type ToolAssets } from "./define-tool";
import ApplyPatchDescription from "./descriptions/ApplyPatch.md";
import AskUserQuestionDescription from "./descriptions/AskUserQuestion.md";
import BashDescription from "./descriptions/Bash.md";
import CodeModeDescription from "./descriptions/CodeMode.md";
import DreamAuthorizationDescription from "./descriptions/DreamAuthorization.md";
import DreamDoneDescription from "./descriptions/DreamDone.md";
import DreamNoteDescription from "./descriptions/DreamNote.md";
import DreamReviewMarkDescription from "./descriptions/DreamReviewMark.md";
import DreamStatusDescription from "./descriptions/DreamStatus.md";
import EditDescription from "./descriptions/Edit.md";
import EnterWorktreeDescription from "./descriptions/EnterWorktree.md";
import ExecCommandDescription from "./descriptions/ExecCommand.md";
import ExitWorktreeDescription from "./descriptions/ExitWorktree.md";
import GlobDescription from "./descriptions/Glob.md";
import GrepDescription from "./descriptions/Grep.md";
import LSDescription from "./descriptions/LS.md";
import MemoryCommitDescription from "./descriptions/MemoryCommit.md";
import MonitorDescription from "./descriptions/Monitor.md";
import ReadDescription from "./descriptions/Read.md";
import ReadArtifactFileDescription from "./descriptions/ReadArtifactFile.md";
import ReadLSPDescription from "./descriptions/ReadLSP.md";
import RecallSearchDescription from "./descriptions/RecallSearch.md";
import SendAgentMessageDescription from "./descriptions/SendAgentMessage.md";
import SessionReadDescription from "./descriptions/SessionRead.md";
import SetWorkingDirectoryDescription from "./descriptions/SetWorkingDirectory.md";
import SkillDescription from "./descriptions/Skill.md";
import TaskDescription from "./descriptions/Task.md";
import TaskCreateDescription from "./descriptions/TaskCreate.md";
import TaskGetDescription from "./descriptions/TaskGet.md";
import TaskListDescription from "./descriptions/TaskList.md";
import TaskStopDescription from "./descriptions/TaskStop.md";
import TaskUpdateDescription from "./descriptions/TaskUpdate.md";
import TopicMarkDescription from "./descriptions/TopicMark.md";
import TopicQueryDescription from "./descriptions/TopicQuery.md";
import UpdatePlanDescription from "./descriptions/UpdatePlan.md";
import ViewImageDescription from "./descriptions/ViewImage.md";
import WakeDescription from "./descriptions/Wake.md";
import WatchPRDescription from "./descriptions/WatchPR.md";
import WorkflowDescription from "./descriptions/Workflow.md";
import WriteDescription from "./descriptions/Write.md";
import WriteArtifactFileDescription from "./descriptions/WriteArtifactFile.md";
import WriteStdinDescription from "./descriptions/WriteStdin.md";
import { apply_patch } from "./impl/apply-patch";
import { read_artifact_file, write_artifact_file } from "./impl/artifact-files";
import { ask_user_question_async } from "./impl/ask-user-question";
import { bash } from "./impl/bash";
import { code_mode } from "./impl/code-mode";
import { dream_authorization } from "./impl/dream-authorization";
import { dream_done } from "./impl/dream-done";
import { dream_note } from "./impl/dream-note";
import { dream_review_mark } from "./impl/dream-review-mark";
import { dream_status } from "./impl/dream-status";
import { edit } from "./impl/edit";
import { enter_worktree } from "./impl/enter-worktree";
import { exec_command, write_stdin } from "./impl/exec-command";
import { exit_worktree } from "./impl/exit-worktree";
import { glob } from "./impl/glob";
import { grep } from "./impl/grep";
import { ls } from "./impl/ls";
import { memory_commit } from "./impl/memory-commit";
import { monitor } from "./impl/monitor";
import { read } from "./impl/read";
import { read_lsp } from "./impl/read-lsp";
import { recall_search } from "./impl/recall-search";
import { send_agent_message } from "./impl/send-agent-message";
import { session_read } from "./impl/session-read";
import { set_working_directory } from "./impl/set-working-directory";
import { skill } from "./impl/skill";
import { task } from "./impl/task";
import { task_create } from "./impl/task-create";
import { task_get } from "./impl/task-get";
import { task_list } from "./impl/task-list";
import { task_stop } from "./impl/task-stop";
import { task_update } from "./impl/task-update";
import { topic_mark } from "./impl/topic-mark";
import { topic_query } from "./impl/topic-query";
import { update_plan } from "./impl/update-plan";
import { view_image } from "./impl/view-image";
import { wake } from "./impl/wake";
import { watch_pr } from "./impl/watch-pr";
import { workflow } from "./impl/workflow";
import { write } from "./impl/write";

import ApplyPatchSchema from "./schemas/ApplyPatch.json";
import AskUserQuestionSchema from "./schemas/AskUserQuestion.json";
import BashSchema from "./schemas/Bash.json";
import CodeModeSchema from "./schemas/CodeMode.json";
import DreamAuthorizationSchema from "./schemas/DreamAuthorization.json";
import DreamDoneSchema from "./schemas/DreamDone.json";
import DreamNoteSchema from "./schemas/DreamNote.json";
import DreamReviewMarkSchema from "./schemas/DreamReviewMark.json";
import DreamStatusSchema from "./schemas/DreamStatus.json";
import EditSchema from "./schemas/Edit.json";
import EnterWorktreeSchema from "./schemas/EnterWorktree.json";
import ExecCommandSchema from "./schemas/ExecCommand.json";
import ExitWorktreeSchema from "./schemas/ExitWorktree.json";
import GlobSchema from "./schemas/Glob.json";
import GrepSchema from "./schemas/Grep.json";
import LSSchema from "./schemas/LS.json";
import MemoryCommitSchema from "./schemas/MemoryCommit.json";
import MonitorSchema from "./schemas/Monitor.json";
import ReadSchema from "./schemas/Read.json";
import ReadArtifactFileSchema from "./schemas/ReadArtifactFile.json";
import ReadLSPSchema from "./schemas/ReadLSP.json";
import RecallSearchSchema from "./schemas/RecallSearch.json";
import SendAgentMessageSchema from "./schemas/SendAgentMessage.json";
import SessionReadSchema from "./schemas/SessionRead.json";
import SetWorkingDirectorySchema from "./schemas/SetWorkingDirectory.json";
import SkillSchema from "./schemas/Skill.json";
import TaskSchema from "./schemas/Task.json";
import TaskCreateSchema from "./schemas/TaskCreate.json";
import TaskGetSchema from "./schemas/TaskGet.json";
import TaskListSchema from "./schemas/TaskList.json";
import TaskStopSchema from "./schemas/TaskStop.json";
import TaskUpdateSchema from "./schemas/TaskUpdate.json";
import TopicMarkSchema from "./schemas/TopicMark.json";
import TopicQuerySchema from "./schemas/TopicQuery.json";
import UpdatePlanSchema from "./schemas/UpdatePlan.json";
import ViewImageSchema from "./schemas/ViewImage.json";
import WakeSchema from "./schemas/Wake.json";
import WatchPRSchema from "./schemas/WatchPR.json";
import WorkflowSchema from "./schemas/Workflow.json";
import WriteSchema from "./schemas/Write.json";
import WriteArtifactFileSchema from "./schemas/WriteArtifactFile.json";
import WriteStdinSchema from "./schemas/WriteStdin.json";

const WINDOWS_UNIFIED_EXEC_GUIDANCE = `Windows safety rules:
- Do not compose destructive filesystem commands across shells. Do not enumerate paths in PowerShell and then pass them to \`cmd /c\`, batch builtins, or another shell for deletion or moving. Use one shell end-to-end, prefer native PowerShell cmdlets such as \`Remove-Item\` / \`Move-Item\` with \`-LiteralPath\`, and avoid string-built shell commands for file operations.
- Before any recursive delete or move on Windows, verify the resolved absolute target paths stay within the intended workspace or explicitly named target directory. Never issue a recursive delete or move against a computed path if the final target has not been checked.
- When using \`Start-Process\` to launch a background helper or service, pass \`-WindowStyle Hidden\` unless the user explicitly asked for a visible interactive window. Use visible windows only for interactive tools the user needs to see or control.`;

const WINDOWS_BASH_EXECUTION_GUIDANCE = `Windows execution:
- Despite the tool name, on Windows this tool does not run commands through bash by default. It uses the native Windows shell launcher: PowerShell Core (\`pwsh\`) when available, then Windows PowerShell, then \`cmd.exe\` as fallback.
- Write commands using PowerShell-compatible syntax by default. POSIX/bash constructs such as heredocs, \`export VAR=...\`, and Unix-style shell quoting may not work unless you explicitly invoke a POSIX shell.

${WINDOWS_UNIFIED_EXEC_GUIDANCE}`;

export function buildBashDescriptionForPlatform(
  platform: NodeJS.Platform = process.platform,
): string {
  const baseDescription = applyCommitTrailer(BashDescription.trim());
  return platform === "win32"
    ? `${baseDescription}\n\n${WINDOWS_BASH_EXECUTION_GUIDANCE}`
    : baseDescription;
}

function execCommandDescription(): string {
  const baseDescription = applyCommitTrailer(ExecCommandDescription.trim());
  return process.platform === "win32"
    ? `${baseDescription}\n\n${WINDOWS_UNIFIED_EXEC_GUIDANCE}`
    : baseDescription;
}

const toolDefinitions = {
  AskUserQuestionAsync: defineTool({
    schema: AskUserQuestionSchema,
    description: AskUserQuestionDescription.trim(),
    impl: ask_user_question_async,
  }),
  Bash: defineTool({
    schema: BashSchema,
    description: buildBashDescriptionForPlatform(),
    impl: bash,
  }),
  DreamAuthorization: defineTool({
    schema: DreamAuthorizationSchema,
    description: DreamAuthorizationDescription.trim(),
    impl: dream_authorization,
  }),
  DreamDone: defineTool({
    schema: DreamDoneSchema,
    description: DreamDoneDescription.trim(),
    impl: dream_done,
  }),
  DreamNote: defineTool({
    schema: DreamNoteSchema,
    description: DreamNoteDescription.trim(),
    impl: dream_note,
  }),
  DreamReviewMark: defineTool({
    schema: DreamReviewMarkSchema,
    description: DreamReviewMarkDescription.trim(),
    impl: dream_review_mark,
  }),
  DreamStatus: defineTool({
    schema: DreamStatusSchema,
    description: DreamStatusDescription.trim(),
    impl: dream_status,
  }),
  EnterWorktree: defineTool({
    schema: EnterWorktreeSchema,
    description: EnterWorktreeDescription.trim(),
    impl: enter_worktree,
  }),
  ExitWorktree: defineTool({
    schema: ExitWorktreeSchema,
    description: ExitWorktreeDescription.trim(),
    impl: exit_worktree,
  }),
  Edit: defineTool({
    schema: EditSchema,
    description: EditDescription.trim(),
    impl: edit,
  }),
  Glob: defineTool({
    schema: GlobSchema,
    description: GlobDescription.trim(),
    impl: glob,
  }),
  Grep: defineTool({
    schema: GrepSchema,
    description: GrepDescription.trim(),
    impl: grep,
  }),
  // Used by the Docs Ezra Agent SDK toolset to inspect repository roots.
  LS: defineTool({
    schema: LSSchema,
    description: LSDescription.trim(),
    impl: ls,
  }),
  TaskStop: defineTool({
    schema: TaskStopSchema,
    description: TaskStopDescription.trim(),
    impl: task_stop,
  }),
  Monitor: defineTool({
    schema: MonitorSchema,
    description: MonitorDescription.trim(),
    impl: monitor,
  }),
  WatchPR: defineTool({
    schema: WatchPRSchema,
    description: WatchPRDescription.trim(),
    impl: watch_pr,
  }),
  Read: defineTool({
    schema: ReadSchema,
    description: ReadDescription.trim(),
    impl: read,
  }),
  read_artifact_file: defineTool({
    schema: ReadArtifactFileSchema,
    description: ReadArtifactFileDescription.trim(),
    impl: read_artifact_file,
  }),
  ViewImage: defineTool({
    schema: ViewImageSchema,
    description: ViewImageDescription.trim(),
    impl: view_image,
  }),
  Wake: defineTool({
    schema: WakeSchema,
    description: WakeDescription.trim(),
    impl: wake,
  }),
  // LSP-enhanced Read - used when HARUYUKI_ENABLE_LSP is set
  ReadLSP: defineTool({
    schema: ReadLSPSchema,
    description: ReadLSPDescription.trim(),
    impl: read_lsp,
  }),
  RecallSearch: defineTool({
    schema: RecallSearchSchema,
    description: RecallSearchDescription.trim(),
    impl: recall_search,
  }),
  SessionRead: defineTool({
    schema: SessionReadSchema,
    description: SessionReadDescription.trim(),
    impl: session_read,
  }),
  SendAgentMessage: defineTool({
    schema: SendAgentMessageSchema,
    description: SendAgentMessageDescription.trim(),
    impl: send_agent_message,
  }),
  SetWorkingDirectory: defineTool({
    schema: SetWorkingDirectorySchema,
    description: SetWorkingDirectoryDescription.trim(),
    impl: set_working_directory,
  }),
  Skill: defineTool({
    schema: SkillSchema,
    description: SkillDescription.trim(),
    impl: skill,
  }),
  Task: defineTool({
    schema: TaskSchema,
    description: TaskDescription.trim(),
    impl: task,
  }),
  TaskCreate: defineTool({
    schema: TaskCreateSchema,
    description: TaskCreateDescription.trim(),
    impl: task_create,
  }),
  TaskGet: defineTool({
    schema: TaskGetSchema,
    description: TaskGetDescription.trim(),
    impl: task_get,
  }),
  TaskList: defineTool({
    schema: TaskListSchema,
    description: TaskListDescription.trim(),
    impl: task_list,
  }),
  TaskUpdate: defineTool({
    schema: TaskUpdateSchema,
    description: TaskUpdateDescription.trim(),
    impl: task_update,
  }),
  CodeMode: defineTool({
    schema: CodeModeSchema,
    description: CodeModeDescription.trim(),
    impl: code_mode,
  }),
  Workflow: defineTool({
    schema: WorkflowSchema,
    description: WorkflowDescription.trim(),
    impl: workflow,
  }),
  Write: defineTool({
    schema: WriteSchema,
    description: WriteDescription.trim(),
    impl: write,
  }),
  write_artifact_file: defineTool({
    schema: WriteArtifactFileSchema,
    description: WriteArtifactFileDescription.trim(),
    impl: write_artifact_file,
  }),
  exec_command: defineTool({
    schema: ExecCommandSchema,
    description: execCommandDescription(),
    impl: exec_command,
  }),
  write_stdin: defineTool({
    schema: WriteStdinSchema,
    description: WriteStdinDescription.trim(),
    impl: write_stdin,
  }),
  ApplyPatch: defineTool({
    schema: ApplyPatchSchema,
    description: ApplyPatchDescription.trim(),
    impl: apply_patch,
  }),
  UpdatePlan: defineTool({
    schema: UpdatePlanSchema,
    description: UpdatePlanDescription.trim(),
    impl: update_plan,
  }),
  TopicMark: defineTool({
    schema: TopicMarkSchema,
    description: TopicMarkDescription.trim(),
    impl: topic_mark,
  }),
  TopicQuery: defineTool({
    schema: TopicQuerySchema,
    description: TopicQueryDescription.trim(),
    impl: topic_query,
  }),
  MemoryCommit: defineTool({
    schema: MemoryCommitSchema,
    description: MemoryCommitDescription.trim(),
    impl: memory_commit,
  }),
} as const satisfies Record<string, ToolAssets>;

export type ToolName = keyof typeof toolDefinitions;

export const TOOL_DEFINITIONS: Record<ToolName, ToolAssets> = toolDefinitions;
