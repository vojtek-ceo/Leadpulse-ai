"use client";

import { FormEvent, useEffect, useState } from "react";
import { createSupabaseBrowser } from "@/lib/supabase/browser";
import { translations, type Locale } from "@/lib/i18n";

type AuthMode = "sign-in" | "sign-up";

export default function LoginPage() {
  const supabase = createSupabaseBrowser();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [locale, setLocale] = useState<Locale>("en");
  const [mode, setMode] = useState<AuthMode>("sign-in");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<{ message: string; detail?: string } | null>(null);
  const copy = translations[locale];

  useEffect(() => {
    const savedLocale = window.localStorage.getItem("leadpulse.auth.locale");
    if (savedLocale === "en" || savedLocale === "cs") {
      setLocale(savedLocale);
      document.documentElement.lang = savedLocale;
    }
  }, []);

  function changeLocale(nextLocale: Locale) {
    setLocale(nextLocale);
    window.localStorage.setItem("leadpulse.auth.locale", nextLocale);
    document.documentElement.lang = nextLocale;
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStatus(null);
    setLoading(true);
    try {
      if (mode === "sign-in") {
        const { data, error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
        if (data.user) window.localStorage.setItem(`leadpulse.locale.${data.user.id}`, locale);
        window.location.assign("/dashboard");
        return;
      }

      const { data, error } = await supabase.auth.signUp({
        email,
        password,
        options: { emailRedirectTo: `${window.location.origin}/auth/callback` },
      });
      if (error) throw error;
      if (data.user) window.localStorage.setItem(`leadpulse.locale.${data.user.id}`, locale);
      if (data.session) {
        window.location.assign("/dashboard");
      } else {
        setStatus({ message: copy.checkEmail });
      }
    } catch (error) {
      setStatus({
        message: copy.authError,
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="auth-page">
      <div className="auth-page__grid" aria-hidden="true" />
      <section className="auth-showcase">
        <a className="brand auth-brand" href="/" aria-label="Leadpulse">
          <span className="brand__mark" aria-hidden="true"><span /></span>
          <span className="brand__wordmark">
            <strong>LEADPULSE</strong>
            <span>{copy.brandEyebrow}</span>
          </span>
        </a>

        <div className="auth-showcase__content">
          <p className="section-eyebrow"><span className="section-eyebrow__line" />{copy.authentication}</p>
          <h1>{copy.authTitle}</h1>
          <p>{copy.authDescription}</p>
        </div>

        <div className="auth-instrument" aria-hidden="true">
          <div className="auth-instrument__ring auth-instrument__ring--outer" />
          <div className="auth-instrument__ring auth-instrument__ring--middle" />
          <div className="auth-instrument__ring auth-instrument__ring--inner" />
          <span className="auth-instrument__core" />
          <span className="auth-instrument__cross auth-instrument__cross--horizontal" />
          <span className="auth-instrument__cross auth-instrument__cross--vertical" />
          <span className="auth-instrument__tag auth-instrument__tag--top">LP / 01</span>
          <span className="auth-instrument__tag auth-instrument__tag--bottom">{copy.secureChannel}</span>
        </div>

        <div className="auth-showcase__footer">
          <span>© LEADPULSE AI</span>
          <span>{copy.systemNote}</span>
        </div>
      </section>

      <section className="auth-access" aria-labelledby="auth-title">
        <div className="auth-access__top">
          <span className="auth-access__overline">{copy.workspace}</span>
          <div className="language-switcher" role="group" aria-label={copy.languageToggle}>
            <button
              type="button"
              className={locale === "en" ? "language-switcher__option is-active" : "language-switcher__option"}
              aria-pressed={locale === "en"}
              onClick={() => changeLocale("en")}
            >
              EN
            </button>
            <button
              type="button"
              className={locale === "cs" ? "language-switcher__option is-active" : "language-switcher__option"}
              aria-pressed={locale === "cs"}
              onClick={() => changeLocale("cs")}
            >
              CS
            </button>
          </div>
        </div>

        <div className="auth-form-wrap">
          <div className="auth-form-heading">
            <p className="section-eyebrow"><span className="section-eyebrow__line" />{copy.authentication}</p>
            <h2 id="auth-title">{mode === "sign-in" ? copy.signIn : copy.signUp}</h2>
          </div>

          <div className="auth-mode" role="tablist" aria-label={copy.authentication}>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "sign-in"}
              className={mode === "sign-in" ? "auth-mode__tab is-active" : "auth-mode__tab"}
              onClick={() => { setMode("sign-in"); setStatus(null); }}
            >
              {copy.signIn}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "sign-up"}
              className={mode === "sign-up" ? "auth-mode__tab is-active" : "auth-mode__tab"}
              onClick={() => { setMode("sign-up"); setStatus(null); }}
            >
              {copy.signUp}
            </button>
          </div>

          <form className="auth-form" onSubmit={(event) => void submit(event)}>
            <label htmlFor="auth-email">{copy.email}
              <input
                id="auth-email"
                name="email"
                autoComplete="email"
                autoCapitalize="off"
                spellCheck={false}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                type="email"
                required
              />
            </label>
            <label htmlFor="auth-password">{copy.password}
              <span className="password-field">
                <input
                  id="auth-password"
                  name="password"
                  autoComplete={mode === "sign-in" ? "current-password" : "new-password"}
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  type={showPassword ? "text" : "password"}
                  required
                />
                <button
                  type="button"
                  className="password-field__toggle"
                  aria-label={showPassword ? copy.hidePassword : copy.showPassword}
                  onClick={() => setShowPassword((value) => !value)}
                >
                  {showPassword ? "◉" : "◎"}
                </button>
              </span>
            </label>

            {status && (
              <div className={`feedback feedback--${status.detail ? "error" : "success"}`} role={status.detail ? "alert" : "status"}>
                <span className="feedback__indicator" aria-hidden="true" />
                <div>
                  <strong>{status.message}</strong>
                  {status.detail && <details><summary>{copy.serverDetail}</summary><code>{status.detail}</code></details>}
                </div>
              </div>
            )}

            <button className="button button--primary auth-submit" type="submit" disabled={loading}>
              <span>{loading ? (mode === "sign-in" ? copy.signingIn : copy.creatingAccount) : (mode === "sign-in" ? copy.signIn : copy.signUp)}</span>
              <span className="auth-submit__arrow" aria-hidden="true">{loading ? "…" : "→"}</span>
            </button>
          </form>

          <p className="auth-form__footnote">{copy.systemNote}</p>
        </div>
      </section>
    </main>
  );
}
