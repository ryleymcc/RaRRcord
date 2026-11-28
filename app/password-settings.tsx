"use client";

import { useState, type KeyboardEvent } from "react";
import { request } from "./ra-client";

// Shown in User settings > Profile. Lives inside the settings form, so it cannot be a <form> of its own. Enter in any field
// changes the password instead of saving the other settings.
export default function PasswordSettings({ username, localAuth, report }: {
  username: string;
  localAuth: boolean;
  report: (message: string) => void;
}) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);

  async function submit() {
    if (busy) return;
    const problem = !current ? "Enter your current password."
      : next.length < 12 ? "Your new password must be at least 12 characters."
      : next.length > 128 ? "Your new password must be 128 characters or fewer."
      : next !== confirm ? "The new passwords do not match."
      : next === current ? "Choose a new password different from your current one."
      : "";
    if (problem) { setMessage({ text: problem, ok: false }); return; }
    setBusy(true);
    setMessage(null);
    try {
      await request("password", { current, next });
      setCurrent(""); setNext(""); setConfirm("");
      setMessage({ text: "Password changed. Your other devices have been signed out.", ok: true });
      report("Password changed.");
    } catch (e) {
      setMessage({ text: (e as Error).message, ok: false });
    } finally {
      setBusy(false);
    }
  }
  const onEnter = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") { e.preventDefault(); void submit(); }
  };

  if (!localAuth) return <div className="password-settings"><h3>Change password</h3>
    <small>Your password is managed by the service you sign in with, so it can't be changed here.</small>
  </div>;

  return <div className="password-settings"><h3>Change password</h3>
    <p>Username: <b>{username}</b></p>
    {/* Lets password managers save the new password against the right account. */}
    <input type="text" name="username" autoComplete="username" value={username} readOnly hidden />
    <label>Current password<input type="password" autoComplete="current-password" maxLength={128} value={current} onChange={e => setCurrent(e.target.value)} onKeyDown={onEnter} /></label>
    <label>New password (at least 12 characters)<input type="password" autoComplete="new-password" maxLength={128} value={next} onChange={e => setNext(e.target.value)} onKeyDown={onEnter} /></label>
    <label>Confirm new password<input type="password" autoComplete="new-password" maxLength={128} value={confirm} onChange={e => setConfirm(e.target.value)} onKeyDown={onEnter} /></label>
    {message && <small role={message.ok ? "status" : "alert"} className={message.ok ? "" : "error"}>{message.text}</small>}
    <button type="button" className="primary" disabled={busy || !current || !next || !confirm} onClick={() => void submit()}>{busy ? "Changing…" : "Change password"}</button>
  </div>;
}
