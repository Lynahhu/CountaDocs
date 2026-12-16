import { notFound, redirect } from "next/navigation";

export const instant = false;

const legacyViewRoutes: Record<string, string> = {
  "view-dashboard": "dashboard",
  "view-clients": "clients",
  "view-messages": "messages",
  "view-documents": "documents",
  "view-document-types": "document-types",
  "view-manage-accountants": "manage-accountants",
  "view-settings": "settings",
};

export default async function LegacyViewRoute({
  params,
}: {
  params: Promise<{ section: string[] }>;
}) {
  const { section } = await params;
  const view = legacyViewRoutes[section.join("/")];
  if (view) redirect(`/?view=${view}`);
  notFound();
}
