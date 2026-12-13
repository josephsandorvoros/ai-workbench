## Your first session

AI Workbench is a desktop workspace for conversations, files, notes, visual work, and coordinated coding jobs. Hermes is the coordinator; OpenCode supplies coding sessions and job workers. They can use different models.

1. Open **Agent Workbench** and check [Models & connections](#help/connections). Hermes needs a reachable model endpoint; main OpenCode and workers have independent settings.
2. Use the central **Chat** for a quick question. A full Hermes Gateway connection includes Hermes' tools and context; a direct model connection is not the same agent.
3. Open **Projects** for files or **Wiki** for notes. For a larger task, create a [job](#help/jobs) and review its plan before approving workers.

## Choose a workspace

Start with **Set up Workbench** or **Settings** for a guided checklist and deployment checks. Checks do not exercise inference, run workers or verify backups. **Commands** (Ctrl/Cmd+K) searches destinations; pin frequently used tools here. Use the arrow keys and Enter to open a result. The browser's Back and Forward buttons follow workspace changes.

In **Related work**, choose **Recent** for the last 20 updated items across chats or **Pinned** for items bookmarked on this browser. Pinning does not copy or back up the item.

| Workspace | Use it for |
| --- | --- |
| Chat | The central conversation and attached context |
| Documents | Create and edit Canvas items linked to a chat or project |
| Sessions | Browse, inspect, and manage saved conversations |
| Projects | Files, HTML/Markdown previews, managed app previews, artifacts, and job outputs |
| Source Control | Repository changes, staging, commits, branches, history, release tags, and sync |
| Job Board | Planning, approvals, workers, and results |
| Spatial Board | Sketches and diagrams |
| Wiki | Linked Markdown notes |
| Agent Workbench | Connections, skills, memory, sessions, and tools |
| Terminal | Shell access, interactive assistants, and version information |
| Policy Settings | Workbench execution policies and approval controls |
| Settings | Setup, configuration shortcuts and service checks |
| Operations | Filter jobs, events, attempts, saved tools and sessions. Usage totals cover reported worker attempts from the latest 12 updated jobs only. |

Chat stays in the center. Select a workspace in the left navigation to open it in the right-hand **Canvas**. In Documents or Projects, use **New** in the Canvas header to create an item and **Related work** to find chat-linked items or project files. In **Related work → Project**, use the file dropdown to navigate folders and open a workspace file, and the folder filter to find project Canvas items. Other workspaces remain available from the left navigation.

Drag the canvas's left edge to resize it, or focus that edge and use the arrow keys. **Expand canvas** gives the workspace more room; **Restore canvas size** returns to your chosen width. **Close canvas** or **Chat** hides the canvas; the header's **Canvas** button reopens it without losing editor state. Escape closes an open Canvas menu first, or closes the Canvas when no menu is open.

Screens up to 760 pixels wide use **chat-only** mode with Help, saved chats, model selection, attachments and voice. Tool links do not open Canvas here. Browser speech is the mobile default; see [Chat](#help/chat) for voice support and privacy. Wider touch screens use the full workspace.

On intermediate desktop/tablet widths the canvas can cover the conversation temporarily. Close it to return to chat with your draft intact. A normal desktop page load starts with chat only; existing `?tab=...` links still open the requested tool.

## Before handing over work

Be specific about the outcome, relevant files, and how success should be checked. Review generated files and patches before using them. The Workbench is not an application login or an automatic safety boundary: read [Security & sandboxing](#help/security) before granting access or sending confidential data.

Mobile conversations can also use Hermes integrations such as a Discord bot and gateway.