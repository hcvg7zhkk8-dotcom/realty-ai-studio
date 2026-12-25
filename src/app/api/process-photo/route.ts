import { NextResponse } from "next/server";
import sharp from "sharp";

const MODEL = "@cf/black-forest-labs/flux-2-klein-9b";

export async function GET() {
  const configured = Boolean(process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_API_TOKEN);
  return NextResponse.json({
    configured,
    provider: "Cloudflare Workers AI",
    model: MODEL,
    message: configured ? "Cloudflare AI credentials are configured." : "Cloudflare AI credentials are missing."
  });
}

export async function POST(request: Request) {
  try {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const apiToken = process.env.CLOUDFLARE_API_TOKEN;

    if (!accountId || !apiToken) {
      return NextResponse.json(
        { error: "ИИ не подключён. Проверьте CLOUDFLARE_ACCOUNT_ID и CLOUDFLARE_API_TOKEN." },
        { status: 503 }
      );
    }

    const site = request.headers.get("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none") {
      return NextResponse.json({ error: "Запрос отклонён." }, { status: 403 });
    }
    if (Number(request.headers.get("content-length")) > 9 * 1024 * 1024) {
      return NextResponse.json({ error: "Слишком большой запрос." }, { status: 413 });
    }
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File) || !file.type.startsWith("image/")) {
      return NextResponse.json({ error: "Загрузите файл изображения." }, { status: 400 });
    }
    if (file.size > 8 * 1024 * 1024) {
      return NextResponse.json({ error: "Файл больше 8 МБ. Уменьшите размер фотографии и повторите." }, { status: 413 });
    }

    const input = Buffer.from(await file.arrayBuffer());
    const signature = input.subarray(0, 12).toString("hex");
    if (!/^(ffd8ff|89504e470d0a1a0a|52494646.{8}57454250)/.test(signature)) {
      return NextResponse.json({ error: "Выберите JPEG, PNG или WebP." }, { status: 415 });
    }
    const resizedImage = await sharp(input, { limitInputPixels: 50000000 })
      .rotate()
      .resize(511, 511, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 90 })
      .toBuffer().catch(() => null);
    if (!resizedImage) {
      return NextResponse.json({ error: "Проверьте файл и размер изображения." }, { status: 400 });
    }

    const prompt = [
      "Edit the supplied real-estate interior photograph. This is a photo enhancement task, not a redesign.",
      "Preserve the exact same room, architecture, geometry, wall positions, ceiling, floor, windows, doors, radiators, sockets, built-in appliances, furniture, objects, camera viewpoint and composition.",
      "Do not add, remove, move, replace or invent anything. Do not change the layout or room dimensions.",
      "Only make subtle professional real-estate photo corrections: natural exposure, neutral white balance, realistic colors, restrained contrast, reduced noise and clearer details.",
      "The result must look like the same original photograph of the same property."
    ].join(" ");

    const upstreamForm = new FormData();
    upstreamForm.append("prompt", prompt);
    upstreamForm.append("input_image_0", new Blob([resizedImage], { type: "image/jpeg" }), "interior-photo.jpg");
    upstreamForm.append("width", "1024");
    upstreamForm.append("height", "768");
    upstreamForm.append("guidance", "3.5");

    const upstream = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${MODEL}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`
        },
        body: upstreamForm,
        signal: AbortSignal.timeout(110000)
      }
    );

    if (!upstream.ok) {
      console.error("Cloudflare Workers AI error:", upstream.status);
      return NextResponse.json(
        { error: `Cloudflare AI вернул HTTP ${upstream.status}` },
        { status: upstream.status >= 500 ? 502 : upstream.status }
      );
    }

    const contentType = upstream.headers.get("content-type") || "";
    if (/^image\/(png|jpeg|webp)(;|$)/i.test(contentType)) {
      return new Response(await upstream.arrayBuffer(), {
        headers: { "Content-Type": contentType, "Cache-Control": "no-store" }
      });
    }

    const payload = await upstream.json() as { result?: { image?: string }; errors?: Array<{ message?: string }> };
    const imageBase64 = payload.result?.image;
    if (!imageBase64) {
      console.error("Invalid AI response");
      return NextResponse.json(
        { error: "FLUX не вернул готовое изображение." },
        { status: 502 }
      );
    }

    return new Response(Buffer.from(imageBase64, "base64"), {
      headers: { "Content-Type": "image/png", "Cache-Control": "no-store" }
    });
  } catch {
    console.error("AI processing failed");
    return NextResponse.json(
      { error: "Ошибка обработки фотографии." },
      { status: 500 }
    );
  }
}
