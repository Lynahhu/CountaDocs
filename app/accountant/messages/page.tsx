import { redirect } from "next/navigation";

export default function AccountantMessagesRoute() {
  redirect("/accountant?view=messages");
}
