## Start a conversation

Choose a connection in **Agent Workbench**, then use the central **Chat**. Tools open in the right-hand **Canvas** without replacing the conversation. The provider label shows the active connection and model. Use **New chat** for a fresh conversation and **Load chat** to revisit a saved one.

Every connection uses the same Hermes service, configured tools, MCP servers, skills, and memory. **Hermes configured provider**, **OpenAI API**, **Local model API**, and **Custom API endpoint** choose inference, not a different tool runner. Most MCP tools are discovered through Hermes's native tool search rather than listed upfront. See [Models & connections](#help/connections).

Use the **OpenUI** picker beside the model for charts, dashboards, tables, and forms. **Auto** suggests the OpenUI authoring skill when useful, if available. Choose **On** to send the full instructions for this message, or **Off** to send no OpenUI guidance. The picker returns to Auto after sending or switching chats. Regenerate uses the original mode. All modes can display visuals, but not every model will produce one.

Form submissions add the values to the composer so you can review them before sending; they do not execute actions or tools. Avoid entering passwords or secrets into generated forms. Form entries are not restored after reloading the chat. If a visual cannot be parsed, its source is shown instead. Copying a reply copies that source, and spoken replies omit visual blocks. Visuals stay in the chat and do not create Canvas items. External images, link actions, and direct OpenUI tool queries are not enabled.

## Keep questions and answers in Canvas

On desktop, choose **Canvas → + New → Questions and forms**. Pick a chat draft or project if prompted. Use **Edit questions** to add prompts with text, yes/no or single-choice answers. Enter choices one per line. Switch to **Answer** to fill in the form.

**Save** stores one set of answers with the questions in a Markdown document. Reopen it from **Related work**, use **History** to restore earlier revisions, or **Export JSON** to download the current questions and answers, including unsaved edits. This does not publish a survey or submit answers to chat. The open document can be included in model context, so avoid secrets.

## Add context

When a project file or linked document is visible, **Project instructions** lets you save guidance for its displayed folder in this browser. Files use the first folder or `projects/<name>`. The selected model receives that guidance with the visible context. Save a blank value to clear it. Never include secrets.

Use the context control or type `@` to choose supported context sources. Attach relevant files or images when the chosen connection supports them. Review attached context before sending: it may be transmitted to your model provider.

## Commands

Type `/` to see the command menu. It can include local commands, available skills, saved profiles, and models discovered from the active endpoint.

| Command | Purpose |
| --- | --- |
| `/help` | Show chat command help |
| `/new` | Start a fresh chat |
| `/clear` | Clear the current conversation |
| `/provider` | Show the active connection |
| `/tools` | List native Hermes tools |
| `/stop` | Interrupt the current Hermes turn |

Selecting a skill inserts an editable instruction into the message. Selecting a model or provider profile changes the chat connection; it does not change job-worker defaults.

## Review agent activity

Expand **Turn activity** for tool arguments and results. **Files touched** groups successful file writes reported by Hermes, including writes made before a turn stopped. Counts appear only when a single write supplies a complete file patch. Shell commands and other tools that do not identify their writes can still change the workspace without appearing in this summary.

On desktop, select a linked project path to see its **current Git diff**, not a snapshot of that turn. It may include later edits by other people or tools. If the change was committed or reverted, there may be no diff left. The repository and branch beside the voice controls identify the view, not the agent's working directory.

## Modes, approvals, and stopping

Hermes decides which actions need approval from its own `approvals` settings. Workbench displays each requested approval explicitly with the choices Hermes offers; legacy browser Plan/Ask/Auto settings no longer auto-answer these requests. Clarifications, setup choices, sudo, secrets, and vault prompts also appear as request panels and can be skipped. Credential values stay out of chat history; Hermes may store credentials you explicitly provide for setup or a vault. Never enter secrets into ordinary model-generated forms.

Review the command in the amber approval panel above the composer. Terminal mirrors the pending request; answer it in chat. The acknowledgement confirms the decision, not that the command succeeded.

**Stop** interrupts the current Hermes turn for every inference connection. Clearing a conversation does not undo files or commands that already ran.

