import { createClient } from "@/lib/supabase/client";
import { mapPool } from "@/lib/map-pool";
import { PRODUCT_IMAGES_BUCKET, productImagePath } from "@/lib/storage-path";

export async function uploadProductImage(productId: string, file: File) {
  const supabase = createClient();
  const path = productImagePath(productId, file.name);
  const { error: uploadError } = await supabase.storage.from(PRODUCT_IMAGES_BUCKET).upload(path, file, { upsert: true });
  if (uploadError) return { error: uploadError.message, path: null as string | null };

  const { error: updateError } = await supabase.from("products").update({ image_url: path }).eq("id", productId);
  if (updateError) return { error: updateError.message, path: null };

  return { error: null, path };
}

/** On-screen/print transform. `original` keeps the uploaded file; `standard` is the current compact preview. */
export function productImagePreviewTransform(quality: "standard" | "original" = "standard") {
  if (quality === "original") return undefined;
  return { width: 360, quality: 80 };
}

export async function signedProductImageUrl(
  path: string,
  expiresIn = 3600,
  transform?: { width: number; quality?: number }
) {
  const result = await createClient().storage.from(PRODUCT_IMAGES_BUCKET).createSignedUrl(
    path,
    expiresIn,
    transform
      ? {
          transform: {
            width: transform.width,
            height: transform.width,
            resize: "contain",
            quality: transform.quality ?? 78,
          },
        }
      : undefined
  );
  if (result.error) return null;
  return result.data.signedUrl;
}

export async function signedProductImageUrls(
  paths: string[],
  transform?: { width: number; quality?: number }
) {
  const unique = [...new Set(paths.filter(Boolean))];
  const entries = await mapPool(unique, 10, async (path) => [path, await signedProductImageUrl(path, 3600, transform)] as const);
  return new Map(entries.filter(([, url]) => url).map(([path, url]) => [path, url!]));
}
