import { useEffect, useState } from "react";
import { compatClient, type WorkspaceGitChange } from "../api/compatClient";

export function GitDiff({ repo, change, onClose, onOpen }: {
  repo: string;
  change: WorkspaceGitChange;
  onClose: () => void;
  onOpen?: () => void;
}) {
  const [scope, setScope] = useState<"staged" | "unstaged">(change.unstaged ? "unstaged" : "staged");
  const [patch, setPatch] = useState("");
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setPatch("");
    setError("");
    void compatClient.getWorkspaceGitDiff(repo, change.path, scope).then(result => {
      if (!cancelled) setPatch(result.patch);
    }).catch(reason => {
      if (!cancelled) setError(`Cannot show diff: ${reason}`);
    });
    return () => { cancelled = true; };
  }, [repo, change.path, scope, revision]);

  return <section className="git-diff" aria-label="Git diff">
    <header>
      <button type="button" className="btn secondary small" onClick={onClose}>Back to changes</button>
      <strong>{change.related_path && `${change.related_path} → `}{change.path}</strong>
      {onOpen && !change.status.includes("D") &&
        <button type="button" className="btn secondary small" onClick={onOpen}>Open file</button>}
    </header>
    <header>
      {(["unstaged", "staged"] as const).map(mode => change[mode] &&
        <button key={mode} type="button" className="btn secondary small" aria-pressed={scope === mode}
          onClick={() => setScope(mode)}>{mode === "staged" ? "Staged" : "Unstaged"}</button>)}
      <small>{repo} · {scope === "staged" ? "HEAD → index" : change.status === "??" ? "New file on disk" : "Index → disk"}</small>
      <button className="btn secondary small" type="button" onClick={() => setRevision(n => n + 1)}>Refresh diff</button>
    </header>
    {error ? <p role="alert">{error}</p> : !patch ? <p role="status">Loading diff…</p> :
      <pre tabIndex={0}>{patch.replace(/\n$/, "").split("\n").map((line, i) =>
        <span key={i} data-kind={line.startsWith("@@") ? "hunk" : line[0]}>{line}{"\n"}</span>)}</pre>}
  </section>;
}
