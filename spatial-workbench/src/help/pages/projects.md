## Browse and open files

Use **Files**, **Changes** and **Terminal** in the Canvas header to switch views beside the same chat. Changes opens Source Control. Terminal keeps its own session: switching views neither starts a shell nor changes its directory. Check the working directory before running commands.

Open **Projects**. The file tree stays rooted in the workspace; expand folders, including `artifacts/` and `jobs/`, to browse their contents. The file tree refreshes automatically without reloading the page or resetting chat. Paths belong to the agent host or its mounted workspace, not your desktop computer.

Opening or switching files keeps the file tree visible and folders expanded. **Focus file** hides the tree only when you choose it; **Browse files** brings it back.

When Files opens, a purple dot marks each changed file and every folder above it, including collapsed `projects/`. Before you select a repository, **Changed only** shows changes across projects, prefixed by repository name. Expand a repository or open a file to scope the filter and header count to that repository. Other projects keep their dots. Select the branch and count to open **Source Control**.

The activity bar badge tracks the selected repository while you work elsewhere. Local status refreshes every five seconds for the current selection, without fetching from a remote. While Files is open, other repositories refresh every 30 seconds. Use **Refresh** to rediscover repositories or **Retry** if Git is unavailable.

The tree shows counts for folders and marks files modified (`M`), added (`A`), renamed (`R`), untracked (`?`) or conflicted (`!`). **Changed only** lists repository-relative paths, including deleted files (`D`) and both names of a rename. Clear the filter to return to the expanded tree. Counts include everyone's changes on disk, not unsaved buffers or just the agent's edits.

Click a tree status marker, a **Changed only** row or a filename in Source Control to review a read-only Git patch. **Unstaged** compares the index with disk; **Staged** compares HEAD with the index. Both are available for partially staged files. Use **Refresh diff** for a new snapshot. **Back to changes** closes the patch without changing your selection or editor buffer. In Projects, use **Open file** to edit an existing file. In Source Control, use checkboxes to select files independently of review.

HTML and Markdown open in a rendered **View**; use **Edit** for their source. JSON has a formatted read-only view and an explicit **Format JSON** action in Edit mode. Images have Fit/Actual size controls. PDFs, audio, and video use browser-supported previews; unsupported or oversized files remain downloadable.

For an image, **Edit image** provides a pen and a crop rectangle in pixels. **Save PNG copy** writes a new file alongside the original; it never overwrites it. Editing is limited to 16 megapixels and the PNG copy to 10 MB. Animation and layers are flattened. Ask Hermes in chat to generate or edit images using its configured image tools or ComfyUI skill; support depends on that provider and its access to the workspace, and results may need to be opened manually.

## Run a project app

In **Projects**, choose **Run app** to start a project from a workspace-relative folder. Enter the start command and the port the app listens on. The default serves static files with `python3 -m http.server "$PORT" --bind 127.0.0.1` on port `8000`; the process receives `PORT` and `PREVIEW_BASE`. Keep the server bound to `127.0.0.1`. The Workbench checks the port, shows process output and readiness, and proxies the app into the editor preview. Use **Stop app** to terminate the process group. Save editor changes before launching; the server uses files on disk.

Starting an app executes its command as the Workbench agent user, not in the Jobs worker sandbox. It can access files and network services available to that user. Preview JavaScript also runs in your browser and can contact services your browser is allowed to reach. Only run code you trust. The browser preview remains in a sandboxed frame with an opaque origin; browser storage, cookies, and other origin-dependent features can need app-specific changes. WebSocket features such as hot-module reload are not supported. The proxy rewrites common root-relative URLs in HTML, including inline fetch calls, but not every URL in external scripts or stylesheets. Configure the app's base path with `PREVIEW_BASE` when its framework supports it.

If terminal authentication is required, use **Set terminal token** in the Projects header, or **Replace terminal token** to change it. The modal saves the token for this browser session without launching an app.

You can also ask the chat agent to start a preview. Provide the project folder, exact start command, and port. Direct API chat uses the local preview tools when its tool loop is enabled, with the selected chat approval policy; Hermes Gateway uses its configured Workbench MCP server and server-side credentials. Follow the returned **Open live preview** link or tool-card action. It opens Projects through the Workbench origin, not your computer's `localhost`. No additional public port is needed.

Previews are temporary: API/container restarts discard sessions, and two hours without preview activity stops the process. Stale session links return Projects to its normal file editor without a standing error. Re-running a project creates a new preview link.

## Edit safely

1. Open the file and inspect its current contents.
2. Make your change in the editor.
3. Save explicitly. An unsaved editor buffer is not the version on disk.
4. If an agent or another browser changed the file, review the conflict or comparison before saving over it. Reloading discards your unsaved changes.

The editor can compare your version with newer disk contents. For repository work done by workers, use [Project review](#help/worker-profiles) rather than assuming the editor's view is a merge review.

## Upload, download, and delete

Use **New file**, **New folder**, or **Import file** to add content. Import accepts any file type, preserves its bytes and filename, and places it in the workspace root. Each import is limited to 10 MB and will not overwrite an existing file. A file download saves that file to your computer; a folder download is packaged as a ZIP. Review the contents before sharing a folder because it may contain source code or private data.

Files and folders have trash controls. Folder deletion requires typing its name and moves the complete folder, including hidden files and nested folders, into the companion's recovery backup storage. The workspace, agent roots, and recovery storage cannot be deleted. Deletion stops if a backup cannot be created. Unsaved edits inside the deleted folder are discarded, and its open file is closed.

Delete does not undo an agent task or stop a running worker. Check the selected path and stop work through the Job Board before deleting a folder still in use. Recovery backups live under `WORKBENCH_BACKUP_DIR/workspace` (by default, the Hermes Workbench backup directory), not in the deleted project.

## Set up a project for workers

Project jobs need a Git repository inside the workspace and a local base branch. If the project is not yet a repository, use the Git setup controls to preview the proposed initialization and review the files before confirming. Do not commit secrets or generated credentials.

To bring in an existing project, choose **Clone Git repo** and enter an HTTPS or SSH URL plus a new folder under `projects/`. Public HTTPS repositories need no credential. Use **Git credentials** in Projects or Source Control to manage credentials. For private HTTPS repositories, choose **Personal access token**. For SSH, save a private key and a verified `known_hosts` entry; the matching public key is shown for adding to the Git host. SSH private keys and PATs are write-only in the UI and stored in the companion settings file with mode `0600`; they are not encrypted at rest. Credentials embedded in repository URLs are not supported.

Give accounts on the same host different account names. Choose a default when saving an account; clones use that default. In Source Control, choose **Account** for an individual repository to override its host default. Existing saved credentials appear as the original account. Change a repository's selection before removing an account it uses.

The agent can use these accounts for Git operations and GitHub, GitLab, or Forgejo API requests without being given the saved token. API access is limited by the token's permissions; responses may contain sensitive repository or account data. Non-read API operations require an explicit request. In terminal-token mode, the agent needs the Workbench terminal token to use the API tool.

Open **Source Control** from the activity bar, or use its shortcut in Projects, to inspect repository changes and upstream state in a dedicated workspace. Select files to stage or unstage, then commit the staged changes with a message and author identity. Branch switching is available when the working tree is clean, and the workspace shows recent commit history. Filenames like `.env`, keys, and credential files require an additional acknowledgement; inspect their contents before staging or committing. **Pull** refuses to merge divergent histories. **Push** never force-pushes. Each write or remote operation asks for confirmation.

Read [Worker profiles & project review](#help/worker-profiles) before allowing workers to change a repository. They work in separate worktrees, and merging is an explicit action.