While Hermes runs, use the same message composer to send text guidance with Enter or the lightning-bolt button. Accepted guidance appears in the conversation; an error keeps your draft so you can retry. Guidance does not start a separate turn. Attachments and context chips are for new messages after the current turn finishes. Stop remains beside Send, and `/stop` also works while a turn is running.

Each chat keeps one live Hermes session, like a Discord channel: slash commands (`/model`, `/usage`, `/compress`, `/<skill-name>`, ...) and messages reach the same agent. `/new`, `/clear`, `/stop`, and `/provider` stay Workbench commands. A chat's agent closes after 30 idle minutes and is rebuilt from history on the next message; reloading the page mid-turn picks the turn back up. Existing API chats seed their text history when first opened in Hermes. Pending native requests can be restored even without a saved active-turn marker.

Official Hermes desktop window reading, preview-pane actions, terminal-pane reading, and tours are not implemented by Workbench. Requests for these capabilities show an explicit warning. Workbench Canvas and project tools use the configured Workbench MCP server; their sandbox protections are unchanged.

On desktop, **Hermes** at the bottom of the left rail opens live activity for the current chat: recent tool calls, subagents, approvals, connection status, elapsed time, and context usage when reported. Each active subagent is one line, such as **Agent 1 · WEB**, showing the category of its latest tool: FILES, SHELL, WEB, BROWSER, AGENTS, MEMORY, YOU, or TOOLS (including MCP tools). Queued and failed agents are labelled explicitly; completed agents disappear. Updates continue after the parent response ends. The panel can restore events still held by the live connection after a refresh; older events may no longer be available. The event timer shows when Workbench last received an event, not what the model is doing internally.

The context meter uses native Hermes occupancy when reported, with a labeled estimate otherwise. Hermes manages context compression; the visible transcript is retained.

## Mobile chat and voice

**Live · push to talk** starts muted. On mobile, open **Voice settings** to find it. Finish any draft first. Hold the mic button (or focus it and hold Space or Enter) to stream speech. Pauses still send while held. Release to finish the current utterance and mute immediately. Replies keep playing. Hold and speak again to interrupt. The browser may show microphone access until you end Live, but no audio is sent while muted.

For continuous listening, check **Hands-free Live** in **Voice settings** before starting **Live · auto-send**. Live always uses the configured server services and speaks responses, independent of the Talk engine and Speak replies checkbox. Speech is sent without review and can trigger agent actions.

Pause to send, talk over the reply to interrupt, or select **End live** to stop. The preview shows recent speech, not necessarily the whole turn. The delay shown measures from detected end of turn to scheduled first audio, excluding silence detection. Leaving the page or switching chats releases the microphone.

On phones the Workbench shows only chat. Use **New chat**, **Load chat**, the model picker, attachments, and the composer without the desktop tool rail or canvas. Open a desktop-sized screen for projects, Source Control, monitoring, and administration.

Open **Voice settings** beside Talk. The **Speech** selector defaults to **Browser** on mobile and **Speech service** on desktop:

- **Browser dictation:** tap **Talk** to start live transcription. Words appear in the composer as you speak; the composer is read-only while listening so interim results cannot overwrite your edits. Tap **Stop**, review the text, then **Send**. There is no Workbench duration cap. Browsers can stop at pauses or impose their own session limits; tap Talk to continue. Unsupported browsers show an explanation instead of silently uploading audio. Use the keyboard microphone or explicitly choose Speech service.
- **Browser spoken replies:** select a browser/system voice. **Speak replies** remains opt-in; individual replies also have a **Speak reply** action and a stop control. Long replies are spoken in short chunks. Browser autoplay rules can require another tap.
- **Speech service:** uses the installation's configured STT/TTS services. Recordings can run for up to **three minutes**, with the existing **8 MB** upload limit. Transcription starts after Stop; this mode is not streaming.

Browser speech is not guaranteed to be offline or on-device: recognition and some voices may use the browser vendor's online services. Permission, language, and browser support vary. HTTPS or localhost is required for the microphone. Only use the configured server fallback when you want audio/text sent to those services. Spoken replies skip fenced code blocks.