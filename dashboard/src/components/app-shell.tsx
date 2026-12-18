"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { StatusBadge } from "./ui";
import type { Copy, Locale } from "@/lib/i18n";

type IconName =
  | "command"
  | "calls"
  | "leads"
  | "conversations"
  | "analytics"
  | "settings"
  | "playground"
  | "testCenter";
type NavigationKey =
  | "command"
  | "liveCalls"
  | "leads"
  | "conversations"
  | "analytics"
  | "settings"
  | "playground"
  | "testCenter";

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
    playground: (
      <path d="M12 3a9 9 0 1 0 9 9 9 9 0 0 0-9-9Zm0 4v5l3.5 2" />
    ),
    testCenter: (
      <>
        <path d="M9 11l3 3L22 4" />
        <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
      </>
    ),
  };

  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}

const navItems: Array<{ key: NavigationKey; icon: IconName; href: string }> = [
  { key: "command", icon: "command", href: "/dashboard" },
  { key: "liveCalls", icon: "calls", href: "/dashboard/live-calls" },
  { key: "leads", icon: "leads", href: "/dashboard/leads" },
  { key: "conversations", icon: "conversations", href: "/dashboard/conversations" },
  { key: "playground", icon: "playground", href: "/dashboard/playground" },
  { key: "testCenter", icon: "testCenter", href: "/dashboard/test-center" },
  { key: "analytics", icon: "analytics", href: "/dashboard/analytics" },
  { key: "settings", icon: "settings", href: "/dashboard/settings" },
];

export function AppShell({
  children,
  organizationName,
  organizationIsDemo,
  organizationControl,
  pageTitle,
  onSignOut,
  activeSection,
  locale,
  onLocaleChange,
  copy,
}: {
  children: ReactNode;
  organizationName: string;
  organizationIsDemo: boolean;
  organizationControl: ReactNode;
  pageTitle: string;
  onSignOut: () => void;
  activeSection: string;
  locale: Locale;
  onLocaleChange: (locale: Locale) => void;
  copy: Copy;
}) {
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <Link className="brand" href="/dashboard" aria-label={copy.brandHome}>
          <span className="brand__mark" aria-hidden="true">
            <span />
          </span>
          <span className="brand__wordmark">
            <strong>LEADPULSE</strong>
            <span>{copy.brandEyebrow}</span>
          </span>
        </Link>

        <div className="sidebar__section-label">{copy.primaryNavigation}</div>
        <nav className="sidebar__nav" aria-label={copy.primaryNavigation}>
          {navItems.map((item, index) => (
            <Link
              className={`nav-item${item.href === activeSection ? " nav-item--active" : ""}`}
              href={item.href}
              key={item.key}
              aria-current={item.href === activeSection ? "page" : undefined}
            >
              <span className="nav-item__icon"><Icon name={item.icon} /></span>
              <span>{copy[item.key]}</span>
              {index === 0 && <span className="nav-item__key">01</span>}
            </Link>
          ))}
        </nav>

        <div className="sidebar__footer">
          <div className="sidebar__workspace">
            <span className="sidebar__workspace-icon" aria-hidden="true">LP</span>
            <span className="sidebar__workspace-copy">
              <small>{copy.currentWorkspace}</small>
              <strong title={organizationName || copy.noOrganization}>
                {organizationName || copy.noOrganization}
              </strong>
            </span>
            <span className={`tenant-indicator${organizationIsDemo ? " tenant-indicator--demo" : ""}`} aria-hidden="true" />
          </div>
          <div className="sidebar__footer-meta">
            <StatusBadge tone={organizationIsDemo ? "detected" : organizationName ? "confirmed" : "pending"}>
              {organizationIsDemo ? copy.demoTenant : organizationName ? copy.production : copy.selectionRequired}
            </StatusBadge>
            <button type="button" className="signout-button" onClick={onSignOut}>
              <span className="signout-button__icon" aria-hidden="true">↗</span>
              {copy.signOut}
            </button>
          </div>
        </div>
      </aside>

      <div className="workspace">
        <header className="topbar">
          <div className="topbar__heading">
            <div className="topbar__breadcrumb">
              <span className="topbar__breadcrumb-mark" aria-hidden="true" />
              {copy.operations}
              <span className="topbar__breadcrumb-separator">/</span>
              <span>{pageTitle}</span>
            </div>
            <h1>{pageTitle}</h1>
          </div>
          <div className="topbar__controls">
            <div className="topbar__organization">{organizationControl}</div>
            <div className="language-switcher" role="group" aria-label={copy.languageToggle}>
              <button
                type="button"
                className={locale === "en" ? "language-switcher__option is-active" : "language-switcher__option"}
                aria-pressed={locale === "en"}
                onClick={() => onLocaleChange("en")}
              >
                EN
              </button>
              <button
                type="button"
                className={locale === "cs" ? "language-switcher__option is-active" : "language-switcher__option"}
                aria-pressed={locale === "cs"}
                onClick={() => onLocaleChange("cs")}
              >
                CS
              </button>
            </div>
          </div>
        </header>

        <main className="workspace__main">{children}</main>
      </div>

      <nav className="mobile-nav" aria-label={copy.mobileNavigation}>
        {navItems.map((item) => (
          <Link
            className={item.href === activeSection ? "mobile-nav__item mobile-nav__active" : "mobile-nav__item"}
            href={item.href}
            key={item.key}
            aria-current={item.href === activeSection ? "page" : undefined}
          >
            <Icon name={item.icon} />
            <span>{copy[item.key]}</span>
          </Link>
        ))}
      </nav>
    </div>
  );
}
