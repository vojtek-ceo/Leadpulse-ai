"use client";

import { useState } from "react";
import { createSupabaseBrowser } from "@/lib/supabase/browser";

export default function LoginPage() {
  const supabase = createSupabaseBrowser();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState("");

  async function signIn() {
    setStatus("");
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) setStatus(error.message);
    else window.location.assign("/dashboard");
  }

  async function signUp() {
    setStatus("");
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: { emailRedirectTo: `${window.location.origin}/auth/callback` },
    });
    if (error) setStatus(error.message);
    else if (data.session) window.location.assign("/dashboard");
    else setStatus("Check your email to confirm your account.");
  }

  return (
    <main className="auth-page">
      <section className="auth-card" aria-labelledby="auth-title">
        <div className="auth-brand">
          <span className="brand__mark" aria-hidden="true"><span /></span>
          <div>
            <strong>LEADPULSE</strong>
            <span>AI OPERATIONS</span>
          </div>
        </div>
        <p className="auth-card__eyebrow">Secure workspace</p>
        <h1 id="auth-title">Enter the control room</h1>
        <label>
          Email
          <input value={email} onChange={(event) => setEmail(event.target.value)} type="email" />
        </label>
        <label>
          Password
          <input
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            type="password"
          />
        </label>
        <div className="auth-actions">
          <button className="button button--primary" onClick={signIn}>Sign in</button>
          <button className="button button--secondary" onClick={signUp}>Sign up</button>
        </div>
        {status && <p className="status-message" role="status">{status}</p>}
      </section>
    </main>
  );
}
