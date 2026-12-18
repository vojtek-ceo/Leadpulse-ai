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
    <main>
      <div className="card" style={{ maxWidth: 460, margin: "80px auto" }}>
        <h1>Leadpulse AI</h1>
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
        <div className="grid">
          <button onClick={signIn}>Sign in</button>
          <button className="secondary" onClick={signUp}>Sign up</button>
        </div>
        {status && <p className="status">{status}</p>}
      </div>
    </main>
  );
}
