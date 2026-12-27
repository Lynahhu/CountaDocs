"use client";

import Image from "next/image";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useSyncExternalStore, type ReactNode } from "react";
import { saveLocalePreference, useLocale } from "@/lib/locale";
import type { Locale } from "@/lib/locale";
import { translate } from "@/lib/translations";

const instagramUrl = "https://www.instagram.com/countadocs.official?bqrl=MWxlMWZmdzhvZWMxaw==";

function getWorkspaceReturnHref(returnTo: string | null) {
  if (typeof returnTo !== "string") return "/";

  let target: URL;
  try {
    target = new URL(returnTo, "https://countadocs.local");
  } catch {
    return "/";
  }
  if (target.origin !== "https://countadocs.local") return "/";
  if (target.pathname === "/") return "/";
  if (target.pathname !== "/accountant") return "/";

  const params = new URLSearchParams();
  const workspaceId = target.searchParams.get("workspaceId");
  if (workspaceId) params.set("workspaceId", workspaceId);
  const view = target.searchParams.get("view");
  params.set("view", view === "documents" || view === "settings" ? view : "messages");
  return `/accountant?${params.toString()}`;
}

function getStoredWorkspaceReturnHref() {
  try {
    const workspaceId = window.sessionStorage.getItem("accountant-workspace-id")
      || window.localStorage.getItem("accountant-workspace-id");
    if (workspaceId) {
      const savedView = window.sessionStorage.getItem("accountant-workspace-view")
        || window.localStorage.getItem("accountant-workspace-view");
      const view = savedView === "documents" || savedView === "settings" ? savedView : "messages";
      return `/accountant?workspaceId=${encodeURIComponent(workspaceId)}&view=${view}`;
    }
  } catch (error) {
    console.warn("Could not read the saved workspace return path.", error);
  }
  return "/";
}

function subscribeToWorkspaceStorage(onChange: () => void) {
  window.addEventListener("storage", onChange);
  return () => window.removeEventListener("storage", onChange);
}

function getServerWorkspaceReturnHref() {
  return null;
}

type WorkspaceLinkProps = {
  "aria-label": string;
  children: ReactNode;
  className: string;
};

function WorkspaceLinkContent({ "aria-label": ariaLabel, children, className }: WorkspaceLinkProps) {
  const searchParams = useSearchParams();
  const returnTo = searchParams.get("returnTo");
  const storedWorkspaceHref = useSyncExternalStore(
    subscribeToWorkspaceStorage,
    getStoredWorkspaceReturnHref,
    getServerWorkspaceReturnHref,
  );
  const workspaceHref = returnTo === null
    ? storedWorkspaceHref
    : getWorkspaceReturnHref(returnTo);
  if (!workspaceHref) {
    return <span aria-label={ariaLabel} className={className}>{children}</span>;
  }
  return (
    <Link aria-label={ariaLabel} className={className} href={workspaceHref}>
      {children}
    </Link>
  );
}

function WorkspaceLink(props: WorkspaceLinkProps) {
  return (
    <Suspense fallback={<span aria-label={props["aria-label"]} className={props.className}>{props.children}</span>}>
      <WorkspaceLinkContent {...props} />
    </Suspense>
  );
}

export default function ContactPage() {
  const locale = useLocale();
  const t = (text: string) => translate(locale, text);

  return (
    <div className="public-shell contact-shell" dir={locale === "ar" ? "rtl" : "ltr"} lang={locale}>
      <header className="public-header">
        <WorkspaceLink aria-label={t("Back to workspace")} className="public-brand">
          <span className="brand-mark">
            <Image alt="" height={1315} priority src="/countadocs-mark.png" unoptimized width={1600} />
          </span>
          <span>Counta<strong>Docs</strong></span>
        </WorkspaceLink>
        <div className="public-actions">
          <label className="language-picker">
            <span aria-hidden="true" className="language-globe">
              <svg fill="none" height="16" stroke="currentColor" strokeWidth="1.7" viewBox="0 0 24 24" width="16">
                <circle cx="12" cy="12" r="9" />
                <path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18" />
              </svg>
            </span>
            <select
              aria-label="Language / Langue / اللغة"
              onChange={(event) => saveLocalePreference(event.target.value as Locale)}
              value={locale}
            >
              <option value="en">EN</option>
              <option value="fr">FR</option>
              <option value="ar">عربي</option>
            </select>
          </label>
        </div>
      </header>
      <main className="contact-main">
        <section className="contact-card">
          <h1>{t("Contact")}</h1>
          <p className="contact-intro">{t("Questions? Contact us by email or Instagram.")}</p>
          <div className="contact-methods">
            <a className="contact-method" href="mailto:bachalyna13@gmail.com">
              <svg aria-hidden="true" fill="none" height="22" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="22">
                <rect height="16" rx="2" width="20" x="2" y="4" />
                <path d="m22 7-10 6L2 7" />
              </svg>
              <span className="contact-method-copy">
                <strong>bachalyna13@gmail.com</strong>
              </span>
            </a>
            <a className="contact-method" href={instagramUrl} rel="noopener noreferrer" target="_blank">
              <svg aria-hidden="true" fill="none" height="22" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.7" viewBox="0 0 24 24" width="22">
                <rect height="18" rx="5" width="18" x="3" y="3" />
                <circle cx="12" cy="12" r="4" />
                <path d="M17.5 6.5h.01" />
              </svg>
              <span className="contact-method-copy">
                <strong>@countadocs.official</strong>
              </span>
            </a>
          </div>
          <WorkspaceLink aria-label={t("Back to workspace")} className="contact-home-link">
            <svg aria-hidden="true" fill="none" height="16" viewBox="0 0 24 24" width="16">
              <path d="M19 12H5m7 7-7-7 7-7" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.8" />
            </svg>
            {t("Back to workspace")}
          </WorkspaceLink>
        </section>
      </main>
      <footer className="public-footer">
        <WorkspaceLink aria-label={t("Back to workspace")} className="public-brand">
          <span className="brand-mark">
            <Image alt="" height={1315} src="/countadocs-mark.png" unoptimized width={1600} />
          </span>
          <span>Counta<strong>Docs</strong></span>
        </WorkspaceLink>
        <span>{t("Contact")}</span>
        <span>© 2026 CountaDocs</span>
      </footer>
    </div>
  );
}
