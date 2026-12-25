"use client";

import { useEffect, useState } from "react";

export default function PairingPage() {
  const [message, setMessage] = useState(() => {
    if (typeof window === "undefined") return "Pairing with this server…";
    return new URLSearchParams(window.location.hash.slice(1)).get("token")
      ? "Pairing with this server…"
      : "This pairing link is incomplete.";
  });

  useEffect(() => {
    const token = new URLSearchParams(window.location.hash.slice(1)).get("token");
    if (!token) return;

    void fetch("/api/pairing/consume", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    })
      .then(async (response) => {
        const result = await response.json() as { data?: { managerId: string }; error?: string };
        if (!response.ok) throw new Error(result.error || "Pairing failed.");
        window.history.replaceState(null, "", "/pairing");
        window.location.replace(`/?pairedServer=1&manager=${encodeURIComponent(result.data!.managerId)}`);
      })
      .catch((error: unknown) => {
        setMessage(error instanceof Error ? error.message : "Pairing failed.");
      });
  }, []);

  return (
    <main style={{ display: "grid", minHeight: "100vh", placeItems: "center", padding: 24 }}>
      <p>{message}</p>
    </main>
  );
}
