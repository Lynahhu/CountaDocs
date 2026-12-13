"use client";

import Image from "next/image";
import { useState } from "react";

export default function WorkspaceAccessPanel({
  accessCode,
  qrCode,
  publicWorkspaceId = "WS-00001",
  qrSize = 185,
  loading = false,
  error = "",
}: {
  accessCode: string;
  qrCode: string;
  publicWorkspaceId?: string;
  qrSize?: number;
  loading?: boolean;
  error?: string;
}) {
  const [copiedCode, setCopiedCode] = useState(false);

  async function handleCopy() {
    if (!accessCode) return;
    try {
      await navigator.clipboard.writeText(accessCode);
      setCopiedCode(true);
      window.setTimeout(() => setCopiedCode(false), 2500);
    } catch (copyError: unknown) {
      console.error("Failed to copy workspace access code:", copyError);
    }
  }

  if (loading && !accessCode) {
    return (
      <p style={{ margin: "12px 0", fontSize: "12px", color: "#68716e" }}>
        Loading workspace credentials…
      </p>
    );
  }

  if (!accessCode) {
    return (
      <p style={{ margin: "12px 0", fontSize: "12px", color: error ? "#B91C1C" : "#68716e" }}>
        {error || "Workspace access code is unavailable."}
      </p>
    );
  }

  return (
    <>
      {qrCode && (
        <div style={{ marginBottom: "12px", display: "flex", justifyContent: "center" }}>
          <Image
            alt={`QR code for ${accessCode}`}
            height={qrSize}
            src={qrCode}
            style={{
              borderRadius: "10px",
              border: "1.5px solid #E5E7EB",
              padding: "6px",
              background: "#fff",
              display: "block",
            }}
            unoptimized
            width={qrSize}
          />
        </div>
      )}

      <div
        style={{
          fontSize: "11px",
          fontWeight: 700,
          color: "#475E51",
          textTransform: "uppercase",
          letterSpacing: "0.6px",
          marginBottom: "6px",
        }}
      >
        ACCESS CODE / PASSWORD
      </div>

      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "12px",
          background: "#F2F8F4",
          border: "1.5px dashed #1E6543",
          borderRadius: "8px",
          padding: "8px 16px",
        }}
      >
        <span
          style={{
            fontFamily: "monospace",
            fontSize: "19px",
            fontWeight: 700,
            color: "#163826",
            letterSpacing: "2px",
          }}
        >
          {accessCode}
        </span>
        <button
          onClick={() => void handleCopy()}
          style={{
            background: copiedCode ? "#15803D" : "#1E6543",
            color: "#fff",
            border: "none",
            borderRadius: "5px",
            padding: "5px 12px",
            cursor: "pointer",
            fontSize: "12px",
            fontWeight: 600,
            transition: "background 0.2s ease",
          }}
          type="button"
        >
          {copiedCode ? "✓ Copied!" : "Copy"}
        </button>
      </div>

      <div style={{ minHeight: "22px", marginTop: "6px" }}>
        {copiedCode && (
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
              fontSize: "11px",
              fontWeight: 600,
              color: "#15803D",
            }}
          >
            <svg fill="none" height="12" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" viewBox="0 0 24 24" width="12">
              <polyline points="20 6 9 17 4 12" />
            </svg>
            Copied successfully!
          </span>
        )}
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          gap: "8px",
          flexWrap: "wrap",
          marginTop: "4px",
        }}
      >
        <span
          style={{
            fontSize: "11px",
            fontWeight: 600,
            color: "#1E6543",
            background: "#EAF6F0",
            padding: "5px 10px",
            borderRadius: "9999px",
          }}
        >
          Permanent · Never expires
        </span>
        {qrCode && (
          <a
            download={`CountaDocs-QR-${publicWorkspaceId}-${accessCode}.png`}
            href={qrCode}
            style={{
              fontSize: "11px",
              fontWeight: 600,
              color: "#1E6543",
              textDecoration: "none",
              border: "1px solid #C7E5D2",
              borderRadius: "6px",
              padding: "5px 10px",
              background: "#FFFFFF",
            }}
          >
            Download QR
          </a>
        )}
      </div>

      {error && (
        <p role="alert" style={{ margin: "8px 0 0", fontSize: "12px", color: "#B91C1C" }}>
          {error}
        </p>
      )}
    </>
  );
}
