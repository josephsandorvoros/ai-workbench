import { useEffect, useRef, useState, type FormEvent } from "react";
import { compatClient, type GitHostConnection, type GitProvider } from "../api/compatClient";
import { Icon } from "./Icon";

export function GitCredentialsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const hostInputRef = useRef<HTMLInputElement>(null);
  const [hosts, setHosts] = useState<GitHostConnection[]>([]);
  const [hostName, setHostName] = useState("");
  const [account, setAccount] = useState("");
  const [makeDefault, setMakeDefault] = useState(false);
  const [provider, setProvider] = useState<GitProvider>("github");
  const [authMethod, setAuthMethod] = useState<"pat" | "ssh">("pat");
  const [username, setUsername] = useState("");
  const [token, setToken] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [knownHosts, setKnownHosts] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    let active = true;
    if (open && !dialog.open) {
      dialog.showModal();
      setMessage("");
      setLoading(true);
      void compatClient.getGitHosts().then((result) => {
        if (active) setHosts(result.hosts);
      }).catch((error) => {
        if (active) {
          setHosts([]);
          setMessage(`Could not load Git hosts: ${error}`);
        }
      }).finally(() => {
        if (active) setLoading(false);
      });
    } else if (!open && dialog.open) {
      dialog.close();
    }
    return () => { active = false; };
  }, [open]);

  function close() {
    setToken("");
    setPrivateKey("");
    setKnownHosts("");
    onClose();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      const result = await compatClient.saveGitHost(hostName.trim(), provider, username.trim(), authMethod, token, privateKey, knownHosts, account.trim(), makeDefault);
      setHosts(result.hosts);
      setHostName("");
      setUsername("");
      setAccount("");
      setMakeDefault(false);
      setToken("");
      setPrivateKey("");
      setKnownHosts("");
      setMessage(authMethod === "ssh" ? "SSH key saved." : "Git host saved.");
    } catch (error) {
      setMessage(`Could not save Git host: ${error}`);
    } finally {
      setBusy(false);
    }
  }

  async function clearToken(host: GitHostConnection) {
    if (!window.confirm(`Clear the saved access token for ${host.host}?`)) return;
    setBusy(true);
    try {
      const result = await compatClient.clearGitHostToken(host);
      setHosts(result.hosts);
      setMessage(`Access token cleared for ${host.host}.`);
    } catch (error) {
      setMessage(`Could not clear Git token: ${error}`);
    } finally {
      setBusy(false);
    }
  }

  async function clearSSHKey(host: GitHostConnection) {
    if (!window.confirm(`Clear the saved SSH key for ${host.host}?`)) return;
    setBusy(true);
    try {
      const result = await compatClient.clearGitHostSSHKey(host);
      setHosts(result.hosts);
      setMessage(`SSH key cleared for ${host.host}.`);
    } catch (error) {
      setMessage(`Could not clear SSH key: ${error}`);
    } finally {
      setBusy(false);
    }
  }

  async function deleteHost(host: GitHostConnection) {
    if (!window.confirm(`Remove ${host.host} and its saved credentials?`)) return;
    setBusy(true);
    try {
      await compatClient.deleteGitHost(host);
      setHosts((current) => current.filter((entry) => entry.host !== host.host || entry.account !== host.account));
      setMessage(`Removed ${host.account || "default account"} on ${host.host}.`);
    } catch (error) {
      setMessage(`Could not remove Git host: ${error}`);
    } finally {
      setBusy(false);
    }
  }

  return <dialog ref={dialogRef} className="git-credentials-dialog" aria-labelledby="git-credentials-title"
    onClose={close} onClick={(event) => { if (event.target === event.currentTarget) dialogRef.current?.close(); }}>
    <header className="git-credentials-header">
      <div>
        <h2 id="git-credentials-title">Git host credentials</h2>
        <p>Manage access to GitHub, GitLab, and Forgejo repositories.</p>
      </div>
      <button className="btn secondary small" type="button" aria-label="Close Git credentials" onClick={() => dialogRef.current?.close()}><Icon name="x" size={16} /></button>
    </header>
    <div className="git-credentials-content">
      <p className="git-credentials-notice">Tokens and SSH keys stay on the server and cannot be viewed again. They are not encrypted at rest.</p>
      <div className="project-git-setup git-credentials-form">
        <h3>Add or update an account</h3>
        <form onSubmit={(event) => void save(event)}>
          <div className="git-credentials-fields">
            <label>Host<input ref={hostInputRef} value={hostName} onChange={(event) => setHostName(event.target.value)} placeholder="github.com or forgejo.example" required /></label>
            <label>Provider<select value={provider} onChange={(event) => setProvider(event.target.value as GitProvider)}><option value="github">GitHub</option><option value="gitlab">GitLab</option><option value="forgejo">Forgejo</option></select></label>
          </div>
          <label>Account name<input value={account} onChange={(event) => setAccount(event.target.value)} maxLength={100} placeholder="e.g. personal or work; blank for the original account" /></label>
          {provider === "forgejo" && <label>Username<input value={username} onChange={(event) => setUsername(event.target.value)} required /></label>}
          <label>Authentication<select value={authMethod} onChange={(event) => setAuthMethod(event.target.value as "pat" | "ssh")}><option value="pat">Personal access token</option><option value="ssh">SSH key</option></select></label>
          {authMethod === "pat" ? <label>Access token<input type="password" autoComplete="new-password" value={token} onChange={(event) => setToken(event.target.value)} placeholder="Enter to save or rotate; blank keeps the saved token" /></label> : <>
            <label>Unencrypted SSH private key<textarea rows={5} autoComplete="off" spellCheck={false} value={privateKey} onChange={(event) => setPrivateKey(event.target.value)} placeholder="Paste an unencrypted OpenSSH private key; blank keeps the saved key" /></label>
            <label>Verified known_hosts entry<textarea rows={3} autoComplete="off" spellCheck={false} value={knownHosts} onChange={(event) => setKnownHosts(event.target.value)} placeholder="Paste the host's verified known_hosts line" /></label>
          </>}
          <label className="git-credentials-default"><input type="checkbox" checked={makeDefault} onChange={(event) => setMakeDefault(event.target.checked)} />Use as the default account for this host</label>
          <div><button className="btn primary small" type="submit" disabled={busy || loading || !hostName.trim()}>{busy ? "Saving..." : "Save Git host"}</button></div>
        </form>
      </div>
      <section className="git-credentials-hosts" aria-labelledby="git-credentials-hosts-title">
        <h3 id="git-credentials-hosts-title">Saved hosts</h3>
        {loading && <p className="muted" role="status">Loading hosts...</p>}
        {!loading && !hosts.length && !message.startsWith("Could not load") && <p className="muted">No Git hosts configured.</p>}
        {!loading && hosts.map((host) => <div className="project-git-host" key={JSON.stringify([host.host, host.account])}>
          <span><strong>{host.host} · {host.account || "Original account"}</strong>{host.is_default ? " · default" : ""} · {host.provider} · {host.token_set ? "PAT saved" : "no PAT"} · {host.ssh_key_set ? "SSH key saved" : "no SSH key"}</span>
          {host.ssh_public_key && <div className="project-git-public-key"><textarea rows={2} readOnly aria-label={`Public SSH key for ${host.host}`} value={host.ssh_public_key} /><button className="btn secondary small" type="button" onClick={() => void navigator.clipboard.writeText(host.ssh_public_key)}>Copy public key</button></div>}
          <div className="project-git-actions">
            {host.token_set && <button className="btn secondary small" type="button" disabled={busy} onClick={() => void clearToken(host)}>Clear token</button>}
            {host.ssh_key_set && <button className="btn secondary small" type="button" disabled={busy} onClick={() => void clearSSHKey(host)}>Clear SSH key</button>}
            <button className="btn secondary small" type="button" disabled={busy} onClick={() => { setHostName(host.host); setAccount(host.account); setMakeDefault(host.is_default); setProvider(host.provider); setUsername(host.username); setAuthMethod(host.auth_method); setToken(""); setPrivateKey(""); setKnownHosts(""); hostInputRef.current?.focus(); }}>Edit</button>
            <button className="btn danger small" type="button" disabled={busy} onClick={() => void deleteHost(host)}>Remove</button>
          </div>
        </div>)}
      </section>
      {message && <p className={message.startsWith("Could not") ? "jobs-error" : "project-git-success"} role="status">{message}</p>}
    </div>
  </dialog>;
}
