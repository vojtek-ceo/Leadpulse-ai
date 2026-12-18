"use client";

import type { ReactNode } from "react";
import { useRouter } from "next/navigation";
import { StatusBadge } from "./ui";

type IconName =
  | "command"
  | "calls"
  | "leads"
  | "conversations"
  | "analytics"
  | "settings";

function Icon({ name }: { name: IconName }) {
  const paths: Record<IconName, ReactNode> = {
    command: (
      <>
        <rect x="3" y="3" width="7" height="7" rx="1" />
        <rect x="14" y="3" width="7" height="7" rx="1" />
        <rect x="3" y="14" width="7" height="7" rx="1" />
        <rect x="14" y="14" width="7" height="7" rx="1" />
      </>
    ),
    calls: (
      <>
        <path d="M5.2 3.5 8 3l1.8 4.2-2 1.5a14.2 14.2 0 0 0 7.5 7.5l1.5-2L21 16l-.5 2.8A2.2 2.2 0 0 1 18.3 21C10.3 20.5 3.5 13.7 3 5.7A2.2 2.2 0 0 1 5.2 3.5Z" />
      </>
    ),
    leads: (
      <>
        <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
        <circle cx="9" cy="7" r="4" />
        <path d="M19 8v6M16 11h6" />
      </>
    ),
    conversations: (
      <>
        <path d="M21 15a4 4 0 0 1-4 4H8l-5 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4Z" />
        <path d="M8 9h8M8 13h5" />
      </>
    ),
    analytics: (
      <>
        <path d="M3 3v18h18" />
        <path d="m7 16 4-5 3 3 5-7" />
      </>
    ),
    settings: (
      <>
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-1.8 1.8-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6v.2h-2.6V20a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1L7.6 17l.1-.1a1.7 1.7 0 0 0 .3-1.9A1.7 1.7 0 0 0 6.4 14H6v-2.6h.4A1.7 1.7 0 0 0 8 10.4a1.7 1.7 0 0 0-.3-1.9L7.6 8l1.8-1.8.1.1a1.7 1.7 0 0 0 1.9.3A1.7 1.7 0 0 0 12.4 5v-.2H15V5a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1L19.8 8l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2V14H21a1.7 1.7 0 0 0-1.6 1Z" />
      </>
    ),
  };
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}

const navItems: Array<{ label: string; icon: IconName; href: string }> = [
  { label: "Command", icon: "command", href: "/dashboard" },
  { label: "Live Calls", icon: "calls", href: "/dashboard/live-calls" },
  { label: "Leads", icon: "leads", href: "/dashboard/leads" },
  { label: "Conversations", icon: "conversations", href: "/dashboard/conversations" },
  { label: "Analytics", icon: "analytics", href: "/dashboard/analytics" },
  { label: "Settings", icon: "settings", href: "/dashboard/settings" },
];

const localizedLabels: Record<"en" | "cs", Record<string, string>> = {
  en: {
    Command: "Command",
    "Live Calls": "Live Calls",
    Leads: "Leads",
    Conversations: "Conversations",
    Analytics: "Analytics",
    Settings: "Settings",
  },
  cs: {
    Command: "Příkazové centrum",
    "Live Calls": "Aktivní hovory",
    Leads: "Potenciální klienti",
    Conversations: "Konverzace",
    Analytics: "Analytika",
    Settings: "Nastavení",
  },
};

export function AppShell({
  children,
  organizationName,
  organizationIsDemo,
  pageTitle,
  onSignOut,
  activeSection,
  locale,
  onLocaleChange,
}: {
  children: ReactNode;
  organizationName: string;
  organizationIsDemo: boolean;
  pageTitle: string;
  onSignOut: () => void;
  activeSection: string;
  locale: "en" | "cs";
  onLocaleChange: (locale: "en" | "cs") => void;
}) {
  const router = useRouter();
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand__mark" aria-hidden="true">
            <span />
          </span>
          <div>
            <strong>LEADPULSE</strong>
            <span>AI OPERATIONS</span>
          </div>
        </div>

        <nav className="sidebar__nav" aria-label="Primary navigation">
          {navItems.map((item) => (
            <button
              type="button"
              className={`nav-item${item.href === activeSection ? " nav-item--active" : ""}`}
              key={item.label}
              aria-current={item.href === activeSection ? "page" : undefined}
              onClick={() => router.push(item.href)}
            >
              <Icon name={item.icon} />
              <span>{localizedLabels[locale][item.label]}</span>
            </button>
          ))}
        </nav>

        <div className="sidebar__footer">
          <StatusBadge tone={organizationIsDemo ? "detected" : "confirmed"}>
            {organizationIsDemo ? "Demo tenant" : "Production"}
          </StatusBadge>
          <button type="button" className="account-button" onClick={onSignOut}>
            <span className="account-button__avatar">LP</span>
            <span>
              <strong>Leadpulse account</strong>
              <small>Sign out</small>
            </span>
          </button>
        </div>
      </aside>

      <div className="workspace">
        <header className="topbar">
          <div>
            <p className="topbar__context">Operations workspace</p>
            <h1>{pageTitle}</h1>
          </div>
          <div className="topbar__status">
            <label className="language-switcher" aria-label="Language">
              <span>EN</span>
              <input
                type="checkbox"
                checked={locale === "cs"}
                onChange={(event) => onLocaleChange(event.target.checked ? "cs" : "en")}
              />
              <span>CS</span>
            </label>
            <span className="topbar__tenant">{organizationName || "No organization selected"}</span>
            {organizationIsDemo && <StatusBadge tone="detected">DEMO</StatusBadge>}
          </div>
        </header>

        <main className="workspace__main">{children}</main>
      </div>

      <nav className="mobile-nav" aria-label="Mobile navigation">
        {navItems.slice(0, 5).map((item) => (
          <button
            type="button"
            className={item.href === activeSection ? "mobile-nav__active" : ""}
            key={item.label}
            aria-current={item.href === activeSection ? "page" : undefined}
            onClick={() => router.push(item.href)}
          >
            <Icon name={item.icon} />
            <span>{localizedLabels[locale][item.label]}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}
