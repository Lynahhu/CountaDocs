import { redirect } from "next/navigation";

export default function SettingsRoute() {
  redirect("/?view=settings");
}
