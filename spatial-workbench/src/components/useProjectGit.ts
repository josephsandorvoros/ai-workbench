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

export function useProjectGit(filesVisible: boolean) {
  const [path, select] = useState("");
  const [revision, setRevision] = useState(0);
  const [statusRevision, setStatusRevision] = useState(0);
  const [roots, setRoots] = useState<string[]>([]);
  const [discoveryError, setDiscoveryError] = useState("");
  const [statuses, setStatuses] = useState(new Map<string, WorkspaceGitStatus>());
  const [errors, setErrors] = useState(new Map<string, string>());
  const discover = filesVisible || path.startsWith("projects/");

  // Discovery walks the workspace. Don't repeat it for every expanded folder.
  useEffect(() => {
    if (!discover) return;
    let cancelled = false;
    void compatClient.getWorkspaceGitRepositories().then(({ repositories }) => {
      if (cancelled) return;
      setDiscoveryError("");
      setRoots(repositories.map(repo => repo.path).sort((a, b) => b.length - a.length));
    }).catch(error => {
      if (!cancelled) setDiscoveryError(`Could not find repositories: ${error}`);
    });
    return () => { cancelled = true; };
  }, [discover, revision]);

  const root = roots.find(repo => path === repo || path.startsWith(`${repo}/`));
  useEffect(() => {
    if (!roots.length) return;
    let cancelled = false;
    const busy = new Set<string>();
    async function update(repo: string) {
      if (cancelled || busy.has(repo) || document.hidden) return;
      busy.add(repo);
      try {
        const { status } = await compatClient.getWorkspaceGitStatus(repo);
        if (status.path !== repo) throw new Error("Repository path changed. Refresh the folder.");
        if (!cancelled) {
          setStatuses(previous => {
            const old = previous.get(repo);
            return old?.branch === status.branch && JSON.stringify(old.changes) === JSON.stringify(status.changes)
              ? previous : new Map(previous).set(repo, status);
          });
          setErrors(previous => {
            if (!previous.has(repo)) return previous;
            const next = new Map(previous);
            next.delete(repo);
            return next;
          });
        }
      } catch (error) {
        if (!cancelled) setErrors(previous => new Map(previous).set(repo, `Could not refresh ${repo}: ${error}`));
      } finally {
        busy.delete(repo);
      }
    }
    function active() {
      if (root) void update(root);
    }
    // Bound background Git work even when the workspace has many repositories.
    async function overview() {
      if (!filesVisible || document.hidden || busy.size) return;
      for (const repo of roots) {
        if (cancelled) return;
        if (repo !== root) await update(repo);
      }
    }
    function refresh() {
      void overview();
      active();
    }
    refresh();
    const timer = window.setInterval(active, 5000);
    const background = window.setInterval(overview, root ? 30000 : 5000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.clearInterval(background);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [root, roots, filesVisible, statusRevision]);

  const error = discoveryError || (root ? errors.get(root) : roots.map(repo => errors.get(repo)).find(Boolean));
  const loading = !error && (root ? !statuses.has(root) : roots.some(repo => !statuses.has(repo)));
  const current = root && !error ? statuses.get(root) : undefined;
  const allChanges = useMemo(() => {
    const files = new Map<string, WorkspaceGitChange & { repo: string }>();
    for (const repo of roots) {
      if (errors.has(repo)) continue;
      for (const change of statuses.get(repo)?.changes ?? []) {
        const file = `${repo}/${change.path}`;
        if (!files.has(file)) files.set(file, { ...change, repo });
      }
    }
    return files;
  }, [roots, statuses, errors]);
  const changes = useMemo(() => root ? new Map([...allChanges].filter(([, change]) => change.repo === root)) : allChanges,
    [root, allChanges]);
  const folders = useMemo(() => {
    const counts = new Map<string, number>();
    for (const file of allChanges.keys()) {
      for (let i = file.lastIndexOf("/"); i > 0; i = file.lastIndexOf("/", i - 1)) {
        const folder = file.slice(0, i);
        counts.set(folder, (counts.get(folder) ?? 0) + 1);
      }
    }
    return counts;
  }, [allChanges]);
  return {
    root, select, status: current, error, loading, changes, allChanges, folders, errors,
    hasRepositories: roots.length > 0,
    refresh: () => setRevision(n => n + 1),
    refreshStatus: () => setStatusRevision(n => n + 1),
  };
}
