import { NextResponse } from "next/server";

export async function POST() {
  return NextResponse.json(
    {
      error: "International checkout is disabled until server-side payment verification is available. Use Chargily for verified plan activation.",
    },
    { status: 503 },
  );
}
