import { redirect } from "next/navigation";

export default function AccountantDocumentsRoute() {
  redirect("/accountant?view=documents");
}
