import { useEffect, useMemo, useState } from "react";
import { compatClient, type WorkspaceGitChange, type WorkspaceGitStatus } from "../api/compatClient";

export function gitMarker(change: WorkspaceGitChange) {
  if (change.conflicted) return ["!", "Conflict"];
  const code = change.status;
  if (code === "??") return ["?", "Untracked"];
  if (code.includes("D")) return ["D", "Deleted"];
  if (code.includes("R")) return ["R", "Renamed"];
  if (code.includes("A") || code.includes("C")) return ["A", "Added"];
  return ["M", "Modified"];
}

export function useProjectGit() {
  const [path, select] = useState("");
  const [revision, setRevision] = useState(0);
  const [statusRevision, setStatusRevision] = useState(0);
  const [roots, setRoots] = useState<string[]>([]);
  const [discoveryError, setDiscoveryError] = useState("");
  const [status, setStatus] = useState<WorkspaceGitStatus | null>(null);
  const [statusError, setStatusError] = useState("");
  const project = path.match(/^projects\/[^/]+/)?.[0];

  // Repository discovery walks the workspace. Only poll the active repository.
  useEffect(() => {
    setDiscoveryError("");
    if (!project) return;
    let cancelled = false;
    void compatClient.getWorkspaceGitRepositories().then(({ repositories }) => {
      if (!cancelled) setRoots(repositories.map(repo => repo.path).sort((a, b) => b.length - a.length));
    }).catch(error => {
      if (!cancelled) setDiscoveryError(`Could not find repositories: ${error}`);
    });
    return () => { cancelled = true; };
  }, [project, revision]);

  const root = roots.find(repo => path === repo || path.startsWith(`${repo}/`));
  useEffect(() => {
    setStatusError("");
    if (!root) return;
    let cancelled = false;
    let busy = false;
    async function update() {
      if (!root || busy || document.hidden) return;
      busy = true;
      try {
        const result = await compatClient.getWorkspaceGitStatus(root);
        if (!cancelled) {
          setStatus(previous => previous?.path === root && previous.branch === result.status.branch &&
            JSON.stringify(previous.changes) === JSON.stringify(result.status.changes) ? previous : result.status);
          setStatusError("");
        }
      } catch (error) {
        if (!cancelled) setStatusError(`Could not refresh ${root}: ${error}`);
      } finally {
        busy = false;
      }
    }
    void update();
    const timer = window.setInterval(update, 5000);
    document.addEventListener("visibilitychange", update);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [root, revision, statusRevision]);

  const error = discoveryError || statusError;
  const current = !error && status?.path === root ? status : null;
  const changes = useMemo(() => new Map(current?.changes.map(change => [`${current.path}/${change.path}`, change])), [current]);
  const folders = useMemo(() => {
    const counts = new Map<string, number>();
    for (const file of changes.keys()) {
      for (let i = file.lastIndexOf("/"); i > 0; i = file.lastIndexOf("/", i - 1)) {
        const folder = file.slice(0, i);
        counts.set(folder, (counts.get(folder) ?? 0) + 1);
      }
    }
    return counts;
  }, [changes]);
  return {
    root, select, status: current, error, changes, folders,
    refresh: () => setRevision(n => n + 1),
    refreshStatus: () => setStatusRevision(n => n + 1),
  };
}
