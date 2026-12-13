import { redirect } from "next/navigation";

export default function MessagesRoute() {
  redirect("/?view=messages");
}
