import type { Metadata, Viewport } from "next";
import Script from "next/script";
import { Geist, Geist_Mono, Inter, Plus_Jakarta_Sans } from "next/font/google";
import ServiceWorkerRegistrar from "@/components/ServiceWorkerRegistrar";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});
const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
});
const plusJakartaSans = Plus_Jakarta_Sans({
  variable: "--font-plus-jakarta",
  subsets: ["latin"],
});

const restoreAppScreenScript = `(() => {
  try {
    if (location.pathname !== "/") {
      document.documentElement.removeAttribute("data-app-restore");
      return;
    }
    const params = new URLSearchParams(location.search);
    if (params.get("role") === "accountant" || params.get("invite")) {
      sessionStorage.setItem("countadocs-page-screen", "auth");
      document.documentElement.removeAttribute("data-app-restore");
      return;
    }
    const savedScreen = sessionStorage.getItem("countadocs-page-screen");
    const workspace = JSON.parse(sessionStorage.getItem("countadocs-workspace-ui-state") || "null");
    const views = ["Dashboard", "Clients", "Messages", "Documents", "Document Types", "Settings"];
    const screens = ["landing", "plans", "checkout", "auth", "app"];
    const screen = savedScreen && screens.includes(savedScreen)
      ? savedScreen
      : workspace && views.includes(workspace.view)
        ? "app"
        : null;
    if (!screen || screen === "landing") return;
    document.documentElement.setAttribute("data-app-restore", "true");
  } catch (error) {
    console.warn("Could not prepare the saved page before hydration.", error);
  }
})();`;

export const metadata: Metadata = {
  title: "CountaDocs | Client document requests",
  description:
    "A simpler way to collect and organize accounting documents from your clients.",
  applicationName: "CountaDocs",
  appleWebApp: {
    capable: true,
    title: "CountaDocs",
    statusBarStyle: "default",
  },
  icons: {
    icon: "/countadocs-mark.png?v=2",
    apple: "/apple-touch-icon.png",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} ${inter.variable} ${plusJakartaSans.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <body className="min-h-full flex flex-col">
        <ServiceWorkerRegistrar />
        {children}
        <Script id="restore-app-screen" strategy="beforeInteractive">
          {restoreAppScreenScript}
        </Script>
      </body>
    </html>
  );
}
