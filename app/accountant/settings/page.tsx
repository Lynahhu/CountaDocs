import { redirect } from "next/navigation";

export default function AccountantSettingsRoute() {
  redirect("/accountant?view=settings");
}
